import { randomUUID } from 'expo-crypto';
import { z } from 'zod';
import { apiSocket } from './apiSocket';
import { dotsCommandRequest } from './dotsWorkspaceCommand';
import type { DotTodoScope } from './dotTodos';

const id = z.string().uuid();
const revision = z.number().int().positive();
const identity = z.object({ workspaceId: id, dotId: id, requestId: id });
const row = z.object({ id, title: z.string(), preview: z.string().optional(), updatedAt: z.string() });
const list = identity.extend({ items: z.array(row), nextOffset: z.number().int().positive().nullable() });
const plan = row.extend({ body: z.string(), revision });
const detail = identity.extend({ item: plan });
const receipt = identity.extend({ id, revision, deleted: z.literal(true).optional() });
export type DotPlanRow = z.infer<typeof row>;
export type DotPlan = z.infer<typeof plan>;
export type PlanList = z.infer<typeof list>;
type Content = Pick<DotPlan, 'title' | 'body'>;
export type PlanCommand = ({ operation: 'create' } & Content)
    | { operation: 'update'; id: string; revision: number; changes: Partial<Content> }
    | { operation: 'delete'; id: string; revision: number };

export function noteDisplayTitle(title: string, previewOrBody?: string): string {
    const cleanTitle = title.trim();
    if (cleanTitle) return cleanTitle;
    const firstLine = (previewOrBody ?? '')
        .split(/\r?\n/)
        .map(line => line.replace(/^#{1,6}\s+/, '').trim())
        .find(Boolean);
    if (!firstLine) return '无标题随记';
    return firstLine.length > 60 ? firstLine.slice(0, 60) + '…' : firstLine;
}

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
export function listDotPlans(scope: DotTodoScope, offset = 0, query = '') {
    const trimmed = query.trim();
    return request(scope, randomUUID(), { operation: 'list', offset, ...(trimmed ? { query: trimmed } : {}) }, list);
}
export async function readDotPlan(scope: DotTodoScope, id: string) {
    const { item } = await request(scope, randomUUID(), { operation: 'read', id }, detail);
    if (item.id !== id) throw new Error('dot_plan_invalid_response');
    return item;
}
export async function writeDotPlan(scope: DotTodoScope, requestId: string, command: PlanCommand) {
    const result = await request(scope, requestId, { command }, receipt);
    if (command.operation === 'create') {
        if (result.revision !== 1) throw new Error('dot_plan_invalid_response');
    } else if (command.operation === 'delete') {
        if (result.id !== command.id || !result.deleted) throw new Error('dot_plan_invalid_response');
    } else if (result.id !== command.id || result.revision < command.revision || result.revision > command.revision + 1) {
        throw new Error('dot_plan_invalid_response');
    }
    return result;
}
