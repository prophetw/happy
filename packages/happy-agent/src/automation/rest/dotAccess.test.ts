import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { MetadataStore } from './store';
import { cloneAccess, readAccess, rememberRevocation, writeAccess } from './dotAccess';
import { createGateway } from './gateway';
import { ApiError } from './schema';

function makePublicKey() {
    const { publicKey } = generateKeyPairSync('ed25519');
    return publicKey.export({ type: 'spki', format: 'pem' }).toString();
}

describe('dotAccess cloneAccess and POST /happy-control/v1/dot-access/clone', () => {
    const cleanups: Array<() => Promise<void> | void> = [];

    afterEach(async () => {
        while (cleanups.length) {
            const fn = cleanups.pop()!;
            try { await fn(); } catch { /* ignore cleanup error */ }
        }
    });

    function makeTempDir(prefix = 'dot-access-clone-') {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
        cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
        return dir;
    }

    it('returns copied=false when source is missing or unrestricted, and clones roots+denied losslessly', () => {
        const dir = makeTempDir();
        const store = new MetadataStore(dir);
        const workspaceId = randomUUID();
        const sourceDotId = randomUUID();
        const targetDotId = randomUUID();
        const machineID = 'machine-a';

        expect(cloneAccess(store, 'user-a', { workspaceId, sourceDotId, targetDotId, machineID })).toEqual({
            ok: true,
            copied: false,
            access: { revision: 0, roots: null, denied: [] },
        });
        expect(readAccess(store, 'user-a', { workspaceId, dotId: targetDotId, machineID })).toEqual({
            revision: 0, roots: null, denied: [],
        });

        // Set restriction then clear it back to unrestricted -> still copied=false
        writeAccess(store, 'user-a', { workspaceId, dotId: sourceDotId, machineID, revision: 0, roots: ['/srv/a'] });
        writeAccess(store, 'user-a', { workspaceId, dotId: sourceDotId, machineID, revision: 1, roots: null });
        expect(cloneAccess(store, 'user-a', { workspaceId, sourceDotId, targetDotId, machineID })).toEqual({
            ok: true,
            copied: false,
            access: { revision: 0, roots: null, denied: [] },
        });

        // Restrict with roots and revoked denied directory
        writeAccess(store, 'user-a', { workspaceId, dotId: sourceDotId, machineID, revision: 2, roots: ['/srv/a', '/srv/b'] });
        rememberRevocation(store, 'user-a', { workspaceId, dotId: sourceDotId, machineID }, '/srv/secret');

        const cloned = cloneAccess(store, 'user-a', { workspaceId, sourceDotId, targetDotId, machineID });
        expect(cloned).toEqual({
            ok: true,
            copied: true,
            access: { revision: 1, roots: ['/srv/a', '/srv/b'], denied: ['/srv/secret'] },
        });
        expect(readAccess(store, 'user-a', { workspaceId, dotId: targetDotId, machineID })).toEqual(cloned.access);

        // Idempotent retry returns the same access
        expect(cloneAccess(store, 'user-a', { workspaceId, sourceDotId, targetDotId, machineID })).toEqual(cloned);

        // Conflicting existing target throws 409 DOT_ACCESS_CONFLICT
        const conflictDotId = randomUUID();
        writeAccess(store, 'user-a', { workspaceId, dotId: conflictDotId, machineID, revision: 0, roots: ['/srv/other'] });
        expect(() => cloneAccess(store, 'user-a', { workspaceId, sourceDotId, targetDotId: conflictDotId, machineID }))
            .toThrowError(new ApiError('DOT_ACCESS_CONFLICT', 409));
    });

    it('clones restricted access via gateway HTTP route even while the Worker is offline, enforcing owner auth and conflict checks', async () => {
        const dir = makeTempDir();
        const origin = 'http://127.0.0.1:4173';
        const gateway = createGateway({
            directory: dir,
            origin,
            clients: [],
            workers: [{
                id: 'worker-offline',
                name: 'Offline Machine',
                userID: 'user-a',
                machineID: 'machine-offline',
                protocol: 1,
                publicKey: makePublicKey(),
                methods: ['tasks.create', 'options.list'],
                projects: [],
            }],
            verifyOwner: async auth => {
                if (auth === 'Bearer owner-a') return 'user-a';
                if (auth === 'Bearer owner-b') return 'user-b';
                throw new ApiError('OWNER_AUTH_REQUIRED', 401);
            },
            audit: () => {},
        });
        cleanups.push(() => gateway.app.close());

        const workspaceId = randomUUID();
        const sourceDotId = randomUUID();
        const targetDotId = randomUUID();
        const conflictDotId = randomUUID();
        const machineID = 'machine-offline';

        // Seed source restriction directly in store while Worker is completely offline (never polled)
        writeAccess(gateway.store, 'user-a', { workspaceId, dotId: sourceDotId, machineID, revision: 0, roots: ['/work/repo'] });
        rememberRevocation(gateway.store, 'user-a', { workspaceId, dotId: sourceDotId, machineID }, '/work/private');

        const injectClone = (body: Record<string, unknown>, token = 'Bearer owner-a', withOrigin = true) => gateway.app.inject({
            method: 'POST',
            url: '/happy-control/v1/dot-access/clone',
            headers: {
                authorization: token,
                ...(withOrigin ? { origin } : {}),
                'content-type': 'application/json',
            },
            payload: body,
        });

        // Requires valid owner origin and owner bearer (rejects missing origin & service tokens)
        const noOrigin = await injectClone({ workspaceId, sourceDotId, targetDotId, machineID }, 'Bearer owner-a', false);
        expect(noOrigin.statusCode).toBe(403);
        const serviceAuth = await injectClone({ workspaceId, sourceDotId, targetDotId, machineID }, 'Bearer hsvc1.fake');
        expect(serviceAuth.statusCode).toBe(401);

        // Rejects sourceDotId === targetDotId
        const sameId = await injectClone({ workspaceId, sourceDotId, targetDotId: sourceDotId, machineID });
        expect(sameId.statusCode).toBe(400);
        expect(sameId.json().error.code).toBe('INVALID_REQUEST');

        // Different owner cannot read user-a's source restriction -> copied=false
        const otherUser = await injectClone({ workspaceId, sourceDotId, targetDotId, machineID }, 'Bearer owner-b');
        expect(otherUser.statusCode).toBe(200);
        expect(otherUser.json().data).toEqual({
            ok: true,
            copied: false,
            access: { revision: 0, roots: null, denied: [] },
        });

        // Owner A clones successfully with Worker offline (no hostRead.inspectPath required)
        const first = await injectClone({ workspaceId, sourceDotId, targetDotId, machineID });
        expect(first.statusCode).toBe(200);
        expect(first.json().data).toEqual({
            ok: true,
            copied: true,
            access: { revision: 1, roots: ['/work/repo'], denied: ['/work/private'] },
        });

        // Idempotent retry succeeds with same access
        const second = await injectClone({ workspaceId, sourceDotId, targetDotId, machineID });
        expect(second.statusCode).toBe(200);
        expect(second.json().data).toEqual(first.json().data);

        // Verify GET /dot-access observes the cloned restriction on targetDotId
        const readBack = await gateway.app.inject({
            method: 'GET',
            url: `/happy-control/v1/dot-access?workspaceId=${workspaceId}&dotId=${targetDotId}`,
            headers: { authorization: 'Bearer owner-a', origin },
        });
        expect(readBack.statusCode).toBe(200);
        expect(readBack.json().data.workers[0]).toMatchObject({
            machineID,
            online: false,
            revision: 1,
            roots: ['/work/repo'],
            denied: ['/work/private'],
        });

        // Existing conflicting target returns 409 DOT_ACCESS_CONFLICT
        writeAccess(gateway.store, 'user-a', { workspaceId, dotId: conflictDotId, machineID, revision: 0, roots: [] });
        const conflict = await injectClone({ workspaceId, sourceDotId, targetDotId: conflictDotId, machineID });
        expect(conflict.statusCode).toBe(409);
        expect(conflict.json().error.code).toBe('DOT_ACCESS_CONFLICT');
    });
});
