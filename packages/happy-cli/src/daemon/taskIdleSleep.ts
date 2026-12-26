import fs from 'node:fs';
import type { ProcessProbe } from '@/codex/taskSleepProcesses';
import type { ApiSessionClient } from '@/api/apiSession';
import type { Metadata, Session as ApiSession } from '@/api/types';
import { encodeBase64 } from '@/api/encryption';
import { logger } from '@/ui/logger';
import { nativeSleepSessionId } from './codexSleep';
import { notifyDaemonSessionStarted, requestCodexSessionSleep } from './controlClient';
import { sleepBlockMessage, type SleepSessionResponse } from './registerSleepSessionHandler';
import {
    clearedBlock,
    nextSleepRetryDelayMs,
    ordinarySleepGeneration,
    previousSleepSummary,
    processSleepBlock,
    resolveHappySettingsFilePath,
    resolveIdleSleepMs,
    sessionSleepPolicy,
    sleepObservationAfter,
    type SleepObservation,
} from './sessionSleepPolicy';
import type { SessionSleep, SessionSleepBlock } from '@slopus/happy-wire';
import { isWin32HostOrTest } from 'happy-agent/automation';
import type { CodexSessionSleepRequest } from './types';

const recheckDelay = 5_000;
const maxTimeoutMs = 0x7fff_ffff;

/**
 * Create an AbortSignal backed by `setTimeout` (unref'd and cleaned up when
 * `parent` aborts) instead of `AbortSignal.timeout` so fake timers advance it
 * deterministically and idle waits never leak timers.
 */
function createTimerAbortSignal(delayMs: number, parent: AbortSignal): AbortSignal {
    if (delayMs <= 0) return AbortSignal.abort();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(Math.ceil(delayMs), maxTimeoutMs));
    timer.unref?.();
    const clear = () => clearTimeout(timer);
    if (parent.aborted) {
        clear();
        return AbortSignal.abort();
    }
    parent.addEventListener('abort', clear, { once: true });
    controller.signal.addEventListener('abort', () => parent.removeEventListener('abort', clear), { once: true });
    return controller.signal;
}

const settingsWatchers = new Map<string, { listeners: Set<() => void>; onChange: () => void }>();
function subscribeSettingsFile(file: string, listener: () => void): () => void {
    let entry = settingsWatchers.get(file);
    if (!entry) {
        const listeners = new Set<() => void>();
        const onChange = () => {
            for (const fn of listeners) {
                try { fn(); } catch { /* ignore */ }
            }
        };
        entry = { listeners, onChange };
        settingsWatchers.set(file, entry);
        try {
            fs.watchFile(file, { interval: 2_000, persistent: false }, onChange);
        } catch {
            // Ignore watcher errors in restricted environments
        }
    }
    entry.listeners.add(listener);
    return () => {
        const current = settingsWatchers.get(file);
        if (!current) return;
        current.listeners.delete(listener);
        if (current.listeners.size === 0) {
            settingsWatchers.delete(file);
            try {
                fs.unwatchFile(file, current.onChange);
            } catch {
                // Ignore
            }
        }
    };
}

export function taskIdleSleepWorkspace(
    startedBy: string | undefined,
    { allowRestricted = false }: { allowRestricted?: boolean } = {},
): string | undefined {
    const task = process.env.HAPPY_TASK_ID;
    const enabled = process.env.HAPPY_TASK_IDLE_SLEEP === '1' || process.env.HAPPY_CODEX_TASK_SLEEP === '1';
    if (startedBy === 'daemon' && (process.platform === 'linux' || isWin32HostOrTest()) && enabled
        && (allowRestricted || !process.env.HAPPY_TASK_RESTRICTION)
        && task && /^[a-f0-9]{64}$/.test(task)) return task;
    return undefined;
}

export function backendIdleSleep(
    metadata: Metadata,
    allowOrdinary: boolean,
    nativeSupported = true,
    options?: { allowRestricted?: boolean; idleMs?: number },
) {
    const workspace = taskIdleSleepWorkspace(metadata.startedBy, { allowRestricted: options?.allowRestricted });
    const generation = allowOrdinary ? ordinarySleepGeneration() : undefined;
    const policy = sessionSleepPolicy(metadata, {
        managed: Boolean(workspace),
        nativeSupported,
        idleMs: options?.idleMs ?? resolveIdleSleepMs(),
    });
    const manualAllowed = policy.applicable || policy.reason === 'disabled';
    if (manualAllowed && !workspace && !allowOrdinary) {
        return { policy: { applicable: false, reason: 'managed-policy' } as const };
    }
    const scope = manualAllowed ? workspace ?? (generation ? { generation } : { generation: '' }) : undefined;
    return { policy, scope, generation };
}

export function taskWakeAfterSeq(enabled: unknown, reconnectId: string | undefined, nativeId: string | undefined) {
    const raw = process.env.HAPPY_TASK_WAKE_AFTER_SEQ ?? process.env.HAPPY_CODEX_WAKE_AFTER_SEQ;
    if (raw === undefined) return undefined;
    const seq = Number(raw);
    if (!enabled || !reconnectId || !nativeId || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(seq)) {
        throw new Error('Invalid task wake checkpoint');
    }
    return seq;
}

export interface TaskIdleSleepSettings {
    policy: SessionSleep;
    ordinary: boolean;
    resume?: () => CodexSessionSleepRequest['resume'];
    /**
     * When true (default), re-reads persisted `idleSleepMinutes` from
     * `~/.happy/settings.json` when it changes so user setting updates take
     * effect immediately without restarting running sessions.
     */
    watchSettings?: boolean;
    /** Optional override for reading the effective idle delay in milliseconds. */
    readIdleMs?: () => number;
}

/** The idle queue owns this handoff. Once the daemon may have accepted it,
 * only the next fenced owner may consume input beyond the saved sequence. */
export function createTaskIdleSleep(
    session: ApiSessionClient, response: ApiSession, wakeAfterSeq: number | undefined,
    settings?: TaskIdleSleepSettings,
) {
    const basePolicy: SessionSleep = settings?.policy ?? {
        applicable: true,
        reason: 'managed-task',
        idleMs: resolveIdleSleepMs(),
    };
    const policyEligible = basePolicy.applicable || basePolicy.reason === 'disabled';
    const fixedIdleMs = settings?.readIdleMs ? undefined
        : (settings?.watchSettings === false ? (basePolicy.applicable ? basePolicy.idleMs ?? resolveIdleSleepMs() : 0) : undefined);
    const hasEnvOverride = Boolean(
        process.env.HAPPY_IDLE_SLEEP_MS !== undefined
        || process.env.HAPPY_TASK_IDLE_SLEEP_MS !== undefined
        || process.env.HAPPY_CODEX_IDLE_SLEEP_MS !== undefined,
    );
    // Respect an explicit custom idleMs passed directly in settings.policy (e.g. unit tests)
    // when neither env override nor settings watch should replace it.
    const defaultResolvedAtStart = resolveIdleSleepMs();
    const policyHasExplicitTestIdleMs = settings?.readIdleMs === undefined
        && settings?.watchSettings === undefined
        && basePolicy.applicable
        && basePolicy.idleMs !== undefined
        && !hasEnvOverride
        && basePolicy.idleMs !== defaultResolvedAtStart;

    const currentDelay = (): number => {
        if (!policyEligible) return 0;
        if (settings?.readIdleMs) return Math.max(0, settings.readIdleMs());
        if (fixedIdleMs !== undefined) return fixedIdleMs;
        if (policyHasExplicitTestIdleMs) return basePolicy.idleMs!;
        return resolveIdleSleepMs();
    };
    const currentPolicy = (delay = currentDelay()): SessionSleep => {
        if (!policyEligible) return basePolicy;
        if (delay === 0) return { applicable: false, reason: 'disabled' };
        return {
            applicable: true,
            reason: settings?.ordinary ? 'background-session' : 'managed-task',
            idleMs: delay,
        };
    };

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
    let checkpoint: {
        seq: number;
        nativeId: string;
        idleSince: number;
        idleSinceWall: number;
        retryAt?: number;
        retryAtWall?: number;
        retryCount: number;
    } | undefined;
    let wakeConfirmed = wakeAfterSeq === undefined;
    let closing = false;
    let disposed = false;
    let wakeController = new AbortController();
    let pendingManual: { resolve: (result: SleepSessionResponse) => void; promise: Promise<SleepSessionResponse>; command?: boolean } | undefined;
    let probe: SleepObservation = { block: 'awaiting-completed-turn' };
    let lastPublishedDelay = currentDelay();

    const nudgeWaiter = () => {
        if (!wakeController.signal.aborted) {
            wakeController.abort();
        }
    };

    const settleManual = (result: SleepSessionResponse) => {
        const current = pendingManual;
        if (!current) return;
        pendingManual = undefined;
        current.resolve(result);
    };

    const publish = (change: SleepObservation, forcePolicySync = false) => {
        const delay = currentDelay();
        const policy = currentPolicy(delay);
        const next = delay === 0 && policyEligible
            ? { idleSince: undefined, dueAt: undefined, probedAt: change.probedAt, ...clearedBlock }
            : sleepObservationAfter(probe, change);
        const delayChanged = delay !== lastPublishedDelay;
        const observationUnchanged = Object.keys({ ...probe, ...next }).every(
            key => probe[key as keyof typeof probe] === next[key as keyof typeof probe],
        );
        probe = next;
        lastPublishedDelay = delay;
        if (!settings) return;
        if (observationUnchanged && !delayChanged && !forcePolicySync) return;
        void session.updateMetadata(current => {
            if (current.hostPid !== process.pid || current.lifecycleState !== 'running') return current;
            const mergedSleep: SessionSleep = policy.applicable
                ? { ...current.sleep, ...policy, ...next }
                : { ...current.sleep, ...policy, idleMs: undefined, idleSince: undefined, dueAt: undefined, ...clearedBlock };
            return { ...current, sleep: mergedSleep };
        }, true).catch(error => logger.debug('[Session sleep] Could not publish idle state:', error));
    };

    const stopped = (block: SessionSleepBlock, probedAt = probe.probedAt) =>
        publish({ idleSince: undefined, dueAt: undefined, probedAt, block, retryAt: undefined });

    const refreshSettings = () => {
        if (disposed || closing || !policyEligible) return;
        const delay = currentDelay();
        if (delay === lastPublishedDelay) return;
        if (checkpoint) {
            checkpoint.retryAt = undefined;
            checkpoint.retryAtWall = undefined;
            checkpoint.retryCount = 0;
            publish({
                probedAt: probe.probedAt,
                idleSince: delay > 0 ? checkpoint.idleSinceWall : undefined,
                dueAt: delay > 0 ? checkpoint.idleSinceWall + delay : undefined,
                block: undefined,
                retryAt: undefined,
            }, true);
        } else {
            publish(probe, true);
        }
        nudgeWaiter();
    };

    const shouldWatchSettings = policyEligible
        && settings?.watchSettings !== false
        && !settings?.readIdleMs
        && !policyHasExplicitTestIdleMs
        && !hasEnvOverride;
    const unsubscribeSettings = shouldWatchSettings
        ? subscribeSettingsFile(resolveHappySettingsFilePath(), () => refreshSettings())
        : undefined;

    return {
        get closing() { return closing; },
        get wakeConfirmed() { return wakeConfirmed; },
        get manualPending() { return pendingManual !== undefined; },
        get hasCheckpoint() { return checkpoint !== undefined; },
        get idleMs() { return currentDelay(); },
        dispose() {
            disposed = true;
            unsubscribeSettings?.();
        },
        received(seq: number | undefined) {
            if (seq !== undefined) lastInput = Math.max(lastInput, seq);
            checkpoint = undefined;
            stopped('pending-input');
            settleManual({
                success: false,
                block: 'pending-input',
                message: sleepBlockMessage('pending-input'),
            });
            nudgeWaiter();
        },
        /**
         * Record that the turn for `seq` actually ended (completed, partial,
         * failed, or cancelled). Starts the idle countdown immediately from
         * `endedAt` according to the user's configured idle sleep duration.
         */
        completed(seq: number | undefined, nativeId: string | null | undefined, endedAt = Date.now()) {
            if (!seq || seq !== lastInput || !nativeId) return;
            const mono = performance.now();
            checkpoint = {
                seq,
                nativeId,
                idleSince: mono,
                idleSinceWall: endedAt,
                retryCount: 0,
            };
            const delay = currentDelay();
            publish({
                probedAt: probe.probedAt,
                idleSince: delay > 0 ? endedAt : undefined,
                dueAt: delay > 0 ? endedAt + delay : undefined,
                block: undefined,
                retryAt: undefined,
            }, true);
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
        requestManualSleep(busyBlock?: () => SessionSleepBlock | undefined, opts?: { command?: boolean; unused?: 'probe' | 'hold' }): Promise<SleepSessionResponse> {
            // A pre-dispatch release may never start a normal sleep, interrupt
            // work, or manufacture a checkpoint. Reuse each executor's busy check.
            if (opts?.unused) {
                const unused = !disposed && !closing && !pendingManual && !checkpoint && !lastInput && wakeAfterSeq === undefined
                    && !settings?.ordinary && currentDelay() > 0 && session.getMetadata()?.hostPid === process.pid
                    && !busyBlock?.() && !Object.keys(session.getAgentState()?.requests ?? {}).length
                    && !session.hasPendingAttachments() && session.hasConfirmedOutbox();
                if (unused && opts.unused === 'hold') {
                    // Bound a lost reply or daemon restart. Resume also catches up
                    // any input that vetoed release during the final Relay read.
                    session.pauseMessageReception();
                    setTimeout(() => {
                        if (!disposed && !closing) session.resumeMessageReception();
                    }, 15_000).unref();
                }
                return Promise.resolve({ success: false, unused, pid: process.pid, message: 'Unused session check.' });
            }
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
            pendingManual = { resolve: resolveFn, promise, command: opts?.command };
            nudgeWaiter();
            return promise;
        },
        waitSignal(signal: AbortSignal) {
            if (wakeController.signal.aborted) {
                wakeController = new AbortController();
            }
            const base = AbortSignal.any([signal, wakeController.signal]);
            const signals: AbortSignal[] = [base];
            const delay = currentDelay();
            if (checkpoint) {
                if (!wakeConfirmed && wakeAfterSeq !== undefined && checkpoint.seq > wakeAfterSeq) {
                    const retryRemaining = checkpoint.retryAt !== undefined
                        ? Math.min(checkpoint.retryAt - performance.now(), (checkpoint.retryAtWall ?? Infinity) - Date.now())
                        : 0;
                    signals.push(createTimerAbortSignal(Math.min(Math.max(0, retryRemaining), recheckDelay), base));
                } else if (delay > 0) {
                    const elapsed = Math.max(performance.now() - checkpoint.idleSince, Date.now() - checkpoint.idleSinceWall);
                    const dueRemaining = delay - elapsed;
                    const retryRemaining = checkpoint.retryAt !== undefined
                        ? Math.min(checkpoint.retryAt - performance.now(), (checkpoint.retryAtWall ?? Infinity) - Date.now())
                        : 0;
                    signals.push(createTimerAbortSignal(Math.max(dueRemaining, retryRemaining), base));
                }
            }
            return signals.length > 1 ? AbortSignal.any(signals) : base;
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
            const delay = currentDelay();
            const policy = currentPolicy(delay);
            if (settings) {
                await session.updateMetadata(current => {
                    if (!ownsWake()) throw new Error('Session changed during wake');
                    return {
                        ...current,
                        sleep: {
                            ...previous,
                            ...current.sleep,
                            ...policy,
                            ...clearedBlock,
                            wokeAt: Date.now(),
                            idleSince: undefined,
                            dueAt: undefined,
                            block: explicitWake ? undefined : 'pending-input',
                        },
                    };
                }, true);
            }
            if (explicitWake && await session.confirmSleepCheckpoint(wakeAfterSeq, { waitForReceipts: false })) {
                const confirmed = await notifyDaemonSessionStarted(response.id, session.getMetadata()!, encryption);
                if (confirmed?.status === 'ok') {
                    wakeConfirmed = true;
                    lastInput = Math.max(lastInput, wakeAfterSeq);
                    const nowWall = Date.now();
                    checkpoint = {
                        seq: wakeAfterSeq,
                        nativeId,
                        idleSince: performance.now(),
                        idleSinceWall: nowWall,
                        retryCount: 0,
                    };
                    publish({
                        probedAt: probe.probedAt,
                        idleSince: delay > 0 ? nowWall : undefined,
                        dueAt: delay > 0 ? nowWall + delay : undefined,
                        block: undefined,
                        retryAt: undefined,
                    }, true);
                }
            }
            session.resumeMessageReception();
        },
        async trySleep(
            isIdle: () => boolean,
            nativeReady: (nativeId: string) => Promise<boolean | 'retry' | SessionSleepBlock | Extract<ProcessProbe, { idle: false }>>,
        ) {
            const manual = pendingManual !== undefined;
            if (wakeController.signal.aborted) {
                wakeController = new AbortController();
            }
            const delay = currentDelay();
            const autoSleepEnabled = delay > 0;
            if (!manual && !autoSleepEnabled && wakeConfirmed) return false;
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
            const currentDueAtWall = () => autoSleepEnabled ? saved.idleSinceWall + delay : undefined;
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
                    && metadata?.lifecycleState === state
                    && (metadata.hostPid === undefined || metadata.hostPid === process.pid)
                    && (!nativeSleepSessionId(metadata) || nativeSleepSessionId(metadata) === nativeId);
            };
            const raceWakeAbort = <T>(promise: Promise<T>): Promise<{ aborted: true } | { aborted: false; value: T }> => {
                const signal = wakeController.signal;
                if (signal.aborted || checkpoint !== saved) {
                    promise.catch(() => {});
                    return Promise.resolve({ aborted: true });
                }
                return new Promise((resolve, reject) => {
                    const onAbort = () => {
                        promise.catch(() => {});
                        resolve({ aborted: true });
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                    promise.then(
                        value => {
                            signal.removeEventListener('abort', onAbort);
                            resolve({ aborted: false, value });
                        },
                        error => {
                            signal.removeEventListener('abort', onAbort);
                            if (signal.aborted || checkpoint !== saved) resolve({ aborted: true });
                            else reject(error);
                        },
                    );
                });
            };
            const activeBlock = (): SessionSleepBlock =>
                Object.keys(session.getAgentState()?.requests ?? {}).length > 0 ? 'pending-approval'
                : session.hasPendingAttachments() || saved !== checkpoint || seq !== lastInput ? 'pending-input'
                : !isIdle() ? 'native-work' : 'unconfirmed-output';
            const scheduleRetry = (block: SessionSleepBlock, probedAt = probe.probedAt, transient = false, processBlock?: SessionSleep['processBlock']) => {
                const backoff = nextSleepRetryDelayMs(saved.retryCount, Math.max(delay, recheckDelay), transient);
                saved.retryCount += 1;
                saved.retryAt = performance.now() + backoff;
                const retryAt = Date.now() + backoff;
                saved.retryAtWall = retryAt;
                // Never overwrite or erase the original idleSince / dueAt deadline.
                publish({ idleSince: saved.idleSinceWall, dueAt: currentDueAtWall(), retryAt, probedAt, block, processBlock });
                return failManual(block, processBlock);
            };
            const pauseForActiveWork = (block: SessionSleepBlock, probedAt = probe.probedAt) => {
                // Real in-flight work (approval, subagent, active MCP call, queued input)
                // pauses the countdown and rechecks on a bounded interval instead of spinning.
                saved.retryAt = performance.now() + recheckDelay;
                saved.retryAtWall = Date.now() + recheckDelay;
                saved.retryCount = 0;
                stopped(block, probedAt);
                return failManual(block);
            };

            if (!stillIdle('running')) {
                if (checkpoint !== saved || seq !== lastInput) {
                    return failManual('pending-input');
                }
                return pauseForActiveWork(activeBlock());
            }
            if (probe.block === 'pending-approval' || probe.block === 'native-work') {
                // Real active work just finished; restart countdown from actual end time.
                saved.idleSince = performance.now();
                saved.idleSinceWall = Date.now();
                saved.retryAt = undefined;
                saved.retryAtWall = undefined;
                saved.retryCount = 0;
                const nextDue = autoSleepEnabled ? saved.idleSinceWall + delay : undefined;
                publish({ probedAt: probe.probedAt, idleSince: autoSleepEnabled ? saved.idleSinceWall : undefined, dueAt: nextDue, block: undefined, retryAt: undefined });
            }

            try {
                if (!wakeConfirmed) {
                    if (wakeAfterSeq === undefined || seq <= wakeAfterSeq) {
                        return manual ? failManual('relay-checkpoint') : false;
                    }
                    const wakeCheck = await raceWakeAbort(session.confirmSleepCheckpoint(seq));
                    if (wakeCheck.aborted || !stillIdle('running')) {
                        if (checkpoint !== saved || seq !== lastInput) return failManual('pending-input');
                        return pauseForActiveWork(activeBlock());
                    }
                    if (!wakeCheck.value) {
                        return scheduleRetry(session.hasConfirmedOutbox() ? 'relay-checkpoint' : 'unconfirmed-output', Date.now(), true);
                    }
                    const result = await notifyDaemonSessionStarted(response.id, session.getMetadata()!, encryption);
                    if (result?.status !== 'ok') {
                        return scheduleRetry('handoff-declined', Date.now(), true);
                    }
                    wakeConfirmed = true;
                    saved.retryAt = undefined;
                    saved.retryAtWall = undefined;
                    saved.retryCount = 0;
                    publish({ probedAt: probe.probedAt, idleSince: autoSleepEnabled ? saved.idleSinceWall : undefined, dueAt: currentDueAtWall(), block: undefined, retryAt: undefined });
                    if (!manual && !autoSleepEnabled) return false;
                }

                if (!manual) {
                    const now = performance.now();
                    const wallNow = Date.now();
                    const elapsed = Math.max(now - saved.idleSince, wallNow - saved.idleSinceWall);
                    if (elapsed < delay) return false;
                    // Once outbox receipts finish flushing, proceed immediately without waiting out retryAt.
                    if (probe.block === 'unconfirmed-output' && session.hasConfirmedOutbox()) {
                        saved.retryAt = undefined;
                        saved.retryAtWall = undefined;
                        publish({ idleSince: saved.idleSinceWall, dueAt: currentDueAtWall(), probedAt: probe.probedAt, block: undefined, retryAt: undefined });
                    }
                    if (saved.retryAt !== undefined && now < saved.retryAt && (saved.retryAtWall === undefined || wallNow < saved.retryAtWall)) return false;
                    // A background usage envelope can briefly reopen the outbox.
                    // Wait for receipts without resetting idleSince / dueAt.
                    if (!session.hasConfirmedOutbox()) {
                        publish({ idleSince: saved.idleSinceWall, dueAt: currentDueAtWall(), probedAt: wallNow, block: 'unconfirmed-output', processBlock: undefined, retryAt: wallNow + recheckDelay });
                        saved.retryAt = now + recheckDelay;
                        saved.retryAtWall = wallNow + recheckDelay;
                        return false;
                    }
                }

                const readyRace = await raceWakeAbort(nativeReady(nativeId));
                if (readyRace.aborted) return failManual('pending-input');
                const ready = readyRace.value;
                const probedAt = Date.now();
                if (!stillIdle('running')) {
                    if (checkpoint !== saved || seq !== lastInput) return failManual('pending-input');
                    return pauseForActiveWork(activeBlock(), probedAt);
                }
                if (ready !== true) {
                    if (typeof ready === 'object') {
                        const result = processSleepBlock(ready);
                        return scheduleRetry(result.block, probedAt, result.transient, result.processBlock);
                    }
                    const block: SessionSleepBlock = ready === 'retry' ? 'process-check-unavailable'
                        : ready || 'native-session-unavailable';
                    if (block === 'native-work') {
                        return pauseForActiveWork('native-work', probedAt);
                    }
                    return scheduleRetry(block, probedAt, ready === 'retry');
                }
                publish({ idleSince: saved.idleSinceWall, dueAt: currentDueAtWall(), probedAt, block: undefined, retryAt: undefined });

                const checkpointRace = await raceWakeAbort(
                    manual ? session.confirmSleepCheckpoint(seq) : session.confirmSleepCheckpoint(seq, { waitForReceipts: false }),
                );
                if (checkpointRace.aborted) return failManual('pending-input');
                if (!checkpointRace.value) {
                    if (!stillIdle('running')) {
                        if (checkpoint !== saved || seq !== lastInput) return failManual('pending-input');
                        return pauseForActiveWork(activeBlock());
                    }
                    return scheduleRetry(session.hasConfirmedOutbox() ? 'relay-checkpoint' : 'unconfirmed-output', Date.now(), true);
                }
                if (!stillIdle('running')) {
                    if (checkpoint !== saved || seq !== lastInput) return failManual('pending-input');
                    return pauseForActiveWork(activeBlock());
                }
            } catch (error) {
                logger.debug('[Task sleep] Idle checkpoint unavailable:', error);
                return scheduleRetry('process-check-unavailable', Date.now(), true);
            }

            session.pauseMessageReception();
            const resume = async (block: SessionSleepBlock = 'handoff-declined', reason?: string) => {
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
                if (manual && reason) {
                    const backoff = nextSleepRetryDelayMs(saved.retryCount, Math.max(delay, recheckDelay), false);
                    saved.retryCount += 1;
                    saved.retryAt = performance.now() + backoff;
                    const retryAt = Date.now() + backoff;
                    saved.retryAtWall = retryAt;
                    publish({ idleSince: saved.idleSinceWall, dueAt: currentDueAtWall(), retryAt, probedAt: Date.now(), block });
                    settleManual({
                        success: false,
                        block,
                        message: `${sleepBlockMessage(block)} (${reason})`,
                    });
                    session.resumeMessageReception();
                    return false;
                }
                session.resumeMessageReception();
                if (!stillIdle('running')) {
                    if (checkpoint !== saved || seq !== lastInput) return failManual('pending-input');
                    return pauseForActiveWork(activeBlock());
                }
                return scheduleRetry(block, Date.now(), false);
            };
            try {
                await session.updateMetadata(current => {
                    if (!stillIdle('running')) throw new Error('Task changed during sleep');
                    return {
                        ...current,
                        lifecycleState: 'sleeping',
                        lifecycleStateSince: Date.now(),
                        ...(current.sleep && { sleep: { ...current.sleep, sleepingAt: undefined, ...clearedBlock } }),
                    };
                }, true);
                if (!stillIdle('sleeping')) return resume('pending-input');
                if (!await session.confirmSleepCheckpoint(seq, { waitForReceipts: false })) return resume('relay-checkpoint');
                if (!stillIdle('sleeping')) return resume('pending-input');
            } catch {
                return resume('relay-checkpoint');
            }

            const manualCommand = pendingManual?.command === true;
            const result = await requestCodexSessionSleep({
                sessionId: response.id, pid: process.pid, threadId: nativeId, afterSeq: seq,
                proof: encryption.encryptionKey, ...(manualCommand ? {} : { trigger: 'idle' as const }),
                ...(settings?.ordinary && settings.resume ? { resume: settings.resume() } : {}),
            }).catch(() => ({ status: 'unknown' as const }));
            if (result.status === 'rejected') return resume('handoff-declined', 'reason' in result ? result.reason : undefined);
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
