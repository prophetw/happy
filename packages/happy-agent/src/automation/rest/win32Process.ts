import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { MetadataStore } from './store';

export interface Win32ProcessRecord {
    pid: number;
    parentPid: number;
    creationTicks: string;
    bootID: string;
    ownerSid: string;
    logonSessionId: number;
    executablePath: string;
    commandLine: string;
}

export interface Win32ProcessSnapshot {
    bootID: string;
    bootTimeMs: number;
    currentOwnerSid: string;
    processes: Map<number, Win32ProcessRecord>;
}

export interface Win32SnapshotQueryOptions {
    targetPids?: readonly number[];
    minCreationTicks?: number;
    includeAllProcesses?: boolean;
    /** Skip WMI GetOwnerSid calls when only PID/start-time/cmdline are needed (target-PID queries only). */
    skipOwnerSid?: boolean;
}

export interface Win32ProcessProvider {
    querySnapshotSync: (options?: Win32SnapshotQueryOptions) => Win32ProcessSnapshot | null;
    querySnapshotAsync: (options?: Win32SnapshotQueryOptions) => Promise<Win32ProcessSnapshot | null>;
    killTreeSync?: (pid: number) => boolean;
}

let testProvider: Win32ProcessProvider | null = null;
let cachedBootID: string | null = null;
let cachedBootTimeMs: number | null = null;
let cachedOwnerSid: string | null = null;

/** Test-only injection for exercising Windows native identity/tree logic on any OS. */
export function setWin32ProcessProviderForTests(provider: Win32ProcessProvider | null) {
    testProvider = provider;
    cachedBootID = null;
    cachedBootTimeMs = null;
    cachedOwnerSid = null;
}

export function hasWin32ProcessTestProviderForTests(): boolean {
    return testProvider !== null;
}

export function isWin32HostOrTest(): boolean {
    return process.platform === 'win32' || testProvider !== null;
}

/** Deterministic RFC-4122 v5-shaped UUID derived from Windows LastBootUpTime. */
export function deriveWin32BootID(bootTimeMs: number): string {
    const hex = createHash('sha256')
        .update(`happy-win32-boot-v1:${Math.floor(bootTimeMs)}`)
        .digest('hex');
    const variantNibble = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variantNibble}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

/** Deterministic non-negative 31-bit integer derived from a Windows SID for schema uid parity. */
export function win32OwnerUidFromSid(sid: string): number {
    const digest = createHash('sha256').update(`happy-win32-sid-v1:${sid.toUpperCase()}`).digest();
    return (digest.readUInt32BE(0) & 0x7fffffff) || 1;
}

export function normalizeHostPath(pathValue: string, platform: string = process.platform): string {
    if (platform === 'win32' || testProvider !== null) {
        return pathValue.replace(/\//g, '\\').replace(/\\+$/, (m, offset) => (offset <= 2 ? m : '')).toLowerCase();
    }
    return pathValue;
}

export function sameHostPath(a: string, b: string, platform: string = process.platform): boolean {
    if (platform === 'win32' || testProvider !== null) {
        return normalizeHostPath(a, 'win32') === normalizeHostPath(b, 'win32');
    }
    return a === b;
}

export function formatWin32Cgroup(ownerSid: string, logonSessionId: number, executablePath: string): string {
    const normalizedExe = executablePath ? normalizeHostPath(executablePath, 'win32') : 'unknown';
    return `win32:sid:${ownerSid.toUpperCase()}:session:${logonSessionId}:exe:${normalizedExe}`;
}

function buildSnapshotScript(options: Win32SnapshotQueryOptions = {}): string {
    const targetPids = [...new Set((options.targetPids ?? []).filter(p => Number.isSafeInteger(p) && p > 0))];
    const includeAll = options.includeAllProcesses !== false || targetPids.length === 0;
    const skipOwnerSid = options.skipOwnerSid === true && !includeAll;
    const minTicks = typeof options.minCreationTicks === 'number' && Number.isSafeInteger(options.minCreationTicks) && options.minCreationTicks > 0
        ? options.minCreationTicks
        : 0;
    const pidArrayLiteral = targetPids.length > 0 ? `@(${targetPids.join(',')})` : '@()';
    const filterExpr = !includeAll && targetPids.length > 0
        ? targetPids.map(p => `ProcessId=${p}`).join(' OR ')
        : '';

    const needHostHeader = cachedBootTimeMs === null || cachedOwnerSid === null;
    return [
        "$ErrorActionPreference='SilentlyContinue'",
        ...(needHostHeader ? [
            '$mySid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
            '$os=Get-CimInstance Win32_OperatingSystem',
            "if (-not $mySid -or -not $os -or -not $os.LastBootUpTime) { exit 2 }",
            "$bootMs=[int64][Math]::Floor(($os.LastBootUpTime.ToUniversalTime() - [datetime]'1970-01-01Z').TotalMilliseconds)",
        ] : [
            `$mySid='${cachedOwnerSid}'`,
            `$bootMs=[int64]${cachedBootTimeMs}`,
        ]),
        `$minTicks=[int64]${minTicks}`,
        filterExpr
            ? `$raw=@(Get-CimInstance Win32_Process -Filter "${filterExpr}")`
            : '$raw=@(Get-CimInstance Win32_Process)',
        ...(skipOwnerSid ? [] : [
            `$targetSet=New-Object 'System.Collections.Generic.HashSet[int]'`,
            `foreach ($tp in ${pidArrayLiteral}) { [void]$targetSet.Add([int]$tp) }`,
            '$byParent=@{}',
            'foreach ($p in $raw) {',
            '  $pp=[int]$p.ParentProcessId',
            '  if (-not $byParent.ContainsKey($pp)) { $byParent[$pp]=New-Object System.Collections.Generic.List[int] }',
            '  $byParent[$pp].Add([int]$p.ProcessId)',
            '}',
            "$needSid=New-Object 'System.Collections.Generic.HashSet[int]'",
            '$queue=New-Object System.Collections.Generic.Queue[int]',
            'foreach ($tp in $targetSet) { if ($needSid.Add($tp)) { $queue.Enqueue($tp) } }',
            'while ($queue.Count -gt 0) {',
            '  $cur=$queue.Dequeue()',
            '  if ($byParent.ContainsKey($cur)) {',
            '    foreach ($ch in $byParent[$cur]) { if ($needSid.Add($ch)) { $queue.Enqueue($ch) } }',
            '  }',
            '}',
        ]),
        '$out=New-Object System.Collections.Generic.List[object]',
        'foreach ($p in $raw) {',
        '  if (-not $p.CreationDate) { continue }',
        '  $ct=[int64]([Math]::Floor((($p.CreationDate.ToFileTimeUtc() - 116444736000000000L) / 100)))',
        '  if ($ct -le 0) { continue }',
        '  $pidInt=[int]$p.ProcessId',
        '  $exe=if ($p.ExecutablePath) { [string]$p.ExecutablePath } else { "" }',
        '  $cmd=if ($p.CommandLine) { [string]$p.CommandLine } else { "" }',
        '  if ($cmd.Length -gt 8192) { $cmd=$cmd.Substring(0,8192) }',
        '  $owner=""',
        ...(skipOwnerSid ? [] : [
            '  if ($needSid.Contains($pidInt)) {',
            '    try { $r=Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid; if ($r -and $r.ReturnValue -eq 0 -and $r.Sid) { $owner=[string]$r.Sid } } catch {}',
            '  }',
        ]),
        '  $out.Add([PSCustomObject]@{ pid=$pidInt; ppid=[int]$p.ParentProcessId; ct=[string]$ct; sid=$owner; sess=[int]$p.SessionId; exe=$exe; cmd=$cmd })',
        '}',
        '@{ sid=$mySid; bootMs=$bootMs; probePid=[int]$PID; procs=$out } | ConvertTo-Json -Compress -Depth 4',
    ].join('\n');
}

function isWin32SystemPowerShell(executablePath: string): boolean {
    if (!executablePath) return false;
    const norm = normalizeHostPath(executablePath, 'win32');
    return norm.endsWith('\\system32\\windowspowershell\\v1.0\\powershell.exe')
        || norm.endsWith('\\syswow64\\windowspowershell\\v1.0\\powershell.exe');
}

export function parseWin32SnapshotJson(rawStdout: string, callerPid: number = process.pid): Win32ProcessSnapshot | null {
    const trimmed = rawStdout.trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed) as {
        sid?: unknown;
        bootMs?: unknown;
        probePid?: unknown;
        procs?: unknown;
    };
    if (typeof parsed.sid !== 'string' || !parsed.sid.startsWith('S-')
        || typeof parsed.bootMs !== 'number' || !Number.isFinite(parsed.bootMs) || parsed.bootMs <= 0) {
        return null;
    }
    const bootID = deriveWin32BootID(parsed.bootMs);
    const currentOwnerSid = parsed.sid.toUpperCase();
    cachedBootID = bootID;
    cachedBootTimeMs = parsed.bootMs;
    cachedOwnerSid = currentOwnerSid;
    const rawProcs = Array.isArray(parsed.procs) ? parsed.procs : (parsed.procs ? [parsed.procs] : []);
    const processes = new Map<number, Win32ProcessRecord>();
    for (const item of rawProcs) {
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        const pid = Number(row.pid);
        const parentPid = Number(row.ppid);
        const creationTicks = typeof row.ct === 'string' ? row.ct.trim() : '';
        const logonSessionId = Number(row.sess);
        if (!Number.isSafeInteger(pid) || pid <= 0
            || !Number.isSafeInteger(parentPid) || parentPid < 0
            || !/^\d{1,32}$/.test(creationTicks)
            || !Number.isSafeInteger(logonSessionId) || logonSessionId < 0) continue;
        processes.set(pid, {
            pid,
            parentPid,
            creationTicks,
            bootID,
            ownerSid: typeof row.sid === 'string' ? row.sid.toUpperCase() : '',
            logonSessionId,
            executablePath: typeof row.exe === 'string' ? row.exe : '',
            commandLine: typeof row.cmd === 'string' ? row.cmd : '',
        });
    }
    // Strip the transient PowerShell snapshot probe process itself (and any childless
    // System32 conhost attached solely to it) so a runner calling snapshot does not
    // mistake its own exited probe helper for an active task child.
    const probePid = Number(parsed.probePid);
    if (Number.isSafeInteger(probePid) && probePid > 0) {
        const probeProc = processes.get(probePid);
        if (probeProc
            && probeProc.parentPid === callerPid
            && (!probeProc.ownerSid || probeProc.ownerSid === currentOwnerSid)
            && isWin32SystemPowerShell(probeProc.executablePath)) {
            processes.delete(probePid);
            for (const [childPid, child] of processes.entries()) {
                if (child.parentPid !== probePid || !isWin32BundledConhost(child)) continue;
                let hasGrandchild = false;
                for (const other of processes.values()) {
                    if (other.parentPid === childPid) {
                        hasGrandchild = true;
                        break;
                    }
                }
                if (!hasGrandchild) processes.delete(childPid);
            }
        }
    }
    return { bootID, bootTimeMs: parsed.bootMs, currentOwnerSid, processes };
}

function encodedPsArgs(script: string): string[] {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
}

export function queryWin32ProcessSnapshotSync(options?: Win32SnapshotQueryOptions): Win32ProcessSnapshot | null {
    if (testProvider) return testProvider.querySnapshotSync(options);
    if (process.platform !== 'win32') return null;
    try {
        const stdout = execFileSync('powershell.exe', encodedPsArgs(buildSnapshotScript(options)), {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 8000,
            maxBuffer: 16 * 1024 * 1024,
            windowsHide: true,
        });
        return parseWin32SnapshotJson(stdout);
    } catch {
        return null;
    }
}

export function queryWin32ProcessSnapshotAsync(options?: Win32SnapshotQueryOptions): Promise<Win32ProcessSnapshot | null> {
    if (testProvider) return testProvider.querySnapshotAsync(options);
    if (process.platform !== 'win32') return Promise.resolve(null);
    return new Promise((resolvePromise) => {
        execFile('powershell.exe', encodedPsArgs(buildSnapshotScript(options)), {
            encoding: 'utf8',
            timeout: 8000,
            maxBuffer: 16 * 1024 * 1024,
            windowsHide: true,
        }, (error, stdout) => {
            if (error) {
                resolvePromise(null);
                return;
            }
            try {
                resolvePromise(parseWin32SnapshotJson(stdout));
            } catch {
                resolvePromise(null);
            }
        });
    });
}

export function getWin32BootIDSync(): string | null {
    if (testProvider) {
        return testProvider.querySnapshotSync({ targetPids: [process.pid], includeAllProcesses: false })?.bootID ?? null;
    }
    if (process.platform !== 'win32') return null;
    if (cachedBootID) return cachedBootID;
    return queryWin32ProcessSnapshotSync({ targetPids: [process.pid], includeAllProcesses: false })?.bootID ?? null;
}

export function getCurrentWin32OwnerSidSync(): string | null {
    if (testProvider) {
        return testProvider.querySnapshotSync({ targetPids: [process.pid], includeAllProcesses: false })?.currentOwnerSid ?? null;
    }
    if (process.platform !== 'win32') return null;
    if (cachedOwnerSid) return cachedOwnerSid;
    return queryWin32ProcessSnapshotSync({ targetPids: [process.pid], includeAllProcesses: false })?.currentOwnerSid ?? null;
}

export function getCurrentWin32OwnerUidSync(): number | undefined {
    const sid = getCurrentWin32OwnerSidSync();
    return sid ? win32OwnerUidFromSid(sid) : undefined;
}

export function killWin32ProcessTree(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    if (testProvider?.killTreeSync) return testProvider.killTreeSync(pid);
    if (process.platform !== 'win32') return false;
    try {
        execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            timeout: 8000,
            windowsHide: true,
        });
        return true;
    } catch {
        return false;
    }
}

/** Collect all live descendants (excluding rootPid itself) using ParentProcessId edges. */
export function collectWin32Descendants(
    snapshot: Win32ProcessSnapshot,
    rootPid: number,
    minCreationTicks?: number,
): Win32ProcessRecord[] {
    const childrenByParent = new Map<number, Win32ProcessRecord[]>();
    for (const proc of snapshot.processes.values()) {
        if (proc.pid === proc.parentPid) continue;
        let list = childrenByParent.get(proc.parentPid);
        if (!list) {
            list = [];
            childrenByParent.set(proc.parentPid, list);
        }
        list.push(proc);
    }
    const visited = new Set<number>([rootPid]);
    const queue: number[] = [rootPid];
    const descendants: Win32ProcessRecord[] = [];
    while (queue.length > 0) {
        const cur = queue.shift()!;
        const children = childrenByParent.get(cur);
        if (!children) continue;
        for (const child of children) {
            if (visited.has(child.pid)) continue;
            const childTicks = Number(child.creationTicks);
            if (minCreationTicks !== undefined && Number.isSafeInteger(childTicks) && childTicks < minCreationTicks) {
                continue;
            }
            visited.add(child.pid);
            descendants.push(child);
            queue.push(child.pid);
        }
    }
    return descendants;
}

/**
 * Verify that none of the given root PIDs (when matching ownerStartTicks) nor any
 * live descendants/orphans spawned by them remain alive on Windows.
 */
export function isWin32ProcessTreeExitedFromSnapshot(
    snapshot: Win32ProcessSnapshot | null,
    targetPids: readonly number[],
    options?: { ownerPid?: number; ownerStartTicks?: number; scopeMarkers?: readonly string[] },
): boolean {
    if (!snapshot) return false;
    const targets = new Set(targetPids.filter(p => Number.isSafeInteger(p) && p > 0));
    const minTicks = options?.ownerStartTicks;
    const exactOwnerPid = options?.ownerPid;
    const markers = (options?.scopeMarkers ?? []).filter(Boolean).map(m => m.toLowerCase());
    const reusedTargets = new Map<number, number>();

    for (const pid of targets) {
        const live = snapshot.processes.get(pid);
        if (!live) continue;
        const liveTicks = Number(live.creationTicks);
        if (minTicks === undefined || !Number.isSafeInteger(liveTicks)) return false;
        if (exactOwnerPid !== undefined && pid === exactOwnerPid) {
            if (liveTicks === minTicks) return false;
            // Exact owner PID now holds a different process creation timestamp => PID was reused.
            reusedTargets.set(pid, liveTicks);
            continue;
        }
        if (targets.size === 1 && exactOwnerPid === undefined) {
            if (liveTicks === minTicks) return false;
            reusedTargets.set(pid, liveTicks);
            continue;
        }
        // Secondary/dispatch PID without exact start ticks: fail closed if created at/after ownerStartTicks.
        if (liveTicks >= minTicks && (!live.ownerSid || live.ownerSid === snapshot.currentOwnerSid)) {
            return false;
        }
        reusedTargets.set(pid, liveTicks);
    }

    // Check live descendants or orphaned children whose ParentProcessId still points to a dead target PID.
    for (const proc of snapshot.processes.values()) {
        if (proc.ownerSid && proc.ownerSid !== snapshot.currentOwnerSid) continue;
        const procTicks = Number(proc.creationTicks);
        if (minTicks !== undefined && Number.isSafeInteger(procTicks) && procTicks < minTicks) continue;
        if (targets.has(proc.parentPid)) {
            const reusedAt = reusedTargets.get(proc.parentPid);
            // If parentPid was reused by an unrelated process and this child was born at/after
            // that new process started, it belongs to the reused parent, not our exited runner.
            if (reusedAt !== undefined && Number.isSafeInteger(procTicks) && procTicks >= reusedAt) {
                continue;
            }
            return false;
        }
        if (markers.length > 0 && proc.commandLine) {
            const cmdLower = proc.commandLine.toLowerCase();
            if (markers.some(marker => cmdLower.includes(marker))) {
                return false;
            }
        }
    }

    // Also walk descendants of any non-reused live target PID.
    for (const pid of targets) {
        if (reusedTargets.has(pid)) continue;
        if (!snapshot.processes.has(pid)) continue;
        const descendants = collectWin32Descendants(snapshot, pid, minTicks);
        if (descendants.length > 0) return false;
    }

    return true;
}

export function isWin32ProcessTreeExitedSync(
    targetPids: readonly number[],
    options?: { ownerPid?: number; ownerStartTicks?: number; scopeMarkers?: readonly string[] },
): boolean {
    if (!isWin32HostOrTest()) return false;
    const snap = queryWin32ProcessSnapshotSync({
        targetPids,
        minCreationTicks: options?.ownerStartTicks,
        includeAllProcesses: true,
    });
    return isWin32ProcessTreeExitedFromSnapshot(snap, targetPids, options);
}

export async function isWin32ProcessTreeExitedAsync(
    targetPids: readonly number[],
    options?: { ownerPid?: number; ownerStartTicks?: number; scopeMarkers?: readonly string[] },
): Promise<boolean> {
    if (!isWin32HostOrTest()) return false;
    const snap = await queryWin32ProcessSnapshotAsync({
        targetPids,
        minCreationTicks: options?.ownerStartTicks,
        includeAllProcesses: true,
    });
    return isWin32ProcessTreeExitedFromSnapshot(snap, targetPids, options);
}

export const Win32LaunchBindingSchema = z.object({
    version: z.literal(1),
    pid: z.number().int().positive(),
    startTicks: z.string().regex(/^\d{1,32}$/),
    bootID: z.string().uuid(),
    ownerSid: z.string().min(1).max(256),
    executablePath: z.string().min(1).max(4096),
    cgroup: z.string().min(1).max(4096),
    cwd: z.string().min(1).max(4096).refine(isAbsolute),
    machineId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    workerID: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).optional(),
    workspaceID: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    sleepGeneration: z.string().regex(/^[a-f0-9]{32}$/).optional(),
    flavor: z.enum(['codex', 'claude', 'agy', 'codebuddy']).optional(),
    taskSleep: z.boolean().optional(),
    restricted: z.boolean().optional(),
    automationCreate: z.object({
        requestID: z.string().min(1).max(128),
        launchID: z.string().min(1).max(128),
    }).strict().optional(),
    recordedAt: z.number().int().nonnegative(),
}).strict();

export type Win32LaunchBinding = z.infer<typeof Win32LaunchBindingSchema>;

/**
 * Daemon-private Windows launch bindings stored inside the NTFS-ACL-protected
 * Happy home directory. Keyed by (pid, startTicks) so PID reuse can never match
 * an older launch's workspace, sleep generation, or cwd binding.
 */
export class Win32LaunchBindingsStore {
    private readonly store: MetadataStore;
    constructor(readonly directory: string, create = true) {
        this.store = new MetadataStore(directory, 2 * 1024 * 1024, create);
    }
    private key(pid: number, startTicks: string): string {
        return `launch:${pid}:${startTicks}`;
    }
    record(binding: Win32LaunchBinding): boolean {
        try {
            const valid = Win32LaunchBindingSchema.parse(binding);
            this.store.set(this.key(valid.pid, valid.startTicks), valid);
            return true;
        } catch {
            return false;
        }
    }
    read(pid: number, startTicks: string): Win32LaunchBinding | null {
        if (!Number.isSafeInteger(pid) || pid <= 0 || !/^\d{1,32}$/.test(startTicks)) return null;
        try {
            const raw = this.store.get<unknown>(this.key(pid, startTicks));
            if (raw === null) return null;
            return Win32LaunchBindingSchema.parse(raw);
        } catch {
            return null;
        }
    }
}

export function canonicalizeDirectoryForIdentity(cwd: string): string | null {
    if (!cwd || !isAbsolute(cwd)) return null;
    try {
        if (testProvider) {
            return resolve(cwd);
        }
        const real = realpathSync(cwd);
        if (!statSync(real).isDirectory()) return null;
        return real;
    } catch {
        return null;
    }
}

function querySingleWin32ProcessTwiceSync(pid: number): Win32ProcessSnapshot | null {
    if (process.platform !== 'win32') return null;
    const needHostHeader = cachedBootTimeMs === null || cachedOwnerSid === null;
    const script = [
        "$ErrorActionPreference='SilentlyContinue'",
        ...(needHostHeader ? [
            '$mySid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
            '$os=Get-CimInstance Win32_OperatingSystem',
            "if (-not $mySid -or -not $os -or -not $os.LastBootUpTime) { exit 2 }",
            "$bootMs=[int64][Math]::Floor(($os.LastBootUpTime.ToUniversalTime() - [datetime]'1970-01-01Z').TotalMilliseconds)",
        ] : [
            `$mySid='${cachedOwnerSid}'`,
            `$bootMs=[int64]${cachedBootTimeMs}`,
        ]),
        `$p1=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object -First 1`,
        'if (-not $p1 -or -not $p1.CreationDate -or -not $p1.ExecutablePath) { exit 3 }',
        '$r1=Invoke-CimMethod -InputObject $p1 -MethodName GetOwnerSid',
        'if (-not $r1 -or $r1.ReturnValue -ne 0 -or -not $r1.Sid) { exit 3 }',
        '$ct1=[int64]([Math]::Floor((($p1.CreationDate.ToFileTimeUtc() - 116444736000000000L) / 100)))',
        `$p2=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object -First 1`,
        'if (-not $p2 -or -not $p2.CreationDate -or -not $p2.ExecutablePath) { exit 3 }',
        '$r2=Invoke-CimMethod -InputObject $p2 -MethodName GetOwnerSid',
        'if (-not $r2 -or $r2.ReturnValue -ne 0 -or -not $r2.Sid) { exit 3 }',
        '$ct2=[int64]([Math]::Floor((($p2.CreationDate.ToFileTimeUtc() - 116444736000000000L) / 100)))',
        'if ($ct1 -le 0 -or $ct1 -ne $ct2 -or ([string]$r1.Sid).ToUpperInvariant() -ne ([string]$r2.Sid).ToUpperInvariant() -or [int]$p1.SessionId -ne [int]$p2.SessionId -or ([string]$p1.ExecutablePath).ToLowerInvariant() -ne ([string]$p2.ExecutablePath).ToLowerInvariant()) { exit 4 }',
        '$cmd=if ($p2.CommandLine) { [string]$p2.CommandLine } else { "" }',
        'if ($cmd.Length -gt 8192) { $cmd=$cmd.Substring(0,8192) }',
        '$proc=[PSCustomObject]@{ pid=[int]$p2.ProcessId; ppid=[int]$p2.ParentProcessId; ct=[string]$ct2; sid=[string]$r2.Sid; sess=[int]$p2.SessionId; exe=[string]$p2.ExecutablePath; cmd=$cmd }',
        '@{ sid=$mySid; bootMs=$bootMs; probePid=[int]$PID; procs=@($proc) } | ConvertTo-Json -Compress -Depth 4',
    ].join('\n');
    try {
        const stdout = execFileSync('powershell.exe', encodedPsArgs(script), {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 8000,
            maxBuffer: 1024 * 1024,
            windowsHide: true,
        });
        return parseWin32SnapshotJson(stdout);
    } catch {
        return null;
    }
}

export function readWin32ProcessIdentity(pid: number, expectedCwd?: string): {
    pid: number;
    uid: number;
    bootID: string;
    startTicks: string;
    cwd: string;
    cgroup: string;
    processGroup: number;
} | null {
    if (!isWin32HostOrTest() || !Number.isSafeInteger(pid) || pid <= 0) return null;
    const cwd = expectedCwd ? canonicalizeDirectoryForIdentity(expectedCwd) : null;
    if (!cwd) return null;
    if (testProvider) {
        const firstSnap = queryWin32ProcessSnapshotSync({ targetPids: [pid], includeAllProcesses: false });
        const first = firstSnap?.processes.get(pid);
        if (!firstSnap || !first || !first.ownerSid || first.ownerSid !== firstSnap.currentOwnerSid || !first.executablePath) {
            return null;
        }
        const secondSnap = queryWin32ProcessSnapshotSync({ targetPids: [pid], includeAllProcesses: false });
        const second = secondSnap?.processes.get(pid);
        if (!secondSnap || !second || secondSnap.bootID !== firstSnap.bootID
            || second.creationTicks !== first.creationTicks
            || second.ownerSid !== first.ownerSid
            || second.logonSessionId !== first.logonSessionId
            || !sameHostPath(second.executablePath, first.executablePath, 'win32')) {
            return null;
        }
        return {
            pid,
            uid: win32OwnerUidFromSid(second.ownerSid),
            bootID: secondSnap.bootID,
            startTicks: second.creationTicks,
            cwd,
            cgroup: formatWin32Cgroup(second.ownerSid, second.logonSessionId, second.executablePath),
            processGroup: pid,
        };
    }
    const snap = querySingleWin32ProcessTwiceSync(pid);
    const proc = snap?.processes.get(pid);
    if (!snap || !proc || !proc.ownerSid || proc.ownerSid !== snap.currentOwnerSid || !proc.executablePath) {
        return null;
    }
    return {
        pid,
        uid: win32OwnerUidFromSid(proc.ownerSid),
        bootID: snap.bootID,
        startTicks: proc.creationTicks,
        cwd,
        cgroup: formatWin32Cgroup(proc.ownerSid, proc.logonSessionId, proc.executablePath),
        processGroup: pid,
    };
}

export function isWin32BundledConhost(proc: Win32ProcessRecord): boolean {
    if (!proc.executablePath) return false;
    const norm = normalizeHostPath(proc.executablePath, 'win32');
    return norm.endsWith('\\system32\\conhost.exe') || norm.endsWith('\\syswow64\\conhost.exe');
}

export function win32BindingsDirectory(happyHomeDir: string): string {
    return join(happyHomeDir, 'win32-launch-bindings');
}
