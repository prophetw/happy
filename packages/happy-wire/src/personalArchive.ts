/**
 * Happy Personal Archive v1 (`HPA1`) — Streaming TAR + Chunked Authenticated AES-256-GCM.
 *
 * Designed for zero-CLI Desktop Web streaming export (`showSaveFilePicker`),
 * zero-network single-file offline reader (`happy-archive-reader.html`), and
 * Node 22 empty-instance verified import (`dot-admin import-personal`).
 *
 * Wire format:
 *   Header (64 bytes):
 *     [0..4)   ASCII 'HPA1'
 *     [4..8)   uint32 BE PBKDF2-HMAC-SHA256 iterations (default 310000)
 *     [8..12)  uint32 BE chunkSize (default 1 MiB)
 *     [12..44) 32-byte random salt
 *     [44..56) 12-byte random noncePrefix
 *     [56..64) 8 reserved zero bytes
 *   Chunks (i = 0, 1, 2, ...):
 *     [0..4)   uint32 BE plainLen (0 marks authenticated EOF chunk!)
 *     [4..8)   uint32 BE cipherWithTagLen (plainLen + 16)
 *     [8..)    AES-256-GCM(key, iv = noncePrefix XOR counter(i), aad = 'HPA1' || u32(i) || u32(plainLen), plain)
 *
 * Inside the decrypted stream is a standard POSIX ustar TAR archive whose final
 * entry is `manifest.json` containing SHA-256 digests and byte lengths for every
 * preceding file.
 */

export const HPA_MAGIC = new Uint8Array([0x48, 0x50, 0x41, 0x31]); // 'HPA1'
export const HPA_HEADER_BYTES = 64;
export const HPA_DEFAULT_ITERATIONS = 310_000;
export const HPA_DEFAULT_CHUNK_SIZE = 1024 * 1024; // 1 MiB
export const PERSONAL_ARCHIVE_SCHEMA_VERSION = 1 as const;
export const PERSONAL_ARCHIVE_KIND = 'happy-personal-export' as const;

export type PersonalArchiveFileEntry = {
    path: string;
    bytes: number;
    sha256: string;
};

export type PersonalArchiveManifest = {
    schemaVersion: typeof PERSONAL_ARCHIVE_SCHEMA_VERSION;
    kind: typeof PERSONAL_ARCHIVE_KIND;
    archiveId: string;
    exportedAt: string;
    sourceServer: string;
    accountFingerprint: string;
    ownerPublicKey?: string;
    counts: {
        sessions: number;
        messages: number;
        kv: number;
        artifacts: number;
        workspaces: number;
        dots: number;
        plans: number;
        dotMemories: number;
        userMemories: number;
        tasks: number;
        attachments: number;
        omissions: number;
    };
    files: PersonalArchiveFileEntry[];
};

type KeyUsageLike = 'encrypt' | 'decrypt' | 'deriveKey';
type CryptoKeyLike = unknown;
type SubtleCryptoLike = {
    digest(algorithm: string, data: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer>;
    importKey(format: 'raw', keyData: Uint8Array<ArrayBuffer>, algorithm: string, extractable: boolean, keyUsages: KeyUsageLike[]): Promise<CryptoKeyLike>;
    deriveKey(
        algorithm: { name: 'PBKDF2'; salt: Uint8Array<ArrayBuffer>; iterations: number; hash: 'SHA-256' },
        baseKey: CryptoKeyLike,
        derivedKeyType: { name: 'AES-GCM'; length: 256 },
        extractable: boolean,
        keyUsages: KeyUsageLike[],
    ): Promise<CryptoKeyLike>;
    encrypt(
        algorithm: { name: 'AES-GCM'; iv: Uint8Array<ArrayBuffer>; additionalData: Uint8Array<ArrayBuffer> },
        key: CryptoKeyLike,
        data: Uint8Array<ArrayBuffer>,
    ): Promise<ArrayBuffer>;
    decrypt(
        algorithm: { name: 'AES-GCM'; iv: Uint8Array<ArrayBuffer>; additionalData: Uint8Array<ArrayBuffer> },
        key: CryptoKeyLike,
        data: Uint8Array<ArrayBuffer>,
    ): Promise<ArrayBuffer>;
};

function getSubtle(): SubtleCryptoLike {
    const subtle = (globalThis.crypto as { subtle?: SubtleCryptoLike } | undefined)?.subtle;
    if (!subtle) throw new Error('hpa_webcrypto_unavailable');
    return subtle;
}

function getRandomBytes(length: number): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(new ArrayBuffer(length));
    globalThis.crypto.getRandomValues(out);
    return out;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    copy.set(bytes);
    return copy;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const digest = await getSubtle().digest('SHA-256', toArrayBufferView(bytes));
    const arr = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < arr.length; i++) {
        hex += arr[i]!.toString(16).padStart(2, '0');
    }
    return hex;
}

async function deriveAesKey(passphrase: string, salt: Uint8Array, iterations: number, usages: KeyUsageLike[]): Promise<CryptoKeyLike> {
    const subtle = getSubtle();
    const baseKey = await subtle.importKey(
        'raw',
        toArrayBufferView(new TextEncoder().encode(passphrase)),
        'PBKDF2',
        false,
        ['deriveKey'],
    );
    return subtle.deriveKey(
        {
            name: 'PBKDF2',
            salt: toArrayBufferView(salt),
            iterations,
            hash: 'SHA-256',
        },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        usages,
    );
}

function chunkIv(noncePrefix: Uint8Array, index: number): Uint8Array<ArrayBuffer> {
    const iv = toArrayBufferView(noncePrefix);
    const view = new DataView(iv.buffer);
    const hi = Math.floor(index / 0x100000000);
    const lo = index >>> 0;
    view.setUint32(4, view.getUint32(4) ^ hi);
    view.setUint32(8, view.getUint32(8) ^ lo);
    return iv;
}

function chunkAad(index: number, plainLen: number): Uint8Array<ArrayBuffer> {
    const aad = new Uint8Array(new ArrayBuffer(12));
    aad.set(HPA_MAGIC, 0);
    const view = new DataView(aad.buffer);
    view.setUint32(4, index >>> 0);
    view.setUint32(8, plainLen >>> 0);
    return aad;
}

export function sanitizeArchiveEntryPath(rawPath: string): string {
    const clean = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean || clean.length > 240 || clean.includes('\0')) throw new Error('hpa_unsafe_path');
    const parts = clean.split('/');
    if (parts.some(p => !p || p === '.' || p === '..')) throw new Error('hpa_unsafe_path');
    return parts.join('/');
}

function buildUstarHeader(entryPath: string, size: number, mtimeSec: number): Uint8Array {
    const safe = sanitizeArchiveEntryPath(entryPath);
    const header = new Uint8Array(512);
    const enc = new TextEncoder();

    let name = safe;
    let prefix = '';
    if (enc.encode(safe).length > 100) {
        const splitIdx = safe.lastIndexOf('/');
        if (splitIdx <= 0) throw new Error('hpa_entry_name_too_long');
        prefix = safe.slice(0, splitIdx);
        name = safe.slice(splitIdx + 1);
        if (enc.encode(name).length > 100 || enc.encode(prefix).length > 155) {
            throw new Error('hpa_entry_name_too_long');
        }
    }

    const writeAscii = (offset: number, text: string, maxLen: number) => {
        const b = enc.encode(text);
        header.set(b.subarray(0, maxLen), offset);
    };
    const writeOctal = (offset: number, value: number, width: number) => {
        const oct = Math.max(0, Math.floor(value)).toString(8).padStart(width - 1, '0');
        writeAscii(offset, oct + '\0', width);
    };

    writeAscii(0, name, 100);
    writeOctal(100, 0o600, 8);
    writeOctal(108, 0, 8);
    writeOctal(116, 0, 8);
    writeOctal(124, size, 12);
    writeOctal(136, mtimeSec, 12);
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header[156] = 0x30; // '0' regular file
    writeAscii(257, 'ustar\0', 6);
    writeAscii(263, '00', 2);
    if (prefix) writeAscii(345, prefix, 155);

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    const chk = sum.toString(8).padStart(6, '0') + '\0 ';
    writeAscii(148, chk, 8);
    return header;
}

export class HpaArchiveWriter {
    private readonly chunkSize: number;
    private readonly noncePrefix: Uint8Array;
    private readonly key: CryptoKeyLike;
    private readonly sink: (chunk: Uint8Array) => Promise<void>;
    private buffer: Uint8Array;
    private bufferedLen = 0;
    private chunkIndex = 0;
    private closed = false;
    private readonly recordedFiles: PersonalArchiveFileEntry[] = [];
    private totalPlainBytes = 0;
    private totalEncryptedBytes = 0;

    private constructor(
        key: CryptoKeyLike,
        noncePrefix: Uint8Array,
        chunkSize: number,
        sink: (chunk: Uint8Array) => Promise<void>,
    ) {
        this.key = key;
        this.noncePrefix = noncePrefix;
        this.chunkSize = chunkSize;
        this.sink = sink;
        this.buffer = new Uint8Array(chunkSize);
    }

    static async create(options: {
        passphrase: string;
        sink: (chunk: Uint8Array) => Promise<void>;
        iterations?: number;
        chunkSize?: number;
    }): Promise<HpaArchiveWriter> {
        if (typeof options.passphrase !== 'string' || options.passphrase.length < 8) {
            throw new Error('hpa_passphrase_too_short');
        }
        const iterations = options.iterations ?? HPA_DEFAULT_ITERATIONS;
        const chunkSize = options.chunkSize ?? HPA_DEFAULT_CHUNK_SIZE;
        if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 2_000_000) {
            throw new Error('hpa_invalid_iterations');
        }
        if (!Number.isInteger(chunkSize) || chunkSize < 4096 || chunkSize > 8 * 1024 * 1024) {
            throw new Error('hpa_invalid_chunk_size');
        }

        const salt = getRandomBytes(32);
        const noncePrefix = getRandomBytes(12);
        const key = await deriveAesKey(options.passphrase, salt, iterations, ['encrypt']);

        const header = new Uint8Array(HPA_HEADER_BYTES);
        header.set(HPA_MAGIC, 0);
        const view = new DataView(header.buffer);
        view.setUint32(4, iterations);
        view.setUint32(8, chunkSize);
        header.set(salt, 12);
        header.set(noncePrefix, 44);

        const writer = new HpaArchiveWriter(key, noncePrefix, chunkSize, options.sink);
        await options.sink(header);
        writer.totalEncryptedBytes += header.byteLength;
        return writer;
    }

    get encryptedBytesWritten(): number {
        return this.totalEncryptedBytes;
    }

    get files(): readonly PersonalArchiveFileEntry[] {
        return this.recordedFiles;
    }

    private async emitEncryptedChunk(plain: Uint8Array): Promise<void> {
        const index = this.chunkIndex++;
        const iv = chunkIv(this.noncePrefix, index);
        const aad = chunkAad(index, plain.byteLength);
        const cipherBuf = await getSubtle().encrypt(
            { name: 'AES-GCM', iv, additionalData: aad },
            this.key,
            toArrayBufferView(plain),
        );
        const cipher = new Uint8Array(cipherBuf);
        const frame = new Uint8Array(8 + cipher.byteLength);
        const view = new DataView(frame.buffer);
        view.setUint32(0, plain.byteLength);
        view.setUint32(4, cipher.byteLength);
        frame.set(cipher, 8);
        await this.sink(frame);
        this.totalEncryptedBytes += frame.byteLength;
    }

    private async writeRawTarBytes(bytes: Uint8Array): Promise<void> {
        let offset = 0;
        while (offset < bytes.byteLength) {
            const space = this.chunkSize - this.bufferedLen;
            const take = Math.min(space, bytes.byteLength - offset);
            this.buffer.set(bytes.subarray(offset, offset + take), this.bufferedLen);
            this.bufferedLen += take;
            offset += take;
            if (this.bufferedLen === this.chunkSize) {
                await this.emitEncryptedChunk(this.buffer.slice(0, this.bufferedLen));
                this.bufferedLen = 0;
            }
        }
    }

    async addFile(entryPath: string, data: Uint8Array | string, recordInManifest = true): Promise<PersonalArchiveFileEntry> {
        if (this.closed) throw new Error('hpa_writer_closed');
        const safePath = sanitizeArchiveEntryPath(entryPath);
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        const digest = await sha256Hex(bytes);
        const mtimeSec = Math.floor(Date.now() / 1000);
        const header = buildUstarHeader(safePath, bytes.byteLength, mtimeSec);
        await this.writeRawTarBytes(header);
        await this.writeRawTarBytes(bytes);
        const pad = (512 - (bytes.byteLength % 512)) % 512;
        if (pad > 0) await this.writeRawTarBytes(new Uint8Array(pad));
        this.totalPlainBytes += bytes.byteLength;
        const entry: PersonalArchiveFileEntry = { path: safePath, bytes: bytes.byteLength, sha256: digest };
        if (recordInManifest) this.recordedFiles.push(entry);
        return entry;
    }

    async finalize(manifestBase: Omit<PersonalArchiveManifest, 'schemaVersion' | 'kind' | 'files'>): Promise<{
        manifest: PersonalArchiveManifest;
        encryptedBytes: number;
        plainBytes: number;
    }> {
        if (this.closed) throw new Error('hpa_writer_closed');
        const manifest: PersonalArchiveManifest = {
            schemaVersion: PERSONAL_ARCHIVE_SCHEMA_VERSION,
            kind: PERSONAL_ARCHIVE_KIND,
            ...manifestBase,
            files: [...this.recordedFiles],
        };
        await this.addFile('manifest.json', JSON.stringify(manifest, null, 2) + '\n', false);
        // Standard TAR 1024-byte zero trailer
        await this.writeRawTarBytes(new Uint8Array(1024));
        if (this.bufferedLen > 0) {
            await this.emitEncryptedChunk(this.buffer.slice(0, this.bufferedLen));
            this.bufferedLen = 0;
        }
        // Authenticated EOF chunk (plainLen === 0) detects truncation reliably.
        await this.emitEncryptedChunk(new Uint8Array(0));
        this.closed = true;
        return { manifest, encryptedBytes: this.totalEncryptedBytes, plainBytes: this.totalPlainBytes };
    }
}

function parseOctal(bytes: Uint8Array): number {
    const text = new TextDecoder('ascii').decode(bytes).replace(/\0.*$/, '').trim();
    if (!text) return 0;
    const value = parseInt(text, 8);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('hpa_corrupt_tar_header');
    return value;
}

function verifyTarChecksum(header: Uint8Array): boolean {
    const recorded = parseOctal(header.subarray(148, 156));
    let sum = 0;
    for (let i = 0; i < 512; i++) {
        sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    }
    return sum === recorded;
}

function isZeroBlock(block: Uint8Array): boolean {
    for (let i = 0; i < block.length; i++) if (block[i] !== 0) return false;
    return true;
}

/**
 * Decrypt and verify an `HPA1` archive from an async byte stream (or Uint8Array),
 * invoking `onEntry(path, bytes)` for each verified file and verifying `manifest.json`
 * SHA-256 checksums across EVERY entry.
 */
export async function readAndVerifyHpaArchive(options: {
    source: Uint8Array | AsyncIterable<Uint8Array>;
    passphrase: string;
    onEntry: (entry: { path: string; bytes: Uint8Array; sha256: string }) => Promise<void> | void;
}): Promise<{ manifest: PersonalArchiveManifest; entryHashes: Map<string, { bytes: number; sha256: string }> }> {
    const { passphrase, onEntry } = options;
    if (typeof passphrase !== 'string' || !passphrase.length) throw new Error('hpa_passphrase_required');

    // Byte reader over either single buffer or async chunks without allocating the whole file when streamed.
    const queue: Uint8Array[] = [];
    let queuedLen = 0;
    let sourceDone = false;
    const iterator = options.source instanceof Uint8Array
        ? (async function* () { yield options.source as Uint8Array; })()[Symbol.asyncIterator]()
        : options.source[Symbol.asyncIterator]();

    const readExact = async (n: number): Promise<Uint8Array | null> => {
        while (queuedLen < n && !sourceDone) {
            const next = await iterator.next();
            if (next.done) {
                sourceDone = true;
            } else if (next.value.byteLength > 0) {
                queue.push(next.value);
                queuedLen += next.value.byteLength;
            }
        }
        if (queuedLen < n) return null;
        const out = new Uint8Array(n);
        let filled = 0;
        while (filled < n) {
            const head = queue[0]!;
            const take = Math.min(head.byteLength, n - filled);
            out.set(head.subarray(0, take), filled);
            filled += take;
            queuedLen -= take;
            if (take === head.byteLength) queue.shift();
            else queue[0] = head.subarray(take);
        }
        return out;
    };

    const header = await readExact(HPA_HEADER_BYTES);
    if (!header) throw new Error('hpa_truncated_header');
    for (let i = 0; i < 4; i++) {
        if (header[i] !== HPA_MAGIC[i]) throw new Error('hpa_bad_magic');
    }
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const iterations = view.getUint32(4);
    const chunkSize = view.getUint32(8);
    if (iterations < 10_000 || iterations > 2_000_000 || chunkSize < 4096 || chunkSize > 8 * 1024 * 1024) {
        throw new Error('hpa_invalid_header');
    }
    const salt = header.slice(12, 44);
    const noncePrefix = header.slice(44, 56);
    const key = await deriveAesKey(passphrase, salt, iterations, ['decrypt']);

    // Streaming TAR parser fed by authenticated decrypted chunks.
    let tarBuf = new Uint8Array(0);
    let currentHeader: { path: string; size: number; remaining: number; pad: number; chunks: Uint8Array[] } | null = null;
    let tarEofBlocks = 0;
    const entryHashes = new Map<string, { bytes: number; sha256: string }>();
    let manifest: PersonalArchiveManifest | null = null;

    const appendTar = async (plain: Uint8Array) => {
        if (plain.byteLength === 0) return;
        const merged = new Uint8Array(tarBuf.byteLength + plain.byteLength);
        merged.set(tarBuf, 0);
        merged.set(plain, tarBuf.byteLength);
        tarBuf = merged;

        let offset = 0;
        while (offset < tarBuf.byteLength) {
            if (!currentHeader) {
                if (tarBuf.byteLength - offset < 512) break;
                const block = tarBuf.subarray(offset, offset + 512);
                offset += 512;
                if (isZeroBlock(block)) {
                    tarEofBlocks++;
                    continue;
                }
                if (tarEofBlocks > 0) throw new Error('hpa_corrupt_tar_trailing_data');
                if (!verifyTarChecksum(block)) throw new Error('hpa_corrupt_tar_checksum');
                const typeFlag = block[156];
                if (typeFlag !== 0x30 && typeFlag !== 0) throw new Error('hpa_unsupported_tar_entry_type');
                const nameRaw = new TextDecoder('utf-8', { fatal: true }).decode(block.subarray(0, 100)).replace(/\0.*$/, '');
                const prefixRaw = new TextDecoder('utf-8', { fatal: true }).decode(block.subarray(345, 500)).replace(/\0.*$/, '');
                const fullPath = sanitizeArchiveEntryPath(prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw);
                const size = parseOctal(block.subarray(124, 136));
                const pad = (512 - (size % 512)) % 512;
                currentHeader = { path: fullPath, size, remaining: size, pad, chunks: [] };
                if (size === 0) {
                    const empty = new Uint8Array(0);
                    const digest = await sha256Hex(empty);
                    if (fullPath === 'manifest.json') throw new Error('hpa_manifest_invalid');
                    entryHashes.set(fullPath, { bytes: 0, sha256: digest });
                    await onEntry({ path: fullPath, bytes: empty, sha256: digest });
                    currentHeader = null;
                }
            } else if (currentHeader.remaining > 0) {
                const take = Math.min(currentHeader.remaining, tarBuf.byteLength - offset);
                currentHeader.chunks.push(tarBuf.slice(offset, offset + take));
                offset += take;
                currentHeader.remaining -= take;
                if (currentHeader.remaining === 0) {
                    const content = new Uint8Array(currentHeader.size);
                    let pos = 0;
                    for (const part of currentHeader.chunks) {
                        content.set(part, pos);
                        pos += part.byteLength;
                    }
                    const digest = await sha256Hex(content);
                    if (currentHeader.path === 'manifest.json') {
                        manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)) as PersonalArchiveManifest;
                    } else {
                        entryHashes.set(currentHeader.path, { bytes: content.byteLength, sha256: digest });
                        await onEntry({ path: currentHeader.path, bytes: content, sha256: digest });
                    }
                    currentHeader.chunks = [];
                    if (currentHeader.pad === 0) currentHeader = null;
                }
            } else {
                const take = Math.min(currentHeader.pad, tarBuf.byteLength - offset);
                offset += take;
                currentHeader.pad -= take;
                if (currentHeader.pad === 0) currentHeader = null;
            }
        }
        tarBuf = offset === 0 ? tarBuf : tarBuf.slice(offset);
    };

    let chunkIndex = 0;
    let sawAuthenticatedEof = false;
    for (;;) {
        const frameHdr = await readExact(8);
        if (!frameHdr) break;
        const fv = new DataView(frameHdr.buffer, frameHdr.byteOffset, 8);
        const plainLen = fv.getUint32(0);
        const cipherLen = fv.getUint32(4);
        if (plainLen > chunkSize || cipherLen !== plainLen + 16) {
            throw new Error('hpa_corrupt_chunk_frame');
        }
        const cipher = await readExact(cipherLen);
        if (!cipher) throw new Error('hpa_truncated_chunk');
        let plainBuf: ArrayBuffer;
        try {
            plainBuf = await getSubtle().decrypt(
                { name: 'AES-GCM', iv: chunkIv(noncePrefix, chunkIndex), additionalData: chunkAad(chunkIndex, plainLen) },
                key,
                toArrayBufferView(cipher),
            );
        } catch {
            throw new Error('hpa_decryption_failed');
        }
        chunkIndex++;
        if (plainLen === 0) {
            sawAuthenticatedEof = true;
            // Reject any trailing unauthenticated garbage after EOF chunk.
            const extra = await readExact(1);
            if (extra) throw new Error('hpa_trailing_data');
            break;
        }
        await appendTar(new Uint8Array(plainBuf));
    }

    if (!sawAuthenticatedEof) throw new Error('hpa_truncated_archive');
    if (currentHeader !== null || tarBuf.byteLength > 0) throw new Error('hpa_truncated_tar');
    if (!manifest) throw new Error('hpa_manifest_missing');
    const parsedManifest: PersonalArchiveManifest = manifest;
    if (parsedManifest.schemaVersion !== PERSONAL_ARCHIVE_SCHEMA_VERSION || parsedManifest.kind !== PERSONAL_ARCHIVE_KIND || !Array.isArray(parsedManifest.files)) {
        throw new Error('hpa_manifest_unsupported');
    }
    if (parsedManifest.files.length !== entryHashes.size) {
        throw new Error('hpa_manifest_count_mismatch');
    }
    for (const file of parsedManifest.files) {
        const safePath = sanitizeArchiveEntryPath(file.path);
        const actual = entryHashes.get(safePath);
        if (!actual) throw new Error(`hpa_manifest_missing_entry:${safePath}`);
        if (actual.bytes !== file.bytes || actual.sha256 !== file.sha256) {
            throw new Error(`hpa_manifest_checksum_mismatch:${safePath}`);
        }
    }
    return { manifest: parsedManifest, entryHashes };
}
