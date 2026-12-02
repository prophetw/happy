import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const workspaceDiscardTaskSchema = z.strictObject({ requestID:id, sessionID:id, queueID:digest, state:z.enum(['completed','cancelled']).optional(), grantID:id.optional() });
export type WorkspaceDiscardTask = z.infer<typeof workspaceDiscardTaskSchema>;
export const workspaceDiscardCreateSchema = z.strictObject({ createRequestID:id, sessionID:id.optional(), grantID:id.optional(), state:z.enum(['completed','cancelled','failed']).optional() });
export type WorkspaceDiscardCreate = z.infer<typeof workspaceDiscardCreateSchema>;
export const workspaceReleaseKindSchema = z.enum(['merged','branch-retained','no-change','discarded','absent']);
export type WorkspaceReleaseKind = z.infer<typeof workspaceReleaseKindSchema>;
export const workspaceCloseoutChoice = z.enum(['keep', 'reclaim', 'deliver']);
export const workspaceCreationScopeSchema = z.strictObject({
    machineID: id, projectID: id, grantID: id, createRequestID: id,
});
export const workspaceAdmissionSchema = workspaceCreationScopeSchema.extend({
    ownerID: id, root: z.string().startsWith('/').max(4096), workspaceID: digest, policy: digest,
    choice: z.enum(['reclaim', 'deliver']),
});
export type WorkspaceCreationScope = z.infer<typeof workspaceCreationScopeSchema>;
export type WorkspaceAdmission = z.infer<typeof workspaceAdmissionSchema>;
export const workspaceAdmissionRequestSchema = workspaceCreationScopeSchema.extend({
    projectPolicy:z.strictObject({root:z.string().startsWith('/').max(4096),remote:id,mainBranch:z.string().min(1).max(180),remoteURL:z.string().min(1).max(4096)}).optional(),
    action: z.enum(['check', 'register']), choice: z.enum(['reclaim','deliver']),
});
const commit = z.string().regex(/^[a-f0-9]{40,64}$/);
export const workspacePlanSchema = z.object({ version: z.literal(1), id: digest, policy: digest, workspaceID: digest,
    purpose: z.literal('discard').optional(), task: workspaceDiscardTaskSchema.optional(), create: workspaceDiscardCreateSchema.optional(),
    discardTarget: z.strictObject({ directory:z.string().max(4096), temporaryDirectory:z.string().max(4096) }).optional(),
    discardImpact: z.strictObject({ dirty:z.boolean().optional(), unmerged:z.boolean().optional(), absent:z.boolean().optional(),
        branchPreserved:z.boolean().optional(), leftoverBranch:z.string().max(256).optional() }).optional(),
    canScheduleDiscard: z.boolean().optional(),
    revision: z.number().int().nonnegative(), workspaceState: z.enum(['active','retiring','retired']),
    outcome: z.enum(['unknown','pending_commit','pending_integration','no_change_unreviewed','resolved']),
    checkedAt: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative(), eligible: z.boolean(),
    reasons: z.array(z.string().max(128)).max(64), binding: digest, git: digest, tasks: digest,
    head: commit.optional(), branch: z.string().max(256).optional(), checkout: digest.optional(),
    mainCommit: commit.optional(), remoteCommit: commit.optional(),
}).strict().refine(p => p.expiresAt === p.checkedAt + 60000, 'Invalid plan lifetime');

export const workspaceOperationSchema = z.object({ id, fingerprint: digest,
    state: z.enum(['adopted','resolved','applying','removed','failed']), revision: z.number().int().nonnegative(),
    planID: digest.optional(), head: commit.optional(), branch: z.string().optional(), checkout: digest.optional(),
    retainedRef: z.string().optional(), reason: z.string().optional(), removal: z.enum(['git-confirmed','absence-after-intent','absence-confirmed']).optional(),
}).strict();
export const workspaceDispositionSchema = z.object({ kind: z.enum(['integrated','archived','discarded','no-change']), head: commit,
    policy: digest, mainCommit: commit, remoteCommit: commit.optional(), retainedRef: z.string(),
    proof: z.enum(['ancestor','patch-equivalent','exact-content','pull-request','retained-ref']), source: z.string(), recordedAt: z.number(), taskDigest: digest,
    sourceTaskID: digest, sourceRequestID: id,
}).strict();
export const workspaceCardTargetSchema = workspaceCreationScopeSchema.extend({
    task: workspaceDiscardTaskSchema, directory: z.string().startsWith('/').max(4096), baseCommit: commit,
});
export const workspaceCardActionSchema = workspaceCardTargetSchema.extend({
    action:z.enum(['adopt-workspace','retain-workspace','retry-closeout','sync-local-main']), operationID:id,
});
export type WorkspaceCardAction = z.infer<typeof workspaceCardActionSchema>;
export const workspaceCardReceiptSchema = z.strictObject({workspaceID:digest,operationID:id,action:workspaceCardActionSchema.shape.action});
export const workspaceLocalMainSchema = z.strictObject({
    state:z.enum(['current','fast-forwarded','pending']), relation:z.enum(['equal','behind','ahead','diverged','unknown']),
    directory:z.string().startsWith('/').max(4096).optional(), checkoutHead:commit.optional(), localCommit:commit.optional(), remoteCommit:commit.optional(),
    localOnly:z.number().int().nonnegative().optional(), remoteOnly:z.number().int().nonnegative().optional(), previousLocal:commit.optional(),
    remoteProof:z.enum(['ancestor','exact-content','pull-request','unconfirmed']).optional(),
    reasons:z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).max(24), observedAt:z.number().int().nonnegative(),
}).refine(x=>x.state==='pending' || x.relation==='equal' && !!x.directory && !!x.localCommit && x.localCommit===x.checkoutHead
    && x.localCommit===x.remoteCommit && x.localOnly===0 && x.remoteOnly===0 && !!x.remoteProof && x.remoteProof!=='unconfirmed','Local main readback required');
export type WorkspaceLocalMain = z.infer<typeof workspaceLocalMainSchema>;
export const workspaceDeliveryReceiptSchema = z.object({
    operationID:id, head:commit, phase:z.enum(['authorized','testing','tested','push-intent','pushed','pr-intent','pr-open','merge-intent','merged','released']),
    updatedAt:z.number(), remote:id.optional(), targetRef:z.string().optional(), branch:z.string().optional(),
    integrationCommit:commit.optional(), testedOn:commit.optional(), testExitCode:z.number().int().optional(),
    pullRequest:z.number().int().positive().optional(), pullRequestMerge:commit.optional(),
    localMain:workspaceLocalMainSchema.optional(),
    pushedAt:z.number().optional(), mergedAt:z.number().optional(), mergedTarget:commit.optional(),
    blocker:z.string().max(2048).optional(),
}).strict();
export type WorkspaceDeliveryReceipt = z.infer<typeof workspaceDeliveryReceiptSchema>;
export const workspaceDeliverySchema = z.object({
    directory: z.enum(['present','missing','unknown']),
    registration: z.enum(['registered','missing','unknown']),
    ownership: z.enum(['managed','legacy','mapping-missing','unclaimed']),
    state: z.enum(['unknown','pending-merge','pushed','merged','committed-local','released','unclaimed']),
    dirty: z.boolean().optional(), untracked: z.boolean().optional(),
    targetRef: z.string(), remote: id.optional(),
    head: commit.optional(), remoteHead: commit.optional(), pushedHead: commit.optional(),
    proof: z.enum(['ancestor','exact-content','pull-request']).optional(), observedAt: z.number(),
    test: z.object({ commit, status: z.string() }).optional(),
    canStart: z.boolean().optional(), receipt: workspaceDeliveryReceiptSchema.optional(),
    next: z.enum(['inspect','restore','claim','preserve','test','integrate','finalize','none']),
}).strict();
export const workspaceReclaimProgressSchema = z.strictObject({
    operationID: id, state: z.enum(['waiting','closing','archiving','attention','released']),
    permanent: z.literal(true).optional(),
    branchRetained: z.literal(true).optional(),
    retainedBranch: z.string().max(256).optional(),
    releaseKind: workspaceReleaseKindSchema.optional(),
    source: z.strictObject({ repository: z.string().max(4096), commit, ref: z.string().max(256) }).optional(),
    reason: z.string().max(128).optional(), recoveryLocation:z.string().max(4096).optional(), updatedAt: z.number().nonnegative(),
    archive: z.object({ directory:z.string().max(4096), checkout:z.string().max(4096),
        temporary:z.string().max(4096).optional(), commit:commit, indexRef:z.string().max(256),
        integrated:z.boolean() }).strict().optional(),
});
export const workspaceRequestReclaimSchema = z.strictObject({machineID:id,projectID:id,workspaceID:digest});
export type WorkspaceReclaimProgress = z.infer<typeof workspaceReclaimProgressSchema>;
const workspaceReclaimGuidanceSchema = z.strictObject({
    checkedAt: z.number().int().nonnegative(),
    reasons: z.array(z.string().max(128)).max(32),
    temporary: z.strictObject({
        directory: z.string().max(4096),
        count: z.number().int().nonnegative().max(1000),
        bounded: z.boolean(),
        names: z.array(z.string().max(160)).max(8).optional(),
    }).optional(),
});
export type WorkspaceReclaimGuidance = z.infer<typeof workspaceReclaimGuidanceSchema>;
export const workspaceItemSchema = z.object({ id: digest, projectID: id, directory: z.string(), branch: z.string().optional(),
    baseCommit: commit.optional(), revision: z.number().int().nonnegative(), state: z.string(), managed: z.boolean(), canFinalizeIntegrated: z.boolean().optional(),
    reasons: z.array(z.string()), taskCount: z.number().int().nonnegative(), tasks: z.array(z.object({ id: digest, requestID: id.optional(), sessionID: id, state: z.string(), resultCommit: commit.optional() })).max(20),
    disposition: workspaceDispositionSchema.optional(), lastVerification: z.number().optional(), lastOperation: workspaceOperationSchema.optional(),
    plan: workspacePlanSchema.optional(), delivery: workspaceDeliverySchema.optional(), reclaimGuidance: workspaceReclaimGuidanceSchema.optional(),
    permanentReclaim: z.literal(true).optional(), canRequestReclaim:z.boolean().optional(), reclaimRequest:workspaceReclaimProgressSchema.optional(),
    releaseKind: workspaceReleaseKindSchema.optional(), retainedBranch: z.string().max(256).optional(),
    scheduledDiscard: z.strictObject({ operationID: id, requestedAt: z.number().int().nonnegative(), reason: z.string().max(128).optional() }).optional(),
}).strict();
export const workspaceResultSchema = z.object({ workspaceID: digest, revision: z.number(), workspaceState: z.enum(['active','retiring','retired']),
    disposition: workspaceDispositionSchema.optional(), operation: workspaceOperationSchema.optional(), operations: z.array(workspaceOperationSchema).max(16).optional(),
    rebuild: z.object({ command: z.literal('git'), args: z.array(z.string()).max(20) }).optional(),
}).strict();
export const workspaceDetailSchema = z.object({ item: workspaceItemSchema, plan: workspacePlanSchema,
    inspectedHead: commit.optional(), adoptionVerified: z.boolean(), result: workspaceResultSchema,
}).strict();
export const workspaceCatalogSchema = z.object({ ownerID: id, machineID: id, machineName: z.string(), automaticGC: z.literal(false), ownerDiscard: z.literal(true).optional(), taskDiscard: z.literal(true).optional(),
    projects: z.array(z.object({ id, name: z.string(), allowApply: z.boolean(), allowArchive: z.boolean(), allowDiscard: z.boolean() })).max(50),
}).strict();
export const workspaceListSchema = z.object({ total: z.number(), returned: z.number(), items: z.array(workspaceItemSchema).max(5), next: digest.nullable() }).strict();
const scope = { machineID: id, projectID: id };
export const workspaceReadSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('inventory'), ...scope, after: digest.optional(), limit: z.number().int().min(1).max(5).default(5) }).strict(),
    z.object({ action: z.literal('delivery-inventory'), ...scope, after: digest.optional(), limit: z.number().int().min(1).max(5).default(5),
        view: z.enum(['pending','released','missing']).default('pending'), separateMissing:z.literal(true).optional(), requestID:id.optional(), guidance:z.boolean().optional(), reclaim:z.literal(true).optional() }).strict(),
    z.object({ action: z.literal('detail'), ...scope, workspaceID: digest, guidance:z.boolean().optional(), reclaim:z.literal(true).optional() }).strict(),
    z.object({ action: z.literal('result'), ...scope, workspaceID: digest, operationID: id.optional(), task: workspaceDiscardTaskSchema.optional(), create: workspaceDiscardCreateSchema.optional() }).strict(),
]);
export const workspaceDiscardRequestSchema = z.object({ action: z.literal('discard'), ...scope, workspaceID: digest, operationID: id, ticket: id, confirmedPlanID: digest }).strict();
export const workspaceScheduleDiscardRequestSchema = z.object({ action: z.literal('schedule-discard'), ...scope, workspaceID: digest, operationID: id, task: workspaceDiscardTaskSchema.optional(), create: workspaceDiscardCreateSchema.optional() }).strict();
export const workspaceWriteSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('plan'), ...scope, workspaceID: digest }).strict(),
    z.object({ action: z.literal('discard-plan'), ...scope, workspaceID: digest }).strict(),
    z.object({ action: z.literal('task-discard-plan'), ...scope, task: workspaceDiscardTaskSchema }).strict(),
    z.object({ action: z.literal('create-discard-plan'), ...scope, create: workspaceDiscardCreateSchema }).strict(),
    z.object({ action: z.literal('adopt'), ...scope, workspaceID: digest, operationID: id, revision: z.number().int().nonnegative(), head: commit }).strict(),
    z.object({ action: z.literal('resolve'), ...scope, workspaceID: digest, operationID: id, revision: z.number().int().nonnegative(), head: commit,
        kind: z.enum(['integrated','no-change','archived']) }).strict(),
    z.object({ action: z.literal('finalize-integrated'), ...scope, workspaceID: digest, operationID: id, head: commit, evidence: z.string().trim().min(1).max(16000) }).strict(),
    z.object({ action: z.literal('apply'), ...scope, workspaceID: digest, operationID: id, ticket: id, confirmedPlanID: digest }).strict(),
    workspaceDiscardRequestSchema,
    workspaceScheduleDiscardRequestSchema,
]);
export const workspaceDeliveryRequestSchema = z.discriminatedUnion('action', [
    z.object({action:z.literal('start-delivery'),...scope,workspaceID:digest,operationID:id,
        head:commit, requestID:id, evidence:z.string().trim().max(16000).optional()}).strict(),
    z.object({action:z.literal('resume-delivery'),...scope,workspaceID:digest,operationID:id}).strict(),
]);
export const WORKSPACE_KEEP_CREATE_RPC = 'workspace-keep-create-v1';
export const workspaceKeepReceiptSchema = workspaceCreationScopeSchema.extend({ workspaceID:digest, held:z.literal(true) });
export const WORKSPACE_OWNER_MACHINE_RPC = 'workspace-owner-v1';
export const workspaceReclaimScopeSchema = z.strictObject({ machineID: id, projectID: id, grantID: id });
export type WorkspaceReclaimScope = z.infer<typeof workspaceReclaimScopeSchema>;
export const workspaceReclaimPolicySchema = workspaceReclaimScopeSchema.extend({ policy: z.enum(['automatic', 'manual']) });
export const workspaceOwnerRpcRequestSchema = z.discriminatedUnion('route', [
    z.strictObject({ route: z.literal('reclaim-policy'), body: workspaceReclaimScopeSchema }),
    z.strictObject({ route: z.literal('closeout'), body: workspaceCardActionSchema }),
    z.strictObject({ route: z.literal('admission'), body: workspaceAdmissionRequestSchema }),
    z.strictObject({ route: z.literal('catalog'), body: z.strictObject({ ownerDiscard: z.literal(true).optional() }) }),
    z.strictObject({ route: z.literal('read'), body: workspaceReadSchema }),
    z.strictObject({ route: z.literal('write'), body: workspaceWriteSchema }),
    z.strictObject({ route: z.literal('delivery'), body: workspaceDeliveryRequestSchema }),
    z.strictObject({ route: z.literal('reclaim'), body: workspaceRequestReclaimSchema }),
]);
export type WorkspaceOwnerRpcRequest = z.infer<typeof workspaceOwnerRpcRequestSchema>;
export type WorkspaceDeliveryRequest = z.infer<typeof workspaceDeliveryRequestSchema>;
export const workspaceTicketSchema = z.object({ ticket: id, plan: workspacePlanSchema }).strict();
export const workspaceMutationResultSchema = z.object({ operationID: id, status: z.enum(['pending','unknown','settled']),
    receipt: workspaceOperationSchema.optional(), error: z.string().optional() }).strict()
    .refine(v=>!v.receipt||v.receipt.id===v.operationID,'Receipt identity mismatch')
    .refine(v=>v.status!=='settled'||v.receipt?.state!=='applying'&&(!!v.receipt||!!v.error),'Unconfirmed settled operation');
export type WorkspaceRead = z.input<typeof workspaceReadSchema>;
export type WorkspaceWrite = z.infer<typeof workspaceWriteSchema>;
export type WorkspacePlanRequest = Extract<WorkspaceWrite,{action:'plan'|'discard-plan'|'task-discard-plan'|'create-discard-plan'}>;
export type WorkspaceMutation = Exclude<WorkspaceWrite,WorkspacePlanRequest>;
export type WorkspaceItem = z.infer<typeof workspaceItemSchema>;
export type WorkspaceDetail = z.infer<typeof workspaceDetailSchema>;
export type WorkspaceCatalog = z.infer<typeof workspaceCatalogSchema>;
export type WorkspaceList = z.infer<typeof workspaceListSchema>;
export type WorkspaceTicket = z.infer<typeof workspaceTicketSchema>;
export type WorkspaceMutationResult = z.infer<typeof workspaceMutationResultSchema>;
export type WorkspaceDelivery = z.infer<typeof workspaceDeliverySchema>;
