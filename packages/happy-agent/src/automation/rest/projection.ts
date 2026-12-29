import { dispatchModelOptionsSchema, sessionSleepStatusSchema, workspaceLocalMainSchema } from '@slopus/happy-wire';
import { z } from 'zod';
import { deliveredImage } from '../sessionRead';
import { questionForm } from './question';
import { createReceiptErrorCode, createWorkspaceFailure, redact } from '../control';
import { ApiError, identifier } from './schema';
import { codeBuddyOptionsDetailsSchema, launchModelValue, optionCatalogSchema, launchOptionValue } from './options';
import { remoteRefEvidenceSchema } from './remoteRefSchema';

// Keep token out of the generic allowlist. Only the queued request receipt
// carries this compare condition, including when Control projects it again.
const ownerManagement = optionCatalogSchema.omit({ version: true }).extend({
    automatic: z.array(launchOptionValue).max(8),
    supported: optionCatalogSchema.shape.agents,
    unavailable: optionCatalogSchema.shape.unavailable,
    modelOptions: dispatchModelOptionsSchema.optional(),
    codebuddy: codeBuddyOptionsDetailsSchema.optional(),
});

const queueReview = z.object({
    token: z.string().regex(/^[a-f0-9]{64}$/), canCancel: z.boolean(), canResume: z.boolean(),
    turnID: identifier.optional(), seq: z.number().int().positive().optional(),
    state: z.enum(['completed', 'failed', 'cancelled']).optional(),
});
const manualContinuationSchema = z.strictObject({
    attribution: z.enum(['explicit', 'continuation_cue', 'ambiguous']),
    inputSeq: z.number().int().positive(),
    turnID: identifier,
    startSeq: z.number().int().positive(),
    state: z.enum(['running', 'completed', 'partial', 'failed', 'cancelled']),
    seq: z.number().int().positive().optional(),
    errorCode: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,79}$/).optional(),
    verificationRequired: z.boolean().optional(),
});

const fields = new Set(['version','ok','requestID','data','error','code','retryable','instruction','taskID','machineID','sessionID','state',
    'sendRequestID','targetTurnID','deliveryState','deliveryReason','messageID','seq','process','safeToRetrySameRequestID','hasMore','reconciliationCursor','machines','sessions','availability','activeAt',
    'nextCursor','turn','kind','turnID','waitingForPermission','pendingInputs','inputID','blocking','messages','text','truncated','omittedCount','attribution','ready','outcome',
    'charOffset','nextCharOffset','totalChars','hasMoreChars','textLength','textMode','textItemID','textOffset','phase','lastToolSeq',
    // Launch-option discovery and the resolved tasks.create selection. Keys only.
    'options','agents','agent','models','permissionModes','efforts','defaultAgent','defaultModel','defaultPermissionMode','defaultEffort',
    'model','permissionMode','effort','speed','supportsFast','execution','executionState','executionDispatched','queueID','queueReason','blockers','resource','resourceName','since','canCancel','recovery','mode','directory','branch','baseCommit','projectID','port','resources','resultCommit','dirty','workspaceState','retainedRef','retainedCommit',
    'source','time','timing','admittedAt','resourceAt','startedAt','endedAt','checkoutDigest','reviewPending','candidateCommit','candidateTree','testResult','testCleanup','command','exitCode',
    'preparationBlocker','workspaceID','createRequestID','closeoutChoice','closeoutHeld','workspaceMachineID','admissionPolicy','deliveryPhase','deliveryOperationID','deliveryTarget','deliveryRemote','deliveryBlocker','mergedTarget','reclaimState','reclaimReason','reclaimOperationID','reclaimPolicy','releaseKind','retainedBranch',
    'serviceError','errorCode','failureKind','retryAt','failureActions']);
// Only an owner machine read may carry grouped views. Project each view through
// the existing catalog allowlist on both sides of the signed Worker channel.
export function projectJobResponse(input: unknown, job: { grantID: string; command: Record<string, unknown> }): Record<string, unknown> {
    const { method, ownerCatalog, catalogPeers, machineID } = job.command;
    const result = projectResponse(input, method === 'projects.remote-ref');
    if (method !== 'options.list' || !ownerCatalog || !Array.isArray(catalogPeers) || !result.ok) return result;
    const data = (input as { data?: Record<string, unknown> }).data;
    if (!Array.isArray(data?.catalogs)) return result; // legacy single-grant response
    if (data.machineID !== machineID || data.machinePolicy !== 1) throw new ApiError('SCOPE_DENIED', 403);
    const remaining = new Set([job.grantID, ...catalogPeers]);
    const catalogs = data.catalogs.map(group => {
        const ids = z.array(identifier).min(1).parse(group?.connectionIDs);
        if (!ids.every(id => remaining.delete(id))) throw new ApiError('SCOPE_DENIED', 403);
        if (group.catalog?.machineID !== machineID || group.catalog.machinePolicy !== 1) throw new ApiError('SCOPE_DENIED', 403);
        const catalog = projectResponse({ version: 1, ok: true, data: group.catalog }).data;
        return { connectionIDs: ids, catalog };
    });
    if (remaining.size) throw new ApiError('SCOPE_DENIED', 403);
    return { version: 1, ok: true, data: { machineID, machinePolicy: 1, catalogs } };
}

/** Last boundary: never serialize arbitrary worker objects or transport errors to a cloud caller. */
export function projectResponse(input: unknown, remoteRef = false): Record<string, unknown> {
    const project = (value: unknown, depth: number, key = ''): unknown => {
        if (depth > 8) throw new ApiError('INVALID_WORKER_RESPONSE', 502);
        if (typeof value === 'string' && ['directory','branch','retainedBranch','deliveryTarget','recovery'].includes(key)) return redact(value).slice(0, 4096);
        if (typeof value === 'string' && key === 'command') return redact(value).slice(0, 300);
        if (typeof value === 'string' && key === 'retainedRef') return /^refs\/happy\/workspaces\/[a-f0-9]{64}\/[a-f0-9]{40,64}$/.test(value) ? value : 'unknown';
        if (typeof value === 'string') return key === 'text' ? redact(value).slice(0,16000) : key === 'instruction' ? undefined
            : ['models', 'model', 'defaultModel'].includes(key) && launchModelValue.safeParse(value).success ? value
            : /^[A-Za-z0-9_:.\-]{0,256}$/.test(value) ? value : 'unknown';
        if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
        if (Array.isArray(value)) { if (value.length > 500) throw new ApiError('INVALID_WORKER_RESPONSE', 502); return value.map(v => project(v, depth+1,key)); }
        if (!value || typeof value !== 'object') return undefined;
        const projected = Object.fromEntries(Object.entries(value).filter(([k]) => fields.has(k)).map(([k,v]) => [k, project(v, depth+1,k)]));
        if (depth === 1 && key === 'data' && 'outputImages' in value && projected.attribution === 'session_turn_only') {
            const images = z.array(deliveredImage).max(32).parse(value.outputImages);
            projected.outputImages = images.filter(image => image.turnID === projected.turnID
                && image.ref.startsWith(`sessions/${projected.sessionID}/attachments/`));
        }
        if (key === 'messages' && projected.kind === 'turn' && projected.state === 'running'
            && projected.source === 'manual' && 'inputSeq' in value && typeof value.inputSeq === 'number'
            && Number.isSafeInteger(value.inputSeq) && value.inputSeq > 0 && typeof projected.seq === 'number'
            && value.inputSeq < projected.seq) projected.inputSeq = value.inputSeq;
        if (key === 'pendingInputs' && projected.inputID && projected.turnID && 'questionForm' in value) {
            const form = questionForm.safeParse(value.questionForm);
            if (form.success) projected.questionForm = form.data;
        }
        if (key==='execution' && 'localMain' in value && value.localMain) {
            const proof=workspaceLocalMainSchema.parse(value.localMain);
            projected.localMain={...proof,directory:proof.directory && redact(proof.directory).slice(0,4096)};
        }
        // A permanent reclaim records the delivered branch on the Owner. Only archival
        // retirement creates a retained Git ref. The public progress receipt covers a purge.
        if (key === 'execution' && (projected.reclaimOperationID && projected.reclaimState
            && String((value as Record<string, unknown>).retainedRef).startsWith('refs/heads/')
            || ['retired','retiring'].includes(String(projected.workspaceState)) && !(value as Record<string, unknown>).retainedRef)) {
            delete projected.workspaceState;
            delete projected.retainedRef;
            delete projected.retainedCommit;
        }
        if (depth === 1 && key === 'data' && object?.ok === true && 'review' in value
            && typeof projected.requestID === 'string' && typeof projected.sessionID === 'string'
            && projected.executionState === 'blocked' && projected.executionDispatched === false
            && projected.seq === undefined && !projected.messageID && !projected.turnID
            && (projected.queueReason === 'manual_turn_completed_review_required'
                || projected.queueReason === 'manual_turn_interrupted_review_required')) {
            const proof = queueReview.safeParse(value.review);
            if (proof.success) projected.review = proof.data;
        }
        if (depth === 1 && key === 'data' && object?.ok === true && 'manualContinuation' in value
            && typeof projected.requestID === 'string' && typeof projected.sessionID === 'string'
            && typeof projected.turnID === 'string' && projected.executionDispatched === true) {
            const mc = manualContinuationSchema.safeParse((value as Record<string, unknown>).manualContinuation);
            if (mc.success) projected.manualContinuation = mc.data;
        }
        if (depth === 1 && key === 'error' && projected.code === 'OPTION_DENIED') {
            const reason = (value as Record<string, unknown>).reason;
            if (typeof reason === 'string' && ['AGENT_UNAUTHORIZED', 'AGENT_NOT_INSTALLED', 'CATALOG_REFRESH_REQUIRED',
                'MODEL_UNAVAILABLE', 'SPEED_UNSUPPORTED', 'EFFORT_UNSUPPORTED', 'PERMISSION_UNAUTHORIZED'].includes(reason)) projected.reason = reason;
        }
        if (depth === 1 && key === 'data' && Array.isArray(projected.agents)) {
            const data = value as Record<string, unknown>;
            const agents = projected.agents;
            if (data.machinePolicy === 1) {
                projected.machinePolicy = 1;
                if (data.management !== undefined) projected.management = ownerManagement.parse(data.management);
            }
            if (data.fixedAgent === true) projected.fixedAgent = true;
            if (data.modelOptions !== undefined) {
                const rows = dispatchModelOptionsSchema.parse(data.modelOptions);
                projected.modelOptions = rows.filter(row => agents.some(agent =>
                    agent?.agent === row.agent && (agent.defaultModel === row.model || agent.models?.includes(row.model))));
            }
            if (projected.agents.some(agent => agent?.agent === 'codebuddy')) {
                const details = codeBuddyOptionsDetailsSchema.safeParse(data.codebuddy);
                if (details.success) projected.codebuddy = details.data;
            }
        }
        if (depth === 1 && key === 'data' && typeof projected.sessionID === 'string' && 'process' in projected) {
            const sleep = sessionSleepStatusSchema.safeParse((value as Record<string, unknown>).sleep);
            if (sleep.success) projected.sleep = sleep.data;
        }
        if (depth === 1 && key === 'data' && typeof projected.requestID === 'string' && projected.taskID === projected.requestID
            && projected.sessionID === undefined && projected.safeToRetrySameRequestID === false) {
            const errorCode = createReceiptErrorCode(projected.state, (value as Record<string, unknown>).errorCode);
            if (errorCode) Object.assign(projected, { errorCode }, createWorkspaceFailure(errorCode, (value as Record<string, unknown>).workspaceFailure));
        }
        return projected;
    };
    const object = input as { version?: unknown; ok?: unknown } | null;
    if (!object || object.version !== 1 || typeof object.ok !== 'boolean') throw new ApiError('INVALID_WORKER_RESPONSE', 502);
    if (remoteRef && object.ok) {
        const evidence = remoteRefEvidenceSchema.safeParse((input as { data: unknown }).data);
        if (!evidence.success) throw new ApiError('INVALID_WORKER_RESPONSE', 502);
        return { version: 1, ok: true, data: evidence.data };
    }
    const projected = project(input,0) as Record<string, unknown>;
    if (object.ok === false && (input as { dispatch?: unknown }).dispatch === 'not_sent') {
        projected.dispatch = 'not_sent';
    }
    return projected;
}
