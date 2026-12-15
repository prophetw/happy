import { z } from 'zod';
import { apiSocket } from './apiSocket';

export const HostReadProgressSchema = z.object({
    scannedEntries: z.number().int().nonnegative(),
    scannedDirs: z.number().int().nonnegative(),
    scannedFiles: z.number().int().nonnegative(),
    allocatedBytes: z.number().int().nonnegative(),
    apparentBytes: z.number().int().nonnegative(),
    unreadableCount: z.number().int().nonnegative(),
    skippedSymlinks: z.number().int().nonnegative(),
    skippedMountpoints: z.number().int().nonnegative(),
    elapsedMs: z.number().int().nonnegative(),
});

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

export const HostReadApprovalSchema = z.object({
    id: z.string(),
    workspaceId: z.string(),
    dotId: z.string(),
    dotName: z.string().optional(),
    sessionId: z.string(),
    workerID: z.string(),
    machineID: z.string(),
    machineName: z.string(),
    requestedPath: z.string(),
    canonicalDirectory: z.string(),
    operation: z.string(),
    ttlMs: z.number().int().positive(),
    status: z.enum(['pending', 'approved', 'denied', 'expired']),
    grantID: z.string().optional(),
    scanID: z.string().optional(),
    createdAt: z.string(),
    expiresAt: z.string(),
});

export const HostReadScanSchema = z.object({
    scanID: z.string(),
    grantID: z.string(),
    approvalId: z.string().optional(),
    dotId: z.string(),
    dotName: z.string().optional(),
    sessionId: z.string(),
    machineID: z.string(),
    machineName: z.string(),
    requestedPath: z.string(),
    canonicalDirectory: z.string(),
    status: z.enum(['queued', 'running', 'completed', 'cancelled', 'failed']),
    progress: HostReadProgressSchema,
    errorCode: z.string().optional(),
    delivered: z.boolean().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
    finishedAt: z.number().optional(),
});

export const HostReadListDataSchema = z.object({
    grants: z.array(HostReadGrantSchema),
    pendingApprovals: z.array(HostReadApprovalSchema),
    scans: z.array(HostReadScanSchema),
    controlWarning: z.string().optional(),
});

export type HostReadGrant = z.infer<typeof HostReadGrantSchema>;
export type HostReadApproval = z.infer<typeof HostReadApprovalSchema>;
export type HostReadScan = z.infer<typeof HostReadScanSchema>;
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
    | { action: 'approve'; dotId: string; approvalId: string; requestId: string; ttlMinutes?: number }
    | { action: 'deny'; dotId: string; approvalId: string; requestId: string }
    | { action: 'revoke'; grantID: string; dotId?: string; requestId: string }
    | { action: 'scan-status'; dotId: string; scanID: string }
    | { action: 'scan-cancel'; dotId: string; scanID: string; requestId: string };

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

export function approveDotHostRead(
    workspaceSessionId: string,
    input: { dotId: string; approvalId: string; requestId: string; ttlMinutes?: number },
) {
    return callHostReadRpc(
        workspaceSessionId,
        { action: 'approve', ...input },
        z.object({
            approval: HostReadApprovalSchema,
            grant: HostReadGrantSchema.optional(),
            scan: HostReadScanSchema.nullable().optional(),
            idempotent: z.boolean().optional(),
        }),
    );
}

export function denyDotHostRead(
    workspaceSessionId: string,
    input: { dotId: string; approvalId: string; requestId: string },
) {
    return callHostReadRpc(
        workspaceSessionId,
        { action: 'deny', ...input },
        z.object({ approval: HostReadApprovalSchema }),
    );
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

export function getDotHostScanStatus(workspaceSessionId: string, input: { dotId: string; scanID: string }) {
    return callHostReadRpc(
        workspaceSessionId,
        { action: 'scan-status', ...input },
        z.object({ scan: HostReadScanSchema }),
    );
}

export function cancelDotHostScan(workspaceSessionId: string, input: { dotId: string; scanID: string; requestId: string }) {
    return callHostReadRpc(
        workspaceSessionId,
        { action: 'scan-cancel', ...input },
        z.object({ scan: HostReadScanSchema }),
    );
}

export function formatHostReadBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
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
        host_read_invalid_request: '当前宿主尚不支持目录设置，请升级后重试。',
        host_read_transport_unconfirmed: '暂未收到宿主响应，请刷新核对状态，系统不会自动重复授权。',
        host_read_response_unconfirmed: '宿主响应格式未能确认，请刷新重试。',
        host_read_approval_not_found: '未找到该条授权申请，可能已失效。',
        host_read_approval_expired: '该授权卡片已超过 10 分钟有效期，请重新在对话中发起查询。',
        host_read_approval_already_denied: '该授权申请已拒绝。',
        host_read_approval_already_used: '该授权申请已生效，无需重复点击。',
        host_read_approval_not_pending: '该授权申请已处理或已过期。',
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
