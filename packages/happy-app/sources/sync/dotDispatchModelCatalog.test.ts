import { describe, expect, it } from 'vitest';
import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';
import type { Machine, MachineMetadata } from './storageTypes';
import {
    collectDotDispatchCatalog,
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
    it('merges machine catalogs per executor with per-model efforts and the ambient defaults', () => {
        const catalog = collectDotDispatchCatalog([
            machine('a', metadata()),
            machine('b', metadata({ cliAvailability: { claude: true, codex: true, gemini: false, openclaw: false, agy: true, codebuddy: false, detectedAt: 0 },
                codexModels: { options: [{ code: 'gpt-6.1-sol', value: 'GPT-6.1 Sol', thinkingLevels: ['low', 'ultra'], defaultThinkingLevel: 'ultra' }], currentCode: 'gpt-6.1-sol' } })),
        ]);
        expect(catalog.map(agent => agent.agent)).toEqual(['codex', 'claude', 'agy', 'codebuddy']);
        const codex = catalog.find(agent => agent.agent === 'codex')!;
        expect(codex.models.map(model => model.model)).toEqual(['gpt-6.1-sol']);
        expect(codex.models[0].efforts.map(effort => effort.key)).toEqual(['low', 'high', 'ultra']);
        const claude = catalog.find(agent => agent.agent === 'claude')!;
        expect(claude.models.map(model => model.model)).toEqual(['default', 'claude-opus-5']);
        expect(claude.models[0].efforts.map(effort => effort.key)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
        const agy = catalog.find(agent => agent.agent === 'agy')!;
        expect(agy.models.map(model => model.model)).toEqual(['default', 'Gemini 4 Neon (High)']);
        expect(agy.models[1].efforts.map(effort => effort.key)).toEqual(['high']);
        const codebuddy = catalog.find(agent => agent.agent === 'codebuddy')!;
        expect(codebuddy.models.map(model => model.model)).toEqual(['default', 'deepseek-v4.1-flash']);
        expect(codebuddy.models[1].efforts.map(effort => effort.key)).toEqual(['low', 'max']);
        expect(codebuddy.models[0].efforts.map(effort => effort.key)).toEqual(['low', 'max']);
        expect(codebuddy.permissionModes.map(mode => mode.key)).toEqual(['fullAccess', 'bypassPermissions', 'default']);
        expect(codebuddy.permissionModes.find(mode => mode.key === 'fullAccess')?.description).toContain('Skips all permission checks');
        expect(codex.permissionModes.map(mode => mode.key)).toEqual(['auto', 'safe-yolo', 'read-only', 'yolo', 'default']);
    });

    it('keeps hidden entries visible even after the live catalog stops reporting them', () => {
        const policy: DotDispatchModelsPolicy = { version: 1, agents: [
            { agent: 'codex', hiddenModels: ['retired-model'], hiddenEfforts: { 'gpt-6.1-sol': ['ultra'] }, hiddenPermissionModes: ['yolo'] },
            { agent: 'claude', hiddenModels: ['claude-opus-5'], hiddenEfforts: {}, hiddenPermissionModes: [] },
        ] };
        const catalog = collectDotDispatchCatalog([machine('a', metadata())], policy);
        const codex = catalog.find(agent => agent.agent === 'codex')!;
        expect(codex.models.map(model => model.model)).toEqual(['gpt-6.1-sol', 'retired-model']);
        expect(codex.models[0].efforts.map(effort => effort.key)).toContain('ultra');
        expect(codex.permissionModes.map(mode => mode.key)).toContain('yolo');
        expect(codex.permissionModes.map(mode => mode.key)).toContain('read-only');
        expect(catalog.find(agent => agent.agent === 'claude')!.models.map(model => model.model)).toEqual(['default', 'claude-opus-5']);
        // An agent with no live machine data but a saved hidden entry stays reachable.
        const legacy = collectDotDispatchCatalog([], { version: 1, agents: [{ agent: 'agy', hiddenModels: ['retired-agy'], hiddenEfforts: {}, hiddenPermissionModes: ['bypassPermissions'] }] });
        expect(legacy).toEqual([{ agent: 'agy', label: 'Antigravity', models: [{ model: 'retired-agy', label: 'retired-agy', efforts: [] }],
            availableModels: [], systemModels: [], permissionModes: [{ key: 'bypassPermissions', label: 'bypassPermissions', description: null }] }]);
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
