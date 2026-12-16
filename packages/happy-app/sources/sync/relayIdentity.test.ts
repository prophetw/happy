import { beforeEach, describe, expect, it, vi } from 'vitest';
import sodium from 'libsodium-wrappers';

const mocks = vi.hoisted(() => ({
    identityCache: new Map<string, any>(),
}));

vi.mock('expo-crypto', () => ({
    getRandomBytes: (len: number) => new Uint8Array(len).fill(7),
}));
vi.mock('./apiSocket', () => ({
    getHappyClientId: () => 'web/test',
}));
vi.mock('./serverConfig', () => ({
    getVerifiedRelayIdentity: (url: string, accountId: string) => mocks.identityCache.get(`${url}|${accountId}`) ?? null,
    setVerifiedRelayIdentity: (url: string, identity: any) => { mocks.identityCache.set(`${url}|${identity.accountId}`, identity); },
}));

import {
    isSameVerifiedRelay,
    probeRelayEndpoint,
    RelayIdentityError,
    resolveCurrentRelayIdentity,
    verifyRelayIdentityProof,
} from './relayIdentity';

function b64url(input: string | Uint8Array): string {
    return Buffer.from(input).toString('base64url');
}

function makeFakeBearer(sub: string): string {
    return `${b64url(JSON.stringify({ alg: 'EdDSA' }))}.${b64url(JSON.stringify({ sub }))}.${b64url(new Uint8Array(64))}`;
}

function makeProof(
    keypair: { publicKey: Uint8Array; privateKey: Uint8Array },
    overrides: Partial<{ alg: string; iss: string; sub: string; relayId: string; challenge: string; iat: number; exp: number }> = {},
) {
    const header = b64url(JSON.stringify({ alg: overrides.alg ?? 'EdDSA' }));
    const payload = b64url(JSON.stringify({
        iss: overrides.iss ?? 'happy-relay-identity',
        sub: overrides.sub ?? 'acct-1',
        relayId: overrides.relayId ?? 'relay-uuid-12345678',
        challenge: overrides.challenge ?? 'challenge-abc',
        iat: overrides.iat ?? 1000,
        exp: overrides.exp ?? 1060,
    }));
    const sig = sodium.crypto_sign_detached(Buffer.from(`${header}.${payload}`, 'utf8'), keypair.privateKey);
    return `${header}.${payload}.${b64url(sig)}`;
}

describe('Relay instance identity verification', () => {
    let keypairA: { publicKey: Uint8Array; privateKey: Uint8Array };
    let keypairB: { publicKey: Uint8Array; privateKey: Uint8Array };

    beforeEach(async () => {
        await sodium.ready;
        mocks.identityCache.clear();
        vi.restoreAllMocks();
        keypairA = sodium.crypto_sign_seed_keypair(new Uint8Array(32).fill(11));
        keypairB = sodium.crypto_sign_seed_keypair(new Uint8Array(32).fill(22));
    });

    it('accepts a valid Ed25519 challenge-bound proof', () => {
        const proof = makeProof(keypairA);
        const verified = verifyRelayIdentityProof({
            version: 1,
            relayId: 'relay-uuid-12345678',
            publicKey: b64url(keypairA.publicKey),
            accountId: 'acct-1',
            proof,
        }, 'challenge-abc', 'acct-1');
        expect(verified).toEqual({
            relayId: 'relay-uuid-12345678',
            publicKey: b64url(keypairA.publicKey),
            accountId: 'acct-1',
        });
    });

    it('returns null for legacy servers that omit identity', () => {
        expect(verifyRelayIdentityProof(undefined, 'challenge-abc', 'acct-1')).toBeNull();
    });

    it('rejects forged signatures, replayed challenges, wrong issuer, and mismatched account or relayId', () => {
        const pubA = b64url(keypairA.publicKey);
        const base = { version: 1, relayId: 'relay-uuid-12345678', publicKey: pubA, accountId: 'acct-1' };

        // Signed by attacker keypairB while claiming keypairA's publicKey
        expect(() => verifyRelayIdentityProof({ ...base, proof: makeProof(keypairB) }, 'challenge-abc', 'acct-1'))
            .toThrow(RelayIdentityError);
        // Replayed challenge
        expect(() => verifyRelayIdentityProof({ ...base, proof: makeProof(keypairA, { challenge: 'old-challenge' }) }, 'challenge-abc', 'acct-1'))
            .toThrow(RelayIdentityError);
        // Wrong issuer (e.g. replaying a normal 'handy' auth token)
        expect(() => verifyRelayIdentityProof({ ...base, proof: makeProof(keypairA, { iss: 'handy' }) }, 'challenge-abc', 'acct-1'))
            .toThrow(RelayIdentityError);
        // Mismatched sub / accountId
        expect(() => verifyRelayIdentityProof({ ...base, proof: makeProof(keypairA, { sub: 'acct-2' }) }, 'challenge-abc', 'acct-1'))
            .toThrow(RelayIdentityError);
        // Self-reported relayId without matching signed relayId
        expect(() => verifyRelayIdentityProof({ ...base, proof: makeProof(keypairA, { relayId: 'other-relay-9999' }) }, 'challenge-abc', 'acct-1'))
            .toThrow(RelayIdentityError);
        // Missing proof on non-legacy identity object
        expect(() => verifyRelayIdentityProof({ ...base }, 'challenge-abc', 'acct-1'))
            .toThrow(RelayIdentityError);
    });

    it('treats two endpoints as the same Relay only when relayId, publicKey, and accountId all match', () => {
        const pubA = b64url(keypairA.publicKey);
        const pubB = b64url(keypairB.publicKey);
        const id1 = { relayId: 'relay-1', publicKey: pubA, accountId: 'acct-1' };
        expect(isSameVerifiedRelay(id1, { ...id1 })).toBe(true);
        expect(isSameVerifiedRelay(id1, { ...id1, relayId: 'relay-2' })).toBe(false);
        expect(isSameVerifiedRelay(id1, { ...id1, publicKey: pubB })).toBe(false);
        expect(isSameVerifiedRelay(id1, { ...id1, accountId: 'acct-2' })).toBe(false);
        expect(isSameVerifiedRelay(id1, null)).toBe(false);
        expect(isSameVerifiedRelay(null, id1)).toBe(false);
    });

    it('probes /v1/relay with a fresh challenge and caches verified identity for offline fallback', async () => {
        const expectedChallenge = b64url(new Uint8Array(32).fill(7));
        const pubA = b64url(keypairA.publicKey);
        const token = makeFakeBearer('acct-1');
        const fetchMock = vi.fn(async (url: string) => {
            expect(url).toBe(`https://relay-a.test/home-relay/v1/relay?challenge=${expectedChallenge}`);
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    liveSwitch: 1,
                    identity: {
                        version: 1,
                        relayId: 'relay-uuid-12345678',
                        publicKey: pubA,
                        accountId: 'acct-1',
                        proof: makeProof(keypairA, { challenge: expectedChallenge }),
                    },
                }),
            };
        });
        vi.stubGlobal('fetch', fetchMock);

        const probed = await probeRelayEndpoint('https://relay-a.test/home-relay/', token);
        expect(probed.identity).toEqual({ relayId: 'relay-uuid-12345678', publicKey: pubA, accountId: 'acct-1' });

        // Simulate old URL becoming unreachable later: resolveCurrentRelayIdentity falls back to cached verified identity
        vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
        const cached = await resolveCurrentRelayIdentity('https://relay-a.test/home-relay', token);
        expect(cached).toEqual(probed.identity);

        // If old URL responds with a tampered proof, do NOT fall back to cache — fail closed!
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                liveSwitch: 1,
                identity: {
                    version: 1,
                    relayId: 'relay-uuid-12345678',
                    publicKey: pubA,
                    accountId: 'acct-1',
                    proof: makeProof(keypairB, { challenge: expectedChallenge }),
                },
            }),
        })));
        await expect(resolveCurrentRelayIdentity('https://relay-a.test/home-relay', token)).rejects.toThrow(RelayIdentityError);
    });
});
