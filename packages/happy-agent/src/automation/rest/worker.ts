import { agyDispatchVariant, workspaceCreationScopeSchema, failureForCode, type DotDispatchModelsPolicy, type ExecutorFailure, type ExecutorFailureKind, type WorkspaceAdmission, type WorkspaceCreationScope } from '@slopus/happy-wire';
import { classifyExecutorServiceError, findToolStartTurnsBefore, hasPendingManualWakeInput, isVerificationRequiredText, obj, readManualCompletedTurn, readManualContinuationAfter, readTurnResult } from '../sessionRead';
import { workspaceBinding, workspaceCloseoutEvidence, workspaceReclaimReceipt } from './workspaceCloseout';
import { join } from 'node:path';
import type { WorkspaceReclaimScope } from '@slopus/happy-wire';
import { userInfo } from 'node:os';
import { TaskQueue, manualReview, dormantSleepableTask, recoverableFailedTask, continuableTask, isCheckoutResource, occupiesSlot, pendingConflict, terminalTask, type LegacyCheck, type QueueTask, type Workspace } from './taskQueue';
import { continuationLink, oldEndStateForTask } from './turnContinuation';
import { TurnSteering } from './turnSteer';
import { DotFileInvalidError, hasDotFileReference, sweepDotFiles } from './dotFile';
import { TaskScheduler, candidateError, type Dispatch, type Observation } from './taskScheduler';
import { prepareWorkspace, workspaceGit, workspaceLock, releaseWorkspaceLock, verifyWorkspace, workspaceResources, workspaceResult, canonicalRepository, withWorkspaceAccess,
    verifyReviewCandidate, checkoutVersion, candidateInstruction, executionIdentity, preserveCheckoutInstruction, appendTaskCloseoutInstruction, workspaceReportInstruction, finishTestCheckout } from './taskWorkspaces';
import { retiredExecutionError, retiredExecutionModeError, restrictedExecution, type TestEvidence } from './execution';
import { closeSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { AutomationControl, projectMessage, type Policy } from '../control';
import { Journal, hash } from '../journal';
import { ControlError, type Transport, type TransportSession } from '../relay';
import { canonicalBody } from './auth';
import { pollClock, recordJobWait, traceJob, type PollTiming } from './workerTiming';
import { ProofClient } from './client';
import { projectJobResponse } from './projection';
import { ApiError, QueueLedgerError, cancelSchema, sendSchema, checkBoundProjects, taskTitleSchema, type Connection, type WorkerRegistration } from './schema';
import { canonicalizeCatalogModel, confirmedAgyOptionsSchema, dispatchOptionCatalog, ownerDispatchCatalog, intersectLaunchScope, launchOptionsPolicySchema, optionCatalogSchema, OptionsDenied, policyForCodeBuddyApproval, resolveTaskOptions, taskOptionsSchema, type ConnectionOptions, type LaunchOptionsPolicy, type OptionCatalog, type ResolvedTaskOptions } from './options';
import { resolveWorkerDirectories, type DirectoryJob } from './directories';
import { requiredMethods } from './dotProjects';
import { inspectWorkerHostPath, type HostReadInspectJob } from './hostRead';
import type { Job } from './gateway';
import { readRemoteRef } from './remoteRef';
import { remoteRefQuerySchema, type RemoteRefPins } from './remoteRefSchema';
import { SessionProcessProofs, readHostProcess, retirementProcessProof, type LinuxProcessIdentity } from './sessionProcessProofs';
import { isWin32HostOrTest, sameHostPath } from './win32Process';
import { isSleepWorkspace, pinTaskSleepDirectory, pinnedTaskInspection, verifyTaskInspection, verifyTaskSleepDirectory } from './taskSleepWorkspace';
import { workspaceIdleCloseFenced } from './workspaceIdleProof';
import { reclaimRequestFenced, wakeWorkspaceReclaim } from './workspaceReclaimRequests';

// The authenticated workspace holds the daemon's confirmed selection. Re-check
// its model and level, normalizing legacy AGY display names to canonical IDs
// without turning an omitted permission into a caller override.
function verifyAgyWorkspaceOptions(
    w: Workspace,
    available: OptionCatalog,
    launchPolicy: LaunchOptionsPolicy | undefined,
    grantOptions: ConnectionOptions | undefined,
    dispatchPolicy: DotDispatchModelsPolicy | undefined,
    requireDispatchPolicy: boolean,
) {
    try {
        const requested = taskOptionsSchema.parse(w.options ?? {});
        const launched = confirmedAgyOptionsSchema.parse(w.resolvedOptions);
        const entry = available.agents.find(row => row.agent === 'agy');
        if (!entry || (requireDispatchPolicy && !dispatchPolicy)) throw new OptionsDenied();
        const canonicalLaunched = canonicalizeCatalogModel(entry, launched.model);
        if (canonicalLaunched.status !== 'matched') throw new OptionsDenied();
        const launchedModel = canonicalLaunched.model;
        const resolved = resolveTaskOptions({
            ...(launchPolicy ? { agent: launched.agent } : {}),
            ...(launchedModel !== entry.defaultModel ? { model: launchedModel } : {}),
            ...(launched.effort ? { effort: launched.effort } : {}),
            ...requested,
        }, launchPolicy, grantOptions, 'agy', available.agents, dispatchPolicy);
        // Legacy AGY workspaces created before canonical effort fields stored effort=""
        // while the model slug/name itself pinned that exact variant effort.
        const expectedEffort = launched.effort === '' && requested.effort === undefined
            && agyDispatchVariant(launchedModel).effort === resolved.effort
            ? resolved.effort
            : launched.effort;
        if (canonicalBody(resolved) !== canonicalBody({ ...launched, model: launchedModel, effort: expectedEffort })) {
            throw new OptionsDenied();
        }
    } catch { throw new ApiError('OPTION_DENIED', 403); }
}

function verifyResumedNonAgyWorkspaceOptions(
    w: Workspace,
    options: ResolvedTaskOptions,
    available: OptionCatalog,
    launchPolicy: LaunchOptionsPolicy | undefined,
    grantOptions: ConnectionOptions | undefined,
    codeBuddySelection?: { model: string; effort: string },
    dispatchPolicy?: DotDispatchModelsPolicy,
) {
    try {
        const requested = taskOptionsSchema.parse(w.options ?? {});
        const agentRequest = requested.agent === undefined && options.agent !== available.defaultAgent
            ? { ...requested, agent: options.agent as NonNullable<typeof requested.agent> }
            : requested;
        const ambient = resolveTaskOptions(agentRequest, launchPolicy, grantOptions, available.defaultAgent, available.agents, dispatchPolicy);
        const settledCodeBuddyEffort = ambient.agent === 'codebuddy' && requested.effort === undefined;
        const selected = resolveTaskOptions({
            ...agentRequest,
            ...(options.model !== ambient.model ? { model: options.model } : {}),
            ...(options.permissionMode !== ambient.permissionMode ? { permissionMode: options.permissionMode } : {}),
            ...(!settledCodeBuddyEffort && options.effort !== ambient.effort ? { effort: options.effort } : {}),
        }, launchPolicy, grantOptions, available.defaultAgent, available.agents, dispatchPolicy);
        if (settledCodeBuddyEffort) selected.effort = options.effort;
        if (canonicalBody(selected) !== canonicalBody(options)) throw new OptionsDenied();
        if (codeBuddySelection) {
            const entry = available.agents.find(row => row.agent === 'codebuddy');
            const usesAmbient = ambient.model === 'default' && codeBuddySelection.model === entry?.codebuddy?.currentModel;
            resolveTaskOptions({
                ...agentRequest,
                ...(usesAmbient ? {} : { model: codeBuddySelection.model }),
                effort: codeBuddySelection.effort,
            }, launchPolicy, grantOptions, available.defaultAgent, available.agents, dispatchPolicy);
        }
    } catch { throw new ApiError('OPTION_DENIED', 403); }
}

/**
 * Queue lease pins grant identity only. Owner in-place edits (renewal, scope,
 * display name) must not fail closed queued work; revocation and live scope are
 * still enforced by authorizeGrant/checkBoundProjects on every execution.
 */
const leaseFingerprint = (c: Connection) => hash(canonicalBody({ id: c.id, clientID: c.clientID, userID: c.userID,
    workerID: c.workerID, machineID: c.machineID, clientFingerprint: c.clientFingerprint,
    workerFingerprint: c.workerFingerprint, credentialMode: c.credentialMode,
    ...(c.dotAccessRevision && { dotAccessRevision: c.dotAccessRevision }) }));

type LegacyObservation = {
    binding: string; sessionSeq: number; cursor: number; lastInput: number; lastTurn: number; lastTurnActivitySeq: number;
    turnID?: string; outcome?: Observation['outcome'];
};
type TaskObservationCache = {
    binding: string; sessionSeq: number; cursor: number;
    endedBeforeStart?: Set<string>;
    turnID?: string; outcome?: Observation['outcome'];
    startedAt?: number; endedAt?: number;
    latest?: Observation['outcome']; latestTurn?: string;
    latestQuotaFailure: boolean; boundQuotaFailure: boolean; boundVerificationRequired: boolean; boundFailureCode?: string; boundFailureKind?: ExecutorFailureKind; boundRetryable?: boolean; boundRetryAt?: string; boundFailureActions?: ExecutorFailure['actions']; lastInput: number; lastStart: number; boundStart: number;
    lastInputSeq: number; lastInputManual: boolean; lastInputLocalID?: string; independentInput: boolean; lastInputDotSendRequestId?: string;
    boundInputSeq: number; boundTurnEndSeq: number;
    startedCallTurn: Map<string, string>;
    endedTurns: Set<string>;
    prevEndedState?: Observation['outcome'];
    prevEndedTurn?: string;
    prevEndedQuotaFailure: boolean;
    inputSinceLastTurnEnd: boolean;
    latestTurnStartSeq: number;
    latestTurnLastActivitySeq: number;
    latestTurnHadUserInput: boolean;
    latestTurnHasOwnWork: boolean;
    latestTurnLateCloseoutCalls: number;
    unmappedLateCloseoutCalls: Set<string>;
    manualTurnAfterAdmit?: { turnID: string; state: Observation['outcome']; seq: number };
};
type QueueObservation = { requestID: string; sessionID: string; deadline: number };
const reportTimeoutMs = 8_000, reportRetryMs = 30_000;
type TaskLaunch = 'check' | 'resume' | 'observe' | { dispatch: Dispatch };
type TaskObserveContext = {
    selectCursor: (session: TransportSession) => number;
    onPage: (messages: any[], nextCursor: number, hasMore: boolean) => void;
};
type ReclaimPolicyLookup = (target: WorkspaceReclaimScope) => Promise<'automatic' | 'manual' | 'unknown'>;

export type AdmitWorkspace = (request: WorkspaceCreationScope & { choice: WorkspaceAdmission['choice'] }) => Promise<WorkspaceAdmission>;
// Internal control only. A missing launch PID cannot identify a safe cancellation target.
const stopTarget = (task: QueueTask) => ({ expectedPID: task.processID ?? 0, registeredBy: task.resourceAt });

type CheckedGrant = Connection & { catalogPeers?: Connection[] };

/** Check worker policy independently of the caller's asserted scope. */
export class ScopedWorker {
    readonly queue: TaskQueue;
    readonly scheduler: TaskScheduler;
    readonly processProofs: SessionProcessProofs;
    // Only reduced message evidence is cached. Process status and ownership are always fresh.
    // A new worker reconstructs history; no ledger migration or replay rights are introduced.
    private readonly legacyObservations = new Map<string, LegacyObservation>();
    private readonly taskObservations = new Map<string, TaskObservationCache>();
    private readonly legacyChecks = new Map<string, LegacyCheck>();
    private readonly recentRunningProofs = new Map<string, { pid: number; path: string; at: number }>();
    private readonly legacyReads = new Map<string, Promise<void>>();
    private readonly refinements = new Map<string, Promise<void>>();
    private readonly testCleanups = new Map<string, Promise<void>>();
    private readonly candidateStopSettled = new Map<string, string>();
    private readonly reportReads = new Map<string, Promise<void>>();
    private readonly reportRetryAt = new Map<string, number>();
    private legacyListing?: Promise<Promise<void>[]>;
    private nextFileSweep = 0;
    private haveLegacyInventory = false;
    constructor(private registration: WorkerRegistration, private transport: Transport, private directory: string,
        private authorize: (jobID: string) => Promise<CheckedGrant>, private now = Date.now,
        private canonicalDirectory: (path: string) => string = realpathSync,
        private authorizeGrant?: (grantID: string, observe?: QueueObservation) => Promise<Connection>, queueDirectory?: string, processProofs?: SessionProcessProofs,
        private remoteRefPins?: RemoteRefPins, private lookupReclaimPolicy?: ReclaimPolicyLookup, private admitWorkspace?: AdmitWorkspace) {
        // This path is independent of Dot, grant, checkout and HAPPY_HOME. All workers
        // for one OS user/machine use one durable machine ledger and kernel lock.
        if (registration.maxConcurrency !== undefined && registration.machineConcurrency !== undefined && registration.maxConcurrency !== registration.machineConcurrency) throw new ApiError('INVALID_CONCURRENCY');
        const projectOverrides: Record<string,number> = {};
        for (const [path,limit] of Object.entries(registration.projectConcurrencyOverrides ?? {})) {
            const repository=canonicalRepository(path);
            if (projectOverrides[repository] !== undefined && projectOverrides[repository] !== limit) throw new ApiError('INVALID_CONCURRENCY');
            projectOverrides[repository]=limit;
        }
        this.queue = new TaskQueue(queueDirectory ?? join(userInfo().homedir, '.local/state/happy-control/machines', hash(registration.machineID)), {
            projectConcurrency: registration.projectConcurrency,
            machineConcurrency: registration.machineConcurrency === undefined ? registration.maxConcurrency ?? null : registration.machineConcurrency,
            projectOverrides,
        }, { machineID: registration.machineID, upgradeImplicitProjectDefault: registration.projectConcurrency === undefined });
        this.processProofs = processProofs ?? new SessionProcessProofs(join(this.queue.directory, 'session-process-proofs'), registration.machineID);
        const run = (t: QueueTask, command: Record<string, unknown>, launch?: TaskLaunch,
            observeContext?: TaskObserveContext, readSignal?: AbortSignal) => {
            const deadline = this.now() + 60000;
            // A revoked bearer cannot start or resume work. A previously dispatched
            // send can still be observed by its signed queue owner, by original ID.
            const observe = t.dispatched && (launch === 'observe' || command.method === 'requests.get')
                ? { requestID: t.requestID, sessionID: t.sessionID, deadline } : undefined;
            return this.run({ id: t.id, workerID: registration.id, grantID: t.grantID,
                command, deadline }, () => this.currentGrant(t, observe), true, launch, observeContext, t, undefined, readSignal);
        };
        this.scheduler = new TaskScheduler(this.queue, {
            stopped: async t => {
                // The owner can attest exit after session keys expire. Requiring a
                // decryptable session first would leave the original lease stuck forever.
                const machine = (await this.transport.machines()).find(m => m.id === registration.machineID);
                if (!machine) return false;
                const status = await this.transport.rpc(machine, { version: 1, operation: 'status', sessionID: t.sessionID,
                    ...(t.state === 'canceling' && stopTarget(t)) });
                // An idle handoff also reports stopped. Without a successful
                // observation it cannot settle the send or give up its lease.
                return status.process === 'stopped' && (t.state === 'canceling' || !this.transport.taskSleepState?.(t.sessionID));
            },
            authorize: async t => {
                const result = await run(t, { version: 1, method: 'sessions.status', sessionID: t.sessionID, cursor: 0, limit: 1 }, 'check');
                if (!result.ok) throw new ApiError(result.error?.code ?? 'EXECUTION_UNAVAILABLE', 503);
                const workspace = this.queue.workspaceForGrant(t.grantID, t.workspaceID);
                if (workspace?.execution.mode === 'inspect') {
                    await withWorkspaceAccess(this.queue, workspace.id, async () => {
                        if (!await verifyTaskInspection(this.queue, workspace))
                            throw new ApiError('INSPECTION_SOURCE_UNAVAILABLE', 409);
                    });
                }
            },
            consolidateQueuedSupplements: async t => {
                if (t.legacy || t.dispatched) return;
                const grant = await this.currentGrant(t);
                TurnSteering.consolidateLegacyOverlaps(this.queue, grant.clientID, t);
            },
            observe: async (t, signal) => {
                if (!t.legacy) return this.observeTask(t, (task, command, launch, ctx) =>
                    run(task, command, launch, ctx, signal));
                const session = this.transport.localSessions?.().find(s => s.id === t.sessionID);
                const observed = await this.observeLegacy(t.sessionID, { session, signal, checkProcess: (state, verified) => {
                    if (state === 'unknown' && !verified) this.queue.restoreLegacyExclusion(t);
                } });
                const metaPid = (observed.sourceSession.metadata as any)?.hostPid;
                const daemonPid = observed.sourceSession.daemonProcessID;
                const matchesPid = Number.isInteger(t.processID) && t.processID! > 0 && (metaPid === t.processID || daemonPid === t.processID);
                if (observed.sessionOwnerVerified && (observed.outcome === 'running' || observed.pendingInput) && matchesPid
                    && (observed.turnID !== undefined && observed.turnID === t.turnID
                        || observed.pendingInput && observed.seq !== undefined && observed.seq === t.seq && t.turnID === undefined)) {
                    if (t.resources.some(r => r.key === 'machine' && r.mode === 'exclusive') || !t.resources.some(r => isCheckoutResource(r.key)))
                        this.queue.refineLegacyResources(t, this.legacyResources(observed.sourceSession));
                }
                return observed;
            },
            resume: transport.resumeSession && (async t => {
                const result = await run(t, { version: 1, method: 'sessions.send', sessionID: t.sessionID }, 'resume');
                if (!result.ok) throw new ApiError(result.error?.code ?? 'EXECUTION_UNAVAILABLE', 503);
                return result.data.sessionID;
            }),
            prepareAndSend: async (t, dispatch) => {
                const result = await run(t, { version: 1, method: 'sessions.send', sessionID: t.sessionID, requestID: t.requestID, text: this.queue.dispatchText(t) }, { dispatch });
                if (!result.ok || result.data?.state !== 'submitted' || typeof result.data.seq !== 'number') throw new ApiError(result.error?.code ?? 'DISPATCH_UNKNOWN', 503);
                return { seq: result.data.seq, id: result.data.messageID };
            },
            stop: async t => {
                const result = await run(t, { version: 1, method: 'sessions.cancel', sessionID: t.sessionID, requestID: hash('queue-cancel:' + t.id) });
                if (result.error?.code === 'CANCEL_TARGET_CHANGED') return 'target-unverified';
                return result.ok && result.data?.state === 'cancel_requested' ? undefined : 'unconfirmed';
            },
        }, registration.id);
    }
    private async localSession(sessionID: string, signal?: AbortSignal) {
        if (this.transport.sessionById) {
            signal?.throwIfAborted();
            const session = await this.transport.sessionById(sessionID, signal);
            if (session?.id !== sessionID || obj(session.metadata).machineId !== this.registration.machineID)
                throw new ApiError('NOT_FOUND', 404);
            return session;
        }
        let cursor: string | undefined;
        do {
            signal?.throwIfAborted();
            const page = await this.transport.sessions(cursor, undefined, signal);
            const session = page.sessions.find(s => s.id === sessionID && (s.metadata as any)?.machineId === this.registration.machineID);
            if (session) return session;
            if (page.nextCursor === cursor) throw new ApiError('INVALID_CURSOR');
            cursor = page.nextCursor ?? undefined;
        } while (cursor);
        throw new ApiError('NOT_FOUND', 404);
    }
    private dispatchSessionState(session: TransportSession, observed: string) {
        const meta = session.metadata as { lifecycleState?: string; sleep?: { manual?: boolean } } | null;
        const lifecycle = meta?.lifecycleState;
        const manualSleeping = lifecycle === 'sleeping' && meta?.sleep?.manual === true;
        const archived = lifecycle === 'archived' || lifecycle === 'archiveRequested'
            || session.active === false && lifecycle !== 'sleeping';
        // The public status of an external launch may be unknown. Its local
        // daemon can still prove that the previous boot or process group ended.
        const stopped = observed === 'unknown' && archived && this.transport.localSessionStopped?.(session.id);
        return { archived, archiveConfirmed: lifecycle === 'archived', manualSleeping, process: stopped ? 'stopped' : observed };
    }
    private schedulingProof(session: TransportSession, process: string) {
        // A resumed session retains its Relay turn binding while the local child gets a new PID.
        const target = session.daemonProcessID === undefined ? session : {
            id: session.id, metadata: { ...(session.metadata as object), hostPid: session.daemonProcessID },
        };
        if (process === 'running') {
            const meta = target.metadata as { hostPid?: unknown; path?: unknown } | null;
            const pid = Number(meta?.hostPid);
            const dir = typeof meta?.path === 'string' ? meta.path : '';
            const nowMs = this.now();
            const recent = this.recentRunningProofs.get(target.id);
            const skipRedundantWin32Poll = process === 'running' && globalThis.process.platform === 'win32'
                && recent !== undefined && recent.pid === pid && sameHostPath(recent.path, dir)
                && nowMs >= recent.at && nowMs - recent.at < 15_000;
            if (!skipRedundantWin32Poll) {
                if (this.processProofs.recordRunning(target, process) && Number.isSafeInteger(pid) && pid > 0 && dir) {
                    this.recentRunningProofs.set(target.id, { pid, path: dir, at: nowMs });
                } else {
                    this.recentRunningProofs.delete(target.id);
                }
            }
        } else {
            this.recentRunningProofs.delete(target.id);
        }
        const sessionOwnerVerified = process === 'running' || this.processProofs.verify(target);
        return { sessionOwnerVerified, dispatchable: process === 'unknown' && sessionOwnerVerified };
    }
    private async observeLegacy(sessionID: string, options: {
        session?: TransportSession;
        signal?: AbortSignal;
        discovery?: boolean;
        checkProcess?: (state: string, verified: boolean) => void;
    }): Promise<Observation & { sourceSession: { id: string; metadata: unknown; daemonProcessID?: number } }> {
        const session = options.session ?? await this.localSession(sessionID, options.signal), machine = (await this.transport.machines()).find(m => m.id === this.registration.machineID);
        if (!machine) throw new ApiError('MACHINE_UNAVAILABLE', 503);
        // On Windows a recovered process check synchronously queries the OS.
        // Discovery only needs it if the message scan finds work to adopt.
        // Existing leases still corroborate before reading, including on failure.
        const deferred = options.discovery && isWin32HostOrTest();
        const readState = async () => String((await this.transport.rpc(machine,
            { version: 1, operation: 'status', sessionID })).process ?? 'unknown');
        let state = deferred ? 'unknown' : await readState();
        if (options.discovery && state === 'stopped') return { process: state, cursor: 0, sourceSession: session };
        let proof = deferred ? undefined : this.schedulingProof(session, state);
        if (proof) options.checkProcess?.(state, proof.sessionOwnerVerified);
        const metadata = session.metadata as { machineId?: unknown; hostPid?: unknown; path?: unknown } | null;
        const binding = hash(canonicalBody({ machineID: metadata?.machineId, pid: metadata?.hostPid, path: metadata?.path,
            encryption: session.encryption ? { variant: session.encryption.variant, key: Buffer.from(session.encryption.key).toString('base64') } : undefined }));
        const previous = this.legacyObservations.get(sessionID);
        const cached = previous?.binding === binding && !(session.seq < previous.sessionSeq) ? previous : undefined;
        let { cursor = 0, turnID, outcome, lastInput = 0, lastTurn = 0, lastTurnActivitySeq = 0 } = cached ?? {};
        for (let n = 0; n < 10000; n++) {
            options.signal?.throwIfAborted();
            const page = await this.transport.messages(session, cursor, 100, options.signal);
            for (const raw of page.messages) {
                const m = projectMessage(raw);
                if (raw.localId?.startsWith('automation:')) lastInput = raw.seq;
                if (m.kind === 'turn' && 'turnID' in m && 'state' in m) {
                    lastTurn = raw.seq;
                    turnID = m.turnID;
                    outcome = m.state as Observation['outcome'];
                    lastTurnActivitySeq = m.state === 'running' ? raw.seq : 0;
                } else if (outcome === 'running' && ['text', 'tool-start', 'tool-end', 'turn-activity'].includes(m.kind)
                    && (!('turnID' in m) || !m.turnID || m.turnID === turnID)) {
                    lastTurnActivitySeq = raw.seq;
                }
            }
            const next = page.messages.at(-1)?.seq ?? cursor;
            if (!page.hasMore) {
                // Publish only complete scans. A failed page must not discard unseen evidence.
                this.legacyObservations.delete(sessionID);
                this.legacyObservations.set(sessionID, { binding, sessionSeq: session.seq, cursor: next, turnID, outcome, lastInput, lastTurn, lastTurnActivitySeq });
                if (this.legacyObservations.size > 1000) this.legacyObservations.delete(this.legacyObservations.keys().next().value!);
                const pendingInput = lastInput > lastTurn;
                if (deferred) {
                    if (!pendingInput && outcome !== 'running') return { process: state, cursor: next, sourceSession: session };
                    state = await readState();
                    if (state === 'stopped') return { process: state, cursor: next, sourceSession: session };
                    proof = this.schedulingProof(session, state);
                }
                if (!pendingInput && outcome === 'running' && turnID) {
                    const stopped = this.queue.stoppedTurnsForSession(sessionID).get(turnID);
                    if (stopped && lastInput <= stopped.cursor && Math.max(lastTurn, lastTurnActivitySeq) <= stopped.cursor) {
                        return { process: state, cursor: next, turnID, outcome: 'failed', staleStoppedTurn: true, pendingInput: false, seq: lastInput || undefined, externalRunning: false, sourceSession: session, ...proof };
                    }
                }
                return { process: state, cursor: next, turnID: pendingInput ? undefined : turnID, outcome: pendingInput ? undefined : outcome, pendingInput, seq: lastInput || undefined, externalRunning: pendingInput, sourceSession: session, ...proof };
            }
            if (next <= cursor) throw new ApiError('INVALID_CURSOR'); cursor = next;
        }
        throw new ApiError('OBSERVATION_PAGE_LIMIT');
    }
    private legacyResources(session: { id: string; metadata: unknown }, registered?: Workspace | null) {
        try {
            const directory = (session.metadata as any)?.path;
            if (typeof directory !== 'string' || !statSync(directory).isDirectory()) throw new Error();
            const workspace = registered === undefined
                ? this.queue.transaction((s, cold) => s.workspaces.find(w => w.sessionID === session.id) ?? cold!.workspaceBySession(session.id) ?? undefined, true)
                : registered;
            if (workspace) {
                if (!sameHostPath(workspace.cwd, directory)) throw new Error();
                verifyWorkspace(workspace);
                return workspaceResources(workspace, session.id, true);
            }
            return workspaceResources({ repository: canonicalRepository(directory), root: directory, cwd: directory, execution: { mode: 'legacy', resources: [] } }, session.id, true);
        } catch {
            // Unknown or changed paths retain the conservative machine lease.
            return workspaceResources();
        }
    }
    private async refineResources(task: QueueTask, workspace?: Workspace) {
        try {
            if (workspace) {
                verifyWorkspace(workspace);
                this.queue.refineWorkspaceResources(task, workspaceResources(workspace, task.sessionID));
            } else if (!task.workspaceID) {
                const grant = await this.currentGrant(task), session = await this.localSession(task.sessionID);
                const project = checkBoundProjects(grant, this.registration, this.now()).find(p => sameHostPath(p.directory, String((session.metadata as any)?.path ?? '')));
                if (!project || task.processID && task.processID !== (session.metadata as any)?.hostPid) return;
                const binding = { repository: canonicalRepository(project.directory), root: project.directory, cwd: project.directory, execution: { mode: 'legacy' as const, resources: [] } };
                this.queue.refineWorkspaceResources(task, workspaceResources(binding, task.sessionID), binding);
            }
        } catch { /* A changed binding retains its original lease. */ }
    }
    private async adoptLegacy(session: TransportSession, check: LegacyCheck) {
        const observed = await this.observeLegacy(session.id, { session, discovery: true });
        if (observed.outcome !== 'running' && !observed.pendingInput) return;
        const pid = observed.sourceSession.daemonProcessID ?? (observed.sourceSession.metadata as any)?.hostPid;
        const knownOwner = observed.sessionOwnerVerified && (observed.process === 'running' || observed.dispatchable) && Number.isInteger(pid) && pid > 0;
        this.queue.adoptLegacy({ requestID: hash(`legacy:${session.id}:${observed.turnID ?? 'input-' + observed.seq}`),
            workerID: this.registration.id, grantID: 'legacy-import', sessionID: session.id, authorization: '', text: '',
            resources: knownOwner ? check.resources : workspaceResources(), legacy: true, seq: observed.seq, turnID: observed.turnID,
            processID: Number.isInteger(pid) && pid > 0 ? pid : undefined });
    }
    private scanLegacy(tasks: QueueTask[], workspaces: Workspace[], onRelease: (released: LegacyCheck) => void) {
        if (this.legacyListing) return this.legacyListing;
        // A pending wake belongs to the parked send, never to a second legacy lease.
        const active = new Set(tasks.filter(t => occupiesSlot(t) || t.sleepLease?.phase === 'parked').map(t => t.sessionID));
        const bySession = new Map(workspaces.flatMap(w => w.sessionID ? [[w.sessionID, w] as const] : []));
        const seen = new Set<string>(), reads: Promise<void>[] = [];
        const visit = (sessions: TransportSession[]) => {
            for (const session of sessions) {
                if ((session.metadata as any)?.machineId !== this.registration.machineID || seen.has(session.id)) continue;
                seen.add(session.id);
                const current = this.legacyReads.get(session.id);
                if (current) { reads.push(current); continue; }
                const workspace = bySession.get(session.id);
                if (active.has(session.id) || workspace?.testCleanup === 'removed' || this.transport.localSessionStopped?.(session.id)) {
                    this.legacyChecks.delete(session.id);
                    continue;
                }
                const check = { sessionID: session.id, resources: this.legacyResources(session, workspace ?? null) };
                this.legacyChecks.set(session.id, check);
                const work = this.adoptLegacy(session, check).then(() => {
                    this.legacyChecks.delete(session.id);
                    onRelease(check);
                }, error => {
                    if (this.transport.localSessionStopped?.(session.id)) {
                        this.legacyChecks.delete(session.id);
                        onRelease(check);
                    }
                    throw error;
                }).finally(() => { this.legacyReads.delete(session.id); });
                this.legacyReads.set(session.id, work);
                // A failed read keeps this checkout fenced and is retried on a later poll.
                void work.catch(() => {});
                reads.push(work);
            }
        };
        const local = this.transport.localSessions?.();
        const list = async () => {
            let cursor: string | undefined;
            do {
                const page = await this.transport.sessions(cursor);
                visit(page.sessions);
                if (page.nextCursor === cursor) throw new ApiError('INVALID_CURSOR');
                cursor = page.nextCursor ?? undefined;
            } while (cursor);
            this.haveLegacyInventory = true;
            for (const id of this.legacyChecks.keys()) if (!seen.has(id) && !this.legacyReads.has(id)) this.legacyChecks.delete(id);
            return reads;
        };
        // The daemon already has the keys and directories of every session this
        // worker can adopt. A paginated account listing is unnecessary there.
        if (local) {
            visit(local);
            for (const id of this.legacyChecks.keys()) if (!seen.has(id) && !this.legacyReads.has(id)) this.legacyChecks.delete(id);
            this.haveLegacyInventory = true;
            return Promise.resolve(reads);
        }
        return this.legacyListing = list().finally(() => { this.legacyListing = undefined; });
    }
    private checking = () => [...this.legacyChecks.values()];

    async tick(background?: { signal: AbortSignal; onError: (error: unknown) => void }) {
        const { tasks, workspaces, schedulers } = this.queue.transaction(s => ({ tasks: s.tasks, workspaces: s.workspaces, schedulers: s.schedulers }), true);
        if (this.now() >= this.nextFileSweep) {
            this.nextFileSweep = this.now() + 86400000;
            try { sweepDotFiles(this.queue.directory, tasks, this.now()); }
            catch { background?.onError(new Error('DOT_FILE_CLEANUP_FAILED')); }
        }
        const byID = new Map(workspaces.map(w => [w.id, w])), refinements: Promise<void>[] = [];
        for (const task of tasks) {
            if (task.workerID !== this.registration.id || task.legacy || terminalTask(task)
                || !task.resources.some(r => r.key.startsWith('repo:')) || task.resources.some(r => isCheckoutResource(r.key))) continue;
            const workspace = task.workspaceID ? byID.get(task.workspaceID) : undefined;
            if (workspace?.execution.candidate?.kind === 'commit') continue;
            let work = this.refinements.get(task.id);
            if (!work) {
                work = this.refineResources(task, workspace).finally(() => { this.refinements.delete(task.id); });
                this.refinements.set(task.id, work);
            }
            refinements.push(work);
        }
        const observed = this.scheduler.reconcile(tasks, schedulers, Boolean(background));
        this.collectReports(tasks, byID, background);
        const canDispatch = tasks.some(t => t.state === 'queued' || t.state === 'waiting-resource' || (occupiesSlot(t) && !t.dispatched && t.state !== 'canceling'));
        const dispatch = () => canDispatch ? this.scheduler.dispatch(this.checking) : [];
        const waiting = background ? tasks.filter(t => t.state === 'queued' || t.state === 'waiting-resource') : [];
        let wake = false;
        const report = (work: Promise<void>[]) => { for (const flight of work) void flight.catch(background?.onError ?? (() => {})); };
        const reading = [...observed, ...refinements, ...this.cleanCandidateSessions(tasks, workspaces)];
        report(reading);
        const listing = this.scanLegacy(tasks, workspaces, released => {
            if (!background || wake || !this.haveLegacyInventory) return;
            // Claiming reads the whole ledger. Wake only when this was a waiting
            // task's last legacy check, before the next scan can fence it again.
            if (!waiting.some(task => pendingConflict(task, released)
                && !this.checking().some(check => pendingConflict(task, check)))) return;
            wake = true;
            queueMicrotask(() => {
                wake = false;
                if (background.signal.aborted) return;
                try { report(dispatch()); } catch (error) { background.onError(error); }
            });
        });
        if (background) {
            if (!this.haveLegacyInventory) await listing;
            else void listing.catch(background.onError);
            if (!background.signal.aborted) report(dispatch());
            return;
        }
        const reads = await listing;
        const results = await Promise.allSettled([...reads, ...reading, ...dispatch()]);
        if (reads.length || refinements.length || observed.length) await Promise.all(dispatch());
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
    }
    async drain() {
        await this.legacyListing?.catch(() => {});
        await Promise.allSettled([...this.legacyReads.values(), ...this.refinements.values(), ...this.testCleanups.values(),
            ...this.reportReads.values(), this.scheduler.drain()]);
    }
    private canReclaimCandidate(task: QueueTask, workspace: Workspace) {
        return this.queue.transaction((s, cold) => {
            const current = s.workspaces.find(w => w.id === workspace.id && w.sessionID === workspace.sessionID)
                ?? (() => {
                    const archived = cold!.workspace(workspace.id);
                    return archived && archived.sessionID === workspace.sessionID ? archived : undefined;
                })();
            if (!current || current.retirement || current.execution.mode !== 'read-only' || !current.execution.candidate) return false;
            if (current.execution.candidate.kind === 'test' && current.testCleanup) return false;
            const byId = new Map<string, QueueTask>();
            if (workspace.sessionID) {
                for (const t of cold!.tasksForSession(workspace.sessionID)) {
                    if (t.workspaceID === workspace.id || t.sessionID === workspace.sessionID) byId.set(t.id, t);
                }
            }
            for (const t of s.tasks) {
                if (t.workspaceID === workspace.id || t.sessionID === workspace.sessionID) byId.set(t.id, t);
            }
            const related = [...byId.values()];
            if (related.some(t => !terminalTask(t))) return false;
            const latest = related.reduce<QueueTask | undefined>((best, t) => (!best || t.order > best.order ? t : best), undefined);
            return latest?.id === task.id && latest.workerID === this.registration.id && latest.workspaceID === workspace.id;
        }, true);
    }
    private cleanCandidateSessions(tasks: QueueTask[], workspaces: Workspace[]) {
        const ready = workspaces.filter(w => w.execution.mode === 'read-only' && w.execution.candidate && w.sessionID && !w.retirement
            && (w.execution.candidate.kind !== 'test' || !w.testCleanup));
        return ready.flatMap(workspace => {
            const related = tasks.filter(t => t.workspaceID === workspace.id || t.sessionID === workspace.sessionID);
            if (related.some(t => !terminalTask(t))) return [];
            const task = related.reduce<QueueTask | undefined>((best, t) => (!best || t.order > best.order ? t : best), undefined);
            if (!task || task.workerID !== this.registration.id || task.workspaceID !== workspace.id) return [];
            if (workspace.execution.candidate!.kind !== 'test') {
                if (this.candidateStopSettled.get(workspace.id) === task.id) return [];
                if (this.transport.localSessionStopped?.(workspace.sessionID!)) {
                    this.candidateStopSettled.set(workspace.id, task.id);
                    return [];
                }
            }
            if (this.testCleanups.has(workspace.id)) return [];
            const work = this.stopCandidateSession(task, workspace).finally(() => { this.testCleanups.delete(workspace.id); });
            this.testCleanups.set(workspace.id, work);
            return [work];
        });
    }
    private async stopCandidateSession(task: QueueTask, workspace: Workspace) {
        const isTest = workspace.execution.candidate?.kind === 'test';
        const machine = (await this.transport.machines()).find(m => m.id === this.registration.machineID);
        if (!machine) return;
        const stopped = async () => (await this.transport.rpc(machine, { version: 1, operation: 'status', sessionID: task.sessionID })).process === 'stopped';
        if (!await stopped()) {
            if (!this.canReclaimCandidate(task, workspace)) return;
            const requestID = hash((isTest ? 'temporary-test:' : 'readonly-candidate-stop:') + task.id);
            const result = await this.run({ id: task.id, workerID: task.workerID, grantID: task.grantID, deadline: this.now() + 60000,
                command: { version: 1, method: 'sessions.cancel', sessionID: task.sessionID, requestID },
            }, () => this.currentGrant(task), true, undefined, undefined, task);
            if (result.error?.code === 'CANCEL_TARGET_CHANGED') {
                if (!isTest) this.candidateStopSettled.set(workspace.id, task.id);
                return;
            }
            if (!result.ok || !await stopped()) return;
        }
        if (!this.canReclaimCandidate(task, workspace)) return;
        if (!isTest) {
            this.candidateStopSettled.set(workspace.id, task.id);
            return;
        }
        const proof = retirementProcessProof(join(this.queue.directory, 'session-process-proofs'), this.registration.machineID, task.sessionID, workspace);
        if (!proof?.processGroup) return;
        try { process.kill(-proof.processGroup, 0); return; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return; }
        await finishTestCheckout(this.queue, workspace);
    }
    private async currentGrant(t: QueueTask, observe?: QueueObservation) {
        if (!this.authorizeGrant) throw new ApiError('QUEUE_AUTHORITY_UNAVAILABLE', 503);
        const live = await this.authorizeGrant(t.grantID, observe);
        // Accept the pre-edit full-body lease for tasks enqueued before identity leases.
        if (t.authorization !== leaseFingerprint(live) && t.authorization !== hash(canonicalBody(live))) {
            // Only reconcile the already dispatched send. Verify its original
            // identity against today's approved grant, never reuse its old scope.
            if (!observe || !t.dispatched || !live.dotBinding || !live.dotAccessRevision
                || observe.requestID !== t.requestID || observe.sessionID !== t.sessionID) throw new ApiError('GRANT_REVOKED', 403);
            const revision = this.queue.dotRevision(t.authorization);
            if (revision >= live.dotAccessRevision || t.authorization !== leaseFingerprint({ ...live, dotAccessRevision: revision }))
                throw new ApiError('GRANT_REVOKED', 403);
        }
        if (!t.workspaceID && t.resources.some(r=>r.key.startsWith('repo:'))) {
            const session=await this.localSession(t.sessionID);
            const project=checkBoundProjects(live,this.registration,this.now()).find(p=>p.directory===(session.metadata as any)?.path);
            if (!project || !t.resources.some(r=>r.key===`repo:${hash(canonicalRepository(project.directory))}`)) throw new ApiError('WORKTREE_BINDING_CHANGED',403);
        }
        return live;
    }
    private dormantInterruptedTask(t: QueueTask, workspace: Workspace) {
        return dormantSleepableTask(t) && t.grantID === workspace.grantID && t.workspaceID === workspace.id && t.workerID === this.registration.id;
    }
    /** UI resumes do not carry the dispatch workspace, and untitled tasks lack display metadata. */
    manualSleepWorkspaceID(sessionID: string, cwd: string, agent: string, taskID?: string) {
        return this.queue.transaction((s, cold) => {
            const w = s.workspaces.find(item => item.sessionID === sessionID) ?? cold!.workspaceBySession(sessionID) ?? undefined;
            if (!w || (taskID && w.id !== taskID) || !sameHostPath(w.cwd, cwd)
                || w.stage !== 'ready' || obj(w.resolvedOptions).agent !== agent
                || restrictedExecution(w.execution.mode) || !isSleepWorkspace(w)) return;
            return verifyTaskSleepDirectory(this.queue, w) ? w.id : undefined;
        }, true);
    }

    /** Check the bound workspace and grant before accepting a sleep checkpoint. */
    async confirmTaskIdle(sessionID: string, workspaceID: string, pid: number, afterSeq: number, previousOwner?: LinuxProcessIdentity) {
        const sleepAgents = new Set(['codex', 'claude', 'agy', 'codebuddy']);
        const reclaimFenced = () => workspaceIdleCloseFenced(this.queue.directory, workspaceID)
            || reclaimRequestFenced(this.queue.directory, workspaceID);
        const evidence = () => this.queue.transaction((s, cold) => {
            const hotWs = s.workspaces.find(w => w.id === workspaceID && w.sessionID === sessionID);
            const coldWs = !hotWs ? cold!.workspace(workspaceID) : null;
            const workspace = hotWs ?? (coldWs && coldWs.sessionID === sessionID ? coldWs : undefined);
            if (!workspace || !isSleepWorkspace(workspace) || workspace.stage !== 'ready') return;
            const byId = new Map<string, QueueTask>();
            for (const t of cold!.tasksForSession(sessionID)) byId.set(t.id, t);
            for (const t of s.tasks) if (t.sessionID === sessionID) byId.set(t.id, t);
            const tasks = [...byId.values()].sort((a, b) => a.order - b.order);
            const dormantInterrupted = tasks.filter(t => this.dormantInterruptedTask(t, workspace));
            if (tasks.some(t => !terminalTask(t) && !this.dormantInterruptedTask(t, workspace))) return;
            const dormantSelf = dormantInterrupted.find(t => t.seq === afterSeq && t.processID === pid);
            if (dormantSelf) {
                return {
                    workspace,
                    completed: dormantSelf,
                    dormant: dormantInterrupted.map(t => `${t.id}:${t.state}:${t.reason ?? ''}:${t.turnID ?? ''}:${t.seq ?? ''}`),
                };
            }
            const receipt = dormantInterrupted.length === 0 ? tasks.find(t => terminalTask(t) && t.dispatched
                && t.grantID === workspace.grantID && t.workspaceID === workspaceID && t.workerID === this.registration.id
                && t.messageID && t.finishedAt && t.seq !== undefined
                && (t.state !== 'completed' || (t.turnID && t.endedAt))
                && (t.seq === afterSeq && t.processID === pid || t.seq < afterSeq && afterSeq < t.cursor)) : undefined;
            if (receipt?.seq === afterSeq) return { workspace, completed: receipt, dormant: [] as string[] };
            const agent = String(obj(workspace.resolvedOptions).agent ?? '');
            const minManualSeq = dormantInterrupted.reduce((max, t) => Math.max(max, t.seq ?? 0), 0);
            // A continuation turn can be prematurely adopted as a legacy-import row before the
            // original managed task advances onto that turnID. Once both settle on the same turnID,
            // that terminal shadow row must not permanently block idle sleep on the continuation seq.
            const sameReceiptLegacy = (t: QueueTask) =>
                Boolean(receipt?.turnID && t.legacy && t.grantID === 'legacy-import' && terminalTask(t) && t.turnID === receipt.turnID);
            if (sleepAgents.has(agent) && afterSeq > minManualSeq && !tasks.some(t => !sameReceiptLegacy(t) && (t.seq === afterSeq
                || !t.legacy && t.dispatched && (!t.seq || !t.messageID)))) {
                return {
                    workspace,
                    completed: undefined,
                    continuedTurn: receipt?.turnID,
                    dormant: dormantInterrupted.map(t => `${t.id}:${t.state}:${t.reason ?? ''}:${t.turnID ?? ''}:${t.seq ?? ''}`),
                };
            }
            return undefined;
        }, true);
        if (reclaimFenced()) return false;
        const before = evidence();
        if (!before) return false;
        const { workspace, completed, dormant } = before;
        // Read the proof written while the old daemon still owned this runner.
        // A current PID and a completed receipt alone cannot establish its birth.
        // For inspect/text the proof records the runner's scratch directory.
        const savedOwner = () => retirementProcessProof(this.processProofs.directory, this.registration.machineID,
            sessionID, { cwd: workspace.cwd, repository: canonicalRepository(workspace.cwd) });
        const samePreviousOwner = () => !previousOwner || (previousOwner.pid === pid && previousOwner.processGroup === pid
            && isDeepStrictEqual(previousOwner, savedOwner()));
        if (!samePreviousOwner()) throw new ApiError('TASK_SLEEP_PREVIOUS_RUNNER_PROOF', 409);
        const live = completed ? await this.currentGrant(completed) : await this.authorizeGrant?.(workspace.grantID);
        if (!live || live.id !== workspace.grantID || live.state !== 'approved' || live.expiresAt <= this.now()
            || live.userID !== this.registration.userID || live.workerID !== this.registration.id
            || live.workerFingerprint !== hash(this.registration.publicKey)
            || !live.methods.includes('sessions.send') || !checkBoundProjects(live, this.registration, this.now())
            .some(p => p.id === workspace.projectID && p.directory === workspace.root)) return false;
        const options = workspace.resolvedOptions as ResolvedTaskOptions | undefined;
        const expectedRestriction = restrictedExecution(workspace.execution.mode) ? workspace.execution.mode : undefined;
        if (!options || !sleepAgents.has(options.agent)
            || (expectedRestriction && (options.agent !== 'codex' || options.permissionMode !== 'read-only'))) return false;
        verifyWorkspace(workspace);
        if (!verifyTaskSleepDirectory(this.queue, workspace) || !await verifyTaskInspection(this.queue, workspace)) return false;
        let manualThrough: number | undefined;
        let manualOwner: LinuxProcessIdentity | undefined;
        if (!completed) {
            const session = await this.localSession(sessionID);
            const metadata = obj(session.metadata);
            if (metadata.machineId !== this.registration.machineID || typeof metadata.path !== 'string' || !sameHostPath(metadata.path, workspace.cwd) || metadata.hostPid !== pid
                || metadata.startedBy !== 'daemon' || metadata.startedFromDaemon !== true || metadata.flavor !== options.agent
                || metadata.lifecycleState !== 'sleeping' || metadata.happyTaskRestriction !== expectedRestriction
                || (metadata.happyTask !== undefined && obj(metadata.happyTask).taskId !== workspaceID)
                || Object.keys(obj(obj(session.agentState).requests)).length) return false;
            if (!previousOwner && !this.processProofs.verify(session)) {
                const machine = (await this.transport.machines()).find(m => m.id === this.registration.machineID);
                if (!machine) return false;
                const status = await this.transport.rpc(machine, { version: 1, operation: 'status', sessionID });
                if (!this.processProofs.recordRunning(session, status.process)) return false;
            }
            manualOwner = savedOwner() ?? undefined;
            if (manualOwner?.pid !== pid || manualOwner.processGroup !== pid || !isDeepStrictEqual(manualOwner, readHostProcess(pid, workspace.cwd))) return false;
            manualThrough = await readManualCompletedTurn(afterSeq, (cursor, limit) => this.transport.messages(session, cursor, limit), before.continuedTurn);
            if (manualThrough === undefined || manualThrough < session.seq) return false;
            // Recheck authorization after the Relay read, without creating a
            // queue task or changing any prior request's delivery evidence.
            if (!isDeepStrictEqual(live, await this.authorizeGrant?.(workspace.grantID)) || live.expiresAt <= this.now()) return false;
        }
        if (reclaimFenced()) return false;
        return { grantID: workspace.grantID, manualThrough, stillIdle: () => {
            const current = evidence();
            return !!current && isDeepStrictEqual(current.workspace, workspace) && current.completed?.id === completed?.id
                && current.continuedTurn === before.continuedTurn && isDeepStrictEqual(current.dormant, dormant)
                && !reclaimFenced() && samePreviousOwner()
                && (!manualOwner || isDeepStrictEqual(manualOwner, savedOwner()) && isDeepStrictEqual(manualOwner, readHostProcess(pid, workspace.cwd)));
        } };
    }
    /** Verify grant, workspace, executor policy and real post-checkpoint manual input before waking a parked task. */
    async authorizeTaskManualWake(
        sessionID: string,
        parked: { workspaceID: string; grantID: string; userID: string },
        afterSeq: number,
        wakeOptions?: { allowExplicitWake?: boolean },
    ): Promise<{ task: import('../relay').TaskResumeContext & { metadata: Record<string, unknown> }; run: <T>(fn: () => Promise<T>) => Promise<T> } | null> {
        const sleepAgents = new Set(['codex', 'claude', 'agy', 'codebuddy']);
        if (parked.userID !== this.registration.userID) return null;
        const reclaimFenced = () => workspaceIdleCloseFenced(this.queue.directory, parked.workspaceID)
            || reclaimRequestFenced(this.queue.directory, parked.workspaceID);
        const readBoundWorkspace = () => this.queue.transaction((s, cold) => {
            const hotWs = s.workspaces.find(w => w.id === parked.workspaceID && w.sessionID === sessionID && w.grantID === parked.grantID);
            const coldWs = !hotWs ? cold!.workspace(parked.workspaceID) : null;
            const workspace = hotWs ?? (coldWs && coldWs.sessionID === sessionID && coldWs.grantID === parked.grantID ? coldWs : undefined);
            if (!workspace || !isSleepWorkspace(workspace) || workspace.stage !== 'ready' || workspace.retirement) return;
            const byId = new Map<string, QueueTask>();
            for (const t of cold!.tasksForSession(sessionID)) byId.set(t.id, t);
            for (const t of s.tasks) if (t.sessionID === sessionID) byId.set(t.id, t);
            const tasks = [...byId.values()].sort((a, b) => a.order - b.order);
            if (tasks.some(t => !t.legacy && t.dispatched && (!t.seq || !t.messageID))) return;
            // Cancelling a parked send fences its pending wake even after the
            // cancellation reaches terminal state and its lease is gone.
            const latest = tasks.filter(t => !t.legacy && t.dispatched).at(-1);
            if (latest?.state === 'cancelled' && latest.reason === 'execution_stopped' && latest.seq! < afterSeq) return;
            const dormantInterrupted = tasks.filter(t => this.dormantInterruptedTask(t, workspace));
            const dormantMaxSeq = dormantInterrupted.reduce((max, t) => Math.max(max, t.seq ?? 0), 0);
            if (dormantInterrupted.length > 0 && afterSeq < dormantMaxSeq) return;
            const parkedSend = dormantInterrupted.find(t => t.sleepLease?.phase === 'parked');
            if (parkedSend && (dormantInterrupted.length !== 1 || parkedSend.sleepLease?.afterSeq !== afterSeq)) return;
            const hasBlockingTask = tasks.some(t => {
                if (terminalTask(t) || this.dormantInterruptedTask(t, workspace)) return false;
                // Undispatched follow-up tasks blocked behind a dormant interrupted task cannot
                // be claimed by the scheduler until the interrupted work item settles; allow
                // authorized manual/Dot wake so the user can unblock them without deadlock.
                if (dormantInterrupted.length > 0 && !t.dispatched && ['queued', 'waiting-resource'].includes(t.state)) return false;
                return true;
            });
            if (hasBlockingTask) return;
            return { workspace, parkedSend };
        }, true);
        const verifyLiveGrant = async (workspace: Workspace) => {
            const live = await this.authorizeGrant?.(workspace.grantID);
            if (!live || live.id !== workspace.grantID || live.state !== 'approved' || live.expiresAt <= this.now()
                || live.userID !== this.registration.userID || live.userID !== parked.userID
                || live.workerID !== this.registration.id || live.workerFingerprint !== hash(this.registration.publicKey)
                || !live.methods.includes('sessions.send')) return null;
            const projects = checkBoundProjects(live, this.registration, this.now());
            if (live.scopeVersion === 3 && !live.dotOwnerPath && this.registration.directorySelection?.roots.some(root => this.canonicalDirectory(root) !== root)) return null;
            if (projects.some(p => this.canonicalDirectory(p.directory) !== p.directory || (live.scopeVersion === 3 && !statSync(p.directory).isDirectory()))) return null;
            if (!projects.some(p => p.id === workspace.projectID && p.directory === workspace.root)) return null;
            return live;
        };
        try {
            if (reclaimFenced()) return null;
            const binding = readBoundWorkspace();
            if (!binding) return null;
            const { workspace, parkedSend } = binding;
            const live = await verifyLiveGrant(workspace);
            if (!live) return null;
            if (parkedSend && parkedSend.authorization !== leaseFingerprint(live) && parkedSend.authorization !== hash(canonicalBody(live))) return null;
            const options = workspace.resolvedOptions as ResolvedTaskOptions | undefined;
            const expectedRestriction = restrictedExecution(workspace.execution.mode) ? workspace.execution.mode : undefined;
            if (!options || !sleepAgents.has(options.agent)
                || (expectedRestriction && (options.agent !== 'codex' || options.permissionMode !== 'read-only'))
                || (workspace.execution.mode === 'inspect' && !pinnedTaskInspection(this.queue, workspace))) return null;
            verifyWorkspace(workspace);
            if (!verifyTaskSleepDirectory(this.queue, workspace) || !await verifyTaskInspection(this.queue, workspace)) return null;
            const session = await this.localSession(sessionID);
            const metadata = obj(session.metadata);
            if (metadata.machineId !== this.registration.machineID || typeof metadata.path !== 'string' || !sameHostPath(metadata.path, workspace.cwd)
                || metadata.startedBy !== 'daemon' || metadata.startedFromDaemon !== true || metadata.flavor !== options.agent
                || metadata.lifecycleState !== 'sleeping' || metadata.happyTaskRestriction !== expectedRestriction
                || (metadata.happyTask !== undefined && obj(metadata.happyTask).taskId !== workspace.id)
                || (wakeOptions?.allowExplicitWake ? session.seq < afterSeq : session.seq <= afterSeq)) return null;
            if (!wakeOptions?.allowExplicitWake && !await hasPendingManualWakeInput(afterSeq, (cursor, limit) => this.transport.messages(session, cursor, limit))) return null;
            const revalidateLaunchOptions = async (currentLive: Connection, codeBuddySelection?: { model: string; effort: string }) => {
                const machine = (await this.transport.machines()).find(m => m.id === this.registration.machineID);
                if (!machine) throw new ApiError('MACHINE_UNAVAILABLE', 503);
                const capabilities = await this.transport.rpc(machine, { version: 1, operation: 'capabilities' });
                if (capabilities.version !== 1 || !Array.isArray(capabilities.operations)
                    || !(capabilities.operations as unknown[]).includes('options')) throw new ApiError('UNSUPPORTED_VERSION', 426);
                const reply = await this.transport.rpc(machine, { version: 1, operation: 'options', includeCodeBuddyDetails: true, includeModelEfforts: true, includeTurnSpeed: true });
                const parsed = optionCatalogSchema.safeParse(reply);
                if (!parsed.success) throw new ApiError('UNSUPPORTED_VERSION', 426);
                const available = parsed.data;
                const launchPolicy = policyForCodeBuddyApproval(this.registration.launchOptions, currentLive.codebuddyLaunch);
                const dispatchPolicy = await this.transport.dispatchModels?.(true);
                if (this.transport.dispatchModels && !dispatchPolicy) throw new ApiError('OPTION_DENIED', 403);
                if (options.agent === 'agy') {
                    verifyAgyWorkspaceOptions(workspace, available, launchPolicy, currentLive.options, dispatchPolicy, Boolean(this.transport.dispatchModels));
                    return;
                }
                verifyResumedNonAgyWorkspaceOptions(workspace, options, available, launchPolicy, currentLive.options, codeBuddySelection, dispatchPolicy);
            };
            await revalidateLaunchOptions(live);
            const afterRead = await verifyLiveGrant(workspace);
            if (!afterRead || !isDeepStrictEqual(live, afterRead) || reclaimFenced()) return null;
            return {
                task: {
                    directory: workspace.cwd,
                    metadata,
                    options,
                    afterSeq,
                    grantID: live.id,
                    workspace: {
                        id: workspace.id,
                        temporaryDirectory: workspace.temporaryDirectory,
                        port: workspace.port,
                        ...(expectedRestriction ? { restriction: expectedRestriction } : {}),
                        idleSleep: true,
                    },
                    beforeLaunch: async (_parked, codeBuddySelection) => {
                        if (reclaimFenced()) throw new ApiError('WORKSPACE_RETIRED', 409);
                        const currentWorkspace = readBoundWorkspace()?.workspace;
                        if (!currentWorkspace || !isDeepStrictEqual(currentWorkspace, workspace)) {
                            throw new ApiError('WORKTREE_BINDING_CHANGED', 403);
                        }
                        const currentLive = await verifyLiveGrant(currentWorkspace);
                        if (!currentLive || !isDeepStrictEqual(live, currentLive)) {
                            throw new ApiError('GRANT_REVOKED', 403);
                        }
                        await revalidateLaunchOptions(currentLive, codeBuddySelection);
                        verifyWorkspace(currentWorkspace);
                        if (!verifyTaskSleepDirectory(this.queue, currentWorkspace)
                            || !await verifyTaskInspection(this.queue, currentWorkspace)) {
                            throw new ApiError('WORKTREE_BINDING_CHANGED', 403);
                        }
                        // The daemon retries the original pending input on a later
                        // poll. Never launch first and repair the lease afterwards.
                        if (reclaimFenced() || !isDeepStrictEqual(readBoundWorkspace(), binding)
                            || parkedSend && (!this.haveLegacyInventory || !this.queue.reacquireSleepLease(parkedSend, this.checking())))
                            throw new ApiError('TASK_RESOURCES_UNAVAILABLE', 409);
                    },
                },
                run: <T>(fn: () => Promise<T>) => withWorkspaceAccess(this.queue, workspace.id, fn, true),
            };
        } catch {
            return null;
        }
    }
    /** A paired account can retain one original, still-uncreated checkout while its Owner service is offline. */
    async keepPendingCreate(raw:unknown) {
        const scope=workspaceCreationScopeSchema.parse(raw);
        const id=hash(scope.grantID+'\n'+scope.createRequestID);
        const check=async()=>{
            const grant=await this.authorizeGrant?.(scope.grantID);
            if (!grant || grant.id!==scope.grantID || grant.state!=='approved' || grant.userID!==this.registration.userID
                || grant.workerFingerprint!==hash(this.registration.publicKey) || scope.machineID!==this.registration.machineID
                || !grant.methods.includes('tasks.create')) throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
            return checkBoundProjects(grant,this.registration,this.now()).find(p=>p.id===scope.projectID)?.directory;
        };
        const root=await check();
        const fd=await workspaceLock(this.queue.directory,id);
        try {
            const w=this.queue.workspaceForGrant(scope.grantID, id);
            if (!w || !root || w.root!==root || w.createRequestID!==scope.createRequestID || w.managedBy?.machineID!==scope.machineID
                || w.projectID!==scope.projectID || w.execution.mode!=='worktree' || !w.execution.closeout || w.execution.candidate)
                throw new ApiError('WORKSPACE_CREATION_EVIDENCE_REQUIRED',409);
            const receipt={...scope,workspaceID:id,held:true as const};
            if (w.closeoutHeld) return receipt;
            if (w.stage!=='preparing' || w.sessionID || w.retirement || !w.preparationError || !w.branch
                || lstatSync(w.cwd,{throwIfNoEntry:false}) || (await workspaceGit(root,['worktree','list','--porcelain'],fd)).split('\n').includes('worktree '+w.cwd)
                || (await workspaceGit(root,['for-each-ref','--format=%(refname)','refs/heads/'+w.branch],fd))) throw new ApiError('WORKSPACE_CREATION_ALREADY_STARTED',409);
            if (await check()!==root) throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
            this.queue.transaction(state=>{
                const row=state.workspaces.find(item=>item.id===id)!;
                row.closeoutHeld=true;
                delete row.permanentReclaim;
            });
            return receipt;
        } finally { releaseWorkspaceLock(fd); }
    }

    // The existing queue pins active worktree receipts. Missing digests can therefore
    // be retried after restart without making either observation or requests.get wait.
    private collectReports(tasks: QueueTask[], workspaces: Map<string, Workspace>,
        background?: { signal: AbortSignal; onError: (error: unknown) => void }) {
        if (!this.transport.messagesBefore || background?.signal.aborted || this.reportReads.size >= 2) return;
        const now = this.now();
        const pending = tasks.filter(t => {
            const w = t.workspaceID && workspaces.get(t.workspaceID);
            return w && w.admission && !w.closeoutHeld && !w.retirement && w.grantID === t.grantID && w.sessionID === t.sessionID
                && t.workerID === this.registration.id && t.dispatched && terminalTask(t) && t.seq && t.turnID && t.cursor > t.seq && !t.reportDigest;
        });
        const ids = new Set(pending.map(t => t.id));
        for (const id of this.reportRetryAt.keys()) if (!ids.has(id)) this.reportRetryAt.delete(id);
        // Prefer new completions, then retry oldest attempts first, even when several reads time out.
        pending.sort((a, b) => (this.reportRetryAt.get(a.id) ?? 0) - (this.reportRetryAt.get(b.id) ?? 0));
        for (const t of pending) {
            if (this.reportReads.size >= 2 || (this.reportRetryAt.get(t.id) ?? 0) > now) break;
            if (this.reportReads.has(t.id)) continue;
            const timeout = new AbortController();
            const timer = setTimeout(() => timeout.abort(), reportTimeoutMs);
            const signal = background ? AbortSignal.any([timeout.signal, background.signal]) : timeout.signal;
            const stopped = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            const read = this.externalReport(t, workspaces.get(t.workspaceID!)!, signal);
            const work = Promise.race([read, stopped]).catch(error => {
                if (error instanceof QueueLedgerError) background?.onError(error);
            }).finally(() => {
                clearTimeout(timer);
                this.reportReads.delete(t.id);
                this.reportRetryAt.set(t.id, this.now() + reportRetryMs);
            });
            this.reportReads.set(t.id, work);
        }
    }
    private async externalReport(t: QueueTask, workspace: Workspace, signal: AbortSignal) {
        const { sessionID, requestID, turnID, seq } = t;
        if (!turnID || !seq) return;
        const reply = await this.run({ id: t.id, workerID: t.workerID, grantID: t.grantID, deadline: this.now() + reportTimeoutMs,
            command: { version: 1, method: 'sessions.result', sessionID, turnID, view: 'compact' } },
            () => this.currentGrant(t), false, undefined, undefined, t, { workspace, signal });
        if (signal.aborted || !reply.ok) return;
        const report = reply.data as Awaited<ReturnType<typeof readTurnResult>>;
        const outcome = t.reason === 'partial_success' ? 'partial' : t.state;
        if (!report.ready || report.truncated || report.outcome !== outcome) return;
        const text = report.messages.filter(m => m.kind === 'text' && m.seq > seq && m.text.trim());
        if (!text.length) return;
        const digest = hash(canonicalBody({ sessionID, send: requestID, turnID, text }));
        const saved = this.queue.transaction(s => {
            const row = s.tasks.find(r => r.id === t.id), w = s.workspaces.find(r => r.id === workspace.id);
            if (!row || row.fingerprint !== t.fingerprint || row.authorization !== t.authorization || row.state !== t.state
                || row.seq !== seq || row.turnID !== turnID || row.cursor !== t.cursor || row.workspaceID !== workspace.id || row.reportDigest
                || !w || w.closeoutHeld || w.retirement || workspaceBinding(w) !== workspaceBinding(workspace)
                || !isDeepStrictEqual(workspace.admission, w.admission)) return false;
            row.reportDigest = digest;
            return true;
        });
        if (saved) wakeWorkspaceReclaim(this.queue.directory, workspace.id);
    }
    private async observeTask(
        t: QueueTask,
        run: (t: QueueTask, command: Record<string, unknown>, launch?: TaskLaunch, observeContext?: TaskObserveContext) => Promise<any>,
    ): Promise<Observation> {
        let sentSeq = t.seq, messageID = t.messageID, turnID = t.turnID;
        let endedBeforeStart = new Set<string>();
        let startedAt = t.startedAt, endedAt = t.endedAt;
        if (sentSeq === undefined && t.dispatched) {
            // Core requests.get reconciles the stable localId over every page.
            const receipt = await run(t, { version: 1, method: 'requests.get', requestID: t.requestID });
            if (receipt.ok && receipt.data.seq !== undefined) { sentSeq = receipt.data.seq; messageID = receipt.data.messageID; }
        }
        const after = t.dispatched ? sentSeq ?? 0 : t.cursor;
        let outcome: Observation['outcome'], latest: Observation['outcome'], latestTurn: string | undefined;
        let latestQuotaFailure = false, boundQuotaFailure = false, boundVerificationRequired = false, boundFailureCode: string | undefined, boundFailureKind: ExecutorFailureKind | undefined, boundRetryable: boolean | undefined, boundRetryAt: string | undefined, boundFailureActions: ExecutorFailure['actions'], lastInput = 0, lastStart = 0, boundStart = 0;
        let lastTextFailure: { turnID: string; seq: number; failure: ExecutorFailure } | undefined;
        const applyFailure = (failure: ExecutorFailure) => {
            boundFailureCode = failure.errorCode;
            boundFailureKind = failure.failureKind;
            boundRetryable = failure.retryable;
            boundRetryAt = failure.retryAt;
            boundFailureActions = failure.actions;
            if (failure.failureKind === 'quota' || failure.errorCode === 'usageLimitExceeded') boundQuotaFailure = true;
            if (failure.failureKind === 'input_required') boundVerificationRequired = true;
        };
        const failureFromMessage = (message: Record<string, unknown>): ExecutorFailure | undefined => {
            const explicitKind = typeof message.failureKind === 'string' ? message.failureKind as ExecutorFailureKind : undefined;
            const errorCode = typeof message.errorCode === 'string' ? message.errorCode : undefined;
            const base = failureForCode(errorCode);
            if (!base && !explicitKind) return undefined;
            const failureKind = explicitKind ?? base!.failureKind;
            const actions = Array.isArray(message.failureActions) ? message.failureActions as ExecutorFailure['actions'] : base?.actions;
            return {
                errorCode: base?.errorCode ?? errorCode ?? 'executorFailure',
                failureKind,
                retryable: typeof message.retryable === 'boolean' ? message.retryable : (base?.retryable ?? (failureKind !== 'model_error' && failureKind !== 'deterministic' && failureKind !== 'input_required')),
                ...(typeof message.retryAt === 'string' ? { retryAt: message.retryAt } : base?.retryAt ? { retryAt: base.retryAt } : {}),
                ...(actions?.length ? { actions } : {}),
            };
        };
        const clearFailure = () => {
            boundFailureCode = undefined; boundFailureKind = undefined; boundRetryable = undefined;
            boundRetryAt = undefined; boundFailureActions = undefined; lastTextFailure = undefined;
        };
        let lastStartedTurn: string | undefined;
        let lastInputLocalID: string | undefined;
        const link = continuableTask(t)
            ? continuationLink(this.queue, t, t.turnID) : undefined;
        let lastInputSeq = 0, lastInputManual = false, independentInput = false, lastInputDotSendRequestId: string | undefined;
        let boundInputSeq = sentSeq ?? 0, boundTurnEndSeq = 0, turnContinued = false, isCodexThread = false;
        let startedCallTurn = new Map<string, string>();
        let endedTurns = new Set<string>();
        let prevEndedState: Observation['outcome'], prevEndedTurn: string | undefined, prevEndedQuotaFailure = false;
        let inputSinceLastTurnEnd = false;
        let latestTurnStartSeq = 0, latestTurnLastActivitySeq = 0, latestTurnHadUserInput = false, latestTurnHasOwnWork = false, latestTurnLateCloseoutCalls = 0;
        let unmappedLateCloseoutCalls = new Set<string>();
        let manualTurnAfterAdmit: { turnID: string; state: Observation['outcome']; seq: number } | undefined;
        let cursor = after, cacheBinding = '', sessionSeq = 0, contiguousThrough = after;
        // Reduce only unread pages from the validated cursor; a turn-end beyond page one
        // is authoritative and a historical running event is never treated as a live lease.
        const reply = await run(t, { version: 1, method: 'sessions.status', sessionID: t.sessionID, cursor: 0, limit: 100 }, 'observe', {
            selectCursor: session => {
                const metadata = session.metadata as { machineId?: unknown; hostPid?: unknown; path?: unknown; flavor?: unknown; codexThreadId?: unknown } | null;
                isCodexThread = metadata?.flavor === 'codex' && typeof metadata?.codexThreadId === 'string';
                cacheBinding = hash(canonicalBody({
                    taskID: t.id, sessionID: t.sessionID, dispatched: t.dispatched, after, sentSeq: sentSeq ?? null,
                    turnID: t.turnID ?? null, canceling: t.state === 'canceling',
                    continuation: link ? { requestID: link.requestID, localID: link.localID ?? null, confirmedTurnID: link.confirmed?.turnID ?? null } : null,
                    machineID: metadata?.machineId, pid: metadata?.hostPid, path: metadata?.path,
                    codexThreadId: isCodexThread ? metadata?.codexThreadId : undefined,
                    encryption: session.encryption ? { variant: session.encryption.variant, key: Buffer.from(session.encryption.key).toString('base64') } : undefined,
                }));
                sessionSeq = session.seq;
                const previous = this.taskObservations.get(t.id);
                const cached = previous?.binding === cacheBinding && !(session.seq < previous.sessionSeq) && (sentSeq !== undefined || !t.dispatched)
                    ? previous : undefined;
                turnID = cached ? cached.turnID : t.turnID;
                endedBeforeStart = new Set(cached?.endedBeforeStart);
                outcome = cached?.outcome;
                startedAt = cached ? cached.startedAt : t.startedAt;
                endedAt = cached ? cached.endedAt : t.endedAt;
                latest = cached?.latest;
                latestTurn = cached?.latestTurn;
                latestQuotaFailure = cached?.latestQuotaFailure ?? false;
                boundQuotaFailure = cached?.boundQuotaFailure ?? false;
                boundVerificationRequired = cached?.boundVerificationRequired ?? false;
                boundFailureCode = cached?.boundFailureCode;
                boundFailureKind = cached?.boundFailureKind;
                boundRetryable = cached?.boundRetryable;
                boundRetryAt = cached?.boundRetryAt;
                boundFailureActions = cached?.boundFailureActions;
                lastInput = cached?.lastInput ?? 0;
                lastStart = cached?.lastStart ?? 0;
                boundStart = cached?.boundStart ?? 0;
                lastInputSeq = cached?.lastInputSeq ?? 0;
                lastInputManual = cached?.lastInputManual ?? false;
                lastInputLocalID = cached?.lastInputLocalID;
                independentInput = cached?.independentInput ?? false;
                lastInputDotSendRequestId = cached?.lastInputDotSendRequestId;
                boundInputSeq = cached?.boundInputSeq ?? (sentSeq ?? 0);
                boundTurnEndSeq = cached?.boundTurnEndSeq ?? 0;
                startedCallTurn = new Map(cached?.startedCallTurn);
                endedTurns = new Set(cached?.endedTurns);
                prevEndedState = cached?.prevEndedState;
                prevEndedTurn = cached?.prevEndedTurn;
                prevEndedQuotaFailure = cached?.prevEndedQuotaFailure ?? false;
                inputSinceLastTurnEnd = cached?.inputSinceLastTurnEnd ?? false;
                latestTurnStartSeq = cached?.latestTurnStartSeq ?? 0;
                latestTurnLastActivitySeq = cached?.latestTurnLastActivitySeq ?? 0;
                latestTurnHadUserInput = cached?.latestTurnHadUserInput ?? false;
                latestTurnHasOwnWork = cached?.latestTurnHasOwnWork ?? false;
                latestTurnLateCloseoutCalls = cached?.latestTurnLateCloseoutCalls ?? 0;
                unmappedLateCloseoutCalls = new Set(cached?.unmappedLateCloseoutCalls);
                manualTurnAfterAdmit = cached?.manualTurnAfterAdmit ? { ...cached.manualTurnAfterAdmit } : undefined;
                turnContinued = false;
                cursor = cached ? cached.cursor : after;
                return cursor;
            },
            onPage: (messages, nextCursor) => {
                for (const message of messages) {
                    if (message.seq === contiguousThrough + 1) contiguousThrough = message.seq;
                    if (message.kind === 'input') {
                        if (isCodexThread) lastInput = message.seq;
                        lastInputSeq = message.seq;
                        lastInputLocalID = message.localId;
                        lastInputManual = message.manual === true;
                        independentInput = message.independentInput === true && !inputSinceLastTurnEnd;
                        lastInputDotSendRequestId = message.dotSendRequestId;
                        inputSinceLastTurnEnd = true;
                        continue;
                    }
                    if (message.kind === 'tool-start') {
                        if (typeof message.call === 'string' && message.call && typeof message.turnID === 'string' && message.turnID) {
                            startedCallTurn.delete(message.call);
                            startedCallTurn.set(message.call, message.turnID);
                            if (startedCallTurn.size > 1000) startedCallTurn.delete(startedCallTurn.keys().next().value!);
                        }
                        if (latest === 'running' && (!message.turnID || message.turnID === latestTurn)) {
                            latestTurnHasOwnWork = true;
                            latestTurnLastActivitySeq = Math.max(latestTurnLastActivitySeq, message.seq);
                        }
                        continue;
                    }
                    if (message.kind === 'tool-end') {
                        if (latest === 'running' && (!message.turnID || message.turnID === latestTurn)) {
                            const originTurn = typeof message.call === 'string' ? startedCallTurn.get(message.call) : undefined;
                            if (originTurn && originTurn !== latestTurn && endedTurns.has(originTurn)) {
                                latestTurnLateCloseoutCalls++;
                            } else if (originTurn && originTurn === latestTurn) {
                                latestTurnHasOwnWork = true;
                                latestTurnLastActivitySeq = Math.max(latestTurnLastActivitySeq, message.seq);
                            } else if (typeof message.call === 'string' && message.call && after > 0) {
                                unmappedLateCloseoutCalls.add(message.call);
                            } else {
                                latestTurnHasOwnWork = true;
                                latestTurnLastActivitySeq = Math.max(latestTurnLastActivitySeq, message.seq);
                            }
                        }
                        continue;
                    }
                    if (message.kind === 'text' || message.kind === 'turn-activity') {
                        if (message.kind === 'text' && turnID && message.turnID === turnID) {
                            if (typeof message.text === 'string' && isVerificationRequiredText(message.text)) {
                                boundVerificationRequired = true;
                            }
                            if ('errorCode' in message && typeof message.errorCode === 'string') {
                                const failure = failureFromMessage(message);
                                if (failure) applyFailure(failure);
                                else boundFailureCode = message.errorCode;
                                if (message.errorCode === 'usageLimitExceeded') boundQuotaFailure = true;
                            } else if ('serviceError' in message && message.serviceError === true && typeof message.text === 'string') {
                                const classified = classifyExecutorServiceError(message.text);
                                if (classified) lastTextFailure = { turnID: message.turnID, seq: message.seq, failure: classified };
                            }
                        }
                        if (latest === 'running' && (!message.turnID || message.turnID === latestTurn)) {
                            latestTurnHasOwnWork = true;
                            latestTurnLastActivitySeq = Math.max(latestTurnLastActivitySeq, message.seq);
                        }
                        continue;
                    }
                    if (message.kind !== 'turn') continue;
                    if (sentSeq !== undefined && !turnID && message.turnID) {
                        // A backfilled start cannot belong to this send if its end
                        // already arrived on a previous page or tick.
                        if (message.state !== 'running') endedBeforeStart.add(message.turnID);
                        else if (endedBeforeStart.has(message.turnID)) continue;
                    }
                    if (message.turnID && endedTurns.has(message.turnID)) continue;
                    if (message.state === 'running') {
                        lastStart = message.seq;
                        lastStartedTurn = message.turnID;
                    }
                    else if (message.turnID) {
                        endedTurns.add(message.turnID);
                        if (endedTurns.size > 256) endedTurns.delete(endedTurns.values().next().value!);
                    }
                    // An interrupted turn from the old process cannot occupy the resumed one.
                    if (message.seq > after) {
                        if (message.state === 'running') {
                            latest = message.state;
                            latestTurn = message.turnID;
                            latestQuotaFailure = false;
                            latestTurnStartSeq = message.seq;
                            latestTurnLastActivitySeq = message.seq;
                            latestTurnHadUserInput = inputSinceLastTurnEnd;
                            latestTurnHasOwnWork = false;
                            latestTurnLateCloseoutCalls = 0;
                            unmappedLateCloseoutCalls.clear();
                            if (!t.dispatched) {
                                if (lastInputManual && !lastInputDotSendRequestId && inputSinceLastTurnEnd && message.turnID
                                    && (message.time !== undefined ? message.time >= t.createdAt : false)) {
                                    manualTurnAfterAdmit = { turnID: message.turnID, seq: message.seq, state: 'running' };
                                } else if (inputSinceLastTurnEnd) {
                                    manualTurnAfterAdmit = undefined;
                                }
                            }
                        } else {
                            latest = message.state;
                            latestTurn = message.turnID;
                            latestQuotaFailure = message.nativeQuotaFailure === true;
                            prevEndedState = message.state;
                            prevEndedTurn = message.turnID;
                            prevEndedQuotaFailure = message.nativeQuotaFailure === true;
                            inputSinceLastTurnEnd = false;
                            latestTurnStartSeq = 0;
                            latestTurnLastActivitySeq = 0;
                            latestTurnHadUserInput = false;
                            latestTurnHasOwnWork = false;
                            latestTurnLateCloseoutCalls = 0;
                            unmappedLateCloseoutCalls.clear();
                            if (manualTurnAfterAdmit && message.turnID === manualTurnAfterAdmit.turnID) {
                                manualTurnAfterAdmit = { turnID: message.turnID, seq: message.seq, state: message.state };
                            }
                        }
                    }
                    if (sentSeq !== undefined && message.seq > sentSeq) {
                        if (!turnID) {
                            // A delayed end from the preceding turn can arrive after this send.
                            if (message.state !== 'running' || !message.turnID) continue;
                            turnID = message.turnID;
                        } else {
                            const stoppedTask = t.state === 'failed'
                                && (t.reason === 'process_stopped_without_result' || t.reason === 'execution_stopped');
                            const continuedFromFailure = continuableTask(t);
                            const endBoundary = Math.max(boundTurnEndSeq, stoppedTask ? t.cursor : 0);
                            const linkMatched = Boolean(
                                link && link.previous === turnID
                                && (outcome === 'cancelled' || outcome === 'partial' || stoppedTask || continuedFromFailure && outcome === 'failed')
                                && (link.confirmed
                                    ? link.confirmed.turnID === message.turnID
                                    : link.localID && !lastInputManual && lastInputLocalID === 'automation:' + link.localID && lastInputSeq > endBoundary),
                            );
                            if (t.state !== 'canceling'
                                && (linkMatched || outcome === 'failed' && (boundQuotaFailure || continuedFromFailure && Boolean(boundFailureKind && boundFailureKind !== 'deterministic')) && lastInputManual && lastInputDotSendRequestId === t.requestID)
                                && message.state === 'running'
                                && message.turnID && message.turnID !== turnID
                                && message.seq > endBoundary
                                && lastInputSeq > boundInputSeq && lastInputSeq < message.seq) {
                                // Interrupted or stopped work requires a Worker claim. Navigation metadata is not a receipt.
                                turnID = message.turnID;
                                boundInputSeq = lastInputSeq;
                                outcome = 'running';
                                boundQuotaFailure = false;
                                boundVerificationRequired = false;
                                clearFailure();
                                startedAt = message.time;
                                endedAt = undefined;
                                boundStart = message.seq;
                                boundTurnEndSeq = 0;
                                turnContinued = true;
                                continue;
                            }
                        }
                        if (turnID && message.turnID === turnID) {
                            outcome = message.state;
                            if (message.state === 'running') {
                                startedAt ??= message.time;
                                boundStart = message.seq;
                                if (lastInputSeq > boundInputSeq) boundInputSeq = lastInputSeq;
                            } else if (['completed','partial','failed','cancelled'].includes(message.state)) {
                                endedAt ??= message.time;
                                boundTurnEndSeq = message.seq;
                                const failure = failureFromMessage(message)
                                    ?? (message.state === 'failed' && lastTextFailure && lastTextFailure.turnID === message.turnID
                                        && message.seq >= lastTextFailure.seq ? lastTextFailure.failure : undefined);
                                if (failure) applyFailure(failure);
                                else if (message.state === 'failed' && (message.nativeQuotaFailure === true || message.errorCode === 'usageLimitExceeded')) {
                                    boundQuotaFailure = true;
                                }
                                if (message.errorCode === 'verificationRequired') boundVerificationRequired = true;
                            }
                        }
                    }
                }
                cursor = nextCursor;
            },
        });
        if (!reply.ok) throw new ApiError(reply.error?.code ?? 'OBSERVATION_UNAVAILABLE', 503);
        const data = reply.data;
        const process = data.process;
        const local = data.session as TransportSession;
        if (latest === 'running' && latestTurn && !latestTurnHadUserInput && !latestTurnHasOwnWork
            && unmappedLateCloseoutCalls.size > 0 && latestTurnStartSeq > 1 && this.transport.messagesBefore) {
            const resolved = await findToolStartTurnsBefore(
                [...unmappedLateCloseoutCalls],
                (before, limit) => this.transport.messagesBefore!(local, before, limit),
                latestTurnStartSeq,
            );
            for (const call of unmappedLateCloseoutCalls) {
                const originTurn = resolved.callTurns.get(call);
                if (originTurn && originTurn !== latestTurn && (endedTurns.has(originTurn) || resolved.endedTurns.has(originTurn))) {
                    startedCallTurn.set(call, originTurn);
                    endedTurns.add(originTurn);
                    latestTurnLateCloseoutCalls++;
                } else {
                    latestTurnHasOwnWork = true;
                }
            }
            unmappedLateCloseoutCalls.clear();
        }
        const terminalOutcome = outcome !== undefined && ['completed', 'partial', 'failed', 'cancelled'].includes(outcome);
        if (terminalOutcome) this.taskObservations.delete(t.id);
        else if (!t.dispatched || sentSeq !== undefined) {
            this.taskObservations.delete(t.id);
            this.taskObservations.set(t.id, {
                binding: cacheBinding, sessionSeq, cursor, turnID, outcome, startedAt, endedAt,
                endedBeforeStart: turnID ? undefined : endedBeforeStart,
                latest, latestTurn, latestQuotaFailure, boundQuotaFailure, boundVerificationRequired, boundFailureCode, boundFailureKind, boundRetryable, boundRetryAt, boundFailureActions, lastInput, lastStart, boundStart,
                lastInputSeq, lastInputManual, lastInputLocalID, independentInput, lastInputDotSendRequestId, boundInputSeq, boundTurnEndSeq,
                startedCallTurn, endedTurns, prevEndedState, prevEndedTurn, prevEndedQuotaFailure,
                inputSinceLastTurnEnd, latestTurnStartSeq, latestTurnLastActivitySeq, latestTurnHadUserInput, latestTurnHasOwnWork,
                latestTurnLateCloseoutCalls, unmappedLateCloseoutCalls, manualTurnAfterAdmit,
            });
            if (this.taskObservations.size > 1000) this.taskObservations.delete(this.taskObservations.keys().next().value!);
        }
        const processID = local.daemonProcessID ?? (local.metadata as any)?.hostPid;
        // A resumed session can acquire a different PID. Never retarget an already committed send.
        if (!t.dispatched && !manualReview(t) && t.processID !== processID) this.queue.update(t.id, current => {
            if (!current.dispatched && current.state !== 'canceling') current.processID = processID;
        });
        const workspace = this.queue.workspaceForGrant(t.grantID, t.workspaceID);
        const state = t.dispatched ? { process } : this.dispatchSessionState(local, process);
        const queuedInput = lastInput > Math.max(lastStart, after);
        const awaitingInput = queuedInput || data.waitingForPermission || data.pendingInputs?.some((input: { blocking: boolean }) => input.blocking);
        // Reliable structural proof of a legacy CLI synthetic turn caused exclusively by a late tool-call-end
        // from an earlier ended turn (never inferred from timeout, ID format, or empty pendingInputs alone).
        const staleSyntheticTurn = latest === 'running'
            && latestTurn !== undefined
            && endedTurns.size > 0
            && !latestTurnHadUserInput
            && !latestTurnHasOwnWork
            && latestTurnLateCloseoutCalls > 0
            && !awaitingInput;
        const effectiveLatest = staleSyntheticTurn ? prevEndedState : latest;
        const effectiveLatestTurn = staleSyntheticTurn ? prevEndedTurn : latestTurn;
        const effectiveLatestQuotaFailure = staleSyntheticTurn ? prevEndedQuotaFailure : latestQuotaFailure;
        const effectiveLastStart = staleSyntheticTurn && boundStart > 0 ? boundStart : lastStart;
        // A turn already durably settled by process_stopped_without_result / execution_stopped with no
        // subsequent turn activity or input cannot occupy a resumed process generation.
        const stoppedTurnRecord = !t.dispatched && effectiveLatest === 'running' && effectiveLatestTurn && !awaitingInput
            ? this.queue.stoppedTurnsForSession(t.sessionID).get(effectiveLatestTurn)
            : undefined;
        const staleStoppedTurn = Boolean(
            stoppedTurnRecord
            && lastInputSeq <= stoppedTurnRecord.cursor
            && Math.max(latestTurnStartSeq, latestTurnLastActivitySeq) <= stoppedTurnRecord.cursor,
        );
        const laterTurnCompleted = turnID !== undefined && effectiveLatestTurn !== undefined && effectiveLatestTurn !== turnID && effectiveLatest === 'completed' && !queuedInput;
        const sleeping = state.process !== 'running' && (obj(local.metadata).lifecycleState === 'sleeping'
            || t.dispatched && !!this.transport.taskSleepState?.(t.sessionID));
        const manualTurnCompletedAfterAdmission = !t.dispatched && manualTurnAfterAdmit?.state === 'completed' && effectiveLatest !== 'running';
        const manualTurnInterruptedAfterAdmission = !t.dispatched
            && (manualTurnAfterAdmit?.state === 'failed' || manualTurnAfterAdmit?.state === 'cancelled')
            && effectiveLatest !== 'running';
        // Pin the end of this send even if the same scan saw later turns.
        // Unsent work still uses the entire observed tail to fence a restart.
        const result: Observation = { ...state, cursor: terminalOutcome && boundTurnEndSeq ? boundTurnEndSeq : data.nextCursor,
            seq: sentSeq, messageID, turnID, outcome, startedAt, endedAt, sleeping,
            laterTurnCompleted,
            quotaLimitExceeded: boundQuotaFailure,
            ...(boundFailureCode ? { failureCode: boundFailureCode } : {}),
            ...(boundFailureKind ? { failureKind: boundFailureKind } : {}),
            ...(boundRetryable !== undefined ? { retryable: boundRetryable } : {}),
            ...(boundRetryAt ? { retryAt: boundRetryAt } : {}),
            ...(boundFailureActions?.length ? { failureActions: boundFailureActions } : {}),
            ...(boundVerificationRequired ? { verificationRequired: true } : {}),
            manualTurnCompletedAfterAdmission,
            manualTurnInterruptedAfterAdmission,
            reviewTurn: manualTurnAfterAdmit && independentInput && !awaitingInput && !inputSinceLastTurnEnd
                && manualTurnAfterAdmit.turnID === effectiveLatestTurn && manualTurnAfterAdmit.state === effectiveLatest
                && (effectiveLatest === 'completed' || effectiveLatest === 'failed' || effectiveLatest === 'cancelled')
                && manualTurnAfterAdmit.seq <= cursor && !data.hasMore && cursor >= (sessionSeq ?? 0)
                ? { ...manualTurnAfterAdmit, state: effectiveLatest } : undefined,
            turnContinued: turnContinued || Boolean(t.turnID && turnID && turnID !== t.turnID),
            idleQuotaFailure: effectiveLatestQuotaFailure && effectiveLatestTurn === turnID && boundStart > 0 && boundStart === effectiveLastStart && !awaitingInput,
            // A confirmed process exit ends its ownership of all turns seen through this cursor.
            staleStoppedTurn,
            externalRunning: process !== 'stopped' && !staleStoppedTurn
                && (effectiveLatestQuotaFailure && !!awaitingInput || effectiveLatest === 'running' && (!t.dispatched || effectiveLatestTurn !== turnID)),
            ...this.schedulingProof(local, state.process) };
        if (!workspace) return result;
        // An idle runner can consume another input without consulting the queue.
        // Only a daemon-owned, exited runner has a mandatory pre-launch gate.
        if (this.dormantInterruptedTask(t, workspace) && t.processID && t.resourceAt
            && sleeping && process === 'stopped' && !awaitingInput
            && boundStart > 0 && boundTurnEndSeq > boundStart
            && cursor === contiguousThrough && cursor === sessionSeq && workspace.sessionID === t.sessionID
            && isSleepWorkspace(workspace) && workspace.stage === 'ready' && verifyTaskSleepDirectory(this.queue, workspace)) {
            if (outcome === 'cancelled' && laterTurnCompleted && latest === 'completed' && lastInputManual
                // The prior turn's outbox may flush cancellation after manual input.
                // The completed turn must have started after both events.
                && lastInputSeq > boundStart && lastStartedTurn === latestTurn && lastStart > Math.max(lastInputSeq, boundTurnEndSeq)) {
                result.idleCheckpoint = () => {
                    const ready = this.transport.taskSleepState?.(t.sessionID, local.metadata);
                    if (ready && ready !== 'pending' && ready.userID === this.registration.userID && ready.grantID === t.grantID
                        && ready.workspaceID === workspace.id && ready.ownerPid === obj(local.metadata).hostPid
                        && (t.processID === ready.ownerPid || t.sleepLease?.phase === 'resumed')
                        && ready.afterSeq === lastInputSeq && ready.throughSeq === cursor)
                        return { afterSeq: ready.afterSeq, manualStartSeq: lastStart, throughSeq: ready.throughSeq };
                    return undefined;
                };
            } else if ((outcome === 'failed' || outcome === 'partial' || outcome === 'cancelled')
                && !laterTurnCompleted && effectiveLatestTurn === turnID && cursor >= boundTurnEndSeq) {
                result.idleCheckpoint = () => {
                    const ready = this.transport.taskSleepState?.(t.sessionID, local.metadata);
                    if (ready && ready !== 'pending' && ready.userID === this.registration.userID && ready.grantID === t.grantID
                        && ready.workspaceID === workspace.id && ready.ownerPid === obj(local.metadata).hostPid
                        && (t.processID === ready.ownerPid || t.sleepLease?.phase === 'resumed')
                        && ready.afterSeq === t.seq && ready.throughSeq === cursor)
                        return { afterSeq: ready.afterSeq, manualStartSeq: boundStart, throughSeq: ready.throughSeq, self: true };
                    return undefined;
                };
            }
        }
        if (!t.dispatched && workspace.execution.candidate) await verifyReviewCandidate(workspace);
        if (!outcome || outcome === 'running' || result.externalRunning) return result;
        try {
            await verifyReviewCandidate(workspace);
            Object.assign(result, await workspaceResult(workspace));
            if (outcome === 'completed' && workspace.execution.handoff) result.checkoutDigest = await checkoutVersion(workspace.cwd);
            const candidate = workspace.execution.candidate;
            if (candidate?.kind === 'test' && turnID && sentSeq !== undefined)
                result.testResult = await this.observeTest(local, sentSeq, turnID, workspace.cwd, candidate.command);
        } catch (error) {
            const reason = candidateError(error);
            if (!reason) throw error;
            result.candidateError = reason;
            delete result.testResult; delete result.resultCommit;
        }
        return result;
    }
    private async observeTest(session: TransportSession, cursor: number, turnID: string, cwd: string, command: string): Promise<TestEvidence | undefined> {
        const started = new Set<string>();
        let result: TestEvidence | undefined;
        for (let n = 0; n < 10000; n++) {
            const page = await this.transport.messages(session, cursor, 100);
            for (const raw of page.messages) {
                const message = raw.content as { role?: string; content?: { role?: string; subagent?: string; turn?: string; ev?: Record<string, any> } } | null;
                const body = message?.content, event = body?.ev;
                if (message?.role !== 'session' || body?.role !== 'agent' || body.subagent || body.turn !== turnID || !event) continue;
                if (event.t === 'turn-end') return result;
                if (typeof event.call !== 'string') continue;
                if (event.t === 'tool-call-start' && event.name === 'CodexBash' && event.args?.cwd === cwd) {
                    const invocation = event.args.command;
                    if (invocation === command || Array.isArray(invocation) && invocation.length === 3
                        && ['/bin/bash', '/bin/sh', 'bash', 'sh'].includes(invocation[0]) && invocation[1] === '-lc' && invocation[2] === command)
                        started.add(event.call);
                }
                if (event.t === 'tool-call-end' && started.delete(event.call) && Number.isInteger(event.exitCode)) result = { command, exitCode: event.exitCode };
            }
            const next = page.messages.at(-1)?.seq ?? cursor;
            if (!page.hasMore || next <= cursor) return undefined;
            cursor = next;
        }
        return undefined;
    }
    // Directory preflight has no grant. Verify Control's policy digest and
    // intersect Worker and Control ceilings using the same rules as options.list.
    async directoryCatalog(job: HostReadInspectJob, hostLaunchOptions?: unknown) {
        const { catalogPolicyDigest } = job.command;
        const { launchOptions, machineID, methods } = this.registration;
        let grantOptions: ConnectionOptions | undefined;
        let narrowed = false;
        if (hostLaunchOptions === undefined) {
            // Older Control: keep exact legacy digest check and SCOPE_DENIED wire contract.
            if (catalogPolicyDigest !== hash(canonicalBody(launchOptions ?? null)) || !requiredMethods.every(m => methods.includes(m)))
                throw new ApiError('SCOPE_DENIED', 403);
        } else {
            if (catalogPolicyDigest !== hash(canonicalBody(hostLaunchOptions)))
                throw new ApiError('LAUNCH_POLICY_MISMATCH', 403);
            if (!requiredMethods.every(m => methods.includes(m)))
                throw new ApiError('DOT_PROJECT_METHODS_UNAVAILABLE', 403);
            if (launchOptions) {
                if (hostLaunchOptions === null) throw new ApiError('LAUNCH_POLICY_MISMATCH', 403);
                const parsedHost = launchOptionsPolicySchema.safeParse(hostLaunchOptions);
                if (!parsedHost.success) throw new ApiError('LAUNCH_POLICY_MISMATCH', 403);
                if (!isDeepStrictEqual(parsedHost.data, launchOptions)) {
                    grantOptions = intersectLaunchScope(launchOptions, parsedHost.data);
                    narrowed = true;
                    if (!grantOptions.agents.length) throw new ApiError('LAUNCH_POLICY_NO_INTERSECTION', 403);
                }
            }
        }
        const machine = (await this.transport.machines()).find(m => m.id === machineID);
        if (!machine) throw new ApiError('MACHINE_UNAVAILABLE', 503);
        const capabilities = await this.transport.rpc(machine, { version: 1, operation: 'capabilities' });
        if (capabilities.version !== 1 || !Array.isArray(capabilities.operations)
            || !['create', 'request', 'status', 'cancel', 'options'].every(op => (capabilities.operations as unknown[]).includes(op)))
            throw new ApiError('UNSUPPORTED_VERSION', 426);
        const reply = await this.transport.rpc(machine, { version: 1, operation: 'options', includeCodeBuddyDetails: true, includeModelEfforts: true, includeTurnSpeed: true });
        const catalog = optionCatalogSchema.safeParse(reply);
        if (!catalog.success) throw new ApiError('UNSUPPORTED_VERSION', 426);
        const policy = await this.transport.dispatchModels?.(true);
        if (this.transport.dispatchModels && !policy) throw new ApiError('OPTION_DENIED', 403);
        const result = dispatchOptionCatalog(catalog.data, launchOptions, grantOptions, policy);
        if (!narrowed) return result;
        const agents = result.agents.flatMap(entry => {
            if (entry.agent !== 'agy') return [entry];
            const scopeAgent = grantOptions!.agents.find(row => row.agent === 'agy');
            if (!scopeAgent) return [];
            const permissionModes = entry.permissionModes.filter(mode => scopeAgent.permissionModes.includes(mode));
            if (!permissionModes.length) return [];
            return [{ ...entry, permissionModes }];
        });
        if (!agents.length) throw new ApiError('LAUNCH_POLICY_NO_INTERSECTION', 403);
        const defaultAgent = agents.some(entry => entry.agent === result.defaultAgent) ? result.defaultAgent : agents[0].agent;
        return { ...result, defaultAgent, agents };
    }

    async execute(job: Job): Promise<unknown> { return this.run(job, () => this.authorize(job.id)); }
    private async queueReview(task: QueueTask, signal?: AbortSignal) {
        const proof = await this.scheduler.reviewEvidence(task, signal);
        const token = hash(canonicalBody([task.fingerprint, task.cursor, task.reason, proof ?? null]));
        return { token, ...(proof && { turnID: proof.turnID, seq: proof.seq, state: proof.state }) };
    }
    private async run(job: Job, authorize: () => Promise<CheckedGrant>, internal = false,
        launch?: TaskLaunch, observeContext?: TaskObserveContext, target?: QueueTask,
        closeout?: { workspace: Workspace; signal: AbortSignal }, readSignal?: AbortSignal): Promise<any> {
        const asserted = await authorize();
        const remoteRef = job.command.method === 'projects.remote-ref';
        const method = remoteRef ? 'tasks.create' : job.command.method as Connection['methods'][number];
        const historyOnly = !internal && ['sessions.status', 'sessions.logs', 'sessions.result', 'requests.get'].includes(method);
        // Bound historical reads, leaving time to authorize and report before the deadline.
        const readBudget = (limit: number, share: number) =>
            AbortSignal.timeout(Math.max(1, Math.min(limit, Math.floor((job.deadline - this.now()) * share))));
        const signal = readSignal ?? closeout?.signal ?? (historyOnly
            ? readBudget(15_000, method === 'requests.get' ? 0.9 : 1) : undefined);
        const checkBinding = (live: Connection, verifyPaths: boolean) => {
            if (live.state !== 'approved' || live.userID !== this.registration.userID || live.workerID !== this.registration.id
                || live.workerFingerprint !== hash(this.registration.publicKey)) throw new ApiError('GRANT_REVOKED', 403);
            if (job.command.ownerCatalog && !live.methods.includes('tasks.create')) throw new ApiError('SCOPE_DENIED', 403);
            const projects = checkBoundProjects(live, this.registration, this.now());
            if (!live.methods.includes(method) || (launch === 'check' && !live.methods.includes('sessions.send'))) throw new ApiError('SCOPE_DENIED', 403);
            if (verifyPaths) {
                if (live.dotOwnerPath) {
                    const directory = projects[0].directory;
                    const inspected = inspectWorkerHostPath(this.registration, { id: job.id, workerID: live.workerID,
                        grantID: live.id, deadline: job.deadline, command: { method: 'owner.host-read-inspect',
                            userID: live.userID, machineID: live.machineID, path: directory } }, this.now);
                    if (inspected.canonicalDirectory !== directory) throw new ApiError('PROJECT_PATH_CHANGED', 403);
                }
                if (live.scopeVersion === 3 && !live.dotOwnerPath && this.registration.directorySelection?.roots.some(root => this.canonicalDirectory(root) !== root)) throw new ApiError('PROJECT_PATH_CHANGED', 403);
                if (projects.some(p => this.canonicalDirectory(p.directory) !== p.directory || (live.scopeVersion === 3 && !statSync(p.directory).isDirectory()))) throw new ApiError('PROJECT_PATH_CHANGED', 403);
            }
            return projects;
        };
        // Reuse a snapshot within one read, then revalidate before returning it.
        // Writes revalidate immediately before queue admission, Git preparation, send, create and cancel.
        const check = async (fresh = false, verifyPaths = !historyOnly) => {
            if (signal?.aborted) throw new ApiError('JOB_UNAVAILABLE', 503);
            const live = fresh ? await authorize() : asserted;
            if (live.id !== job.grantID || live !== asserted && canonicalBody(live) !== canonicalBody(asserted))
                throw new ApiError('GRANT_REVOKED', 403);
            const projects = checkBinding(live, verifyPaths);
            if (live.catalogPeers) {
                if (!job.command.ownerCatalog || !isDeepStrictEqual(live.catalogPeers.map(peer => peer.id), job.command.catalogPeers))
                    throw new ApiError('SCOPE_DENIED', 403);
                for (const peer of live.catalogPeers) checkBinding(peer, verifyPaths);
            }
            return { live, projects };
        };
        const { live, projects } = await check();
        const launchPolicy = policyForCodeBuddyApproval(this.registration.launchOptions, live.codebuddyLaunch);
        const validateContinuationModel = async (agent: string, model: string, speed?: ResolvedTaskOptions['speed']) => {
            const parsed = taskOptionsSchema.safeParse({ agent, model });
            if (!parsed.success || !launchPolicy) return false;
            try {
                const machine = (await this.transport.machines()).find(m => m.id === live.machineID);
                if (!machine) return false;
                const reply = await this.transport.rpc(machine, { version: 1, operation: 'options',
                    includeDiscoveryStatus: true, includeCodeBuddyDetails: true, includeModelEfforts: true, includeTurnSpeed: true });
                const catalog = optionCatalogSchema.safeParse(reply);
                if (!catalog.success) return false;
                const resolved = resolveTaskOptions({ agent: parsed.data.agent, model, speed }, launchPolicy, live.options,
                    catalog.data.defaultAgent, catalog.data.agents);
                return resolved.agent === agent && resolved.model === model;
            } catch { return false; }
        };
        const steering = (owned?: TransportSession) => new TurnSteering(this.queue, this.transport, live, leaseFingerprint(live),
            async () => {
                await check(true);
                if (job.deadline < this.now()) throw new ApiError('JOB_UNAVAILABLE', 403);
            }, async id => {
                const session = owned?.id === id ? owned : await this.localSession(id, signal);
                const path = obj(session.metadata).path;
                if (!projects.some(p => p.directory === path) && !this.queue.workspaces(live.id).some(w =>
                    w.sessionID === id && w.cwd === path && projects.some(p => p.id === w.projectID && p.directory === w.root)))
                    throw new ApiError('SCOPE_DENIED', 403);
                return session;
            }, () => this.checking(), validateContinuationModel, this.registration.name);
        if (job.workerID !== this.registration.id || job.deadline < this.now()) throw new ApiError('JOB_UNAVAILABLE', 403);
        if (method === 'options.list' && job.command.ownerCatalog === true) {
            if (job.command.machineID !== live.machineID) throw new ApiError('SCOPE_DENIED', 403);
            if (!this.transport.dispatchModels || job.command.catalogPeers && !live.catalogPeers)
                throw new ApiError('UNSUPPORTED_VERSION', 426);
            // The versioned options reply is the capability proof for this read.
            // No launch, session journal, task queue or account policy is involved.
            const machine = (await this.transport.machines()).find(m => m.id === live.machineID);
            if (!machine) throw new ApiError('MACHINE_UNAVAILABLE', 503);
            const reply = await this.transport.rpc(machine, { version: 1, operation: 'options',
                includeDiscoveryStatus: true, includeCodeBuddyDetails: true, includeModelEfforts: true, includeTurnSpeed: true });
            const parsed = optionCatalogSchema.safeParse(reply);
            if (!parsed.success) throw new ApiError('UNSUPPORTED_VERSION', 426);
            await check(true);
            const identity = { machinePolicy: 1, machineID: live.machineID };
            const project = (grant: Connection) => ({ ...identity, ...ownerDispatchCatalog(parsed.data,
                policyForCodeBuddyApproval(this.registration.launchOptions, grant.codebuddyLaunch), grant.options) });
            if (!live.catalogPeers) return { version: 1, ok: true, data: project(live) };
            // Repeated grants share one projection. Keep distinct scopes separate
            // for the editor's model aliases, implicit defaults and effort intersection.
            const groups = new Map<string, { connectionIDs: string[]; catalog: ReturnType<typeof project> }>();
            for (const grant of [live, ...live.catalogPeers]) {
                const key = canonicalBody([grant.options, grant.codebuddyLaunch]);
                const group = groups.get(key) ?? { connectionIDs: [], catalog: project(grant) };
                group.connectionIDs.push(grant.id);
                groups.set(key, group);
            }
            return { version: 1, ok: true, data: { ...identity, catalogs: [...groups.values()] } };
        }
        if (remoteRef) {
            const { method: _method, version, ...args } = job.command;
            if (version !== 1 || internal) throw new ApiError('UNSUPPORTED_VERSION', 426);
            const query = remoteRefQuerySchema.parse(args);
            const project = projects.find(p => p.id === query.projectID);
            if (!project) throw new ApiError('SCOPE_DENIED', 403);
            const pins = this.remoteRefPins?.[project.directory];
            if (!pins || !Object.hasOwn(pins, query.remote)) throw new ApiError('REMOTE_REF_NOT_AUTHORIZED', 403);
            const data = await readRemoteRef(project.directory, pins[query.remote], query, job.deadline, this.now);
            await check(true);
            return { version: 1, ok: true, data };
        }
        const journal = new Journal(join(this.directory, hash(`${live.clientID}\n${live.id}`)));
        // An authorized durable queue receipt must remain readable even while the
        // native Agent is offline or its protocol is being repaired.
        if (!internal && job.command.version === 1 && job.command.method === 'requests.get'
            && typeof job.command.requestID === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(job.command.requestID)
            && Object.keys(job.command).every(key => ['version', 'method', 'requestID'].includes(key))) {
            const task = this.queue.taskByRequest(live.id, job.command.requestID);
            if (task) {
                const supplement = await steering().lookup(job.command.requestID, signal);
                // Optional evidence must not hold a known receipt for an entire poll cycle.
                const evidenceSignal = readBudget(4000, 0.7);
                let review;
                let manualContinuation;
                if (!supplement && manualReview(task) && live.methods.includes('sessions.status')) {
                    try {
                        const proof = await this.queueReview(task, evidenceSignal);
                        review = { ...proof, canCancel: live.methods.includes('sessions.cancel'),
                            canResume: !!proof.turnID && live.methods.includes('sessions.send') };
                    } catch (error) {
                        if (error instanceof QueueLedgerError) throw error;
                        // Keep the original receipt readable during loss of observation authority.
                    }
                } else if (!supplement && continuableTask(task) && live.methods.includes('sessions.status')) {
                    try {
                        const hasCompetingTask = this.queue.hotTasks().some(other => other.id !== task.id
                            && other.sessionID === task.sessionID && !other.legacy
                            && (manualReview(other) || other.order > task.order && (other.dispatched || !terminalTask(other))));
                        if (!hasCompetingTask) {
                            const session = await this.localSession(task.sessionID, evidenceSignal);
                            const path = obj(session.metadata).path;
                            const inProject = projects.some(p => p.directory === path);
                            const owned = inProject ? undefined : this.queue.workspaceForGrant(live.id, task.workspaceID);
                            const authorizedSession = inProject || (owned ? owned.sessionID === task.sessionID && owned.cwd === path
                                && projects.some(p => p.id === owned.projectID && p.directory === owned.root)
                                : !task.workspaceID && this.queue.workspaces(live.id).some(w => w.sessionID === task.sessionID
                                    && w.cwd === path && projects.some(p => p.id === w.projectID && p.directory === w.root)));
                            if (authorizedSession) {
                                manualContinuation = await readManualContinuationAfter(
                                    task.cursor, task.turnID, oldEndStateForTask(task), task.requestID,
                                    (cursor, limit) => {
                                        evidenceSignal.throwIfAborted();
                                        return this.transport.messages(session, cursor, limit, evidenceSignal);
                                    },
                                );
                            }
                        }
                    } catch (error) {
                        if (error instanceof QueueLedgerError) throw error;
                        // Keep the original receipt readable if Relay read fails transiently.
                    }
                }
                await check(true);
                return { version: 1, ok: true, data: supplement ?? {
                    ...this.queue.receipt(task, this.checking()),
                    ...(review && { review }),
                    ...(manualContinuation && { manualContinuation }),
                } };
            }
            const supplement = await steering().lookup(job.command.requestID, signal);
            if (supplement) { await check(true); return { version: 1, ok: true, data: supplement }; }
            const cancellation = this.queue.cancellation(live.id, job.command.requestID);
            if (cancellation?.targeted) {
                const { targeted: _, ...data } = cancellation;
                await check(true);
                return { version: 1, ok: true, data };
            }
            if (job.sendAttempt && live.methods.includes('sessions.send')) {
                const requestID = job.command.requestID;
                await check(true, true);
                if (this.queue.closeSend(live.id, requestID, job.sendAttempt, journal)) {
                    return { version: 1, ok: true, closedSend: job.sendAttempt,
                        data: { requestID, sessionID: job.sendAttempt.sessionID, state: 'pending', safeToRetrySameRequestID: true } };
                }
            }
        }
        const command = { ...job.command };
        const createTiming = command.method === 'tasks.create'
            ? { start: performance.now(), daemonMs: 0, ownerMs: 0 } : undefined;
        const readingTurn = command.method === 'sessions.result';
        const snapshot = method === 'options.list' ? { workspaces: [], boundTurn: false, task: undefined } : this.queue.transaction((s, cold) => {
            const matches = (t: QueueTask) => t.grantID === live.id && t.workerID === live.workerID
                && t.sessionID === command.sessionID && t.turnID === command.turnID && t.dispatched === true;
            let boundTurn = false;
            let task: QueueTask | undefined;
            if (readingTurn) {
                if (target) {
                    boundTurn = true;
                    task = target;
                } else if (typeof command.sessionID === 'string' && command.sessionID && typeof command.turnID === 'string' && command.turnID) {
                    const hotMatches = s.tasks.filter(matches);
                    if (hotMatches.length > 0) {
                        boundTurn = hotMatches.length === 1;
                        if (hotMatches.length === 1 && terminalTask(hotMatches[0])) task = hotMatches[0];
                    } else {
                        const coldMatches = cold!.tasksForSession(command.sessionID).filter(matches);
                        boundTurn = coldMatches.length === 1;
                        if (coldMatches.length === 1 && terminalTask(coldMatches[0])) task = coldMatches[0];
                    }
                }
            }
            return { workspaces: s.workspaces.filter(w => w.grantID === live.id), boundTurn, task };
        }, true);
        let workspaces = snapshot.workspaces;
        if (live.dotReceiptOnly && !internal && readingTurn && !snapshot.boundTurn)
            throw new ApiError('SCOPE_DENIED', 403);
        const pinned = snapshot.task;
        const resultWindow = pinned && typeof pinned.seq === 'number' && Number.isSafeInteger(pinned.seq) && pinned.seq > 0
            && Number.isSafeInteger(pinned.cursor) && pinned.cursor > pinned.seq
            ? { seq: pinned.seq, cursor: pinned.cursor, closeout: !!closeout } : undefined;
        const permittedDirectory = (directory: unknown) => projects.some(p => p.directory === directory) || !live.dotReceiptOnly && workspaces.some(w => w.cwd === directory && projects.some(p => p.id === w.projectID && p.directory === w.root));
        // Bound projected JSON below the worker-result byte budget; cursor advances only over this page.
        if (['sessions.logs', 'sessions.status', 'sessions.result'].includes(String(command.method))) command.limit = Math.min(Number(command.limit ?? 100), 100);
        if (command.method === 'tasks.create') {
            if (job.createAttempt) {
                const { version: _version, ...original } = command;
                if (job.createAttempt.id !== job.id || job.createAttempt.digest !== hash(canonicalBody(original))
                    || job.createAttempt.titleDigest !== (typeof command.title === 'string' ? hash(command.title) : undefined))
                    throw new ApiError('REQUEST_ID_CONFLICT', 409);
            }
            const project = projects.find(p => p.id === command.projectID);
            if (!project || command.machineID !== live.machineID || command.directory !== undefined) throw new ApiError('SCOPE_DENIED', 403);
            delete command.projectID; command.directory = project.directory;
        }
        if (command.after_seq !== undefined) { command.cursor = command.after_seq; delete command.after_seq; }
        if (['sessions.logs', 'sessions.status', 'sessions.result'].includes(String(command.method)) && typeof command.cursor === 'string') {
            if (!/^\d+$/.test(command.cursor)) throw new ApiError('INVALID_CURSOR'); command.cursor = Number(command.cursor);
        }
        if (command.method === 'sessions.result') {
            if (typeof command.char_offset === 'string') {
                if (!/^\d+$/.test(command.char_offset)) throw new ApiError('INVALID_REQUEST');
                command.char_offset = Number(command.char_offset);
            }
            if (typeof command.max_chars === 'string') {
                if (!/^\d+$/.test(command.max_chars)) throw new ApiError('INVALID_REQUEST');
                command.max_chars = Number(command.max_chars);
            }
        }
        const assertSession = (s: { metadata: unknown }) => {
            const m = s.metadata as Record<string, unknown> | null;
            if (!m || m.machineId !== live.machineID || !permittedDirectory(m.path)
                || closeout && m.path !== closeout.workspace.cwd) throw new ApiError('SCOPE_DENIED', 403);
        };
        // IDs sent to relay/daemon are stable across token/key refresh and isolated per grant.
        const remoteID = (id: string) => hash(`${live.clientID}\n${live.id}\n${id}`);
        const messagesBefore = this.transport.messagesBefore?.bind(this.transport);
        let checkedTarget: TransportSession | undefined;
        const wrapped: Transport = {
            machines: async () => { await check(); return (await this.transport.machines()).filter(m => m.id === live.machineID); },
            sessionById: this.transport.sessionById && (async id => {
                await check();
                const session = await this.transport.sessionById!(id, signal);
                if (session?.id !== id) return undefined;
                const m = obj(session.metadata);
                return m.machineId === live.machineID && permittedDirectory(m.path) ? session : undefined;
            }),
            sessions: async (cursor, limit) => {
                await check(); const page = await this.transport.sessions(cursor, limit, signal);
                return { ...page, sessions: page.sessions.filter(s => { const m = s.metadata as any; return m?.machineId === live.machineID && permittedDirectory(m?.path); }) };
            },
            messages: async (s, cursor, limit) => {
                await check();
                assertSession(s);
                // Keep the owned session from this send's status check for its encrypted RPC.
                if (command.method === 'sessions.send' && command.sendRequestID && s.id === command.sessionID) checkedTarget = s;
                return this.transport.messages(s, cursor, limit, signal);
            },
            messagesBefore: messagesBefore && (async (s, before, limit) => {
                await check();
                if (job.deadline < this.now()) throw new ControlError('JOB_UNAVAILABLE');
                assertSession(s);
                return messagesBefore(s, before, limit, signal);
            }),
            send: async (s, id, text) => {
                if (typeof launch !== 'object') throw new ApiError('TASK_NOT_PREPARING', 409);
                await check(true); assertSession(s);
                const w = workspaces.find(w => w.sessionID === s.id);
                if (live.dotBinding && hasDotFileReference(text)) {
                    if (!this.transport.resolveDotFile) throw new ApiError('DOT_FILE_UNAVAILABLE', 503);
                    try {
                        text = await this.transport.resolveDotFile(text, live.dotBinding, this.queue.directory, s.id, signal);
                    } catch (error) {
                        if (error instanceof DotFileInvalidError) throw new ApiError('DOT_FILE_INVALID', 403);
                        throw new ApiError('DOT_FILE_UNAVAILABLE', 503);
                    }
                    await check(true);
                }
                const instruction=w && ['legacy','worktree'].includes(w.execution.mode) ? preserveCheckoutInstruction : '';
                const delivery = w?.admission?.choice === 'deliver' && !w.closeoutHeld
                    ? '\n\n【本单交付】请在专属分支验收并只提交本单文件，核对暂存差异，把候选 SHA 与验收结果写入原卡。由项目 Owner 处理已授权的 PR，或在原仓实际检出的本地主干验收合入后从该主干普通推送。请把主干交付交给此 Owner 流程，禁止从任务 HEAD 或临时克隆直推远端主干。'
                    : w?.execution.mode==='worktree' && !w.execution.candidate
                        ? '\n\n【主干交付】如果本单获授权提交并推送主干，须先在原仓实际检出的本地主干安全合入，再从该主干普通推送并回读。禁止从任务 HEAD 或临时克隆直推远端主干。主检出受阻时保留候选并报告。按原授权处理仅提交、仅推任务分支或 PR。若本单仅部署已提交或封存制品、不向主干合入新代码，请直接使用指定封存制品或独立发布检出，无需操作或合入原仓本地主干。'
                        : '';
                const localID = remoteID(id);
                const identity = executionIdentity(this.registration.name || this.registration.machineID, w?.cwd ?? String(obj(s.metadata).path));
                const rawBody = text + (w ? candidateInstruction(w) : '') + instruction + delivery + (w?.permanentReclaim ? workspaceReportInstruction : '');
                const body = appendTaskCloseoutInstruction(rawBody, {
                    skip: Boolean(w?.permanentReclaim || w?.execution.candidate || (w && !['legacy', 'worktree'].includes(w.execution.mode))),
                });
                const send = () => launch.dispatch(() => traceJob(hash(id).slice(0, 16), undefined, () =>
                    this.transport.send(s, localID, body + identity, undefined, this.queue.turnSpeed(live.id, id, w)), 'send'));
                return w ? withWorkspaceAccess(this.queue,w.id,send) : send();
            },
            rpc: async (m, input) => {
                await check(['create','withdraw-create','cancel'].includes(String(input.operation))); if (m.id !== live.machineID || (input.directory !== undefined && !permittedDirectory(input.directory))) throw new ApiError('SCOPE_DENIED', 403);
                const workspace = ['create','withdraw-create'].includes(String(input.operation)) ? workspaces.find(w => w.id === hash(`${live.id}\n${input.requestID}`) && w.cwd === input.directory) : undefined;
                const lookup = input.operation === 'request' && input.directory !== undefined
                    ? workspaces.find(w => w.id === hash(`${live.id}\n${input.requestID}`)) : undefined;
                if (lookup && (lookup.cwd !== input.directory || !projects.some(p => p.id === lookup.projectID && p.directory === lookup.root)
                    || job.createAttempt && !isDeepStrictEqual(job.createAttempt, input.createAttempt))) throw new ApiError('SCOPE_DENIED', 403);
                const call = async () => {
                    if (workspace && input.operation === 'create') pinTaskSleepDirectory(this.queue, workspace);
                    const start = createTiming && input.operation === 'create' ? performance.now() : undefined;
                    const response = await this.transport.rpc(m, { ...input, ...(lookup && {workspaceID: lookup.id}),
                        ...(target && (input.operation === 'cancel' || input.operation === 'status' && target.state === 'canceling')
                            ? stopTarget(target) : {}),
                        ...(workspace ? { taskEnvironment: { TMPDIR: workspace.temporaryDirectory, TMP: workspace.temporaryDirectory, TEMP: workspace.temporaryDirectory, HAPPY_TASK_ID: workspace.id, HAPPY_TASK_PORT: String(workspace.port),
                    ...(restrictedExecution(workspace.execution.mode) ? { HAPPY_TASK_RESTRICTION: workspace.execution.mode } : {}),
                    ...(isSleepWorkspace(workspace) ? { HAPPY_CODEX_TASK_SLEEP: '1' } : {}),
                    ...(taskTitle ? { HAPPY_TASK_TITLE: taskTitle, HAPPY_TASK_ROOT: workspace.root } : {}) } } : {}), ...(typeof input.requestID === 'string' ? { requestID: remoteID(input.requestID) } : {}) },
                    live.options || live.codebuddyLaunch ? { codebuddyLaunch: live.codebuddyLaunch, options: live.options } : undefined);
                    if (createTiming && start !== undefined) createTiming.daemonMs += performance.now() - start;
                    if ((lookup || workspace) && (response.requestID !== undefined && response.requestID !== remoteID(String(input.requestID))
                        || response.sessionID !== undefined && (lookup ?? workspace)?.sessionID && response.sessionID !== (lookup ?? workspace)?.sessionID))
                        throw new ApiError('REQUEST_ID_CONFLICT', 409);
                    // Pre-upgrade proof: the journal and authenticated workspace both
                    // consumed the confirmation, and the daemon still owns that exact key.
                    if (lookup?.sessionID && !lookup.retirement && lookup.sessionID === input.sessionID && lookup.resolvedOptions
                        && (response.errorCode === 'NOT_FOUND' || response.state === 'unknown' && !response.sessionID)) {
                        const saved = journal.get(String(input.requestID));
                        const local = this.transport.localSessions?.().find(s => s.id === lookup.sessionID);
                        const metadata = obj(local?.metadata);
                        if (saved?.state === 'confirmed' && saved.method === 'tasks.create' && saved.sessionID === lookup.sessionID
                            && isDeepStrictEqual(saved.createAttempt, input.createAttempt) && metadata.machineId === live.machineID
                            && metadata.path === lookup.cwd && (!metadata.happyTask || obj(metadata.happyTask).taskId === lookup.id)
                            && (!response.createAttempt || isDeepStrictEqual(response.createAttempt, input.createAttempt)))
                            return { version: 1, operation: 'create', state: 'confirmed', sessionID: lookup.sessionID,
                                options: lookup.resolvedOptions, createAttempt: saved.createAttempt };
                    }
                    return response;
                };
                const used = workspace ?? (typeof input.sessionID==='string'?workspaces.find(w => w.sessionID === input.sessionID):undefined);
                return used && (input.operation === 'create' || input.operation === 'cancel')
                    ? withWorkspaceAccess(this.queue,used.id,call,input.operation === 'create') : call();
            },
        };
        // Map reconciliation localIds back into the core's stable logical requestID space.
        const reconcile = wrapped.messages;
        if (command.method === 'requests.get' && typeof command.requestID === 'string') {
            const logicalID = command.requestID;
            wrapped.messages = async (...args) => {
                const page = await reconcile(...args);
                return { ...page, messages: page.messages.map(m => m.localId === `automation:${remoteID(logicalID)}` ? { ...m, localId: `automation:${logicalID}` } : m) };
            };
        }
        const policy: Policy = { version: 1, serverUrl: 'https://worker.invalid', methods: live.methods,
            machines: [{ id: live.machineID, directories: [...projects.map(p => p.directory), ...workspaces.filter(w => projects.some(p => p.id === w.projectID && p.directory === w.root)).map(w => w.cwd)] }], sessionIDs: live.sessionIDs };
        const machine = (await wrapped.machines()).find(m => m.id === live.machineID);
        if (!machine) throw new ApiError('MACHINE_UNAVAILABLE', 503);
        const capabilities = await wrapped.rpc(machine, { version: 1, operation: 'capabilities' });
        if (capabilities.version !== 1 || !Array.isArray(capabilities.operations)
            || !['create', 'request', 'status', 'cancel'].every(op => (capabilities.operations as unknown[]).includes(op))) throw new ApiError('UNSUPPORTED_VERSION', 426);
        // Launch-option catalog is served by the daemon that actually spawns;
        // a daemon without it cannot honour overrides or discovery.
        const freshPolicy = async () => {
            const policy = await this.transport.dispatchModels?.(true);
            if (this.transport.dispatchModels && !policy) throw new ApiError('OPTION_DENIED', 403);
            return policy;
        };
        const catalog = async (frozenAgent?: string): Promise<OptionCatalog> => {
            if (!(capabilities.operations as unknown[]).includes('options')) throw new ApiError('UNSUPPORTED_VERSION', 426);
            const start = performance.now();
            const reply = await wrapped.rpc(machine, { version: 1, operation: 'options',
                ...(frozenAgent && { frozenAgent }), includeDiscoveryStatus: true, includeCodeBuddyDetails: true, includeModelEfforts: true, includeTurnSpeed: true })
                .finally(() => recordJobWait('catalogMs', start));
            const parsed = optionCatalogSchema.safeParse(reply);
            if (!parsed.success) throw new ApiError('UNSUPPORTED_VERSION', 426);
            return parsed.data;
        };
        if (command.method === 'options.list') {
            if (command.machineID !== live.machineID) throw new ApiError('SCOPE_DENIED', 403);
            const reply = await catalog();
            const dispatchPolicy = await freshPolicy();
            // Only the options this grant may select leave the machine, further
            // narrowed by the owner's account policy. Both copies of the
            // CodeBuddy model/effort evidence are filtered so hidden choices do
            // not keep costing tokens in the MCP reply.
            await check(true);
            return { version: 1, ok: true, data: dispatchOptionCatalog(reply, launchPolicy, live.options, dispatchPolicy) };
        }
        if (command.method === 'tasks.create') {
            const retiredCode = retiredExecutionError(command.execution);
            if (retiredCode && !workspaces.some(w => w.id === hash(live.id+'\n'+String(command.requestID))))
                throw new ApiError(retiredCode, 409);
            const requested = taskOptionsSchema.parse(command.options ?? {});
            const anyOverride = Object.values(requested).some(v => v !== undefined);
            if (anyOverride || this.registration.launchOptions || live.options) {
                const reply = await catalog();
                const dispatchPolicy = await freshPolicy();
                try { resolveTaskOptions(requested, launchPolicy, live.options, reply.defaultAgent, reply.agents, dispatchPolicy); }
                catch (error) {
                    if (!(error instanceof OptionsDenied)) throw error;
                    const absent = reply.unavailable?.find(row => row.agent === (requested.agent ?? reply.defaultAgent));
                    return { version: 1, ok: false, error: { code: error.code, retryable: false,
                        reason: absent?.reason === 'not_installed' ? 'AGENT_NOT_INSTALLED' : error.reason } };
                }
            }
        }
        let workspace, taskTitle: string | undefined;
        if (command.method === 'tasks.create') {
            if (typeof command.requestID !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(command.requestID)) throw new ApiError('INVALID_REQUEST');
            const execution = command.execution as { mode?: string } | undefined;
            const options = taskOptionsSchema.parse(command.options ?? {});
            if ((execution?.mode === 'read-only' || restrictedExecution(execution?.mode)) && options.permissionMode !== 'read-only')
                throw new ApiError('OPTION_DENIED', 403);
            if (restrictedExecution(execution?.mode)) {
                if (options.agent !== 'codex') throw new ApiError('OPTION_DENIED',403);
                if (!(capabilities.operations as unknown[]).includes('restricted-task-v1')) throw new ApiError('UNSUPPORTED_VERSION',426);
            }
            const project = projects.find(p => p.directory === command.directory)!;
            taskTitle = taskTitleSchema.optional().parse(command.title);
            const original = workspaces.find(w=>w.id===hash(live.id+'\n'+String(command.requestID)));
            const selected = command.execution as Workspace['execution']|undefined;
            if (selected?.closeout==='deliver' && options.permissionMode==='read-only') throw new ApiError('WORKSPACE_DELIVERY_PERMISSION_DENIED',403);
            const disposition = selected?.mode==='worktree' && !selected.closeout && !selected.retireAfterIntegration
                && original?.execution.closeout==='keep' ? {...selected,closeout:'keep' as const} : selected;
            workspace = await prepareWorkspace(this.queue, { requestID: String(command.requestID), grantID: live.id, projectID: project.id,
                root: project.directory, ...(taskTitle ? { title: taskTitle } : {}), execution: disposition, options: command.options }, async()=>{await check(true);}, this.admitWorkspace ? async choice => {
                    await check(true);
                    const start = performance.now();
                    const receipt = await this.admitWorkspace!({machineID:live.machineID,projectID:project.id,grantID:live.id,
                        createRequestID:String(command.requestID),choice});
                    if (createTiming) createTiming.ownerMs += performance.now() - start;
                    if (receipt.ownerID !== live.userID) throw new ApiError('WORKSPACE_SCOPE_DENIED',403);
                    return receipt;
                } : undefined);
            await check(); verifyWorkspace(workspace);
            command.directory = workspace.cwd; delete command.execution; delete command.title;
            // Only this create can have changed its binding since the snapshot.
            workspaces = [workspace];
            if (!policy.machines[0].directories.includes(workspace.cwd)) policy.machines[0].directories.push(workspace.cwd);
        }
        const verifyAgyLaunch = async (w: Workspace) => {
            const available = await catalog();
            const dispatchPolicy = await this.transport.dispatchModels?.(true);
            verifyAgyWorkspaceOptions(w, available, launchPolicy, live.options, dispatchPolicy, Boolean(this.transport.dispatchModels));
        };
        for (const w of workspaces.filter(w => typeof command.sessionID === 'string' && w.sessionID === command.sessionID)) {
            if (historyOnly) continue;
            if (!internal && command.method === 'sessions.send' && !command.sendRequestID
                && !this.queue.taskByRequest(live.id, String(command.requestID))) {
                const retiredMode = retiredExecutionModeError(w.execution.mode);
                if (retiredMode) throw new ApiError(retiredMode, 409);
            }
            if (!w.execution.candidate) verifyWorkspace(w);
            else if (command.method === 'sessions.send') {
                if (w.testCleanup) throw new ApiError('TEST_CHECKOUT_SETTLED', 409);
                if (internal && w.execution.candidate.kind !== 'checkout') verifyWorkspace(w);
            }
            if (command.method === 'sessions.send' || launch === 'check') verifyTaskSleepDirectory(this.queue, w);
            if ((internal || command.sendRequestID !== undefined) && (command.method === 'sessions.send' || launch === 'check')) {
                if (w.options?.agent === 'agy' || obj(w.resolvedOptions).agent === 'agy') {
                    await verifyAgyLaunch(w);
                    continue;
                }
                if (!w.resolvedOptions) continue;
                // Only a policy-bound continuation pins the agent below. Legacy
                // defaults and new launches still need the entire catalog.
                const frozen = w.resolvedOptions as ResolvedTaskOptions;
                const available = await catalog(launchPolicy ? frozen.agent : undefined);
                try {
                    const requested = taskOptionsSchema.parse(w.options ?? {});
                    // Existing sessions keep their model/effort. Revalidate the actual permission, even
                    // when it came from a machine default that has since been revoked.
                    const current = await freshPolicy();
                    const permissions = current && { ...current, agents: current.agents.map(row => ({
                        ...row, hiddenModels: [], hiddenEfforts: {}, defaultModel: undefined, defaultEffort: undefined,
                    })) };
                    const resolved = resolveTaskOptions({ ...requested,
                        ...(launchPolicy ? { agent: taskOptionsSchema.shape.agent.parse(frozen.agent), permissionMode: frozen.permissionMode } : {}),
                    }, launchPolicy, live.options, available.defaultAgent, available.agents, permissions);
                    const launched = w.resolvedOptions as Partial<ResolvedTaskOptions>;
                    // Ambient options are settled at create, including the owner's
                    // dispatch policy. Continue with exactly the frozen launch rather
                    // than resolving a newer ambient default (which hiding a model or
                    // effort may have moved); explicit requests are still checked.
                    if (requested.agent === undefined && typeof launched.agent === 'string') resolved.agent = launched.agent;
                    if (requested.model === undefined && typeof launched.model === 'string') resolved.model = launched.model;
                    if (requested.permissionMode === undefined && typeof launched.permissionMode === 'string') resolved.permissionMode = launched.permissionMode;
                    if (requested.effort === undefined && typeof launched.effort === 'string') resolved.effort = launched.effort;
                    if (canonicalBody(resolved) !== canonicalBody(launched)) throw new OptionsDenied();
                } catch { throw new ApiError('OPTION_DENIED', 403); }
            }
        }
        const attempt = capabilities.operations.includes('withdraw-create') ? job.createAttempt : undefined;
        const core = new AutomationControl(wrapped, policy, journal, command.method === 'tasks.create' ? attempt : undefined, resultWindow,
            !internal && command.method === 'sessions.status' && live.methods.includes('sessions.send')
                ? (sessionID, turnID) => this.queue.hotTasks().some(t => t.grantID === live.id && t.workerID === live.workerID
                    && t.authorization === leaseFingerprint(live) && t.sessionID === sessionID && t.turnID === turnID
                    && t.state === 'running' && t.dispatched && !t.legacy && !t.endedAt)
                : undefined);
        const reply = (data: unknown) => ({ version: 1, ok: true, data });
        const readCore = async (input: unknown) => { const result=await core.handle(input, false, false); await check(true); return result; };
        if (internal && launch === 'observe') {
            let observed;
            try {
                observed = await core.observeSession(String(command.sessionID), observeContext!.selectCursor, observeContext!.onPage);
            } catch (error) {
                if (error instanceof ApiError) throw error;
                const code = error instanceof ControlError && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'OBSERVATION_UNAVAILABLE';
                throw new ApiError(code, 503);
            }
            await check(true);
            return reply(observed);
        }
        const canResolveResumeOptions = capabilities.operations.includes('options');
        const resumeSession = async (paused?: QueueTask): Promise<any> => {
            const sessionID = String(command.sessionID);
            const allowed = await readCore({ version: 1, method: 'sessions.status', sessionID, cursor: 0, limit: 1 }) as { ok: boolean; data?: { process: string } };
            if (!allowed.ok) return allowed;
            if (allowed.data?.process === 'running') return reply({ sessionID });
            const session = await this.localSession(sessionID);
            assertSession(session);
            const dispatchState = this.dispatchSessionState(session, allowed.data?.process ?? 'unknown');
            if (dispatchState.manualSleeping) return reply({});
            if (dispatchState.process !== 'stopped') return reply({});
            const cold = paused && continuableTask(paused) && paused.sleepLease?.phase !== 'parked'
                && obj(session.metadata).lifecycleState !== 'sleeping';
            if (paused && (!this.transport.resumeSession || !cold && (obj(session.metadata).lifecycleState !== 'sleeping'
                || !this.transport.taskSleepState?.(sessionID,session.metadata)))) return reply({});
            const directory = (session.metadata as { path: string }).path;
            const w = workspaces.find(w => w.sessionID === sessionID);
            if (w && !sameHostPath(w.cwd, directory)) throw new ApiError('WORKTREE_BINDING_CHANGED', 403);
            const preparingTask = () => {
                const task = this.queue.taskById(paused?.id ?? job.id);
                if (paused) {
                    if (!task || !continuableTask(task) || task.state !== paused.state || task.reason !== paused.reason
                        || task.turnID !== paused.turnID || task.cursor !== paused.cursor
                        || task.authorization !== paused.authorization || task.workspaceID !== w?.id || task.sessionID !== sessionID)
                        throw new ApiError('STEER_TARGET_CHANGED', 409);
                    return task;
                }
                if (task?.state !== 'preparing' || task.dispatched || task.sessionID !== sessionID || task.workspaceID !== w?.id)
                    throw new ApiError('TASK_NOT_PREPARING', 409);
                return task;
            };
            const preparing = preparingTask();
            if (cold && (!w?.resolvedOptions || !isSleepWorkspace(w) || !this.haveLegacyInventory
                || !this.queue.canResumeStopped(preparing, this.checking()))) return reply({});
            let options = w?.resolvedOptions as ResolvedTaskOptions | undefined;
            if (!options && canResolveResumeOptions) {
                const available = await catalog();
                const agent = (session.metadata as { flavor?: string }).flavor ?? available.defaultAgent;
                try {
                    options = resolveTaskOptions(taskOptionsSchema.parse(w?.options ?? {}), launchPolicy, live.options, agent, available.agents, await freshPolicy());
                } catch (error) {
                    if (error instanceof OptionsDenied) throw new ApiError('OPTION_DENIED', 403);
                    throw error;
                }
            }
            const resume = () => this.transport.resumeSession!(session, {
                directory, options, afterSeq: paused ? session.seq : preparing.cursor,
                beforeLaunch: async (parked, codeBuddySelection) => {
                    if (w && options?.agent === 'agy') {
                        await verifyAgyLaunch(w);
                    } else if (w && options && (parked || cold || codeBuddySelection)) {
                        const available = await catalog();
                        verifyResumedNonAgyWorkspaceOptions(w, options, available, launchPolicy, live.options, codeBuddySelection, await freshPolicy());
                    }
                    if (w && (parked || cold) && (!verifyTaskSleepDirectory(this.queue, w) || !await verifyTaskInspection(this.queue, w)))
                        throw new ApiError('WORKTREE_BINDING_CHANGED', 403);
                    await check(true);
                    const current = preparingTask();
                    if (cold && !this.queue.canResumeStopped(current, this.checking()))
                        throw new ApiError('TASK_RESOURCES_UNAVAILABLE', 409);
                    if (paused && current.sleepLease?.phase === 'parked'
                        && (!this.haveLegacyInventory || !this.queue.reacquireSleepLease(current, this.checking())))
                        throw new ApiError('TASK_RESOURCES_UNAVAILABLE', 409);
                    if (w) {
                        verifyWorkspace(w);
                        verifyTaskSleepDirectory(this.queue, w);
                    }
                },
                workspace: w && { id: w.id, temporaryDirectory: w.temporaryDirectory, port: w.port,
                    restriction: restrictedExecution(w.execution.mode) ? w.execution.mode : undefined,
                    ...((!restrictedExecution(w.execution.mode)
                        || (options?.agent === 'codex' && options.permissionMode === 'read-only' && (w.execution.mode !== 'inspect' || !!pinnedTaskInspection(this.queue, w))))
                        && isSleepWorkspace(w) && verifyTaskSleepDirectory(this.queue, w) ? { idleSleep: true } : {}),
                },
                grantID: live.id,
            });
            const resumed = w ? await withWorkspaceAccess(this.queue, w.id, resume, true) : await resume();
            await check(true);
            return reply({ sessionID: resumed });
        };
        if (launch === 'resume') return resumeSession();
        if (!internal && command.method === 'requests.get') {
            const preparing=workspaces.find(w=>w.id===hash(`${live.id}\n${command.requestID}`));
            const entry = journal.get(String(command.requestID));
            const authorized = preparing && projects.some(p => p.id === preparing.projectID && p.directory === preparing.root);
            if (preparing && (!authorized || entry && (entry.directory !== preparing.cwd || entry.machineID !== live.machineID
                || attempt && !isDeepStrictEqual(attempt, entry.createAttempt)))) throw new ApiError('SCOPE_DENIED', 403);
            // Only the endpoint can exclude a delayed create, even when its normal receipt is absent.
            let interrupted = false;
            if (preparing && !entry) {
                interrupted = !!preparing.preparationError;
                try { if (preparing.preparationPID) process.kill(preparing.preparationPID, 0); }
                catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') interrupted = true; }
            }
            if (attempt && live.methods.includes('tasks.create') && preparing && !preparing.sessionID && !entry?.sessionID && !entry?.launchObserved
                && (interrupted || entry?.method === 'tasks.create' && ['unknown','unavailable'].includes(entry.state) && entry.createAttempt && canonicalBody(entry.createAttempt) === canonicalBody(attempt))) {
                const id = String(command.requestID);
                await check(true, true);
                const fence = await wrapped.rpc(machine, {version: 1, operation: 'withdraw-create', requestID: id, createAttempt: attempt,
                    directory: preparing.cwd, options: preparing.options, ...(attempt.titleDigest ? {withdrawRoot:preparing.root} : {})});
                if (fence.state === 'withdrawn' && fence.requestID === remoteID(id) && canonicalBody(fence.createAttempt) === canonicalBody(attempt)) {
                    await check(true);
                    return { ...reply({requestID: id, state: 'pending', safeToRetrySameRequestID: true, queueReason: 'execution_not_reached', preparationBlocker:preparing.preparationError}), closedCreate: attempt };
                }
            }
            if (preparing && !entry) {
                await check(true);
                return reply({requestID:command.requestID,taskID:command.requestID,state:'pending',
                    queueReason:preparing.preparationError ?? (interrupted?'preparation_interrupted':'preparing_worktree'),safeToRetrySameRequestID:false});
            }
            const task = this.queue.taskByRequest(live.id, String(command.requestID));
            if (task) { await check(true); return reply(this.queue.receipt(task, this.checking())); }
            const cancellation = this.queue.cancellation(live.id, String(command.requestID));
            if (cancellation) { await check(true); if (!cancellation.targeted && journal.get(String(command.requestID))) return readCore(command); const { targeted: _targeted, ...data } = cancellation; return reply(data); }
        }
        if (!internal && command.method === 'sessions.send') {
            const { version, method: _method, sessionID, ...payload } = command;
            const parsed = sendSchema.safeParse(payload);
            if (version !== 1 || !parsed.success || typeof sessionID !== 'string') throw new ApiError('INVALID_REQUEST');
            if (typeof command.text !== 'string' || !command.text.trim() || command.text.length > 100000
                || typeof command.requestID !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(command.requestID)) throw new ApiError('INVALID_REQUEST');
            // Exercise the same owned-session gate before accepting a durable write.
            const allowed: any = await core.handle({ version: 1, method: 'sessions.status', sessionID: command.sessionID, cursor: 0, limit: 1 }, false, false);
            if (!allowed.ok) return allowed;
            await check(true);
            const previous = journal.get(command.requestID);
            const accepted = this.queue.taskByRequest(live.id, command.requestID);
            if (parsed.data.sendRequestID) {
                const w = workspaces.find(w => w.sessionID === sessionID);
                const retiredMode = retiredExecutionModeError(w?.execution.mode);
                if (w?.execution.mode === 'text' && retiredMode) throw new ApiError(retiredMode, 409);
                if (previous || accepted || this.queue.cancellation(live.id, command.requestID)) {
                    // A repeated handoff can arrive after a queued supplement has already dispatched.
                    if (!accepted || !await steering().lookup(command.requestID)) throw new ApiError('REQUEST_ID_CONFLICT', 409);
                }
                const original = this.queue.taskByRequest(live.id, parsed.data.sendRequestID);
                // Control v1 has a strict schema. Reserve a non-turn target for queue review.
                // Older workers reject it because an unsent item has no interrupted turn.
                // This precondition never enters the turn journal, prompt or original receipt.
                if (parsed.data.delivery === 'continue' && parsed.data.turnID?.startsWith('queue_review_')) {
                    if (!original || original.sessionID !== sessionID || !manualReview(original)
                        || original.workerID !== live.workerID || original.workspaceID !== w?.id || w?.retirement)
                        throw new ApiError('TASK_REVIEW_CHANGED', 409);
                    const proof = await this.queueReview(original);
                    if (!proof.seq || parsed.data.turnID !== 'queue_review_' + proof.token
                        || parsed.data.requestID !== 'resume_' + proof.token || parsed.data.text !== '继续执行')
                        throw new ApiError('TASK_REVIEW_CHANGED', 409);
                    await check(true);
                    if (job.deadline < this.now()) throw new ApiError('JOB_UNAVAILABLE', 403);
                    this.queue.resumeReviewed(original, proof.seq);
                    return reply({ requestID: parsed.data.requestID, sendRequestID: original.requestID, sessionID,
                        targetTurnID: parsed.data.turnID, deliveryState: 'pending', state: 'unknown', queueReason: 'manual_review_resumed' });
                }
                // A second observation can exhaust the dispatch deadline behind the first.
                // Only skip it for an already bound AGY handoff. TurnSteering still checks
                // the live grant and queue before send, and the CLI checks its active turn.
                const meta = obj(checkedTarget?.metadata);
                const handoff = (parsed.data.delivery ?? 'immediate') === 'immediate' && !!parsed.data.turnID
                    && original?.turnID === parsed.data.turnID && original.state === 'running' && original.dispatched && !!original.seq && !!original.messageID
                    && checkedTarget?.active && allowed.data?.process === 'running' && meta.flavor === 'agy'
                    && meta.agyEngine === 'acp' && meta.dotSteerVersion === 1 && !!this.transport.steer;
                if (!handoff && original?.state === 'running' && original.sessionID === sessionID
                    && original.authorization === leaseFingerprint(live) && !original.legacy)
                    await this.scheduler.refreshForSupplement(original);
                const data = await steering(handoff ? checkedTarget : undefined).send(sessionID, parsed.data, w, async task => {
                    if (allowed.data?.process === 'running') return true;
                    return (await resumeSession(task)).data?.sessionID === sessionID;
                });
                await check(true);
                return reply(data);
            }
            if (previous && !accepted) {
                const fingerprint = hash(JSON.stringify({ method: 'sessions.send', sessionID: command.sessionID, text: command.text }));
                if (previous.method !== 'sessions.send' || previous.fingerprint !== fingerprint) throw new ApiError('REQUEST_ID_CONFLICT', 409);
                return readCore({ version: 1, method: 'requests.get', requestID: command.requestID });
            }
            const w = workspaces.find(w => w.sessionID === command.sessionID);
            const retiredMode = retiredExecutionModeError(w?.execution.mode);
            if (!accepted && retiredMode) throw new ApiError(retiredMode, 409);
            // A new turn on an authorized pre-queue session is ordinary project work.
            // Importing its already-live old turn still retains global exclusion in tick().
            const session = !w && !accepted ? await this.localSession(String(command.sessionID)) : undefined;
            // A daemon response can have reached the journal before its create
            // evidence was verified. It cannot authorize a new AGY session alone.
            if (session && obj(session.metadata).flavor === 'agy' && !live.sessionIDs.includes(session.id))
                throw new ApiError('OPTION_DENIED', 403);
            const project = session ? projects.find(p=>p.directory===(session.metadata as any)?.path) : undefined;
            const binding = w ?? (project ? {repository:canonicalRepository(project.directory),root:project.directory,cwd:project.directory,execution:{mode:'legacy' as const,resources:[]}} : undefined);
            if (job.sendAttempt && job.sendAttempt.id !== job.id) throw new ApiError('REQUEST_ID_CONFLICT', 409);
            const authorization = leaseFingerprint(live);
            if (live.dotBinding && live.dotAccessRevision) this.queue.rememberDotRevision(authorization, live.dotAccessRevision);
            if (!accepted && parsed.data.speed) {
                const meta = obj((session ?? await this.localSession(sessionID)).metadata);
                const model = meta.currentModelCode ?? obj(w?.resolvedOptions).model;
                if (meta.flavor !== 'codex' || obj(meta.codexCapabilities).turnSpeed !== true || typeof model !== 'string'
                    || !await validateContinuationModel('codex', model, parsed.data.speed)) throw new ApiError('SPEED_UNSUPPORTED', 403);
            }
            const task = this.queue.enqueue({ requestID: command.requestID, grantID: live.id, workerID: this.registration.id, sessionID: String(command.sessionID),
                workspaceID: w?.id, authorization, text: command.text, resources: accepted?.resources ?? workspaceResources(binding, String(command.sessionID), !!w) }, job.sendAttempt, undefined, parsed.data.speed);
            await check(true); return reply(this.queue.receipt(task, this.checking()));
        }
        let sessionCancelTarget: { sessionID: string; requestID: string } | undefined;
        if (!internal && command.method === 'sessions.cancel') {
            if (Object.keys(command).some(k => !['version','method','sessionID','requestID','sendRequestID','queuedOnly'].includes(k))) throw new ApiError('INVALID_REQUEST');
            const cancel = cancelSchema.parse({ requestID: command.requestID, sendRequestID: command.sendRequestID, queuedOnly: command.queuedOnly });
            const previousCancel=journal.get(String(command.requestID));
            if (previousCancel && !this.queue.cancellation(live.id,String(command.requestID))) {
                const fingerprint=hash(JSON.stringify({method:'sessions.cancel',sessionID:command.sessionID}));
                if(previousCancel.method!=='sessions.cancel'||previousCancel.fingerprint!==fingerprint||command.sendRequestID!==undefined) throw new ApiError('REQUEST_ID_CONFLICT',409);
                return readCore({version:1,method:'requests.get',requestID:command.requestID});
            }
            const { sendRequestID, queuedOnly } = cancel;
            delete command.sendRequestID;
            delete command.queuedOnly;
            await check(true);
            const reviewRequest = queuedOnly && /^(ack|remove)_[a-f0-9]{64}$/.test(cancel.requestID);
            const reviewed = queuedOnly && sendRequestID ? this.queue.taskByRequest(live.id, sendRequestID) : undefined;
            const acknowledge = !!reviewRequest && cancel.requestID.startsWith('ack_');
            if (reviewRequest && !this.queue.cancellation(live.id, cancel.requestID)) {
                if (!reviewed || reviewed.sessionID !== command.sessionID || !manualReview(reviewed)) throw new ApiError('TASK_REVIEW_CHANGED', 409);
                const proof = await this.queueReview(reviewed);
                if (cancel.requestID !== (acknowledge ? 'ack_' : 'remove_') + proof.token
                    || acknowledge && (proof.state !== 'completed' || reviewed.reason !== 'manual_turn_completed_review_required'))
                    throw new ApiError('TASK_REVIEW_CHANGED', 409);
                await check(true);
                if (job.deadline < this.now()) throw new ApiError('JOB_UNAVAILABLE', 403);
            } else if (reviewed && manualReview(reviewed)) {
                await this.currentGrant(reviewed);
                await check(true);
            }
            const tasks = reviewRequest
                ? this.queue.cancel(live.id, String(command.sessionID), cancel.requestID, sendRequestID, true, reviewed ?? undefined, acknowledge)
                : await this.scheduler.cancel(live.id, String(command.sessionID), cancel.requestID, sendRequestID, queuedOnly);
            if (tasks.length && sendRequestID) {
                const { targeted: _targeted, ...receipt } = this.queue.cancellation(live.id, cancel.requestID)!;
                return reply(receipt);
            }
            if (sendRequestID) throw new ApiError('NOT_FOUND', 404);
            if (!tasks.length && typeof command.sessionID === 'string') {
                sessionCancelTarget = { sessionID: command.sessionID, requestID: cancel.requestID };
            }
        }
        const result = await core.handle(command, internal);
        await check(true);
        if (sessionCancelTarget && (result as { ok?: boolean } | undefined)?.ok !== false) {
            this.queue.markWorkspaceSessionCancelled(live.id, sessionCancelTarget.sessionID, sessionCancelTarget.requestID);
        }
        workspace ??= command.method === 'requests.get' ? workspaces.find(w=>w.id===hash(`${live.id}\n${command.requestID}`)) : undefined;
        if (workspace && (result as any)?.data?.sessionID) {
            const createData = (result as any).data;
            let canonicalAgyRequestedModel: string | undefined;
            if ((workspace.options?.agent === 'agy' || obj(workspace.resolvedOptions).agent === 'agy' || createData.options?.agent === 'agy')
                && typeof workspace.options?.model === 'string' && typeof createData.options?.model === 'string'
                && workspace.options.model !== createData.options.model) {
                const available = await catalog();
                const entry = available.agents.find(row => row.agent === 'agy');
                const matched = entry ? canonicalizeCatalogModel(entry, workspace.options.model) : undefined;
                if (matched?.status === 'matched') canonicalAgyRequestedModel = matched.model;
            }
            workspace=this.queue.transaction((s, cold) => {
                const hot = s.workspaces.find(w => w.id === workspace!.id);
                const w = hot ?? cold!.workspace(workspace!.id)!;
                const isCold = !hot;
                const beforeW = isCold ? JSON.stringify(w) : '';
                if (!w.retirement) {
                    const data = createData;
                    if (data.state !== 'confirmed' || data.requestID !== command.requestID || data.taskID !== command.requestID
                        || data.machineID !== live.machineID || w.grantID !== live.id || w.sessionID && w.sessionID !== data.sessionID)
                        throw new ApiError('REQUEST_ID_CONFLICT', 409);
                    if (w.options?.agent === 'agy' || obj(w.resolvedOptions).agent === 'agy' || data.options?.agent === 'agy') {
                        // Bind a confirmed create receipt only. A late lookup must never
                        // replace the session or change the launch of an existing workspace.
                        const confirmed = confirmedAgyOptionsSchema.safeParse(data.options);
                        const creation = journal.get(String(command.requestID));
                        if (!confirmed.success || data.state !== 'confirmed' || data.taskID !== command.requestID
                            || data.machineID !== live.machineID || creation?.method !== 'tasks.create'
                            || creation.state !== 'confirmed' || creation.sessionID !== data.sessionID || creation.directory !== w.cwd
                            || canonicalBody(creation.options ?? {}) !== canonicalBody(w.options ?? {})
                            || Object.entries(w.options ?? {}).some(([key, value]) => value !== data.options[key]
                                && !(key === 'model' && canonicalAgyRequestedModel !== undefined && canonicalAgyRequestedModel === data.options[key]))
                            || (w.sessionID && w.sessionID !== data.sessionID)
                            || (w.resolvedOptions && canonicalBody(w.resolvedOptions) !== canonicalBody(data.options)))
                            throw new ApiError('OPTION_DENIED', 403);
                    } else if (w.options?.speed !== data.options?.speed) {
                        throw new ApiError('OPTION_DENIED', 403);
                    } else if (w.resolvedOptions && data.options && canonicalBody(w.resolvedOptions) !== canonicalBody(data.options)) {
                        throw new ApiError('REQUEST_ID_CONFLICT', 409);
                    }
                    w.sessionID = data.sessionID;
                    if (data.options) w.resolvedOptions = data.options;
                }
                if (isCold && JSON.stringify(w) !== beforeW) cold!.saveWorkspace(w);
                return w;
            });
            if (!workspace.retirement && (result as any).data.process === 'running') {
                // A corroboration cache failure cannot replace a confirmed create receipt.
                try { this.schedulingProof(await this.localSession((result as any).data.sessionID), 'running'); } catch { /* Missing proof keeps later recovery conservative. */ }
            }
            let reclaimPolicy: Awaited<ReturnType<ReclaimPolicyLookup>> | undefined;
            if ((command.method === 'tasks.create' || command.method === 'requests.get')
                && (workspace.permanentReclaim || workspace.execution.closeout === 'keep') && !workspace.retirement) {
                const scope = { machineID: this.registration.machineID, projectID: workspace.projectID, grantID: live.id };
                // An unavailable Owner cannot invalidate a confirmed create or authorize a cleanup.
                const start = performance.now();
                try { reclaimPolicy = await this.lookupReclaimPolicy?.(scope) ?? 'unknown'; }
                catch { reclaimPolicy = 'unknown'; }
                if (createTiming) createTiming.ownerMs += performance.now() - start;
            }
            let reclaim;
            let releaseKind: 'merged'|'branch-retained'|'no-change'|'discarded'|'absent'|undefined;
            let retainedBranch: string | undefined;
            try { ({ reclaim, releaseKind, retainedBranch } = workspaceReclaimReceipt(this.queue.directory, workspace)); }
            catch { /* Reclamation audit errors must not hide the original creation receipt. */ }
            if (createTiming) {
                // Match the Control audit digest without logging the task or raw identifier.
                try {
                    console.info(JSON.stringify({ event: 'automation-create-timing', digest: hash(String(command.requestID)).slice(0, 12),
                        createMs: Math.round(performance.now() - createTiming.start),
                        daemonMs: Math.round(createTiming.daemonMs), ownerMs: Math.round(createTiming.ownerMs) }));
                } catch { /* Diagnostics must not change a confirmed receipt. */ }
            }
            return { ...(result as any), data: { ...(result as any).data, execution: { ...workspaceCloseoutEvidence(this.queue.directory,workspace), mode: workspace.execution.mode, source: workspace.execution.source, directory: workspace.cwd, branch: workspace.branch, baseCommit: workspace.baseCommit, projectID: workspace.projectID, port: workspace.port, reclaimPolicy,
                reclaimState: reclaim?.state, reclaimReason: reclaim?.reason, reclaimOperationID: reclaim?.operationID,
                ...(releaseKind ? { releaseKind } : {}), ...(retainedBranch ? { retainedBranch } : {}),
                workspaceState:restrictedExecution(workspace.execution.mode)?undefined
                    : workspace.retirement?.phase === 'retired' && reclaim && reclaim.state !== 'released'
                    ? 'retiring' : workspace.retirement?.phase??'active',
                retainedRef:workspace.retirement?.retainedRef || undefined,
                retainedCommit:workspace.retirement?.retainedRef ? workspace.retirement.retainedCommit : undefined,
                checkoutDigest: workspace.execution.candidate?.kind === 'checkout' ? workspace.execution.candidate.digest : undefined,
                candidateCommit: workspace.execution.candidate && workspace.execution.candidate.kind !== 'checkout' ? workspace.execution.candidate.commit : undefined,
                candidateTree: workspace.candidateTree, testCleanup: workspace.testCleanup } } };
        }
        return result;
    }
}

type WorkerFailure = { code: string; queuePhase?: QueueLedgerError['queuePhase'] };
export type WorkerPresenceEvent = { state: 'connected' } | ({ state: 'unavailable' } & WorkerFailure);

function workerFailure(error: unknown): WorkerFailure {
    if (error instanceof QueueLedgerError) return { code: error.code, queuePhase: error.queuePhase };
    return { code: error instanceof ApiError ? error.code : 'WORKER_CHANNEL_UNAVAILABLE' };
}

/** Outbound pull channel. Nothing listens on the user's machine. No implicit reconnection grant. */
export class HTTPWorkerRunner {
    readonly worker: ScopedWorker;
    private projectScopes: boolean | undefined;
    private directoryScopes = false;
    private hostRead = false;
    private dotPaths = false;
    private sendFence = false;
    private turnSteer = false;
    private readSlots = false;
    private compatibilityUntil = 0;
    constructor(private client: ProofClient, private registration: WorkerRegistration, transport: Transport, directory: string,
        private now = Date.now, canonicalDirectory?: (path: string) => string, queueDirectory?: string, remoteRefPins?: RemoteRefPins, lookupReclaimPolicy?: ReclaimPolicyLookup, admitWorkspace?: AdmitWorkspace) {
        const checked = (response: { ok: boolean; error?: { code: string }; data: Connection; launchOptions?: unknown }) => {
            if (!response.ok) throw new ApiError(response.error?.code ?? 'WORKER_AUTHORIZATION_FAILED', 403);
            const local = registration.launchOptions;
            const grant = response.data;
            if (response.launchOptions === undefined) {
                // An old Control cannot confirm discovery consent. Legacy fixed/explicit registrations keep working.
                if (local?.agentSource) throw new ApiError('UNSUPPORTED_VERSION', 426);
                return grant;
            }
            if (!local) return grant; // Fixed launch, never accepts overrides.
            if (response.launchOptions === null) throw new ApiError('SCOPE_DENIED', 403);
            const host = launchOptionsPolicySchema.parse(response.launchOptions);
            // Explicit grant options have already been checked against the host. Otherwise pass the
            // inherited ceiling through the same intersection to both discovery and final daemon launch.
            if (grant.options || isDeepStrictEqual(host, local)) return grant;
            const scope = intersectLaunchScope(
                policyForCodeBuddyApproval(local, grant.codebuddyLaunch)!,
                policyForCodeBuddyApproval(host, grant.codebuddyLaunch)!,
            );
            if (!scope.agents.length) throw new ApiError('LAUNCH_POLICY_NO_INTERSECTION', 403);
            return { ...grant, options: scope };
        };
        // Multiple dispatched turns may share a grant during one scheduler tick.
        // Drop the entry BEFORE issuing the request. A later recheck cannot join
        // an in-flight request or reuse its decision. Never batch writes or history proofs.
        const pendingReads = new Map<string, ReturnType<ProofClient['request']>>();
        const observationGrant = (grantID: string) => {
            const pending = pendingReads.get(grantID);
            if (pending) return pending;
            const request = Promise.resolve().then(() => {
                pendingReads.delete(grantID);
                return client.request('POST', '/worker/authorize', { grantID });
            });
            pendingReads.set(grantID, request);
            return request;
        };
        this.worker = new ScopedWorker(registration, transport, directory, async jobID => {
            const response = await client.request('POST', '/worker/check', { jobID });
            const live = checked(response);
            if (!response.catalogPeers) return live;
            return { ...live, catalogPeers: response.catalogPeers.map((data: Connection) => checked({ ...response, data })) };
        }, now, canonicalDirectory, async (grantID, observe) => {
            const response = await (observe ? observationGrant(grantID) : client.request('POST', '/worker/authorize', { grantID }));
            if (observe && !response.ok && ['GRANT_REVOKED', 'DOT_EXECUTOR_NOT_ISOLATED'].includes(response.error?.code)) {
                const read = checked(await client.request('POST', '/worker/authorize', { grantID, observe }));
                if (read.expiresAt !== observe.deadline || !read.dotBinding
                    || read.methods.some(m => m !== 'requests.get' && m !== 'sessions.status')) throw new ApiError('SCOPE_DENIED', 403);
                return read;
            }
            return checked(response);
        }, queueDirectory, undefined, remoteRefPins, lookupReclaimPolicy, admitWorkspace);
    }
    private async poll(inFlight = 0, timing?: PollTiming): Promise<Job | null> {
        if (this.projectScopes === undefined || this.compatibilityUntil <= this.now()) {
            const start = performance.now();
            const compatibility = await this.client.request('GET', '/compatibility')
                .finally(() => { if (timing) timing.compatibilityMs = Math.round(performance.now() - start); });
            if (!compatibility.ok) throw new ApiError('WORKER_CHANNEL_UNAVAILABLE', 503);
            this.projectScopes = compatibility.data?.projectScopes === 1;
            this.turnSteer = compatibility.data?.turnSteer === 1;
            this.readSlots = compatibility.data?.readSlots === 1;
            this.directoryScopes = compatibility.data?.directoryScopes === 1 && !!this.registration.directorySelection;
            this.hostRead = compatibility.data?.hostRead === 1;
            this.dotPaths = compatibility.data?.dotPaths === 1;
            this.sendFence = compatibility.data?.sendFence === 1;
            this.compatibilityUntil = this.now() + 30000;
        }
        // Keep the four general slots. Reserve one status and one receipt read while
        // reports are waiting on Relay. Older gateways still see the original busy bit.
        const readSlot = this.readSlots && inFlight === 4 ? 'status' : this.readSlots && inFlight === 5 ? 'receipt' : undefined;
        const busy = inFlight >= 4 && !readSlot;
        const response = await this.client.request('POST', '/worker/poll', { protocol: 1, ...(this.turnSteer ? { turnSteer: 1 } : {}), busy,
            ...(readSlot ? { readSlot } : {}), ...(this.projectScopes ? { projectScopes: 1 } : {}),
            ...(this.directoryScopes ? { directoryScopes: 1 } : {}), ...(this.hostRead ? { hostRead: 1 } : {}), ...(this.dotPaths ? { dotPaths: 1 } : {}), ...(this.sendFence ? { sendFence: 1 } : {}) }, undefined, timing);
        // A control-plane downgrade must renegotiate instead of weakening a live grant.
        if (!response.ok && response.error?.code === 'INVALID_REQUEST') this.projectScopes = undefined;
        if (!response.ok) throw new ApiError(response.error?.code ?? 'WORKER_CHANNEL_UNAVAILABLE', 503);
        return response.data as Job | null;
    }
    private async handleJob(job: Job, reportQueueError?: (error: QueueLedgerError) => void, wake?: () => void) {
        if (job.command.method === 'owner.resolve-directories') {
            const checked = await this.client.request('POST', '/worker/directory-check', { jobID: job.id });
            if (!checked.ok || canonicalBody(checked.data) !== canonicalBody(job)) throw new ApiError('JOB_UNAVAILABLE', 403);
            let reply: Record<string, unknown>;
            try { reply = { projects: resolveWorkerDirectories(this.registration, job as DirectoryJob, this.now) }; }
            catch (error) { reply = { error: error instanceof ApiError && ['SCOPE_DENIED','PROJECT_PATH_CHANGED'].includes(error.code) ? error.code : 'DIRECTORY_UNAVAILABLE' }; }
            const ack = await this.client.request('POST', '/worker/directory-result', { jobID: job.id, ...reply });
            if (!ack.ok) throw new ApiError('WORKER_CHANNEL_UNAVAILABLE', 503);
            return;
        }
        if (job.command.method === 'owner.host-read-inspect') {
            const checked = await this.client.request('POST', '/worker/host-read/check', { jobID: job.id });
            if (!checked.ok || !checked.data?.active || canonicalBody(checked.data.job) !== canonicalBody(job)) throw new ApiError('JOB_UNAVAILABLE', 403);
            const hostLaunchOptions = Object.hasOwn(checked, 'launchOptions') ? checked.launchOptions : undefined;
            let reply: Record<string, unknown>;
            try {
                if ((job as HostReadInspectJob).command.catalogOnly) {
                    const inspectJob = job as HostReadInspectJob;
                    if (inspectJob.workerID !== this.registration.id || inspectJob.command.userID !== this.registration.userID
                        || inspectJob.command.machineID !== this.registration.machineID || inspectJob.deadline <= this.now()) {
                        throw new ApiError('SCOPE_DENIED', 403);
                    }
                    const catalog = await this.worker.directoryCatalog(inspectJob, hostLaunchOptions);
                    reply = { kind: 'inspect', inspect: { catalog } };
                } else {
                    const inspected = inspectWorkerHostPath(this.registration, job as HostReadInspectJob, this.now);
                    const catalog = job.command.catalogPolicyDigest && inspected.canonicalDirectory === job.command.path
                        ? await this.worker.directoryCatalog(job as HostReadInspectJob, hostLaunchOptions) : undefined;
                    reply = { kind: 'inspect', inspect: { ...inspected, catalog } };
                }
            } catch (error) {
                const code = error instanceof ApiError ? error.code : 'DIRECTORY_UNAVAILABLE';
                reply = { kind: 'inspect', inspect: { errorCode: code } };
            }
            const ack = await this.client.request('POST', '/worker/host-read/result', { jobID: job.id, ...reply });
            if (!ack.ok) throw new ApiError('WORKER_CHANNEL_UNAVAILABLE', 503);
            return;
        }
        let result: unknown;
        try { result = await this.worker.execute(job); }
        catch (error) {
            if (error instanceof QueueLedgerError) reportQueueError?.(error);
            const code = error instanceof ApiError || error instanceof ControlError ? error.code : 'UNAVAILABLE_OR_UNKNOWN';
            result = {
                version: 1,
                ok: false,
                // Bind only a local pre-admission refusal. RPC errors may follow a launch.
                ...(job.command.method === 'tasks.create' && error instanceof ApiError && error.dispatch === 'not_sent'
                    ? { requestID: job.command.requestID } : {}),
                error: { code, retryable: false },
            };
        }
        const projected = projectJobResponse(result, job);
        if (job.command.method === 'sessions.send' && !job.command.sendRequestID
            && (result as { data?: { executionState?: string } }).data?.executionState === 'queued') wake?.();
        if (job.createAttempt && canonicalBody((result as {closedCreate?: unknown}).closedCreate) === canonicalBody(job.createAttempt))
            projected.closedCreate = job.createAttempt;
        if (job.sendAttempt && canonicalBody((result as {closedSend?: unknown}).closedSend) === canonicalBody(job.sendAttempt))
            projected.closedSend = job.sendAttempt;
        const ack = await this.client.request('POST', '/worker/result', { jobID: job.id, result: projected });
        if (!ack.ok) throw new ApiError(ack.error?.code ?? 'WORKER_CHANNEL_UNAVAILABLE', 503);
    }
    async pollOnce() {
        const job = await this.poll(); if (!job) return false;
        await this.handleJob(job); return true;
    }

    async run(signal: AbortSignal, intervalMs: number, report: (event: WorkerPresenceEvent) => void) {
        const fence = () => this.worker.scheduler.fenceDispatch();
        if (signal.aborted) fence();
        signal.addEventListener('abort', fence, { once: true });
        const active = new Map<string, Promise<void>>();
        let schedulerWork: Promise<void> | undefined;
        let lastScheduled = -Infinity;
        let lastEvent: string | undefined, lastReportedAt = -Infinity;
        let channelObserved = false, channelFailure: WorkerFailure | undefined, schedulerFailure: WorkerFailure | undefined;
        const notify = () => {
            if (!channelObserved || signal.aborted) return;
            const failure = channelFailure ?? schedulerFailure;
            const event: WorkerPresenceEvent = failure ? { state: 'unavailable', ...failure } : { state: 'connected' };
            const key = JSON.stringify(event), now = this.now();
            // Keep a heartbeat within the existing 55s readiness window without logging every poll.
            if (key === lastEvent && now >= lastReportedAt && now - lastReportedAt < 30000) return;
            try { report(event); lastEvent = key; lastReportedAt = now; } catch { /* Observability must not break the worker supervisor. */ }
        };
        const unavailable = (error: unknown) => { channelObserved = true; channelFailure = workerFailure(error); notify(); };
        const schedulerUnavailable = (error: unknown) => { schedulerFailure = workerFailure(error); notify(); };
        // An enqueue can land just after this poll's tick. Reuse the same
        // scheduler (including legacy inventory and checkout fences) immediately.
        let pendingWake = false;
        const schedule = (wake = false) => {
            if (signal.aborted) return;
            if (schedulerWork) { pendingWake ||= wake; return; }
            lastScheduled = this.now();
            schedulerWork = this.worker.tick({ signal, onError: schedulerUnavailable })
                .then(() => { schedulerFailure = undefined; notify(); }, schedulerUnavailable)
                .finally(() => {
                    schedulerWork = undefined;
                    if (pendingWake) { pendingWake = false; schedule(); }
                });
        };
        const clock = pollClock();
        try {
            while (!signal.aborted) {
                const start = performance.now(), timing: PollTiming = { inFlight: active.size };
                let job: Job | null = null, digest: string | undefined;
                try {
                    // Keep presence and receipt queries alive during a slow spawn; bounded concurrency.
                    try {
                        job = await this.poll(active.size, timing);
                        if (typeof job?.command?.requestID === 'string') digest = hash(job.command.requestID).slice(0, 16);
                    } finally { clock.complete(start, timing, digest); }
                    channelObserved = true; channelFailure = undefined;
                    // Observation/preparation must not starve gateway presence or receipt RPCs.
                    if (this.now() - lastScheduled >= 1000) schedule();
                    if (job && !active.has(job.id)) {
                        const claimed = job;
                        const run = () => this.handleJob(claimed, schedulerUnavailable, () => schedule(true));
                        const work = (digest ? traceJob(digest, timing.pollID, run) : run())
                            .catch(unavailable).finally(() => active.delete(claimed.id));
                        active.set(job.id, work);
                    }
                    notify();
                } catch (error) { unavailable(error); }
                clock.sleep();
                await new Promise<void>(resolve => { const timer = setTimeout(done, intervalMs); function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); } signal.addEventListener('abort', done, { once: true }); if (signal.aborted) done(); });
            }
        } finally {
            signal.removeEventListener('abort', fence);
            await Promise.allSettled([...active.values(), ...(schedulerWork ? [schedulerWork] : [])]);
            await this.worker.drain();
        }
    }
}
