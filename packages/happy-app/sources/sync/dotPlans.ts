import { randomUUID } from 'expo-crypto';
import { z } from 'zod';
import { apiSocket } from './apiSocket';
import { dotsCommandRequest } from './dotsWorkspaceCommand';
import type { DotTodoScope } from './dotTodos';

const id = z.string().uuid();
const revision = z.number().int().positive();
const identity = z.object({ workspaceId: id, dotId: id, requestId: id });
const progress = z.object({ completed: z.number().int(), total: z.number().int(), status: z.string(), current: z.string() });
const row = progress.extend({ id, title: z.string(), updatedAt: z.string(), pinned: z.boolean() });
const list = identity.extend({ items: z.array(row), nextOffset: z.number().int().positive().nullable() });
const step = z.object({ id, text: z.string(), dependsOn: id.optional() });
const plan = row.extend({
    body: z.string(), archived: z.boolean(), revision,
    source: z.object({ sessionId: z.string(), messageId: z.string().optional() }),
    steps: z.array(step.extend({ done: z.boolean(), status: z.string(),
        tasks: z.array(z.object({ taskId: id, sessionId: z.string().optional(), status: z.string() })) })),
    history: z.array(z.object({ revision, at: z.string(), actor: z.string(), summary: z.string() })),
});
const detail = identity.extend({ item: plan });
const receipt = identity.extend({ id, revision });
export type DotPlan = z.infer<typeof plan>;
export type PlanList = z.infer<typeof list>;
export type PlanDraft = { title: string; body: string; steps: z.infer<typeof step>[] };
type Target = Pick<DotPlan, 'id' | 'revision'>;
export type PlanCommand = ({ operation: 'create' } & PlanDraft)
    | (Target & { operation: 'update'; changes: Partial<PlanDraft & Pick<DotPlan, 'archived' | 'pinned'>> })
    | (Target & { operation: 'check'; stepId: string; done: boolean })
    | (Target & { operation: 'link'; stepId: string; taskId: string });

async function request<T extends z.infer<typeof identity>>(scope: DotTodoScope, requestId: string, payload: object, schema: z.ZodType<T>) {
    const { workspaceId, dotId, dotSessionId } = scope;
    const method = 'command' in payload ? 'testloop-dots-command' : 'testloop-dots-read';
    const raw = await dotsCommandRequest(() => apiSocket.sessionRPC(scope.sessionId, method,
        { schemaVersion: 1, action: 'plan', workspaceId, dotId, dotSessionId, requestId, ...payload }));
    const result = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), data: schema }),
        z.object({ ok: z.literal(false), error: z.string() })]).parse(raw);
    if (!result.ok) throw new Error(result.error);
    if (result.data.workspaceId !== workspaceId || result.data.dotId !== dotId || result.data.requestId !== requestId)
        throw new Error('dot_plan_invalid_response');
    return result.data;
}
export function listDotPlans(scope: DotTodoScope, query: string, archived: boolean, offset = 0) {
    return request(scope, randomUUID(), { operation: 'list', query, archived, offset }, list);
}
export async function readDotPlan(scope: DotTodoScope, id: string) {
    const { item } = await request(scope, randomUUID(), { operation: 'read', id }, detail);
    if (item.id !== id) throw new Error('dot_plan_invalid_response');
    return item;
}
export async function writeDotPlan(scope: DotTodoScope, requestId: string, command: PlanCommand) {
    const result = await request(scope, requestId, { command }, receipt);
    if (command.operation === 'create' ? result.revision !== 1
        : result.id !== command.id || result.revision < command.revision || result.revision > command.revision + 1)
        throw new Error('dot_plan_invalid_response');
    return result;
}

export function planError(error: unknown) {
    switch (error instanceof Error ? error.message : '') {
        case 'dot_plan_revision_conflict': return '另一端已更新此方案。请保留你的修改，重新读取后合并。';
        case 'dot_plan_step_in_use': return '这一步已有工作，请先查看工作状态和验收结果。';
        case 'dot_plan_invalid_steps': return '依赖步骤必须排在当前步骤之前，请检查排序。';
        case 'dot_plan_dependency_pending': return '请先完成前置步骤，或检查后续步骤的勾选状态。';
        case 'dot_plan_task_already_linked': return '这个工作项已经关联到其他步骤。';
        case 'dot_plan_work_not_found': return '当前 Dot 中找不到这个工作项，请核对 ID。';
        case 'dot_plan_not_found': return '找不到此方案，请刷新列表。';
        case 'dot_plan_invalid_request': return '请检查标题、正文、步骤和工作项 ID。';
        case 'assistant_dot_binding_changed':
        case 'assistant_dots_workspace_not_authorized': return '会话已变化，请重新打开此 Dot。';
        default: return '暂时无法确认结果，请重试或刷新核对。';
    }
}
