import { taskDiscardReceipt, workspaceCloseoutEvidence } from './workspaceCloseout';
import { workspaceAdmissionSchema, type WorkspaceAdmission } from '@slopus/happy-wire';
import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, statSync, writeFileSync, fsyncSync } from 'node:fs';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { MetadataStore } from './store';
import { privateDirectory, privateRead, acquireWin32FileLockSync, syncDirectory } from './privateFs';
import { ApiError, QueueLedgerError } from './schema';
import { absoluteSystemPath } from './pathUtils';
import { hash, type Journal } from '../journal';
import type { SendAttempt } from './gateway';
import { canonicalBody } from './auth';
import { z } from 'zod';
import { checkoutDigest, storedExecutionSchema, objectID, testEvidenceSchema, restrictedExecution, usesProjectWriteSlot, type TestEvidence } from './execution';
import { concurrencyPolicySchema, normalizeConcurrency, DEFAULT_PROJECT_WRITE_CONCURRENCY, type ConcurrencyPolicy } from './concurrency';
import { decodeDispatch, encodeDispatch, sleepLeaseSchema } from './taskQueueDispatchCompatibility';
import { reclaimRecord } from './workspaceReclaimState';
import { readReclaimRequest, reclaimRequestFenced, wakeWorkspaceReclaim } from './workspaceReclaimRequests';
import { workspaceIdleCloseFenced } from './workspaceIdleProof';
import { decodeCandidates, encodeCandidates, holdsReviewCheckout } from './taskQueueCompatibility';

export { holdsReviewCheckout } from './taskQueueCompatibility';
import type { Execution } from './execution';
export type Resource = { key: string; mode: 'shared' | 'exclusive' };
export type QueueBlocker = {
    kind: 'same_grant_session' | 'external_session' | 'other_grant' | 'reserved_waiter' | 'review_hold' | 'legacy_observation' | 'same_session' | 'machine_maintenance';
    resource: 'checkout' | 'declared' | 'machine' | 'session';
    resourceName?: string;
    sessionID?: string;
    since?: number;
};
export type LegacyCheck = { sessionID: string; resources: Resource[] };
export type Workspace = { id: string; grantID: string; projectID: string; root: string; cwd: string;
    permanentReclaim?: true; createRequestID?: string; closeoutOperations?: {id:string;fingerprint:string}[]; admission?: WorkspaceAdmission; closeoutHeld?: boolean;
    managedBy?: { machineID: string; uid: number };
    retirement?: { operationID: string; phase: 'retiring' | 'retired'; retainedRef: string; retainedCommit: string };
    repository: string; stage?: 'preparing' | 'ready'; preparationPID?: number; preparationError?: string; branch?: string; baseCommit?: string; execution: Execution; fingerprint: string;
    sessionID?: string; options?: Record<string, unknown>; resolvedOptions?: unknown; temporaryDirectory: string; port: number;
    candidateTree?: string; testCleanup?: 'removed' | 'retained' };
export type QueueTask = { id: string; requestID: string; grantID: string; workerID: string; sessionID: string; workspaceID?: string;
    fingerprint: string; authorization: string; text: string; resources: Resource[]; order: number;
    state: 'queued' | 'waiting-resource' | 'preparing' | 'running' | 'canceling' | 'completed' | 'failed' | 'cancelled' | 'blocked';
    reason?: string; dispatched: boolean; seq?: number; messageID?: string; turnID?: string; cursor: number;
    sleepLease?: z.infer<typeof sleepLeaseSchema>;
    reportDigest?: string; notBefore?: number; resultCommit?: string; worktreeDirty?: boolean; ownerPID?: number; processID?: number; legacy?: boolean; createdAt: number; finishedAt?: number;
    checkoutDigest?: string; reviewReleased?: boolean; testResult?: TestEvidence; resourceAt?: number; startedAt?: number; endedAt?: number;
    failureKind?: 'quota'|'rate_limit'|'network'|'process_interrupted'|'model_error'|'input_required'|'deterministic';
    retryable?: boolean; retryAt?: string; failureActions?: Array<'retry'|'switch_model'|'wait_input'|'continue'|'manual'> };
type Cancellation = { requestID: string; grantID: string; sessionID: string; sendRequestID?: string; fingerprint: string; taskIDs: string[] };
type State = { schedulers: Record<string,{lastSeen:number}>; cancellations: Cancellation[]; version: 2; policy: ConcurrencyPolicy; nextOrder: number; workspaces: Workspace[]; tasks: QueueTask[] };
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), digest = z.string().regex(/^[a-f0-9]{64}$/);
const resourceSchema = z.object({ key: z.string().min(1).max(256), mode: z.enum(['shared','exclusive']) }).strict();
const taskSchema = z.object({ id: digest, requestID: identifier, grantID: identifier, workerID: identifier, sessionID: identifier,
    workspaceID: digest.optional(), fingerprint: digest, authorization: z.string().max(64), text: z.string().max(100000), resources: z.array(resourceSchema).max(36), order: z.number().int().nonnegative(),
    state: z.enum(['queued','waiting-resource','preparing','running','canceling','completed','failed','cancelled','blocked']), reason: z.string().max(256).optional(), dispatched: z.boolean(),
    seq: z.number().int().nonnegative().optional(), messageID: z.string().optional(), turnID: z.string().optional(), cursor: z.number().int().nonnegative(),
    sleepLease: sleepLeaseSchema.optional(),
    reportDigest: digest.optional(), notBefore: z.number().nonnegative().optional(), resultCommit: z.string().regex(/^[a-f0-9]{40,64}$/).optional(), worktreeDirty: z.boolean().optional(), ownerPID: z.number().int().positive().optional(), processID: z.number().int().positive().optional(), legacy: z.boolean().optional(), createdAt: z.number().nonnegative(), finishedAt: z.number().nonnegative().optional(),
    checkoutDigest: checkoutDigest.optional(), reviewReleased: z.boolean().optional(), testResult: testEvidenceSchema.optional(),
    resourceAt: z.number().int().positive().optional(), startedAt: z.number().int().positive().optional(), endedAt: z.number().int().positive().optional(),
    failureKind: z.enum(['quota','rate_limit','network','process_interrupted','model_error','input_required','deterministic']).optional(),
    retryable: z.boolean().optional(), retryAt: z.iso.datetime().optional(),
    failureActions: z.array(z.enum(['retry','switch_model','wait_input','continue','manual'])).max(8).optional() }).strict();
const workspaceSchema = z.object({ id: digest, grantID: identifier, projectID: identifier, root: absoluteSystemPath, cwd: absoluteSystemPath, repository: absoluteSystemPath,
    permanentReclaim: z.literal(true).optional(), createRequestID: identifier.optional(), closeoutOperations:z.array(z.strictObject({id:identifier,fingerprint:digest})).max(64).optional(), admission: workspaceAdmissionSchema.optional(), closeoutHeld: z.boolean().optional(),
    managedBy: z.object({ machineID: identifier, uid: z.number().int().nonnegative() }).strict().optional(),
    retirement: z.object({ operationID: identifier, phase: z.enum(['retiring','retired']), retainedRef: z.string().max(256), retainedCommit: z.string().regex(/^[a-f0-9]{40,64}$/) }).strict().optional(),
    stage: z.enum(['preparing','ready']).optional(), preparationPID: z.number().int().positive().optional(), preparationError: z.string().optional(), branch: z.string().optional(), baseCommit: z.string().optional(), execution: storedExecutionSchema, fingerprint: digest, sessionID: identifier.optional(),
    options: z.record(z.string(),z.json()).optional(), resolvedOptions: z.json().optional(), temporaryDirectory: absoluteSystemPath, port: z.number().int().min(20000).max(60000),
    candidateTree: objectID.optional(), testCleanup: z.enum(['removed', 'retained']).optional() }).strict();
const cancellationSchema = z.object({ requestID: identifier, grantID: identifier, sessionID: identifier, sendRequestID: identifier.optional(), fingerprint: digest, taskIDs: z.array(digest).max(1000) }).strict();
const queuedSupplementSchema = z.object({ requestID: identifier, text: z.string().min(1).max(100000), createdAt: z.number().nonnegative() }).strict();
const queuedSupplementsSchema = z.array(queuedSupplementSchema).max(32);
export type QueuedSupplement = z.infer<typeof queuedSupplementSchema>;
const legacyStateSchema = z.object({ version: z.literal(1), maxConcurrency: z.number().int().min(1).max(4), nextOrder: z.number().int().nonnegative(),
    schedulers: z.record(z.string(),z.object({lastSeen:z.number().nonnegative()}).strict()), workspaces: z.array(workspaceSchema).max(40001), tasks: z.array(taskSchema).max(1000), cancellations: z.array(cancellationSchema).max(5000) }).strict();
const activeTaskLimit = 1000;
const defaultHotTerminalLimit = 128;
const defaultHotCancellationLimit = 128;
const defaultHotWorkspaceLimit = 128;
const defaultHotPayloadTargetBytes = 2 * 1024 * 1024;
function cancelRecovery(reason?: string) {
    if (reason === 'cancel_waiting_for_exit') return '已请求停止，等待原会话进程及进程组退出。';
    if (reason === 'cancel_target_unverified') return '无法核实原执行实例，已禁止向当前进程发出停止信号。';
    if (reason === 'authorization_revoked_execution_unconfirmed') return '授权已撤销，等待本机确认原进程组退出。';
    if (reason === 'observation_unavailable') return '暂时无法核对原会话进程及进程组的退出状态。';
    return '停止请求尚未确认，等待原实例的管理凭据或进程组退出证据。';
}
const schedulerRefreshMs = 5_000;
const schedulerPresenceMs = 10_000;
const coldTaskShardCount = 64;
const coldCancelShardCount = 16;
const coldWorkspaceShardCount = 64;
const coldSessionShardCount = 64;
const coldGrantShardCount = 16;
const coldTaskShardKey = (id: string) => `task-shard:${Number.parseInt(id.slice(0, 2), 16) & (coldTaskShardCount - 1)}`;
const coldCancelShardKey = (keyID: string) => `cancel-shard:${Number.parseInt(keyID.slice(0, 2), 16) & (coldCancelShardCount - 1)}`;
const coldWorkspaceShardKey = (id: string) => `workspace-shard:${Number.parseInt(id.slice(0, 2), 16) & (coldWorkspaceShardCount - 1)}`;
const coldSessionTasksShardKey = (sessionID: string) => `session-tasks-shard:${Number.parseInt(hash(sessionID).slice(0, 2), 16) & (coldSessionShardCount - 1)}`;
const coldWorkspaceSessionShardKey = (sessionID: string) => `workspace-session-shard:${Number.parseInt(hash(sessionID).slice(0, 2), 16) & (coldSessionShardCount - 1)}`;
const coldWorkspaceGrantShardKey = (grantID: string) => `workspace-grant-shard:${Number.parseInt(hash(grantID).slice(0, 2), 16) & (coldGrantShardCount - 1)}`;
const coldTaskShardSchema = z.array(taskSchema);
const coldCancelShardSchema = z.array(cancellationSchema);
const coldWorkspaceShardSchema = z.array(workspaceSchema);
const coldIndexShardSchema = z.record(z.string(), z.array(digest));
export type ColdQueueLookup = {
    task: (id: string) => QueueTask | null;
    taskByRequest: (grantID: string, requestID: string) => QueueTask | null;
    tasksForSession: (sessionID: string) => QueueTask[];
    cancellation: (grantID: string, requestID: string) => Cancellation | null;
    listTasks: () => QueueTask[];
    saveTask: (task: QueueTask) => void;
    workspace: (id: string) => Workspace | null;
    workspaceBySession: (sessionID: string) => Workspace | null;
    workspacesForGrant: (grantID: string) => Workspace[];
    listWorkspaces: () => Workspace[];
    saveWorkspace: (workspace: Workspace) => void;
};
const stateSchema = legacyStateSchema.omit({version:true,maxConcurrency:true}).extend({
    version: z.literal(2), policy: concurrencyPolicySchema, tasks: z.array(taskSchema),
}).strict();
const taskFingerprint = (t: Pick<QueueTask,'requestID'|'grantID'|'workerID'|'sessionID'|'authorization'|'text'|'resources'|'workspaceID'|'legacy'>) => hash(canonicalBody({
    requestID: t.requestID, grantID: t.grantID, workerID: t.workerID, sessionID: t.sessionID, authorization: t.authorization, text: t.text, resources: t.resources, workspaceID: t.workspaceID, legacy: t.legacy }));
const sendFence = (taskID: string, attempt: SendAttempt, claim: string | null) =>
    claim === null ? null : hash(canonicalBody([taskID, claim, attempt.sessionID, attempt.digest]));
export const terminalTask = (t: QueueTask) => ['completed', 'failed', 'cancelled'].includes(t.state);
function composeDispatchText(baseText: string, supplements: readonly QueuedSupplement[]): string {
    if (!supplements.length) return baseText;
    return `${baseText}\n\n【补充要求】\n${supplements.map(item => item.text).join('\n\n')}`;
}
const queueDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function openQueuePayload(stored: unknown, key: Buffer) {
    if (stored === null || typeof stored !== 'object' || !('sealed' in stored) || typeof stored.sealed !== 'string')
        throw new QueueLedgerError('envelope');
    const bytes = Buffer.from(stored.sealed, 'base64');
    if (bytes.length < 28) throw new QueueLedgerError('envelope');
    let clear: Buffer;
    try {
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(12, 28));
        clear = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    } catch { throw new QueueLedgerError('authentication'); }
    let json: string;
    try { json = queueDecoder.decode(clear); }
    catch { throw new QueueLedgerError('utf8'); }
    finally { clear.fill(0); }
    try { return { json, value: JSON.parse(json) as unknown }; }
    catch { throw new QueueLedgerError('json'); }
}

function sealQueuePayload(json: string, key: Buffer) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
    const payload = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    return { sealed: Buffer.concat([iv, cipher.getAuthTag(), payload]).toString('base64') };
}

function validateQueueState(state: unknown): asserts state is State {
    if (!stateSchema.safeParse(state).success) throw new QueueLedgerError('schema');
    const { tasks, workspaces, nextOrder } = state as State;
    if (tasks.filter(t => !terminalTask(t)).length > activeTaskLimit) throw new QueueLedgerError('schema');
    if (new Set(tasks.map(t => t.id)).size !== tasks.length || new Set(workspaces.map(w => w.id)).size !== workspaces.length
        || new Set(tasks.map(t => t.order)).size !== tasks.length
        || tasks.some(t => t.id !== hash(`${t.grantID}\n${t.requestID}`) || t.fingerprint !== taskFingerprint(t) || t.order >= nextOrder))
        throw new QueueLedgerError('identity');
}

export const RECOVERABLE_FAILURE_REASONS = [
    'usage_limit_exceeded',
    'rate_limited',
    'network_error',
    'process_interrupted',
    'model_error',
] as const;
export const recoverableBlockedReasons = new Set([
    'turn_interrupted_awaiting_user',
    'verification_required_awaiting_user',
    'input_required',
    ...RECOVERABLE_FAILURE_REASONS,
]);
const dormantBlockedReasons = new Set([
    ...recoverableBlockedReasons,
    'turn_ended_process_unconfirmed',
]);
export const recoverableFailedReasons = new Set([
    'partial_success',
    'turn_failed',
    'process_stopped_without_result',
    'execution_stopped',
    ...RECOVERABLE_FAILURE_REASONS,
]);
export const interruptedTask = (t: QueueTask): t is QueueTask & { seq: number; workspaceID: string; turnID: string; messageID: string } =>
    t.state === 'blocked' && Boolean(t.reason && recoverableBlockedReasons.has(t.reason))
    && !t.legacy && t.dispatched && !!t.workspaceID && !!t.seq && !!t.messageID && !!t.turnID;
export const dormantSleepableTask = (t: QueueTask): t is QueueTask & { seq: number; workspaceID: string; turnID: string; messageID: string } =>
    t.state === 'blocked' && Boolean(t.reason && dormantBlockedReasons.has(t.reason))
    && !t.legacy && t.dispatched && !!t.workspaceID && !!t.seq && !!t.messageID && !!t.turnID;
export const recoverableFailedTask = (t: QueueTask): t is QueueTask & { seq: number; workspaceID: string; turnID: string; messageID: string } =>
    t.state === 'failed' && Boolean(t.reason && recoverableFailedReasons.has(t.reason))
    && !t.legacy && t.dispatched && !!t.workspaceID && !!t.seq && !!t.messageID && !!t.turnID;
export const continuableTask = (t: QueueTask): t is QueueTask & { seq: number; workspaceID: string; turnID: string; messageID: string } =>
    interruptedTask(t) || recoverableFailedTask(t);
// The send still owns its session and receipt while the runner is parked.
// Cancelling that send must not acquire resources already given to a waiter.
export const manualReview = (t: QueueTask) => !t.legacy && !t.dispatched && t.state === 'blocked'
    && t.seq === undefined && !t.messageID && !t.turnID
    && (t.reason === 'manual_turn_completed_review_required' || t.reason === 'manual_turn_interrupted_review_required');
export const occupiesSlot = (t: QueueTask) => !terminalTask(t) && !manualReview(t) && !['queued', 'waiting-resource'].includes(t.state)
    && !(t.sleepLease?.phase === 'parked' && (dormantSleepableTask(t) || t.state === 'canceling'));
const cooperativePrefix = 'checkout-cooperative:';
const checkoutPrefix = 'checkout:';
export const isCheckoutResource = (key: string) => key.startsWith(checkoutPrefix) || key.startsWith(cooperativePrefix);
export const cooperativeCheckoutResource = (id: string) => cooperativePrefix + id;
const checkoutID = (key: string) => key.slice(key.startsWith(cooperativePrefix) ? cooperativePrefix.length : checkoutPrefix.length);
export const matchesCheckout = (key: string, id: string) => isCheckoutResource(key) && checkoutID(key) === id;
// Ordinary coordinated writers can overlap. A live snapshot or legacy/exclusive
// task on that checkout still conflicts, even if its own checkout lease is shared.
const conflicts = (a: readonly Resource[], b: readonly Resource[]) => a.some(x => b.some(y => x.key === y.key
    ? x.mode === 'exclusive' || y.mode === 'exclusive'
    : isCheckoutResource(x.key) && matchesCheckout(y.key, checkoutID(x.key))));
function blockerResource(taskResources: readonly Resource[], otherResources: readonly Resource[]): Pick<QueueBlocker, 'resource' | 'resourceName'> {
    if (conflicts(taskResources.filter(r => r.key === 'machine'), otherResources)) return { resource: 'machine' };
    const declared = taskResources.find(r => r.key.startsWith('declared:') && conflicts([r], otherResources));
    if (declared) return { resource: 'declared', resourceName: declared.key.slice('declared:'.length) };
    if (conflicts(taskResources.filter(r => isCheckoutResource(r.key)), otherResources)) return { resource: 'checkout' };
    return { resource: 'session' };
}
export const pendingConflict = (task: QueueTask, check: LegacyCheck) => check.sessionID !== task.sessionID && conflicts(task.resources, check.resources);
const reviewSource = (s: State, workspace?: Workspace) => {
    const candidate = workspace?.execution.candidate;
    if (candidate?.kind !== 'checkout') return;
    return s.tasks.find(t => t.grantID === workspace!.grantID && t.requestID === candidate.requestID && t.checkoutDigest === candidate.digest);
};
const releaseReview = (s: State, reviewer: QueueTask) => {
    if (!terminalTask(reviewer)) return;
    const source = reviewSource(s, s.workspaces.find(w => w.id === reviewer.workspaceID));
    if (source) source.reviewReleased = true;
    return source?.workspaceID;
};
function reviewBlockers(s: State, task: QueueTask) {
    const source = reviewSource(s, s.workspaces.find(w => w.id === task.workspaceID));
    return s.tasks.filter(t => holdsReviewCheckout(t) && t.id !== source?.id
        && conflicts(task.resources, t.resources.filter(r => isCheckoutResource(r.key))));
}

function fileStamp(path: string): string | undefined {
    try {
        const info = statSync(path, { bigint: true });
        if (!info.isFile() || info.nlink !== 1n) return undefined;
        return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}:${info.uid}:${info.gid}:${info.nlink}`;
    } catch {
        return undefined;
    }
}

/** Short synchronous transactions under the same kernel flock in every process.
 * Never expires a lock/lease on a timer. Flock releases on death; dispatched tasks do not.
 */
export class TaskQueue {
    private store: MetadataStore;
    private verifiedCache?: {
        queueStamp?: string;
        keyStamp?: string;
        policyBody: string;
        signature: string;
        state: State;
        canonicalJson: string;
    };
    private lastNoopOffloadKey?: string;
    private cleanedOrphanTmp = false;
    /** Late completions after a bounded worker drain must not write past ownership release. */
    closeWriter() { this.access.readOnly = true; }
    readonly policy: ConcurrencyPolicy;
    /** Compatibility for explicit old callers; absent machine limit has no artificial ceiling. */
    get maxConcurrency() { return this.policy.machineConcurrency ?? Infinity; }
    constructor(readonly directory: string, policy: Partial<ConcurrencyPolicy> | number = {},
        readonly access: { machineID?: string; readOnly?: boolean; upgradeImplicitProjectDefault?: boolean;
            hotTerminalLimit?: number; hotCancellationLimit?: number; hotWorkspaceLimit?: number; hotPayloadTargetBytes?: number } = {}) {
        this.policy = normalizeConcurrency(policy);
        this.store = new MetadataStore(directory, 64 * 1024 * 1024, !access.readOnly);
        if (!access.readOnly) this.transaction(() => undefined);
    }
    private archiveStore(create = false) {
        const archiveDirectory = join(this.directory, 'queue-archive');
        if (!create && !lstatSync(archiveDirectory, { throwIfNoEntry: false })) return null;
        return new MetadataStore(archiveDirectory, 64 * 1024 * 1024, create);
    }
    private readColdTask(id: string, key: Buffer): QueueTask | null {
        const archive = this.archiveStore(false);
        if (!archive) return null;
        const shardKey = coldTaskShardKey(id);
        const shard = this.readColdTaskShard(archive.get(shardKey), shardKey, key).find(t => t.id === id);
        if (shard) return shard;
        const stored = archive.get(`task:${id}`);
        return stored ? this.decodeColdTask(stored, key, id) : null;
    }
    private validateColdTask(t: QueueTask, expectedId?: string, expectedShardKey?: string): QueueTask {
        if (expectedId !== undefined && t.id !== expectedId
            || expectedShardKey !== undefined && coldTaskShardKey(t.id) !== expectedShardKey
            || t.id !== hash(`${t.grantID}\n${t.requestID}`)
            || t.fingerprint !== taskFingerprint(t))
            throw new QueueLedgerError('identity');
        return t;
    }
    private decodeColdTask(stored: unknown, key: Buffer, expectedId?: string): QueueTask {
        const { value } = openQueuePayload(stored, key);
        const parsed = taskSchema.safeParse(value);
        if (!parsed.success) throw new QueueLedgerError('schema');
        return this.validateColdTask(parsed.data, expectedId);
    }
    private readColdTaskShard(stored: unknown, shardKey: string, key: Buffer): QueueTask[] {
        if (!stored) return [];
        const { value } = openQueuePayload(stored, key);
        const parsed = coldTaskShardSchema.safeParse(value);
        if (!parsed.success) throw new QueueLedgerError('schema');
        return parsed.data.map(t => this.validateColdTask(t, undefined, shardKey));
    }
    private readColdCancelShard(stored: unknown, shardKey: string, key: Buffer): Cancellation[] {
        if (!stored) return [];
        const { value } = openQueuePayload(stored, key);
        const parsed = coldCancelShardSchema.safeParse(value);
        if (!parsed.success) throw new QueueLedgerError('schema');
        for (const c of parsed.data) {
            if (coldCancelShardKey(hash(`${c.grantID}\n${c.requestID}`)) !== shardKey)
                throw new QueueLedgerError('identity');
        }
        return parsed.data;
    }
    private readColdCancellation(grantID: string, requestID: string, key: Buffer): Cancellation | null {
        const archive = this.archiveStore(false);
        if (!archive) return null;
        const keyID = hash(`${grantID}\n${requestID}`);
        const shardKey = coldCancelShardKey(keyID);
        const inShard = this.readColdCancelShard(archive.get(shardKey), shardKey, key)
            .find(c => c.grantID === grantID && c.requestID === requestID);
        if (inShard) return inShard;
        const stored = archive.get(`cancel:${keyID}`);
        if (!stored) return null;
        const { value } = openQueuePayload(stored, key);
        const parsed = cancellationSchema.safeParse(value);
        if (!parsed.success) throw new QueueLedgerError('schema');
        const cancellation = parsed.data;
        if (cancellation.grantID !== grantID || cancellation.requestID !== requestID)
            throw new QueueLedgerError('identity');
        return cancellation;
    }
    private listColdTasks(key: Buffer): QueueTask[] {
        const archive = this.archiveStore(false);
        if (!archive) return [];
        const out = new Map<string, QueueTask>();
        for (const stored of archive.list<unknown>('task:')) {
            const task = this.decodeColdTask(stored, key);
            out.set(task.id, task);
        }
        for (let i = 0; i < coldTaskShardCount; i++) {
            const shardKey = `task-shard:${i}`;
            const stored = archive.get(shardKey);
            if (!stored) continue;
            for (const task of this.readColdTaskShard(stored, shardKey, key)) {
                out.set(task.id, task);
            }
        }
        return [...out.values()];
    }
    private readColdIndexShard(stored: unknown, shardKey: string, key: Buffer): Record<string, string[]> {
        if (!stored) return {};
        const { value } = openQueuePayload(stored, key);
        const parsed = coldIndexShardSchema.safeParse(value);
        if (!parsed.success) throw new QueueLedgerError('schema');
        return parsed.data;
    }
    private writeColdIndexUpdates(
        archive: MetadataStore,
        updates: Map<string, Map<string, Set<string>>>,
        key: Buffer,
    ) {
        for (const [shardKey, additions] of updates) {
            const existing = this.readColdIndexShard(archive.get(shardKey), shardKey, key);
            let changed = false;
            for (const [entryKey, ids] of additions) {
                const prev = existing[entryKey] ?? [];
                const merged = new Set(prev);
                const beforeSize = merged.size;
                for (const id of ids) merged.add(id);
                if (merged.size !== beforeSize) {
                    existing[entryKey] = [...merged];
                    changed = true;
                }
            }
            if (!changed) continue;
            const payload = coldIndexShardSchema.parse(existing);
            const expectedJSON = JSON.stringify(payload);
            archive.set(shardKey, sealQueuePayload(expectedJSON, key), staged => {
                const { json } = openQueuePayload(staged, key);
                if (json !== expectedJSON) throw new QueueLedgerError('content');
            });
        }
    }
    private readColdWorkspaceShard(stored: unknown, shardKey: string, key: Buffer): Workspace[] {
        if (!stored) return [];
        const { value } = openQueuePayload(stored, key);
        const parsed = coldWorkspaceShardSchema.safeParse(value);
        if (!parsed.success) throw new QueueLedgerError('schema');
        for (const w of parsed.data) {
            if (coldWorkspaceShardKey(w.id) !== shardKey)
                throw new QueueLedgerError('identity');
        }
        return parsed.data;
    }
    private readColdWorkspace(id: string, key: Buffer): Workspace | null {
        const archive = this.archiveStore(false);
        if (!archive) return null;
        const shardKey = coldWorkspaceShardKey(id);
        return this.readColdWorkspaceShard(archive.get(shardKey), shardKey, key).find(w => w.id === id) ?? null;
    }
    private readColdWorkspaceBySession(sessionID: string, key: Buffer): Workspace | null {
        const archive = this.archiveStore(false);
        if (!archive) return null;
        const shardKey = coldWorkspaceSessionShardKey(sessionID);
        const ids = this.readColdIndexShard(archive.get(shardKey), shardKey, key)[sessionID];
        if (!ids?.length) return null;
        for (let i = ids.length - 1; i >= 0; i--) {
            const w = this.readColdWorkspace(ids[i]!, key);
            if (w && w.sessionID === sessionID) return w;
        }
        return null;
    }
    private readColdWorkspacesForGrant(grantID: string, key: Buffer): Workspace[] {
        const archive = this.archiveStore(false);
        if (!archive) return [];
        const shardKey = coldWorkspaceGrantShardKey(grantID);
        const ids = this.readColdIndexShard(archive.get(shardKey), shardKey, key)[grantID];
        if (!ids?.length) return [];
        const byShard = new Map<string, Set<string>>();
        for (const id of ids) {
            const wsShard = coldWorkspaceShardKey(id);
            let set = byShard.get(wsShard);
            if (!set) { set = new Set(); byShard.set(wsShard, set); }
            set.add(id);
        }
        const out: Workspace[] = [];
        for (const [wsShard, wanted] of byShard) {
            for (const w of this.readColdWorkspaceShard(archive.get(wsShard), wsShard, key)) {
                if (wanted.has(w.id) && w.grantID === grantID) out.push(w);
            }
        }
        return out;
    }
    private listColdWorkspaces(key: Buffer): Workspace[] {
        const archive = this.archiveStore(false);
        if (!archive) return [];
        const out = new Map<string, Workspace>();
        for (let i = 0; i < coldWorkspaceShardCount; i++) {
            const shardKey = `workspace-shard:${i}`;
            const stored = archive.get(shardKey);
            if (!stored) continue;
            for (const w of this.readColdWorkspaceShard(stored, shardKey, key)) {
                out.set(w.id, w);
            }
        }
        return [...out.values()];
    }
    private saveColdWorkspaces(workspacesToSave: readonly Workspace[], key: Buffer) {
        if (!workspacesToSave.length) return;
        const archive = this.archiveStore(true)!;
        const grouped = new Map<string, Workspace[]>();
        const sessionUpdates = new Map<string, Map<string, Set<string>>>();
        const grantUpdates = new Map<string, Map<string, Set<string>>>();
        const addIndex = (target: Map<string, Map<string, Set<string>>>, shardKey: string, entryKey: string, id: string) => {
            let map = target.get(shardKey);
            if (!map) { map = new Map(); target.set(shardKey, map); }
            let set = map.get(entryKey);
            if (!set) { set = new Set(); map.set(entryKey, set); }
            set.add(id);
        };
        for (const w of workspacesToSave) {
            const parsed = workspaceSchema.parse(w);
            const shardKey = coldWorkspaceShardKey(parsed.id);
            let list = grouped.get(shardKey);
            if (!list) { list = []; grouped.set(shardKey, list); }
            list.push(parsed);
            if (parsed.sessionID) addIndex(sessionUpdates, coldWorkspaceSessionShardKey(parsed.sessionID), parsed.sessionID, parsed.id);
            addIndex(grantUpdates, coldWorkspaceGrantShardKey(parsed.grantID), parsed.grantID, parsed.id);
        }
        for (const [shardKey, additions] of grouped) {
            const existing = this.readColdWorkspaceShard(archive.get(shardKey), shardKey, key);
            const merged = new Map<string, Workspace>();
            for (const item of existing) merged.set(item.id, item);
            for (const item of additions) merged.set(item.id, item);
            const payload = coldWorkspaceShardSchema.parse([...merged.values()]);
            const expectedJSON = JSON.stringify(payload);
            archive.set(shardKey, sealQueuePayload(expectedJSON, key), staged => {
                const { json } = openQueuePayload(staged, key);
                if (json !== expectedJSON) throw new QueueLedgerError('content');
            });
        }
        this.writeColdIndexUpdates(archive, sessionUpdates, key);
        this.writeColdIndexUpdates(archive, grantUpdates, key);
    }
    private readColdTasksForSession(sessionID: string, key: Buffer): QueueTask[] {
        const archive = this.archiveStore(false);
        if (!archive) return [];
        if (archive.get<number>('session-tasks-indexed') !== 1) {
            return this.listColdTasks(key).filter(t => t.sessionID === sessionID);
        }
        const shardKey = coldSessionTasksShardKey(sessionID);
        const ids = this.readColdIndexShard(archive.get(shardKey), shardKey, key)[sessionID];
        if (!ids?.length) return [];
        const byShard = new Map<string, Set<string>>();
        for (const id of ids) {
            const taskShard = coldTaskShardKey(id);
            let set = byShard.get(taskShard);
            if (!set) { set = new Set(); byShard.set(taskShard, set); }
            set.add(id);
        }
        const out = new Map<string, QueueTask>();
        for (const [taskShard, wanted] of byShard) {
            for (const task of this.readColdTaskShard(archive.get(taskShard), taskShard, key)) {
                if (wanted.has(task.id) && task.sessionID === sessionID) out.set(task.id, task);
            }
        }
        for (const id of ids) {
            if (out.has(id)) continue;
            const legacy = archive.get(`task:${id}`);
            if (legacy) {
                const task = this.decodeColdTask(legacy, key, id);
                if (task.sessionID === sessionID) out.set(task.id, task);
            }
        }
        return [...out.values()].sort((a, b) => a.order - b.order);
    }
    private saveColdTasks(tasksToSave: readonly QueueTask[], key: Buffer) {
        if (!tasksToSave.length) return;
        const archive = this.archiveStore(true)!;
        const needsBackfill = archive.get<number>('session-tasks-indexed') !== 1;
        const grouped = new Map<string, QueueTask[]>();
        const sessionUpdates = new Map<string, Map<string, Set<string>>>();
        const addSessionTask = (sessionID: string, id: string) => {
            const shardKey = coldSessionTasksShardKey(sessionID);
            let map = sessionUpdates.get(shardKey);
            if (!map) { map = new Map(); sessionUpdates.set(shardKey, map); }
            let set = map.get(sessionID);
            if (!set) { set = new Set(); map.set(sessionID, set); }
            set.add(id);
        };
        if (needsBackfill) {
            for (const existing of this.listColdTasks(key)) addSessionTask(existing.sessionID, existing.id);
        }
        for (const t of tasksToSave) {
            const shardKey = coldTaskShardKey(t.id);
            let list = grouped.get(shardKey);
            if (!list) { list = []; grouped.set(shardKey, list); }
            list.push(taskSchema.parse(this.validateColdTask(t, undefined, shardKey)));
            addSessionTask(t.sessionID, t.id);
        }
        for (const [shardKey, additions] of grouped) {
            const existing = this.readColdTaskShard(archive.get(shardKey), shardKey, key);
            const merged = new Map<string, QueueTask>();
            for (const item of existing) merged.set(item.id, item);
            for (const item of additions) merged.set(item.id, item);
            const payload = coldTaskShardSchema.parse([...merged.values()]);
            const expectedJSON = JSON.stringify(payload);
            archive.set(shardKey, sealQueuePayload(expectedJSON, key), staged => {
                const { json } = openQueuePayload(staged, key);
                if (json !== expectedJSON) throw new QueueLedgerError('content');
            });
        }
        this.writeColdIndexUpdates(archive, sessionUpdates, key);
        if (needsBackfill) archive.set('session-tasks-indexed', 1);
    }
    private saveColdCancellations(cancelsToSave: readonly Cancellation[], key: Buffer) {
        if (!cancelsToSave.length) return;
        const archive = this.archiveStore(true)!;
        const grouped = new Map<string, Cancellation[]>();
        for (const c of cancelsToSave) {
            const keyID = hash(`${c.grantID}\n${c.requestID}`);
            const shardKey = coldCancelShardKey(keyID);
            let list = grouped.get(shardKey);
            if (!list) { list = []; grouped.set(shardKey, list); }
            list.push(cancellationSchema.parse(c));
        }
        for (const [shardKey, additions] of grouped) {
            const existing = this.readColdCancelShard(archive.get(shardKey), shardKey, key);
            const merged = new Map<string, Cancellation>();
            for (const item of existing) merged.set(`${item.grantID}\0${item.requestID}`, item);
            for (const item of additions) merged.set(`${item.grantID}\0${item.requestID}`, item);
            const payload = coldCancelShardSchema.parse([...merged.values()]);
            const expectedJSON = JSON.stringify(payload);
            archive.set(shardKey, sealQueuePayload(expectedJSON, key), staged => {
                const { json } = openQueuePayload(staged, key);
                if (json !== expectedJSON) throw new QueueLedgerError('content');
            });
        }
    }
    private saveColdTask(t: QueueTask, key: Buffer) {
        this.saveColdTasks([t], key);
    }
    private saveColdWorkspace(w: Workspace, key: Buffer) {
        this.saveColdWorkspaces([w], key);
    }
    private offloadSettled(state: State, key: Buffer, byteOverflow: boolean) {
        const hotTaskCap = this.access.hotTerminalLimit ?? defaultHotTerminalLimit;
        const hotCancelCap = this.access.hotCancellationLimit ?? defaultHotCancellationLimit;
        const hotWorkspaceCap = this.access.hotWorkspaceLimit ?? defaultHotWorkspaceLimit;
        const keepTasks = byteOverflow ? Math.min(16, hotTaskCap) : hotTaskCap;
        const keepCancels = byteOverflow ? Math.min(16, hotCancelCap) : hotCancelCap;
        const keepWorkspaces = byteOverflow ? Math.min(32, hotWorkspaceCap) : hotWorkspaceCap;
        const keepPinnedSessions = byteOverflow ? Math.min(16, hotTaskCap) : Math.min(64, hotTaskCap);

        const workspacesById = new Map(state.workspaces.map(w => [w.id, w]));
        const nonTerminalIds = new Set(state.tasks.filter(t => !terminalTask(t)).map(t => t.id));
        const activeCancelTaskIds = new Set<string>();
        for (const c of state.cancellations) {
            if (c.taskIDs.some(id => nonTerminalIds.has(id))) {
                for (const id of c.taskIDs) activeCancelTaskIds.add(id);
            }
        }
        // Prioritize the most recently active sessions' latest terminal tasks so hot idle
        // sleep checks stay fast, while still bounding resident count via cold session index.
        const latestActiveSessionTask = new Map<string, { order: number; id: string }>();
        for (const t of state.tasks) {
            if (!terminalTask(t)) continue;
            const w = t.workspaceID ? workspacesById.get(t.workspaceID) : undefined;
            if (!w || w.retirement) continue;
            const prev = latestActiveSessionTask.get(t.sessionID);
            if (!prev || t.order > prev.order) latestActiveSessionTask.set(t.sessionID, { order: t.order, id: t.id });
        }
        const pinnedSessionTaskIds = new Set(
            [...latestActiveSessionTask.values()]
                .sort((a, b) => b.order - a.order)
                .slice(0, keepPinnedSessions)
                .map(v => v.id),
        );

        const hardPinnedTask = (t: QueueTask) => {
            if (!terminalTask(t) || holdsReviewCheckout(t) || activeCancelTaskIds.has(t.id)) return true;
            const w = t.workspaceID ? workspacesById.get(t.workspaceID) : undefined;
            if (w?.execution.mode === 'worktree' && w.retirement?.phase !== 'retired') return true;
            if (w?.execution.candidate?.kind === 'test' && !w.testCleanup) return true;
            if (w && w.admission && !w.closeoutHeld && !w.retirement
                && t.dispatched && t.seq && t.turnID && t.cursor > t.seq && !t.reportDigest) return true;
            return false;
        };

        const nonPinnedEligible = state.tasks
            .filter(t => !hardPinnedTask(t) && !pinnedSessionTaskIds.has(t.id))
            .sort((a, b) => a.order - b.order);
        const keepNonPinned = Math.max(0, keepTasks - pinnedSessionTaskIds.size);
        const offloadTasks = nonPinnedEligible.slice(0, Math.max(0, nonPinnedEligible.length - keepNonPinned));
        const offloadedTaskIds = new Set(offloadTasks.map(t => t.id));
        const remainingTasks = offloadTasks.length ? state.tasks.filter(t => !offloadedTaskIds.has(t.id)) : state.tasks;

        const hotTaskWorkspaceIds = new Set<string>();
        for (const t of remainingTasks) {
            if (t.workspaceID) hotTaskWorkspaceIds.add(t.workspaceID);
        }
        const eligibleWorkspaces = state.workspaces.filter(w => {
            if (hotTaskWorkspaceIds.has(w.id)) return false;
            if (w.stage === 'preparing' || w.closeoutHeld) return false;
            if (w.execution.mode === 'worktree' && w.retirement?.phase !== 'retired') return false;
            if (w.execution.candidate?.kind === 'test' && !w.testCleanup) return false;
            return true;
        });
        const offloadWorkspaces = eligibleWorkspaces.slice(0, Math.max(0, eligibleWorkspaces.length - keepWorkspaces));
        const offloadedWorkspaceIds = new Set(offloadWorkspaces.map(w => w.id));
        const remainingWorkspaces = offloadWorkspaces.length
            ? state.workspaces.filter(w => !offloadedWorkspaceIds.has(w.id))
            : state.workspaces;

        const eligibleCancels = state.cancellations.filter(c => {
            if (c.taskIDs.some(id => nonTerminalIds.has(id) || activeCancelTaskIds.has(id))) return false;
            if (!c.sendRequestID && remainingWorkspaces.some(w => w.grantID === c.grantID && w.sessionID === c.sessionID && !w.retirement)) return false;
            return true;
        });
        const offloadCancels = eligibleCancels.slice(0, Math.max(0, eligibleCancels.length - keepCancels));
        if (!offloadTasks.length && !offloadWorkspaces.length && !offloadCancels.length) return false;

        this.saveColdTasks(offloadTasks, key);
        this.saveColdWorkspaces(offloadWorkspaces, key);
        this.saveColdCancellations(offloadCancels, key);
        const offloadedCancelKeys = new Set(offloadCancels.map(c => `${c.grantID}\0${c.requestID}`));
        state.tasks = remainingTasks;
        state.workspaces = remainingWorkspaces;
        state.cancellations = state.cancellations.filter(c => !offloadedCancelKeys.has(`${c.grantID}\0${c.requestID}`));
        return true;
    }
    transaction<T>(fn: (s: State, cold?: ColdQueueLookup) => T, readOnly = false): T {
        if(this.access.readOnly&&!readOnly)throw new ApiError('QUEUE_READ_ONLY',503);
        readOnly ||= Boolean(this.access.readOnly);
        privateDirectory(this.directory);
        let fd: number | undefined;
        let releaseWinLock: (() => void) | undefined;
        let payloadKey: Buffer | undefined;
        try {
            if (process.platform === 'win32') {
                try {
                    releaseWinLock = acquireWin32FileLockSync(join(this.directory, '.queue-lock.win'), 5000);
                } catch {
                    throw new ApiError('QUEUE_UNAVAILABLE', 503);
                }
            } else {
                fd = openSync(join(this.directory, '.queue-lock'), (readOnly ? constants.O_RDONLY : constants.O_CREAT | constants.O_RDWR) | constants.O_NOFOLLOW, 0o600);
                const stat = fstatSync(fd);
                if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new ApiError('QUEUE_UNAVAILABLE', 503);
                // No async work in this critical section. Contention waits in the kernel, with a bound.
                if (spawnSync('flock', [readOnly ? '--shared' : '--exclusive', '--timeout', '5', '3'], { stdio: ['ignore', 'pipe', 'pipe', fd], timeout: 6000 }).status !== 0) throw new ApiError('QUEUE_UNAVAILABLE', 503);
            }
            const queuePath = join(this.directory, hash('queue') + '.json');
            const keyPath = join(this.directory, '.payload-key');
            const policyBody = canonicalBody(this.policy);
            const currentQueueStamp = fileStamp(queuePath);
            const currentKeyStamp = fileStamp(keyPath);
            const statHit = currentQueueStamp !== undefined && currentKeyStamp !== undefined
                && this.verifiedCache?.queueStamp === currentQueueStamp
                && this.verifiedCache.keyStamp === currentKeyStamp
                && this.verifiedCache.policyBody === policyBody
                ? this.verifiedCache : undefined;

            let migrated = false;
            let saved: unknown = null;
            let state: State;
            let before = '';
            let stored: unknown;
            let signatureOf: ((payload: string, policy: ConcurrencyPolicy) => string) | undefined;
            const ensureKey = (create = false) => {
                if (!payloadKey) payloadKey = this.payloadKey(create);
                return payloadKey;
            };

            if (statHit) {
                saved = true;
                stored = true;
                // Read-only callers receive a structuredClone of fn's return value, so avoid
                // deep-cloning the entire queue state on unchanged read hits.
                state = readOnly ? statHit.state : structuredClone(statHit.state);
                before = readOnly ? '' : statHit.canonicalJson;
            } else {
                try { stored = this.store.get('queue'); }
                catch (error) {
                    if (error instanceof ApiError && error.code === 'STORE_UNAVAILABLE')
                        throw new QueueLedgerError('envelope', error.code);
                    throw error;
                }
                if (!stored && lstatSync(queuePath, { throwIfNoEntry: false }))
                    throw new QueueLedgerError('envelope');
                if (readOnly && !stored) throw new ApiError('QUEUE_NOT_INITIALIZED',503);
                if(!stored&&readdirSync(this.directory).some(name=>name!=='.queue-lock'&&name!=='.queue-lock.win'))throw new ApiError('QUEUE_RECOVERY_REQUIRED',503);
                const key = ensureKey(!stored);
                const sealed = stored && typeof stored === 'object' && 'sealed' in stored && typeof (stored as { sealed?: unknown }).sealed === 'string'
                    ? (stored as { sealed: string }).sealed : undefined;
                signatureOf = (payload: string, policy: ConcurrencyPolicy) =>
                    hash(`${key.toString('hex')}\0${payload}\0${canonicalBody(policy)}`);
                const signature = sealed ? signatureOf(sealed, this.policy) : undefined;
                const hit = signature && this.verifiedCache?.signature === signature ? this.verifiedCache : undefined;
                if (hit) {
                    saved = true;
                    hit.queueStamp = currentQueueStamp;
                    hit.keyStamp = currentKeyStamp;
                    hit.policyBody = policyBody;
                    state = readOnly ? hit.state : structuredClone(hit.state);
                    before = readOnly ? '' : hit.canonicalJson;
                } else {
                    try {
                        saved = stored ? openQueuePayload(stored, key).value : null;
                        if (stored && (saved === null || typeof saved !== 'object')) throw new QueueLedgerError('schema');
                        if (saved && (saved as {version?:number}).version === 1) {
                            const old = legacyStateSchema.safeParse(saved);
                            if (!old.success) throw new QueueLedgerError('schema');
                            if (old.data.tasks.some(t => t.fingerprint !== taskFingerprint(t))) throw new QueueLedgerError('identity');
                            // Historical implicit 2 was not a machine limit. Explicit legacy registration
                            // maxConcurrency is translated to machineConcurrency by the Worker. Never widen
                            // a non-default persisted ceiling without an explicit matching machine policy.
                            if (old.data.maxConcurrency !== 2 && this.policy.machineConcurrency !== old.data.maxConcurrency)
                                throw new ApiError('QUEUE_MIGRATION_REQUIRES_MACHINE_LIMIT',503);
                            const {version: _version,maxConcurrency: _max,...rest} = old.data;
                            state = {...rest,version:2,policy:this.policy};
                            // Already claimed/unknown operations retain every old global lock until exit.
                            for (const t of state.tasks.filter(t=>!occupiesSlot(t))) {
                                if (state.workspaces.some(w=>w.id===t.workspaceID)) {
                                    t.resources=t.resources.map(r=>r.key==='machine'?{...r,mode:'shared'}:r);
                                    t.fingerprint=taskFingerprint(t);
                                }
                            }
                            migrated=true;
                        } else state = (saved ?? { version: 2, policy: this.policy, nextOrder: 0, schedulers: {}, cancellations: [], workspaces: [], tasks: [] }) as State;
                        validateQueueState(state);
                        if (canonicalBody(state.policy) !== canonicalBody(this.policy)) {
                            // Only the previous implicit project default may change here. Do not
                            // change a configured machine/override limit or release any live lease.
                            if (readOnly || !this.access.upgradeImplicitProjectDefault
                                || this.policy.projectConcurrency !== DEFAULT_PROJECT_WRITE_CONCURRENCY
                                || canonicalBody(state.policy) !== canonicalBody({...this.policy,projectConcurrency:2}))
                                throw new ApiError('QUEUE_CONFIGURATION_CHANGED',503);
                            state.policy=this.policy;
                            migrated=true;
                        }
                        decodeCandidates(state);
                        decodeDispatch(state);
                        state.cancellations ??= [];
                        const canonicalJson = !readOnly || (!migrated && signature) ? JSON.stringify(state) : '';
                        before = readOnly ? '' : canonicalJson;
                        if (!migrated && signature) {
                            this.verifiedCache = {
                                queueStamp: currentQueueStamp,
                                keyStamp: currentKeyStamp,
                                policyBody,
                                signature,
                                state: structuredClone(state),
                                canonicalJson,
                            };
                        }
                    } catch (err) {
                        this.verifiedCache = undefined;
                        throw err;
                    }
                }
            }
            if (!readOnly && stored && !this.cleanedOrphanTmp) {
                // Holding the exclusive kernel flock guarantees no concurrent writer owns a staged queue temp file.
                this.store.pruneStaleTmp(Date.now(), 0, 'queue');
                this.cleanedOrphanTmp = true;
            }
            const coldTasks = new Map<string, QueueTask | null>();
            const coldSessionTasks = new Map<string, QueueTask[]>();
            const coldCancels = new Map<string, Cancellation | null>();
            const coldWorkspaces = new Map<string, Workspace | null>();
            const coldSessionWorkspaces = new Map<string, Workspace | null>();
            const coldGrantWorkspaces = new Map<string, Workspace[]>();
            const cold: ColdQueueLookup = {
                task: id => {
                    if (!coldTasks.has(id)) coldTasks.set(id, this.readColdTask(id, ensureKey(false)));
                    return coldTasks.get(id)!;
                },
                taskByRequest: (grantID, requestID) => cold.task(hash(`${grantID}\n${requestID}`)),
                tasksForSession: sessionID => {
                    if (!coldSessionTasks.has(sessionID)) coldSessionTasks.set(sessionID, this.readColdTasksForSession(sessionID, ensureKey(false)));
                    return coldSessionTasks.get(sessionID)!;
                },
                cancellation: (grantID, requestID) => {
                    const cacheKey = `${grantID}\0${requestID}`;
                    if (!coldCancels.has(cacheKey)) coldCancels.set(cacheKey, this.readColdCancellation(grantID, requestID, ensureKey(false)));
                    return coldCancels.get(cacheKey)!;
                },
                listTasks: () => this.listColdTasks(ensureKey(false)),
                saveTask: t => this.saveColdTask(t, ensureKey(false)),
                workspace: id => {
                    if (!coldWorkspaces.has(id)) coldWorkspaces.set(id, this.readColdWorkspace(id, ensureKey(false)));
                    return coldWorkspaces.get(id)!;
                },
                workspaceBySession: sessionID => {
                    if (!coldSessionWorkspaces.has(sessionID)) coldSessionWorkspaces.set(sessionID, this.readColdWorkspaceBySession(sessionID, ensureKey(false)));
                    return coldSessionWorkspaces.get(sessionID)!;
                },
                workspacesForGrant: grantID => {
                    if (!coldGrantWorkspaces.has(grantID)) coldGrantWorkspaces.set(grantID, this.readColdWorkspacesForGrant(grantID, ensureKey(false)));
                    return coldGrantWorkspaces.get(grantID)!;
                },
                listWorkspaces: () => this.listColdWorkspaces(ensureKey(false)),
                saveWorkspace: w => this.saveColdWorkspace(w, ensureKey(false)),
            };
            const result = fn(state, cold);
            if (!readOnly && (!saved || migrated || JSON.stringify(state) !== before)) {
                this.verifiedCache = undefined;
                const key = ensureKey(!saved);
                // Migration and cancellation also write through this boundary. Never persist
                // a ledger which the next process would reject, even when an enqueue is bypassed.
                if (!stateSchema.safeParse(state).success) throw new ApiError('QUEUE_STATE_INVALID',503);
                let persisted = encodeCandidates(encodeDispatch(state));
                let payloadJSON = JSON.stringify(persisted);
                const hotTerminalLimit = this.access.hotTerminalLimit ?? defaultHotTerminalLimit;
                const hotCancellationLimit = this.access.hotCancellationLimit ?? defaultHotCancellationLimit;
                const hotWorkspaceLimit = this.access.hotWorkspaceLimit ?? defaultHotWorkspaceLimit;
                const hotPayloadTargetBytes = this.access.hotPayloadTargetBytes ?? defaultHotPayloadTargetBytes;
                const terminalCount = state.tasks.filter(terminalTask).length;
                const byteOverflow = Buffer.byteLength(payloadJSON) > hotPayloadTargetBytes;
                if (terminalCount > hotTerminalLimit || state.cancellations.length > hotCancellationLimit
                    || state.workspaces.length > hotWorkspaceLimit || byteOverflow) {
                    const retiredWorkspaces = state.workspaces.filter(w => w.retirement?.phase === 'retired').length;
                    const noopKey = `${state.tasks.length}:${terminalCount}:${state.workspaces.length}:${retiredWorkspaces}:${state.cancellations.length}:${byteOverflow ? 1 : 0}`;
                    if (this.lastNoopOffloadKey !== noopKey) {
                        if (this.offloadSettled(state, key, byteOverflow)) {
                            this.lastNoopOffloadKey = undefined;
                            persisted = encodeCandidates(encodeDispatch(state));
                            payloadJSON = JSON.stringify(persisted);
                        } else {
                            this.lastNoopOffloadKey = noopKey;
                        }
                    }
                } else {
                    this.lastNoopOffloadKey = undefined;
                }
                if (persisted.tasks.filter(t => !terminalTask(t)).length > activeTaskLimit || state.workspaces.length > 40001 || state.cancellations.length > 5000) throw new ApiError('QUEUE_CAPACITY_EXCEEDED',503);
                if (Buffer.byteLength(payloadJSON) > 40 * 1024 * 1024) throw new ApiError('QUEUE_CAPACITY_EXCEEDED',503);
                const sealed = sealQueuePayload(payloadJSON, key);
                try {
                    let verified: State | undefined;
                    this.store.set('queue', sealed, staged => {
                        const { json, value } = openQueuePayload(staged, key);
                        validateQueueState(value);
                        decodeCandidates(value);
                        decodeDispatch(value);
                        if (json !== payloadJSON) throw new QueueLedgerError('content');
                        verified = value;
                    });
                    // Reuse the authenticated readback only after atomic publication.
                    // The next transaction still compares the on-disk payload, key and policy.
                    if (verified) {
                        const sig = signatureOf
                            ? signatureOf(sealed.sealed, verified.policy)
                            : hash(`${key.toString('hex')}\0${sealed.sealed}\0${canonicalBody(verified.policy)}`);
                        this.verifiedCache = {
                            queueStamp: fileStamp(queuePath),
                            keyStamp: fileStamp(keyPath),
                            policyBody: canonicalBody(verified.policy),
                            signature: sig,
                            state: verified,
                            canonicalJson: JSON.stringify(verified),
                        };
                    }
                } catch (error) {
                    if (error instanceof QueueLedgerError)
                        throw new QueueLedgerError(error.queuePhase, 'QUEUE_WRITE_REJECTED');
                    if (error instanceof ApiError && error.code === 'STORE_UNAVAILABLE')
                        throw new QueueLedgerError('envelope', 'QUEUE_WRITE_REJECTED');
                    throw error;
                }
            }
            return structuredClone(result);
        } finally {
            payloadKey?.fill(0);
            if (fd !== undefined) closeSync(fd);
            releaseWinLock?.();
        }
    }
    private payloadKey(create: boolean) {
        const path = join(this.directory, '.payload-key');
        try {
            const key = privateRead(path, 32);
            if (key.length !== 32) {
                key.fill(0);
                throw new QueueLedgerError('key');
            }
            return key;
        }
        catch (e) {
            if (e instanceof ApiError && e.code === 'PRIVATE_MATERIAL_UNAVAILABLE') throw new QueueLedgerError('key', e.code);
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
            if (!create) throw new QueueLedgerError('key', 'QUEUE_KEY_MISSING');
            // Called under the machine lock. Key and authenticated ciphertext must be backed up together.
            const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW), 0o600), key = randomBytes(32);
            try { writeFileSync(fd,key); fsyncSync(fd); } finally { closeSync(fd); }
            syncDirectory(this.directory);
            return key;
        }
    }
    configureConcurrency(value: Partial<ConcurrencyPolicy> | number) {
        const policy = normalizeConcurrency(value);
        this.transaction(s => { if (s.tasks.some(t => !terminalTask(t))) throw new ApiError('QUEUE_IN_USE'); s.policy = policy; });
        // Call only with all workers stopped, then construct with the new configuration.
    }
    noteScheduler(workerID: string) {
        this.transaction(s => {
            const now = Date.now();
            const previous = s.schedulers[workerID]?.lastSeen;
            if (previous === undefined || now < previous || now - previous >= schedulerRefreshMs)
                s.schedulers[workerID] = { lastSeen: now };
        });
    }
    hotTasks() { return this.transaction(s => s.tasks, true); }
    tasks() {
        return this.transaction((s, cold) => {
            const coldTasks = cold!.listTasks();
            if (!coldTasks.length) return s.tasks;
            const byId = new Map<string, QueueTask>();
            for (const t of coldTasks) byId.set(t.id, t);
            for (const t of s.tasks) byId.set(t.id, t);
            return [...byId.values()].sort((a, b) => a.order - b.order);
        }, true);
    }
    taskById(id: string) { return this.transaction((s, cold) => s.tasks.find(t => t.id === id) ?? cold!.task(id), true); }
    taskByRequest(grantID: string, requestID: string) { return this.taskById(hash(`${grantID}\n${requestID}`)); }
    workspaceById(id: string) { return this.transaction((s, cold) => s.workspaces.find(w => w.id === id) ?? cold!.workspace(id) ?? undefined, true); }
    workspaceBySession(sessionID: string) {
        return this.transaction((s, cold) => s.workspaces.find(w => w.sessionID === sessionID) ?? cold!.workspaceBySession(sessionID) ?? undefined, true);
    }
    workspaces(grantID: string) {
        return this.transaction((s, cold) => {
            const hot = s.workspaces.filter(w => w.grantID === grantID);
            const archived = cold!.workspacesForGrant(grantID);
            if (!archived.length) return hot;
            const byId = new Map<string, Workspace>();
            for (const w of archived) byId.set(w.id, w);
            for (const w of hot) byId.set(w.id, w);
            return [...byId.values()];
        }, true);
    }
    releaseCandidate(workspace: Workspace) {
        this.transaction(s => { const source = reviewSource(s, workspace); if (source) source.reviewReleased = true; });
    }
    update(id: string, fn: (t: QueueTask, tasks: readonly QueueTask[]) => void) {
        const wake = new Set<string>();
        const updated = this.transaction((s, cold) => {
            const hot = s.tasks.find(t => t.id === id);
            if (!hot) {
                const archived = cold!.task(id);
                if (!archived) throw new ApiError('NOT_FOUND', 404);
                fn(archived, s.tasks);
                if (archived.id !== id || archived.fingerprint !== taskFingerprint(archived))
                    throw new QueueLedgerError('identity');
                cold!.saveTask(archived);
                return archived;
            }
            const t = hot;
            const wasTerminal = terminalTask(t);
            fn(t, s.tasks);
            if (!wasTerminal && terminalTask(t)) {
                delete t.sleepLease;
                const source = releaseReview(s, t);
                if (source) wake.add(source);
                if (t.workspaceID) wake.add(t.workspaceID);
            }
            return t;
        });
        this.wakeCloseout(wake);
        return updated;
    }
    private wakeCloseout(workspaces: Set<string>) {
        for (const id of workspaces) {
            try { wakeWorkspaceReclaim(this.directory,id); }
            catch { /* Terminal state is already durable; the Owner's sweep retries. */ }
        }
    }
    /** A missing receipt alone never authorizes retry. Close the exact offer
     * under the same machine lock as enqueue, including cold deduplication.
     * Only interrupted handoffs add a metadata file. No prompt or task format change. */
    closeSend(grantID: string, requestID: string, attempt: SendAttempt, journal: Journal) {
        const id = hash(`${grantID}\n${requestID}`);
        return this.transaction((s, cold) => {
            if (s.tasks.some(t => t.id === id) || cold!.task(id) || s.workspaces.some(w => w.id === id) || cold!.workspace(id)
                || s.cancellations.some(c => c.grantID === grantID && c.requestID === requestID)
                || cold!.cancellation(grantID, requestID) || journal.get(requestID)) return false;
            const key = 'closed-send:' + id;
            const previous = this.store.get<string>(key);
            const closed = sendFence(id, attempt, attempt.id);
            if (!closed || (previous !== closed && previous !== sendFence(id, attempt, attempt.previous))) return false;
            // Repeat fsync even after an ambiguous post-rename failure.
            this.store.set(key, closed);
            return true;
        });
    }
    enqueue(input: Omit<QueueTask, 'id' | 'fingerprint' | 'order' | 'state' | 'dispatched' | 'cursor' | 'createdAt' | 'sleepLease'>, attempt?: SendAttempt, original?: QueueTask, speed?: 'standard' | 'fast') {
        const fingerprint = taskFingerprint(input), id = hash(`${input.grantID}\n${input.requestID}`);
        return this.transaction((s, cold) => {
            if (s.workspaces.some(w => w.id === id) || cold!.workspace(id)
                || s.cancellations.some(c => c.grantID === input.grantID && c.requestID === input.requestID)
                || cold!.cancellation(input.grantID, input.requestID)) throw new ApiError('REQUEST_ID_CONFLICT', 409);
            const previous = s.tasks.find(t => t.id === id) ?? cold!.task(id);
            if (previous && (this.store.get('turn-speed:' + id) ?? undefined) !== speed) throw new ApiError('REQUEST_ID_CONFLICT', 409);
            if (previous) { if (previous.fingerprint !== fingerprint) throw new ApiError('REQUEST_ID_CONFLICT', 409); return previous; }
            const closed = this.store.get<string>('closed-send:' + id);
            if (closed !== null || attempt) {
                const { sessionID, requestID, text } = input;
                if (!attempt || attempt.sessionID !== sessionID || attempt.previous === attempt.id
                    || closed !== sendFence(id, attempt, attempt.previous)
                    || hash(canonicalBody({ method: 'sessions.send', sessionID, requestID, text, ...(speed ? { speed } : {}) })) !== attempt.digest)
                    throw new ApiError('REQUEST_ID_CONFLICT', 409);
            }
            if (original) {
                const target = s.tasks.find(t => t.id === original.id);
                if (!target || target.fingerprint !== original.fingerprint || target.sessionID !== input.sessionID
                    || target.grantID !== input.grantID || target.workerID !== input.workerID
                    || !['queued','waiting-resource','preparing','running'].includes(target.state)
                    || original.turnID && target.turnID !== original.turnID) throw new ApiError('STEER_TARGET_CHANGED', 409);
            }
            const hotWorkspace = input.workspaceID ? s.workspaces.find(w => w.id === input.workspaceID) : undefined;
            const coldWorkspace = !hotWorkspace && input.workspaceID ? cold!.workspace(input.workspaceID) ?? undefined : undefined;
            const workspace = hotWorkspace ?? coldWorkspace;
            if (workspace?.retirement) throw new ApiError('WORKSPACE_RETIRED',409);
            if (input.workspaceID && reclaimRequestFenced(this.directory,input.workspaceID)) throw new ApiError('WORKSPACE_RECLAIM_REQUESTED',409);
            if (input.workspaceID && workspaceIdleCloseFenced(this.directory,input.workspaceID)) throw new ApiError('WORKSPACE_IDLE_CLOSE_PENDING',409);
            if (workspace?.execution.candidate?.kind === 'test'
                && (s.tasks.some(t => t.workspaceID === input.workspaceID)
                    || cold!.tasksForSession(input.sessionID).some(t => t.workspaceID === input.workspaceID)))
                throw new ApiError('TEST_CHECKOUT_SETTLED', 409);
            // Re-hydrate a cold workspace when a new hot task references it so hot compatibility
            // encoders always find every hot task's workspace in state.workspaces.
            if (coldWorkspace) s.workspaces.push(coldWorkspace);
            const now = Date.now();
            const task: QueueTask = { ...input, id, fingerprint, order: s.nextOrder++, state: 'queued', reason: 'scheduler-ready', dispatched: false, cursor: 0, createdAt: now };
            // Reserve launch speed for one durable send ID under the existing queue lock.
            // Retries keep that ID, even after a Worker handoff or task archival.
            if (workspace && workspace.options?.speed && this.store.get('launch-speed:' + workspace.id) === null)
                this.store.set('launch-speed:' + workspace.id, id);
            if (speed) this.store.set('turn-speed:' + id, speed);
            s.schedulers[input.workerID] = { lastSeen: now };
            s.tasks.push(task); return task;
        });
    }
    turnSpeed(grantID: string, requestID: string, workspace?: Workspace) {
        const id = hash(`${grantID}\n${requestID}`);
        const explicit = this.store.get('turn-speed:' + id);
        if (explicit !== null) return z.enum(['standard', 'fast']).parse(explicit);
        if (workspace?.options?.speed && this.store.get('launch-speed:' + workspace.id) === id)
            return z.enum(['standard', 'fast']).parse(workspace.options.speed);
        return undefined;
    }
    // Keep the strict queue format readable by previous Workers. One revision
    // per distinct Dot lease, never per tick. Original registrations start at 0.
    rememberDotRevision(authorization: string, revision: number) {
        const key = 'dot-revision:' + authorization;
        if (this.store.get(key) === null) this.store.set(key, revision);
    }
    dotRevision(authorization: string) {
        const value = this.store.get<number>('dot-revision:' + authorization);
        if (value === null) return 0;
        if (!Number.isSafeInteger(value) || value <= 0) throw new ApiError('GRANT_REVOKED', 403);
        return value;
    }
    private readQueuedSupplements(taskID: string): QueuedSupplement[] {
        const raw = this.store.get<unknown>('queued-supplements:' + taskID);
        if (raw === null) return [];
        const parsed = queuedSupplementsSchema.safeParse(raw);
        return parsed.success ? parsed.data : [];
    }
    private appendQueuedSupplementInTx(target: QueueTask, supplement: QueuedSupplement): void {
        const existing = this.readQueuedSupplements(target.id);
        const prior = existing.find(item => item.requestID === supplement.requestID);
        if (prior) {
            if (prior.text !== supplement.text) throw new ApiError('REQUEST_ID_CONFLICT', 409);
            return;
        }
        const next = [...existing, supplement];
        if (next.length > 32) throw new ApiError('QUEUE_CAPACITY_EXCEEDED', 503);
        const composed = composeDispatchText(target.text, next);
        if (composed.length > 100000) throw new ApiError('INVALID_REQUEST');
        this.store.set('queued-supplements:' + target.id, next);
    }
    /** Atomically attach a supplement to an undispatched queued task without creating a duplicate QueueTask or mutating taskFingerprint. */
    attachQueuedSupplement(
        grantID: string,
        targetRequestID: string,
        supplement: QueuedSupplement,
        expectedSessionID: string,
        expectedAuthorization: string,
    ): QueueTask | null {
        const targetId = hash(`${grantID}\n${targetRequestID}`);
        return this.transaction(s => {
            const target = s.tasks.find(t => t.id === targetId);
            if (!target || target.legacy || target.dispatched
                || !['queued', 'waiting-resource'].includes(target.state)
                || target.sessionID !== expectedSessionID || target.authorization !== expectedAuthorization) {
                return null;
            }
            this.appendQueuedSupplementInTx(target, supplement);
            return target;
        });
    }
    /** Fold an already-enqueued overlapping steer_turn_unavailable supplement task into its undispatched target task before dispatch. */
    consolidateQueuedSupplement(targetId: string, overlapId: string): { target: QueueTask; overlap: QueueTask } | null {
        return this.transaction(s => {
            const target = s.tasks.find(t => t.id === targetId);
            const overlap = s.tasks.find(t => t.id === overlapId);
            if (!target || !overlap || target.id === overlap.id || target.legacy || overlap.legacy
                || target.grantID !== overlap.grantID || target.sessionID !== overlap.sessionID
                || target.authorization !== overlap.authorization
                || target.dispatched || !['queued', 'waiting-resource', 'preparing'].includes(target.state)
                || overlap.dispatched || !['queued', 'waiting-resource'].includes(overlap.state)) {
                return null;
            }
            this.appendQueuedSupplementInTx(target, { requestID: overlap.requestID, text: overlap.text, createdAt: overlap.createdAt });
            overlap.state = 'cancelled';
            overlap.reason = 'merged_into_target_send';
            overlap.finishedAt = Date.now();
            return { target, overlap };
        });
    }
    dispatchText(task: Pick<QueueTask, 'id' | 'text'>): string {
        const supplements = this.transaction(() => this.readQueuedSupplements(task.id), true);
        return composeDispatchText(task.text, supplements);
    }
    /** Return turns already durably settled because their owning process stopped without a turn-end. */
    stoppedTurnsForSession(sessionID: string): Map<string, { cursor: number; processID?: number; finishedAt?: number }> {
        return this.transaction((s, cold) => {
            const stopped = new Map<string, { cursor: number; processID?: number; finishedAt?: number }>();
            const record = (task: QueueTask) => {
                if (task.sessionID !== sessionID || !task.dispatched || !task.turnID) return;
                if (task.state !== 'failed' && task.state !== 'cancelled') return;
                if (task.reason !== 'process_stopped_without_result' && task.reason !== 'execution_stopped') return;
                const prior = stopped.get(task.turnID);
                if (!prior || task.cursor > prior.cursor || task.cursor === prior.cursor && (task.finishedAt ?? 0) > (prior.finishedAt ?? 0)) {
                    stopped.set(task.turnID, { cursor: task.cursor, processID: task.processID, finishedAt: task.finishedAt });
                }
            };
            for (const task of s.tasks) record(task);
            if (cold) {
                for (const task of cold.tasksForSession(sessionID)) record(task);
            }
            return stopped;
        }, true);
    }
    adoptLegacy(input: Omit<QueueTask, 'id' | 'fingerprint' | 'order' | 'state' | 'dispatched' | 'cursor' | 'createdAt' | 'sleepLease'>) {
        return this.transaction((s, cold) => {
            const id = hash(`${input.grantID}\n${input.requestID}`), previous = s.tasks.find(t => t.id === id) ?? cold!.task(id);
            if (previous) return previous;
            const task: QueueTask = { ...input, id, fingerprint: taskFingerprint(input), order: s.nextOrder++, state: 'running', dispatched: true, cursor: 0, createdAt: Date.now(), legacy: true };
            // legacy is part of the immutable identity.
            task.fingerprint = taskFingerprint(task); s.tasks.push(task); return task;
        });
    }
    /** Refine only the old generated fallback after its owner is observed again.
     * Explicit task/maintenance resources are immutable and never enter this path.
     */
    refineLegacyResources(observed: QueueTask, resources: Resource[]) {
        return this.transaction(s => {
            const task = s.tasks.find(t => t.id === observed.id);
            if (!task || terminalTask(task) || task.fingerprint !== observed.fingerprint || task.processID !== observed.processID || task.turnID !== observed.turnID || task.seq !== observed.seq
                || !task.legacy || task.grantID !== 'legacy-import' || task.authorization || task.text
                || task.resources.length !== 1 && (task.resources.some(r => r.key.startsWith('repo:') && !resources.some(next => next.key === r.key))
                    || canonicalBody(task.resources.filter(r => r.key !== 'machine' && !r.key.startsWith('repo:') && !isCheckoutResource(r.key)))
                        !== canonicalBody(resources.filter(r => r.key !== 'machine' && !r.key.startsWith('repo:') && !isCheckoutResource(r.key))))
                || !resources.some(r => r.key === 'machine' && r.mode === 'shared') || !resources.some(r => r.key.startsWith('repo:'))) return;
            task.resources = resources;
            task.fingerprint = taskFingerprint(task);
        });
    }
    /** Upgrade only an exact old generated checkout lease. Explicit named locks,
     * request identity and dispatch evidence are retained; no work is replayed.
     */
    refineWorkspaceResources(observed: QueueTask, resources: Resource[], original?: Pick<Workspace, 'repository' | 'cwd' | 'execution'>) {
        this.transaction(s => {
            const task = s.tasks.find(t => t.id === observed.id), stored = s.workspaces.find(w => w.id === task?.workspaceID), w = stored ?? original;
            if (!task || !w || terminalTask(task) || task.fingerprint !== observed.fingerprint || task.legacy
                || task.workspaceID && !stored || stored && stored.sessionID !== task.sessionID
                || !stored && (w.execution.mode !== 'legacy' || w.execution.resources.length)) return;
            const previous: Resource[] = [{ key: 'machine', mode: 'shared' }, { key: `repo:${hash(w.repository)}`, mode: ['worktree', 'read-only'].includes(w.execution.mode) ? 'shared' : 'exclusive' },
                ...w.execution.resources.map(key => ({ key: `declared:${key}`, mode: 'exclusive' as const })), { key: `session:${task.sessionID}`, mode: 'exclusive' }];
            const expected: Resource[] = [{ key: 'machine', mode: 'shared' }, { key: `repo:${hash(w.repository)}`, mode: 'shared' },
                { key: `checkout:${hash(w.cwd)}`, mode: w.execution.mode === 'read-only' ? 'shared' : 'exclusive' },
                ...w.execution.resources.map(key => ({ key: `declared:${key}`, mode: 'exclusive' as const })), { key: `session:${task.sessionID}`, mode: 'exclusive' }];
            if (canonicalBody(task.resources) !== canonicalBody(previous) || canonicalBody(resources) !== canonicalBody(expected)) return;
            task.resources = resources; task.fingerprint = taskFingerprint(task);
        });
    }
    /** Losing corroboration restores conservative exclusion without dropping declared resources. */
    restoreLegacyExclusion(observed: QueueTask) {
        this.transaction(s => {
            const task = s.tasks.find(t => t.id === observed.id);
            if (!task || terminalTask(task) || task.fingerprint !== observed.fingerprint || task.processID !== observed.processID || task.turnID !== observed.turnID || task.seq !== observed.seq
                || !task.legacy || task.grantID !== 'legacy-import' || task.authorization || task.text) return;
            const machine = task.resources.find(r => r.key === 'machine');
            if (machine?.mode !== 'shared') return;
            machine.mode = 'exclusive'; task.fingerprint = taskFingerprint(task);
        });
    }
    cancellation(grantID: string, requestID: string) {
        return this.transaction((s, cold) => {
            const c = s.cancellations.find(c => c.grantID === grantID && c.requestID === requestID) ?? cold!.cancellation(grantID, requestID);
            if (!c) return null;
            const active = s.tasks.filter(t => c.taskIDs.includes(t.id) && !terminalTask(t));
            return { requestID, sessionID: c.sessionID, targeted: !!c.sendRequestID,
                ...(c.sendRequestID && active[0] ? {
                    queueReason: active[0].reason ?? 'cancel_stop_unconfirmed', recovery: cancelRecovery(active[0].reason),
                } : {}),
                state: active.length || !c.sendRequestID ? 'cancel_requested' : 'cancelled', executionState: active.length || !c.sendRequestID ? 'canceling' : 'cancelled' };
        }, true);
    }
    // The existing unsent cursor fences reviewed history across process restarts.
    resumeReviewed(observed: QueueTask, through: number) {
        this.update(observed.id, task => {
            if (!manualReview(task) || task.fingerprint !== observed.fingerprint || task.cursor !== observed.cursor
                || task.reason !== observed.reason || through <= task.cursor) throw new ApiError('TASK_REVIEW_CHANGED', 409);
            task.cursor = through;
            task.state = 'queued';
            delete task.reason;
            delete task.notBefore;
        });
    }
    cancel(grantID: string, sessionID: string, mutationID: string, requestID?: string, queuedOnly?: true, reviewed?: QueueTask, acknowledged = false) {
        const wake = new Set<string>();
        const cancelled = this.transaction((s, cold) => {
            if (queuedOnly && !requestID) throw new ApiError('INVALID_REQUEST', 400);
            const fingerprint = hash(canonicalBody({ sessionID, requestID, ...(queuedOnly ? { queuedOnly } : {}) }));
            const prior = s.cancellations.find(c => c.grantID === grantID && c.requestID === mutationID) ?? cold!.cancellation(grantID, mutationID);
            if (prior && prior.fingerprint !== fingerprint || s.tasks.some(t => t.grantID === grantID && t.requestID === mutationID)
                || cold!.task(hash(`${grantID}\n${mutationID}`))
                || s.workspaces.some(w => w.id === hash(`${grantID}\n${mutationID}`))
                || cold!.workspace(hash(`${grantID}\n${mutationID}`))) throw new ApiError('REQUEST_ID_CONFLICT', 409);
            const tasks = prior
                ? prior.taskIDs.flatMap(id => { const found = s.tasks.find(t => t.id === id) ?? cold!.task(id); return found ? [found] : []; })
                : requestID
                    ? (() => {
                        const found = s.tasks.find(t => t.grantID === grantID && t.sessionID === sessionID && t.requestID === requestID)
                            ?? cold!.taskByRequest(grantID, requestID);
                        return found && found.grantID === grantID && found.sessionID === sessionID && found.requestID === requestID ? [found] : [];
                    })()
                    : s.tasks.filter(t => t.grantID === grantID && t.sessionID === sessionID && !terminalTask(t));
            if (!tasks.length && (prior || requestID || !s.tasks.some(t => t.grantID === grantID && t.sessionID === sessionID))) return [];
            if (queuedOnly && prior) return tasks;
            // Check inside the dispatch ledger lock. A stale UI receipt cannot turn
            // this request into a stop of the entire session or release a held checkout.
            if (queuedOnly && (tasks.length !== 1 || tasks[0]!.dispatched
                || (reviewed ? !manualReview(tasks[0]!) || tasks[0]!.fingerprint !== reviewed.fingerprint
                    || tasks[0]!.cursor !== reviewed.cursor || tasks[0]!.reason !== reviewed.reason
                    : !['queued', 'waiting-resource', 'preparing'].includes(tasks[0]!.state) && !manualReview(tasks[0]!))))
                throw new ApiError('TASK_NO_LONGER_QUEUED', 409);
            if (!prior) s.cancellations.push({ requestID: mutationID, grantID, sessionID, sendRequestID: requestID, fingerprint, taskIDs: tasks.map(t => t.id) });
            for (const t of tasks) {
                if (terminalTask(t)) {
                    if (requestID && holdsReviewCheckout(t)) {
                        t.reviewReleased = true;
                        if (t.workspaceID) wake.add(t.workspaceID);
                    }
                } else if (!t.dispatched) {
                    t.state = 'cancelled'; t.finishedAt = Date.now();
                    if (reviewed) t.reason = acknowledged ? 'manual_completion_acknowledged' : 'manual_review_cancelled';
                    const source = releaseReview(s, t);
                    if (source) wake.add(source);
                    if (t.workspaceID) wake.add(t.workspaceID);
                } else if (t.state !== 'canceling') {
                    t.state = 'canceling'; t.reason = 'cancel_stop_unconfirmed';
                }
            }
            return tasks;
        });
        this.wakeCloseout(wake);
        return cancelled;
    }
    /** Record a session-level cancel for a workspace that has no queued/dispatched tasks yet (e.g. canceled before first send) and wake closeout. */
    markWorkspaceSessionCancelled(grantID: string, sessionID: string, mutationID: string) {
        const wake = new Set<string>();
        this.transaction((s, cold) => {
            const matching = s.workspaces.filter(w => w.grantID === grantID && w.sessionID === sessionID && !w.retirement && w.execution.mode === 'worktree');
            if (!matching.length) return;
            const fingerprint = hash(canonicalBody({ sessionID }));
            const prior = s.cancellations.find(c => c.grantID === grantID && c.requestID === mutationID) ?? cold!.cancellation(grantID, mutationID);
            if (!prior && !s.tasks.some(t => t.grantID === grantID && t.requestID === mutationID)
                && !cold!.task(hash(`${grantID}\n${mutationID}`))
                && !s.workspaces.some(w => w.id === hash(`${grantID}\n${mutationID}`))
                && !cold!.workspace(hash(`${grantID}\n${mutationID}`))) {
                s.cancellations.push({ requestID: mutationID, grantID, sessionID, fingerprint, taskIDs: [] });
            }
            for (const w of matching) wake.add(w.id);
        });
        this.wakeCloseout(wake);
    }
    claim(workerID?: string, checking: readonly LegacyCheck[] = []): QueueTask | null {
        return this.claimNext(workerID, checking);
    }
    /** Reclaim only the same parked send. Never prepare, send or reorder it. */
    reacquireSleepLease(observed: QueueTask, checking: readonly LegacyCheck[]) {
        return interruptedTask(observed) && !!this.claimNext(observed.workerID, checking, observed, 'parked');
    }
    // Check the same reservations as a parked send. The failed/blocked row stays in place
    // until the scheduler sees the linked successor, never requeue the old text.
    canResumeStopped(observed: QueueTask, checking: readonly LegacyCheck[]) {
        return continuableTask(observed) && observed.sleepLease?.phase !== 'parked'
            && !!this.claimNext(observed.workerID, checking, observed, 'cold');
    }
    private claimNext(workerID: string | undefined, checking: readonly LegacyCheck[], wake?: QueueTask, wakeMode?: 'parked' | 'cold'): QueueTask | null {
        return this.transaction(s => {
            const active = s.tasks.filter(t => occupiesSlot(t) && (!wake || t.id !== wake.id));
            const workspaces=new Map(s.workspaces.map(w=>[w.id,w]));
            const project = (t: QueueTask) => {
                const workspace=t.workspaceID ? workspaces.get(t.workspaceID) : undefined;
                if (!usesProjectWriteSlot(workspace?.execution)) return undefined;
                return workspace ? `repo:${hash(workspace.repository)}`
                    : t.resources.find(r=>r.key.startsWith('repo:'))?.key ?? 'unknown-project';
            };
            const activeProjects = new Map<string,number>();
            for (const task of active) {
                const key=project(task);
                if(key!==undefined)activeProjects.set(key,(activeProjects.get(key)??0)+1);
            }
            const overrides = new Map(Object.entries(s.policy.projectOverrides).map(([path,limit])=>[`repo:${hash(path)}`,limit]));
            const projectLimit = (key: string) => overrides.get(key) ?? s.policy.projectConcurrency;
            // Include only live owners in reservations. A worker never claims another owner's
            // task; its ready task still reserves resources and quotas to prevent starvation.
            const now = Date.now();
            const waiting = s.tasks.filter(t => !t.legacy
                && (!workerID || t.workerID === workerID || (s.schedulers[t.workerID]?.lastSeen ?? 0) > now - schedulerPresenceMs)
                && ['queued', 'waiting-resource'].includes(t.state) && (!t.notBefore || t.notBefore <= now)).sort((a, b) => a.order - b.order);
            // Wake goes behind existing ready waiters, including local ones. Run
            // exactly the same reservations, review and quota checks under flock.
            if (wake) {
                const current = s.tasks.find(t => t.id === wake.id);
                const cold = wakeMode === 'cold';
                if (!current || !continuableTask(current) || current.state !== wake.state || current.reason !== wake.reason
                    || current.fingerprint !== wake.fingerprint
                    || current.turnID !== wake.turnID || current.seq !== wake.seq || current.messageID !== wake.messageID || current.cursor !== wake.cursor
                    || (cold
                        ? current.sleepLease?.phase === 'parked'
                        : !interruptedTask(current) || current.sleepLease?.phase !== 'parked' || wake.sleepLease?.phase !== 'parked'
                            || current.sleepLease.afterSeq !== wake.sleepLease.afterSeq || current.sleepLease.throughSeq !== wake.sleepLease.throughSeq)
                    || workspaces.get(current.workspaceID)?.stage !== 'ready' || workspaces.get(current.workspaceID)?.retirement
                    || reclaimRequestFenced(this.directory, current.workspaceID) || workspaceIdleCloseFenced(this.directory, current.workspaceID)) return null;
                waiting.push(current);
            }
            const defer = (task: QueueTask, reason: string, state: 'queued' | 'waiting-resource' = 'waiting-resource') => {
                if (!wake) { task.state = state; task.reason = reason; }
            };
            const reserved: Resource[]=[]; const reservedProjects=new Map<string,number>(); let reservedSlots=0;
            for (const task of waiting) {
                const sessionBusy = s.tasks.some(t => !terminalTask(t) && t.id !== task.id && t.sessionID === task.sessionID && (t.dispatched || occupiesSlot(t) || t.order < task.order));
                if (sessionBusy) { defer(task, 'session_turn'); continue; }
                // The older write must let its own reviewer through, even when this
                // waiting writer arrived first. The retained checkout still excludes it.
                if (reviewBlockers(s, task).length) { defer(task, 'candidate_review'); continue; }
                if (checking.some(other => pendingConflict(task, other))) {
                    defer(task, 'legacy_observation');
                    reserved.push(...task.resources); continue;
                }
                const key=project(task);
                if (s.policy.machineConcurrency !== null && active.length+reservedSlots >= s.policy.machineConcurrency) {
                    defer(task, 'machine-limit', 'queued'); continue;
                }
                if (key !== undefined && (activeProjects.get(key)??0)+(reservedProjects.get(key)??0) >= projectLimit(key)) {
                    defer(task, 'project-limit', 'queued'); continue;
                }
                if (active.some(t=>conflicts(task.resources,t.resources))||conflicts(task.resources,reserved)) {
                    defer(task, 'resource-wait'); reserved.push(...task.resources); continue;
                }
                if (wake && task.id === wake.id) {
                    if (wakeMode === 'parked' && interruptedTask(task)) task.sleepLease!.phase = 'resumed';
                    return task;
                }
                if (wake || workerID && task.workerID !== workerID) {
                    reserved.push(...task.resources);
                    reservedSlots++;
                    if (key !== undefined) reservedProjects.set(key, (reservedProjects.get(key) ?? 0) + 1);
                    continue;
                }
                task.state = 'preparing'; task.reason = undefined; delete task.notBefore; task.ownerPID = process.pid;
                if (task.workspaceID) task.resourceAt = Date.now();
                return task;
            }
            return null;
        }, wakeMode === 'cold');
    }
    beginDispatch(id: string, checking: readonly LegacyCheck[]) {
        return this.transaction(s => {
            const task = s.tasks.find(t => t.id === id)!;
            if (task.state !== 'preparing' || task.dispatched) return false;
            // Recheck after the async preflight. Discovery may have found an older
            // turn while this task was checking its own session.
            const pending = checking.some(other => pendingConflict(task, other));
            const reviewing = reviewBlockers(s, task).length > 0;
            if (s.tasks.some(other => other.sessionID === task.sessionID && other.order < task.order && manualReview(other))) {
                task.state = 'waiting-resource'; task.reason = 'session_turn'; return false;
            }
            if (pending || reviewing || s.tasks.some(other => other.id !== id && occupiesSlot(other) && conflicts(task.resources, other.resources))) {
                task.state = 'waiting-resource'; task.reason = pending ? 'legacy_observation' : reviewing ? 'candidate_review' : 'resource-wait'; return false;
            }
            // A successful resume acquired the new runner after the original resource claim.
            if (task.workspaceID && task.reason === 'session_resuming') task.resourceAt = Date.now();
            task.dispatched = true;
            task.reason = undefined;
            return true;
        });
    }
    receipt(t: QueueTask, checking: readonly LegacyCheck[] = []) {
        return this.transaction((s, cold) => {
        t = s.tasks.find(current => current.id === t.id) ?? cold!.task(t.id) ?? t;
        const workspace = t.workspaceID ? (s.workspaces.find(w => w.id === t.workspaceID) ?? cold!.workspace(t.workspaceID) ?? undefined) : undefined;
        let reclaim;
        let releaseKind: 'merged'|'branch-retained'|'no-change'|'discarded'|'absent'|undefined;
        let retainedBranch: string | undefined;
        try {
            if (workspace) {
                const req = readReclaimRequest(this.directory, workspace.id);
                if (workspace.retirement?.retainedRef === '') {
                    reclaim = taskDiscardReceipt(this.directory, workspace, t);
                    if (reclaim?.state === 'released') releaseKind = reclaim.removal === 'absence-confirmed' ? 'absent' : 'discarded';
                } else {
                    reclaim = reclaimRecord(this.directory, workspace)?.status;
                    if (req?.progress.state === 'released') {
                        releaseKind = req.progress.releaseKind ?? (req.progress.branchRetained ? 'branch-retained' : undefined);
                        retainedBranch = req.progress.retainedBranch;
                        if (!reclaim || reclaim.state !== 'released') reclaim = { state: 'released', operationID: req.progress.operationID, reason: req.progress.reason };
                    }
                    if (!releaseKind && reclaim?.state === 'released') {
                        releaseKind = reclaim.reason === 'branch_retained' ? 'branch-retained' : 'merged';
                    }
                    if (releaseKind === 'branch-retained' && !retainedBranch && workspace.branch) retainedBranch = workspace.branch;
                }
            }
        }
        catch { /* Reclamation audit errors must not hide the original execution receipt. */ }
        const active = s.tasks.filter(other => other.id !== t.id && occupiesSlot(other));
        const blockers = active.filter(other => conflicts(t.resources, other.resources));
        const named = t.resources.filter(r => r.key.startsWith('declared:') && blockers.some(other => conflicts([r], other.resources))).map(r => r.key.slice('declared:'.length));
        const sameDirectory = blockers.some(other => t.resources.some(r => isCheckoutResource(r.key) && conflicts([r], other.resources)));
        // Only identities already visible through this grant may leave the Worker.
        const grantVisibleSession = (sessionID: string) =>
            s.workspaces.some(w => w.grantID === t.grantID && w.sessionID === sessionID)
            || s.tasks.some(other => other.grantID === t.grantID && other.sessionID === sessionID)
            || cold!.workspaceBySession(sessionID)?.grantID === t.grantID
            || cold!.tasksForSession(sessionID).some(other => other.grantID === t.grantID);
        const blockerVisibleToGrant = (other: QueueTask) =>
            other.grantID === t.grantID || (other.legacy || other.grantID === 'legacy-import') && grantVisibleSession(other.sessionID);
        const sessions = [...new Set(blockers.filter(blockerVisibleToGrant).map(other => `/session/${other.sessionID}`))].slice(0, 5);
        const isWaiting = ['queued', 'waiting-resource'].includes(t.state);
        const structuredBlockers: QueueBlocker[] = [];
        const seenBlockers = new Set<string>();
        const addBlocker = (blocker: QueueBlocker) => {
            if (!isWaiting || structuredBlockers.length >= 5) return;
            const key = `${blocker.kind}\0${blocker.resource}\0${blocker.resourceName ?? ''}\0${blocker.sessionID ?? ''}`;
            if (seenBlockers.has(key)) return;
            seenBlockers.add(key);
            structuredBlockers.push(blocker);
        };
        let recovery: string | undefined;
        if (t.reason === 'resource-wait' || t.reason === 'resource_lock') {
            for (const other of blockers) {
                const machineExclusive = other.resources.some(r => r.key === 'machine' && r.mode === 'exclusive');
                const kind: QueueBlocker['kind'] = other.legacy || other.grantID === 'legacy-import' ? 'external_session'
                    : other.grantID === t.grantID ? 'same_grant_session' : machineExclusive ? 'machine_maintenance' : 'other_grant';
                addBlocker({ kind, ...blockerResource(t.resources, other.resources),
                    ...(blockerVisibleToGrant(other) ? { sessionID: other.sessionID } : {}),
                    since: other.startedAt ?? other.resourceAt ?? other.createdAt });
            }
            const reservedWaiters = s.tasks.filter(other => other.id !== t.id && !other.dispatched && !terminalTask(other) && !occupiesSlot(other)
                && other.order < t.order && conflicts(t.resources, other.resources));
            for (const other of reservedWaiters) {
                addBlocker({ kind: 'reserved_waiter', ...blockerResource(t.resources, other.resources),
                    ...(other.grantID === t.grantID ? { sessionID: other.sessionID } : {}), since: other.createdAt });
            }
            recovery = blockers.some(other => other.resources.some(r => r.key === 'machine' && r.mode === 'exclusive'))
                ? '正在核对旧执行进程或等待机器维护释放资源；确认后自动继续。'
                : sameDirectory || named.length
                ? `${[...(sameDirectory ? [`工作目录${workspace ? ` ${workspace.cwd}` : ''}`] : []), ...(named.length ? [`共享资源 ${named.join('、')}`] : [])].join('、')} 正在被使用；释放后自动继续。`
                : '正在等待较早任务释放或完成资源申请，系统会自动继续。';
            if (sessions.length) recovery += ` 占用会话：${sessions.join('、')}`;
            else if (structuredBlockers.length) {
                const labels: Record<QueueBlocker['kind'], string> = {
                    external_session: '本机外部会话', other_grant: '其他授权任务', reserved_waiter: '前序等待任务预留',
                    machine_maintenance: '机器维护任务', same_grant_session: '同授权任务',
                    review_hold: '候选验收', legacy_observation: '旧会话核对', same_session: '同会话前序轮次',
                };
                const sources = [...new Set(structuredBlockers.map(b => labels[b.kind]))];
                recovery += `（占用源：${sources.join('、')}）`;
            }
        } else if (t.reason === 'candidate_review') {
            const allHolders = reviewBlockers(s, t);
            for (const other of allHolders) {
                addBlocker({ kind: 'review_hold', resource: 'checkout',
                    ...(other.grantID === t.grantID ? { sessionID: other.sessionID } : {}),
                    since: other.finishedAt ?? other.createdAt });
            }
            const holders = allHolders.filter(other => other.grantID === t.grantID);
            recovery = `工作目录${workspace ? ` ${workspace.cwd}` : ''} 正在保留独立验收的候选，验收结束后自动继续。`;
            if (holders.length) recovery += ` 占用会话：${holders.slice(0, 5).map(other => `/session/${other.sessionID}`).join('、')}`;
        } else if (t.reason === 'legacy_observation') {
            const pending = checking.filter(other => pendingConflict(t, other));
            for (const other of pending) {
                addBlocker({ kind: 'legacy_observation', ...blockerResource(t.resources, other.resources),
                    ...(other.sessionID === t.sessionID ? { sessionID: t.sessionID } : {}) });
            }
            const directory = workspace && pending.some(other => other.resources.some(r => matchesCheckout(r.key,hash(workspace.cwd)))) ? workspace.cwd : undefined;
            const names = t.resources.filter(r => r.key.startsWith('declared:') && pending.some(other => conflicts([r], other.resources))).map(r => r.key.slice('declared:'.length));
            recovery = `正在核对${directory ? `工作目录 ${directory} 的` : ''}${names.length ? `共享资源 ${names.join('、')} 的` : ''}旧执行会话；确认后自动继续。`;
            if (pending.some(other => other.sessionID === t.sessionID)) recovery += ` 占用会话：/session/${t.sessionID}`;
        } else if (t.reason === 'text-limit') recovery = '机器上的纯文本任务名额已用满，较早任务结束后自动继续。';
        else if (t.reason === 'project-limit') recovery = `本项目 ${workspace ? s.policy.projectOverrides[workspace.repository] ?? s.policy.projectConcurrency : s.policy.projectConcurrency} 个写任务名额正在被占用或预留，前序任务推进后自动继续。`;
        else if (t.reason === 'machine-limit') recovery = '机器配置的执行名额已用满，任务结束后自动继续。';
        else if (t.reason === 'session_turn') {
            addBlocker({ kind: 'same_session', resource: 'session', sessionID: t.sessionID });
            recovery = s.tasks.some(other => other.sessionID === t.sessionID && other.order < t.order && manualReview(other))
                ? '同一会话的前单尚未派发，正在等你核对人工轮次。请先处理前单，本单随后按顺序重新检查。'
                : `等待同一执行会话的前一轮结束，随后自动交办。 占用会话：/session/${t.sessionID}`;
        }
        else if (t.reason === 'session_sleeping') recovery = '原会话已手动休眠，排队请求已保留，等待手动唤醒后继续执行。';
        else if (t.reason === 'session_archived' && t.state === 'failed' && !t.dispatched) recovery = '原会话已归档，本次未送达。';
        else if (t.reason === 'OPTION_DENIED' && t.state === 'failed' && !t.dispatched) recovery = '执行器或启动选项未通过当前允许范围校验（OPTION_DENIED），本次未送达。';
        else if (t.reason === 'DOT_FILE_INVALID' && t.state === 'failed' && !t.dispatched) recovery = '附件引用无效、已失效或无权访问（DOT_FILE_INVALID），本次未送达。';
        else if (t.reason === 'SCOPE_DENIED' && t.state === 'failed' && !t.dispatched) recovery = '目标项目、机器或操作超出当前连接授权范围（SCOPE_DENIED），本次未送达。';
        else if ((t.reason === 'PROJECT_BINDING_CHANGED' || t.reason === 'PROJECT_PATH_CHANGED') && t.state === 'failed' && !t.dispatched) recovery = '项目目录绑定或路径已变化，本次未送达。';
        else if (t.reason === 'WORKTREE_BINDING_CHANGED' && t.state === 'failed' && !t.dispatched) recovery = '会话工作目录绑定已变化，本次未送达。';
        else if (t.reason === 'authorization_revoked' && t.state === 'failed' && !t.dispatched) recovery = '项目连接授权已撤销或失效，本次未送达。';
        else if (t.state === 'canceling') recovery = cancelRecovery(t.reason);
        else if (t.reason === 'turn_interrupted_awaiting_user') recovery = t.sleepLease?.phase === 'parked'
            ? '原工作项与会话已保留。执行进程已休眠，执行资源已释放，唤醒前会重新申请资源。'
            : '当前执行轮次已暂停，原工作项与上下文已保留；请直接在执行会话中修正已授权权限或补充信息后发送继续。';
        else if (t.reason === 'verification_required_awaiting_user' || t.reason === 'input_required') recovery = t.sleepLease?.phase === 'parked'
            ? '等待验证或用户输入；执行进程已休眠并释放执行资源，补充后可直接继续执行。'
            : '当前执行需要额外验证或补充输入，原工作项与上下文已保留；补充信息后可直接继续执行。';
        else if (t.reason === 'usage_limit_exceeded') recovery = t.sleepLease?.phase === 'parked'
            ? '模型额度耗尽导致当前轮次暂停，原会话已休眠并释放执行资源；额度恢复或切换模型后可继续执行。'
            : '模型额度耗尽导致当前轮次暂停，原会话与上下文已保留；额度恢复或切换模型后可继续执行。';
        else if (t.reason === 'rate_limited') recovery = t.sleepLease?.phase === 'parked'
            ? '请求暂时触发限流或过载，原会话已休眠并释放执行资源；可稍后或立即继续执行。'
            : '请求暂时触发限流或过载，原会话与上下文已保留；可等待倒计时或立即继续执行。';
        else if (t.reason === 'network_error') recovery = t.sleepLease?.phase === 'parked'
            ? '执行端连接异常导致轮次暂停，原会话已休眠并释放执行资源；网络恢复后可继续执行。'
            : '执行端连接异常导致轮次暂停，原会话与上下文已保留；网络恢复后可继续执行。';
        else if (t.reason === 'model_error') recovery = t.sleepLease?.phase === 'parked'
            ? '当前模型返回服务异常，原会话已休眠并释放执行资源；可切换模型或重试继续执行。'
            : '当前模型返回服务异常，原会话与上下文已保留；可切换模型或重试继续执行。';
        else if (t.reason === 'process_interrupted') recovery = t.sleepLease?.phase === 'parked'
            ? '执行进程中断导致轮次未完成，原会话已休眠并释放执行资源；可直接继续执行。'
            : '执行进程中断导致轮次未完成，原会话与上下文已保留；可直接继续执行。';
        else if (t.reason === 'manual_turn_completed_review_required') recovery = '入队后会话已完成人工继续轮次，为防重复执行或部署已暂停自动派发；请在工作详情核对后确认已人工完成、取消未派发任务或继续执行。';
        else if (t.reason === 'manual_turn_interrupted_review_required') recovery = '入队后会话中的人工继续轮次失败或中断，为防现场冲突已暂停自动派发；请在工作详情核对后取消未派发任务或继续执行。';
        else if (t.reason === 'merged_into_target_send') recovery = '补充要求已合并至原排队交办，不重复派发。';
        else if (t.reason === 'session_process_unknown' || t.state === 'blocked') recovery = '正在核对原执行会话与原请求回执；不会重复派发，确认后自动继续。';
        else if (t.reason === 'execution_unavailable' || t.reason === 'observation_unavailable') recovery = '执行端暂时不可用，系统正在重试原请求的状态查询。';
        else if (t.reason?.startsWith('execution_unavailable:')) recovery = t.reason.endsWith(':UNSUPPORTED_VERSION')
            ? '执行端协议版本不匹配，需要更新执行端；交办保持，版本匹配后自动继续。'
            : `执行条件尚未满足（${t.reason.slice('execution_unavailable:'.length)}）；系统保留原交办并会重新核对。`;
        return { requestID: t.requestID, taskID: t.id, queueID: t.id, sessionID: t.sessionID,
            state: t.state === 'cancelled' ? 'cancelled' : t.seq !== undefined ? 'submitted' : t.state,
            executionState: t.state, executionDispatched: t.dispatched, queueReason: t.reason,
            ...(t.failureKind ? { failureKind: t.failureKind } : {}),
            ...(t.retryable !== undefined ? { retryable: t.retryable } : {}),
            ...(t.retryAt ? { retryAt: t.retryAt } : {}),
            ...(t.failureActions?.length ? { failureActions: t.failureActions } : {}),
            ...(structuredBlockers.length ? { blockers: structuredBlockers } : {}),
            ...(!t.legacy ? { timing: { admittedAt: t.createdAt, resourceAt: t.dispatched ? t.resourceAt : undefined, startedAt: t.startedAt, endedAt: t.endedAt } } : {}),
            ...(t.dispatched && ['failed','cancelled'].includes(t.state)
                && t.reason !== 'turn_failed' && !t.reason?.startsWith('CANDIDATE_') ? {process:'stopped'}:{}),
            seq: t.seq, messageID: t.messageID, turnID: t.turnID,
            ...(workspace ? { execution: { ...workspaceCloseoutEvidence(this.directory,workspace,t.requestID), mode: workspace.execution.mode, source: workspace.execution.source, directory: workspace.cwd, branch: workspace.branch,
                baseCommit: workspace.baseCommit, resultCommit: t.resultCommit, dirty: t.worktreeDirty, projectID: workspace.projectID, port: workspace.port,
                checkoutDigest: t.checkoutDigest ?? (workspace.execution.candidate?.kind === 'checkout' ? workspace.execution.candidate.digest : undefined),
                reviewPending: t.checkoutDigest ? holdsReviewCheckout(t) : undefined,
                candidateCommit: workspace.execution.candidate && workspace.execution.candidate.kind !== 'checkout' ? workspace.execution.candidate.commit : undefined,
                candidateTree: workspace.candidateTree, testResult: t.testResult, testCleanup: workspace.testCleanup,
                reclaimState:reclaim?.state,reclaimReason:reclaim?.reason,reclaimOperationID:reclaim?.operationID,
                ...(releaseKind ? { releaseKind } : {}), ...(retainedBranch ? { retainedBranch } : {}),
                workspaceState: restrictedExecution(workspace.execution.mode) ? undefined
                    : workspace.retirement?.phase === 'retired' && reclaim && reclaim.state !== 'released'
                    ? 'retiring' : workspace.retirement?.phase ?? 'active', retainedRef: workspace.retirement?.retainedRef || undefined,
                retainedCommit: workspace.retirement?.retainedRef ? workspace.retirement.retainedCommit : undefined }, resources: workspace.execution.resources } : {}),
            canCancel: !terminalTask(t), recovery };
        },true);
    }
}
