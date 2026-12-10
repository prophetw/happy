import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyDotDispatchModelsPolicy, type DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { createDotDispatchModelsReader } from './dotDispatchModels';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
const record = (policy: DotDispatchModelsPolicy, version = 1) =>
    Response.json({ key: 'dots:dispatch-models', version, value: encode(policy) });
const policyFor = (agent: string, model: string): DotDispatchModelsPolicy => ({
    version: 1, agents: [{ agent, hiddenModels: [model], hiddenEfforts: {}, hiddenPermissionModes: [] }],
});

describe('account Dot dispatch policy reader', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('reads with this daemon account token, caches briefly and treats a missing record as "offer everything"', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        let now = 0;
        const policy = policyFor('codex', 'gpt-6-sol');
        fetchMock.mockResolvedValueOnce(record(policy));
        const reader = createDotDispatchModelsReader({
            serverUrl: () => 'https://relay.example/', token: () => 'token-a', now: () => now, ttlMs: 100,
        });
        await expect(reader.get()).resolves.toEqual(policy);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]![0]).toBe('https://relay.example/v1/kv/dots%3Adispatch-models');
        expect((fetchMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers.Authorization).toBe('Bearer token-a');
        now = 50;
        await expect(reader.get()).resolves.toEqual(policy);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        now = 150;
        fetchMock.mockResolvedValueOnce(Response.json({ error: 'Key not found' }, { status: 404 }));
        await expect(reader.get()).resolves.toEqual(emptyDotDispatchModelsPolicy);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('keeps the last known policy through a relay error and re-reads under a different account', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        let now = 0, token = 'token-a';
        const policyA = policyFor('codex', 'gpt-6-sol');
        fetchMock.mockResolvedValueOnce(record(policyA));
        const reader = createDotDispatchModelsReader({
            serverUrl: () => 'https://relay.example', token: () => token, now: () => now, ttlMs: 100,
        });
        await expect(reader.get()).resolves.toEqual(policyA);

        now = 200;
        fetchMock.mockRejectedValueOnce(new Error('relay offline'));
        await expect(reader.get()).resolves.toEqual(policyA);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        token = 'token-b';
        const policyB = policyFor('claude', 'default');
        fetchMock.mockResolvedValueOnce(record(policyB));
        await expect(reader.get()).resolves.toEqual(policyB);
        expect((fetchMock.mock.calls.at(-1)![1] as { headers: Record<string, string> }).headers.Authorization).toBe('Bearer token-b');
    });

    it('keeps two account readers isolated even when requests overlap', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        const owner = policyFor('codex', 'gpt-6-sol'), other = policyFor('codex', 'gpt-6-luna');
        let resolveOwner!: (value: Response) => void, resolveOther!: (value: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOwner = resolve; }))
            .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOther = resolve; }));
        const ownerReader = createDotDispatchModelsReader({ serverUrl: () => 'https://relay.example', token: () => 'token-a' });
        const otherReader = createDotDispatchModelsReader({ serverUrl: () => 'https://relay.example', token: () => 'token-b' });
        const ownerRead = ownerReader.get(), otherRead = otherReader.get();
        resolveOther(record(other));
        resolveOwner(record(owner));
        await expect(otherRead).resolves.toEqual(other);
        await expect(ownerRead).resolves.toEqual(owner);
    });
});
