import { describe, expect, it } from 'vitest';
import {
    truncateModelLabel,
    filterPermissionModesForCli,
    modeSupportedByCli,
    permissionModeSupportedByCli,
    getAgyModelModes,
    getAgyPermissionModes,
    getDshModelModes,
    getDshPermissionModes,
    getAvailableModels,
    getAvailablePermissionModes,
    getCodexModelModes,
    getMachineModelModes,
    getMachinePermissionModes,
    resolveAgentModelCatalog,
    getCodexPermissionModes,
    getClaudeModelModes,
    getClaudePermissionModes,
    getGeminiPermissionModes,
    getDefaultEffortKey,
    getDefaultModelKey,
    getEffortLevelsForModel,
    getDefaultPermissionModeKey,
    groupModelModesByProvider,
    includeConfiguredModel,
    getOpenClawPermissionModes,
    mapMetadataOptions,
    resolveCurrentOption,
} from './modelModeOptions';
import { sortPermissionModes } from '@/utils/permissionModeLabels';
import { rigMetadataFixture } from '@/sync/__testdata__/rigMetadata';
import { MachineMetadataSchema } from '@/sync/storageTypes';

const translate = (key: string) => `tr:${key}`;

const codexCatalog = {
    options: [{ code: 'gpt-6.1-terra', value: 'GPT-6.1 Terra', description: 'Host model',
        thinkingLevels: ['low', 'medium', 'ultra'], defaultThinkingLevel: 'low' }],
    currentCode: 'gpt-6.1-terra', detectedAt: 1,
};

const machineIdentity = {
    host: 'host', platform: 'linux', happyCliVersion: '1.2.5', homeDir: '/home/dev', happyHomeDir: '/home/dev/.happy',
};

describe('modelModeOptions', () => {
    it('offers the selected machine’s CodeBuddy models before the first message', () => {
        const machine = MachineMetadataSchema.parse({ ...machineIdentity, codebuddyOptions: {
            models: [{ code: 'host-model', value: 'Host model', description: 'Model from CodeBuddy' }],
            currentModelCode: 'host-model',
            permissionModes: [],
        } });

        const models = getMachineModelModes('codebuddy', machine, translate);

        expect(models.map(model => model.key)).toEqual(['default', 'host-model']);
        expect(models[0].description).toContain('Host model');
        expect(models[1]).toMatchObject({ name: 'Host model', description: 'Model from CodeBuddy' });
        expect(getMachineModelModes('codebuddy', null, translate).map(model => model.key)).toEqual(['default']);
    });

    it('preserves CodeBuddy permission IDs and uses ask-first when discovery is unavailable', () => {
        const machine = MachineMetadataSchema.parse({ ...machineIdentity, codebuddyOptions: {
            models: [],
            currentModelCode: null,
            permissionModes: [
                { code: 'default', value: 'Always Ask' },
                { code: 'dontAsk', value: 'Don’t Ask' },
                { code: 'bypassPermissions', value: 'Bypass Permissions' },
                { code: 'fullAccess', value: 'Full Access' },
            ],
        } });

        expect(getMachinePermissionModes('codebuddy', machine, translate).map(mode => mode.key))
            .toEqual(['default', 'dontAsk', 'bypassPermissions', 'fullAccess']);
        const modes = getMachinePermissionModes('codebuddy', machine, translate);
        expect(modes.find(mode => mode.key === 'bypassPermissions')).toMatchObject({ name: 'Bypass Permissions' });
        expect(modes.find(mode => mode.key === 'bypassPermissions')?.description).toContain('HIGH/CRITICAL');
        expect(modes.find(mode => mode.key === 'fullAccess')).toMatchObject({ name: 'Full Access' });
        expect(modes.find(mode => mode.key === 'fullAccess')?.description).toContain('including HIGH/CRITICAL');
        const running = getAvailablePermissionModes('codebuddy', { operatingModes: [
            { code: 'default', value: 'Always Ask' },
            { code: 'bypassPermissions', value: 'Bypass Permissions', description: 'Skips all permission prompts' },
            { code: 'fullAccess', value: 'Full Access', description: 'Skips ALL permission checks including dangerous commands for all agents' },
        ] } as any, translate);
        expect(running.find(mode => mode.key === 'bypassPermissions')?.description)
            .toContain('HIGH/CRITICAL commands still require approval.');
        expect(running.find(mode => mode.key === 'fullAccess')?.description)
            .toContain('including HIGH/CRITICAL commands');
        expect(getMachinePermissionModes('codebuddy', null, translate).map(mode => mode.key)).toEqual(['default']);
        expect(getMachinePermissionModes('claude', machine, translate).map(mode => mode.key)).not.toContain('fullAccess');
    });

    it('uses the published dynamic Agy catalog for new and existing sessions', () => {
        const machine = { agyModels: { options: [{ code: 'new-agy-model', value: 'Fresh host model' }], detectedAt: 1 } } as any;
        expect(getMachineModelModes('agy', machine, translate).map(m => m.key)).toEqual(['default', 'new-agy-model']);
        expect(getAvailableModels('agy', null, translate, undefined, machine).map(m => m.key)).toEqual(['default', 'new-agy-model']);
        const next = { agyModels: { options: [], detectedAt: 2 } } as any;
        expect(getMachineModelModes('agy', next, translate).map(m => m.key)).toEqual(['default']);
    });
    it('resolves live Codex catalogs with machine default, dynamic efforts and custom fallback', () => {
        const machine = { codexModels: {
            currentCode: 'gpt-6.3-astra',
            detectedAt: 1000,
            options: [
                { code: 'gpt-6.3-astra', value: 'GPT-6.3 Astra', description: 'Newest', thinkingLevels: ['low', 'high', 'max'], defaultThinkingLevel: 'high' },
                { code: 'gpt-6.2-sol', value: 'GPT-6.2 Sol', description: null, thinkingLevels: ['low', 'medium', 'high'], defaultThinkingLevel: 'medium' },
                { code: 'gpt-9-unseen', value: 'GPT-9 Unseen', description: 'Future', thinkingLevels: ['minimal', 'ultra'], defaultThinkingLevel: 'ultra' },
            ],
        } } as any;

        const catalog = resolveAgentModelCatalog({
            flavor: 'codex',
            translate,
            machineMetadata: machine,
            configuredModelKey: 'gpt-6.2-sol',
        });
        expect(catalog.source).toBe('machine');
        expect(catalog.codeDefaultModelKey).toBe('gpt-6.1-sol');
        expect(catalog.machineDefaultModelKey).toBe('gpt-6.3-astra');
        expect(catalog.models.map(model => model.key)).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-9-unseen']);
        expect(catalog.models.find(model => model.key === 'gpt-6.2-sol')).toMatchObject({
            name: 'GPT-6.2 Sol',
            description: null,
            thinkingLevels: ['low', 'medium', 'high'],
            defaultThinkingLevel: 'medium',
        });
        expect(catalog.models.some(model => model.description === 'custom model')).toBe(false);
        expect(getEffortLevelsForModel('codex', 'gpt-9-unseen', undefined, machine).map(level => level.key))
            .toEqual(['minimal', 'ultra']);

        // Settings, new sessions and existing sessions resolve the same rows.
        expect(getMachineModelModes('codex', machine, translate, 'gpt-6.2-sol')).toEqual(catalog.models);
        expect(getAvailableModels('codex', { flavor: 'codex', models: [{ code: 'old', value: 'Old' }] } as any,
            translate, 'gpt-6.2-sol', machine)).toEqual(catalog.models);

        const custom = resolveAgentModelCatalog({
            flavor: 'codex',
            translate,
            machineMetadata: machine,
            configuredModelKey: 'my-custom-model',
        });
        expect(custom.models.at(-1)).toMatchObject({ key: 'my-custom-model', description: 'custom model' });

        const sessionFallback = resolveAgentModelCatalog({
            flavor: 'codex',
            translate,
            sessionMetadata: { flavor: 'codex', models: machine.codexModels.options } as any,
            configuredModelKey: 'gpt-6.2-sol',
            includeSession: true,
        });
        expect(sessionFallback.source).toBe('session');
        expect(sessionFallback.models.map(model => model.key)).toContain('gpt-6.2-sol');
        expect(resolveAgentModelCatalog({ flavor: 'codex', translate }).source).toBe('static');
    });

    it('uses each selected machine catalog instead of the static Codex list', () => {
        const machine = { codexModels: codexCatalog } as any;
        const models = getMachineModelModes('codex', machine, translate);
        expect(models.map(model => model.key)).toEqual(['gpt-6.1-terra']);
        expect(models[0].thinkingLevels).toEqual(['low', 'medium', 'ultra']);
        expect(models[0].defaultThinkingLevel).toBe('low');
        const other = { codexModels: { ...codexCatalog, options: [{ ...codexCatalog.options[0], code: 'other' }] } } as any;
        expect(getMachineModelModes('codex', other, translate).map(model => model.key)).toEqual(['other']);
        expect(getMachineModelModes('codex', null, translate)).toEqual(getCodexModelModes());
    });

    it('updates existing sessions from machine metadata while retaining saved model overrides', () => {
        const machine = { codexModels: codexCatalog } as any;
        const session = { flavor: 'codex', models: [{ code: 'old', value: 'Old' }] } as any;
        const models = getAvailableModels('codex', session, translate, 'saved-custom', machine);
        expect(models.map(model => model.key)).toEqual(['gpt-6.1-terra', 'saved-custom']);
        expect(getEffortLevelsForModel('codex', 'gpt-6.1-terra', session, machine).map(level => level.key))
            .toEqual(['low', 'medium', 'ultra']);
    });

    it('reads session-published Codex efforts when no daemon catalog is available', () => {
        const session = { flavor: 'codex', models: codexCatalog.options } as any;
        expect(getAvailableModels('codex', session, translate).find(model => model.key === 'gpt-6.1-terra')?.thinkingLevels)
            .toEqual(['low', 'medium', 'ultra']);
        expect(getEffortLevelsForModel('codex', 'gpt-6.1-terra', session).map(level => level.key))
            .toEqual(['low', 'medium', 'ultra']);
    });
    it('groups models by provider without sorting providers or rows', () => {
        const groups = groupModelModesByProvider([
            { key: 'codex:sol', name: 'Sol', providerId: 'codex', providerName: 'OpenAI Codex' },
            { key: 'claude:opus', name: 'Opus', providerId: 'claude', providerName: 'Anthropic Claude' },
            { key: 'codex:terra', name: 'Terra', providerId: 'codex', providerName: 'OpenAI Codex' },
        ]);

        expect(groups.map((group) => [
            group.key,
            group.title,
            group.models.map((model) => model.key),
        ])).toEqual([
            ['codex', 'OpenAI Codex', ['codex:sol', 'codex:terra']],
            ['claude', 'Anthropic Claude', ['claude:opus']],
        ]);
    });

    it('maps metadata option shape into mode options', () => {
        expect(mapMetadataOptions([
            { code: 'm1', value: 'Model One', description: 'Primary model' },
            { code: 'm2', value: 'Model Two' },
        ])).toEqual([
            { key: 'm1', name: 'Model One', description: 'Primary model' },
            { key: 'm2', name: 'Model Two', description: null },
        ]);
    });

    it('names claude permission modes with one word each, most-used first', () => {
        const modes = getClaudePermissionModes(translate);
        expect(modes.map((mode) => [mode.key, mode.name])).toEqual([
            ['auto', 'Auto'],
            ['acceptEdits', 'Edits'],
            ['plan', 'Plan'],
            ['bypassPermissions', 'Yolo'],
            ['default', 'Default'],
        ]);
        expect(modes[0].description).toBe('tr:agentInput.permissionMode.auto');
    });

    // auto belongs to the Agent SDK's own PermissionMode union and is carried
    // by MessageMetaSchema. dontAsk is in neither, so sending it fails
    // UserMessageSchema.safeParse and drops the whole prompt.
    it('offers auto and still drops dontAsk, which the CLI rejects', () => {
        const keys = getClaudePermissionModes(translate).map((mode) => mode.key);
        expect(keys).toContain('auto');
        expect(keys).not.toContain('dontAsk');
    });

    it('leads both shipped harnesses with Auto', () => {
        expect(getClaudePermissionModes(translate)[0].key).toBe('auto');
        expect(getCodexPermissionModes(translate)[0].key).toBe('auto');
    });

    it('never calls a harness default Auto, which is a reviewed mode and not a default', () => {
        const named = (modes: { key: string; name: string }[]) => modes.find((mode) => mode.key === 'default')?.name;
        expect(named(getClaudePermissionModes(translate))).toBe('Default');
        expect(named(getCodexPermissionModes(translate))).toBe('Default');
        expect(named(getAgyPermissionModes(translate))).toBe('Default');
        expect(named(getGeminiPermissionModes(translate))).toBe('Default');
    });

    // The hardcoded catalogs are written in order rather than sorted, so this
    // is what stops them drifting out of step with the rank table.
    it.each([
        ['claude', getClaudePermissionModes],
        ['codex', getCodexPermissionModes],
        ['gemini', getGeminiPermissionModes],
        ['openclaw', getOpenClawPermissionModes],
    ] as const)('lists %s modes in the shared rank order', (_flavor, build) => {
        const modes = build(translate);
        expect(modes.map((mode) => mode.key)).toEqual(sortPermissionModes(modes).map((mode) => mode.key));
    });

    it('leads agy with Default, the one harness where Default is the safe mode', () => {
        // Deliberately against the shared ranking: agy --print cannot prompt, so
        // its Default is the sandboxed launch default rather than "ask me first".
        expect(getAgyPermissionModes(translate).map((mode) => mode.key)).toEqual([
            'default',
            'bypassPermissions',
        ]);
        expect(getDefaultPermissionModeKey('agy')).toBe('default');
    });

    it('leads dsh with Default, whose ACP profile forwards every tool call to the app', () => {
        expect(getDshPermissionModes(translate).map((mode) => mode.key)).toEqual([
            'default',
            'bypassPermissions',
        ]);
        expect(getDshPermissionModes(translate)[0].description).toBe('tr:agentInput.permissionMode.dshDefault');
        expect(getDefaultPermissionModeKey('dsh')).toBe('default');
    });

    it('offers dsh only the ambient default model before its ACP catalog arrives', () => {
        // dsh's option values are opaque provider/model routes, so the
        // pre-spawn hardcoded list cannot name them — the real picker fills in
        // from metadata.models once the session reports its config options,
        // and from the machine's probed dshModels catalog before that.
        expect(getDshModelModes()).toEqual([
            { key: 'default', name: 'Default model', description: null },
        ]);
        expect(getDshModelModes(null)).toEqual(getDshModelModes());
        expect(getDshModelModes({ options: [], currentCode: null })).toEqual([
            { key: 'default', name: 'Default model', description: null },
        ]);
        expect(getDefaultModelKey('dsh')).toBe('default');
    });

    it('prefixes the dsh machine catalog with the ambient default row', () => {
        const catalog = {
            options: [
                { code: '["deepseek-official","deepseek-v4-flash"]', value: 'deepseek-v4-flash' },
                { code: '["deepseek-official","deepseek-v4-pro"]', value: 'DeepSeek-V4-Pro', description: 'Stronger agentic coding' },
            ],
            currentCode: '["deepseek-official","deepseek-v4-flash"]',
        };

        const models = getDshModelModes(catalog);

        expect(models).toEqual([
            // The ambient row names the model dsh runs without an override.
            { key: 'default', name: 'Default model', description: 'dsh default (deepseek-v4-flash)' },
            { key: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash', description: null },
            { key: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro', description: 'Stronger agentic coding' },
        ]);
    });

    it('labels the dsh ambient default row plainly when the catalog names no current model', () => {
        const models = getDshModelModes({
            options: [{ code: '["p","m"]', value: 'Model One' }],
            currentCode: null,
        });

        expect(models[0]).toEqual({ key: 'default', name: 'Default model', description: null });
    });

    it('only offers gemini modes runGemini actually honours', () => {
        // auto_edit is absent from MessageMetaSchema and would drop the whole
        // message; plan passes the schema but runGemini ignores it.
        const keys = getGeminiPermissionModes(translate).map((mode) => mode.key);
        expect(keys).not.toContain('auto_edit');
        expect(keys).not.toContain('plan');
    });

    it('only offers the curated codex harness models, most capable first', () => {
        const models = getCodexModelModes();
        expect(models.map((model) => model.key)).toEqual([
            'gpt-6-astra',
            'gpt-6.1-sol',
            'gpt-6-sol',
            'gpt-6-luna',
            'gpt-5.6-sol',
            'gpt-5.6-terra',
            'gpt-5.6-luna',
        ]);
        expect(models[0].name).toBe('GPT-6 Astra');
    });

    it('adds a configured custom codex model without expanding the shared catalog', () => {
        const models = getCodexModelModes();
        const withCustom = includeConfiguredModel('codex', models, 'my-workspace-model');

        expect(withCustom.map((model) => model.key)).toEqual([
            'gpt-6-astra',
            'gpt-6.1-sol',
            'gpt-6-sol',
            'gpt-6-luna',
            'gpt-5.6-sol',
            'gpt-5.6-terra',
            'gpt-5.6-luna',
            'my-workspace-model',
        ]);
        expect(models).toHaveLength(7);
        expect(includeConfiguredModel('gemini', models, 'my-workspace-model')).toBe(models);
        expect(includeConfiguredModel('openclaw', models, 'my-workspace-model')).toBe(models);
    });

    it('offers only the host default until Claude publishes its configuration', () => {
        expect(getClaudeModelModes()).toEqual([
            { key: 'default', name: 'Default model', description: 'Claude Code default' },
        ]);
    });

    it('keeps a saved claude model that left the list as its own row', () => {
        // Sonnet 5 still runs; a user who saved it stays on it instead of the
        // new-session picker falling through to the head of the list.
        const models = getClaudeModelModes();
        const withSaved = includeConfiguredModel('claude', models, 'claude-sonnet-5');

        expect(withSaved).toHaveLength(models.length + 1);
        expect(withSaved[withSaved.length - 1]).toEqual({
            key: 'claude-sonnet-5',
            name: 'Sonnet 5',
            description: 'saved model',
        });
        expect(getAvailableModels('claude', null, translate, 'claude-sonnet-5').map((model) => model.key))
            .toContain('claude-sonnet-5');
        // A flavorless session is a Claude session.
        expect(includeConfiguredModel(undefined, models, 'claude-sonnet-5')).toEqual(withSaved);
        expect(includeConfiguredModel('claude', models, 'claude-opus-5-5').map(model => model.key)).toContain('claude-opus-5-5');
        expect(includeConfiguredModel('claude', models, 'default')).toBe(models);
    });

    it.each([
        ['claude-opus-5-5[1m]', 'claude-opus-5-5'],
        ['claude-opus-5[1m]', 'claude-opus-5'],
        ['claude-sonnet-5-5[1m]', 'claude-sonnet-5-5'],
    ])('resolves a saved %s onto a saved %s row', (saved, row) => {
        const models = getAvailableModels('claude', null, translate, saved);

        expect(models).toHaveLength(getClaudeModelModes().length + 1);
        expect(models.some((model) => model.key === saved)).toBe(false);
        expect(models.some((model) => model.key === row)).toBe(true);
    });

    it('offers every codex model the levels its own registry publishes', () => {
        // Straight from Codex's model registry: astra, every sol, and terra publish
        // ultra, neither luna does. The difference is the whole point of asking
        // per model rather than per flavor.
        expect(getEffortLevelsForModel('codex', 'gpt-6-astra').map((level) => level.key))
            .toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
        expect(getEffortLevelsForModel('codex', 'gpt-6.1-sol').map((level) => level.key))
            .toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
        expect(getEffortLevelsForModel('codex', 'gpt-6-sol').map((level) => level.key))
            .toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
        expect(getEffortLevelsForModel('codex', 'gpt-6-luna').map((level) => level.key))
            .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
        expect(getEffortLevelsForModel('codex', 'gpt-5.6-sol').map((level) => level.key))
            .toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
        expect(getEffortLevelsForModel('codex', 'gpt-5.6-terra').map((level) => level.key))
            .toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
        expect(getEffortLevelsForModel('codex', 'gpt-5.6-luna').map((level) => level.key))
            .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    });

    it('falls back to the conservative codex range for an unknown model', () => {
        const keys = getEffortLevelsForModel('codex', 'my-workspace-model').map((level) => level.key);
        expect(keys).toEqual(['low', 'medium', 'high', 'xhigh']);
    });

    it('offers claude the SDK effort union for every model', () => {
        // Claude's scale belongs to the SDK, not the model: an unreachable level
        // is silently downgraded, so every model gets the same list.
        for (const model of ['claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
            const keys = getEffortLevelsForModel('claude', model).map((level) => level.key);
            expect(keys).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
            // Claude's floor is `low`; there is no off.
            expect(keys).not.toContain('off');
        }
    });

    it('uses code defaults for agent defaults', () => {
        expect(getDefaultPermissionModeKey('claude')).toBe('auto');
        expect(getDefaultModelKey('claude')).toBe('default');
        expect(getDefaultModelKey('claude', '1.2.6-beta.0')).toBe('default');
        expect(getDefaultEffortKey('claude')).toBe('max');
        expect(getDefaultPermissionModeKey('codex')).toBe('auto');
        expect(getDefaultModelKey('codex')).toBe('gpt-6.1-sol');
        expect(getDefaultEffortKey('codex')).toBe('medium');
        expect(getDefaultPermissionModeKey('agy')).toBe('default');
        expect(getDefaultModelKey('agy')).toBe('Gemini 3.8 Flash');
        expect(getDefaultEffortKey('agy')).toBe('medium');
    });

    it('prefers metadata models over hardcoded fallbacks', () => {
        const models = getAvailableModels('gemini', {
            models: [
                { code: 'custom-gemini', value: 'Gemini Custom', description: 'From metadata' },
            ],
        } as any, translate);

        expect(models).toEqual([
            { key: 'custom-gemini', name: 'Gemini Custom', description: 'From metadata' },
        ]);
    });

    it('adds codex default model option when metadata models are present', () => {
        const models = getAvailableModels('codex', {
            models: [
                { code: 'gpt-5.4', value: 'gpt-5.4', description: 'Latest' },
            ],
        } as any, translate);

        expect(models).toEqual([
            { key: 'default', name: 'default model', description: null },
            { key: 'gpt-5.4', name: 'gpt-5.4', description: 'Latest' },
        ]);
    });

    it('keeps codex permission modes hardcoded even when metadata modes exist', () => {
        const modes = getAvailablePermissionModes('codex', {
            operatingModes: [{ code: 'metadata-only', value: 'Metadata Mode', description: null }],
        } as any, translate);

        expect(modes.map((mode) => [mode.key, mode.name])).toEqual([
            ['auto', 'Auto'],
            ['safe-yolo', 'Workspace'],
            ['read-only', 'Read'],
            ['yolo', 'Yolo'],
            ['default', 'Default'],
        ]);
        expect(modes.find((mode) => mode.key === 'safe-yolo')?.description).toBe('tr:agentInput.codexPermissionMode.safeYoloDescription');
    });

    it('applies hacks to metadata-provided operating modes', () => {
        const modes = getAvailablePermissionModes('gemini', {
            operatingModes: [
                { code: 'build', value: 'build, build', description: 'Do build steps' },
                { code: 'plan', value: 'plan/plan', description: 'Plan first' },
            ],
        } as any, translate);

        expect(modes).toEqual([
            { key: 'plan', name: 'Plan', description: 'Plan first' },
            { key: 'build', name: 'Build', description: 'Do build steps' },
        ]);
    });

    it('gives agy its own models, not the claude fallback', () => {
        const models = getAvailableModels('agy', null, translate);
        // must be agy's own list, not claude's opus/sonnet/haiku
        expect(models).toEqual(getAgyModelModes());
        const keys = models.map((m) => m.key);
        // the agentDefaults agy default must be selectable
        expect(keys).toContain('Gemini 3.8 Flash');
        expect(getDefaultModelKey('agy')).toBe('Gemini 3.8 Flash');
        expect(keys.filter((key) => key.startsWith('Gemini '))).toEqual(['Gemini 3.8 Flash']);
        expect(getEffortLevelsForModel('agy', 'Gemini 3.8 Flash').map((level) => level.key))
            .toEqual(['low', 'medium', 'high']);
        // no 'default' entry — agy would receive the literal string "default" as --model
        expect(keys).not.toContain('default');
        // not the claude list
        expect(keys).not.toContain('opus');
        expect(keys).not.toContain('sonnet');
    });

    it('keeps a saved legacy agy model selectable without restoring it to the catalog', () => {
        const models = getAvailableModels('agy', null, translate, 'Gemini 3.6 Flash (High)');

        expect(models.map((model) => model.key)).toEqual([
            ...getAgyModelModes().map((model) => model.key),
            'Gemini 3.6 Flash (High)',
        ]);
        expect(models.at(-1)?.description).toBe('saved model');
    });

    it('resolves the first matching preferred key', () => {
        const options = [
            { key: 'a', name: 'A' },
            { key: 'b', name: 'B' },
        ];

        expect(resolveCurrentOption(options, ['missing', 'b', 'a'])).toEqual({ key: 'b', name: 'B' });
        expect(resolveCurrentOption(options, ['missing'])).toBeNull();
    });

    it('builds the Rig catalog dynamically with provider-qualified keys', () => {
        const models = getAvailableModels('codex', rigMetadataFixture, translate);
        expect(models.map((model) => [model.key, model.name, model.providerName])).toEqual([
            ['codex:shared-model', 'GPT Shared', 'OpenAI Codex'],
            ['claude:shared-model', 'Claude Shared', 'Anthropic Claude'],
        ]);
        expect(models.some((model) => model.key === 'default')).toBe(false);
    });

    it('renders all native Happy permission codes and semantic kinds without flavor fallbacks', () => {
        const modes = getAvailablePermissionModes('codex', rigMetadataFixture, translate);
        expect(modes.map((mode) => [mode.key, mode.name, mode.semanticKind])).toEqual([
            ['auto', 'Auto', 'safe-yolo'],
            ['workspace_write', 'Workspace write', 'default'],
            ['read_only', 'Read only', 'read-only'],
            ['full_access', 'Full access', 'yolo'],
        ]);
    });

    it('puts Astra first in the Happy session picker while retaining model capabilities and selection', () => {
        const metadata = {
            ...rigMetadataFixture,
            currentModelCode: 'openai/gpt-5.6-sol',
            models: [
                { ...rigMetadataFixture.models![0], id: 'openai/gpt-5.6-sol', name: 'GPT-5.6 Sol' },
                rigMetadataFixture.models![1],
                {
                    ...rigMetadataFixture.models![0],
                    id: 'openai/gpt-6-astra',
                    name: 'GPT-6 Astra',
                    thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
                    defaultThinkingLevel: 'medium',
                },
            ],
        };
        const models = getAvailableModels('codex', metadata, translate);

        expect(models.map((model) => model.key)).toEqual([
            'codex:openai/gpt-6-astra',
            'codex:openai/gpt-5.6-sol',
            'claude:shared-model',
        ]);
        expect(groupModelModesByProvider(models)[0].models[0]).toMatchObject({
            name: 'GPT-6 Astra',
            thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
            defaultThinkingLevel: 'medium',
        });
        expect(resolveCurrentOption(models, ['codex:openai/gpt-5.6-sol'])?.name).toBe('GPT-5.6 Sol');
        expect(metadata.currentModelCode).toBe('openai/gpt-5.6-sol');
    });

    it('shows a missing current Rig model as unavailable instead of selecting another model', () => {
        const metadata = {
            ...rigMetadataFixture,
            currentModelProviderId: 'custom-provider',
            currentModelCode: 'temporarily-missing',
        };
        const models = getAvailableModels('codex', metadata, translate);
        expect(models.at(-1)).toMatchObject({
            key: 'custom-provider:temporarily-missing',
            unavailable: true,
            disabled: true,
        });
    });

    it('retains flavor-based catalogs before the Rig metadata extension', () => {
        const metadata = {
            path: '/tmp/rig',
            host: 'host',
            flavor: 'codex',
            client: { id: 'rig', name: 'Rig', version: '0.9.0' },
        } as any;

        expect(getAvailableModels('codex', metadata, translate)).toEqual(getCodexModelModes());
        expect(getAvailablePermissionModes('codex', metadata, translate).map((mode) => mode.key)).toEqual([
            'auto', 'safe-yolo', 'read-only', 'yolo', 'default',
        ]);
    });

    // `auto` is tagged sinceCliVersion 1.2.1-beta.2. compareVersions cannot see
    // prerelease numbers, so beta.1 vs beta.2 is the case that matters most.
    // No version stays permissive: it means the client is not happy-cli.
    it('gates a tagged mode on the CLI version that has to parse it', () => {
        const auto = { sinceCliVersion: '1.2.1-beta.2' };
        expect(modeSupportedByCli(auto, '1.2.1-beta.2')).toBe(true);
        expect(modeSupportedByCli(auto, '1.2.1')).toBe(true);
        expect(modeSupportedByCli(auto, '1.3.0')).toBe(true);
        expect(modeSupportedByCli(auto, '1.2.1-beta.1')).toBe(false);
        expect(modeSupportedByCli(auto, '1.2.0')).toBe(false);
        expect(modeSupportedByCli(auto, '0.11.2')).toBe(false);
        expect(modeSupportedByCli(auto, undefined)).toBe(true);
        expect(modeSupportedByCli(auto, null)).toBe(true);
        // Build metadata is ignored, as semver requires.
        expect(modeSupportedByCli(auto, '1.2.1-beta.2+local')).toBe(true);
        expect(modeSupportedByCli(auto, '1.2.0+local')).toBe(false);
        // A present-but-mangled version hides tagged modes: more likely old than new.
        expect(modeSupportedByCli(auto, 'not-a-version')).toBe(false);
        // Untagged modes are offered to every CLI, however old.
        expect(modeSupportedByCli({}, '0.9.0')).toBe(true);
        expect(modeSupportedByCli({}, 'not-a-version')).toBe(true);
    });

    // The outbound-message side of the same gate: the send path asks this
    // before serializing a saved key, and refuses loudly on false rather than
    // substituting a different mode.
    it('answers whether the session CLI can parse a saved mode key', () => {
        expect(permissionModeSupportedByCli('auto', '1.2.1-beta.1')).toBe(false);
        expect(permissionModeSupportedByCli('auto', '1.2.0')).toBe(false);
        expect(permissionModeSupportedByCli('auto', '1.2.1-beta.2')).toBe(true);
        expect(permissionModeSupportedByCli('auto', undefined)).toBe(true);
        expect(permissionModeSupportedByCli('plan', '1.2.0')).toBe(true);
        expect(permissionModeSupportedByCli(undefined, '1.2.0')).toBe(true);
        expect(permissionModeSupportedByCli(null, '1.2.0')).toBe(true);
    });

    it('hides auto from session pickers when the session CLI is too old', () => {
        const oldCli = { path: '/tmp', host: 'host', version: '1.2.0' } as any;
        expect(getAvailablePermissionModes('claude', oldCli, translate).map((mode) => mode.key)).toEqual([
            'acceptEdits', 'plan', 'bypassPermissions', 'default',
        ]);
        expect(getAvailablePermissionModes('codex', oldCli, translate).map((mode) => mode.key)).toEqual([
            'safe-yolo', 'read-only', 'yolo', 'default',
        ]);
    });

    it('drops only auto when filtering for an old CLI, and nothing when new', () => {
        const modes = getClaudePermissionModes(translate);
        expect(filterPermissionModesForCli(modes, '1.2.0').map((mode) => mode.key)).toEqual([
            'acceptEdits', 'plan', 'bypassPermissions', 'default',
        ]);
        expect(filterPermissionModesForCli(modes, '1.2.1-beta.2')).toEqual(modes);
        expect(filterPermissionModesForCli(modes, undefined)).toEqual(modes);
    });
    // The chip is the only elastic thing between the add button and send, so a
    // name that does not fit is cut here rather than pushing send over.
    it('cuts a long model name on a word boundary for the composer chip', () => {
        expect(truncateModelLabel('GPT-5.6 Sol')).toBe('GPT-5.6 Sol');
        expect(truncateModelLabel('Gemini 2.5 Pro')).toBe('Gemini 2.5 Pro');
        expect(truncateModelLabel('Claude Sonnet thinking')).toBe('Claude Sonnet\u2026');
        expect(truncateModelLabel('Claude Opus 4.1 Thinking')).toBe('Claude Opus 4.1\u2026');
    });

    it('cuts mid-word only when there is no boundary to fall back on', () => {
        expect(truncateModelLabel('Supercalifragilisticexpialidocious'))
            .toBe('Supercalifragili\u2026');
    });
});
