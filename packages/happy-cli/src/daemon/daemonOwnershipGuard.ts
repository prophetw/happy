import { spawnSync } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { lstat, open, readlink, unlink, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import { readLinuxProcess } from 'happy-agent/automation';

type LinuxManagedOwner = { pid: number; bootID: string; startTicks: string; namespace: string; dev: number; ino: number };
type Win32ManagedOwner = { platform: 'win32'; pid: number; bootTimeMs: number; startedAt: number; exePath: string; dev: number; ino: number };
type ManagedOwner = LinuxManagedOwner | Win32ManagedOwner;
const unavailable = () => Error('AUTOMATION_DAEMON_LOCK_UNAVAILABLE');

function isWin32GuardLockDead(lockPath: string): boolean {
    try {
        const raw = readFileSync(lockPath, 'utf8').trim();
        if (!raw) return false;
        const parsed = JSON.parse(raw) as { pid?: unknown; ts?: unknown };
        const pid = typeof parsed.pid === 'number' ? parsed.pid : 0;
        const ts = typeof parsed.ts === 'number' ? parsed.ts : 0;
        if (!Number.isSafeInteger(pid) || pid <= 0 || Date.now() - ts < 250) return false;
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

async function acquireWin32GuardMutex(wlockPath: string, timeoutMs = 5000): Promise<() => Promise<void>> {
    const deadline = Date.now() + timeoutMs;
    const payload = JSON.stringify({ pid: process.pid, ts: Date.now() });
    while (true) {
        try {
            const fh = await open(wlockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
            try { await fh.writeFile(payload, 'utf8'); } finally { await fh.close(); }
            return async () => { try { await unlink(wlockPath); } catch { /* Best effort cleanup. */ } };
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw unavailable();
            if (isWin32GuardLockDead(wlockPath)) {
                try { await unlink(wlockPath); continue; } catch { /* Retry on race. */ }
            }
            if (Date.now() >= deadline) throw unavailable();
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    }
}

/** Never unlink the guard inode. All same-home managed admissions and cooperating ordinary
 * lock mutations serialize here. Ordinary-only homes retain their existing platform behaviour. */
export async function withDaemonOwnershipGuard<T>(lock: string, managed: boolean, action: (guard?: FileHandle) => Promise<T>) {
    if (process.platform === 'win32') {
        const guardPath = lock + '.guard';
        if (!managed) {
            const exists = await lstat(guardPath).catch(error => {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
                throw unavailable();
            });
            if (!exists) return action();
        }
        const releaseMutex = await acquireWin32GuardMutex(guardPath + '.wlock', 5000);
        let guard: FileHandle | undefined;
        try {
            const linkStat = await lstat(guardPath).catch(error => {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
                throw unavailable();
            });
            if (linkStat?.isSymbolicLink()) throw unavailable();
            guard = await open(guardPath, constants.O_RDWR | (managed ? constants.O_CREAT : 0));
            const stat = await guard.stat();
            if (!stat.isFile() || stat.size > 4096) throw unavailable();
            if (!managed) {
                const current = await lstat(lock).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
                if (current && stat.size) {
                    const marker = JSON.parse(await guard.readFile('utf8')) as ManagedOwner;
                    if (marker.dev === current.dev && marker.ino === current.ino) throw unavailable();
                }
            }
            return await action(guard);
        } finally {
            if (guard) await guard.close();
            await releaseMutex();
        }
    }

    let guard: FileHandle;
    try {
        guard = await open(lock + '.guard', constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK
            | (managed ? constants.O_CREAT : 0), 0o600);
    } catch (error) {
        if (!managed && (error as NodeJS.ErrnoException).code === 'ENOENT') return action();
        throw unavailable();
    }
    try {
        const stat = await guard.stat();
        if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > 4096
            || spawnSync('flock', ['--exclusive', '--nonblock', '3'], { stdio: ['ignore','ignore','ignore',guard.fd] }).status !== 0)
            throw unavailable();
        if (!managed) {
            const current = await lstat(lock).catch(error => { if (error.code !== 'ENOENT') throw error; });
            if (current && stat.size) {
                const marker = JSON.parse(await guard.readFile('utf8')) as ManagedOwner;
                if (marker.dev === current.dev && marker.ino === current.ino) throw unavailable();
            }
        }
        return await action(guard);
    } finally { await guard.close(); }
}

export async function recordManagedOwner(guard: FileHandle, handle: FileHandle) {
    const inode = await handle.stat();
    if (process.platform === 'win32') {
        const now = Date.now();
        const record: Win32ManagedOwner = {
            platform: 'win32',
            pid: process.pid,
            bootTimeMs: Math.round(now - os.uptime() * 1000),
            startedAt: now,
            exePath: process.execPath,
            dev: inode.dev,
            ino: inode.ino,
        };
        await guard.truncate(0);
        await guard.write(JSON.stringify(record), 0, 'utf8');
        await guard.sync();
        return;
    }
    const identity = readLinuxProcess(process.pid);
    if (!identity) throw unavailable();
    const record: LinuxManagedOwner = { pid: process.pid, bootID: identity.bootID, startTicks: identity.startTicks,
        namespace: await readlink('/proc/self/ns/pid'), dev: inode.dev, ino: inode.ino };
    await guard.truncate(0);
    await guard.write(JSON.stringify(record), 0, 'utf8');
    await guard.sync();
}

/** Only ESRCH in the original boot and PID namespace certifies exit. A reused numeric
 * PID, EPERM, unreadable procfs or a legacy PID-only lock is held for manual inspection. */
export async function deadManagedOwner(guard: FileHandle, handle: FileHandle) {
    const rawGuard = (await guard.readFile('utf8')).trim();
    if (!rawGuard) throw unavailable();
    const marker = JSON.parse(rawGuard) as ManagedOwner, observed = await handle.stat();
    if (process.platform === 'win32') {
        if (!('platform' in marker) || marker.platform !== 'win32'
            || !Number.isSafeInteger(marker.pid) || marker.pid <= 0
            || observed.size > 32 || !observed.isFile()
            || (marker.ino > 0 && (observed.dev !== marker.dev || observed.ino !== marker.ino))
            || (await handle.readFile('utf8')).trim() !== String(marker.pid)) {
            throw unavailable();
        }
        try {
            process.kill(marker.pid, 0);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return marker.pid;
            throw unavailable();
        }
        const currentBootTimeMs = Date.now() - os.uptime() * 1000;
        if (Number.isFinite(marker.startedAt) && marker.startedAt < currentBootTimeMs - 10_000) {
            return marker.pid;
        }
        throw unavailable();
    }
    const linuxMarker = marker as LinuxManagedOwner;
    const current = readLinuxProcess(process.pid);
    if (!current || linuxMarker.bootID !== current.bootID || linuxMarker.namespace !== await readlink('/proc/self/ns/pid')
        || !/^\d+$/.test(linuxMarker.startTicks) || !Number.isSafeInteger(linuxMarker.pid) || linuxMarker.pid <= 0
        || observed.dev !== linuxMarker.dev || observed.ino !== linuxMarker.ino || observed.size > 32
        || !observed.isFile() || observed.uid !== current.uid || observed.nlink !== 1
        || (await handle.readFile('utf8')).trim() !== String(linuxMarker.pid)) throw unavailable();
    try { process.kill(linuxMarker.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return linuxMarker.pid; }
    throw unavailable();
}
