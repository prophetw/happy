import { join } from 'node:path';
import type { z } from 'zod';
import { hash, Journal, type RecordEntry } from '../journal';
import type { Transport, TransportSession } from '../relay';
import { obj } from '../sessionRead';
import { projectQuestion } from './question';
import { canonicalBody } from './auth';
import { ApiError, type Connection, type sendSchema } from './schema';
import type { LegacyCheck, TaskQueue, Workspace } from './taskQueue';
import { continuableTask, manualReview, terminalTask, type QueueTask } from './taskQueue';
import { claimContinuation, continuationLink, oldEndStateForTask, verifyManualTurn } from './turnContinuation';
import { appendTaskCloseoutInstruction, executionIdentity, withWorkspaceAccess } from './taskWorkspaces';

const ALLOWED_AGENT_EVENTS = new Set(['ready', 'message', 'switch', 'permission-mode-changed']);

type Entry = RecordEntry & {
    sessionID: string; sendRequestID: string; targetTurnID?: string; authorization: string;
    state: 'sending' | 'delivered' | 'queued' | 'pending' | 'failed'; reason?: string;
    mergedIntoTaskID?: string;
    continuation?: true;
    form?: { inputID: string; revision: string };
};

/** The machine ledger is shared across Worker handoffs. Keep supplemental
 * receipts separate from the scheduler's send journal: an injection must never
 * look like another user message to Relay reconciliation or a previous Worker. */
export class TurnSteering {
    private journal: Journal<Entry>;
    constructor(private queue: TaskQueue, private transport: Transport, private grant: Connection,
        private authorization: string, private check: () => Promise<void>,
        private session: (id: string) => Promise<TransportSession>, private checking: () => readonly LegacyCheck[],
        private validateContinuationModel?: (agent: string, model: string, speed?: 'standard' | 'fast') => Promise<boolean>,
        private machineName?: string) {
        this.journal = new Journal(join(queue.directory, 'turn-steer', hash(grant.clientID + '\n' + grant.id)));
    }

    private receipt(entry: Entry) {
        const { requestID, sessionID, sendRequestID, targetTurnID, reason: deliveryReason } = entry;
        const base = { requestID, sessionID, sendRequestID, targetTurnID, deliveryReason, ...(entry.form && { inputID: entry.form.inputID }) };
        // Preserve the original queueID for pre-existing steer_turn_unavailable tasks consolidated
        // after admission so legacy TestLoop collectors settle them cleanly without binding errors.
        const existingTask = entry.state === 'queued' || entry.state === 'pending'
            ? this.queue.taskByRequest(this.grant.id, requestID) : undefined;
        if (existingTask?.reason === 'merged_into_target_send') {
            if (existingTask.sessionID !== sessionID || existingTask.authorization !== entry.authorization)
                throw new ApiError('REQUEST_ID_CONFLICT', 409);
            return { ...base, ...this.queue.receipt(existingTask, this.checking()), deliveryState: 'queued', deliveryReason: 'merged_into_target_send' };
        }
        if (entry.state === 'queued' && entry.reason === 'merged_into_queued_send') {
            const target = this.queue.taskByRequest(this.grant.id, sendRequestID);
            if (target) {
                if (target.sessionID !== sessionID || target.authorization !== entry.authorization)
                    throw new ApiError('REQUEST_ID_CONFLICT', 409);
                return { ...base, ...this.queue.receipt(target, this.checking()), requestID, deliveryState: 'queued', deliveryReason: 'merged_into_queued_send' };
            }
        }
        // The queue commit may have succeeded just before a process crash.
        if (existingTask) {
            if (existingTask.sessionID !== sessionID || existingTask.authorization !== entry.authorization)
                throw new ApiError('REQUEST_ID_CONFLICT', 409);
            return { ...base, ...this.queue.receipt(existingTask, this.checking()), deliveryState: 'queued' };
        }
        if (entry.state === 'delivered') return { ...base, state: 'confirmed', deliveryState: 'delivered', turnID: targetTurnID };
        if (entry.state === 'failed') return { ...base, state: 'failed', deliveryState: 'failed' };
        return { ...base, state: 'unknown', deliveryState: 'pending', deliveryReason: 'steer_unconfirmed' };
    }

    /** Consolidate any pre-existing undispatched steer_turn_unavailable queued tasks targeting targetTask. */
    static consolidateLegacyOverlaps(
        queue: TaskQueue,
        grantClientID: string,
        targetTask: { id: string; grantID: string; sessionID: string; requestID: string; authorization: string },
    ): void {
        const journal = new Journal<Entry>(join(queue.directory, 'turn-steer', hash(grantClientID + '\n' + targetTask.grantID)));
        const candidates = queue.hotTasks().filter(other =>
            other.id !== targetTask.id
            && !other.legacy
            && !other.dispatched
            && other.grantID === targetTask.grantID
            && other.sessionID === targetTask.sessionID
            && other.authorization === targetTask.authorization
            && ['queued', 'waiting-resource'].includes(other.state));
        for (const other of candidates) {
            const entry = journal.get(other.requestID);
            if (!entry || entry.sessionID !== targetTask.sessionID || entry.authorization !== targetTask.authorization
                || entry.sendRequestID !== targetTask.requestID || entry.reason !== 'steer_turn_unavailable') continue;
            const merged = queue.consolidateQueuedSupplement(targetTask.id, other.id);
            if (merged) {
                journal.save({ ...entry, state: 'queued', reason: 'merged_into_queued_send', mergedIntoTaskID: targetTask.id });
            }
        }
    }

    private save(entry: Entry, state: Entry['state'], reason?: string) {
        this.journal.save({ ...entry, state, reason });
        return this.receipt({ ...entry, state, reason });
    }

    private async rpc(entry: Entry, session: TransportSession, beforeSend: () => Promise<void>, text?: string, answer?: z.infer<typeof sendSchema>['answer']) {
        const binding = { version: 1, requestID: hash(this.grant.clientID + '\n' + this.grant.id + '\n' + entry.requestID),
            sessionID: entry.sessionID, messageID: entry.messageID, seq: entry.seq, turnID: entry.targetTurnID };
        if (entry.form) {
            if (!this.transport.communication) return;
            const target = { ...binding, ...entry.form };
            const reply = await this.transport.communication(session, { ...target, kind: 'dot-form',
                operation: answer ? 'answer' : 'receipt', ...(answer && { answers: answer.answers }) }, beforeSend);
            if (Object.entries(target).some(([key, value]) => reply[key] !== value)) return;
            if (reply.state === 'delivered') return 'delivered';
            if (reply.state === 'failed') return 'form_unavailable';
            return;
        }
        const reply = await this.transport.steer!(session, { ...binding, operation: text === undefined ? 'receipt' : 'steer',
            ...(text !== undefined ? { text } : {}) }, beforeSend);
        if (Object.entries(binding).some(([key, value]) => reply[key] !== value)) return;
        if (reply.state === 'delivered') return 'delivered';
        if (reply.state === 'unsupported' && reply.reason === 'steer_unsupported') return 'steer_unsupported';
        if (reply.state === 'failed' && ['steer_rejected', 'steer_target_changed', 'steer_conflict'].includes(String(reply.reason)))
            return String(reply.reason);
        return undefined;
    }

    async lookup(requestID: string, signal?: AbortSignal) {
        const entry = this.journal.get(requestID);
        if (!entry) return;
        if (entry.machineID !== this.grant.machineID || entry.authorization !== this.authorization) throw new ApiError('SCOPE_DENIED', 403);
        if (entry.continuation && entry.state === 'sending' && entry.targetTurnID) {
            const task = this.queue.taskByRequest(this.grant.id, entry.sendRequestID);
            const link = task && continuationLink(this.queue, task, entry.targetTurnID);
            if (link?.operationID === entry.requestID) {
                if (link.confirmed) return this.save(entry,'delivered','continuation_confirmed');
                const session = await this.session(entry.sessionID);
                let cursor = entry.cursor!;
                for (let i = 0; i < 100; i++) {
                    signal?.throwIfAborted();
                    const page = await this.transport.messages(session, cursor, 100, signal);
                    if (page.messages.some(row => row.localId === 'automation:' + link.localID && obj(row.content).role === 'user'))
                        return this.save(entry,'delivered','continuation_submitted');
                    if (!page.hasMore || !page.messages.length) break;
                    cursor = page.messages.at(-1)!.seq;
                }
            }
            return this.receipt(entry);
        }
        if ((entry.state === 'sending' || entry.state === 'pending') && !entry.reason && (entry.form ? this.transport.communication : this.transport.steer)) {
            // Read-only even after a restart, timeout, or turn change. A late
            // unsupported answer does not authorize another mutation here.
            let outcome;
            try { outcome = await this.rpc(entry, await this.session(entry.sessionID), this.check); }
            catch { /* keep the original unknown receipt */ }
            // A sending claim can still be falling back to the queue in another
            // Worker. Only pending without a queue reason proves the original
            // send has finished without choosing that path.
            if (outcome && (outcome !== 'steer_unsupported' || entry.state === 'pending'))
                return outcome === 'delivered' ? this.save(entry, 'delivered') : this.save(entry, 'failed', outcome);
        }
        return this.receipt(entry);
    }

    // Reconnect emits an agent event and service messages before the first
    // resumed input. A sequence change alone does not imply a different turn.
    private async unchangedTurn(session: TransportSession, cursor: number, turnID: string) {
        if (session.seq < cursor) return false;
        if (session.seq === cursor) return true;
        const page = await this.transport.messages(session, cursor, 100);
        if (page.hasMore) return false;
        for (const row of page.messages) {
            if (row.seq !== ++cursor) return false;
            const record = obj(row.content), content = obj(record.content);
            if (record.role === 'agent' && content.type === 'event') {
                const dataType = obj(content.data).type;
                if (content.data === undefined || (typeof dataType === 'string' && ALLOWED_AGENT_EVENTS.has(dataType))) continue;
                return false;
            }
            const event = obj(content.ev);
            if (record.role !== 'session' || content.role !== 'agent'
                || !(event.t === 'service' || event.t === 'turn-end' && content.turn === turnID)) return false;
        }
        // The messages read may already include another verified service event.
        return cursor >= session.seq;
    }

    private async continueTurn(entry: Entry, body: z.infer<typeof sendSchema>, task: QueueTask | undefined,
        workspace: Workspace | undefined, wake?: (t: QueueTask) => Promise<boolean>) {
        const previous = this.journal.get(entry.requestID);
        if (previous) {
            if (previous.fingerprint !== entry.fingerprint) throw new ApiError('REQUEST_ID_CONFLICT', 409);
            return this.lookup(entry.requestID);
        }
        const reject = (reason = 'steer_target_changed') => {
            if (!this.journal.claim({ ...entry, state: 'failed', reason })) {
                if (this.journal.get(entry.requestID)?.fingerprint !== entry.fingerprint) throw new ApiError('REQUEST_ID_CONFLICT', 409);
                return this.lookup(entry.requestID);
            }
            return this.receipt({ ...entry, state: 'failed', reason });
        };
        if (!task || !continuableTask(task) || task.turnID !== body.turnID || task.sessionID !== entry.sessionID
            || task.workerID !== this.grant.workerID || task.authorization !== entry.authorization
            || !workspace || workspace.id !== task.workspaceID || workspace.grantID !== task.grantID
            || workspace.retirement || workspace.execution.candidate || workspace.sessionID !== task.sessionID) return reject();
        if (this.queue.hotTasks().some(other => other.id !== task.id && other.sessionID === task.sessionID && !other.legacy
            && (manualReview(other) || (!other.dispatched && !terminalTask(other) && other.order < task.order))))
            return reject('hosted_task_review_pending');
        const prior = continuationLink(this.queue, task, task.turnID);
        if (prior) {
            await this.lookup(prior.operationID);
            return reject('continuation_already_requested');
        }
        const session = await this.session(entry.sessionID);
        const meta = obj(session.metadata);
        if (meta.path !== workspace.cwd || meta.happyTask && obj(meta.happyTask).taskId !== workspace.id
            || workspace.resolvedOptions && meta.flavor !== obj(workspace.resolvedOptions).agent) return reject();
        const agent = typeof meta.flavor === 'string' ? meta.flavor : undefined;
        if (body.speed && (agent !== 'codex' || obj(meta.codexCapabilities).turnSpeed !== true))
            return reject('continuation_model_denied');
        const targetModel = body.model ?? meta.currentModelCode ?? obj(workspace?.resolvedOptions).model;
        if ((body.model || body.speed) && (typeof targetModel !== 'string' || !agent || !this.validateContinuationModel
            || !await this.validateContinuationModel(agent, targetModel, body.speed).catch(() => false)))
            return reject('continuation_model_denied');
        const confirmed = body.delivery === 'confirm' ? { turnID: body.confirmTurnID!, seq: body.confirmSeq! } : undefined;
        if (confirmed) {
            if (!await verifyManualTurn(this.transport, session, task, confirmed, { oldEndState: oldEndStateForTask(task), allowActive: true }))
                return reject('continuation_unverified');
        } else {
            if (oldEndStateForTask(task) === 'stopped' && !await this.unchangedTurn(session, task.cursor, task.turnID))
                return reject('continuation_unverified');
            if (wake && !await wake(task)) return reject('continuation_wake_unavailable');
        }
        return withWorkspaceAccess(this.queue, workspace.id, async () => {
            await this.check();
            const current = await this.session(entry.sessionID);
            const now = obj(current.metadata);
            if (now.path !== workspace.cwd || now.flavor !== meta.flavor
                || obj(now.happyTask).taskId !== obj(meta.happyTask).taskId
                || ['codexThreadId', 'claudeSessionId', 'agyConversationId', 'agyAcpSessionId', 'codebuddySessionId']
                    .some(key => meta[key] && now[key] !== meta[key])) return reject();
            if (current.seq !== session.seq) {
                const oldEndState = oldEndStateForTask(task);
                if (confirmed || !['partial', 'failed', 'stopped'].includes(oldEndState)
                    || !await this.unchangedTurn(current, session.seq, task.turnID)) return reject('continuation_unverified');
                await this.check();
            }
            entry.continuation = true;
            entry.cursor = task.cursor;
            entry.state = 'sending';
            if (!this.journal.claim(entry)) {
                if (this.journal.get(entry.requestID)?.fingerprint !== entry.fingerprint) throw new ApiError('REQUEST_ID_CONFLICT', 409);
                return this.lookup(entry.requestID);
            }
            const link = claimContinuation(this.queue, task, entry.requestID, this.grant.machineID, confirmed);
            if (!link) return this.save(entry, 'failed', 'steer_target_changed');
            if (confirmed) return this.save(entry, 'delivered', 'continuation_confirmed');
            try {
                const identity = this.machineName ? executionIdentity(this.machineName, workspace.cwd) : '';
                const sendText = appendTaskCloseoutInstruction(body.text, {
                    skip: Boolean(workspace?.permanentReclaim || workspace?.execution.candidate || (workspace && !['legacy', 'worktree'].includes(workspace.execution.mode))),
                });
                const sent = await this.transport.send(current, link.localID!, sendText + identity, body.model, body.speed);
                if (sent.seq > task.cursor && sent.id) return this.save(entry, 'delivered', 'continuation_submitted');
            } catch { /* Only the persisted Relay localId can resolve a lost response. */ }
            return this.receipt(entry);
        });
    }

    async send(sessionID: string, body: z.infer<typeof sendSchema>, workspace?: Workspace, wake?: (task: QueueTask) => Promise<boolean>) {
        const { requestID, text, turnID, sendRequestID } = body;
        if (!sendRequestID) throw new ApiError('INVALID_REQUEST');
        const workspaceID = workspace?.id;
        const target = this.queue.taskByRequest(this.grant.id, sendRequestID);
        const entry: Entry = { requestID, method: 'sessions.send', sessionID, machineID: this.grant.machineID,
            sendRequestID, targetTurnID: turnID ?? target?.turnID, authorization: this.authorization,
            seq: target?.seq, messageID: target?.messageID, fingerprint: hash(canonicalBody({ sessionID, ...body })), state: 'pending' };
        const turnOnly = body.delivery === 'turn-only' || body.delivery === 'answer';
        if (body.answer) entry.form = { inputID: body.answer.inputID, revision: body.answer.revision };
        if (body.delivery === 'continue' || body.delivery === 'confirm')
            return this.continueTurn(entry, body, target ?? undefined, workspace, wake);
        if (!target || target.legacy || target.endedAt || target.workerID !== this.grant.workerID || target.sessionID !== sessionID
            || target.authorization !== this.authorization || target.workspaceID !== workspaceID
            || !['queued','waiting-resource','preparing','running'].includes(target.state)
            || turnOnly && (!turnID || !target.dispatched || target.state !== 'running' || !target.seq || !target.messageID)
            || turnID && target.turnID !== turnID) {
            entry.state = 'failed'; entry.reason = 'steer_target_changed';
            entry.targetTurnID = turnID;
        }
        let session: TransportSession | undefined;
        let foldIntoQueued = false;
        if (entry.state !== 'failed') {
            if (body.delivery === 'queue') entry.reason = 'requested_queue';
            else if (target && !target.dispatched && ['queued', 'waiting-resource'].includes(target.state)
                && !entry.targetTurnID && !entry.seq) {
                foldIntoQueued = true;
            } else {
                session = await this.session(sessionID);
                const metadata = obj(session.metadata);
                const agent = obj(workspace?.resolvedOptions).agent;
                if (workspace && (metadata.path !== workspace.cwd || agent && metadata.flavor !== agent)) {
                    entry.state = 'failed'; entry.reason = 'steer_target_changed';
                } else if (entry.form) {
                    const state = obj(session.agentState);
                    const match = Object.entries(obj(state.communications)).some(([id, raw]) =>
                        hash(id) === entry.form!.inputID && !Object.hasOwn(obj(state.completedCommunications), id)
                        && obj(raw).toolUseId === id && obj(raw).turnId === turnID
                        && projectQuestion(id, raw)?.revision === entry.form!.revision);
                    if (!match || metadata.flavor !== 'codex' || !this.transport.communication) {
                        entry.state = 'failed'; entry.reason = 'form_unavailable';
                    } else entry.state = 'sending';
                } else if (!this.transport.steer || metadata.dotSteerVersion !== 1) entry.reason = 'steer_unsupported';
                else if (!entry.targetTurnID || !entry.messageID || !entry.seq) entry.reason = 'steer_turn_unavailable';
                else entry.state = 'sending';
            }
        }
        await this.check();
        if (!this.journal.claim(entry)) {
            const previous = this.journal.get(requestID)!;
            if (entry.fingerprint !== previous.fingerprint) throw new ApiError('REQUEST_ID_CONFLICT', 409);
            // A second Worker can receive a duplicate offer while the first
            // is connecting. Never let it release the next send ahead of us.
            if (previous.state === 'sending') throw new ApiError('UNAVAILABLE_OR_UNKNOWN', 503);
            return this.receipt(previous);
        }
        if (!target || entry.state === 'failed') return this.receipt(entry);
        if (turnOnly && entry.reason) return this.save(entry, 'failed', entry.reason);
        if (foldIntoQueued) {
            const folded = this.queue.attachQueuedSupplement(
                this.grant.id,
                sendRequestID,
                { requestID, text, createdAt: Date.now() },
                sessionID,
                this.authorization,
            );
            if (folded) {
                return this.save({ ...entry, mergedIntoTaskID: folded.id }, 'queued', 'merged_into_queued_send');
            }
            // Race: target moved out of queued/waiting-resource before lock; fall back to normal queued follow-up.
            entry.reason = 'steer_turn_unavailable';
            this.journal.save(entry);
        }
        if (!entry.reason) {
            const beforeSend = async () => {
                await this.check();
                const current = this.queue.taskById(target.id);
                if (!current || current.state !== 'running' || !current.dispatched || current.fingerprint !== target.fingerprint
                    || current.endedAt || current.turnID !== entry.targetTurnID || current.seq !== entry.seq || current.messageID !== entry.messageID)
                    throw new ApiError('STEER_TARGET_CHANGED', 409);
            };
            const send = () => this.rpc(entry, session!, beforeSend, text, body.answer);
            let outcome;
            try { outcome = workspaceID ? await withWorkspaceAccess(this.queue, workspaceID, send) : await send(); }
            catch (error) {
                if (error instanceof ApiError && error.code === 'STEER_TARGET_CHANGED') return this.save(entry, 'failed', 'steer_target_changed');
                if (error instanceof ApiError) throw error;
            }
            if (!outcome) {
                const current = this.journal.get(requestID)!;
                return current.state === 'sending' ? this.save(entry, 'pending') : this.receipt(current);
            }
            if (outcome === 'delivered') return this.save(entry, 'delivered');
            if (turnOnly || outcome !== 'steer_unsupported') return this.save(entry, 'failed', outcome);
            await this.check();
            entry.state = 'pending'; entry.reason = outcome;
            this.journal.save(entry);
        }
        try {
            this.queue.enqueue({ requestID, grantID: this.grant.id, workerID: this.grant.workerID, sessionID,
                workspaceID, authorization: this.authorization, text, resources: target.resources }, undefined, target);
        } catch (error) {
            if (error instanceof ApiError && error.code === 'STEER_TARGET_CHANGED') return this.save(entry, 'failed', 'steer_target_changed');
            throw error;
        }
        return this.save(entry, 'queued', entry.reason);
    }
}
