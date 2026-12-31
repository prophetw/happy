import { afterEach, describe, expect, it, vi } from 'vitest';
import { dotDispatchMachineKey, readDotDispatchModels, emptyDotDispatchModelsPolicy, type DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { saveDotDispatchModelsPolicy } from './dotDispatchModelsKv';

const decode = (value: string) => JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
const bulk = (policy?: DotDispatchModelsPolicy) => Response.json({ values: policy ? [{ key: 'dots:dispatch-models',
    version: 9, value: Buffer.from(JSON.stringify(policy)).toString('base64') }] : [] });
const policy: DotDispatchModelsPolicy = { version: 1, agents: [
    { agent: 'codex', hiddenModels: ['gpt-6-sol'], hiddenEfforts: { 'gpt-6.1-sol': ['high'] }, hiddenPermissionModes: [] },
] };

describe('save Dot dispatch models policy', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('writes the versioned account KV record and accepts the saved version', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockResolvedValueOnce(Response.json({ success: true, results: [{ key: 'dots:dispatch-models', version: 8 }] }));
        await expect(saveDotDispatchModelsPolicy('https://relay.example/', 'token-a', 7, policy))
            .resolves.toEqual({ saved: true, current: { policy, version: 8 } });
        const [url, init] = fetchMock.mock.calls[0]!;
        expect(url).toBe('https://relay.example/v1/kv');
        expect(init).toMatchObject({ method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer token-a' }) });
        const body = JSON.parse(String(init!.body));
        expect(body).toEqual({ mutations: [{ key: 'dots:dispatch-models', value: expect.any(String), version: 7 }] });
        expect(decode(body.mutations[0].value)).toEqual(policy);
    });

    it('reports a version conflict with the current saved policy so the draft can be rebased', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        const current = { version: 1, agents: [{ agent: 'claude', hiddenModels: ['default'], hiddenEfforts: {}, hiddenPermissionModes: [] }] };
        fetchMock.mockResolvedValueOnce(Response.json({ success: false, errors: [{ key: 'dots:dispatch-models',
            error: 'version-mismatch', version: 9, value: Buffer.from(JSON.stringify(current)).toString('base64') }] }, { status: 409 }))
            .mockResolvedValueOnce(bulk(current as DotDispatchModelsPolicy));
        await expect(saveDotDispatchModelsPolicy('https://relay.example', 'token-a', 7, policy))
            .resolves.toEqual({ saved: false, current: { policy: current, version: 9 } });
    });

    it('treats an identical concurrent save as success and a missing record as the empty policy', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockResolvedValueOnce(Response.json({ success: false, errors: [{ key: 'dots:dispatch-models',
            error: 'version-mismatch', version: 9, value: Buffer.from(JSON.stringify(policy)).toString('base64') }] }, { status: 409 }))
            .mockResolvedValueOnce(bulk(policy)).mockResolvedValueOnce(Response.json({ success: false, errors: [{ key: 'dots:dispatch-models',
                error: 'version-mismatch', version: -1, value: null }] }, { status: 409 })).mockResolvedValueOnce(bulk());
        await expect(saveDotDispatchModelsPolicy('https://relay.example', 'token-a', 7, policy)).resolves.toMatchObject({ saved: true });
        await expect(saveDotDispatchModelsPolicy('https://relay.example', 'token-a', -1, emptyDotDispatchModelsPolicy))
            .resolves.toEqual({ saved: true, current: { policy: emptyDotDispatchModelsPolicy, version: -1 } });
    });
    it('saves reasoning defaults atomically without changing the schema read by older workers', async () => {
        const mock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ success: true, results: [
            { key: 'dots:dispatch-models', version: 8 }, { key: 'dots:dispatch-model-defaults', version: 1 },
        ] }));
        vi.stubGlobal('fetch', mock);
        const next = { ...policy, agents: policy.agents.map(row => ({ ...row, defaultModel: 'gpt-6.1-sol', defaultEffort: 'low' })) };
        await expect(saveDotDispatchModelsPolicy('https://relay.example', 'token', 7, next, 0)).resolves.toMatchObject({
            saved: true, current: { version: 8, defaultsVersion: 1 },
        });
        const [legacy, defaults] = JSON.parse(String(mock.mock.calls[0][1]?.body)).mutations;
        expect(decode(legacy.value)).toEqual(policy);
        expect(decode(defaults.value).agents).toEqual([{ agent: 'codex', defaultModel: 'gpt-6.1-sol', defaultEffort: 'low' }]);
    });

    it('edits only the target machine, checks the readback, and restores inheritance independently', async () => {
        const account = (await bulk(policy).json()).values[0];
        const records = new Map([[account.key, account]]);
        const mock = vi.fn<typeof fetch>(async (url, init) => {
            const { keys, mutations } = JSON.parse(String(init?.body));
            if (String(url).endsWith('/bulk')) return Response.json({ values: keys.map((k: string) => records.get(k)).filter(Boolean) });
            expect(mutations).toHaveLength(1);
            const [item] = mutations;
            if ((records.get(item.key)?.version ?? -1) !== item.version) return Response.json({}, { status: 409 });
            records.set(item.key, { ...item, version: item.version + 1 });
            return Response.json({ success: true, results: [{ key: item.key, version: item.version + 1 }] });
        });
        vi.stubGlobal('fetch', mock);
        const save = (id: string, version: number, next: DotDispatchModelsPolicy | null) =>
            saveDotDispatchModelsPolicy('https://relay.example', 'token', version, next, undefined, id);
        const read = (id: string) => readDotDispatchModels('https://relay.example', 'token', undefined, id);
        expect(await read('mini')).toMatchObject({ inherited: true, version: -1, policy });
        expect(await save('mini', -1, emptyDotDispatchModelsPolicy)).toMatchObject({
            saved: true, current: { machineId: 'mini', inherited: false, version: 0, machinePolicy: emptyDotDispatchModelsPolicy },
        });
        const buddy = { version: 1 as const, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {}, defaultEffort: 'max' }] };
        expect(await save('other', -1, buddy)).toMatchObject({ saved: true, current: { machinePolicy: buddy } });
        expect(await save('mini', -1, policy)).toMatchObject({ saved: false, current: { machineId: 'mini', version: 0 } });
        expect(await save('mini', 0, null)).toMatchObject({ saved: true, current: { inherited: true, version: 1, policy } });
        expect(decode(records.get(dotDispatchMachineKey('mini')).value)).toBeNull();
        expect(await read('other')).toMatchObject({ machinePolicy: buddy, version: 0 });
        expect(records.get(account.key)).toEqual(account);
    });

    it('rejects a receipt for another machine', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: true, results: [
            { key: dotDispatchMachineKey('other'), version: 1 },
        ] })));
        await expect(saveDotDispatchModelsPolicy('https://relay.example', 'token', -1, policy, undefined, 'mini'))
            .rejects.toThrow('dot_dispatch_models_save_failed');
    });
});
