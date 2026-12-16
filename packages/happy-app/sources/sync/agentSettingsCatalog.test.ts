import { describe, expect, it } from 'vitest';
import { selectAgentCatalogMetadata, selectAgentCatalogSource, sortAgentSettingsMachineChoices } from './agentSettingsCatalog';
import type { MachineChoice } from './machineChoices';
import type { Machine, MachineMetadata } from './storageTypes';

function makeMachine(id: string, metadata: Partial<MachineMetadata>, active = true, activeAt = 1000): Machine {
    return {
        id,
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active,
        activeAt,
        metadata: {
            host: id,
            platform: 'linux',
            happyCliVersion: '1.2.1',
            happyHomeDir: '/tmp/.happy',
            homeDir: '/tmp',
            ...metadata,
        },
        metadataVersion: 1,
        daemonState: null,
        daemonStateVersion: 0,
    };
}

function makeChoice(
    id: string,
    name: string,
    metadata: Partial<MachineMetadata>,
    online = true,
    activeAt = 1000,
): MachineChoice {
    const machine = makeMachine(id, metadata, online, activeAt);
    return {
        id,
        name,
        machineIds: [id],
        happyMachine: machine,
        rigMachine: null,
        online,
        activeAt,
    };
}

describe('agentSettingsCatalog', () => {
    it('keeps online machines stably sorted when heartbeat activeAt changes', () => {
        const firstPulse = sortAgentSettingsMachineChoices([
            makeChoice('m-b', 'Workstation', {}, true, 5000),
            makeChoice('m-a', 'Desktop', {}, true, 1000),
            makeChoice('m-c', 'Offline Old', {}, false, 2000),
            makeChoice('m-d', 'Offline Recent', {}, false, 9000),
        ]);
        const secondPulse = sortAgentSettingsMachineChoices([
            makeChoice('m-b', 'Workstation', {}, true, 1000),
            makeChoice('m-a', 'Desktop', {}, true, 8000),
            makeChoice('m-c', 'Offline Old', {}, false, 2000),
            makeChoice('m-d', 'Offline Recent', {}, false, 9000),
        ]);

        expect(firstPulse.map((choice) => choice.id)).toEqual(['m-a', 'm-b', 'm-d', 'm-c']);
        expect(secondPulse.map((choice) => choice.id)).toEqual(['m-a', 'm-b', 'm-d', 'm-c']);
    });

    it('selects agyModels rather than falling back to a claudeModels-only machine', () => {
        const claudeOnly = makeChoice('m-1', 'Alpha', {
            claudeModels: { currentCode: 'default', options: [{ code: 'claude-sonnet', value: 'Sonnet' }] },
        }, true, 9000);
        const emptyAgy = makeChoice('m-2', 'Beta', {
            claudeModels: { currentCode: 'default', options: [{ code: 'claude-sonnet', value: 'Sonnet' }] },
            agyModels: { currentCode: null, options: [], detectedAt: 1 },
        }, true, 8000);
        const liveAgy = makeChoice('m-3', 'Gamma', {
            claudeModels: { currentCode: 'default', options: [{ code: 'claude-sonnet', value: 'Sonnet' }] },
            agyModels: {
                currentCode: null,
                options: [{ code: 'Gemini 4 Hydrogen (High)', value: 'Gemini 4 Hydrogen (High)', description: null }],
                detectedAt: 2,
            },
        }, true, 1000);

        const sorted = sortAgentSettingsMachineChoices([claudeOnly, emptyAgy, liveAgy]);
        const selected = selectAgentCatalogMetadata(sorted, 'agy');
        expect(selected?.agyModels?.options.map((option) => option.code)).toEqual(['Gemini 4 Hydrogen (High)']);
    });

    it('matches codex, claude, and codebuddy catalogs per agent and returns undefined for hardcoded agents', () => {
        const codexChoice = makeChoice('m-codex', 'CodexBox', {
            codexModels: { currentCode: 'gpt-6.1-sol', options: [{ code: 'gpt-6.1-sol', value: 'GPT-6.1 Sol', description: null, thinkingLevels: ['medium'], defaultThinkingLevel: 'medium' }], detectedAt: 1 },
        });
        const claudeChoice = makeChoice('m-claude', 'ClaudeBox', {
            claudeModels: { currentCode: 'default', options: [{ code: 'claude-opus', value: 'Opus' }] },
        });
        const codebuddyChoice = makeChoice('m-cb', 'CodeBuddyBox', {
            codebuddyOptions: { models: [{ code: 'default', value: 'Default' }], currentModelCode: 'default', permissionModes: [] },
        });

        const choices = sortAgentSettingsMachineChoices([codexChoice, claudeChoice, codebuddyChoice]);
        expect(selectAgentCatalogMetadata(choices, 'codex')?.codexModels?.options[0]?.code).toBe('gpt-6.1-sol');
        expect(selectAgentCatalogMetadata(choices, 'claude')?.claudeModels?.options?.[0]?.code).toBe('claude-opus');
        expect(selectAgentCatalogMetadata(choices, 'codebuddy')?.codebuddyOptions?.currentModelCode).toBe('default');
        expect(selectAgentCatalogMetadata(choices, 'gemini')).toBeUndefined();
        expect(selectAgentCatalogMetadata(choices, 'openclaw')).toBeUndefined();
        expect(selectAgentCatalogMetadata(choices, 'dsh')).toBeUndefined();
    });

    it('prefers an online fresh catalog and never lets offline metadata override an online one', () => {
        const now = 1_000_000_000;
        const catalog = (code: string) => ({
            currentCode: code,
            options: [{ code, value: code, description: null, thinkingLevels: ['low'], defaultThinkingLevel: 'low' }],
        });
        const freshOnline = makeChoice('m-fresh', 'Zulu', { codexModels: { ...catalog('fresh-model'), detectedAt: now - 60_000 } }, true);
        const staleOnline = makeChoice('m-stale', 'Alpha', { codexModels: { ...catalog('stale-model'), detectedAt: now - 2 * 60 * 60 * 1000 } }, true);
        const freshOffline = makeChoice('m-offline', '000', { codexModels: { ...catalog('offline-model'), detectedAt: now } }, false);

        const choices = sortAgentSettingsMachineChoices([staleOnline, freshOnline, freshOffline]);
        expect(selectAgentCatalogSource(choices, 'codex', now)).toMatchObject({
            machineId: 'm-fresh', machineName: 'Zulu', online: true, fresh: true,
        });
        expect(selectAgentCatalogSource(choices, 'codex', now)?.metadata.codexModels?.options[0]?.code).toBe('fresh-model');

        const noFreshOnline = sortAgentSettingsMachineChoices([staleOnline, freshOffline]);
        expect(selectAgentCatalogSource(noFreshOnline, 'codex', now)?.machineId).toBe('m-stale');
        expect(selectAgentCatalogSource(noFreshOnline, 'codex', now)?.fresh).toBe(false);
    });
});
