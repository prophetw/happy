import { expect, it, vi } from 'vitest';
import { SessionEncryption } from './sessionEncryption';
import { EncryptionCache } from './encryptionCache';

it('does not cache a failed decryption, then caches the recovered message', async () => {
    const cache = new EncryptionCache();
    const content = { role: 'user', content: { type: 'text', text: 'fixture' } };
    const decrypt = vi.fn().mockResolvedValueOnce([null]).mockResolvedValueOnce([content]);
    const key = new SessionEncryption('a', { decrypt, encrypt: vi.fn() }, cache);
    const record = { id: 'm1', seq: 1, localId: null, createdAt: 1, updatedAt: 1,
        content: { t: 'encrypted' as const, c: 'AA==' } };
    expect(await key.decryptMessage(record)).toBeNull();
    expect(cache.getCachedMessage(record.id)).toBeFalsy();
    expect((await key.decryptMessage(record))?.content).toEqual(content);
    expect((await key.decryptMessage(record))?.content).toEqual(content);
    expect(decrypt).toHaveBeenCalledTimes(2);
});
