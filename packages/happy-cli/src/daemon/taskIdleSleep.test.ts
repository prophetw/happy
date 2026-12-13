import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import type { Metadata, Session } from '@/api/types';
import { createTaskIdleSleep } from './taskIdleSleep';
import { notifyDaemonSessionStarted, requestCodexSessionSleep } from './controlClient';

vi.mock('./controlClient', () => ({
    notifyDaemonSessionStarted: vi.fn(),
    requestCodexSessionSleep: vi.fn(),
}));

function fixture(wakeAfterSeq?: number) {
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
    sleep.received(12);
    sleep.completed(12, 'original');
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
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it('starts the production deadline after durable output is confirmed', async () => {
        const { attempt, client, sleep } = fixture();
        client.hasConfirmedOutbox.mockReturnValue(false);
        expect(await attempt()).toBe(false);
        now += 31 * 60_000;
        client.hasConfirmedOutbox.mockReturnValue(true);
        expect(await attempt()).toBe(false);
        now += 30 * 60_000 - 1;
        expect(await attempt()).toBe(false);
        now += 0.5;
        expect(() => sleep.waitSignal(new AbortController().signal)).not.toThrow();
        now -= 0.5;
        expect(requestCodexSessionSleep).not.toHaveBeenCalled();
        vi.mocked(requestCodexSessionSleep).mockResolvedValue({ status: 'accepted' });
        now++;
        expect(await attempt()).toBe(true);
        expect(requestCodexSessionSleep).toHaveBeenCalledWith(expect.objectContaining({ afterSeq: 12, threadId: 'original' }));
        expect(client.resumeMessageReception).not.toHaveBeenCalled();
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

        expect(await sleep.trySleep(() => true, async () => false)).toBe(false);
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
});
