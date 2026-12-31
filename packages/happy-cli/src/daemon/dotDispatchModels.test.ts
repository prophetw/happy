import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyDotDispatchModelsPolicy, type DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { createDotDispatchModelsReader } from './dotDispatchModels';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
const record = (policy: DotDispatchModelsPolicy, version = 1) =>
    Response.json({ values: [{ key: 'dots:dispatch-models', version, value: encode(policy) }] });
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
        expect(fetchMock.mock.calls[0]![0]).toBe('https://relay.example/v1/kv/bulk');
        expect((fetchMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers.Authorization).toBe('Bearer token-a');
        now = 50;
        await expect(reader.get()).resolves.toEqual(policy);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        now = 150;
        fetchMock.mockResolvedValueOnce(Response.json({ values: [] }));
        await expect(reader.get()).resolves.toEqual(emptyDotDispatchModelsPolicy);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not authorize from a stale in-flight machine read or a failed fresh read', async () => {
        const reader = createDotDispatchModelsReader({ serverUrl: () => 'https://relay.example', token: () => 'demo', machineId: 'mini' });
        const approved = { ...policyFor('codebuddy', 'x').agents[0], approvedModes: ['fullAccess'] };
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockResolvedValueOnce(Response.json({ values: [{ key: 'dots:dispatch-machine:mini', version: 1,
            value: encode({ version: 1, agents: [approved] }) }] }))
            .mockResolvedValueOnce(Response.json({ values: [] })).mockRejectedValueOnce(new Error('offline'));
        const stale = reader.get();
        const launch = reader.get(true);
        expect((await stale)?.agents[0].approvedModes).toEqual(['fullAccess']);
        await expect(launch).resolves.toEqual(emptyDotDispatchModelsPolicy);
        await expect(reader.get(true)).resolves.toBeUndefined();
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

    it('rechecks AGY immediately and never uses cached approval after a failed verification', async () => {
        const owner = policyFor('agy', 'hidden');
        owner.agents[0]!.defaultPermissionMode = 'bypassPermissions';
        const withdrawn = policyFor('agy', 'hidden');
        const fetchMock = vi.fn().mockResolvedValueOnce(record(owner)).mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(record(withdrawn));
        vi.stubGlobal('fetch', fetchMock);
        const reader = createDotDispatchModelsReader({ serverUrl: () => 'https://relay.example', token: () => 'test' });
        await expect(reader.get()).resolves.toEqual(owner);
        await expect(reader.get(true)).resolves.toBeUndefined();
        await expect(reader.get()).resolves.toEqual(owner);
        await expect(reader.get(true)).resolves.toEqual(withdrawn);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('distinguishes failed policy initialization from an account without saved choices', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({ values: [] })));
        const reader = createDotDispatchModelsReader({ machineId: 'mini', serverUrl: () => 'https://relay.example', token: () => 'token-a' });
        await expect(reader.get()).resolves.toBeUndefined();
        await reader.refresh();
        await expect(reader.get()).resolves.toEqual(emptyDotDispatchModelsPolicy);
    });

    it('isolates two workers on one account, including a refresh with a foreign machine record', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        const account = policyFor('claude', 'old'), desktop = policyFor('codebuddy', 'slow');
        desktop.agents[0]!.defaultModel = 'fast';
        const deps = { serverUrl: () => 'https://relay.example', token: () => 'token-a' };
        const mini = createDotDispatchModelsReader({ ...deps, machineId: 'mini' });
        const gpu = createDotDispatchModelsReader({ ...deps, machineId: '4090' });
        const desktopResponse = () => Response.json({ values: [
            { key: 'dots:dispatch-models', version: 6, value: encode(account) },
            { key: 'dots:dispatch-machine:4090', version: 1, value: encode(desktop) },
        ] });
        fetchMock.mockResolvedValueOnce(record(account)).mockResolvedValueOnce(desktopResponse()).mockResolvedValueOnce(desktopResponse());
        const [miniPolicy, gpuPolicy] = await Promise.all([mini.get(), gpu.get()]);
        expect(miniPolicy).toEqual(account);
        expect(gpuPolicy?.agents.find(a => a.agent === 'codebuddy')?.defaultModel).toBeUndefined();
        expect(gpuPolicy?.agents.find(a => a.agent === 'claude')?.hiddenModels).toEqual(['old']);
        await mini.refresh();
        await expect(mini.get()).resolves.toEqual(account);
        await expect(gpu.get()).resolves.toEqual(gpuPolicy);
        expect(fetchMock.mock.calls.map(([, request]) => JSON.parse(String(request?.body)).keys)).toEqual(
            ['mini', '4090', 'mini'].map(id => ['dots:dispatch-models', 'dots:dispatch-model-defaults', 'dots:dispatch-machine:' + id]));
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
