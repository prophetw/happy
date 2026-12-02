import { describe, expect, it } from 'vitest';
import { selectAgentCatalogMetadata, sortAgentSettingsMachineChoices } from './agentSettingsCatalog';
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
});
