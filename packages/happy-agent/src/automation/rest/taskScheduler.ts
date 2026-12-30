import { failureForCode, type ExecutorFailure } from '@slopus/happy-wire';
import { hash } from '../journal';
import { traceJob } from './workerTiming';
import { continuationLink } from './turnContinuation';
import { TaskQueue, continuableTask, interruptedTask, occupiesSlot, recoverableFailedTask, terminalTask, type LegacyCheck, type QueueTask } from './taskQueue';
import { ApiError, QueueLedgerError } from './schema';
import type { TestEvidence } from './execution';

/** Map a structured executor failure to the canonical queue failure reason. */
function failureReasonOf(observation: Pick<Observation, 'failureCode' | 'failureKind' | 'quotaLimitExceeded'>): string | undefined {
    const fromCode = failureForCode(observation.failureCode);
    const kind = observation.failureKind ?? fromCode?.failureKind
        ?? (observation.quotaLimitExceeded || observation.failureCode === 'usageLimitExceeded' ? 'quota' : undefined);
    switch (kind) {
        case 'quota': return 'usage_limit_exceeded';
        case 'rate_limit': return 'rate_limited';
        case 'network': return 'network_error';
        case 'process_interrupted': return 'process_interrupted';
        case 'model_error': return 'model_error';
        case 'input_required': return 'input_required';
        default: return undefined;
    }
}

export type Observation = { resultCommit?: string; worktreeDirty?: boolean; pendingInput?: boolean; process: string; cursor: number; seq?: number; messageID?: string; turnID?: string;
    archived?: boolean; archiveConfirmed?: boolean; manualSleeping?: boolean; sessionOwnerVerified?: boolean; dispatchable?: boolean; sleeping?: boolean;
    outcome?: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled'; externalRunning?: boolean; laterTurnCompleted?: boolean; idleQuotaFailure?: boolean;
    quotaLimitExceeded?: boolean; failureCode?: string; failureKind?: string; retryable?: boolean; retryAt?: string;
    failureActions?: readonly string[]; staleStoppedTurn?: boolean; verificationRequired?: boolean;
    manualTurnCompletedAfterAdmission?: boolean;
    reviewTurn?: { turnID: string; seq: number; state: 'completed' | 'failed' | 'cancelled' };
    manualTurnInterruptedAfterAdmission?: boolean;
    /** Synchronous local owner recheck inside the same transaction as release. */
    idleCheckpoint?: () => { afterSeq: number; manualStartSeq: number; throughSeq: number; self?: true } | undefined;
    turnContinued?: boolean;
    startedAt?: number; endedAt?: number; checkoutDigest?: string; testResult?: TestEvidence; candidateError?: string };
type Sent = { seq: number; id: string };
export type Dispatch = (send: () => Promise<Sent>) => Promise<Sent>;
class DispatchSkipped extends Error {}
export type QueueExecutor = {
    authorize: (task: QueueTask) => Promise<void>;
    observe: (task: QueueTask, signal?: AbortSignal) => Promise<Observation>;
    consolidateQueuedSupplements?: (task: QueueTask) => Promise<void> | void;
    resume?: (task: QueueTask) => Promise<string | undefined>;
    stop: (task: QueueTask) => Promise<void | 'unconfirmed' | 'target-unverified'>;
    stopped?: (task: QueueTask) => Promise<boolean>;
} & ({ send: (task: QueueTask) => Promise<Sent> }
    | { prepareAndSend: (task: QueueTask, dispatch: Dispatch) => Promise<Sent> });
const alive = (pid?: number) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; } };
const grantRevoked = (e: unknown) => e instanceof ApiError && ['GRANT_REVOKED', 'GRANT_EXPIRED', 'GRANT_NOT_APPROVED', 'DOT_EXECUTOR_NOT_ISOLATED', 'DOT_DIRECTORY_DENIED'].includes(e.code);
const preDispatchDenied = (e: unknown) => e instanceof ApiError && ['SCOPE_DENIED', 'PROJECT_BINDING_CHANGED', 'PROJECT_PATH_CHANGED', 'OPTION_DENIED', 'WORKTREE_BINDING_CHANGED', 'DOT_FILE_INVALID'].includes(e.code) ? e.code : undefined;
const observeRevoked = (e: unknown) => grantRevoked(e) || Boolean(preDispatchDenied(e));
// An observation or its failure can arrive after another scheduler parked and
// then resumed this request. Both sides of that boundary fence old results.
const sameLease = (a: QueueTask, b: QueueTask) => (a.turnID === b.turnID && (!a.dispatched || a.cursor === b.cursor))
    && a.sleepLease?.phase === b.sleepLease?.phase
    && a.sleepLease?.throughSeq === b.sleepLease?.throughSeq && a.sleepLease?.afterSeq === b.sleepLease?.afterSeq;

function parkInterruptedSend(task: QueueTask, current: QueueTask, tasks: readonly QueueTask[], observation: Observation) {
    if (!observation.idleCheckpoint || !interruptedTask(task) || !interruptedTask(current)
        || observation.process !== 'stopped' || !observation.sleeping
        || observation.pendingInput || observation.externalRunning || observation.turnContinued
        || task.fingerprint !== current.fingerprint || task.turnID !== current.turnID || task.cursor !== current.cursor
        || current.turnID !== observation.turnID || current.seq !== observation.seq || current.messageID !== observation.messageID
        || current.cursor !== observation.cursor || current.cursor <= current.seq
        || tasks.some(other => other.sessionID === current.sessionID && other.id !== current.id && occupiesSlot(other))) return;
    const checkpoint = observation.idleCheckpoint();
    if (!checkpoint) return;
    if (checkpoint.self) {
        if (!['cancelled', 'failed', 'partial'].includes(observation.outcome ?? '') || observation.laterTurnCompleted) return;
        if (current.sleepLease) return;
        if (checkpoint.afterSeq === current.seq && checkpoint.throughSeq >= current.cursor && checkpoint.throughSeq > checkpoint.afterSeq) {
            current.sleepLease = { phase: 'parked', afterSeq: checkpoint.afterSeq, throughSeq: checkpoint.throughSeq };
        }
        return;
    }
    if (observation.outcome !== 'cancelled' || !observation.laterTurnCompleted) return;
    if (checkpoint.afterSeq > Math.max(current.seq, current.sleepLease?.throughSeq ?? 0)
        && checkpoint.afterSeq !== current.cursor && checkpoint.manualStartSeq > Math.max(current.cursor, checkpoint.afterSeq)
        && checkpoint.throughSeq > checkpoint.manualStartSeq)
        current.sleepLease = { phase: 'parked', afterSeq: checkpoint.afterSeq, throughSeq: checkpoint.throughSeq };
}

export const candidateError = (e: unknown) => e instanceof ApiError && ['CANDIDATE_CHANGED', 'CANDIDATE_UNAVAILABLE', 'INSPECTION_SOURCE_UNAVAILABLE'].includes(e.code) ? e.code : undefined;

/** Scheduler death never makes an uncertain mutation eligible for replay. */
export class TaskScheduler {
    private fenced = false;
    /** Synchronous with shutdown. Never wait for the models to finish their turns. */
    fenceDispatch() { this.fenced = true; }
    private readonly work = new Map<string, Promise<void>>();
    private readonly failedContinuationNextCheck = new Map<string, number>();
    private readonly backgroundObserveNextCheck = new Map<string, number>();
    constructor(readonly queue: TaskQueue, private executor: QueueExecutor, private workerID?: string) {}
    private start(task: QueueTask, action: () => Promise<void>) {
        const work = action().finally(() => { this.work.delete(task.id); });
        // A later synchronous queue failure can prevent dispatch/reconcile from
        // returning this promise. Keep its rejection observable by callers that
        // receive it without letting an abandoned flight escape the scheduler.
        void work.catch(() => {});
        this.work.set(task.id, work);
        return work;
    }
    async reviewEvidence(task: QueueTask, signal?: AbortSignal) {
        if (task.workerID !== this.workerID) throw new ApiError('SCOPE_DENIED', 403);
        const observation = await this.executor.observe(task, signal);
        signal?.throwIfAborted();
        if (observation.externalRunning || observation.archiveConfirmed || observation.archived || !observation.reviewTurn) return;
        return { ...observation.reviewTurn, through: observation.cursor };
    }
    async refreshForSupplement(task: QueueTask) {
        // An in-flight observation may have snapshotted the session before
        // turn-start. Let it finish and refresh only this input from its cursor.
        const active = this.work.get(task.id);
        if (active) await active;
        const current = active ? this.queue.taskById(task.id) : task;
        if (current?.state === 'running' && current.fingerprint === task.fingerprint)
            await Promise.all(this.reconcile([current]));
    }
    reconcile(tasks = this.queue.hotTasks(), schedulers?: Record<string, { lastSeen: number }>, background = false) {
        if (this.workerID) {
            const now = Date.now();
            const previous = schedulers?.[this.workerID]?.lastSeen;
            const hasWaiting = tasks.some(t => t.workerID === this.workerID && ['queued', 'waiting-resource'].includes(t.state));
            // Only rewrite the ledger for scheduler presence on initial registration or while
            // this worker owns waiting tasks whose reservation other workers must respect.
            const needsRefresh = previous === undefined
                || ((hasWaiting || !background) && (now < previous || now - previous >= 5_000));
            if (needsRefresh) {
                this.queue.noteScheduler(this.workerID);
            }
        }
        const now = Date.now();
        const work: Promise<void>[] = [];
        for (const task of tasks) {
            const link = continuableTask(task) ? continuationLink(this.queue, task, task.turnID) : undefined;
            const confirmedWhileParked = task.sleepLease?.phase === 'parked' && interruptedTask(task) && Boolean(link?.confirmed);
            const continueFromFailed = recoverableFailedTask(task) && Boolean(link);
            if ((!occupiesSlot(task) && task.state !== 'canceling' && !confirmedWhileParked && !continueFromFailed)
                || this.workerID && task.workerID !== this.workerID || this.work.has(task.id)) continue;
            if (continueFromFailed && background) {
                const retryAt = this.failedContinuationNextCheck.get(`${task.id}:${task.turnID}`);
                if (retryAt !== undefined && now < retryAt) continue;
            }
            if (background && !continueFromFailed) {
                const retryAt = this.backgroundObserveNextCheck.get(task.id);
                if (retryAt !== undefined && now < retryAt) continue;
            }
            // A different live dispatcher may be between its durable claim and send.
            if (task.state === 'preparing' && alive(task.ownerPID)) continue;
            if (!task.dispatched && task.state !== 'canceling') {
                this.queue.update(task.id, t => { if (!t.dispatched && t.state === 'preparing') { t.state = 'queued'; t.reason = 'dispatcher_recovered'; } });
                continue;
            }
            work.push(this.start(task, () => this.observe(task, continueFromFailed, background)));
        }
        return work;
    }
    private noteBackgroundObserveBackoff(taskId: string, delayMs: number) {
        if (delayMs <= 0) {
            this.backgroundObserveNextCheck.delete(taskId);
            return;
        }
        this.backgroundObserveNextCheck.set(taskId, Date.now() + delayMs);
        if (this.backgroundObserveNextCheck.size > 1024) {
            this.backgroundObserveNextCheck.delete(this.backgroundObserveNextCheck.keys().next().value!);
        }
    }
    private noteFailedContinuationBackoff(linkKey: string, task: QueueTask, continued: boolean) {
        if (continued) {
            this.failedContinuationNextCheck.delete(linkKey);
            return;
        }
        const ageMs = Math.max(0, Date.now() - (task.finishedAt ?? task.createdAt));
        this.failedContinuationNextCheck.set(linkKey, Date.now() + (ageMs < 10 * 60_000 ? 5_000 : 60_000));
        if (this.failedContinuationNextCheck.size > 1024) {
            this.failedContinuationNextCheck.delete(this.failedContinuationNextCheck.keys().next().value!);
        }
    }
    private async observe(task: QueueTask, continueFromFailed = false, background = false) {
        let writing = false;
        const linkKey = continueFromFailed && task.turnID ? `${task.id}:${task.turnID}` : undefined;
        try {
            const observation = await this.executor.observe(task);
            if (linkKey) this.noteFailedContinuationBackoff(linkKey, task, Boolean(observation.turnContinued));
            // The continuous observer already keeps the live cursor in memory.
            // A dispatched turn replays from its durable send seq after restart.
            // Checkpoint a long stream once per page, never defer a transition,
            // a result boundary, a lease, or a foreground refresh.
            if (background && task.state === 'running' && task.dispatched && !task.legacy && !task.sleepLease
                && task.seq && task.messageID && task.turnID && !task.reason && !task.failureKind
                && task.retryable === undefined && !task.retryAt && !task.failureActions
                && observation.process === 'running' && observation.outcome === 'running'
                && !observation.externalRunning && !observation.turnContinued && !observation.candidateError
                && !observation.sleeping && !observation.idleCheckpoint && !observation.failureKind
                && !observation.pendingInput && !observation.failureCode && !observation.failureActions
                && observation.retryable === undefined && !observation.retryAt
                && observation.turnID === task.turnID && observation.seq === task.seq && observation.messageID === task.messageID
                && observation.resultCommit === task.resultCommit && observation.worktreeDirty === task.worktreeDirty
                && observation.startedAt === task.startedAt && observation.endedAt === task.endedAt
                && observation.cursor >= task.cursor && observation.cursor - task.cursor < 100) return;
            writing = true;
            const current = this.queue.update(task.id, (current, tasks) => {
                if (!sameLease(task, current)) return;
                if (terminalTask(current)) {
                    // Only advance a settled recoverable failure through its durable continuation link
                    // once a verified successor turn has actually started.
                    if (!continueFromFailed || !recoverableFailedTask(current) || !observation.turnContinued
                        || !observation.turnID || observation.turnID === current.turnID) return;
                }
                // A sleeping owner has exited by design. An incomplete history
                // cannot prove the original send failed or advance its cursor.
                if (current.state !== 'canceling' && current.dispatched && !current.legacy
                    && observation.sleeping && observation.process === 'stopped'
                    && (!observation.outcome || observation.outcome === 'running')) return;
                // A parked send may only settle the exact confirmed terminal turn, never begin execution here.
                if (current.sleepLease?.phase === 'parked' && current.state !== 'canceling'
                    && (!observation.turnContinued || observation.outcome !== 'completed' || observation.externalRunning)) return;
                if (!observation.candidateError) parkInterruptedSend(task, current, tasks, observation);
                if (observation.turnContinued || observation.outcome === 'completed') {
                    delete current.failureKind; delete current.retryable; delete current.retryAt; delete current.failureActions;
                }
                if (observation.failureKind) current.failureKind = observation.failureKind as QueueTask['failureKind'];
                if (observation.retryable !== undefined) current.retryable = observation.retryable;
                if (observation.retryAt) current.retryAt = observation.retryAt;
                if (observation.failureActions?.length) current.failureActions = observation.failureActions as QueueTask['failureActions'];
                current.resultCommit = observation.resultCommit; current.worktreeDirty = observation.worktreeDirty;
                current.cursor = observation.cursor;
                current.seq ??= observation.seq; current.messageID ??= observation.messageID;
                if (observation.turnID && (current.turnID === undefined || observation.turnContinued)) {
                    current.turnID = observation.turnID;
                    if (current.workspaceID && observation.turnContinued) {
                        current.startedAt = observation.startedAt;
                        current.endedAt = observation.endedAt;
                    }
                }
                if (continueFromFailed && observation.turnContinued) delete current.finishedAt;
                if (current.workspaceID) {
                    current.startedAt ??= observation.startedAt;
                    current.endedAt ??= observation.endedAt;
                }
                // Cancellation requires exit evidence, not an old turn-end event.
                if (current.state === 'canceling') {
                    // The status query must itself have checked the frozen cancellation target.
                    if (task.state === 'canceling' && observation.process === 'stopped') {
                        current.state = 'cancelled'; current.finishedAt = Date.now(); current.reason = 'execution_stopped';
                    }
                } else if (observation.candidateError) {
                    current.state = 'failed'; current.reason = observation.candidateError; current.finishedAt = Date.now();
                } else if (current.legacy && observation.staleStoppedTurn && !observation.pendingInput) {
                    // A legacy lease bound to an already-confirmed stopped turn from an exited process
                    // must release its slot instead of holding machine/checkout locks indefinitely.
                    current.state = 'failed'; current.reason = 'process_stopped_without_result'; current.finishedAt = Date.now();
                } else if (observation.outcome && observation.outcome !== 'running' && !observation.externalRunning) {
                    const sessionCanContinue = observation.process === 'running'
                        || observation.sleeping === true
                        || observation.process === 'unknown' && observation.dispatchable === true;
                    const failureReason = failureReasonOf(observation);
                    // Keep the workspace available after a quota failure until a follow-up has actually been accepted.
                    const queuedContinuation = observation.idleQuotaFailure && tasks.some(other => other.grantID === current.grantID
                        && other.sessionID === current.sessionID && other.order > current.order && !other.dispatched
                        && (other.state === 'queued' || other.state === 'waiting-resource'));
                    const recoveredFailure = observation.outcome === 'failed' && sessionCanContinue && (observation.laterTurnCompleted || queuedContinuation);
                    if (observation.outcome === 'cancelled' && sessionCanContinue) {
                        current.state = 'blocked'; current.reason = 'turn_interrupted_awaiting_user';
                    } else if (observation.outcome === 'partial' && observation.verificationRequired && sessionCanContinue) {
                        current.state = 'blocked'; current.reason = 'verification_required_awaiting_user';
                    } else if (observation.outcome === 'failed' && failureReason && sessionCanContinue && !recoveredFailure) {
                        current.state = 'blocked'; current.reason = failureReason;
                    } else if (!['completed', 'partial'].includes(observation.outcome) && observation.process !== 'stopped' && !recoveredFailure) {
                        // An unconfirmed process keeps the legacy blocked reason so it is never
                        // advertised as a manual continuation target.
                        current.state = 'blocked';
                        current.reason = 'turn_ended_process_unconfirmed';
                    } else {
                        current.state = observation.outcome === 'partial' ? 'failed' : observation.outcome;
                        current.finishedAt = Date.now();
                        current.reason = observation.outcome === 'partial' ? (failureReason ?? 'partial_success')
                            : observation.outcome === 'failed' ? (failureReason ?? 'turn_failed')
                            : undefined;
                        current.checkoutDigest = observation.checkoutDigest; current.testResult = observation.testResult;
                    }
                } else if (observation.externalRunning && !current.legacy) {
                    current.state = 'blocked'; current.reason = 'external_turn_running';
                } else if (observation.process === 'stopped') {
                    current.state = 'failed'; current.reason = 'process_stopped_without_result'; current.finishedAt = Date.now();
                } else if (current.seq !== undefined || current.legacy && (observation.outcome === 'running' || observation.pendingInput)) {
                    current.state = 'running'; current.reason = undefined;
                    delete current.failureKind; delete current.retryable; delete current.retryAt; delete current.failureActions;
                }
                else { current.state = 'blocked'; current.reason = 'dispatch_receipt_unknown'; }
            });
            writing = false;
            if (terminalTask(current) || current.state !== task.state || current.cursor !== task.cursor) {
                this.noteBackgroundObserveBackoff(task.id, 0);
            } else if (current.state === 'blocked') {
                this.noteBackgroundObserveBackoff(task.id, 5_000);
            } else if (background) {
                this.noteBackgroundObserveBackoff(task.id, 1_000);
            }
            if (current.state === 'canceling' && observation.process !== 'stopped') await this.requestStop(current);
        } catch (e) {
            // Never turn a failed checkpoint write into a failed send
            // using the sleeping owner's exit as a fallback.
            if (writing || e instanceof QueueLedgerError) throw e;
            if (linkKey) this.noteFailedContinuationBackoff(linkKey, task, false);
            else this.noteBackgroundObserveBackoff(task.id, 5_000);
            // The local process owner may still attest exit after grant revocation; it
            // does not disclose content or regain dispatch authority.
            let stopped = false; try { stopped = await this.executor.stopped?.(task) ?? false; } catch { /* Unknown keeps the lease. */ }
            this.queue.update(task.id, t => {
                if (terminalTask(t) || !sameLease(task, t) || t.state === 'canceling' && task.state !== 'canceling') return;
                if (stopped) {
                    t.state = t.state === 'canceling' ? 'cancelled' : 'failed';
                    t.finishedAt = Date.now();
                    t.reason = 'execution_stopped';
                } else t.reason = observeRevoked(e) ? 'authorization_revoked_execution_unconfirmed' : 'observation_unavailable';
            });
        }
    }
    dispatch(checking: () => readonly LegacyCheck[] = () => []) {
        const work: Promise<void>[] = [];
        if (this.fenced) return work;
        // Ledger capacity bounds a tick; an absent machine ceiling must not impose 2/4.
        for (let n = 0; n < 1000; n++) {
            const start = performance.now();
            const task = this.queue.claim(this.workerID, checking());
            if (!task) break;
            const stages = { claimMs: Math.round(performance.now() - start) };
            work.push(this.start(task, () => traceJob(hash(task.requestID).slice(0, 16), undefined,
                () => this.send(task, checking, stages), 'prepare', stages)));
        }
        return work;
    }
    private async send(task: QueueTask, checking: () => readonly LegacyCheck[], stages: Record<string, number>) {
        try {
            const start = performance.now();
            await this.executor.authorize(task);
            stages.authorizeMs = Math.round(performance.now() - start);
            await this.executor.consolidateQueuedSupplements?.(task);
            const observing = performance.now();
            let before = await this.executor.observe(task);
            stages.observeMs = Math.round(performance.now() - observing);
            if (this.fenced) throw new DispatchSkipped();
            if (before.archiveConfirmed) return this.failBeforeDispatch(task, 'session_archived');
            const holdForReview = () => {
                if (before.externalRunning || !(before.manualTurnCompletedAfterAdmission || before.manualTurnInterruptedAfterAdmission)) return false;
                this.queue.update(task.id, t => {
                    if (t.state !== 'preparing' || t.dispatched) return;
                    t.state = 'blocked';
                    t.reason = before.manualTurnCompletedAfterAdmission
                        ? 'manual_turn_completed_review_required'
                        : 'manual_turn_interrupted_review_required';
                    delete t.notBefore;
                });
                return true;
            };
            if (holdForReview()) return;
            if (before.manualSleeping) {
                this.queue.update(task.id, t => {
                    if (t.state !== 'preparing' || t.dispatched) return;
                    t.state = 'waiting-resource';
                    t.reason = 'session_sleeping';
                    t.notBefore = Date.now() + 2000;
                });
                return;
            }
            if (before.process === 'stopped') {
                if (!this.executor.resume) return this.failBeforeDispatch(task, 'session_resume_unavailable');
                // The exited process owns all turns through this cursor. Keep that
                // boundary if the dispatcher restarts before the new input is sent.
                task = this.queue.update(task.id, current => {
                    if (current.state === 'preparing' && !current.dispatched) {
                        current.reason = 'session_resuming';
                        current.cursor = before.cursor;
                    }
                });
                if (task.state !== 'preparing' || task.dispatched) return;
                if (await this.executor.resume(task) !== task.sessionID) return this.failBeforeDispatch(task, 'session_resume_failed');
                await this.executor.authorize(task);
                before = await this.executor.observe(task);
                if (before.archiveConfirmed) return this.failBeforeDispatch(task, 'session_archived');
                if (holdForReview()) return;
                if (before.process !== 'running') return this.failBeforeDispatch(task, 'session_resume_unconfirmed');
            }
            if (before.archived || before.externalRunning || !(before.process === 'running' || before.process === 'unknown' && before.dispatchable === true)) {
                this.queue.update(task.id, t => {
                    if (t.state !== 'preparing') return;
                    t.state = 'waiting-resource';
                    t.reason = before.archived ? 'session_archived' : before.externalRunning ? 'session_turn' : 'session_process_unknown';
                    t.notBefore = Date.now() + 1000;
                });
                return;
            }
            // The worker still has to acquire its workspace and revalidate the grant.
            // Keep cancellation and recovery possible until the actual transport call.
            const dispatch: Dispatch = send => {
                if (this.fenced || !this.queue.beginDispatch(task.id, checking())) throw new DispatchSkipped();
                stages.toSendMs = Math.round(performance.now() - start);
                return send();
            };
            const executor = this.executor;
            const sent = 'prepareAndSend' in executor
                ? await executor.prepareAndSend(task, dispatch)
                : await dispatch(() => executor.send({ ...task, dispatched: true }));
            this.queue.update(task.id, t => { t.seq = sent.seq; t.messageID = sent.id; if (t.state === 'preparing') t.state = 'running'; });
        } catch (e) {
            if (e instanceof DispatchSkipped) {
                if (this.fenced) this.queue.update(task.id, current => {
                    if (current.state === 'preparing' && !current.dispatched) {
                        current.state = 'queued'; current.reason = 'dispatcher_recovered';
                    }
                });
                return;
            }
            const invalidCandidate = candidateError(e);
            const denied = preDispatchDenied(e);
            this.queue.update(task.id, t => {
                if (terminalTask(t) || t.state === 'canceling') return;
                if (!t.dispatched && invalidCandidate) { t.state = 'failed'; t.reason = invalidCandidate; t.finishedAt = Date.now(); }
                else if (!t.dispatched && grantRevoked(e)) { t.state = 'failed'; t.reason = 'authorization_revoked'; t.finishedAt = Date.now(); }
                else if (!t.dispatched && denied) { t.state = 'failed'; t.reason = denied; t.finishedAt = Date.now(); }
                else if (!t.dispatched) { t.state = 'queued'; t.reason = e instanceof ApiError && /^[A-Z][A-Z0-9_]{0,95}$/.test(e.code) ? `execution_unavailable:${e.code}` : 'execution_unavailable'; t.notBefore=Date.now()+3000; }
                else { t.state = 'blocked'; t.reason = 'dispatch_receipt_unknown'; }
            });
            if (e instanceof QueueLedgerError) throw e;
        }
    }
    private failBeforeDispatch(task: QueueTask, reason: string) {
        this.queue.update(task.id, current => {
            if (current.state !== 'preparing' || current.dispatched) return;
            current.state = 'failed';
            current.reason = reason;
            current.finishedAt = Date.now();
        });
    }
    async tick() {
        const observed = this.reconcile();
        await Promise.all([...observed, ...this.dispatch()]);
        if (observed.length) await Promise.all(this.dispatch());
    }
    async drain() { await Promise.allSettled(this.work.values()); }
    private async requestStop(task: QueueTask) {
        const result = await this.executor.stop(task);
        const reason = result === 'target-unverified' ? 'cancel_target_unverified'
            : result === 'unconfirmed' ? 'cancel_stop_unconfirmed' : 'cancel_waiting_for_exit';
        if (task.reason !== reason) this.queue.update(task.id, current => {
            if (current.state === 'canceling') current.reason = reason;
        });
    }
    async cancel(grantID: string, sessionID: string, mutationID: string, requestID?: string, queuedOnly?: true) {
        const tasks = this.queue.cancel(grantID, sessionID, mutationID, requestID, queuedOnly);
        if (queuedOnly) return tasks;
        for (const task of tasks) {
            if (task.state !== 'canceling') continue;
            try { await this.requestStop(task); } catch (error) {
                if (error instanceof QueueLedgerError) throw error;
                // The intent and lease survive an unavailable owner.
            }
        }
        return tasks;
    }
}
