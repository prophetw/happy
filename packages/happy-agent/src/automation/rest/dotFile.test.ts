import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import { afterEach, expect, it } from 'vitest';
import { deriveKey } from '../../encryption';
import { hash } from '../journal';
import { resolveDotFile, sweepDotFiles } from './dotFile';
import { createDaemonTransport } from './daemonTransport';
import type { QueueTask } from './taskQueue';

const binding = { workspaceId: randomUUID(), dotId: randomUUID() };
const keys = [randomBytes(32), randomBytes(32)];
const id = randomUUID(), ref = 'happy-file:source/' + id;
const dir = mkdtempSync(join(tmpdir(), 'dot-file-'));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function envelope(bytes: Buffer) {
    const seal = (data: Buffer, key: Uint8Array) => {
        const nonce = randomBytes(24);
        return Buffer.concat([nonce, nacl.secretbox(data, nonce, key)]);
    };
    const key = randomBytes(32);
    const name = Buffer.from('中文原件.zip');
    return Buffer.concat([Buffer.from([1, keys.length]), ...keys.map(k => seal(key, deriveKey(k, 'Happy Dot File',
        [binding.workspaceId, binding.dotId, 'source', id]))),
        seal(Buffer.concat([Buffer.from([0, name.length]), name, bytes]), key)]);
}

it('fetches through authenticated Relay on another machine, retries and isolates task sessions', async () => {
    const bytes = randomBytes(6 * 1024 * 1024 + 37);
    const body = envelope(bytes);
    let attempts = 0;
    const server = createServer((req, res) => {
        if (req.url !== '/v1/sessions/source/attachments/' + id + '.enc' || req.headers.authorization !== 'Bearer example')
            return res.writeHead(403).end();
        if (++attempts === 1) return req.socket.destroy();
        return res.end(body);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error();
        const transport = createDaemonTransport({
            serverUrl: 'http://127.0.0.1:' + address.port, token: 'example',
            machine: () => ({ encryption: { key: keys[1], variant: 'dataKey' } }) as any,
            sessions: () => [], control: async () => ({}),
        });
        const send = (s: string) => transport.resolveDotFile!(ref, binding, dir, s);
        const text = await send('a');
        expect(attempts).toBe(2);
        const path = join(dir, 'dot-files', hash('a'), id);
        expect(text).toContain(path);
        expect(text).not.toContain(ref);
        expect(text).toContain('中文原件.zip');
        expect(statSync(path).size).toBe(bytes.length);
        expect(statSync(path).mode & 0o777).toBe(0o400);
        const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
        expect(sha(readFileSync(path))).toBe(sha(bytes));
        expect(await send('a')).toBe(text);
        expect(await send('b')).not.toContain(path);
    } finally { server.close(); }
}, 20000);

it('rejects wrong Dot, session, machine, tampering and traversal', async () => {
    const bytes = envelope(randomBytes(100));
    const open = (text = ref, key = keys[0], dot = binding) =>
        resolveDotFile(text, dot, key, async () => bytes, dir, 'a');
    await expect(open(ref, randomBytes(32))).rejects.toThrow();
    await expect(open(ref, keys[0], { ...binding, dotId: randomUUID() })).rejects.toThrow();
    await expect(open(ref.replace('source', 'other'))).rejects.toThrow();
    await expect(open(ref.replace('source', '..'))).rejects.toThrow();
    bytes[bytes.length - 1] ^= 1;
    await expect(open()).rejects.toThrow();
    expect(existsSync(join(dir, 'dot-files'))).toBe(false);
});

it('retains queued, running, sleeping and retrying sessions, then reclaims settled copies', async () => {
    await resolveDotFile(ref, binding, keys[0], async () => envelope(Buffer.alloc(0)), dir, 'a');
    const path = join(dir, 'dot-files', hash('a'));
    utimesSync(path, 1, 1);
    const settled = { sessionID: 'a', state: 'completed', endedAt: 1000 } as QueueTask;
    for (const task of [{ state: 'queued' }, { state: 'blocked' }, { state: 'running' }, { sleepLease: {} }, { endedAt: Date.now() }]) {
        sweepDotFiles(dir, [settled, { ...settled, ...task } as QueueTask], Date.now());
        expect(existsSync(path)).toBe(true);
    }
    sweepDotFiles(dir, [settled], Date.now());
    expect(existsSync(path)).toBe(false);
});
