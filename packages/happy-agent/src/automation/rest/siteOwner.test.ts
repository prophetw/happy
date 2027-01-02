import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGateway } from './gateway';
import { ApiError } from './schema';

describe('GET /happy-control/v1/site-owner', () => {
    const dirs: string[] = [];
    const apps: Array<{ close: () => Promise<void> }> = [];

    afterEach(async () => {
        await Promise.all(apps.splice(0).map(a => a.close()));
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    function startTestGateway(siteOwnerUserID?: string) {
        const dir = mkdtempSync(join(tmpdir(), 'happy-site-owner-'));
        dirs.push(dir);
        const gateway = createGateway({
            directory: dir,
            origin: 'https://127.0.0.1:9443',
            additionalBrowserOrigins: ['http://127.0.0.1:44210'],
            siteOwnerUserID,
            clients: [],
            workers: [], // Hub / external-only mode: no built-in workers required!
            verifyOwner: async authorization => {
                if (authorization === 'Bearer token-owner-a') return 'user_owner_A';
                if (authorization === 'Bearer token-wrong-b') return 'user_wrong_B';
                throw new ApiError('OWNER_AUTH_REQUIRED', 401);
            },
            audit: () => {},
        });
        apps.push(gateway.app);
        return gateway;
    }

    it('returns { isOwner: true } for site owner and { isOwner: false } for other accounts without leaking owner identity, even with no workers', async () => {
        const { app } = startTestGateway('user_owner_A');

        // Same-origin browser GET (Sec-Fetch-Site: same-origin, no Origin header) for actual owner
        const ownerRes = await app.inject({
            method: 'GET',
            url: '/happy-control/v1/site-owner',
            headers: {
                authorization: 'Bearer token-owner-a',
                'sec-fetch-site': 'same-origin',
            },
        });
        expect(ownerRes.statusCode).toBe(200);
        expect(ownerRes.json()).toEqual({ version: 1, ok: true, data: { isOwner: true } });

        // Same-origin browser GET for wrong account -> false, ZERO owner userID leaked!
        const wrongRes = await app.inject({
            method: 'GET',
            url: '/happy-control/v1/site-owner',
            headers: {
                authorization: 'Bearer token-wrong-b',
                origin: 'http://127.0.0.1:44210',
            },
        });
        expect(wrongRes.statusCode).toBe(200);
        const wrongBody = wrongRes.json();
        expect(wrongBody).toEqual({ version: 1, ok: true, data: { isOwner: false } });
        expect(JSON.stringify(wrongBody)).not.toContain('user_owner_A');
    });

    it('rejects unauthenticated requests (401), foreign/missing origins (403), and returns 404 when siteOwnerUserID is unset', async () => {
        const { app } = startTestGateway('user_owner_A');

        const noAuth = await app.inject({
            method: 'GET',
            url: '/happy-control/v1/site-owner',
            headers: { 'sec-fetch-site': 'same-origin' },
        });
        expect(noAuth.statusCode).toBe(401);

        const foreignOrigin = await app.inject({
            method: 'GET',
            url: '/happy-control/v1/site-owner',
            headers: {
                authorization: 'Bearer token-owner-a',
                origin: 'https://evil.example',
            },
        });
        expect(foreignOrigin.statusCode).toBe(403);

        const noOriginNoFetchSite = await app.inject({
            method: 'GET',
            url: '/happy-control/v1/site-owner',
            headers: { authorization: 'Bearer token-owner-a' },
        });
        expect(noOriginNoFetchSite.statusCode).toBe(403);

        const { app: multiTenantApp } = startTestGateway(undefined);
        const unsetRes = await multiTenantApp.inject({
            method: 'GET',
            url: '/happy-control/v1/site-owner',
            headers: {
                authorization: 'Bearer token-owner-a',
                'sec-fetch-site': 'same-origin',
            },
        });
        expect(unsetRes.statusCode).toBe(404);
    });
});
