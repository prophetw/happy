import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { UserMessageSchema } from '@slopus/happy-wire';
import { Journal, hash, type RecordEntry } from '../journal';
import { obj, projectMessage } from '../sessionRead';
import type { Transport, TransportSession } from '../relay';
import { continuableTask, type QueueTask, type TaskQueue } from './taskQueue';

// A single successor per interrupted turn, even across two Worker processes.
// Only positions and identity are persisted here. The original queue row keeps
// its grant, workspace, input, cancellation target and resource reservation.
type Link = RecordEntry & {
    operationID: string; previous: string; authorization: string;
    localID?: string; confirmed?: { turnID: string; seq: number };
};
const links = (queue: TaskQueue) => new Journal<Link>(join(queue.directory, 'turn-continuations'));
const key = (task: QueueTask, turnID: string) => hash(JSON.stringify([task.id, turnID]));

export function continuationLink(queue: TaskQueue, task: QueueTask, previous: string) {
    const link = links(queue).get(key(task, previous));
    if (link && link.sessionID === task.sessionID && link.fingerprint === task.fingerprint
        && link.previous === previous && link.authorization === task.authorization
        && link.seq === task.seq && link.messageID === task.messageID) return link;
    return undefined;
}

export function claimContinuation(queue: TaskQueue, task: QueueTask, operationID: string, machineID: string,
    confirmed?: Link['confirmed']) {
    if (!continuableTask(task)) return;
    const link: Link = {
        method: 'sessions.send', machineID, requestID: key(task, task.turnID), state: 'claimed',
        operationID, previous: task.turnID, authorization: task.authorization, fingerprint: task.fingerprint,
        sessionID: task.sessionID, seq: task.seq, messageID: task.messageID,
        ...(confirmed ? { confirmed } : { localID: randomUUID() }),
    };
    return queue.transaction(state => {
        const current = state.tasks.find(t => t.id === task.id);
        if (!current || !continuableTask(current) || current.turnID !== task.turnID || current.cursor !== task.cursor
            || current.fingerprint !== task.fingerprint || current.authorization !== task.authorization
            || current.messageID !== task.messageID || current.seq !== task.seq
            || !confirmed && current.sleepLease?.phase === 'parked') return;
        return links(queue).claim(link) ? link : undefined;
    }, true);
}

export type VerifyManualTurnOptions = {
    oldEndState?: 'cancelled' | 'partial' | 'failed' | 'stopped';
    allowActive?: boolean;
};

export function oldEndStateForTask(task: Pick<QueueTask, 'reason'>): 'cancelled' | 'partial' | 'failed' | 'stopped' {
    if (task.reason === 'turn_interrupted_awaiting_user') return 'cancelled';
    if (task.reason === 'verification_required_awaiting_user' || task.reason === 'partial_success') return 'partial';
    if (task.reason === 'process_stopped_without_result' || task.reason === 'execution_stopped') return 'stopped';
    if (task.reason && ['usage_limit_exceeded', 'rate_limited', 'network_error', 'process_interrupted', 'model_error'].includes(task.reason)) return 'failed';
    return 'failed';
}

// Verify a specific manual turn without requesting or returning its result.
// Refuse intervening input, ambiguous starts and a stale confirmation after a new turn.
export async function verifyManualTurn(transport: Transport, session: TransportSession, task: QueueTask,
    target: { turnID: string; seq: number }, options: VerifyManualTurnOptions = {}) {
    const oldEndState = options.oldEndState ?? 'cancelled';
    const allowActive = options.allowActive === true;
    const validEnd = (state: string) => state === 'completed' || allowActive && ['running', 'partial', 'failed', 'cancelled'].includes(state);
    if (!continuableTask(task) || target.seq <= task.cursor || target.turnID === task.turnID) return false;
    let cursor = oldEndState === 'stopped' ? task.cursor : task.seq;
    let started = oldEndState === 'stopped';
    let ended = oldEndState === 'stopped';
    let input = false, running = false, matched = false;
    const seen = new Set<string>();
    for (let n = 0; n < 1000; n++) {
        const page = await transport.messages(session, cursor, 100);
        for (const row of page.messages) {
            if (row.seq <= cursor) return false;
            cursor = row.seq;
            if (obj(row.content).role === 'user') {
                if (running || matched || input) return false;
                const parsed = UserMessageSchema.safeParse(row.content);
                const meta = obj(obj(row.content).meta);
                input = started && !!row.localId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.localId)
                    && parsed.success && meta.sentFrom !== 'happy-automation' && meta.deliveryMode !== 'steer'
                    && (meta.dotSendRequestId === undefined || meta.dotSendRequestId === task.requestID)
                    && meta.dotTaskId === undefined;
                continue;
            }
            const body = obj(obj(row.content).content);
            if (!['turn-start','turn-end'].includes(String(obj(body.ev).t))) continue;
            const ev = projectMessage(row);
            if (ev.kind !== 'turn' || !ev.turnID || matched) return false;
            if (ev.turnID === task.turnID && oldEndState !== 'stopped') {
                if (ev.state === 'running' && !started) started = true;
                else if (started && ev.state === oldEndState && ev.seq === task.cursor) ended = true;
                else return false;
            } else if (ev.turnID === target.turnID) {
                if (ev.state === 'running' && !running && ended && input && !seen.has(ev.turnID)) {
                    running = true;
                    if (allowActive && ev.seq === target.seq) matched = true;
                } else if (running && validEnd(ev.state) && ev.seq === target.seq) matched = true;
                else return false;
            } else {
                if (running) return false;
                seen.add(ev.turnID);
                input = false;
            }
        }
        if (!page.hasMore) return matched;
        if (!page.messages.length) return false;
    }
    return false;
}
