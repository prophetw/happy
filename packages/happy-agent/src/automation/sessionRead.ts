import { z } from 'zod';
import { UserMessageSchema, classifyExecutorServiceError as classifySharedServiceError, classifyFailureCode, executorFailureFields, type ExecutorFailure } from '@slopus/happy-wire';
import { ControlError, type MessagePage } from './relay';

export const obj = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};

const secretField = String.raw`[a-z_-]*(?:token|secret|password|api[_-]?key|encryption[_-]?key)`;
const secretAssignment = new RegExp(String.raw`(["']?${secretField}["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)`, 'gi');
const secretKey = new RegExp(`^${secretField}$`, 'i');

export function redact(text: string): string {
    return text.replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, '[REDACTED]')
        .replace(/\bhsvc1\.[A-Za-z0-9_-]{1,128}\.[A-Za-z0-9_-]{43}\b/g, '[REDACTED]')
        .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
        .replace(/\b(?:sk-[a-zA-Z0-9_-]+|gh[pousr]_[a-zA-Z0-9]+)\b/g, '[REDACTED]')
        .replace(secretAssignment, '$1[REDACTED]');
}

/** Apply the same rules to tool payloads without serializing their types away. */
export function redactValue(value: unknown): unknown {
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(redactValue);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, secretKey.test(key) ? '[REDACTED]' : redactValue(item)]));
    }
    return value;
}

const textLimit = 16_000;
const turnSourceBudget = 256_000;
const terminalStates = ['completed', 'partial', 'failed', 'cancelled'] as const;
type TerminalState = typeof terminalStates[number];
const isTerminal = (state: unknown): state is TerminalState => terminalStates.some(value => value === state);
type Row = MessagePage['messages'][number];
const position = (row: Pick<Row, 'id' | 'seq'>) => ({ messageID: row.id, seq: row.seq });
type Position = ReturnType<typeof position>;

export function isToolProtocolEvent(event: Record<string, unknown>): boolean {
    return event.t === 'tool-call-start' || event.t === 'tool-call-update' || event.t === 'tool-call-end';
}

export function extractTurnToolSeq(row: Pick<Row, 'seq' | 'content'>, turnID: string): number | undefined {
    const entry = sessionEvent(row.content);
    if (!entry || entry.turnID !== turnID || !isToolProtocolEvent(entry.event)) return undefined;
    return row.seq;
}

/** Slice a UTF-16 string without splitting a surrogate pair at either boundary. */
export function sliceSafeUtf16(text: string, start: number, maxLength: number): { text: string; start: number; next: number } {
    let from = Math.max(0, Math.min(start, text.length));
    if (from > 0 && from < text.length) {
        const code = text.charCodeAt(from);
        if (code >= 0xdc00 && code <= 0xdfff) from++;
    }
    const maxEnd = Math.min(text.length, from + Math.max(0, maxLength));
    let to = maxEnd;
    if (to > from && to < text.length) {
        const prev = text.charCodeAt(to - 1);
        if (prev >= 0xd800 && prev <= 0xdbff) to--;
    }
    return { text: text.slice(from, to), start: from, next: to };
}

function sanitizeTextItemID(raw: unknown): string | undefined {
    if (typeof raw !== 'string' || !raw) return undefined;
    if (/^[A-Za-z0-9_:.\-]{1,256}$/.test(raw)) return raw;
    return undefined;
}

function textProtocolMeta(body: Record<string, unknown>, event: Record<string, unknown>): {
    textMode?: 'whole' | 'delta' | 'snapshot';
    textItemID?: string;
    textOffset?: number;
} {
    if (event.t !== 'text') return {};
    const offset = event.textOffset;
    const itemID = sanitizeTextItemID(body.codexItemId);
    if (typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && itemID) {
        return {
            textMode: event.textSnapshot === true ? 'snapshot' : 'delta',
            textItemID: itemID,
            textOffset: offset,
        };
    }
    return { textMode: 'whole' };
}

function sessionEvent(content: unknown) {
    const record = obj(content), body = obj(record.content);
    if (record.role !== 'session' || body.role !== 'agent' || body.subagent) return;
    const turnID = typeof body.turn === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(body.turn) ? body.turn : undefined;
    return { body, event: obj(body.ev), turnID };
}

// Only the explicit Runner command sets both identities. Ordinary file events
// (including transcript backfill) must never become task output.
export const deliveredImage = z.object({
    messageID: z.string().regex(/^[\w:.-]{1,128}$/), seq: z.number().int().positive(),
    turnID: z.string().regex(/^[\w-]{1,128}$/), time: z.number().int().positive().safe(),
    ref: z.string().regex(/^sessions\/[\w.-]{1,128}\/attachments\/[\da-f-]{36}\.enc$/),
    name: z.string().min(1).max(180).regex(/^[^\\/\p{Cc}\p{Cf}]+$/u),
    size: z.number().int().positive().max(10485760),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
});
export function collectImage(row: Row, turnID: string, images: z.infer<typeof deliveredImage>[]) {
    if (!row.localId?.startsWith('deliver:') || images.length >= 32) return;
    const entry = sessionEvent(row.content);
    if (entry?.turnID !== turnID || entry.event.t !== 'file' || entry.body.id !== row.localId
        || !/^deliver:[a-f0-9]{64}$/.test(row.localId)) return;
    const parsed = deliveredImage.safeParse({ ...entry.event, ...position(row), turnID, time: entry.body.time });
    if (parsed.success) images.push({ ...parsed.data, name: redact(parsed.data.name) });
}

type TextMessageMeta = {
    textMode?: 'whole' | 'delta' | 'snapshot';
    textItemID?: string;
    textOffset?: number;
    phase?: 'final' | 'progress';
    serviceError?: true;
    errorCode?: string;
    failureKind?: ExecutorFailure['failureKind'];
    retryable?: boolean;
    retryAt?: string;
    failureActions?: ExecutorFailure['actions'];
};

function textMessage(base: Position, turnID: string | undefined, text: string, incomplete = false, meta?: TextMessageMeta) {
    const redacted = redact(text);
    const sliced = sliceSafeUtf16(redacted, 0, textLimit);
    const truncated = incomplete || text.length > sliced.text.length || redacted.length > sliced.text.length;
    return {
        ...base,
        kind: 'text' as const,
        turnID,
        text: sliced.text,
        truncated,
        ...(meta?.textMode ? { textMode: meta.textMode } : {}),
        ...(meta?.textItemID ? { textItemID: meta.textItemID } : {}),
        ...(meta?.textOffset !== undefined ? { textOffset: meta.textOffset } : {}),
        ...(redacted.length > sliced.text.length ? { textLength: redacted.length, charOffset: 0, nextCharOffset: sliced.next } : {}),
        ...(meta?.phase ? { phase: meta.phase } : {}),
        ...(meta?.serviceError ? { serviceError: true as const } : {}),
        ...(meta?.errorCode ? { errorCode: meta.errorCode } : {}),
        ...(meta?.failureKind ? { failureKind: meta.failureKind } : {}),
        ...(meta?.retryable !== undefined ? { retryable: meta.retryable } : {}),
        ...(meta?.retryAt ? { retryAt: meta.retryAt } : {}),
        ...(meta?.failureActions?.length ? { failureActions: meta.failureActions } : {}),
    };
}
type TextMessage = ReturnType<typeof textMessage>;

/** Trusted structured failure fields from a provider error code / event payload. */
function failureWireFields(failure: Partial<ExecutorFailure> | undefined) {
    if (!failure) return {};
    return {
        ...(failure.failureKind ? { failureKind: failure.failureKind } : {}),
        ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}),
        ...(failure.retryAt ? { retryAt: failure.retryAt } : {}),
        ...(failure.actions?.length ? { failureActions: failure.actions } : {}),
    };
}
function executorFailureFieldsSchemaSafe(event: Record<string, unknown>): Partial<ExecutorFailure> | undefined {
    const parsed = z.object(executorFailureFields).safeParse({
        failureKind: event.failureKind, retryable: event.retryable, retryAt: event.retryAt, failureActions: event.failureActions,
    });
    if (!parsed.success) return undefined;
    const value = parsed.data;
    if (value.failureKind === undefined && value.retryable === undefined && value.retryAt === undefined && value.failureActions === undefined) return undefined;
    const code = typeof event.errorCode === 'string' ? event.errorCode : undefined;
    const base = classifyFailureCode(code);
    return {
        errorCode: base?.errorCode ?? code ?? (value.failureKind ? 'executorFailure' : 'error'),
        failureKind: value.failureKind ?? base?.failureKind ?? 'deterministic',
        retryable: value.retryable ?? base?.retryable ?? false,
        ...(value.retryAt ? { retryAt: value.retryAt } : {}),
        ...(value.failureActions ? { actions: value.failureActions } : {}),
    };
}

function turnMessage(row: Pick<Row, 'id' | 'seq'>, entry: NonNullable<ReturnType<typeof sessionEvent>>) {
    const { body, event, turnID } = entry;
    const state = event.t === 'turn-start' ? 'running' : event.t === 'turn-end' && isTerminal(event.status) ? event.status : undefined;
    if (state === undefined) return;
    const time = Number.isSafeInteger(body.time) && Number(body.time) > 0 ? Number(body.time) : undefined;
    const errorCode = event.t === 'turn-end' && typeof event.errorCode === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(event.errorCode)
        ? event.errorCode : undefined;
    const explicit = event.t === 'turn-end' ? executorFailureFieldsSchemaSafe(event) : undefined;
    const derived = explicit ?? classifyFailureCode(errorCode);
    return { ...position(row), kind: 'turn' as const, turnID, time, state,
        ...(errorCode ? { errorCode } : {}),
        ...failureWireFields(derived) };
}
type TurnMessage = NonNullable<ReturnType<typeof turnMessage>>;

export function manualInput(row: Row): boolean {
    const user = UserMessageSchema.safeParse(row.content);
    if (!user.success || !user.data.content.text.trim() || user.data.content.text.trim() === '/sleep') return false;
    const meta = obj(obj(row.content).meta);
    return ['web', 'ios', 'mac', 'android', 'tui'].includes(user.data.meta?.sentFrom ?? '')
        && !row.localId?.startsWith('automation:') && meta.deliveryMode !== 'steer'
        && meta.dotSendRequestId === undefined && meta.dotTaskId === undefined
        && !meta.forwarded && !meta.forwardedFrom && !meta.forwardedMessageId && meta.source !== 'forwarded';
}

// A UI message explicitly queued while the previous turn ran can be thousands of
// rows before its end. Never cross a turn boundary or infer ownership from prose.
export async function queuedManualInput(end: number, turnID: string, read: ReadBefore) {
    let before = end, candidate: number | undefined;
    for (let pageIndex = 0; pageIndex < 4 * compactPageLimit; pageIndex++) {
        const page = await read(before, relayPageSize);
        if (!page.messages.length) return;
        for (const row of page.messages) {
            if (!Number.isSafeInteger(row.seq) || row.seq < 1 || row.seq >= before || !row.content) return;
            before = row.seq;
            if (obj(row.content).role === 'user') {
                if (candidate || !manualInput(row) || obj(obj(row.content).meta).deliveryMode !== 'queue') return;
                candidate = row.seq;
            }
            const entry = sessionEvent(row.content);
            const turn = entry && turnMessage(row, entry);
            if (turn) return turn.turnID === turnID && turn.state === 'running' ? candidate : undefined;
        }
        if (!page.hasMore) return;
    }
    return undefined;
}

const terminalManualTurnStates = new Set(['completed', 'failed', 'partial', 'cancelled']);
const verificationRequiredPattern = /^(?:Error:\s*)?Verification Required\b/i;
const continuationCuePattern = /^(?:继续|继续吧|继续执行|请继续|接着做|continue|resume|retry|go on|proceed)[。！!.，,]*$/i;

export const isVerificationRequiredText = (text: string): boolean => verificationRequiredPattern.test(text.trim());
export const isContinuationCue = (text: string): boolean => continuationCuePattern.test(text.trim());

export type ManualContinuationEvidence = {
    attribution: 'explicit' | 'continuation_cue' | 'ambiguous';
    inputSeq: number;
    turnID: string;
    startSeq: number;
    state: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
    seq?: number;
    errorCode?: string;
    verificationRequired?: boolean;
};

function manualUserText(content: unknown): string {
    const body = obj(obj(content).content);
    return body.type === 'text' && typeof body.text === 'string' ? body.text : '';
}

/** Bounded forward scan after an ended/stopped turn to classify whether the next manual turn
 * clearly continues the original task, is ambiguous (needs user confirmation), or belongs elsewhere. */
export async function readManualContinuationAfter(
    afterSeq: number,
    oldTurnID: string,
    oldEndState: 'cancelled' | 'partial' | 'failed' | 'stopped',
    requestID: string,
    read: (cursor: number, limit: number) => Promise<MessagePage>,
): Promise<ManualContinuationEvidence | undefined> {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 1) return undefined;
    let cursor = oldEndState === 'stopped' ? afterSeq : afterSeq - 1;
    let anchorVerified = oldEndState === 'stopped';
    let manualInputCount = 0;
    let firstInputSeq = 0;
    let firstAttribution: ManualContinuationEvidence['attribution'] | undefined;
    let seenOtherTurnBeforeInput = false;
    let candidate: ManualContinuationEvidence | undefined;
    let verificationRequired = false;
    const endedBeforeCandidate = new Set<string>();
    const deadline = AbortSignal.timeout(8000);
    for (let pageIndex = 0; pageIndex < 50 && !deadline.aborted; pageIndex++) {
        const page = await read(cursor, 100);
        if (!page.messages.length) return candidate;
        for (const row of page.messages) {
            if (!Number.isSafeInteger(row.seq) || row.seq <= cursor) return candidate ? { ...candidate, attribution: 'ambiguous' } : undefined;
            cursor = row.seq;
            if (!anchorVerified) {
                if (row.seq < afterSeq) continue;
                if (row.seq === afterSeq) {
                    const entry = sessionEvent(row.content);
                    const turn = entry && turnMessage(row, entry);
                    if (!turn || turn.turnID !== oldTurnID || turn.state !== oldEndState) return undefined;
                    anchorVerified = true;
                    continue;
                }
                return undefined;
            }
            const content = obj(row.content);
            if (content.role === 'user') {
                const parsed = UserMessageSchema.safeParse(row.content);
                if (!parsed.success) return candidate ? { ...candidate, attribution: 'ambiguous' } : undefined;
                const meta = obj(content.meta);
                const isAutomation = meta.sentFrom === 'happy-automation' || Boolean(row.localId?.startsWith('automation:'));
                const dotSendRequestId = typeof meta.dotSendRequestId === 'string' ? meta.dotSendRequestId : undefined;
                if (dotSendRequestId && dotSendRequestId !== requestID) {
                    // Another task took ownership of the session.
                    return candidate;
                }
                if (isAutomation) {
                    if (!candidate && dotSendRequestId !== requestID) return undefined;
                    return candidate;
                }
                if (meta.deliveryMode === 'steer') continue;
                if (candidate && candidate.state !== 'running') return candidate;
                if (candidate && candidate.state === 'running') {
                    // Another manual input before the first turn finished: keep ambiguous only if first was ambiguous.
                    continue;
                }
                manualInputCount++;
                if (manualInputCount === 1) {
                    firstInputSeq = row.seq;
                    if (dotSendRequestId === requestID) {
                        firstAttribution = 'explicit';
                    } else if (!seenOtherTurnBeforeInput && isContinuationCue(manualUserText(row.content))) {
                        firstAttribution = 'continuation_cue';
                    } else {
                        firstAttribution = 'ambiguous';
                    }
                } else {
                    firstAttribution = 'ambiguous';
                }
                continue;
            }
            const entry = sessionEvent(row.content);
            if (!entry) continue;
            const turn = turnMessage(row, entry);
            if (!turn) {
                if (candidate && entry.turnID === candidate.turnID && typeof entry.event.text === 'string'
                    && (entry.event.t === 'text' && entry.event.thinking !== true || serviceError(entry.event, true))
                    && isVerificationRequiredText(entry.event.text)) {
                    verificationRequired = true;
                }
                continue;
            }
            if (turn.turnID === oldTurnID) continue;
            if (!candidate) {
                if (turn.state !== 'running') {
                    if (turn.turnID) endedBeforeCandidate.add(turn.turnID);
                    seenOtherTurnBeforeInput = true;
                    continue;
                }
                if (!turn.turnID || endedBeforeCandidate.has(turn.turnID)) continue;
                if (manualInputCount === 0) {
                    seenOtherTurnBeforeInput = true;
                    firstAttribution = 'ambiguous';
                    firstInputSeq = row.seq;
                }
                candidate = {
                    attribution: firstAttribution ?? 'ambiguous',
                    inputSeq: firstInputSeq,
                    turnID: turn.turnID,
                    startSeq: row.seq,
                    state: 'running',
                };
                continue;
            }
            if (turn.turnID === candidate.turnID && turn.state !== 'running') {
                candidate = {
                    ...candidate,
                    state: turn.state as ManualContinuationEvidence['state'],
                    seq: row.seq,
                    ...(turn.errorCode ? { errorCode: turn.errorCode } : {}),
                    ...(verificationRequired || turn.errorCode === 'verificationRequired' ? { verificationRequired: true } : {}),
                };
                return candidate;
            }
            if (turn.turnID !== candidate.turnID && turn.state === 'running') {
                return candidate.attribution === 'ambiguous' ? { ...candidate, attribution: 'ambiguous' } : candidate;
            }
        }
        if (!page.hasMore) return candidate;
    }
    return candidate ? { ...candidate, attribution: 'ambiguous' } : undefined;
}

/** A continuation keeps the original send receipt. Only its verified final turn
 * can establish an automated input at a different sequence. */
export async function readManualCompletedTurn(afterSeq: number, read: (cursor: number, limit: number) => Promise<MessagePage>,
    continuedTurn?: string) {
    let cursor = afterSeq - 1;
    let turnID: string | undefined;
    let completed = false;
    let steered = false;
    let steeredCompleted = false;
    const precedingTurns = new Set<string>();
    const deadline = AbortSignal.timeout(8000);
    while (!deadline.aborted) {
        const page = await read(cursor, 500);
        for (const row of page.messages) {
            if (row.seq !== ++cursor) return;
            if (row.seq === afterSeq) {
                const input = UserMessageSchema.safeParse(row.content);
                if (!input.success || !row.localId) return;
                const automation = input.data.meta?.sentFrom === 'happy-automation';
                if (automation && (!continuedTurn || !row.localId.startsWith('automation:'))) return;
                const id = automation ? row.localId.slice('automation:'.length) : row.localId;
                if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return;
                if (!automation) continuedTurn = undefined;
                steered = !automation && obj(obj(row.content).meta).deliveryMode === 'steer';
                continue;
            }
            const record = obj(row.content);
            if (record.role !== 'agent' && record.role !== 'session') return;
            if (obj(obj(obj(record.content).data).ev).t === 'file') return;
            const entry = sessionEvent(record);
            const turn = entry && turnMessage(row, entry);
            if (!turn) continue;
            if (!turn.turnID || completed) return;
            // A new input can be durable before the previous turn's outbox
            // commits its end. Only a new turn-start can bind this input,
            // unless an explicit steer was folded into the active turn.
            if (!turnID && turn.state !== 'running') {
                precedingTurns.add(turn.turnID);
                if (steered) {
                    if (terminalManualTurnStates.has(turn.state) && !steeredCompleted) steeredCompleted = true;
                    else return;
                }
            } else if (turn.state === 'running' && !turnID && !precedingTurns.has(turn.turnID)) {
                if (continuedTurn && turn.turnID !== continuedTurn) return;
                turnID = turn.turnID;
                steeredCompleted = false;
            } else if (terminalManualTurnStates.has(turn.state) && turnID === turn.turnID) {
                completed = true;
            } else return;
        }
        if (!page.hasMore) return (completed || steeredCompleted) ? cursor : undefined;
        if (!page.messages.length) return;
    }
    return undefined;
}

/** Prove at least one unconsumed Happy UI manual input exists strictly after afterSeq. */
export async function hasPendingManualWakeInput(afterSeq: number, read: (cursor: number, limit: number) => Promise<MessagePage>) {
    let cursor = afterSeq;
    let pendingManual = false;
    let activeTurn: string | undefined;
    const precedingTurns = new Set<string>();
    const deadline = AbortSignal.timeout(8000);
    while (!deadline.aborted) {
        const page = await read(cursor, 500);
        for (const row of page.messages) {
            if (row.seq !== ++cursor) return false;
            const user = UserMessageSchema.safeParse(row.content);
            if (user.success) {
                if (user.data.meta?.sentFrom === 'happy-automation') return false;
                if (user.data.content.text.trim() === '/sleep') continue;
                if (!row.localId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.localId)) return false;
                pendingManual = true;
                activeTurn = undefined;
                continue;
            }
            const record = obj(row.content);
            if (record.role !== 'agent' && record.role !== 'session') return false;
            if (obj(obj(obj(record.content).data).ev).t === 'file') continue;
            const entry = sessionEvent(record);
            const turn = entry && turnMessage(row, entry);
            if (!turn || !pendingManual) continue;
            if (!turn.turnID) return false;
            if (!activeTurn && turn.state !== 'running') precedingTurns.add(turn.turnID);
            else if (turn.state === 'running' && !activeTurn && !precedingTurns.has(turn.turnID)) activeTurn = turn.turnID;
            else if (turn.state !== 'running' && activeTurn === turn.turnID) {
                pendingManual = false;
                activeTurn = undefined;
            }
        }
        if (!page.hasMore) return pendingManual;
        if (!page.messages.length) return false;
    }
    return false;
}

const agyQuotaServicePattern = /^⚠\s*Individual quota reached\b/i;
const serviceError = (event: Record<string, unknown>, includeServiceErrors: boolean) =>
    includeServiceErrors && event.t === 'service' && (
        typeof event.text === 'string' && (event.text.startsWith('Error: ') || agyQuotaServicePattern.test(event.text.trim()))
        || Boolean(executorFailureFieldsSchemaSafe(event))
    );

export type ExecutorFailureCategory = 'quota' | 'rate_limit' | 'network' | 'process_interrupted' | 'model_error' | 'input_required' | 'deterministic';

/** Normalize only the executor's own service-error channel (CodeBuddy/AGY JSON-RPC envelope).
 * Never infer failure state from ordinary model prose or user text, and never treat every 429 as quota. */
export function classifyExecutorServiceError(text: string, nowMs = Date.now()): ExecutorFailure | undefined {
    return classifySharedServiceError(text, nowMs);
}

// Deliberate projection, not recursive serialization of decrypted records.
export function projectMessage(
    row: Pick<Row, 'id' | 'seq' | 'content'> & Partial<Pick<Row, 'localId'>>,
    includeServiceErrors = false,
    schedulingCodexThread?: string,
    includeUserInputs = false,
    includeSchedulingEvidence = false,
) {
    if ((schedulingCodexThread || includeUserInputs || includeSchedulingEvidence) && obj(row.content).role === 'user') {
        const meta = obj(obj(row.content).meta);
        const manual = meta.sentFrom !== 'happy-automation';
        const dotSendRequestId = typeof meta.dotSendRequestId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(meta.dotSendRequestId)
            ? meta.dotSendRequestId : undefined;
        const dotTaskId = typeof meta.dotTaskId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(meta.dotTaskId)
            ? meta.dotTaskId : undefined;
        return {
            ...position(row),
            kind: 'input' as const,
            ...(includeSchedulingEvidence && row.localId ? { localId: row.localId } : {}),
            ...(manual ? { manual: true as const } : {}),
            ...(includeSchedulingEvidence && manual && !row.localId?.startsWith('automation:') && meta.deliveryMode !== 'steer'
                && meta.dotSendRequestId === undefined && meta.dotTaskId === undefined && typeof meta.sentFrom === 'string'
                ? { independentInput: true as const } : {}),
            ...(dotSendRequestId ? { dotSendRequestId } : {}),
            ...(dotTaskId ? { dotTaskId } : {}),
        };
    }
    const entry = sessionEvent(row.content);
    if (entry) {
        const turn = turnMessage(row, entry);
        if (turn) {
            const nativeQuotaFailure = schedulingCodexThread && turn.turnID && turn.state === 'failed'
                && entry.event.errorCode === 'usageLimitExceeded' && entry.body.id === `${schedulingCodexThread}:${turn.turnID}:end`;
            return nativeQuotaFailure ? { ...turn, nativeQuotaFailure: true as const } : turn;
        }
        const { event, turnID } = entry;
        const isServiceError = serviceError(event, includeServiceErrors);
        if (includeSchedulingEvidence) {
            if (event.t === 'tool-call-start' && typeof event.call === 'string' && event.call) {
                return { ...position(row), kind: 'tool-start' as const, turnID, call: event.call };
            }
            if (event.t === 'tool-call-end' && typeof event.call === 'string' && event.call) {
                return { ...position(row), kind: 'tool-end' as const, turnID, call: event.call };
            }
            if (!isServiceError && (event.t === 'text' && event.thinking === true || event.t === 'start' || event.t === 'stop' || event.t === 'file'
                || event.t === 'service' && typeof event.text === 'string' && event.text.trim().length > 0)) {
                return { ...position(row), kind: 'turn-activity' as const, turnID };
            }
        }
        if (typeof event.text === 'string' && (event.t === 'text' && event.thinking !== true || isServiceError)) {
            const explicit = event.t === 'service' ? executorFailureFieldsSchemaSafe(event) : undefined;
            const classified = isServiceError ? classifyExecutorServiceError(event.text) : undefined;
            const failure = classified ?? explicit;
            const protocolMeta = textProtocolMeta(entry.body, event);
            return textMessage(position(row), turnID, event.text, false, {
                ...protocolMeta,
                ...(isServiceError || explicit ? { serviceError: true as const } : {}),
                ...(failure ? { errorCode: failure.errorCode, ...failureWireFields(failure) } : {}),
            });
        }
    }
    const body = obj(obj(row.content).content);
    if (body.type === 'text' && typeof body.text === 'string') {
        const redacted = redact(body.text);
        return { ...position(row), kind: 'text' as const, text: sliceSafeUtf16(redacted, 0, textLimit).text };
    }
    return { ...position(row), kind: 'omitted' as const };
}

/** Bounded backward lookup to prove whether tool calls closed in a candidate synthetic turn started in an earlier ended turn. */
export async function findToolStartTurnsBefore(
    calls: readonly string[],
    readBefore: ReadBefore,
    beforeSeq: number,
): Promise<{ callTurns: Map<string, string>; endedTurns: Set<string> }> {
    const remaining = new Set(calls);
    const callTurns = new Map<string, string>();
    const endedTurns = new Set<string>();
    if (!remaining.size || beforeSeq <= 1) return { callTurns, endedTurns };
    let before = beforeSeq;
    for (let pageIndex = 0; pageIndex < 4 && before > 1 && remaining.size > 0; pageIndex++) {
        const page = await readBefore(before, Math.min(relayPageSize, before - 1));
        if (!page.messages.length) break;
        for (const row of page.messages) {
            if (!Number.isSafeInteger(row.seq) || row.seq <= 0 || row.seq >= before) break;
            before = row.seq;
            const entry = sessionEvent(row.content);
            if (!entry) continue;
            const turn = turnMessage(row, entry);
            if (turn && turn.state !== 'running' && turn.turnID) endedTurns.add(turn.turnID);
            if (entry.event.t === 'tool-call-start' && typeof entry.event.call === 'string' && remaining.has(entry.event.call) && entry.turnID) {
                callTurns.set(entry.event.call, entry.turnID);
                remaining.delete(entry.event.call);
            }
        }
        if (!page.hasMore) break;
    }
    return { callTurns, endedTurns };
}

type ReadBefore = (before: number, limit: number) => Promise<MessagePage>;
/** The original send and its observed terminal cursor, supplied only by the trusted queue. */
export type TurnWindow = { seq: number; cursor: number; closeout?: boolean };
const relayPageSize = 500;
const compactPageLimit = 12;
// Match the App's latest-history cursor and the Relay's PostgreSQL int4 seq.
const latestRelayCursor = 2_147_483_647;

async function readRecent(readBefore: ReadBefore, visit: (row: Row) => boolean, window?: TurnWindow) {
    let before = window ? Math.min(latestRelayCursor, window.cursor + 1) : latestRelayCursor, nextCursor = 0;
    // A later turn may already have pushed this one outside the recent history.
    // An authenticated window can page further, but never past the original send.
    const pageLimit = window ? 4 * compactPageLimit : compactPageLimit;
    for (let index = 0; index < pageLimit; index++) {
        const limit = window ? Math.min(relayPageSize, before - window.seq - 1) : relayPageSize;
        if (limit <= 0) break;
        const page = await readBefore(before, limit);
        if (page.hasMore && !page.messages.length) throw new ControlError('INVALID_RELAY_RESPONSE');
        for (const row of page.messages) {
            if (!Number.isSafeInteger(row.seq) || row.seq <= 0 || row.seq >= before) throw new ControlError('INVALID_RELAY_RESPONSE');
            // Legacy socket writes allocate a seq before localId deduplication. Gaps
            // are legitimate, but crossing the original send cannot supply a start.
            if (window && row.seq <= window.seq) return { nextCursor, limited: true };
            before = row.seq;
            if (!nextCursor) nextCursor = row.seq;
            if (visit(row)) return { nextCursor, limited: false };
        }
        if (!page.hasMore) return { nextCursor, limited: !!window };
    }
    return { nextCursor, limited: true };
}

export async function readLatestTurn(readBefore: ReadBefore) {
    let turn: TurnMessage | undefined;
    const { nextCursor, limited } = await readRecent(readBefore, row => {
        const entry = sessionEvent(row.content);
        turn = entry && turnMessage(row, entry);
        return Boolean(turn);
    });
    return { turn, nextCursor, messages: [], hasMore: false, truncated: limited };
}

type TextItem = { first: Position; lastSeq: number; snapshot?: string; chunks: Map<number, string>; incomplete: boolean };
type FullTurnText = {
    position: Position;
    lastSeq: number;
    text: string;
    incomplete: boolean;
    serviceError?: true;
    errorCode?: string;
    failureKind?: ExecutorFailure['failureKind'];
    retryable?: boolean;
    retryAt?: string;
    failureActions?: ExecutorFailure['actions'];
};

function assembleFullText(item: TextItem): FullTurnText {
    const snapshot = item.snapshot ?? '', parts = [snapshot];
    let offset = snapshot.length, incomplete = item.incomplete;
    for (const [start, text] of [...item.chunks].sort(([left], [right]) => left - right)) {
        if (start + text.length <= snapshot.length) continue;
        if (start !== offset) { incomplete = true; break; }
        parts.push(text);
        offset += text.length;
    }
    return {
        position: item.first,
        lastSeq: item.lastSeq,
        text: redact(parts.join('')),
        incomplete,
    };
}

export type TurnResultReadOptions = { charOffset?: number; maxChars?: number };

export async function readTurnResult(
    readBefore: ReadBefore,
    turnID: string,
    includeServiceErrors: boolean,
    window?: TurnWindow,
    options?: TurnResultReadOptions,
) {
    const markers: { start?: TurnMessage; end?: TurnMessage } = {};
    const items = new Map<string, TextItem>();
    const fullTexts: FullTurnText[] = [];
    const outputImages: z.infer<typeof deliveredImage>[] = [];
    let lastToolSeq = 0;
    let sourceBudget = turnSourceBudget;
    const retain = (text: string) => {
        const retained = text.slice(0, Math.min(sourceBudget, text.length));
        sourceBudget -= retained.length;
        return retained;
    };
    const { nextCursor, limited } = await readRecent(readBefore, row => {
        const entry = sessionEvent(row.content);
        if (!entry || entry.turnID !== turnID) return false;
        const turn = turnMessage(row, entry);
        if (turn?.state === 'running') {
            markers.start = turn;
            return true;
        }
        if (turn) {
            if (markers.end && markers.end.state !== turn.state) throw new ControlError('INVALID_RELAY_RESPONSE');
            markers.end ??= turn;
            return false;
        }
        const { body, event } = entry;
        if (markers.end && event.t === 'file') collectImage(row, turnID, outputImages);
        if (isToolProtocolEvent(event)) {
            if (row.seq > lastToolSeq) lastToolSeq = row.seq;
            return false;
        }
        if (typeof event.text !== 'string'
            || !(event.t === 'text' && event.thinking !== true || serviceError(event, includeServiceErrors))) return false;
        const itemID = body.codexItemId, offset = event.textOffset;
        if (event.t !== 'text' || typeof itemID !== 'string' || !itemID || typeof offset !== 'number'
            || !Number.isSafeInteger(offset) || offset < 0) {
            const text = retain(event.text);
            const isService = serviceError(event, includeServiceErrors);
            const explicit = event.t === 'service' ? executorFailureFieldsSchemaSafe(event) : undefined;
            const classified = isService ? classifyExecutorServiceError(event.text) : undefined;
            const failure = classified ?? explicit;
            fullTexts.push({
                position: position(row),
                lastSeq: row.seq,
                text: redact(text),
                incomplete: text.length !== event.text.length,
                ...(isService || explicit ? { serviceError: true as const } : {}),
                ...(failure ? { errorCode: failure.errorCode, ...failureWireFields(failure) } : {}),
            });
            return false;
        }

        const item = items.get(itemID) ?? { first: position(row), lastSeq: row.seq, chunks: new Map<number, string>(), incomplete: false };
        item.first = position(row);
        if (row.seq > item.lastSeq) item.lastSeq = row.seq;
        items.set(itemID, item);
        // A snapshot supersedes earlier deltas for its item. In reverse order,
        // the only retained deltas are potential suffixes after the snapshot.
        if (item.snapshot !== undefined || !event.text) return false;
        const snapshot = event.textSnapshot === true;
        if (snapshot && offset !== 0) { item.incomplete = true; return false; }
        const duplicate = item.chunks.get(offset);
        if (!snapshot && duplicate !== undefined) {
            item.incomplete ||= duplicate !== event.text;
            return false;
        }
        const text = retain(event.text);
        item.incomplete ||= text.length !== event.text.length;
        if (snapshot) item.snapshot = text;
        else if (text) item.chunks.set(offset, text);
        return false;
    }, window);

    if (!markers.end) {
        return { messages: markers.start ? [markers.start] : [], ready: false, outcome: 'unknown', nextCursor,
            hasMore: false, truncated: limited || !!window, ...(lastToolSeq ? { lastToolSeq } : {}) };
    }
    for (const item of items.values()) fullTexts.push(assembleFullText(item));
    const nonEmptyAscending = fullTexts
        .filter(item => item.text.length > 0)
        .sort((left, right) => left.position.seq - right.position.seq);

    // Protocol-based distinction between intermediate pre-tool narration and final post-tool reply.
    // Never guess from prose or drop real errors: keep service errors always, and keep earlier text
    // whenever no non-empty text exists after the last tool event (e.g. failure/partial/no-tool turns).
    const postToolReply = lastToolSeq > 0
        ? nonEmptyAscending.filter(item => !item.serviceError && item.lastSeq > lastToolSeq && item.text.trim().length > 0)
        : [];
    const selectedItems = postToolReply.length > 0
        ? nonEmptyAscending.filter(item => item.serviceError || item.lastSeq > lastToolSeq)
        : nonEmptyAscending;

    const baseTruncated = limited || !markers.start;
    const anySelectedIncomplete = selectedItems.some(item => item.incomplete);
    const fullText = selectedItems.map(item => item.text).join('\n\n');
    const totalChars = fullText.length;
    const explicitCharPaging = options?.charOffset !== undefined || options?.maxChars !== undefined;

    if (explicitCharPaging) {
        const requestedStart = options?.charOffset ?? 0;
        const requestedLimit = Math.min(options?.maxChars ?? textLimit, textLimit);
        const messages: (TurnMessage | TextMessage)[] = [];
        if (markers.start) messages.push(markers.start);
        let hasMoreChars = false;
        let nextCharOffset: number | undefined;
        let actualStart = requestedStart;
        if (selectedItems.length > 0 && requestedStart < totalChars) {
            const sliced = sliceSafeUtf16(fullText, requestedStart, requestedLimit);
            actualStart = sliced.start;
            hasMoreChars = sliced.next < totalChars;
            if (hasMoreChars) nextCharOffset = sliced.next;
            const anchor = selectedItems.at(-1)!;
            const firstFailure = selectedItems.find(item => item.serviceError || item.errorCode);
            messages.push({
                ...anchor.position,
                kind: 'text' as const,
                turnID,
                text: sliced.text,
                truncated: hasMoreChars || anySelectedIncomplete,
                textLength: totalChars,
                charOffset: sliced.start,
                ...(hasMoreChars ? { nextCharOffset: sliced.next } : {}),
                phase: 'final' as const,
                ...(firstFailure?.serviceError ? { serviceError: true as const } : {}),
                ...(firstFailure?.errorCode ? { errorCode: firstFailure.errorCode } : {}),
                ...(firstFailure?.failureKind ? { failureKind: firstFailure.failureKind } : {}),
                ...(firstFailure?.retryable !== undefined ? { retryable: firstFailure.retryable } : {}),
                ...(firstFailure?.retryAt ? { retryAt: firstFailure.retryAt } : {}),
                ...(firstFailure?.failureActions?.length ? { failureActions: firstFailure.failureActions } : {}),
            });
        }
        messages.push(markers.end);
        messages.sort((left, right) => left.seq - right.seq);
        return {
            messages,
            ready: true,
            outcome: markers.end.state,
            ...(outputImages.length ? { outputImages: outputImages.reverse() } : {}),
            nextCursor,
            hasMore: false,
            truncated: baseTruncated || anySelectedIncomplete || hasMoreChars,
            totalChars,
            charOffset: actualStart,
            ...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
            hasMoreChars,
            ...(lastToolSeq ? { lastToolSeq } : {}),
        };
    }

    // Standard view=compact: preserve complete multi-item output when within budget,
    // and emit an exact contiguous prefix from charOffset=0 with nextCharOffset when exceeding
    // single-item (16k), response budget (48k / 128k closeout), or message limit (98 / 500).
    let resultBudget = window?.closeout ? 128_000 : 48_000;
    let truncated = baseTruncated || anySelectedIncomplete;
    const messageLimit = window?.closeout ? relayPageSize : 98;
    const emittedTexts: TextMessage[] = [];
    for (const item of selectedItems) {
        if (emittedTexts.length >= messageLimit || resultBudget <= 0) {
            truncated = true;
            break;
        }
        const maxForItem = Math.min(textLimit, resultBudget);
        if (item.text.length <= maxForItem) {
            emittedTexts.push({
                ...item.position,
                kind: 'text' as const,
                turnID,
                text: item.text,
                truncated: item.incomplete,
                phase: 'final' as const,
                ...(item.serviceError ? { serviceError: true as const } : {}),
                ...(item.errorCode ? { errorCode: item.errorCode } : {}),
                ...(item.failureKind ? { failureKind: item.failureKind } : {}),
                ...(item.retryable !== undefined ? { retryable: item.retryable } : {}),
                ...(item.retryAt ? { retryAt: item.retryAt } : {}),
                ...(item.failureActions?.length ? { failureActions: item.failureActions } : {}),
            });
            resultBudget -= item.text.length;
        } else {
            const sliced = sliceSafeUtf16(item.text, 0, maxForItem);
            if (sliced.text.length > 0) {
                emittedTexts.push({
                    ...item.position,
                    kind: 'text' as const,
                    turnID,
                    text: sliced.text,
                    truncated: true,
                    textLength: item.text.length,
                    charOffset: 0,
                    nextCharOffset: sliced.next,
                    phase: 'final' as const,
                    ...(item.serviceError ? { serviceError: true as const } : {}),
                    ...(item.errorCode ? { errorCode: item.errorCode } : {}),
                    ...(item.failureKind ? { failureKind: item.failureKind } : {}),
                    ...(item.retryable !== undefined ? { retryable: item.retryable } : {}),
                    ...(item.retryAt ? { retryAt: item.retryAt } : {}),
                    ...(item.failureActions?.length ? { failureActions: item.failureActions } : {}),
                });
            }
            truncated = true;
            break;
        }
    }
    const emittedJoinedLen = emittedTexts.map(m => m.text).join('\n\n').length;
    const hasMoreChars = emittedJoinedLen < totalChars;
    const messages: (TurnMessage | TextMessage)[] = [...emittedTexts];
    if (markers.start) messages.push(markers.start);
    messages.push(markers.end);
    messages.sort((left, right) => left.seq - right.seq);
    return {
        messages,
        ready: true,
        outcome: markers.end.state,
        ...(outputImages.length ? { outputImages: outputImages.reverse() } : {}),
        nextCursor,
        hasMore: false,
        truncated: truncated || hasMoreChars,
        totalChars,
        charOffset: 0,
        ...(hasMoreChars ? { nextCharOffset: emittedJoinedLen } : {}),
        hasMoreChars,
        ...(lastToolSeq ? { lastToolSeq } : {}),
    };
}
