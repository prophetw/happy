import { randomUUID } from 'expo-crypto';
import { z } from 'zod';
import { apiSocket } from './apiSocket';
import { dotsCommandRequest } from './dotsWorkspaceCommand';
import type { DotTodoScope } from './dotTodos';

const purpose = z.enum(['login', 'bearer']);
const fields = z.object({
    name: z.string(), purpose, scope: z.enum(['dot', 'shared', 'once']), address: z.string(),
});
const summary = fields.extend({ id: z.string().uuid(), revision: z.string().uuid() });
const detail = fields.extend({ account: z.string(), value: z.string(), note: z.string() });
const work = z.object({ name: z.string(), purpose, started: z.number(), status: z.enum(['pending', 'passed', 'failed']) });
const list = z.object({ items: z.array(summary), version: z.string(), work: z.array(work) });
export type Credential = z.infer<typeof summary>;
export type CredentialForm = z.infer<typeof detail>;
export type CredentialList = z.infer<typeof list>;
export const purposes = { login: '测试登录', bearer: '验证 API' };
export const scopes = { dot: '本 Dot', once: '仅本次', shared: '本人全局' };
export const instruction = (r: Credential) => '使用凭据「' + r.name + '」' + purposes[r.purpose];

export function credentialIntent(text: string) {
    const line = text.trim();
    if (line.length > 128) return null;
    const match = /^(?:请)?(?:使用|用)\s*(?:凭据\s*)?(?:「([^」]+)」|“([^”]+)”|([\p{L}\p{N} ._@-]+?))\s*(?:来|进行)?(测试登录|登录测试|登录|验证\s*API|测试\s*API)[。！!]?$/iu.exec(line);
    if (match && (line.includes('凭据') || /[「“]/.test(line))) {
        return { name: (match[1] || match[2] || match[3]).trim(), purpose: /api/i.test(match[4]) ? 'bearer' : 'login' };
    }
    return null;
}

const errors: Record<string, string> = {
    stale: '凭据已更新、失效或不属于这个 Dot，请重新选择。',
    invalid: '请检查名称、值和地址。名称只支持文字、数字、空格和 . _ @ -，地址不能含登录信息、参数或片段。',
    unsupported: '无法安全注入。请检查 HTTPS 地址、账号和用途，不支持跳转或带查询参数的地址。',
    full: '已达 200 条上限，请先删除不用的凭据。',
};

async function request<T>(scope: DotTodoScope, command: object, schema: z.ZodType<T>): Promise<T> {
    const { workspaceId, dotId, dotSessionId } = scope;
    const requestId = randomUUID();
    const raw = await dotsCommandRequest(() => apiSocket.sessionRPC(scope.sessionId, 'testloop-dots-command', {
        action: 'credential', schemaVersion: 1, workspaceId, dotId, dotSessionId, requestId, command,
    })).catch(() => null);
    const result = z.object({ ok: z.boolean(), error: z.string().optional(), data: z.unknown() }).safeParse(raw);
    if (!result.success || !result.data.ok) {
        throw Error(result.success && errors[result.data.error ?? ''] || '宿主未确认操作，请刷新凭据和任务记录后核对。');
    }
    const data = result.data.data;
    if (!z.object({ workspaceId: z.literal(workspaceId), dotId: z.literal(dotId), requestId: z.literal(requestId) }).safeParse(data).success) {
        throw Error('凭据响应与当前 Dot 不匹配。');
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw Error('无法确认凭据响应。');
    return parsed.data;
}

const ref = ({ id, revision }: Credential) => ({ id, revision });
export const listCredentials = (s: DotTodoScope) => request(s, { operation: 'list' }, list);
export const viewCredential = (s: DotTodoScope, r: Credential) =>
    request(s, { operation: 'view', ...ref(r) }, z.object({ item: detail }));
export const saveCredential = (s: DotTodoScope, item: CredentialForm, version: string, row?: Credential) =>
    request(s, row ? { operation: 'edit', ...ref(row), item } : { operation: 'create', item, version }, z.object({}));
export const deleteCredential = (s: DotTodoScope, r: Credential) =>
    request(s, { operation: 'delete', ...ref(r) }, z.object({}));
export const executeCredential = (s: DotTodoScope, r: Credential) =>
    request(s, { operation: 'execute', ...ref(r), purpose: r.purpose, address: r.address, issued: Date.now() },
        z.object({ status: z.enum(['passed', 'failed']), delivered: z.boolean() }));
