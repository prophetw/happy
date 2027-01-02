import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Dirent } from 'node:fs';
import { join, resolve } from 'node:path';

export interface InFlightTaskSummary {
    id: string;
    sessionID?: string;
    state: string;
    pid?: number;
    alive?: boolean;
}

export interface WorkerUnbindOptions {
    happyHomeDir: string;
    workerConfigPath?: string;
    enrollmentPath?: string;
    /** Force unbind even when in-flight tasks/child processes are still running (cancels/stops them). */
    cancelInFlight?: boolean;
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
}

export interface WorkerUnbindResult {
    status: 'confirmed' | 'unconfirmed' | 'blocked_inflight';
    dryRun: boolean;
    checkedAt: string;
    inFlightTasks: InFlightTaskSummary[];
    aliveChildPids: number[];
    daemonStop: { attempted: boolean; stopped: boolean; detail: string };
    autostart: { attempted: boolean; disabled: boolean; detail: string };
    controlConnection: {
        endpoint: string | null;
        workerID: string | null;
        staticWorker: boolean;
        enrollmentRevoked: 'revoked' | 'static_immutable' | 'skipped' | 'unconfirmed';
        grantsDeleted: string[];
        grantsFailed: string[];
        status: 'confirmed' | 'unconfirmed' | 'skipped';
    };
    relayConnection: {
        relayURL: string | null;
        machineId: string | null;
        reachable: boolean | null;
        localCredentialsCleared: boolean;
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

function defaultIsPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: any) {
        return error?.code === 'EPERM';
    }
}

function readJsonSafe(filePath: string): any {
    try {
        if (!existsSync(filePath)) return null;
        return JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
}

/**
 * Inspect local Worker queue and session process proofs for in-flight tasks & child PIDs.
 */
export function inspectWorkerInFlightState(
    happyHomeDir: string,
    isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): { inFlightTasks: InFlightTaskSummary[]; aliveChildPids: number[] } {
    const inFlightTasks: InFlightTaskSummary[] = [];
    const aliveChildPids = new Set<number>();

    // 1. Check sessions.json.processes for active coding child processes.
    const procDir = join(happyHomeDir, 'sessions.json.processes');
    if (existsSync(procDir)) {
        try {
            for (const entry of readdirSync(procDir)) {
                if (!entry.endsWith('.json')) continue;
                const data = readJsonSafe(join(procDir, entry));
                const pid = Number(data?.pid ?? data?.hostPid ?? data?.metadata?.hostPid);
                if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
                    aliveChildPids.add(pid);
                    inFlightTasks.push({
                        id: String(data?.sessionID ?? entry.replace(/\.json$/, '')),
                        sessionID: typeof data?.sessionID === 'string' ? data.sessionID : undefined,
                        state: 'running_process',
                        pid,
                        alive: true,
                    });
                }
            }
        } catch {}
    }

    // 2. Check automation-worker queue files for non-terminal tasks (queued/running/unknown/unconfirmed).
    const workerQueueDir = join(happyHomeDir, 'automation-worker');
    if (existsSync(workerQueueDir)) {
        const scanDir = (dir: string, depth = 0) => {
            if (depth > 3) return;
            let entries: Dirent[];
            try {
                entries = readdirSync(dir, { withFileTypes: true });
            } catch {
                return;
            }
            for (const ent of entries) {
                const full = join(dir, ent.name);
                if (ent.isDirectory()) {
                    scanDir(full, depth + 1);
                } else if (ent.isFile() && ent.name === 'queue.json') {
                    const data = readJsonSafe(full);
                    const tasks = Array.isArray(data?.tasks) ? data.tasks : (Array.isArray(data) ? data : []);
                    for (const task of tasks) {
                        const state = String(task?.state ?? 'unknown');
                        if (!['completed', 'cancelled', 'failed'].includes(state)) {
                            const pid = Number(task?.pid);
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
        scanDir(workerQueueDir);
    }

    return { inFlightTasks, aliveChildPids: [...aliveChildPids] };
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

async function defaultStopDaemon(happyHomeDir: string): Promise<{ attempted: boolean; stopped: boolean; detail: string }> {
    const stateFile = join(happyHomeDir, 'daemon.state.json');
    const state = readJsonSafe(stateFile);
    if (!state) return { attempted: false, stopped: true, detail: 'no daemon.state.json' };
    const port = Number(state.httpPort);
    const pid = Number(state.pid);
    if (Number.isInteger(port) && port > 0) {
        try {
            await fetch(`http://127.0.0.1:${port}/stop`, { method: 'POST', signal: AbortSignal.timeout(3000) });
        } catch {}
    }
    if (Number.isInteger(pid) && pid > 0 && defaultIsPidAlive(pid)) {
        try { process.kill(pid, 'SIGTERM'); } catch {}
    }
    const stillAlive = Number.isInteger(pid) && pid > 0 && defaultIsPidAlive(pid);
    return { attempted: true, stopped: !stillAlive, detail: stillAlive ? `pid ${pid} still alive` : 'daemon stopped' };
}

/**
 * Standard five-layer deactivate & unbind for a Happy Worker:
 * 1. Check in-flight tasks & child processes (block unless cancelInFlight is explicitly approved).
 * 2. Stop daemon & disable autostart.
 * 3. Revoke Control registration (dynamic revoke OR static-worker grant deletion + disable static config).
 * 4. Disconnect Relay Machine RPC & clear local old-site pairing credentials.
 * 5. If old site/Control/Relay is unreachable or static config cannot be confirmed stopped,
 *    explicitly report status='unconfirmed' with external credential rotation guidance and NEVER auto-retry unknown tasks.
 */
export async function executeWorkerUnbind(options: WorkerUnbindOptions): Promise<WorkerUnbindResult> {
    const home = resolve(options.happyHomeDir);
    const fetchFn = options.fetchFn ?? fetch;
    const isPidAlive = options.isPidAliveFn ?? defaultIsPidAlive;
    const dryRun = options.dryRun === true;
    const checkedAt = new Date().toISOString();

    const accessKeyPath = join(home, 'access.key');
    const settingsPath = join(home, 'settings.json');
    const workerConfigPath = options.workerConfigPath ?? join(home, 'worker.json');
    const enrollmentPath = options.enrollmentPath ?? join(home, 'enrollment.json');

    const access = readJsonSafe(accessKeyPath);
    const settings = readJsonSafe(settingsPath);
    const workerConfig = readJsonSafe(workerConfigPath);
    const enrollment = readJsonSafe(enrollmentPath);

    const token = typeof access?.token === 'string' ? access.token : null;
    const relayURL: string | null = workerConfig?.relayURL ?? access?.serverUrl ?? settings?.serverUrl ?? null;
    const machineId: string | null = workerConfig?.registration?.machineID ?? settings?.machineId ?? null;
    const endpoint: string | null = workerConfig?.endpoint ?? null;
    const workerID: string | null = workerConfig?.registration?.id ?? enrollment?.registration?.id ?? null;
    const enrollmentID: string | null = enrollment?.id ?? null;
    const staticWorker = Boolean(workerConfig?.registration?.id && !enrollmentID);

    // 1. Inspect in-flight tasks & child processes.
    const { inFlightTasks, aliveChildPids } = inspectWorkerInFlightState(home, isPidAlive);
    if ((inFlightTasks.length > 0 || aliveChildPids.length > 0) && !options.cancelInFlight) {
        return {
            status: 'blocked_inflight',
            dryRun,
            checkedAt,
            inFlightTasks,
            aliveChildPids,
            daemonStop: { attempted: false, stopped: false, detail: 'blocked by in-flight tasks' },
            autostart: { attempted: false, disabled: false, detail: 'blocked by in-flight tasks' },
            controlConnection: {
                endpoint,
                workerID,
                staticWorker,
                enrollmentRevoked: 'skipped',
                grantsDeleted: [],
                grantsFailed: [],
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
            aliveChildPids,
            daemonStop: { attempted: false, stopped: false, detail: 'dry-run' },
            autostart: { attempted: false, disabled: false, detail: 'dry-run' },
            controlConnection: {
                endpoint,
                workerID,
                staticWorker,
                enrollmentRevoked: 'skipped',
                grantsDeleted: [],
                grantsFailed: [],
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

    // 2. Stop daemon and any remaining child processes when explicitly cancelled, then disable autostart.
    const daemonStop = options.stopDaemonFn
        ? await options.stopDaemonFn()
        : await defaultStopDaemon(home);

    const remainingAlive: number[] = [];
    for (const pid of aliveChildPids) {
        try { process.kill(pid, 'SIGTERM'); } catch {}
        if (isPidAlive(pid)) remainingAlive.push(pid);
    }

    const autostart = options.disableAutostart === false
        ? { attempted: false, disabled: false, detail: 'skipped by option' }
        : (options.disableAutostartFn ? await options.disableAutostartFn() : await defaultDisableAutostart());

    // 3. Control connection & static/dynamic Worker revocation.
    let enrollmentRevoked: WorkerUnbindResult['controlConnection']['enrollmentRevoked'] = 'skipped';
    const grantsDeleted: string[] = [];
    const grantsFailed: string[] = [];
    let controlStatus: WorkerUnbindResult['controlConnection']['status'] = 'skipped';

    if (endpoint && token) {
        const controlBase = endpoint.replace(/\/+$/, '');
        const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
        let controlReachable = true;

        // 3a. Dynamic registration revoke if an enrollment ID exists.
        if (enrollmentID) {
            try {
                const res = await fetchFn(`${controlBase}/workers/registrations/${encodeURIComponent(enrollmentID)}/revoke`, {
                    method: 'POST',
                    headers,
                    body: '{}',
                    redirect: 'error',
                    signal: AbortSignal.timeout(8000),
                });
                if (res.ok || res.status === 404) {
                    enrollmentRevoked = 'revoked';
                } else if (res.status === 409) {
                    const body = await res.json().catch(() => null) as any;
                    if (body?.error === 'STATIC_WORKER_IMMUTABLE' || body?.code === 'STATIC_WORKER_IMMUTABLE') {
                        enrollmentRevoked = 'static_immutable';
                    } else {
                        enrollmentRevoked = 'unconfirmed';
                    }
                } else {
                    enrollmentRevoked = 'unconfirmed';
                }
            } catch {
                controlReachable = false;
                enrollmentRevoked = 'unconfirmed';
            }
        } else if (staticWorker) {
            enrollmentRevoked = 'static_immutable';
        }

        // 3b. Enumerate & delete all Control connection grants targeting this worker (essential for static workers!).
        if (controlReachable) {
            try {
                const listRes = await fetchFn(`${controlBase}/connections`, {
                    method: 'GET',
                    headers: { Authorization: `Bearer ${token}` },
                    redirect: 'error',
                    signal: AbortSignal.timeout(8000),
                });
                if (listRes.ok) {
                    const payload = await listRes.json().catch(() => null) as any;
                    const items = Array.isArray(payload?.data) ? payload.data : (Array.isArray(payload?.connections) ? payload.connections : []);
                    for (const conn of items) {
                        const connWorker = conn?.workerID ?? conn?.workerId ?? conn?.scope?.workerID;
                        const grantID = conn?.id ?? conn?.grantID;
                        if (!grantID) continue;
                        if (workerID && connWorker && connWorker !== workerID) continue;
                        try {
                            const delRes = await fetchFn(`${controlBase}/connections/${encodeURIComponent(String(grantID))}`, {
                                method: 'DELETE',
                                headers: { Authorization: `Bearer ${token}` },
                                redirect: 'error',
                                signal: AbortSignal.timeout(8000),
                            });
                            if (delRes.ok || delRes.status === 404) grantsDeleted.push(String(grantID));
                            else grantsFailed.push(String(grantID));
                        } catch {
                            grantsFailed.push(String(grantID));
                        }
                    }
                } else if (listRes.status !== 404) {
                    controlReachable = false;
                }
            } catch {
                controlReachable = false;
            }
        }

        // Clear local static worker.json & enrollment.json so a local restart cannot re-register or re-poll old Control.
        if (existsSync(workerConfigPath)) rmSync(workerConfigPath, { force: true });
        if (existsSync(enrollmentPath)) rmSync(enrollmentPath, { force: true });

        controlStatus = controlReachable && grantsFailed.length === 0 && enrollmentRevoked !== 'unconfirmed'
            ? 'confirmed'
            : 'unconfirmed';
    } else if (existsSync(workerConfigPath) || existsSync(enrollmentPath)) {
        if (existsSync(workerConfigPath)) rmSync(workerConfigPath, { force: true });
        if (existsSync(enrollmentPath)) rmSync(enrollmentPath, { force: true });
        controlStatus = 'unconfirmed';
    }

    // 4. Relay connection check + clear local Relay pairing credentials.
    let relayReachable: boolean | null = null;
    let localCredentialsCleared = false;
    let relayStatus: WorkerUnbindResult['relayConnection']['status'] = 'skipped';

    if (relayURL && token) {
        try {
            const res = await fetchFn(`${relayURL.replace(/\/+$/, '')}/v1/account/profile`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
                redirect: 'error',
                signal: AbortSignal.timeout(8000),
            });
            relayReachable = res.ok;
        } catch {
            relayReachable = false;
        }
    }

    if (existsSync(accessKeyPath)) {
        rmSync(accessKeyPath, { force: true });
        localCredentialsCleared = true;
    }
    if (existsSync(settingsPath) && settings) {
        const nextSettings = { ...settings };
        delete nextSettings.serverUrl;
        delete nextSettings.machineId;
        const tmp = `${settingsPath}.unbind.tmp`;
        writeFileSync(tmp, JSON.stringify(nextSettings, null, 2) + '\n', { mode: 0o600 });
        renameSync(tmp, settingsPath);
        localCredentialsCleared = true;
    }
    if (relayURL || localCredentialsCleared) {
        relayStatus = relayReachable === false ? 'unconfirmed' : 'confirmed';
    }

    const allConfirmed = daemonStop.stopped
        && remainingAlive.length === 0
        && controlStatus !== 'unconfirmed'
        && relayStatus !== 'unconfirmed';

    const receiptDir = join(home, 'unbind-receipts');
    mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
    const receiptPath = join(receiptDir, `unbind-${checkedAt.replace(/[:.]/g, '-')}.json`);

    const result: WorkerUnbindResult = {
        status: allConfirmed ? 'confirmed' : 'unconfirmed',
        dryRun: false,
        checkedAt,
        inFlightTasks,
        aliveChildPids: remainingAlive,
        daemonStop,
        autostart,
        controlConnection: {
            endpoint,
            workerID,
            staticWorker,
            enrollmentRevoked,
            grantsDeleted,
            grantsFailed,
            status: controlStatus,
        },
        relayConnection: {
            relayURL,
            machineId,
            reachable: relayReachable,
            localCredentialsCleared,
            status: relayStatus,
        },
        unknownTasksPendingManualReconcile: inFlightTasks,
        credentialsToRotateIfOldHostUnreachable: DEFAULT_ROTATE_CHECKLIST,
        receiptPath,
    };

    writeFileSync(receiptPath, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
    return result;
}
