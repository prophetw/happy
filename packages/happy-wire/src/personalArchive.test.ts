import { describe, expect, it } from 'vitest';
import {
    HpaArchiveWriter,
    readAndVerifyHpaArchive,
    sanitizeArchiveEntryPath,
    sha256Hex,
} from './personalArchive';

function concatBytes(chunks: Uint8Array[]): Uint8Array {
    const total = chunks.reduce((s, c) => s + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

describe('HPA1 streaming personal archive', () => {
    it('streams multi-chunk archives and verifies every file SHA-256 end-to-end', async () => {
        const outChunks: Uint8Array[] = [];
        const writer = await HpaArchiveWriter.create({
            passphrase: 'correct-horse-battery-staple',
            iterations: 10_000, // fast in unit tests; production defaults to 310_000
            chunkSize: 64 * 1024,
            sink: async chunk => { outChunks.push(chunk.slice()); },
        });

        const largeBinary = new Uint8Array(250 * 1024 + 137);
        for (let i = 0; i < largeBinary.length; i++) largeBinary[i] = (i * 31 + 7) & 0xff;
        const largeHash = await sha256Hex(largeBinary);

        await writer.addFile('knowledge/dots.json', JSON.stringify([{ id: 'dot-1', name: '财务助手' }]));
        await writer.addFile('attachments/s1/large.bin', largeBinary);
        await writer.addFile('empty.txt', new Uint8Array(0));
        await writer.finalize({
            archiveId: 'arch-test-1',
            exportedAt: '2027-01-02T00:00:00.000Z',
            sourceServer: 'https://dot.example.com/home-relay',
            accountFingerprint: 'a'.repeat(64),
            counts: {
                sessions: 1, messages: 2, kv: 3, artifacts: 1, workspaces: 1,
                dots: 1, plans: 1, dotMemories: 1, userMemories: 1, tasks: 1, attachments: 1, omissions: 0,
            },
        });

        const archive = concatBytes(outChunks);
        expect(outChunks.length).toBeGreaterThan(5); // multiple encrypted chunks emitted

        const extracted = new Map<string, Uint8Array>();
        // Feed via irregular async stream chunks to verify streaming TAR/frame boundaries.
        async function* irregularStream() {
            for (let i = 0; i < archive.length; i += 1777) {
                yield archive.subarray(i, Math.min(archive.length, i + 1777));
            }
        }
        const verified = await readAndVerifyHpaArchive({
            source: irregularStream(),
            passphrase: 'correct-horse-battery-staple',
            onEntry: ({ path, bytes }) => { extracted.set(path, bytes); },
        });

        expect(verified.manifest.archiveId).toBe('arch-test-1');
        expect(verified.manifest.files.length).toBe(3);
        expect(await sha256Hex(extracted.get('attachments/s1/large.bin')!)).toBe(largeHash);
        expect(extracted.get('empty.txt')!.byteLength).toBe(0);
    });

    it('rejects wrong passphrase, 1-byte tamper, truncation, and trailing garbage', async () => {
        const chunks: Uint8Array[] = [];
        const writer = await HpaArchiveWriter.create({
            passphrase: 'strong-passphrase-123',
            iterations: 10_000,
            chunkSize: 16 * 1024,
            sink: async c => { chunks.push(c.slice()); },
        });
        await writer.addFile('knowledge/plans.json', '{"ok":true}');
        await writer.finalize({
            archiveId: 'arch-neg-1',
            exportedAt: '2027-01-02T00:00:00.000Z',
            sourceServer: 'https://dot.example.com/home-relay',
            accountFingerprint: 'b'.repeat(64),
            counts: {
                sessions: 0, messages: 0, kv: 0, artifacts: 0, workspaces: 0,
                dots: 0, plans: 1, dotMemories: 0, userMemories: 0, tasks: 0, attachments: 0, omissions: 0,
            },
        });
        const archive = concatBytes(chunks);

        // Wrong passphrase
        await expect(readAndVerifyHpaArchive({
            source: archive,
            passphrase: 'wrong-passphrase-123',
            onEntry: () => {},
        })).rejects.toThrow('hpa_decryption_failed');

        // 1-byte ciphertext tamper
        const tampered = archive.slice();
        tampered[80] ^= 0x01;
        await expect(readAndVerifyHpaArchive({
            source: tampered,
            passphrase: 'strong-passphrase-123',
            onEntry: () => {},
        })).rejects.toThrow('hpa_decryption_failed');

        // Truncated (drops authenticated EOF chunk)
        const truncated = archive.slice(0, archive.length - 24);
        await expect(readAndVerifyHpaArchive({
            source: truncated,
            passphrase: 'strong-passphrase-123',
            onEntry: () => {},
        })).rejects.toThrow('hpa_truncated_archive');

        // Trailing unauthenticated byte after EOF
        const trailing = new Uint8Array(archive.length + 1);
        trailing.set(archive, 0);
        trailing[archive.length] = 0x42;
        await expect(readAndVerifyHpaArchive({
            source: trailing,
            passphrase: 'strong-passphrase-123',
            onEntry: () => {},
        })).rejects.toThrow('hpa_trailing_data');
    });

    it('rejects path traversal in entry paths', () => {
        expect(() => sanitizeArchiveEntryPath('../etc/passwd')).toThrow('hpa_unsafe_path');
        expect(() => sanitizeArchiveEntryPath('a/../b')).toThrow('hpa_unsafe_path');
        expect(() => sanitizeArchiveEntryPath('a\\..\\b')).toThrow('hpa_unsafe_path');
        expect(() => sanitizeArchiveEntryPath('a/\0b')).toThrow('hpa_unsafe_path');
        expect(sanitizeArchiveEntryPath('/knowledge/dots.json')).toBe('knowledge/dots.json');
    });
});
