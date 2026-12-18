import { describe, expect, it, vi } from 'vitest';
import type { Machine, Session } from './storageTypes';

vi.mock('@/text', () => ({
    getCurrentLanguage: () => 'zh-Hans',
    t: (key: string) => ({
        'session.sleepAction': '手动休眠',
        'session.retrySleepAction': '重新休眠',
        'session.sleepingAction': '休眠中…',
        'session.wakeAction': '唤醒会话',
        'session.wakingAction': '唤醒中…',
        'sessionInfo.resumeSessionMachineOffline': '宿主机离线',
    }[key] ?? key),
}));

import {
    isArchivedWithLiveResource,
    isLegacyArchivedSession,
    isSessionDormant,
    isSleepingSession,
} from './sessionArchive';
import { resolveSessionSleepAction } from './sessionSleepAction';

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-1',
        seq: 5,
        createdAt: 1000,
        updatedAt: 2000,
        active: true,
        activeAt: 2000,
        metadata: {
            path: '/home/dev/code/demo',
            host: 'dev-host',
            machineId: 'machine-1',
            flavor: 'codex',
            codexThreadId: 'thread-1',
            startedBy: 'daemon',
            lifecycleState: 'running',
            sleep: { applicable: true, reason: 'background-session', idleMs: 1800000 },
        } as any,
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

const onlineMachine: Machine = {
    id: 'machine-1',
    seq: 1,
    createdAt: 1000,
    updatedAt: 2000,
    active: true,
    activeAt: Date.now(),
    metadata: {
        host: 'dev-host',
        platform: 'linux',
        happyCliVersion: '1.2.5',
        happyHomeDir: '/home/dev/.happy',
        homeDir: '/home/dev',
        resumeSupport: { rpcAvailable: true },
    },
    metadataVersion: 1,
    daemonState: null,
    daemonStateVersion: 0,
};

describe('unified session sleep classification & action state machine', () => {
    it('classifies sleeping and legacy archived sessions together as dormant, while protecting live-resource archived sessions', () => {
        const sleeping = makeSession({
            active: false,
            metadata: { ...makeSession().metadata!, lifecycleState: 'sleeping' },
        });
        expect(isSleepingSession(sleeping.metadata)).toBe(true);
        expect(isSessionDormant(sleeping)).toBe(true);

        const legacyArchived = makeSession({
            active: false,
            metadata: { ...makeSession().metadata!, lifecycleState: 'archived' },
        });
        expect(isLegacyArchivedSession(legacyArchived)).toBe(true);
        expect(isSessionDormant(legacyArchived)).toBe(true);

        const archivedHoldingResource = makeSession({
            active: true,
            metadata: { ...makeSession().metadata!, lifecycleState: 'archived' },
        });
        expect(isArchivedWithLiveResource(archivedHoldingResource)).toBe(true);
        expect(isSessionDormant(archivedHoldingResource)).toBe(false);
    });

    it('keeps manual sleep clickable across idle, running, offline, and no-checkpoint states with accurate risk metadata', () => {
        // 1. Idle live session with native checkpoint -> 1-click 手动休眠 (no client-known risk)
        const idleAction = resolveSessionSleepAction({
            session: makeSession(),
            machine: onlineMachine,
            sessionState: 'waiting',
            isConnected: true,
            inFlight: null,
            lastError: null,
            canWake: false,
        });
        expect(idleAction).toMatchObject({ kind: 'sleep', label: '手动休眠', disabled: false, isRetry: false, risk: null });

        // 2. Running session -> 手动休眠 stays clickable with running risk for single confirmation
        const runningAction = resolveSessionSleepAction({
            session: makeSession({ thinking: true }),
            machine: onlineMachine,
            sessionState: 'thinking',
            isConnected: true,
            inFlight: null,
            lastError: null,
            canWake: false,
        });
        expect(runningAction).toMatchObject({ kind: 'sleep', label: '手动休眠', disabled: false });
        expect(runningAction.kind === 'sleep' && runningAction.reason).toContain('执行中');
        expect(runningAction.kind === 'sleep' && runningAction.risk?.interrupted).toBe(true);
        expect(runningAction.kind === 'sleep' && runningAction.risk?.confirmMessage).toContain('中断当前执行');

        // 3. Auto-sleep failure block -> 重新休眠 (enabled with reason)
        const autoFailedSession = makeSession({
            metadata: {
                ...makeSession().metadata!,
                sleep: {
                    applicable: true,
                    reason: 'background-session',
                    block: 'background-process',
                    processBlock: { reason: 'runner-group', process: { pid: 999, name: 'node' } },
                },
            },
        });
        const autoFailedAction = resolveSessionSleepAction({
            session: autoFailedSession,
            machine: onlineMachine,
            sessionState: 'waiting',
            isConnected: true,
            inFlight: null,
            lastError: null,
            canWake: false,
        });
        expect(autoFailedAction).toMatchObject({ kind: 'sleep', label: '重新休眠', disabled: false, isRetry: true });
        expect(autoFailedAction.kind === 'sleep' && autoFailedAction.reason).toContain('后台进程');

        // 4. Missing native checkpoint -> clickable with no-checkpoint risk
        const noCheckpointSession = makeSession({
            metadata: {
                ...makeSession().metadata!,
                codexThreadId: undefined,
                flavor: 'agy',
                sleep: { applicable: true, reason: 'managed-task', block: 'native-session-unavailable' },
            } as any,
        });
        const noCheckpointAction = resolveSessionSleepAction({
            session: noCheckpointSession,
            machine: onlineMachine,
            sessionState: 'waiting',
            isConnected: true,
            inFlight: null,
            lastError: null,
            canWake: false,
        });
        expect(noCheckpointAction).toMatchObject({ kind: 'sleep', disabled: false });
        expect(noCheckpointAction.kind === 'sleep' && noCheckpointAction.risk?.noNativeCheckpoint).toBe(true);
        expect(noCheckpointAction.kind === 'sleep' && noCheckpointAction.risk?.confirmMessage).toContain('原生检查点');

        // 5. Manual failure error -> 重新休眠 (enabled with error reason)
        const manualFailedAction = resolveSessionSleepAction({
            session: makeSession(),
            machine: onlineMachine,
            sessionState: 'waiting',
            isConnected: true,
            inFlight: null,
            lastError: { message: '宿主机拒绝交接，可点击重新休眠', block: 'handoff-declined', at: Date.now() },
            canWake: false,
        });
        expect(manualFailedAction).toMatchObject({ kind: 'sleep', label: '重新休眠', disabled: false, isRetry: true });
        expect(manualFailedAction.kind === 'sleep' && manualFailedAction.reason).toContain('拒绝交接');

        // 6. Sleeping / legacy archived session -> 唤醒会话
        const sleeping = makeSession({
            active: false,
            metadata: { ...makeSession().metadata!, lifecycleState: 'sleeping' },
        });
        const wakeAction = resolveSessionSleepAction({
            session: sleeping,
            machine: onlineMachine,
            sessionState: 'disconnected',
            isConnected: false,
            inFlight: null,
            lastError: null,
            canWake: true,
        });
        expect(wakeAction).toMatchObject({ kind: 'wake', label: '唤醒会话', disabled: false, isLegacyArchived: false });

        // 7. Sleeping session with offline pending release exposes retry flag
        const offlineSleeping = makeSession({
            active: false,
            metadata: {
                ...makeSession().metadata!,
                lifecycleState: 'sleeping',
                sleep: { applicable: false, reason: 'disabled', manual: true, sleepingAt: 1000, releaseState: 'pending-offline', nativeContinuity: 'fresh-context' },
            } as any,
        });
        const offlineWakeAction = resolveSessionSleepAction({
            session: offlineSleeping,
            machine: onlineMachine,
            sessionState: 'disconnected',
            isConnected: false,
            inFlight: null,
            lastError: null,
            canWake: true,
            willStartFreshContext: true,
        });
        expect(offlineWakeAction).toMatchObject({
            kind: 'wake',
            disabled: false,
            needsReleaseRetry: true,
            willStartFreshContext: true,
        });

        const legacyArchived = makeSession({
            active: false,
            metadata: { ...makeSession().metadata!, lifecycleState: 'archived' },
        });
        const legacyWakeAction = resolveSessionSleepAction({
            session: legacyArchived,
            machine: onlineMachine,
            sessionState: 'disconnected',
            isConnected: false,
            inFlight: null,
            lastError: null,
            canWake: true,
        });
        expect(legacyWakeAction).toMatchObject({ kind: 'wake', label: '唤醒会话', disabled: false, isLegacyArchived: true });
    });
});
