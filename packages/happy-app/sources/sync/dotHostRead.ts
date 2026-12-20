import { z } from 'zod';
import { apiSocket } from './apiSocket';

export const HostReadGrantSchema = z.object({
    id: z.string(),
    workspaceId: z.string(),
    dotId: z.string(),
    dotName: z.string().optional(),
    workerID: z.string(),
    machineID: z.string(),
    machineName: z.string().optional(),
    workerOnline: z.boolean().optional(),
    canonicalDirectory: z.string(),
    operations: z.array(z.string()),
    state: z.enum(['active', 'expired', 'revoked']),
    createdAt: z.number(),
    expiresAt: z.number(),
    remainingMs: z.number().nonnegative(),
    revokedAt: z.number().optional(),
    lastUsedAt: z.number().optional(),
});

export const HostReadListDataSchema = z.object({
    grants: z.array(HostReadGrantSchema),
    controlWarning: z.string().optional(),
});

export type HostReadGrant = z.infer<typeof HostReadGrantSchema>;
export type HostReadListData = z.infer<typeof HostReadListDataSchema>;

const accessData = z.object({
    dotId: z.string().optional(), dots: z.array(z.object({ id: z.string(), name: z.string() })),
    workers: z.array(z.object({ machineID: z.string(), name: z.string(), online: z.boolean(),
        revision: z.number().int().nonnegative(), roots: z.array(z.string()).nullable(), denied: z.array(z.string()) })),
});
export type DirectoryAccess = z.infer<typeof accessData>;
type DirectoryRequest = { action: 'access'; dotId?: string }
    | { action: 'set-access'; dotId: string; machineID: string; revision: number; roots: string[] | null; restoreDirectory?: string };
export function directoryAccess(sessionId: string, request: DirectoryRequest) {
    return callHostReadRpc(sessionId, request, accessData);
}
type RpcRequest =
    | DirectoryRequest
    | { action: 'list'; dotId?: string; includeInactive?: boolean }
    | { action: 'revoke'; grantID: string; dotId?: string; requestId: string };

async function callHostReadRpc<T>(workspaceSessionId: string, request: RpcRequest, dataSchema: z.ZodType<T>): Promise<T> {
    let reply: unknown;
    try {
        reply = await apiSocket.sessionRPC(workspaceSessionId, 'testloop-host-read', request);
    } catch {
        throw new Error('host_read_transport_unconfirmed');
    }
    const envelope = z.discriminatedUnion('ok', [
        z.object({ ok: z.literal(true), data: dataSchema }),
        z.object({ ok: z.literal(false), error: z.string(), message: z.string().optional() }),
    ]).safeParse(reply);
    if (!envelope.success) {
        throw new Error('host_read_response_unconfirmed');
    }
    if (!envelope.data.ok) {
        const err = new Error(envelope.data.message || envelope.data.error);
        (err as { code?: string }).code = envelope.data.error;
        throw err;
    }
    return envelope.data.data;
}

export function listDotHostRead(workspaceSessionId: string, options?: { dotId?: string; includeInactive?: boolean }) {
    return callHostReadRpc(workspaceSessionId, { action: 'list', ...options }, HostReadListDataSchema);
}

export function revokeDotHostRead(
    workspaceSessionId: string,
    input: { grantID: string; dotId?: string; requestId: string },
) {
    return callHostReadRpc(
        workspaceSessionId,
        { action: 'revoke', ...input },
        z.object({ grant: HostReadGrantSchema }),
    );
}

export function formatHostReadRemaining(remainingMs: number): string {
    if (remainingMs <= 0) return '已过期';
    const mins = Math.ceil(remainingMs / 60_000);
    if (mins < 60) return `剩余约 ${mins} 分钟`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `剩余约 ${hours} 小时 ${remMins} 分钟` : `剩余约 ${hours} 小时`;
}

export function dotHostReadError(error: unknown): string {
    const code = (error as { code?: string } | null)?.code ?? (error instanceof Error ? error.message : '');
    const map: Record<string, string> = {
        DOT_ACCESS_CHANGED: '目录范围已变化，请刷新并核对后再保存。',
        DOT_DIRECTORY_DENIED: '请使用真实目录的绝对路径，不能使用符号链接。',
        LAUNCH_POLICY_MISMATCH: 'Control 与目标机器的执行策略配置不一致或校验未通过，请核对两端配置后重试。',
        LAUNCH_POLICY_NO_INTERSECTION: 'Control 与目标机器的执行策略没有共同可用执行器或权限模式，请检查授权配置。',
        DOT_PROJECT_METHODS_UNAVAILABLE: '目标机器缺少派活所需的接口能力，请检查 Worker 方法配置或升级。',
        SCOPE_DENIED: '当前请求未通过授权范围校验（可能是方法、机器、目录或策略不匹配），请核对授权与运行配置。',
        host_read_invalid_request: '当前宿主尚不支持目录设置，请升级后重试。',
        host_read_transport_unconfirmed: '暂未收到宿主响应，请刷新核对状态，系统不会自动重复授权。',
        host_read_response_unconfirmed: '宿主响应格式未能确认，请刷新重试。',
        host_read_machine_offline: '目标机器当前离线，请确认 Worker 在线后重试。',
        host_read_worker_upgrade_required: '目标机器 Worker 版本过旧，请先升级后再试。',
        workspace_not_authorized: '当前会话身份已变化，请刷新页面后重试。',
    };
    if (map[code]) return map[code];
    if (error instanceof Error && error.message && !/^[a-z0-9_]+$/.test(error.message)) {
        return error.message;
    }
    return '只读目录操作暂未完成，请稍后刷新重试。';
}
