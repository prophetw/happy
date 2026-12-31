import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    decodeDotDispatchModels,
    DOT_DISPATCH_MODELS_KEY,
    DOT_DISPATCH_DEFAULTS_KEY,
    dotDispatchDefaultPermissionMode,
    dotDispatchMachineKey,
    dotDispatchModelsHasHiding,
    dotDispatchModelsPolicySchema,
    emptyDotDispatchModelsPolicy,
    hiddenDotDispatchEfforts,
    hiddenDotDispatchModels,
    hiddenDotDispatchPermissionModes,
    readDotDispatchModels,
    type DotDispatchModelsPolicy,
} from './dotDispatchModels';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

describe('dot dispatch models policy', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('round-trips hidden models, per-model efforts and permission modes while preserving unknown fields rejection', () => {
        const policy: DotDispatchModelsPolicy = {
            version: 1 as const,
            agents: [
                { agent: 'codex', hiddenModels: ['gpt-6-luna'], hiddenEfforts: { 'gpt-6-sol': ['ultra', 'max'] }, hiddenPermissionModes: ['yolo'], defaultPermissionMode: 'read-only' },
                { agent: 'claude', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: [] },
            ],
        };
        expect(decodeDotDispatchModels(encode(policy))).toEqual(policy);
        expect(hiddenDotDispatchModels(policy, 'codex')).toEqual(new Set(['gpt-6-luna']));
        expect(hiddenDotDispatchEfforts(policy, 'codex', 'gpt-6-sol')).toEqual(new Set(['ultra', 'max']));
        expect(hiddenDotDispatchEfforts(policy, 'codex', 'gpt-6.1-sol')).toEqual(new Set());
        expect(hiddenDotDispatchPermissionModes(policy, 'codex')).toEqual(new Set(['yolo']));
        expect(hiddenDotDispatchPermissionModes(policy, 'claude')).toEqual(new Set());
        expect(hiddenDotDispatchPermissionModes(policy, 'agy')).toEqual(new Set());
        expect(dotDispatchDefaultPermissionMode(policy, 'codex')).toBe('read-only');
        expect(dotDispatchDefaultPermissionMode(policy, 'claude')).toBeUndefined();
        expect(dotDispatchDefaultPermissionMode(undefined, 'codex')).toBeUndefined();
        expect(dotDispatchModelsHasHiding(policy)).toBe(true);
        expect(dotDispatchModelsHasHiding(emptyDotDispatchModelsPolicy)).toBe(false);
        expect(dotDispatchModelsHasHiding(undefined)).toBe(false);
        expect(dotDispatchModelsPolicySchema.safeParse({ ...policy, extra: true }).success).toBe(false);
        expect(dotDispatchModelsPolicySchema.safeParse({ version: 2, agents: [] }).success).toBe(false);
        expect(dotDispatchModelsPolicySchema.safeParse({ version: 1 }).success).toBe(true);
        expect(() => decodeDotDispatchModels(encode({ version: 1, agents: [{ agent: 'x', hiddenModels: [1] }] }))).toThrow();
        // Records written before permission modes existed still decode as "all visible".
        expect(decodeDotDispatchModels(encode({ version: 1, agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {} }] })))
            .toEqual({ version: 1, agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: [] }] });
        // A row may carry only the default permission override.
        expect(decodeDotDispatchModels(encode({ version: 1, agents: [{ agent: 'codex', defaultPermissionMode: 'auto' }] })))
            .toEqual({ version: 1, agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: [], defaultPermissionMode: 'auto' }] });
    });

    it('keeps account model preferences even with a machine permission record and preserves CAS on reset', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        const account = [
            { key: DOT_DISPATCH_MODELS_KEY, version: 6, value: encode({ version: 1, agents: [{ agent: 'claude', hiddenModels: ['old'] }] }) },
            { key: DOT_DISPATCH_DEFAULTS_KEY, version: 4, value: encode({ version: 1, agents: [{ agent: 'claude', defaultModel: 'fast' }] }) },
        ];
        const accountPolicy = { version: 1, agents: [{ agent: 'claude', hiddenModels: ['old'], hiddenEfforts: {}, hiddenPermissionModes: [], defaultModel: 'fast' }] };
        const key = dotDispatchMachineKey('machine-a');
        const read = () => readDotDispatchModels('https://relay.example', 'token', undefined, 'machine-a');
        fetchMock.mockResolvedValueOnce(Response.json({ values: account }))
            .mockResolvedValueOnce(Response.json({ values: [...account, { key, version: 1, value: encode(emptyDotDispatchModelsPolicy) }] }))
            .mockResolvedValueOnce(Response.json({ values: [...account, { key, version: 2, value: encode(null) }] }));
        const inherited = { machineId: 'machine-a', policy: accountPolicy, inherited: true, version: -1 };
        await expect(read()).resolves.toEqual(inherited);
        expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ keys: [
            DOT_DISPATCH_MODELS_KEY, DOT_DISPATCH_DEFAULTS_KEY, 'dots:dispatch-machine:machine-a',
        ] });
        await expect(read()).resolves.toEqual({ ...inherited, machinePolicy: emptyDotDispatchModelsPolicy, inherited: false, version: 1 });
        await expect(read()).resolves.toEqual({ ...inherited, version: 2 });
    });

    it('rejects invalid machine IDs and mismatched, duplicate or malformed machine records', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        const read = (machineId?: string) => readDotDispatchModels('https://relay.example', 'token', undefined, machineId);
        for (const id of ['', 'other:scope', 'x'.repeat(129)]) await expect(read(id)).rejects.toThrow();
        expect(fetchMock).not.toHaveBeenCalled();
        const row = { key: dotDispatchMachineKey('a'), version: 1, value: encode(emptyDotDispatchModelsPolicy) };
        for (const [machine, values] of [
            [undefined, [row]], ['b', [row]], ['a', [row, row]], ['a', [{ ...row, value: encode({ version: 2 }) }]],
        ] as const) {
            fetchMock.mockResolvedValueOnce(Response.json({ values }));
            await expect(read(machine)).rejects.toThrow();
        }
    });

    it('treats a missing record as "offer everything" and rejects malformed or foreign records', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);

        fetchMock.mockResolvedValueOnce(Response.json({ values: [] }));
        await expect(readDotDispatchModels('https://relay.example/', 'tok-1', undefined))
            .resolves.toEqual({ policy: emptyDotDispatchModelsPolicy, version: -1 });
        expect(fetchMock).toHaveBeenLastCalledWith(
            'https://relay.example/v1/kv/bulk',
            expect.objectContaining({
                headers: expect.objectContaining({ Authorization: 'Bearer tok-1', 'Cache-Control': 'no-cache' }),
                cache: 'no-store',
                redirect: 'error',
            }),
        );

        const policy = { version: 1, agents: [{ agent: 'codex', hiddenModels: ['gpt-6-luna'], hiddenEfforts: {}, hiddenPermissionModes: [] }] };
        const legacy = { key: DOT_DISPATCH_MODELS_KEY, version: 4, value: encode(policy) };
        fetchMock.mockResolvedValueOnce(Response.json({ values: [legacy] }));
        await expect(readDotDispatchModels('https://relay.example', 'tok-2', undefined))
            .resolves.toEqual({ policy, version: 4 });
        fetchMock.mockResolvedValueOnce(Response.json({ values: [legacy, { key: DOT_DISPATCH_DEFAULTS_KEY, version: 1,
            value: encode({ version: 1, agents: [{ agent: 'codex', defaultEffort: 'high' }] }) }] }));
        await expect(readDotDispatchModels('https://relay.example', 'tok-2', undefined)).resolves.toMatchObject({
            version: 4, defaultsVersion: 1, policy: { agents: [{ hiddenModels: ['gpt-6-luna'], defaultEffort: 'high' }] },
        });

        fetchMock.mockResolvedValueOnce(Response.json({ error: 'Route not found' }, { status: 404 }));
        await expect(readDotDispatchModels('https://relay.example', 'tok-2', undefined)).rejects.toThrow('dot_dispatch_models_read_failed');

        fetchMock.mockResolvedValueOnce(Response.json({ error: 'Unauthorized' }, { status: 401 }));
        await expect(readDotDispatchModels('https://relay.example', 'tok-2', undefined)).rejects.toThrow('dot_dispatch_models_read_failed');

        fetchMock.mockResolvedValueOnce(Response.json({ values: [{ key: 'dots:other', version: 0, value: encode(policy) }] }));
        await expect(readDotDispatchModels('https://relay.example', 'tok-2', undefined)).rejects.toThrow();
    });
});
