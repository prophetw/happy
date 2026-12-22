import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/sync/storageTypes';

const mocks = vi.hoisted(() => ({
    agentDefaultOverrides: {} as Record<string, unknown>,
    machineMetadata: null as Record<string, unknown> | null,
}));

// The hook only ever reads `React.useMemo`, and storage.ts pulls in React
// Native, so both are stubbed down to the surface the hook actually touches.
vi.mock('react', () => ({
    useMemo: <T,>(factory: () => T) => factory(),
}));

vi.mock('@/text', () => ({
    t: (key: string) => key,
}));

vi.mock('@/sync/storage', () => ({
    useMachine: () => ({ metadata: mocks.machineMetadata }),
    useSetting: (key: string) => {
        if (key !== 'agentDefaultOverrides') {
            throw new Error(`Unexpected setting read: ${key}`);
        }
        return mocks.agentDefaultOverrides;
    },
}));

import { useComposerModes } from './useComposerModes';

const AGY_MODELS = {
    options: [
        { code: 'Gemini 4 Neon (XHigh)', value: 'Gemini 4 Neon (XHigh)', description: null },
        { code: 'Gemini 4 Hydrogen (XHigh)', value: 'Gemini 4 Hydrogen (XHigh)', description: null },
    ],
    currentCode: null,
    detectedAt: 1,
};

const BASE_METADATA = {
    path: '/repo',
    host: 'host',
    flavor: 'agy',
    version: '1.2.5',
    machineId: 'machine-1',
};

// Only the fields useComposerModes reads.
function agySession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: {
            ...BASE_METADATA,
            currentModelCode: 'Gemini 4 Neon (XHigh)',
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        modelMode: null,
        permissionMode: null,
        effortLevel: null,
        ...overrides,
    } as Session;
}

describe('useComposerModes', () => {
    beforeEach(() => {
        mocks.machineMetadata = { agyModels: AGY_MODELS };
        mocks.agentDefaultOverrides = { agy: { modelMode: 'Gemini 4 Hydrogen (XHigh)' } };
    });

    it('shows the worker-reported Claude execution effort and keeps explicit picks', () => {
        mocks.machineMetadata = null;
        const session = agySession({
            metadata: {
                ...BASE_METADATA,
                flavor: 'claude',
                automationTask: true,
                currentModelCode: 'ccs-claude-kimi--k3.1-pro[1M]',
                currentThoughtLevelCode: 'max',
            },
        });

        const modes = useComposerModes(session, { established: true, dotExecution: true });
        expect(modes.running).toEqual({ model: 'ccs-claude-kimi--k3.1-pro[1M]', effort: 'Max' });
        expect(modes.effortLevel?.key).toBe('max');

        const edited = useComposerModes(agySession({
            metadata: session.metadata,
            effortLevel: 'medium',
        }), { established: true, dotExecution: true });
        expect(edited.effortLevel?.key).toBe('medium');
        expect(edited.running?.effort).toBe('Max');
    });

    it('shows the Agy model the session is actually running, not the account default', () => {
        const modes = useComposerModes(agySession(), { established: true });

        expect(modes.modelMode?.key).toBe('Gemini 4 Neon (XHigh)');
        expect(modes.modelMode?.name).toBe('Gemini 4 Neon (XHigh)');
    });

    it('keeps an explicit session pick ahead of the running model', () => {
        const modes = useComposerModes(agySession({ modelMode: 'Gemini 4 Hydrogen (XHigh)' }), { established: true });

        expect(modes.modelMode?.key).toBe('Gemini 4 Hydrogen (XHigh)');
    });

    it('shows an unknown model as unknown instead of claiming the account default', () => {
        const modes = useComposerModes(agySession({ metadata: { ...BASE_METADATA } }), { established: true });

        expect(modes.modelMode).toBeNull();
    });

    it('falls back to the account default for a chat that has not started yet', () => {
        const modes = useComposerModes(agySession({ metadata: { ...BASE_METADATA } }));

        expect(modes.modelMode?.key).toBe('Gemini 4 Hydrogen (XHigh)');
    });

    it('keeps a running model the current machine catalog no longer lists', () => {
        const modes = useComposerModes(agySession({
            metadata: { ...BASE_METADATA, currentModelCode: 'Orchestrator (Neon)' },
        }), { established: true });

        expect(modes.modelMode?.key).toBe('Orchestrator (Neon)');
        expect(modes.availableModels.some(model => model.key === 'Orchestrator (Neon)')).toBe(true);
    });

    it('uses confirmed ACP labels and distinguishes unsupported effort from an absent report', () => {
        const metadata = {
            ...BASE_METADATA, agyEngine: 'acp', agyAcpSessionId: 'native-session', automationTask: true as const,
            models: [{ code: 'neon', value: 'Orchestrator (Neon)' }, { code: 'hydrogen', value: 'Gemini 4 Hydrogen' }],
            currentModelCode: 'neon',
        };
        const session = agySession({ metadata });
        const modes = useComposerModes(session, { established: true });
        expect(modes.running).toEqual({ model: 'Orchestrator (Neon)', effort: null });

        const noEffort = useComposerModes(agySession({
            metadata: { ...metadata, thoughtLevels: [] },
            effortLevel: 'high',
        }), { established: true });
        expect(noEffort.running).toEqual({ model: 'Orchestrator (Neon)', effort: null, effortUnsupported: true });
        expect(noEffort.effortLevel).toBeNull();

        const hydrogen = useComposerModes(agySession({
            metadata: { ...metadata, currentModelCode: 'hydrogen', currentThoughtLevelCode: 'high',
                thoughtLevels: [{ code: 'high', value: 'High' }] },
            modelMode: 'Gemini 4 Hydrogen',
        }), { established: true });
        expect(hydrogen.running).toEqual({ model: 'Gemini 4 Hydrogen', effort: 'High' });
        expect(hydrogen.modelMode?.key).toBe('hydrogen');
        expect(hydrogen.availableEffortLevels).toEqual([{ key: 'high', name: 'High' }]);
    });

    it('keeps the CodeBuddy task runtime separate from saved defaults and next-turn choices', () => {
        mocks.agentDefaultOverrides = { codebuddy: { modelMode: 'deepseek-v4.1-flash', effortLevel: 'max' } };
        const metadata = {
            ...BASE_METADATA,
            flavor: 'codebuddy',
            currentModelCode: 'minimax-m4',
            models: [
                { code: 'minimax-m4', value: 'MiniMax M4' },
                { code: 'deepseek-v4.1-flash', value: 'DeepSeek V4.1 Flash' },
            ],
            thoughtLevels: [{ code: 'max', value: 'Max' }],
        };
        const modes = useComposerModes(agySession({ metadata }), { established: true });
        expect(modes.modelMode?.key).toBe('minimax-m4');
        expect(modes.effortLevel).toBeNull();
        expect(modes.running).toEqual({ model: 'MiniMax M4', effort: null });

        const edited = useComposerModes(agySession({ metadata, modelMode: 'deepseek-v4.1-flash', effortLevel: 'max' }), { established: true });
        expect(edited.modelMode?.key).toBe('deepseek-v4.1-flash');
        expect(edited.effortLevel?.key).toBe('max');
        expect(edited.running).toEqual(modes.running);
    });

    it.each(['claude', 'agy', 'codex'])('uses worker configuration for %s even when a different model is staged', flavor => {
        mocks.agentDefaultOverrides = { [flavor]: { modelMode: 'saved-model', effortLevel: 'max' } };
        const metadata = { ...BASE_METADATA, flavor, automationTask: true as const,
            currentModelCode: 'worker-model', currentThoughtLevelCode: 'high' };
        const session = agySession({ metadata, modelMode: 'next-model', effortLevel: 'low' });
        const modes = useComposerModes(session, { established: true });
        expect(modes.running).toEqual({ model: 'worker-model', effort: 'High' });
        expect(modes.modelMode?.key).toBe('next-model');
        expect(modes.effortLevel?.key).toBe('low');
    });

    it('leaves the execution configuration unknown for a legacy task with only composer picks', () => {
        const session = agySession({ modelMode: 'stored-model', effortLevel: 'max', metadata: { ...BASE_METADATA, flavor: 'codex' } });
        const modes = useComposerModes(session, { established: true, dotExecution: true });
        expect(modes.running).toEqual({ model: null, effort: null });
        expect(modes.modelMode?.key).toBe('stored-model');
    });

    it('shows the actual running permission mode on a Dot execution session instead of masking it with account defaults', () => {
        mocks.agentDefaultOverrides = { codex: { permissionMode: 'yolo' } };
        const session = agySession({
            permissionMode: null,
            metadata: {
                ...BASE_METADATA,
                flavor: 'codex',
                automationTask: true,
                currentOperatingModeCode: 'default',
            },
        });
        const modes = useComposerModes(session, { established: true, dotExecution: true });
        expect(modes.permissionMode?.key).toBe('default');

        const switched = useComposerModes(agySession({
            ...session,
            permissionMode: 'safe-yolo',
        }), { established: true, dotExecution: true });
        expect(switched.permissionMode?.key).toBe('safe-yolo');
    });

    it('never fabricates GPT-6.1 Sol / Medium defaults for an unbound local Dot session', () => {
        mocks.agentDefaultOverrides = { codex: { modelMode: 'gpt-6.1-sol', effortLevel: 'medium' } };
        const dotSession = agySession({
            modelMode: null,
            effortLevel: null,
            metadata: {
                ...BASE_METADATA,
                flavor: 'codex',
                testloopDots: {
                    schemaVersion: 1,
                    kind: 'dot',
                    workspaceId: '11111111-1111-4111-8111-111111111111',
                    workspaceSessionId: 'ws-1',
                    dotId: '22222222-2222-4222-8222-222222222222',
                },
            },
        });
        const modes = useComposerModes(dotSession, { established: true });
        expect(modes.modelMode).toBeNull();
        expect(modes.effortLevel).toBeNull();
        expect(modes.availableEffortLevels).toEqual([]);
    });
});
