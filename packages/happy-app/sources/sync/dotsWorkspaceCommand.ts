import { z } from 'zod';
import { workspaceDiscardTaskSchema, type WorkspaceDiscardTask } from '@slopus/happy-wire';
import { MMKV } from 'react-native-mmkv';
import { AsyncLock } from '@/utils/lock';
import { apiSocket } from './apiSocket';
import type { Encryption } from './encryption/encryption';
import { dotSupplementReceipt, dotsWorkspaceCommandTarget, isDotsWorkspaceCommand, storedDotsRequestSchema, TestloopDotsRequestSchema, TestloopDotsSnapshotSchema,
    type DotsWorkspaceCommand, type TestloopDotsRequest } from './testloopDots';

const resultSchema = z.object({ schemaVersion: z.literal(1), workspaceId: z.string().uuid(), requestId: z.string().uuid(),
    status: z.enum(['unknown', 'queued', 'processing', 'applied', 'rejected']), error: z.string().max(1000).nullable(),
    snapshot: TestloopDotsSnapshotSchema.optional() });
export type DotsWorkspaceCommandResult = z.infer<typeof resultSchema>;
export function isTerminalDotsWorkspaceResult(result: DotsWorkspaceCommandResult) {
    return result.status === 'applied' || result.status === 'rejected';
}

export type DotsWorkspaceCommandScope = { serverUrl: string; sessionId: string; workspaceId: string;
    encryption: Pick<Encryption, 'anonID' | 'encryptRaw' | 'decryptRaw'> };
const pending = new MMKV({ id: 'dots-workspace-commands' });
const locks = new Map<string, AsyncLock>();
const listeners = new Map<string, Set<() => void>>();
const scopeKey = (scope: DotsWorkspaceCommandScope) => JSON.stringify([
    scope.encryption.anonID, scope.serverUrl, scope.sessionId, scope.workspaceId,
]);
// Old clients abort workspace loading on any unrecognised command in their key range.
const editPrefix = 'dot-edit:';
const clonePrefix = 'dot-clone:';
const archivePrefix = 'dot-archived:';
const abandonedPrefix = 'dot-abandoned:';
const targetKey = (scope: DotsWorkspaceCommandScope, command: DotsWorkspaceCommand) => {
    const prefix = command.action === 'clone' ? clonePrefix
        : command.action === 'update' && (command.expectedEditVersion || 'renewProject' in command) ? editPrefix
        : '';
    return `${prefix}${scopeKey(scope)}:${dotsWorkspaceCommandTarget(command) ?? 'create'}`;
};
const archiveKey = (scope: DotsWorkspaceCommandScope, dotId: string, dotSessionId: string) =>
    `${archivePrefix}${scopeKey(scope)}:${dotId}:${dotSessionId}`;
const abandonedKey = (scope: DotsWorkspaceCommandScope, requestId: string) =>
    `${abandonedPrefix}${scopeKey(scope)}:${requestId}`;
const bindingSchema = z.object({ serverUrl: z.string(), sessionId: z.string(), workspaceId: z.string().uuid() });
const stateSchema = z.object({ command: storedDotsRequestSchema, result: resultSchema.optional() });
const storedSchema = z.discriminatedUnion('schemaVersion', [
    bindingSchema.merge(stateSchema).extend({ schemaVersion: z.literal(1) }),
    bindingSchema.merge(stateSchema).extend({ schemaVersion: z.literal(2), accountId: z.string() }),
]);
const archiveRecordSchema = bindingSchema.extend({
    schemaVersion: z.literal(1),
    accountId: z.string(),
    dotId: z.string().uuid(),
    dotSessionId: z.string().min(1).max(200),
    requestId: z.string().uuid(),
    outcome: z.enum(['archived', 'missing']),
});
const abandonedRecordSchema = bindingSchema.extend({
    schemaVersion: z.literal(1),
    accountId: z.string(),
    requestId: z.string().uuid(),
});
export type DotsWorkspaceCommandState = { command: DotsWorkspaceCommand; result?: DotsWorkspaceCommandResult };
export type ReconciledDotArchive = { dotId: string; dotSessionId: string; requestId: string; outcome: 'archived' | 'missing' };

const PRE_ENQUEUE_REJECTION_CODES = new Set([
    'assistant_dots_invalid_command',
    'workspace_invalid_request',
    'workspace_not_authorized',
    'assistant_dots_workspace_not_authorized',
    'dot_project_setup_required',
    'agy_hosted_acp_unverified',
    'assistant_dots_request_limit',
    'dot_clone_source_not_found',
    'dot_clone_unsupported',
    'dot_clone_control_unavailable',
]);

export class DotsWorkspaceCommandRejectedError extends Error {
    readonly code: string;
    constructor(code: string) {
        super(code);
        this.code = code;
    }
}

export function isPreEnqueueDotsRejection(error: unknown): error is DotsWorkspaceCommandRejectedError {
    return error instanceof DotsWorkspaceCommandRejectedError && PRE_ENQUEUE_REJECTION_CODES.has(error.code);
}
function locked<T>(scope: DotsWorkspaceCommandScope, action: () => Promise<T>): Promise<T> {
    const key = scopeKey(scope);
    let lock = locks.get(key);
    if (!lock) { lock = new AsyncLock(); locks.set(key, lock); }
    return lock.inLock(action);
}

function checkedCommand(command: TestloopDotsRequest, stored = false): DotsWorkspaceCommand {
    const checked = (stored ? storedDotsRequestSchema : TestloopDotsRequestSchema).safeParse(command);
    if (!checked.success || !isDotsWorkspaceCommand(checked.data))
        throw new Error('dots_command_invalid_request');
    return checked.data;
}

export function subscribeDotsWorkspaceCommand(scope: DotsWorkspaceCommandScope, listener: () => void): () => void {
    const key = scopeKey(scope);
    let group = listeners.get(key);
    if (!group) { group = new Set(); listeners.set(key, group); }
    group.add(listener);
    return () => { group.delete(listener); if (!group.size) listeners.delete(key); };
}

async function saveState(scope: DotsWorkspaceCommandScope, state: DotsWorkspaceCommandState): Promise<void> {
    const encrypted = await scope.encryption.encryptRaw({ schemaVersion: 2, accountId: scope.encryption.anonID,
        serverUrl: scope.serverUrl, sessionId: scope.sessionId, workspaceId: scope.workspaceId, ...state });
    pending.set(targetKey(scope, state.command), encrypted);
    for (const listener of listeners.get(scopeKey(scope)) ?? []) listener();
}

async function loadState(scope: DotsWorkspaceCommandScope, key: string): Promise<DotsWorkspaceCommandState | null> {
    try {
        const raw = pending.getString(key);
        if (!raw) return null;
        const stored = storedSchema.parse(await scope.encryption.decryptRaw(raw));
        const command = checkedCommand(stored.command, true);
        if (stored.workspaceId !== scope.workspaceId || stored.sessionId !== scope.sessionId || stored.serverUrl !== scope.serverUrl
            || (stored.schemaVersion === 1 ? key !== scopeKey(scope)
                : stored.accountId !== scope.encryption.anonID || key !== targetKey(scope, command)))
            throw new Error('scope_changed');
        const { result } = stored;
        if (result) {
            checkedResult(result, scope.workspaceId, command);
            if (!isTerminalDotsWorkspaceResult(result)) throw new Error('not_terminal');
        }
        return { command, ...(result ? { result } : {}) };
    } catch { throw new Error('dots_command_local_recovery_invalid'); }
}

/** A newer target record supersedes v1 for that target. Other targets leave the v1 intent intact. */
export async function loadDotsWorkspaceCommandStates(scope: DotsWorkspaceCommandScope): Promise<DotsWorkspaceCommandState[]> {
    const key = scopeKey(scope);
    // All ranges use the same scope lock and logical target conflict checks.
    const [legacy, ...others] = await Promise.all([key, ...pending.getAllKeys().filter(stored =>
        stored.startsWith(`${key}:`) || stored.startsWith(`${editPrefix}${key}:`) || stored.startsWith(`${clonePrefix}${key}:`))]
        .map(stored => loadState(scope, stored)));
    const states = others.filter(state => state !== null);
    if (legacy && !states.some(state => targetKey(scope, state.command) === targetKey(scope, legacy.command))) states.unshift(legacy);
    if (new Set(states.map(state => state.command.requestId)).size !== states.length) throw new Error('dots_command_local_recovery_invalid');
    return states;
}

/** Only the caller that persists a new intent may send it. */
export async function saveDotsWorkspaceCommand(scope: DotsWorkspaceCommandScope, command: DotsWorkspaceCommand): Promise<boolean> {
    return locked(scope, async () => {
        const checked = checkedCommand(command);
        const states = await loadDotsWorkspaceCommandStates(scope);
        const duplicate = states.find(state => state.command.requestId === checked.requestId);
        if (duplicate) {
            if (JSON.stringify(duplicate.command) !== JSON.stringify(checked)) throw new Error('dots_command_request_conflict');
            return false;
        }
        const target = dotsWorkspaceCommandTarget(checked);
        if (states.some(state => !state.result && dotsWorkspaceCommandTarget(state.command) === target))
            throw new Error('dots_command_pending');
        await saveState(scope, { command: checked });
        return true;
    });
}

/** Keep each target's last terminal receipt for mounted observers and reload. */
export async function settleDotsWorkspaceCommand(scope: DotsWorkspaceCommandScope, command: DotsWorkspaceCommand, result: DotsWorkspaceCommandResult): Promise<void> {
    checkedResult(result, scope.workspaceId, command);
    if (!isTerminalDotsWorkspaceResult(result)) throw new Error('dots_command_unconfirmed');
    return locked(scope, async () => {
        const previous = await loadState(scope, targetKey(scope, command)) ?? await loadState(scope, scopeKey(scope));
        if (!previous || previous.result || previous.command.requestId !== command.requestId) return;
        if (JSON.stringify(previous.command) !== JSON.stringify(checkedCommand(command, true))) throw new Error('dots_command_request_conflict');
        await saveState(scope, { command: previous.command, result });
    });
}

/**
 * Remove a host-unknown pending intent after explicit user confirmation.
 * Verifies the exact unsettled requestId inside the scope lock so a concurrent
 * settlement or newer command is never clobbered, and records a tombstone so
 * legacy workspace chat history will not re-import the discarded intent.
 */
export async function discardDotsWorkspaceCommand(scope: DotsWorkspaceCommandScope, command: DotsWorkspaceCommand): Promise<boolean> {
    const checked = checkedCommand(command, true);
    return locked(scope, async () => {
        const candidates = [targetKey(scope, checked), scopeKey(scope)];
        let matchedKey: string | null = null;
        for (const candidate of candidates) {
            const state = await loadState(scope, candidate);
            if (state && !state.result && state.command.requestId === checked.requestId) {
                matchedKey = candidate;
                break;
            }
        }
        if (!matchedKey) return false;
        const encryptedTombstone = await scope.encryption.encryptRaw({
            schemaVersion: 1,
            accountId: scope.encryption.anonID,
            serverUrl: scope.serverUrl,
            sessionId: scope.sessionId,
            workspaceId: scope.workspaceId,
            requestId: checked.requestId,
        });
        pending.set(abandonedKey(scope, checked.requestId), encryptedTombstone);
        pending.delete(matchedKey);
        for (const listener of listeners.get(scopeKey(scope)) ?? []) listener();
        return true;
    });
}

export async function loadAbandonedDotsCommandIds(scope: DotsWorkspaceCommandScope): Promise<Set<string>> {
    const prefix = `${abandonedPrefix}${scopeKey(scope)}:`;
    const keys = pending.getAllKeys().filter(stored => stored.startsWith(prefix));
    const ids = new Set<string>();
    for (const stored of keys) {
        try {
            const raw = pending.getString(stored);
            if (!raw) continue;
            const parsed = abandonedRecordSchema.parse(await scope.encryption.decryptRaw(raw));
            if (parsed.accountId !== scope.encryption.anonID || parsed.serverUrl !== scope.serverUrl
                || parsed.sessionId !== scope.sessionId || parsed.workspaceId !== scope.workspaceId
                || stored !== abandonedKey(scope, parsed.requestId)) continue;
            ids.add(parsed.requestId);
        } catch {
            // Ignore unreadable tombstones rather than blocking workspace load.
        }
    }
    return ids;
}

export async function saveReconciledDotArchive(scope: DotsWorkspaceCommandScope, record: ReconciledDotArchive): Promise<void> {
    return locked(scope, async () => {
        const key = archiveKey(scope, record.dotId, record.dotSessionId);
        const existingRaw = pending.getString(key);
        if (existingRaw) {
            try {
                const parsed = archiveRecordSchema.parse(await scope.encryption.decryptRaw(existingRaw));
                if (parsed.accountId === scope.encryption.anonID && parsed.serverUrl === scope.serverUrl
                    && parsed.sessionId === scope.sessionId && parsed.workspaceId === scope.workspaceId
                    && parsed.dotId === record.dotId && parsed.dotSessionId === record.dotSessionId
                    && parsed.requestId === record.requestId && parsed.outcome === record.outcome) {
                    return;
                }
            } catch {
                // Overwrite corrupt marker below.
            }
        }
        const encrypted = await scope.encryption.encryptRaw({
            schemaVersion: 1,
            accountId: scope.encryption.anonID,
            serverUrl: scope.serverUrl,
            sessionId: scope.sessionId,
            workspaceId: scope.workspaceId,
            ...record,
        });
        pending.set(key, encrypted);
        for (const listener of listeners.get(scopeKey(scope)) ?? []) listener();
    });
}

export async function loadReconciledDotArchives(scope: DotsWorkspaceCommandScope): Promise<ReconciledDotArchive[]> {
    const prefix = `${archivePrefix}${scopeKey(scope)}:`;
    const keys = pending.getAllKeys().filter(stored => stored.startsWith(prefix));
    const results: ReconciledDotArchive[] = [];
    for (const stored of keys) {
        try {
            const raw = pending.getString(stored);
            if (!raw) continue;
            const parsed = archiveRecordSchema.parse(await scope.encryption.decryptRaw(raw));
            if (parsed.accountId !== scope.encryption.anonID || parsed.serverUrl !== scope.serverUrl
                || parsed.sessionId !== scope.sessionId || parsed.workspaceId !== scope.workspaceId
                || stored !== archiveKey(scope, parsed.dotId, parsed.dotSessionId)) continue;
            results.push({
                dotId: parsed.dotId,
                dotSessionId: parsed.dotSessionId,
                requestId: parsed.requestId,
                outcome: parsed.outcome,
            });
        } catch {
            // Ignore corrupt archive markers; live reconciliation will re-verify safely.
        }
    }
    return results;
}

function checkedResult(result: DotsWorkspaceCommandResult, workspaceId: string, command: DotsWorkspaceCommand): DotsWorkspaceCommandResult {
    const snapshot = result.snapshot;
    const invalidCloneResult = result.status === 'applied' && command.action === 'clone' && snapshot?.cloneResult !== undefined
        && (snapshot.cloneResult.sourceDotId !== command.sourceDotId
            || !snapshot.dots.some(dot => dot.id === snapshot.cloneResult!.clonedDotId));
    if (result.workspaceId !== workspaceId || result.requestId !== command.requestId
        || snapshot && (snapshot.workspaceId !== workspaceId || snapshot.requestId !== command.requestId)
        || result.status === 'applied' && (!snapshot?.ok || result.error !== null)
        || result.status === 'applied' && command.action === 'delete' && snapshot?.deletedDot?.id !== command.dotId
        || invalidCloneResult
        || result.status === 'rejected' && (!result.error || snapshot?.ok === true)
        || !isTerminalDotsWorkspaceResult(result) && snapshot !== undefined)
        throw new Error('dots_command_invalid_response');
    return result;
}

export type DotSupplementBinding = {
    workspaceId: string; dotId: string; dotSessionId: string; taskId: string; sendRequestID: string; turnID?: string;
};
type DotSupplementAction = DotSupplementBinding & { requestID: string } & (
    { operation: 'supplement'; delivery: 'immediate' | 'queue'; text: string }
    | { operation: 'supplement'; delivery: 'continue'; text: string; executionSessionId: string; model?: string; speed?: 'standard' | 'fast' }
    | { operation: 'supplement'; delivery: 'confirm'; text: string; executionSessionId: string; confirmTurnID: string; confirmSeq: number }
    | { operation: 'supplement-receipt' }
);
const supplementEnvelope = z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), data: dotSupplementReceipt.extend({
        schemaVersion: z.literal(1), action: z.literal('work-action'), operation: z.enum(['supplement', 'supplement-receipt']),
        workspaceId: z.string(), dotId: z.string(), dotSessionId: z.string(), taskId: z.string(), sendRequestID: z.string(),
    }) }),
    z.object({ ok: z.literal(false), error: z.string() }),
]);

/** A timeout or mismatched response can only be reconciled by the original request ID. */
export async function requestDotSupplement(sessionId: string, action: DotSupplementAction): Promise<z.infer<typeof dotSupplementReceipt>> {
    const result = await dotsCommandRequest(() => apiSocket.sessionRPC(sessionId, 'testloop-dots-command',
        { schemaVersion: 1, action: 'work-action', ...action }));
    const envelope = supplementEnvelope.safeParse(result);
    if (!envelope.success) throw new Error('dots_command_invalid_response');
    if (!envelope.data.ok) {
        if (action.operation === 'supplement-receipt' || envelope.data.error === 'assistant_dots_operation_failed'
            || envelope.data.error === 'assistant_dot_binding_changed') throw new Error(envelope.data.error);
        return { requestID: action.requestID, status: 'failed', reason: envelope.data.error };
    }
    const reply = envelope.data.data;
    if (reply.workspaceId !== action.workspaceId || reply.dotId !== action.dotId || reply.dotSessionId !== action.dotSessionId
        || reply.taskId !== action.taskId || reply.operation !== action.operation || reply.sendRequestID !== action.sendRequestID
        || reply.requestID !== action.requestID || (action.turnID && reply.turnID !== action.turnID)
        || reply.status === 'delivered' && (!reply.turnID || action.operation === 'supplement' && action.delivery === 'queue'))
        throw new Error('dots_command_invalid_response');
    return dotSupplementReceipt.parse(reply);
}

export type InboxChange = { operation: 'pin'; message: { id: string; excerpt: string; createdAt: string } }
    | { operation: 'clip'; source: import('./dotClip').ClipSource; text: string }
    | { operation: 'undo-clip' }
    | { operation: 'dispose'; version: string; state: 'open' | 'handled' | 'parked' };
export type DotWorkAction = { dotId: string; dotSessionId: string; taskId: string } & (
    { operation: 'dismiss'; releasedTask?: WorkspaceDiscardTask }
    | { operation:'restore' }
    | { operation: 'inbox'; change: InboxChange }
    | { operation:'refresh-closeout'; sendRequestID:string }
    | { operation:'retry-create'; createRequestID:string }
    | { operation:'stop-launch-watch'; createRequestID:string }
    | { operation:'continue-launch'; createRequestID:string }
    | { operation: 'queue-review'; sendRequestID: string; executionSessionId: string; token: string; checkedAt: string;
        confirmed: true; decision: 'ack' | 'remove' | 'resume' }
    | { operation: 'cancel'; sendRequestID: string }
    | { operation: 'continue-archived'; sendRequestID: string }
    | { operation: 'ignore-manual-turn'; turnID: string }
    | { operation: 'auto-continue'; enabled: boolean }
);
const continuationRequestID = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const continuationReply = z.object({ continuationTaskId: z.string().uuid(), continuationSessionId: z.string().max(200).regex(/^[A-Za-z0-9_-]+$/).optional(),
    continuationCreateRequestID: continuationRequestID, continuationSendRequestID: continuationRequestID.optional(), continuationStatus: z.string().min(1).max(80) });
const workActionReply = z.object({ schemaVersion: z.literal(1), action: z.literal('work-action'), workspaceId: z.string(),
    dotId: z.string(), dotSessionId: z.string(), taskId: z.string(), sendRequestID: z.string().optional(), createRequestID:z.string().optional(), releasedTask:workspaceDiscardTaskSchema.optional(),
    decision: z.string().optional(), token: z.string().optional(), executionSessionId: z.string().optional(), turnID: z.string().optional(),
    operation: z.enum(['inbox', 'queue-review', 'cancel', 'dismiss', 'restore','retry-create','stop-launch-watch','continue-launch','refresh-closeout','continue-archived','ignore-manual-turn','auto-continue']),
    status: z.enum(['checked','dismissed', 'restored', 'canceled', 'finished', 'pending', 'recovered', 'ignored']),
    autoContinueEnabled: z.boolean().optional(), autoContinueNextAt: z.string().optional() })
    .merge(continuationReply.partial());
const workActionEnvelope = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), data: workActionReply }),
    z.object({ ok: z.literal(false), error: z.string() })]);

export async function requestDotWorkAction(sessionId: string, workspaceId: string, action: DotWorkAction) {
    const result = await dotsCommandRequest(() => apiSocket.sessionRPC(sessionId, 'testloop-dots-command',
        { schemaVersion: 1, action: 'work-action', workspaceId, ...action }));
    const envelope = workActionEnvelope.safeParse(result);
    if (!envelope.success) throw new Error('dots_command_invalid_response');
    if (!envelope.data.ok) throw new Error(envelope.data.error);
    const reply = envelope.data.data;
    const noContinuationFields = !reply.continuationTaskId && !reply.continuationSessionId && !reply.continuationCreateRequestID
        && !reply.continuationSendRequestID && !reply.continuationStatus;
    const validArchivedContinuation = action.operation !== 'continue-archived' || reply.sendRequestID === action.sendRequestID
        && (reply.status === 'finished'
            ? noContinuationFields
            : reply.status === 'pending' && reply.continuationTaskId !== action.taskId && continuationReply.safeParse(reply).success
                && reply.continuationCreateRequestID !== action.sendRequestID && reply.continuationSendRequestID !== action.sendRequestID
                && reply.continuationSendRequestID !== reply.continuationCreateRequestID);
    const validLaunchContinuation = action.operation !== 'continue-launch' || reply.createRequestID === action.createRequestID
        && reply.sendRequestID === undefined
        && (reply.status === 'recovered' || reply.status === 'finished'
            ? noContinuationFields
            : reply.status === 'pending' && reply.continuationTaskId !== action.taskId && continuationReply.safeParse(reply).success
                && reply.continuationCreateRequestID !== action.createRequestID && reply.continuationSendRequestID !== action.createRequestID
                && reply.continuationSendRequestID !== reply.continuationCreateRequestID);
    const expectedCreateID = action.operation === 'retry-create' || action.operation === 'stop-launch-watch' || action.operation === 'continue-launch'
        ? action.createRequestID : undefined;
    if (reply.workspaceId !== workspaceId || reply.dotId !== action.dotId || reply.dotSessionId !== action.dotSessionId
        || reply.taskId !== action.taskId || reply.operation !== action.operation
        || (reply.releasedTask ? action.operation!=='dismiss'||!action.releasedTask
            || reply.releasedTask.queueID!==action.releasedTask.queueID||reply.releasedTask.requestID!==action.releasedTask.requestID
            || reply.releasedTask.grantID!==action.releasedTask.grantID || reply.releasedTask.state!==action.releasedTask.state || reply.releasedTask.sessionID!==action.releasedTask.sessionID : action.operation==='dismiss'&&!!action.releasedTask)
        || reply.createRequestID !== expectedCreateID
        || !validArchivedContinuation || !validLaunchContinuation
        || (action.operation === 'inbox' ? reply.status !== 'checked'
            : action.operation==='refresh-closeout' ? reply.status!=='checked' || reply.sendRequestID!==action.sendRequestID
            : action.operation==='retry-create' ? !['pending','finished'].includes(reply.status) || reply.sendRequestID!==undefined
            : action.operation==='stop-launch-watch' ? !['canceled','recovered','finished','pending'].includes(reply.status) || reply.sendRequestID!==undefined
            : action.operation==='continue-archived' || action.operation==='continue-launch' ? false
            : action.operation === 'queue-review' ? reply.sendRequestID !== action.sendRequestID || reply.token !== action.token
                || reply.decision !== action.decision || reply.executionSessionId !== action.executionSessionId || !['finished','pending'].includes(reply.status)
            : action.operation === 'cancel' ? reply.sendRequestID !== action.sendRequestID || !['canceled', 'finished', 'pending'].includes(reply.status)
            : action.operation === 'ignore-manual-turn' ? reply.sendRequestID !== undefined || reply.turnID !== action.turnID || reply.status !== 'ignored'
            : action.operation === 'auto-continue' ? reply.sendRequestID !== undefined || reply.status !== 'checked'
                || reply.autoContinueEnabled !== action.enabled
                || (action.enabled && typeof reply.autoContinueNextAt !== 'string')
            : reply.sendRequestID !== undefined || reply.status !== (action.operation === 'dismiss' ? 'dismissed' : 'restored')))
        throw new Error('dots_command_invalid_response');
    return reply.status;
}

const resultEnvelope = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), data: resultSchema }),
    z.object({ ok: z.literal(false), error: z.string().min(1).max(1000) })]);

export async function dotsCommandRequest(send: () => Promise<unknown>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([send(),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 10000); })]);
    } catch { throw new Error('dots_command_transport_unconfirmed'); }
    finally { clearTimeout(timer); }
}

async function commandRPC(sessionId: string, workspaceId: string, command: DotsWorkspaceCommand, receiptOnly: boolean) {
    const payload = { schemaVersion: 1, workspaceId, command: checkedCommand(command, receiptOnly) };
    const reply = await dotsCommandRequest(() => receiptOnly ? apiSocket.sessionRPC(sessionId, 'testloop-dots-read', { ...payload, action: 'receipt' })
        : apiSocket.sessionRPC(sessionId, 'testloop-dots-command', payload));
    const envelope = resultEnvelope.safeParse(reply);
    if (!envelope.success) throw new Error('dots_command_invalid_response');
    if (!envelope.data.ok) throw new DotsWorkspaceCommandRejectedError(envelope.data.error);
    return checkedResult(envelope.data.data, workspaceId, command);
}

export function requestDotsWorkspaceCommand(sessionId: string, workspaceId: string, command: DotsWorkspaceCommand) {
    return commandRPC(sessionId, workspaceId, command, false);
}

export function readDotsWorkspaceCommandReceipt(sessionId: string, workspaceId: string, command: DotsWorkspaceCommand) {
    return commandRPC(sessionId, workspaceId, command, true);
}
