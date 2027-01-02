import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
    (globalThis as any).expo = { EventEmitter: class {} };
    (globalThis as any).__DEV__ = false;
});
const actionMocks = vi.hoisted(() => ({
    handlers: [] as Array<() => Promise<void>>,
    sessions: {} as Record<string, Session>,
    machines: {} as Record<string, Machine>,
    machineBash: vi.fn(),
    markArchiving: vi.fn(), unmarkArchiving: vi.fn(), sessionArchive: vi.fn(), sessionKill: vi.fn(), sessionSleep: vi.fn(),
    machineManualSleepSession: vi.fn(),
    machineResumeSession: vi.fn(),
    sessionUpdateManualSleepMetadata: vi.fn(),
    sessionDeactivateOnly: vi.fn(),
    modalConfirm: vi.fn(),
    modalAlert: vi.fn(),
}));

vi.mock('react-native', () => ({
    Platform: { OS: 'ios', select: (obj: any) => obj.ios ?? obj.default },
    StyleSheet: { create: (obj: any) => obj },
}));

vi.mock('expo-clipboard', () => ({
    setStringAsync: vi.fn(),
    getStringAsync: vi.fn(),
}));

vi.mock('expo-crypto', () => ({ randomUUID: () => 'uuid-1' }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));

vi.mock('react', async (importOriginal) => {
    const actual = await importOriginal<typeof import('react')>();
    return {
        ...actual,
        default: actual,
        useState: <T,>(value: T) => [value, vi.fn()] as const,
        useRef: <T,>(value: T) => ({ current: value }),
        useCallback: <T,>(callback: T) => callback,
        useMemo: <T,>(factory: () => T) => factory(),
        useEffect: (effect: () => void | (() => void)) => { effect(); },
        useSyncExternalStore: <T,>(_sub: unknown, getSnapshot: () => T) => getSnapshot(),
    };
});

vi.mock('@/sync/sessionSleepAction', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/sync/sessionSleepAction')>();
    return {
        ...actual,
        useSessionSleepOperation: (sessionId: string) => {
            const state = actual.sessionSleepOperationStore.getState();
            return {
                inFlight: state.inFlight[sessionId] ?? null,
                lastError: state.lastError[sessionId] ?? null,
            };
        },
    };
});

vi.mock('react-native-unistyles', () => ({
    StyleSheet: { create: (fn: any) => fn },
    useUnistyles: () => ({ theme: { colors: {} } }),
}));

vi.mock('@/components/AnimatedOverlay', () => ({
    AnimatedBlurBackdrop: () => null,
    AnimatedOverlay: () => null,
}));

vi.mock('@/components/MobileGlass', () => ({
    MobileGlass: () => null,
}));

vi.mock('@/text', () => ({
    getCurrentLanguage: () => 'zh-Hans',
    t: (key: string) => key,
}));

vi.mock('@/modal', () => ({
    Modal: { alert: actionMocks.modalAlert, confirm: actionMocks.modalConfirm },
}));

vi.mock('@/sync/storage', () => ({
    useMachine: (machineId: string) => actionMocks.machines[machineId] ?? null,
    useSetting: () => true,
    useLocalSetting: () => false,
    storage: { getState: () => ({ settings: {}, sessions: actionMocks.sessions, machines: actionMocks.machines, markArchiving: actionMocks.markArchiving,
        unmarkArchiving: actionMocks.unmarkArchiving }) },
}));

vi.mock('@/sync/ops', () => ({
    machineBash: actionMocks.machineBash,
    machineManualSleepSession: actionMocks.machineManualSleepSession,
    machineResumeSession: actionMocks.machineResumeSession,
    sessionArchive: actionMocks.sessionArchive,
    sessionDeactivateOnly: actionMocks.sessionDeactivateOnly,
    sessionKill: actionMocks.sessionKill,
    sessionSleep: actionMocks.sessionSleep,
    sessionUpdateManualSleepMetadata: actionMocks.sessionUpdateManualSleepMetadata,
    sessionSetAgentModes: vi.fn(),
    forkAndSpawn: vi.fn(),
}));

vi.mock('@/sync/sync', () => ({
    sync: { refreshSessions: vi.fn() },
}));

vi.mock('@/sync/agentDefaults', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/sync/agentDefaults')>();
    return {
        ...actual,
        CLI_VERSION_WITH_AUTO: '1.2.1-beta.2',
    };
});

vi.mock('@/hooks/useHappyAction', () => ({
    useHappyAction: (fn: () => Promise<void>) => {
        actionMocks.handlers.push(fn);
        return [false, fn];
    },
}));

vi.mock('@/hooks/useNavigateToSession', () => ({
    useNavigateToSession: () => vi.fn(),
}));

vi.mock('@/utils/machineUtils', () => ({
    isMachineOnline: (machine: { active?: boolean } | null | undefined) => machine?.active ?? false,
}));

vi.mock('@/utils/sessionUtils', () => ({
    isRigMetadata: () => false,
    useSessionStatus: () => ({ isConnected: false }),
}));

vi.mock('@/utils/sessionMetadata', () => ({
    copySessionMetadataAndLogsToClipboard: vi.fn(),
    copySessionMetadataToClipboard: vi.fn(),
}));

vi.mock('@/utils/worktree', async () => ({
    isWorktreePath: (await import('@/utils/worktreePaths')).isWorktreePath,
    removeWorktree: vi.fn(),
}));

vi.mock('@/utils/sessionFork', () => ({
    getSessionForkSource: () => null,
}));

import { formatResumeSessionErrorMessage, getResumeAvailability, useSessionQuickActions } from './useSessionQuickActions';
import type { Machine, Session } from '@/sync/storageTypes';
import { zhHans } from '@/text/translations/zh-Hans';
import { zhHant } from '@/text/translations/zh-Hant';
import { en } from '@/text/translations/en';

function createMockSession(metadata: Partial<NonNullable<Session['metadata']>> = {}): Session {
    return {
        id: 'session-123',
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: false,
        archived: false,
        metadata: {
            path: '/home/dev/project',
            machineId: 'machine-1',
            ...metadata,
        },
    } as unknown as Session;
}

function createMockMachine(active = true): Machine {
    return {
        id: 'machine-1',
        active,
        metadata: {
            resumeSupport: { rpcAvailable: true },
        },
    } as unknown as Machine;
}

beforeEach(() => {
    actionMocks.sessions = {};
    actionMocks.machines = {};
    actionMocks.machineBash.mockReset();
    actionMocks.sessionSleep.mockReset();
    actionMocks.machineManualSleepSession.mockReset();
    actionMocks.machineResumeSession.mockReset();
    actionMocks.sessionUpdateManualSleepMetadata.mockReset();
    actionMocks.sessionDeactivateOnly.mockReset();
    actionMocks.modalConfirm.mockReset();
    actionMocks.modalAlert.mockReset();
    actionMocks.handlers.length = 0;
    actionMocks.markArchiving.mockClear();
    actionMocks.unmarkArchiving.mockClear();
    actionMocks.sessionArchive.mockReset();
    actionMocks.sessionKill.mockReset();
});

describe('getResumeAvailability', () => {
    it('routes a hosted Dot through host recovery instead of ordinary CLI resume', () => {
        const session = createMockSession({ flavor: 'codex', codexThreadId: 'thread-12345', testloopDots: {
            schemaVersion: 1, kind: 'dot', workspaceId: '11111111-1111-4111-8111-111111111111',
            workspaceSessionId: 'workspace', dotId: '22222222-2222-4222-8222-222222222222',
        } } as any);
        expect(getResumeAvailability(session, createMockMachine(true), false).canShowResume).toBe(false);
    });
    it('returns canResume: true for agy sessions with agyConversationId and online machine', () => {
        const session = createMockSession({
            flavor: 'agy',
            agyConversationId: 'ff7de001-44eb-4736-9d05-8b8dac3a8281',
        });
        const machine = createMockMachine(true);

        const result = getResumeAvailability(session, machine, false);
        expect(result.canResume).toBe(true);
        expect(result.canShowResume).toBe(true);
        expect(result.message).toBe('session.wakeSubtitle');
    });

    it('returns canResume: true for claude sessions with claudeSessionId and online machine', () => {
        const session = createMockSession({
            flavor: 'claude',
            claudeSessionId: '93a9705e-bc6a-406d-8dce-8acc014dedbd',
        });
        const machine = createMockMachine(true);

        const result = getResumeAvailability(session, machine, false);
        expect(result.canResume).toBe(true);
        expect(result.canShowResume).toBe(true);
        expect(result.message).toBe('session.wakeSubtitle');
    });

    it('returns canResume: true for codex sessions with codexThreadId and online machine', () => {
        const session = createMockSession({
            flavor: 'codex',
            codexThreadId: 'thread-12345',
        });
        const machine = createMockMachine(true);

        const result = getResumeAvailability(session, machine, false);
        expect(result.canResume).toBe(true);
        expect(result.canShowResume).toBe(true);
        expect(result.message).toBe('session.wakeSubtitle');
    });

    it('returns canResume: false for legacy non-manual sessions missing backend resume ID, but allows fresh-context wake for manually-slept sessions', () => {
        const legacySession = createMockSession({
            flavor: 'agy',
        });
        const machine = createMockMachine(true);
        const legacyResult = getResumeAvailability(legacySession, machine, false);
        expect(legacyResult.canResume).toBe(false);
        expect(legacyResult.canShowResume).toBe(true);

        const manualSleepSession = createMockSession({
            flavor: 'agy',
            lifecycleState: 'sleeping',
            sleep: { applicable: true, reason: 'managed-task', manual: true, sleepingAt: 1000, releaseState: 'released', nativeContinuity: 'fresh-context' },
        } as any);
        const manualResult = getResumeAvailability(manualSleepSession, machine, false);
        expect(manualResult.canResume).toBe(true);
        expect(manualResult.canShowResume).toBe(true);
        expect(manualResult.willStartFreshContext).toBe(true);
        expect(manualResult.message).toContain('新原生上下文');
    });

    it('returns canResume: false when machine is offline', () => {
        const session = createMockSession({
            flavor: 'agy',
            agyConversationId: 'ff7de001-44eb-4736-9d05-8b8dac3a8281',
        });
        const machine = createMockMachine(false);

        const result = getResumeAvailability(session, machine, false);
        expect(result.canResume).toBe(false);
        expect(result.canShowResume).toBe(true);
        expect(result.message).toBe('sessionInfo.resumeSessionMachineOffline');
    });

    it('returns canResume: false when session is already connected', () => {
        const session = createMockSession({
            flavor: 'agy',
            agyConversationId: 'ff7de001-44eb-4736-9d05-8b8dac3a8281',
        });
        const machine = createMockMachine(true);

        const result = getResumeAvailability(session, machine, true);
        expect(result.canResume).toBe(false);
        expect(result.canShowResume).toBe(false);
    });

    it('returns canResume: false when capabilities.resume is false', () => {
        const session = createMockSession({
            flavor: 'agy',
            agyConversationId: 'ff7de001-44eb-4736-9d05-8b8dac3a8281',
            capabilities: { resume: false } as any,
        });
        const machine = createMockMachine(true);

        const result = getResumeAvailability(session, machine, false);
        expect(result.canResume).toBe(false);
        expect(result.canShowResume).toBe(false);
    });

    it('hides resume when the daemon does not publish resumeSupport', () => {
        const session = createMockSession({
            flavor: 'agy',
            agyConversationId: 'ff7de001-44eb-4736-9d05-8b8dac3a8281',
        });
        const machine = {
            id: 'machine-1',
            active: true,
            metadata: {},
        } as unknown as Machine;

        const result = getResumeAvailability(session, machine, false);
        expect(result.canResume).toBe(false);
        expect(result.canShowResume).toBe(false);
    });
});

it('sleeps idle session in one click, shows one confirm modal on runtime block with cancel=no-op and confirm=manual sleep, and exposes wake on sleeping sessions', async () => {
    const machine = createMockMachine(true);
    actionMocks.machines = { [machine.id]: machine };
    const idleSession = {
        ...createMockSession({ flavor: 'codex', codexThreadId: 'thread-1', lifecycleState: 'running', path: '/repo/demo' }),
        active: true,
        presence: 'online' as const,
    };
    actionMocks.sessions = { [idleSession.id]: idleSession };

    // 1. Clean idle session -> 1 click, no confirm modal
    actionMocks.sessionSleep.mockResolvedValueOnce({ success: true, status: 'sleeping' });
    const cleanActions = useSessionQuickActions(idleSession);
    expect(cleanActions.actionItems.some(item => item.id === 'sleep')).toBe(true);
    await actionMocks.handlers[2]();
    expect(actionMocks.sessionSleep).toHaveBeenCalledWith(idleSession.id, { timeoutMs: 6_000 });
    expect(actionMocks.modalConfirm).not.toHaveBeenCalled();

    // 2. Runtime blocker (native-session-unavailable) -> 1 confirm modal; cancel has NO side effects
    actionMocks.handlers.length = 0;
    actionMocks.sessionSleep.mockReset();
    actionMocks.sessionSleep.mockResolvedValueOnce({ success: false, block: 'native-session-unavailable', message: 'unavailable' });
    actionMocks.modalConfirm.mockResolvedValueOnce(false);
    useSessionQuickActions(idleSession);
    await actionMocks.handlers[2]();
    expect(actionMocks.modalConfirm).toHaveBeenCalledTimes(1);
    expect(actionMocks.modalConfirm.mock.calls[0][1]).toContain('原生检查点');
    expect(actionMocks.sessionUpdateManualSleepMetadata).not.toHaveBeenCalled();
    expect(actionMocks.machineManualSleepSession).not.toHaveBeenCalled();

    // 3. Same runtime blocker -> user confirms -> persists sleep intent FIRST, stops process, updates releaseState
    actionMocks.handlers.length = 0;
    actionMocks.sessionSleep.mockReset();
    actionMocks.modalConfirm.mockReset();
    actionMocks.sessionSleep
        .mockResolvedValueOnce({ success: false, block: 'native-session-unavailable', message: 'unavailable' })
        .mockResolvedValueOnce({ success: true, status: 'sleeping', forced: true });
    actionMocks.modalConfirm.mockResolvedValueOnce(true);
    actionMocks.sessionUpdateManualSleepMetadata.mockResolvedValue(undefined);
    actionMocks.machineManualSleepSession.mockResolvedValueOnce({ success: true, releaseState: 'released', pid: 4321 });
    actionMocks.sessionDeactivateOnly.mockResolvedValueOnce({ success: true });
    useSessionQuickActions(idleSession);
    await actionMocks.handlers[2]();
    expect(actionMocks.modalConfirm).toHaveBeenCalledTimes(1);
    expect(actionMocks.sessionUpdateManualSleepMetadata).toHaveBeenNthCalledWith(1, idleSession.id, expect.objectContaining({
        releaseState: 'releasing',
        nativeContinuity: 'fresh-context',
    }));
    expect(actionMocks.sessionSleep).toHaveBeenNthCalledWith(2, idleSession.id, expect.objectContaining({ force: true }));
    expect(actionMocks.machineManualSleepSession).toHaveBeenCalledWith(machine.id, idleSession.id);
    expect(actionMocks.sessionUpdateManualSleepMetadata).toHaveBeenNthCalledWith(2, idleSession.id, expect.objectContaining({
        releaseState: 'released',
        nativeContinuity: 'fresh-context',
    }));
    expect(actionMocks.sessionDeactivateOnly).not.toHaveBeenCalled();
    expect(actionMocks.sessionKill).not.toHaveBeenCalled();

    // 4. Sleeping session offers wake (no sleep action)
    actionMocks.handlers.length = 0;
    const sleepingSession = createMockSession({ flavor: 'codex', lifecycleState: 'sleeping', path: '/repo/demo' });
    const sleepActions = useSessionQuickActions(sleepingSession);
    expect(sleepActions.actionItems.some(item => item.id === 'wake')).toBe(true);
    expect(sleepActions.actionItems.some(item => item.id === 'sleep')).toBe(false);
});

it('persists pending-offline sleep intent when host machine is offline after confirmation', async () => {
    const offlineMachine = createMockMachine(false);
    actionMocks.machines = { [offlineMachine.id]: offlineMachine };
    const session = {
        ...createMockSession({ flavor: 'agy', agyConversationId: '09e2e90d-89f9-4b03-ac04-198a405377d2', lifecycleState: 'running', path: '/repo/demo' }),
        active: true,
        presence: 'online' as const,
    };
    actionMocks.sessions = { [session.id]: session };
    actionMocks.modalConfirm.mockResolvedValueOnce(true);
    actionMocks.sessionUpdateManualSleepMetadata.mockResolvedValueOnce(undefined);
    actionMocks.sessionDeactivateOnly.mockResolvedValueOnce({ success: true });

    useSessionQuickActions(session);
    await actionMocks.handlers[2]();
    expect(actionMocks.modalConfirm).toHaveBeenCalledTimes(1);
    expect(actionMocks.modalConfirm.mock.calls[0][1]).toContain('离线');
    expect(actionMocks.sessionUpdateManualSleepMetadata).toHaveBeenCalledWith(session.id, expect.objectContaining({
        releaseState: 'pending-offline',
    }));
    expect(actionMocks.machineManualSleepSession).not.toHaveBeenCalled();
});

describe('Testloop Dots lifecycle guards', () => {
    it.each(['dot', 'workspace'] as const)('hides and rejects generic sleep for a valid %s before any visible effect', async kind => {
        const session = createMockSession({ testloopDots: {
            schemaVersion: 1, kind, workspaceId: '11111111-1111-4111-8111-111111111111',
            ...(kind === 'dot' ? { workspaceSessionId: 'workspace-session', dotId: '55555555-5555-4555-8555-555555555555' } : {}),
        } } as any);
        const onBeforeArchive = vi.fn();
        const actions = useSessionQuickActions(session, { onBeforeArchive });

        expect(actions.canArchive).toBe(false);
        expect(actions.actionItems.some(item => item.id === 'sleep' || item.id === 'wake')).toBe(false);
        expect(actions.actionItems.some(item => item.id === 'details')).toBe(true);
        expect(actionMocks.handlers).toHaveLength(4);
        await expect(actionMocks.handlers[2]()).rejects.toThrow('Dots 工作台');
        expect(onBeforeArchive).not.toHaveBeenCalled();
        expect(actionMocks.markArchiving).not.toHaveBeenCalled();
        expect(actionMocks.sessionKill).not.toHaveBeenCalled();
        expect(actionMocks.sessionSleep).not.toHaveBeenCalled();
        expect(actionMocks.sessionArchive).not.toHaveBeenCalled();
    });
});

describe('formatResumeSessionErrorMessage & wake RPC error handling', () => {
    it('maps RPC method not available according to determinable machine state without fabricating unbind', () => {
        expect(formatResumeSessionErrorMessage('RPC method not available', createMockMachine(true)))
            .toBe('sessionInfo.resumeSessionRpcUnavailable');
        expect(formatResumeSessionErrorMessage('Method not found', createMockMachine(true)))
            .toBe('sessionInfo.resumeSessionRpcUnavailable');
        expect(formatResumeSessionErrorMessage('RPC method not available', createMockMachine(false)))
            .toBe('sessionInfo.resumeSessionMachineOffline');
        expect(formatResumeSessionErrorMessage('RPC method not available', null))
            .toBe('sessionInfo.resumeSessionSameMachineOnly');
        expect(formatResumeSessionErrorMessage('', createMockMachine(true)))
            .toBe('sessionInfo.resumeSessionFailed');
        // Real daemon errors must pass through untouched.
        expect(formatResumeSessionErrorMessage('Legacy sessions can only be resumed while tracked.', createMockMachine(true)))
            .toBe('Legacy sessions can only be resumed while tracked.');
    });

    it('surfaces localized actionable prompt on explicit wake RPC method not available without auto-retry', async () => {
        const machine = createMockMachine(true);
        actionMocks.machines = { [machine.id]: machine };
        const sleepingSession = createMockSession({
            flavor: 'codex',
            codexThreadId: 'thread-unbound-1',
            lifecycleState: 'sleeping',
            path: '/projects/default',
        });
        actionMocks.sessions = { [sleepingSession.id]: sleepingSession };
        actionMocks.machineResumeSession.mockResolvedValueOnce({
            type: 'error',
            errorMessage: 'RPC method not available',
        });

        useSessionQuickActions(sleepingSession);
        await expect(actionMocks.handlers[0]()).rejects.toThrow('sessionInfo.resumeSessionRpcUnavailable');
        expect(actionMocks.machineResumeSession).toHaveBeenCalledTimes(1);

        // If machine flipped offline while RPC was waiting, use the offline message instead.
        actionMocks.handlers.length = 0;
        actionMocks.machineResumeSession.mockReset();
        actionMocks.machineResumeSession.mockImplementationOnce(async () => {
            actionMocks.machines[machine.id] = createMockMachine(false);
            return { type: 'error', errorMessage: 'RPC method not available' };
        });
        useSessionQuickActions(sleepingSession);
        await expect(actionMocks.handlers[0]()).rejects.toThrow('sessionInfo.resumeSessionMachineOffline');
        expect(actionMocks.machineResumeSession).toHaveBeenCalledTimes(1);
    });

    it('provides natural localized wake-unavailable copy in zh-Hans, zh-Hant, and en without raw RPC jargon', () => {
        for (const loc of [zhHans, zhHant, en]) {
            expect(loc.sessionInfo.resumeSessionRpcUnavailable).not.toMatch(/RPC method not available/i);
            expect(loc.sessionInfo.resumeSessionRpcUnavailable.trim().length).toBeGreaterThan(20);
            expect(loc.sessionInfo.resumeSessionFailed.trim().length).toBeGreaterThan(5);
        }
        // zh-Hans/zh-Hant must not claim unbind as a confirmed fact (uses conditional "可能")
        expect(zhHans.sessionInfo.resumeSessionRpcUnavailable).toContain('可能');
        expect(zhHans.sessionInfo.resumeSessionRpcUnavailable).toContain('守护进程');
        expect(zhHans.sessionInfo.resumeSessionMachineOffline).toContain('离线');
        expect(zhHant.sessionInfo.resumeSessionRpcUnavailable).toContain('可能');
        expect(zhHant.sessionInfo.resumeSessionMachineOffline).toContain('離線');
    });
});
