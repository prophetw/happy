import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ApiError } from './schema';

const win32SleepArray = new Int32Array(new SharedArrayBuffer(4));

function pathMatchesCanonical(realPath: string, resolvedPath: string): boolean {
    if (process.platform === 'win32') {
        return realPath.toLowerCase() === resolvedPath.toLowerCase();
    }
    return realPath === resolvedPath;
}

/** Windows cannot fsync a directory handle (EPERM); POSIX needs it for rename durability. */
export function syncDirectory(path: string) {
    if (process.platform === 'win32') return;
    const dir = openSync(path, 'r');
    try { fsyncSync(dir); } finally { closeSync(dir); }
}

function isWin32LockOwnerDead(lockPath: string, minAgeMs = 250): boolean {
    try {
        const raw = readFileSync(lockPath, 'utf8').trim();
        if (!raw) return false;
        const parsed = JSON.parse(raw) as { pid?: unknown; ts?: unknown };
        const pid = typeof parsed.pid === 'number' ? parsed.pid : 0;
        const ts = typeof parsed.ts === 'number' ? parsed.ts : 0;
        if (!Number.isSafeInteger(pid) || pid <= 0 || Date.now() - ts < minAgeMs) return false;
        try {
            process.kill(pid, 0);
            return false;
        } catch (err) {
            return (err as NodeJS.ErrnoException).code === 'ESRCH';
        }
    } catch {
        return false;
    }
}

/**
 * Synchronous cross-process exclusive file lock for Windows (replaces Linux flock on win32).
 * Uses atomic O_CREAT|O_EXCL lockfile with bounded wait and dead-PID stale cleanup.
 */
export function acquireWin32FileLockSync(lockPath: string, timeoutMs = 5000): () => void {
    const deadline = Date.now() + timeoutMs;
    const payload = JSON.stringify({ pid: process.pid, ts: Date.now() });
    while (true) {
        try {
            const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
            try { writeFileSync(fd, payload, 'utf8'); } finally { closeSync(fd); }
            let released = false;
            return () => {
                if (released) return;
                released = true;
                try { unlinkSync(lockPath); } catch { /* Best effort cleanup. */ }
            };
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
            if (isWin32LockOwnerDead(lockPath)) {
                try { unlinkSync(lockPath); continue; } catch { /* Contended unlink; retry loop. */ }
            }
            if (Date.now() >= deadline) throw err;
            Atomics.wait(win32SleepArray, 0, 0, 15);
        }
    }
}

/**
 * Async cross-process exclusive file lock for Windows (replaces Linux flock on win32).
 */
export async function acquireWin32FileLock(lockPath: string, timeoutMs = 30000): Promise<() => void> {
    const deadline = Date.now() + timeoutMs;
    const payload = JSON.stringify({ pid: process.pid, ts: Date.now() });
    while (true) {
        try {
            const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
            try { writeFileSync(fd, payload, 'utf8'); } finally { closeSync(fd); }
            let released = false;
            return () => {
                if (released) return;
                released = true;
                try { unlinkSync(lockPath); } catch { /* Best effort cleanup. */ }
            };
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
            if (isWin32LockOwnerDead(lockPath)) {
                try { unlinkSync(lockPath); continue; } catch { /* Contended unlink; retry loop. */ }
            }
            if (Date.now() >= deadline) throw err;
            await new Promise(r => setTimeout(r, 15));
        }
    }
}

/** Linux/WSL service state must be owned by this uid, private, and never a symlink. */
export function privateDirectory(path: string, create = false) {
    try {
        if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
        const stat = lstatSync(path), uid = process.getuid?.();
        // Ownership and mode bits only exist on POSIX; Windows enforces ACLs via icacls on private dirs
        // and still rejects symlinks/junctions via lstat + case-normalized realpath verification.
        if (!stat.isDirectory() || stat.isSymbolicLink()
            || (uid !== undefined && ((stat.mode & 0o077) !== 0 || stat.uid !== uid))
            || !pathMatchesCanonical(realpathSync(path), resolve(path))) throw new Error();
    } catch { throw new ApiError('UNSAFE_PRIVATE_DIRECTORY', 503); }
}
export function privateRead(path: string, maxBytes = 1024 * 1024): Buffer {
    let fd: number | undefined;
    try {
        if (lstatSync(path).isSymbolicLink() || !pathMatchesCanonical(realpathSync(path), resolve(path))) throw new Error();
        const uid = process.getuid?.();
        fd = openSync(path, constants.O_RDONLY | (uid !== undefined ? constants.O_NOFOLLOW : 0));
        const s = fstatSync(fd);
        if (!s.isFile() || s.nlink !== 1 || s.size > maxBytes
            || (uid !== undefined && (s.uid !== uid || (s.mode & 0o077) !== 0))) throw new Error();
        return readFileSync(fd);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error; throw new ApiError('PRIVATE_MATERIAL_UNAVAILABLE', 503); }
    finally { if (fd !== undefined) closeSync(fd); }
}
