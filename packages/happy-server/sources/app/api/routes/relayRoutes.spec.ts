import { beforeEach, describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import * as privacyKit from 'privacy-kit';
import tweetnacl from 'tweetnacl';
import type { Fastify } from '../types';

const { records, table, simpleCache, authMocks } = vi.hoisted(() => {
    const records = new Map<string, any>();
    const cacheStore = new Map<string, string>();
    const table = {
        findUnique: vi.fn(async ({ where }: any) => records.get(where.id) ?? null),
        create: vi.fn(async ({ data }: any) => {
            const record = { ...data, seq: 0, metadataVersion: 0, agentStateVersion: 0 };
            records.set(data.id, record);
            return record;
        }),
        update: vi.fn(async ({ where, data }: any) => {
            const previous = records.get(where.id);
            const record = { ...previous, ...data, metadataVersion: previous.metadataVersion + 1, agentStateVersion: previous.agentStateVersion + 1 };
            records.set(where.id, record);
            return record;
        }),
    };
    const simpleCache = {
        findUnique: vi.fn(async ({ where }: any) => {
            const value = cacheStore.get(where.key);
            return value !== undefined ? { key: where.key, value } : null;
        }),
        create: vi.fn(async ({ data }: any) => {
            cacheStore.set(data.key, data.value);
            return { key: data.key, value: data.value };
        }),
        clear: () => cacheStore.clear(),
    };
    const authMocks = {
        getRelayIdentityPublicKey: vi.fn<() => string | null>(() => null),
        createRelayIdentityProof: vi.fn<(userId: string, relayId: string, challenge: string) => Promise<string>>(),
    };
    return { records, table, simpleCache, authMocks };
});
vi.mock('@/storage/db', () => ({ db: { $transaction: (run: any) => run({ session: table }), simpleCache } }));
vi.mock('@/app/auth/auth', () => ({ auth: authMocks }));
vi.mock('@/storage/seq', () => ({ allocateUserSeq: async () => 1 }));
vi.mock('@/app/events/eventRouter', () => ({ eventRouter: { emitUpdate: vi.fn() }, buildNewSessionUpdate: (session: any) => session }));
vi.mock('@/app/presence/sessionCache', () => ({ activityCache: { resumeSessionUpdates: vi.fn() } }));
import { relayRoutes, resetRelayInstanceIdCacheForTest } from './relayRoutes';

const payload = { metadata: 'encrypted-metadata', agentState: 'encrypted-permission-request', dataEncryptionKey: null };
async function injectRoute(opts: { method: 'GET' | 'PUT'; url: string; payload?: unknown; accountId?: string }) {
    const app = fastify().withTypeProvider() as unknown as Fastify;
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('authenticate', async (req: any) => { req.userId = opts.accountId ?? 'owner'; });
    relayRoutes(app);
    const response = await app.inject({ method: opts.method, url: opts.url, payload: opts.payload as any });
    await app.close();
    return response;
}
async function request(accountId = 'owner') {
    return injectRoute({ method: 'PUT', url: '/v1/relay/sessions/live-session', payload, accountId });
}

describe('relay instance identity endpoint', () => {
    beforeEach(() => {
        records.clear();
        simpleCache.clear();
        resetRelayInstanceIdCacheForTest();
        vi.clearAllMocks();
        authMocks.getRelayIdentityPublicKey.mockReturnValue(null);
    });

    it('returns a cross-restart persistent relayId and verifiable Ed25519 proof bound to challenge and account', async () => {
        const generator = await privacyKit.createEphemeralTokenGenerator({
            service: 'happy-relay-identity',
            seed: 'unit-test-master-secret',
            ttl: 60_000,
        });
        const pubB64 = Buffer.from(generator.publicKey).toString('base64url');
        authMocks.getRelayIdentityPublicKey.mockReturnValue(pubB64);
        authMocks.createRelayIdentityProof.mockImplementation((userId, relayId, challenge) =>
            generator.new({ user: userId, extras: { relayId, challenge } }));

        const challenge1 = 'challenge_token_1234567890abcdef';
        const res1 = await injectRoute({ method: 'GET', url: `/v1/relay?challenge=${challenge1}`, accountId: 'acct-1' });
        expect(res1.statusCode).toBe(200);
        const body1 = res1.json();
        expect(body1.liveSwitch).toBe(1);
        expect(body1.identity).toMatchObject({
            version: 1,
            publicKey: pubB64,
            accountId: 'acct-1',
        });
        expect(typeof body1.identity.relayId).toBe('string');
        expect(typeof body1.identity.proof).toBe('string');

        // Verify the Ed25519 JWT signature directly
        const [h, p, s] = body1.identity.proof.split('.');
        expect(tweetnacl.sign.detached.verify(
            new Uint8Array(Buffer.from(`${h}.${p}`, 'utf8')),
            new Uint8Array(Buffer.from(s, 'base64url')),
            new Uint8Array(Buffer.from(pubB64, 'base64url')),
        )).toBe(true);
        const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
        expect(claims).toMatchObject({
            iss: 'happy-relay-identity',
            sub: 'acct-1',
            relayId: body1.identity.relayId,
            challenge: challenge1,
        });

        // Simulate process restart: clear in-memory cache and confirm DB-backed relayId is identical
        resetRelayInstanceIdCacheForTest();
        const res2 = await injectRoute({ method: 'GET', url: '/v1/relay', accountId: 'acct-1' });
        expect(res2.statusCode).toBe(200);
        const body2 = res2.json();
        expect(body2.identity.relayId).toBe(body1.identity.relayId);
        expect(body2.identity.proof).toBeUndefined();
    });

    it('rejects malformed challenge query parameters', async () => {
        const res = await injectRoute({ method: 'GET', url: '/v1/relay?challenge=short' });
        expect(res.statusCode).toBe(400);
    });
});

describe('registering a live session on another relay', () => {
    beforeEach(() => { records.clear(); vi.clearAllMocks(); });
    it('preserves the session identity and outstanding permission state without copying history', async () => {
        const response = await request();
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ id: 'live-session', seq: 0, metadataVersion: 0, agentStateVersion: 0 });
        expect(records.get('live-session')).toMatchObject({ accountId: 'owner', ...payload, dataEncryptionKey: undefined });
    });
    it('does not replace a different account’s session', async () => {
        records.set('live-session', { id: 'live-session', accountId: 'someone-else' });
        const response = await request();
        expect(response.statusCode).toBe(409);
        expect(table.update).not.toHaveBeenCalled();
    });
    it('refreshes the live snapshot when switching back without deleting messages', async () => {
        records.set('live-session', { id: 'live-session', accountId: 'owner', seq: 23, metadataVersion: 5, agentStateVersion: 8 });
        const response = await request();
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ id: 'live-session', seq: 23, metadataVersion: 6, agentStateVersion: 9 });
    });
});
