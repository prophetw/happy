import { assertDirectory, limited, rememberRevocation, type DotAccess } from './dotAccess';
import { dispatchModelOptionsSchema } from '@slopus/happy-wire';
import { codeBuddyOptionsDetailsSchema, optionCatalogSchema, optionCatalogEntrySchema } from './options';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { z } from 'zod';
import type { Job } from './gateway';
import { isCanonicalDirectoryPath } from './pathUtils';
import { ApiError, directoryPath, identifier, type WorkerRegistration } from './schema';
import type { MetadataStore } from './store';

export const HOST_READ_OPERATIONS = ['fs.disk_usage'] as const;
export type HostReadOperation = (typeof HOST_READ_OPERATIONS)[number];

export const rawHostPathSchema = z.string().trim().min(1).max(4096)
    .refine(value => !/[\x00-\x1f\x7f]/.test(value), 'Path contains invalid control characters');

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

export const workerHostReadCheckSchema = z.object({ jobID: identifier }).strict();
const catalogSchema = optionCatalogSchema.omit({ version: true }).extend({
    agents: z.array(optionCatalogEntrySchema.omit({ modelEfforts: true, currentModel: true, codebuddy: true })).max(8),
    fixedAgent: z.literal(true).optional(),
    modelOptions: dispatchModelOptionsSchema.optional(),
    codebuddy: codeBuddyOptionsDetailsSchema.optional(),
});
type Inspection = { canonicalDirectory: string; catalog?: z.infer<typeof catalogSchema> };
export const workerHostReadInspectResultSchema = z.object({
    canonicalDirectory: directoryPath.optional(),
    catalog: catalogSchema.optional(),
    errorCode: z.enum([
        'DOT_DIRECTORY_DENIED', 'DOT_EXECUTOR_NOT_ISOLATED',
        'HOST_READ_INVALID_PATH',
        'HOST_READ_ROOT_FORBIDDEN',
        'HOST_READ_HOME_FORBIDDEN',
        'HOST_READ_SCOPE_FORBIDDEN',
        'DIRECTORY_NOT_FOUND',
        'NOT_A_DIRECTORY',
        'PERMISSION_DENIED',
        'DIRECTORY_UNAVAILABLE', 'UNSUPPORTED_VERSION', 'SCOPE_DENIED', 'MACHINE_UNAVAILABLE', 'OPTION_DENIED',
        'LAUNCH_POLICY_MISMATCH', 'LAUNCH_POLICY_NO_INTERSECTION', 'DOT_PROJECT_METHODS_UNAVAILABLE',
    ]).optional(),
}).strict();
export const workerHostReadResultSchema = z.object({
    jobID: identifier,
    kind: z.literal('inspect'),
    inspect: workerHostReadInspectResultSchema,
}).strict();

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
        catalogPolicyDigest?: string;
        catalogOnly?: true;
        userID: string;
        machineID: string;
        path?: string;
    };
};

const FORBIDDEN_POSIX_SUBTREES = ['/proc', '/sys', '/dev', '/etc', '/boot', '/root', '/run', '/var/run'] as const;
const FORBIDDEN_POSIX_EXACT = new Set(['/', '/home', '/Users', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/var', '/tmp']);
const FORBIDDEN_HOME_SUBDIRS = ['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config/happy-control'] as const;
const FORBIDDEN_WIN_SUBTREES = ['\\windows', '\\programdata', '\\system volume information'] as const;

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
    if (typeof job.command.path !== 'string') {
        throw new ApiError('HOST_READ_INVALID_PATH', 400);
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

type PendingInspect = {
    job: HostReadInspectJob;
    delivered: boolean;
    resolve: (result: Inspection) => void;
    reject: (error: ApiError) => void;
    timer: ReturnType<typeof setTimeout>;
};

export class HostReadManager {
    private pendingInspects = new Map<string, PendingInspect>();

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

    async inspectPath(worker: WorkerRegistration, userID: string, rawPath: string | undefined, access?: DotAccess, options = false): Promise<Inspection> {
        if (worker.userID !== userID) throw new ApiError('SCOPE_DENIED', 403);
        if (this.pendingInspects.size >= 32) throw new ApiError('RATE_LIMITED', 429);
        const catalogOnly = rawPath === undefined;
        if (catalogOnly && (!options || !access)) throw new ApiError('HOST_READ_INVALID_PATH', 400);
        const path = catalogOnly ? undefined : rawHostPathSchema.parse(rawPath);
        const id = randomUUID();
        return new Promise<Inspection>((resolve, reject) => {
            const job: HostReadInspectJob = {
                id,
                workerID: worker.id,
                grantID: 'owner-host-read-inspect',
                deadline: this.now() + this.inspectTimeoutMs,
                command: {
                    method: 'owner.host-read-inspect',
                    userID,
                    machineID: worker.machineID,
                    ...(path !== undefined ? { path } : { catalogOnly: true as const }),
                    ...(access && { access }),
                    ...(options && { catalogPolicyDigest: hash(canonicalBody(worker.launchOptions ?? null)) }),
                },
            };
            const timer = setTimeout(() => {
                this.pendingInspects.delete(id);
                reject(new ApiError('WORKER_UNAVAILABLE', 503));
            }, this.inspectTimeoutMs);
            this.pendingInspects.set(id, { job, delivered: false, resolve, reject, timer });
        });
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
        return this.grantView(grant);
    }

    poll(workerID: string, supportsPolicy = true): HostReadInspectJob | null {
        const currentTime = this.now();
        for (const pending of this.pendingInspects.values()) {
            if (!supportsPolicy && pending.job.command.access) continue;
            if (pending.job.workerID === workerID && !pending.delivered && pending.job.deadline > currentTime) {
                pending.delivered = true;
                return pending.job;
            }
        }
        return null;
    }

    checkWorkerJob(worker: WorkerRegistration, jobID: string): { job: HostReadInspectJob; active: true } {
        const inspect = this.pendingInspects.get(jobID);
        if (inspect) {
            if (!inspect.delivered || inspect.job.deadline <= this.now() || inspect.job.workerID !== worker.id
                || inspect.job.command.userID !== worker.userID || inspect.job.command.machineID !== worker.machineID) {
                throw new ApiError('JOB_UNAVAILABLE', 403);
            }
            return { job: inspect.job, active: true };
        }
        throw new ApiError('JOB_UNAVAILABLE', 403);
    }

    reportResult(worker: WorkerRegistration, input: unknown): void {
        const body = workerHostReadResultSchema.parse(input);
        const inspect = this.pendingInspects.get(body.jobID);
        if (!inspect || !inspect.delivered || inspect.job.workerID !== worker.id || inspect.job.command.userID !== worker.userID) {
            throw new ApiError('JOB_UNAVAILABLE', 403);
        }
        clearTimeout(inspect.timer);
        this.pendingInspects.delete(body.jobID);
        if (body.inspect.errorCode) {
            const code = body.inspect.errorCode;
            const status = code === 'UNSUPPORTED_VERSION' ? 426 : code === 'MACHINE_UNAVAILABLE' ? 503
                : code === 'DIRECTORY_NOT_FOUND' ? 404 : code === 'NOT_A_DIRECTORY' || code === 'HOST_READ_INVALID_PATH' ? 400 : 403;
            inspect.reject(new ApiError(code, status));
            return;
        }
        if (inspect.job.command.catalogOnly) {
            if (!body.inspect.catalog) {
                inspect.reject(new ApiError('UNSUPPORTED_VERSION', 426));
                return;
            }
            inspect.resolve({ canonicalDirectory: '', catalog: body.inspect.catalog });
            return;
        }
        const canonicalDirectory = body.inspect.canonicalDirectory;
        if (!canonicalDirectory) {
            inspect.reject(new ApiError('INVALID_WORKER_RESPONSE', 502));
            return;
        }
        const policy = evaluateHostReadPathPolicy(canonicalDirectory);
        if (!policy.allowed) {
            inspect.reject(new ApiError(policy.code, 403));
            return;
        }
        inspect.resolve({ canonicalDirectory, ...(inspect.job.command.catalogPolicyDigest && { catalog: body.inspect.catalog }) });
    }

    revokeWorker(workerID: string) {
        for (const [id, p] of this.pendingInspects) {
            if (p.job.workerID === workerID) {
                clearTimeout(p.timer);
                this.pendingInspects.delete(id);
                p.reject(new ApiError('WORKER_UNAVAILABLE', 503));
            }
        }
    }

    close() {
        for (const p of this.pendingInspects.values()) {
            clearTimeout(p.timer);
            p.reject(new ApiError('WORKER_UNAVAILABLE', 503));
        }
        this.pendingInspects.clear();
    }
}
