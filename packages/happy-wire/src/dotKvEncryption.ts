/**
 * End-to-end encrypted KV envelope (`HKE1`) shared across happy-app, happy-cli,
 * happy-agent and TestLoop.
 *
 * Wire format (base64-encoded in Relay UserKVStore.value):
 *   [0..4)                         ASCII magic 'HKE1'
 *   [4]                            recipient slot count (0..64)
 *   [5..141)                       136-byte owner box:
 *                                    ephemeralPub(32) || nonce(24) || box(dataKey(32) || sha256("Happy KV Owner\0" + kvKey)(32))
 *   [141..141 + 72*slotCount)      72-byte authorized recipient secretbox slots:
 *                                    nonce(24) || secretbox(dataKey(32), deriveKey(recipientKey, "Happy KV", [kvKey]))
 *   [141 + 72*slotCount..end)      payload secretbox:
 *                                    nonce(24) || secretbox(utf8(JSON.stringify(value)), dataKey)
 *
 * Fail-closed guarantee:
 *   - Any `HKE1` envelope that fails authentication, context-hash verification, or
 *     key lookup ALWAYS throws `dot_kv_decryption_failed` and never falls back to plaintext.
 *   - Unencrypted Base64 payloads are rejected unless `requireEncrypted: false` is explicitly
 *     requested for transitional reading of pre-V1.0 local dev data.
 */

export const DOT_KV_ENVELOPE_MAGIC = new Uint8Array([0x48, 0x4b, 0x45, 0x31]); // 'HKE1'
export const DOT_KV_MAX_RECIPIENT_SLOTS = 64;
export const DOT_KV_OWNER_SLOT_BYTES = 136; // 32 ephemPub + 24 nonce + 64 plain + 16 poly1305 tag
export const DOT_KV_RECIPIENT_SLOT_BYTES = 72; // 24 nonce + 32 dataKey + 16 poly1305 tag
export const DOT_KV_HEADER_BYTES = 5 + DOT_KV_OWNER_SLOT_BYTES;
export const DOT_KV_MIN_PAYLOAD_BYTES = 24 + 16 + 1;

export type DotKvSealCrypto = {
    randomBytes(length: number): Uint8Array | Promise<Uint8Array>;
    sha256(data: Uint8Array): Uint8Array | Promise<Uint8Array>;
    deriveKey(master: Uint8Array, usage: string, path: string[]): Uint8Array | Promise<Uint8Array>;
    encryptBox(data: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array;
    encryptSecretBox(data: Uint8Array, key: Uint8Array): Uint8Array;
};

export type DotKvOpenCrypto = {
    sha256(data: Uint8Array): Uint8Array | Promise<Uint8Array>;
    deriveKey(master: Uint8Array, usage: string, path: string[]): Uint8Array | Promise<Uint8Array>;
    decryptOwnerBox?(bundle: Uint8Array): Uint8Array | null;
    recipientKeys?: readonly Uint8Array[];
    decryptSecretBox(bundle: Uint8Array, key: Uint8Array): Uint8Array | null;
};

export type DotKvReadOptions = {
    crypto?: DotKvOpenCrypto;
    /** Defaults to true when `crypto` is provided so plaintext downgrades are rejected fail-closed. */
    requireEncrypted?: boolean;
};

export function decodeBase64Bytes(encoded: string): Uint8Array {
    if (typeof encoded !== 'string' || !encoded.length) throw new Error('dot_kv_invalid_base64');
    if (typeof Buffer !== 'undefined') {
        const bytes = Buffer.from(encoded, 'base64');
        return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice();
    }
    const binary = atob(encoded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

export function encodeBase64Bytes(bytes: Uint8Array): string {
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    }
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
}

export function isEncryptedDotKvBytes(bytes: Uint8Array): boolean {
    return bytes.length >= 4
        && bytes[0] === DOT_KV_ENVELOPE_MAGIC[0]
        && bytes[1] === DOT_KV_ENVELOPE_MAGIC[1]
        && bytes[2] === DOT_KV_ENVELOPE_MAGIC[2]
        && bytes[3] === DOT_KV_ENVELOPE_MAGIC[3];
}

export function isEncryptedDotKvValue(encoded: string): boolean {
    try {
        return isEncryptedDotKvBytes(decodeBase64Bytes(encoded));
    } catch {
        return false;
    }
}

export function dotKvOwnerContextBytes(kvKey: string): Uint8Array {
    return new TextEncoder().encode(`Happy KV Owner\0${kvKey}`);
}

export function dotFileOwnerContextBytes(
    workspaceId: string,
    dotId: string,
    sourceSessionId: string,
    fileId: string,
): Uint8Array {
    return new TextEncoder().encode(`Happy Dot File Owner\0${workspaceId}\0${dotId}\0${sourceSessionId}\0${fileId}`);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
    return diff === 0;
}

function dedupeRecipientKeys(keys: readonly Uint8Array[] | undefined): Uint8Array[] {
    if (!keys?.length) return [];
    const seen = new Set<string>();
    const result: Uint8Array[] = [];
    for (const raw of keys) {
        if (raw.length !== 32) continue;
        const key = raw.slice();
        const tag = encodeBase64Bytes(key);
        if (seen.has(tag)) continue;
        seen.add(tag);
        result.push(key);
        if (result.length >= DOT_KV_MAX_RECIPIENT_SLOTS) break;
    }
    return result;
}

export async function sealEncryptedDotKvValue(params: {
    key: string;
    value: unknown;
    ownerPublicKey: Uint8Array;
    recipientKeys?: readonly Uint8Array[];
    crypto: DotKvSealCrypto;
}): Promise<string> {
    const { key, value, ownerPublicKey, crypto } = params;
    if (!key || ownerPublicKey.length !== 32) {
        throw new Error('dot_kv_encryption_invalid_args');
    }
    const recipients = dedupeRecipientKeys(params.recipientKeys);
    const dataKey = (await crypto.randomBytes(32)).slice();
    if (dataKey.length !== 32) throw new Error('dot_kv_encryption_invalid_args');

    const contextHash = (await crypto.sha256(dotKvOwnerContextBytes(key))).slice();
    if (contextHash.length !== 32) throw new Error('dot_kv_encryption_invalid_args');
    const ownerPlain = new Uint8Array(64);
    ownerPlain.set(dataKey, 0);
    ownerPlain.set(contextHash, 32);
    const ownerSlot = crypto.encryptBox(ownerPlain, ownerPublicKey.slice());
    if (ownerSlot.length !== DOT_KV_OWNER_SLOT_BYTES) {
        throw new Error('dot_kv_encryption_invalid_owner_slot');
    }

    const plainBytes = new TextEncoder().encode(JSON.stringify(value));
    const payload = crypto.encryptSecretBox(plainBytes, dataKey);
    const out = new Uint8Array(DOT_KV_HEADER_BYTES + recipients.length * DOT_KV_RECIPIENT_SLOT_BYTES + payload.length);
    out.set(DOT_KV_ENVELOPE_MAGIC, 0);
    out[4] = recipients.length;
    out.set(ownerSlot, 5);

    for (let i = 0; i < recipients.length; i++) {
        const wrappingKey = (await crypto.deriveKey(recipients[i]!, 'Happy KV', [key])).slice();
        const slot = crypto.encryptSecretBox(dataKey, wrappingKey);
        if (slot.length !== DOT_KV_RECIPIENT_SLOT_BYTES) {
            throw new Error('dot_kv_encryption_invalid_recipient_slot');
        }
        out.set(slot, DOT_KV_HEADER_BYTES + i * DOT_KV_RECIPIENT_SLOT_BYTES);
    }

    out.set(payload, DOT_KV_HEADER_BYTES + recipients.length * DOT_KV_RECIPIENT_SLOT_BYTES);
    return encodeBase64Bytes(out);
}

export async function openEncryptedDotKvValue(params: {
    key: string;
    encoded: string;
    crypto?: DotKvOpenCrypto;
    requireEncrypted?: boolean;
    maxPlainBytes?: number;
}): Promise<unknown> {
    const { key, encoded, crypto, maxPlainBytes } = params;
    const requireEncrypted = params.requireEncrypted ?? Boolean(crypto);
    const bytes = decodeBase64Bytes(encoded);

    if (!isEncryptedDotKvBytes(bytes)) {
        if (requireEncrypted) {
            throw new Error('dot_kv_encryption_required');
        }
        if (maxPlainBytes !== undefined && bytes.byteLength > maxPlainBytes) {
            throw new Error('dot_kv_payload_too_large');
        }
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    }

    if (!crypto) {
        throw new Error('dot_kv_decryption_failed');
    }

    const slotCount = bytes[4]!;
    const payloadOffset = DOT_KV_HEADER_BYTES + slotCount * DOT_KV_RECIPIENT_SLOT_BYTES;
    if (slotCount > DOT_KV_MAX_RECIPIENT_SLOTS || bytes.length < payloadOffset + DOT_KV_MIN_PAYLOAD_BYTES) {
        throw new Error('dot_kv_decryption_failed');
    }

    let dataKey: Uint8Array | null = null;
    if (crypto.decryptOwnerBox) {
        const ownerSlot = bytes.slice(5, 5 + DOT_KV_OWNER_SLOT_BYTES);
        const opened = crypto.decryptOwnerBox(ownerSlot);
        if (opened && opened.length === 64) {
            const expectedContext = (await crypto.sha256(dotKvOwnerContextBytes(key))).slice();
            if (bytesEqual(opened.slice(32, 64), expectedContext)) {
                dataKey = opened.slice(0, 32);
            }
        }
    }

    if (!dataKey && crypto.recipientKeys?.length) {
        const uniqueRecipients = dedupeRecipientKeys(crypto.recipientKeys);
        for (const recipientKey of uniqueRecipients) {
            const wrappingKey = (await crypto.deriveKey(recipientKey, 'Happy KV', [key])).slice();
            for (let i = 0; i < slotCount; i++) {
                const start = DOT_KV_HEADER_BYTES + i * DOT_KV_RECIPIENT_SLOT_BYTES;
                const slot = bytes.slice(start, start + DOT_KV_RECIPIENT_SLOT_BYTES);
                const candidate = crypto.decryptSecretBox(slot, wrappingKey);
                if (candidate && candidate.length === 32) {
                    dataKey = candidate.slice();
                    break;
                }
            }
            if (dataKey) break;
        }
    }

    if (!dataKey) {
        throw new Error('dot_kv_decryption_failed');
    }

    const plainBytes = crypto.decryptSecretBox(bytes.slice(payloadOffset), dataKey);
    if (!plainBytes) {
        throw new Error('dot_kv_decryption_failed');
    }
    if (maxPlainBytes !== undefined && plainBytes.byteLength > maxPlainBytes) {
        throw new Error('dot_kv_payload_too_large');
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plainBytes));
}
