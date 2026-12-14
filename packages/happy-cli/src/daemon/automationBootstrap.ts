import { constants } from 'node:fs';
import { deadManagedOwner, recordManagedOwner, withDaemonOwnershipGuard } from './daemonOwnershipGuard';
import { randomUUID } from 'node:crypto';
import { link, lstat, open, unlink } from 'node:fs/promises';
import type { Credentials } from '@/persistence';
import { cleanupAutomationDaemon } from './automationShutdown';
/** No login callback exists in this production path. Missing data always rejects. */
export async function existingAutomationAuth(machineID: string | undefined, deps: {
    credentials: () => Promise<Credentials | null>; settings: () => Promise<{ machineId?: string }>;
}) {
    const credentials = await deps.credentials(), settings = await deps.settings();
    if (!machineID || !credentials || credentials.encryption.type !== 'dataKey' || settings.machineId !== machineID) throw new Error('AUTOMATION_EXISTING_AUTH_REQUIRED');
    return { credentials, machineId: machineID };
}
/** A managed worker must keep its explicit configuration across bundle replacement. */
export function bundleReplacementAction(existingOnly: boolean) { return existingOnly ? 'supervisor' : 'legacy-handoff'; }

/** Check metadata only; malformed/unreadable state is presence, not permission to replace a daemon. */
export async function assertNoAutomationDaemonState(path: string) {
    try { await lstat(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw new Error('AUTOMATION_DAEMON_STATE_UNVERIFIED'); }
    throw new Error('AUTOMATION_DAEMON_ALREADY_PRESENT');
}

const READ_LOCK_FLAGS = process.platform === 'win32'
    ? constants.O_RDONLY
    : (constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

function uidMatchesOwner(uid: number): boolean {
    return process.platform === 'win32' || uid === process.getuid?.();
}

/** Dedicated managed entry never steals an unreadable/stale/EPERM lock. */
export async function acquireAutomationDaemonLock(path: string, statePath?: string) {
    return withDaemonOwnershipGuard(path, true, async guard => {
        if (statePath) {
            if (process.platform === 'win32') {
                const linkInfo = await lstat(path).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return null; });
                if (linkInfo?.isSymbolicLink()) throw new Error('AUTOMATION_DAEMON_LOCK_UNAVAILABLE');
            }
            const previous = await open(path, READ_LOCK_FLAGS)
                .catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
            if (previous) {
                let closed = false;
                try {
                    const pid = await deadManagedOwner(guard!, previous);
                    try { await clearOwnedAutomationState(statePath, path, previous, pid); }
                    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
                    await ownedAutomationLock(path, previous, pid);
                    if (process.platform === 'win32') {
                        await previous.close();
                        closed = true;
                    }
                    await unlink(path);
                } finally { if (!closed) await previous.close(); }
            }
            await assertNoAutomationDaemonState(statePath);
        }
        return publishAutomationDaemonLock(path, guard!);
    });
}

async function publishAutomationDaemonLock(path: string, guard: Awaited<ReturnType<typeof open>>) {
    if (process.platform === 'win32') {
        // Under the exclusive Windows guard mutex, create path directly without holding an unlinked temp fd.
        if (await lstat(path).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return null; })) {
            throw new Error('AUTOMATION_DAEMON_LOCK_UNAVAILABLE');
        }
        const fd = await open(path, 'wx', 0o600).catch(() => { throw new Error('AUTOMATION_DAEMON_LOCK_UNAVAILABLE'); });
        try {
            await fd.writeFile(String(process.pid));
            await fd.sync();
            await recordManagedOwner(guard, fd);
            return fd;
        } catch {
            await fd.close();
            await unlink(path).catch(() => {});
            throw new Error('AUTOMATION_DAEMON_LOCK_UNAVAILABLE');
        }
    }
    // The legacy CLI reclaims empty locks. Publish the PID and inode together.
    const temporary = `${path}.${randomUUID()}.tmp`;
    const fd = await open(temporary, 'wx', 0o600).catch(() => { throw new Error('AUTOMATION_DAEMON_LOCK_UNAVAILABLE'); });
    try {
        await fd.writeFile(String(process.pid));
        await fd.sync();
        // Fingerprint the fully written inode before publishing the numeric legacy lock.
        if (await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; })) throw Error('lock exists');
        await recordManagedOwner(guard, fd);
        await link(temporary, path);
        return fd;
    } catch {
        await fd.close();
        throw new Error('AUTOMATION_DAEMON_LOCK_UNAVAILABLE');
    } finally {
        await unlink(temporary);
    }
}

async function ownedAutomationLock(path: string, handle: Awaited<ReturnType<typeof open>>, pid: number) {
    const held = await handle.stat();
    if (process.platform === 'win32') {
        const linkInfo = await lstat(path);
        if (linkInfo.isSymbolicLink()) throw Error('mismatch');
    }
    const observed = await open(path, READ_LOCK_FLAGS);
    try {
        const current = await observed.stat();
        const sameInode = (process.platform === 'win32' && held.ino === 0 && current.ino === 0)
            || (current.ino === held.ino && current.dev === held.dev);
        if (!current.isFile() || current.nlink !== 1 || !uidMatchesOwner(current.uid) || !sameInode || (await observed.readFile('utf8')).trim() !== String(pid)) throw Error('mismatch');
        return current;
    } finally { await observed.close(); }
}
/** Managed ownership cleanup never calls legacy clearDaemonState, which also unlinks locks. */
export async function clearOwnedAutomationState(statePath: string, lockPath: string, handle: Awaited<ReturnType<typeof open>>, pid = process.pid) {
    await ownedAutomationLock(lockPath, handle, pid);
    if (process.platform === 'win32') {
        const linkInfo = await lstat(statePath);
        if (linkInfo.isSymbolicLink()) throw Error('AUTOMATION_STATE_OWNERSHIP_CHANGED');
    }
    const file = await open(statePath, READ_LOCK_FLAGS);
    let closed = false;
    try {
        const held = await file.stat();
        if (!held.isFile() || held.size > 65536) throw Error('AUTOMATION_STATE_OWNERSHIP_CHANGED');
        const value = JSON.parse(await file.readFile('utf8')), current = await lstat(statePath);
        const sameInode = (process.platform === 'win32' && held.ino === 0 && current.ino === 0)
            || (current.ino === held.ino && current.dev === held.dev);
        if (!held.isFile() || held.nlink !== 1 || !uidMatchesOwner(held.uid) || value.pid !== pid || !sameInode) throw Error('AUTOMATION_STATE_OWNERSHIP_CHANGED');
        await ownedAutomationLock(lockPath, handle, pid);
        if (process.platform === 'win32') {
            await file.close();
            closed = true;
        }
        await unlink(statePath);
    } finally { if (!closed) await file.close(); }
}
export async function releaseOwnedAutomationLock(statePath: string, lockPath: string, handle: Awaited<ReturnType<typeof open>>, pid = process.pid) {
    await withDaemonOwnershipGuard(lockPath, true, async guard => {
        await assertNoAutomationDaemonState(statePath);
        await ownedAutomationLock(lockPath, handle, pid);
        if (process.platform === 'win32') {
            await handle.close();
            await unlink(lockPath);
            await guard!.truncate(0); await guard!.sync();
            return;
        }
        await unlink(lockPath);
        await guard!.truncate(0); await guard!.sync(); await handle.close();
    });
}

/** Machine and account verification happen after local state/listener creation. A rejected
 * read must not poison every subsequent supervised retry with our own stale state.
 * The listener stays read-only and the Relay socket stays disconnected until both succeed.
 */
export async function verifyManagedStartupMachine<T>(verify: () => Promise<T>, ownership: {
    statePath: string; lockPath: string; handle: Awaited<ReturnType<typeof open>>;
    stopControl: () => Promise<void>; closeCredentials?: () => Promise<void>;
    stopCaffeinate: () => Promise<void>;
    report: (phase: string, outcome: 'completed' | 'unconfirmed') => void;
}) {
    try { return await verify(); }
    catch (error) {
        await cleanupAutomationDaemon({
            stopWorker: async () => {}, closeCredentials: ownership.closeCredentials,
            announce: async () => {}, disconnect: () => {}, stopControl: ownership.stopControl,
            clearState: () => clearOwnedAutomationState(ownership.statePath, ownership.lockPath, ownership.handle),
            releaseLock: () => releaseOwnedAutomationLock(ownership.statePath, ownership.lockPath, ownership.handle),
            stopCaffeinate: ownership.stopCaffeinate,
        }, ownership.report);
        throw error;
    }
}
