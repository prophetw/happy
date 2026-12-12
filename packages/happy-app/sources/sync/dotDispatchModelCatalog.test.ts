import { describe, expect, it } from 'vitest';
import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';
import type { Machine, MachineMetadata } from './storageTypes';
import {
    collectDotDispatchCatalog, readDispatchCatalog,
    countDispatchDefaults,
    countHiddenDispatchChoices,
    emptyDispatchPolicy,
    withDispatchDefaultPermissionMode,
    withDispatchEffortVisible,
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
});
