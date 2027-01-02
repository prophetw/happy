import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { createPublicKey, randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { hash, type CreateAttempt } from '../journal';
import { canonicalBody, serviceClientFingerprint, verifyProof, verifyWorkerProof } from './auth';
import { accessChange, accessClone, assertDirectory, assertExecutor, cloneAccess, dotIdentity, readAccess, writeAccess, rememberRevocation, rememberGrantRevocation, limited } from './dotAccess';
import { DirectorySelections, resolveDirectoriesSchema } from './directories';
import {
    HostReadManager,
    hostReadGrantListQuerySchema,
    hostReadGrantRevokeSchema,
    workerHostReadCheckSchema,
} from './hostRead';
import { ServiceTokens, isServiceAuthorization } from './serviceTokens';
import { Grants, persistentDot, withoutCredential, type GrantScopeEdit } from './grants';
import { DotProjects, directoryRouteID, dispatchSchema, requiredMethods, taskPathSchema, retirementSchema, followSchema, dotReceiptSchema, revokeDotProjectSchema } from './dotProjects';
import { WorkerRegistry } from './workerRegistrations';
import { MetadataStore } from './store';
import { projectJobResponse } from './projection';
import { openapi } from './openapi';
import { remoteRefQuerySchema } from './remoteRefSchema';
import { lockGateway } from './gatewayLock';
import { retiredExecutionError, retiredInspectError, retiredIntegrationError, retiredReadOnlyError, retiredTextError, storedExecutionSchema } from './execution';
import { ApiError, directoryProjectID, cancelSchema, approvalSchema, connectionEditSchema, connectionLabelUpdateSchema, createTaskSchema, emptyQuerySchema, identifier, mutationSchema, querySchema, sendSchema, serviceConnectionSchema, serviceTokensConfigSchema, scopeProjectIDs, sessionReadQuerySchema, taskOptionsQuerySchema, MAX_SCOPE_PROJECTS, workerPollSchema, workerAuthorizeSchema, workerCheckSchema, workerResultSchema, additionalBrowserOriginsSchema, parseBrowserOrigin, type Connection, type Registration, type WorkerRegistration, type ServiceTokensConfig } from './schema';

export type Intent = { supplement?: { sendRequestID: string; turnID?: string; delivery?: string }; requestID: string; method: string; grantID: string; fingerprint: string; projectID?: string; sessionID?: string; state: string; errorCode?: string; claimID?: string | null; closedCreateAttempt?: string; closedSendAttempt?: string; preparationBlocker?:string; createTitleDigest?: string };
export type SendAttempt = { id: string; digest: string; previous: string | null; sessionID: string };
export type Job = { id: string; workerID: string; grantID: string; command: Record<string, unknown>; createAttempt?: CreateAttempt; sendAttempt?: SendAttempt; deadline: number };
const fencedSend = 'send-v1:';
type DispatchTiming = { requestDigest: string; receivedAt: number; claimedAt?: number; reportedAt?: number };
type PendingJob = Job & { history?: true; intent?: Intent; resolve: (value: any) => void; timer?: ReturnType<typeof setTimeout>; delivered: boolean;
    offeredAt?: number; acked?: boolean; reoffered?: boolean; timing?: DispatchTiming };
export type GatewayOptions = {
    directory: string; origin: string; additionalBrowserOrigins?: string[]; clients: Registration[]; workers: WorkerRegistration[];
    verifyOwner: (authorization: string | undefined) => Promise<string>;
    now?: () => number; timeoutMs?: number; maxGrantMs?: number;
    /** Re-offer the same claim if handoff is incomplete. For send, a check authorizes
     * the Worker but only its bound durable queue (or legacy submission) receipt settles it. */
    offerRetryMs?: number;
    // Mandatory sink. Only a fixed, non-content projection is passed.
    ipRateLimit?: number; serviceClientRateLimit?: number; httpMcp?: boolean; serviceTokenMcp?: boolean;
    serviceTokens?: ServiceTokensConfig;
    audit: (event: { method: string; principalID?: string; status: number;
        pollID?: string; requestDigest?: string; claimWaitMs?: number; workerReportMs?: number;
        workspaceId?: string; dotId?: string; grantID?: string }) => void;
};
const base = '/happy-control/v1';
const failure = (code: string) => ({ version: 1, ok: false, error: { code, retryable: false } });
// These refusals occur before enqueue (or inside its transaction before insertion).
// Authorization, storage, and transport errors may also occur after the queue commit.
const sendPreAdmissionRefusals = new Set(['INVALID_REQUEST', 'REQUEST_ID_CONFLICT', 'WORKSPACE_RETIRED', 'WORKTREE_BINDING_CHANGED',
    'TEST_CHECKOUT_SETTLED', 'QUEUE_CAPACITY_EXCEEDED', 'SPEED_UNSUPPORTED',
    retiredTextError, retiredReadOnlyError, retiredInspectError, retiredIntegrationError]);
const worktreeRefusals = new Set(['WORKTREE_REQUIRES_GIT', 'WORKTREE_REQUIRES_REPOSITORY_ROOT']);
const preCreateRefusal = (code?: string) => code === 'CANDIDATE_REQUIRED' || worktreeRefusals.has(code ?? '');
function isDeterministicPreCreateNotSent(command: Record<string, unknown>, result: Record<string, unknown>) {
    if (command.method !== 'tasks.create' || result.ok !== false) return false;
    const error = result.error as { code?: unknown; retryable?: unknown } | undefined;
    if (error?.retryable !== false || result.data !== undefined) return false;
    const execution = command.execution as { mode?: unknown; candidate?: unknown } | undefined;
    if (error.code === 'CANDIDATE_REQUIRED') return execution?.mode === 'read-only' && execution.candidate === undefined;
    return execution?.mode === 'worktree' && typeof command.requestID === 'string' && result.requestID === command.requestID
        && typeof error.code === 'string' && worktreeRefusals.has(error.code);
}
function settledPreCreateNotSent(intent: Intent) {
    if (intent.method !== 'tasks.create' || intent.state !== 'not_sent'
        || !preCreateRefusal(intent.errorCode) || intent.sessionID) return undefined;
    return { version: 1, ok: false, dispatch: 'not_sent' as const, requestID: intent.requestID,
        error: { code: intent.errorCode, retryable: false } };
}
function boundSendReceipt(grantID: string, command: Record<string, unknown>, result: Record<string, unknown>) {
    if (result.ok !== true || !result.data || typeof result.data !== 'object') return false;
    const data = result.data as Record<string, unknown>;
    const { requestID, sessionID } = command;
    if (data.requestID !== requestID || data.sessionID !== sessionID) return false;
    if (command.sendRequestID !== undefined) {
        if (data.sendRequestID !== command.sendRequestID
            || command.turnID !== undefined && data.targetTurnID !== command.turnID) return false;
        if (data.queueID === undefined) {
            return data.deliveryState === 'failed' && data.state === 'failed'
                || data.deliveryState === 'pending' && data.state === 'unknown'
                || data.deliveryState === 'delivered' && data.state === 'confirmed' && command.delivery !== 'queue'
                    && typeof data.turnID === 'string' && data.turnID === data.targetTurnID;
        }
        if (data.deliveryState !== 'queued') return false;
    } else if (data.deliveryState !== undefined) return false;
    if (data.queueID !== undefined) return data.queueID === hash(`${grantID}\n${requestID}`) && data.taskID === data.queueID;
    // An older journal can already have submitted this input without a queue ID.
    return data.state === 'submitted' && typeof data.messageID === 'string' && !!data.messageID
        && Number.isSafeInteger(data.seq) && (data.seq as number) >= 0;
}
export function createGateway(options: GatewayOptions) {
    const origin = parseBrowserOrigin(options.origin);
    const parsedAdditionalOrigins = additionalBrowserOriginsSchema.safeParse(options.additionalBrowserOrigins);
    if (!parsedAdditionalOrigins.success) throw new ApiError('INVALID_ORIGIN');
    const additionalBrowserOrigins = new Set(parsedAdditionalOrigins.data), browserOrigins = new Set([origin, ...parsedAdditionalOrigins.data]);
    const registrations = [...options.clients, ...options.workers];
    for (const registration of registrations) {
        identifier.parse(registration.id); identifier.parse(registration.userID);
        if (!registration.publicKey.startsWith('-----BEGIN PUBLIC KEY-----') || createPublicKey(registration.publicKey).asymmetricKeyType !== 'ed25519') throw new ApiError('INVALID_PUBLIC_REGISTRATION');
    }
    const serviceConfig = options.serviceTokens ? serviceTokensConfigSchema.parse(options.serviceTokens) : undefined;
    const clientIDs = [...options.clients, ...(serviceConfig?.clients ?? [])].map(c => c.id);
    if (new Set(clientIDs).size !== clientIDs.length || new Set(options.workers.map(w => w.id)).size !== options.workers.length) throw new ApiError('DUPLICATE_REGISTRATION');
    const now = options.now ?? Date.now, offerRetryMs = Math.max(0, options.offerRetryMs ?? 2000), offerRecoveryMs = 120000;
    const store = new MetadataStore(`${options.directory}/state`, undefined, true, { 'intent:': `${options.directory}/intents`, 'dot-': `${options.directory}/dot-projects`, 'worker-reg:': `${options.directory}/worker-registrations`, 'host-read:': `${options.directory}/host-read` }), proofs = new MetadataStore(`${options.directory}/proofs`);
    const unlock = lockGateway(options.directory);
    const activeWorkers: WorkerRegistration[] = [...options.workers];
    let workerRegistry: WorkerRegistry;
    try {
        store.migrateKeyDirectories();
        // Only explicit revocations carry forward. A detached selection is a removed shortcut.
        if (!store.get('dot-access-migration-v1')) {
            for (const grant of store.list<import('./hostRead').HostReadGrant>('host-read:')) {
                if (grant.state === 'revoked') rememberRevocation(store, grant.userID, grant, grant.canonicalDirectory);
            }
            for (const grant of store.list<Connection>('dot-grant:')) {
                if (grant.state === 'revoked') rememberGrantRevocation(store, grant);
            }
            store.set('dot-access-migration-v1', { completed: true });
        }
        workerRegistry = new WorkerRegistry(store, proofs, options.workers, activeWorkers, now);
    } catch (error) { unlock(); throw error; }
    const grants = new Grants(store, activeWorkers, now, options.maxGrantMs, options.clients, serviceConfig?.clients, serviceConfig?.maxGrantMs);
    const serviceTokens = serviceConfig ? new ServiceTokens(store, grants, serviceConfig.clients, now) : undefined;
    try { serviceTokens?.validateStore(); grants.reconcileRegistrations(); } catch (error) { unlock(); throw error; }
    const app = Fastify({ logger: false, bodyLimit: 256 * 1024, requestTimeout: 10000 });
    const jobs = new Map<string, PendingJob>(), lastSeen = new Map<string, number>(), projectScopeWorkers = new Set<string>(), directoryScopeWorkers = new Set<string>(), hostReadWorkers = new Set<string>(), pathWorkers = new Set<string>();
    function workerOnline(id: string) {
        const seenAt = lastSeen.get(id);
        return seenAt !== undefined && seenAt >= now() - 5000;
    }
    const directories = new DirectorySelections(proofs, now);
    const hostRead = new HostReadManager(store, now);
    // Only simultaneous owner previews share a probe. Each caller still checks the
    // live ACL before and after the read. Launch preflight never uses this map.
    const previews = new Map<string, ReturnType<typeof hostRead.inspectPath>>();
    const dotProjects = new DotProjects(grants, now, serviceConfig?.maxGrantMs ?? 0);
    const dotAudits = new WeakMap<FastifyRequest, { workspaceId: string; dotId: string; grantID: string }>();
    const principals = new WeakMap<FastifyRequest, string>();
    const timings = new WeakMap<FastifyRequest, DispatchTiming>();
    const counters = new Map<string, { count: number; until: number }>();
    let prunedAt = 0, auditHealthy = true;
    function limit(key: string, max: number) {
        const old = counters.get(key), current = old && old.until > now() ? old : { count: 0, until: now() + 60000 };
        if (++current.count > max) throw new ApiError('RATE_LIMITED', 429); counters.set(key, current);
    }
    app.addHook('onRequest', async (req, reply) => {
        if (now() - prunedAt > 60000) { proofs.pruneExpired(now()); prunedAt = now(); for (const [key, value] of counters) if (value.until < now()) counters.delete(key); }
        if (req.url !== '/livez' && req.url !== '/readyz') limit(`ip:${req.ip}`, options.ipRateLimit ?? 12000);
        const requestOrigin = req.headers.origin;
        if (requestOrigin && !browserOrigins.has(requestOrigin)) throw new ApiError('ORIGIN_DENIED', 403);
        reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
        if (requestOrigin && additionalBrowserOrigins.has(requestOrigin)) {
            reply.header('Access-Control-Allow-Origin', requestOrigin).header('Vary', 'Origin');
            if (req.method === 'OPTIONS' && req.url.startsWith(`${base}/`)) return reply
                .header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE')
                .header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
                .code(204).send();
        }
        // Exact additional origins only. No wildcard CORS or cookies.
    });
    app.addHook('onSend', async (req, reply, payload) => {
        if (req.routeOptions.url === base + '/worker/poll') {
            reply.header('x-happy-poll', randomUUID().replaceAll('-', '').slice(0, 16));
            reply.header('x-happy-processing-ms', Math.round(reply.elapsedTime));
        }
        return payload;
    });
    app.addHook('onResponse', async (req, reply) => {
        const timing = timings.get(req);
        try {
            options.audit({ method: req.routeOptions.url ?? '<unmatched>', principalID: principals.get(req), status: reply.statusCode, ...dotAudits.get(req),
                ...(reply.hasHeader('x-happy-poll') && { pollID: String(reply.getHeader('x-happy-poll')) }),
                ...(timing && { requestDigest: timing.requestDigest }),
                ...(timing?.claimedAt !== undefined && { claimWaitMs: Math.round(timing.claimedAt - timing.receivedAt) }),
                ...(timing?.reportedAt !== undefined && timing.claimedAt !== undefined
                    && { workerReportMs: Math.round(timing.reportedAt - timing.claimedAt) }) });
        } catch { auditHealthy = false; }
    });
    app.setErrorHandler((error, _req, reply) => {
        const status = error instanceof ApiError ? error.status : error instanceof ZodError ? 400 : (error as { statusCode?: number })?.statusCode === 413 ? 413 : (error as { statusCode?: number })?.statusCode === 400 ? 400 : 503;
        const code = error instanceof ApiError ? error.code : status === 413 ? 'PAYLOAD_TOO_LARGE' : status === 400 ? 'INVALID_REQUEST' : 'INTERNAL_ERROR';
        reply.code(status).send({ ...failure(code), ...(code === 'WORKER_UNAVAILABLE' && _req.method === 'GET'
            && _req.routeOptions.url !== base+'/requests/:id' ? { dispatch: 'not_sent' } : {}) });
    });
    app.setNotFoundHandler((_req, reply) => reply.code(404).send(failure('NOT_FOUND')));
    const ok = (data: unknown) => ({ version: 1, ok: true, data });
    const clientProof = (req: FastifyRequest) => {
        const auth = verifyProof(req.headers.authorization, 'client', req.method, req.raw.url!, req.body, options.clients, proofs, now());
        principals.set(req, `client:${auth.registration.id}`);
        limit(`client:${auth.registration.id}`, 240); return auth;
    };
    const workerProof = async (req: FastifyRequest) => {
        const start = performance.now();
        const auth = await verifyWorkerProof(req.headers.authorization, req.method, req.raw.url!, req.body, activeWorkers, proofs, now);
        principals.set(req, `worker:${auth.registration.id}`);
        limit(`worker:${auth.registration.id}`, 1200);
        return { ...auth, proofMs: Math.round(performance.now() - start) };
    };
    async function owner(req: FastifyRequest) {
        if ((req.headers.origin !== undefined && !browserOrigins.has(req.headers.origin))
            || (req.headers.origin === undefined && req.headers['sec-fetch-site'] !== 'same-origin')) throw new ApiError('OWNER_ORIGIN_REQUIRED', 403);
        // A service credential must never be forwarded to the Happy account verifier/relay.
        if (isServiceAuthorization(req.headers.authorization)) throw new ApiError('OWNER_AUTH_REQUIRED', 401);
        const userID = await options.verifyOwner(req.headers.authorization);
        principals.set(req, `owner:${userID}`); return userID;
    }
    function authenticateService(header: unknown) {
        if (!serviceTokens) throw new ApiError('SERVICE_TOKENS_DISABLED', 401);
        const auth = serviceTokens.authenticate(header);
        limit(`service:${auth.registration.id}`, options.serviceClientRateLimit ?? 240);
        return auth;
    }
    function clientAuth(req: FastifyRequest) {
        if (!isServiceAuthorization(req.headers.authorization)) return clientProof(req);
        const auth = authenticateService(req.headers.authorization);
        principals.set(req, `service:${auth.registration.id}`);
        return auth;
    }
    function activeConnection(req: FastifyRequest, method?: string) {
        const p = clientAuth(req);
        const c = grants.active(p.grantID, p.registration.id, method);
        if (c.userID !== p.registration.userID || (c.dotBinding && !isServiceAuthorization(req.headers.authorization))) throw new ApiError('SCOPE_DENIED', 403);
        return c;
    }
    function active(req: FastifyRequest, method: string) {
        const c = activeConnection(req, method);
        grants.checkMethod(c, method); return c;
    }
    const createdSessions = new Map<string, { ids: Set<string>; historyLoaded: boolean }>();
    const sessionsForGrant = (grantID: string) => {
        let known = createdSessions.get(grantID);
        if (!known) {
            known = { ids: new Set<string>(), historyLoaded: false };
            createdSessions.set(grantID, known);
        }
        return known;
    };
    const intentKey = (c: Connection, requestID: string) => `intent:${c.id}:${requestID}`;
    function target(c: Connection, sessionID: string) {
        if (c.sessionIDs.includes(sessionID)) return;
        const known = sessionsForGrant(c.id);
        // A fresh receipt proves only its own session. Recover older sessions
        // on the first miss, not while publishing a new receipt after restart.
        if (!known.ids.has(sessionID) && !known.historyLoaded) {
            for (const item of store.list<Intent>(`intent:${c.id}:`)) {
                if (item.method === 'tasks.create' && item.grantID === c.id && item.sessionID) known.ids.add(item.sessionID);
            }
            known.historyLoaded = true;
        }
        if (!known.ids.has(sessionID)) throw new ApiError('SCOPE_DENIED', 403);
    }
    const pendingReceipt = (intent: Intent) => ({ requestID: intent.requestID, sessionID: intent.sessionID,
        state: 'pending', safeToRetrySameRequestID: true,
        ...(intent.preparationBlocker ? {preparationBlocker:intent.preparationBlocker} : {}),
        queueReason: intent.closedCreateAttempt ? 'execution_not_reached' : 'worker_not_reached',
        ...(intent.method === 'tasks.create' ? { createRetryProof: intent.closedCreateAttempt ? 'withdrawn' : 'unclaimed' } : {}) });
    const unsent = (intent: Intent) => ({ version: 1, ok: false, dispatch: 'not_sent',
        data: pendingReceipt(intent), error: { code: 'WORKER_UNAVAILABLE', retryable: true } });
    const unknown = () => failure('UNAVAILABLE_OR_UNKNOWN');
    const verifiedWithdrawal = Symbol('verified create withdrawal');
    function jobGrant(job: PendingJob) {
        return job.history ? grants.dotHistory(job.grantID, job.deadline) : grants.forJob(job.grantID, String(job.command.method), job.deadline);
    }
    function checkWorkerScope(c: Connection) {
        if (c.scopeVersion === 3 && !(c.dotOwnerPath ? pathWorkers : directoryScopeWorkers).has(c.workerID)) throw new ApiError('WORKER_DIRECTORY_SCOPE_UPGRADE_REQUIRED', 426);
        if (c.scopeVersion !== undefined && !projectScopeWorkers.has(c.workerID)) throw new ApiError('WORKER_PROJECT_SCOPE_UPGRADE_REQUIRED', 426);
    }
    async function dispatch(c: Connection, command: Record<string, unknown>, intent?: Intent, lookupIntent?: Intent, timing?: DispatchTiming, history?: true): Promise<any> {
        if (!history) grants.forJob(c.id, String(command.method), c.expiresAt);
        if (!workerOnline(c.workerID)) {
            if (intent) return unsent(intent);
            throw new ApiError('WORKER_UNAVAILABLE', 503);
        }
        checkWorkerScope(c);
        const jobID = randomUUID();
        const bound = intent ?? lookupIntent;
        const id = intent ? jobID : lookupIntent?.claimID;
        // While the original caller is awaiting its result, a concurrent lookup may
        // observe the receipt. Supplying its attempt would also allow the Worker to withdraw it.
        const originalJob = lookupIntent?.claimID ? jobs.get(lookupIntent.claimID) : undefined;
        const createAttempt = bound?.method === 'tasks.create' && bound.fingerprint.startsWith('claim-v1:') && id && originalJob?.timer === undefined
            ? { id, digest: bound.fingerprint.slice('claim-v1:'.length), previous: bound.closedCreateAttempt ?? null, ...(bound.createTitleDigest ? {titleDigest:bound.createTitleDigest} : {}) } : undefined;
        // Let the original poll/re-offer window run out. Only upgraded claims with
        // no recorded admission can be closed, and only by the queue owner.
        const sendAttempt = lookupIntent?.method === 'sessions.send' && lookupIntent.sessionID && id
            && lookupIntent.fingerprint.startsWith(fencedSend) && ['unknown', 'pending'].includes(lookupIntent.state)
            && (!originalJob || originalJob.deadline <= now())
            ? { id, digest: lookupIntent.fingerprint.slice(fencedSend.length), previous: lookupIntent.closedSendAttempt ?? null, sessionID: lookupIntent.sessionID }
            : undefined;
        return new Promise(resolve => {
            const timeout = Math.min(options.timeoutMs ?? 15000, Math.max(1, c.expiresAt - now()));
            const job: PendingJob = { id: jobID, workerID: c.workerID, grantID: c.id, command, intent, createAttempt, sendAttempt, timing, history, deadline: history ? c.expiresAt : now() + timeout, delivered: false,
                resolve, timer: setTimeout(() => {
                    job.timer = undefined;
                    // Leave a bounded re-offer window for incomplete handoff.
                    // A timed-out supplement is lookup-only. Do not offer its
                    // text to a replacement process after the caller saw unknown.
                    if (!job.delivered || intent?.supplement) jobs.delete(jobID);
                    else if (!job.acked) job.deadline = now() + offerRecoveryMs;
                    resolve(command.method === 'options.list' ? failure('CATALOG_TIMEOUT')
                        : !job.delivered && intent ? unsent(intent) : unknown());
                }, timeout) };
            jobs.set(jobID, job);
        });
    }
    async function invoke(c: Connection, command: Record<string, unknown>, mutation = false, reply?: FastifyReply) {
        const requestID = command.requestID;
        const timing = reply && (typeof requestID === 'string' || command.method === 'options.list')
            ? { requestDigest: hash(typeof requestID === 'string' ? requestID : randomUUID()), receivedAt: performance.now() - reply.elapsedTime } : undefined;
        if (reply && timing) timings.set(reply.request, timing);
        let intent: Intent | undefined, lookup = command.method === 'requests.get';
        if (mutation || lookup) {
            const key = intentKey(c, identifier.parse(requestID));
            intent = store.get<Intent>(key) ?? undefined;
            if (mutation) {
                const fingerprint = hash(canonicalBody(command));
                const claimedProtocolFingerprint = 'claim-v1:' + fingerprint;
                if (intent && intent.fingerprint !== fingerprint && intent.fingerprint !== claimedProtocolFingerprint
                    && !(command.method === 'sessions.send' && intent.fingerprint === fencedSend + fingerprint)) throw new ApiError('REQUEST_ID_CONFLICT', 409);
                if (!intent) {
                    // An older gateway compares only the bare digest. It can still read receipts
                    // but cannot dispatch this ID behind our durable claim boundary on downgrade.
                    intent = { requestID: String(requestID), method: String(command.method), grantID: c.id, fingerprint: claimedProtocolFingerprint,
                        projectID: typeof command.projectID === 'string' ? command.projectID : undefined,
                        ...(command.method === 'tasks.create' && typeof command.title === 'string' ? {createTitleDigest:hash(command.title)} : {}),
                        sessionID: typeof command.sessionID === 'string' ? command.sessionID : undefined, state: 'unknown', claimID: null };
                    if (command.method === 'sessions.send' && typeof command.sendRequestID === 'string')
                        intent.supplement = { sendRequestID: command.sendRequestID, turnID: command.turnID as string | undefined,
                            delivery: command.delivery as string | undefined };
                    if (!store.claim(key, intent)) throw new ApiError('STORE_UNAVAILABLE', 503);
                }
            }
            if (!intent) throw new ApiError('NOT_FOUND', 404);
            // The single gateway owner serializes admission, poll and withdrawal without an await.
            // A receipt must not certify an undelivered job that a later poll could still take.
            const waiting = [...jobs.values()].some(j => !j.delivered && j.grantID === c.id && j.intent?.requestID === requestID);
            if (waiting) return unknown();
            const settledRejection = settledPreCreateNotSent(intent);
            if (settledRejection) {
                grants.checkMethod(c, intent.method);
                if (intent.projectID && !scopeProjectIDs(c).includes(intent.projectID)) throw new ApiError('SCOPE_DENIED', 403);
                return settledRejection;
            }
            if (lookup && intent.claimID === null) {
                grants.checkMethod(c, intent.method);
                if (intent.projectID && !scopeProjectIDs(c).includes(intent.projectID)) throw new ApiError('SCOPE_DENIED', 403);
                if (intent.sessionID) target(c, intent.sessionID);
                return ok(pendingReceipt(intent));
            }
            if (mutation && intent.claimID !== null) {
                // Legacy intents and already handed-out jobs can only consult the worker's original receipt.
                if (!c.methods.includes('requests.get')) return unknown();
                command = { method: 'requests.get', requestID }; lookup = true;
            }
        }
        let result;
        try { result = await dispatch(c, { version: 1, ...command }, lookup ? undefined : intent, lookup ? intent : undefined, timing); }
        catch (error) {
            if (mutation && lookup && error instanceof ApiError && error.code === 'WORKER_UNAVAILABLE') return unknown();
            throw error;
        }
        // Preserve a settled revocation even when permanent record deletion follows it immediately.
        if (result?.error?.code !== 'GRANT_REVOKED') grants.forJob(c.id, String(command.method), c.expiresAt); // Revocation during an in-flight call must not return content.
        if (mutation && result?.dispatch === 'not_sent') return result;
        if (result?.ok === false) {
            const code = typeof result.error?.code === 'string' && /^[A-Z_]+$/.test(result.error.code) ? result.error.code : 'INVALID_WORKER_RESPONSE';
            if (command.method === 'tasks.create' && code === 'OPTION_DENIED' && result.error.reason)
                return { ...failure(code), error: { code, reason: result.error.reason, retryable: false } };
            if (code !== 'UNAVAILABLE_OR_UNKNOWN' || !mutation) {
                const status = ['FORBIDDEN', 'SCOPE_DENIED', 'GRANT_REVOKED', 'OPTION_DENIED', 'REMOTE_REF_NOT_AUTHORIZED', 'LAUNCH_POLICY_MISMATCH', 'LAUNCH_POLICY_NO_INTERSECTION', 'DOT_PROJECT_METHODS_UNAVAILABLE'].includes(code) ? 403
                    : code === 'NOT_FOUND' ? 404 : code === 'REQUEST_ID_CONFLICT' ? 409 : ['UNSUPPORTED_VERSION', 'WORKER_PROJECT_SCOPE_UPGRADE_REQUIRED', 'WORKER_DIRECTORY_SCOPE_UPGRADE_REQUIRED', 'WORKER_STEER_UPGRADE_REQUIRED'].includes(code) ? 426
                    : code === 'UNAVAILABLE_OR_UNKNOWN' || code === 'CATALOG_TIMEOUT' ? 503 : 400;
                throw new ApiError(code, status);
            }
        }
        if (result?.ok === true && result.data && typeof result.data === 'object') {
            const requestID = command.requestID;
            const record = typeof requestID === 'string' ? store.get<Intent>(intentKey(c, requestID)) : null;
            if (lookup && record?.supplement && !boundSendReceipt(c.id, { ...record.supplement,
                requestID: record.requestID, sessionID: record.sessionID }, result)) return unknown();
            if (lookup && (record?.method === 'tasks.create' || record?.method === 'sessions.send') && result.data.safeToRetrySameRequestID === true) {
                // Only the signed worker-result handler can attach this internal receipt.
                const closed = result[verifiedWithdrawal];
                if (!closed || closed !== intent?.claimID || record.claimID !== closed
                    || result.data.requestID !== requestID) return unknown();
                const live = grants.forJob(c.id, String(command.method), c.expiresAt);
                grants.checkMethod(live, record.method);
                if (record.method === 'sessions.send') {
                    if (!record.sessionID || record.sessionID !== result.data.sessionID || record.fingerprint !== intent?.fingerprint
                        || !['unknown', 'pending'].includes(record.state) || result.data.state !== 'pending') return unknown();
                    target(live, record.sessionID);
                    record.closedSendAttempt = closed;
                } else {
                    if (!record.projectID || !scopeProjectIDs(live).includes(record.projectID)) throw new ApiError('SCOPE_DENIED', 403);
                    record.closedCreateAttempt = closed;
                    record.preparationBlocker = typeof result.data.preparationBlocker==='string' && /^(WORKSPACE|WORKTREE)_[A-Z_]{1,80}$/.test(result.data.preparationBlocker) ? result.data.preparationBlocker : undefined;
                }
                const old = jobs.get(closed);
                if (old) { clearTimeout(old.timer); jobs.delete(closed); old.resolve(unknown()); }
                record.claimID = null;
                record.state = 'pending';
                store.set(intentKey(c, record.requestID), record);
                return ok(pendingReceipt(record));
            }
            if (record && intent && record.claimID === intent.claimID) {
                const sessionID = typeof result.data.sessionID === 'string' ? identifier.parse(result.data.sessionID) : undefined;
                if (sessionID) record.sessionID = sessionID;
                record.state = typeof result.data.state === 'string' ? result.data.state : 'unknown';
                store.set(intentKey(c, record.requestID), record);
                if (record.method === 'tasks.create' && sessionID) sessionsForGrant(c.id).ids.add(sessionID);
            }
        }
        return result;
    }
    app.post(`${base}/connections`, async req => {
        const p = clientProof(req);
        limit(`pair:${p.registration.id}`, 10);
        if (p.grantID) throw new ApiError('INVALID_REQUEST');
        return ok(grants.view(grants.create(p.registration, req.body)));
    });
    app.get(`${base}/connections`, async req => {
        const userID = await owner(req);
        return ok(store.list<Connection>('connection:').filter(c => c.userID === userID && !grants.retired(c)).map(c => ({
            ...grants.view(c),
            ...(c.credentialMode === 'service-token-v1' && serviceTokens ? { serviceToken: serviceTokens.metadata(c.id) } : {}),
        })));
    });
    // Never trust a caller-supplied subset. Include the registration and effective
    // grant bindings in the revision, without exposing paths or credentials.
    function dispatchMachines(userID: string, selected?: string) {
        const machines = new Map<string, { worker: WorkerRegistration; connections: Connection[] }>();
        for (const c of grants.ownerConnections(userID)) {
            if (selected && c.machineID !== selected) continue;
            if (c.state !== 'approved' || (!persistentDot(c) && c.expiresAt <= now())
                || !c.methods.includes('options.list') || !c.methods.includes('tasks.create')) continue;
            try { assertExecutor(store, c); } catch (error) {
                if (error instanceof ApiError && error.code === 'DOT_EXECUTOR_NOT_ISOLATED') continue;
                throw error;
            }
            const worker = activeWorkers.find(w => w.userID === userID && w.id === c.workerID && w.machineID === c.machineID);
            if (!worker) continue;
            const group = machines.get(c.machineID) ?? { worker, connections: [] };
            if (group.worker !== worker) throw new ApiError('SCOPE_DENIED', 403);
            group.connections.push(c);
            machines.set(c.machineID, group);
        }
        return [...machines.values()].map(({ worker, connections }) => {
            connections.sort((a, b) => a.id.localeCompare(b.id));
            const revision = hash(canonicalBody([worker, connections.map(c => ({
                ...withoutCredential(c), name: undefined, expiresAt: persistentDot(c) ? undefined : c.expiresAt,
            }))]));
            return { worker, connections, revision, online: workerOnline(worker.id) };
        });
    }
    app.get(`${base}/dispatch-targets`, async req => {
        const userID = await owner(req);
        emptyQuerySchema.parse(req.query);
        const machines = dispatchMachines(userID);
        const targets = machines.flatMap(({ worker, connections, online }) => connections.map(c => ({
            connectionID: c.id, machineID: c.machineID, name: c.name || c.clientName, workerName: worker.name, online,
        })));
        return ok({ targets, revisions: Object.fromEntries(machines.map(m => [m.worker.machineID, m.revision])) });
    });
    const catalogReads = new Map<string, Promise<unknown>>();
    app.get(`${base}/dispatch-catalog`, async (req, reply) => {
        const userID = await owner(req);
        const { machineID } = taskOptionsQuerySchema.parse(req.query);
        const machine = dispatchMachines(userID, machineID)[0];
        if (!machine) throw new ApiError('SCOPE_DENIED', 403);
        if (!machine.online) throw new ApiError('WORKER_UNAVAILABLE', 503);
        const { revision, connections } = machine;
        const [first, ...peers] = connections;
        let pending = catalogReads.get(revision);
        if (!pending) {
            const primary = grants.active(first.id, first.clientID);
            pending = invoke(primary, { method: 'options.list', machineID, ownerCatalog: true,
                ...(peers.length && { catalogPeers: peers.map(c => c.id) }) }, false, reply)
                .then(({ data }) => {
                    if (data?.machinePolicy !== 1 || peers.length && !data.catalogs) throw new ApiError('UNSUPPORTED_VERSION', 426);
                    if (data.machineID !== machineID) throw new ApiError('SCOPE_DENIED', 403);
                    const current = dispatchMachines(userID, machineID)[0];
                    if (current?.revision !== revision) throw new ApiError('GRANT_REVOKED', 403);
                    if (!current.online) throw new ApiError('WORKER_UNAVAILABLE', 503);
                    const catalogs = peers.length ? data.catalogs : [{ connectionIDs: [first.id], catalog: data }];
                    return ok({ machineID, revision, catalogs });
                }).finally(() => catalogReads.delete(revision));
            catalogReads.set(revision, pending);
        }
        return pending;
    });
    app.get<{ Params: { id: string } }>(`${base}/connections/:id/dispatch-catalog`, async (req, reply) => {
        const owned = grants.owner(identifier.parse(req.params.id), await owner(req));
        if (grants.retired(owned)) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        const c = persistentDot(owned) ? grants.active(owned.id) : owned;
        const { machineID } = taskOptionsQuerySchema.parse(req.query);
        if (machineID !== c.machineID) throw new ApiError('SCOPE_DENIED', 403);
        grants.checkMethod(c, 'options.list');
        grants.checkMethod(c, 'tasks.create');
        // Only this owner route can ask the Worker for a view before visibility settings.
        const result = await invoke(c, { method: 'options.list', machineID, ownerCatalog: true }, false, reply);
        if (result.data?.machinePolicy !== 1) throw new ApiError('UNSUPPORTED_VERSION', 426);
        if (result.data.machineID !== machineID || canonicalBody(c) !== canonicalBody(grants.active(c.id, c.clientID)))
            throw new ApiError('SCOPE_DENIED', 403);
        return ok({ ...result.data, connectionID: c.id });
    });
    app.get<{ Params: { id: string } }>(`${base}/connections/:id`, async req => {
        const p = clientAuth(req), c = grants.get(identifier.parse(req.params.id));
        if (p.registration.id !== c.clientID || p.registration.userID !== c.userID || (isServiceAuthorization(req.headers.authorization) && p.grantID !== c.id)
            || (c.dotBinding && !isServiceAuthorization(req.headers.authorization))) throw new ApiError('NOT_FOUND', 404);
        return ok(grants.view(c));
    });
    app.get<{ Params: { id: string } }>(`${base}/connections/:id/consent`, async req => {
        const c = grants.owner(identifier.parse(req.params.id), await owner(req));
        if (grants.retired(c)) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        const worker = activeWorkers.find(w => w.id === c.workerID && w.userID === c.userID);
        return ok({ ...grants.view(c), challenge: c.challenge,
            ...(c.credentialMode === 'service-token-v1' && worker?.launchOptions?.allowCodeBuddyApproval
                && worker.launchOptions.agents.some(a => a.agent === 'codebuddy') && (!c.options || c.options.agents.some(a => a.agent === 'codebuddy'))
                ? { canEditCodeBuddyLaunch: true } : {}),
            ...(c.credentialMode === 'service-token-v1' && serviceTokens ? { serviceToken: c.dotOwnerPath && persistentDot(c)
                ? { issued: true, issuedAt: c.createdAt, expiresAt: c.expiresAt } : serviceTokens.metadata(c.id) } : {}),
            workerName: worker?.name,
            disclosure: '控制组件可见批准范围内的指令与结果；Happy 账号密钥留在用户机器。撤权不自动停止已运行任务。' });
    });
    app.post<{ Params: { id: string } }>(`${base}/connections/:id/approve`, async req => {
        const userID = await owner(req), body = approvalSchema.parse(req.body);
        const c = grants.owner(identifier.parse(req.params.id), userID);
        if (grants.retired(c)) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        if (c.scopeVersion === 3 && c.state === 'pending' && body.scopeVersion === 3 && c.digest === body.digest && c.challenge === body.challenge) {
            const worker = directoryWorker(c.workerID, userID);
            const projects = await directories.resolve(worker, userID, { workerID: worker.id, machineID: worker.machineID, directories: c.projects!.map(p => p.directory) });
            if (canonicalBody(projects) !== canonicalBody(c.projects)) throw new ApiError('PROJECT_PATH_CHANGED', 403);
        }
        return ok(grants.approve(identifier.parse(req.params.id), userID, body.digest, body.challenge, body.credentialMode, body.scopeVersion));
    });
    function revokeJobs(grantID: string) {
        for (const [jobID, job] of jobs) {
            if (job.grantID !== grantID && !(Array.isArray(job.command.catalogPeers) && job.command.catalogPeers.includes(grantID))) continue;
            clearTimeout(job.timer);
            jobs.delete(jobID);
            job.resolve(failure('GRANT_REVOKED'));
        }
    }
    app.patch<{ Params: { id: string } }>(`${base}/connections/:id`, async req => {
        const userID = await owner(req), body = connectionLabelUpdateSchema.parse(req.body);
        return ok(grants.rename(identifier.parse(req.params.id), userID, body.name));
    });
    app.post<{ Params: { id: string } }>(`${base}/connections/:id/edit`, async req => {
        const userID = await owner(req);
        if (!serviceConfig) throw new ApiError('SERVICE_TOKENS_DISABLED', 404);
        limit(`service-edit:${userID}`, 30);
        const id = identifier.parse(req.params.id), body = connectionEditSchema.parse(req.body);
        if (grants.retired(grants.owner(id, userID))) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        const expiresAt = body.expiresInMs !== undefined ? now() + body.expiresInMs : undefined;
        let scope: GrantScopeEdit | undefined;
        if (body.scopeVersion === 3) {
            if (!body.projects || !body.projectIDs || !body.selectionID) throw new ApiError('INVALID_REQUEST');
            const current = grants.owner(id, userID), worker = directoryWorker(current.workerID, userID);
            directories.consume(body.selectionID, userID, current.clientID, worker, body.projects);
            scope = { scopeVersion: 3, projectIDs: body.projectIDs, projects: body.projects };
        } else if (body.scopeVersion === 2) {
            if (!body.projectIDs || body.projectID !== undefined || body.projects !== undefined) throw new ApiError('INVALID_REQUEST');
            scope = { scopeVersion: 2, projectIDs: body.projectIDs };
        } else if (body.projectID !== undefined) {
            if (body.projectIDs !== undefined || body.projects !== undefined || body.selectionID !== undefined) throw new ApiError('INVALID_REQUEST');
            scope = { projectID: body.projectID };
        } else if (body.projectIDs !== undefined || body.projects !== undefined || body.selectionID !== undefined) throw new ApiError('INVALID_REQUEST');
        const updated = grants.edit(id, userID, { name: body.name, expiresAt, methods: body.methods, sessionIDs: body.sessionIDs,
            options: body.options, codebuddyLaunch: body.codebuddyLaunch, scope });
        if (expiresAt !== undefined) serviceTokens?.syncExpiry(id, updated.expiresAt);
        return ok(updated);
    });
    app.delete<{ Params: { id: string } }>(`${base}/connections/:id`, async req => {
        const id = identifier.parse(req.params.id), revoked = grants.revoke(id, await owner(req));
        revokeJobs(id);
        return ok(revoked);
    });
    app.delete<{ Params: { id: string } }>(`${base}/connections/:id/record`, async req => {
        const id = identifier.parse(req.params.id), userID = await owner(req);
        if (grants.owner(id, userID).dotBinding) throw new ApiError('DOT_PROJECT_MANAGED', 409);
        grants.revoke(id, userID);
        revokeJobs(id);
        ServiceTokens.delete(store, id);
        grants.delete(id, userID);
        return ok({ deleted: true });
    });
    app.get(`${base}/service-connections/options`, async req => {
        const userID = await owner(req);
        if (!serviceConfig) throw new ApiError('SERVICE_TOKENS_DISABLED', 404);
        return ok({ protocol: 1, maxGrantMs: serviceConfig.maxGrantMs, projectScopes: 1, maxProjects: MAX_SCOPE_PROJECTS, directoryScopes: 1,
            clients: serviceConfig.clients.filter(c => c.userID === userID && !grants.retiredClient(userID, c.id)).map(c => ({ id: c.id, name: c.name, fingerprint: serviceClientFingerprint(c) })),
            workers: activeWorkers.filter(w => w.userID === userID).map(w => {
                const online = workerOnline(w.id);
                return { id: w.id, name: w.name, machineID: w.machineID, methods: w.methods, projects: w.projects, online,
                    directorySelection: w.directorySelection, directoryScopes: online && directoryScopeWorkers.has(w.id) ? 1 : undefined,
                    projectScopes: online && projectScopeWorkers.has(w.id) ? 1 : undefined };
            }) });
    });
    function directoryWorker(id: string, userID: string) {
        const worker = activeWorkers.find(w => w.id === id && w.userID === userID);
        if (!worker?.directorySelection) throw new ApiError('SCOPE_DENIED', 403);
        if (!workerOnline(id)) throw new ApiError('WORKER_UNAVAILABLE', 503);
        if (!directoryScopeWorkers.has(id)) throw new ApiError('WORKER_DIRECTORY_SCOPE_UPGRADE_REQUIRED', 426);
        return worker;
    }
    function hostReadWorker(id: string, userID: string, machineID?: string) {
        const worker = activeWorkers.find(w => w.id === id && w.userID === userID && (!machineID || w.machineID === machineID));
        if (!worker) throw new ApiError('SCOPE_DENIED', 403);
        if (!workerOnline(id)) throw new ApiError('WORKER_UNAVAILABLE', 503);
        if (!hostReadWorkers.has(id)) throw new ApiError('WORKER_HOST_READ_UPGRADE_REQUIRED', 426);
        return worker;
    }
    function ownerWorker(userID: string, id: string, machineID: string) {
        const worker = hostReadWorker(id, userID, machineID);
        if (!pathWorkers.has(id)) throw new ApiError('WORKER_HOST_READ_UPGRADE_REQUIRED', 426);
        return worker;
    }
    app.get(`${base}/dot-access`, async req => {
        const userID = await owner(req);
        limit(`dot-access:${userID}`, 120);
        const scope = dotIdentity.parse(req.query);
        return ok({ userID, workers: activeWorkers.filter(w => w.userID === userID).map(w => ({
            machineID: w.machineID, name: w.name, online: workerOnline(w.id),
            ...readAccess(store, userID, { ...scope, machineID: w.machineID }),
        })) });
    });
    app.post(`${base}/dot-access`, async req => {
        const userID = await owner(req);
        limit(`dot-access-write:${userID}`, 30);
        const input = accessChange.parse(req.body);
        const worker = activeWorkers.find(w => w.machineID === input.machineID && w.userID === userID);
        if (!worker) throw new ApiError('SCOPE_DENIED', 403);
        if (readAccess(store, userID, input).revision !== input.revision) throw new ApiError('DOT_ACCESS_CHANGED', 409);
        // Validate only explicitly chosen paths. No listing, scan or task is requested.
        for (const path of input.roots ?? []) {
            const inspected = await hostRead.inspectPath(ownerWorker(userID, worker.id, input.machineID), userID, path);
            if (inspected.canonicalDirectory !== path) throw new ApiError('DOT_DIRECTORY_DENIED', 403);
        }
        if (!activeWorkers.includes(worker)) throw new ApiError('WORKER_IDENTITY_CHANGED', 403);
        return ok(writeAccess(store, userID, input));
    });
    app.post(`${base}/dot-access/clone`, async req => {
        const userID = await owner(req);
        limit(`dot-access-clone:${userID}`, 60);
        const input = accessClone.parse(req.body);
        return ok(cloneAccess(store, userID, input));
    });
    app.get(`${base}/host-read/machines`, async req => {
        const userID = await owner(req);
        limit(`host-read-machines:${userID}`, 120);
        const scope = Object.keys(req.query as object).length ? dotIdentity.parse(req.query) : undefined;
        return ok({
            userID,
            workers: activeWorkers.filter(w => w.userID === userID).map(w => ({
                id: w.id,
                name: w.name,
                machineID: w.machineID,
                online: workerOnline(w.id),
                hostReadSupported: hostReadWorkers.has(w.id),
                ownerPaths: pathWorkers.has(w.id),
                ...(scope && {
                    protocol: w.protocol,
                    projects: w.projects.map(({ id, directory }) => ({ id, directory })),
                    ...(w.projects[0]?.directory ? { defaultDirectory: w.projects[0].directory } : {}),
                    ...(w.directorySelection?.roots ? { directoryRoots: w.directorySelection.roots } : {}),
                    taskBlocker: !workerOnline(w.id) ? 'WORKER_UNAVAILABLE'
                        : limited(readAccess(store, userID, { ...scope, machineID: w.machineID })) ? 'DOT_EXECUTOR_NOT_ISOLATED'
                        : !pathWorkers.has(w.id) || !hostReadWorkers.has(w.id) ? 'WORKER_HOST_READ_UPGRADE_REQUIRED'
                        : !requiredMethods.every(m => w.methods.includes(m)) ? 'DOT_PROJECT_METHODS_UNAVAILABLE' : null,
                }),
            })),
        });
    });
    app.get(`${base}/host-read/grants`, async req => {
        const userID = await owner(req);
        limit(`host-read-grants:${userID}`, 120);
        const query = hostReadGrantListQuerySchema.parse(req.query);
        const workersByID = new Map(activeWorkers.filter(w => w.userID === userID).map(w => [w.id, w]));
        return ok({
            grants: hostRead.listGrants(userID, query).map(grant => ({
                ...grant,
                machineName: workersByID.get(grant.workerID)?.name ?? grant.machineID,
                workerOnline: workerOnline(grant.workerID),
            })),
        });
    });
    app.post<{ Params: { id: string } }>(`${base}/host-read/grants/:id/revoke`, async req => {
        const userID = await owner(req);
        limit(`host-read-grant-revoke:${userID}`, 60);
        const grantID = identifier.parse(req.params.id);
        const scope = req.body ? hostReadGrantRevokeSchema.parse(req.body) : undefined;
        const revoked = hostRead.revokeGrant(userID, grantID, scope);
        dotAudits.set(req, { workspaceId: revoked.workspaceId, dotId: revoked.dotId, grantID: revoked.id });
        return ok(revoked);
    });
    function requireDotProjects() {
        if (!serviceConfig || !options.serviceTokenMcp) throw new ApiError('DOT_PROJECT_SERVICE_UNAVAILABLE', 503);
    }
    app.get(`${base}/dot-projects/options`, async req => {
        const userID = await owner(req);
        requireDotProjects();
        const catalog = dotProjects.options(userID, workerOnline);
        return ok({ ...catalog, workers: catalog.workers.map(w => ({ ...w, ownerPaths: true })) });
    });
    // No grant, credential, session or task is created by option discovery.
    const taskOptions = taskPathSchema.omit({ grantID: true, credentialDigest: true }).extend({
        directory: taskPathSchema.shape.directory.optional(),
    });
    app.post(`${base}/dot-projects/task-options`, async req => {
        const userID = await owner(req);
        requireDotProjects();
        limit(`dot-task-options:${userID}`, 60);
        const input = taskOptions.parse(req.body);
        const worker = ownerWorker(userID, input.workerID, input.machineID);
        const access = readAccess(store, userID, input);
        if (input.directory !== undefined) assertDirectory(access, input.directory);
        if (limited(access)) throw new ApiError('DOT_EXECUTOR_NOT_ISOLATED', 403);
        if (!requiredMethods.every(m => worker.methods.includes(m))) throw new ApiError('DOT_PROJECT_METHODS_UNAVAILABLE', 403);
        const key = hash(canonicalBody([userID, input, access, worker.launchOptions ?? null]));
        let pending = previews.get(key);
        if (!pending) {
            pending = hostRead.inspectPath(worker, userID, input.directory, access, true)
                .finally(() => previews.delete(key));
            previews.set(key, pending);
        }
        const result = await pending;
        if (ownerWorker(userID, input.workerID, input.machineID) !== worker
            || readAccess(store, userID, input).revision !== access.revision) throw new ApiError('DOT_ACCESS_CHANGED', 409);
        if (input.directory !== undefined && input.directory !== result.canonicalDirectory) throw new ApiError('PROJECT_PATH_CHANGED', 403);
        if (!result.catalog) throw new ApiError('UNSUPPORTED_VERSION', 426);
        return ok({ ...input, catalog: result.catalog });
    });
    app.post(`${base}/dot-projects/task-path`, async req => {
        const userID = await owner(req);
        requireDotProjects();
        limit(`dot-task-path:${userID}`, 60);
        const input = taskPathSchema.parse(req.body);
        const worker = ownerWorker(userID, input.workerID, input.machineID);
        dotAudits.set(req, { workspaceId: input.workspaceId, dotId: input.dotId, grantID: input.grantID });
        const access = readAccess(store, userID, input);
        assertDirectory(access, input.directory);
        if (limited(access)) throw new ApiError('DOT_EXECUTOR_NOT_ISOLATED', 403);
        const { canonicalDirectory } = await hostRead.inspectPath(worker, userID, input.directory, access);
        if (input.directory !== canonicalDirectory) throw new ApiError('PROJECT_PATH_CHANGED', 403);
        const projectID = worker.projects.find(p => p.directory === canonicalDirectory)?.id ?? directoryProjectID(canonicalDirectory);
        return ok(dotProjects.taskPath(userID, worker, input, projectID));
    });
    // The authenticated workspace supplies the exact preflight snapshot. Never retire other
    // consumers of a shared registration, even if a label or directory happens to match.
    app.post(`${base}/dot-projects/retire`, async req => {
        const userID = await owner(req);
        const { entries, workspaceId, apply } = retirementSchema.parse(req.body);
        const ids = new Set(entries.map(e => e.grantID));
        if (ids.size !== entries.length) throw new ApiError('INVALID_REQUEST');
        const clients = new Set<string>();
        const batch = entries.map(row => {
            const c = grants.find(row.grantID);
            if (!c || c.userID !== userID || c.credentialMode !== 'service-token-v1' || c.dotOwnerPath
                || c.machineID !== row.machineID || c.dotBinding?.dotId !== row.dotId
                || (c.dotBinding && c.dotBinding.workspaceId !== workspaceId)
                || canonicalBody(c.projects ?? [{ id: c.projectID, directory: c.projectDirectory }]) !== canonicalBody(row.projects)
                || canonicalBody(c.methods.slice().sort()) !== canonicalBody(row.methods.slice().sort()))
                throw new ApiError('PROJECT_IDENTITY_CHANGED', 409);
            if (!c.dotBinding) clients.add(c.clientID);
            if (c.dotContinuation && !row.continuation) throw new ApiError('PROJECT_IDENTITY_CHANGED', 409);
            if (row.continuation) {
                if (!persistentDot(c) && !(c.state === 'revoked' && c.dotContinuation))
                    throw new ApiError('GRANT_REVOKED', 403);
                grants.continuation(c, 'sessions.status', now() + 60000);
            }
            return { c, continuation: row.continuation };
        });
        if (store.list<Connection>('connection:').some(c => c.userID === userID && clients.has(c.clientID)
            && c.credentialMode === 'service-token-v1' && !ids.has(c.id) && (c.state === 'approved' || c.state === 'pending')))
            throw new ApiError('PROJECT_CLIENT_IN_USE', 409);
        if ([...jobs.values()].some(j => ids.has(j.grantID) && j.timer)) throw new ApiError('PROJECT_JOB_IN_FLIGHT', 409);
        if (apply) for (const { c, continuation } of batch) {
            grants.retireProject(c, continuation);
            ServiceTokens.delete(store, c.id);
        }
        return ok({ applied: apply, count: batch.length, continuations: batch.filter(row => row.continuation).length });
    });
    // Only the current account can follow a recorded session. Never accept a create
    // command, a replacement target or a bearer on this route.
    app.post(`${base}/dot-projects/dispatch`, async (req, reply) => {
        const userID = await owner(req), input = dispatchSchema.parse(req.body);
        const { grantID, workspaceId, dotId, machineID, method, params } = input;
        limit(`dot-dispatch:${userID}`, 1200);
        const matches = activeWorkers.filter(w => w.userID === userID && w.machineID === machineID);
        if (matches.length !== 1) throw new ApiError('SCOPE_DENIED', 403);
        const worker = ownerWorker(userID, matches[0].id, machineID);
        dotAudits.set(req, { workspaceId, dotId, grantID });
        if (method === 'options.list' && !grants.find(grantID)) {
            if (taskOptionsQuerySchema.parse(params).machineID !== machineID
                || directoryRouteID(req.headers.origin ?? origin, input) !== grantID
                || (worker.projects.find(p => p.directory === input.directory)?.id ?? directoryProjectID(input.directory)) !== input.projectID)
                throw new ApiError('SCOPE_DENIED', 403);
            const result = await hostRead.inspectPath(worker, userID, input.directory, readAccess(store, userID, input), true);
            if (result.canonicalDirectory !== input.directory || ownerWorker(userID, worker.id, machineID) !== worker || !result.catalog)
                throw new ApiError('PROJECT_PATH_CHANGED', 403);
            return ok({ ...result.catalog, machineID });
        }
        if (method === 'tasks.create') {
            const body = createTaskSchema.parse(params);
            const projectID = worker.projects.find(p => p.directory === input.directory)?.id ?? directoryProjectID(input.directory);
            if (body.machineID !== machineID || body.projectID !== input.projectID || body.projectID !== projectID)
                throw new ApiError('SCOPE_DENIED', 403);
            // The signed Worker verifies realpath and sensitive roots at execution.
            const c = dotProjects.dispatch(userID, worker, input, req.headers.origin ?? origin);
            return invoke(c, { method, ...body }, true, reply);
        }
        const c = dotProjects.dispatch(userID, worker, input, req.headers.origin ?? origin);
        return follow(c, method, params, reply);
    });
    app.post(`${base}/dot-projects/follow`, async (req, reply) => {
        const userID = await owner(req), input = followSchema.parse(req.body);
        limit(`dot-session-follow:${userID}`, 240);
        const { grantID, workspaceId, dotId, method, params } = input;
        const original = grants.find(grantID);
        if (!original?.dotContinuation || original.userID !== userID || original.dotBinding?.dotId !== dotId
            || original.dotBinding.workspaceId !== workspaceId || original.machineID !== input.machineID
            || original.projects?.[0]?.directory !== input.directory || original.projects[0].id !== input.projectID)
            throw new ApiError('SCOPE_DENIED', 403);
        dotAudits.set(req, { workspaceId, dotId, grantID });
        const c = grants.forJob(grantID, method);
        return follow(c, method, params, reply);
    });
    function follow(c: Connection, method: string, params: Record<string, unknown>, reply: FastifyReply) {
        if (method === 'requests.get') return invoke(c, { method, ...mutationSchema.parse(params) }, false, reply);
        if (method === 'options.list') {
            if (taskOptionsQuerySchema.parse(params).machineID !== c.machineID) throw new ApiError('SCOPE_DENIED', 403);
            return invoke(c, { method, machineID: c.machineID }, false, reply);
        }
        const { sessionID: rawSession, ...fields } = params;
        const sessionID = identifier.parse(rawSession);
        target(c, sessionID);
        const body = method === 'sessions.send' ? sendSchema.parse(fields) : method === 'sessions.cancel' ? cancelSchema.parse(fields)
            : (method === 'sessions.logs' ? querySchema : sessionReadQuerySchema).parse(fields);
        return invoke(c, { method, sessionID, ...body }, method === 'sessions.send' || method === 'sessions.cancel', reply);
    }
    // Unbinding disables the bearer. Only the account owner may consult a
    // recorded request, without any mutation attempt, withdrawal or re-offer.
    app.post(`${base}/dot-projects/receipt`, async req => {
        const userID = await owner(req);
        requireDotProjects();
        limit(`dot-project-receipt:${userID}`, 240);
        const input = dotReceiptSchema.parse(req.body);
        const { grantID, dotId, workspaceId, requestID, method } = input;
        dotAudits.set(req, { workspaceId, dotId, grantID });
        const c = grants.dotHistory(grantID, now() + Math.min(options.timeoutMs ?? 15000, 60000));
        if (c.userID !== userID || c.dotBinding?.dotId !== dotId || c.dotBinding.workspaceId !== workspaceId) throw new ApiError('NOT_FOUND', 404);
        grants.checkMethod(c, method);
        const intent = store.get<Intent>(intentKey(c, requestID));
        if (!intent || intent.requestID !== requestID || intent.grantID !== grantID || intent.claimID === null) throw new ApiError('NOT_FOUND', 404);
        const settledRejection = method === 'requests.get' ? settledPreCreateNotSent(intent) : undefined;
        if (settledRejection) return settledRejection;
        if (method !== 'requests.get' && input.params.sessionID !== intent.sessionID) throw new ApiError('SCOPE_DENIED', 403);
        const command = method === 'requests.get' ? { version: 1, method, requestID } : { version: 1, method, ...input.params };
        const result = await dispatch(c, command, undefined, undefined, undefined, true);
        grants.dotHistory(grantID, c.expiresAt);
        if (result?.data?.sessionID && intent.sessionID && result.data.sessionID !== intent.sessionID) throw new ApiError('SCOPE_DENIED', 403);
        if (result?.data?.requestID && result.data.requestID !== requestID) throw new ApiError('SCOPE_DENIED', 403);
        return result;
    });
    app.post(`${base}/dot-projects/revoke`, async req => {
        const userID = await owner(req);
        limit(`dot-project-revoke:${userID}`, 120);
        const input = revokeDotProjectSchema.parse(req.body);
        dotAudits.set(req, { workspaceId: input.workspaceId, dotId: input.dotId, grantID: input.grantID });
        const result = dotProjects.revoke(userID, input);
        revokeJobs(input.grantID);
        return ok(result);
    });
    app.post(`${base}/service-connections/resolve-directories`, async req => {
        const userID = await owner(req);
        if (!serviceConfig) throw new ApiError('SERVICE_TOKENS_DISABLED', 404);
        limit(`directory-select:${userID}`, 30);
        const { clientID, ...input } = resolveDirectoriesSchema.extend({ clientID: identifier }).parse(req.body);
        if (grants.retiredClient(userID, clientID) || !serviceConfig.clients.some(c => c.id === clientID && c.userID === userID)) throw new ApiError('SCOPE_DENIED', 403);
        const worker = directoryWorker(input.workerID, userID);
        const projects = await directories.resolve(worker, userID, input);
        return ok(directories.issue(userID, clientID, worker, projects));
    });
    app.post(`${base}/service-connections`, async req => {
        const userID = await owner(req);
        if (!serviceConfig) throw new ApiError('SERVICE_TOKENS_DISABLED', 404);
        limit(`service-pair:${userID}`, 10);
        const parsed = serviceConnectionSchema.parse(req.body);
        const { clientID, name, ...requested } = parsed;
        if (grants.retiredClient(userID, clientID)) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        if ('expiresInMs' in requested && requested.expiresInMs > serviceConfig.maxGrantMs) throw new ApiError('SCOPE_DENIED', 403);
        // Resolve duration once against the server clock; never trust a browser's wall clock.
        const scope = 'expiresInMs' in requested
            ? (({ expiresInMs, ...bound }) => ({ ...bound, expiresAt: now() + expiresInMs }))(requested)
            : requested;
        const client = serviceConfig.clients.find(c => c.id === clientID && c.userID === userID);
        if (!client) throw new ApiError('SCOPE_DENIED', 403);
        if ('selectionID' in scope) {
            const worker = directoryWorker(scope.workerID, userID);
            if (scope.machineID !== worker.machineID) throw new ApiError('SCOPE_DENIED', 403);
            directories.consume(scope.selectionID, userID, clientID, worker, scope.projects);
            const { selectionID: _selection, ...bound } = scope;
            return ok(grants.view(grants.createService(client, bound, name)));
        }
        return ok(grants.view(grants.createService(client, scope, name)));
    });
    app.post<{ Params: { id: string } }>(`${base}/connections/:id/service-token`, async req => {
        const userID = await owner(req);
        if (!serviceTokens) throw new ApiError('SERVICE_TOKENS_DISABLED', 404);
        if (req.body !== undefined && (typeof req.body !== 'object' || req.body === null || Object.keys(req.body).length)) throw new ApiError('INVALID_REQUEST');
        limit(`service-issue:${userID}`, 10);
        return ok(serviceTokens.issue(identifier.parse(req.params.id), userID));
    });
    app.post(`${base}/workers/registrations`, async req => {
        const userID = await owner(req);
        limit(`worker-reg:${userID}`, 20);
        const enrollment = workerRegistry.create(userID, req.body);
        if (enrollment.state === 'approved' && enrollment.replacesID) grants.reconcileRegistrations();
        return ok(enrollment);
    });
    app.get(`${base}/workers/registrations`, async req => {
        const userID = await owner(req);
        return ok(workerRegistry.list(userID));
    });
    app.get<{ Params: { id: string } }>(`${base}/workers/registrations/:id`, async req => {
        const userID = await owner(req);
        return ok(workerRegistry.get(req.params.id, userID));
    });
    app.post<{ Params: { id: string } }>(`${base}/workers/registrations/:id/approve`, async req => {
        const userID = await owner(req);
        const approved = workerRegistry.approve(req.params.id, userID, req.body);
        if (approved.replacesID) grants.reconcileRegistrations();
        return ok(approved);
    });
    app.post<{ Params: { id: string } }>(`${base}/workers/registrations/:id/reject`, async req => {
        const userID = await owner(req);
        return ok(workerRegistry.reject(req.params.id, userID));
    });
    app.delete<{ Params: { id: string } }>(`${base}/workers/registrations/:id`, async req => {
        const userID = await owner(req);
        const revoked = workerRegistry.revoke(req.params.id, userID);
        const workerID = revoked.registration.id;
        lastSeen.delete(workerID);
        projectScopeWorkers.delete(workerID);
        directoryScopeWorkers.delete(workerID);
        hostReadWorkers.delete(workerID); pathWorkers.delete(workerID);
        hostRead.revokeWorker(workerID);
        for (const [jobID, job] of jobs) {
            if (job.workerID === workerID) { clearTimeout(job.timer); jobs.delete(jobID); job.resolve(failure('WORKER_UNAVAILABLE')); }
        }
        grants.reconcileRegistrations();
        return ok(revoked);
    });
    app.get('/livez', async () => ok({ live: true }));
    app.get('/readyz', async (_req, reply) => {
        try { store.list('connection:'); proofs.list('proof:'); serviceTokens?.validateStore(); if (!auditHealthy) throw new Error(); return ok({ ready: true, protocol: 1 }); }
        catch { return reply.code(503).send(failure('NOT_READY')); }
    });
    app.get(`${base}/compatibility`, async () => ok({ protocol: 1, worker: 1, core: 1, approval: 1, projectScopes: 1, directoryScopes: 1, hostRead: 1, dotPaths: 1, sendFence: 1, turnSteer: 1, readSlots: 1, workerRegistrations: 1, codexDefaultPermissions: 1, httpMcp: options.httpMcp ? 'streamable-http' : null, auth: 'ed25519-proof-v1',
        serviceTokens: serviceConfig ? { protocol: 1, maxGrantMs: serviceConfig.maxGrantMs, oneTimeDelivery: true } : null }));
    app.get(`${base}/openapi.json`, async () => openapi);
    app.get(`${base}/capabilities`, async req => { await invoke(active(req, 'machines.list'), { method: 'machines.list', limit: 1 }); return ok({ protocol: 1, auth: 'ed25519-proof-v1', worker: 1, core: 1, offlineQueue: false }); });
    app.get(`${base}/machines`, async req => invoke(active(req, 'machines.list'), { method: 'machines.list', ...querySchema.parse(req.query) }));
    app.get(`${base}/projects`, async req => {
        const c = activeConnection(req); emptyQuerySchema.parse(req.query);
        const projects = c.projects ?? [{ id: c.projectID!, directory: c.projectDirectory! }];
        return ok({ projects: projects.map(p => ({ projectID: p.id, directory: p.directory })) });
    });
    app.get(`${base}/options`, async (req, reply) => {
        const c = active(req, 'options.list'), query = taskOptionsQuerySchema.parse(req.query);
        if (query.machineID !== c.machineID) throw new ApiError('SCOPE_DENIED', 403);
        return invoke(c, { method: 'options.list', machineID: query.machineID }, false, reply);
    });
    app.get(`${base}/remote-ref`, async req => {
        const c = active(req, 'tasks.create'), query = remoteRefQuerySchema.parse(req.query);
        if (!scopeProjectIDs(c).includes(query.projectID)) throw new ApiError('SCOPE_DENIED', 403);
        return invoke(c, { method: 'projects.remote-ref', ...query });
    });
    app.get(`${base}/sessions`, async req => invoke(active(req, 'sessions.list'), { method: 'sessions.list', ...querySchema.parse(req.query) }));
    app.post(`${base}/tasks`, async (req, reply) => {
        const c = active(req, 'tasks.create');
        const raw = req.body as { execution?: unknown; requestID?: unknown } | null;
        const retiredCode = retiredExecutionError(raw?.execution);
        const parsedID = retiredCode ? identifier.safeParse(raw?.requestID) : undefined;
        const historical = Boolean(retiredCode && parsedID?.success && store.get<Intent>(intentKey(c, parsedID.data)));
        if (retiredCode && !historical)
            throw new ApiError(retiredCode, 409);
        const body = (historical ? createTaskSchema.extend({ execution: storedExecutionSchema }) : createTaskSchema).parse(raw);
        if (body.machineID !== c.machineID || !scopeProjectIDs(c).includes(body.projectID)) throw new ApiError('SCOPE_DENIED', 403);
        const result = await invoke(c, { method: 'tasks.create', requestID: body.requestID, machineID: c.machineID, projectID: body.projectID,
            ...(body.title ? { title: body.title } : {}), ...(body.options ? { options: body.options } : {}), ...(body.execution ? { execution: body.execution } : {}) }, true, reply);
        return reply.code(result?.ok ? 200 : result?.error?.code === 'OPTION_DENIED' ? 403 : result?.dispatch === 'not_sent' ? (preCreateRefusal(result?.error?.code) ? 409 : 503) : result?.error?.code === 'UNAVAILABLE_OR_UNKNOWN' ? 202 : 400).send(result);
    });
    for (const [suffix, methodName] of [['messages', 'sessions.send'], ['cancel', 'sessions.cancel']] as const) {
        app.post<{ Params: { id: string } }>(`${base}/sessions/:id/${suffix}`, async (req, reply) => {
            const c = active(req, methodName), sessionID = identifier.parse(req.params.id); target(c, sessionID);
            const body = methodName === 'sessions.send' ? sendSchema.parse(req.body) : cancelSchema.parse(req.body);
            const result = await invoke(c, { method: methodName, sessionID, ...body }, true, reply);
            return reply.code(result?.ok ? 200 : result?.dispatch === 'not_sent' ? 503 : result?.error?.code === 'UNAVAILABLE_OR_UNKNOWN' ? 202 : 400).send(result);
        });
    }
    for (const [suffix, methodName] of [['status', 'sessions.status'], ['events', 'sessions.logs'], ['result', 'sessions.result']] as const) {
        const query = methodName === 'sessions.logs' ? querySchema : sessionReadQuerySchema;
        app.get<{ Params: { id: string } }>(`${base}/sessions/:id/${suffix}`, async req => {
            const c = active(req, methodName), sessionID = identifier.parse(req.params.id); target(c, sessionID);
            return invoke(c, { method: methodName, sessionID, ...query.parse(req.query) });
        });
    }
    app.get<{ Params: { id: string } }>(`${base}/tasks/:id`, async req => {
        const c = active(req, 'sessions.status'), taskID = identifier.parse(req.params.id);
        const intent = store.get<Intent>(intentKey(c, taskID));
        if (!intent || intent.method !== 'tasks.create') throw new ApiError('NOT_FOUND', 404);
        return invoke(c, { method: 'sessions.status', taskID, ...querySchema.parse(req.query) });
    });
    app.get<{ Params: { id: string } }>(`${base}/requests/:id`, async (req, reply) => {
        const c = active(req, 'requests.get'), requestID = identifier.parse(req.params.id);
        const result = await invoke(c, { method: 'requests.get', requestID }, false, reply);
        if (result?.ok === false && result?.dispatch === 'not_sent' && preCreateRefusal(result?.error?.code))
            return reply.code(409).send(result);
        return result;
    });
    app.post(`${base}/worker/poll`, async (req, reply) => {
        const p = await workerProof(req), registration = p.registration as WorkerRegistration;
        reply.header('x-happy-proof-ms', p.proofMs);
        if ((req.body as any)?.protocol !== 1 || registration.protocol !== 1) throw new ApiError('UNSUPPORTED_PROTOCOL', 426);
        const body = workerPollSchema.parse(req.body);
        lastSeen.set(registration.id, now());
        if (body.projectScopes === 1) projectScopeWorkers.add(registration.id); else projectScopeWorkers.delete(registration.id);
        if (body.directoryScopes === 1 && registration.directorySelection) directoryScopeWorkers.add(registration.id); else directoryScopeWorkers.delete(registration.id);
        if (body.dotPaths === 1) pathWorkers.add(registration.id); else pathWorkers.delete(registration.id);
        if (body.hostRead === 1) hostReadWorkers.add(registration.id); else hostReadWorkers.delete(registration.id);
        if (body.busy) return ok(null);
        if (!body.readSlot && body.directoryScopes === 1) { const selection = directories.poll(registration.id); if (selection) return ok(selection); }
        if (!body.readSlot && body.hostRead === 1) { const hrJob = hostRead.poll(registration.id, body.dotPaths === 1); if (hrJob) return ok(hrJob); }
        for (const [id, job] of jobs) if (job.deadline + 120000 < now()) {
            clearTimeout(job.timer); jobs.delete(id);
            job.resolve(!job.delivered && job.intent ? unsent(job.intent) : unknown());
        }
        // Serialize only supplements for the same original send. Re-offer its existing
        // claim first. The original running task and unrelated sessions stay independent.
        const steering = new Set<string>();
        // A coalesced settings read can otherwise sit behind many background
        // receipt reads. Only prioritize its first offer, never the receipt slot.
        const waiting = [...jobs.values()];
        const interactive = body.readSlot === 'receipt' ? undefined : waiting.find(j =>
            j.workerID === registration.id && j.command.ownerCatalog === true && !j.delivered && j.deadline > now());
        const job = interactive ?? waiting.find(j => {
            if (j.workerID !== registration.id || j.deadline <= now() || body.sendFence !== 1 && j.intent?.fingerprint.startsWith(fencedSend)) return false;
            if (body.readSlot && j.command.method !== 'requests.get'
                && !(body.readSlot === 'status' && (j.command.method === 'sessions.status'
                    || j.command.method === 'options.list'))) return false;
            if (j.command.method === 'sessions.send' && j.command.sendRequestID) {
                const key = j.grantID + ':' + j.command.sendRequestID;
                if (steering.has(key)) return false;
                steering.add(key);
            }
            return !j.delivered || (!j.acked && (j.offeredAt ?? 0) + offerRetryMs <= now());
        });
        if (!job) return ok(null);
        try { jobGrant(job); } catch (error) {
            if (!(error instanceof ApiError) || !['GRANT_REVOKED', 'GRANT_EXPIRED', 'GRANT_NOT_APPROVED', 'DOT_EXECUTOR_NOT_ISOLATED', 'DOT_DIRECTORY_DENIED'].includes(error.code)) throw error;
            jobs.delete(job.id); clearTimeout(job.timer); job.resolve(failure(error.code)); return ok(null);
        }
        if (job.command.method === 'sessions.send' && job.command.sendRequestID && body.turnSteer !== 1) {
            // An older process can still be polling during a rolling handoff.
            if (job.delivered) return ok(null);
            jobs.delete(job.id); clearTimeout(job.timer); job.resolve(failure('WORKER_STEER_UPGRADE_REQUIRED')); return ok(null);
        }
        const selected = jobGrant(job);
        if (selected.scopeVersion === 3 && (selected.dotOwnerPath ? body.dotPaths : body.directoryScopes) !== 1) {
            jobs.delete(job.id); clearTimeout(job.timer); job.resolve(failure('WORKER_DIRECTORY_SCOPE_UPGRADE_REQUIRED')); return ok(null);
        }
        if (grants.get(job.grantID).scopeVersion !== undefined && body.projectScopes !== 1) {
            jobs.delete(job.id); clearTimeout(job.timer); job.resolve(failure('WORKER_PROJECT_SCOPE_UPGRADE_REQUIRED')); return ok(null);
        }
        if (job.intent) {
            const key = intentKey(grants.get(job.grantID), job.intent.requestID);
            try {
                const current = store.get<Intent>(key);
                if (!current || (current.claimID !== null && current.claimID !== job.id) || current.fingerprint !== job.intent.fingerprint)
                    throw new ApiError('STORE_UNAVAILABLE', 503);
                // The Worker can see the command only after its claim is durable. A re-offer of
                // the same job already has that claim; never replace it with a new job ID.
                if (current.claimID === null) {
                    // Never promote a legacy claim on re-offer. The prefix also
                    // prevents an older gateway from issuing a retry on downgrade.
                    if (current.method === 'sessions.send' && !current.supplement && body.sendFence === 1 && current.fingerprint.startsWith('claim-v1:')) {
                        current.fingerprint = fencedSend + current.fingerprint.slice('claim-v1:'.length);
                        job.intent.fingerprint = current.fingerprint;
                    }
                    current.claimID = job.id;
                    store.set(key, current);
                }
                if (current.fingerprint.startsWith(fencedSend) && current.sessionID) {
                    job.sendAttempt = { id: job.id, sessionID: current.sessionID, digest: current.fingerprint.slice(fencedSend.length), previous: current.closedSendAttempt ?? null };
                }
            } catch (error) {
                clearTimeout(job.timer); jobs.delete(job.id); job.resolve(unknown());
                throw error;
            }
            job.intent.claimID = job.id;
        }
        if (job.timing) {
            job.timing.claimedAt ??= performance.now();
            timings.set(req, job.timing);
        }
        if (job.delivered) job.reoffered = true;
        job.delivered = true;
        job.offeredAt = now();
        return ok({ id: job.id, workerID: job.workerID, grantID: job.grantID, command: job.command, createAttempt: job.createAttempt, sendAttempt: job.sendAttempt, deadline: job.deadline });
    });
    app.post(`${base}/worker/directory-check`, async req => {
        const p = await workerProof(req), id = workerCheckSchema.parse(req.body).jobID;
        return ok(directories.check(p.registration as WorkerRegistration, id).job);
    });
    app.post(`${base}/worker/directory-result`, async req => {
        const p = await workerProof(req); directories.result(p.registration as WorkerRegistration, req.body); return ok({ accepted: true });
    });
    app.post(`${base}/worker/host-read/check`, async req => {
        const p = await workerProof(req), id = workerHostReadCheckSchema.parse(req.body).jobID;
        const checked = hostRead.checkWorkerJob(p.registration as WorkerRegistration, id);
        // Keep data.job identical for older Workers; pass Control's launchOptions alongside it like /worker/check.
        return {
            ...ok(checked),
            ...(checked.job.command.catalogPolicyDigest
                ? { launchOptions: (p.registration as WorkerRegistration).launchOptions ?? null }
                : {}),
        };
    });
    app.post(`${base}/worker/host-read/result`, async req => {
        const p = await workerProof(req);
        hostRead.reportResult(p.registration as WorkerRegistration, req.body);
        return ok({ accepted: true });
    });
    // Only authenticated Workers see the host ceiling. Keep the grant wire shape for older Workers.
    const workerGrant = (c: Connection, registration: Registration) => {
        const access = c.dotBinding && (!c.dotOwnerPath || c.dotCredentialDigest) ? readAccess(store, c.userID, { ...c.dotBinding, machineID: c.machineID }) : undefined;
        return { ...ok({ ...withoutCredential(c), ...(access?.revision && { dotAccessRevision: access.revision }),
            ...(access && limited(access) && { dotReceiptOnly: true }) }),
            launchOptions: (registration as WorkerRegistration).launchOptions ?? null };
    };
    // Queue authorization outlives the short-lived transport job, never the grant.
    app.post(`${base}/worker/authorize`, async req => {
        const p = await workerProof(req), { grantID, observe } = workerAuthorizeSchema.parse(req.body);
        let c: Connection;
        if (grants.find(grantID)?.dotContinuation) {
            // Queue submission compares two fresh checks byte for byte. Use one bounded
            // window for their projection. The Worker still reauthorizes on every execution.
            const windowMs = 3600000;
            c = grants.forJob(grantID, observe ? 'sessions.status' : 'sessions.send', observe?.deadline ?? (Math.floor(now() / windowMs) + 2) * windowMs);
            if (observe) c = { ...c, methods: c.methods.filter(m => m === 'requests.get' || m === 'sessions.status') };
        } else if (observe && grants.get(grantID).state === 'approved') {
            const live = grants.active(grantID, undefined, 'sessions.status');
            c = { ...live, expiresAt: Math.min(live.expiresAt, observe.deadline),
                methods: live.methods.filter(m => m === 'requests.get' || m === 'sessions.status') };
        } else c = observe ? grants.dotHistory(grantID, observe.deadline, true) : grants.active(grantID);
        if (observe) {
            const intent = store.get<Intent>(intentKey(c, observe.requestID));
            if (observe.deadline > now() + 120000 || !intent || intent.grantID !== grantID || intent.requestID !== observe.requestID
                || intent.method !== 'sessions.send' || intent.sessionID !== observe.sessionID || intent.claimID === null)
                throw new ApiError('SCOPE_DENIED', 403);
        }
        if (c.workerID !== p.registration.id || c.userID !== p.registration.userID) throw new ApiError('SCOPE_DENIED', 403);
        return workerGrant(c, p.registration);
    });
    app.post(`${base}/worker/check`, async req => {
        const p = await workerProof(req), id = workerCheckSchema.parse(req.body).jobID, job = jobs.get(id);
        if (!job || job.workerID !== p.registration.id || !job.delivered) throw new ApiError('JOB_UNAVAILABLE', 403);
        const c = jobGrant(job);
        if (c.userID !== p.registration.userID || c.workerID !== p.registration.id) throw new ApiError('SCOPE_DENIED', 403);
        if (job.command.method !== 'sessions.send') job.acked = true;
        if (job.command.ownerCatalog && job.timing) timings.set(req, job.timing);
        const checked = workerGrant(c, p.registration);
        if (!job.command.ownerCatalog || !Array.isArray(job.command.catalogPeers)) return checked;
        const catalogPeers = job.command.catalogPeers.map(id => {
            const peer = grants.active(id);
            if (peer.userID !== c.userID || peer.workerID !== c.workerID || peer.machineID !== c.machineID)
                throw new ApiError('SCOPE_DENIED', 403);
            checkWorkerScope(peer);
            grants.checkMethod(peer, 'options.list');
            grants.checkMethod(peer, 'tasks.create');
            return withoutCredential(peer);
        });
        return { ...checked, catalogPeers };
    });
    app.post(`${base}/worker/result`, { bodyLimit: 32 * 1024 * 1024 }, async req => {
        const p = await workerProof(req), body = workerResultSchema.parse(req.body), job = jobs.get(body.jobID);
        if (!job || job.workerID !== p.registration.id || !job.delivered) throw new ApiError('JOB_UNAVAILABLE', 403);
        jobGrant(job);
        const result = projectJobResponse(body.result, job);
        if (job.command.ownerCatalog !== true && result.data && typeof result.data === 'object') {
            delete (result.data as Record<string, unknown>).management;
        }
        // Gateway alone certifies dispatch:'not_sent' for proven pre-admission refusals.
        delete result.dispatch;
        if (job.command.method === 'sessions.send' && !boundSendReceipt(job.grantID, job.command, result)) {
            // Check or result transport can fail on either side of enqueue. A fault
            // is not an admission receipt. A definitive pre-admission refusal may
            // settle only the single offer; after a re-offer another attempt may win.
            const code = (result.error as { code?: string } | undefined)?.code;
            if (result.ok !== false || job.reoffered || !code || !sendPreAdmissionRefusals.has(code))
                return ok({ accepted: true });
            if (code === 'QUEUE_CAPACITY_EXCEEDED') result.dispatch = 'not_sent';
        }
        if (job.command.method === 'tasks.create' && !job.reoffered && isDeterministicPreCreateNotSent(job.command, result)) {
            const requestID = typeof job.command.requestID === 'string' ? job.command.requestID : undefined;
            const key = requestID ? `intent:${job.grantID}:${requestID}` : undefined;
            const record = key ? store.get<Intent>(key) : null;
            if (key && record && record.method === 'tasks.create' && record.requestID === requestID
                && record.grantID === job.grantID && record.claimID === job.id && !record.sessionID && record.state === 'unknown') {
                record.state = 'not_sent';
                record.errorCode = (result.error as { code: string }).code;
                store.set(key, record);
                result.dispatch = 'not_sent';
                result.requestID = requestID;
            }
        }
        const attempt = job.createAttempt;
        const closed = (body.result as { closedCreate?: unknown }).closedCreate;
        if (job.command.method === 'requests.get' && attempt && closed
            && canonicalBody(closed) === canonicalBody(attempt)) Object.defineProperty(result, verifiedWithdrawal, { value: attempt.id });
        const closedSend = (body.result as { closedSend?: unknown }).closedSend;
        if (job.command.method === 'requests.get' && job.sendAttempt && closedSend
            && canonicalBody(closedSend) === canonicalBody(job.sendAttempt)) Object.defineProperty(result, verifiedWithdrawal, { value: job.sendAttempt.id });
        if (job.timing) {
            job.timing.reportedAt = performance.now();
            timings.set(req, job.timing);
        }
        clearTimeout(job.timer); jobs.delete(job.id); job.resolve(result); return ok({ accepted: true });
    });
    app.addHook('onClose', async () => { for (const job of jobs.values()) { clearTimeout(job.timer); job.resolve(failure('UNAVAILABLE_OR_UNKNOWN')); } jobs.clear(); createdSessions.clear(); directories.close(); directoryScopeWorkers.clear(); hostRead.close(); hostReadWorkers.clear(); lastSeen.clear(); projectScopeWorkers.clear(); unlock(); });
    return { app, grants, store, authenticateService };
}
