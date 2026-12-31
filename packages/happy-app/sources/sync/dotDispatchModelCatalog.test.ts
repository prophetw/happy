import { afterEach, describe, expect, it, vi } from 'vitest';
import { expandDispatchPolicyModelSet, readDotDispatchModels, dotDispatchMachineKey, type DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { saveDotDispatchModelsPolicy } from './dotDispatchModelsKv';
import type { Machine, MachineMetadata } from './storageTypes';
import {
    collectDotDispatchCatalog, migrateDispatchPolicyForCatalog, readDispatchCatalog,
    countDispatchDefaults,
    countHiddenDispatchChoices,
    emptyDispatchPolicy,
    withDispatchDefaultPermissionMode,
    withDispatchEffortVisible,
    withDispatchModelDefaults,
    withDispatchModelVisible,
    withDispatchPermissionModeVisible,
} from './dotDispatchModelCatalog';

function metadata(overrides: Partial<MachineMetadata> = {}): MachineMetadata {
    return {
        host: 'fixture', platform: 'linux', happyCliVersion: '1.2.5', happyHomeDir: '/home/.happy', homeDir: '/home',
        cliAvailability: { claude: true, codex: true, gemini: false, openclaw: false, agy: true, codebuddy: true, detectedAt: 0 },
        codexModels: { options: [{ code: 'gpt-6.1-sol', value: 'GPT-6.1 Sol', thinkingLevels: ['low', 'high'], defaultThinkingLevel: 'high' }], currentCode: 'gpt-6.1-sol' },
        claudeModels: { options: [{ code: 'claude-opus-5', value: 'Opus 5' }], currentCode: 'claude-opus-5' },
        agyModels: { options: [{ code: 'Gemini 4 Neon (High)', value: 'Gemini 4 Neon (High)' }], currentCode: 'Gemini 4 Neon (High)' },
        codebuddyOptions: {
            models: [{ code: 'default', value: 'Default' }, { code: 'deepseek-v4.1-flash', value: 'DeepSeek Flash' }],
            currentModelCode: 'deepseek-v4.1-flash', permissionModes: [
                { code: 'bypassPermissions', value: 'Bypass Permissions', description: 'Still asks for HIGH/CRITICAL commands.' },
                { code: 'fullAccess', value: 'Full Access', description: 'Skips all permission checks.' },
            ],
            details: { currentModel: 'deepseek-v4.1-flash', models: [{ model: 'deepseek-v4.1-flash', effortOptions: ['low', 'max'] }] },
        },
        ...overrides,
    };
}
const machine = (id: string, value: MachineMetadata): Machine => ({ id, metadata: value } as unknown as Machine);

describe('Dot dispatch settings catalog', () => {
    const target = { machineID: 'a', connectionID: 'grant-a' };
    const agent = (agent: string, models: string[], permissionModes = ['default']) => ({
        agent, models, permissionModes, defaultModel: models[0], defaultEffort: '', defaultPermissionMode: 'default', efforts: ['low', 'high'],
    });
    const mini = { ...target, machinePolicy: 1, defaultAgent: 'claude', agents: [
        agent('claude', ['default', 'claude-opus-5']), agent('agy', ['default', 'Gemini 4 Neon (High)']),
    ], modelOptions: [{ agent: 'agy', model: 'default', efforts: ['high'], defaultEffort: 'high' }] };
    const other = { ...mini, machineID: 'b', connectionID: 'grant-b', agents: [
        agent('codex', ['gpt-6.1-sol'], ['read-only', 'default']), ...mini.agents,
        agent('codebuddy', ['default', 'deepseek-v4.1-flash'], ['fullAccess', 'default']),
    ], codebuddy: metadata().codebuddyOptions?.details };

    it('uses only the selected grant even when the machine detects more CLIs or the account contains stale choices', () => {
        const policy: DotDispatchModelsPolicy = { version: 1, agents: [
            { agent: 'codebuddy', hiddenModels: ['retired'], hiddenEfforts: {}, defaultPermissionMode: 'fullAccess' },
            { agent: 'claude', hiddenModels: ['claude-opus-5'], hiddenEfforts: { default: ['ultra'] }, hiddenPermissionModes: ['yolo'] },
        ] };
        const catalog = collectDotDispatchCatalog(readDispatchCatalog(target, mini), machine('a', metadata()), policy);
        expect(catalog.map(row => row.agent)).toEqual(['claude', 'agy']);
        expect(catalog[0].models.map(m => m.model)).toEqual(['default', 'claude-opus-5']);
        expect(catalog[0].models[0].efforts.map(e => e.key)).toEqual(['low', 'high']);
        expect(catalog[0].availableModels).toEqual([]); // native default follows the hidden model
        expect(catalog[0].permissionModes.map(m => m.key)).toEqual(['default']);
        expect(catalog[1].models[0].efforts.map(e => e.key)).toEqual(['high']);
        const full = collectDotDispatchCatalog(readDispatchCatalog(other, other), machine('b', metadata()), policy);
        expect(full.map(row => row.agent)).toEqual(['codex', 'claude', 'agy', 'codebuddy']);
        expect(full[0].permissionModes.map(mode => mode.key)).toEqual(['read-only', 'default']);
        const buddy = full[3];
        expect(buddy.models.map(m => m.model)).toEqual(['default', 'deepseek-v4.1-flash']);
        expect(buddy.models.map(m => m.efforts.map(e => e.key))).toEqual([['low', 'max'], ['low', 'max']]);
        expect(buddy.permissionModes.map(mode => mode.key)).toEqual(['fullAccess', 'default']);
        expect(buddy.permissionModes[0].description).toContain('Skips all permission checks');
    });

    it('warns when inherited permissions leave no safe launch, without promoting the visible elevated mode', () => {
        const catalog = readDispatchCatalog(other, other);
        const hidden = withDispatchPermissionModeVisible(emptyDispatchPolicy(), 'codebuddy', 'default', false);
        const allowed = withDispatchDefaultPermissionMode(hidden, 'codebuddy', 'fullAccess');
        expect(collectDotDispatchCatalog(catalog, undefined, hidden)[3].effectivePermission).toBeUndefined();
        expect(collectDotDispatchCatalog(catalog, undefined, allowed)[3].effectivePermission).toBe('fullAccess');
        const limited = readDispatchCatalog(other, { ...other, agents: [agent('codebuddy', ['default'])] });
        expect(collectDotDispatchCatalog(limited, undefined, allowed)[0].effectivePermission).toBeUndefined();
        expect(collectDotDispatchCatalog(limited, undefined, emptyDispatchPolicy())[0].effectivePermission).toBe('default');
    });

    it('rejects another connection, machine or legacy response and cannot select an implicit default', () => {
        expect(() => readDispatchCatalog(target, other)).toThrow();
        expect(() => readDispatchCatalog(target, { ...mini, connectionID: 'other' })).toThrow();
        expect(() => readDispatchCatalog(target, { ...mini, machinePolicy: undefined })).toThrow();
        const catalog = readDispatchCatalog(target, { ...mini, modelOptions: [
            { agent: 'claude', model: 'default', selectable: false, defaultEffort: '' },
        ] });
        const rows = collectDotDispatchCatalog(catalog, machine('b', metadata()));
        expect(rows[0].availableModels.map(m => m.model)).toEqual(['claude-opus-5']);
        expect(rows[0].models[1].label).toBe('claude-opus-5');
        expect(collectDotDispatchCatalog({ ...catalog, fixedAgent: true })).toEqual([]);
    });

    it('toggles models and per-model efforts without disturbing other choices', () => {
        let policy = emptyDispatchPolicy();
        expect(countHiddenDispatchChoices(policy)).toEqual({ models: 0, efforts: 0, permissionModes: 0 });
        policy = withDispatchModelVisible(policy, 'codex', 'gpt-6.1-sol', false);
        expect(policy).toEqual({ version: 1, agents: [{ agent: 'codex', hiddenModels: ['gpt-6.1-sol'], hiddenEfforts: {}, hiddenPermissionModes: [] }] });
        policy = withDispatchEffortVisible(policy, 'claude', 'claude-opus-5', 'high', false);
        policy = withDispatchEffortVisible(policy, 'claude', 'claude-opus-5', 'max', false);
        expect(countHiddenDispatchChoices(policy)).toEqual({ models: 1, efforts: 2, permissionModes: 0 });
        policy = withDispatchModelVisible(policy, 'codex', 'gpt-6.1-sol', true);
        expect(policy.agents.find(row => row.agent === 'codex')).toBeUndefined();
        policy = withDispatchEffortVisible(policy, 'claude', 'claude-opus-5', 'high', true);
        expect(policy.agents.find(row => row.agent === 'claude')?.hiddenEfforts).toEqual({ 'claude-opus-5': ['max'] });
        policy = withDispatchEffortVisible(policy, 'claude', 'claude-opus-5', 'max', true);
        expect(policy).toEqual(emptyDispatchPolicy());
    });

    it('drops a model’s effort hides when the model itself is hidden and re-shown', () => {
        const policy = withDispatchEffortVisible(withDispatchModelVisible(emptyDispatchPolicy(), 'codex', 'gpt-6.1-sol', false),
            'codex', 'gpt-6.1-sol', 'high', false);
        expect(policy.agents[0].hiddenEfforts).toEqual({});
        const reShown = withDispatchModelVisible(policy, 'codex', 'gpt-6.1-sol', true);
        expect(reShown).toEqual(emptyDispatchPolicy());
    });

    it('toggles executor permission modes independently and preserves model/effort hides', () => {
        let policy = withDispatchPermissionModeVisible(emptyDispatchPolicy(), 'codebuddy', 'bypassPermissions', false);
        expect(countHiddenDispatchChoices(policy).permissionModes).toBe(1);
        expect(policy.agents[0].hiddenPermissionModes).toEqual(['bypassPermissions']);
        // Bypass and fullAccess are separate keys: hiding one leaves the other visible.
        policy = withDispatchPermissionModeVisible(policy, 'codebuddy', 'fullAccess', false);
        expect(policy.agents[0].hiddenPermissionModes).toEqual(['bypassPermissions', 'fullAccess']);
        policy = withDispatchPermissionModeVisible(policy, 'codebuddy', 'bypassPermissions', true);
        expect(policy.agents[0].hiddenPermissionModes).toEqual(['fullAccess']);
        policy = withDispatchModelVisible(policy, 'codex', 'gpt-6.1-sol', false);
        expect(policy.agents.find(row => row.agent === 'codebuddy')?.hiddenPermissionModes).toEqual(['fullAccess']);
        expect(policy.agents.find(row => row.agent === 'codex')?.hiddenPermissionModes).toEqual([]);
        policy = withDispatchPermissionModeVisible(policy, 'codebuddy', 'fullAccess', true);
        expect(policy).toEqual({ version: 1, agents: [{ agent: 'codex', hiddenModels: ['gpt-6.1-sol'], hiddenEfforts: {}, hiddenPermissionModes: [] }] });
    });

    it('keeps a default permission override with hides and clears it when that mode is hidden', () => {
        let policy = withDispatchDefaultPermissionMode(emptyDispatchPolicy(), 'codebuddy', 'bypassPermissions');
        expect(policy.agents[0]).toEqual({ agent: 'codebuddy', hiddenModels: [], hiddenEfforts: {},
            hiddenPermissionModes: [], defaultPermissionMode: 'bypassPermissions' });
        expect(countDispatchDefaults(policy)).toBe(1);
        policy = withDispatchModelVisible(policy, 'codex', 'gpt-6.1-sol', false);
        expect(policy.agents.find(row => row.agent === 'codebuddy')?.defaultPermissionMode).toBe('bypassPermissions');
        policy = withDispatchEffortVisible(policy, 'codebuddy', 'deepseek-v4.1-flash', 'max', false);
        expect(policy.agents.find(row => row.agent === 'codebuddy')?.defaultPermissionMode).toBe('bypassPermissions');
        // Hiding the selected default clears the override.
        policy = withDispatchPermissionModeVisible(policy, 'codebuddy', 'bypassPermissions', false);
        expect(policy.agents.find(row => row.agent === 'codebuddy')?.defaultPermissionMode).toBeUndefined();
        expect(countDispatchDefaults(policy)).toBe(0);
        // A hidden mode cannot be selected; follow-system clears the field.
        policy = withDispatchDefaultPermissionMode(policy, 'codebuddy', 'bypassPermissions');
        expect(policy.agents.find(row => row.agent === 'codebuddy')?.hiddenPermissionModes).toContain('bypassPermissions');
        expect(policy.agents.find(row => row.agent === 'codebuddy')?.defaultPermissionMode).toBeUndefined();
        policy = withDispatchDefaultPermissionMode(policy, 'codebuddy', 'fullAccess');
        policy = withDispatchDefaultPermissionMode(policy, 'codebuddy', undefined);
        expect(policy.agents.find(row => row.agent === 'codebuddy')?.defaultPermissionMode).toBeUndefined();
    });

    describe('AGY stable IDs and legacy display-name parity', () => {
        afterEach(() => {
            vi.unstubAllGlobals();
        });

        const miniTarget = { machineID: 'daeef0e8-9e80-4c74-a39f-a44262e75789', connectionID: 'grant-mini' };
        const agyCatalogPayload = (withModelOptions = true) => ({
            ...miniTarget,
            machinePolicy: 1 as const,
            defaultAgent: 'agy',
            agents: [{
                agent: 'agy',
                models: ['default', 'gemini-4-neon-high', 'gemini-helium-high', 'gemini-helium-xhigh', 'gemini-helium-low', 'gemini-helium-medium'],
                permissionModes: ['default', 'bypassPermissions'],
                defaultModel: 'default',
                defaultEffort: '',
                defaultPermissionMode: 'default',
                efforts: ['low', 'medium', 'high', 'xhigh'],
            }],
            ...(withModelOptions ? {
                modelOptions: [
                    { agent: 'agy', model: 'gemini-4-neon-high', label: 'Gemini Neon (High)', aliases: ['Gemini Neon (High)'], efforts: ['high'], defaultEffort: '' },
                    { agent: 'agy', model: 'gemini-helium-high', label: 'Gemini Helium (High)', aliases: ['Gemini Helium (High)'], efforts: ['high'], defaultEffort: '' },
                    { agent: 'agy', model: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)', aliases: ['Gemini Helium (XHigh)'], efforts: ['xhigh'], defaultEffort: '' },
                    { agent: 'agy', model: 'gemini-helium-low', label: 'Gemini Helium (Low)', aliases: ['Gemini Helium (Low)'], efforts: ['low'], defaultEffort: '' },
                    { agent: 'agy', model: 'gemini-helium-medium', label: 'Gemini Helium (Medium)', aliases: ['Gemini Helium (Medium)'], efforts: ['medium'], defaultEffort: '' },
                ],
            } : {}),
        });
        const agyMeta = () => machine(miniTarget.machineID, metadata({
            agyModels: {
                currentCode: 'gemini-4-neon-high',
                options: [
                    { code: 'gemini-4-neon-high', value: 'Gemini Neon (High)' },
                    { code: 'gemini-helium-high', value: 'Gemini Helium (High)' },
                    { code: 'gemini-helium-xhigh', value: 'Gemini Helium (XHigh)' },
                    { code: 'gemini-helium-low', value: 'Gemini Helium (Low)' },
                    { code: 'gemini-helium-medium', value: 'Gemini Helium (Medium)' },
                ],
            },
        }));

        it('treats legacy display-name hides as hidden without confusing High and XHigh, matching Worker expansion', () => {
            const policy: DotDispatchModelsPolicy = {
                version: 1,
                agents: [{
                    agent: 'agy',
                    hiddenModels: ['Gemini Helium (High)', 'Gemini Helium (Low)', 'gemini-helium-low', 'Gemini 4 Neon (Low)'],
                    hiddenEfforts: {},
                    hiddenPermissionModes: [],
                    defaultPermissionMode: 'bypassPermissions',
                }],
            };
            for (const withOpts of [true, false]) {
                const parsed = readDispatchCatalog(miniTarget, agyCatalogPayload(withOpts));
                const [agy] = collectDotDispatchCatalog(parsed, withOpts ? agyMeta() : undefined, policy);
                const byModel = new Map(agy.models.map(m => [m.model, m]));
                expect(byModel.get('gemini-helium-high')?.hidden).toBe(true);
                expect(byModel.get('gemini-helium-xhigh')?.hidden).toBe(false);
                expect(byModel.get('gemini-helium-low')?.hidden).toBe(true);
                expect(byModel.get('gemini-helium-medium')?.hidden).toBe(false);
                expect(byModel.get('gemini-4-neon-high')?.hidden).toBe(false);
                expect(agy.availableModels.map(m => m.model)).toEqual([
                    'default',
                    'gemini-4-neon-high',
                    'gemini-helium-xhigh',
                    'gemini-helium-medium',
                ]);
                // Worker expandDispatchPolicyModelSet yields the exact same hidden model set.
                const workerHidden = expandDispatchPolicyModelSet('agy', agy.modelIdentities, policy.agents[0].hiddenModels);
                expect(parsed.agents[0].models.filter(m => !workerHidden.has(m))).toEqual(agy.availableModels.map(m => m.model));
            }
        });

        it('clears both legacy and canonical entries when re-enabling a model, migrates unique legacy values on save, and reads back consistently', async () => {
            const initialPolicy: DotDispatchModelsPolicy = {
                version: 1,
                agents: [
                    {
                        agent: 'agy',
                        hiddenModels: [
                            'Gemini Helium (High)',
                            'gemini-helium-high',
                            'Gemini Helium (Low)',
                            'gemini-helium-low',
                            'Gemini 4 Neon (Low)',
                            'Legacy Unknown Model',
                        ],
                        hiddenEfforts: {
                            'Gemini Helium (XHigh)': ['xhigh'],
                            'Legacy Unknown Model': ['low'],
                        },
                        hiddenPermissionModes: [],
                        defaultPermissionMode: 'bypassPermissions',
                        defaultModel: 'Gemini Helium (XHigh)',
                        defaultEffort: 'xhigh',
                    },
                    {
                        agent: 'codebuddy',
                        hiddenModels: ['glm-5.3'],
                        hiddenEfforts: { 'minimax-m4': ['medium'] },
                        hiddenPermissionModes: ['plan'],
                    },
                ],
            };
            const accountPolicy: DotDispatchModelsPolicy = {
                version: 1,
                agents: [{ agent: 'agy', hiddenModels: ['Orchestrator (Argon)'], hiddenEfforts: {}, hiddenPermissionModes: [] }],
            };

            const parsed = readDispatchCatalog(miniTarget, agyCatalogPayload(true));
            const [agy] = collectDotDispatchCatalog(parsed, agyMeta(), initialPolicy);
            expect(agy.savedDefaultModel).toBe('gemini-helium-xhigh');
            expect(agy.models.find(m => m.model === 'gemini-helium-xhigh')?.hiddenEfforts).toEqual(['xhigh']);

            // Re-enable XHigh effort under canonical slug first so the valid defaultEffort ('xhigh') stays intact.
            const effortCleared = withDispatchEffortVisible(initialPolicy, 'agy', 'gemini-helium-xhigh', 'xhigh', true, agy.modelIdentities);
            expect(effortCleared.agents.find(r => r.agent === 'agy')?.hiddenEfforts).toEqual({
                'Legacy Unknown Model': ['low'],
            });

            // Re-enable Helium High: removes both display name and slug without touching XHigh, unknown, or other machine entries.
            const reEnabled = withDispatchModelVisible(effortCleared, 'agy', 'gemini-helium-high', true, agy.modelIdentities);
            expect(reEnabled.agents.find(r => r.agent === 'agy')?.hiddenModels).toEqual([
                'Gemini Helium (Low)',
                'gemini-helium-low',
                'Gemini 4 Neon (Low)',
                'Legacy Unknown Model',
            ]);

            // Save migration canonicalizes uniquely matched legacy names while preserving unknown/other-agent keys.
            const migrated = migrateDispatchPolicyForCatalog(reEnabled, collectDotDispatchCatalog(parsed, agyMeta(), reEnabled));
            expect(migrated.agents.find(r => r.agent === 'agy')).toEqual({
                agent: 'agy',
                hiddenModels: ['gemini-helium-low', 'Gemini 4 Neon (Low)', 'Legacy Unknown Model'],
                hiddenEfforts: { 'Legacy Unknown Model': ['low'] },
                hiddenPermissionModes: [],
                defaultPermissionMode: 'bypassPermissions',
                defaultModel: 'gemini-helium-xhigh',
                defaultEffort: 'xhigh',
            });
            expect(migrated.agents.find(r => r.agent === 'codebuddy')).toEqual(initialPolicy.agents[1]);

            // Persist into machine-scoped KV and read back; account policy remains untouched.
            const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
            const records = new Map([
                ['dots:dispatch-models', { key: 'dots:dispatch-models', version: 48, value: enc(accountPolicy) }],
                [dotDispatchMachineKey(miniTarget.machineID), { key: dotDispatchMachineKey(miniTarget.machineID), version: 2, value: enc(initialPolicy) }],
            ]);
            vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
                const body = JSON.parse(String(init?.body));
                if (String(url).endsWith('/bulk')) {
                    return Response.json({ values: body.keys.map((k: string) => records.get(k)).filter(Boolean) });
                }
                const [mutation] = body.mutations;
                records.set(mutation.key, { ...mutation, version: mutation.version + 1 });
                return Response.json({ success: true, results: [{ key: mutation.key, version: mutation.version + 1 }] });
            }));

            const saved = await saveDotDispatchModelsPolicy('https://relay.example', 'tok', 2, migrated, undefined, miniTarget.machineID);
            expect(saved.saved).toBe(true);
            const readBack = await readDotDispatchModels('https://relay.example', 'tok', undefined, miniTarget.machineID);
            expect(readBack.inherited).toBe(false);
            expect(readBack.version).toBe(3);
            const [afterAgy] = collectDotDispatchCatalog(parsed, agyMeta(), readBack.machinePolicy);
            expect(afterAgy.models.find(m => m.model === 'gemini-helium-high')?.hidden).toBe(false);
            expect(afterAgy.models.find(m => m.model === 'gemini-helium-xhigh')?.hidden).toBe(false);
            expect(afterAgy.models.find(m => m.model === 'gemini-helium-low')?.hidden).toBe(true);
            expect(afterAgy.savedDefaultModel).toBe('gemini-helium-xhigh');
            expect(JSON.parse(Buffer.from(records.get('dots:dispatch-models')!.value, 'base64').toString('utf8'))).toEqual(accountPolicy);
        });

        it('keeps ambiguous names untouched and handles hiddenByAlias and defaultModel updates via legacy names', () => {
            const ambiguousPayload = {
                ...miniTarget,
                machinePolicy: 1 as const,
                defaultAgent: 'agy',
                agents: [{
                    agent: 'agy',
                    models: ['default', 'gemini-4-neon-high', 'gemini-4-neon-alt-high'],
                    permissionModes: ['default', 'bypassPermissions'],
                    defaultModel: 'default',
                    defaultEffort: '',
                    defaultPermissionMode: 'default',
                    efforts: ['high'],
                }],
                modelOptions: [
                    { agent: 'agy', model: 'gemini-4-neon-high', label: 'Gemini Neon (High)', aliases: ['Gemini Neon (High)'], efforts: ['high'], defaultEffort: '' },
                    { agent: 'agy', model: 'gemini-4-neon-alt-high', label: 'Gemini Neon (High)', aliases: ['Gemini Neon (High)'], efforts: ['high'], defaultEffort: '' },
                ],
            };
            const ambiguousPolicy: DotDispatchModelsPolicy = {
                version: 1,
                agents: [{ agent: 'agy', hiddenModels: ['Gemini Neon (High)'], hiddenEfforts: {}, hiddenPermissionModes: [] }],
            };
            const parsedAmb = readDispatchCatalog(miniTarget, ambiguousPayload);
            const [ambAgy] = collectDotDispatchCatalog(parsedAmb, undefined, ambiguousPolicy);
            expect(ambAgy.models.find(m => m.model === 'gemini-4-neon-high')?.hidden).toBe(false);
            expect(ambAgy.models.find(m => m.model === 'gemini-4-neon-alt-high')?.hidden).toBe(false);
            const migratedAmb = migrateDispatchPolicyForCatalog(ambiguousPolicy, [ambAgy]);
            expect(migratedAmb.agents[0].hiddenModels).toEqual(['Gemini Neon (High)']);
            const toggledAmb = withDispatchModelVisible(ambiguousPolicy, 'agy', 'gemini-4-neon-high', true, ambAgy.modelIdentities);
            expect(toggledAmb.agents[0].hiddenModels).toEqual(['Gemini Neon (High)']);

            // Native default hidden via legacy display name marks `default` hiddenByAlias and falls back systemModel.
            const aliasPolicy: DotDispatchModelsPolicy = {
                version: 1,
                agents: [{ agent: 'agy', hiddenModels: ['Gemini Neon (High)'], hiddenEfforts: {}, hiddenPermissionModes: [] }],
            };
            const parsedSingle = readDispatchCatalog(miniTarget, agyCatalogPayload(true));
            const [singleAgy] = collectDotDispatchCatalog(parsedSingle, agyMeta(), aliasPolicy);
            expect(singleAgy.models.find(m => m.model === 'default')?.hiddenByAlias).toBe(true);
            expect(singleAgy.systemModel).toBeUndefined();

            // Hiding via canonical ID preserves a legacy defaultModel pointing to the same model.
            const withLegacyDefault = withDispatchModelDefaults(emptyDispatchPolicy(), 'agy', 'Gemini Helium (High)', 'high', singleAgy.modelIdentities);
            expect(withLegacyDefault.agents[0].defaultModel).toBe('gemini-helium-high');
            expect(withDispatchModelVisible(withLegacyDefault, 'agy', 'gemini-helium-high', false, singleAgy.modelIdentities).agents[0].defaultModel).toBe('gemini-helium-high');
        });
    });
});
