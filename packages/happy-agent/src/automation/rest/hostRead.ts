import { assertDirectory, limited, readAccess, rememberRevocation, type DotAccess } from './dotAccess';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, readdir, realpath, readFile, readlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix, sep, win32 } from 'node:path';
import { z } from 'zod';
import { hash } from '../journal';
import type { Job } from './gateway';
import { isCanonicalDirectoryPath } from './pathUtils';
import { ApiError, directoryPath, identifier, type WorkerRegistration } from './schema';
import type { MetadataStore } from './store';

export const HOST_READ_OPERATIONS = ['fs.disk_usage'] as const;
export type HostReadOperation = (typeof HOST_READ_OPERATIONS)[number];

export const DEFAULT_HOST_READ_TTL_MS = 30 * 60 * 1000;
export const MIN_HOST_READ_TTL_MS = 1000;
export const MAX_HOST_READ_TTL_MS = 4 * 60 * 60 * 1000;

export const DEFAULT_SCAN_TOP_N = 20;
export const DEFAULT_SCAN_MAX_DEPTH = 12;
export const DEFAULT_SCAN_MAX_ENTRIES = 100_000;
export const DEFAULT_SCAN_MAX_DURATION_MS = 25_000;
export const MAX_SCAN_TOP_N = 50;
export const MAX_SCAN_DEPTH = 32;
export const MAX_SCAN_ENTRIES = 250_000;
export const MAX_SCAN_DURATION_MS = 60_000;

export const hostReadOperationSchema = z.enum(HOST_READ_OPERATIONS);
export const rawHostPathSchema = z.string().trim().min(1).max(4096)
    .refine(value => !/[\x00-\x1f\x7f]/.test(value), 'Path contains invalid control characters');

export const hostReadInspectRequestSchema = z.object({
    workerID: identifier,
    machineID: identifier,
    path: rawHostPathSchema,
}).strict();

export const hostReadGrantCreateSchema = z.object({
    workspaceId: z.string().uuid(),
    dotId: z.string().uuid(),
    workerID: identifier,
    machineID: identifier,
    directory: directoryPath,
    operations: z.array(hostReadOperationSchema).min(1).max(4).refine(list => new Set(list).size === list.length),
    expiresInMs: z.number().int().min(MIN_HOST_READ_TTL_MS).max(MAX_HOST_READ_TTL_MS).optional(),
    requestId: z.string().uuid().optional(),
}).strict();

export const hostReadGrantListQuerySchema = z.object({
    workspaceId: z.string().uuid().optional(),
    dotId: z.string().uuid().optional(),
    machineID: identifier.optional(),
    includeInactive: z.enum(['0', '1', 'false', 'true']).optional(),
}).strict();

export const hostReadGrantRevokeSchema = z.object({
    workspaceId: z.string().uuid().optional(),
    dotId: z.string().uuid().optional(),
}).strict();

export const hostReadScanStartSchema = z.object({
    workspaceId: z.string().uuid(),
    dotId: z.string().uuid(),
    grantID: z.string().uuid(),
    machineID: identifier,
    directory: directoryPath,
    topN: z.number().int().min(1).max(MAX_SCAN_TOP_N).default(DEFAULT_SCAN_TOP_N),
    maxDepth: z.number().int().min(1).max(MAX_SCAN_DEPTH).default(DEFAULT_SCAN_MAX_DEPTH),
    maxEntries: z.number().int().min(10).max(MAX_SCAN_ENTRIES).default(DEFAULT_SCAN_MAX_ENTRIES),
    maxDurationMs: z.number().int().min(200).max(MAX_SCAN_DURATION_MS).default(DEFAULT_SCAN_MAX_DURATION_MS),
    waitMs: z.number().int().min(0).max(5000).default(4000),
}).strict();

export const investigationSchema = hostReadScanStartSchema.omit({ grantID: true, directory: true })
    .extend({ workerID: identifier, path: rawHostPathSchema });
export const hostReadScanQuerySchema = z.object({
    workspaceId: z.string().uuid().optional(),
    dotId: z.string().uuid().optional(),
}).strict();

export const hostReadProgressSchema = z.object({
    scannedEntries: z.number().int().nonnegative(),
    scannedDirs: z.number().int().nonnegative(),
    scannedFiles: z.number().int().nonnegative(),
    allocatedBytes: z.number().int().nonnegative(),
    apparentBytes: z.number().int().nonnegative(),
    unreadableCount: z.number().int().nonnegative(),
    skippedSymlinks: z.number().int().nonnegative(),
    skippedMountpoints: z.number().int().nonnegative(),
    elapsedMs: z.number().int().nonnegative(),
}).strict();

export const hostReadTopEntrySchema = z.object({
    name: z.string().min(1).max(512),
    relativePath: z.string().min(1).max(1024),
    kind: z.enum(['directory', 'file', 'other']),
    allocatedBytes: z.number().int().nonnegative(),
    apparentBytes: z.number().int().nonnegative(),
    fileCount: z.number().int().nonnegative(),
    dirCount: z.number().int().nonnegative(),
    unreadableCount: z.number().int().nonnegative(),
    partial: z.boolean(),
    categoryHint: z.enum(['cache_or_temp', 'logs', 'general']),
}).strict();

export const hostReadScanResultDataSchema = z.object({
    canonicalDirectory: directoryPath,
    totalAllocatedBytes: z.number().int().nonnegative(),
    totalApparentBytes: z.number().int().nonnegative(),
    rootDirectFilesAllocatedBytes: z.number().int().nonnegative(),
    rootDirectFilesApparentBytes: z.number().int().nonnegative(),
    scannedEntries: z.number().int().nonnegative(),
    scannedDirs: z.number().int().nonnegative(),
    scannedFiles: z.number().int().nonnegative(),
    topEntries: z.array(hostReadTopEntrySchema).max(MAX_SCAN_TOP_N),
    totalTopItems: z.number().int().nonnegative(),
    unreadableCount: z.number().int().nonnegative(),
    unreadablePaths: z.array(z.string().max(1024)).max(50),
    skippedSymlinks: z.number().int().nonnegative(),
    skippedMountpoints: z.number().int().nonnegative(),
    skippedMountpointPaths: z.array(z.string().max(1024)).max(20),
    vanishedCount: z.number().int().nonnegative(),
    concurrentSwapCount: z.number().int().nonnegative(),
    depthLimitedDirs: z.number().int().nonnegative(),
    truncated: z.boolean(),
    truncationReason: z.enum(['max_entries', 'max_duration', 'max_depth', 'cancelled']).nullable(),
    oneFileSystem: z.literal(true),
    elapsedMs: z.number().int().nonnegative(),
    reclaimableBytes: z.null(),
    reclaimableStatus: z.literal('not_verified'),
    reclaimableNote: z.string().min(1).max(500),
}).strict();

export const workerHostReadCheckSchema = z.object({ jobID: identifier }).strict();
export const workerHostReadProgressSchema = z.object({
    jobID: identifier,
    progress: hostReadProgressSchema,
}).strict();
export const workerHostReadInspectResultSchema = z.object({
    canonicalDirectory: directoryPath.optional(),
    errorCode: z.enum([
        'DOT_DIRECTORY_DENIED', 'DOT_EXECUTOR_NOT_ISOLATED',
        'HOST_READ_INVALID_PATH',
        'HOST_READ_ROOT_FORBIDDEN',
        'HOST_READ_HOME_FORBIDDEN',
        'HOST_READ_SCOPE_FORBIDDEN',
        'DIRECTORY_NOT_FOUND',
        'NOT_A_DIRECTORY',
        'PERMISSION_DENIED',
        'DIRECTORY_UNAVAILABLE',
    ]).optional(),
}).strict();
export const workerHostReadResultSchema = z.object({
    jobID: identifier,
    kind: z.enum(['inspect', 'scan']),
    inspect: workerHostReadInspectResultSchema.optional(),
    scan: hostReadScanResultDataSchema.optional(),
    cancelled: z.boolean().optional(),
    error: z.enum([
        'DOT_DIRECTORY_DENIED', 'DOT_EXECUTOR_NOT_ISOLATED',
        'HOST_READ_INVALID_PATH',
        'HOST_READ_ROOT_FORBIDDEN',
        'HOST_READ_HOME_FORBIDDEN',
        'HOST_READ_SCOPE_FORBIDDEN',
        'HOST_READ_PATH_CHANGED',
        'DIRECTORY_NOT_FOUND',
        'NOT_A_DIRECTORY',
        'PERMISSION_DENIED',
        'DIRECTORY_UNAVAILABLE',
        'SCOPE_DENIED',
        'GRANT_REVOKED',
        'GRANT_EXPIRED',
        'SCAN_CANCELLED',
    ]).optional(),
}).strict();

export type HostReadProgress = z.infer<typeof hostReadProgressSchema>;
export type HostReadTopEntry = z.infer<typeof hostReadTopEntrySchema>;
export type HostReadScanResultData = z.infer<typeof hostReadScanResultDataSchema>;

export type HostReadGrant = {
    id: string;
    userID: string;
    workspaceId: string;
    dotId: string;
    workerID: string;
    machineID: string;
    workerFingerprint: string;
    canonicalDirectory: string;
    operations: HostReadOperation[];
    state: 'approved' | 'revoked';
    createdAt: number;
    expiresAt: number;
    revokedAt?: number;
    lastUsedAt?: number;
    requestId?: string;
};

export type HostReadGrantView = {
    id: string;
    workspaceId: string;
    dotId: string;
    workerID: string;
    machineID: string;
    canonicalDirectory: string;
    operations: HostReadOperation[];
    state: 'active' | 'expired' | 'revoked';
    createdAt: number;
    expiresAt: number;
    remainingMs: number;
    revokedAt?: number;
    lastUsedAt?: number;
};

export type HostReadInspectJob = Job & {
    command: {
        method: 'owner.host-read-inspect';
        access?: DotAccess;
        userID: string;
        machineID: string;
        path: string;
    };
};

export type HostReadScanJob = Job & {
    command: {
        method: 'owner.host-read-scan';
        access?: DotAccess;
        scanID: string;
        userID: string;
        workspaceId: string;
        dotId: string;
        machineID: string;
        grantID: string;
        grantDirectory: string;
        grantExpiresAt: number;
        directory: string;
        operation: HostReadOperation;
        topN: number;
        maxDepth: number;
        maxEntries: number;
        maxDurationMs: number;
    };
};

export type HostReadJob = HostReadInspectJob | HostReadScanJob;

export type HostReadScanRecord = {
    scanID: string;
    grantID: string;
    userID: string;
    workspaceId: string;
    dotId: string;
    workerID: string;
    machineID: string;
    directory: string;
    operation: HostReadOperation;
    status: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
    createdAt: number;
    updatedAt: number;
    finishedAt?: number;
    progress: HostReadProgress;
    result?: HostReadScanResultData;
    errorCode?: string;
};

const FORBIDDEN_POSIX_SUBTREES = ['/proc', '/sys', '/dev', '/etc', '/boot', '/root', '/run', '/var/run'] as const;
const FORBIDDEN_POSIX_EXACT = new Set(['/', '/home', '/Users', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/var', '/tmp']);
const FORBIDDEN_HOME_SUBDIRS = ['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config/happy-control'] as const;
const FORBIDDEN_WIN_SUBTREES = ['\\windows', '\\programdata', '\\system volume information'] as const;

const CACHE_NAME_RE = /(?:^|[-_.])(cache|caches|tmp|temp|trash|artifacts|build|dist|node_modules|__pycache__|\.vite|\.next)(?:$|[-_.])/i;
const LOG_NAME_RE = /(?:^|[-_.])(log|logs|journal|crash|dumps|traces)(?:$|[-_.])/i;

function classifyCategoryHint(name: string): 'cache_or_temp' | 'logs' | 'general' {
    if (CACHE_NAME_RE.test(name)) return 'cache_or_temp';
    if (LOG_NAME_RE.test(name)) return 'logs';
    return 'general';
}

function sameOrBeneathPosix(target: string, base: string): boolean {
    return target === base || target.startsWith(base + '/');
}

function sameOrBeneathWin(target: string, base: string): boolean {
    const t = target.toLowerCase();
    const b = base.toLowerCase();
    return t === b || t.startsWith(b + '\\');
}

export function pathWithinGrant(canonicalTarget: string, canonicalGrantDirectory: string): boolean {
    if (!isCanonicalDirectoryPath(canonicalTarget) || !isCanonicalDirectoryPath(canonicalGrantDirectory)) return false;
    if (canonicalGrantDirectory.startsWith('/')) {
        return sameOrBeneathPosix(canonicalTarget, canonicalGrantDirectory);
    }
    return sameOrBeneathWin(canonicalTarget, canonicalGrantDirectory);
}

function normalizeHomeDir(homeDir: string): string | null {
    try {
        const resolved = realpathSync(homeDir);
        return isCanonicalDirectoryPath(resolved) ? resolved : null;
    } catch {
        return isCanonicalDirectoryPath(homeDir) ? homeDir : null;
    }
}

export type HostReadPolicyVerdict =
    | { allowed: true }
    | { allowed: false; code: 'HOST_READ_INVALID_PATH' | 'HOST_READ_ROOT_FORBIDDEN' | 'HOST_READ_HOME_FORBIDDEN' | 'HOST_READ_SCOPE_FORBIDDEN' };

/**
 * Enforces minimum-scope host directory read-only policy on both Control and Worker.
 * Denies filesystem root, user home root itself, core OS directories, and known credential stores.
 */
export function evaluateHostReadPathPolicy(
    canonicalDirectory: string,
    options?: { homeDir?: string; extraForbiddenDirs?: readonly string[] },
): HostReadPolicyVerdict {
    if (canonicalDirectory === '/' || /^[A-Za-z]:\\?$/.test(canonicalDirectory)) {
        return { allowed: false, code: 'HOST_READ_ROOT_FORBIDDEN' };
    }
    if (!isCanonicalDirectoryPath(canonicalDirectory)) {
        return { allowed: false, code: 'HOST_READ_INVALID_PATH' };
    }

    if (canonicalDirectory.startsWith('/')) {
        if (FORBIDDEN_POSIX_EXACT.has(canonicalDirectory)) {
            return { allowed: false, code: 'HOST_READ_ROOT_FORBIDDEN' };
        }
        if (FORBIDDEN_POSIX_SUBTREES.some(root => sameOrBeneathPosix(canonicalDirectory, root))) {
            return { allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' };
        }
        const home = options?.homeDir ? normalizeHomeDir(options.homeDir) : null;
        if (home && canonicalDirectory === home) {
            return { allowed: false, code: 'HOST_READ_HOME_FORBIDDEN' };
        }
        if (home) {
            for (const sub of FORBIDDEN_HOME_SUBDIRS) {
                if (sameOrBeneathPosix(canonicalDirectory, posix.join(home, sub))) {
                    return { allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' };
                }
            }
        }
        for (const extra of options?.extraForbiddenDirs ?? []) {
            if (isCanonicalDirectoryPath(extra) && extra.startsWith('/') && sameOrBeneathPosix(canonicalDirectory, extra)) {
                return { allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' };
            }
        }
        return { allowed: true };
    }

    // Windows drive-letter canonical path
    const lowerNoDrive = canonicalDirectory.slice(2).toLowerCase();
    if (FORBIDDEN_WIN_SUBTREES.some(root => lowerNoDrive === root || lowerNoDrive.startsWith(root + '\\'))) {
        return { allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' };
    }
    const home = options?.homeDir ? normalizeHomeDir(options.homeDir) : null;
    if (home && canonicalDirectory.toLowerCase() === home.toLowerCase()) {
        return { allowed: false, code: 'HOST_READ_HOME_FORBIDDEN' };
    }
    if (home && !home.startsWith('/')) {
        for (const sub of FORBIDDEN_HOME_SUBDIRS) {
            const subPath = win32.join(home, sub.replace(/\//g, '\\'));
            if (sameOrBeneathWin(canonicalDirectory, subPath)) {
                return { allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' };
            }
        }
    }
    for (const extra of options?.extraForbiddenDirs ?? []) {
        if (isCanonicalDirectoryPath(extra) && !extra.startsWith('/') && sameOrBeneathWin(canonicalDirectory, extra)) {
            return { allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' };
        }
    }
    return { allowed: true };
}

export function expandRawHostPath(rawPath: string, homeDir: string): string {
    const trimmed = rawHostPathSchema.parse(rawPath);
    if (trimmed === '~') return homeDir;
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
        const rest = trimmed.slice(2);
        return homeDir.startsWith('/') ? posix.join(homeDir, rest.replace(/\\/g, '/')) : win32.join(homeDir, rest.replace(/\//g, '\\'));
    }
    if (trimmed.startsWith('/')) {
        if (trimmed.includes('\\')) throw new ApiError('HOST_READ_INVALID_PATH', 400);
        return posix.normalize(trimmed).replace(/\/+$/, '') || '/';
    }
    if (/^[A-Za-z]:\\/.test(trimmed)) {
        if (trimmed.includes('/')) throw new ApiError('HOST_READ_INVALID_PATH', 400);
        const normalized = win32.normalize(trimmed);
        return normalized.length > 3 ? normalized.replace(/\\+$/, '') : normalized;
    }
    throw new ApiError('HOST_READ_INVALID_PATH', 400);
}

function defaultExtraForbiddenDirs(): string[] {
    const dirs: string[] = [];
    const happyHome = process.env.HAPPY_HOME_DIR;
    if (happyHome) {
        try {
            const resolved = realpathSync(happyHome);
            if (isCanonicalDirectoryPath(resolved)) dirs.push(resolved);
        } catch {
            if (isCanonicalDirectoryPath(happyHome)) dirs.push(happyHome);
        }
    }
    return dirs;
}

export function inspectWorkerHostPath(
    registration: WorkerRegistration,
    job: HostReadInspectJob,
    now = Date.now,
    options?: { homeDir?: string; extraForbiddenDirs?: readonly string[] },
): { canonicalDirectory: string } {
    if (job.workerID !== registration.id || job.command.userID !== registration.userID
        || job.command.machineID !== registration.machineID || job.deadline <= now()) {
        throw new ApiError('SCOPE_DENIED', 403);
    }
    const home = options?.homeDir ?? homedir();
    const expanded = expandRawHostPath(job.command.path, home);
    const extraForbiddenDirs = options?.extraForbiddenDirs ?? defaultExtraForbiddenDirs();

    // Pre-check raw normalized path before hitting filesystem for obvious roots like "/" or "~"
    const preVerdict = evaluateHostReadPathPolicy(expanded, { homeDir: home, extraForbiddenDirs });
    if (!preVerdict.allowed) {
        throw new ApiError(preVerdict.code, 403);
    }

    const access = job.command.access;
    if (access && limited(access)) {
        assertDirectory(access, expanded);
        if (process.platform !== 'linux') throw new ApiError('DOT_EXECUTOR_NOT_ISOLATED', 403);
        if (job.command.path.split(/[\\/]/).includes('..')) throw new ApiError('DOT_DIRECTORY_DENIED', 403);
    }
    let canonical: string;
    try {
        canonical = realpathSync(expanded);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') throw new ApiError('DIRECTORY_NOT_FOUND', 404);
        if (code === 'EACCES' || code === 'EPERM') throw new ApiError('PERMISSION_DENIED', 403);
        throw new ApiError('DIRECTORY_UNAVAILABLE', 403);
    }

    if (access && limited(access) && canonical !== expanded) throw new ApiError('DOT_DIRECTORY_DENIED', 403);
    const postVerdict = evaluateHostReadPathPolicy(canonical, { homeDir: home, extraForbiddenDirs });
    if (!postVerdict.allowed) {
        throw new ApiError(postVerdict.code, 403);
    }

    let stat;
    try {
        stat = lstatSync(canonical);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') throw new ApiError('DIRECTORY_NOT_FOUND', 404);
        if (code === 'EACCES' || code === 'EPERM') throw new ApiError('PERMISSION_DENIED', 403);
        throw new ApiError('DIRECTORY_UNAVAILABLE', 403);
    }
    if (!stat.isDirectory()) {
        throw new ApiError('NOT_A_DIRECTORY', 400);
    }

    return { canonicalDirectory: canonical };
}

type TopBucket = {
    name: string;
    relativePath: string;
    kind: 'directory' | 'file' | 'other';
    allocatedBytes: number;
    apparentBytes: number;
    fileCount: number;
    dirCount: number;
    unreadableCount: number;
    partial: boolean;
};

export type WorkerScanHooks = {
    signal?: AbortSignal;
    now?: () => number;
    homeDir?: string;
    extraForbiddenDirs?: readonly string[];
    batchSize?: number;
    progressIntervalMs?: number;
    reportProgress?: (progress: HostReadProgress) => Promise<{ active: boolean; reason?: 'CANCELLED' | 'GRANT_REVOKED' | 'GRANT_EXPIRED' }>;
    onDirectoryVisited?: (dirPath: string) => Promise<void> | void;
};

function allocatedBytesFromStat(st: { blocks?: number; size: number }): number {
    if (typeof st.blocks === 'number' && Number.isFinite(st.blocks) && st.blocks >= 0) {
        return Math.trunc(st.blocks * 512);
    }
    return Math.max(0, Math.trunc(st.size));
}

function buildReclaimableNote(): string {
    return '本次调查仅统计目录与文件的实际磁盘占用与逻辑大小（元数据只读），未读取文件正文，也未检查进程占用或业务依赖；占用容量不等同于可直接删除的可释放容量，此次未清理任何数据。';
}

/**
 * Strictly metadata-only, bounded, one-filesystem, symlink-safe, TOCTOU-checked disk usage scanner.
 * Never reads file contents, never spawns shell commands, and never mutates the filesystem.
 */
export async function scanWorkerDiskUsage(
    registration: WorkerRegistration,
    job: HostReadScanJob,
    hooks: WorkerScanHooks = {},
): Promise<{ data: HostReadScanResultData; cancelled: boolean }> {
    const now = hooks.now ?? Date.now;
    const cmd = job.command;
    if (job.workerID !== registration.id || cmd.userID !== registration.userID || cmd.machineID !== registration.machineID
        || job.deadline <= now() || cmd.operation !== 'fs.disk_usage') {
        throw new ApiError('SCOPE_DENIED', 403);
    }
    if (cmd.grantExpiresAt <= now()) {
        throw new ApiError('GRANT_EXPIRED', 403);
    }

    const home = hooks.homeDir ?? homedir();
    const extraForbiddenDirs = hooks.extraForbiddenDirs ?? defaultExtraForbiddenDirs();
    const restricted = cmd.access && limited(cmd.access);
    if (restricted) {
        if (process.platform !== 'linux') throw new ApiError('DOT_EXECUTOR_NOT_ISOLATED', 403);
        assertDirectory(cmd.access!, cmd.directory);
    }
    const grantVerdict = evaluateHostReadPathPolicy(cmd.grantDirectory, { homeDir: home, extraForbiddenDirs });
    if (!grantVerdict.allowed) throw new ApiError(grantVerdict.code, 403);
    const targetVerdict = evaluateHostReadPathPolicy(cmd.directory, { homeDir: home, extraForbiddenDirs });
    if (!targetVerdict.allowed) throw new ApiError(targetVerdict.code, 403);
    if (!pathWithinGrant(cmd.directory, cmd.grantDirectory)) {
        throw new ApiError('SCOPE_DENIED', 403);
    }

    // Verify canonical directory hasn't changed or turned into a symlink escaping the grant
    let resolvedRoot: string;
    try {
        resolvedRoot = await realpath(cmd.directory);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') throw new ApiError('DIRECTORY_NOT_FOUND', 404);
        if (code === 'EACCES' || code === 'EPERM') throw new ApiError('PERMISSION_DENIED', 403);
        throw new ApiError('DIRECTORY_UNAVAILABLE', 403);
    }
    if (resolvedRoot !== cmd.directory || !pathWithinGrant(resolvedRoot, cmd.grantDirectory)) {
        throw new ApiError('HOST_READ_PATH_CHANGED', 403);
    }

    const openFlags = fsConstants.O_RDONLY
        | (fsConstants.O_DIRECTORY ?? 0)
        | (fsConstants.O_NOFOLLOW ?? 0);

    // Only enumerate directories through the verified open handle on Linux.
    // Mount IDs also distinguish bind mounts on the same device.
    const mountID = async (fd: number) => {
        const info = await readFile('/proc/self/fdinfo/' + fd, 'utf8');
        const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
        if (!id) throw new ApiError('DOT_EXECUTOR_NOT_ISOLATED', 403);
        return id;
    };
    let rootMount: string | undefined;
    let rootDev: number;
    let rootIno: number;
    {
        let rootHandle;
        try {
            rootHandle = await open(resolvedRoot, openFlags);
            const rootStat = await rootHandle.stat();
            if (!rootStat.isDirectory()) throw new ApiError('NOT_A_DIRECTORY', 400);
            if (restricted) {
                if (await readlink('/proc/self/fd/' + rootHandle.fd) !== resolvedRoot) throw new ApiError('HOST_READ_PATH_CHANGED', 403);
                rootMount = await mountID(rootHandle.fd);
                const allowed = cmd.access!.roots?.find(root => pathWithinGrant(resolvedRoot, root));
                if (allowed && allowed !== resolvedRoot) {
                    const base = await open(allowed, openFlags);
                    try {
                        if (await readlink('/proc/self/fd/' + base.fd) !== allowed || await mountID(base.fd) !== rootMount)
                            throw new ApiError('DOT_DIRECTORY_DENIED', 403);
                    } finally { await base.close(); }
                }
            }
            rootDev = rootStat.dev;
            rootIno = rootStat.ino;
        } catch (error) {
            if (error instanceof ApiError) throw error;
            const code = (error as NodeJS.ErrnoException)?.code;
            if (code === 'ELOOP' || code === 'ENOTDIR') throw new ApiError('HOST_READ_PATH_CHANGED', 403);
            if (code === 'ENOENT') throw new ApiError('DIRECTORY_NOT_FOUND', 404);
            if (code === 'EACCES' || code === 'EPERM') throw new ApiError('PERMISSION_DENIED', 403);
            throw new ApiError('DIRECTORY_UNAVAILABLE', 403);
        } finally {
            await rootHandle?.close().catch(() => {});
        }
    }

    const startedAt = now();
    const batchSize = Math.max(1, hooks.batchSize ?? 250);
    const progressIntervalMs = Math.max(50, hooks.progressIntervalMs ?? 350);
    let lastProgressAt = startedAt;
    let sinceLastCheck = 0;

    let totalAllocatedBytes = 0;
    let totalApparentBytes = 0;
    let rootDirectFilesAllocatedBytes = 0;
    let rootDirectFilesApparentBytes = 0;
    let scannedEntries = 0;
    let scannedDirs = 0;
    let scannedFiles = 0;
    let unreadableCount = 0;
    const unreadablePaths: string[] = [];
    let skippedSymlinks = 0;
    let skippedMountpoints = 0;
    const skippedMountpointPaths: string[] = [];
    let vanishedCount = 0;
    let concurrentSwapCount = 0;
    let depthLimitedDirs = 0;
    let truncated = false;
    let truncationReason: HostReadScanResultData['truncationReason'] = null;
    let cancelled = false;
    let stopTraversal = false;

    const seenInodes = new Set<string>();
    const topBuckets = new Map<string, TopBucket>();

    const recordUnreadable = (relPath: string, bucket?: TopBucket) => {
        unreadableCount++;
        if (unreadablePaths.length < 50) unreadablePaths.push(relPath);
        if (bucket) {
            bucket.unreadableCount++;
            bucket.partial = true;
        }
    };

    const currentProgress = (): HostReadProgress => ({
        scannedEntries,
        scannedDirs,
        scannedFiles,
        allocatedBytes: totalAllocatedBytes,
        apparentBytes: totalApparentBytes,
        unreadableCount,
        skippedSymlinks,
        skippedMountpoints,
        elapsedMs: Math.max(0, now() - startedAt),
    });

    const verifyRootUnchanged = async () => {
        if (cmd.grantExpiresAt <= now()) throw new ApiError('GRANT_EXPIRED', 403);
        let st;
        let currentReal;
        try {
            [st, currentReal] = await Promise.all([lstat(resolvedRoot), realpath(resolvedRoot)]);
        } catch {
            throw new ApiError('HOST_READ_PATH_CHANGED', 403);
        }
        if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== rootDev || st.ino !== rootIno || currentReal !== resolvedRoot) {
            throw new ApiError('HOST_READ_PATH_CHANGED', 403);
        }
    };

    const maybeYieldAndCheck = async (force = false): Promise<boolean> => {
        const currentTime = now();
        if (!force && sinceLastCheck < batchSize && currentTime - lastProgressAt < progressIntervalMs) {
            return true;
        }
        sinceLastCheck = 0;
        lastProgressAt = currentTime;

        await verifyRootUnchanged();

        if (hooks.signal?.aborted) {
            cancelled = true;
            truncated = true;
            truncationReason = 'cancelled';
            stopTraversal = true;
            return false;
        }

        if (hooks.reportProgress) {
            const status = await hooks.reportProgress(currentProgress());
            if (!status.active) {
                if (status.reason === 'GRANT_REVOKED') throw new ApiError('GRANT_REVOKED', 403);
                if (status.reason === 'GRANT_EXPIRED') throw new ApiError('GRANT_EXPIRED', 403);
                cancelled = true;
                truncated = true;
                truncationReason = 'cancelled';
                stopTraversal = true;
                return false;
            }
        }

        if (currentTime - startedAt >= cmd.maxDurationMs) {
            truncated = true;
            truncationReason ??= 'max_duration';
            stopTraversal = true;
            return false;
        }
        if (scannedEntries >= cmd.maxEntries) {
            truncated = true;
            truncationReason ??= 'max_entries';
            stopTraversal = true;
            return false;
        }

        await new Promise<void>(resolve => setImmediate(resolve));
        return true;
    };

    type QueueDir = {
        absPath: string;
        relPath: string;
        topKey: string | null;
        depth: number;
        expectedDev: number;
        expectedIno: number;
    };

    const stack: QueueDir[] = [{
        absPath: resolvedRoot,
        relPath: '.',
        topKey: null,
        depth: 0,
        expectedDev: rootDev,
        expectedIno: rootIno,
    }];

    while (stack.length > 0) {
        const dir = stack.pop()!;
        const bucket = dir.topKey ? topBuckets.get(dir.topKey) : undefined;

        if (!(await maybeYieldAndCheck(false))) break;

        if (hooks.onDirectoryVisited) {
            await hooks.onDirectoryVisited(dir.absPath);
        }

        // Open directory with O_NOFOLLOW | O_DIRECTORY and verify (dev, ino) to defeat symlink/directory swap races
        let handle;
        try {
            let dirStat;
            try {
                handle = await open(dir.absPath, openFlags);
                dirStat = await handle.stat();
            } catch (error) {
                const code = (error as NodeJS.ErrnoException)?.code;
                if (code === 'EACCES' || code === 'EPERM') {
                    recordUnreadable(dir.relPath, bucket);
                    continue;
                }
                if (code === 'ENOENT') {
                    vanishedCount++;
                    continue;
                }
                if (code === 'ELOOP' || code === 'ENOTDIR') {
                    if (dir.depth === 0) throw new ApiError('HOST_READ_PATH_CHANGED', 403);
                    concurrentSwapCount++;
                    skippedSymlinks++;
                    if (bucket) bucket.partial = true;
                    continue;
                }
                recordUnreadable(dir.relPath, bucket);
                continue;
            }

            if (!dirStat.isDirectory() || dirStat.dev !== rootDev || dirStat.ino !== dir.expectedIno) {
                if (dir.depth === 0) throw new ApiError('HOST_READ_PATH_CHANGED', 403);
                if (dirStat.dev !== rootDev) {
                    skippedMountpoints++;
                    if (skippedMountpointPaths.length < 20) skippedMountpointPaths.push(dir.relPath);
                } else {
                    concurrentSwapCount++;
                }
                if (bucket) bucket.partial = true;
                continue;
            }

            const pinned = process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : dir.absPath;
            if (restricted && (await readlink(pinned) !== dir.absPath || await mountID(handle.fd) !== rootMount)) {
                if (dir.depth === 0) throw new ApiError('HOST_READ_PATH_CHANGED', 403);
                skippedMountpoints++;
                if (bucket) bucket.partial = true;
                continue;
            }
            let entries: string[];
            try {
                entries = await readdir(pinned);
                // Re-verify directory identity right after readdir to detect mid-read swap
                const afterStat = await lstat(dir.absPath);
                if (afterStat.isSymbolicLink() || afterStat.dev !== rootDev || afterStat.ino !== dir.expectedIno) {
                    if (dir.depth === 0) throw new ApiError('HOST_READ_PATH_CHANGED', 403);
                    concurrentSwapCount++;
                    if (bucket) bucket.partial = true;
                    continue;
                }
            } catch (error) {
                if (error instanceof ApiError) throw error;
                const code = (error as NodeJS.ErrnoException)?.code;
                if (code === 'EACCES' || code === 'EPERM') {
                    recordUnreadable(dir.relPath, bucket);
                    continue;
                }
                if (code === 'ENOENT') {
                    vanishedCount++;
                    continue;
                }
                recordUnreadable(dir.relPath, bucket);
                continue;
            }

            for (const name of entries) {
                if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
                    continue;
                }
                const childAbs = join(dir.absPath, name);
                const childRel = dir.relPath === '.' ? name : `${dir.relPath}/${name}`;
                const topKey = dir.topKey ?? name;

                if (!evaluateHostReadPathPolicy(childAbs, { homeDir: home, extraForbiddenDirs }).allowed) {
                    recordUnreadable(childRel, topBuckets.get(topKey));
                    continue;
                }
                let childStat;
                try {
                    childStat = await lstat(join(pinned, name));
                } catch (error) {
                    const code = (error as NodeJS.ErrnoException)?.code;
                    if (code === 'EACCES' || code === 'EPERM') {
                        let b = topBuckets.get(topKey);
                        if (!b && dir.depth === 0) {
                            b = { name, relativePath: childRel, kind: 'other', allocatedBytes: 0, apparentBytes: 0, fileCount: 0, dirCount: 0, unreadableCount: 0, partial: true };
                            topBuckets.set(topKey, b);
                        }
                        recordUnreadable(childRel, b);
                        continue;
                    }
                    if (code === 'ENOENT') {
                        vanishedCount++;
                        continue;
                    }
                    recordUnreadable(childRel, bucket);
                    continue;
                }

                scannedEntries++;
                sinceLastCheck++;

                if (childStat.isSymbolicLink()) {
                    skippedSymlinks++;
                    continue;
                }

                if (childStat.dev !== rootDev) {
                    skippedMountpoints++;
                    if (skippedMountpointPaths.length < 20) skippedMountpointPaths.push(childRel);
                    const b = topBuckets.get(topKey);
                    if (b) b.partial = true;
                    continue;
                }

                let targetBucket = topBuckets.get(topKey);
                if (!targetBucket) {
                    targetBucket = {
                        name: topKey,
                        relativePath: topKey,
                        kind: childStat.isDirectory() ? 'directory' : childStat.isFile() ? 'file' : 'other',
                        allocatedBytes: 0,
                        apparentBytes: 0,
                        fileCount: 0,
                        dirCount: 0,
                        unreadableCount: 0,
                        partial: false,
                    };
                    topBuckets.set(topKey, targetBucket);
                }

                if (childStat.isDirectory()) {
                    scannedDirs++;
                    targetBucket.dirCount++;
                    const dirAlloc = allocatedBytesFromStat(childStat);
                    totalAllocatedBytes += dirAlloc;
                    targetBucket.allocatedBytes += dirAlloc;

                    if (dir.depth + 1 <= cmd.maxDepth) {
                        stack.push({
                            absPath: childAbs,
                            relPath: childRel,
                            topKey,
                            depth: dir.depth + 1,
                            expectedDev: childStat.dev,
                            expectedIno: childStat.ino,
                        });
                    } else {
                        depthLimitedDirs++;
                        truncated = true;
                        truncationReason ??= 'max_depth';
                        targetBucket.partial = true;
                    }
                } else if (childStat.isFile()) {
                    scannedFiles++;
                    targetBucket.fileCount++;
                    let duplicateHardlink = false;
                    if (childStat.nlink > 1) {
                        const inodeKey = `${childStat.dev}:${childStat.ino}`;
                        if (seenInodes.has(inodeKey)) duplicateHardlink = true;
                        else seenInodes.add(inodeKey);
                    }
                    if (!duplicateHardlink) {
                        const alloc = allocatedBytesFromStat(childStat);
                        const apparent = Math.max(0, Math.trunc(childStat.size));
                        totalAllocatedBytes += alloc;
                        totalApparentBytes += apparent;
                        targetBucket.allocatedBytes += alloc;
                        targetBucket.apparentBytes += apparent;
                        if (dir.depth === 0) {
                            rootDirectFilesAllocatedBytes += alloc;
                            rootDirectFilesApparentBytes += apparent;
                        }
                    }
                }

                if (scannedEntries >= cmd.maxEntries) {
                    truncated = true;
                    truncationReason ??= 'max_entries';
                    stopTraversal = true;
                    targetBucket.partial = true;
                    break;
                }
                if (!(await maybeYieldAndCheck(false))) break;
            }

        } finally {
            await handle?.close();
        }
        if (stopTraversal) {
            break;
        }
    }

    // Final root integrity and grant freshness verification before returning any data
    await verifyRootUnchanged();
    if (!cancelled && hooks.reportProgress) {
        const finalCheck = await hooks.reportProgress(currentProgress());
        if (!finalCheck.active) {
            if (finalCheck.reason === 'GRANT_REVOKED') throw new ApiError('GRANT_REVOKED', 403);
            if (finalCheck.reason === 'GRANT_EXPIRED') throw new ApiError('GRANT_EXPIRED', 403);
            cancelled = true;
            truncated = true;
            truncationReason = 'cancelled';
        }
    }

    const sortedTop: HostReadTopEntry[] = [...topBuckets.values()]
        .sort((a, b) => (b.allocatedBytes - a.allocatedBytes)
            || (b.apparentBytes - a.apparentBytes)
            || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .slice(0, cmd.topN)
        .map(item => ({
            name: item.name,
            relativePath: item.relativePath,
            kind: item.kind,
            allocatedBytes: item.allocatedBytes,
            apparentBytes: item.apparentBytes,
            fileCount: item.fileCount,
            dirCount: item.dirCount,
            unreadableCount: item.unreadableCount,
            partial: item.partial,
            categoryHint: classifyCategoryHint(item.name),
        }));

    const data: HostReadScanResultData = {
        canonicalDirectory: resolvedRoot,
        totalAllocatedBytes,
        totalApparentBytes,
        rootDirectFilesAllocatedBytes,
        rootDirectFilesApparentBytes,
        scannedEntries,
        scannedDirs,
        scannedFiles,
        topEntries: sortedTop,
        totalTopItems: topBuckets.size,
        unreadableCount,
        unreadablePaths,
        skippedSymlinks,
        skippedMountpoints,
        skippedMountpointPaths,
        vanishedCount,
        concurrentSwapCount,
        depthLimitedDirs,
        truncated,
        truncationReason,
        oneFileSystem: true,
        elapsedMs: Math.max(0, now() - startedAt),
        reclaimableBytes: null,
        reclaimableStatus: 'not_verified',
        reclaimableNote: buildReclaimableNote(),
    };

    return { data, cancelled };
}

type PendingInspect = {
    job: HostReadInspectJob;
    delivered: boolean;
    resolve: (result: { canonicalDirectory: string }) => void;
    reject: (error: ApiError) => void;
    timer: ReturnType<typeof setTimeout>;
};

type ActiveScanEntry = {
    ownerScan?: HostReadGrant;
    job: HostReadScanJob;
    record: HostReadScanRecord;
    delivered: boolean;
    cancelled: boolean;
    cancelReason?: 'CANCELLED' | 'GRANT_REVOKED' | 'GRANT_EXPIRED';
    waiters: Array<() => void>;
    timer: ReturnType<typeof setTimeout>;
};

/**
 * Control-plane manager for owner-authenticated, scoped, temporary host directory read-only grants and bounded scans.
 */
export class HostReadManager {
    private pendingInspects = new Map<string, PendingInspect>();
    private activeScans = new Map<string, ActiveScanEntry>();
    private scanHistory = new Map<string, HostReadScanRecord>();

    constructor(
        private store: MetadataStore,
        private now: () => number = Date.now,
        private inspectTimeoutMs = 8000,
    ) {}

    private grantKey(grantID: string): string {
        return `host-read:${grantID}`;
    }

    private allGrants(): HostReadGrant[] {
        return this.store.list<HostReadGrant>('host-read:');
    }

    grantView(grant: HostReadGrant): HostReadGrantView {
        const currentTime = this.now();
        const state: HostReadGrantView['state'] = grant.state === 'revoked'
            ? 'revoked'
            : grant.expiresAt <= currentTime
                ? 'expired'
                : 'active';
        return {
            id: grant.id,
            workspaceId: grant.workspaceId,
            dotId: grant.dotId,
            workerID: grant.workerID,
            machineID: grant.machineID,
            canonicalDirectory: grant.canonicalDirectory,
            operations: [...grant.operations],
            state,
            createdAt: grant.createdAt,
            expiresAt: grant.expiresAt,
            remainingMs: state === 'active' ? Math.max(0, grant.expiresAt - currentTime) : 0,
            ...(grant.revokedAt !== undefined ? { revokedAt: grant.revokedAt } : {}),
            ...(grant.lastUsedAt !== undefined ? { lastUsedAt: grant.lastUsedAt } : {}),
        };
    }

    async inspectPath(worker: WorkerRegistration, userID: string, rawPath: string, access?: DotAccess): Promise<{ canonicalDirectory: string }> {
        if (worker.userID !== userID) throw new ApiError('SCOPE_DENIED', 403);
        if (this.pendingInspects.size >= 32) throw new ApiError('RATE_LIMITED', 429);
        const path = rawHostPathSchema.parse(rawPath);
        const id = randomUUID();
        return new Promise<{ canonicalDirectory: string }>((resolve, reject) => {
            const job: HostReadInspectJob = {
                id,
                workerID: worker.id,
                grantID: 'owner-host-read-inspect',
                deadline: this.now() + this.inspectTimeoutMs,
                command: { method: 'owner.host-read-inspect', userID, machineID: worker.machineID, path, ...(access && { access }) },
            };
            const timer = setTimeout(() => {
                this.pendingInspects.delete(id);
                reject(new ApiError('WORKER_UNAVAILABLE', 503));
            }, this.inspectTimeoutMs);
            this.pendingInspects.set(id, { job, delivered: false, resolve, reject, timer });
        });
    }

    createGrant(
        userID: string,
        worker: WorkerRegistration,
        input: z.infer<typeof hostReadGrantCreateSchema>,
    ): HostReadGrantView {
        if (worker.userID !== userID || worker.id !== input.workerID || worker.machineID !== input.machineID) {
            throw new ApiError('SCOPE_DENIED', 403);
        }
        const policy = evaluateHostReadPathPolicy(input.directory);
        if (!policy.allowed) throw new ApiError(policy.code, 403);

        const currentTime = this.now();
        const existingGrants = this.allGrants();
        if (input.requestId) {
            const replayed = existingGrants.find(g => g.userID === userID && g.requestId === input.requestId);
            if (replayed) {
                if (replayed.workspaceId !== input.workspaceId || replayed.dotId !== input.dotId
                    || replayed.workerID !== worker.id || replayed.machineID !== worker.machineID
                    || replayed.canonicalDirectory !== input.directory) {
                    throw new ApiError('REQUEST_ID_CONFLICT', 409);
                }
                return this.grantView(replayed);
            }
        }

        const ttlMs = Math.min(MAX_HOST_READ_TTL_MS, Math.max(MIN_HOST_READ_TTL_MS, input.expiresInMs ?? DEFAULT_HOST_READ_TTL_MS));
        const grant: HostReadGrant = {
            id: randomUUID(),
            userID,
            workspaceId: input.workspaceId,
            dotId: input.dotId,
            workerID: worker.id,
            machineID: worker.machineID,
            workerFingerprint: hash(worker.publicKey),
            canonicalDirectory: input.directory,
            operations: [...input.operations],
            state: 'approved',
            createdAt: currentTime,
            expiresAt: currentTime + ttlMs,
            ...(input.requestId ? { requestId: input.requestId } : {}),
        };
        this.store.set(this.grantKey(grant.id), grant);
        return this.grantView(grant);
    }

    listGrants(userID: string, query?: z.infer<typeof hostReadGrantListQuerySchema>): HostReadGrantView[] {
        const includeInactive = query?.includeInactive === undefined || query.includeInactive === '1' || query.includeInactive === 'true';
        return this.allGrants()
            .filter(g => g.userID === userID
                && (!query?.workspaceId || g.workspaceId === query.workspaceId)
                && (!query?.dotId || g.dotId === query.dotId)
                && (!query?.machineID || g.machineID === query.machineID))
            .map(g => this.grantView(g))
            .filter(view => includeInactive || view.state === 'active')
            .sort((a, b) => b.createdAt - a.createdAt);
    }

    revokeGrant(userID: string, grantID: string, scope?: z.infer<typeof hostReadGrantRevokeSchema>): HostReadGrantView {
        const grant = this.store.get<HostReadGrant>(this.grantKey(grantID));
        if (!grant || grant.userID !== userID
            || (scope?.workspaceId && grant.workspaceId !== scope.workspaceId)
            || (scope?.dotId && grant.dotId !== scope.dotId)) {
            throw new ApiError('NOT_FOUND', 404);
        }
        if (grant.state !== 'revoked') {
            rememberRevocation(this.store, userID, grant, grant.canonicalDirectory);
            grant.state = 'revoked';
            grant.revokedAt = this.now();
            this.store.set(this.grantKey(grant.id), grant);
        }
        for (const entry of this.activeScans.values()) {
            if (entry.record.grantID === grant.id) {
                this.markScanCancelled(entry, 'GRANT_REVOKED');
            }
        }
        return this.grantView(grant);
    }

    assertGrantActive(
        userID: string,
        input: { grantID: string; workspaceId: string; dotId: string; machineID: string; directory: string; operation: HostReadOperation },
    ): HostReadGrant {
        const grant = this.store.get<HostReadGrant>(this.grantKey(input.grantID));
        if (!grant || grant.userID !== userID) throw new ApiError('SCOPE_DENIED', 403);
        if (grant.state === 'revoked') throw new ApiError('GRANT_REVOKED', 403);
        if (grant.expiresAt <= this.now()) throw new ApiError('GRANT_EXPIRED', 403);
        if (grant.workspaceId !== input.workspaceId || grant.dotId !== input.dotId
            || grant.machineID !== input.machineID
            || !grant.operations.includes(input.operation)
            || !pathWithinGrant(input.directory, grant.canonicalDirectory)) {
            throw new ApiError('SCOPE_DENIED', 403);
        }
        const policy = evaluateHostReadPathPolicy(input.directory);
        if (!policy.allowed) throw new ApiError(policy.code, 403);
        return grant;
    }

    private activeGrantForScan(
        userID: string,
        worker: WorkerRegistration,
        input: { grantID: string; workspaceId: string; dotId: string; machineID: string; directory: string; operation: HostReadOperation },
    ): HostReadGrant {
        const grant = this.assertGrantActive(userID, input);
        if (grant.workerID !== worker.id || worker.machineID !== input.machineID || worker.userID !== userID
            || grant.workerFingerprint !== hash(worker.publicKey)) {
            throw new ApiError('SCOPE_DENIED', 403);
        }
        return grant;
    }

    async investigate(userID: string, worker: WorkerRegistration, input: z.infer<typeof investigationSchema>) {
        const access = readAccess(this.store, userID, input);
        const { canonicalDirectory } = await this.inspectPath(worker, userID, input.path, access);
        if (readAccess(this.store, userID, input).revision !== access.revision) throw new ApiError('DOT_ACCESS_CHANGED', 409);
        assertDirectory(access, canonicalDirectory);
        // One bounded job. No bearer, reusable grant, approval or credential is persisted.
        const now = this.now();
        const grant: HostReadGrant = {
            id: randomUUID(), userID, workspaceId: input.workspaceId, dotId: input.dotId, workerID: worker.id,
            machineID: worker.machineID, workerFingerprint: hash(worker.publicKey), canonicalDirectory,
            operations: ['fs.disk_usage'], state: 'approved', createdAt: now, expiresAt: now + input.maxDurationMs + 15000,
        };
        return this.startScan(userID, worker, { ...input, grantID: grant.id, directory: canonicalDirectory }, grant);
    }

    async startScan(
        userID: string,
        worker: WorkerRegistration,
        input: z.infer<typeof hostReadScanStartSchema>,
        ownerScan?: HostReadGrant,
    ): Promise<HostReadScanRecord> {
        if (this.activeScans.size >= 16) throw new ApiError('RATE_LIMITED', 429);
        const access = readAccess(this.store, userID, input);
        assertDirectory(access, input.directory);
        const grant = ownerScan ?? this.activeGrantForScan(userID, worker, {
            grantID: input.grantID,
            workspaceId: input.workspaceId,
            dotId: input.dotId,
            machineID: input.machineID,
            directory: input.directory,
            operation: 'fs.disk_usage',
        });

        const currentTime = this.now();
        grant.lastUsedAt = currentTime;
        if (!ownerScan) this.store.set(this.grantKey(grant.id), grant);

        const scanID = randomUUID();
        const deadline = currentTime + input.maxDurationMs + 15_000;
        const job: HostReadScanJob = {
            id: scanID,
            workerID: worker.id,
            grantID: grant.id,
            deadline,
            command: {
                method: 'owner.host-read-scan', access,
                scanID,
                userID,
                workspaceId: input.workspaceId,
                dotId: input.dotId,
                machineID: worker.machineID,
                grantID: grant.id,
                grantDirectory: grant.canonicalDirectory,
                grantExpiresAt: grant.expiresAt,
                directory: input.directory,
                operation: 'fs.disk_usage',
                topN: input.topN,
                maxDepth: input.maxDepth,
                maxEntries: input.maxEntries,
                maxDurationMs: input.maxDurationMs,
            },
        };
        const record: HostReadScanRecord = {
            scanID,
            grantID: grant.id,
            userID,
            workspaceId: input.workspaceId,
            dotId: input.dotId,
            workerID: worker.id,
            machineID: worker.machineID,
            directory: input.directory,
            operation: 'fs.disk_usage',
            status: 'queued',
            createdAt: currentTime,
            updatedAt: currentTime,
            progress: {
                scannedEntries: 0,
                scannedDirs: 0,
                scannedFiles: 0,
                allocatedBytes: 0,
                apparentBytes: 0,
                unreadableCount: 0,
                skippedSymlinks: 0,
                skippedMountpoints: 0,
                elapsedMs: 0,
            },
        };

        const timer = setTimeout(() => {
            const current = this.activeScans.get(scanID);
            if (!current) return;
            this.finishScan(current, 'failed', undefined, 'SCAN_TIMEOUT');
        }, input.maxDurationMs + 15_000);

        const entry: ActiveScanEntry = { job, record, ownerScan, delivered: false, cancelled: false, waiters: [], timer };
        this.activeScans.set(scanID, entry);
        this.trimHistory();

        if (input.waitMs > 0) {
            await new Promise<void>(resolve => {
                const waitTimer = setTimeout(done, input.waitMs);
                function done() {
                    clearTimeout(waitTimer);
                    resolve();
                }
                entry.waiters.push(done);
            });
        }
        return this.getScan(userID, scanID, { workspaceId: input.workspaceId, dotId: input.dotId });
    }

    getScan(userID: string, scanID: string, scope?: z.infer<typeof hostReadScanQuerySchema>): HostReadScanRecord {
        const current = this.activeScans.get(scanID)?.record ?? this.scanHistory.get(scanID);
        if (!current || current.userID !== userID
            || (scope?.workspaceId && current.workspaceId !== scope.workspaceId)
            || (scope?.dotId && current.dotId !== scope.dotId)) {
            throw new ApiError('NOT_FOUND', 404);
        }
        assertDirectory(readAccess(this.store, userID, current), current.directory);
        return structuredClone(current);
    }

    cancelScan(userID: string, scanID: string, scope?: z.infer<typeof hostReadScanQuerySchema>): HostReadScanRecord {
        const entry = this.activeScans.get(scanID);
        if (entry) {
            if (entry.record.userID !== userID
                || (scope?.workspaceId && entry.record.workspaceId !== scope.workspaceId)
                || (scope?.dotId && entry.record.dotId !== scope.dotId)) {
                throw new ApiError('NOT_FOUND', 404);
            }
            this.markScanCancelled(entry, 'CANCELLED');
            return structuredClone(entry.record);
        }
        return this.getScan(userID, scanID, scope);
    }

    private markScanCancelled(entry: ActiveScanEntry, reason: 'CANCELLED' | 'GRANT_REVOKED' | 'GRANT_EXPIRED') {
        entry.cancelled = true;
        entry.cancelReason = reason;
        if (!entry.delivered) {
            this.finishScan(entry, reason === 'CANCELLED' ? 'cancelled' : 'failed', undefined, reason === 'CANCELLED' ? 'SCAN_CANCELLED' : reason);
        } else {
            entry.record.updatedAt = this.now();
        }
    }

    private finishScan(
        entry: ActiveScanEntry,
        status: HostReadScanRecord['status'],
        result?: HostReadScanResultData,
        errorCode?: string,
    ) {
        clearTimeout(entry.timer);
        this.activeScans.delete(entry.record.scanID);
        entry.record.status = status;
        entry.record.updatedAt = this.now();
        entry.record.finishedAt = entry.record.updatedAt;
        if (result) entry.record.result = result;
        if (errorCode) entry.record.errorCode = errorCode;
        this.scanHistory.set(entry.record.scanID, structuredClone(entry.record));
        this.trimHistory();
        const waiters = entry.waiters.splice(0, entry.waiters.length);
        for (const wake of waiters) wake();
    }

    private trimHistory() {
        while (this.scanHistory.size > 100) {
            const first = this.scanHistory.keys().next().value;
            if (!first) break;
            this.scanHistory.delete(first);
        }
    }

    poll(workerID: string, supportsPolicy = true): HostReadJob | null {
        const currentTime = this.now();
        for (const pending of this.pendingInspects.values()) {
            if (!supportsPolicy && pending.job.command.access) continue;
            if (pending.job.workerID === workerID && !pending.delivered && pending.job.deadline > currentTime) {
                pending.delivered = true;
                return pending.job;
            }
        }
        for (const entry of this.activeScans.values()) {
            if (!supportsPolicy && (entry.ownerScan || entry.job.command.access && limited(entry.job.command.access))) continue;
            if (entry.job.workerID !== workerID || entry.delivered || entry.job.deadline <= currentTime) continue;
            const grant = entry.ownerScan ?? this.store.get<HostReadGrant>(this.grantKey(entry.record.grantID));
            if (readAccess(this.store, entry.record.userID, entry.record).revision !== entry.job.command.access?.revision
            || !grant || grant.state === 'revoked') {
                this.finishScan(entry, 'failed', undefined, 'GRANT_REVOKED');
                continue;
            }
            if (grant.expiresAt <= currentTime) {
                this.finishScan(entry, 'failed', undefined, 'GRANT_EXPIRED');
                continue;
            }
            entry.delivered = true;
            entry.record.status = 'running';
            entry.record.updatedAt = currentTime;
            return entry.job;
        }
        return null;
    }

    checkWorkerJob(worker: WorkerRegistration, jobID: string): { job: HostReadJob; active: boolean; reason?: 'CANCELLED' | 'GRANT_REVOKED' | 'GRANT_EXPIRED' } {
        const inspect = this.pendingInspects.get(jobID);
        if (inspect) {
            if (!inspect.delivered || inspect.job.deadline <= this.now() || inspect.job.workerID !== worker.id
                || inspect.job.command.userID !== worker.userID || inspect.job.command.machineID !== worker.machineID) {
                throw new ApiError('JOB_UNAVAILABLE', 403);
            }
            return { job: inspect.job, active: true };
        }
        const scan = this.activeScans.get(jobID);
        if (!scan || !scan.delivered || scan.job.deadline <= this.now() || scan.job.workerID !== worker.id
            || scan.job.command.userID !== worker.userID || scan.job.command.machineID !== worker.machineID) {
            throw new ApiError('JOB_UNAVAILABLE', 403);
        }
        const state = this.evaluateScanLiveness(scan, worker);
        return { job: scan.job, ...state };
    }

    private evaluateScanLiveness(entry: ActiveScanEntry, worker: WorkerRegistration): { active: boolean; reason?: 'CANCELLED' | 'GRANT_REVOKED' | 'GRANT_EXPIRED' } {
        const grant = entry.ownerScan ?? this.store.get<HostReadGrant>(this.grantKey(entry.record.grantID));
        if (readAccess(this.store, entry.record.userID, entry.record).revision !== entry.job.command.access?.revision
            || !grant || grant.state === 'revoked' || grant.workerFingerprint !== hash(worker.publicKey)) {
            entry.cancelled = true;
            entry.cancelReason = 'GRANT_REVOKED';
            return { active: false, reason: 'GRANT_REVOKED' };
        }
        if (grant.expiresAt <= this.now()) {
            entry.cancelled = true;
            entry.cancelReason = 'GRANT_EXPIRED';
            return { active: false, reason: 'GRANT_EXPIRED' };
        }
        if (entry.cancelled) {
            return { active: false, reason: entry.cancelReason ?? 'CANCELLED' };
        }
        return { active: true };
    }

    reportProgress(worker: WorkerRegistration, input: unknown): { active: boolean; reason?: 'CANCELLED' | 'GRANT_REVOKED' | 'GRANT_EXPIRED' } {
        const body = workerHostReadProgressSchema.parse(input);
        const scan = this.activeScans.get(body.jobID);
        if (!scan || !scan.delivered || scan.job.workerID !== worker.id || scan.job.command.userID !== worker.userID) {
            throw new ApiError('JOB_UNAVAILABLE', 403);
        }
        const state = this.evaluateScanLiveness(scan, worker);
        if (state.active) {
            scan.record.progress = body.progress;
            scan.record.updatedAt = this.now();
        }
        return state;
    }

    reportResult(worker: WorkerRegistration, input: unknown): void {
        const body = workerHostReadResultSchema.parse(input);
        if (body.kind === 'inspect') {
            const inspect = this.pendingInspects.get(body.jobID);
            if (!inspect || !inspect.delivered || inspect.job.workerID !== worker.id || inspect.job.command.userID !== worker.userID) {
                throw new ApiError('JOB_UNAVAILABLE', 403);
            }
            clearTimeout(inspect.timer);
            this.pendingInspects.delete(body.jobID);
            if (body.error || body.inspect?.errorCode) {
                const code = body.inspect?.errorCode ?? body.error ?? 'DIRECTORY_UNAVAILABLE';
                const status = code === 'DIRECTORY_NOT_FOUND' ? 404 : code === 'NOT_A_DIRECTORY' || code === 'HOST_READ_INVALID_PATH' ? 400 : 403;
                inspect.reject(new ApiError(code, status));
                return;
            }
            const canonicalDirectory = body.inspect?.canonicalDirectory;
            if (!canonicalDirectory) {
                inspect.reject(new ApiError('INVALID_WORKER_RESPONSE', 502));
                return;
            }
            const policy = evaluateHostReadPathPolicy(canonicalDirectory);
            if (!policy.allowed) {
                inspect.reject(new ApiError(policy.code, 403));
                return;
            }
            inspect.resolve({ canonicalDirectory });
            return;
        }

        const scan = this.activeScans.get(body.jobID);
        if (!scan || !scan.delivered || scan.job.workerID !== worker.id || scan.job.command.userID !== worker.userID) {
            throw new ApiError('JOB_UNAVAILABLE', 403);
        }
        const liveness = this.evaluateScanLiveness(scan, worker);
        if (!liveness.active && (liveness.reason === 'GRANT_REVOKED' || liveness.reason === 'GRANT_EXPIRED')) {
            this.finishScan(scan, 'failed', undefined, liveness.reason);
            return;
        }
        if (body.error) {
            const status = body.error === 'SCAN_CANCELLED' ? 'cancelled' : 'failed';
            this.finishScan(scan, status, undefined, body.error);
            return;
        }
        if (!body.scan || body.scan.canonicalDirectory !== scan.record.directory) {
            this.finishScan(scan, 'failed', undefined, 'INVALID_WORKER_RESPONSE');
            return;
        }
        scan.record.progress = {
            scannedEntries: body.scan.scannedEntries,
            scannedDirs: body.scan.scannedDirs,
            scannedFiles: body.scan.scannedFiles,
            allocatedBytes: body.scan.totalAllocatedBytes,
            apparentBytes: body.scan.totalApparentBytes,
            unreadableCount: body.scan.unreadableCount,
            skippedSymlinks: body.scan.skippedSymlinks,
            skippedMountpoints: body.scan.skippedMountpoints,
            elapsedMs: body.scan.elapsedMs,
        };
        const finalStatus = body.cancelled || scan.cancelled ? 'cancelled' : 'completed';
        this.finishScan(scan, finalStatus, body.scan, finalStatus === 'cancelled' ? 'SCAN_CANCELLED' : undefined);
    }

    revokeWorker(workerID: string) {
        for (const [id, p] of this.pendingInspects) {
            if (p.job.workerID === workerID) {
                clearTimeout(p.timer);
                this.pendingInspects.delete(id);
                p.reject(new ApiError('WORKER_UNAVAILABLE', 503));
            }
        }
        for (const entry of [...this.activeScans.values()]) {
            if (entry.job.workerID === workerID) {
                this.finishScan(entry, 'failed', undefined, 'WORKER_UNAVAILABLE');
            }
        }
    }

    close() {
        for (const p of this.pendingInspects.values()) {
            clearTimeout(p.timer);
            p.reject(new ApiError('WORKER_UNAVAILABLE', 503));
        }
        this.pendingInspects.clear();
        for (const entry of [...this.activeScans.values()]) {
            this.finishScan(entry, 'failed', undefined, 'WORKER_UNAVAILABLE');
        }
        this.activeScans.clear();
    }
}
