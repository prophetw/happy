import { basename } from 'node:path';
import type { SessionSleep } from '@slopus/happy-wire';
import { readFile, readdir, readlink, stat } from 'node:fs/promises';
import { hostedWin32ChildrenIdle } from './hostedPlatform';
import {
    collectWin32Descendants,
    isWin32HostOrTest,
    isWin32ProcessTreeExitedAsync,
    queryWin32ProcessSnapshotAsync,
    sameHostPath,
} from 'happy-agent/automation';

const readProcessStat = async (path: string) => {
    const row = await readFile(path + '/stat', 'utf8');
    return row.slice(row.lastIndexOf(')') + 2).split(' ');
};

const gone = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
const live = (state: string) => state !== 'Z' && state !== 'X';
const procPath = (pid: number) => `/proc/${pid}`;
type RunnerScope = string | { generation: string };

// Linux records children per spawning thread. Limit expiry probes to the
// transport's own tree instead of enumerating unrelated host processes.
export async function linuxChildPids(parent: number): Promise<number[]> {
    const tasks = procPath(parent) + '/task';
    const children = await Promise.all((await readdir(tasks)).map(tid => readFile(`${tasks}/${tid}/children`, 'utf8')));
    return children.join(' ').split(/\s+/).filter(Boolean).map(Number);
}

// Only inspect this transport at expiry. A gateway can still own a real
// background job even when Codex has no background terminal.
export async function hostedChildrenIdle(pid: number, servers: Record<string, unknown>): Promise<boolean> {
    if (process.platform === 'win32') return hostedWin32ChildrenIdle(pid, servers);
    const gateways = new Set(Object.values(servers).map(value => {
        const { command, args } = value as { command: string; args: string[] };
        return [command, ...args, ''].join('\0');
    }));
    const queue = [pid];
    for (const parent of queue) {
        for (const child of await linuxChildPids(parent)) {
            const cmd = await readFile(`/proc/${child}/cmdline`, 'utf8');
            const binary = basename(cmd.split('\0', 1)[0]);
            const server = parent === pid && binary === 'codex' && cmd.endsWith('\0app-server\0--listen\0stdio://\0');
            if (!server && binary !== 'codex-code-mode-host' && !gateways.delete(cmd)) return false;
            queue.push(child);
        }
    }
    return true;
}

type Process = { pid: number; parent: number; group: number; start: number };
async function readLiveProcess(pid: number): Promise<Process | undefined> {
    try {
        const fields = await readProcessStat(procPath(pid));
        if (!live(fields[0])) return undefined;
        const [parent, group, start] = [fields[1], fields[2], fields[19]].map(Number);
        if (!Number.isSafeInteger(parent) || !Number.isSafeInteger(group) || !(start > 0 && Number.isSafeInteger(start))) {
            throw new Error('Invalid process identity');
        }
        return { pid, parent, group, start };
    } catch (error) {
        if (!gone(error)) throw error;
        return undefined;
    }
}

async function stillSame(proc: Process) {
    const now = await readLiveProcess(proc.pid);
    return now?.start === proc.start && now.parent === proc.parent && now.group === proc.group;
}

type ProcessBlock = NonNullable<SessionSleep['processBlock']>;
export type ProcessProbe = { idle: true }
    | { idle: false; reason: string; pid?: number; process?: ProcessBlock['process'] };

const blocked = (reason: string, pid?: number): ProcessProbe => ({ idle: false, reason, pid });

/**
 * Lightweight ownership verification for Codex runner + transport before sleep.
 * Helper children (MCP bridges, code-mode-host, sub-helpers) and unrelated
 * detached processes no longer block hibernation; owned descendants are cleanly
 * terminated during `releaseOwnProcessTree()` on sleep exit.
 */
export async function taskRunnerProcessesIdle(
    transportPID: number, _scope: RunnerScope, _bridgeEntrypoint?: string, _bridgeUrl?: string,
): Promise<ProcessProbe> {
    const runnerPID = process.pid;
    if (isWin32HostOrTest()) {
        try {
            const snapshot = await queryWin32ProcessSnapshotAsync({
                targetPids: [runnerPID, transportPID],
                includeAllProcesses: false,
            });
            if (!snapshot) return blocked('process-read', runnerPID);
            const runner = snapshot.processes.get(runnerPID);
            const transport = snapshot.processes.get(transportPID);
            if (!transport) return blocked('transport-missing');
            if (!runner
                || runner.ownerSid !== snapshot.currentOwnerSid
                || transport.ownerSid !== snapshot.currentOwnerSid
                || transport.parentPid !== runnerPID) {
                return blocked('transport-owner', transportPID);
            }
            const runnerTicks = Number(runner.creationTicks);
            const transportTicks = Number(transport.creationTicks);
            if (!Number.isSafeInteger(runnerTicks) || !Number.isSafeInteger(transportTicks) || transportTicks < runnerTicks) {
                return blocked('transport-owner', transportPID);
            }
            return { idle: true };
        } catch {
            return blocked('process-read', transportPID);
        }
    }
    const uid = process.getuid?.();
    if (process.platform !== 'linux' || uid === undefined) return blocked('unsupported');
    try {
        const runner = await readLiveProcess(runnerPID);
        const transport = await readLiveProcess(transportPID);
        if (!transport) return blocked('transport-missing');
        if (runner?.group !== runnerPID || transport.parent !== runnerPID || transport.group !== runnerPID
            || transport.start < runner.start) return blocked('transport-owner', transportPID);
        if (!await stillSame(transport) || !await stillSame(runner)) return blocked('identity-changed', transportPID);
        return { idle: true };
    } catch {
        return blocked('process-read', transportPID);
    }
}

/**
 * Lightweight backend verification for AGY / Claude / CodeBuddy before sleep.
 * Verifies the direct backend child (when still alive) belongs to this runner.
 * AGY additionally requires no other work matching its task or generation.
 */
export async function taskBackendIdle(
    scope: RunnerScope, backend: number | string | null, bridge?: { entrypoint: string; url: string; agy?: boolean },
): Promise<ProcessProbe> {
    const runnerPID = process.pid;
    // AGY can be idle with or without its native child. A job may already
    // have been reparented but still belong to the runner's process group.
    if (process.platform === 'linux' && !isWin32HostOrTest() && (!bridge || bridge.agy) && typeof backend !== 'string') {
        try {
            const owned = await snapshotOwnedDescendants(runnerPID, scope);
            for (const entry of owned) {
                if (entry.pid === backend) continue;
                if (bridge && backend !== null && (await readLiveProcess(entry.pid))?.parent === backend
                    && await readFile(procPath(entry.pid) + '/cmdline', 'utf8') ===
                        [process.execPath, '--no-warnings', '--no-deprecation', bridge.entrypoint, '--url', bridge.url, ''].join('\0')) continue;
                return blocked('detached-task-process', entry.pid);
            }
        } catch { return blocked('process-read', runnerPID); }
    }
    if (backend === null) return { idle: true };
    if (isWin32HostOrTest()) {
        try {
            const snapshot = await queryWin32ProcessSnapshotAsync({
                targetPids: typeof backend === 'number' ? [runnerPID, backend] : [runnerPID],
                includeAllProcesses: typeof backend !== 'number',
            });
            if (!snapshot) return blocked('process-read', runnerPID);
            const runner = snapshot.processes.get(runnerPID);
            if (!runner || runner.ownerSid !== snapshot.currentOwnerSid) return blocked('process-read', runnerPID);
            const runnerTicks = Number(runner.creationTicks);
            if (!Number.isSafeInteger(runnerTicks)) return blocked('process-read', runnerPID);
            if (typeof backend === 'number') {
                const child = snapshot.processes.get(backend);
                if (!child || child.parentPid !== runnerPID || (child.ownerSid && child.ownerSid !== snapshot.currentOwnerSid)) {
                    return blocked('transport-missing', backend);
                }
                return { idle: true };
            }
            const descendants = collectWin32Descendants(snapshot, runnerPID, runnerTicks);
            const match = descendants.find(c => c.parentPid === runnerPID && c.executablePath && sameHostPath(c.executablePath, backend, 'win32'));
            return match ? { idle: true } : blocked('transport-missing', runnerPID);
        } catch {
            return blocked('process-read', typeof backend === 'number' ? backend : runnerPID);
        }
    }
    const uid = process.getuid?.();
    if (process.platform !== 'linux' || uid === undefined) return blocked('unsupported');
    try {
        const runner = await readLiveProcess(runnerPID);
        if (!runner) return blocked('process-read', runnerPID);
        if (typeof backend === 'number') {
            const child = await readLiveProcess(backend);
            if (!child) return blocked('transport-missing', backend);
            if (child.parent !== runnerPID || child.group !== runnerPID || child.start < runner.start) {
                return blocked('transport-owner', backend);
            }
            return { idle: true };
        }
        const names = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
        for (const name of names) {
            const pid = Number(name);
            if (pid === runnerPID) continue;
            const path = procPath(pid);
            try {
                if ((await stat(path)).uid !== uid) continue;
                const child = await readLiveProcess(pid);
                if (!child || child.parent !== runnerPID || child.group !== runnerPID) continue;
                if (child.start >= runner.start && await readlink(path + '/exe') === backend) {
                    return { idle: true };
                }
            } catch {
                // Ignore transient exited processes
            }
        }
        return blocked('transport-missing', runnerPID);
    } catch {
        return blocked('process-read', typeof backend === 'number' ? backend : runnerPID);
    }
}

export type OwnedProcessSnapshot = Array<{ pid: number; start: number }>;

/**
 * Snapshot all live processes currently inside this runner's own process group
 * or descendant tree (same UID, created at or after runner start). Used right
 * before backend disposal so any executor-owned helpers (such as MCP bridges or
 * code-mode hosts) that survive graceful shutdown are reliably terminated
 * without ever touching unrelated independent processes.
 */
export async function snapshotOwnedDescendants(runnerPID = process.pid, scope?: RunnerScope): Promise<OwnedProcessSnapshot> {
    if (isWin32HostOrTest()) {
        try {
            const snapshot = await queryWin32ProcessSnapshotAsync({ targetPids: [runnerPID], includeAllProcesses: true });
            const runner = snapshot?.processes.get(runnerPID);
            if (!snapshot || !runner) return [];
            const runnerTicks = Number(runner.creationTicks);
            if (!Number.isSafeInteger(runnerTicks)) return [];
            return collectWin32Descendants(snapshot, runnerPID, runnerTicks)
                .filter(proc => !proc.ownerSid || proc.ownerSid === snapshot.currentOwnerSid)
                .map(proc => ({ pid: proc.pid, start: Number(proc.creationTicks) }))
                .filter(entry => Number.isSafeInteger(entry.start) && entry.start > 0);
        } catch {
            return [];
        }
    }
    const uid = process.getuid?.();
    if (process.platform !== 'linux' || uid === undefined) return [];
    try {
        const runner = await readLiveProcess(runnerPID);
        if (!runner) throw Error('runner missing');
        const names = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
        const byParent = new Map<number, Process[]>();
        const groupMembers: Process[] = [];
        for (const name of names) {
            const pid = Number(name);
            if (pid === runnerPID) continue;
            try {
                if ((await stat(procPath(pid))).uid !== uid) continue;
                const proc = await readLiveProcess(pid);
                if (!proc || proc.start < runner.start) continue;
                let list = byParent.get(proc.parent);
                if (!list) {
                    list = [];
                    byParent.set(proc.parent, list);
                }
                list.push(proc);
                if (runner.group === runnerPID && proc.group === runnerPID) {
                    groupMembers.push(proc);
                }
            } catch (error) {
                if (scope && !gone(error)) throw error;
            }
        }
        const owned = new Map<number, number>();
        const queue: Process[] = [...(byParent.get(runnerPID) ?? []), ...groupMembers];
        while (queue.length > 0) {
            const proc = queue.shift()!;
            if (proc.pid === runnerPID || owned.has(proc.pid)) continue;
            owned.set(proc.pid, proc.start);
            const children = byParent.get(proc.pid);
            if (children) queue.push(...children);
        }
        if (scope !== undefined) {
            const marker = typeof scope === 'string' ? 'HAPPY_TASK_ID=' + scope : 'HAPPY_SESSION_SLEEP_GENERATION=' + scope.generation;
            for (const [pid, start] of owned) {
                const env = await readFile(procPath(pid) + '/environ', 'utf8');
                if (!env.split('\0').includes(marker)) owned.delete(pid);
                else if ((await readLiveProcess(pid))?.start !== start) throw Error('process identity changed');
            }
            if (!await stillSame(runner)) throw Error('runner identity changed');
        }
        return Array.from(owned.entries(), ([pid, start]) => ({ pid, start }));
    } catch (error) {
        if (scope !== undefined) throw error;
        return [];
    }
}

/**
 * Terminate any remaining executor-owned helper processes (from both the
 * pre-disposal snapshot and a fresh post-disposal scan of this runner's own
 * process group / descendants). Verifies start ticks before signalling so a
 * recycled PID or independent process is never touched.
 */
export async function releaseOwnProcessTree(
    preSnapshot: OwnedProcessSnapshot = [],
    runnerPID = process.pid,
    graceMs = 1_500,
    scope?: RunnerScope,
): Promise<void> {
    const combined = new Map(preSnapshot.map(({ pid, start }) => [pid, start]));
    combined.delete(runnerPID);
    if (scope === undefined) {
        for (const { pid, start } of await snapshotOwnedDescendants(runnerPID)) {
            if (pid !== runnerPID && !combined.has(pid)) combined.set(pid, start);
        }
    }
    if (combined.size === 0) return;

    const sendIfMatches = async (signal: 'SIGTERM' | 'SIGKILL'): Promise<number> => {
        // A scoped release can only narrow the pre-approved set. Recheck
        // membership and start ticks before TERM and again before KILL.
        if (scope !== undefined) {
            const current = await snapshotOwnedDescendants(runnerPID, scope).catch(() => []);
            for (const [pid, start] of combined) {
                if (!current.some(entry => entry.pid === pid && entry.start === start)) combined.delete(pid);
            }
            if (!combined.size) return 0;
        }
        let aliveCount = 0;
        if (isWin32HostOrTest()) {
            const snapshot = await queryWin32ProcessSnapshotAsync({
                targetPids: Array.from(combined.keys()),
                includeAllProcesses: false,
            }).catch(() => null);
            if (!snapshot) return 0;
            for (const [pid, start] of combined) {
                const proc = snapshot.processes.get(pid);
                if (!proc || Number(proc.creationTicks) !== start || (proc.ownerSid && proc.ownerSid !== snapshot.currentOwnerSid)) continue;
                aliveCount++;
                try { process.kill(pid, signal); } catch { /* already exited */ }
            }
            return aliveCount;
        }
        for (const [pid, start] of combined) {
            const liveProc = await readLiveProcess(pid).catch(() => undefined);
            if (!liveProc || liveProc.start !== start) continue;
            aliveCount++;
            try { process.kill(pid, signal); } catch { /* already exited */ }
        }
        return aliveCount;
    };

    if (await sendIfMatches('SIGTERM') === 0) return;
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
        let remaining = 0;
        if (isWin32HostOrTest()) {
            const snap = await queryWin32ProcessSnapshotAsync({ targetPids: Array.from(combined.keys()), includeAllProcesses: false }).catch(() => null);
            if (snap) {
                for (const [pid, start] of combined) {
                    const proc = snap.processes.get(pid);
                    if (proc && Number(proc.creationTicks) === start) remaining++;
                }
            }
        } else {
            for (const [pid, start] of combined) {
                const liveProc = await readLiveProcess(pid).catch(() => undefined);
                if (liveProc && liveProc.start === start) remaining++;
            }
        }
        if (remaining === 0) return;
    }
    await sendIfMatches('SIGKILL');
}

// A backend can outlive its Happy parent if the runner crashes. A stale
// process group is still an owner even when the leader's PID has disappeared.
export async function taskRunnerStartTicks(pid: number) {
    if (isWin32HostOrTest()) {
        const snapshot = await queryWin32ProcessSnapshotAsync({ targetPids: [pid], includeAllProcesses: false });
        const proc = snapshot?.processes.get(pid);
        if (!snapshot || !proc || proc.parentPid !== process.pid || proc.ownerSid !== snapshot.currentOwnerSid) return undefined;
        const ticks = Number(proc.creationTicks);
        return ticks > 0 && Number.isSafeInteger(ticks) ? ticks : undefined;
    }
    const runner = await readLiveProcess(pid);
    return runner?.group === pid && runner.parent === process.pid ? runner.start : undefined;
}

/**
 * Confirm that the old runner PID and its own process group have exited before
 * marking a sleeping session ready or waking it. Intentionally checks ONLY the
 * runner's own process group (never unrelated outside processes that inherited
 * environment variables), so independent detached services never deadlock wake.
 */
export async function taskBackendExited(
    group: number | readonly number[],
    task?: { workspaceID: string; ownerStartTicks: number } | { generation: string; ownerStartTicks?: number },
) {
    if (isWin32HostOrTest()) {
        const groups = typeof group === 'number' ? [group] : [...group];
        return isWin32ProcessTreeExitedAsync(groups, {
            ownerPid: groups.length > 0 ? groups[0] : undefined,
            ownerStartTicks: task?.ownerStartTicks,
        });
    }
    if (process.platform !== 'linux') return false;
    const groups = typeof group === 'number' ? [group] : group;
    // A busy Worker can exhaust the resume authorization window yielding
    // between hundreds of /proc reads. Signal 0 checks the entire group
    // without signalling anyone. Only ESRCH proves absence. Keep the scan
    // for groups with zombies, permission errors and uncertain results.
    if (groups.every(pid => {
        if (!Number.isSafeInteger(pid) || pid <= 1) return false;
        try { process.kill(-pid, 0); return false; }
        catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
    })) return true;
    const names = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
    for (const name of names) {
        const path = `/proc/${name}`;
        try {
            const fields = await readProcessStat(path);
            const [state, , processGroup] = fields;
            if (!live(state)) continue;
            if (groups.includes(Number(processGroup))) return false;
        } catch (error) {
            if (!gone(error)) return false;
        }
    }
    return true;
}
