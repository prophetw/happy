import { afterEach, describe, expect, it } from 'vitest';
import { filterCatalogForGrant, resolveTaskOptions, validateGrantOptions, OptionsDenied,
    optionCatalogSchema, taskOptionsSchema, type LaunchOptionsPolicy, type OptionCatalogEntry } from './options';

const catalog: OptionCatalogEntry[] = [
    { agent: 'codex', models: ['gpt-6.1-sol', 'gpt-6-sol'], permissionModes: ['default', 'auto', 'safe-yolo', 'read-only', 'yolo'],
        efforts: ['low', 'medium', 'high'], defaultModel: 'gpt-6.1-sol', defaultPermissionMode: 'default', defaultEffort: 'high' },
    { agent: 'claude', models: ['default', 'claude-opus-5'], permissionModes: ['default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions'],
        efforts: ['low', 'medium', 'high'], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' },
];
const policy: LaunchOptionsPolicy = { version: 1, agents: [
    { agent: 'codex', models: ['gpt-6-sol'], permissionModes: ['auto', 'yolo'] },
    { agent: 'claude', models: ['claude-opus-5'], permissionModes: ['acceptEdits'] },
] };
const resolve = (requested: Parameters<typeof resolveTaskOptions>[0], grant?: Parameters<typeof resolveTaskOptions>[2]) =>
    resolveTaskOptions(requested, policy, grant, 'codex', catalog);

describe('machine-sourced dynamic model policy', () => {
    const dynamic = { version: 1 as const, agents: [{ agent: 'codex' as const, modelSource: 'machine' as const,
        models: [], permissionModes: ['read-only'] }] };
    it('tracks added and removed models without changing the worker or grant configuration', () => {
        const first = { version: 1 as const, defaultAgent: 'codex', agents: [catalog[0]] };
        expect(filterCatalogForGrant(first, dynamic, undefined).agents[0].models).toEqual(catalog[0].models);
        const next = { ...first, agents: [{ ...catalog[0], models: ['fresh-host-model'], defaultModel: 'fresh-host-model' }] };
        expect(filterCatalogForGrant(next, dynamic, undefined).agents[0].models).toEqual(['fresh-host-model']);
        expect(resolveTaskOptions({ model: 'fresh-host-model' }, dynamic, undefined, 'codex', next.agents).model).toBe('fresh-host-model');
        expect(() => resolveTaskOptions({ model: 'gpt-6-sol' }, dynamic, undefined, 'codex', next.agents)).toThrow(OptionsDenied);
        expect(() => resolveTaskOptions({ model: 'invented' }, dynamic, undefined, 'codex', next.agents)).toThrow(OptionsDenied);
        expect(() => resolveTaskOptions({ permissionMode: 'yolo' }, dynamic, undefined, 'codex', next.agents)).toThrow(OptionsDenied);
    });
    it('continues enforcing explicit grant model restrictions over a dynamic worker policy', () => {
        const grant = { agents: [{ agent: 'codex' as const, models: ['gpt-6-sol'], permissionModes: [] }] };
        expect(validateGrantOptions(grant, dynamic)).toBe(true);
        expect(() => resolveTaskOptions({ model: 'gpt-6.1-sol' }, dynamic, grant, 'codex', catalog)).toThrow(OptionsDenied);
        expect(resolveTaskOptions({ model: 'gpt-6-sol' }, dynamic, grant, 'codex', catalog).model).toBe('gpt-6-sol');
    });
    it('supports live Agy names and agents while keeping permission overrides denied', () => {
        const model = 'Gemini 3.8 Flash (High)';
        const live = { ...catalog[1], agent: 'agy', models: ['default', model], defaultModel: 'default', defaultEffort: '' };
        const approved = { version: 1 as const, agents: [{ agent: 'agy' as const, modelSource: 'machine' as const, models: [], permissionModes: [] }] };
        expect(taskOptionsSchema.safeParse({ agent: 'agy', model }).success).toBe(true);
        expect(optionCatalogSchema.safeParse({ version: 1, defaultAgent: 'codex', agents: [...catalog, live] }).success).toBe(true);
        expect(resolveTaskOptions({ agent: 'agy', model }, approved, undefined, 'codex', [live]).model).toBe(model);
        expect(() => resolveTaskOptions({ agent: 'agy', permissionMode: 'bypassPermissions' }, approved, undefined, 'codex', [live])).toThrow(OptionsDenied);
    });
});

it('accepts installed context-window model IDs without invalidating discovery for a Codex-only grant', () => {
    const model = 'ccs-claude-kimi--k3.1-pro[1M]';
    const live = { version: 1 as const, defaultAgent: 'codex', agents: [catalog[0], { ...catalog[1], models: ['default', model] }] };
    expect(optionCatalogSchema.safeParse(live).success).toBe(true);
    expect(taskOptionsSchema.safeParse({ agent: 'claude', model }).success).toBe(true);
    const codexOnly = { version: 1 as const, agents: [policy.agents[0]] };
    const filtered = filterCatalogForGrant(live, codexOnly, undefined);
    expect(filtered.agents.map(a => a.agent)).toEqual(['codex']);
    const approved = { version: 1 as const, agents: [{ agent: 'claude' as const, models: [model], permissionModes: ['default'] }] };
    expect(resolveTaskOptions({ agent: 'claude', model }, approved, undefined, 'codex', live.agents).model).toBe(model);
    for (const invalid of ['model;command', 'model$(command)', 'model\nvalue', '../model'])
        expect(taskOptionsSchema.safeParse({ model: invalid }).success).toBe(false);
});

describe('launch option resolution', () => {
    it('keeps the exact legacy fixed launch when no allowlist exists', () => {
        expect(resolveTaskOptions({}, undefined, undefined, 'codex', catalog))
            .toEqual({ agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'default', effort: 'high' });
        expect(() => resolveTaskOptions({ permissionMode: 'yolo' }, undefined, undefined, 'codex', catalog)).toThrow(OptionsDenied);
    });
    it('uses per-agent defaults rather than the default agent’s model', () => {
        expect(resolve({ agent: 'claude' })).toEqual({ agent: 'claude', model: 'default', permissionMode: 'default', effort: '' });
    });
    it('allows only explicitly listed overrides, including yolo when granted', () => {
        expect(resolve({ model: 'gpt-6-sol', permissionMode: 'yolo', effort: 'low' }))
            .toEqual({ agent: 'codex', model: 'gpt-6-sol', permissionMode: 'yolo', effort: 'low' });
        expect(() => resolve({ permissionMode: 'safe-yolo' })).toThrow(OptionsDenied);
        expect(() => resolve({ model: 'claude-opus-5' })).toThrow(OptionsDenied);
        expect(() => resolve({ agent: 'claude', permissionMode: 'bypassPermissions' })).toThrow(OptionsDenied);
        expect(() => resolve({ agent: 'gemini' as never })).toThrow(OptionsDenied);
        expect(() => resolve({ effort: 'ultra' })).toThrow(OptionsDenied);
    });
    it('rejects values the live catalog does not offer even when allowlisted', () => {
        const stale: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'codex', models: ['gpt-9-nonexistent'], permissionModes: [] }] };
        expect(() => resolveTaskOptions({ model: 'gpt-9-nonexistent' }, stale, undefined, 'codex', catalog)).toThrow(OptionsDenied);
    });
    it('narrows further by the grant and keeps ambient defaults valid', () => {
        const grant = { agents: [{ agent: 'codex' as const, models: ['gpt-6-sol'], permissionModes: ['auto'] }] };
        expect(resolve({ permissionMode: 'auto' }, grant).permissionMode).toBe('auto');
        expect(() => resolve({ permissionMode: 'yolo' }, grant)).toThrow(OptionsDenied);
        expect(() => resolve({ agent: 'claude' }, grant)).toThrow(OptionsDenied);
        // No override requested: the ambient default launch stays permitted.
        expect(resolve({}, grant)).toEqual({ agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'default', effort: 'high' });
    });
    it('requires worker and grant authorization for native CodeBuddy fullAccess', () => {
        const codebuddy: OptionCatalogEntry = { agent: 'codebuddy', models: ['default'],
            permissionModes: ['default', 'bypassPermissions', 'fullAccess'], efforts: [],
            defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' };
        const withFull = { version: 1 as const, agents: [{ agent: 'codebuddy' as const, models: [], permissionModes: ['fullAccess'] }] };
        const withoutFull = { version: 1 as const, agents: [{ agent: 'codebuddy' as const, models: [], permissionModes: ['bypassPermissions'] }] };
        expect(resolveTaskOptions({ agent: 'codebuddy', permissionMode: 'fullAccess' }, withFull, undefined, 'codebuddy', [codebuddy])
            .permissionMode).toBe('fullAccess');
        expect(() => resolveTaskOptions({ agent: 'codebuddy', permissionMode: 'fullAccess' }, withoutFull, undefined, 'codebuddy', [codebuddy]))
            .toThrow(OptionsDenied);
        const grantFull = { agents: [{ agent: 'codebuddy' as const, models: [], permissionModes: ['fullAccess'] }] };
        expect(resolveTaskOptions({ agent: 'codebuddy', permissionMode: 'fullAccess' }, withFull, grantFull, 'codebuddy', [codebuddy])
            .permissionMode).toBe('fullAccess');
        expect(validateGrantOptions(grantFull, withFull)).toBe(true);
        expect(validateGrantOptions(grantFull, withoutFull)).toBe(false);
        const revoked = { version: 1 as const, agents: [{ ...withFull.agents[0], permissionModes: [] as string[] }] };
        expect(filterCatalogForGrant({ version: 1, defaultAgent: 'codebuddy', agents: [codebuddy] }, revoked, undefined)
            .agents[0].permissionModes).toEqual(['default']);
        expect(() => resolveTaskOptions({ agent: 'codebuddy', permissionMode: 'fullAccess' }, revoked, undefined, 'codebuddy', [codebuddy]))
            .toThrow(OptionsDenied);
    });
    it('only accepts grant option subsets of the worker allowlist', () => {
        expect(validateGrantOptions({ agents: [{ agent: 'codex', models: ['gpt-6-sol'], permissionModes: ['yolo'] }] }, policy)).toBe(true);
        expect(validateGrantOptions({ agents: [{ agent: 'codex', models: [], permissionModes: ['safe-yolo'] }] }, policy)).toBe(false);
        expect(validateGrantOptions({ agents: [{ agent: 'codex', models: [], permissionModes: [] }] }, undefined)).toBe(false);
        expect(validateGrantOptions(undefined, undefined)).toBe(true);
    });
    it('filters discovery to what the grant can select, defaults included', () => {
        const open = filterCatalogForGrant({ version: 1, defaultAgent: 'codex', agents: catalog }, policy, undefined);
        const codex = open.agents.find(a => a.agent === 'codex')!;
        expect(codex.models).toEqual(['gpt-6.1-sol', 'gpt-6-sol']);
        expect(codex.permissionModes).toEqual(['default', 'auto', 'yolo']);
        expect(codex.defaultModel).toBe('gpt-6.1-sol');
        const narrowed = filterCatalogForGrant({ version: 1, defaultAgent: 'codex', agents: catalog }, policy,
            { agents: [{ agent: 'codex', models: [], permissionModes: ['yolo'] }] });
        expect(narrowed.agents).toHaveLength(1);
        expect(narrowed.agents[0].models).toEqual(['gpt-6.1-sol']);
        expect(narrowed.agents[0].permissionModes).toEqual(['default', 'yolo']);
        const legacy = filterCatalogForGrant({ version: 1, defaultAgent: 'codex', agents: catalog }, undefined, undefined);
        expect(legacy.agents).toEqual([{ agent: 'codex', models: [], permissionModes: [], efforts: [],
            defaultModel: 'gpt-6.1-sol', defaultPermissionMode: 'default', defaultEffort: 'high' }]);
    });
});

const fixturePath = new URL('../../../examples/rest-fixture.ts', import.meta.url).pathname;
const rigs: any[] = [];
afterEach(async () => { await Promise.all(rigs.splice(0).map(r => r.close())); });
async function setup(options: Record<string, unknown> = {}) {
    const { fixtureRig } = await import(fixturePath); const rig = await fixtureRig(options); rigs.push(rig); return rig;
}
const create = (r: any, grant: string, requestID: string, options?: unknown) =>
    r.client.request('POST', '/tasks', { requestID, machineID: 'machineA', projectID: 'projectA', ...(options ? { options } : {}) }, grant);

describe('REST option discovery and allowlisted task creation', () => {
    it('returns per-model CodeBuddy evidence only for authorized launches and the observed default', async () => {
        const observed = { model: 'machine-default', maxInputTokens: 320000,
            effortOptions: ['low', 'high'], sessionEffort: { values: ['low', 'high', 'enabled'], current: 'high' },
            contextWindow: { values: ['200000', '300000'], current: '200000' } };
        const allowed = { model: 'allowed-model', maxInputTokens: 900000, effortOptions: ['high'] };
        const entry = { agent: 'codebuddy', models: ['default', 'machine-default', 'allowed-model', 'private-model'],
            permissionModes: ['default', 'bypassPermissions'], efforts: [], defaultModel: 'default',
            defaultPermissionMode: 'default', defaultEffort: '', codebuddy: {
                currentModel: 'machine-default', currentPermissionMode: 'default', permissionModes: ['default', 'bypassPermissions'],
                models: [observed, allowed, { model: 'private-model', effortOptions: ['max'] }],
            } };
        let agents = [...catalog, entry];
        const launchOptions = { version: 1 as const, agents: [
            { agent: 'codebuddy' as const, modelSource: 'machine' as const, models: [], permissionModes: ['bypassPermissions'] },
        ] };
        const r = await setup({ launchOptions, catalog: () => agents });
        const legacyReply = await r.transport.rpc({ id: 'machineA' }, { version: 1, operation: 'options' });
        expect(legacyReply.agents.find((agent: OptionCatalogEntry) => agent.agent === 'codebuddy')).not.toHaveProperty('codebuddy');
        const grant = await r.connect({ options: { agents: [{ agent: 'codebuddy', models: ['allowed-model'], permissionModes: [] }] } });
        await r.startWorker();
        const { callControlTool } = await import('./mcp');
        const options = () => callControlTool(r.client, grant, 'happy_options', { machineID: 'machineA' });

        const { codebuddy, ...launch } = entry;
        expect((await options()).data).toEqual({
            defaultAgent: 'codex',
            agents: [{ ...launch, models: ['default', 'allowed-model'], permissionModes: ['default'] }],
            codebuddy: { ...codebuddy, permissionModes: ['default'], models: [observed, allowed] },
        });
        agents = catalog;
        expect((await options()).data).toEqual({ defaultAgent: 'codex', agents: [] });
    });

    it('validates and launches the selected CodeBuddy model effort through a signed Worker request', async () => {
        const flash = 'deepseek-v4.1-flash', free = 'hy4flash-free';
        const codebuddy: OptionCatalogEntry = {
            agent: 'codebuddy', models: ['default', flash, free], permissionModes: ['default'], efforts: [],
            defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '',
            codebuddy: { currentModel: free, models: [
                { model: flash, effortOptions: ['low', 'high', 'max'] },
                { model: free, effortOptions: ['high'] },
            ] },
        };
        const launchOptions = { version: 1 as const, agents: [
            { agent: 'codebuddy' as const, modelSource: 'machine' as const, models: [], permissionModes: ['default'] },
        ] };
        const r = await setup({ launchOptions, catalog: () => [...catalog, codebuddy] });
        const grant = await r.connect({ options: { agents: [{ agent: 'codebuddy', models: [flash], permissionModes: [] }] } });
        await r.startWorker();
        const { callControlTool } = await import('./mcp');
        const create = (requestID: string, options: object) => callControlTool(r.client, grant, 'happy_create_task', {
            requestID, machineID: 'machineA', projectID: 'projectA', options: { agent: 'codebuddy', ...options },
        });
        expect((await create('wrong-effort', { effort: 'max' })).error.code).toBe('OPTION_DENIED');
        expect((await create('outside-model-scope', { model: free, effort: 'high' })).error.code).toBe('OPTION_DENIED');
        expect(r.launches).toHaveLength(0);
        expect((await create('cli-default', {})).data.options).toMatchObject({ model: 'default', effort: 'high' });
        expect((await create('supports-max', { model: flash })).data.options).toMatchObject({ model: flash, effort: 'max' });
        expect((await create('explicit-low', { model: flash, effort: 'low' })).data.options).toMatchObject({ model: flash, effort: 'low' });
        expect(r.launches.map(({ options }: { options: { effort: string } }) => options.effort)).toEqual(['high', 'max', 'low']);
    });

    it('routes CodeBuddy MCP tasks to the authorized directory with native defaults', async () => {
        const codebuddy = { agent: 'codebuddy', models: ['default'], permissionModes: ['default'], efforts: [],
            defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' };
        const launchOptions = { version: 1 as const, agents: [
            { agent: 'codebuddy' as const, models: ['default', 'stale-model'], permissionModes: ['default', 'bypassPermissions'] },
        ] };
        const r = await setup({ launchOptions, catalog: () => [...catalog, codebuddy] });
        const grant = await r.connect({ options: { agents: [{ agent: 'codebuddy', models: ['default'], permissionModes: ['default'] }] } });
        await r.startWorker();
        const { callControlTool } = await import('./mcp');
        const discovered = await callControlTool(r.client, grant, 'happy_options', { machineID: 'machineA' });
        expect(discovered.data).toEqual({ defaultAgent: 'codex', agents: [codebuddy] });

        const args = { requestID: 'cb-create', machineID: 'machineA', projectID: 'projectA', options: { agent: 'codebuddy' } };
        for (const override of [{ model: 'stale-model' }, { permissionMode: 'bypassPermissions' }, { effort: 'high' }]) {
            const denied = await callControlTool(r.client, grant, 'happy_create_task', {
                ...args, requestID: 'cb-denied-' + Object.keys(override)[0], options: { ...args.options, ...override },
            });
            expect(denied.error.code).toBe('OPTION_DENIED');
        }
        expect(r.launches).toHaveLength(0);
        const created = await callControlTool(r.client, grant, 'happy_create_task', args);
        expect(created.data.state).toBe('confirmed');
        expect(r.launches).toEqual([{ directory: r.project, options: {
            agent: 'codebuddy', model: 'default', permissionMode: 'default', effort: '',
        } }]);
        const sessionID = created.data.sessionID;
        const sent = await callControlTool(r.client, grant, 'happy_send', {
            requestID: 'cb-send', sessionID, text: 'fixture request',
        });
        expect(['preparing', 'queued']).toContain(sent.data.state);
        await r.waitForSubmitted(grant, 'cb-send');
        r.complete(sessionID);
        expect((await callControlTool(r.client, grant, 'happy_status', { sessionID })).ok).toBe(true);
        const result = await callControlTool(r.client, grant, 'happy_result', { sessionID, turnID: 'turn1' });
        expect(result.data).toMatchObject({ ready: true, outcome: 'completed' });
        expect(result.data.messages).toContainEqual(expect.objectContaining({ kind: 'text', text: 'fixture result' }));
    });

    it('uses new defaults for new Codex sessions and keeps prior sessions dispatchable', async () => {
        let live = catalog;
        const r = await setup({ launchOptions: policy, catalog: () => live });
        const grant = await r.connect();
        await r.startWorker();
        const { callControlTool } = await import('./mcp');
        const previous = await callControlTool(r.client, grant, 'happy_create_task', { requestID: 'before', machineID: 'machineA', projectID: 'projectA' });
        expect(previous.data.options).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });

        live = [{ ...catalog[0], models: [...catalog[0].models, 'gpt-6.2-sol'], efforts: [...catalog[0].efforts, 'max'],
            defaultModel: 'gpt-6.2-sol', defaultEffort: 'max' }, catalog[1]];
        const discovered = await callControlTool(r.client, grant, 'happy_options', { machineID: 'machineA' });
        expect(discovered.data.agents[0]).toMatchObject({ defaultModel: 'gpt-6.2-sol', defaultEffort: 'max', defaultPermissionMode: 'default' });
        const next = await callControlTool(r.client, grant, 'happy_create_task', { requestID: 'after', machineID: 'machineA', projectID: 'projectA' });
        expect(next.data.options).toMatchObject({ model: 'gpt-6.2-sol', effort: 'max', permissionMode: 'default' });

        const sent = await callControlTool(r.client, grant, 'happy_send', { requestID: 'follow-up', sessionID: previous.data.sessionID, text: 'Fixture follow-up' });
        expect(sent.data.state).toBe('queued');
        await r.waitForSubmitted(grant, 'follow-up');
        expect(r.sendCount).toBe(1);
    });
    it('serves all three live catalogs and admits Agy while the same policy tracks directory changes', async () => {
        const model = 'Gemini Future (High)';
        let live = [...catalog, { ...catalog[1], agent: 'agy', models: ['default', model], defaultModel: 'default', defaultEffort: '' }];
        const dynamic = { version: 1 as const, agents: ['codex', 'claude', 'agy'].map(agent => ({
            agent, modelSource: 'machine' as const, models: [], permissionModes: [],
        })) };
        const r = await setup({ launchOptions: dynamic, catalog: () => live }), grant = await r.connect(); await r.startWorker();
        const first = await r.client.request('GET', '/options?machineID=machineA', undefined, grant);
        expect(first.ok).toBe(true); expect(first.data.agents.map((a: any) => a.agent)).toEqual(['codex', 'claude', 'agy']);
        expect(first.data.agents[2].models).toContain(model);
        const task = await create(r, grant, 'agy-live', { agent: 'agy', model });
        expect(task.ok).toBe(true); expect(r.launches[0].options).toEqual({ agent: 'agy', model, permissionMode: 'default', effort: '' });
        const sent = await r.client.request('POST', `/sessions/${task.data.sessionID}/messages`, { requestID: 'agy-send', text: 'fixture request' }, grant);
        expect(sent.ok).toBe(true);
        expect((await r.client.request('GET', `/sessions/${task.data.sessionID}/status`, undefined, grant)).ok).toBe(true);
        live = live.map(a => a.agent === 'agy' ? { ...a, models: ['default', 'Fresh Agy model'] } : a);
        const next = await r.client.request('GET', '/options?machineID=machineA', undefined, grant);
        expect(next.data.agents[2].models).toEqual(['default', 'Fresh Agy model']);
        expect((await create(r, grant, 'removed', { agent: 'agy', model })).error.code).toBe('OPTION_DENIED');
        expect((await create(r, grant, 'fresh', { agent: 'agy', model: 'Fresh Agy model' })).ok).toBe(true);
        expect((await create(r, grant, 'agy-permission', { agent: 'agy', permissionMode: 'bypassPermissions' })).error.code).toBe('OPTION_DENIED');
    });
    it('discovers defaults only when the owner configured no allowlist', async () => {
        const r = await setup(), grant = await r.connect(); await r.startWorker();
        const reply = await r.client.request('GET', '/options?machineID=machineA', undefined, grant);
        expect(reply.ok).toBe(true);
        expect(reply.data.defaultAgent).toBe('codex');
        expect(reply.data.agents).toEqual([{ agent: 'codex', models: [], permissionModes: [], efforts: [],
            defaultModel: 'gpt-6.1-sol', defaultPermissionMode: 'default', defaultEffort: 'high' }]);
        const created = await create(r, grant, 'legacy');
        expect(created.data.options).toEqual({ agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'default', effort: 'high' });
        expect((await create(r, grant, 'denied', { permissionMode: 'yolo' })).error.code).toBe('OPTION_DENIED');
        expect(r.spawnCount).toBe(1);
    });
    it('discovers the narrowed catalog and spawns with an allowlisted yolo selection', async () => {
        const r = await setup({ launchOptions: policy }), grant = await r.connect(); await r.startWorker();
        const reply = await r.client.request('GET', '/options?machineID=machineA', undefined, grant);
        const codex = reply.data.agents.find((a: any) => a.agent === 'codex');
        expect(codex.models).toEqual(['gpt-6.1-sol', 'gpt-6-sol']);
        expect(codex.permissionModes).toEqual(['default', 'auto', 'yolo']);
        expect(reply.data.agents.find((a: any) => a.agent === 'claude').defaultEffort).toBe('');
        const created = await create(r, grant, 'yolo-task', { model: 'gpt-6-sol', permissionMode: 'yolo', effort: 'low' });
        expect(created.ok).toBe(true);
        expect(created.data.options).toEqual({ agent: 'codex', model: 'gpt-6-sol', permissionMode: 'yolo', effort: 'low' });
        expect(r.launches[0].options).toEqual({ agent: 'codex', model: 'gpt-6-sol', permissionMode: 'yolo', effort: 'low' });
        const claude = await create(r, grant, 'claude-task', { agent: 'claude', model: 'claude-opus-5', permissionMode: 'acceptEdits' });
        expect(claude.data.options).toEqual({ agent: 'claude', model: 'claude-opus-5', permissionMode: 'acceptEdits', effort: '' });
        expect((await create(r, grant, 'rogue', { permissionMode: 'safe-yolo' })).error.code).toBe('OPTION_DENIED');
        expect((await create(r, grant, 'rogue2', { agent: 'claude', permissionMode: 'bypassPermissions' })).error.code).toBe('OPTION_DENIED');
        expect(r.spawnCount).toBe(2);
    });
    it('enforces the grant’s own approved subset independently of the worker allowlist', async () => {
        const r = await setup({ launchOptions: policy });
        const grant = await r.connect({ options: { agents: [{ agent: 'codex', models: ['gpt-6-sol'], permissionModes: ['yolo'] }] } });
        await r.startWorker();
        const reply = await r.client.request('GET', '/options?machineID=machineA', undefined, grant);
        expect(reply.data.agents).toHaveLength(1);
        expect(reply.data.agents[0].models).toEqual(['gpt-6.1-sol', 'gpt-6-sol']);
        expect(reply.data.agents[0].permissionModes).toEqual(['default', 'yolo']);
        expect((await create(r, grant, 'auto-denied', { permissionMode: 'auto' })).error.code).toBe('OPTION_DENIED');
        expect((await create(r, grant, 'claude-denied', { agent: 'claude' })).error.code).toBe('OPTION_DENIED');
        expect((await create(r, grant, 'yolo-ok', { permissionMode: 'yolo' })).ok).toBe(true);
        expect(r.spawnCount).toBe(1);
    });
    it('rejects grant requests outside the worker allowlist and cross-machine discovery', async () => {
        const r = await setup({ launchOptions: policy });
        const denied = await r.client.request('POST', '/connections', { workerID: 'worker', machineID: 'machineA', projectID: 'projectA',
            methods: ['tasks.create'], expiresAt: Date.now() + 60000,
            options: { agents: [{ agent: 'codex', models: [], permissionModes: ['safe-yolo'] }] } });
        expect(denied.error.code).toBe('SCOPE_DENIED');
        const grant = await r.connect(); await r.startWorker();
        expect((await r.client.request('GET', '/options?machineID=other', undefined, grant)).error.code).toBe('SCOPE_DENIED');
    });
    it('keeps idempotency per options payload and passes options through startTask', async () => {
        const r = await setup({ launchOptions: policy }), grant = await r.connect(); await r.startWorker();
        expect((await create(r, grant, 'same', { permissionMode: 'yolo' })).ok).toBe(true);
        expect((await create(r, grant, 'same', { permissionMode: 'auto' })).error.code).toBe('REQUEST_ID_CONFLICT');
        expect((await create(r, grant, 'same', { permissionMode: 'yolo' })).ok).toBe(true);
        expect(r.spawnCount).toBe(1);
        const { startTask } = await import('./mcp');
        const started = await startTask(r.client, grant, { requestID: 'composite', machineID: 'machineA', projectID: 'projectA', text: 'fixture task',
            options: { agent: 'claude', permissionMode: 'acceptEdits' } });
        expect(started.result.data.state).toBe('queued'); await r.waitForSubmitted(grant, started.requests.send);
        expect(r.launches.at(-1).options).toEqual({ agent: 'claude', model: 'default', permissionMode: 'acceptEdits', effort: '' });
        // A delegated claude session must remain usable for status/logs, not
        // just for the initial send (flavor check in the core session lookup).
        expect((await r.client.request('GET', `/sessions/${started.sessionID}/status`, undefined, grant)).ok).toBe(true);
    });
});
