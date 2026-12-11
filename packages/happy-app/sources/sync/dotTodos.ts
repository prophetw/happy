import { z } from 'zod';
import { randomUUID } from 'expo-crypto';
import { MMKV } from 'react-native-mmkv';
import { apiSocket } from './apiSocket';
import { dotsCommandRequest, type DotsWorkspaceCommandScope } from './dotsWorkspaceCommand';

const id = z.string().uuid();
const revision = z.number().int().positive();
export const todoStatus = z.enum(['pending', 'completed', 'archived']);
export const todoPath = z.string().regex(/^\/session\/[A-Za-z0-9_-]{1,200}$/);
const fields = z.object({
    title: z.string().trim().min(1).max(200), description: z.string().trim().min(1).max(2000),
    research: z.string().trim().max(1500).optional(), nextStep: z.string().trim().max(1000).optional(),
    sessionPath: todoPath.nullable().optional(), workPath: todoPath.nullable().optional(),
}).strict();
const row = z.object({ id, title: fields.shape.title, status: todoStatus, updatedAt: z.string().datetime() });
const todo = fields.merge(row).extend({ revision, createdAt: z.string().datetime() });
const target = { id, revision };
const mutation = z.discriminatedUnion('operation', [
    fields.extend({ operation: z.literal('create') }),
    z.object({ ...target, operation: z.literal('update'), changes: fields.partial().extend({ status: todoStatus.optional() }) }),
    z.object({ ...target, operation: z.literal('delete') }),
]);
const intent = z.object({ requestId: id, command: mutation });
const identity = z.object({ workspaceId: id, dotId: id, requestId: id });
const list = identity.extend({ items: z.array(row).max(25), nextOffset: z.number().int().positive().nullable() });
const detail = identity.extend({ item: todo });
const receipt = identity.extend({ operation: z.enum(['create', 'update', 'delete']), id, revision });
export type DotTodoStatus = z.infer<typeof todoStatus>;
export type DotTodoFields = z.infer<typeof fields>;
export type DotTodo = z.infer<typeof todo>;
export type DotTodoList = z.infer<typeof list>;
export type DotTodoIntent = z.infer<typeof intent>;
export type DotTodoScope = DotsWorkspaceCommandScope & { dotId: string; dotSessionId: string };
const pending = new MMKV({ id: 'dot-todo-writes' });
const key = (scope: DotTodoScope) => JSON.stringify([scope.encryption.anonID, scope.serverUrl, scope.sessionId, scope.workspaceId, scope.dotId, scope.dotSessionId]);

export async function loadTodoIntent(scope: DotTodoScope) {
    const scopeKey = key(scope);
    const encrypted = pending.getString(scopeKey);
    if (!encrypted) return null;
    const raw = await scope.encryption.decryptRaw(encrypted);
    return z.object({ scopeKey: z.literal(scopeKey), intent }).parse(raw).intent;
}

export async function saveTodoIntent(scope: DotTodoScope, value: DotTodoIntent) {
    const scopeKey = key(scope);
    pending.set(scopeKey, await scope.encryption.encryptRaw({ scopeKey, intent: intent.parse(value) }));
}

export async function clearTodoIntent(scope: DotTodoScope, value: DotTodoIntent) {
    const scopeKey = key(scope);
    const encrypted = pending.getString(scopeKey);
    if (!encrypted) return;
    const stored = await loadTodoIntent(scope);
    if (stored?.requestId === value.requestId && pending.getString(scopeKey) === encrypted) pending.delete(scopeKey);
}

async function request<T extends z.infer<typeof identity>>(scope: DotTodoScope, method: string, requestId: string,
    payload: object, schema: z.ZodType<T>) {
    const { workspaceId, dotId, dotSessionId } = scope;
    const raw = await dotsCommandRequest(() => apiSocket.sessionRPC(scope.sessionId, method,
        { schemaVersion: 1, action: 'todo', workspaceId, dotId, dotSessionId, requestId, ...payload }));
    const result = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), data: schema }),
        z.object({ ok: z.literal(false), error: z.string() })]).parse(raw);
    if (!result.ok) throw new Error(result.error);
    if (result.data.workspaceId !== workspaceId || result.data.dotId !== dotId || result.data.requestId !== requestId)
        throw new Error('dot_todo_invalid_response');
    return result.data;
}

export function listDotTodos(scope: DotTodoScope, query: string, status?: DotTodoStatus, offset?: number) {
    return request(scope, 'testloop-dots-read', randomUUID(), { operation: 'list', query, status, offset }, list);
}

export async function readDotTodo(scope: DotTodoScope, id: string) {
    const { item } = await request(scope, 'testloop-dots-read', randomUUID(), { operation: 'read', id }, detail);
    if (item.id !== id) throw new Error('dot_todo_invalid_response');
    return item;
}

export async function writeDotTodo(scope: DotTodoScope, value: DotTodoIntent) {
    const { requestId, command } = value;
    const result = await request(scope, 'testloop-dots-command', requestId, { command }, receipt);
    if (result.operation !== command.operation || (command.operation === 'create'
        ? result.revision !== 1
        : result.id !== command.id || result.revision < command.revision || result.revision > command.revision + 1))
        throw new Error('dot_todo_invalid_response');
    return result;
}

export function todoWriteRefusal(error: unknown) {
    if (!(error instanceof Error)) return undefined;
    switch (error.message) {
        case 'dot_todo_revision_conflict': return '这条待办已有更新，请返回列表读取最新版本。';
        case 'dot_todo_not_found': return '这条待办已不存在，请刷新列表。';
        case 'dot_todo_request_conflict': return '此次请求与宿主回执不一致，请刷新列表核对。';
        case 'assistant_dot_binding_changed':
        case 'assistant_dots_workspace_not_authorized': return '当前 Dot 或工作台授权已变化，请重新打开待办。';
        case 'dot_todo_invalid_request':
        case 'workspace_invalid_request':
        case 'assistant_dots_invalid_command': return '待办请求格式无效，请检查输入后重试。';
    }
}
