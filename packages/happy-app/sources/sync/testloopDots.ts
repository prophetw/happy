import { clipSource } from './dotClip';
import { z } from 'zod';
import { dispatchGuidance, dispatchRefusals } from '../utils/dotDispatchTool';
import { dispatchModelOptionSchema, codeBuddyModelEfforts, resolveUniqueModelKey, workspaceCreationScopeSchema, workspaceCardTargetSchema, workspaceCloseoutChoice, workspaceDeliveryReceiptSchema, workspaceReleaseKindSchema } from '@slopus/happy-wire';

export const TESTLOOP_DOTS_PREFIX = 'TESTLOOP_DOTS_V1\n';
const uuid = z.string().uuid();
const sessionId = z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/);

export const TestloopDotsMetadataSchema = z.discriminatedUnion('kind', [
    z.object({ schemaVersion: z.literal(1), kind: z.literal('workspace'), workspaceId: uuid }).passthrough(),
    z.object({ schemaVersion: z.literal(1), kind: z.literal('dot'), workspaceId: uuid,
        workspaceSessionId: sessionId, dotId: uuid, instruction: z.string().max(2000).optional() }).passthrough(),
]);
export type TestloopDotsMetadata = z.infer<typeof TestloopDotsMetadataSchema>;

export function readTestloopDotsMetadata(metadata: unknown): TestloopDotsMetadata | null {
    if (!metadata || typeof metadata !== 'object' || !('testloopDots' in metadata)) return null;
    const parsed = TestloopDotsMetadataSchema.safeParse(metadata.testloopDots);
    return parsed.success ? parsed.data : null;
}

const launchID = z.string().regex(/^[A-Za-z0-9_.:\[\]-]{1,128}$/);
const launchModel = z.string().regex(/^[A-Za-z0-9_.:\[\]() -]{1,256}$/);
export const dotDispatchDefaults = z.object({ agent: launchID, model: launchModel.optional(), speed: z.enum(['standard', 'fast']).optional(), effort: launchID.optional(),
    permissionMode: launchID.optional() }).strict();
const dispatchTargetID = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const dotDispatchTarget = z.object({ connectionID: dispatchTargetID, machineID: dispatchTargetID }).strict();
export type DotDispatchTarget = z.infer<typeof dotDispatchTarget>;
const uniqueStrings = (rows: readonly string[]) => new Set(rows).size === rows.length;
const machineDefault = z.object({ machineID: dispatchTargetID, defaults: dotDispatchDefaults.nullable() }).strict();
const uniqueMachines = (rows: { machineID: string }[]) => new Set(rows.map(row => row.machineID)).size === rows.length;
const dispatchChange = machineDefault.extend({ connectionID: dispatchTargetID });
export type DotDispatchChange = z.infer<typeof dispatchChange>;
export type DotMachineDispatchChange = z.infer<typeof machineDefault>;
export type DotDispatchValue = DotDispatchChange['defaults'];
export const dotMachineAgents = z.object({
    machineID: dispatchTargetID,
    permissionModes: z.record(launchID, z.array(launchID).max(32).refine(uniqueStrings)).optional(),
    agents: z.array(launchID).max(32).refine(uniqueStrings),
}).strict();
export type DotMachineAgents = z.infer<typeof dotMachineAgents>;
export const dotAllowedAgentsChange = z.object({
    machineID: dispatchTargetID,
    permissionModes: z.record(launchID, z.array(launchID).max(32).refine(uniqueStrings)).optional(),
    agents: z.array(launchID).max(32).refine(uniqueStrings).nullable(),
}).strict();
export type DotAllowedAgentsChange = z.infer<typeof dotAllowedAgentsChange>;
export const dotShortcutInput = z.object({
    machineID: dispatchTargetID,
    directory: z.string().trim().min(2).max(4096),
    alias: z.string().trim().max(48).optional(),
}).strict();
export type DotShortcutInput = z.infer<typeof dotShortcutInput>;
export const dotDispatchCatalog = z.object({
    defaultAgent: launchID.or(z.literal('')), fixedAgent: z.literal(true).optional(),
    agents: z.array(z.object({
        agent: launchID, models: z.array(launchModel).max(256), efforts: z.array(launchID).max(32),
        defaultModel: launchModel, defaultEffort: launchID.or(z.literal('')),
        permissionModes: z.array(launchID).max(16).optional(),
        defaultPermissionMode: launchID.optional(),
        modelOptions: z.array(dispatchModelOptionSchema).max(257).optional(),
    })).max(8),
    codebuddy: z.object({
        currentModel: launchModel.optional(),
        models: z.array(z.object({ model: launchModel, effortOptions: z.array(launchID).max(32).optional() })).max(256),
    }).optional(),
});

type DispatchCatalog = z.infer<typeof dotDispatchCatalog>;
type DispatchAgentCatalog = DispatchCatalog['agents'][number];

export function resolveDispatchCatalogModel(agent: DispatchAgentCatalog | undefined, model?: string) {
    if (!agent || !model) return { status: 'unavailable' as const };
    const entries = [...new Set([...agent.models, agent.defaultModel])].map(id => {
        const opt = agent.modelOptions?.find(item => item.model === id);
        return { model: id, ...(opt?.label ? { label: opt.label } : {}), ...(opt?.aliases ? { aliases: opt.aliases } : {}) };
    });
    return resolveUniqueModelKey(model, entries, { matchSlugAlnum: agent.agent === 'agy' });
}

export function dispatchModelLabel(agent: DispatchAgentCatalog | undefined, model: string | undefined): string {
    if (!model) return '';
    if (!agent) return model;
    const resolved = resolveDispatchCatalogModel(agent, model);
    const canonical = resolved.status === 'matched' ? resolved.model : model;
    const opt = agent.modelOptions?.find(item => item.model === canonical);
    return opt?.label ?? model;
}

export function dispatchSupportsFast(agent: DispatchAgentCatalog | undefined, model?: string) {
    if (agent?.agent !== 'codex') return false;
    const resolved = resolveDispatchCatalogModel(agent, model ?? agent.defaultModel);
    return resolved.status === 'matched' && !!agent.modelOptions?.some(row => row.model === resolved.model && row.supportsFast);
}

export function dispatchModelEfforts(catalog: DispatchCatalog | null | undefined, agent: DispatchAgentCatalog | undefined, model?: string) {
    if (!agent) return { values: [], defaultEffort: undefined, known: false };
    const targetModel = model ?? agent.defaultModel;
    const resolved = resolveDispatchCatalogModel(agent, targetModel);
    const lookup = resolved.status === 'matched' ? resolved.model : targetModel;
    const row = agent.modelOptions?.find(item => item.model === lookup);
    if (row) return { values: row.efforts ?? [], defaultEffort: row.defaultEffort, known: row.efforts !== undefined };
    if (agent.agent !== 'codebuddy') return { values: agent.efforts, defaultEffort: agent.defaultEffort, known: true };
    const values = codeBuddyModelEfforts(catalog?.codebuddy, lookup);
    return { values: values ?? [], defaultEffort: undefined, known: values !== undefined };
}

const selectionFields = z.object({ agent: launchID.optional(), model: launchModel.optional(), effort: launchID.optional() });
const fieldSource = z.enum(['single', 'pending', 'dot', 'machine', 'account', 'auto', 'fixed', 'worker', 'catalog', 'unknown']);
const dispatchSelection = z.object({
    suggestion: selectionFields, host: selectionFields, worker: selectionFields.optional(), mismatched: z.boolean().optional(),
    sources: z.object({ agent: fieldSource, model: fieldSource, effort: fieldSource }),
    filtered: z.enum(['fixed', 'agent']).optional(),
    incompatibleEffort: fieldSource.optional(),
    savedAgentScope: z.enum(['machine', 'account']).optional(),
});
const dispatchOptions = dotDispatchDefaults.partial().extend({ confirmed: z.boolean() });
const dotAgentSchema = z.enum(['codex', 'claude', 'agy']);
export type DotConversationAgent = z.infer<typeof dotAgentSchema>;
const modelSettings = z.object({ agent: dotAgentSchema.default('codex'), model: z.string().min(1), speed: z.enum(['standard', 'fast']).optional(), effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) }).strict();
export const dotCloneModuleSchema = z.enum(['instructions', 'dispatch', 'mcpAndProjects', 'memory', 'todos']);
export type DotCloneModule = z.infer<typeof dotCloneModuleSchema>;
export const dotCloneModulesSchema = z.object({
    instructions: z.boolean().optional(),
    dispatch: z.boolean().optional(),
    mcpAndProjects: z.boolean().optional(),
    memory: z.boolean().optional(),
    todos: z.boolean().optional(),
}).strict();
export type DotCloneModules = z.infer<typeof dotCloneModulesSchema>;
export const dotCloneWarningSchema = z.object({
    module: dotCloneModuleSchema,
    code: z.string().min(1).max(120),
    message: z.string().min(1).max(300).optional(),
}).strict();
export type DotCloneWarning = z.infer<typeof dotCloneWarningSchema>;
export const dotCloneResultSchema = z.object({
    sourceDotId: uuid,
    clonedDotId: uuid,
    copiedModules: z.array(dotCloneModuleSchema).max(8),
    skippedModules: z.array(dotCloneModuleSchema).max(8).optional(),
    warnings: z.array(dotCloneWarningSchema).max(16).optional(),
}).strict();
export type DotCloneResult = z.infer<typeof dotCloneResultSchema>;
const modelOptionSchema = z.object({ serviceTiers: z.array(z.string()).optional(), code: z.string(), value: z.string(), description: z.string().nullable().optional(), thinkingLevels: z.array(z.string()), defaultThinkingLevel: z.string(), isDefault: z.boolean().optional(), resolvedCode: z.string().min(1).max(256).optional() });
export const dotWorkspaceInstruction = z.string().trim().min(1).max(2000);
export const dotWorkspaceWorkerInstruction = z.string().max(2000);
export const dotProjectRevision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
function isCanonicalProjectDirectory(value: string): boolean {
    if (value.length < 2 || value.length > 4096) return false;
    if (value.startsWith('/')) return !/[\\\x00-\x1f\x7f]/.test(value) && !value.includes('/../') && !value.endsWith('/..') && (value.length === 1 || !value.endsWith('/'));
    if (value.length < 4 || !/^[A-Za-z]:\\/.test(value) || /[\/\x00-\x1f\x7f]/.test(value) || value.includes('\\\\') || value.endsWith('\\')) return false;
    return value.slice(3).split('\\').every(seg => seg.length > 0 && seg !== '.' && seg !== '..');
}
export const dotMachineProject = z.object({
    machineID: dispatchTargetID,
    projectID: dispatchTargetID,
    directory: z.string().min(2).max(4096).refine(isCanonicalProjectDirectory, 'Canonical directory path required').optional(),
    alias: z.string().trim().max(48).optional(),
    legacyBinding: dotProjectRevision.optional(),
}).strict();
export const dotProjectSummary = dotMachineProject.extend({ sourceLabel: z.string().max(200).optional() });
export type DotMachineProject = z.infer<typeof dotProjectSummary>;
export const dotProjectKey = (project: DotMachineProject) => JSON.stringify([project.machineID, project.projectID, project.legacyBinding ?? null]);
export function formatDotProjectSummary(project: DotMachineProject, machineLabel: string) {
    const name = project.directory?.split('/').filter(Boolean).at(-1) ?? project.projectID;
    return [name, machineLabel, project.sourceLabel].filter(Boolean).join(' · ');
}
const projectErrors: Record<string, string> = {
    dot_edit_version_conflict: '其他设备已更新这个 Dot。请刷新并重新打开编辑，核对后再保存。',
    dot_project_catalog_unavailable: '暂时无法读取机器和项目。请确认项目执行器在线，然后刷新项目。',
    dot_project_catalog_invalid: '控制服务返回的机器或项目路径格式异常。请升级宿主或核对 Control 服务后重试。',
    dot_project_scope_denied: '当前账号没有该项目的管理权限，或目录超出机器允许的范围。请重新选择。',
    dot_project_selection_changed: '项目绑定或授权范围已变化。请刷新项目并核对最新选择。',
    dot_project_binding_pending: '项目绑定尚待确认。请核对原请求回执，再刷新查看实际绑定。',
    dot_project_dispatch_source_removed: '本次项目变更会移除所选的选项来源。请先保存项目，再刷新派活选项。',
    dot_project_limit: '每个 Dot 最多绑定 16 个项目。请先取消其他项目。',
    dot_project_legacy_migration_required: '原项目绑定暂不可用。请刷新项目，核对机器及目录后再保存。',
    dot_project_setup_required: '此机器尚未启用项目授权。请检查该机器的项目执行器配置，再刷新项目。',
    dot_shortcut_invalid_path: '快捷目录必须是有效的绝对路径（不能含相对跳转或控制字符）。',
    DOT_MACHINE_NOT_ALLOWED: '该机器未在此 Dot 启用，无法设为默认机器或派活。',
    DOT_PERMISSION_NOT_ALLOWED: '此 Dot 未授权该权限，请在「执行机器与权限」检查权限范围。',
    DOT_AGENT_NOT_ALLOWED: '该执行器未获授权，请在「执行机器与权限」核对范围。',
    DOT_EXECUTOR_NOT_ISOLATED: '该机器当前启用了目录限制或保留了目录撤销，但执行器无法隔离目录，已被拦截。',
    DOT_DIRECTORY_DENIED: '该目录不在此 Dot 在该机器的允许范围内，或已被撤销访问。',
    WORKER_UNAVAILABLE: '目标机器离线或未响应，暂时无法核对默认派活设置。',
    hosted_task_override_mismatch: '单次指定的机器、目录或模型与实际派活参数不一致。',
    hosted_task_dot_default_unavailable: '本 Dot 保存的默认 Agent、模型、推理强度或权限当前不可用或无法唯一映射，请更新默认派活设置或恢复机器默认设置。',
    hosted_task_dispatch_permission_unavailable: '所选默认权限当前不在该机器与 Agent 的生效授权范围内（可能不支持或已撤销），请重新选择或恢复机器默认设置。',
    dot_clone_source_not_found: '未找到要复制的源 Dot，可能已被删除，请刷新列表后重试。',
    dot_clone_unsupported: '当前宿主版本尚未支持复制 Dot，请升级宿主后重试。',
    dot_clone_control_unavailable: '无法连接 Control 服务复制项目目录授权，请检查控制服务状态后重试。',
    dot_access_clone_fallback_restricted: '部分机器目录访问限制未能自动复制，已降级为受限状态；请在新 Dot 中重新核对机器目录授权。',
};
export const dotProjectError = (code: string) => Object.hasOwn(projectErrors, code) ? projectErrors[code] : undefined;
const dotCloneModuleLabels: Record<DotCloneModule, string> = {
    instructions: '职责与执行要求',
    dispatch: '派活策略',
    mcpAndProjects: 'MCP 与项目授权',
    memory: 'Dot 级长期记忆',
    todos: 'TODO',
};
export function formatDotCloneWarning(warning: DotCloneWarning): string {
    const mapped = dotProjectError(warning.code);
    if (mapped) return mapped;
    if (warning.message) return `${dotCloneModuleLabels[warning.module]}：${warning.message}`;
    return `${dotCloneModuleLabels[warning.module]}未能完整复制（${warning.code}）。`;
}

const dotProjectSelection = z.object({
    revision: dotProjectRevision,
    projects: z.array(dotMachineProject).max(64)
        .refine(projects => projects.filter(project => !project.legacyBinding).length <= 16)
        .refine(projects => new Set(projects.map(dotProjectKey)).size === projects.length),
}).strict();
export type DotProjectSelection = z.infer<typeof dotProjectSelection>;
export const TestloopDotsRequestSchema = z.discriminatedUnion('action', [
    z.object({ schemaVersion: z.literal(1), requestId: uuid, action: z.literal('list') }).strict(),
    z.object({ schemaVersion: z.literal(1), requestId: uuid, action: z.literal('create'),
        name: z.string().trim().min(1).max(80), instruction: dotWorkspaceInstruction,
        workerInstruction: dotWorkspaceWorkerInstruction.optional(), settings: modelSettings.optional(),
        projectSelection: z.union([dotProjectSelection, z.object({ projects: z.tuple([]) }).strict()]).optional() }).strict(),
    z.object({ schemaVersion: z.literal(1), requestId: uuid, action: z.literal('clone'),
        sourceDotId: uuid, name: z.string().trim().min(1).max(80), settings: modelSettings,
        copyModules: dotCloneModulesSchema.optional() }).strict(),
    z.object({ schemaVersion: z.literal(1), requestId: uuid, action: z.literal('update'), dotId: uuid,
        name: z.string().trim().min(1).max(80).optional(), instruction: dotWorkspaceInstruction.optional(),
        workerInstruction: dotWorkspaceWorkerInstruction.nullable().optional(), settings: modelSettings.optional(),
        expectedEditVersion: dotProjectRevision.optional(),
        dotSessionId: sessionId.optional(), expectedInstruction: z.string().max(2000).optional(),
        expectedWorkerInstruction: z.string().max(2000).optional(),
        dispatchDefaults: dotDispatchDefaults.nullable().optional(), dispatchTarget: dotDispatchTarget.optional(),
        dispatchChanges: z.array(dispatchChange).min(1).max(32).refine(uniqueMachines).optional(),
        defaultMachineID: dispatchTargetID.nullable().optional(),
        allowedMachines: z.array(dispatchTargetID).max(64).refine(uniqueStrings).nullable().optional(),
        allowedAgentsChanges: z.array(dotAllowedAgentsChange).min(1).max(32).refine(uniqueMachines).optional(),
        dispatchModelPolicy: z.object({ automatic: z.boolean(), fixed: machineDefault.extend({
            defaults: dotDispatchDefaults.pick({ agent: true, model: true, effort: true }).strict().nullable(),
        }).optional() }).strict().optional(),
        machineDispatchChanges: z.array(machineDefault).min(1).max(32).refine(uniqueMachines).optional(),
        shortcuts: z.array(dotShortcutInput).max(16).optional(),
        projectSelection: dotProjectSelection.optional() }).strict()
        .refine(value => {
            if (value.dispatchModelPolicy && !value.dispatchModelPolicy.fixed && (value.machineDispatchChanges || value.allowedAgentsChanges)) {
                return !!value.expectedEditVersion && !!value.dotSessionId && Object.keys(value).every(key =>
                ['schemaVersion', 'requestId', 'action', 'dotId', 'dotSessionId', 'expectedEditVersion', 'dispatchModelPolicy',
                    'machineDispatchChanges', 'allowedAgentsChanges', 'shortcuts', 'defaultMachineID', 'allowedMachines'].includes(key));
            }
            if (value.dispatchModelPolicy) return !!value.expectedEditVersion && !!value.dotSessionId && Object.keys(value).every(key =>
                ['schemaVersion', 'requestId', 'action', 'dotId', 'dotSessionId', 'expectedEditVersion', 'dispatchModelPolicy'].includes(key));
            if (value.dispatchChanges && (value.dispatchDefaults !== undefined || value.dispatchTarget || value.projectSelection || value.machineDispatchChanges)) return false;
            if (value.machineDispatchChanges && (value.dispatchDefaults !== undefined || value.dispatchTarget)) return false;
            const hasUnifiedMachineConfig = value.defaultMachineID !== undefined || value.allowedMachines !== undefined
                || value.allowedAgentsChanges !== undefined || value.machineDispatchChanges !== undefined || value.shortcuts !== undefined;
            if (value.expectedEditVersion) return !!value.dotSessionId && value.expectedInstruction === undefined
                && value.expectedWorkerInstruction === undefined && (!value.dispatchTarget || value.dispatchDefaults !== undefined)
                && [value.name, value.instruction, value.workerInstruction, value.settings, value.dispatchChanges,
                    value.dispatchDefaults, value.projectSelection, value.defaultMachineID, value.allowedMachines,
                    value.allowedAgentsChanges, value.machineDispatchChanges, value.shortcuts].some(field => field !== undefined);
            if (hasUnifiedMachineConfig) return false;
            if (value.dispatchChanges && value.name === undefined) return false;
            if (value.name !== undefined) {
                return value.instruction !== undefined && value.dotSessionId === undefined
                    && value.expectedInstruction === undefined && value.expectedWorkerInstruction === undefined;
            }
            if (value.expectedInstruction !== undefined) {
                return !!value.dotSessionId && value.instruction !== undefined
                    && value.expectedWorkerInstruction === undefined && value.workerInstruction === undefined
                    && !value.settings && value.dispatchDefaults === undefined && value.dispatchTarget === undefined && !value.projectSelection;
            }
            if (value.expectedWorkerInstruction !== undefined) {
                return !!value.dotSessionId && typeof value.workerInstruction === 'string'
                    && value.instruction === undefined && !value.settings
                    && value.dispatchDefaults === undefined && value.dispatchTarget === undefined && !value.projectSelection;
            }
            return false;
        }),
    z.object({ schemaVersion: z.literal(1), requestId: uuid, action: z.literal('clear'), dotId: uuid }).strict(),
    z.object({ schemaVersion: z.literal(1), requestId: uuid, action: z.literal('delete'), dotId: uuid }).strict(),
    z.object({ schemaVersion: z.literal(1), requestId: uuid, action: z.literal('inspect'), dotId: uuid }).strict(),
]);
// A pending request from an older app may only be used to reconcile its receipt.
export const storedDotsRequestSchema = z.union([TestloopDotsRequestSchema,
    z.object({ schemaVersion: z.literal(1), requestId: uuid, action: z.literal('update'), dotId: uuid, dotSessionId: sessionId,
        renewProject: z.object({ machineID: dispatchTargetID, projectID: dispatchTargetID, lease: dotProjectRevision }).strict() }).strict(),
]);
export type TestloopDotsRequest = z.infer<typeof TestloopDotsRequestSchema>;
export type DotsWorkspaceCommand = Exclude<TestloopDotsRequest, { action: 'list' | 'inspect' }>;

export function isDotsWorkspaceCommand(request: TestloopDotsRequest): request is DotsWorkspaceCommand {
    return request.action !== 'list' && request.action !== 'inspect';
}

// Creation and cloning use the workspace's capacity. Updates, deletes and clears conflict on their Dot ID.
export function dotsWorkspaceCommandTarget(command: DotsWorkspaceCommand) {
    return command.action === 'create' || command.action === 'clone' ? undefined : command.dotId;
}

export function testloopDotsCommand(raw: TestloopDotsRequest): string {
    return '/dots ' + JSON.stringify(TestloopDotsRequestSchema.parse(raw));
}

const workSummary = z.object({ id: uuid, title: z.string().max(200), kind: z.string().max(60), status: z.string().max(80),
    statusLabel: z.string().min(1).max(80).optional(), dismissedAt: z.string().optional(), cancelPending: z.boolean().optional(), needsReview: z.boolean(), projectID: z.string().max(200).nullable(), goalPhase: z.string().max(80).nullable() });
const gitObjectID = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const testResult = z.object({ command: z.string().min(1).max(300), exitCode: z.number().int() });
export const workTiming = z.object({
    admittedAt: z.number().optional(), resourceAt: z.number().optional(), startedAt: z.number().optional(),
    endedAt: z.number().optional(), deliveredAt: z.number().optional(),
});
const delivery = workspaceDeliveryReceiptSchema.shape;
const executionLocation = z.object({ mode: z.string(),
    workspaceID: z.string().regex(/^[a-f0-9]{64}$/).optional(), closeoutChoice: workspaceCloseoutChoice.optional(), closeoutHeld: z.boolean().optional(),
    admissionPolicy: z.string().regex(/^[a-f0-9]{64}$/).optional(), deliveryPhase: delivery.phase.optional(), deliveryOperationID: delivery.operationID.optional(),
    deliveryRemote: delivery.remote, deliveryTarget: delivery.targetRef, localMain: delivery.localMain, mergedTarget: delivery.mergedTarget, deliveryBlocker: delivery.blocker, source: z.enum(['baseline','checkout']).optional(),
    reclaimState: z.enum(['waiting','attention','released']).optional(), reclaimReason: z.string().max(128).optional(),
    reclaimPolicy: z.enum(['automatic','manual','unknown']).optional(),
    reclaimOperationID: z.string().max(128).optional(),
    releaseKind: workspaceReleaseKindSchema.optional(),
    retainedBranch: z.string().max(256).optional(),
    workspaceState: z.enum(['active','retiring','retired']).optional(), directory: z.string().max(4096), branch: z.string().max(200).optional(), baseCommit: z.string().optional(), resultCommit: z.string().optional(), dirty: z.boolean().optional(), projectID: z.string(), port: z.number().int().optional(),
    checkoutDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(), candidateCommit: gitObjectID.optional(),
    testResult: testResult.optional(), testCleanup: z.enum(['removed', 'retained']).optional() });
const continuation = z.object({ taskId: uuid, sessionId: sessionId.nullable(),
    createRequestID: dispatchTargetID, sendRequestID: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
    status: z.string().max(80), statusLabel: z.string().min(1).max(80).optional(), queueReason: z.string().max(200).nullable(),
    execution: executionLocation.optional() });
const hostedWorkerInstructionLayer = z.object({ text: z.string().min(1).max(2000), version: z.number().int().min(0) });
const hostedWorkerInstructions = z.object({
    schemaVersion: z.literal(1),
    account: hostedWorkerInstructionLayer.optional(),
    dot: hostedWorkerInstructionLayer.optional(),
    inputDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).refine(value => Boolean(value.account || value.dot), 'hosted_worker_instructions_empty');
export const dotSupplementReceipt = z.object({
    delivery: z.enum(['immediate', 'queue', 'continue', 'confirm', 'turn-only']).optional(),
    requestID: dispatchTargetID, turnID: z.string().min(1).max(200).optional(),
    status: z.enum(['delivered', 'pending', 'queued', 'failed']), reason: z.string().max(500).optional(),
});
export const workInbox = z.object({
    version: uuid, state: z.enum(['open', 'handled', 'parked', 'linked']), at: z.string(),
    nextId: uuid.optional(), clipText: z.string().optional(), message: z.object({ source: clipSource.optional(), id: z.string(), excerpt: z.string(), createdAt: z.string() }).optional(),
});
export const outputImage = z.object({
    ref: z.string().regex(/^sessions\/[\w.-]{1,128}\/attachments\/[\da-f-]{36}\.enc$/),
    name: z.string().min(1).max(180), mimeType: z.string(), size: z.number().int().positive(),
    turnID: z.string(), messageID: z.string(), time: z.number(), seq: z.number(), sentSeq: z.number(),
}).refine(image => image.seq > image.sentSeq);
export type OutputImage = z.infer<typeof outputImage>;

export const manualFollowups = z.array(z.object({
    source: z.literal('manual'), turnID: dispatchTargetID, inputSeq: z.number().int().positive(),
    state: z.enum(['running', 'completed', 'partial', 'failed', 'cancelled']),
    result: z.string().max(4000).optional(), truncated: z.boolean().optional(),
})).max(8);
export const workDetail = workSummary.extend({
    outputImages: z.array(outputImage).optional(),
    inbox: workInbox.optional(), previousId: uuid.optional(),
    dispatchContext: z.union([z.literal('cleared'), z.object({
        kind: z.enum(['user', 'authorization', 'recovery']), epoch: z.number().int().nonnegative(),
        inputId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/), inputSeq: z.number().int().positive(),
    })]).optional(),
    resultPreview: z.string().max(72).optional(), originalTitle: z.string().max(200).optional(),
    mandateStatus: z.string().max(80).optional(),
    workspaceCreation: workspaceCreationScopeSchema.optional(), workspaceCardTarget:workspaceCardTargetSchema.optional(),
    requestedCloseout:workspaceCloseoutChoice.optional(), createRequestID: z.string().max(200).optional(), sendRequestID:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(), timing: workTiming.optional(), waitingSince: z.number().optional(), execution: executionLocation.optional(), queueID: z.string().optional(), queueReason: z.string().max(200).optional(), canCancel: z.boolean().optional(), canCancelQueued: z.boolean().optional(), canCloseUnverifiedCreate: z.boolean().optional(), canDismiss: z.boolean().optional(), cancelUnavailable: z.boolean().optional(), recovery: z.string().nullable().optional(), instruction: z.string().max(600), workerInstructions: hostedWorkerInstructions.optional(), runId: uuid.nullable(), reason: z.string().max(200).nullable(),
    turnID: z.string().min(1).max(200).optional(), lastSupplement: dotSupplementReceipt.optional(),
    review: z.object({ token: z.string().regex(/^[a-f0-9]{64}$/), checkedAt: z.string().datetime(), canCancel: z.boolean(),
        canConfirm: z.boolean(), canResume: z.boolean(), turnID: dispatchTargetID.optional(), state: z.enum(['completed','failed','cancelled']).optional() }).optional(),
    confirmableTurn: z.object({
        turnID: dispatchTargetID,
        seq: z.number().int().positive(),
        state: z.enum(['running', 'completed', 'partial', 'failed', 'cancelled']).optional(),
        attribution: z.enum(['ambiguous', 'explicit', 'continuation_cue']).optional(),
    }).optional(),
    failureKind: z.enum(['verification_required', 'quota_exceeded', 'rate_limited', 'network_error', 'model_error', 'partial_interrupted', 'stopped_without_result', 'turn_interrupted', 'other']).optional(),
    canContinueInSession: z.boolean().optional(),
    failureCategory: z.enum(['quota', 'rate_limit', 'network', 'process_interrupted', 'model_error', 'input_required', 'deterministic']).optional(),
    retryable: z.boolean().optional(), retryAt: z.string().optional(),
    failureActions: z.array(z.string().max(40)).max(8).optional(),
    autoContinueEnabled: z.boolean().optional(), autoContinueNextAt: z.string().optional(), autoContinueAttempts: z.number().int().nonnegative().optional(),
    manualFollowups: manualFollowups.optional(),
    manualTurn: z.object({
        turnID: dispatchTargetID,
        seq: z.number().int().positive(),
        inputSeq: z.number().int().positive().optional(),
        state: z.enum(['running', 'completed', 'partial', 'failed', 'cancelled']),
        attribution: z.enum(['explicit', 'continuation_cue', 'ambiguous', 'confirmed']),
        errorCode: z.string().max(80).optional(),
        verificationRequired: z.boolean().optional(),
    }).optional(),
    failureHistory: z.array(z.object({
        turnID: z.string().max(128).nullable(),
        outcome: z.enum(['failed', 'partial', 'cancelled', 'stopped']).nullable(),
        error: z.string().max(200).nullable(),
        errorCode: z.string().max(80).optional(),
        endedAt: z.string(),
        resultExcerpt: z.string().max(1200).optional(),
    })).max(16).optional(),
    canContinueInNewSession: z.boolean().optional(), continuationOfTaskId: uuid.optional(), continuation: continuation.optional(),
    createdAt: z.string().optional(), updatedAt: z.string().optional(),
    canRestore: z.boolean().optional(), workSection: z.enum(['attention', 'current', 'history', 'follow']).optional(),
    dispatchOptions: dispatchOptions.optional(), dispatchSelection: dispatchSelection.optional(),
    dispatchSource: z.enum(['override', 'directive', 'spoken', 'pending', 'defaults', 'worker', 'tool', 'ambient']).optional(),
    executionMachineID: dispatchTargetID.optional(),
    executionDirectory: z.string().max(4096).optional(),
    nextWakeAt: z.string().nullable(), finishedAt: z.string().nullable(), executionSessionId: sessionId.nullable(),
    executionOutcome: z.string().max(80).nullable(), businessVerification: z.string().max(80),
    observationError: z.string().max(200).nullish(), notificationRetryAt: z.string().nullish(),
    resultCollecting: z.boolean().nullish(), notificationState: z.string().max(80).nullish(),
    steps: z.array(z.object({ id: z.string().max(100), title: z.string().max(500), status: z.string().max(80) })).max(10),
    result: z.string().max(1200).nullable(), resultTruncated: z.boolean() }).superRefine((task, context) => {
    const linked = task.continuation;
    if (!linked) return;
    const originalRequests = new Set([task.createRequestID, task.sendRequestID].filter(Boolean));
    if (linked.taskId === task.id || linked.createRequestID === linked.sendRequestID
        || originalRequests.has(linked.createRequestID) || linked.sendRequestID && originalRequests.has(linked.sendRequestID)
        || task.canContinueInNewSession === true)
        context.addIssue({ code: 'custom', path: ['continuation'], message: 'continuation_binding_changed' });
});
const dotDetail = z.object({ dotId: uuid, taskTotal: z.number().int().nonnegative(), tasks: z.array(workDetail).max(10),
    workView: z.object({
        followTotal: z.number().int().nonnegative().optional(), currentTotal: z.number().int().nonnegative(), attentionTotal: z.number().int().nonnegative(), historyTotal: z.number().int().nonnegative(),
        history: z.object({ key: z.string().regex(/^sha256:[a-f0-9]{64}$/), offset: z.number().int().nonnegative(),
            previousOffset: z.number().int().nonnegative().nullable(), nextOffset: z.number().int().nonnegative().nullable() }).optional(),
        filter: z.object({
            section: z.enum(['current', 'attention', 'follow']), query: z.string().max(200), total: z.number().int().nonnegative(),
            page: z.object({ key: z.string().regex(/^sha256:[a-f0-9]{64}$/), offset: z.number().int().nonnegative(),
                nextOffset: z.number().int().nonnegative().nullable() }).optional(),
        }).optional(),
    }).optional(),
    selectedTask: workDetail.optional(),
    workPage: z.object({ activeOffset: z.number().int().nonnegative(), historyOffset: z.number().int().nonnegative(),
        activeTotal: z.number().int().nonnegative(), historyTotal: z.number().int().nonnegative(), attentionTotal: z.number().int().nonnegative() }).optional(),
    pendingIntegration: z.object({ total: z.number().int().nonnegative(), items: z.array(z.object({ id: uuid, title: z.string().max(200),
        projectID: z.string().max(200), commit: gitObjectID, integration:z.literal('unconfirmed').optional(), sessionId: sessionId.nullable(), test: testResult.nullable() })).max(20) }).optional(),
    memory: z.object({ total: z.number().int().nonnegative(), omittedCount: z.number().int().nonnegative(),
        access: z.array(z.enum(['read', 'write', 'forget'])), items: z.array(z.object({ key: z.string().max(200), value: z.unknown(),
            kind: z.enum(['fact', 'preference', 'commitment']), revision: z.number().int().positive(), verified: z.boolean(),
            expired: z.boolean(), expiresAt: z.string().nullable() })).max(10) }).nullable() });
const workbench = z.object({ schemaVersion: z.literal(1), revision: z.number().int().nonnegative(), asOf: z.string(),
    recordRevision: z.number().int().nonnegative().optional(),
    dots: z.array(z.object({ id: uuid, available: z.boolean(), taskTotal: z.number().int().nonnegative().nullable(),
        tasks: z.array(workSummary).max(5), error: z.string().max(200).optional() })).max(50), detail: dotDetail.optional() });

export const TestloopDotsSnapshotSchema = z.object({
    workDetailRead: z.literal(1).optional(),
    schemaVersion: z.literal(1), workspaceId: uuid, revision: z.number().int().nonnegative(), requestId: uuid,
    ok: z.boolean(), error: z.string().max(1000).optional(), instructionEditor: z.literal(true).optional(),
    workerInstructionEditor: z.literal(true).optional(),
    projectSelectionEditor: z.literal(1).optional(),
    cloneDotEditor: z.literal(1).optional(),
    localDotHost: z.boolean().optional(),
    cloneResult: dotCloneResultSchema.optional(),
    editVersions: z.record(uuid, dotProjectRevision).optional(),
    controllerMachineID: dispatchTargetID.optional(),
    projectBindings: z.record(uuid, z.array(dotProjectSummary)).optional(),
    dispatchByMachine: z.record(uuid, z.array(machineDefault).max(256).refine(uniqueMachines)).optional(),
    defaultMachines: z.record(uuid, dispatchTargetID).optional(),
    allowedMachines: z.record(uuid, z.array(dispatchTargetID).max(64).refine(uniqueStrings)).optional(),
    allowedAgentsByMachine: z.record(uuid, z.array(dotMachineAgents).max(64).refine(uniqueMachines)).optional(),
    dots: z.array(z.object({ id: uuid, name: z.string().min(1).max(80), instruction: z.string().max(2000),
        workerInstruction: z.string().max(2000).optional(), workerInstructionVersion: z.number().int().positive().optional(),
        sessionId, conversationEpoch: z.number().int().nonnegative().optional(), status: z.literal('active'), settings: modelSettings.optional(), dispatchDefaults: dotDispatchDefaults.optional() }).strict()).max(1000),
    deletedDot: z.object({ id: uuid, sessionId }).strict().optional(),
    deletedDots: z.array(z.object({ requestId: uuid, revision: z.number().int().nonnegative(), id: uuid, sessionId }).strict()).max(50).optional(),
    modelOptions: z.array(modelOptionSchema).optional(),
    hostedAgy: z.object({
        modelOptions: z.array(modelOptionSchema),
        settings: z.record(uuid, modelSettings.extend({ agent: z.literal('agy') })),
    }).optional(),
    hostedAgentBlocks: z.object({ agy: z.string().optional() }).optional(),
    agentModelOptions: z.object({
        codex: z.array(modelOptionSchema).optional(),
        claude: z.array(modelOptionSchema).optional(),
        agy: z.array(modelOptionSchema).optional(),
    }).optional(),
    limits: z.unknown().optional(),
    workbench: workbench.optional(),
}).passthrough().refine(value => new Set(value.dots.map(dot => dot.id)).size === value.dots.length
    && new Set(value.dots.map(dot => dot.sessionId)).size === value.dots.length, 'duplicate_dot_binding')
    .refine(value => !value.deletedDot || (value.ok
        && !value.dots.some(dot => dot.id === value.deletedDot!.id || dot.sessionId === value.deletedDot!.sessionId)), 'invalid_deleted_dot_binding')
    .refine(value => !value.deletedDots || value.ok
        && new Set(value.deletedDots.map(dot => dot.sessionId)).size === value.deletedDots.length
        && value.deletedDots.every(deletion => deletion.revision <= value.revision
            && !value.dots.some(dot => dot.id === deletion.id || dot.sessionId === deletion.sessionId)), 'invalid_deleted_dots_binding')
    .refine(value => !value.workbench || (new Set(value.workbench.dots.map(dot => dot.id)).size === value.workbench.dots.length
        && value.workbench.dots.every(dot => value.dots.some(item => item.id === dot.id))
        && (!value.workbench.detail || value.dots.some(dot => dot.id === value.workbench!.detail!.dotId))), 'workbench_dot_binding_changed')
    .transform(snapshot => {
        const agy = snapshot.hostedAgy;
        if (!agy) return snapshot;
        return { ...snapshot, agentModelOptions: { ...snapshot.agentModelOptions, agy: agy.modelOptions },
            dots: snapshot.dots.map(dot => agy.settings[dot.id] ? { ...dot, settings: agy.settings[dot.id] } : dot) };
    });
export type TestloopDotsSnapshot = z.infer<typeof TestloopDotsSnapshotSchema>;
export type TestloopDot = TestloopDotsSnapshot['dots'][number];
export type TestloopDotDetail = z.infer<typeof dotDetail>;
export type TestloopDotWork = z.infer<typeof workDetail>;

type WorkspaceMessage = { kind: string; id: string; createdAt: number; text?: string; meta?: { sentFrom?: string } };
type ReceivedSnapshot = { snapshot: TestloopDotsSnapshot; createdAt: number; id: string };

/** Only host agent replies can supply the directory; user messages are commands, never receipts. */
function snapshotFromMessage(message: WorkspaceMessage, workspaceId: string): TestloopDotsSnapshot | null {
    if (message.kind !== 'agent-text' || message.meta?.sentFrom !== 'testloop-assistant'
        || !message.text?.startsWith(TESTLOOP_DOTS_PREFIX) || message.text.length > 128 * 1024) return null;
    try {
        const parsed = TestloopDotsSnapshotSchema.safeParse(JSON.parse(message.text.slice(TESTLOOP_DOTS_PREFIX.length)));
        return parsed.success && parsed.data.workspaceId === workspaceId ? parsed.data : null;
    } catch { return null; }
}

function commandFromMessage(message: WorkspaceMessage): TestloopDotsRequest | null {
    if (message.kind !== 'user-text' || !message.text?.startsWith('/dots ') || message.text.length > 12000) return null;
    try {
        const parsed = TestloopDotsRequestSchema.safeParse(JSON.parse(message.text.slice('/dots '.length)));
        return parsed.success ? parsed.data : null;
    } catch { return null; }
}

const compareMessages = (left: { createdAt: number; id: string }, right: { createdAt: number; id: string }) =>
    left.createdAt - right.createdAt || left.id.localeCompare(right.id);

/** Reconstructs state and unanswered requests from the actual encrypted session history. */
export function projectTestloopDotsMessages(messages: readonly WorkspaceMessage[], workspaceId: string) {
    const received: ReceivedSnapshot[] = [];
    const commands: { request: TestloopDotsRequest; createdAt: number; id: string }[] = [];
    for (const message of messages) {
        const snapshot = snapshotFromMessage(message, workspaceId);
        if (snapshot) received.push({ snapshot, createdAt: message.createdAt, id: message.id });
        const request = commandFromMessage(message);
        if (request) commands.push({ request, createdAt: message.createdAt, id: message.id });
    }
    received.sort((left, right) => compareDotsWorkspaceSnapshot(left.snapshot, right.snapshot) || compareMessages(left, right));
    const receipts: Record<string, TestloopDotsSnapshot> = Object.create(null);
    const details: Record<string, { data: TestloopDotDetail; asOf: string }> = Object.create(null);
    const dotNames: Record<string, string> = Object.create(null);
    for (const row of received) {
        for (const item of row.snapshot.dots) dotNames[item.id] = item.name;
        const view = row.snapshot.workbench;
        if (row.snapshot.ok && view?.detail) details[view.detail.dotId] = { data: view.detail, asOf: view.asOf };
    }
    for (const row of [...received].sort(compareMessages)) receipts[row.snapshot.requestId] = row.snapshot;
    commands.sort(compareMessages);
    for (const row of commands) {
        if (row.request.action === 'update' && row.request.name) dotNames[row.request.dotId] = row.request.name;
    }
    const requests = new Map(commands.map(row => [row.request.requestId, row.request]));
    const deletions: Record<string, { requestId: string; revision: number; id: string; sessionId: string }> = Object.create(null);
    for (const [receiptId, receipt] of Object.entries(receipts)) {
        const request = requests.get(receiptId);
        if (!receipt.ok || !receipt.deletedDot || request?.action !== 'delete' || request.dotId !== receipt.deletedDot.id) continue;
        deletions[receiptId] = { requestId: receiptId, revision: receipt.revision, ...receipt.deletedDot };
    }
    const pendingRequests = [...requests.values()].filter((request): request is DotsWorkspaceCommand =>
        isDotsWorkspaceCommand(request) && !receipts[request.requestId]);
    return { snapshot: received.at(-1)?.snapshot ?? null, receipts, deletions, details, dotNames, pendingRequests };
}

function compareDotsWorkspaceSnapshot(left: TestloopDotsSnapshot, right: TestloopDotsSnapshot) {
    const a = left.workbench, b = right.workbench;
    return left.revision - right.revision
        || (a?.recordRevision !== undefined && b?.recordRevision !== undefined ? a.recordRevision - b.recordRevision : 0)
        || (a?.revision ?? -1) - (b?.revision ?? -1)
        || (a?.asOf ?? '').localeCompare(b?.asOf ?? '');
}

export function isOlderDotsWorkspaceSnapshot(incoming: TestloopDotsSnapshot, current: TestloopDotsSnapshot) {
    return compareDotsWorkspaceSnapshot(incoming, current) < 0;
}

export function mergeDotsWorkspaceRead(history: ReturnType<typeof projectTestloopDotsMessages>, live?: TestloopDotsSnapshot) {
    if (!live?.ok) return history;
    const dotNames = { ...history.dotNames };
    for (const item of live.dots) dotNames[item.id] = item.name;
    if (live.deletedDots?.length) history = { ...history, deletions: { ...history.deletions,
        ...Object.fromEntries(live.deletedDots.map(deletion => [deletion.requestId, deletion])) } };
    const prior = history.snapshot;
    if (prior && isOlderDotsWorkspaceSnapshot(live, prior)) return { ...history, dotNames };
    const details = { ...history.details };
    const view = live.workbench;
    if (view?.detail) details[view.detail.dotId] = { data: view.detail, asOf: view.asOf };
    return { ...history, snapshot: live, details, dotNames };
}

/** A validated terminal RPC receipt replaces waiting for a synthetic chat reply. */
export function mergeDotsWorkspaceReceipt(history: ReturnType<typeof projectTestloopDotsMessages>, request: TestloopDotsRequest, receipt: TestloopDotsSnapshot) {
    // Ledger lookups can confirm a mutation independently of the current model catalog.
    const modelOptions = receipt.modelOptions ?? history.snapshot?.modelOptions;
    const next = mergeDotsWorkspaceRead(history, modelOptions && !receipt.modelOptions ? { ...receipt, modelOptions } : receipt);
    const deletions = { ...next.deletions };
    if (receipt.ok && request.action === 'delete' && receipt.deletedDot?.id === request.dotId)
        deletions[request.requestId] = { requestId: request.requestId, revision: receipt.revision, ...receipt.deletedDot };
    return { ...next, receipts: { ...next.receipts, [request.requestId]: receipt }, deletions };
}

type WorkStatus = { status: string; statusLabel?: string; cancelPending?: boolean; needsReview: boolean; goalPhase?: string | null;
    execution?: { closeoutChoice?: string }; executionSessionId?: string | null; executionOutcome?: string | null;
    recovery?: string | null; reason?: string | null; queueReason?: string | null; observationError?: string | null; resultCollecting?: boolean | null };

const collectingLabel = '执行已结束，等待收齐结果';
const changingWork = new Set(['preparing', 'creating', 'created', 'queued', 'waiting-resource', 'running', 'executing',
    'observing', 'canceling', 'reviewing', 'repairing', 'sending', 'prepared']);
export function needsWorkRefresh(task: Pick<TestloopDotWork, 'status' | 'dismissedAt' | 'observationError' | 'notificationRetryAt' | 'timing' | 'cancelPending' | 'notificationState' | 'queueReason'>) {
    return !task.dismissedAt && !task.observationError && (task.cancelPending || changingWork.has(task.status)
        || task.status === 'blocked' && task.queueReason?.startsWith('manual_turn_') === true
        || Boolean((task.notificationRetryAt || task.notificationState === 'queued' || task.notificationState === 'pending')
            && task.timing?.deliveredAt === undefined && task.notificationState !== 'accepted'));
}

// Legacy compatibility for older TestLoop hosts that did not emit structured `resultCollecting`.
// Exit condition: remove once all active hosts emit `resultCollecting` on task summaries.
function legacyCollectingWorkResult(task: WorkStatus): boolean {
    if (task.statusLabel && !['执行中', '执行状态待确认'].includes(task.statusLabel)) return task.statusLabel === collectingLabel;
    return task.recovery?.startsWith('已记录执行终态，系统仍在收集原轮次的结果') === true
        || Boolean(task.executionSessionId && ['completed', 'failed', 'partial', 'cancelled'].includes(task.executionOutcome ?? ''));
}

export function collectingWorkResult(task: WorkStatus) {
    if (!['running', 'observing', 'executing'].includes(task.status) || task.cancelPending || task.needsReview
        || task.goalPhase === 'reviewing' || task.goalPhase === 'repairing'
        || [task.reason, task.queueReason].some(reason => reason === 'hosted_task_turn_interrupted' || reason === 'turn_interrupted_awaiting_user')) return false;
    // Prefer explicit structured state over UI copy.
    if (task.resultCollecting != null) return task.resultCollecting;
    return legacyCollectingWorkResult(task);
}

export function testloopWorkStatus(task: WorkStatus) {
    if (task.cancelPending) return '取消中';
    if (collectingWorkResult(task)) return task.observationError ? '执行已结束，自动收集已暂停' : collectingLabel;
    if (task.statusLabel) return task.statusLabel;
    const stopped: Record<string, string> = { paused: '已暂停', canceled: '已取消', failed: '执行失败', blocked: '遇到阻塞' };
    if (stopped[task.status]) return stopped[task.status];
    if (task.status === 'completed' && task.execution?.closeoutChoice) return '执行已完成';
    if (task.needsReview) return '执行已结束，待验收';
    if (task.goalPhase === 'reviewing') return '独立验收中';
    if (task.goalPhase === 'repairing') return '返工中';
    const labels: Record<string, string> = { queued: '已排队，尚未开始', preparing: '准备执行', running: '执行中', paused: '已暂停',
        'waiting-resource': '等待执行资源', creating: '创建执行会话', created: '会话已创建，尚未交办', canceling: '正在取消',
        awaiting_user: '等待你的答复', awaiting_approval: '等待审批', blocked: '遇到阻塞', failed: '执行失败',
        completed: '已完成', succeeded: '已完成', canceled: '已取消', scheduled: '待执行', deferred: '已延后',
        waiting_event: '等待事件', observing: '执行状态待确认', unscheduled: '没有后续安排' };
    return labels[task.status] ?? task.status;
}

export function testloopWorkQueueReason(reason: string): string {
    if (Object.hasOwn(dispatchRefusals, reason)) return dispatchRefusals[reason] + '。' + dispatchGuidance(reason);
    if (reason.startsWith('execution_unavailable:')) return reason.endsWith(':UNSUPPORTED_VERSION')
        ? '执行端协议版本不匹配；交办已保留，版本匹配后自动继续。'
        : `执行条件暂未满足（${reason.slice('execution_unavailable:'.length)}），系统会自动重新核对。`;
    const labels: Record<string, string> = {
        'scheduler-ready': '等待调度', 'text-limit': '等待纯文本执行名额', 'project-limit': '等待本项目执行名额', 'machine-limit': '等待机器硬上限名额',
        'resource-wait': '等待共享排他资源', execution_slot: '等待机器执行槽',
        legacy_observation: '正在核对占用资源的旧会话', candidate_review: '等待原目录的候选验收结束',
        CANDIDATE_REQUIRED: '请选择要审查的提交或执行候选。', CANDIDATE_UNAVAILABLE: '指定候选已无法读取。',
        CANDIDATE_CHANGED: '指定候选已经变化，验收无法继续。',
        integration_worktree_dirty: '原目录有已有改动；新版会保留改动并按原请求继续，无需清理目录。',
        INTEGRATION_WORKTREE_DIRTY: '原目录有已有改动；新版会保留改动并按原请求继续，无需清理目录。',
        manual_turn_completed_review_required: '排队期间人工轮次已结束，等待核对',
        manual_turn_interrupted_review_required: '人工轮次失败或中断，等待核对',
        manual_completion_acknowledged: '用户已核验，原请求未派发', manual_review_cancelled: '已取消未派发任务',
        session_turn: '等待同会话前一交办结束', resource_lock: '等待排他资源', preparing_worktree: '准备独立工作目录',
        preparation_interrupted: '准备进程中断，需原请求恢复', session_process_unknown: '执行进程状态待确认', execution_unavailable: '等待执行端恢复',
        dispatch_receipt_unknown: '正在确认原交办是否送达，确认后自动继续；不会重复派发。',
        external_turn_running: '执行会话还有其他轮次在运行，正在核对其结果。',
        process_stopped_without_result: '进程已退出，未取得本轮结果',
        hosted_task_stopped_without_result: '原进程已退出且未取得结果，正在对账确认',
        hosted_recovery_evidence_incomplete: '原轮次未返回终态，无法自动确认副作用，已禁止自动重放',
        turn_ended_process_unconfirmed: '已看到轮次结束，进程状态待确认',
        turn_interrupted_awaiting_user: '当前轮次已暂停，等待你在执行会话修正权限或补充说明后继续。',
        hosted_task_turn_interrupted: '当前轮次已暂停，等待你在执行会话修正权限或补充说明后继续。',
        verification_required_awaiting_user: '需要本人完成验证后，再继续原任务。',
        verification_required: '需要本人完成验证后，再继续原任务。',
        partial_success: '本轮部分完成或异常中断（已保留失败历史），核对后可继续原任务。',
        usage_limit_exceeded: '模型额度耗尽；失败历史已保留，恢复后可在原会话继续执行。',
        rate_limited: '执行器临时限流或过载；失败历史已保留，限流结束后可继续执行。',
        network_error: '执行器网络中断；失败历史已保留，网络恢复后可继续执行。',
        model_error: '当前模型不可用；失败历史已保留，可显式切换模型后继续执行。',
        process_interrupted: '执行进程中断；失败历史已保留，核对后可继续执行。',
        hosted_task_review_pending: '同一执行会话有排队补充等待人工核对，请先处理该待办再继续执行。',
        observation_unavailable: '暂时无法读取执行状态，系统正在自动重试；原任务没有被停止。',
        hosted_task_unavailable: '最新执行状态暂时无法读取，系统正在自动核对原请求。',
        QUEUE_CAPACITY_EXCEEDED: '执行机的持久队列已满，本次未获入队回执。',
        worker_not_reached: 'Worker 尚未领取交办，正在核对原请求。',
        INSPECTION_SOURCE_UNAVAILABLE: '只读来源无法安全取得。',
        WORKER_UNAVAILABLE: '执行端暂时不可用，系统正在自动重试状态查询。',
        CONTROL_TIMEOUT: '状态查询超时，系统正在自动重试。',
        CONTROL_CONNECTION_FAILED: '状态查询连接失败，系统正在自动重试。',
        CONTROL_READ_UNAVAILABLE: '状态查询暂时失败，系统正在自动重试。',
        CONTROL_DISPATCH_REJECTED: '派发条件或用户指令已经变化，需要重新确认；这次交办未发送。',
        NOT_FOUND: '尚未查到原请求回执，正在继续核对，不能据此重复派发。',
        OPTION_DENIED: '执行器或启动选项未通过当前允许范围校验，本次未发出。',
        DOT_FILE_INVALID: '附件引用无效、已失效或无权访问，本次未发出。',
        SCOPE_DENIED: '目标项目、机器或操作超出当前连接授权范围，本次未发出。',
        PROJECT_BINDING_CHANGED: '项目授权绑定已变化，本次未发出。',
        PROJECT_PATH_CHANGED: '项目目录路径已变化，本次未发出。',
        WORKTREE_BINDING_CHANGED: '会话工作目录绑定已变化，本次未发出。',
        authorization_revoked: '执行授权已失效，需要更新授权后继续。',
        authorization_revoked_execution_unconfirmed: '执行授权已失效，原任务是否停止仍待确认。',
        SPAWN_EXITED_UNVERIFIED: '执行进程已退出，会话注册结果未确认（SPAWN_EXITED_UNVERIFIED）；任务正文尚未发出。',
        SPAWN_REGISTRATION_PENDING: '执行进程已启动，正在等待会话注册回执（SPAWN_REGISTRATION_PENDING）；任务正文尚未发出。',
        SPAWN_EVIDENCE_UNAVAILABLE: '执行端缺少原启动证据，会话注册结果未确认（SPAWN_EVIDENCE_UNAVAILABLE）；任务正文尚未发出。',
        SPAWN_NOT_CONFIRMED: '执行端未能确认会话注册结果（SPAWN_NOT_CONFIRMED）；任务正文尚未发出。',
        SPAWN_NOT_STARTED: '执行端已确认进程未启动（SPAWN_NOT_STARTED），本次创建已结束。',
        SPAWN_EXITED_BEFORE_SESSION_REQUEST: '执行进程已在请求会话前退出（SPAWN_EXITED_BEFORE_SESSION_REQUEST），本次创建已结束。',
        hosted_task_launch_abandoned: '已终止等待原创建回执并阻断迟到首消息发送；原任务正文未发出。',
        launch_abandoned_exited_unverified: '原进程已退出且未登记本地会话，已阻断迟到首消息发送；可在新会话安全继续。',
        launch_abandoned_acceptance_unverified: '已停止自动观察并阻断迟到首消息发送，但原创建远程是否受理未排除，暂不自动续办。',
    };
    return labels[reason] ?? reason;
}

const LimitsDisplaySchema = z.object({ config: z.object({ maxDailyLoopCalls: z.number().int().nonnegative(),
    maxDailyConversationCalls: z.number().int().nonnegative().optional() }).passthrough(),
    modelCallsReserved: z.number().int().nonnegative(), conversationCallsReserved: z.number().int().nonnegative(),
}).passthrough();

export function testloopDotsLimitsText(limits: unknown): string | null {
    const parsed = LimitsDisplaySchema.safeParse(limits);
    if (!parsed.success) return null;
    const { config, modelCallsReserved, conversationCallsReserved } = parsed.data;
    return `账户今日对话 ${conversationCallsReserved}/${config.maxDailyConversationCalls ?? 0} · 模型池 ${modelCallsReserved}/${config.maxDailyLoopCalls}`;
}

/** Only a newer conversation epoch can retire an offline cached session. */
export function retiredDotSessionIds(snapshot: TestloopDotsSnapshot, sessions: readonly { id: string; metadata: unknown }[]): string[] {
    if (!snapshot.ok) return [];
    return sessions.flatMap(session => {
        const binding = readTestloopDotsMetadata(session.metadata);
        if (binding?.kind !== 'dot' || binding.workspaceId !== snapshot.workspaceId) return [];
        const current = snapshot.dots.find(dot => dot.id === binding.dotId);
        const epoch = binding.conversationEpoch;
        return current && current.sessionId !== session.id && (current.conversationEpoch ?? 0) > (typeof epoch === 'number' ? epoch : 0) ? [session.id] : [];
    });
}
