import { afterEach, describe, expect, it } from 'vitest';
import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { canonicalizeCatalogModel, dispatchOptionCatalog, exposedDispatchEfforts, filterCatalogForDispatchPolicy, filterCatalogForGrant, intersectLaunchScope, resolveTaskOptions, validateGrantOptions, OptionsDenied,
    optionCatalogSchema, taskOptionsSchema, type ConnectionOptions, type LaunchOptionsPolicy, type OptionCatalogEntry } from './options';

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
    it('keeps compatible owner fields independently and refuses unavailable picks', () => {
        const run = (saved: { defaultModel?: string; defaultEffort?: string }, options = {}) =>
            resolveTaskOptions(options, policy, undefined, 'codex', catalog, { version: 1,
                agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, ...saved }] });
        expect(run({ defaultEffort: 'low' }, { model: 'gpt-6-sol' })).toMatchObject({ model: 'gpt-6-sol', effort: 'low', permissionMode: 'default' });
        expect(run({ defaultModel: 'gpt-6-sol' }, { effort: 'high' })).toMatchObject({ model: 'gpt-6-sol', effort: 'high' });
        expect(() => run({ defaultModel: 'gone' })).toThrow(OptionsDenied);
        expect(() => run({ defaultEffort: 'gone' })).toThrow(OptionsDenied);
        expect(run({ defaultModel: 'gone' }, { model: 'gpt-6-sol' }).model).toBe('gpt-6-sol');
    });
    const dynamic = { version: 1 as const, agents: [{ agent: 'codex' as const, modelSource: 'machine' as const,
        models: [], permissionModes: ['read-only'] }] };
    it('requires a native default or a supported concrete pick as models come and go', () => {
        const run = (models: string[], options = {}) => resolveTaskOptions(options, dynamic, undefined, 'codex', [{
            ...catalog[0], models, defaultModel: 'default', defaultEffort: '',
        }]);
        expect(() => run([])).toThrow(OptionsDenied);
        expect(() => run(['next'])).toThrow(OptionsDenied);
        expect(run(['next'], { model: 'next' })).toMatchObject({ model: 'next', effort: '' });
        expect(() => run(['other'], { model: 'next' })).toThrow(OptionsDenied);
    });
    it('does not infer missing model capabilities or an unauthorized inherited executor', () => {
        const agent = { ...catalog[0], modelEfforts: { 'gpt-6.1-sol': ['high'] } };
        const source = { version: 1 as const, defaultAgent: 'codex', agents: [agent, catalog[1]] };
        const view = dispatchOptionCatalog(source, policy, undefined, undefined);
        expect(view).toMatchObject({ modelOptions: [
            { agent: 'codex', model: 'gpt-6.1-sol', efforts: ['high'], selectable: false },
            { agent: 'codex', model: 'gpt-6-sol', efforts: undefined },
            { agent: 'claude', model: 'default', selectable: false },
        ] });
        const grant = { agents: [policy.agents[1]] };
        const narrowed = dispatchOptionCatalog(source, policy, grant, {
            version: 1, agents: [{ agent: 'codex', hiddenModels: ['gpt-6-sol'], hiddenEfforts: {} }],
        });
        expect(narrowed.agents.map(a => a.agent)).toEqual(['claude']);
        expect(narrowed.defaultAgent).toBe('codex');
        expect(() => resolve({}, grant)).toThrow(OptionsDenied);
    });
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
    it('withdraws stream-only AGY without joint permission and never silently promotes default', () => {
        const live = { ...catalog[1], agent: 'agy', permissionModes: ['bypassPermissions'] };
        const source = { version: 1 as const, defaultAgent: 'agy', agents: [live] };
        const agent = { agent: 'agy' as const, modelSource: 'machine' as const, models: [], permissionModes: ['bypassPermissions'] };
        const worker = { version: 1 as const, agents: [agent] };
        const auto = { version: 1 as const, agentSource: 'machine' as const, agents: [] };
        const narrow = { agents: [{ ...agent, permissionModes: [] }] };
        for (const [local, grant] of [[auto, undefined], [worker, narrow], [undefined, undefined]] as const) {
            expect(dispatchOptionCatalog(source, local, grant, undefined).agents).toEqual([]);
            expect(() => resolveTaskOptions({}, local, grant, 'agy', [live])).toThrow(OptionsDenied);
            expect(() => resolveTaskOptions({ permissionMode: 'bypassPermissions' }, local, grant, 'agy', [live])).toThrow(OptionsDenied);
        }
        expect(() => resolveTaskOptions({}, worker, undefined, 'agy', [live])).toThrow(OptionsDenied);
        expect(resolveTaskOptions({ permissionMode: 'bypassPermissions' }, worker, undefined, 'agy', [live]).permissionMode).toBe('bypassPermissions');
        const saved = { version: 1 as const, agents: [{ agent: 'agy', hiddenModels: [], hiddenEfforts: {}, defaultPermissionMode: 'bypassPermissions' }] };
        expect(resolveTaskOptions({}, worker, undefined, 'agy', [live], saved).permissionMode).toBe('bypassPermissions');
        expect(dispatchOptionCatalog(source, worker, undefined, saved).agents[0].permissionModes).toEqual(['bypassPermissions']);
        expect(dispatchOptionCatalog(source, worker, undefined, { version: 1,
            agents: [{ ...saved.agents[0], hiddenPermissionModes: ['bypassPermissions'] }] }).agents).toEqual([]);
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

describe('owner account dispatch visibility policy', () => {
    const codex = {
        agent: 'codex', models: ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna'], permissionModes: ['default', 'auto', 'yolo'],
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultModel: 'gpt-6.1-sol', defaultPermissionMode: 'default', defaultEffort: 'max',
    } as OptionCatalogEntry;
    const claude = {
        agent: 'claude', models: ['default', 'claude-opus-5'], permissionModes: ['default', 'acceptEdits'],
        efforts: ['low', 'medium', 'high'], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '',
    } as OptionCatalogEntry;
    const codebuddy = {
        agent: 'codebuddy', models: ['default', 'machine-default', 'allowed-model', 'private-model'], permissionModes: ['default', 'bypassPermissions'],
        efforts: [], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '',
        codebuddy: { currentModel: 'machine-default', permissionModes: ['default'], models: [
            { model: 'machine-default', effortOptions: ['low', 'high'] },
            { model: 'allowed-model', effortOptions: ['high', 'max'] },
            { model: 'private-model', effortOptions: ['max'] },
        ] },
    } as OptionCatalogEntry;
    const entries = [codex, claude, codebuddy];
    const workerPolicy: LaunchOptionsPolicy = { version: 1, agents: entries.map(entry => ({
        agent: entry.agent as 'codex', modelSource: 'machine' as const, models: [], permissionModes: entry.permissionModes })) };
    const view = (agents: OptionCatalogEntry[], defaultAgent = 'codex') => filterCatalogForGrant({ version: 1, defaultAgent, agents }, workerPolicy, undefined);
    const policy: DotDispatchModelsPolicy = { version: 1, agents: [
        { agent: 'codex', hiddenModels: ['gpt-6-sol', 'gpt-6-luna'], hiddenEfforts: { 'gpt-6.1-sol': ['high'] } },
        { agent: 'claude', hiddenModels: ['default'], hiddenEfforts: { 'claude-opus-5': ['high'] } },
        { agent: 'codebuddy', hiddenModels: ['private-model'], hiddenEfforts: { 'allowed-model': ['max'] } },
    ] };
    const resolve = (requested: Parameters<typeof resolveTaskOptions>[0],
        dispatchPolicy: DotDispatchModelsPolicy | undefined = policy,
        catalog: OptionCatalogEntry[] = entries) => resolveTaskOptions(requested, workerPolicy, undefined, 'codex', catalog, dispatchPolicy);

    it('keeps every view and resolution byte-identical without a policy', () => {
        const open = view(entries);
        expect(filterCatalogForDispatchPolicy(open, undefined)).toBe(open);
        expect(filterCatalogForDispatchPolicy(open, { version: 1, agents: [] })).toBe(open);
        expect(resolve({}, undefined)).toEqual(resolveTaskOptions({}, workerPolicy, undefined, 'codex', entries));
        expect(resolve({}, { version: 1, agents: [] })).toEqual(resolveTaskOptions({}, workerPolicy, undefined, 'codex', entries));
        // Unconfirmed capabilities never authorize a concrete effort.
        const noEfforts = { ...codex, efforts: [], defaultEffort: '' };
        const codexOnly: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: [] }] };
        expect(() => resolveTaskOptions({ model: 'gpt-6.1-sol', effort: 'any-level' }, codexOnly, undefined, 'codex', [noEfforts], { version: 1, agents: [] })).toThrow(OptionsDenied);
    });

    it('resolves omitted reasoning on the chosen account default and its native alias, retaining explicit and system precedence', () => {
        const row = { agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {}, defaultModel: 'default', defaultEffort: 'low' };
        const policy = { version: 1 as const, agents: [row] };
        expect(resolve({ agent: 'codebuddy' }, policy)).toMatchObject({ model: 'default', effort: 'low' });
        expect(resolve({ agent: 'codebuddy', model: 'machine-default' }, policy).effort).toBe('low');
        expect(resolve({ agent: 'codebuddy', effort: 'high' }, policy).effort).toBe('high');
        expect(resolve({ agent: 'codebuddy', model: 'allowed-model' }, policy)).toMatchObject({ model: 'allowed-model', effort: '' });
        expect(() => resolve({ agent: 'codebuddy' }, { ...policy, agents: [{ ...row, defaultModel: 'allowed-model', defaultEffort: 'low' }] }))
            .toThrow(OptionsDenied);
        expect(resolve({ agent: 'codebuddy' }, { version: 1, agents: [] }).effort).toBe('');
        expect(filterCatalogForDispatchPolicy(view(entries), policy, entries).agents.find(entry => entry.agent === 'codebuddy')?.defaultEffort).toBe('low');
    });

    it('removes hidden models from the reply and from every CodeBuddy/effort duplicate', () => {
        const filtered = filterCatalogForDispatchPolicy(view(entries), policy);
        const filteredCodex = filtered.agents.find(entry => entry.agent === 'codex')!;
        expect(filteredCodex.models).toEqual(['gpt-6.1-sol']);
        expect(filteredCodex.efforts).toEqual(codex.efforts);
        expect(filtered.agents.find(entry => entry.agent === 'claude')).toMatchObject({ models: ['claude-opus-5'], defaultModel: 'default' });
        const cb = filtered.agents.find(entry => entry.agent === 'codebuddy')!;
        expect(cb.models).toEqual(['default', 'machine-default', 'allowed-model']);
        expect(cb).not.toHaveProperty('codebuddy');
        expect(filtered.codebuddy).toEqual({ currentModel: 'machine-default', permissionModes: ['default'], models: [
            { model: 'machine-default', effortOptions: ['low', 'high'] },
            { model: 'allowed-model', effortOptions: ['high', 'max'] },
        ] });
        expect(JSON.stringify(filtered).includes('private-model')).toBe(false);
        expect(JSON.stringify(filtered).includes('gpt-6-sol')).toBe(false);
    });

    it('denies hidden models and ignores retired per-model masks', () => {
        expect(() => resolve({ model: 'gpt-6-sol' })).toThrow(OptionsDenied);
        expect(() => resolve({ agent: 'claude', model: 'default' })).toThrow(OptionsDenied);
        expect(resolve({ effort: 'high' }).effort).toBe('high');
        expect(resolve({ effort: 'xhigh' })).toMatchObject({ agent: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh' });
        expect(() => resolve({ agent: 'codebuddy', model: 'private-model' })).toThrow(OptionsDenied);
        expect(resolve({ agent: 'codebuddy', model: 'allowed-model', effort: 'max' }).effort).toBe('max');
        expect(resolve({ agent: 'codebuddy', model: 'allowed-model', effort: 'high' })).toMatchObject({ agent: 'codebuddy', model: 'allowed-model', effort: 'high' });
    });

    it('blocks a hidden default without swapping the model', () => {
        expect(resolve({})).toEqual({ agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'default', effort: 'max' });
        expect(() => resolve({ agent: 'claude' })).toThrow(OptionsDenied);
        expect(resolve({ agent: 'claude', model: 'claude-opus-5' })).toMatchObject({ effort: '' });
        // Old effort masks no longer change the native default.
        const effortPolicy: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'claude', hiddenModels: [], hiddenEfforts: { default: ['high'] } }] };
        const claudeHigh = { ...claude, defaultEffort: 'high' };
        expect(resolve({ agent: 'claude' }, effortPolicy, [codex, claudeHigh, codebuddy])).toMatchObject({ model: 'default', effort: 'high' });
        expect(resolve({ agent: 'claude', model: 'claude-opus-5', effort: 'high' }, effortPolicy, [codex, claudeHigh, codebuddy]))
            .toMatchObject({ model: 'claude-opus-5', effort: 'high' });
        expect(resolve({ agent: 'codebuddy' }, policy)).toMatchObject({ model: 'default', effort: '' });
    });

    it('drops agents with no visible model and moves the default away from them', () => {
        const hiddenAll: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'claude', hiddenModels: ['default', 'claude-opus-5'], hiddenEfforts: {} }] };
        const filtered = filterCatalogForDispatchPolicy(filterCatalogForGrant({ version: 1, defaultAgent: 'claude', agents: entries }, workerPolicy, undefined), hiddenAll);
        expect(filtered.agents.map(entry => entry.agent)).toEqual(['codex', 'codebuddy']);
        expect(filtered.defaultAgent).toBe('codex');
        expect(() => resolve({ agent: 'claude' }, hiddenAll)).toThrow(OptionsDenied);
        expect(resolveTaskOptions({}, workerPolicy, undefined, 'claude', entries, hiddenAll))
            .toMatchObject({ agent: 'codex', model: 'gpt-6.1-sol' });
    });

    it('does not let a hidden CodeBuddy current model remain reachable through default', () => {
        const hideCurrent: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: ['machine-default'], hiddenEfforts: {} }] };
        const workerPolicy: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'codebuddy', modelSource: 'machine', models: [], permissionModes: [] }] };
        const filtered = filterCatalogForDispatchPolicy(filterCatalogForGrant({ version: 1, defaultAgent: 'codebuddy', agents: [codebuddy] }, workerPolicy, undefined), hideCurrent);
        expect(filtered.agents[0].models).toEqual(['allowed-model', 'private-model']);
        expect(filtered.agents[0].defaultModel).toBe('default');
        expect(filtered.codebuddy?.currentModel).toBeUndefined();
        expect(filtered.codebuddy?.models.map(profile => profile.model)).toEqual(['allowed-model', 'private-model']);
        expect(() => resolveTaskOptions({ agent: 'codebuddy', model: 'default' }, workerPolicy, undefined, 'codebuddy', [codebuddy], hideCurrent))
            .toThrow(OptionsDenied);
        expect(() => resolveTaskOptions({ agent: 'codebuddy' }, workerPolicy, undefined, 'codebuddy', [codebuddy], hideCurrent)).toThrow(OptionsDenied);
        // Hiding an effort on the native current model also hides it for the
        // `default` alias that resolves to the same model.
        const hideEffort: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: { 'machine-default': ['max', 'low'] } }] };
        expect(() => resolveTaskOptions({ agent: 'codebuddy', effort: 'max' }, workerPolicy, undefined, 'codebuddy', [codebuddy], hideEffort))
            .toThrow(OptionsDenied);
        expect(resolveTaskOptions({ agent: 'codebuddy' }, workerPolicy, undefined, 'codebuddy', [codebuddy], hideEffort))
            .toMatchObject({ model: 'default', effort: '' });
        expect(() => resolveTaskOptions({ agent: 'codebuddy', model: 'machine-default', effort: 'max' }, workerPolicy, undefined, 'codebuddy', [codebuddy], hideEffort))
            .toThrow(OptionsDenied);
    });

    it('filters executor permission modes and never auto-promotes above a hidden default', () => {
        const readCodex = { ...codex, permissionModes: ['default', 'auto', 'read-only', 'yolo'] } as OptionCatalogEntry;
        const readWorker: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: readCodex.permissionModes }] };
        const hideYolo: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['yolo'] }] };
        const filtered = filterCatalogForDispatchPolicy(filterCatalogForGrant({ version: 1, defaultAgent: 'codex', agents: [readCodex] }, readWorker, undefined), hideYolo);
        expect(filtered.agents[0].permissionModes).toEqual(['default', 'auto', 'read-only']);
        expect(filtered.agents[0].defaultPermissionMode).toBe('default');
        expect(() => resolveTaskOptions({ permissionMode: 'yolo' }, readWorker, undefined, 'codex', [readCodex], hideYolo)).toThrow(OptionsDenied);
        expect(resolveTaskOptions({ permissionMode: 'auto' }, readWorker, undefined, 'codex', [readCodex], hideYolo).permissionMode).toBe('auto');

        const hideDefault: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['default'] }] };
        const safe = filterCatalogForDispatchPolicy(filterCatalogForGrant({ version: 1, defaultAgent: 'codex', agents: [readCodex] }, readWorker, undefined), hideDefault);
        expect(safe.agents[0].permissionModes).toEqual(['auto', 'read-only', 'yolo']);
        // The replacement must not be more permissive than the hidden default.
        expect(safe.agents[0].defaultPermissionMode).toBe('read-only');
        expect(resolveTaskOptions({}, readWorker, undefined, 'codex', [readCodex], hideDefault).permissionMode).toBe('read-only');
        expect(() => resolveTaskOptions({ permissionMode: 'default' }, readWorker, undefined, 'codex', [readCodex], hideDefault)).toThrow(OptionsDenied);

        // Only higher-privilege modes remain: the executor is not dispatchable,
        // even when the caller explicitly asks for one of those visible modes.
        const noSafe: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['default', 'read-only'] }] };
        expect(filterCatalogForDispatchPolicy(filterCatalogForGrant({ version: 1, defaultAgent: 'codex', agents: [readCodex] }, readWorker, undefined), noSafe).agents).toEqual([]);
        expect(() => resolveTaskOptions({}, readWorker, undefined, 'codex', [readCodex], noSafe)).toThrow(OptionsDenied);
        expect(() => resolveTaskOptions({ permissionMode: 'auto' }, readWorker, undefined, 'codex', [readCodex], noSafe)).toThrow(OptionsDenied);

        // A hidden-default replacement must be in both allowlists, not just one:
        // the connection grant narrows the worker's list and can remove read-only.
        const hideDefaultOnly: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['default'] }] };
        const grantDefault: ConnectionOptions = { agents: [{ agent: 'codex', models: [], permissionModes: ['default'] }] };
        expect(() => resolveTaskOptions({}, readWorker, grantDefault, 'codex', [readCodex], hideDefaultOnly)).toThrow(OptionsDenied);
        const grantReadOnly: ConnectionOptions = { agents: [{ agent: 'codex', models: [], permissionModes: ['default', 'read-only'] }] };
        expect(resolveTaskOptions({}, readWorker, grantReadOnly, 'codex', [readCodex], hideDefaultOnly).permissionMode).toBe('read-only');
    });

    it('uses the owner default permission only while it stays visible and allowed', () => {
        const readCodex = { ...codex, permissionModes: ['default', 'auto', 'read-only', 'yolo'] } as OptionCatalogEntry;
        const readWorker: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: readCodex.permissionModes }] };
        const view = (policy: DotDispatchModelsPolicy, worker = readWorker) =>
            filterCatalogForDispatchPolicy(filterCatalogForGrant({ version: 1, defaultAgent: 'codex', agents: [readCodex] }, worker, undefined), policy);
        const preferred = (mode: string, hidden: string[] = []): DotDispatchModelsPolicy => ({ version: 1, agents: [
            { agent: 'codex', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: hidden, defaultPermissionMode: mode }] });

        const readOnly = preferred('read-only');
        expect(view(readOnly).agents[0].defaultPermissionMode).toBe('read-only');
        expect(resolveTaskOptions({}, readWorker, undefined, 'codex', [readCodex], readOnly).permissionMode).toBe('read-only');
        // An explicit current-message choice wins over the saved default.
        expect(resolveTaskOptions({ permissionMode: 'auto' }, readWorker, undefined, 'codex', [readCodex], readOnly).permissionMode).toBe('auto');

        // A hidden preferred mode falls back to the system rule, not to a higher mode.
        const hiddenPreference = preferred('yolo', ['yolo']);
        expect(view(hiddenPreference).agents[0].defaultPermissionMode).toBe('default');
        expect(resolveTaskOptions({}, readWorker, undefined, 'codex', [readCodex], hiddenPreference).permissionMode).toBe('default');
        expect(() => resolveTaskOptions({ permissionMode: 'yolo' }, readWorker, undefined, 'codex', [readCodex], hiddenPreference)).toThrow(OptionsDenied);

        // A preferred mode outside the worker/grant allowlist also falls back.
        const noAutoWorker: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['default', 'read-only', 'yolo'] }] };
        expect(view(preferred('auto'), noAutoWorker).agents[0].defaultPermissionMode).toBe('default');
        expect(resolveTaskOptions({}, noAutoWorker, undefined, 'codex', [readCodex], preferred('auto')).permissionMode).toBe('default');
        const narrowGrant = { agents: [{ agent: 'codex' as const, models: [], permissionModes: ['default', 'auto'] }] };
        expect(resolveTaskOptions({}, readWorker, narrowGrant, 'codex', [readCodex], preferred('yolo')).permissionMode).toBe('default');

        // A valid saved default can keep the preferred executor dispatchable even
        // when its system default has no safe replacement.
        const rescued = preferred('auto', ['default', 'read-only']);
        expect(resolveTaskOptions({}, readWorker, undefined, 'codex', [readCodex, claude], rescued).agent).toBe('codex');
        expect(resolveTaskOptions({}, readWorker, undefined, 'codex', [readCodex, claude], rescued).permissionMode).toBe('auto');
    });

    it('allows fullAccess as a saved default only when it is visible and fully authorized', () => {
        const cb = { ...codebuddy, permissionModes: ['default', 'bypassPermissions', 'fullAccess'] } as OptionCatalogEntry;
        const withFull: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'codebuddy', modelSource: 'machine', models: [], permissionModes: cb.permissionModes }] };
        const withoutFull: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'codebuddy', modelSource: 'machine', models: [], permissionModes: ['default', 'bypassPermissions'] }] };
        const policy: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {},
            hiddenPermissionModes: [], defaultPermissionMode: 'fullAccess' }] };
        const filtered = filterCatalogForDispatchPolicy(filterCatalogForGrant({ version: 1, defaultAgent: 'codebuddy', agents: [cb] }, withFull, undefined), policy);
        expect(filtered.agents[0].defaultPermissionMode).toBe('fullAccess');
        expect(resolveTaskOptions({ agent: 'codebuddy' }, withFull, undefined, 'codebuddy', [cb], policy).permissionMode).toBe('fullAccess');
        expect(resolveTaskOptions({ agent: 'codebuddy' }, withoutFull, undefined, 'codebuddy', [cb], policy).permissionMode).toBe('default');
        const grantWithoutFull = { agents: [{ agent: 'codebuddy' as const, models: [], permissionModes: ['default', 'bypassPermissions'] }] };
        expect(resolveTaskOptions({ agent: 'codebuddy' }, withFull, grantWithoutFull, 'codebuddy', [cb], policy).permissionMode).toBe('default');
        // Without an explicit owner choice, fullAccess never becomes the default.
        const noPreference: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: [] }] };
        expect(resolveTaskOptions({ agent: 'codebuddy' }, withFull, undefined, 'codebuddy', [cb], noPreference).permissionMode).toBe('default');
    });

    it('keeps CodeBuddy bypass and fullAccess independent in both catalog copies', () => {
        const cb = { ...codebuddy, permissionModes: ['default', 'bypassPermissions', 'fullAccess'],
            codebuddy: { ...codebuddy.codebuddy!, currentPermissionMode: 'bypassPermissions',
                permissionModes: ['default', 'bypassPermissions', 'fullAccess'] } } as OptionCatalogEntry;
        const worker: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'codebuddy', modelSource: 'machine', models: [], permissionModes: cb.permissionModes }] };
        const filteredWith = (hiddenPermissionModes: string[]) => filterCatalogForDispatchPolicy(
            filterCatalogForGrant({ version: 1, defaultAgent: 'codebuddy', agents: [cb] }, worker, undefined),
            { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes }] });
        const hideBypass = filteredWith(['bypassPermissions']);
        expect(hideBypass.agents[0].permissionModes).toEqual(['default', 'fullAccess']);
        expect(hideBypass.codebuddy?.permissionModes).toEqual(['default', 'fullAccess']);
        expect(hideBypass.codebuddy?.currentPermissionMode).toBeUndefined();
        expect(hideBypass.agents[0].defaultPermissionMode).toBe('default');
        expect(resolveTaskOptions({ agent: 'codebuddy', permissionMode: 'fullAccess' }, worker, undefined, 'codebuddy', [cb],
            { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['bypassPermissions'] }] }).permissionMode)
            .toBe('fullAccess');
        expect(() => resolveTaskOptions({ agent: 'codebuddy', permissionMode: 'bypassPermissions' }, worker, undefined, 'codebuddy', [cb],
            { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['bypassPermissions'] }] })).toThrow(OptionsDenied);

        const hideFull = filteredWith(['fullAccess']);
        expect(hideFull.agents[0].permissionModes).toEqual(['default', 'bypassPermissions']);
        expect(hideFull.codebuddy?.permissionModes).toEqual(['default', 'bypassPermissions']);
        expect(hideFull.codebuddy?.currentPermissionMode).toBe('bypassPermissions');
        expect(resolveTaskOptions({ agent: 'codebuddy', permissionMode: 'bypassPermissions' }, worker, undefined, 'codebuddy', [cb],
            { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['fullAccess'] }] }).permissionMode)
            .toBe('bypassPermissions');
        expect(() => resolveTaskOptions({ agent: 'codebuddy', permissionMode: 'fullAccess' }, worker, undefined, 'codebuddy', [cb],
            { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['fullAccess'] }] })).toThrow(OptionsDenied);
    });

    it('drops a legacy defaults-only executor when its permission default is hidden', () => {
        const legacy = { agent: 'codex', models: [], permissionModes: [], efforts: [], defaultModel: 'gpt-6.1-sol',
            defaultPermissionMode: 'default', defaultEffort: 'max' } as OptionCatalogEntry;
        const hidden: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['default'] }] };
        expect(filterCatalogForDispatchPolicy({ defaultAgent: 'codex', agents: [legacy] }, hidden).agents).toEqual([]);
        expect(() => resolveTaskOptions({}, undefined, undefined, 'codex', [legacy], hidden)).toThrow(OptionsDenied);
    });

    it('keeps legacy defaults-only entries selectable at their ambient default', () => {
        const legacy = { agent: 'codex', models: [], permissionModes: [], efforts: [], defaultModel: 'gpt-6.1-sol',
            defaultPermissionMode: 'default', defaultEffort: 'max' } as OptionCatalogEntry;
        const keep: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codex', hiddenModels: ['gpt-6-sol'], hiddenEfforts: {} }] };
        expect(filterCatalogForGrant({ version: 1, defaultAgent: 'codex', agents: [legacy] }, undefined, undefined)).toEqual({
            defaultAgent: 'codex', agents: [legacy] });
        expect(filterCatalogForDispatchPolicy({ defaultAgent: 'codex', agents: [legacy] }, keep)).toEqual({ defaultAgent: 'codex', agents: [legacy] });
        const hidden: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codex', hiddenModels: ['gpt-6.1-sol'], hiddenEfforts: {} }] };
        expect(filterCatalogForDispatchPolicy({ defaultAgent: 'codex', agents: [legacy] }, hidden).agents).toEqual([]);
        expect(() => resolveTaskOptions({}, undefined, undefined, 'codex', [legacy], hidden)).toThrow(OptionsDenied);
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
    const automatic: LaunchOptionsPolicy = { version: 1, agentSource: 'machine', agents: [] };
    const buddy: OptionCatalogEntry = { agent: 'codebuddy', models: ['default', 'native'], efforts: [],
        defaultEffort: '', defaultModel: 'default', defaultPermissionMode: 'default', permissionModes: ['default', 'fullAccess', 'bypassPermissions'] };

    it('sends Fast only on the first queued request and checks the live session for subsequent overrides', async () => {
        const live = { ...catalog[0], fastModels: ['gpt-6-sol'], efforts: ['high', 'max'] };
        const r = await setup({ launchOptions: policy, catalog: () => [live, catalog[1]], executeText: () => 'ok' });
        const grant = await r.connect();
        const sent: unknown[] = [];
        const send = r.transport.send;
        r.transport.send = (...args: unknown[]) => { sent.push(args[4]); return send(...args); };
        await r.startWorker();
        const options = { agent: 'codex', model: 'gpt-6-sol', effort: 'max', speed: 'fast' };
        const list = await r.client.request('GET', '/options?machineID=machineA', undefined, grant);
        expect(list.data.modelOptions).toContainEqual(expect.objectContaining({ model: options.model, supportsFast: true }));
        expect((await create(r, grant, 'wrong', { agent: 'claude', speed: 'fast' })).error.code).toBe('OPTION_DENIED');
        const task = await create(r, grant, 'speed', options);
        expect(task.data?.options).toMatchObject(options);
        const post = (requestID: string, speed?: string) => r.client.request('POST',
            '/sessions/' + task.data.sessionID + '/messages', { requestID, text: 'test', ...(speed ? { speed } : {}) }, grant);
        const first = await post('first');
        await r.waitForSubmitted(grant, 'first');
        expect((await post('first')).data.queueID).toBe(first.data.queueID);
        await post('second');
        await r.waitForSubmitted(grant, 'second');
        expect(sent).toEqual(['fast', undefined]);
        expect((await post('old', 'fast')).error.code).toBe('SPEED_UNSUPPORTED');
        const session = (await r.transport.sessions()).sessions.find((s: { id: string }) => s.id === task.data.sessionID);
        Object.assign(session.metadata, { flavor: 'codex', currentModelCode: options.model, codexCapabilities: { turnSpeed: true } });
        await post('third', 'standard');
        await r.waitForSubmitted(grant, 'third');
        expect(sent).toEqual(['fast', undefined, 'standard']);
    }, 15000);
    it('limits machine approval to discovered modes and checks fresh consent at launch', async () => {
        let approved = false, disabled = false;
        const r = await setup({ launchOptions: automatic, catalog: () => [buddy],
            dispatchModels: async () => ({ version: 1, agents: [{ agent: buddy.agent, hiddenModels: [], hiddenEfforts: {},
                approvedModes: approved ? ['fullAccess', 'missing'] : [], defaultPermissionMode: 'fullAccess', ...(disabled ? { disabled: true } : {}) }] }) });
        const grant = await r.connect();
        await r.startWorker();
        const list = async () => (await r.client.request('GET', '/options?machineID=machineA', undefined, grant)).data;
        const editor = (await r.ownerRequest(`/connections/${grant}/dispatch-catalog?machineID=machineA`)).body.data;
        expect(editor.management.agents[0].permissionModes).toEqual(buddy.permissionModes);
        expect((await list()).management).toBeUndefined();
        expect((await list()).agents[0].permissionModes).toEqual(['default']);
        const run = (id: string) => create(r, grant, id, { agent: 'codebuddy', permissionMode: 'fullAccess' });
        expect((await run('before')).error).toMatchObject({ code: 'OPTION_DENIED', reason: 'PERMISSION_UNAUTHORIZED' });
        approved = true;
        expect((await list()).agents[0].permissionModes).toEqual(['default', 'fullAccess']);
        expect((await run('approved')).data.options.permissionMode).toBe('fullAccess');
        approved = false;
        expect((await run('after')).ok).toBe(false);
        disabled = true;
        expect((await list()).agents).toEqual([]);
        expect(r.launches).toHaveLength(1);
    });

    it('discovers and withdraws supported executors on a signed connection without editing registrations', async () => {
        let installed = catalog;
        let hidden = false;
        const r = await setup({ launchOptions: automatic, catalog: () => installed,
            dispatchModels: async () => hidden ? { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [],
                hiddenEfforts: {}, hiddenPermissionModes: ['default'], defaultPermissionMode: 'fullAccess' }] } : { version: 1, agents: [] } });
        const grant = await r.connect();
        const limited = await r.connect({ options: { agents: [{ agent: 'claude', models: [], permissionModes: [] }] } });
        const list = async (id = grant) => (await r.client.request('GET', '/options?machineID=machineA', undefined, id)).data.agents;
        const run = (id: string, permissionMode = 'default') => create(r, grant, id, { agent: 'codebuddy', model: 'native', permissionMode });
        await r.startWorker();
        expect(await list()).toHaveLength(2);
        installed = [...catalog, buddy];
        expect((await list()).at(-1)).toMatchObject({ agent: 'codebuddy', models: buddy.models, permissionModes: ['default'] });
        expect(await list(limited)).toMatchObject([{ agent: 'claude' }]);
        expect((await create(r, limited, 'denied-agent', { agent: 'codebuddy' })).error.code).toBe('OPTION_DENIED');
        for (const mode of ['fullAccess', 'bypassPermissions']) expect((await run(mode, mode)).error.code).toBe('OPTION_DENIED');
        hidden = true;
        expect(await list()).toHaveLength(2);
        expect((await run('denied-account')).error.code).toBe('OPTION_DENIED');
        hidden = false;
        const launched = await run('installed');
        expect(launched.data.options).toMatchObject({ agent: 'codebuddy', model: 'native', permissionMode: 'default' });
        expect(r.launches[0].options).toEqual(launched.data.options);
        installed = catalog;
        expect(await list()).toHaveLength(2);
        expect((await run('removed')).error.code).toBe('OPTION_DENIED');
        expect(r.launches).toHaveLength(1);
    });

    it('keeps a narrower Control policy even for an inherited grant and a broader local registration', async () => {
        const r = await setup({ launchOptions: { ...automatic, agents: [{ agent: 'claude', models: [], permissionModes: ['bypassPermissions'] }] },
            catalog: () => [...catalog, buddy] });
        r.gatewayOptions.workers = [{ ...r.registration, launchOptions: { version: 1,
            agents: [{ agent: 'claude', modelSource: 'machine', models: [], permissionModes: [] }] } }];
        await r.restartGateway();
        const grant = await r.connect();
        await r.startWorker();
        const view = (await r.client.request('GET', '/options?machineID=machineA', undefined, grant)).data;
        expect(view.agents).toMatchObject([{ agent: 'claude', permissionModes: ['default'] }]);
        expect((await create(r, grant, 'forbidden', { agent: 'codebuddy' })).error.code).toBe('OPTION_DENIED');
        expect((await create(r, grant, 'forbidden-mode', { agent: 'claude', permissionMode: 'bypassPermissions' })).error.code).toBe('OPTION_DENIED');
        expect((await create(r, grant, 'allowed', { agent: 'claude' })).data.options.permissionMode).toBe('default');
    });

    it('requires a compatible Control to authorize discovery, preserving legacy static connections', async () => {
        for (const launchOptions of [automatic, policy]) {
            const r = await setup({ launchOptions });
            const request = r.workerClient.request.bind(r.workerClient);
            r.workerClient.request = async (...args: unknown[]) => {
                const response = await request(...args);
                delete response.launchOptions;
                return response;
            };
            const grant = await r.connect();
            await r.startWorker();
            const view = await r.client.request('GET', '/options?machineID=machineA', undefined, grant);
            if (launchOptions === automatic) expect(view.error.code).toBe('UNSUPPORTED_VERSION');
            else expect(view.data.agents).toHaveLength(2);
        }
    });

    it('preserves explicit exceptions and denies unknown executors or elevated defaults', () => {
        const restricted = { ...automatic, agents: [policy.agents[0]] };
        expect(validateGrantOptions({ agents: [{ agent: 'codebuddy', models: ['native'], permissionModes: ['fullAccess'] }] }, restricted)).toBe(false);
        expect(() => resolveTaskOptions({ model: 'gpt-6.1-sol' }, restricted, undefined, 'codex', catalog)).toThrow(OptionsDenied);
        const unsafe = [{ ...buddy, defaultPermissionMode: 'fullAccess' }, { ...buddy, agent: 'unknown' }];
        expect(filterCatalogForGrant({ version: 1, defaultAgent: 'codebuddy', agents: unsafe }, automatic, undefined).agents).toEqual([]);
        expect(() => resolveTaskOptions({}, automatic, undefined, 'codebuddy', unsafe)).toThrow(OptionsDenied);
    });

    it('lists only owned dispatch grants and exposes hidden choices only to their owner on the bound machine', async () => {
        const dispatchModels = async () => ({ version: 1, agents: [
            { agent: 'codex', hiddenModels: ['gpt-6-sol'], hiddenEfforts: {} },
        ] });
        const r = await setup({ launchOptions: policy, dispatchModels });
        const grant = await r.connect({ options: { agents: [{ agent: 'codex', models: ['gpt-6-sol'], permissionModes: ['auto'] }] } });
        const readOnly = await r.connect({ methods: ['options.list'] });
        const createOnly = await r.connect({ methods: ['tasks.create'] });
        const path = (id: string, machine = 'machineA') => `/connections/${id}/dispatch-catalog?machineID=${machine}`;
        await r.startWorker();
        expect((await r.ownerRequest('/dispatch-targets')).body.data.targets).toEqual([
            { connectionID: grant, machineID: 'machineA', name: 'Fixture assistant', workerName: 'Fixture worker', online: true },
        ]);
        expect((await r.ownerRequest('/dispatch-targets', 'GET', undefined, 'B')).body.data.targets).toEqual([]);
        expect((await r.ownerRequest(path(grant), 'GET', undefined, 'B')).status).toBe(404);
        expect((await r.ownerRequest(path(grant, 'machineB'))).status).toBe(403);
        expect((await r.ownerRequest(path(readOnly))).status).toBe(403);
        expect((await r.ownerRequest(path(createOnly))).status).toBe(403);
        const editor = await r.ownerRequest(path(grant));
        expect(editor.body.data).toMatchObject({ connectionID: grant, machineID: 'machineA', machinePolicy: 1,
            agents: [{ agent: 'codex', models: ['gpt-6.1-sol', 'gpt-6-sol'], permissionModes: ['default', 'auto'] }] });
        const options = await r.client.request('GET', '/options?machineID=machineA', undefined, grant);
        expect(options.data.agents[0].models).toEqual(['gpt-6.1-sol']);
        expect(options.data).not.toHaveProperty('machinePolicy');
        expect((await r.client.request('GET', '/options?machineID=machineA&ownerCatalog=true', undefined, grant)).ok).toBe(false);
        expect((await r.client.request('GET', path(grant), undefined, grant)).ok).toBe(false);
        await r.ownerRequest('/connections/' + grant, 'DELETE');
        expect((await r.ownerRequest(path(grant))).status).toBe(403);
        expect((await r.ownerRequest('/dispatch-targets')).body.data.targets).toEqual([]);
    });
    it('keeps different owner scopes separate and rejects revocation of a peer in flight', async () => {
        const r = await setup({ launchOptions: policy, catalog: () => catalog, dispatchModels: async () => ({ version: 1, agents: [] }) });
        const ids = [await r.connect(), await r.connect({ options: { agents: [policy.agents[1]] } })];
        const route = '/dispatch-catalog?machineID=machineA';
        expect((await r.ownerRequest(route)).body.error.code).toBe('WORKER_UNAVAILABLE');
        await r.startWorker();
        expect((await r.ownerRequest(route, 'GET', undefined, 'B')).status).toBe(403);
        expect((await r.ownerRequest(route + '&connectionID=' + ids[0])).status).toBe(400);
        const data = (await r.ownerRequest(route)).body.data;
        expect(data.catalogs).toHaveLength(2);
        for (const id of ids) {
            const group = data.catalogs.find((item: { connectionIDs: string[] }) => item.connectionIDs.includes(id));
            const legacy = await r.ownerRequest('/connections/' + id + route);
            expect({ ...group.catalog, connectionID: id }).toEqual(legacy.body.data);
        }
        const rpc = r.transport.rpc;
        r.transport.rpc = async (...args: unknown[]) => {
            await r.ownerRequest('/connections/' + ids.sort((a,b) => a.localeCompare(b))[1], 'DELETE');
            return rpc(...args);
        };
        const denied = await r.ownerRequest(route);
        expect(denied.body.error.code).toBe('GRANT_REVOKED');
        expect(denied.body.data).toBeUndefined();
        r.transport.rpc = rpc;
        const restored = (await r.ownerRequest(route)).body.data;
        expect(restored.revision).not.toBe(data.revision);
        expect(restored.catalogs).toHaveLength(1);
    });
    it('uses status capacity for a launch catalog, preserves receipt capacity and reports a timed out read', async () => {
        const r = await setup({ launchOptions: policy, timeoutMs: 450 }), grant = await r.connect();
        const poll = (readSlot: string) => r.workerClient.request('POST', '/worker/poll', { protocol: 1, readSlot });
        await poll('status');
        const response = r.client.request('GET', '/options?machineID=machineA', undefined, grant);
        expect((await poll('receipt')).data).toBeNull();
        const editor = r.ownerRequest('/dispatch-catalog?machineID=machineA');
        expect((await poll('receipt')).data).toBeNull();
        expect((await poll('status')).data?.command.ownerCatalog).toBe(true);
        const normal = (await poll('status')).data;
        expect(normal.command.method).toBe('options.list');
        expect(normal.command.ownerCatalog).toBeUndefined();
        expect((await response).error.code).toBe('CATALOG_TIMEOUT');
        expect((await editor).body.error.code).toBe('CATALOG_TIMEOUT');
        expect(r.audit).toContainEqual(expect.objectContaining({ method: '/happy-control/v1/options',
            status: 503, claimWaitMs: expect.any(Number) }));
        expect(r.spawnCount).toBe(0);
    });
    it('releases a timed-out machine read and rejects single-grant replies for multiple grants', async () => {
        const r = await setup({ launchOptions: policy, timeoutMs: 450, dispatchModels: async () => ({ version: 1, agents: [] }) });
        await r.connect();
        await r.connect();
        const route = '/dispatch-catalog?machineID=machineA';
        const poll = () => r.workerClient.request('POST', '/worker/poll', { protocol: 1, readSlot: 'status' });
        await poll();
        expect((await r.ownerRequest(route)).body.error.code).toBe('CATALOG_TIMEOUT');
        const pending = r.ownerRequest(route);
        const job = (await poll()).data;
        await r.workerClient.request('POST', '/worker/result', { jobID: job.id,
            result: { version: 1, ok: true, data: { machinePolicy: 1, machineID: 'machineA', defaultAgent: 'codex', agents: catalog } } });
        expect((await pending).status).toBe(426);
        await r.startWorker();
        expect((await r.ownerRequest(route)).status).toBe(200);
    });
    it('does not use a legacy worker options reply to edit a machine policy', async () => {
        const r = await setup({ launchOptions: policy }), grant = await r.connect();
        const poll = () => r.workerClient.request('POST', '/worker/poll', { protocol: 1 });
        await poll();
        const response = r.ownerRequest(`/connections/${grant}/dispatch-catalog?machineID=machineA`);
        expect((await r.workerClient.request('POST', '/worker/poll', { protocol: 1, readSlot: 'receipt' })).data).toBeNull();
        const job = await r.workerClient.request('POST', '/worker/poll', { protocol: 1, readSlot: 'status' });
        expect(job.data.command.ownerCatalog).toBe(true);
        await r.workerClient.request('POST', '/worker/result', { jobID: job.data.id,
            result: { version: 1, ok: true, data: { defaultAgent: 'codex', agents: catalog } } });
        expect((await response).status).toBe(426);
    });
    it('keeps discovery, daemon launch and receipt within the grant when machine defaults require more access', async () => {
        const r = await setup({ launchOptions: policy, dispatchModels: async () => ({ version: 1, agents: [
            { agent: 'codex', hiddenModels: [], hiddenEfforts: {}, defaultModel: 'gpt-6-sol', defaultPermissionMode: 'yolo' },
        ] }) });
        const restricted = await r.connect({ options: { agents: [{ agent: 'codex', models: [], permissionModes: [] }] } });
        const inherited = await r.connect();
        await r.startWorker();
        for (const [grant, model, permissionMode] of [[restricted, 'gpt-6.1-sol', 'default'], [inherited, 'gpt-6-sol', 'yolo']]) {
            const options = await r.client.request('GET', '/options?machineID=machineA', undefined, grant);
            expect(options.data.agents[0]).toMatchObject({ defaultModel: model, defaultPermissionMode: permissionMode });
            const created = await create(r, grant, 'inherit');
            if (grant === restricted) {
                expect(created.error.code).toBe('OPTION_DENIED');
                expect(r.launches).toHaveLength(0);
                continue;
            }
            expect(created.data.options).toMatchObject({ agent: 'codex', model, permissionMode });
            expect(r.launches.at(-1).options).toEqual(created.data.options);
        }
    });
    it('keeps a detected CodeBuddy gated by registration, grant and the effective permission policy', async () => {
        const detected = [...catalog, { agent: 'codebuddy', models: ['default', 'buddy'], efforts: [],
            defaultModel: 'default', defaultEffort: '', permissionModes: ['default', 'fullAccess'], defaultPermissionMode: 'default',
            codebuddy: { currentModel: 'buddy', models: [{ model: 'buddy', effortOptions: ['low', 'max'] }] } }];
        const account: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {},
            hiddenPermissionModes: ['default'], defaultPermissionMode: 'fullAccess' }] };
        const codebuddy = { agent: 'codebuddy' as const, modelSource: 'machine' as const, models: [], permissionModes: ['default'] };
        const source = { version: 1 as const, defaultAgent: 'codex', agents: detected };
        expect(dispatchOptionCatalog(source, policy, undefined, account).agents.map(a => a.agent)).toEqual(['codex', 'claude']);
        const desktop = { ...policy, agents: [...policy.agents, { ...codebuddy, permissionModes: ['default', 'fullAccess'] }] };
        expect(dispatchOptionCatalog(source, desktop, undefined, account).agents.at(-1)?.defaultPermissionMode).toBe('fullAccess');
        const launchOptions = { ...policy, agents: [...policy.agents, codebuddy] };
        let effective = account;
        const r = await setup({ launchOptions, catalog: () => detected, dispatchModels: async () => effective });
        const grant = await r.connect(), limited = await r.connect({ options: { agents: [policy.agents[1]] } });
        await r.startWorker();
        const options = async (id: string) => (await r.client.request('GET', '/options?machineID=machineA', undefined, id)).data.agents;
        expect((await options(grant)).map((a: OptionCatalogEntry) => a.agent)).toEqual(['codex', 'claude']);
        const editor = await r.ownerRequest(`/connections/${grant}/dispatch-catalog?machineID=machineA`);
        expect(editor.body.data.agents.at(-1)).toMatchObject({ agent: 'codebuddy', permissionModes: ['default'] });
        effective = { version: 1, agents: [{ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {}, defaultModel: 'buddy', defaultEffort: 'low' }] };
        expect((await options(grant)).at(-1)).toMatchObject({ agent: 'codebuddy', defaultModel: 'buddy',
            defaultEffort: 'low', defaultPermissionMode: 'default' });
        expect((await options(limited)).map((a: OptionCatalogEntry) => a.agent)).toEqual(['claude']);
        const receipt = await create(r, grant, 'machine-buddy', { agent: 'codebuddy' });
        expect(receipt.data.options).toEqual({ agent: 'codebuddy', model: 'buddy', permissionMode: 'default', effort: 'low' });
        expect(r.launches.at(-1).options).toEqual(receipt.data.options);
    });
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
            modelOptions: [{ agent: 'codebuddy', model: 'default', efforts: ['low', 'high'], defaultEffort: '', selectable: false }],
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
        expect((await create('cli-default', {})).data.options).toMatchObject({ model: 'default', effort: '' });
        expect((await create('supports-max', { model: flash })).data.options).toMatchObject({ model: flash, effort: '' });
        expect((await create('explicit-low', { model: flash, effort: 'low' })).data.options).toMatchObject({ model: flash, effort: 'low' });
        expect(r.launches.map(({ options }: { options: { effort: string } }) => options.effort)).toEqual(['', '', 'low']);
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
        expect(task.ok).toBe(true); expect(r.launches[0].options).toEqual({ agent: 'agy', model, permissionMode: 'default', effort: 'high' });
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
    it('keeps a signed stream-only AGY launch and send idempotent without a permission override', async () => {
        const model = 'Gemini 4 Neon (High)';
        const options = { agent: 'agy', model, effort: 'high' };
        const live = { ...catalog[1], agent: 'agy', models: ['default', model], permissionModes: ['bypassPermissions'],
            modelEfforts: { [model]: ['high'] }, defaultEffort: '' };
        const launchOptions = { version: 1, agents: [{ agent: 'agy', models: [model], permissionModes: live.permissionModes }] };
        const owner = { agent: 'agy', hiddenModels: [], hiddenEfforts: {} as Record<string, string[]>, defaultPermissionMode: 'bypassPermissions' };
        const r = await setup({ launchOptions, catalog: () => [live], dispatchModels: async () => ({ version: 1, agents: [owner] }) });
        const grant = await r.connect({ options: { agents: launchOptions.agents } });
        await r.startWorker();
        const { callControlTool } = await import('./mcp');
        const listed = await callControlTool(r.client, grant, 'happy_options', { machineID: 'machineA' });
        expect(listed.data.agents[0]).toMatchObject({ agent: 'agy', defaultPermissionMode: 'bypassPermissions' });
        for (const [id, invalid] of Object.entries({ wrongModel: { ...options, model: 'Gemini 4 Neon' }, wrongLevel: { ...options, effort: 'low' } }))
            expect((await create(r, grant, id, invalid)).error.code).toBe('OPTION_DENIED');
        owner.hiddenEfforts = { [model]: ['high'] };
        expect(exposedDispatchEfforts({ version: 1, agents: [owner] }, { ...catalog[0], agent: 'agy', efforts: ['high'] }, model)).toEqual(['high']);
        owner.hiddenEfforts = {};
        const task = await create(r, grant, 'neon', options);
        expect(task.data.options).toEqual({ ...options, permissionMode: 'bypassPermissions' });
        expect((await create(r, grant, 'neon', options)).data.sessionID).toBe(task.data.sessionID);
        expect(r.launches).toHaveLength(1);
        const send = () => r.client.request('POST', '/sessions/' + task.data.sessionID + '/messages', { requestID: 'first', text: 'fixture' }, grant);
        const queued = await send();
        const sent = await r.waitForSubmitted(grant, 'first');
        expect(sent.data).toMatchObject({ executionDispatched: true, queueID: queued.data.queueID });
        expect((await send()).data.queueID).toBe(sent.data.queueID);
        expect(r.sendCount).toBe(1);
    });
    it('projects only granted models and resolves the same model-specific effort in a signed launch', async () => {
        const live = { ...catalog[0], models: ['a', 'b', 'hidden', 'forbidden'], defaultModel: 'a',
            modelEfforts: { a: ['medium', 'high'], b: ['low', 'medium'], hidden: ['high'], forbidden: ['high'] } };
        const worker = { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: [] }] };
        const dispatchModels = async () => ({ version: 1, agents: [
            { agent: 'codex', hiddenModels: ['hidden'], hiddenEfforts: { b: ['medium'] } },
        ] });
        const r = await setup({ launchOptions: worker, catalog: () => [live], dispatchModels });
        const grant = await r.connect({ options: { agents: [{ agent: 'codex', models: ['a', 'b', 'hidden'], permissionModes: [] }] } });
        await r.startWorker();
        const { callControlTool } = await import('./mcp');
        const reply = await callControlTool(r.client, grant, 'happy_options', { machineID: 'machineA' });
        expect(reply.data.modelOptions).toEqual([
            { agent: 'codex', model: 'a', efforts: ['medium', 'high'], defaultEffort: 'high' },
            { agent: 'codex', model: 'b', efforts: ['low', 'medium'], defaultEffort: '' },
        ]);
        expect(JSON.stringify(reply)).not.toMatch(/hidden|forbidden/);
        for (const effort of ['unavailable', 'high']) {
            expect((await create(r, grant, 'invalid-' + effort, { model: 'b', effort })).error.code).toBe('OPTION_DENIED');
        }
        expect((await create(r, grant, 'inherit-b', { model: 'b' })).data.options.effort).toBe('');
        expect((await create(r, grant, 'explicit-b', { model: 'b', effort: 'low' })).data.options.effort).toBe('low');
        expect(r.launches.map((item: { options: { effort: string } }) => item.options.effort)).toEqual(['', 'low']);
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
    it('filters the real happy_options MCP reply and its dispatch by the owner account policy', async () => {
        const codebuddy: OptionCatalogEntry = { agent: 'codebuddy', models: ['default', 'machine-default', 'allowed-model', 'private-model'],
            permissionModes: ['default'], efforts: [], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '',
            codebuddy: { currentModel: 'machine-default', models: [
                { model: 'machine-default', effortOptions: ['low', 'high'] },
                { model: 'allowed-model', effortOptions: ['high', 'max'] },
                { model: 'private-model', effortOptions: ['max'] },
            ] } };
        const launchOptions = { version: 1 as const, agents: ['codex', 'claude', 'codebuddy'].map(agent => ({
            agent, modelSource: 'machine' as const, models: [], permissionModes: [],
        })) };
        let active: DotDispatchModelsPolicy = { version: 1, agents: [] };
        const r = await setup({ launchOptions, catalog: () => [...catalog, codebuddy], dispatchModels: async () => active });
        const grant = await r.connect(); await r.startWorker();
        const { callControlTool } = await import('./mcp');
        const before = await callControlTool(r.client, grant, 'happy_options', { machineID: 'machineA' });
        expect(before.data.agents.flatMap((agent: any) => agent.models)).toContain('gpt-6-sol');
        expect(before.data.codebuddy.models.map((profile: any) => profile.model)).toContain('private-model');

        active = { version: 1, agents: [
            { agent: 'codex', hiddenModels: ['gpt-6-sol'], hiddenEfforts: { 'gpt-6.1-sol': ['high', 'medium'] } },
            { agent: 'claude', hiddenModels: ['default'], hiddenEfforts: {} },
            { agent: 'codebuddy', hiddenModels: ['private-model'], hiddenEfforts: { 'allowed-model': ['max'] } },
        ] };
        const after = await callControlTool(r.client, grant, 'happy_options', { machineID: 'machineA' });
        expect(after.data.agents.flatMap((a: any) => a.models).length).toBeLessThan(before.data.agents.flatMap((a: any) => a.models).length);
        const codex = after.data.agents.find((agent: any) => agent.agent === 'codex');
        expect(codex).toMatchObject({ models: ['gpt-6.1-sol'], efforts: ['low', 'medium', 'high'], defaultModel: 'gpt-6.1-sol', defaultEffort: 'high' });
        expect(after.data.agents.find((agent: any) => agent.agent === 'claude')).toMatchObject({
            models: ['claude-opus-5'], defaultModel: 'default', permissionModes: ['default'] });
        expect(after.data.codebuddy.models).toEqual([
            { model: 'machine-default', effortOptions: ['low', 'high'] },
            { model: 'allowed-model', effortOptions: ['high', 'max'] },
        ]);
        expect(JSON.stringify(after)).not.toContain('private-model');
        expect(JSON.stringify(after)).not.toContain('gpt-6-sol');

        const create = (requestID: string, options?: object) => callControlTool(r.client, grant, 'happy_create_task', {
            requestID, machineID: 'machineA', projectID: 'projectA', ...(options ? { options } : {}),
        });
        expect((await create('hidden-model', { model: 'gpt-6-sol' })).error.code).toBe('OPTION_DENIED');
        expect((await create('unsupported-effort', { effort: 'unknown' })).error.code).toBe('OPTION_DENIED');
        expect((await create('hidden-codebuddy', { agent: 'codebuddy', model: 'private-model' })).error.code).toBe('OPTION_DENIED');
        expect(r.launches).toHaveLength(0);
        const ambient = await create('ambient');
        expect(ambient.data.options).toEqual({ agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'default', effort: 'high' });
        expect(r.launches[0].options).toEqual({ agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'default', effort: 'high' });
        const visible = await create('visible', { agent: 'claude', model: 'claude-opus-5', effort: 'medium' });
        expect(visible.data.options).toMatchObject({ agent: 'claude', model: 'claude-opus-5', effort: 'medium' });

        // Removing the policy restores the full authorized reply.
        active = { version: 1, agents: [] };
        const restored = await callControlTool(r.client, grant, 'happy_options', { machineID: 'machineA' });
        expect(restored.data).toEqual(before.data);
    });

    it('keeps a task created before a policy change dispatchable with its frozen options', async () => {
        const live: OptionCatalogEntry[] = [{ agent: 'codex', models: ['gpt-6.1-sol', 'gpt-6-sol'], permissionModes: ['default'],
            efforts: ['low', 'high'], defaultModel: 'gpt-6.1-sol', defaultPermissionMode: 'default', defaultEffort: 'high' }];
        const launchOptions = { version: 1 as const, agents: [{ agent: 'codex' as const, modelSource: 'machine' as const, models: [], permissionModes: ['default'] }] };
        let active: DotDispatchModelsPolicy = { version: 1, agents: [{ agent: 'codex', hiddenModels: ['gpt-6.1-sol'], hiddenEfforts: {} }] };
        const r = await setup({ launchOptions, catalog: () => live, dispatchModels: async () => active });
        const grant = await r.connect(); await r.startWorker();
        const { callControlTool } = await import('./mcp');
        const created = await callControlTool(r.client, grant, 'happy_create_task', { requestID: 'frozen', machineID: 'machineA', projectID: 'projectA', options: { model: 'gpt-6-sol' } });
        expect(created.data.options).toMatchObject({ model: 'gpt-6-sol' });

        // The owner now hides the model that task actually launched with. The
        // running task keeps its frozen options; only new dispatches narrow.
        active = { version: 1, agents: [{ agent: 'codex', hiddenModels: ['gpt-6.1-sol', 'gpt-6-sol'], hiddenEfforts: {} }] };
        const sent = await callControlTool(r.client, grant, 'happy_send', { requestID: 'frozen-send', sessionID: created.data.sessionID, text: 'fixture follow-up' });
        expect(sent.data.state).toBe('queued');
        await r.waitForSubmitted(grant, 'frozen-send');
        expect(r.sendCount).toBe(1);
        expect((await callControlTool(r.client, grant, 'happy_create_task', { requestID: 'new-dispatch', machineID: 'machineA', projectID: 'projectA' })).error.code)
            .toBe('OPTION_DENIED');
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

    it('resolves AGY stable slug IDs and unique legacy/current display names, and rejects unknown or ambiguous names', () => {
        const agyEntry: OptionCatalogEntry = {
            agent: 'agy',
            models: ['default', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-carbon-high'],
            permissionModes: ['default', 'bypassPermissions'],
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultModel: 'default',
            defaultPermissionMode: 'default',
            defaultEffort: '',
            currentModel: 'gemini-4-neon-high',
            modelEfforts: {
                default: ['high'],
                'gemini-4-neon-high': ['high'],
                'gemini-4-neon-xhigh': ['xhigh'],
                'gemini-4-carbon-high': ['high'],
            },
            modelLabels: {
                'gemini-4-neon-high': 'Gemini Neon (High)',
                'gemini-4-neon-xhigh': 'Gemini Neon (XHigh)',
                'gemini-4-carbon-high': 'Gemini Carbon (High)',
            },
        };
        const agyPolicy: LaunchOptionsPolicy = {
            version: 1,
            agents: [{ agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['default', 'bypassPermissions'] }],
        };
        const accountPolicy: DotDispatchModelsPolicy = {
            version: 1,
            agents: [{ agent: 'agy', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: [], defaultPermissionMode: 'bypassPermissions' }],
        };

        // Discovery publishes canonical slug IDs plus display labels/aliases in modelOptions.
        const published = dispatchOptionCatalog({ version: 1, defaultAgent: 'agy', agents: [agyEntry] }, agyPolicy, undefined, accountPolicy);
        expect(published.agents[0]?.models).toEqual(['default', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-carbon-high']);
        const publishedModelOptions = 'modelOptions' in published ? published.modelOptions : undefined;
        expect(publishedModelOptions?.find(m => m.model === 'gemini-4-neon-high')).toMatchObject({
            agent: 'agy',
            model: 'gemini-4-neon-high',
            label: 'Gemini Neon (High)',
            aliases: ['Gemini Neon (High)'],
            efforts: ['high'],
        });

        const noNative = { ...agyEntry, models: agyEntry.models.slice(1), currentModel: undefined };
        const picks = { ...accountPolicy, agents: [{ ...accountPolicy.agents[0],
            defaultModel: 'gemini-4-neon-xhigh', defaultEffort: 'xhigh' }] };
        const launch = (model?: string, effort?: string) =>
            resolveTaskOptions({ agent: 'agy', model, effort }, agyPolicy, undefined, 'agy', [noNative], picks);
        expect(launch()).toMatchObject({ model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
        expect(launch('gemini-4-carbon-high')).toMatchObject({ model: 'gemini-4-carbon-high', effort: 'high' });
        expect(() => launch('gemini-4-carbon-high', 'xhigh')).toThrow(OptionsDenied);
        expect(() => resolveTaskOptions({}, agyPolicy, undefined, 'agy', [noNative], accountPolicy)).toThrow(OptionsDenied);
        expect(publishedModelOptions?.find(m => m.model === 'gemini-4-carbon-high')?.defaultEffort).toBe('high');

        // Stable ID, current display name, and exact legacy slug-display name all resolve to canonical gemini-4-neon-high.
        for (const requestedModel of ['gemini-4-neon-high', 'Gemini Neon (High)', 'Gemini 4 Neon (High)']) {
            expect(resolveTaskOptions({ agent: 'agy', model: requestedModel, effort: 'high' }, agyPolicy, undefined, 'agy', [agyEntry], accountPolicy))
                .toEqual({ agent: 'agy', model: 'gemini-4-neon-high', permissionMode: 'bypassPermissions', effort: 'high' });
        }

        // Unknown models and mismatched versions fail closed (never fall back to default or another model).
        for (const bad of ['Gemini 5 Neon (High)', 'Gemini 3.8 Flash (High)', 'Gemini Neon (Unknown)']) {
            expect(() => resolveTaskOptions({ agent: 'agy', model: bad, effort: 'high' }, agyPolicy, undefined, 'agy', [agyEntry], accountPolicy))
                .toThrow(OptionsDenied);
        }

        // Ambiguous display label fails closed.
        const ambiguousEntry: OptionCatalogEntry = {
            ...agyEntry,
            models: ['default', 'gemini-4-neon-high', 'gemini-4-neon-alt-high'],
            modelLabels: {
                'gemini-4-neon-high': 'Gemini Neon (High)',
                'gemini-4-neon-alt-high': 'Gemini Neon (High)',
            },
        };
        expect(() => resolveTaskOptions({ agent: 'agy', model: 'Gemini Neon (High)', effort: 'high' }, agyPolicy, undefined, 'agy', [ambiguousEntry], accountPolicy))
            .toThrow(OptionsDenied);

        // Hiding under old or current display name still hides the canonical slug ID.
        const hiddenByLegacy: DotDispatchModelsPolicy = {
            version: 1,
            agents: [{ agent: 'agy', hiddenModels: ['Gemini 4 Neon (High)'], hiddenEfforts: {}, hiddenPermissionModes: [], defaultPermissionMode: 'bypassPermissions' }],
        };
        expect(() => resolveTaskOptions({ agent: 'agy', model: 'gemini-4-neon-high', effort: 'high' }, agyPolicy, undefined, 'agy', [agyEntry], hiddenByLegacy))
            .toThrow(OptionsDenied);

        // Helium High hidden under legacy display name never hides Helium XHigh.
        const heliumEntry: OptionCatalogEntry = {
            agent: 'agy',
            models: ['default', 'gemini-helium-high', 'gemini-helium-xhigh'],
            permissionModes: ['default', 'bypassPermissions'],
            efforts: ['high', 'xhigh'],
            defaultModel: 'default',
            defaultPermissionMode: 'default',
            defaultEffort: '',
            currentModel: 'gemini-helium-high',
            modelEfforts: {
                default: ['high'],
                'gemini-helium-high': ['high'],
                'gemini-helium-xhigh': ['xhigh'],
            },
            modelLabels: {
                'gemini-helium-high': 'Gemini Helium (High)',
                'gemini-helium-xhigh': 'Gemini Helium (XHigh)',
            },
        };
        const heliumHiddenHigh: DotDispatchModelsPolicy = {
            version: 1,
            agents: [{ agent: 'agy', hiddenModels: ['Gemini Helium (High)'], hiddenEfforts: {}, hiddenPermissionModes: [], defaultPermissionMode: 'bypassPermissions' }],
        };
        const heliumFiltered = dispatchOptionCatalog({ version: 1, defaultAgent: 'agy', agents: [heliumEntry] }, agyPolicy, undefined, heliumHiddenHigh);
        expect(heliumFiltered.agents[0]?.models).toEqual(['gemini-helium-xhigh']);

        // hiddenEfforts keyed by legacy display name matches slug even without modelLabels, and applies via default -> currentModel.
        const heliumNoLabels: OptionCatalogEntry = {
            ...heliumEntry,
            modelLabels: undefined,
        };
        const legacyEffortHide: DotDispatchModelsPolicy = {
            version: 1,
            agents: [{ agent: 'agy', hiddenModels: [], hiddenEfforts: { 'Gemini Helium (High)': ['high'] }, hiddenPermissionModes: [], defaultPermissionMode: 'bypassPermissions' }],
        };
        expect(exposedDispatchEfforts(legacyEffortHide, heliumNoLabels, 'gemini-helium-high')).toEqual(['high']);
        expect(exposedDispatchEfforts(legacyEffortHide, heliumNoLabels, 'default')).toEqual(['high']);
        expect(exposedDispatchEfforts(legacyEffortHide, heliumNoLabels, 'gemini-helium-xhigh')).toEqual(['xhigh']);

        // Unique punctuation/casing display variants resolve cleanly, and AGY policy intersection handles slug vs legacy display name.
        expect(canonicalizeCatalogModel(agyEntry, 'Gemini Neon High')).toEqual({ status: 'matched', model: 'gemini-4-neon-high', via: 'slug' });
        const intersected = intersectLaunchScope(
            { version: 1, agents: [{ agent: 'agy', models: ['gemini-4-neon-high'], permissionModes: ['bypassPermissions'] }] },
            { version: 1, agents: [{ agent: 'agy', models: ['Gemini 4 Neon (High)'], permissionModes: ['bypassPermissions'] }] },
        );
        expect(intersected.agents).toEqual([{ agent: 'agy', models: ['gemini-4-neon-high'], permissionModes: ['bypassPermissions'] }]);
    });

    it('unifies Codex ambient default permissionMode between options discovery and resolveTaskOptions without widening permissions (seq=3963 / 60793b64)', () => {
        // Exact 4090Wsl2 live topology: Codex live catalog offers default + 4 modes,
        // worker allowlist lists only non-default overrides ['auto', 'safe-yolo', 'read-only', 'yolo'],
        // and owner dispatch policy hides 'auto' and prefers 'yolo' as defaultPermissionMode.
        const codex4090: OptionCatalogEntry = {
            agent: 'codex',
            models: ['gpt-6.3-astra'],
            permissionModes: ['auto', 'safe-yolo', 'read-only', 'yolo', 'default'],
            efforts: ['medium', 'high', 'xhigh', 'max'],
            defaultModel: 'gpt-6.3-astra',
            defaultPermissionMode: 'default',
            defaultEffort: 'high',
        };
        const worker4090: LaunchOptionsPolicy = {
            version: 1,
            agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['auto', 'safe-yolo', 'read-only', 'yolo'] }],
        };
        const ownerPolicy4090: DotDispatchModelsPolicy = {
            version: 1,
            agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['auto'], defaultPermissionMode: 'yolo', defaultEffort: 'high' }],
        };
        const advertised = dispatchOptionCatalog({ version: 1, defaultAgent: 'codex', agents: [codex4090] }, worker4090, undefined, ownerPolicy4090);
        const codexView = advertised.agents[0]!;
        expect(codexView.permissionModes).toEqual(['safe-yolo', 'read-only', 'yolo', 'default']);
        expect(codexView.defaultPermissionMode).toBe('yolo');

        // Every mode advertised in discovery MUST be accepted by resolveTaskOptions (no discovery/create split!).
        for (const mode of codexView.permissionModes) {
            const resolved = resolveTaskOptions(
                { agent: 'codex', effort: 'medium', permissionMode: mode },
                worker4090,
                undefined,
                'codex',
                [codex4090],
                ownerPolicy4090,
            );
            expect(resolved).toEqual({ agent: 'codex', model: 'gpt-6.3-astra', permissionMode: mode, effort: 'medium' });
        }
        // Continuation / resume check without dispatchPolicy (exact worker.ts:1634 / 88 path) MUST also accept explicit 'default'!
        expect(resolveTaskOptions(
            { agent: 'codex', effort: 'medium', permissionMode: 'default' },
            worker4090,
            undefined,
            'codex',
            [codex4090],
        )).toEqual({ agent: 'codex', model: 'gpt-6.3-astra', permissionMode: 'default', effort: 'medium' });

        // Restricted mode ('read-only') works cleanly.
        expect(resolveTaskOptions(
            { agent: 'codex', effort: 'medium', permissionMode: 'read-only' },
            worker4090,
            undefined,
            'codex',
            [codex4090],
            ownerPolicy4090,
        ).permissionMode).toBe('read-only');

        // Security invariants MUST NOT widen:
        // 1) Hidden 'auto' stays denied.
        expect(() => resolveTaskOptions({ agent: 'codex', permissionMode: 'auto' }, worker4090, undefined, 'codex', [codex4090], ownerPolicy4090))
            .toThrow(OptionsDenied);
        // 2) Hidden 'default' stays denied in both discovery and create.
        const hideDefault: DotDispatchModelsPolicy = {
            version: 1,
            agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: ['auto', 'default'], defaultPermissionMode: 'read-only' }],
        };
        expect(dispatchOptionCatalog({ version: 1, defaultAgent: 'codex', agents: [codex4090] }, worker4090, undefined, hideDefault).agents[0]!.permissionModes)
            .toEqual(['safe-yolo', 'read-only', 'yolo']);
        expect(() => resolveTaskOptions({ agent: 'codex', permissionMode: 'default' }, worker4090, undefined, 'codex', [codex4090], hideDefault))
            .toThrow(OptionsDenied);
        // 3) Grant narrowing to ['read-only'] still blocks 'yolo' and 'safe-yolo' (no privilege widening).
        const readOnlyGrant: ConnectionOptions = { agents: [{ agent: 'codex', models: [], permissionModes: ['read-only'] }] };
        expect(() => resolveTaskOptions({ agent: 'codex', permissionMode: 'yolo' }, worker4090, readOnlyGrant, 'codex', [codex4090], ownerPolicy4090))
            .toThrow(OptionsDenied);
        expect(() => resolveTaskOptions({ agent: 'codex', permissionMode: 'safe-yolo' }, worker4090, readOnlyGrant, 'codex', [codex4090], ownerPolicy4090))
            .toThrow(OptionsDenied);
        // 4) Stream-only AGY (without 'default' in live catalog permissionModes) NEVER accepts 'default'.
        const streamAgy: OptionCatalogEntry = {
            agent: 'agy', models: ['default'], permissionModes: ['bypassPermissions'], efforts: ['high'],
            defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '',
        };
        const agyWorker: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['bypassPermissions'] }] };
        expect(() => resolveTaskOptions({ agent: 'agy', permissionMode: 'default' }, agyWorker, undefined, 'agy', [streamAgy]))
            .toThrow(OptionsDenied);
    });
});
