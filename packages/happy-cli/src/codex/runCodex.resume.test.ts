import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UserMessage } from '@/api/types';
import { createOfflineSessionStub, transferOfflineRegistrations } from '@/utils/offlineSessionStub';

const mocks = vi.hoisted(() => ({
    createApi: vi.fn(),
    createSession: vi.fn(),
    setupSession: vi.fn(),
    connect: vi.fn(),
    resumeThread: vi.fn(),
    readSleepReadyThread: vi.fn(),
    readThread: vi.fn(),
    taskRunnerProcessesIdle: vi.fn(),
    transportPID: 12346 as number | undefined,
    readWorkspaceIdleClose: vi.fn(),
    acknowledgeWorkspaceIdleClose: vi.fn(),
    pendingPermission: vi.fn(() => false),
    requestSleep: vi.fn(),
    disconnect: vi.fn(),
    notifyStarted: vi.fn(),
    notifyFailed: vi.fn(),
    waitForMessage: vi.fn(),
    sendTurn: vi.fn(),
    steerTurn: vi.fn(),
    liveTurnId: null as string | null,
    notify: vi.fn(),
    eventHandler: null as null | ((event: any) => void),
    session: {
        sessionId: 'happy-resumed',
        hasInput: (seq: number, id: string) => seq === 11 && id === 'input',
        getMetadata: vi.fn<() => { lifecycleState?: string; codexThreadId?: string; hostPid?: number } | null>(() => null),
        getAgentState: vi.fn(() => ({} as { humanIntervention?: unknown })),
        onUserMessage: vi.fn(),
        onFileEvent: vi.fn(),
        keepAlive: vi.fn(),
        updateMetadata: vi.fn().mockResolvedValue(undefined),
        suppressNextArchiveSignal: vi.fn(),
        skipExistingMessages: vi.fn(),
        pauseMessageReception: vi.fn(),
        activateWakePresence: vi.fn(),
        resumeMessageReception: vi.fn(),
        hasPendingAttachments: vi.fn(),
        drainAttachmentsForUserMessage: vi.fn().mockResolvedValue([]),
        hasConfirmedOutbox: vi.fn(),
        confirmSleepCheckpoint: vi.fn(),
        confirmNoLaterUserInput: vi.fn(),
        updateAgentState: vi.fn(),
        sendSessionProtocolMessage: vi.fn(),
        sendSessionEvent: vi.fn(),
        sendSessionDeath: vi.fn(),
        flush: vi.fn(),
        close: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn() },
    },
}));

vi.mock('node:child_process', async importOriginal => ({
    ...await importOriginal<typeof import('node:child_process')>(),
    execSync: vi.fn(() => 'codex-cli 0.172.0'),
}));
vi.mock('happy-agent/automation', async importOriginal => ({
    ...await importOriginal<typeof import('happy-agent/automation')>(),
    readWorkspaceIdleClose: mocks.readWorkspaceIdleClose,
    acknowledgeWorkspaceIdleClose: mocks.acknowledgeWorkspaceIdleClose,
}));
vi.mock('ink', () => ({ render: vi.fn() }));
vi.mock('@/ui/ink/CodexDisplay', () => ({ CodexDisplay: () => null }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }));
vi.mock('@/api/api', () => ({ ApiClient: { create: mocks.createApi } }));
vi.mock('@/persistence', () => ({ readSettings: async () => ({ machineId: 'machine-1' }) }));
vi.mock('@/daemon/run', () => ({ initialMachineMetadata: {} }));
vi.mock('@/daemon/controlClient', () => ({
    notifyDaemonSessionStarted: mocks.notifyStarted,
    notifyDaemonSessionStartupFailed: mocks.notifyFailed,
    requestCodexSessionSleep: mocks.requestSleep,
}));
vi.mock('@/utils/createSessionMetadata', () => ({
    isAutomationExecution: () => Boolean(process.env.HAPPY_TASK_ID || process.env.HAPPY_AUTOMATION_EXECUTION === '1'),
    createSessionMetadata: ({ startedBy }: { startedBy: string }) => ({ metadata: { startedBy, hostPid: process.pid, flavor: 'codex' }, state: {} }),
}));
vi.mock('@/utils/setupOfflineReconnection', () => ({
    setupOfflineReconnection: mocks.setupSession,
}));
vi.mock('@/utils/serverConnectionErrors', () => ({ connectionState: { setBackend: vi.fn() } }));
vi.mock('@/utils/MessageQueue2', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/MessageQueue2')>();
    return {
        MessageQueue2: class extends actual.MessageQueue2<unknown> {
            override waitForMessagesAndGetAsString(signal?: AbortSignal) {
                if (mocks.waitForMessage.getMockImplementation()) return mocks.waitForMessage(signal);
                return super.waitForMessagesAndGetAsString(signal);
            }
        },
    };
});
vi.mock('@/claude/utils/startHappyServer', () => ({
    startHappyServer: async () => ({ url: 'http://test.invalid', stop: vi.fn() }),
}));
vi.mock('@/claude/registerKillSessionHandler', () => ({ registerKillSessionHandler: vi.fn() }));
vi.mock('./taskSleepProcesses', () => ({
    taskRunnerProcessesIdle: mocks.taskRunnerProcessesIdle,
    snapshotOwnedDescendants: vi.fn(async () => []),
    releaseOwnProcessTree: vi.fn(async () => {}),
}));
vi.mock('./codexAppServerClient', () => ({
    CodexAppServerClient: class {
        connect = mocks.connect;
        resumeThread = mocks.resumeThread;
        readSleepReadyThread = mocks.readSleepReadyThread;
        readThread = mocks.readThread;
        disconnect = mocks.disconnect;
        setApprovalHandler = vi.fn();
        threadId = 'native-thread';
        get turnId() { return mocks.liveTurnId; }
        get transportPID() { return mocks.transportPID; }
        steerTurn = mocks.steerTurn;
        hasActiveThread = () => true;
        sendTurnAndWait = mocks.sendTurn;
        setEventHandler = (handler: (event: any) => void) => { mocks.eventHandler = handler; };
        setUserInputHandler = vi.fn();
    },
}));
vi.mock('./utils/permissionHandler', () => ({ CodexPermissionHandler: class { reset = vi.fn(); updateSession = vi.fn(); hasPendingRequests = mocks.pendingPermission; } }));
vi.mock('./utils/reasoningProcessor', () => ({ ReasoningProcessor: class { abort = vi.fn(); } }));
vi.mock('./utils/diffProcessor', () => ({ DiffProcessor: class { reset = vi.fn(); } }));
vi.mock('./codexSkills', () => ({ discoverCodexSkillCommands: async () => [] }));

import { runCodex } from './runCodex';

const credentials = { token: 'test-token', encryption: { type: 'legacy' as const, secret: new Uint8Array(32) } };

describe('Codex resume startup readiness', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.session.getAgentState.mockReturnValue({});
        vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', '');
        vi.stubEnv('HAPPY_FORK_CODEX_THREAD_ID', '');
        vi.stubEnv('HAPPY_CODEX_WAKE_AFTER_SEQ', undefined);
        vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', undefined);
        vi.stubEnv('HAPPY_TASK_IDLE_SLEEP', undefined);
        vi.stubEnv('HAPPY_TASK_ID', undefined);
        vi.stubEnv('HAPPY_TASK_ROOT', undefined);
        vi.stubEnv('HAPPY_TASK_TITLE', undefined);
        vi.stubEnv('HAPPY_IDLE_SLEEP_MS', undefined);
        vi.stubEnv('HAPPY_TASK_IDLE_SLEEP_MS', undefined);
        mocks.taskRunnerProcessesIdle.mockReset().mockResolvedValue({ idle: true });
        mocks.transportPID = 12346;
        mocks.setupSession.mockReturnValue({ session: mocks.session });
        mocks.createSession.mockResolvedValue({
            id: 'happy-resumed',
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy',
            seq: 0, metadataVersion: 0, agentStateVersion: 0,
        });
        mocks.createApi.mockResolvedValue({
            push: () => ({ sendSessionNotification: mocks.notify }),
            getOrCreateMachine: vi.fn().mockResolvedValue({}),
            getOrCreateSession: mocks.createSession,
        });
        mocks.connect.mockResolvedValue(undefined);
        mocks.resumeThread.mockResolvedValue({ threadId: 'native-thread', model: 'gpt-5.6-sol' });
        mocks.disconnect.mockResolvedValue(undefined);
        mocks.notifyStarted.mockResolvedValue({ status: 'ok' });
        mocks.notifyFailed.mockResolvedValue({ status: 'ok' });
        mocks.waitForMessage.mockResolvedValue(null);
        mocks.sendTurn.mockReset();
    });

    afterEach(() => vi.unstubAllEnvs());

    it('waits for the native thread to resume before reporting startup success', async () => {
        let resume!: (value: { threadId: string; model: string }) => void;
        mocks.resumeThread.mockReturnValue(new Promise((resolve) => { resume = resolve; }));
        const running = runCodex({ credentials, startedBy: 'daemon', resumeThreadId: 'native-thread' });
        try {
            await vi.waitFor(() => expect(mocks.resumeThread).toHaveBeenCalled());
            expect(mocks.notifyStarted).not.toHaveBeenCalled();
        } finally {
            resume({ threadId: 'native-thread', model: 'gpt-5.6-sol' });
            await running;
        }
        expect(mocks.notifyStarted).toHaveBeenCalledWith(
            'happy-resumed', expect.objectContaining({ codexThreadId: 'native-thread' }), expect.any(Object),
        );
        const { metadata } = mocks.createSession.mock.calls[0][0];
        expect(metadata.modelMode).toBeUndefined();
        expect(metadata.effortLevel).toBeUndefined();
        expect(mocks.notifyFailed).not.toHaveBeenCalled();
    });

    it('reports an active writer conflict without announcing a successful startup', async () => {
        mocks.resumeThread.mockRejectedValue(new Error('thread/resume: thread native-thread already has an active writer (code=-32600)'));
        await expect(runCodex({ credentials, startedBy: 'daemon', resumeThreadId: 'native-thread' }))
            .rejects.toThrow('already has an active writer');
        expect(mocks.notifyStarted).not.toHaveBeenCalled();
        expect(mocks.notifyFailed).toHaveBeenCalledWith(process.pid, expect.stringContaining('already has an active writer'));
        expect(mocks.session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message', message: expect.stringContaining('Close'),
        });
        expect(mocks.disconnect).toHaveBeenCalledOnce();
        expect(mocks.session.close).toHaveBeenCalledOnce();
    });

    it('reports a transport startup error before attempting to resume', async () => {
        mocks.connect.mockRejectedValue(new Error('Codex transport failed'));
        await expect(runCodex({ credentials, startedBy: 'daemon', resumeThreadId: 'native-thread' }))
            .rejects.toThrow('Codex transport failed');
        expect(mocks.notifyStarted).not.toHaveBeenCalled();
        expect(mocks.resumeThread).not.toHaveBeenCalled();
        expect(mocks.notifyFailed).toHaveBeenCalledWith(process.pid, 'Codex transport failed');
    });

    it.each([
        [{ model: 'gpt-6.2-sol', effort: 'max' } as const, 'gpt-6.2-sol', 'max'],
        [{}, 'gpt-6.1-sol', 'medium'],
    ] as const)('publishes resolved launch modes in the first session snapshot for %j', async (options, model, effort) => {
        await runCodex({ credentials, startedBy: 'daemon', ...options });
        expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ flavor: 'codex', modelMode: model, effortLevel: effort }),
        }));
        expect(mocks.createSession).toHaveBeenCalledBefore(mocks.notifyStarted);
        expect(mocks.resumeThread).not.toHaveBeenCalled();
    });

    it('keeps the latest user picks and metadata when resuming an existing Happy session', async () => {
        vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', 'happy-resumed');
        vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
        vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_VARIANT', 'legacy');
        vi.stubEnv('HAPPY_RECONNECT_METADATA_VERSION', '7');
        await runCodex({
            credentials, startedBy: 'daemon', resumeThreadId: 'native-thread',
            model: 'gpt-6.1-sol', effort: 'low',
        });

        expect(mocks.createSession).not.toHaveBeenCalled();
        const { response } = mocks.setupSession.mock.calls[0][0];
        expect(response.metadataVersion).toBeLessThan(0);
        expect(response.metadata).not.toHaveProperty('modelMode');
        expect(response.metadata).not.toHaveProperty('effortLevel');
        const latest = { modelMode: 'gpt-6.2-sol', effortLevel: 'max', name: 'User title', lifecycleState: 'archived' };
        const merged = mocks.session.updateMetadata.mock.calls.reduce((metadata, [apply]) => apply(metadata), latest);
        expect(merged).toMatchObject({ ...latest, lifecycleState: 'running', codexThreadId: 'native-thread' });
    });

    it.each([false, true])('steers only the bound prompt with one final Happy result (offline start %s)', async offline => {
        const stub = offline ? createOfflineSessionStub('test') : undefined;
        if (stub) {
            mocks.createSession.mockResolvedValueOnce(null);
            mocks.setupSession.mockReturnValueOnce({ session: stub });
        }
        mocks.waitForMessage.mockImplementationOnce(async () => {
            if (stub) {
                transferOfflineRegistrations(stub, mocks.session as any);
                mocks.setupSession.mock.calls[0][0].onSessionSwap(mocks.session);
            }
            return { message: 'Continue', seq: 11, mode: { permissionMode: 'plan' } };
        });
        mocks.steerTurn.mockResolvedValueOnce(true);
        const request = { version: 1, operation: 'steer', seq: 11, messageID: 'input', requestID: 'add',
            sessionID: 'happy-resumed', text: 'extra requirement', turnID: 'live' };
        const replies: unknown[] = [];
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.eventHandler!({ type: 'task_started', turn_id: 'live' });
            const [, rpc] = mocks.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'dot-steer')!;
            replies.push(await rpc({ ...request, requestID: 'wrong', turnID: 'other' }));
            replies.push(await rpc(request), await rpc(request));
            mocks.eventHandler!({ type: 'task_complete', status: 'completed' });
            replies.push(await rpc({ ...request, requestID: 'late' }));
            return { aborted: false };
        });
        await runCodex({ credentials, startedBy: 'daemon' });
        if (offline) expect(mocks.session.onFileEvent).toHaveBeenCalledOnce();
        expect(replies).toMatchObject([{ state: 'failed' }, { state: 'delivered' }, { state: 'delivered' }, { state: 'failed' }]);
        expect(mocks.steerTurn).toHaveBeenCalledExactlyOnceWith(request.text, [], { reportRejection: true, expectedTurnId: 'live' });
        expect(mocks.sendTurn).toHaveBeenCalledOnce();
        expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'done' }));
    });

    it('sends failure with its type, then success for a successful retry', async () => {
        const batch = { message: 'Continue', mode: { permissionMode: 'yolo', model: 'gpt-6.1-sol' }, hash: 'test', isolate: false };
        mocks.waitForMessage.mockResolvedValueOnce(batch).mockResolvedValueOnce(batch);
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.eventHandler!({ type: 'task_started', turn_id: 'failed-turn' });
            mocks.eventHandler!({ type: 'task_complete', status: 'failed', error: {
                message: 'Selected model is at capacity. Please try a different model.', codexErrorInfo: 'serverOverloaded',
            } });
            return { aborted: false };
        }).mockImplementationOnce(async () => {
            mocks.eventHandler!({ type: 'task_started', turn_id: 'retry-turn' });
            mocks.eventHandler!({ type: 'task_complete', status: 'completed' });
            return { aborted: false };
        });
        await runCodex({ credentials, startedBy: 'daemon' });
        expect(mocks.notify.mock.calls.map(([event]) => event.kind)).toEqual(['failed', 'done']);
        expect(mocks.notify.mock.calls[0][0].data.errorCode).toBe('rateLimited');
    });

    it('does not send a success notification for a user cancellation', async () => {
        mocks.waitForMessage.mockResolvedValueOnce({ message: 'Continue', mode: { permissionMode: 'yolo' }, hash: 'test', isolate: false });
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.eventHandler!({ type: 'task_started' });
            mocks.eventHandler!({ type: 'turn_aborted' });
            return { aborted: true };
        });
        await runCodex({ credentials, startedBy: 'daemon' });
        expect(mocks.notify).not.toHaveBeenCalled();
    });

    it('does not let legacy intervention state suppress completion', async () => {
        mocks.session.getAgentState.mockReturnValue({ humanIntervention: { id: 'local-1' } });
        mocks.waitForMessage.mockResolvedValueOnce({ message: 'Continue', mode: { permissionMode: 'yolo' }, hash: 'test', isolate: false });
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.eventHandler!({ type: 'task_started', turn_id: 'waiting-turn' });
            mocks.eventHandler!({ type: 'task_complete', status: 'completed' });
            return { aborted: false };
        });
        await runCodex({ credentials, startedBy: 'daemon' });
        expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'done' }));
    });

    it('marks an unexpected exception as failure and closes the active UI turn', async () => {
        mocks.waitForMessage.mockResolvedValueOnce({ message: 'Continue', mode: { permissionMode: 'yolo' }, hash: 'test', isolate: false });
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.eventHandler!({ type: 'task_started' });
            throw new Error('Codex app-server exited unexpectedly');
        });
        await runCodex({ credentials, startedBy: 'daemon' });
        expect(mocks.notify).toHaveBeenCalledOnce();
        expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'failed', data: expect.objectContaining({ errorCode: 'executionError' }) }));
        expect(mocks.session.sendSessionProtocolMessage).toHaveBeenCalledWith(expect.objectContaining({
            ev: { t: 'turn-end', status: 'failed', errorCode: 'executionError' },
        }));
    });
});

function setupWake() {
    vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', 'happy-resumed');
    vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
    vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_VARIANT', 'legacy');
    vi.stubEnv('HAPPY_RECONNECT_SEQ', '25');
    vi.stubEnv('HAPPY_CODEX_WAKE_AFTER_SEQ', '20');
    mocks.session.getMetadata.mockReturnValue({ lifecycleState: 'sleeping', codexThreadId: 'native-thread' });
}

function sendUserMessage(text: string, seq: number, meta?: UserMessage['meta']) {
    const message: UserMessage = { role: 'user', content: { type: 'text', text }, seq, meta };
    mocks.session.onUserMessage.mock.calls[0][0](message);
}

function completeTurn() {
    mocks.eventHandler!({ type: 'task_started', turn_id: 'turn-completed' });
    mocks.eventHandler!({ type: 'task_complete', status: 'completed' });
    return { aborted: false };
}

describe('background Codex sleep handoff', () => {
    let fixtureDirectory: string;
    beforeEach(async () => {
        vi.clearAllMocks();
        vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', '');
        vi.stubEnv('HAPPY_CODEX_WAKE_AFTER_SEQ', undefined);
        vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', undefined);
        vi.stubEnv('HAPPY_TASK_IDLE_SLEEP', undefined);
        vi.stubEnv('HAPPY_TASK_ID', undefined);
        vi.stubEnv('HAPPY_TASK_ROOT', undefined);
        vi.stubEnv('HAPPY_TASK_TITLE', undefined);
        vi.stubEnv('HAPPY_IDLE_SLEEP_MS', undefined);
        vi.stubEnv('HAPPY_TASK_IDLE_SLEEP_MS', undefined);
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', undefined);
        mocks.taskRunnerProcessesIdle.mockReset().mockResolvedValue({ idle: true });
        mocks.transportPID = 12346;
        mocks.eventHandler = null;
        mocks.liveTurnId = null;
        mocks.setupSession.mockReturnValue({ session: mocks.session });
        mocks.session.getAgentState.mockReturnValue({});
        mocks.session.getMetadata.mockReturnValue({ lifecycleState: 'running' });
        mocks.session.confirmSleepCheckpoint.mockResolvedValue(true);
        mocks.session.hasConfirmedOutbox.mockReturnValue(true);
        mocks.session.hasPendingAttachments.mockReturnValue(false);
        mocks.pendingPermission.mockReturnValue(false);
        mocks.createSession.mockResolvedValue({
            id: 'happy-resumed', encryptionKey: new Uint8Array(32), encryptionVariant: 'legacy',
            seq: 0, metadataVersion: 0, agentStateVersion: 0,
        });
        mocks.createApi.mockResolvedValue({
            push: () => ({ sendSessionNotification: mocks.notify }),
            getOrCreateMachine: vi.fn().mockResolvedValue({}),
            getOrCreateSession: mocks.createSession,
        });
        mocks.connect.mockResolvedValue(undefined);
        mocks.resumeThread.mockResolvedValue({ threadId: 'native-thread', model: 'gpt-6.1-sol' });
        mocks.disconnect.mockResolvedValue(undefined);
        mocks.notifyStarted.mockResolvedValue({ status: 'ok' });
        mocks.requestSleep.mockReset();
        mocks.session.updateMetadata.mockReset().mockImplementation(async (apply) => {
            mocks.session.getMetadata.mockReturnValue(apply(mocks.session.getMetadata()));
        });
        mocks.session.resumeMessageReception.mockReset();
        mocks.session.activateWakePresence.mockReset().mockResolvedValue(undefined);
        mocks.waitForMessage.mockReset();
        mocks.sendTurn.mockReset().mockImplementation(async () => completeTurn());
        fixtureDirectory = await mkdtemp(join(tmpdir(), 'happy-codex-sleep-test-'));
        const path = join(fixtureDirectory, 'history.jsonl');
        await writeFile(path, '{}');
        mocks.readSleepReadyThread.mockResolvedValue({ path });
    });

    afterEach(async () => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        await rm(fixtureDirectory, { recursive: true, force: true });
    });

    it('requires Relay output receipts and closes an idle managed worktree without enabling chat sleep', async () => {
        const workspace = 'a'.repeat(64);
        vi.stubEnv('HAPPY_TASK_ID', workspace);
        const cwd = vi.spyOn(process, 'cwd').mockReturnValue(join(fixtureDirectory, 'worktrees', workspace));
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        const recheck = new AbortController();
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 5000 ? recheck.signal : timeout(ms));
        mocks.session.hasConfirmedOutbox.mockReturnValue(false);
        mocks.session.confirmNoLaterUserInput.mockResolvedValue(true);
        const close = { request: { turnID: 'turn-completed', sequence: 11, expiresAt: Date.now() + 60_000 } };
        mocks.readWorkspaceIdleClose.mockReturnValue(close);
        mocks.readThread.mockResolvedValue({ thread: { id: 'native-thread', path: join(fixtureDirectory, 'history.jsonl'),
            turns: [{ id: 'turn-completed', status: 'completed' }] } });
        try {
            const run = runCodex({ credentials, startedBy: 'daemon' });
            await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
            expect(mocks.setupSession.mock.calls[0][0].sessionOptions).toMatchObject({ requireOutboxReceipts: true });
            sendUserMessage('Finish without changing files', 11);
            await vi.waitFor(() => expect(timeoutSpy).toHaveBeenCalledWith(5000));
            expect(mocks.acknowledgeWorkspaceIdleClose).not.toHaveBeenCalled();
            expect(mocks.session.close).not.toHaveBeenCalled();
            mocks.session.hasConfirmedOutbox.mockReturnValue(true);
            recheck.abort();
            await run;
            expect(mocks.acknowledgeWorkspaceIdleClose).toHaveBeenCalledExactlyOnceWith(close, 'native-thread');
            expect(mocks.session.confirmNoLaterUserInput).toHaveBeenCalledTimes(2);
            expect(mocks.session.close.mock.invocationCallOrder[0]).toBeLessThan(mocks.acknowledgeWorkspaceIdleClose.mock.invocationCallOrder[0]);
            expect(mocks.sendTurn).toHaveBeenCalledOnce();
            expect(mocks.requestSleep).not.toHaveBeenCalled();
        } finally {
            cwd.mockRestore();
            timeoutSpy.mockRestore();
            mocks.readWorkspaceIdleClose.mockReset();
            mocks.readThread.mockReset();
            mocks.session.confirmNoLaterUserInput.mockReset();
        }
    });

    it.skipIf(process.platform !== 'linux')('sleeps an idle managed worktree after 30 minutes when HAPPY_CODEX_TASK_SLEEP=1 is set and no idle-close request is pending', async () => {
        const workspace = 'd'.repeat(64);
        vi.stubEnv('HAPPY_TASK_ID', workspace);
        vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', '1');
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', undefined);
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        const cwd = vi.spyOn(process, 'cwd').mockReturnValue(join(fixtureDirectory, 'worktrees', workspace));
        mocks.readWorkspaceIdleClose.mockReturnValue(undefined);
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        try {
            const run = runCodex({ credentials, startedBy: 'daemon' });
            await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
            sendUserMessage('Build feature in worktree', 11);
            await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledOnce());

            await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
            expect(mocks.requestSleep).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(1);
            await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                trigger: 'idle', threadId: 'native-thread', afterSeq: 11,
            })));
            await run;
            expect(mocks.acknowledgeWorkspaceIdleClose).not.toHaveBeenCalled();
            expect(mocks.session.sendSessionDeath).toHaveBeenCalledExactlyOnceWith(true);
        } finally {
            cwd.mockRestore();
            mocks.readWorkspaceIdleClose.mockReset();
        }
    });

    it.skipIf(process.platform !== 'linux')('prioritizes an active workspace idle-close request over 30-minute worktree sleep', async () => {
        const workspace = 'e'.repeat(64);
        vi.stubEnv('HAPPY_TASK_ID', workspace);
        vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', '1');
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', undefined);
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        const cwd = vi.spyOn(process, 'cwd').mockReturnValue(join(fixtureDirectory, 'worktrees', workspace));
        const close = { request: { turnID: 'turn-completed', sequence: 11, expiresAt: Date.now() + 60 * 60_000 } };
        let closePending = false;
        mocks.readWorkspaceIdleClose.mockImplementation(() => closePending ? close : undefined);
        mocks.session.confirmNoLaterUserInput.mockResolvedValue(true);
        mocks.readThread.mockResolvedValue({ thread: { id: 'native-thread', path: join(fixtureDirectory, 'history.jsonl'),
            turns: [{ id: 'turn-completed', status: 'completed' }] } });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        try {
            const run = runCodex({ credentials, startedBy: 'daemon' });
            await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
            sendUserMessage('Wait for reclaim', 11);
            await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledOnce());

            // Activate workspace idle-close just as the 30-minute sleep deadline fires.
            closePending = true;
            await vi.advanceTimersByTimeAsync(30 * 60_000);
            await run;
            expect(mocks.acknowledgeWorkspaceIdleClose).toHaveBeenCalledExactlyOnceWith(close, 'native-thread');
            expect(mocks.requestSleep).not.toHaveBeenCalled();
        } finally {
            cwd.mockRestore();
            mocks.readWorkspaceIdleClose.mockReset();
            mocks.readThread.mockReset();
            mocks.session.confirmNoLaterUserInput.mockReset();
        }
    });

    it.each([undefined, '2147483648', '-1'])('uses 30 minutes from durable receipts for an unset or invalid timeout (%s)', async value => {
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', value);
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        let receiptsCommitted = false;
        let observedAt: number | undefined;
        mocks.session.hasConfirmedOutbox.mockImplementation(() => {
            if (receiptsCommitted) observedAt ??= Date.now();
            return receiptsCommitted;
        });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        await vi.advanceTimersByTimeAsync(30 * 60_000);
        expect(mocks.requestSleep).not.toHaveBeenCalled();

        sendUserMessage('First turn', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(30 * 60_000);
        expect(mocks.requestSleep).not.toHaveBeenCalled();
        receiptsCommitted = true;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(observedAt).toBeDefined();
        await vi.advanceTimersByTimeAsync(observedAt! + 30 * 60_000 - Date.now() - 1);
        expect(mocks.requestSleep).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledWith(expect.objectContaining({
            trigger: 'idle', threadId: 'native-thread', afterSeq: 11,
        })));
        await run;
        expect(mocks.sendTurn).toHaveBeenCalledOnce();
        expect(mocks.session.sendSessionDeath).toHaveBeenCalledExactlyOnceWith(true);
    });

    it.skipIf(process.platform !== 'linux')('retries in 5 seconds instead of resetting to 30 minutes after a transient process-read check failure', async () => {
        const workspace = 'b'.repeat(64);
        vi.stubEnv('HAPPY_TASK_ID', workspace);
        vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', '1');
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', undefined);
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        const historyPath = join(fixtureDirectory, 'history.jsonl');
        mocks.readSleepReadyThread.mockImplementation(async (_threadId: string, checkProcesses?: () => Promise<{ idle: boolean }>) => {
            const probe = await checkProcesses?.();
            return probe && !probe.idle ? null : { path: historyPath };
        });
        mocks.taskRunnerProcessesIdle
            .mockResolvedValueOnce({ idle: false, reason: 'process-read', pid: 99999 })
            .mockResolvedValueOnce({ idle: true });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });

        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Inspect repo', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledOnce());

        await vi.advanceTimersByTimeAsync(30 * 60_000);
        await vi.waitFor(() => expect(mocks.taskRunnerProcessesIdle).toHaveBeenCalledTimes(1));
        expect(mocks.requestSleep).not.toHaveBeenCalled();

        // Must retry in 5 seconds, NOT wait another 30 minutes.
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            trigger: 'idle', threadId: 'native-thread', afterSeq: 11,
        })));
        await run;
    });

    it('starts a fresh interval when the native thread still has work at the deadline', async () => {
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', '30000');
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.session.getMetadata.mockReturnValue({ lifecycleState: 'running', hostPid: process.pid });
        mocks.readSleepReadyThread.mockImplementationOnce(async (_id, _check, active) => { active(); return null; });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Continue working', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(30_000);
        expect(mocks.session.getMetadata()).toMatchObject({ sleep: { block: 'native-work', idleSince: undefined } });
        await vi.advanceTimersByTimeAsync(20_000);
        expect(mocks.requestSleep).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledOnce());
        await run;
    });

    it.each([false, true])('retains confirmed idle time across a late receipt at the deadline (managed=%s)', async managed => {
        if (managed) {
            vi.stubEnv('HAPPY_TASK_ID', 'c'.repeat(64));
            vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', '1');
        }
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', undefined);
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.session.getMetadata.mockReturnValue({ lifecycleState: 'running', hostPid: process.pid });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Finish first', 11);
        const sleep = () => (mocks.session.getMetadata() as { sleep?: { idleSince?: number } })?.sleep;
        await vi.waitFor(() => expect(sleep()?.idleSince).toBeDefined());
        const idleSince = sleep()?.idleSince;
        await vi.advanceTimersByTimeAsync(idleSince! + 1_800_000 - Date.now() - 1);
        mocks.session.hasConfirmedOutbox.mockReturnValue(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(sleep()).toMatchObject({ idleSince, block: 'unconfirmed-output', retryAt: Date.now() + 5000 });
        expect(mocks.requestSleep).not.toHaveBeenCalled();
        mocks.session.hasConfirmedOutbox.mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(5000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledOnce());
        await run;
        expect(sleep()).toMatchObject({ idleSince, block: undefined, retryAt: undefined, blockedSince: undefined });
    });

    it.skipIf(process.platform !== 'linux')('preserves idle baseline and background-process blocker with bounded short-cycle backoff until child processes exit', async () => {
        const workspace = 'c'.repeat(64);
        vi.stubEnv('HAPPY_TASK_ID', workspace);
        vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', '1');
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', undefined);
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.session.getMetadata.mockReturnValue({ lifecycleState: 'running', hostPid: process.pid });
        const historyPath = join(fixtureDirectory, 'history.jsonl');
        mocks.readSleepReadyThread.mockImplementation(async (_threadId: string, checkProcesses?: () => Promise<{ idle: boolean }>) => {
            const probe = await checkProcesses?.();
            return probe && !probe.idle ? null : { path: historyPath };
        });
        mocks.taskRunnerProcessesIdle
            .mockResolvedValueOnce({ idle: false, reason: 'runner-group', pid: 88888 })
            .mockResolvedValueOnce({ idle: true });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });

        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Run background job', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledOnce());
        const initialIdleSince = (mocks.session.getMetadata() as { sleep?: { idleSince?: number } } | null)?.sleep?.idleSince;
        expect(initialIdleSince).toBeDefined();

        await vi.advanceTimersByTimeAsync(30 * 60_000);
        await vi.waitFor(() => expect(mocks.taskRunnerProcessesIdle).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect((mocks.session.getMetadata() as { sleep?: { block?: string; idleSince?: number } } | null)?.sleep).toMatchObject({
            block: 'background-process',
            idleSince: initialIdleSince,
        }));

        // Must NOT spam at 5s; keeps block visible without re-waiting 30 minutes.
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.taskRunnerProcessesIdle).toHaveBeenCalledTimes(1);
        expect(mocks.requestSleep).not.toHaveBeenCalled();

        // At +15s backoff: child process exited -> sleeps promptly without another 30m wait!
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledOnce());
        await run;
    });

    it('keeps waiting for permission and starts the idle period when the session is ready', async () => {
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', '1000');
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.pendingPermission.mockReturnValue(true);
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Review the command', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(60_000);
        expect(mocks.readSleepReadyThread).not.toHaveBeenCalled();
        expect(mocks.requestSleep).not.toHaveBeenCalled();

        mocks.pendingPermission.mockReturnValue(false);
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledOnce());
        await run;
        expect(mocks.sendTurn).toHaveBeenCalledOnce();
    });

    it('delivers input arriving during an idle probe once and sleeps only after the newer turn', async () => {
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', '1000');
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        let finishProbe!: (thread: { path: string }) => void;
        mocks.readSleepReadyThread.mockReturnValueOnce(new Promise(resolve => { finishProbe = resolve; }));
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('First turn', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => expect(mocks.readSleepReadyThread).toHaveBeenCalledOnce());

        sendUserMessage('New input', 22);
        await vi.waitFor(() => expect(mocks.sendTurn).toHaveBeenCalledTimes(2));
        expect(mocks.requestSleep).not.toHaveBeenCalled();
        finishProbe({ path: join(fixtureDirectory, 'history.jsonl') });
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            trigger: 'idle', afterSeq: 22,
        })));
        await run;
        expect(mocks.sendTurn).toHaveBeenCalledTimes(2);
        expect(mocks.sendTurn.mock.calls[1][0]).toContain('New input');
    });

    it('keeps manual sleep available when automatic sleep is disabled', async () => {
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', '0');
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('First turn', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(mocks.requestSleep).not.toHaveBeenCalled();
        sendUserMessage('/sleep', 20);
        await run;
        expect(mocks.requestSleep).toHaveBeenCalledOnce();
        expect(mocks.requestSleep.mock.calls[0][0]).toMatchObject({ afterSeq: 20 });
        expect(mocks.requestSleep.mock.calls[0][0]).not.toHaveProperty('trigger');
    });

    it('sleeps after both a queued prompt and a later steer into the preceding turn have finished', async () => {
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', '1000');
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        let finishFirst!: () => void;
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.liveTurnId = 'active-turn';
            await new Promise<void>(resolve => { finishFirst = resolve; });
            mocks.liveTurnId = null;
            return completeTurn();
        });
        mocks.steerTurn.mockResolvedValue(true);
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Start working', 11);
        await vi.waitFor(() => expect(mocks.liveTurnId).toBe('active-turn'));
        sendUserMessage('Queued follow-up', 12);
        sendUserMessage('Steer into the active turn', 13, { deliveryMode: 'steer' });
        await vi.waitFor(() => expect(mocks.steerTurn).toHaveBeenCalledOnce());
        finishFirst();
        await vi.waitFor(() => expect(mocks.sendTurn).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            trigger: 'idle', afterSeq: 13,
        })));
        await run;
        expect(mocks.sendTurn.mock.calls[1][0]).toContain('Queued follow-up');
    });

    it('keeps an async question online and sleeps after its bound turn completes', async () => {
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', '1000');
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        let finish!: () => void;
        mocks.steerTurn.mockResolvedValue(true);
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.liveTurnId = 'first';
            mocks.eventHandler!({ type: 'task_started', turn_id: 'first' });
            mocks.eventHandler!({ type: 'agent_message', delivery: 'async', thread_id: 'native-thread', turn_id: 'first',
                item_id: 'color', questions: [{ title: 'Which color?', options: ['Blue'] }] });
            await new Promise<void>(resolve => { finish = resolve; });
            mocks.liveTurnId = null;
            mocks.eventHandler!({ type: 'task_complete', status: 'completed', turn_id: 'first' });
            return { aborted: false };
        });
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Ask me a question', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'question' })));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(mocks.requestSleep).not.toHaveBeenCalled();

        const [, answer] = mocks.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'communication')!;
        const id = 'codex-async:native-thread:color';
        await answer({ id, kind: 'form', status: 'answered', answers: { [`${id}:0`]: { options: ['Blue'] } } });
        expect(mocks.steerTurn).toHaveBeenCalledWith(expect.stringContaining('Blue'), [],
            { expectedTurnId: 'first', reportRejection: true });
        finish();
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            trigger: 'idle', afterSeq: 11,
        })));
        await run;
        expect(mocks.sendTurn).toHaveBeenCalledOnce();
    });

    it('starts idle countdown after a failed turn and cancels it when a newer turn arrives before expiry', async () => {
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', '1000');
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.eventHandler!({ type: 'task_started', turn_id: 'failed-turn' });
            mocks.eventHandler!({ type: 'task_complete', status: 'failed', error: { message: 'Model unavailable' } });
            return { aborted: false };
        });
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('First turn', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'failed' })));
        await vi.advanceTimersByTimeAsync(500);
        expect(mocks.requestSleep).not.toHaveBeenCalled();
        sendUserMessage('Try again', 22);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'done' })));
        await vi.advanceTimersByTimeAsync(999);
        expect(mocks.requestSleep).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            trigger: 'idle', afterSeq: 22,
        })));
        await run;
    });

    it.each(['accepted', 'unknown'] as const)('stops the old runner on a %s handoff without another turn', async status => {
        mocks.requestSleep.mockResolvedValue({ status });
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Previous turn', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalled());
        sendUserMessage('/sleep', 20);
        await run;

        expect(mocks.createSession.mock.calls[0][0].metadata.slashCommands).toContain('sleep');
        expect(mocks.sendTurn).toHaveBeenCalledOnce();
        expect(mocks.session.confirmSleepCheckpoint).toHaveBeenCalledWith(20);
        expect(mocks.session.pauseMessageReception).toHaveBeenCalledBefore(mocks.requestSleep);
        expect(mocks.requestSleep).toHaveBeenCalledWith({
            sessionId: 'happy-resumed', pid: process.pid, threadId: 'native-thread', afterSeq: 20,
            proof: Buffer.alloc(32).toString('base64'),
        });
        expect(mocks.session.resumeMessageReception).not.toHaveBeenCalled();
        expect(mocks.session.sendSessionDeath).toHaveBeenCalledExactlyOnceWith(true);
        expect(mocks.disconnect).toHaveBeenCalledOnce();
        if (status === 'unknown') {
            expect(mocks.session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message', message: expect.stringContaining('Could not confirm'),
            });
        }
    });

    it('continues consuming input after a definite daemon rejection', async () => {
        mocks.requestSleep.mockResolvedValue({ status: 'rejected', reason: 'fixture rejection' });
        mocks.session.resumeMessageReception.mockImplementation(() => sendUserMessage('Next turn', 22));
        mocks.sendTurn.mockImplementationOnce(async () => completeTurn()).mockImplementationOnce(async () => {
            mocks.waitForMessage.mockResolvedValue(null);
            return completeTurn();
        });
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Previous turn', 11);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalled());
        sendUserMessage('/sleep', 20);
        await run;

        expect(mocks.session.resumeMessageReception).toHaveBeenCalledAfter(mocks.requestSleep);
        expect(mocks.sendTurn).toHaveBeenCalledTimes(2);
        expect(mocks.sendTurn.mock.calls[1][0]).toContain('Next turn');
        expect(mocks.session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message', message: expect.stringContaining('fixture rejection'),
        });
    });

    it('consumes the command without sending it to Codex when no turn has completed', async () => {
        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('/sleep', 1);
        await vi.waitFor(() => expect(mocks.session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message', message: expect.stringContaining('Complete a Codex turn'),
        }));
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.waitForMessage.mockResolvedValue(null);
            return completeTurn();
        });
        sendUserMessage('First turn', 2);
        await run;

        expect(mocks.sendTurn).toHaveBeenCalledTimes(1);
        expect(mocks.sendTurn.mock.calls[0][0]).toContain('First turn');
        expect(mocks.requestSleep).not.toHaveBeenCalled();
    });

    it('opens the Relay checkpoint only after resuming the requested native thread and binding the new runner', async () => {
        setupWake();
        mocks.waitForMessage.mockResolvedValue(null);
        let acknowledge!: (value: unknown) => void;
        mocks.notifyStarted.mockReturnValue(new Promise(resolve => { acknowledge = resolve; }));
        const run = runCodex({ credentials, startedBy: 'daemon', resumeThreadId: 'native-thread' });
        await vi.waitFor(() => expect(mocks.notifyStarted).toHaveBeenCalled());
        expect(mocks.setupSession.mock.calls[0][0].sessionOptions).toMatchObject({
            initialReceivedSeq: 20, deferMessageReception: true,
        });
        expect(mocks.session.skipExistingMessages).not.toHaveBeenCalled();
        expect(mocks.session.resumeMessageReception).not.toHaveBeenCalled();
        expect(mocks.session.keepAlive).not.toHaveBeenCalled();
        expect(mocks.session.activateWakePresence).not.toHaveBeenCalled();
        expect(mocks.resumeThread).toHaveBeenCalledBefore(mocks.session.updateMetadata);
        expect(mocks.session.updateMetadata).toHaveBeenCalledBefore(mocks.notifyStarted);
        expect(mocks.notifyStarted.mock.calls[0][3]).toBe(20);
        acknowledge({ status: 'ok', wakeAfterSeq: 20 });

        await run;
        expect(mocks.session.activateWakePresence).toHaveBeenCalledWith(20);
        expect(mocks.session.activateWakePresence).toHaveBeenCalledBefore(mocks.session.resumeMessageReception);
        expect(mocks.session.resumeMessageReception).toHaveBeenCalledOnce();
    });

    it('keeps wake input paused when Relay declines presence activation', async () => {
        setupWake();
        mocks.notifyStarted.mockResolvedValue({ status: 'ok', wakeAfterSeq: 20 });
        mocks.session.activateWakePresence.mockRejectedValue(new Error('Relay declined wake'));

        await expect(runCodex({ credentials, startedBy: 'daemon', resumeThreadId: 'native-thread' }))
            .rejects.toThrow('Relay declined wake');
        expect(mocks.session.resumeMessageReception).not.toHaveBeenCalled();
        expect(mocks.session.keepAlive).not.toHaveBeenCalled();
    });

    it('clears the daemon wake receipt after the first completed and persisted turn', async () => {
        setupWake();
        mocks.notifyStarted.mockResolvedValueOnce({ status: 'ok', wakeAfterSeq: 20 }).mockResolvedValueOnce({ status: 'ok' });
        mocks.session.resumeMessageReception.mockImplementation(() => sendUserMessage('Wake up', 26));
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.waitForMessage.mockResolvedValue(null);
            return completeTurn();
        });

        await runCodex({ credentials, startedBy: 'daemon', resumeThreadId: 'native-thread' });

        expect(mocks.sendTurn).toHaveBeenCalledOnce();
        expect(mocks.session.confirmSleepCheckpoint).toHaveBeenCalledWith(26);
        expect(mocks.notifyStarted).toHaveBeenCalledTimes(2);
        expect(mocks.notifyStarted.mock.calls.map(call => call.length)).toEqual([4, 3]);
        expect(mocks.session.confirmSleepCheckpoint.mock.invocationCallOrder[0])
            .toBeLessThan(mocks.notifyStarted.mock.invocationCallOrder[1]);
    });

    it('never releases the checkpoint if Codex resumes a different thread', async () => {
        setupWake();
        mocks.resumeThread.mockResolvedValue({ threadId: 'other-thread', model: 'gpt-6.1-sol' });
        await expect(runCodex({ credentials, startedBy: 'daemon', resumeThreadId: 'native-thread' }))
            .rejects.toThrow('Codex returned a different thread');
        expect(mocks.notifyStarted).not.toHaveBeenCalled();
        expect(mocks.session.resumeMessageReception).not.toHaveBeenCalled();
        expect(mocks.sendTurn).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform !== 'linux')('sleeps a managed Codex task 30 minutes after a Happy UI manual message with appendSystemPrompt and mode override', async () => {
        const workspace = 'f'.repeat(64);
        vi.stubEnv('HAPPY_TASK_ID', workspace);
        vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', '1');
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', undefined);
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.session.getMetadata.mockReturnValue({ lifecycleState: 'running', hostPid: process.pid });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });

        const run = runCodex({ credentials, startedBy: 'daemon', permissionMode: 'yolo', model: 'gpt-6.2-sol', effort: 'max' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());

        // 1. Original Dot automation turn completes
        sendUserMessage('Dot task prompt', 10, { sentFrom: 'happy-automation' });
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(1));

        // 2. Human sends manual follow-up from Happy UI (always carries appendSystemPrompt + UI permissionMode)
        sendUserMessage('Manual follow-up from Happy UI', 15, {
            sentFrom: 'ios',
            appendSystemPrompt: '# Options\nUse options mode.',
            permissionMode: 'default',
        });
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(2));

        // Must clear pending-input and arm 30-minute timer (not sleep early)
        const sleepAfterManual = (mocks.session.getMetadata() as { sleep?: { applicable?: boolean; reason?: string; block?: string; dueAt?: number } } | null)?.sleep;
        expect(sleepAfterManual).toMatchObject({ applicable: true, reason: 'managed-task', block: undefined });
        expect(sleepAfterManual?.dueAt).toBeDefined();

        await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
        expect(mocks.requestSleep).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            trigger: 'idle', threadId: 'native-thread', afterSeq: 15,
        })));
        await run;
        expect(mocks.session.sendSessionDeath).toHaveBeenCalledExactlyOnceWith(true);
    });

    it.skipIf(process.platform !== 'linux')('preserves handoff-declined and idleSince with bounded short-cycle backoff instead of wiping block after 5s and re-waiting 30 minutes', async () => {
        const workspace = '1'.repeat(64);
        vi.stubEnv('HAPPY_TASK_ID', workspace);
        vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', '1');
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', undefined);
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.session.getMetadata.mockReturnValue({ lifecycleState: 'running', hostPid: process.pid });
        mocks.requestSleep
            .mockResolvedValueOnce({ status: 'rejected', reason: 'not ready' })
            .mockResolvedValueOnce({ status: 'rejected', reason: 'still not ready' })
            .mockResolvedValueOnce({ status: 'accepted' });

        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Manual follow-up', 11, { sentFrom: 'web', appendSystemPrompt: '# Options' });
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledOnce());
        const initialIdleSince = (mocks.session.getMetadata() as { sleep?: { idleSince?: number } } | null)?.sleep?.idleSince;
        expect(initialIdleSince).toBeDefined();

        // At 30m: first rejection -> keeps idleSince and block='handoff-declined'
        await vi.advanceTimersByTimeAsync(30 * 60_000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect((mocks.session.getMetadata() as { sleep?: { block?: string; idleSince?: number } } | null)?.sleep).toMatchObject({
            block: 'handoff-declined',
            idleSince: initialIdleSince,
        }));

        // At +5s (old bug wiped block & restarted 30m!): MUST keep block='handoff-declined' and NOT spam daemon!
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.requestSleep).toHaveBeenCalledTimes(1);
        expect((mocks.session.getMetadata() as { sleep?: { block?: string; idleSince?: number } } | null)?.sleep).toMatchObject({
            block: 'handoff-declined',
            idleSince: initialIdleSince,
        });

        // At +15s from first failure: retries promptly (not 30m!), second rejection -> backs off to 30s
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect((mocks.session.getMetadata() as { sleep?: { block?: string; idleSince?: number } } | null)?.sleep).toMatchObject({
            block: 'handoff-declined',
            idleSince: initialIdleSince,
        }));

        // During 30s backoff: no retry yet; at +30s: recovers and sleeps immediately!
        await vi.advanceTimersByTimeAsync(29_000);
        expect(mocks.requestSleep).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1_000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledTimes(3));
        await run;
    });

    it.skipIf(process.platform !== 'linux')('resets Codex idle baseline to a full 30 minutes when real user input arrives during backoff', async () => {
        const workspace = '3'.repeat(64);
        vi.stubEnv('HAPPY_TASK_ID', workspace);
        vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', '1');
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', undefined);
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.session.getMetadata.mockReturnValue({ lifecycleState: 'running', hostPid: process.pid });
        mocks.requestSleep
            .mockResolvedValueOnce({ status: 'rejected', reason: 'not ready' })
            .mockResolvedValueOnce({ status: 'accepted' });

        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('First turn', 11, { sentFrom: 'web', appendSystemPrompt: '# Options' });
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(1));

        await vi.advanceTimersByTimeAsync(30 * 60_000);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect((mocks.session.getMetadata() as { sleep?: { block?: string } } | null)?.sleep?.block).toBe('handoff-declined'));

        // New real user activity arrives during backoff -> MUST reset to a brand new 30-minute countdown!
        sendUserMessage('Second turn', 12, { sentFrom: 'web', appendSystemPrompt: '# Options' });
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(2));

        await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
        expect(mocks.requestSleep).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledTimes(2));
        expect(mocks.requestSleep).toHaveBeenLastCalledWith(expect.objectContaining({ afterSeq: 12 }));
        await run;
    });

    it.skipIf(process.platform !== 'linux')('starts idle countdown from end time and sleeps after a failed turn in a managed Codex task', async () => {
        const workspace = '2'.repeat(64);
        vi.stubEnv('HAPPY_TASK_ID', workspace);
        vi.stubEnv('HAPPY_CODEX_TASK_SLEEP', '1');
        vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', '1000');
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        mocks.session.getMetadata.mockReturnValue({ lifecycleState: 'running', hostPid: process.pid });
        mocks.sendTurn.mockImplementationOnce(async () => {
            mocks.eventHandler!({ type: 'task_started', turn_id: 'failed-1' });
            mocks.eventHandler!({ type: 'task_complete', status: 'failed', error: { message: 'boom' } });
            return { aborted: false };
        });
        mocks.requestSleep.mockResolvedValue({ status: 'accepted' });

        const run = runCodex({ credentials, startedBy: 'daemon' });
        await vi.waitFor(() => expect(mocks.eventHandler).not.toBeNull());
        sendUserMessage('Failing manual prompt', 11, { sentFrom: 'web', appendSystemPrompt: '# Options' });
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'failed' })));
        const sleepMeta = (mocks.session.getMetadata() as { sleep?: { block?: string; idleSince?: number; dueAt?: number } } | null)?.sleep;
        expect(sleepMeta?.block).toBeUndefined();
        expect(sleepMeta?.idleSince).toBeDefined();
        expect(sleepMeta?.dueAt).toBe(sleepMeta!.idleSince! + 1000);

        await vi.advanceTimersByTimeAsync(999);
        expect(mocks.requestSleep).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(mocks.requestSleep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            trigger: 'idle', afterSeq: 11,
        })));
        await run;
    });
});
