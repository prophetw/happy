import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Dirent } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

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
    /**
     * Explicitly clear local old-site credentials/config even when Control or Relay cannot confirm revocation
     * (e.g. old host permanently lost/unreachable). Result status still remains 'unconfirmed'.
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
    /** Injectable sleep for deterministic tests. */
    sleepFn?: (ms: number) => Promise<void>;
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
    try {
        process.kill(pid, 0);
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
): Promise<boolean> {
    if (!isPidAlive(pid)) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await sleepFn(50);
        if (!isPidAlive(pid)) return true;
    }
    return !isPidAlive(pid);
}

function readJsonSafe(filePath: string): any {
    try {
        if (!existsSync(filePath)) return null;
        return JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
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

async function defaultStopDaemon(
    happyHomeDir: string,
    isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
    sleepFn: (ms: number) => Promise<void> = defaultSleep,
): Promise<{ attempted: boolean; stopped: boolean; detail: string }> {
    const stateFile = join(happyHomeDir, 'daemon.state.json');
    const state = readJsonSafe(stateFile);
    if (!state) return { attempted: false, stopped: true, detail: 'no daemon.state.json' };
    const port = Number(state.httpPort);
    const pid = Number(state.pid);
    if (Number.isInteger(port) && port > 0) {
        try {
            await fetch(`http://127.0.0.1:${port}/stop`, { method: 'POST', signal: AbortSignal.timeout(3000) });
        } catch {}
        if (Number.isInteger(pid) && pid > 0) {
            await waitForPidExit(pid, 2500, isPidAlive, sleepFn);
        }
    }
    if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
        try { process.kill(pid, 'SIGTERM'); } catch {}
        await waitForPidExit(pid, 2500, isPidAlive, sleepFn);
    }
    const stillAlive = Number.isInteger(pid) && pid > 0 && isPidAlive(pid);
    return { attempted: true, stopped: !stillAlive, detail: stillAlive ? `pid ${pid} still alive` : 'daemon stopped' };
}

/**
 * Standard five-layer deactivate & unbind for a Happy Worker:
 * 1. Check in-flight tasks & child processes (block unless cancelInFlight is explicitly approved).
 * 2. Stop daemon (awaiting exit) & disable autostart.
 * 3. Confirm server-side Control revocation FIRST (DELETE /workers/registrations/:id + readback
 *    verification for dynamic workers; grant deletion + host-read revocation for static workers).
 * 4. Verify Relay reachability and ONLY clear local old-site pairing credentials/configs after
 *    server revocation is confirmed (unless forceLocalClear is explicitly requested for a permanently
 *    lost old host, in which case status still remains 'unconfirmed').
 * 5. Never accept 404/error as revoked and never misreport confirmed when the server did not confirm.
 */
export async function executeWorkerUnbind(options: WorkerUnbindOptions): Promise<WorkerUnbindResult> {
    const home = resolve(options.happyHomeDir);
    const fetchFn = options.fetchFn ?? fetch;
    const isPidAlive = options.isPidAliveFn ?? defaultIsPidAlive;
    const sleepFn = options.sleepFn ?? defaultSleep;
    const dryRun = options.dryRun === true;
    const checkedAt = new Date().toISOString();

    const accessKeyPath = join(home, 'access.key');
    const settingsPath = join(home, 'settings.json');
    const workerConfigPath = options.workerConfigPath ? resolve(options.workerConfigPath) : join(home, 'worker.json');
    const enrollmentPath = options.enrollmentPath
        ? resolve(options.enrollmentPath)
        : (existsSync(join(home, 'enrollment.json')) ? join(home, 'enrollment.json') : join(dirname(workerConfigPath), 'enrollment.json'));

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
            aliveChildPids,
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

    // 2. Stop daemon (waiting for graceful exit) and any remaining child processes, then disable autostart.
    const daemonStop = options.stopDaemonFn
        ? await options.stopDaemonFn()
        : await defaultStopDaemon(home, isPidAlive, sleepFn);

    const remainingAlive: number[] = [];
    for (const pid of aliveChildPids) {
        try { process.kill(pid, 'SIGTERM'); } catch {}
        const exited = await waitForPidExit(pid, 2500, isPidAlive, sleepFn);
        if (!exited) remainingAlive.push(pid);
    }

    const autostart = options.disableAutostart === false
        ? { attempted: false, disabled: false, detail: 'skipped by option' }
        : (options.disableAutostartFn ? await options.disableAutostartFn() : await defaultDisableAutostart());

    // 3. Server-side Control revocation & readback verification (BEFORE clearing any local credentials).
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

            // 3a. List owner registrations, DELETE active dynamic registrations, and verify via readback.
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
                        // Readback verification: confirm no matching registration remains approved/pending.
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
                                    // Also verify worker is no longer active in /host-read/machines.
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
                    // No active dynamic registration in /workers/registrations; check /host-read/machines
                    // to distinguish an immutable static worker from an already-revoked or absent dynamic worker.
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

            // 3b. Enumerate & delete all active Control connection grants targeting this worker.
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

            // 3c. Enumerate & revoke any active host-read grants targeting this worker.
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

    // 4. Verify Relay reachability BEFORE clearing local credentials.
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

    // 5. Confirmation order: only clear local pairing/worker files AFTER server confirmation,
    //    unless forceLocalClear is explicitly requested (e.g. permanently lost old host).
    const serverConfirmed = controlStatus !== 'unconfirmed' && relayStatus !== 'unconfirmed';
    const shouldClearLocal = serverConfirmed || options.forceLocalClear === true;

    let localConfigCleared = false;
    let localCredentialsCleared = false;

    if (shouldClearLocal) {
        if (existsSync(workerConfigPath)) {
            rmSync(workerConfigPath, { force: true });
            localConfigCleared = true;
        }
        if (existsSync(enrollmentPath)) {
            rmSync(enrollmentPath, { force: true });
            localConfigCleared = true;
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
    }

    const allConfirmed = daemonStop.stopped
        && remainingAlive.length === 0
        && controlStatus !== 'unconfirmed'
        && relayStatus !== 'unconfirmed';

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
