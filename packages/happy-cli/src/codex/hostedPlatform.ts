import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
    closeSync,
    constants,
    fstatSync,
    fsyncSync,
    lstatSync,
    openSync,
    readdirSync,
    readFileSync,
    type BigIntStats,
    type Stats,
} from 'node:fs';
import { isAbsolute, join, parse, resolve } from 'node:path';
import {
    collectWin32Descendants,
    deriveWin32BootID,
    hasWin32ProcessTestProviderForTests,
    queryWin32ProcessSnapshotAsync,
    queryWin32ProcessSnapshotSync,
} from 'happy-agent/automation';
import { z } from 'zod';

const IS_WIN = process.platform === 'win32';
const nativeRequire = createRequire(import.meta.url);
const WIN32_IDENTITY_CACHE_TTL_MS = 2_000;
const WIN32_IDENTITY_CACHE_MAX = 64;
const win32IdentityCache = new Map<number, { identity: HostedProcessIdentity; verifiedAt: number }>();

export type HostedProcessIdentity = { pid: number; start: string; boot: string };

export const hostedProcessIdentitySchema = z.strictObject({
    pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    start: z.string().regex(/^[0-9]+$/),
    boot: z.string().uuid(),
});

/** Platform-aware absolute path check. Rejects UNC paths on Windows. */
export function isHostedAbsolutePath(value: string): boolean {
    if (IS_WIN) return /^[A-Za-z]:[\\/]/.test(value) && !value.startsWith('\\\\');
    return value.startsWith('/');
}

export const hostedAbsolutePathSchema = z.string().refine(isHostedAbsolutePath, 'hosted_path_invalid');

/** Reject relative, unnormalized, or symlink-traversed paths on both POSIX and Windows. */
export function assertSafeHostedPath(path: string, errorInvalid: string, errorSymlink: string): void {
    if (!isHostedAbsolutePath(path) || !isAbsolute(path) || resolve(path) !== path) {
        throw new Error(errorInvalid);
    }
    let current = parse(path).root;
    const segments = path.slice(current.length).split(IS_WIN ? /[\\/]+/ : '/').filter(Boolean);
    for (const piece of segments) {
        current = join(current, piece);
        try {
            if (lstatSync(current).isSymbolicLink()) throw new Error(errorSymlink);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }
}

export function hostedOpenReadFlags(): number {
    return constants.O_RDONLY | (IS_WIN ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

export function hostedOpenWriteNewFlags(): number {
    return constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (IS_WIN ? 0 : constants.O_NOFOLLOW);
}

export function hostedOpenWriteAppendFlags(): number {
    return constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | (IS_WIN ? 0 : constants.O_NOFOLLOW);
}

export function hostedOpenLockFlags(): number {
    return constants.O_CREAT | constants.O_RDWR | (IS_WIN ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

export function isHostedPrivateFileStat(
    stat: Stats | BigIntStats,
    options?: { maxBytes?: number | bigint; allowDetached?: boolean },
): boolean {
    if (!stat.isFile()) return false;
    const isBig = typeof stat.nlink === 'bigint';
    const validLink = isBig
        ? (stat.nlink === 1n || Boolean(options?.allowDetached && stat.nlink === 0n))
        : (stat.nlink === 1 || Boolean(options?.allowDetached && stat.nlink === 0));
    if (!validLink) return false;
    if (options?.maxBytes !== undefined) {
        const limit = isBig ? BigInt(options.maxBytes) : Number(options.maxBytes);
        if (stat.size > limit) return false;
    }
    if (IS_WIN) return true; // Private state root is NTFS-ACL restricted to the owning user SID.
    const uid = process.getuid!();
    if (isBig) {
        return (stat as BigIntStats).uid === BigInt(uid) && !((stat as BigIntStats).mode & 0o077n);
    }
    return (stat as Stats).uid === uid && !((stat as Stats).mode & 0o077);
}

export function isHostedPrivateDirectoryStat(stat: Stats | BigIntStats): boolean {
    if (!stat.isDirectory()) return false;
    if (IS_WIN) return true;
    const uid = process.getuid!();
    if (typeof stat.uid === 'bigint') {
        return stat.uid === BigInt(uid) && !((stat as BigIntStats).mode & 0o077n);
    }
    return stat.uid === uid && !((stat as Stats).mode & 0o077);
}

export function readHostedCachedSession(
    happyHome: string,
    sessionId: string,
    readJson: (file: string) => any,
): any {
    const candidates = IS_WIN
        ? [join(happyHome, 'testloop-sessions.json'), join(happyHome, 'sessions.json')]
        : [join(happyHome, 'sessions.json')];
    for (const file of candidates) {
        if (!lstatSync(file, { throwIfNoEntry: false })) continue;
        const entry = readJson(file)?.sessions?.[sessionId];
        if (entry) return entry;
    }
    return undefined;
}

/** Flush parent directory metadata on POSIX. Win32 cannot open a directory fd for fsync. */
export function syncHostedDirectory(directory: string, errorInvalid?: string, errorSymlink?: string): void {
    if (errorInvalid && errorSymlink) assertSafeHostedPath(directory, errorInvalid, errorSymlink);
    if (IS_WIN) return;
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * Exclusive cross-process file lock.
 * - Linux/POSIX: flock on the open fd, released by kernel when fd closes or process dies.
 * - Windows: SQLite BEGIN EXCLUSIVE on `<file>.sqlite`, released by OS when process exits/crashes.
 */
export function acquireHostedFileLock(
    file: string,
    waitMs: number,
    busyError: string,
    invalidError: string,
    options?: { checkPrivate?: boolean; errorPathInvalid?: string; errorSymlink?: string },
): () => void {
    if (options?.errorPathInvalid && options?.errorSymlink) {
        assertSafeHostedPath(file, options.errorPathInvalid, options.errorSymlink);
    }
    if (IS_WIN) {
        const dbPath = `${file}.sqlite`;
        if (options?.errorPathInvalid && options?.errorSymlink) {
            assertSafeHostedPath(dbPath, options.errorPathInvalid, options.errorSymlink);
        }
        const stat = lstatSync(dbPath, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(invalidError);
        const { DatabaseSync } = nativeRequire('node:sqlite') as {
            DatabaseSync: new (path: string, opts?: { enableDoubleQuotedStringLiterals?: boolean }) => {
                exec(sql: string): void;
                close(): void;
            };
        };
        const db = new DatabaseSync(dbPath, { enableDoubleQuotedStringLiterals: false });
        try {
            db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(waitMs))};`);
            db.exec('BEGIN EXCLUSIVE');
            return () => { try { db.close(); } catch {} };
        } catch (error) {
            try { db.close(); } catch {}
            if ((error as { errcode?: number }).errcode === 5) throw new Error(busyError);
            throw error;
        }
    }
    const fd = openSync(file, hostedOpenLockFlags(), 0o600);
    const stat = fstatSync(fd);
    const valid = options?.checkPrivate ? isHostedPrivateFileStat(stat) : (stat.isFile() && stat.nlink === 1);
    if (!valid) { closeSync(fd); throw new Error(invalidError); }
    const args = waitMs > 0
        ? ['--exclusive', '--timeout', String(waitMs / 1000), '3']
        : ['--exclusive', '--nonblock', '3'];
    const result = spawnSync('flock', args, {
        stdio: ['ignore', 'pipe', 'pipe', fd],
        timeout: Math.max(5000, waitMs + 5000),
    });
    if (result.error || result.status !== 0) {
        closeSync(fd);
        throw new Error(busyError);
    }
    return () => closeSync(fd);
}

/** Read OS-verified process identity (PID + start time + boot UUID). Returns null if exited. */
export function readHostedProcessIdentity(
    pid: number,
    unsupportedError = 'hosted_lifecycle_platform_unsupported',
    options?: { fresh?: boolean },
): HostedProcessIdentity | null {
    if (process.platform === 'linux') {
        try {
            const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
            const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
            if (['Z', 'X'].includes(fields[0])) return null;
            return hostedProcessIdentitySchema.parse({
                pid,
                start: fields[19],
                boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
            });
        } catch (error) {
            if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
            throw error;
        }
    }
    if (IS_WIN) {
        if (!Number.isInteger(pid) || pid <= 0) return null;
        if (pid !== process.pid) {
            try { process.kill(pid, 0); }
            catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code === 'ESRCH' || code === 'ENOENT') {
                    win32IdentityCache.delete(pid);
                    return null;
                }
                if (code !== 'EPERM') throw error;
            }
        }
        const allowCache = !options?.fresh && !hasWin32ProcessTestProviderForTests();
        if (allowCache) {
            const cached = win32IdentityCache.get(pid);
            if (cached && Date.now() - cached.verifiedAt < WIN32_IDENTITY_CACHE_TTL_MS) {
                return cached.identity;
            }
        }
        const snapshot = queryWin32ProcessSnapshotSync({ targetPids: [pid], includeAllProcesses: false, skipOwnerSid: true });
        if (!snapshot) throw new Error('hosted_process_snapshot_unavailable');
        const entry = snapshot.processes.get(pid);
        if (!entry) {
            win32IdentityCache.delete(pid);
            return null;
        }
        const startDigits = String(entry.creationTicks).replace(/[^0-9]/g, '');
        if (!startDigits) throw new Error('hosted_process_identity_invalid');
        const verified = hostedProcessIdentitySchema.parse({
            pid,
            start: startDigits,
            boot: deriveWin32BootID(snapshot.bootTimeMs),
        });
        if (!hasWin32ProcessTestProviderForTests()) {
            if (win32IdentityCache.size >= WIN32_IDENTITY_CACHE_MAX) {
                const oldest = win32IdentityCache.keys().next().value;
                if (oldest !== undefined) win32IdentityCache.delete(oldest);
            }
            win32IdentityCache.set(pid, { identity: verified, verifiedAt: Date.now() });
        }
        return verified;
    }
    throw new Error(unsupportedError);
}

export function isHostedProcessAlive(owner: HostedProcessIdentity | null, options?: { fresh?: boolean }): boolean {
    if (!owner) return false;
    if (IS_WIN) {
        try { process.kill(owner.pid, 0); }
        catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ESRCH' || code === 'ENOENT') {
                win32IdentityCache.delete(owner.pid);
                return false;
            }
        }
    }
    const current = readHostedProcessIdentity(owner.pid, 'hosted_lifecycle_platform_unsupported', options);
    return current !== null && current.pid === owner.pid && current.start === owner.start && current.boot === owner.boot;
}

/** Check that neither the producer nor any descendant helper process remains alive. */
export function hostedProducerSessionExited(owner: HostedProcessIdentity | null): boolean {
    if (!owner) return true;
    if (process.platform === 'linux') {
        if (readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() !== owner.boot) return true;
        for (const pid of readdirSync('/proc')) {
            if (!/^\d+$/.test(pid)) continue;
            try {
                const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
                const [state, , , session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
                if (Number(session) === owner.pid && !['Z', 'X'].includes(state)) return false;
            } catch (error) {
                if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
            }
        }
        return true;
    }
    if (IS_WIN) {
        const snapshot = queryWin32ProcessSnapshotSync({ includeAllProcesses: true });
        if (!snapshot) return false;
        if (deriveWin32BootID(snapshot.bootTimeMs) !== owner.boot) return true;
        const root = snapshot.processes.get(owner.pid);
        if (!root || String(root.creationTicks).replace(/[^0-9]/g, '') !== owner.start) return true;
        const descendants = collectWin32Descendants(snapshot, owner.pid, Number(root.creationTicks));
        return descendants.length === 0;
    }
    return false;
}

/** Async descendant check for Windows idle-unload inspection. */
export async function hostedWin32ChildrenIdle(
    pid: number,
    servers: Record<string, unknown>,
): Promise<boolean> {
    const snapshot = await queryWin32ProcessSnapshotAsync({ includeAllProcesses: true });
    if (!snapshot) return false;
    const root = snapshot.processes.get(pid);
    if (!root) return true;
    const descendants = collectWin32Descendants(snapshot, pid, Number(root.creationTicks));
    if (descendants.length === 0) return true;
    const allowedScripts = new Set(Object.values(servers).flatMap(value => {
        const args = (value as { args?: string[] }).args ?? [];
        return args.length > 0 ? [args[0].toLowerCase()] : [];
    }));
    for (const child of descendants) {
        const cmdLower = (child.commandLine || '').toLowerCase();
        const exeLower = (child.executablePath || '').toLowerCase();
        const isCodex = exeLower.endsWith('codex.exe') || cmdLower.includes('app-server');
        const isCodeMode = exeLower.includes('codex-code-mode-host');
        const isConhost = exeLower.endsWith('conhost.exe');
        const isGateway = [...allowedScripts].some(script => cmdLower.includes(script));
        if (!isCodex && !isCodeMode && !isConhost && !isGateway) return false;
    }
    return true;
}
