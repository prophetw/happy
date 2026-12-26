import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { ApiSessionClient } from '@/api/apiSession';
import type { Metadata, Session } from '@/api/types';
import { createTaskIdleSleep } from './taskIdleSleep';
import { notifyDaemonSessionStarted, requestCodexSessionSleep } from './controlClient';
import { releaseOwnProcessTree, snapshotOwnedDescendants, taskBackendIdle } from '@/codex/taskSleepProcesses';
import { resolveIdleSleepMs } from './sessionSleepPolicy';
import { deriveWin32BootID, setWin32ProcessProviderForTests, type Win32ProcessRecord } from 'happy-agent/automation';

vi.mock('./controlClient', () => ({
    notifyDaemonSessionStarted: vi.fn(),
    requestCodexSessionSleep: vi.fn(),
}));

function fixture(wakeAfterSeq?: number, empty = false) {
    let metadata = { flavor: 'claude', claudeSessionId: 'original', lifecycleState: 'running', hostPid: process.pid } as Metadata;
    const client = {
        getMetadata: () => metadata,
        getAgentState: vi.fn(() => ({})),
        hasConfirmedOutbox: vi.fn(() => true),
        hasPendingAttachments: vi.fn(() => false),
        confirmSleepCheckpoint: vi.fn(async () => true),
        pauseMessageReception: vi.fn(),
        resumeMessageReception: vi.fn(),
        activateWakePresence: vi.fn(),
        updateMetadata: vi.fn(async (update: (metadata: Metadata) => Metadata) => { metadata = update(metadata); }),
    };
    const sleep = createTaskIdleSleep(client as unknown as ApiSessionClient, {
        id: 'session', seq: 12, encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
        metadataVersion: 1, agentStateVersion: 0,
    } as Session, wakeAfterSeq);
    if (!empty) {
        sleep.received(12);
        sleep.completed(12, 'original');
    }
    return { client, sleep, attempt: () => sleep.trySleep(() => true, async () => true) };
}

describe('task idle handoff', () => {
    let now: number;
    beforeEach(() => {
        vi.resetAllMocks();
        vi.stubEnv('HAPPY_TASK_IDLE_SLEEP_MS', undefined);
        now = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it('never sets a deadline for empty sessions and refuses a hold on work, approvals, unconfirmed output, input or disabled policy', async () => {
        vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
        const {client,sleep,attempt} = fixture(undefined,true);
        const probe = () => sleep.requestManualSleep(undefined,{unused:'probe'});
        now = 60 * 60_000;
        expect(await attempt()).toBe(false);
        expect((await sleep.requestManualSleep()).block).toBe('awaiting-completed-turn');
        expect((await probe()).unused).toBe(true);
        expect((await sleep.requestManualSleep(()=>'native-work',{unused:'hold'})).unused).toBe(false);
        client.getAgentState.mockReturnValueOnce({requests:{approval:{}}});
        expect((await probe()).unused).toBe(false);
        client.hasPendingAttachments.mockReturnValueOnce(true);
        expect((await probe()).unused).toBe(false);
        client.hasConfirmedOutbox.mockReturnValueOnce(false);
        expect((await probe()).unused).toBe(false);
        vi.stubEnv('HAPPY_IDLE_SLEEP_MS','0');
        expect((await probe()).unused).toBe(false);
        vi.stubEnv('HAPPY_IDLE_SLEEP_MS','1000');
        expect(client.pauseMessageReception).not.toHaveBeenCalled();
        expect((await sleep.requestManualSleep(undefined,{unused:'hold'})).unused).toBe(true);
        expect(client.pauseMessageReception).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(15000);
        expect(client.resumeMessageReception).toHaveBeenCalledOnce();
        sleep.received(1);
        expect((await probe()).unused).toBe(false);
        sleep.completed(1,'real-turn');
        expect((await probe()).unused).toBe(false);
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();
    });

    it('starts the production deadline immediately at turn end and waits for outbox receipts without resetting dueAt', async () => {
        const { attempt, client, sleep } = fixture();
        client.hasConfirmedOutbox.mockReturnValue(false);
        expect(await attempt()).toBe(false);
        now += 30 * 60_000 - 1;
        expect(await attempt()).toBe(false);
        now += 1;
        // At deadline, outbox still unconfirmed: does NOT sleep yet, but keeps original deadline.
        expect(await attempt()).toBe(false);
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();
        expect(() => sleep.waitSignal(new AbortController().signal)).not.toThrow();
        // Once outbox confirms, sleeps immediately without waiting another 30 minutes!
        client.hasConfirmedOutbox.mockReturnValue(true);
        vi.mocked(requestCodexSessionSleep).mockResolvedValue({ status: 'accepted' });
        expect(await attempt()).toBe(true);
        expect(requestCodexSessionSleep).toHaveBeenCalledWith(expect.objectContaining({ afterSeq: 12, threadId: 'original' }));
        expect(client.resumeMessageReception).not.toHaveBeenCalled();
    });

    it('waits for background usage receipts without restarting an already confirmed idle interval', async () => {
        const { attempt, client } = fixture();
        vi.mocked(requestCodexSessionSleep).mockResolvedValue({ status: 'accepted' });
        expect(await attempt()).toBe(false);
        now += 29 * 60_000;
        client.hasConfirmedOutbox.mockReturnValue(false);
        expect(await attempt()).toBe(false);
        now += 60_000;
        expect(await attempt()).toBe(false);
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();
        client.hasConfirmedOutbox.mockReturnValue(true);
        expect(await attempt()).toBe(true);
    });

    it('keeps a task running when the second checkpoint sees later input', async () => {
        const { attempt, client } = fixture();
        expect(await attempt()).toBe(false);
        now += 30 * 60_000;
        client.confirmSleepCheckpoint.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        expect(await attempt()).toBe(false);
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();
        expect(client.getMetadata().lifecycleState).toBe('running');
        expect(client.resumeMessageReception).toHaveBeenCalledOnce();
    });

    it('keeps the current owner if Relay loses the metadata rollback acknowledgment', async () => {
        const { attempt, client, sleep } = fixture();
        await attempt();
        now += 30 * 60_000;
        client.updateMetadata.mockImplementationOnce(async update => { update(client.getMetadata()); })
            .mockRejectedValueOnce(new Error('connection lost'));
        expect(await attempt()).toBe(false);
        expect(sleep.closing).toBe(false);
        expect(client.resumeMessageReception).toHaveBeenCalledOnce();
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();
    });

    it('leaves reception fenced after the daemon reply is lost', async () => {
        const { attempt, client, sleep } = fixture();
        await attempt();
        now += 30 * 60_000;
        vi.mocked(requestCodexSessionSleep).mockRejectedValue(new Error('connection lost'));
        expect(await attempt()).toBe(true);
        expect(sleep.closing).toBe(true);
        expect(client.getMetadata().lifecycleState).toBe('sleeping');
        expect(client.resumeMessageReception).not.toHaveBeenCalled();
    });

    it('holds reception until daemon and Relay acknowledge the original wake', async () => {
        const { client, sleep } = fixture(12);
        vi.mocked(notifyDaemonSessionStarted).mockResolvedValue({ status: 'ok', wakeAfterSeq: 12 });
        await expect(sleep.wake('different')).rejects.toThrow();
        expect(client.resumeMessageReception).not.toHaveBeenCalled();
        await sleep.wake('original');
        expect(client.activateWakePresence).toHaveBeenCalledWith(12);
        expect(client.resumeMessageReception).toHaveBeenCalledOnce();
        expect(sleep.wakeConfirmed).toBe(false);
        sleep.received(18);
        sleep.completed(18, 'original');
        vi.mocked(notifyDaemonSessionStarted).mockResolvedValue({ status: 'ok' });
        await sleep.trySleep(() => true, async () => true);
        expect(sleep.wakeConfirmed).toBe(true);
    });

    it('preserves the idle deadline across transient retry results without resetting to 30 minutes', async () => {
        const { client, sleep } = fixture();
        await sleep.trySleep(() => true, async () => true);
        now += 30 * 60_000;
        vi.mocked(requestCodexSessionSleep).mockResolvedValue({ status: 'accepted' });

        // Transient process-read retry must NOT clear idleSince.
        expect(await sleep.trySleep(() => true, async () => 'retry')).toBe(false);
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();
        now += 5_000;
        expect(await sleep.trySleep(() => true, async () => true)).toBe(true);
        expect(requestCodexSessionSleep).toHaveBeenCalledOnce();
        expect(client.resumeMessageReception).not.toHaveBeenCalled();
    });

    it('resets the idle deadline when nativeReady reports active work', async () => {
        const { sleep } = fixture();
        await sleep.trySleep(() => true, async () => true);
        now += 30 * 60_000;
        vi.mocked(requestCodexSessionSleep).mockResolvedValue({ status: 'accepted' });

        expect(await sleep.trySleep(() => true, async () => 'native-work')).toBe(false);
        now += 5_000;
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();
        now += 30 * 60_000;
        expect(await sleep.trySleep(() => true, async () => true)).toBe(true);
    });

    it('clears stale pending-input to awaiting-completed-turn when a turn settles without a checkpoint or resets', async () => {
        let metadata = { flavor: 'claude', claudeSessionId: 'original', lifecycleState: 'running', hostPid: process.pid } as Metadata;
        const client = {
            getMetadata: () => metadata,
            getAgentState: vi.fn(() => ({})),
            hasConfirmedOutbox: vi.fn(() => true),
            hasPendingAttachments: vi.fn(() => false),
            confirmSleepCheckpoint: vi.fn(async () => true),
            pauseMessageReception: vi.fn(),
            resumeMessageReception: vi.fn(),
            activateWakePresence: vi.fn(),
            updateMetadata: vi.fn(async (update: (metadata: Metadata) => Metadata) => { metadata = update(metadata); }),
        };
        const policy = { applicable: true, reason: 'managed-task' as const, idleMs: 30 * 60_000, block: 'awaiting-completed-turn' as const };
        const sleep = createTaskIdleSleep(client as unknown as ApiSessionClient, {
            id: 'session', seq: 12, encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
            metadataVersion: 1, agentStateVersion: 0,
        } as Session, undefined, { policy, ordinary: false });

        sleep.received(15);
        expect(metadata.sleep?.block).toBe('pending-input');
        sleep.settledWithoutCheckpoint(15);
        expect(metadata.sleep?.block).toBe('awaiting-completed-turn');
        now += 60 * 60_000;
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();

        sleep.received(16);
        sleep.completed(16, 'original');
        await sleep.trySleep(() => true, async () => true);
        expect(metadata.sleep?.block).toBeUndefined();
        sleep.resetToAwaitingTurn();
        expect(metadata.sleep?.block).toBe('awaiting-completed-turn');
        now += 60 * 60_000;
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
    });

    it('preserves idleSince and visible block with bounded short-cycle backoff on handoff-declined, background-process, native-session-unavailable, and relay-checkpoint, sleeping promptly once cleared', async () => {
        let wall = 1797229625620;
        vi.spyOn(Date, 'now').mockImplementation(() => wall);
        const advance = (ms: number) => { now += ms; wall += ms; };

        let metadata = { flavor: 'agy', agyConversationId: 'conv-1', lifecycleState: 'running', hostPid: process.pid } as Metadata;
        const client = {
            getMetadata: () => metadata,
            getAgentState: vi.fn(() => ({})),
            hasConfirmedOutbox: vi.fn(() => true),
            hasPendingAttachments: vi.fn(() => false),
            confirmSleepCheckpoint: vi.fn(async () => true),
            pauseMessageReception: vi.fn(),
            resumeMessageReception: vi.fn(),
            activateWakePresence: vi.fn(),
            updateMetadata: vi.fn(async (update: (m: Metadata) => Metadata) => { metadata = update(metadata); }),
        };
        const policy = { applicable: true, reason: 'managed-task' as const, idleMs: 30 * 60_000, block: 'awaiting-completed-turn' as const };
        const sleep = createTaskIdleSleep(client as unknown as ApiSessionClient, {
            id: 'cmxmnibak0w08jy1ywtjcqwol', seq: 390, encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
            metadataVersion: 1, agentStateVersion: 0,
        } as Session, undefined, { policy, ordinary: false });

        sleep.received(385);
        sleep.completed(385, 'conv-1');
        const initialIdleSince = wall;
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(metadata.sleep).toMatchObject({ idleSince: initialIdleSince, dueAt: initialIdleSince + 30 * 60_000, block: undefined });

        // 1. At 30m: daemon rejects handoff -> MUST keep original idleSince and keep block='handoff-declined' visible after 5s!
        vi.mocked(requestCodexSessionSleep).mockResolvedValue({ status: 'rejected', reason: 'declined' });
        advance(30 * 60_000);
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(metadata.sleep?.block).toBe('handoff-declined');
        expect(metadata.sleep?.idleSince).toBe(initialIdleSince);
        expect(requestCodexSessionSleep).toHaveBeenCalledTimes(1);

        // 5s later (the old bug wiped block and restarted 30m!): MUST NOT wipe block, MUST NOT call daemon yet!
        advance(5_000);
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(metadata.sleep?.block).toBe('handoff-declined');
        expect(metadata.sleep?.idleSince).toBe(initialIdleSince);
        expect(requestCodexSessionSleep).toHaveBeenCalledTimes(1);

        // At +15s from first failure: retries promptly (not 30m!), fails again -> backs off to 30s
        advance(10_000);
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(requestCodexSessionSleep).toHaveBeenCalledTimes(2);
        expect(metadata.sleep?.block).toBe('handoff-declined');
        expect(metadata.sleep?.idleSince).toBe(initialIdleSince);

        // During 30s backoff: no spam!
        advance(29_000);
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(requestCodexSessionSleep).toHaveBeenCalledTimes(2);

        // At +30s: background-process detected -> block switches to background-process, idleSince still preserved, backs off to 60s
        advance(1_000);
        expect(await sleep.trySleep(() => true, async () => 'background-process')).toBe(false);
        expect(metadata.sleep?.block).toBe('background-process');
        expect(metadata.sleep?.idleSince).toBe(initialIdleSince);
        expect(requestCodexSessionSleep).toHaveBeenCalledTimes(2);

        // At +60s: relay-checkpoint fails -> block switches to relay-checkpoint, backs off to 120s
        advance(60_000);
        client.confirmSleepCheckpoint.mockResolvedValueOnce(false);
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(metadata.sleep?.block).toBe('relay-checkpoint');
        expect(metadata.sleep?.idleSince).toBe(initialIdleSince);

        // At +120s: native-session-unavailable -> backs off to 300s cap
        advance(120_000);
        expect(await sleep.trySleep(() => true, async () => false)).toBe(false);
        expect(metadata.sleep?.block).toBe('native-session-unavailable');
        expect(metadata.sleep?.idleSince).toBe(initialIdleSince);

        // Bounded at 300s (5m): across 4m59s no probe runs; at 5m once cleared it sleeps immediately without another 30m wait!
        const probeFn = vi.fn(async () => true);
        advance(299_000);
        expect(await sleep.trySleep(() => true, probeFn)).toBe(false);
        expect(probeFn).not.toHaveBeenCalled();

        vi.mocked(requestCodexSessionSleep).mockResolvedValue({ status: 'accepted' });
        advance(1_000);
        expect(await sleep.trySleep(() => true, probeFn)).toBe(true);
        expect(probeFn).toHaveBeenCalledTimes(1);
        expect(sleep.closing).toBe(true);
    });

    it('resets idle baseline to a full 30 minutes when real activity (native-work, pending-approval, or new input) occurs during backoff', async () => {
        let wall = 1797229625620;
        vi.spyOn(Date, 'now').mockImplementation(() => wall);
        const advance = (ms: number) => { now += ms; wall += ms; };

        let metadata = { flavor: 'agy', agyConversationId: 'conv-1', lifecycleState: 'running', hostPid: process.pid } as Metadata;
        let requests: Record<string, unknown> = {};
        const client = {
            getMetadata: () => metadata,
            getAgentState: vi.fn(() => ({ requests })),
            hasConfirmedOutbox: vi.fn(() => true),
            hasPendingAttachments: vi.fn(() => false),
            confirmSleepCheckpoint: vi.fn(async () => true),
            pauseMessageReception: vi.fn(),
            resumeMessageReception: vi.fn(),
            activateWakePresence: vi.fn(),
            updateMetadata: vi.fn(async (update: (m: Metadata) => Metadata) => { metadata = update(metadata); }),
        };
        const policy = { applicable: true, reason: 'managed-task' as const, idleMs: 30 * 60_000, block: 'awaiting-completed-turn' as const };
        const sleep = createTaskIdleSleep(client as unknown as ApiSessionClient, {
            id: 'session-reset', seq: 20, encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
            metadataVersion: 1, agentStateVersion: 0,
        } as Session, undefined, { policy, ordinary: false });

        sleep.received(20);
        sleep.completed(20, 'conv-1');
        await sleep.trySleep(() => true, async () => true);
        advance(30 * 60_000);
        expect(await sleep.trySleep(() => true, async () => 'background-process')).toBe(false);
        expect(metadata.sleep?.block).toBe('background-process');

        // Real activity: pending approval appears during backoff -> MUST reset idleSince!
        requests = { 'perm-1': { tool: 'bash' } };
        advance(5_000);
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(metadata.sleep?.block).toBe('pending-approval');
        expect(metadata.sleep?.idleSince).toBeUndefined();

        // Approval clears -> MUST wait a brand new full 30 minutes (NOT sleep immediately)!
        requests = {};
        vi.mocked(requestCodexSessionSleep).mockResolvedValue({ status: 'accepted' });
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(metadata.sleep?.idleSince).toBe(wall);
        advance(30 * 60_000 - 1);
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();
        advance(1);
        expect(await sleep.trySleep(() => true, async () => true)).toBe(true);
    });

    it('backs off persistently failing process-read retries up to 5 minutes and works identically with Windows native lingering child probes', async () => {
        let wall = 1797229625620;
        vi.spyOn(Date, 'now').mockImplementation(() => wall);
        const advance = (ms: number) => { now += ms; wall += ms; };

        const workspace = 'a'.repeat(64);
        const bootMs = 1765000000000;
        const bootID = deriveWin32BootID(bootMs);
        const ownerSid = 'S-1-5-21-111111111-222222222-333333333-1001';
        const runnerPid = process.pid;
        const backendPid = runnerPid + 50;
        const childPid = runnerPid + 51;
        const baseProcs: Win32ProcessRecord[] = [
            { pid: runnerPid, parentPid: 1, creationTicks: '1000', bootID, ownerSid, logonSessionId: 1, executablePath: 'C:\\Happy\\node.exe', commandLine: 'node.exe happy.mjs agy' },
            { pid: backendPid, parentPid: runnerPid, creationTicks: '1010', bootID, ownerSid, logonSessionId: 1, executablePath: 'C:\\Happy\\agy.exe', commandLine: 'agy.exe --output-format stream-json' },
        ];
        const busyProcs: Win32ProcessRecord[] = [
            ...baseProcs,
            { pid: childPid, parentPid: backendPid, creationTicks: '1020', bootID, ownerSid, logonSessionId: 1, executablePath: 'C:\\Java\\java.exe', commandLine: 'java.exe GradleDaemon' },
        ];
        let winProcs = busyProcs;
        const makeSnap = () => ({ bootID, bootTimeMs: bootMs, currentOwnerSid: ownerSid, processes: new Map(winProcs.map(p => [p.pid, p])) });
        setWin32ProcessProviderForTests({
            querySnapshotSync: makeSnap,
            querySnapshotAsync: async () => makeSnap(),
        });

        try {
            let metadata = { flavor: 'agy', agyConversationId: 'conv-win', lifecycleState: 'running', hostPid: runnerPid } as Metadata;
            const client = {
                getMetadata: () => metadata,
                getAgentState: vi.fn(() => ({})),
                hasConfirmedOutbox: vi.fn(() => true),
                hasPendingAttachments: vi.fn(() => false),
                confirmSleepCheckpoint: vi.fn(async () => true),
                pauseMessageReception: vi.fn(),
                resumeMessageReception: vi.fn(),
                activateWakePresence: vi.fn(),
                updateMetadata: vi.fn(async (update: (m: Metadata) => Metadata) => { metadata = update(metadata); }),
            };
            const policy = { applicable: true, reason: 'managed-task' as const, idleMs: 30 * 60_000, block: 'awaiting-completed-turn' as const };
            const sleep = createTaskIdleSleep(client as unknown as ApiSessionClient, {
                id: 'win-session', seq: 10, encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
                metadataVersion: 1, agentStateVersion: 0,
            } as Session, undefined, { policy, ordinary: false });

            sleep.received(10);
            sleep.completed(10, 'conv-win');
            const initialIdleSince = wall;
            await sleep.trySleep(() => true, async () => true);

            const probeWin = async () => {
                const res = await taskBackendIdle(workspace, backendPid);
                return res.idle ? true : res.reason === 'process-read' ? 'retry' : 'background-process';
            };

            // 1. At 30m: lingering Windows helper child no longer blocks idle sleep (owned tree is released on sleep exit)
            //    while transient process-read failures still back off without resetting idleSince.
            advance(30 * 60_000);
            expect(await sleep.trySleep(() => true, async () => 'retry')).toBe(false);
            expect(metadata.sleep).toMatchObject({ block: 'process-check-unavailable', idleSince: initialIdleSince });

            // 2. Persistent process-read retries back off (5s -> 15s) without hammering
            advance(5_000);
            expect(await sleep.trySleep(() => true, async () => 'retry')).toBe(false);
            expect(metadata.sleep).toMatchObject({ block: 'process-check-unavailable', idleSince: initialIdleSince });
            advance(14_000); // second failure used 15s backoff from retryCount=1
            expect(await sleep.trySleep(() => true, probeWin)).toBe(false);
            expect(metadata.sleep?.block).toBe('process-check-unavailable');

            // 3. Once process-read recovers, sleeps promptly even if helper child exists (cleanup releases owned tree)!
            vi.mocked(requestCodexSessionSleep).mockResolvedValue({ status: 'accepted' });
            advance(1_000);
            expect(await sleep.trySleep(() => true, probeWin)).toBe(true);
            expect(sleep.closing).toBe(true);
        } finally {
            setWin32ProcessProviderForTests(null);
        }
    });

    it('manual sleep bypasses idle timeout and auto-sleep backoff, returning real receipt on success and failure', async () => {
        const { client, sleep } = fixture();
        // Start idle timer (at now=0), auto-sleep fails with process-check-unavailable
        await sleep.trySleep(() => true, async () => true);
        now += 30 * 60_000;
        expect(await sleep.trySleep(() => true, async () => 'retry')).toBe(false);
        // Backoff is active (5s), auto-sleep would skip at now+1s
        now += 1_000;
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);

        // Manual sleep bypasses backoff immediately; if daemon rejects, keeps running and reports failure
        vi.mocked(requestCodexSessionSleep).mockResolvedValueOnce({ status: 'rejected', reason: 'busy' });
        const waitSig = sleep.waitSignal(new AbortController().signal);
        expect(waitSig.aborted).toBe(false);
        const failPromise = sleep.requestManualSleep();
        expect(waitSig.aborted).toBe(true);
        expect(await sleep.trySleep(() => true, async () => true)).toBe(false);
        const failReceipt = await failPromise;
        expect(failReceipt.success).toBe(false);
        expect(failReceipt.block).toBe('handoff-declined');
        expect(sleep.closing).toBe(false);
        expect(client.getMetadata().lifecycleState).toBe('running');

        // Retrying manual sleep succeeds and returns real sleeping receipt
        vi.mocked(requestCodexSessionSleep).mockResolvedValueOnce({ status: 'accepted' });
        const okPromise = sleep.requestManualSleep();
        // Concurrent request coalesces onto the same in-flight promise
        expect(sleep.requestManualSleep()).toBe(okPromise);
        expect(await sleep.trySleep(() => true, async () => true)).toBe(true);
        const okReceipt = await okPromise;
        expect(okReceipt).toMatchObject({ success: true, status: 'sleeping', afterSeq: 12, pid: process.pid });
        expect(sleep.closing).toBe(true);
    });

    it('manual sleep refuses immediately when session is busy or new input arrives without interrupting work', async () => {
        const { client, sleep } = fixture();
        // Running work refuses immediately
        const busyReceipt = await sleep.requestManualSleep(() => 'native-work');
        expect(busyReceipt).toMatchObject({ success: false, block: 'native-work' });
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();

        // Pending approval refuses immediately
        client.getAgentState.mockReturnValueOnce({ requests: { req1: {} } });
        const approvalReceipt = await sleep.requestManualSleep();
        expect(approvalReceipt).toMatchObject({ success: false, block: 'pending-approval' });

        // New input arriving cancels pending manual sleep cleanly
        const pendingPromise = sleep.requestManualSleep();
        sleep.received(13);
        const interruptedReceipt = await pendingPromise;
        expect(interruptedReceipt).toMatchObject({ success: false, block: 'pending-input' });
        expect(sleep.closing).toBe(false);
    });

    it('explicit wake without pending input clears wake confirmation and preserves completed checkpoint for re-sleep', async () => {
        vi.stubEnv('HAPPY_WAKE_EXPLICIT', '1');
        const { client, sleep } = fixture(12);
        vi.mocked(notifyDaemonSessionStarted)
            .mockResolvedValueOnce({ status: 'ok', wakeAfterSeq: 12 })
            .mockResolvedValueOnce({ status: 'ok' });
        await sleep.wake('original');
        expect(sleep.wakeConfirmed).toBe(true);
        expect(client.activateWakePresence).toHaveBeenCalledWith(12);
        expect(client.resumeMessageReception).toHaveBeenCalledOnce();

        // Immediately re-sleeping manually without a new turn succeeds on checkpoint 12
        vi.mocked(requestCodexSessionSleep).mockResolvedValueOnce({ status: 'accepted' });
        const manualPromise = sleep.requestManualSleep();
        expect(await sleep.trySleep(() => true, async () => true)).toBe(true);
        expect(await manualPromise).toMatchObject({ success: true, status: 'sleeping', afterSeq: 12 });
    });

    it('reads persisted idleSleepMinutes from settings.json (5m, 30m, 0=disabled) across restarts', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-idle-setting-'));
        try {
            vi.stubEnv('HAPPY_HOME_DIR', home);
            vi.stubEnv('HAPPY_IDLE_SLEEP_MS', undefined);
            vi.stubEnv('HAPPY_TASK_IDLE_SLEEP_MS', undefined);
            vi.stubEnv('HAPPY_CODEX_IDLE_SLEEP_MS', undefined);

            writeFileSync(join(home, 'settings.json'), JSON.stringify({ idleSleepMinutes: 5 }));
            expect(resolveIdleSleepMs()).toBe(5 * 60_000);
            const { attempt, sleep } = fixture();
            try {
                expect(sleep.idleMs).toBe(5 * 60_000);
                now += 5 * 60_000 - 1;
                expect(await attempt()).toBe(false);
                now += 1;
                vi.mocked(requestCodexSessionSleep).mockResolvedValueOnce({ status: 'accepted' });
                expect(await attempt()).toBe(true);
            } finally {
                sleep.dispose();
            }

            // Updating settings.json to 0 disables automatic sleep on restart
            writeFileSync(join(home, 'settings.json'), JSON.stringify({ idleSleepMinutes: 0 }));
            expect(resolveIdleSleepMs()).toBe(0);
            const disabled = fixture();
            try {
                expect(disabled.sleep.idleMs).toBe(0);
                now += 60 * 60_000;
                expect(await disabled.attempt()).toBe(false);
            } finally {
                disabled.sleep.dispose();
            }
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it.skipIf(process.platform !== 'linux')('releaseOwnProcessTree terminates owned helper children while preserving independent detached processes', async () => {
        // Spawn a real owned helper child and an independent detached sibling
        const scope = { generation: 'test-helper-' + process.pid };
        const ownedChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
            stdio: 'ignore', env: { HAPPY_SESSION_SLEEP_GENERATION: scope.generation },
        });
        const independent = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true });
        independent.unref();
        const isAlive = (pid: number) => {
            try { process.kill(pid, 0); return true; } catch { return false; }
        };
        try {
            expect(ownedChild.pid).toBeDefined();
            expect(independent.pid).toBeDefined();
            const ownedSnap = (await snapshotOwnedDescendants(process.pid)).filter(p => p.pid === ownedChild.pid);
            expect(ownedSnap.map(p => p.pid)).toEqual([ownedChild.pid]);

            // releaseOwnProcessTree kills only our snapshot (ownedChild), NOT independent
            await releaseOwnProcessTree(ownedSnap, process.pid, 200, scope);
            expect(isAlive(ownedChild.pid!)).toBe(false);
            expect(isAlive(independent.pid!)).toBe(true);
        } finally {
            try { ownedChild.kill('SIGKILL'); } catch {}
            try { independent.kill('SIGKILL'); } catch {}
        }
    });
});
