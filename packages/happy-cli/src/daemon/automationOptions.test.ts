import { describe, expect, it } from 'vitest';
import type { AcpSessionConfigSnapshot } from '@/agent/acp/sessionConfigMetadata';
import { MachineMetadataSchema } from '@/api/types';
import { codeBuddyOptionsFromSnapshot } from '@/codebuddy/runCodeBuddy';
import { automationDefaultAgent, buildAutomationCatalog } from './automationOptions';

describe('automation catalog parity with published Happy machine models', () => {
    const metadata = {
        cliAvailability: { claude: true, codex: true, agy: true },
        codexModels: { options: [{ code: 'host-codex', value: 'Host Codex', thinkingLevels: ['high'] }] },
        claudeModels: { options: [{ code: 'host-claude', value: 'Host Claude' }] },
        agyModels: { options: [{ code: 'Gemini Future (High)', value: 'Gemini Future (High)' }], currentCode: null },
    } as any;
    it('does not carry the OpenAI priority tier to a configured provider with the same model ID', () => {
        const source = { ...metadata, codexModels: { options: [
            { ...metadata.codexModels.options[0], serviceTiers: ['priority'] },
        ] } };
        expect(buildAutomationCatalog(source).find(a => a.agent === 'codex')?.fastModels).toEqual(['host-codex']);
        const byok = { codex: { defaultModel: 'host-codex', models: ['host-codex'] } };
        expect(buildAutomationCatalog(source, undefined, byok).find(a => a.agent === 'codex')?.fastModels).toBeUndefined();
    });
    it('offers only supported AGY modes without changing the ambient permission', () => {
        const agy = buildAutomationCatalog(metadata).find(a => a.agent === 'agy')!;
        expect(agy.defaultPermissionMode).toBe('default');
        expect(agy.permissionModes.map(m => m.key)).toEqual(['default', 'bypassPermissions']);
    });
    it('uses current Agy discovery metadata and updates when that metadata changes', () => {
        expect(buildAutomationCatalog(metadata).find(a => a.agent === 'agy')?.models.map(m => m.key))
            .toEqual(['Gemini Future (High)']);
        const next = { ...metadata, agyModels: { options: [{ code: 'new-agy-model', value: 'New model' }] } };
        expect(buildAutomationCatalog(next).find(a => a.agent === 'agy')?.models.map(m => m.key))
            .toEqual(['new-agy-model']);
    });
    it('does not list an unavailable executable or invent Agy models before discovery', () => {
        expect(buildAutomationCatalog({ ...metadata, cliAvailability: { ...metadata.cliAvailability, agy: false } })
            .some(a => a.agent === 'agy')).toBe(false);
        expect(buildAutomationCatalog({ ...metadata, agyModels: undefined }).find(a => a.agent === 'agy')?.models ?? [])
            .not.toContainEqual(expect.objectContaining({ key: 'Gemini 3.8 Flash (High)' }));
    });

    it('falls back to an installed default agent without changing the Codex preference', () => {
        expect(automationDefaultAgent(buildAutomationCatalog(metadata))).toBe('codex');
        expect(automationDefaultAgent(buildAutomationCatalog({ ...metadata,
            cliAvailability: { ...metadata.cliAvailability, codex: false },
        }))).toBe('claude');
        expect(automationDefaultAgent(buildAutomationCatalog({ ...metadata,
            cliAvailability: { claude: false, codex: false, agy: false },
        }))).toBe('codex');
    });

    it('does not enable executors from missing or stale availability data', () => {
        expect(buildAutomationCatalog(undefined)).toEqual([]);
        expect(buildAutomationCatalog(null, 'authorized-model')).toEqual([]);
        expect(buildAutomationCatalog({ ...metadata, cliAvailability: { codebuddy: false } })).toEqual([]);
    });

    it('does not promote a legacy config value or the first model to native default', () => {
        const codex = buildAutomationCatalog(metadata, 'authorized-model').find(a => a.agent === 'codex');
        expect(codex).toMatchObject({ defaultModel: 'default', defaultEffort: '' });
        expect(codex?.models).not.toContainEqual({ key: 'authorized-model', name: 'authorized-model' });
        expect(buildAutomationCatalog({ ...metadata, codexModels: { ...metadata.codexModels, currentCode: 'host-codex' } }).find(a => a.agent === 'codex'))
            .toMatchObject({ defaultModel: 'host-codex', defaultEffort: '', efforts: ['high'], models: [{ key: 'host-codex' }] });
    });

    it('uses native Claude effort while keeping explicit levels selectable', () => {
        const claude = buildAutomationCatalog(metadata).find(a => a.agent === 'claude');
        expect(claude).toMatchObject({ defaultEffort: '' });
        expect(claude?.efforts).toEqual(expect.arrayContaining(['low', 'medium', 'high', 'xhigh', 'max']));
    });

    it('shares CodeBuddy discovery with automation without changing its defaults', () => {
        const codebuddy = buildAutomationCatalog({ ...metadata,
            cliAvailability: { ...metadata.cliAvailability, codebuddy: true },
            codebuddyOptions: {
                models: [{ code: 'host-model', value: 'Host model' }, { code: 'unusable/model', value: 'Other model' }],
                currentModelCode: 'host-model',
                permissionModes: [{ code: 'default', value: 'Always Ask' }, { code: 'bypassPermissions', value: 'Bypass Permissions' }],
            },
        }).find(agent => agent.agent === 'codebuddy');

        expect(codebuddy?.models.map(model => model.key)).toEqual(['default', 'host-model']);
        expect(codebuddy?.permissionModes.map(mode => mode.key)).toEqual(['default', 'bypassPermissions']);
        expect(codebuddy).toMatchObject({ defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' });
    });

    it('keeps CodeBuddy ACP metadata model-specific and publishes only selectors seen for the current model', () => {
        const choices = (...values: string[]) => values.map(value => ({ value, name: value }));
        const snapshot: AcpSessionConfigSnapshot = {
            models: { currentModelId: 'first', availableModels: [
                { modelId: 'first', name: 'First', _meta: { maxInputTokens: 960000, effortOptions: choices('low', 'max') } },
                { modelId: 'second', name: 'Second', _meta: { effortOptions: choices('high') } },
            ] },
            modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] },
            configOptions: [
                { id: 'thought_level', category: 'thought_level', name: 'Reasoning', type: 'select', currentValue: 'max',
                    options: choices('low', 'max', 'enabled') },
                { id: 'context_window', name: 'Context window', type: 'select', currentValue: '900000',
                    options: choices('300000', '900000') },
            ],
        };
        const first = codeBuddyOptionsFromSnapshot(snapshot);
        expect(MachineMetadataSchema.shape.codebuddyOptions.parse(first)?.details).toEqual({
            currentModel: 'first', currentPermissionMode: 'default', permissionModes: ['default', 'plan'],
            models: [{ model: 'first', maxInputTokens: 960000, effortOptions: ['low', 'max'],
                sessionEffort: { values: ['low', 'max', 'enabled'], current: 'max' },
                contextWindow: { values: ['300000', '900000'], current: '900000' } },
            { model: 'second', effortOptions: ['high'] }],
        });
        const next = codeBuddyOptionsFromSnapshot({ ...snapshot, models: { ...snapshot.models!, currentModelId: 'second' },
            configOptions: [{ ...snapshot.configOptions![0], currentValue: 'high', options: choices('high') }] });
        expect(next?.details?.currentModel).toBe('second');
        expect(next?.details?.models).toEqual([
            { model: 'first', maxInputTokens: 960000, effortOptions: ['low', 'max'] },
            { model: 'second', effortOptions: ['high'], sessionEffort: { values: ['high'], current: 'high' } },
        ]);
        const installed = { ...metadata, cliAvailability: { ...metadata.cliAvailability, codebuddy: true } };
        const entry = buildAutomationCatalog({ ...installed, codebuddyOptions: next }).find(agent => agent.agent === 'codebuddy');
        expect(entry?.codebuddy).toEqual(next?.details);
        expect(entry?.efforts).toEqual([]);
        expect(codeBuddyOptionsFromSnapshot({})).toBeUndefined();
        expect(buildAutomationCatalog(installed).find(agent => agent.agent === 'codebuddy')).toMatchObject({
            models: [{ key: 'default' }], permissionModes: [{ key: 'default' }], efforts: [],
        });
    });

    it('publishes stable AGY slug keys with human-readable modelLabels and variant efforts', () => {
        const agyCatalog = buildAutomationCatalog({
            ...metadata,
            agyModels: {
                options: [
                    { code: 'gemini-4-neon-high', value: 'Gemini Neon (High)' },
                    { code: 'gemini-4-neon-xhigh', value: 'Gemini Neon (XHigh)' },
                ],
                currentCode: 'gemini-4-neon-high',
            },
        } as any).find(a => a.agent === 'agy')!;
        expect(agyCatalog.models.map(m => m.key)).toEqual(['default', 'gemini-4-neon-high', 'gemini-4-neon-xhigh']);
        expect(agyCatalog.models[0]?.name).toBe('Gemini Neon (High)');
        expect(agyCatalog.modelLabels).toEqual({
            'gemini-4-neon-high': 'Gemini Neon (High)',
            'gemini-4-neon-xhigh': 'Gemini Neon (XHigh)',
        });
        expect(agyCatalog.modelEfforts?.['gemini-4-neon-high']).toEqual(['high']);
        expect(agyCatalog.modelEfforts?.['gemini-4-neon-xhigh']).toEqual(['xhigh']);
    });

    it('does not inject gpt-6.1-sol/gpt-6.2-sol or fake efforts when BYOK Codex is bound', () => {
        const codex = buildAutomationCatalog({
            cliAvailability: { claude: false, codex: true, agy: false, codebuddy: false, gemini: false, openclaw: false, dsh: false, detectedAt: 1 },
            codexModels: { options: [{ code: 'deepseek-flash', value: 'deepseek-flash', thinkingLevels: ['low', 'high', 'max'], defaultThinkingLevel: 'high' }], currentCode: 'deepseek-flash', detectedAt: 1 },
        } as any, 'gpt-6.1-sol', { codex: { defaultModel: 'deepseek-flash', models: ['deepseek-flash', 'deepseek-v4-pro'] } }).find(a => a.agent === 'codex')!;
        expect(codex.defaultModel).toBe('deepseek-flash');
        expect(codex.models.map(m => m.key)).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
        expect(codex.efforts).toEqual(['low', 'high', 'max']);
        expect(codex.defaultEffort).toBe('');
    });
});
