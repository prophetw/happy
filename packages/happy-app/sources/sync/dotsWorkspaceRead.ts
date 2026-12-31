import { z } from 'zod';
import { workspaceDiscardCreateSchema, workspaceDiscardTaskSchema } from '@slopus/happy-wire';
import { apiSocket } from './apiSocket';
import { workDetail, manualFollowups, outputImage, workInbox, dotSupplementReceipt, dotDispatchCatalog, dotDispatchDefaults, dotDispatchTarget, dotMachineProject, dotProjectSummary, dotProjectKey, dotProjectRevision, TestloopDotsSnapshotSchema, type DotDispatchTarget, type TestloopDotsSnapshot } from './testloopDots';

export type DotWorkGroupPage = { offset: number; key: string };
export type DotWorkViewQuery = {
    deferFollowups?: true;
    history?: { offset: number; key?: string };
    filter?: { section: 'current' | 'attention' | 'follow'; query: string; page?: DotWorkGroupPage };
    taskId?: string;
};
type ReadRequest = { schemaVersion: 1; workspaceId: string; requestId: string; archiveSessionIds?: string[] } & (
    { action: 'list' } | { action: 'inspect'; dotId: string; workView?: DotWorkViewQuery; workPage?: { activeOffset: number; historyOffset: number } });

async function requestWorkspaceRead<T>(sessionId: string, request: T, timeout = 10000): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([apiSocket.sessionRPC<unknown, T>(sessionId, 'testloop-dots-read', request),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('dots_read_timeout')), timeout); })]);
    } finally { clearTimeout(timer); }
}

/** Read-only session RPC. Transport success alone never supplies a directory. */
export async function readDotsWorkspace(sessionId: string, request: ReadRequest): Promise<TestloopDotsSnapshot> {
    const { workView, workPage, ...binding } = request.action === 'inspect' ? request : { ...request, workView: undefined, workPage: undefined };
    let reply = await requestWorkspaceRead(sessionId, workView ? { ...binding, workView: { ...workView, inbox: true } } : request);
    if (workView?.deferFollowups && (reply as { error?: string } | null)?.error === 'workspace_invalid_request') {
        const { deferFollowups, ...legacy } = workView;
        reply = await requestWorkspaceRead(sessionId, { ...binding, workView: { ...legacy, inbox: true } });
    }
    // Older hosts reject the new inspect field. Keep the previous bounded view during a host rollback.
    if (workView && (reply as { error?: string } | null)?.error === 'workspace_invalid_request') {
        reply = await requestWorkspaceRead(sessionId, { ...binding, workPage });
    }
    const parsed = TestloopDotsSnapshotSchema.safeParse(reply);
    const detail = parsed.data?.workbench?.detail;
    if (!parsed.success || !parsed.data.ok || parsed.data.workspaceId !== request.workspaceId
        || parsed.data.requestId !== request.requestId
        || parsed.data.deletedDots?.some(deletion => !request.archiveSessionIds?.includes(deletion.sessionId))
        || request.action === 'inspect' && parsed.data.dots.some(dot => dot.id === request.dotId)
            && detail?.dotId !== request.dotId
        || detail?.selectedTask && detail.selectedTask.id !== workView?.taskId)
        throw new Error('dots_read_unconfirmed');
    return parsed.data;
}

const recentOutput = z.object({
    dotId: z.string().uuid(), dotName: z.string(), dotSessionId: z.string().min(1),
    taskId: z.string().uuid(), title: z.string(), sessionId: z.string().min(1), image: outputImage,
});
export type OutputWorkspace = { workspaceId: string; sessionId: string };
export type RecentOutput = z.infer<typeof recentOutput> & { workspace: OutputWorkspace };
export async function readRecentOutputs(sessionId: string, workspaceId: string, requestId: string, dotId?: string, before?: string) {
    const page = z.object({
        ok: z.literal(true), requestId: z.string(), workspaceId: z.string(), dotId: z.string().optional(),
        items: z.array(recentOutput).max(24), next: z.string().optional(),
    }).parse(await requestWorkspaceRead(sessionId, { schemaVersion: 1, action: 'recent-outputs', workspaceId, requestId, dotId, before }));
    if (page.workspaceId !== workspaceId || page.requestId !== requestId || page.dotId !== dotId
        || page.items.some(row => (dotId && row.dotId !== dotId) || !row.image.ref.startsWith(`sessions/${row.sessionId}/attachments/`)))
        throw Error('dot_output_binding_changed');
    return { ...page, items: page.items.map(item => ({ ...item, workspace: { sessionId, workspaceId } })) };
}

// The same exclusive time/task/seq cursor is valid in every workspace.
export async function accountOutputPage(workspaces: OutputWorkspace[], requestId: string, dotId?: string, before?: string) {
    const pages = await Promise.allSettled(workspaces.map(w => readRecentOutputs(w.sessionId, w.workspaceId, requestId, dotId, before)));
    const available = pages.flatMap(p => p.status === 'fulfilled' ? [p.value] : []);
    if (!available.length) throw Error('dot_outputs_unavailable');
    const cursor = (row: RecentOutput) => [String(row.image.time).padStart(16, '0'), row.taskId, String(row.image.seq).padStart(16, '0')].join(':');
    const rows = available.flatMap(p => p.items).sort((a,b) => cursor(a) > cursor(b) ? -1 : cursor(a) < cursor(b) ? 1 : 0);
    return { items: rows.slice(0,24), partial: available.length !== pages.length,
        next: rows.length >= 24 && (rows.length > 24 || available.some(p => p.next)) ? cursor(rows[23]) : undefined };
}

const reportCards = z.object({
    ok: z.literal(true), eventId: z.string(), workspaceId: z.string(), dotId: z.string(), dotSessionId: z.string(),
    reports: z.array(z.object({ id: z.string().uuid(), title: z.string(), projectID: z.string(),
        sessionId: z.string().optional(), outputImages: z.array(outputImage).optional(),
        at: z.string(), inbox: workInbox.optional() })).max(64),
});
export async function readReportCards(scope: { workspaceSessionId: string; workspaceId: string; dotId: string; dotSessionId: string },
    event: { eventId: string; taskIds: string[] }) {
    const { workspaceSessionId, ...binding } = scope;
    const reply = reportCards.parse(await requestWorkspaceRead(workspaceSessionId,
        { schemaVersion: 1, action: 'work-reports', ...binding, ...event }));
    if (reply.eventId !== event.eventId || reply.workspaceId !== binding.workspaceId || reply.dotId !== binding.dotId
        || reply.dotSessionId !== binding.dotSessionId || reply.reports.some(r => !event.taskIds.includes(r.id)))
        throw new Error('dot_report_binding_changed');
    return reply.reports;
}

const executionWork = z.object({
    schemaVersion: z.literal(1), ok: z.literal(true), action: z.literal('execution-work'),
    requestId: z.string().uuid(), workspaceId: z.string().uuid(), executionSessionId: z.string(),
    localDotSessionId: z.string().min(1).optional(),
    work: z.object({
        dotId: z.string().uuid(), dotSessionId: z.string().min(1), taskId: z.string().uuid(), title: z.string().max(200),
        sendRequestID: z.string().min(1), turnID: z.string().optional(), status: z.enum(['running','awaiting_user','failed']),
        reason: z.string().nullable(), queueReason: z.string().max(200).nullable().optional(), lastSupplement: dotSupplementReceipt.optional(),
        failureKind: z.enum(['verification_required', 'quota_exceeded', 'rate_limited', 'network_error', 'model_error', 'partial_interrupted', 'stopped_without_result', 'turn_interrupted', 'other']).optional(),
        canContinueInSession: z.boolean().optional(),
        retryable: z.boolean().optional(), retryAt: z.string().optional(),
        failureActions: z.array(z.string().max(40)).max(8).optional(),
        autoContinueEnabled: z.boolean().optional(), autoContinueNextAt: z.string().optional(),
        review: z.object({ token: z.string().max(128), checkedAt: z.string(), canCancel: z.boolean(),
            canConfirm: z.boolean(), canResume: z.boolean(), turnID: z.string().optional(), seq: z.number().int().optional(),
            state: z.enum(['completed','failed','cancelled']).optional() }).optional(),
        confirmableTurn: z.object({
            turnID: z.string().min(1),
            seq: z.number().int().positive(),
            state: z.enum(['running', 'completed', 'partial', 'failed', 'cancelled']).optional(),
            attribution: z.enum(['ambiguous', 'explicit', 'continuation_cue']).optional(),
        }).optional(),
    }).nullable(),
});
export async function readDotExecutionWork(workspaceSessionId: string, workspaceId: string,
    executionSessionId: string, requestId: string, taskId?: string, sendRequestID?: string) {
    const result = executionWork.parse(await requestWorkspaceRead(workspaceSessionId, {
        schemaVersion: 1, action: 'execution-work', workspaceId, executionSessionId, requestId,
        ...(taskId && sendRequestID ? { taskId, sendRequestID } : {}),
    }));
    if (result.requestId !== requestId || result.workspaceId !== workspaceId || result.executionSessionId !== executionSessionId
        || result.work && (taskId && result.work.taskId !== taskId || sendRequestID && result.work.sendRequestID !== sendRequestID))
        throw new Error('dots_execution_binding_changed');
    if (result.localDotSessionId) {
        if (result.work || sendRequestID) throw new Error('dots_execution_binding_changed');
        return { local: true as const, dotSessionId: result.localDotSessionId };
    }
    return result.work && { ...result.work, id: result.work.taskId, executionSessionId, workspaceId, workspaceSessionId };
}

// A stopped workspace cannot vouch for a hosted supplement. An authenticated
// local receipt only disables supplements, it never authorizes a hosted write.
export async function resolveExecutionWork(reads: ReturnType<typeof readDotExecutionWork>[], dotSessionId?: string) {
    const outcomes = await Promise.allSettled(reads);
    const matches = outcomes.flatMap(row => row.status === 'fulfilled' && row.value
        && (!dotSessionId || row.value.dotSessionId === dotSessionId) ? [row.value] : []);
    if (matches.length > 1) throw new Error('dots_execution_binding_changed');
    const match = matches[0];
    if (match && 'local' in match) return { local: true, work: null };
    if (outcomes.some(row => row.status === 'rejected')) throw new Error('dots_execution_unconfirmed');
    return { local: false, work: match ?? null };
}

const dispatchConnection = dotDispatchTarget.extend({ name: z.string().min(1).max(100) });
const dispatchBinding = z.object({
    schemaVersion: z.literal(1), ok: z.literal(true), workspaceId: z.string().uuid(), requestId: z.string().uuid(), dotId: z.string().uuid(),
}).strict();
const dispatchReadReply = z.union([
    dispatchBinding.extend({ targets: z.array(dispatchConnection).max(32) }),
    dispatchBinding.extend({ target: dotDispatchTarget, catalog: dotDispatchCatalog }),
    dispatchBinding.extend({ target: dotDispatchTarget, unavailable: z.enum(['offline', 'denied', 'unknown']) }),
]);
export type DotDispatchConnection = z.infer<typeof dispatchConnection>;
export type DotDispatchCatalog = z.infer<typeof dotDispatchCatalog>;
export type ReadDotDispatchOptions = (dotId: string, target?: DotDispatchTarget) => Promise<z.infer<typeof dispatchReadReply>>;

export async function readDotDispatchOptions(sessionId: string, workspaceId: string, requestId: string, dotId: string, target?: DotDispatchTarget) {
    const reply = await requestWorkspaceRead(sessionId, {
        schemaVersion: 1, action: 'dispatch-options', workspaceId, requestId, dotId, ...(target ? { target } : {}),
    });
    const parsed = dispatchReadReply.safeParse(reply);
    if (!parsed.success || parsed.data.workspaceId !== workspaceId || parsed.data.requestId !== requestId || parsed.data.dotId !== dotId
        || (target ? !('target' in parsed.data) || parsed.data.target.connectionID !== target.connectionID
            || parsed.data.target.machineID !== target.machineID : !('targets' in parsed.data))) {
        throw new Error('dots_dispatch_read_unconfirmed');
    }
    return parsed.data;
}

const dotDispatchShortcutSchema = z.object({
    machineID: dotMachineProject.shape.machineID,
    projectID: dotMachineProject.shape.projectID,
    directory: z.string().min(1).max(4096),
    alias: z.string().max(48).optional(),
});

const dotDispatchMachineAccessSchema = z.object({
    revision: z.number().int().nonnegative(),
    roots: z.array(z.string()).nullable(),
    denied: z.array(z.string()),
});

const dotDispatchMachineItemSchema = z.object({
    workerID: dotMachineProject.shape.machineID,
    machineID: dotMachineProject.shape.machineID,
    name: z.string(),
    isController: z.boolean(),
    online: z.boolean(),
    ownerPaths: z.boolean(),
    hostReadSupported: z.boolean(),
    enabled: z.boolean(),
    isDefault: z.boolean(),
    taskBlocker: z.string().nullable(),
    controlBlocker: z.string().nullable().optional(),
    defaultDirectory: z.string().max(4096).optional(),
    directoryRoots: z.array(z.string().max(4096)).optional(),
    permissionModes: z.record(z.string(), z.array(z.string())).optional(),
    allowedAgents: z.array(z.string()).nullable(),
    defaultDispatch: dotDispatchDefaults.nullable(),
    fixedDispatch: dotDispatchDefaults.nullable().optional(),
    routingDispatch: dotDispatchDefaults.nullable().optional(),
    explicitDefaultDispatch: dotDispatchDefaults.nullable().optional(),
    shortcuts: z.array(dotDispatchShortcutSchema),
    access: dotDispatchMachineAccessSchema.optional(),
    rawCatalog: dotDispatchCatalog.optional(),
    catalog: dotDispatchCatalog.optional(),
    catalogUnavailable: z.enum(['offline', 'blocked', 'denied', 'unknown']).optional(),
});

const dotDispatchConfigReply = z.object({
    localCodex: z.object({ permissionModes: z.array(z.string()), defaultPermissionMode: z.string() }).optional(),
    schemaVersion: z.literal(1),
    workspaceId: z.string().uuid(),
    requestId: z.string().uuid(),
    dotId: z.string().uuid(),
    ok: z.literal(true),
    editVersion: dotProjectRevision,
    controllerMachineID: dotMachineProject.shape.machineID.nullable(),
    defaultMachineID: dotMachineProject.shape.machineID.nullable(),
    allowedMachines: z.array(dotMachineProject.shape.machineID).nullable(),
    automaticDispatch: z.boolean().optional(),
    hasLegacyDispatchDefaults: z.boolean(),
    shortcuts: z.array(dotDispatchShortcutSchema),
    machines: z.array(dotDispatchMachineItemSchema),
});

export type DotDispatchShortcut = z.infer<typeof dotDispatchShortcutSchema>;
export type DotDispatchMachineItem = z.infer<typeof dotDispatchMachineItemSchema>;
export type DotDispatchConfig = z.infer<typeof dotDispatchConfigReply>;
export type ReadDotDispatchConfig = (dotId: string, probeMachineID?: string) => Promise<DotDispatchConfig>;

export async function readDotDispatchConfig(
    sessionId: string,
    workspaceId: string,
    requestId: string,
    dotId: string,
    probeMachineID?: string,
): Promise<DotDispatchConfig> {
    const reply = await requestWorkspaceRead(sessionId, {
        schemaVersion: 1,
        action: 'dot-dispatch-config',
        workspaceId,
        requestId,
        dotId,
        ...(probeMachineID ? { probeMachineID } : {}),
    }, 20_000);
    const err = (reply as { ok?: unknown; error?: unknown } | null)?.error;
    if (err === 'workspace_invalid_request') {
        throw new Error('dot_dispatch_config_unsupported');
    }
    if ((reply as { ok?: unknown } | null)?.ok === false && typeof err === 'string') {
        throw new Error(err);
    }
    const parsed = dotDispatchConfigReply.safeParse(reply);
    if (!parsed.success || parsed.data.workspaceId !== workspaceId || parsed.data.requestId !== requestId || parsed.data.dotId !== dotId) {
        throw new Error('dots_dispatch_config_unconfirmed');
    }
    return parsed.data;
}

const projectReadBinding = z.object({
    schemaVersion: z.literal(1), workspaceId: z.string().uuid(), requestId: z.string().uuid(), dotId: z.string().uuid().optional(),
});
const directoryPath = z.string().min(1).max(4096);
const projectOption = dotProjectSummary.extend({ directory: directoryPath, selected: z.boolean(), available: z.boolean() });
const projectOptions = z.object({
    revision: dotProjectRevision,
    projectAccess: z.literal('persistent').optional(),
    shortcuts: z.boolean().optional(),
    projects: z.array(projectOption).refine(items => new Set(items.map(dotProjectKey)).size === items.length),
    machines: z.array(z.object({ machineID: dotMachineProject.shape.machineID, name: z.string(), directoryRoots: z.array(directoryPath) }))
        .refine(items => new Set(items.map(item => item.machineID)).size === items.length),
});
export type DotProjectOption = z.infer<typeof projectOption>;
export type DotProjectOptions = z.infer<typeof projectOptions>;
export type ReadDotProjectOptions = (dotId?: string) => Promise<DotProjectOptions>;
export type ResolveDotProject = (dotId: string | undefined, machineID: string, directory: string) => Promise<DotProjectOption>;

async function requestDotProjects(sessionId: string, workspaceId: string, requestId: string, dotId: string | undefined,
    query: { action: 'project-options' } | { action: 'resolve-project'; machineID: string; directory: string }) {
    const request = { schemaVersion: 1, workspaceId, requestId, ...(dotId ? { dotId } : {}), ...query };
    const reply = await requestWorkspaceRead(sessionId, request, 35_000);
    const binding = projectReadBinding.extend({ ok: z.boolean(), error: z.string().optional() }).safeParse(reply);
    if (!binding.success || binding.data.workspaceId !== workspaceId || binding.data.requestId !== requestId
        || binding.data.dotId !== dotId) throw new Error('dot_project_response_unconfirmed');
    if (!binding.data.ok) throw new Error(binding.data.error ?? 'dot_project_response_unconfirmed');
    return reply;
}
export async function readDotProjectOptions(sessionId: string, workspaceId: string, requestId: string, dotId?: string) {
    const reply = await requestDotProjects(sessionId, workspaceId, requestId, dotId, { action: 'project-options' });
    const catalog = projectOptions.safeParse(reply);
    if (!catalog.success || catalog.data.projects.some(project => (!dotId && project.selected) || (project.legacyBinding && !project.selected))) {
        throw new Error('dot_project_response_unconfirmed');
    }
    // Legacy hosts may include an unrelated, short-lived credential overview.
    return catalog.data;
}
export async function resolveDotProject(sessionId: string, workspaceId: string, requestId: string, dotId: string | undefined,
    machineID: string, directory: string) {
    const reply = await requestDotProjects(sessionId, workspaceId, requestId, dotId, { action: 'resolve-project', machineID, directory });
    const parsed = z.object({ project: projectOption }).safeParse(reply);
    if (!parsed.success || parsed.data.project.machineID !== machineID || !parsed.data.project.available || parsed.data.project.selected || parsed.data.project.legacyBinding) {
        throw new Error('dot_project_response_unconfirmed');
    }
    return parsed.data.project;
}

const dotWorkReport = z.discriminatedUnion('status', [
    z.object({
        status: z.literal('ready'),
        markdown: z.string().max(48200),
        truncated: z.boolean(),
        charOffset: z.number().int().nonnegative().optional(),
        nextCharOffset: z.number().int().nonnegative().optional(),
        totalChars: z.number().int().nonnegative().optional(),
        hasMore: z.boolean().optional(),
    }).strict(),
    z.object({ status: z.literal('waiting') }).strict(),
    z.object({ status: z.literal('unavailable') }).strict(),
]);
const workReportReply = z.object({ schemaVersion: z.literal(1), action: z.literal('work-report'), ok: z.literal(true),
    workspaceId: z.string().uuid(), requestId: z.string().uuid(), dotId: z.string().uuid(), dotSessionId: z.string(),
    taskId: z.string().uuid(), report: dotWorkReport }).strict();
export type DotWorkReportData = z.infer<typeof dotWorkReport>;
export type DotWorkReportRequest = Pick<z.infer<typeof workReportReply>, 'workspaceId' | 'dotId' | 'dotSessionId' | 'taskId'>;
export type DotWorkReportOptions = { paged?: true; charOffset?: number; maxChars?: number };

const workBinding = workReportReply.omit({ report: true, action: true });
const detailReply = workBinding.extend({ action: z.literal('work-detail'), recordRevision: z.number().int().nonnegative(), task: workDetail.nullable() });
const followupReply = workBinding.extend({ action: z.literal('work-followups'), turnID: z.string(),
    manualFollowups: manualFollowups.optional(), statusLabel: z.string().max(200).optional() });

export async function readCompletedWork(sessionId: string, requestId: string, binding: DotWorkReportRequest) {
    const request = { schemaVersion: 1, action: 'work-detail', requestId, ...binding };
    const reply = await requestWorkspaceRead(sessionId, request);
    if ((reply as { error?: string } | null)?.error === 'workspace_invalid_request') return null;
    const data = detailReply.parse(reply);
    if (data.requestId !== requestId || data.workspaceId !== binding.workspaceId || data.dotId !== binding.dotId
        || data.dotSessionId !== binding.dotSessionId || data.taskId !== binding.taskId
        || data.task && (data.task.id !== binding.taskId || data.task.status !== 'completed'))
        throw new Error('dots_work_detail_unconfirmed');
    return data;
}

export async function readManualFollowups(sessionId: string, requestId: string, binding: DotWorkReportRequest, turnID: string) {
    const request = { schemaVersion: 1, action: 'work-followups', requestId, ...binding, turnID };
    const data = followupReply.parse(await requestWorkspaceRead(sessionId, request, 15_000));
    if (data.requestId !== requestId || data.workspaceId !== binding.workspaceId || data.dotId !== binding.dotId
        || data.dotSessionId !== binding.dotSessionId || data.taskId !== binding.taskId || data.turnID !== turnID
        || data.manualFollowups?.some(row => row.turnID === turnID)) throw new Error('dots_work_followups_unconfirmed');
    return data.manualFollowups?.length ? { manualFollowups: data.manualFollowups, statusLabel: data.statusLabel } : null;
}

export async function readDotWorkReport(sessionId: string, requestId: string, binding: DotWorkReportRequest, options?: DotWorkReportOptions) {
    const reply = await requestWorkspaceRead(sessionId, {
        schemaVersion: 1,
        action: 'work-report',
        requestId,
        ...binding,
        ...(options?.paged ? { paged: true as const } : {}),
        ...(options?.charOffset !== undefined ? { charOffset: options.charOffset } : {}),
        ...(options?.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
    }, 20_000);
    const parsed = workReportReply.safeParse(reply);
    if (!parsed.success || parsed.data.requestId !== requestId || parsed.data.workspaceId !== binding.workspaceId
        || parsed.data.dotId !== binding.dotId || parsed.data.dotSessionId !== binding.dotSessionId || parsed.data.taskId !== binding.taskId) {
        throw new Error('dots_work_report_unconfirmed');
    }
    return parsed.data.report;
}

const fileReplyBinding = workReportReply.omit({ report: true, ok: true, action: true, taskId: true }).extend({
    action: z.literal('file-preview'), taskId: z.string().uuid().optional(), file: z.unknown(),
});
export async function readDotFilePreview(
    scope: Omit<DotWorkReportRequest, 'taskId'> & { workspaceSessionId: string; taskId?: string },
    requestId: string, path: string,
) {
    const { workspaceSessionId, ...binding } = scope;
    const reply = await requestWorkspaceRead(workspaceSessionId, { schemaVersion: 1, action: 'file-preview', requestId, ...binding, path });
    if ((reply as { error?: string } | null)?.error === 'workspace_not_authorized') return { ok: false, status: 'denied' };
    const parsed = fileReplyBinding.safeParse(reply);
    if (!parsed.success || parsed.data.requestId !== requestId || parsed.data.workspaceId !== binding.workspaceId
        || parsed.data.dotId !== binding.dotId || parsed.data.dotSessionId !== binding.dotSessionId
        || parsed.data.taskId !== binding.taskId) throw new Error('dots_file_preview_unconfirmed');
    return parsed.data.file;
}

const executionFileReply = fileReplyBinding.omit({ dotId: true, dotSessionId: true, taskId: true }).extend({
    action: z.literal('execution-file-preview'), executionSessionId: z.string(),
});
export async function readDotExecutionFilePreview(
    workspaceSessionId: string, workspaceId: string, executionSessionId: string, requestId: string, path: string,
) {
    const reply = await requestWorkspaceRead(workspaceSessionId, {
        schemaVersion: 1, action: 'execution-file-preview', workspaceId, executionSessionId, requestId, path,
    });
    const parsed = executionFileReply.safeParse(reply);
    if (!parsed.success || parsed.data.workspaceId !== workspaceId || parsed.data.executionSessionId !== executionSessionId
        || parsed.data.requestId !== requestId) throw new Error('dots_file_preview_unconfirmed');
    return parsed.data.file;
}


const workDiscardReply = z.strictObject({ schemaVersion:z.literal(1), action:z.literal('work-discard-target'), ok:z.literal(true),
    workspaceId:z.string().uuid(), requestId:z.string().uuid(), dotId:z.string().uuid(), dotSessionId:z.string(), taskId:z.string().uuid(),
    target:z.strictObject({ machineID:z.string(), projectID:z.string(), task:workspaceDiscardTaskSchema.optional(), create:workspaceDiscardCreateSchema.optional() })
        .refine(v => Boolean(v.task) !== Boolean(v.create), 'discard_target_shape').optional(), dismissed:z.boolean() });
export type DotWorkDiscardBinding = Pick<z.infer<typeof workDiscardReply>, 'workspaceId'|'dotId'|'dotSessionId'|'taskId'>;
export type DotWorkDiscardTarget = NonNullable<z.infer<typeof workDiscardReply>['target']>;

export async function readDotWorkDiscardTarget(sessionId:string,requestId:string,binding:DotWorkDiscardBinding) {
    let raw:unknown;
    try { raw=await requestWorkspaceRead(sessionId,{schemaVersion:1,action:'work-discard-target',requestId,...binding}); }
    catch { throw Error('WORKSPACE_DISCARD_HOST_UNAVAILABLE'); }
    const error=(raw as {ok?:unknown;error?:unknown}|null)?.error;
    if(error==='workspace_invalid_request') throw Error('WORKSPACE_DISCARD_HOST_UNAVAILABLE');
    const parsed=workDiscardReply.safeParse(raw);
    if(!parsed.success||parsed.data.requestId!==requestId||parsed.data.workspaceId!==binding.workspaceId
        ||parsed.data.dotId!==binding.dotId||parsed.data.dotSessionId!==binding.dotSessionId||parsed.data.taskId!==binding.taskId)
        throw Error('WORKSPACE_TASK_DISCARD_BINDING');
    return parsed.data;
}

const dispatchSection = z.object({
    kind: z.enum([
        'delegation', 'preference', 'criteria', 'worker_instructions_header',
        'worker_instruction_account', 'worker_instruction_dot', 'note_reference', 'unclassified',
    ]),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    chars: z.number().int().nonnegative(),
    version: z.number().int().nonnegative().optional(),
    revision: z.number().int().nonnegative().optional(),
    extraNoteIds: z.array(z.string().uuid()).optional(),
});
export type DispatchSection = z.infer<typeof dispatchSection>;

const dispatchOrigin = z.discriminatedUnion('source', [
    z.object({ source: z.literal('panel') }),
    z.object({ source: z.literal('continuation'), epoch: z.number().int().nonnegative() }),
    z.object({ source: z.literal('cleared'), epoch: z.number().int().nonnegative(), inputSeq: z.number().int().positive() }),
    z.object({
        source: z.enum(['user', 'authorization', 'recovery']),
        epoch: z.number().int().nonnegative(),
        inputSeq: z.number().int().positive(),
        inputId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
    }),
]);
export type DispatchOrigin = z.infer<typeof dispatchOrigin>;

const dispatchRoundSummary = z.object({
    id: z.string().uuid(),
    kind: z.enum(['initial', 'supplement', 'continue']),
    index: z.number().int().nonnegative(),
    at: z.string(),
    state: z.string(),
});
export type DispatchRoundSummary = z.infer<typeof dispatchRoundSummary>;

const dispatchRound = z.object({
    id: z.string().uuid(), kind: z.enum(['initial', 'supplement', 'continue']), primary: z.boolean(),
    at: z.string(), state: z.string(), total: z.number().int().nonnegative(), instructionChars: z.number().optional(),
    preview: z.string().max(120), preference: z.boolean(), criteriaRevision: z.number().optional(),
    sections: z.array(dispatchSection).optional(),
    redactedNoteRefs: z.number().int().positive().optional(),
    origin: dispatchOrigin.optional(),
    rounds: z.array(dispatchRoundSummary).optional(),
    deliveryMode: z.string().max(40).optional(),
    deliveryReason: z.string().max(120).optional(),
    errorCode: z.string().max(120).optional(),
    requestedPermission: z.string().max(64).optional(),
    confirmedPermission: z.string().max(64).optional(),
    requestedSpeed: z.string().max(32).optional(),
    confirmedSpeed: z.string().max(32).optional(),
    fixedLaunch: z.boolean().optional(),
    model: z.string().optional(), speed: z.string().optional(),
    index: z.number().int().nonnegative(), count: z.number().int().positive(),
    previous: z.string().uuid().optional(), next: z.string().uuid().optional(),
    notes: z.array(z.object({ id: z.string().uuid(), revision: z.number().int().positive().optional(), failed: z.literal(true).optional() })),
    sessionId: z.string().regex(/^[\w-]{1,128}$/).optional(), turn: z.string().optional(),
    position: z.object({ seq: z.number().int().positive(), messageId: z.string().optional() }).optional(),
    after: z.number().int().positive().optional(),
});
export type DispatchRound = z.infer<typeof dispatchRound>;
const dispatchReply = workBinding.extend({ action: z.literal('work-dispatch'), sendId: z.string().uuid().optional(),
    offset: z.number().optional(), round: z.unknown() });

async function dispatchRead(session: string, binding: DotWorkReportRequest, requestId: string, sendId?: string, offset?: number) {
    const data = dispatchReply.parse(await requestWorkspaceRead(session,
        { schemaVersion: 1, action: 'work-dispatch', ...binding, requestId, sendId, offset }));
    if (data.workspaceId !== binding.workspaceId || data.dotId !== binding.dotId || data.dotSessionId !== binding.dotSessionId
        || data.taskId !== binding.taskId || data.requestId !== requestId || data.sendId !== sendId || data.offset !== offset)
        throw new Error('dots_dispatch_unconfirmed');
    return data.round;
}
export async function readDispatch(session: string, binding: DotWorkReportRequest, requestId: string, sendId?: string) {
    const round = dispatchRound.nullable().parse(await dispatchRead(session, binding, requestId, sendId));
    if (sendId && round?.id !== sendId) throw new Error('dots_dispatch_unconfirmed');
    return round;
}
export async function readDispatchPage(session: string, binding: DotWorkReportRequest, requestId: string, round: DispatchRound, offset: number) {
    const page = z.object({ id: z.literal(round.id), offset: z.literal(offset), total: z.literal(round.total),
        text: z.string().min(1).max(16000) }).parse(await dispatchRead(session, binding, requestId, round.id, offset));
    if (offset + page.text.length > page.total) throw new Error('dots_dispatch_unconfirmed');
    return page.text;
}
