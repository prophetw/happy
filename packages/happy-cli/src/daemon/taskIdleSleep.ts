import type { ApiSessionClient } from '@/api/apiSession';
import type { Metadata, Session as ApiSession } from '@/api/types';
import { encodeBase64 } from '@/api/encryption';
import { logger } from '@/ui/logger';
import { nativeSleepSessionId } from './codexSleep';
import { notifyDaemonSessionStarted, requestCodexSessionSleep } from './controlClient';
import { idleSleepDelay, ordinarySleepGeneration, previousSleepSummary, sessionSleepPolicy } from './sessionSleepPolicy';
import type { SessionSleep, SessionSleepBlock } from '@slopus/happy-wire';
import { isWin32HostOrTest } from 'happy-agent/automation';
import type { CodexSessionSleepRequest } from './types';

const recheckDelay = 5_000;

export function taskIdleSleepWorkspace(startedBy: string | undefined): string | undefined {
    const task = process.env.HAPPY_TASK_ID;
    if (startedBy === 'daemon' && (process.platform === 'linux' || isWin32HostOrTest()) && process.env.HAPPY_TASK_IDLE_SLEEP === '1'
        && !process.env.HAPPY_TASK_RESTRICTION && task && /^[a-f0-9]{64}$/.test(task)) return task;
    return undefined;
}

export function backendIdleSleep(metadata: Metadata, allowOrdinary: boolean, nativeSupported = true) {
    const workspace = taskIdleSleepWorkspace(metadata.startedBy);
    const generation = allowOrdinary ? ordinarySleepGeneration() : undefined;
    const policy = sessionSleepPolicy(metadata, { managed: Boolean(workspace), nativeSupported });
    if (policy.applicable && !workspace && !generation) {
        return { policy: { applicable: false, reason: 'managed-policy' } as const };
    }
    const scope = policy.applicable ? workspace ?? (generation && { generation }) : undefined;
    return { policy, scope };
}

export function taskWakeAfterSeq(enabled: unknown, reconnectId: string | undefined, nativeId: string | undefined) {
    const raw = process.env.HAPPY_TASK_WAKE_AFTER_SEQ;
    if (raw === undefined) return undefined;
    const seq = Number(raw);
    if (!enabled || !reconnectId || !nativeId || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(seq)) {
        throw new Error('Invalid task wake checkpoint');
    }
    return seq;
}

/** The idle queue owns this handoff. Once the daemon may have accepted it,
 * only the next fenced owner may consume input beyond the saved sequence. */
export function createTaskIdleSleep(
    session: ApiSessionClient, response: ApiSession, wakeAfterSeq: number | undefined,
    settings?: { policy: SessionSleep; ordinary: boolean; resume?: () => CodexSessionSleepRequest['resume'] },
) {
    const delay = settings?.policy.idleMs ?? idleSleepDelay(process.env.HAPPY_TASK_IDLE_SLEEP_MS);
    const previous = wakeAfterSeq === undefined ? undefined : previousSleepSummary();
    const encryption = {
        encryptionKey: encodeBase64(response.encryptionKey),
        encryptionVariant: response.encryptionVariant,
        seq: response.seq,
        metadataVersion: response.metadataVersion,
        agentStateVersion: response.agentStateVersion,
    };
    let lastInput = 0;
    let checkpoint: { seq: number; nativeId: string; idleSince?: number } | undefined;
    let wakeConfirmed = wakeAfterSeq === undefined;
    let closing = false;
    let probe: Pick<SessionSleep, 'probedAt' | 'block' | 'idleSince' | 'dueAt'> = { block: 'awaiting-completed-turn' };
    const publish = (next: typeof probe) => {
        if (!settings || Object.keys({ ...probe, ...next }).every(key => probe[key as keyof typeof probe] === next[key as keyof typeof probe])) return;
        probe = next;
        void session.updateMetadata(current => current.hostPid === process.pid && current.lifecycleState === 'running'
            ? { ...current, sleep: { ...settings.policy, ...current.sleep, ...next } } : current, true)
            .catch(error => logger.debug('[Session sleep] Could not publish idle state:', error));
    };
    const stopped = (block: SessionSleepBlock, probedAt = probe.probedAt) =>
        publish({ idleSince: undefined, dueAt: undefined, probedAt, block });

    return {
        get closing() { return closing; },
        get wakeConfirmed() { return wakeConfirmed; },
        received(seq: number | undefined) {
            if (seq !== undefined) lastInput = Math.max(lastInput, seq);
            checkpoint = undefined;
            stopped('pending-input');
        },
        completed(seq: number | undefined, nativeId: string | null | undefined) {
            if (seq && seq === lastInput && nativeId && checkpoint?.seq !== seq) checkpoint = { seq, nativeId };
        },
        settledWithoutCheckpoint(seq: number | undefined) {
            if ((seq === undefined || seq === lastInput) && !checkpoint) stopped('awaiting-completed-turn');
        },
        resetToAwaitingTurn() {
            checkpoint = undefined;
            stopped('awaiting-completed-turn');
        },
        waitSignal(signal: AbortSignal) {
            if (!checkpoint) return signal;
            const remaining = checkpoint.idleSince === undefined ? recheckDelay : checkpoint.idleSince + delay - performance.now();
            return AbortSignal.any([signal, AbortSignal.timeout(remaining > 0 ? Math.ceil(Math.min(remaining, recheckDelay)) : recheckDelay)]);
        },
        async wake(nativeId: string) {
            if (wakeAfterSeq === undefined) return;
            const ownsWake = () => {
                const meta = session.getMetadata();
                return meta?.lifecycleState === 'running' && meta.hostPid === process.pid && nativeSleepSessionId(meta) === nativeId;
            };
            await session.updateMetadata(current => {
                if (current.lifecycleState === 'archived' || current.lifecycleState === 'archiveRequested'
                    || nativeSleepSessionId(current) !== nativeId) throw new Error('Task session changed before wake');
                return { ...current, hostPid: process.pid, lifecycleState: 'running', lifecycleStateSince: Date.now() };
            }, true);
            const metadata = session.getMetadata();
            if (!metadata || !ownsWake()) throw new Error('Task session ownership changed before wake');
            const result = await notifyDaemonSessionStarted(response.id, metadata, encryption, wakeAfterSeq);
            if (result?.status !== 'ok' || result.wakeAfterSeq !== wakeAfterSeq) throw new Error('Task wake was not acknowledged');
            await session.activateWakePresence(wakeAfterSeq);
            if (!ownsWake()) throw new Error('Task session ownership changed while waking');
            if (settings) {
                await session.updateMetadata(current => {
                    if (!ownsWake()) throw new Error('Session changed during wake');
                    return { ...current, sleep: { ...previous, ...current.sleep, ...settings.policy, wokeAt: Date.now(),
                        idleSince: undefined, dueAt: undefined, block: 'pending-input' } };
                }, true);
            }
            session.resumeMessageReception();
        },
        async trySleep(isIdle: () => boolean, nativeReady: (nativeId: string) => Promise<boolean | 'retry' | SessionSleepBlock>) {
            const saved = checkpoint;
            if (!saved) return false;
            const { seq, nativeId } = saved;
            const stillIdle = (state: 'running' | 'sleeping') => {
                const metadata = session.getMetadata();
                return checkpoint === saved && seq === lastInput && isIdle() && !session.hasPendingAttachments()
                    && Object.keys(session.getAgentState()?.requests ?? {}).length === 0
                    && metadata?.lifecycleState === state && metadata.hostPid === process.pid && nativeSleepSessionId(metadata) === nativeId;
            };
            if (!stillIdle('running') || !session.hasConfirmedOutbox()) {
                saved.idleSince = undefined;
                stopped(Object.keys(session.getAgentState()?.requests ?? {}).length > 0 ? 'pending-approval'
                    : session.hasPendingAttachments() || saved !== checkpoint ? 'pending-input'
                    : !isIdle() ? 'native-work' : 'unconfirmed-output');
                return false;
            }
            try {
                const inspectNative = async () => {
                    const ready = await nativeReady(nativeId);
                    const probedAt = Date.now();
                    if (!stillIdle('running') || !session.hasConfirmedOutbox()) {
                        saved.idleSince = undefined;
                        stopped('pending-input', probedAt);
                        return false;
                    }
                    if (ready === true) {
                        publish({ ...probe, probedAt, block: undefined });
                        return true;
                    }
                    const block = ready === 'retry' ? 'process-check-unavailable'
                        : ready || 'native-session-unavailable';
                    if (ready !== 'retry') saved.idleSince = undefined;
                    if (saved.idleSince === undefined) stopped(block, probedAt);
                    else publish({ ...probe, probedAt, block });
                    return false;
                };
                if (saved.idleSince === undefined) {
                    if (settings?.ordinary && (!await session.confirmSleepCheckpoint(seq, { waitForReceipts: false }) || !stillIdle('running'))) {
                        stopped('relay-checkpoint');
                        return false;
                    }
                    if (settings?.ordinary && !await inspectNative()) return false;
                    saved.idleSince = performance.now();
                    const idleSince = Date.now();
                    publish({ probedAt: probe.probedAt, idleSince, dueAt: idleSince + delay, block: undefined });
                }
                if (!wakeConfirmed) {
                    if (wakeAfterSeq === undefined || seq <= wakeAfterSeq
                        || !await session.confirmSleepCheckpoint(seq, { waitForReceipts: false }) || !stillIdle('running')) return false;
                    const result = await notifyDaemonSessionStarted(response.id, session.getMetadata()!, encryption);
                    if (result?.status !== 'ok') return false;
                    wakeConfirmed = true;
                }
                if (performance.now() - saved.idleSince < delay) return false;
                if (!await inspectNative()) return false;
                if (!await session.confirmSleepCheckpoint(seq, { waitForReceipts: false }) || !stillIdle('running')) {
                    saved.idleSince = undefined;
                    stopped('relay-checkpoint');
                    return false;
                }
            } catch (error) {
                saved.idleSince = undefined;
                stopped('process-check-unavailable');
                logger.debug('[Task sleep] Idle checkpoint unavailable:', error);
                return false;
            }

            session.pauseMessageReception();
            const resume = async () => {
                const restore = (current: Metadata) => current.lifecycleState === 'sleeping'
                    ? { ...current, lifecycleState: 'running' as const, lifecycleStateSince: Date.now() } : current;
                try {
                    await session.updateMetadata(restore, true);
                } catch (error) {
                    // No daemon checkpoint was accepted. Keep the current owner
                    // and reconcile the Relay metadata when it reconnects.
                    logger.debug('[Task sleep] Could not restore running metadata:', error);
                    void session.updateMetadata(restore).catch(() => {});
                }
                session.resumeMessageReception();
                saved.idleSince = undefined;
                stopped('handoff-declined');
                return false;
            };
            try {
                await session.updateMetadata(current => {
                    if (!stillIdle('running')) throw new Error('Task changed during sleep');
                    return { ...current, lifecycleState: 'sleeping', lifecycleStateSince: Date.now(),
                        ...(current.sleep && { sleep: { ...current.sleep, sleepingAt: undefined, block: undefined } }) };
                }, true);
                if (!stillIdle('sleeping') || !await session.confirmSleepCheckpoint(seq, { waitForReceipts: false })
                    || !stillIdle('sleeping')) return resume();
            } catch {
                return resume();
            }

            const result = await requestCodexSessionSleep({
                sessionId: response.id, pid: process.pid, threadId: nativeId, afterSeq: seq,
                proof: encryption.encryptionKey, trigger: 'idle',
                ...(settings?.ordinary && settings.resume ? { resume: settings.resume() } : {}),
            }).catch(() => ({ status: 'unknown' as const }));
            if (result.status === 'rejected') return resume();
            closing = true;
            return true;
        },
    };
}
