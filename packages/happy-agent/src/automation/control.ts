import { projectQuestion } from './rest/question';
import { isDeepStrictEqual } from 'node:util';
import { Journal, hash, type RecordEntry } from './journal';
import { ControlError, type MessagePage, type Transport } from './relay';
import type { DecryptedSession } from '../api';
import { launchAgents, taskOptionsSchema } from './rest/options';
import { collectImage, extractTurnToolSeq, obj, projectMessage, manualInput, queuedManualInput, readLatestTurn, readTurnResult, type TurnWindow } from './sessionRead';
import { projectSessionSleep } from '@slopus/happy-wire';
import { isAbsoluteSystemPath } from './rest/pathUtils';

export { projectMessage, redact, redactValue } from './sessionRead';

export const methods = ['machines.list', 'sessions.list', 'tasks.create', 'requests.get', 'sessions.send', 'sessions.status', 'sessions.logs', 'sessions.result', 'sessions.cancel', 'options.list'] as const;
export type Policy = {
    version: 1; serverUrl: string; methods: string[];
    machines: { id: string; directories: string[] }[];
    sessionIDs: string[];
};
const processState = (v: unknown) => ['running', 'stopping', 'stopped'].includes(String(v)) ? String(v) : 'unknown';
const receiptState = (v: unknown) => ['pending', 'confirmed', 'cancel_requested', 'failed', 'unavailable'].includes(String(v)) ? String(v) : 'unknown';
export function createReceiptErrorCode(state: unknown, code: unknown): string | undefined {
    if (typeof code !== 'string') return undefined;
    if (state === 'failed' && ['SPAWN_NOT_STARTED', 'SPAWN_EXITED_BEFORE_SESSION_REQUEST',
        'AGY_ACP_PROTOCOL_UNSUPPORTED', 'AGY_ACP_LOAD_REQUIRED', 'AGY_ACP_UNAVAILABLE', 'AGY_ACP_BYPASS_UNAVAILABLE',
        'AGY_ACP_MODEL_UNAVAILABLE', 'AGY_ACP_EFFORT_UNAVAILABLE', 'AGY_ACP_MODE_UNAVAILABLE'].includes(code)
        || state === 'unknown' && ['SPAWN_NOT_CONFIRMED', 'SPAWN_REGISTRATION_PENDING', 'SPAWN_EXITED_UNVERIFIED', 'SPAWN_EVIDENCE_UNAVAILABLE'].includes(code)) return code;
    return undefined;
}
const workspaceFailures = new Set(['WORKSPACE_RETIRED', 'WORKSPACE_RETIRING', 'WORKSPACE_RECLAIM_REQUESTED',
    'WORKSPACE_IDLE_CLOSE_PENDING', 'WORKTREE_PREPARATION_UNCONFIRMED', 'QUEUE_CORRUPT', 'PROJECT_PATH_CHANGED']);
export function createWorkspaceFailure(errorCode: unknown, reason: unknown): { workspaceFailure?: string } {
    return errorCode === 'SPAWN_NOT_STARTED' && typeof reason === 'string' && workspaceFailures.has(reason)
        ? { workspaceFailure: reason } : {};
}
function createReceiptError(entry: RecordEntry, reply: Record<string, unknown>) {
    if (entry.method !== 'tasks.create' || reply.operation !== 'create' || reply.sessionID !== undefined
        || reply.safeToRetrySameRequestID === true) return;
    return createReceiptErrorCode(reply.state, reply.errorCode);
}
function id(v: unknown): string {
    if (typeof v !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(v)) throw new ControlError('INVALID_REQUEST');
    return v;
}
function integer(v: unknown, fallback: number, max: number) {
    if (v === undefined) return fallback;
    if (!Number.isSafeInteger(v) || (v as number) < 0 || (v as number) > max) throw new ControlError('INVALID_REQUEST');
    return v as number;
}
export function validatePolicy(v: unknown): Policy {
    const p = obj(v);
    if (p.version !== 1 || typeof p.serverUrl !== 'string' || !Array.isArray(p.methods) || !p.methods.every(m => methods.includes(m))
        || !Array.isArray(p.sessionIDs) || !p.sessionIDs.every(s => typeof s === 'string')
        || !Array.isArray(p.machines) || !p.machines.every(m => typeof m?.id === 'string' && Array.isArray(m.directories) && m.directories.every((d: unknown) => isAbsoluteSystemPath(d)))) throw new ControlError('INVALID_POLICY');
    const url = new URL(p.serverUrl);
    if (url.username || url.password || url.search || url.hash || !['https:', 'http:'].includes(url.protocol)) throw new ControlError('INVALID_POLICY');
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new ControlError('INVALID_POLICY');
    return p as unknown as Policy;
}

/** Only the owning dispatch may receive a safe question. Answers stay private. */
function pendingCodexInputs(agentState: unknown, owns?: (turn: string) => boolean) {
    if (agentState == null || typeof agentState !== 'object' || Array.isArray(agentState)) return;
    const state = obj(agentState), completed = obj(state.completedCommunications);
    const pending = Object.entries(obj(state.communications)).flatMap(([key, raw]) => {
        if ((!key.startsWith('codex-input:') && !key.startsWith('codex-async:')) || Object.hasOwn(completed, key)) return [];
        const form = obj(raw), questions = obj(form.form).questions;
        if (form.kind !== 'form' || form.answerState || typeof form.expiresAt === 'number' && form.expiresAt <= Date.now() || form.toolUseId !== key || !Array.isArray(questions)
            || !questions.some(question => {
                const { id, question: prompt } = obj(question);
                return typeof id === 'string' && !!id && typeof prompt === 'string' && !!prompt.trim();
            })) return [];
        const nativeTurn = /^codex-input:[^:]+:([A-Za-z0-9_-]{1,128}):[^:]+:.+$/.exec(key)?.[1];
        const turnID = form.turnId ?? nativeTurn;
        if (typeof turnID !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(turnID) || nativeTurn && nativeTurn !== turnID) return [];
        const questionForm = owns?.(turnID) ? projectQuestion(key, raw) : undefined;
        return [{ inputID: hash(key), turnID, ...(questionForm && { questionForm }), blocking: form.isBlocking !== false && !key.startsWith('codex-async:') }];
    });
    return pending.length <= 500 ? pending : undefined;
}

function checkForwardPage(page: MessagePage, cursor: number, limit: number) {
    if (page.messages.length > limit || (page.hasMore && !page.messages.length))
        throw new ControlError('INVALID_RELAY_RESPONSE');
    let previous = cursor;
    for (const row of page.messages) {
        if (!Number.isSafeInteger(row.seq) || row.seq <= previous) throw new ControlError('INVALID_RELAY_RESPONSE');
        previous = row.seq;
    }
}

type ProjectedMessage = ReturnType<typeof projectMessage>;
type PublicMessage = Exclude<ProjectedMessage, { kind: 'omitted' }>;
// Bound hidden-row scanning per request. A normal page stops at its visible
// message limit; only placeholder-only stretches advance through a few raw pages.
const publicReadMaxRows = 1000;
const publicReadMaxRawPages = 8;
const publicReadMaxRawPageSize = 500;

async function readPublicPage(
    read: (cursor: number, limit: number) => Promise<MessagePage>,
    cursor: number,
    limit: number,
    project: (row: MessagePage['messages'][number]) => ProjectedMessage,
    options: { keep?: (message: PublicMessage) => boolean; stop?: (message: PublicMessage) => boolean; turnToolID?: string } = {},
): Promise<{ messages: PublicMessage[]; omittedCount: number; nextCursor: number; hasMore: boolean; lastToolSeq?: number }> {
    const messages: PublicMessage[] = [];
    let omittedCount = 0, consumed = cursor, hasMore = false, scanned = 0, lastToolSeq = 0;
    for (let rawPage = 0; rawPage < publicReadMaxRawPages && scanned < publicReadMaxRows; rawPage++) {
        const requestLimit = rawPage === 0 ? limit : Math.min(publicReadMaxRawPageSize, publicReadMaxRows - scanned);
        if (requestLimit <= 0) break;
        const page = await read(consumed, requestLimit);
        checkForwardPage(page, consumed, requestLimit);
        if (!page.messages.length) { hasMore = page.hasMore; break; }
        let done = false;
        for (let index = 0; index < page.messages.length; index++) {
            const row = page.messages[index]!;
            scanned++;
            consumed = row.seq;
            if (options.turnToolID) {
                const toolSeq = extractTurnToolSeq(row, options.turnToolID);
                if (toolSeq && toolSeq > lastToolSeq) lastToolSeq = toolSeq;
            }
            const projected = project(row);
            if (projected.kind === 'omitted') { omittedCount++; continue; }
            if (options.keep && !options.keep(projected)) continue;
            messages.push(projected);
            if (messages.length >= limit || options.stop?.(projected)) {
                hasMore = index + 1 < page.messages.length || page.hasMore;
                done = true;
                break;
            }
        }
        if (done) break;
        hasMore = page.hasMore;
        if (!page.hasMore) break;
    }
    return { messages, omittedCount, nextCursor: consumed, hasMore, ...(lastToolSeq ? { lastToolSeq } : {}) };
}

export class AutomationControl {
    constructor(private transport: Transport, private policy: Policy, private journal: Journal, private createAttempt?: RecordEntry['createAttempt'],
        private resultWindow?: TurnWindow, private ownsTurn?: (session: string, turn: string) => boolean) {}
    private allowedMachine(machineID: string) {
        const machine = this.policy.machines.find(m => m.id === machineID);
        if (!machine) throw new ControlError('FORBIDDEN');
        return machine;
    }
    private allowedEntry(entry: RecordEntry) {
        const machine = this.allowedMachine(entry.machineID);
        if (entry.directory && !machine.directories.includes(entry.directory)) throw new ControlError('FORBIDDEN');
        if (entry.method !== 'tasks.create' && entry.sessionID && !this.sessionAllowed(entry.sessionID)) throw new ControlError('FORBIDDEN');
    }
    private sessionAllowed(sessionID: string, session?: DecryptedSession) {
        return this.policy.sessionIDs.includes(sessionID) || this.journal.hasCreation(sessionID, e =>
            (!session || (e.machineID === obj(session.metadata).machineId && e.directory === obj(session.metadata).path))
            && this.policy.machines.some(m => m.id === e.machineID && m.directories.includes(e.directory!)));
    }
    private async machine(machineID: string) {
        this.allowedMachine(machineID);
        const machine = (await this.transport.machines()).find(m => m.id === machineID);
        if (!machine) throw new ControlError('NOT_FOUND');
        // The encrypted RPC is authoritative; relay activity is only a presence hint.
        return machine;
    }
    private async session(sessionID: string): Promise<DecryptedSession> {
        if (!this.sessionAllowed(sessionID)) throw new ControlError('FORBIDDEN');
        const session = this.transport.sessionById
            ? await this.transport.sessionById(sessionID) : await this.findInPages(sessionID);
        if (!session || session.id !== sessionID) throw new ControlError('NOT_FOUND');
        this.allowedMachine(id(obj(session.metadata).machineId));
        if (!this.sessionAllowed(sessionID, session)) throw new ControlError('FORBIDDEN');
        if (!launchAgents.some(agent => agent === obj(session.metadata).flavor)) throw new ControlError('UNSUPPORTED_AGENT');
        return session;
    }
    private async findInPages(sessionID: string) {
        let cursor: string | undefined;
        do {
            const page = await this.transport.sessions(cursor);
            const session = page.sessions.find(s => s.id === sessionID);
            if (session) return session;
            if (page.nextCursor === cursor) throw new ControlError('INVALID_RELAY_RESPONSE');
            cursor = page.nextCursor ?? undefined;
        } while (cursor);
        throw new ControlError('NOT_FOUND');
    }
    private async sessionStatus(session: DecryptedSession, withProcess: boolean) {
        const process = withProcess ? await this.transport.rpc(await this.machine(id(obj(session.metadata).machineId)),
            { version: 1, operation: 'status', sessionID: session.id }) : undefined;
        if (process?.errorCode) throw new ControlError(String(process.errorCode));
        const status = process ? processState(process.process) : undefined;
        const waitingForPermission = Object.keys(obj(obj(session.agentState).requests)).length > 0;
        return { process: status, ...(withProcess && { sleep: projectSessionSleep(obj(session.metadata), {
            active: session.active, waitingForPermission,
        }) }), waitingForPermission,
            ...(status === 'running' && obj(session.metadata).flavor === 'codex' ? { pendingInputs: pendingCodexInputs(session.agentState, turn => !!this.ownsTurn?.(session.id, turn)) } : {}) };
    }
    private async rpc(entry: RecordEntry, operation: string) {
        this.allowedEntry(entry);
        const reply = await this.transport.rpc(await this.machine(entry.machineID), {
            version: 1, operation, requestID: entry.requestID, directory: entry.directory, sessionID: entry.sessionID,
            ...(entry.method === 'tasks.create' && entry.createAttempt ? {createAttempt: entry.createAttempt} : {}),
            ...(entry.options ? { options: entry.options } : {}),
        });
        if (reply.errorCode === 'NOT_FOUND' && operation === 'request') return { state: 'unavailable', safeToRetrySameRequestID: false };
        if (entry.method === 'tasks.create' && (reply.operation !== undefined && reply.operation !== 'create'
            || reply.createAttempt && !isDeepStrictEqual(reply.createAttempt, entry.createAttempt)
            || reply.sessionID !== undefined && (reply.state !== 'confirmed' || entry.sessionID && entry.sessionID !== reply.sessionID)
            || reply.state === 'confirmed' && !reply.sessionID)) throw new ControlError('REQUEST_ID_CONFLICT');
        if (reply.errorCode && !createReceiptError(entry, reply)) throw new ControlError(String(reply.errorCode));
        if (entry.method === 'tasks.create' && reply.operation === 'create' && (reply.state === 'pending'
            || createReceiptError(entry, reply))) entry.launchObserved = true;
        return reply;
    }
    private receipt(entry: RecordEntry) {
        return { requestID: entry.requestID, ...(entry.method === 'tasks.create' ? { taskID: entry.requestID } : {}),
            machineID: entry.machineID, sessionID: entry.sessionID, state: entry.state, messageID: entry.messageID, seq: entry.seq };
    }
    private saveReceipt(entry: RecordEntry) {
        const current = this.journal.get(entry.requestID);
        if (entry.method === 'tasks.create' && (!current || !isDeepStrictEqual(current.createAttempt, entry.createAttempt)
            || current.sessionID && current.sessionID !== entry.sessionID
            || ['confirmed', 'failed'].includes(current.state) && current.state !== entry.state))
            throw new ControlError('REQUEST_ID_CONFLICT');
        if (current?.launchObserved) entry.launchObserved = true;
        if (!isDeepStrictEqual(current, entry)) this.journal.save(entry);
    }
    private async lookup(entry: RecordEntry) {
        this.allowedEntry(entry);
        if (entry.method === 'sessions.send') {
            if (entry.state !== 'submitted') {
                const session = await this.session(entry.sessionID!);
                // Incremental reconciliation; absence in one page proves nothing.
                const page = await this.transport.messages(session, entry.cursor ?? 0, 500);
                const found = page.messages.find(m => m.localId === `automation:${entry.requestID}`);
                if (found) { entry.state = 'submitted'; entry.messageID = found.id; entry.seq = found.seq; }
                entry.cursor = page.messages.at(-1)?.seq ?? entry.cursor;
                this.journal.save(entry);
                return { ...this.receipt(entry), hasMore: page.hasMore, reconciliationCursor: entry.cursor ?? 0 };
            }
            return this.receipt(entry);
        }
        const reply = await this.rpc(entry, 'request');
        if (reply.sessionID !== undefined) entry.sessionID = id(reply.sessionID);
        entry.state = receiptState(reply.state);
        this.saveReceipt(entry);
        const errorCode = createReceiptError(entry, reply);
        return { ...this.receipt(entry), process: processState(reply.process), safeToRetrySameRequestID: entry.method !== 'tasks.create' && reply.safeToRetrySameRequestID === true,
            ...(errorCode ? { errorCode, ...createWorkspaceFailure(errorCode, reply.workspaceFailure) } : {}),
            ...(entry.method === 'tasks.create' && reply.options && typeof reply.options === 'object' ? {options:reply.options} : {}) };
    }
    async observeSession(
        sessionID: string,
        selectCursor: (session: DecryptedSession) => number,
        onPage: (messages: ReturnType<typeof projectMessage>[], nextCursor: number, hasMore: boolean) => void,
    ) {
        const session = await this.session(sessionID);
        const metadata = obj(session.metadata);
        const includeServiceErrors = metadata.flavor === 'codebuddy' || metadata.flavor === 'agy' || metadata.flavor === 'claude' || metadata.flavor === 'codex';
        const schedulingCodexThread = metadata.flavor === 'codex' && typeof metadata.codexThreadId === 'string'
            ? metadata.codexThreadId : undefined;
        let cursor = selectCursor(session);
        for (let pageNumber = 0; pageNumber < 10000; pageNumber++) {
            const page = await this.transport.messages(session, cursor, 100);
            checkForwardPage(page, cursor, 100);
            const projected = page.messages.map(message => projectMessage(message, includeServiceErrors, schedulingCodexThread, true, true));
            const next = page.messages.at(-1)?.seq ?? cursor;
            onPage(projected, next, page.hasMore);
            if (!page.hasMore) return { session, ...await this.sessionStatus(session, true), nextCursor: next };
            if (next <= cursor) throw new ControlError('INVALID_CURSOR');
            cursor = next;
        }
        throw new ControlError('OBSERVATION_PAGE_LIMIT');
    }
    async handle(input: unknown, forScheduling = false, publicRead = !forScheduling): Promise<unknown> {
        let requestID: string | undefined;
        try {
            const req = obj(input);
            requestID = req.requestID === undefined ? undefined : id(req.requestID);
            if (req.version !== 1 || typeof req.method !== 'string' || !methods.includes(req.method as typeof methods[number])) throw new ControlError('INVALID_REQUEST');
            if (!this.policy.methods.includes(req.method)) throw new ControlError('FORBIDDEN');
            const fields: Record<string, string[]> = {
                'machines.list': ['cursor', 'limit'], 'sessions.list': ['cursor', 'limit'],
                'tasks.create': ['machineID', 'directory', 'options'], 'requests.get': [],
                'options.list': ['machineID'],
                'sessions.send': ['sessionID', 'taskID', 'text'], 'sessions.cancel': ['sessionID', 'taskID'],
                'sessions.status': ['sessionID', 'taskID', 'cursor', 'limit', 'view'], 'sessions.logs': ['sessionID', 'taskID', 'cursor', 'limit'],
                'sessions.result': ['sessionID', 'taskID', 'cursor', 'limit', 'turnID', 'view', 'char_offset', 'max_chars'],
            };
            const allowed = ['version', 'method', 'requestID', ...fields[req.method]];
            if (Object.keys(req).some(k => !allowed.includes(k))) throw new ControlError('INVALID_REQUEST');
            const result = await this.execute(req, forScheduling, publicRead);
            return { version: 1, ok: true, requestID, data: result };
        } catch (error) {
            // Only the in-process scheduler handles these failures. It needs the
            // original grant/ledger error to distinguish preparation from delivery.
            if (forScheduling && obj(input).method === 'sessions.send') throw error;
            // Never serialize Axios/socket errors: they can include Authorization and plaintext.
            const code = error instanceof ControlError && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'UNAVAILABLE_OR_UNKNOWN';
            return { version: 1, ok: false, requestID, error: { code, retryable: false, instruction: 'For mutations, query requests.get with the same requestID; never dispatch with a new ID to retry an uncertain result.' } };
        }
    }
    private async execute(req: Record<string, unknown>, forScheduling: boolean, publicRead: boolean): Promise<unknown> {
        const method = req.method as string;
        if (method === 'machines.list') {
            const limit = integer(req.limit, 100, 200);
            if (!limit) throw new ControlError('INVALID_REQUEST');
            const cursor = req.cursor === undefined ? '' : id(req.cursor);
            const machines = (await this.transport.machines()).filter(m => this.policy.machines.some(p => p.id === m.id)).sort((a,b) => a.id.localeCompare(b.id)).filter(m => m.id > cursor);
            const page = machines.slice(0, limit);
            return { machines: page.map(m => ({ machineID: m.id, availability: m.active ? 'online_hint' : 'offline_hint', activeAt: m.activeAt })), nextCursor: machines.length > limit ? page.at(-1)!.id : null };
        }
        if (method === 'sessions.list') {
            const limit = integer(req.limit, 100, 200);
            if (!limit || (req.cursor !== undefined && (typeof req.cursor !== 'string' || !/^cursor_v1_[a-zA-Z0-9_-]+$/.test(req.cursor)))) throw new ControlError('INVALID_REQUEST');
            const page = await this.transport.sessions(req.cursor as string | undefined, limit);
            return { sessions: page.sessions.filter(s => this.sessionAllowed(s.id) && this.policy.machines.some(m => m.id === obj(s.metadata).machineId)).map(s => ({ sessionID: s.id, machineID: obj(s.metadata).machineId, availability: s.active ? 'online_hint' : 'offline_hint' })), nextCursor: page.nextCursor };
        }
        if (method === 'requests.get') {
            const entry = this.journal.get(id(req.requestID));
            if (!entry) throw new ControlError('NOT_FOUND');
            return this.lookup(entry);
        }
        if (method === 'options.list') {
            // Read-only catalog discovery. The scoped worker narrows the reply
            // to what this grant may actually select before it leaves the machine.
            const reply = await this.transport.rpc(await this.machine(id(req.machineID)), { version: 1, operation: 'options' });
            if (reply.errorCode) throw new ControlError(String(reply.errorCode));
            return reply;
        }
        let sessionID: string | undefined;
        if (method !== 'tasks.create') {
            if (req.taskID !== undefined) {
                const task = this.journal.get(id(req.taskID));
                if (!task || task.method !== 'tasks.create' || !task.sessionID) throw new ControlError('TASK_NOT_CONFIRMED');
                this.allowedEntry(task);
                sessionID = task.sessionID;
                if (req.sessionID !== undefined && req.sessionID !== sessionID) throw new ControlError('TARGET_CONFLICT');
            } else sessionID = id(req.sessionID);
        }
        if (method === 'sessions.logs' || method === 'sessions.status' || method === 'sessions.result') {
            const requestedTurn = method === 'sessions.result' ? id(req.turnID) : undefined;
            const session = await this.session(sessionID!);
            const cursor = integer(req.cursor, 0, Number.MAX_SAFE_INTEGER), limit = integer(req.limit, 100, 500);
            const hasCharPaging = req.char_offset !== undefined || req.max_chars !== undefined;
            if (!limit || req.view !== undefined && (req.view !== 'compact' || req.cursor !== undefined)) throw new ControlError('INVALID_REQUEST');
            if (hasCharPaging && (method !== 'sessions.result' || req.view !== 'compact' || req.cursor !== undefined)) throw new ControlError('INVALID_REQUEST');
            const charOffset = req.char_offset === undefined ? undefined : integer(req.char_offset, 0, 1_000_000);
            const maxChars = req.max_chars === undefined ? undefined : integer(req.max_chars, 16_000, 16_000);
            if (maxChars !== undefined && maxChars < 1) throw new ControlError('INVALID_REQUEST');
            const metadata = obj(session.metadata);
            const includeServiceErrors = metadata.flavor === 'codebuddy' || metadata.flavor === 'agy' || metadata.flavor === 'claude' || metadata.flavor === 'codex';
            if (req.view === 'compact') {
                const read = this.transport.messagesBefore;
                if (!read) throw new ControlError('COMPACT_READ_UNAVAILABLE');
                const readBefore = (before: number, size: number) => read.call(this.transport, session, before, size);
                if (requestedTurn) return { sessionID, turnID: requestedTurn, attribution: 'session_turn_only',
                    ...await readTurnResult(readBefore, requestedTurn, includeServiceErrors && !this.resultWindow?.closeout, this.resultWindow,
                        hasCharPaging ? { charOffset, maxChars } : undefined) };
                const { turn, ...page } = await readLatestTurn(readBefore);
                return { sessionID, ...await this.sessionStatus(session, true), turn: turn ?? { state: 'unknown' }, ...page };
            }
            const schedulingCodexThread = forScheduling && method === 'sessions.status' && metadata.flavor === 'codex'
                && typeof metadata.codexThreadId === 'string' ? metadata.codexThreadId : undefined;
            const includeSchedulingEvidence = forScheduling && method === 'sessions.status';
            const outputImages: Parameters<typeof collectImage>[2] = [];
            const project = (message: MessagePage['messages'][number]) => {
                if (requestedTurn) collectImage(message, requestedTurn, outputImages);
                return projectMessage(message, includeServiceErrors, schedulingCodexThread, false, includeSchedulingEvidence);
            };
            if (publicRead) {
                if (requestedTurn) {
                    const page = await readPublicPage((after, size) => this.transport.messages(session, after, size), cursor, limit, project, {
                        keep: message => 'turnID' in message && message.turnID === requestedTurn,
                        stop: message => message.kind === 'turn' && message.state !== 'running'
                            && message.seq === this.resultWindow?.cursor,
                        turnToolID: requestedTurn,
                    });
                    const evidence = page.messages;
                    const end = evidence.find(m => m.kind === 'turn' && m.state !== 'running');
                    const atEnd = end && end.seq === this.resultWindow?.cursor;
                    return { sessionID, turnID: requestedTurn, attribution: 'session_turn_only', ready: !!end,
                        outcome: end?.kind === 'turn' ? end.state : 'unknown', messages: evidence,
                        ...(outputImages.length ? { outputImages } : {}),
                        ...(evidence.some(m => 'truncated' in m && m.truncated) ? { truncated: true } : {}),
                        ...(page.omittedCount ? { omittedCount: page.omittedCount } : {}),
                        ...(page.lastToolSeq ? { lastToolSeq: page.lastToolSeq } : {}),
                        nextCursor: atEnd ? end.seq : page.nextCursor, hasMore: atEnd ? false : page.hasMore };
                }
                // Only inspect the transition anchored by this log request. Metadata describes
                // a client input, never authority to continue, cancel or take over the send.
                const inputs: MessagePage['messages'] = [];
                let turns = 0;
                const log = (row: MessagePage['messages'][number]) => {
                    const message = project(row);
                    if (message.kind === 'turn') turns++;
                    if (turns === 1 && obj(row.content).role === 'user') inputs.push(row);
                    return message;
                };
                const page = await readPublicPage((after, size) => this.transport.messages(session, after, size), cursor, limit,
                    method === 'sessions.logs' ? log : project);
                const messages = page.messages;
                const [end, start] = messages.filter(m => m.kind === 'turn');
                if (method === 'sessions.logs' && end?.turnID && end.seq === cursor + 1 && end.state !== 'running'
                    && start?.turnID && start.state === 'running' && start.turnID !== end.turnID) {
                    const read = this.transport.messagesBefore;
                    const inputSeq = inputs.length === 1 && manualInput(inputs[0]!) ? inputs[0]!.seq
                        : !inputs.length && read ? await queuedManualInput(end.seq, end.turnID,
                            (before, size) => read.call(this.transport, session, before, size)) : undefined;
                    if (inputSeq) Object.assign(start, { source: 'manual', inputSeq });
                }
                const turn = [...messages].reverse().find(m => m.kind === 'turn');
                return { sessionID, ...await this.sessionStatus(session, method === 'sessions.status'), turn: turn ?? { state: 'unknown' },
                    messages, ...(page.omittedCount ? { omittedCount: page.omittedCount } : {}),
                    nextCursor: page.nextCursor, hasMore: page.hasMore };
            }
            const page = await this.transport.messages(session, cursor, limit);
            checkForwardPage(page, cursor, limit);
            const messages = page.messages.map(project);
            if (requestedTurn) {
                const evidence = messages.filter(m => 'turnID' in m && m.turnID === requestedTurn);
                const end = evidence.find(m => m.kind === 'turn' && m.state !== 'running');
                const atEnd = end && end.seq === this.resultWindow?.cursor;
                return { sessionID, turnID: requestedTurn, attribution: 'session_turn_only', ready: !!end,
                    outcome: end?.kind === 'turn' ? end.state : 'unknown', messages: evidence,
                    ...(outputImages.length ? { outputImages } : {}),
                    ...(evidence.some(m => 'truncated' in m && m.truncated) ? { truncated: true } : {}),
                    nextCursor: atEnd ? end.seq : page.messages.at(-1)?.seq ?? cursor, hasMore: atEnd ? false : page.hasMore };
            }
            const turn = [...messages].reverse().find(m => m.kind === 'turn');
            return { sessionID, ...await this.sessionStatus(session, method === 'sessions.status'), turn: turn ?? { state: 'unknown' },
                messages, nextCursor: page.messages.at(-1)?.seq ?? cursor, hasMore: page.hasMore };
        }
        const requestID = id(req.requestID);
        let entry: RecordEntry;
        if (method === 'tasks.create') {
            const machineID = id(req.machineID), directory = req.directory;
            if (typeof directory !== 'string' || !this.allowedMachine(machineID).directories.includes(directory)) throw new ControlError('FORBIDDEN');
            if (req.text !== undefined) throw new ControlError('SEND_SEPARATELY');
            const parsed = taskOptionsSchema.safeParse(req.options ?? {});
            if (!parsed.success) throw new ControlError('INVALID_REQUEST');
            // Fixed key order keeps the idempotency fingerprint stable across callers.
            const options = { agent: parsed.data.agent, model: parsed.data.model, permissionMode: parsed.data.permissionMode, effort: parsed.data.effort, speed: parsed.data.speed };
            entry = { requestID, method, machineID, directory, options, createAttempt: this.createAttempt,
                fingerprint: hash(JSON.stringify({ method, machineID, directory, options })), state: 'unknown' };
        } else {
            const session = await this.session(sessionID!);
            if (method === 'sessions.send' && (typeof req.text !== 'string' || !req.text.trim() || req.text.length > 100000)) throw new ControlError('INVALID_REQUEST');
            const machineID = id(obj(session.metadata).machineId);
            entry = { requestID, method, machineID, sessionID, fingerprint: hash(JSON.stringify({ method, sessionID, text: req.text })), state: 'unknown' };
        }
        if (!this.journal.claim(entry)) {
            const prior = this.journal.get(requestID)!;
            if (prior.fingerprint !== entry.fingerprint) throw new ControlError('REQUEST_ID_CONFLICT');
            if (method === 'tasks.create') {
                // A re-offer of an existing launch is a receipt read. Only the
                // successor of a fenced attempt may reach the spawn endpoint.
                if (!this.createAttempt || isDeepStrictEqual(this.createAttempt, prior.createAttempt)) return this.lookup(prior);
                if (!prior.createAttempt || this.createAttempt.id === prior.createAttempt.id || prior.launchObserved
                    || prior.sessionID || ['confirmed','failed'].includes(prior.state) || this.createAttempt.previous !== prior.createAttempt.id
                    || this.createAttempt.digest !== prior.createAttempt.digest) throw new ControlError('REQUEST_ID_CONFLICT');
                prior.createAttempt = this.createAttempt;
                this.journal.save(prior);
            }
            if (!['unknown', 'unavailable'].includes(prior.state)) return this.lookup(prior);
            // An explicit repeat of the SAME payload/key can use the receiver's durable deduplication.
            // requests.get itself stays read-only and never retries a mutation.
            entry = prior;
        }
        if (method === 'sessions.send') {
            const sent = await this.transport.send(await this.session(sessionID!), requestID, req.text as string);
            entry.state = 'submitted'; entry.messageID = sent.id; entry.seq = sent.seq;
            this.journal.save(entry);
            return this.receipt(entry);
        }
        const reply = await this.rpc(entry, method === 'tasks.create' ? 'create' : 'cancel');
        if (reply.sessionID !== undefined) entry.sessionID = id(reply.sessionID);
        entry.state = receiptState(reply.state);
        this.saveReceipt(entry);
        // The daemon echoes the fully-resolved launch selection on create.
        const errorCode = createReceiptError(entry, reply);
        return { ...this.receipt(entry), process: processState(reply.process),
            ...(errorCode ? { errorCode, safeToRetrySameRequestID: false, ...createWorkspaceFailure(errorCode, reply.workspaceFailure) } : {}),
            ...(method === 'tasks.create' && reply.options && typeof reply.options === 'object' ? { options: reply.options } : {}) };
    }
}
