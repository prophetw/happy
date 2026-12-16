import { describe, expect, it } from 'vitest';
import { preferredAgentMachineIds, selectAgentCatalogMetadata, selectAgentCatalogSource, sortAgentSettingsMachineChoices } from './agentSettingsCatalog';
import type { MachineChoice } from './machineChoices';
import type { Machine, MachineMetadata, Session } from './storageTypes';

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


function makeSession(
    id: string,
    machineId: string,
    flavor: string | undefined,
    updatedAt: number,
    extra: Partial<NonNullable<Session['metadata']>> = {},
): Session {
    return {
        id,
        createdAt: updatedAt,
        updatedAt,
        metadata: { machineId, ...(flavor ? { flavor } : {}), ...extra },
    } as unknown as Session;
}

function codexOption(code: string, value = code) {
    return { code, value, description: null, thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultThinkingLevel: 'medium' };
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

    it('orders machines by the latest non-archived session for that agent', () => {
        const sessions = [
            makeSession('old-wsl', 'm-wsl', 'codex', 100),
            makeSession('new-win', 'm-win', 'codex', 200),
            makeSession('archived', 'm-archived', 'codex', 900, { lifecycleState: 'archived' as any }),
            makeSession('side', 'm-side', 'codex', 950, { isSideChat: true }),
            makeSession('claude-on-win', 'm-win', 'claude', 1000),
            makeSession('legacy-claude', 'm-legacy', undefined, 300),
            makeSession('agy-on-wsl', 'm-wsl', 'agy', 1100),
        ];

        expect(preferredAgentMachineIds(sessions, 'codex')).toEqual(['m-win', 'm-wsl']);
        expect(preferredAgentMachineIds(sessions, 'claude')).toEqual(['m-win', 'm-legacy']);
        expect(preferredAgentMachineIds(sessions, 'agy')).toEqual(['m-wsl']);
        expect(preferredAgentMachineIds(sessions, 'gemini')).toEqual([]);
    });

    it('follows the used machine over another online machine with a fresher older catalog', () => {
        const now = 1_000_000_000;
        const win = makeChoice('m-win', '4090Win11', {
            codexModels: {
                currentCode: 'gpt-6.1-sol',
                detectedAt: now - 60_000,
                options: [
                    codexOption('gpt-6.1-sol', 'GPT-6.1-Sol'),
                    codexOption('gpt-6-astra', 'GPT-6-Astra'),
                    codexOption('gpt-6-sol', 'GPT-6-Sol'),
                    codexOption('gpt-6-luna', 'GPT-6-Luna'),
                    codexOption('gpt-5.6-luna', 'GPT-5.6-Luna'),
                ],
            },
        }, true, 2000);
        const wsl = makeChoice('m-wsl', '4090Wsl2', {
            codexModels: {
                currentCode: 'gpt-6.3-astra',
                detectedAt: now - 9 * 60 * 60 * 1000,
                options: [
                    codexOption('gpt-6.3-astra', 'GPT-6.3-Astra'),
                    codexOption('gpt-6.2-sol', 'GPT-6.2-Sol'),
                    codexOption('gpt-6.1-terra', 'GPT-6.1 Terra'),
                    codexOption('gpt-6.1-sol', 'GPT-6.1-Sol'),
                ],
            },
        }, true, 1000);
        const choices = sortAgentSettingsMachineChoices([win, wsl]);
        const preferred = preferredAgentMachineIds([
            makeSession('win-old', 'm-win', 'codex', 100),
            makeSession('wsl-current', 'm-wsl', 'codex', 200),
        ], 'codex');

        expect(choices[0].id).toBe('m-win');
        const selected = selectAgentCatalogMetadata(choices, 'codex', now, preferred);
        expect(selected?.codexModels?.currentCode).toBe('gpt-6.3-astra');
        expect(selected?.codexModels?.options.map(option => option.code)).toEqual([
            'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol',
        ]);
    });

    it('ignores a preferred machine without this agent catalog and never lets an offline preference beat online', () => {
        const now = 1_000_000_000;
        const freshOnline = makeChoice('m-fresh', 'Zeta', {
            codexModels: {
                currentCode: 'fresh-model',
                detectedAt: now - 60_000,
                options: [codexOption('fresh-model')],
            },
        }, true);
        const staleOnline = makeChoice('m-stale', 'Alpha', {
            codexModels: {
                currentCode: 'stale-model',
                detectedAt: now - 2 * 60 * 60 * 1000,
                options: [codexOption('stale-model')],
            },
        }, true);
        const offlinePreferred = makeChoice('m-offline', '000', {
            codexModels: {
                currentCode: 'offline-model',
                detectedAt: now,
                options: [codexOption('offline-model')],
            },
        }, false);

        const choices = sortAgentSettingsMachineChoices([freshOnline, staleOnline, offlinePreferred]);
        expect(selectAgentCatalogSource(choices, 'codex', now, ['m-without-catalog'])?.machineId).toBe('m-fresh');
        expect(selectAgentCatalogSource(choices, 'codex', now, ['m-offline'])?.machineId).toBe('m-fresh');
        expect(selectAgentCatalogSource(choices, 'codex', now, ['m-stale'])?.machineId).toBe('m-stale');
    });
});
