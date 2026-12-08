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
});