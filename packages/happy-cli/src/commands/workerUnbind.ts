import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import { homedir, uptime } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { currentProcessOwnerUid, readHostProcess, sameHostPath, type LinuxProcessIdentity } from 'happy-agent/automation';

export interface InFlightTaskSummary {
    id: string;
    sessionID?: string;
    state: string;
    pid?: number;
    alive?: boolean;
}

export interface AssociatedSessionProcess {
    sessionID: string;
    pid: number;
    source: 'daemon_list' | 'sessions_file' | 'sleep_file' | 'process_archive' | 'process_proof';
    machineId?: string;
    cwd?: string;
    savedAt?: number;
    processGroup?: number;
    identity?: LinuxProcessIdentity;
    daemonTracked?: boolean;
}

export type OwnershipVerdict = 'owned' | 'foreign' | 'unverifiable';

export interface WorkerUnbindOptions {
    happyHomeDir: string;
    workerConfigPath?: string;
    enrollmentPath?: string;
    /** Force unbind even when in-flight tasks/child processes are still running (cancels/stops them). */
    cancelInFlight?: boolean;
    /**
     * Explicitly clear local old-site credentials/config even when Control, Relay, or session teardown
     * cannot be confirmed (e.g. old host permanently lost/unreachable). Result status still remains 'unconfirmed'.
     */
    forceLocalClear?: boolean;
    /** Optional dry-run inspection without mutating state. */
    dryRun?: boolean;
    /** Disable systemd/Windows autostart entries (default true). */
    disableAutostart?: boolean;
    /** Injectable fetch for isolated tests. */
    fetchFn?: typeof fetch;
    /** Injectable autostart disabler for tests/platform hooks. */
    disableAutostartFn?: () => Promise<{ attempted: boolean; disabled: boolean; detail: string }>;
    /** Injectable daemon stopper for tests/platform hooks. */
    stopDaemonFn?: () => Promise<{ attempted: boolean; stopped: boolean; detail: string }>;
    /** Injectable process liveness probe. */
    isPidAliveFn?: (pid: number) => boolean;
    /** Injectable POSIX process-group liveness probe. */
    isProcessGroupAliveFn?: (pgid: number) => boolean;
    /** Injectable session process ownership verifier for isolated tests. */
    verifySessionOwnershipFn?: (proc: AssociatedSessionProcess) => OwnershipVerdict;
    /** Injectable session process stopper for isolated tests. */
    stopSessionProcessFn?: (proc: AssociatedSessionProcess) => Promise<{ stopped: boolean; method: string; detail?: string }>;
    /** Override machine queue/proofs base directory (defaults to ~/.local/state/happy-control/machines). */
    machineStateBaseDir?: string;
    /** Override system boot timestamp in ms (defaults to Date.now() - os.uptime() * 1000). */
    bootTimeMs?: number;
    /** Injectable sleep for deterministic tests. */
    sleepFn?: (ms: number) => Promise<void>;
}

export interface WorkerUnbindResult {
    status: 'confirmed' | 'unconfirmed' | 'blocked_inflight';
    dryRun: boolean;
    checkedAt: string;
    inFlightTasks: InFlightTaskSummary[];
    aliveChildPids: number[];
    sessionsStop: {
        discovered: Array<{ sessionID: string; pid: number; source: string }>;
        stopped: Array<{ sessionID: string; pid: number; method: string }>;
        failed: Array<{ sessionID: string; pid: number; reason: string }>;
        unconfirmed: Array<{ sessionID: string; pid: number; reason: string }>;
        skippedUnowned: Array<{ sessionID: string; pid: number; reason: string }>;
        deactivatedSessionIDs: string[];
        status: 'confirmed' | 'unconfirmed' | 'skipped';
    };
    daemonStop: { attempted: boolean; stopped: boolean; detail: string };
    autostart: { attempted: boolean; disabled: boolean; detail: string };
    controlConnection: {
        endpoint: string | null;
        workerID: string | null;
        staticWorker: boolean;
        enrollmentRevoked: 'revoked' | 'static_immutable' | 'not_found' | 'skipped' | 'unconfirmed';
        revokedRegistrationIDs: string[];
        grantsDeleted: string[];
        grantsFailed: string[];
        localConfigCleared: boolean;
        detail?: string;
        status: 'confirmed' | 'unconfirmed' | 'skipped';
    };
    relayConnection: {
        relayURL: string | null;
        machineId: string | null;
        reachable: boolean | null;
        localCredentialsCleared: boolean;
        detail?: string;
        status: 'confirmed' | 'unconfirmed' | 'skipped';
    };
    unknownTasksPendingManualReconcile: InFlightTaskSummary[];
    credentialsToRotateIfOldHostUnreachable: string[];
    receiptPath: string | null;
}

const DEFAULT_ROTATE_CHECKLIST = [
    '模型 API Key（如 OPENAI_API_KEY / ANTHROPIC_API_KEY / 供应商密钥）',
    'Git 推送凭据 / SSH Key / Personal Access Token',
    '旧站可能留存的外部 REST / MCP 服务令牌',
];

function defaultSleep(ms: number): Promise<void> {
    return new Promise(resolveTimer => setTimeout(resolveTimer, ms));
}

function defaultIsPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (process.platform === 'linux') {
        try {
            const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
            const state = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[0];
            if (state === 'Z' || state === 'X') return false;
        } catch (error: any) {
            if (error?.code === 'ENOENT') return false;
        }
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: any) {
        return error?.code === 'EPERM';
    }
}

function defaultIsProcessGroupAlive(pgid: number): boolean {
    if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid <= 1) return false;
    try {
        process.kill(-pgid, 0);
        return true;
    } catch (error: any) {
        return error?.code === 'EPERM';
    }
}

async function waitForPidExit(
    pid: number,
    timeoutMs: number,
    isPidAlive: (pid: number) => boolean,
    sleepFn: (ms: number) => Promise<void>,
    pgid?: number,
    isGroupAlive?: (group: number) => boolean,
    extraStillAlive?: () => boolean,
): Promise<boolean> {
    const stillUp = () => isPidAlive(pid) || Boolean(pgid && pgid > 1 && isGroupAlive?.(pgid)) || Boolean(extraStillAlive?.());
    if (!stillUp()) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await sleepFn(50);
        if (!stillUp()) return true;
    }
    return !stillUp();
}

function readJsonSafe(filePath: string): any {
    try {
        if (!existsSync(filePath)) return null;
        return JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
}

function sha256Hex(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function extractApiErrorCode(body: any): string {
    if (typeof body?.error?.code === 'string') return body.error.code;
    if (typeof body?.error === 'string') return body.error;
    if (typeof body?.code === 'string') return body.code;
    return '';
}

function resolveControlOrigin(controlBase: string): string | null {
    try {
        const parsed = new URL(controlBase);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return parsed.origin;
    } catch {
        return null;
    }
}

function sameProcessIdentity(a: LinuxProcessIdentity, b: LinuxProcessIdentity): boolean {
    return a.pid === b.pid
        && a.uid === b.uid
        && a.bootID === b.bootID
        && a.startTicks === b.startTicks
        && sameHostPath(a.cwd, b.cwd)
        && a.cgroup === b.cgroup
        && (a.processGroup === undefined || b.processGroup === undefined || a.processGroup === b.processGroup);
}

function readLinuxProcDetails(pid: number): {
    uid: number;
    pgid: number | undefined;
    cwd: string | null;
    cmdline: string;
    env: Record<string, string> | null;
} | null {
    if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
    try {
        const root = `/proc/${pid}`;
        const statText = readFileSync(`${root}/stat`, 'utf8');
        const fields = statText.slice(statText.lastIndexOf(')') + 2).trim().split(/\s+/);
        if (fields[0] === 'Z' || fields[0] === 'X') return null;
        const uid = statSync(root).uid;
        const pgidNum = Number(fields[2]);
        const pgid = Number.isInteger(pgidNum) && pgidNum > 0 ? pgidNum : undefined;
        let cwd: string | null = null;
        try { cwd = realpathSync(readlinkSync(`${root}/cwd`)); } catch {}
        let cmdline = '';
        try { cmdline = readFileSync(`${root}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim(); } catch {}
        let env: Record<string, string> | null = null;
        try {
            const rawEnv = readFileSync(`${root}/environ`, 'utf8');
            env = {};
            for (const entry of rawEnv.split('\0')) {
                const eq = entry.indexOf('=');
                if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
            }
        } catch {}
        return { uid, pgid, cwd, cmdline, env };
    } catch {
        return null;
    }
}

interface VerifiedDescendant {
    pid: number;
    startTicks: string;
    uid: number;
}

function readLinuxStatIdentity(pid: number): { ppid: number; startTicks: string; uid: number } | null {
    if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
    try {
        const root = `/proc/${pid}`;
        const statText = readFileSync(`${root}/stat`, 'utf8');
        const fields = statText.slice(statText.lastIndexOf(')') + 2).trim().split(/\s+/);
        if (fields[0] === 'Z' || fields[0] === 'X') return null;
        const ppid = Number(fields[1]);
        const startTicks = fields[19];
        const uid = statSync(root).uid;
        if (!Number.isInteger(ppid) || !startTicks) return null;
        return { ppid, startTicks, uid };
    } catch {
        return null;
    }
}

function readLinuxDescendants(rootPid: number, expectedUid: number | undefined): VerifiedDescendant[] {
    if (process.platform !== 'linux' || !Number.isInteger(rootPid) || rootPid <= 1) return [];
    const byPpid = new Map<number, VerifiedDescendant[]>();
    let entries: Dirent[];
    try {
        entries = readdirSync('/proc', { withFileTypes: true });
    } catch {
        return [];
    }
    for (const ent of entries) {
        if (!ent.isDirectory() || !/^\d+$/.test(ent.name)) continue;
        const pid = Number(ent.name);
        if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
        const meta = readLinuxStatIdentity(pid);
        if (!meta) continue;
        if (expectedUid !== undefined && meta.uid !== expectedUid) continue;
        const list = byPpid.get(meta.ppid);
        const item: VerifiedDescendant = { pid, startTicks: meta.startTicks, uid: meta.uid };
        if (list) list.push(item);
        else byPpid.set(meta.ppid, [item]);
    }
    const descendants: VerifiedDescendant[] = [];
    const visited = new Set<number>([rootPid]);
    const queue = [rootPid];
    while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const child of byPpid.get(cur) ?? []) {
            if (visited.has(child.pid)) continue;
            visited.add(child.pid);
            descendants.push(child);
            queue.push(child.pid);
        }
    }
    return descendants;
}

function isVerifiedDescendantAlive(desc: VerifiedDescendant): boolean {
    const live = readLinuxStatIdentity(desc.pid);
    return Boolean(live && live.uid === desc.uid && live.startTicks === desc.startTicks);
}

function looksLikeHappySessionCmdline(cmdline: string): boolean {
    if (!cmdline) return false;
    return /(?:^|[\s/\\])(happy(?:\.mjs)?|codex|claude|codebuddy|agy)(?:[\s]|$)|--started-by\s+daemon|happy-cli|happy-control-worker/i.test(cmdline);
}

function defaultVerifySessionOwnership(
    proc: AssociatedSessionProcess,
    home: string,
    bootTimeMs: number,
): OwnershipVerdict {
    if (proc.daemonTracked) return 'owned';
    if (proc.pid === process.pid || proc.pid <= 1) return 'foreign';

    const myUid = currentProcessOwnerUid();

    // 1. Strongest proof: kernel-recorded LinuxProcessIdentity (taskOwner / SessionProcessProofs).
    if (proc.identity) {
        const live = readHostProcess(proc.pid, proc.identity.cwd);
        if (!live) return 'owned'; // Already exited (or unreadable only if gone; checked by isPidAlive).
        if (myUid !== undefined && live.uid !== myUid) return 'foreign';
        return sameProcessIdentity(proc.identity, live) ? 'owned' : 'foreign';
    }

    // 2. Reject pre-boot records to prevent killing recycled PIDs after reboot.
    if (proc.savedAt !== undefined && proc.savedAt < bootTimeMs) {
        return 'foreign';
    }

    // 3. Linux /proc inspection: verify same UID, HAPPY_HOME_DIR isolation, and command identity.
    if (process.platform === 'linux') {
        const details = readLinuxProcDetails(proc.pid);
        if (!details) return defaultIsPidAlive(proc.pid) ? 'unverifiable' : 'owned';
        if (myUid !== undefined && details.uid !== myUid) return 'foreign';

        if (details.env !== null) {
            const envHome = details.env.HAPPY_HOME_DIR;
            if (typeof envHome === 'string' && envHome.trim()) {
                const resolvedEnvHome = resolve(envHome.trim());
                if (!sameHostPath(resolvedEnvHome, home)) {
                    // Explicitly belongs to a DIFFERENT Happy instance! Never touch it.
                    return 'foreign';
                }
                return 'owned';
            }
            // No HAPPY_HOME_DIR in process env: only match if this home is default ~/.happy
            // AND cmdline clearly identifies a Happy session process.
            const defaultHome = resolve(homedir(), '.happy');
            if (!sameHostPath(home, defaultHome)) {
                return looksLikeHappySessionCmdline(details.cmdline) ? 'unverifiable' : 'foreign';
            }
            if (looksLikeHappySessionCmdline(details.cmdline)) {
                if (proc.cwd && details.cwd && !sameHostPath(details.cwd, proc.cwd)) return 'foreign';
                return 'owned';
            }
            return 'foreign';
        }

        // Could not read /proc/<pid>/environ (e.g. restricted permissions): fail closed.
        return 'unverifiable';
    }

    // 4. Non-Linux fallback (Windows / macOS): require live host process owned by current user.
    const live = readHostProcess(proc.pid, proc.cwd);
    if (!live) return defaultIsPidAlive(proc.pid) ? 'unverifiable' : 'owned';
    if (myUid !== undefined && live.uid !== myUid) return 'foreign';
    if (proc.cwd && !sameHostPath(live.cwd, proc.cwd)) return 'foreign';
    return 'unverifiable';
}

function readShardedProcessArchive(
    procDir: string,
    expectedMachineId: string | null,
    bootTimeMs: number,
): AssociatedSessionProcess[] {
    if (!existsSync(procDir)) return [];
    const latestBySession = new Map<string, AssociatedSessionProcess>();

    const consider = (
        sessionID: string,
        pid: number,
        machineId: string | undefined,
        savedAt: number | undefined,
    ) => {
        if (!sessionID || !Number.isInteger(pid) || pid <= 0) return;
        if (expectedMachineId && machineId && machineId !== expectedMachineId) return;
        if (savedAt !== undefined && savedAt < bootTimeMs) return;
        const prev = latestBySession.get(sessionID);
        if (!prev || (savedAt ?? 0) >= (prev.savedAt ?? 0)) {
            latestBySession.set(sessionID, {
                sessionID,
                pid,
                source: 'process_archive',
                ...(machineId ? { machineId } : {}),
                ...(savedAt !== undefined ? { savedAt } : {}),
            });
        }
    };

    const visit = (dir: string, depth: number) => {
        if (depth > 2) return;
        let entries: Dirent[];
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const ent of entries) {
            const full = join(dir, ent.name);
            if (ent.isDirectory()) {
                visit(full, depth + 1);
                continue;
            }
            if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
            const data = readJsonSafe(full);
            if (!data || typeof data !== 'object') continue;

            // Layout 2 (MetadataStore envelope): { key: "process:...", value: { sessionID, process: { savedAt, metadata: { machineId, hostPid, startedBy, startedFromDaemon } } } }
            const archived = data.value && typeof data.value === 'object' ? data.value : data;
            const procObj = archived?.process && typeof archived.process === 'object' ? archived.process : archived;
            const meta = procObj?.metadata && typeof procObj.metadata === 'object' ? procObj.metadata : archived?.metadata;
            const sessionID = typeof archived?.sessionID === 'string'
                ? archived.sessionID
                : (typeof data?.sessionID === 'string' ? data.sessionID : (depth === 0 ? ent.name.replace(/\.json$/, '') : ''));
            const pid = Number(meta?.hostPid ?? procObj?.hostPid ?? procObj?.pid ?? archived?.pid);
            const machineId = typeof meta?.machineId === 'string'
                ? meta.machineId
                : (typeof archived?.machineId === 'string' ? archived.machineId : undefined);
            const savedAtRaw = Number(procObj?.savedAt ?? archived?.savedAt);
            const savedAt = Number.isFinite(savedAtRaw) && savedAtRaw > 0 ? savedAtRaw : undefined;
            consider(sessionID, pid, machineId, savedAt);
        }
    };

    visit(procDir, 0);
    return [...latestBySession.values()];
}

function readPersistedSessionRecords(
    happyHomeDir: string,
    expectedMachineId: string | null,
    bootTimeMs: number,
): AssociatedSessionProcess[] {
    const out: AssociatedSessionProcess[] = [];

    const addFromPersisted = (sessionID: string, session: any, source: 'sessions_file' | 'sleep_file') => {
        if (!session || typeof session !== 'object') return;
        const meta = session.metadata && typeof session.metadata === 'object' ? session.metadata : {};
        const machineId = typeof meta.machineId === 'string' ? meta.machineId : undefined;
        if (expectedMachineId && machineId && machineId !== expectedMachineId) return;
        const identity: LinuxProcessIdentity | undefined = session.taskOwner?.identity;
        const pid = Number(identity?.pid ?? meta.hostPid);
        if (!Number.isInteger(pid) || pid <= 0) return;
        const savedAtRaw = Number(session.savedAt);
        const savedAt = Number.isFinite(savedAtRaw) && savedAtRaw > 0 ? savedAtRaw : undefined;
        if (!identity && savedAt !== undefined && savedAt < bootTimeMs) return;
        const cwd = typeof identity?.cwd === 'string' ? identity.cwd : (typeof meta.path === 'string' ? meta.path : undefined);
        const processGroup = Number.isInteger(identity?.processGroup) ? identity!.processGroup : undefined;
        out.push({
            sessionID,
            pid,
            source,
            ...(machineId ? { machineId } : {}),
            ...(cwd ? { cwd } : {}),
            ...(savedAt !== undefined ? { savedAt } : {}),
            ...(processGroup !== undefined ? { processGroup } : {}),
            ...(identity ? { identity } : {}),
        });
    };

    const sessionsFile = readJsonSafe(join(happyHomeDir, 'sessions.json'));
    if (sessionsFile?.sessions && typeof sessionsFile.sessions === 'object') {
        for (const [id, session] of Object.entries(sessionsFile.sessions)) {
            addFromPersisted(id, session, 'sessions_file');
        }
    }

    const sleepDir = join(happyHomeDir, 'sessions.json.sleep');
    if (existsSync(sleepDir)) {
        try {
            for (const ent of readdirSync(sleepDir, { withFileTypes: true })) {
                if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
                const env = readJsonSafe(join(sleepDir, ent.name));
                if (env?.version === 1 && typeof env.id === 'string' && env.session) {
                    addFromPersisted(env.id, env.session, 'sleep_file');
                }
            }
        } catch {}
    }

    return out;
}

function readProcessProofRecords(
    machineStateDir: string | null,
    expectedMachineId: string | null,
): AssociatedSessionProcess[] {
    if (!machineStateDir || !expectedMachineId) return [];
    const proofsDir = join(machineStateDir, 'session-process-proofs');
    if (!existsSync(proofsDir)) return [];
    const out: AssociatedSessionProcess[] = [];
    try {
        for (const ent of readdirSync(proofsDir, { withFileTypes: true })) {
            if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
            const envelope = readJsonSafe(join(proofsDir, ent.name));
            const proof = envelope?.value;
            if (!proof || proof.version !== 1 || proof.machineID !== expectedMachineId) continue;
            const identity = proof.identity as LinuxProcessIdentity | undefined;
            if (!identity || !Number.isInteger(identity.pid) || identity.pid <= 0) continue;
            out.push({
                sessionID: String(proof.sessionID),
                pid: identity.pid,
                source: 'process_proof',
                machineId: proof.machineID,
                cwd: typeof proof.directory === 'string' ? proof.directory : identity.cwd,
                processGroup: identity.processGroup,
                identity,
            });
        }
    } catch {}
    return out;
}

async function queryDaemonChildren(
    happyHomeDir: string,
    fetchFn: typeof fetch,
    isPidAlive: (pid: number) => boolean,
): Promise<{ httpPort: number | null; pid: number | null; children: AssociatedSessionProcess[] }> {
    const state = readJsonSafe(join(happyHomeDir, 'daemon.state.json'));
    if (!state) return { httpPort: null, pid: null, children: [] };
    const pid = Number(state.pid);
    const httpPort = Number(state.httpPort);
    if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
        return { httpPort: null, pid: Number.isInteger(pid) ? pid : null, children: [] };
    }
    if (!Number.isInteger(httpPort) || httpPort <= 0 || httpPort > 65535) {
        return { httpPort: null, pid, children: [] };
    }
    try {
        const res = await fetchFn(`http://127.0.0.1:${httpPort}/list`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return { httpPort, pid, children: [] };
        const body = await res.json().catch(() => null) as any;
        const rows = Array.isArray(body?.children) ? body.children : [];
        const children: AssociatedSessionProcess[] = [];
        for (const row of rows) {
            const childPid = Number(row?.pid);
            const sessionID = typeof row?.happySessionId === 'string' ? row.happySessionId : '';
            if (!sessionID || !Number.isInteger(childPid) || childPid <= 0) continue;
            children.push({
                sessionID,
                pid: childPid,
                source: 'daemon_list',
                daemonTracked: true,
            });
        }
        return { httpPort, pid, children };
    } catch {
        return { httpPort, pid, children: [] };
    }
}

function mergeAssociatedSessions(lists: AssociatedSessionProcess[][]): AssociatedSessionProcess[] {
    const byKey = new Map<string, AssociatedSessionProcess>();
    for (const list of lists) {
        for (const item of list) {
            const key = `${item.sessionID}:${item.pid}`;
            const prev = byKey.get(key);
            if (!prev) {
                byKey.set(key, { ...item });
            } else {
                byKey.set(key, {
                    ...prev,
                    ...item,
                    daemonTracked: Boolean(prev.daemonTracked || item.daemonTracked),
                    identity: item.identity ?? prev.identity,
                    processGroup: item.processGroup ?? prev.processGroup,
                    cwd: item.cwd ?? prev.cwd,
                    machineId: item.machineId ?? prev.machineId,
                    savedAt: Math.max(prev.savedAt ?? 0, item.savedAt ?? 0) || undefined,
                });
            }
        }
    }
    return [...byKey.values()];
}

/**
 * Inspect local Worker queue and session process records for genuinely in-flight tasks & live session PIDs.
 */
export function inspectWorkerInFlightState(
    happyHomeDir: string,
    isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
    options?: {
        machineId?: string | null;
        workerID?: string | null;
        machineStateBaseDir?: string;
        bootTimeMs?: number;
    },
): {
    inFlightTasks: InFlightTaskSummary[];
    aliveChildPids: number[];
    associatedSessions: AssociatedSessionProcess[];
} {
    const inFlightTasks: InFlightTaskSummary[] = [];
    const aliveChildPids = new Set<number>();
    const expectedMachineId = options?.machineId ?? null;
    const expectedWorkerID = options?.workerID ?? null;
    const bootTimeMs = options?.bootTimeMs ?? (Date.now() - uptime() * 1000);
    const machineStateDir = expectedMachineId
        ? join(options?.machineStateBaseDir ?? join(homedir(), '.local/state/happy-control/machines'), sha256Hex(expectedMachineId))
        : null;

    // 1. Scan durable Worker queues for non-terminal tasks (queued/waiting-resource/preparing/running/canceling).
    const queueDirs = [join(happyHomeDir, 'automation-worker')];
    if (machineStateDir && existsSync(machineStateDir)) queueDirs.push(machineStateDir);

    const seenQueueFiles = new Set<string>();
    const scanQueueDir = (dir: string, depth = 0) => {
        if (depth > 3 || !existsSync(dir)) return;
        let entries: Dirent[];
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const ent of entries) {
            const full = join(dir, ent.name);
            if (ent.isDirectory()) {
                scanQueueDir(full, depth + 1);
            } else if (ent.isFile() && ent.name === 'queue.json') {
                const resolved = resolve(full);
                if (seenQueueFiles.has(resolved)) continue;
                seenQueueFiles.add(resolved);
                const data = readJsonSafe(full);
                const tasks = Array.isArray(data?.tasks) ? data.tasks : (Array.isArray(data) ? data : []);
                for (const task of tasks) {
                    if (expectedWorkerID && typeof task?.workerID === 'string' && task.workerID !== expectedWorkerID) continue;
                    const state = String(task?.state ?? 'unknown');
                    if (!['completed', 'cancelled', 'failed'].includes(state)) {
                        const pid = Number(task?.pid ?? task?.processID);
                        const alive = Number.isInteger(pid) && pid > 0 ? isPidAlive(pid) : undefined;
                        if (alive && pid > 0) aliveChildPids.add(pid);
                        inFlightTasks.push({
                            id: String(task?.id ?? task?.requestID ?? 'unknown'),
                            sessionID: typeof task?.sessionID === 'string' ? task.sessionID : undefined,
                            state,
                            ...(Number.isInteger(pid) && pid > 0 ? { pid, alive } : {}),
                        });
                    }
                }
            }
        }
    };
    for (const qDir of queueDirs) scanQueueDir(qDir);

    // 2. Discover associated session processes from sharded sessions.json.processes, sessions.json,
    //    sessions.json.sleep, and machine session-process-proofs.
    const discovered = mergeAssociatedSessions([
        readShardedProcessArchive(join(happyHomeDir, 'sessions.json.processes'), expectedMachineId, bootTimeMs),
        readPersistedSessionRecords(happyHomeDir, expectedMachineId, bootTimeMs),
        readProcessProofRecords(machineStateDir, expectedMachineId),
    ]);
    const associatedSessions = discovered.filter(item =>
        isPidAlive(item.pid)
        || Boolean(item.processGroup && item.processGroup === item.pid && defaultIsProcessGroupAlive(item.processGroup)),
    );
    for (const proc of associatedSessions) {
        if (isPidAlive(proc.pid)) aliveChildPids.add(proc.pid);
    }

    return { inFlightTasks, aliveChildPids: [...aliveChildPids], associatedSessions };
}

async function defaultDisableAutostart(): Promise<{ attempted: boolean; disabled: boolean; detail: string }> {
    if (process.platform === 'linux') {
        const units = ['happy-automation-worker.service', 'happy-daemon.service'];
        const disabledUnits: string[] = [];
        for (const unit of units) {
            try {
                execFileSync('systemctl', ['--user', 'disable', '--now', unit], { stdio: 'ignore', timeout: 5000 });
                disabledUnits.push(`user:${unit}`);
            } catch {}
        }
        return {
            attempted: true,
            disabled: true,
            detail: disabledUnits.length ? `disabled ${disabledUnits.join(', ')}` : 'no active user autostart unit found',
        };
    }
    return { attempted: false, disabled: false, detail: `platform ${process.platform} autostart handled by launcher` };
}

async function stopOwnedSessionProcess(
    proc: AssociatedSessionProcess,
    ctx: {
        daemonHttpPort: number | null;
        fetchFn: typeof fetch;
        isPidAlive: (pid: number) => boolean;
        isGroupAlive: (pgid: number) => boolean;
        verifyOwnership: (p: AssociatedSessionProcess) => OwnershipVerdict;
        sleepFn: (ms: number) => Promise<void>;
    },
): Promise<{ outcome: 'stopped' | 'failed' | 'unconfirmed' | 'skipped_unowned'; method?: string; reason?: string }> {
    const myUid = currentProcessOwnerUid();
    const initialLinux = process.platform === 'linux' ? readLinuxProcDetails(proc.pid) : null;
    const rawPgid = proc.processGroup ?? proc.identity?.processGroup ?? initialLinux?.pgid;
    const pgid = (process.platform !== 'win32' && Number.isInteger(rawPgid) && rawPgid === proc.pid && rawPgid! > 1 && rawPgid !== process.pid)
        ? rawPgid
        : undefined;
    let verifiedDescendants: VerifiedDescendant[] = [];
    const anyDescendantAlive = () => verifiedDescendants.some(isVerifiedDescendantAlive);
    const stillRunning = () => ctx.isPidAlive(proc.pid) || Boolean(pgid && ctx.isGroupAlive(pgid)) || anyDescendantAlive();

    if (!stillRunning()) {
        return { outcome: 'stopped', method: 'already_exited' };
    }

    // 1. Reuse the live daemon's own /stop-session mechanism first (kills detached process group safely).
    if (ctx.daemonHttpPort && proc.daemonTracked) {
        if (process.platform === 'linux' && initialLinux && (myUid === undefined || initialLinux.uid === myUid)) {
            verifiedDescendants = readLinuxDescendants(proc.pid, myUid);
        }
        try {
            await ctx.fetchFn(`http://127.0.0.1:${ctx.daemonHttpPort}/stop-session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId: proc.sessionID }),
                signal: AbortSignal.timeout(3000),
            });
        } catch {}
        const exited = await waitForPidExit(proc.pid, 3500, ctx.isPidAlive, ctx.sleepFn, pgid, ctx.isGroupAlive, anyDescendantAlive);
        if (exited) {
            return { outcome: 'stopped', method: 'daemon_stop_session' };
        }
    }

    // 2. Direct fallback (e.g. daemon already exited or grandchildren survived): strictly verify ownership first!
    const verdict = ctx.verifyOwnership(proc);
    if (verdict === 'foreign') {
        return { outcome: 'skipped_unowned', reason: 'process_not_owned_by_worker' };
    }
    if (verdict === 'unverifiable') {
        return { outcome: 'unconfirmed', reason: 'ownership_unverifiable' };
    }
    if (process.platform === 'linux' && verifiedDescendants.length === 0 && ctx.isPidAlive(proc.pid)) {
        verifiedDescendants = readLinuxDescendants(proc.pid, myUid);
    }
    if (!stillRunning()) {
        return { outcome: 'stopped', method: 'already_exited' };
    }

    if (process.platform === 'win32') {
        try {
            spawnSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], {
                stdio: 'ignore',
                timeout: 5000,
                windowsHide: true,
            });
        } catch {}
        const exited = await waitForPidExit(proc.pid, 3000, ctx.isPidAlive, ctx.sleepFn);
        return exited
            ? { outcome: 'stopped', method: 'win32_taskkill_tree' }
            : { outcome: 'failed', reason: `session_pid_${proc.pid}_still_alive` };
    }

    const sendSignal = (sig: NodeJS.Signals) => {
        if (pgid) {
            try { process.kill(-pgid, sig); } catch {}
        }
        if (ctx.isPidAlive(proc.pid)) {
            try { process.kill(proc.pid, sig); } catch {}
        }
        // Also signal any verified descendants (e.g. MCP/codex grandchildren that called setsid()).
        for (const desc of verifiedDescendants) {
            if (isVerifiedDescendantAlive(desc)) {
                try { process.kill(desc.pid, sig); } catch {}
            }
        }
    };

    sendSignal('SIGTERM');
    if (await waitForPidExit(proc.pid, 3500, ctx.isPidAlive, ctx.sleepFn, pgid, ctx.isGroupAlive, anyDescendantAlive)) {
        return { outcome: 'stopped', method: pgid ? 'process_group_sigterm' : 'pid_sigterm' };
    }

    // Re-verify ownership before escalating to SIGKILL so a recycled PID can never be killed.
    if (ctx.isPidAlive(proc.pid) && ctx.verifyOwnership(proc) !== 'owned') {
        return stillRunning()
            ? { outcome: 'unconfirmed', reason: 'ownership_changed_before_sigkill' }
            : { outcome: 'stopped', method: 'exited_before_sigkill' };
    }
    sendSignal('SIGKILL');
    if (await waitForPidExit(proc.pid, 2000, ctx.isPidAlive, ctx.sleepFn, pgid, ctx.isGroupAlive, anyDescendantAlive)) {
        return { outcome: 'stopped', method: pgid ? 'process_group_sigkill' : 'pid_sigkill' };
    }
    return { outcome: 'failed', reason: `session_pid_${proc.pid}_still_alive` };
}

async function defaultStopDaemon(
    happyHomeDir: string,
    isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
    sleepFn: (ms: number) => Promise<void> = defaultSleep,
    fetchFn: typeof fetch = fetch,
): Promise<{ attempted: boolean; stopped: boolean; detail: string }> {
    const stateFile = join(happyHomeDir, 'daemon.state.json');
    const state = readJsonSafe(stateFile);
    if (!state) return { attempted: false, stopped: true, detail: 'no daemon.state.json' };
    const port = Number(state.httpPort);
    const pid = Number(state.pid);
    if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
        return { attempted: false, stopped: true, detail: 'daemon already stopped' };
    }
    if (Number.isInteger(port) && port > 0) {
        try {
            await fetchFn(`http://127.0.0.1:${port}/stop`, { method: 'POST', signal: AbortSignal.timeout(3000) });
        } catch {}
        if (Number.isInteger(pid) && pid > 0) {
            await waitForPidExit(pid, 4000, isPidAlive, sleepFn);
        }
    }
    if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
        const myUid = currentProcessOwnerUid();
        const details = process.platform === 'linux' ? readLinuxProcDetails(pid) : null;
        const ownedDaemon = !details
            || ((myUid === undefined || details.uid === myUid)
                && (looksLikeHappySessionCmdline(details.cmdline)
                    || Boolean(details.env?.HAPPY_HOME_DIR && sameHostPath(resolve(details.env.HAPPY_HOME_DIR), happyHomeDir))));
        if (!ownedDaemon) {
            return { attempted: true, stopped: false, detail: `daemon pid ${pid} ownership unverified` };
        }
        try { process.kill(pid, 'SIGTERM'); } catch {}
        await waitForPidExit(pid, 3000, isPidAlive, sleepFn);
        if (isPidAlive(pid)) {
            try { process.kill(pid, 'SIGKILL'); } catch {}
            await waitForPidExit(pid, 1500, isPidAlive, sleepFn);
        }
    }
    const stillAlive = Number.isInteger(pid) && pid > 0 && isPidAlive(pid);
    return { attempted: true, stopped: !stillAlive, detail: stillAlive ? `pid ${pid} still alive` : 'daemon stopped' };
}

/**
 * Standard five-layer deactivate & unbind for a Happy Worker:
 * 1. Check in-flight queue tasks (block unless cancelInFlight is explicitly approved).
 * 2. Close ALL associated session execution channels (via live daemon /stop-session and verified
 *    process-group teardown across sharded sessions.json.processes / sessions.json / proofs),
 *    verifying process ownership & actual exit without harming unrelated instances or user processes.
 * 3. Stop daemon (awaiting exit) & disable autostart.
 * 4. Confirm server-side Control revocation FIRST (DELETE /workers/registrations/:id + readback
 *    verification for dynamic workers; grant deletion + host-read revocation for static workers).
 * 5. Verify Relay reachability and ONLY clear local old-site pairing credentials/configs after
 *    sessions, daemon, Control, and Relay are all confirmed (unless forceLocalClear is explicitly
 *    requested for a permanently lost old host, in which case status still remains 'unconfirmed').
 */
export async function executeWorkerUnbind(options: WorkerUnbindOptions): Promise<WorkerUnbindResult> {
    const home = resolve(options.happyHomeDir);
    const fetchFn = options.fetchFn ?? fetch;
    const isPidAlive = options.isPidAliveFn ?? defaultIsPidAlive;
    const isGroupAlive = options.isProcessGroupAliveFn ?? (options.isPidAliveFn ? () => false : defaultIsProcessGroupAlive);
    const sleepFn = options.sleepFn ?? defaultSleep;
    const bootTimeMs = options.bootTimeMs ?? (Date.now() - uptime() * 1000);
    const verifyOwnership = options.verifySessionOwnershipFn
        ?? ((proc: AssociatedSessionProcess) => defaultVerifySessionOwnership(proc, home, bootTimeMs));
    const dryRun = options.dryRun === true;
    const checkedAt = new Date().toISOString();

    const accessKeyPath = join(home, 'access.key');
    const settingsPath = join(home, 'settings.json');
    const workerConfigPath = options.workerConfigPath ? resolve(options.workerConfigPath) : join(home, 'worker.json');
    const configDir = dirname(workerConfigPath);
    const enrollmentPath = options.enrollmentPath
        ? resolve(options.enrollmentPath)
        : (existsSync(join(home, 'enrollment.json')) ? join(home, 'enrollment.json') : join(configDir, 'enrollment.json'));
    const ownerFilePath = configDir !== home ? join(configDir, 'owner.json') : join(home, 'owner.json');

    const access = readJsonSafe(accessKeyPath);
    const settings = readJsonSafe(settingsPath);
    const workerConfig = readJsonSafe(workerConfigPath);
    const enrollment = readJsonSafe(enrollmentPath);

    const token = typeof access?.token === 'string' && access.token.trim() ? access.token.trim() : null;
    const relayURL: string | null = workerConfig?.relayURL ?? access?.serverUrl ?? settings?.serverUrl ?? null;
    const machineId: string | null = workerConfig?.registration?.machineID ?? enrollment?.registration?.machineID ?? settings?.machineId ?? null;
    const endpoint: string | null = workerConfig?.endpoint ?? null;
    const workerID: string | null = workerConfig?.registration?.id ?? enrollment?.registration?.id ?? null;
    const enrollmentID: string | null = typeof enrollment?.id === 'string' && enrollment.id.trim() ? enrollment.id.trim() : null;
    let staticWorker = Boolean(workerID && !enrollmentID);

    // 1. Inspect in-flight queue tasks and discover all live associated session processes.
    const inspected = inspectWorkerInFlightState(home, isPidAlive, {
        machineId,
        workerID,
        machineStateBaseDir: options.machineStateBaseDir,
        bootTimeMs,
    });
    const daemonInfo = await queryDaemonChildren(home, fetchFn, isPidAlive);
    const associatedSessions = mergeAssociatedSessions([inspected.associatedSessions, daemonInfo.children])
        .filter(proc => isPidAlive(proc.pid)
            || Boolean(proc.processGroup && proc.processGroup === proc.pid && isGroupAlive(proc.processGroup)));
    const inFlightTasks = inspected.inFlightTasks;
    const discoveredAlivePids = [...new Set([
        ...inspected.aliveChildPids,
        ...associatedSessions.filter(p => isPidAlive(p.pid)).map(p => p.pid),
    ])];
    const discoveredSummaries = associatedSessions.map(p => ({
        sessionID: p.sessionID,
        pid: p.pid,
        source: p.source,
    }));

    if (inFlightTasks.length > 0 && !options.cancelInFlight) {
        return {
            status: 'blocked_inflight',
            dryRun,
            checkedAt,
            inFlightTasks,
            aliveChildPids: discoveredAlivePids,
            sessionsStop: {
                discovered: discoveredSummaries,
                stopped: [],
                failed: [],
                unconfirmed: [],
                skippedUnowned: [],
                deactivatedSessionIDs: [],
                status: 'skipped',
            },
            daemonStop: { attempted: false, stopped: false, detail: 'blocked by in-flight tasks' },
            autostart: { attempted: false, disabled: false, detail: 'blocked by in-flight tasks' },
            controlConnection: {
                endpoint,
                workerID,
                staticWorker,
                enrollmentRevoked: 'skipped',
                revokedRegistrationIDs: [],
                grantsDeleted: [],
                grantsFailed: [],
                localConfigCleared: false,
                status: 'skipped',
            },
            relayConnection: {
                relayURL,
                machineId,
                reachable: null,
                localCredentialsCleared: false,
                status: 'skipped',
            },
            unknownTasksPendingManualReconcile: inFlightTasks,
            credentialsToRotateIfOldHostUnreachable: DEFAULT_ROTATE_CHECKLIST,
            receiptPath: null,
        };
    }

    if (dryRun) {
        return {
            status: 'confirmed',
            dryRun: true,
            checkedAt,
            inFlightTasks,
            aliveChildPids: discoveredAlivePids,
            sessionsStop: {
                discovered: discoveredSummaries,
                stopped: [],
                failed: [],
                unconfirmed: [],
                skippedUnowned: [],
                deactivatedSessionIDs: [],
                status: 'skipped',
            },
            daemonStop: { attempted: false, stopped: false, detail: 'dry-run' },
            autostart: { attempted: false, disabled: false, detail: 'dry-run' },
            controlConnection: {
                endpoint,
                workerID,
                staticWorker,
                enrollmentRevoked: 'skipped',
                revokedRegistrationIDs: [],
                grantsDeleted: [],
                grantsFailed: [],
                localConfigCleared: false,
                status: 'skipped',
            },
            relayConnection: {
                relayURL,
                machineId,
                reachable: null,
                localCredentialsCleared: false,
                status: 'skipped',
            },
            unknownTasksPendingManualReconcile: inFlightTasks,
            credentialsToRotateIfOldHostUnreachable: DEFAULT_ROTATE_CHECKLIST,
            receiptPath: null,
        };
    }

    // 2. Close ALL associated session execution channels FIRST (while live daemon can cleanly stop its own children),
    //    verifying process ownership and actual process/group exit.
    const sessionsStopped: Array<{ sessionID: string; pid: number; method: string }> = [];
    const sessionsFailed: Array<{ sessionID: string; pid: number; reason: string }> = [];
    const sessionsUnconfirmed: Array<{ sessionID: string; pid: number; reason: string }> = [];
    const sessionsSkippedUnowned: Array<{ sessionID: string; pid: number; reason: string }> = [];
    const remainingAliveSet = new Set<number>();

    for (const proc of associatedSessions) {
        if (options.stopSessionProcessFn) {
            const verdict = verifyOwnership(proc);
            if (verdict === 'foreign') {
                sessionsSkippedUnowned.push({ sessionID: proc.sessionID, pid: proc.pid, reason: 'process_not_owned_by_worker' });
                continue;
            }
            if (verdict === 'unverifiable') {
                sessionsUnconfirmed.push({ sessionID: proc.sessionID, pid: proc.pid, reason: 'ownership_unverifiable' });
                if (isPidAlive(proc.pid)) remainingAliveSet.add(proc.pid);
                continue;
            }
            const res = await options.stopSessionProcessFn(proc);
            if (res.stopped && !isPidAlive(proc.pid)) {
                sessionsStopped.push({ sessionID: proc.sessionID, pid: proc.pid, method: res.method });
            } else {
                sessionsFailed.push({ sessionID: proc.sessionID, pid: proc.pid, reason: res.detail ?? `session_pid_${proc.pid}_still_alive` });
                remainingAliveSet.add(proc.pid);
            }
            continue;
        }
        const outcome = await stopOwnedSessionProcess(proc, {
            daemonHttpPort: daemonInfo.httpPort,
            fetchFn,
            isPidAlive,
            isGroupAlive,
            verifyOwnership,
            sleepFn,
        });
        if (outcome.outcome === 'stopped') {
            sessionsStopped.push({ sessionID: proc.sessionID, pid: proc.pid, method: outcome.method ?? 'stopped' });
        } else if (outcome.outcome === 'skipped_unowned') {
            sessionsSkippedUnowned.push({ sessionID: proc.sessionID, pid: proc.pid, reason: outcome.reason ?? 'process_not_owned_by_worker' });
        } else if (outcome.outcome === 'unconfirmed') {
            sessionsUnconfirmed.push({ sessionID: proc.sessionID, pid: proc.pid, reason: outcome.reason ?? 'ownership_unverifiable' });
            if (isPidAlive(proc.pid)) remainingAliveSet.add(proc.pid);
        } else {
            sessionsFailed.push({ sessionID: proc.sessionID, pid: proc.pid, reason: outcome.reason ?? `session_pid_${proc.pid}_still_alive` });
            remainingAliveSet.add(proc.pid);
        }
    }

    // Also stop any extra in-flight queue task PIDs that weren't already in associatedSessions (with ownership check!).
    const handledPids = new Set(associatedSessions.map(p => p.pid));
    for (const task of inFlightTasks) {
        if (!task.pid || !Number.isInteger(task.pid) || handledPids.has(task.pid)) continue;
        if (!isPidAlive(task.pid)) continue;
        const syntheticProc: AssociatedSessionProcess = {
            sessionID: task.sessionID ?? task.id,
            pid: task.pid,
            source: 'process_archive',
            ...(machineId ? { machineId } : {}),
        };
        const outcome = await stopOwnedSessionProcess(syntheticProc, {
            daemonHttpPort: daemonInfo.httpPort,
            fetchFn,
            isPidAlive,
            isGroupAlive,
            verifyOwnership,
            sleepFn,
        });
        if (outcome.outcome === 'stopped') {
            sessionsStopped.push({ sessionID: syntheticProc.sessionID, pid: syntheticProc.pid, method: outcome.method ?? 'stopped' });
        } else if (outcome.outcome === 'skipped_unowned') {
            sessionsSkippedUnowned.push({ sessionID: syntheticProc.sessionID, pid: syntheticProc.pid, reason: outcome.reason ?? 'process_not_owned_by_worker' });
        } else if (outcome.outcome === 'unconfirmed') {
            sessionsUnconfirmed.push({ sessionID: syntheticProc.sessionID, pid: syntheticProc.pid, reason: outcome.reason ?? 'ownership_unverifiable' });
            remainingAliveSet.add(syntheticProc.pid);
        } else {
            sessionsFailed.push({ sessionID: syntheticProc.sessionID, pid: syntheticProc.pid, reason: outcome.reason ?? `session_pid_${syntheticProc.pid}_still_alive` });
            remainingAliveSet.add(syntheticProc.pid);
        }
    }

    const sessionsStatus: WorkerUnbindResult['sessionsStop']['status'] =
        (sessionsFailed.length > 0 || sessionsUnconfirmed.length > 0)
            ? 'unconfirmed'
            : (associatedSessions.length > 0 || sessionsStopped.length > 0 || sessionsSkippedUnowned.length > 0)
                ? 'confirmed'
                : 'skipped';

    // Best-effort Relay deactivation for stopped sessions so Web/Relay immediately marks them offline.
    const deactivatedSessionIDs: string[] = [];
    if (relayURL && token && sessionsStopped.length > 0) {
        const relayBase = relayURL.replace(/\/+$/, '');
        const stoppedIds = [...new Set(sessionsStopped.map(s => s.sessionID).filter(Boolean))];
        for (const sid of stoppedIds) {
            try {
                const res = await fetchFn(`${relayBase}/v1/sessions/${encodeURIComponent(sid)}/archive`, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${token}`,
                        'X-Happy-Deactivate-Only': '1',
                    },
                    redirect: 'error',
                    signal: AbortSignal.timeout(4000),
                });
                if (res.ok || res.status === 404) {
                    deactivatedSessionIDs.push(sid);
                }
            } catch {}
        }
    }

    // 3. Stop daemon (waiting for graceful exit) and disable autostart.
    const daemonStop = options.stopDaemonFn
        ? await options.stopDaemonFn()
        : await defaultStopDaemon(home, isPidAlive, sleepFn, fetchFn);

    const remainingAlive = [...remainingAliveSet];

    const autostart = options.disableAutostart === false
        ? { attempted: false, disabled: false, detail: 'skipped by option' }
        : (options.disableAutostartFn ? await options.disableAutostartFn() : await defaultDisableAutostart());

    // 4. Server-side Control revocation & readback verification (BEFORE clearing any local credentials).
    let enrollmentRevoked: WorkerUnbindResult['controlConnection']['enrollmentRevoked'] = 'skipped';
    const revokedRegistrationIDs: string[] = [];
    const grantsDeleted: string[] = [];
    const grantsFailed: string[] = [];
    const controlErrors: string[] = [];
    let controlStatus: WorkerUnbindResult['controlConnection']['status'] = 'skipped';

    const hasLocalControlFiles = existsSync(workerConfigPath) || existsSync(enrollmentPath);
    if (endpoint && token) {
        const controlBase = endpoint.replace(/\/+$/, '');
        const controlOrigin = resolveControlOrigin(controlBase);
        if (!controlOrigin) {
            enrollmentRevoked = 'unconfirmed';
            controlErrors.push('invalid_control_endpoint');
            controlStatus = 'unconfirmed';
        } else {
            const ownerHeaders = (withJson = false): Record<string, string> => ({
                Authorization: `Bearer ${token}`,
                Origin: controlOrigin,
                ...(withJson ? { 'Content-Type': 'application/json' } : {}),
            });
            const matchesThisWorker = (reg: any): boolean => Boolean(
                (enrollmentID && reg?.id === enrollmentID)
                || (workerID && reg?.registration?.id === workerID)
                || (machineId && reg?.registration?.machineID === machineId),
            );
            const matchesHostWorker = (w: any): boolean => Boolean(
                (workerID && w?.id === workerID)
                || (machineId && w?.machineID === machineId),
            );

            let controlReachable = true;

            // 4a. List owner registrations, DELETE active dynamic registrations, and verify via readback.
            let listedRegs: any[] | null = null;
            try {
                const listRegRes = await fetchFn(`${controlBase}/workers/registrations`, {
                    method: 'GET',
                    headers: ownerHeaders(),
                    redirect: 'error',
                    signal: AbortSignal.timeout(8000),
                });
                const listRegBody = await listRegRes.json().catch(() => null) as any;
                if (listRegRes.ok && listRegBody?.ok === true && Array.isArray(listRegBody?.data)) {
                    listedRegs = listRegBody.data;
                } else {
                    controlErrors.push(`list_registrations_http_${listRegRes.status}`);
                    enrollmentRevoked = 'unconfirmed';
                }
            } catch {
                controlReachable = false;
                controlErrors.push('control_unreachable');
                enrollmentRevoked = 'unconfirmed';
            }

            if (controlReachable && listedRegs !== null) {
                const matchedRegs = listedRegs.filter(matchesThisWorker);
                const activeRegs = matchedRegs.filter(r => r?.state === 'approved' || r?.state === 'pending');

                if (activeRegs.length > 0) {
                    staticWorker = false;
                    let sawStaticImmutable = false;
                    for (const reg of activeRegs) {
                        const regId = String(reg.id);
                        try {
                            const delRes = await fetchFn(`${controlBase}/workers/registrations/${encodeURIComponent(regId)}`, {
                                method: 'DELETE',
                                headers: ownerHeaders(),
                                redirect: 'error',
                                signal: AbortSignal.timeout(8000),
                            });
                            const delBody = await delRes.json().catch(() => null) as any;
                            if (delRes.ok && delBody?.ok === true && delBody?.data?.state === 'revoked') {
                                revokedRegistrationIDs.push(regId);
                            } else if (delRes.status === 409 && extractApiErrorCode(delBody) === 'STATIC_WORKER_IMMUTABLE') {
                                staticWorker = true;
                                sawStaticImmutable = true;
                            } else {
                                const code = extractApiErrorCode(delBody);
                                controlErrors.push(`revoke_registration_${regId}_http_${delRes.status}${code ? `_${code}` : ''}`);
                            }
                        } catch {
                            controlReachable = false;
                            controlErrors.push(`revoke_registration_${regId}_unreachable`);
                            break;
                        }
                    }

                    if (sawStaticImmutable && controlErrors.length === 0) {
                        enrollmentRevoked = 'static_immutable';
                    } else if (controlReachable && controlErrors.length === 0) {
                        try {
                            const verifyRegRes = await fetchFn(`${controlBase}/workers/registrations`, {
                                method: 'GET',
                                headers: ownerHeaders(),
                                redirect: 'error',
                                signal: AbortSignal.timeout(8000),
                            });
                            const verifyRegBody = await verifyRegRes.json().catch(() => null) as any;
                            if (!verifyRegRes.ok || verifyRegBody?.ok !== true || !Array.isArray(verifyRegBody?.data)) {
                                controlErrors.push(`readback_registrations_http_${verifyRegRes.status}`);
                                enrollmentRevoked = 'unconfirmed';
                            } else {
                                const stillActive = verifyRegBody.data.filter((r: any) =>
                                    matchesThisWorker(r) && (r?.state === 'approved' || r?.state === 'pending'));
                                const allRevokedConfirmed = revokedRegistrationIDs.every(id => {
                                    const found = verifyRegBody.data.find((r: any) => String(r?.id) === id);
                                    return found?.state === 'revoked';
                                });
                                if (stillActive.length > 0 || !allRevokedConfirmed) {
                                    controlErrors.push('registration_still_active_on_readback');
                                    enrollmentRevoked = 'unconfirmed';
                                } else {
                                    const machRes = await fetchFn(`${controlBase}/host-read/machines`, {
                                        method: 'GET',
                                        headers: ownerHeaders(),
                                        redirect: 'error',
                                        signal: AbortSignal.timeout(8000),
                                    });
                                    const machBody = await machRes.json().catch(() => null) as any;
                                    if (!machRes.ok || machBody?.ok !== true || !Array.isArray(machBody?.data?.workers)) {
                                        controlErrors.push(`readback_machines_http_${machRes.status}`);
                                        enrollmentRevoked = 'unconfirmed';
                                    } else if (machBody.data.workers.some(matchesHostWorker)) {
                                        controlErrors.push('worker_still_active_on_readback');
                                        enrollmentRevoked = 'unconfirmed';
                                    } else {
                                        enrollmentRevoked = 'revoked';
                                    }
                                }
                            }
                        } catch {
                            controlReachable = false;
                            controlErrors.push('readback_unreachable');
                            enrollmentRevoked = 'unconfirmed';
                        }
                    } else {
                        enrollmentRevoked = 'unconfirmed';
                    }
                } else {
                    try {
                        const machRes = await fetchFn(`${controlBase}/host-read/machines`, {
                            method: 'GET',
                            headers: ownerHeaders(),
                            redirect: 'error',
                            signal: AbortSignal.timeout(8000),
                        });
                        const machBody = await machRes.json().catch(() => null) as any;
                        if (!machRes.ok || machBody?.ok !== true || !Array.isArray(machBody?.data?.workers)) {
                            controlErrors.push(`list_machines_http_${machRes.status}`);
                            enrollmentRevoked = 'unconfirmed';
                        } else if (machBody.data.workers.some(matchesHostWorker)) {
                            staticWorker = true;
                            enrollmentRevoked = 'static_immutable';
                        } else if (matchedRegs.length > 0) {
                            staticWorker = false;
                            enrollmentRevoked = 'revoked';
                        } else {
                            staticWorker = false;
                            enrollmentRevoked = 'not_found';
                        }
                    } catch {
                        controlReachable = false;
                        controlErrors.push('list_machines_unreachable');
                        enrollmentRevoked = 'unconfirmed';
                    }
                }
            }

            // 4b. Enumerate & delete all active Control connection grants targeting this worker.
            if (controlReachable) {
                try {
                    const listRes = await fetchFn(`${controlBase}/connections`, {
                        method: 'GET',
                        headers: ownerHeaders(),
                        redirect: 'error',
                        signal: AbortSignal.timeout(8000),
                    });
                    const payload = await listRes.json().catch(() => null) as any;
                    if (listRes.ok && payload?.ok === true && Array.isArray(payload?.data)) {
                        for (const conn of payload.data) {
                            if (conn?.state === 'revoked' || conn?.state === 'expired') continue;
                            const connWorker = conn?.workerID ?? conn?.workerId ?? conn?.scope?.workerID;
                            const connMachine = conn?.machineID ?? conn?.machineId;
                            const grantID = conn?.id ?? conn?.grantID;
                            if (!grantID) continue;
                            if (workerID && connWorker && connWorker !== workerID) continue;
                            if (!connWorker && machineId && connMachine && connMachine !== machineId) continue;
                            if (!workerID && !machineId) continue;
                            try {
                                const delRes = await fetchFn(`${controlBase}/connections/${encodeURIComponent(String(grantID))}`, {
                                    method: 'DELETE',
                                    headers: ownerHeaders(),
                                    redirect: 'error',
                                    signal: AbortSignal.timeout(8000),
                                });
                                const delBody = await delRes.json().catch(() => null) as any;
                                if (delRes.ok && delBody?.ok === true && (!delBody?.data?.state || delBody.data.state === 'revoked')) {
                                    grantsDeleted.push(String(grantID));
                                } else {
                                    grantsFailed.push(String(grantID));
                                }
                            } catch {
                                grantsFailed.push(String(grantID));
                            }
                        }
                    } else {
                        controlErrors.push(`list_connections_http_${listRes.status}`);
                    }
                } catch {
                    controlReachable = false;
                    controlErrors.push('list_connections_unreachable');
                }
            }

            // 4c. Enumerate & revoke any active host-read grants targeting this worker.
            if (controlReachable) {
                try {
                    const hrQuery = machineId ? `?machineID=${encodeURIComponent(machineId)}` : '';
                    const hrRes = await fetchFn(`${controlBase}/host-read/grants${hrQuery}`, {
                        method: 'GET',
                        headers: ownerHeaders(),
                        redirect: 'error',
                        signal: AbortSignal.timeout(8000),
                    });
                    const hrPayload = await hrRes.json().catch(() => null) as any;
                    if (hrRes.ok && hrPayload?.ok === true && Array.isArray(hrPayload?.data?.grants)) {
                        for (const grant of hrPayload.data.grants) {
                            if (grant?.state !== 'active') continue;
                            if (workerID && grant?.workerID && grant.workerID !== workerID) continue;
                            if (machineId && grant?.machineID && grant.machineID !== machineId) continue;
                            const gid = String(grant.id);
                            try {
                                const revRes = await fetchFn(`${controlBase}/host-read/grants/${encodeURIComponent(gid)}/revoke`, {
                                    method: 'POST',
                                    headers: ownerHeaders(true),
                                    body: '{}',
                                    redirect: 'error',
                                    signal: AbortSignal.timeout(8000),
                                });
                                const revBody = await revRes.json().catch(() => null) as any;
                                if (revRes.ok && revBody?.ok === true && revBody?.data?.state === 'revoked') {
                                    grantsDeleted.push(`host-read:${gid}`);
                                } else {
                                    grantsFailed.push(`host-read:${gid}`);
                                }
                            } catch {
                                grantsFailed.push(`host-read:${gid}`);
                            }
                        }
                    } else {
                        controlErrors.push(`list_host_read_grants_http_${hrRes.status}`);
                    }
                } catch {
                    controlReachable = false;
                    controlErrors.push('list_host_read_grants_unreachable');
                }
            }

            controlStatus = controlReachable
                && controlErrors.length === 0
                && grantsFailed.length === 0
                && enrollmentRevoked !== 'unconfirmed'
                ? 'confirmed'
                : 'unconfirmed';
        }
    } else if (hasLocalControlFiles) {
        enrollmentRevoked = 'unconfirmed';
        controlErrors.push(!endpoint ? 'missing_control_endpoint' : 'missing_access_token');
        controlStatus = 'unconfirmed';
    }

    // 5. Verify Relay reachability BEFORE clearing local credentials.
    let relayReachable: boolean | null = null;
    let relayDetail: string | undefined;
    let relayStatus: WorkerUnbindResult['relayConnection']['status'] = 'skipped';

    if (relayURL && token) {
        try {
            const res = await fetchFn(`${relayURL.replace(/\/+$/, '')}/v1/account/profile`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
                redirect: 'error',
                signal: AbortSignal.timeout(8000),
            });
            relayReachable = true;
            if (res.ok) {
                relayStatus = 'confirmed';
            } else {
                relayStatus = 'unconfirmed';
                relayDetail = `relay_profile_http_${res.status}`;
            }
        } catch {
            relayReachable = false;
            relayStatus = 'unconfirmed';
            relayDetail = 'relay_unreachable';
        }
    } else if (relayURL && !token) {
        relayReachable = null;
        relayStatus = 'unconfirmed';
        relayDetail = 'missing_access_token';
    } else if (existsSync(accessKeyPath) || Boolean(settings?.serverUrl) || Boolean(settings?.machineId)) {
        relayStatus = 'confirmed';
    }

    // 6. Confirmation gate: ONLY clear local pairing/worker/sleep files when sessions, daemon,
    //    Control, and Relay are ALL confirmed (or when forceLocalClear is explicitly passed).
    const sessionsConfirmed = sessionsStatus !== 'unconfirmed';
    const serverConfirmed = controlStatus !== 'unconfirmed' && relayStatus !== 'unconfirmed';
    const allConfirmed = sessionsConfirmed
        && daemonStop.stopped
        && remainingAlive.length === 0
        && serverConfirmed;
    const shouldClearLocal = allConfirmed || options.forceLocalClear === true;

    let localConfigCleared = false;
    let localCredentialsCleared = false;

    if (shouldClearLocal) {
        for (const cfgFile of [workerConfigPath, enrollmentPath, ownerFilePath]) {
            if (existsSync(cfgFile)) {
                rmSync(cfgFile, { force: true });
                localConfigCleared = true;
            }
        }
        if (existsSync(accessKeyPath)) {
            rmSync(accessKeyPath, { force: true });
            localCredentialsCleared = true;
        }
        if (existsSync(settingsPath) && settings && (Object.hasOwn(settings, 'serverUrl') || Object.hasOwn(settings, 'machineId'))) {
            const nextSettings = { ...settings };
            delete nextSettings.serverUrl;
            delete nextSettings.machineId;
            const tmp = `${settingsPath}.unbind.tmp`;
            writeFileSync(tmp, JSON.stringify(nextSettings, null, 2) + '\n', { mode: 0o600 });
            renameSync(tmp, settingsPath);
            localCredentialsCleared = true;
        }
        // Clear old-Relay sleep handoffs so restarting/re-pairing cannot wake old sessions.
        const sleepDir = join(home, 'sessions.json.sleep');
        if (existsSync(sleepDir)) {
            rmSync(sleepDir, { recursive: true, force: true });
        }
    }

    const controlDetail = controlErrors.length
        ? controlErrors.join('; ')
        : enrollmentRevoked === 'static_immutable'
            ? 'static_worker_grants_revoked_host_config_immutable'
            : undefined;

    const receiptDir = join(home, 'unbind-receipts');
    mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
    const receiptPath = join(receiptDir, `unbind-${checkedAt.replace(/[:.]/g, '-')}.json`);

    const result: WorkerUnbindResult = {
        status: allConfirmed ? 'confirmed' : 'unconfirmed',
        dryRun: false,
        checkedAt,
        inFlightTasks,
        aliveChildPids: remainingAlive,
        sessionsStop: {
            discovered: discoveredSummaries,
            stopped: sessionsStopped,
            failed: sessionsFailed,
            unconfirmed: sessionsUnconfirmed,
            skippedUnowned: sessionsSkippedUnowned,
            deactivatedSessionIDs,
            status: sessionsStatus,
        },
        daemonStop,
        autostart,
        controlConnection: {
            endpoint,
            workerID,
            staticWorker,
            enrollmentRevoked,
            revokedRegistrationIDs,
            grantsDeleted,
            grantsFailed,
            localConfigCleared,
            ...(controlDetail ? { detail: controlDetail } : {}),
            status: controlStatus,
        },
        relayConnection: {
            relayURL,
            machineId,
            reachable: relayReachable,
            localCredentialsCleared,
            ...(relayDetail ? { detail: relayDetail } : {}),
            status: relayStatus,
        },
        unknownTasksPendingManualReconcile: inFlightTasks,
        credentialsToRotateIfOldHostUnreachable: DEFAULT_ROTATE_CHECKLIST,
        receiptPath,
    };

    writeFileSync(receiptPath, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
    return result;
}
