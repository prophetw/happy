import { readFile, readdir, readlink, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const readProcessStat = async (path: string) => {
    const row = await readFile(path + '/stat', 'utf8');
    return row.slice(row.lastIndexOf(')') + 2).split(' ');
};

const gone = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
const transientEnvironError = (error: unknown) => (error as NodeJS.ErrnoException).code === 'EACCES';
const ENVIRON_RETRY_DELAYS_MS = [10, 25, 50] as const;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const live = (state: string) => state !== 'Z' && state !== 'X';
const procPath = (pid: number) => `/proc/${pid}`;
const taskMarker = (workspaceID: string) => Buffer.from(`HAPPY_TASK_ID=${workspaceID}\0`);
type RunnerScope = string | { generation: string };
const scopeMarker = (scope: RunnerScope) => typeof scope === 'string' ? taskMarker(scope)
    : Buffer.from(`HAPPY_SESSION_SLEEP_GENERATION=${scope.generation}\0`);

async function hasTaskMarker(path: string, marker: Buffer) {
    const env = await readFile(path + '/environ');
    for (let index = env.indexOf(marker); index !== -1; index = env.indexOf(marker, index + 1)) {
        if (index === 0 || env[index - 1] === 0) return true;
    }
    return false;
}

type MarkerProbe = { status: 'ok'; tagged: boolean } | { status: 'gone' } | { status: 'unreadable' };

/** Linux/WSL2 briefly returns EACCES on /proc/<pid>/environ during execve or exit_mm.
 * Retry briefly to let unrelated transient processes finish transitioning, while still
 * failing closed on persistently unreadable live processes or PID reuse. */
async function probeOutsideTaskMarker(pid: number, expectedStart: number, marker: Buffer): Promise<MarkerProbe> {
    const path = procPath(pid);
    for (let attempt = 0; ; attempt++) {
        try {
            const tagged = await hasTaskMarker(path, marker);
            if (tagged) return { status: 'ok', tagged: true };
            if (attempt > 0) {
                const after = await readLiveProcess(pid);
                if (after && after.start !== expectedStart) return { status: 'unreadable' };
            }
            return { status: 'ok', tagged: false };
        } catch (error) {
            let current: Process | undefined;
            try {
                current = await readLiveProcess(pid);
            } catch {
                return { status: 'unreadable' };
            }
            if (!current) {
                return gone(error) || transientEnvironError(error) ? { status: 'gone' } : { status: 'unreadable' };
            }
            if (current.start !== expectedStart || (!gone(error) && !transientEnvironError(error))) {
                return { status: 'unreadable' };
            }
            if (attempt >= ENVIRON_RETRY_DELAYS_MS.length) return { status: 'unreadable' };
            await delay(ENVIRON_RETRY_DELAYS_MS[attempt]);
        }
    }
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

async function stillSame(process: Process) {
    const now = await readLiveProcess(process.pid);
    return now?.start === process.start && now.parent === process.parent && now.group === process.group;
}

function isStdioAppServer(args: string[]) {
    return args[1] === 'app-server' && args[2] === '--listen' && args[3] === 'stdio://';
}

async function isBundledCodeModeHost(pid: number, serverExe: string) {
    const path = procPath(pid) + '/exe';
    const exe = await readlink(path);
    const bin = dirname(serverExe);
    const root = dirname(bin);
    const sibling = exe === join(bin, 'codex-code-mode-host');
    const resource = basename(bin) === 'bin' && exe === join(root, 'codex-resources', 'codex-code-mode-host');
    const npmVendor = sibling && basename(bin) === 'bin' && basename(dirname(root)) === 'vendor'
        && /\/node_modules\/@openai\/codex(?:-[^/]+)?\/vendor\/[^/]+\/bin\/codex$/.test(serverExe);
    if (!npmVendor) {
        if (!(resource || sibling && basename(bin) === 'bin')) return false;
        const manifest = JSON.parse(await readFile(join(root, 'codex-package.json'), 'utf8'));
        if (manifest.layoutVersion !== 1 || manifest.entrypoint !== 'bin/codex') return false;
    }
    // /proc/exe resolves the executable mapping, including symlink targets.
    // Compare its inode with the package file so an updated/deleted binary
    // cannot be confused with a replacement at the same path.
    const [running, installed] = await Promise.all([stat(path), stat(exe)]);
    return installed.isFile() && (installed.mode & 0o111) !== 0
        && running.dev === installed.dev && running.ino === installed.ino;
}

export type ProcessProbe = { idle: true; codeModeHost?: number; codeModeHostsChildless?: true }
    | { idle: false; reason: string; pid?: number };
const blocked = (reason: string, pid?: number): ProcessProbe => ({ idle: false, reason, pid });

/** Check for children outside the app-server's own terminal/task inventory. */
export async function taskRunnerProcessesIdle(
    transportPID: number, scope: RunnerScope, bridgeEntrypoint: string, bridgeUrl?: string,
): Promise<ProcessProbe> {
    const runnerPID = process.pid;
    const uid = process.getuid?.();
    if (process.platform !== 'linux' || uid === undefined) return blocked('unsupported');
    let pid = transportPID;
    try {
        const runner = await readLiveProcess(runnerPID);
        const transport = await readLiveProcess(transportPID);
        if (runner?.group !== runnerPID || transport?.parent !== runnerPID || transport.group !== runnerPID
            || transport.start < runner.start) return blocked('transport-owner', transportPID);
        const marker = scopeMarker(scope);
        const names = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
        if (names.length > 32_768) return blocked('process-limit');
        const outside: { process: Process; tagged: boolean }[] = [];
        const servers: { process: Process; exe: string }[] = [];
        for (const name of names) {
            pid = Number(name);
            if (pid === runnerPID || pid === transportPID) continue;
            const path = procPath(pid);
            try {
                if ((await stat(path)).uid !== uid) continue;
                const child = await readLiveProcess(pid);
                if (!child) continue;
                if (child.group !== runnerPID) {
                    if (child.start >= runner.start) {
                        const probe = await probeOutsideTaskMarker(pid, child.start, marker);
                        if (probe.status === 'unreadable') return blocked('process-read', pid);
                        if (probe.status === 'ok') outside.push({ process: child, tagged: probe.tagged });
                    }
                    continue;
                }
                const args = (await readFile(path + '/cmdline', 'utf8')).split('\0');
                const exe = await readlink(path + '/exe');
                const name = basename(exe);
                if (child.parent === transportPID && name === 'codex' && args.includes('app-server')) {
                    if (isStdioAppServer(args) && child.start >= transport.start) servers.push({ process: child, exe });
                    continue;
                }
                if ((name === 'node' || name === 'nodejs') && args.includes(bridgeEntrypoint)) continue;
                return blocked('runner-group', pid);
            } catch (error) {
                if (!gone(error) || await readLiveProcess(pid)) return blocked('process-read', pid);
            }
        }

        // Allow only the packaged host owned by this transport's stdio
        // app-server, either launched directly or via the Codex wrapper.
        const detached = outside.filter(entry => entry.tagged || entry.process.parent === transportPID
            || servers.some(server => entry.process.parent === server.process.pid));
        let codeModeHost: number | undefined;
        const codeModeHosts: Process[] = [];
        if (detached.length) {
            pid = transportPID;
            const path = procPath(transportPID);
            const exe = await readlink(path + '/exe');
            if (basename(exe) === 'codex' && isStdioAppServer((await readFile(path + '/cmdline', 'utf8')).split('\0'))) {
                servers.push({ process: transport, exe });
            }
            if (servers.length !== 1) return blocked('detached-task-process', detached[0].process.pid);
            const server = servers[0];
            for (const owner of [runner, transport, server.process]) {
                pid = owner.pid;
                if ((await stat(procPath(pid))).uid !== uid || !await hasTaskMarker(procPath(pid), marker)) {
                    return blocked('app-server-owner', pid);
                }
            }
            for (const { process: child, tagged } of detached) {
                pid = child.pid;
                if (child.parent !== server.process.pid || child.start < server.process.start) {
                    return blocked('detached-task-process', pid);
                }
                // Codex's MCP launcher strips the task environment and may
                // give this session's own Happy bridge a separate group.
                if (!tagged && bridgeUrl && await readlink(procPath(pid) + '/exe') === process.execPath) {
                    const args = (await readFile(procPath(pid) + '/cmdline', 'utf8')).split('\0');
                    if (args.includes(bridgeEntrypoint) && args[args.indexOf('--url') + 1] === bridgeUrl
                        && await stillSame(child)) continue;
                }
                if (!tagged || !await isBundledCodeModeHost(pid, server.exe) || !await stillSame(child)) {
                    return blocked('detached-task-process', pid);
                }
                codeModeHost ??= pid;
                codeModeHosts.push(child);
            }
            pid = server.process.pid;
            if (!await stillSame(server.process) || await readlink(procPath(pid) + '/exe') !== server.exe) {
                return blocked('app-server-changed', pid);
            }
        }
        const codeModeHostPids = new Set(codeModeHosts.map(host => host.pid));
        // Unmarked children in separate groups do not enter `detached`. A live
        // deep descendant also has a live direct child in this process snapshot.
        const codeModeChild = outside.find(entry => codeModeHostPids.has(entry.process.parent));
        if (codeModeChild) return blocked('detached-task-process', codeModeChild.process.pid);
        pid = transportPID;
        if (!await stillSame(transport) || !await stillSame(runner)) return blocked('transport-owner', pid);
        return {
            idle: true,
            codeModeHost,
            ...(codeModeHosts.length > 0 ? { codeModeHostsChildless: true as const } : {}),
        };
    } catch {
        return blocked('process-read', pid);
    }
}

export function taskBackendIdle(scope: RunnerScope, backend: number | string, bridge?: { entrypoint: string; url: string }): Promise<ProcessProbe> {
    return taskProcessesIdle(scope, (pid, path) => typeof backend === 'number'
        ? Promise.resolve(pid === backend)
        : readlink(path + '/exe').then(executable => executable === backend), bridge && typeof backend === 'number' ? { ...bridge, parent: backend } : undefined);
}

async function taskProcessesIdle(
    scope: RunnerScope, isBackend: (pid: number, path: string) => Promise<boolean>,
    companion?: { entrypoint: string; url: string; parent: number },
): Promise<ProcessProbe> {
    const runnerPID = process.pid;
    const uid = process.getuid?.();
    if (process.platform !== 'linux' || uid === undefined) return blocked('unsupported');
    let pid = runnerPID;
    try {
        const marker = scopeMarker(scope);
        const names = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
        const runnerStartedAt = Number((await readProcessStat('/proc/self'))[19]);
        if (names.length > 32_768 || !Number.isSafeInteger(runnerStartedAt)) return blocked('process-limit');
        let transportSeen = false;
        for (const name of names) {
            pid = Number(name);
            if (pid === runnerPID) continue;
            const path = `/proc/${name}`;
            try {
                if ((await stat(path)).uid !== uid) continue;
                const child = await readLiveProcess(pid);
                if (!child) continue;
                if (!transportSeen && child.parent === runnerPID && child.group === runnerPID && await isBackend(pid, path)) {
                    transportSeen = true;
                    continue;
                }
                if (child.group === runnerPID || child.parent === runnerPID || child.parent === companion?.parent) {
                    if (!companion || child.parent !== companion.parent) return blocked('runner-group', pid);
                    const args = (await readFile(path + '/cmdline', 'utf8')).split('\0');
                    const exe = basename(await readlink(path + '/exe'));
                    const node = exe === 'node' || exe === 'nodejs';
                    if (node && args.includes(companion.entrypoint) && args.includes(companion.url)) continue;
                    return blocked('runner-group', pid);
                }
                // An older process in another group could not inherit this task.
                if (child.start < runnerStartedAt) continue;
                const probe = await probeOutsideTaskMarker(pid, child.start, marker);
                if (probe.status === 'unreadable') return blocked('process-read', pid);
                if (probe.status === 'ok' && probe.tagged) return blocked('detached-task-process', pid);
            } catch (error) {
                if (!gone(error) || await readLiveProcess(pid)) return blocked('process-read', pid);
            }
        }
        return transportSeen ? { idle: true } : blocked('transport-missing');
    } catch {
        return blocked('process-read', pid);
    }
}

// A backend can outlive its Happy parent if the runner crashes. A stale
// process group is still an owner even when the leader's PID has disappeared.
export async function taskRunnerStartTicks(pid: number) {
    const runner = await readLiveProcess(pid);
    return runner?.group === pid && runner.parent === process.pid ? runner.start : undefined;
}

export async function taskBackendExited(
    group: number | readonly number[],
    task?: { workspaceID: string; ownerStartTicks: number } | { generation: string; ownerStartTicks?: number },
) {
    if (process.platform !== 'linux') return false;
    const groups = typeof group === 'number' ? [group] : group;
    const marker = task && scopeMarker('generation' in task ? task : task.workspaceID);
    const uid = process.getuid?.();
    if (marker && uid === undefined) return false;
    const names = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
    if (marker && names.length > 32_768) return false;
    for (const name of names) {
        const path = `/proc/${name}`;
        try {
            const fields = await readProcessStat(path);
            const [state, , processGroup] = fields;
            if (!live(state)) continue;
            if (groups.includes(Number(processGroup))) return false;
            // A Code Mode host retains the task marker after reparenting.
            // Check it again at wake so a runner or daemon crash cannot
            // authorize another launch while the old host still lives.
            if (task && marker && (await stat(path)).uid === uid) {
                const start = Number(fields[19]);
                if (!(start > 0 && Number.isSafeInteger(start))) return false;
                if (start >= (task.ownerStartTicks ?? 0)) {
                    const probe = await probeOutsideTaskMarker(Number(name), start, marker);
                    if (probe.status === 'unreadable' || (probe.status === 'ok' && probe.tagged)) return false;
                }
            }
        } catch (error) {
            if (!gone(error) || (task && await readLiveProcess(Number(name)).catch(() => true))) return false;
        }
    }
    return true;
}
