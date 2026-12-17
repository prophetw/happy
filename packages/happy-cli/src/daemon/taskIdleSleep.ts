import type { ProcessProbe } from '@/codex/taskSleepProcesses';
import type { ApiSessionClient } from '@/api/apiSession';
import type { Metadata, Session as ApiSession } from '@/api/types';
import { encodeBase64 } from '@/api/encryption';
import { logger } from '@/ui/logger';
import { nativeSleepSessionId } from './codexSleep';
import { notifyDaemonSessionStarted, requestCodexSessionSleep } from './controlClient';
import { sleepBlockMessage, type SleepSessionResponse } from './registerSleepSessionHandler';
import { clearedBlock, processSleepBlock, sleepObservationAfter, type SleepObservation, idleSleepDelay, nextSleepRetryDelayMs, ordinarySleepGeneration, previousSleepSummary, sessionSleepPolicy } from './sessionSleepPolicy';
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
    const policy = sessionSleepPolicy(metadata, {
        managed: Boolean(workspace),
        nativeSupported,
        idleMs: idleSleepDelay(process.env.HAPPY_TASK_IDLE_SLEEP_MS, true),
    });
    const manualAllowed = policy.applicable || policy.reason === 'disabled';
    if (manualAllowed && !workspace && !generation) {
        return { policy: { applicable: false, reason: 'managed-policy' } as const };
    }
    const scope = manualAllowed ? workspace ?? (generation && { generation }) : undefined;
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
    const autoSleepEnabled = settings?.policy.applicable !== false;
    const delay = settings?.policy.idleMs ?? idleSleepDelay(process.env.HAPPY_TASK_IDLE_SLEEP_MS);
    const previous = wakeAfterSeq === undefined ? undefined : previousSleepSummary();
    const explicitWake = process.env.HAPPY_WAKE_EXPLICIT === '1';
    delete process.env.HAPPY_WAKE_EXPLICIT;
    const encryption = {
        encryptionKey: encodeBase64(response.encryptionKey),
        encryptionVariant: response.encryptionVariant,
        seq: response.seq,
        metadataVersion: response.metadataVersion,
        agentStateVersion: response.agentStateVersion,
    };
    let lastInput = 0;
    let checkpoint: { seq: number; nativeId: string; idleSince?: number; idleSinceWall?: number; retryAt?: number; retryCount: number } | undefined;
    let wakeConfirmed = wakeAfterSeq === undefined;
    let closing = false;
    let manualController = new AbortController();
    let pendingManual: { resolve: (result: SleepSessionResponse) => void; promise: Promise<SleepSessionResponse> } | undefined;
    let probe: SleepObservation = { block: 'awaiting-completed-turn' };
    const settleManual = (result: SleepSessionResponse) => {
        const current = pendingManual;
        if (!current) return;
        pendingManual = undefined;
        current.resolve(result);
    };
    const publish = (change: SleepObservation) => {
        const next = sleepObservationAfter(probe, change);
        if (!settings || Object.keys({ ...probe, ...next }).every(key => probe[key as keyof typeof probe] === next[key as keyof typeof probe])) return;
        probe = next;
        void session.updateMetadata(current => current.hostPid === process.pid && current.lifecycleState === 'running'
            ? { ...current, sleep: { ...settings.policy, ...current.sleep, ...next } } : current, true)
            .catch(error => logger.debug('[Session sleep] Could not publish idle state:', error));
    };
    const stopped = (block: SessionSleepBlock, probedAt = probe.probedAt) =>
        publish({ idleSince: undefined, dueAt: undefined, probedAt, block, retryAt: undefined });

    return {
        get closing() { return closing; },
        get wakeConfirmed() { return wakeConfirmed; },
        get manualPending() { return pendingManual !== undefined; },
        received(seq: number | undefined) {
            if (seq !== undefined) lastInput = Math.max(lastInput, seq);
            checkpoint = undefined;
            stopped('pending-input');
            settleManual({
                success: false,
                block: 'pending-input',
                message: sleepBlockMessage('pending-input'),
            });
        },
        completed(seq: number | undefined, nativeId: string | null | undefined) {
            if (seq && seq === lastInput && nativeId && checkpoint?.seq !== seq) checkpoint = { seq, nativeId, retryCount: 0 };
        },
        settledWithoutCheckpoint(seq: number | undefined) {
            if ((seq === undefined || seq === lastInput) && !checkpoint) stopped('awaiting-completed-turn');
        },
        resetToAwaitingTurn() {
            checkpoint = undefined;
            stopped('awaiting-completed-turn');
            settleManual({
                success: false,
                block: 'awaiting-completed-turn',
                message: sleepBlockMessage('awaiting-completed-turn'),
            });
        },
        cancelManual(message = 'Session exited before completing manual sleep.') {
            settleManual({ success: false, reason: 'unknown', message });
        },
        requestManualSleep(busyBlock?: () => SessionSleepBlock | undefined): Promise<SleepSessionResponse> {
            if (closing) {
                return Promise.resolve({
                    success: true,
                    status: 'already-sleeping',
                    pid: process.pid,
                    message: 'Session is already entering sleep.',
                });
            }
            if (pendingManual) {
                return pendingManual.promise;
            }
            if (Object.keys(session.getAgentState()?.requests ?? {}).length > 0) {
                return Promise.resolve({
                    success: false,
                    block: 'pending-approval',
                    message: sleepBlockMessage('pending-approval'),
                });
            }
            const activeBusy = busyBlock?.();
            if (activeBusy) {
                return Promise.resolve({
                    success: false,
                    block: activeBusy,
                    message: sleepBlockMessage(activeBusy),
                });
            }
            if (session.hasPendingAttachments()) {
                return Promise.resolve({
                    success: false,
                    block: 'pending-input',
                    message: sleepBlockMessage('pending-input'),
                });
            }
            if (!checkpoint) {
                return Promise.resolve({
                    success: false,
                    block: 'awaiting-completed-turn',
                    message: sleepBlockMessage('awaiting-completed-turn'),
                });
            }
            let resolveFn!: (result: SleepSessionResponse) => void;
            const promise = new Promise<SleepSessionResponse>(resolve => { resolveFn = resolve; });
            pendingManual = { resolve: resolveFn, promise };
            manualController.abort();
            return promise;
        },
        waitSignal(signal: AbortSignal) {
            const signals: AbortSignal[] = [signal, manualController.signal];
            if (checkpoint && autoSleepEnabled) {
                const now = performance.now();
                const target = checkpoint.idleSince === undefined
                    ? checkpoint.retryAt
                    : checkpoint.retryAt !== undefined
                        ? Math.max(checkpoint.idleSince + delay, checkpoint.retryAt)
                        : checkpoint.idleSince + delay;
                const remaining = target === undefined ? recheckDelay : target - now;
                signals.push(AbortSignal.timeout(remaining > 0 ? Math.ceil(Math.min(remaining, recheckDelay)) : recheckDelay));
            }
            return AbortSignal.any(signals);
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
                    return { ...current, sleep: { ...previous, ...current.sleep, ...settings.policy, ...clearedBlock, wokeAt: Date.now(),
                        idleSince: undefined, dueAt: undefined, block: explicitWake ? undefined : 'pending-input' } };
                }, true);
            }
            if (explicitWake && await session.confirmSleepCheckpoint(wakeAfterSeq, { waitForReceipts: false })) {
                const confirmed = await notifyDaemonSessionStarted(response.id, session.getMetadata()!, encryption);
                if (confirmed?.status === 'ok') {
                    wakeConfirmed = true;
                    lastInput = Math.max(lastInput, wakeAfterSeq);
                    checkpoint = { seq: wakeAfterSeq, nativeId, retryCount: 0 };
                }
            }
            session.resumeMessageReception();
        },
        async trySleep(isIdle: () => boolean, nativeReady: (nativeId: string) => Promise<boolean | 'retry' | SessionSleepBlock | Extract<ProcessProbe, { idle: false }>>) {
            const manual = pendingManual !== undefined;
            if (manualController.signal.aborted) {
                manualController = new AbortController();
            }
            if (!manual && !autoSleepEnabled) return false;
            const saved = checkpoint;
            if (!saved) {
                if (manual) {
                    settleManual({
                        success: false,
                        block: 'awaiting-completed-turn',
                        message: sleepBlockMessage('awaiting-completed-turn'),
                    });
                }
                return false;
            }
            const { seq, nativeId } = saved;
            const failManual = (block: SessionSleepBlock, processBlock?: SessionSleep['processBlock']) => {
                if (manual) {
                    settleManual({
                        success: false,
                        block,
                        processBlock,
                        message: sleepBlockMessage(block, processBlock),
                    });
                }
                return false;
            };
            const stillIdle = (state: 'running' | 'sleeping') => {
                const metadata = session.getMetadata();
                return checkpoint === saved && seq === lastInput && isIdle() && !session.hasPendingAttachments()
                    && Object.keys(session.getAgentState()?.requests ?? {}).length === 0
                    && metadata?.lifecycleState === state && metadata.hostPid === process.pid && nativeSleepSessionId(metadata) === nativeId;
            };
            const activeBlock = (): SessionSleepBlock =>
                Object.keys(session.getAgentState()?.requests ?? {}).length > 0 ? 'pending-approval'
                : session.hasPendingAttachments() || saved !== checkpoint || seq !== lastInput ? 'pending-input'
                : !isIdle() ? 'native-work' : 'unconfirmed-output';
            const resetIdleBaseline = (block: SessionSleepBlock, probedAt = probe.probedAt) => {
                saved.idleSince = undefined;
                saved.idleSinceWall = undefined;
                saved.retryAt = undefined;
                saved.retryCount = 0;
                stopped(block, probedAt);
                return failManual(block);
            };
            const scheduleRetry = (block: SessionSleepBlock, probedAt = probe.probedAt, transient = false, processBlock?: SessionSleep['processBlock']) => {
                const backoff = nextSleepRetryDelayMs(saved.retryCount, delay, transient);
                saved.retryCount += 1;
                saved.retryAt = performance.now() + backoff;
                const retryAt = Date.now() + backoff;
                const dueAt = saved.idleSinceWall !== undefined ? retryAt : undefined;
                publish({ idleSince: saved.idleSinceWall, dueAt, retryAt, probedAt, block, processBlock });
                return failManual(block, processBlock);
            };
            // A background usage envelope can briefly reopen the outbox. It
            // fences handoff but isn't new work after the turn was acknowledged.
            const readyToProbe = (probedAt = probe.probedAt) => {
                if (!stillIdle('running')) return resetIdleBaseline(activeBlock(), probedAt);
                if (!manual && !session.hasConfirmedOutbox()) {
                    const now = Date.now();
                    if (probe.block !== 'unconfirmed-output' || !probe.retryAt || now >= probe.retryAt) {
                        publish({ probedAt: now, block: 'unconfirmed-output', processBlock: undefined,
                            retryAt: now + recheckDelay });
                    }
                    return false;
                }
                if (probe.block === 'unconfirmed-output') publish({ ...probe, probedAt, block: undefined });
                return true;
            };
            if (!readyToProbe()) return false;
            try {
                const inspectNative = async () => {
                    const ready = await nativeReady(nativeId);
                    const probedAt = Date.now();
                    if (!readyToProbe(probedAt)) return false;
                    if (ready === true) {
                        publish({ ...probe, probedAt, block: undefined });
                        return true;
                    }
                    if (typeof ready === 'object') {
                        const result = processSleepBlock(ready);
                        return scheduleRetry(result.block, probedAt, result.transient, result.processBlock);
                    }
                    const block: SessionSleepBlock = ready === 'retry' ? 'process-check-unavailable'
                        : ready || 'native-session-unavailable';
                    if (block === 'native-work') {
                        return resetIdleBaseline('native-work', probedAt);
                    }
                    return scheduleRetry(block, probedAt, ready === 'retry');
                };
                if (!manual && saved.idleSince === undefined) {
                    if (settings?.ordinary) {
                        if (saved.retryAt !== undefined && performance.now() < saved.retryAt) return false;
                        if (!await session.confirmSleepCheckpoint(seq, { waitForReceipts: false })) {
                            return scheduleRetry('relay-checkpoint');
                        }
                        if (!stillIdle('running')) return resetIdleBaseline(activeBlock());
                        if (!await inspectNative()) return false;
                    }
                    saved.idleSince = performance.now();
                    saved.idleSinceWall = Date.now();
                    saved.retryAt = undefined;
                    saved.retryCount = 0;
                    publish({ probedAt: probe.probedAt, idleSince: saved.idleSinceWall, dueAt: saved.idleSinceWall + delay, block: undefined });
                }
                if (!wakeConfirmed) {
                    if (wakeAfterSeq === undefined || seq <= wakeAfterSeq
                        || !await session.confirmSleepCheckpoint(seq, { waitForReceipts: manual }) || !stillIdle('running')) {
                        return manual ? failManual('relay-checkpoint') : false;
                    }
                    const result = await notifyDaemonSessionStarted(response.id, session.getMetadata()!, encryption);
                    if (result?.status !== 'ok') return manual ? failManual('handoff-declined') : false;
                    wakeConfirmed = true;
                }
                if (!manual) {
                    const now = performance.now();
                    if (now - saved.idleSince! < delay) return false;
                    if (saved.retryAt !== undefined && now < saved.retryAt) return false;
                }
                if (!await inspectNative()) return false;
                if (!await session.confirmSleepCheckpoint(seq, { waitForReceipts: manual })) {
                    return scheduleRetry(session.hasConfirmedOutbox() ? 'relay-checkpoint' : 'unconfirmed-output');
                }
                if (!stillIdle('running')) {
                    return resetIdleBaseline(activeBlock());
                }
            } catch (error) {
                logger.debug('[Task sleep] Idle checkpoint unavailable:', error);
                return scheduleRetry('process-check-unavailable');
            }

            session.pauseMessageReception();
            const resume = async (block: SessionSleepBlock = 'handoff-declined') => {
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
                if (!readyToProbe()) return false;
                return scheduleRetry(block);
            };
            try {
                await session.updateMetadata(current => {
                    if (!stillIdle('running')) throw new Error('Task changed during sleep');
                    return { ...current, lifecycleState: 'sleeping', lifecycleStateSince: Date.now(),
                        ...(current.sleep && { sleep: { ...current.sleep, sleepingAt: undefined, ...clearedBlock } }) };
                }, true);
                if (!stillIdle('sleeping')) return resume('pending-input');
                if (!await session.confirmSleepCheckpoint(seq, { waitForReceipts: false })) return resume('relay-checkpoint');
                if (!stillIdle('sleeping')) return resume('pending-input');
            } catch {
                return resume('relay-checkpoint');
            }

            const result = await requestCodexSessionSleep({
                sessionId: response.id, pid: process.pid, threadId: nativeId, afterSeq: seq,
                proof: encryption.encryptionKey, trigger: 'idle',
                ...(settings?.ordinary && settings.resume ? { resume: settings.resume() } : {}),
            }).catch(() => ({ status: 'unknown' as const }));
            if (result.status === 'rejected') return resume('handoff-declined');
            closing = true;
            if (manual) {
                settleManual(result.status === 'accepted'
                    ? {
                        success: true,
                        status: 'sleeping',
                        afterSeq: seq,
                        pid: process.pid,
                        message: 'Session is now sleeping.',
                    }
                    : {
                        success: false,
                        block: 'handoff-declined',
                        message: 'Could not confirm daemon sleep handoff; please verify session status.',
                    });
                // Yield one tick so the Socket.IO RPC ack flushes before teardown.
                await new Promise<void>(resolve => setImmediate(resolve));
            }
            return true;
        },
    };
}
