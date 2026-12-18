import type { SessionSleep } from '@slopus/happy-wire';
import { readFile, readdir, readlink, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
    collectWin32Descendants,
    isWin32BundledConhost,
    isWin32HostOrTest,
    isWin32ProcessTreeExitedAsync,
    normalizeHostPath,
    queryWin32ProcessSnapshotAsync,
    sameHostPath,
    type Win32ProcessRecord,
} from 'happy-agent/automation';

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

function splitWin32CommandLine(commandLine: string): string[] {
    const args: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < commandLine.length; i++) {
        const ch = commandLine[i];
        if (ch === '"') {
            inQuotes = !inQuotes;
            continue;
        }
        if (!inQuotes && /\s/.test(ch)) {
            if (current.length > 0) {
                args.push(current);
                current = '';
            }
            continue;
        }
        current += ch;
    }
    if (current.length > 0) args.push(current);
    return args;
}

function isStdioAppServer(args: string[]) {
    return args[1] === 'app-server' && args[2] === '--listen' && args[3] === 'stdio://';
}

function isWin32StdioAppServer(proc: Win32ProcessRecord): boolean {
    const exeName = basename(proc.executablePath.replace(/\\/g, '/')).toLowerCase();
    if (exeName !== 'codex.exe' && exeName !== 'codex') return false;
    const args = splitWin32CommandLine(proc.commandLine);
    return isStdioAppServer(args);
}

function isWin32NodeExe(proc: Win32ProcessRecord): boolean {
    const exeName = basename(proc.executablePath.replace(/\\/g, '/')).toLowerCase();
    return exeName === 'node.exe' || exeName === 'node';
}

function isWin32BridgeProcess(proc: Win32ProcessRecord, bridgeEntrypoint: string, bridgeUrl?: string): boolean {
    if (!isWin32NodeExe(proc) || !proc.commandLine) return false;
    const cmdNorm = normalizeHostPath(proc.commandLine, 'win32');
    const entryNorm = normalizeHostPath(bridgeEntrypoint, 'win32');
    const entrySlash = bridgeEntrypoint.replace(/\\/g, '/').toLowerCase();
    const hasEntry = cmdNorm.includes(entryNorm) || proc.commandLine.toLowerCase().includes(entrySlash);
    if (!hasEntry) return false;
    if (!bridgeUrl) return true;
    return proc.commandLine.includes(bridgeUrl);
}

async function isWin32BundledCodeModeHost(childExe: string, serverExe: string): Promise<boolean> {
    if (!childExe || !serverExe) return false;
    const normChild = normalizeHostPath(childExe, 'win32');
    const serverNorm = serverExe.replace(/\//g, '\\');
    const bin = serverNorm.slice(0, serverNorm.lastIndexOf('\\'));
    const root = bin.slice(0, bin.lastIndexOf('\\'));
    const binName = bin.slice(bin.lastIndexOf('\\') + 1).toLowerCase();
    const sibling = normChild === normalizeHostPath(`${bin}\\codex-code-mode-host.exe`, 'win32');
    const resource = binName === 'bin' && normChild === normalizeHostPath(`${root}\\codex-resources\\codex-code-mode-host.exe`, 'win32');
    const npmVendor = sibling && binName === 'bin'
        && /\\node_modules\\@openai\\codex(?:-[^\\]+)?\\vendor\\[^\\]+\\bin\\codex\.exe$/i.test(serverNorm);
    if (!npmVendor) {
        if (!(resource || (sibling && binName === 'bin'))) return false;
        try {
            const manifest = JSON.parse(await readFile(join(root, 'codex-package.json'), 'utf8'));
            if (manifest.layoutVersion !== 1 || !['bin/codex', 'bin/codex.exe'].includes(manifest.entrypoint)) return false;
        } catch {
            // Standalone portable Windows vendor layout without codex-package.json:
            // still require verified sibling/codex-resources file on disk when real host.
            if (process.platform === 'win32') {
                const installed = await stat(childExe).catch(() => null);
                if (!installed?.isFile()) return false;
            }
        }
    }
    if (process.platform === 'win32') {
        const installed = await stat(childExe).catch(() => null);
        if (!installed?.isFile()) return false;
    }
    return true;
}

async function win32TaskRunnerProcessesIdle(
    transportPID: number, scope: RunnerScope, bridgeEntrypoint: string, bridgeUrl?: string,
): Promise<ProcessProbe> {
    const runnerPID = process.pid;
    let pid = transportPID;
    try {
        const snapshot = await queryWin32ProcessSnapshotAsync({
            targetPids: [runnerPID, transportPID],
            includeAllProcesses: true,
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

        const descendants = collectWin32Descendants(snapshot, runnerPID, runnerTicks);
        const childrenByParent = new Map<number, Win32ProcessRecord[]>();
        for (const proc of snapshot.processes.values()) {
            let list = childrenByParent.get(proc.parentPid);
            if (!list) {
                list = [];
                childrenByParent.set(proc.parentPid, list);
            }
            list.push(proc);
        }

        const servers: Win32ProcessRecord[] = [];
        if (isWin32StdioAppServer(transport)) {
            servers.push(transport);
        }
        const allowedOwners = new Set<number>([runnerPID, transportPID]);
        const bridges: Win32ProcessRecord[] = [];
        const codeModeHosts: Win32ProcessRecord[] = [];
        const deferred: Win32ProcessRecord[] = [];

        // Pass 1: classify direct app-server and bridge processes first so we know valid server/conhost parents.
        for (const child of descendants) {
            if (child.pid === transportPID) continue;
            if (child.ownerSid && child.ownerSid !== snapshot.currentOwnerSid) {
                return blocked('runner-group', child.pid);
            }
            if (child.parentPid === transportPID && isWin32StdioAppServer(child) && Number(child.creationTicks) >= transportTicks) {
                servers.push(child);
                allowedOwners.add(child.pid);
                continue;
            }
            if (isWin32BridgeProcess(child, bridgeEntrypoint, bridgeUrl)
                && (child.parentPid === runnerPID || child.parentPid === transportPID || servers.some(s => s.pid === child.parentPid))) {
                bridges.push(child);
                allowedOwners.add(child.pid);
                continue;
            }
            deferred.push(child);
        }

        // Pass 2: validate remaining descendants (only childless bundled code-mode-host or childless System32 conhost).
        const serverByPid = new Map(servers.map(s => [s.pid, s]));
        let codeModeHost: number | undefined;
        for (const child of deferred) {
            pid = child.pid;
            if (isWin32BridgeProcess(child, bridgeEntrypoint, bridgeUrl) && serverByPid.has(child.parentPid)) {
                bridges.push(child);
                allowedOwners.add(child.pid);
                continue;
            }
            const childSubprocs = childrenByParent.get(child.pid) ?? [];
            if (isWin32BundledConhost(child) && allowedOwners.has(child.parentPid) && childSubprocs.length === 0) {
                continue;
            }
            const parentServer = serverByPid.get(child.parentPid);
            if (parentServer
                && Number(child.creationTicks) >= Number(parentServer.creationTicks)
                && await isWin32BundledCodeModeHost(child.executablePath, parentServer.executablePath)) {
                if (childSubprocs.length > 0) {
                    return blocked('detached-task-process', childSubprocs[0].pid);
                }
                codeModeHost ??= child.pid;
                codeModeHosts.push(child);
                continue;
            }
            return blocked(child.parentPid === runnerPID || child.parentPid === transportPID ? 'runner-group' : 'detached-task-process', child.pid);
        }

        // Check for any outside/reparented processes created at or after runner start that reference this scope or bridge.
        const descendantSet = new Set<number>([runnerPID, ...descendants.map(d => d.pid)]);
        const scopeToken = (typeof scope === 'string' ? scope : scope.generation).toLowerCase();
        for (const proc of snapshot.processes.values()) {
            if (descendantSet.has(proc.pid)) continue;
            if (proc.ownerSid && proc.ownerSid !== snapshot.currentOwnerSid) continue;
            const ticks = Number(proc.creationTicks);
            if (!Number.isSafeInteger(ticks) || ticks < runnerTicks) continue;
            const cmdLower = proc.commandLine.toLowerCase();
            if ((scopeToken && cmdLower.includes(scopeToken)) || (bridgeUrl && cmdLower.includes(bridgeUrl.toLowerCase()))) {
                return blocked('detached-task-process', proc.pid);
            }
        }

        // Re-verify runner, transport, servers and code-mode hosts did not change mid-scan.
        const verifyPids = [runnerPID, transportPID, ...servers.map(s => s.pid), ...codeModeHosts.map(h => h.pid)];
        const after = await queryWin32ProcessSnapshotAsync({ targetPids: verifyPids, includeAllProcesses: false });
        if (!after || after.bootID !== snapshot.bootID) return blocked('process-read', transportPID);
        const runnerAfter = after.processes.get(runnerPID);
        const transportAfter = after.processes.get(transportPID);
        if (!runnerAfter || !transportAfter
            || runnerAfter.creationTicks !== runner.creationTicks
            || transportAfter.creationTicks !== transport.creationTicks
            || transportAfter.parentPid !== runnerPID) {
            return blocked('transport-owner', transportPID);
        }
        for (const server of servers) {
            const serverAfter = after.processes.get(server.pid);
            if (!serverAfter || serverAfter.creationTicks !== server.creationTicks
                || !sameHostPath(serverAfter.executablePath, server.executablePath, 'win32')) {
                return blocked('app-server-changed', server.pid);
            }
        }
        for (const host of codeModeHosts) {
            const hostAfter = after.processes.get(host.pid);
            if (!hostAfter || hostAfter.creationTicks !== host.creationTicks) {
                return blocked('detached-task-process', host.pid);
            }
        }
        return {
            idle: true,
            codeModeHost,
            ...(codeModeHosts.length > 0 ? { codeModeHostsChildless: true as const } : {}),
        };
    } catch {
        return blocked('process-read', pid);
    }
}

async function win32TaskBackendIdle(
    scope: RunnerScope,
    backend: number | string | null,
    bridge?: { entrypoint: string; url: string },
): Promise<ProcessProbe> {
    const runnerPID = process.pid;
    let pid = typeof backend === 'number' ? backend : runnerPID;
    try {
        const snapshot = await queryWin32ProcessSnapshotAsync({
            targetPids: typeof backend === 'number' ? [runnerPID, backend] : [runnerPID],
            includeAllProcesses: true,
        });
        if (!snapshot) return blocked('process-read', runnerPID);
        const runner = snapshot.processes.get(runnerPID);
        if (!runner || runner.ownerSid !== snapshot.currentOwnerSid) return blocked('process-read', runnerPID);
        const runnerTicks = Number(runner.creationTicks);
        if (!Number.isSafeInteger(runnerTicks)) return blocked('process-read', runnerPID);

        const descendants = collectWin32Descendants(snapshot, runnerPID, runnerTicks);
        const childrenByParent = new Map<number, Win32ProcessRecord[]>();
        for (const proc of snapshot.processes.values()) {
            let list = childrenByParent.get(proc.parentPid);
            if (!list) {
                list = [];
                childrenByParent.set(proc.parentPid, list);
            }
            list.push(proc);
        }

        let backendProc: Win32ProcessRecord | undefined;
        if (backend !== null) {
            for (const child of descendants) {
                if (child.parentPid !== runnerPID) continue;
                const matches = typeof backend === 'number'
                    ? child.pid === backend
                    : Boolean(child.executablePath && sameHostPath(child.executablePath, backend, 'win32'));
                if (matches) {
                    backendProc = child;
                    break;
                }
            }
            if (!backendProc || (backendProc.ownerSid && backendProc.ownerSid !== snapshot.currentOwnerSid)) {
                return blocked('transport-missing', pid);
            }
        }

        const allowedOwners = new Set<number>(backendProc ? [runnerPID, backendProc.pid] : [runnerPID]);
        for (const child of descendants) {
            if (backendProc && child.pid === backendProc.pid) continue;
            pid = child.pid;
            if (bridge && backendProc && child.parentPid === backendProc.pid && isWin32BridgeProcess(child, bridge.entrypoint, bridge.url)) {
                allowedOwners.add(child.pid);
                continue;
            }
            const subprocs = childrenByParent.get(child.pid) ?? [];
            if (isWin32BundledConhost(child) && allowedOwners.has(child.parentPid) && subprocs.length === 0) {
                continue;
            }
            return blocked('runner-group', child.pid);
        }

        const descendantSet = new Set<number>([runnerPID, ...descendants.map(d => d.pid)]);
        const scopeToken = (typeof scope === 'string' ? scope : scope.generation).toLowerCase();
        for (const proc of snapshot.processes.values()) {
            if (descendantSet.has(proc.pid)) continue;
            if (proc.ownerSid && proc.ownerSid !== snapshot.currentOwnerSid) continue;
            const ticks = Number(proc.creationTicks);
            if (!Number.isSafeInteger(ticks) || ticks < runnerTicks) continue;
            if (scopeToken && proc.commandLine.toLowerCase().includes(scopeToken)) {
                return blocked('detached-task-process', proc.pid);
            }
        }
        return { idle: true };
    } catch {
        return blocked('process-read', pid);
    }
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

type ProcessBlock = NonNullable<SessionSleep['processBlock']>;
export type ProcessProbe = { idle: true; codeModeHost?: number; codeModeHostsChildless?: true }
    | { idle: false; reason: string; pid?: number; process?: ProcessBlock['process'] };

const blocked = (reason: string, pid?: number): ProcessProbe => ({ idle: false, reason, pid });

// Expose only a verified member of this runner group or a marked task child.
// No argv, arbitrary executable names, unrelated PIDs or PID-only identity proofs.
async function associatedBlock(child: Process, reason: string): Promise<ProcessProbe> {
    const exe = basename(await readlink(procPath(child.pid) + '/exe'));
    if (!await stillSame(child)) return blocked('identity-changed');
    const name = ['node', 'nodejs'].includes(exe) ? 'node' : /^python(3(\.\d+)?)?$/.test(exe) ? 'python'
        : ['sh', 'bash', 'dash', 'zsh'].includes(exe) ? 'shell' : exe === 'codex' ? 'codex'
        : exe === 'codex-code-mode-host' ? 'code-mode-host' : 'other';
    return { idle: false, reason, pid: child.pid, process: { name, pid: child.pid } };
}

async function isSessionBridge(child: Process, entrypoint: string, url?: string) {
    if (!url || await readlink(procPath(child.pid) + '/exe') !== process.execPath) return false;
    const argv = (await readFile(procPath(child.pid) + '/cmdline', 'utf8')).split('\0');
    if (argv.at(-1) === '') argv.pop();
    if (argv[0] !== process.execPath || argv.at(-3) !== entrypoint || argv.at(-2) !== '--url' || argv.at(-1) !== url) return false;
    // The bin wrapper without Node flags would spawn another process.
    const direct = argv.length === 6 && argv[1] === '--no-warnings' && argv[2] === '--no-deprecation';
    return direct && await stillSame(child);
}

/** Check for children outside the app-server's own terminal/task inventory. */
export async function taskRunnerProcessesIdle(
    transportPID: number, scope: RunnerScope, bridgeEntrypoint: string, bridgeUrl?: string,
): Promise<ProcessProbe> {
    if (isWin32HostOrTest()) {
        return win32TaskRunnerProcessesIdle(transportPID, scope, bridgeEntrypoint, bridgeUrl);
    }
    const runnerPID = process.pid;
    const uid = process.getuid?.();
    if (process.platform !== 'linux' || uid === undefined) return blocked('unsupported');
    let pid = transportPID;
    try {
        const runner = await readLiveProcess(runnerPID);
        const transport = await readLiveProcess(transportPID);
        if (!transport) return blocked('transport-missing');
        if (runner?.group !== runnerPID || transport.parent !== runnerPID || transport.group !== runnerPID
            || transport.start < runner.start) return blocked('transport-owner', transportPID);
        const marker = scopeMarker(scope);
        const names = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
        if (names.length > 32_768) return blocked('process-limit');
        const outside: { process: Process; tagged: boolean }[] = [];
        const servers: { process: Process; exe: string }[] = [];
        const bridges: Process[] = [];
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
                if (args.includes(bridgeEntrypoint) && await isSessionBridge(child, bridgeEntrypoint, bridgeUrl)) {
                    bridges.push(child);
                    continue;
                }
                return await associatedBlock(child, 'runner-group');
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
        if (detached.length || bridges.length) {
            pid = transportPID;
            const path = procPath(transportPID);
            const exe = await readlink(path + '/exe');
            if (basename(exe) === 'codex' && isStdioAppServer((await readFile(path + '/cmdline', 'utf8')).split('\0'))) {
                servers.push({ process: transport, exe });
            }
            if (servers.length !== 1) return blocked('app-server-owner', transportPID);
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
                    return tagged ? await associatedBlock(child, 'detached-task-process') : blocked('app-server-owner', pid);
                }
                // Codex versions differ in whether they forward the workspace marker.
                // Require the exact session endpoint and verified server in either case.
                if (await isSessionBridge(child, bridgeEntrypoint, bridgeUrl)) {
                    bridges.push(child);
                    continue;
                }
                if (!tagged || !await isBundledCodeModeHost(pid, server.exe)) {
                    return await associatedBlock(child, 'detached-task-process');
                }
                if (!await stillSame(child)) return blocked('identity-changed', pid);
                codeModeHost ??= pid;
                codeModeHosts.push(child);
            }
            for (const bridge of bridges) {
                if (bridge.parent !== server.process.pid || bridge.start < server.process.start) return blocked('app-server-owner', bridge.pid);
                if (outside.some(entry => entry.process.parent === bridge.pid)) return blocked('helper-active', bridge.pid);
                if (!await stillSame(bridge)) return blocked('identity-changed');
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
        if (!await stillSame(transport) || !await stillSame(runner)) return blocked('identity-changed', pid);
        return {
            idle: true,
            codeModeHost,
            ...(codeModeHosts.length > 0 ? { codeModeHostsChildless: true as const } : {}),
        };
    } catch {
        return blocked('process-read', pid);
    }
}

export function taskBackendIdle(scope: RunnerScope, backend: number | string | null, bridge?: { entrypoint: string; url: string }): Promise<ProcessProbe> {
    if (isWin32HostOrTest()) {
        return win32TaskBackendIdle(scope, backend, bridge);
    }
    if (backend === null) {
        return taskProcessesIdle(scope, null);
    }
    return taskProcessesIdle(scope, (pid, path) => typeof backend === 'number'
        ? Promise.resolve(pid === backend)
        : readlink(path + '/exe').then(executable => executable === backend), bridge && typeof backend === 'number' ? { ...bridge, parent: backend } : undefined);
}

async function taskProcessesIdle(
    scope: RunnerScope, isBackend: ((pid: number, path: string) => Promise<boolean>) | null,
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
        let transport: Process | undefined;
        const bridges: Process[] = [];
        const parents = new Set<number>();
        for (const name of names) {
            pid = Number(name);
            if (pid === runnerPID) continue;
            const path = `/proc/${name}`;
            try {
                if ((await stat(path)).uid !== uid) continue;
                const child = await readLiveProcess(pid);
                if (!child) continue;
                parents.add(child.parent);
                if (isBackend && !transport && child.parent === runnerPID && child.group === runnerPID && await isBackend(pid, path)) {
                    if (child.start < runnerStartedAt) return blocked('transport-owner');
                    transport = child;
                    continue;
                }
                if (child.group === runnerPID || child.parent === runnerPID || child.parent === companion?.parent) {
                    if (companion && child.parent === companion.parent
                        && await isSessionBridge(child, companion.entrypoint, companion.url)) {
                        bridges.push(child);
                        continue;
                    }
                    if (child.group !== runnerPID && child.parent !== runnerPID) return blocked('runner-group', pid);
                    return await associatedBlock(child, 'runner-group');
                }
                // An older process in another group could not inherit this task.
                if (child.start < runnerStartedAt) continue;
                const probe = await probeOutsideTaskMarker(pid, child.start, marker);
                if (probe.status === 'unreadable') return blocked('process-read', pid);
                if (probe.status === 'ok' && probe.tagged) return await associatedBlock(child, 'detached-task-process');
            } catch (error) {
                if (!gone(error) || await readLiveProcess(pid)) return blocked('process-read', pid);
            }
        }
        if (isBackend) {
            if (!transport) return blocked('transport-missing');
            if (!await stillSame(transport) || !await isBackend(transport.pid, procPath(transport.pid))) return blocked('identity-changed');
            for (const bridge of bridges) {
                if (bridge.start < transport.start) return blocked('transport-owner');
                if (parents.has(bridge.pid)) return blocked('helper-active', bridge.pid);
                if (!await stillSame(bridge)) return blocked('identity-changed');
            }
        }
        return { idle: true };
    } catch {
        return blocked('process-read', pid);
    }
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

export async function taskBackendExited(
    group: number | readonly number[],
    task?: { workspaceID: string; ownerStartTicks: number } | { generation: string; ownerStartTicks?: number },
) {
    if (isWin32HostOrTest()) {
        const groups = typeof group === 'number' ? [group] : [...group];
        const scopeMarkers = task ? ['generation' in task ? task.generation : task.workspaceID] : [];
        return isWin32ProcessTreeExitedAsync(groups, {
            ownerPid: groups.length > 0 ? groups[0] : undefined,
            ownerStartTicks: task?.ownerStartTicks,
            scopeMarkers,
        });
    }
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
