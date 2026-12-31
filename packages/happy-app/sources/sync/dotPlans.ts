import { randomUUID } from 'expo-crypto';
import { clipSource, type ClipSource } from './dotClip';
import { z } from 'zod';
import { apiSocket } from './apiSocket';
import { dotsCommandRequest } from './dotsWorkspaceCommand';
import type { DotTodoScope } from './dotTodos';

const id = z.string().uuid();
const revision = z.number().int().positive();
const identity = z.object({ workspaceId: id, dotId: id, requestId: id });
const noteScope = z.enum(['dot', 'global']);
export type NoteScope = z.infer<typeof noteScope>;
const row = z.object({ id, tags: z.array(z.string()).optional(), source: clipSource.optional(), scope: noteScope.optional(), title: z.string(), preview: z.string().optional(), updatedAt: z.string() });
const list = identity.extend({
    tagCounts: z.array(z.object({ name: z.string(), count: z.number() })).optional(),
    items: z.array(row), nextOffset: z.number().int().positive().nullable() });
const plan = row.extend({ body: z.string(), revision });
const detail = identity.extend({ item: plan });
const receipt = identity.extend({ id, revision, deleted: z.literal(true).optional() });
export type DotPlanRow = z.infer<typeof row>;
export type DotPlan = z.infer<typeof plan>;
export type PlanList = z.infer<typeof list>;
type Content = Pick<DotPlan, 'title' | 'body' | 'tags'>;
export type PlanCommand = ({ operation: 'create'; source?: ClipSource; scope?: NoteScope } & Content)
    | { operation: 'update'; scope?: NoteScope; id: string; revision: number; changes: Partial<Content> }
    | { operation: 'delete'; id: string; revision: number };

export function noteDisplayTitle(title: string, previewOrBody?: string): string {
    const cleanTitle = title.trim();
    if (cleanTitle) return cleanTitle;
    const lines = (previewOrBody ?? '')
        .split(/\r?\n/)
        .map(line => line.replace(/^#{1,6}\s+/, '').trim())
        .filter(Boolean);
    const firstLine = lines.find(line => !/^(`{3,}|~{3,})/.test(line)) ?? lines[0];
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
export async function noteTags(scope: DotTodoScope) {
    const result = await request(scope, randomUUID(), { operation: 'tags' }, identity.extend({ tags: z.array(z.string()) }));
    return result.tags;
}
export function listDotPlans(scope: DotTodoScope, offset = 0, query = '', filter: NoteScope | 'all' = 'all', tag = '') {
    const trimmed = query.trim();
    const payload = { operation: 'list', offset, ...(tag ? { tag } : {}), ...(trimmed ? { query: trimmed } : {}) };
    if (filter === 'dot') return request(scope, randomUUID(), payload, list);
    return request(scope, randomUUID(), { ...payload, scope: filter }, list).catch(error => {
        // Older local hosts support only the private list.
        if (filter === 'all' && error instanceof Error && error.message === 'dot_plan_invalid_request') {
            return request(scope, randomUUID(), payload, list);
        }
        throw error;
    });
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
