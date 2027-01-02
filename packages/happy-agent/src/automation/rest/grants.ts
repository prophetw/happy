import { randomUUID } from 'node:crypto';
import { hash } from '../journal';
import { canonicalBody, serviceClientFingerprint } from './auth';
import { ApiError, checkBoundProjects, checkScopeProjects, scopeSchema, serviceScopeSchema, MAX_SERVICE_GRANT_MS, type Connection, type Registration, type ServiceClientRegistration, type Scope, type WorkerRegistration } from './schema';
import { policyForCodeBuddyApproval, validateGrantOptions } from './options';
import { assertExecutor, assertReceiptAccess, rememberGrantRevocation } from './dotAccess';
import { MetadataStore } from './store';

export type GrantScopeEdit = { projectID: string } | { scopeVersion: 2; projectIDs: string[] } | { scopeVersion: 3; projectIDs: string[]; projects: { id: string; directory: string }[] };

export function dotClient(userID: string, binding: NonNullable<Connection['dotBinding']>): ServiceClientRegistration {
    return { userID, id: 'dot_' + hash(canonicalBody([userID, binding.workspaceId, binding.dotId])),
        name: 'Dot', generation: 'managed_v1' };
}

export function withoutCredential(c: Connection) {
    const { dotContinuation: _continuation, dotCredentialDigest: _digest, dotRenewal: _receipt, dotPersistent: _persistent, dotSourceBinding: _source, dotDetached: _detached, ...grant } = c;
    return grant;
}
export type GrantEdit = {
    name?: string; expiresAt?: number; methods?: Scope['methods']; sessionIDs?: string[];
    options?: Connection['options']; scope?: GrantScopeEdit;
    codebuddyLaunch?: Partial<NonNullable<Connection['codebuddyLaunch']>> & { updateAgentLimit?: true };
};

function retirementKey(userID: string, clientID: string) {
    return 'dot-retired-client:' + hash(canonicalBody([userID, clientID]));
}

export function persistentDot(c: Connection) {
    return c.state === 'approved' && c.dotPersistent === true && !!c.dotBinding && c.credentialMode === 'service-token-v1'
        && typeof c.dotCredentialDigest === 'string' && /^[a-f0-9]{64}$/.test(c.dotCredentialDigest);
}

type ManagedGrant = {
    id: string; binding: NonNullable<Connection['dotBinding']>; credentialDigest: string;
    persistent: true; ownerPath: true;
};

// Only this binding survives restart. Keep the original queue identity on the
// signed Worker wire, without issuing a service token or storing a lease.
export type DotTarget = Pick<Connection, 'id' | 'userID' | 'workerID' | 'machineID' | 'workerFingerprint' | 'methods'
    | 'dotAccessRevision' | 'dotDetached'> & {
    dotBinding: NonNullable<Connection['dotBinding']>;
    project: { id: string; directory: string };
    state: 'approved' | 'revoked';
};

export function targetFrom(c: Connection): DotTarget {
    if (!c.dotBinding || !c.dotOwnerPath || c.projects?.length !== 1 || c.sessionIDs.length
        || c.options || c.codebuddyLaunch || (c.state !== 'approved' && c.state !== 'revoked'))
        throw new ApiError('SCOPE_DENIED', 403);
    const { id, userID, workerID, machineID, workerFingerprint, methods, dotBinding, state } = c;
    return { id, userID, workerID, machineID, workerFingerprint, methods, dotBinding, state, project: c.projects[0],
        ...(c.dotAccessRevision && { dotAccessRevision: c.dotAccessRevision }), ...(c.dotDetached && { dotDetached: true }) };
}

export class Grants {
    constructor(readonly store: MetadataStore, readonly workers: WorkerRegistration[], private now = Date.now, private maxGrantMs = 3600000, private clients?: Registration[],
        private serviceClients: ServiceClientRegistration[] = [], private maxServiceGrantMs = MAX_SERVICE_GRANT_MS) {}
    create(client: Registration, input: unknown): Connection {
        return this.createBound(client, input, hash(client.publicKey), this.maxGrantMs);
    }
    // Independent registered backend clients and signed device pairs are not Dot project clients.
    retiredClient(userID: string, clientID: string) {
        return this.store.get(retirementKey(userID, clientID)) === true;
    }
    retired(c: Connection) {
        return c.credentialMode === 'service-token-v1' && !c.dotOwnerPath
            && (!!c.dotBinding || this.retiredClient(c.userID, c.clientID));
    }
    createService(client: ServiceClientRegistration, input: unknown, name?: string): Connection {
        if (this.retiredClient(client.userID, client.id)) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        return this.createBound(client, input, serviceClientFingerprint(client), this.maxServiceGrantMs, 'service-token-v1', name);
    }
    createDot(userID: string, binding: NonNullable<Connection['dotBinding']>, id: string, credentialDigest: string, input: unknown, selection: { persistent: true; ownerPath: true }) {
        const client = dotClient(userID, binding);
        return this.createBound(client, input, serviceClientFingerprint(client), this.maxServiceGrantMs, 'service-token-v1',
            undefined, { id, binding, credentialDigest, ...selection });
    }
    private createBound(client: Registration | ServiceClientRegistration, input: unknown, clientFingerprint: string, maxGrantMs: number,
        credentialMode?: 'service-token-v1', name?: string,
        dot?: ManagedGrant): Connection {
        const parsed = (credentialMode ? serviceScopeSchema : scopeSchema).parse(input), now = this.now();
        const scope = 'projectIDs' in parsed ? { ...parsed, projectIDs: [...parsed.projectIDs].sort(), ...('projects' in parsed ? { projects: [...parsed.projects].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) } : {}) } : parsed;
        const worker = this.workers.find(w => w.id === scope.workerID && w.userID === client.userID);
        if (!worker || scope.expiresAt > now + maxGrantMs) throw new ApiError('SCOPE_DENIED', 403);
        const projects = checkScopeProjects(scope, worker, now, dot?.ownerPath === true);
        // A grant can only narrow the worker's owner-configured launch allowlist.
        if (!validateGrantOptions(scope.options, policyForCodeBuddyApproval(worker.launchOptions, undefined))) throw new ApiError('SCOPE_DENIED', 403);
        // Pairing clients predate dynamic per-connection model consent. Only the owner edit accepts it.
        if (scope.options?.agents.some(row => row.modelSource)) throw new ApiError('SCOPE_DENIED', 403);
        const binding = 'projectIDs' in scope ? { projects: projects.map(p => ({ id: p.id, directory: p.directory })) } : { projectDirectory: projects[0].directory };
        const workerFingerprint = hash(worker.publicKey);
        const externalIdentity = 'externalIdentity' in client ? client.externalIdentity : undefined;
        const connection: Connection = { ...scope, ...binding, ...(name ? { name } : {}), id: randomUUID(), clientID: client.id, userID: client.userID, workerFingerprint,
            ...(externalIdentity ? { externalIdentity } : {}), ...(credentialMode ? { credentialMode } : {}),
            clientName: client.name, clientFingerprint, state: 'pending', createdAt: now, pendingUntil: Math.min(now + 300000, scope.expiresAt),
            challenge: randomUUID(), digest: hash(canonicalBody({ scope, clientID: client.id, userID: client.userID, clientFingerprint, workerFingerprint, ...binding, externalIdentity, ...(credentialMode ? { credentialMode } : {}) })) };
        if (dot) {
            connection.id = dot.id;
            connection.dotBinding = dot.binding;
            connection.dotCredentialDigest = dot.credentialDigest;
            if (dot.persistent) connection.dotPersistent = true;
            if (dot.ownerPath) connection.dotOwnerPath = true;
            connection.state = 'approved';
            // The gateway owns an exclusive store lock. There is no await between the
            // absence check and atomic replacement, including the credential digest.
            if (this.find(dot.id)) throw new ApiError('REQUEST_ID_CONFLICT', 409);
            this.persist(connection);
        } else if (!this.store.claim(`connection:${connection.id}`, connection)) throw new ApiError('STORE_UNAVAILABLE', 503);
        return connection;
    }
    ownerConnections(userID: string) {
        return [...this.store.list<Connection>('connection:'), ...this.store.list<Connection>('dot-grant:')]
            .filter(c => c.userID === userID && !this.retired(c));
    }
    private projectTarget(target: DotTarget): Connection {
        const { project, ...identity } = target;
        const client = dotClient(identity.userID, identity.dotBinding);
        // Identical within a check window for the Worker's double authorization.
        const hour = 3600000;
        return { ...identity, clientID: client.id, clientName: client.name, clientFingerprint: serviceClientFingerprint(client),
            credentialMode: 'service-token-v1', scopeVersion: 3, dotOwnerPath: true,
            projectIDs: [project.id], projects: [project], sessionIDs: [],
            expiresAt: (Math.floor(this.now() / hour) + 2) * hour, createdAt: 0, pendingUntil: 0, digest: '', challenge: '' };
    }
    registerTarget(target: DotTarget) {
        const view = this.projectTarget(target);
        const worker = this.workers.find(w => w.userID === view.userID && w.id === view.workerID);
        if (!worker || hash(worker.publicKey) !== view.workerFingerprint) throw new ApiError('SCOPE_DENIED', 403);
        checkBoundProjects(view, worker, this.now());
        if (this.find(view.id) || !this.store.claim('dot-target:' + view.id, target)) throw new ApiError('REQUEST_ID_CONFLICT', 409);
        return view;
    }
    find(id: string) {
        const target = this.store.get<DotTarget>('dot-target:' + id);
        if (target) return this.projectTarget(target);
        return this.store.get<Connection>(`connection:${id}`) ?? this.store.get<Connection>(`dot-grant:${id}`);
    }
    private persist(c: Connection) {
        if (c.dotOwnerPath && this.store.get('dot-target:' + c.id)) {
            this.store.set('dot-target:' + c.id, targetFrom(c));
            return;
        }
        // Older gateways own only connection: records. They must never reconcile
        // an unknown managed Dot identity as a revoked external registration.
        this.store.set(c.dotBinding ? `dot-grant:${c.id}` : `connection:${c.id}`, c);
    }
    get(id: string): Connection {
        const c = this.find(id);
        if (!c) throw new ApiError('NOT_FOUND', 404);
        this.expire(c);
        return c;
    }
    private expire(c: Connection) {
        if (!persistentDot(c) && c.state !== 'revoked' && c.state !== 'expired' && (this.now() >= c.expiresAt || (c.state === 'pending' && this.now() >= c.pendingUntil))) {
            c.state = 'expired'; this.persist(c);
        }
    }
    private invalidate(c: Connection, code: string): never {
        c.state = 'revoked'; this.persist(c); throw new ApiError(code, 403);
    }
    private checkClient(c: Connection) {
        if (c.credentialMode === 'service-token-v1') {
            const client = c.dotBinding ? dotClient(c.userID, c.dotBinding)
                : this.serviceClients.find(client => client.id === c.clientID && client.userID === c.userID);
            if (!client || client.id !== c.clientID || serviceClientFingerprint(client) !== c.clientFingerprint) this.invalidate(c, 'CLIENT_IDENTITY_CHANGED');
        } else {
            const client = this.clients?.find(client => client.id === c.clientID && client.userID === c.userID);
            if (this.clients && (!client || hash(client.publicKey) !== c.clientFingerprint || canonicalBody(client.externalIdentity) !== canonicalBody(c.externalIdentity))) this.invalidate(c, 'CLIENT_IDENTITY_CHANGED');
        }
    }
    owner(id: string, userID: string) {
        const c = this.get(id); if (c.userID !== userID) throw new ApiError('NOT_FOUND', 404); return c;
    }
    approve(id: string, userID: string, digest: string, challenge: string, credentialMode?: 'service-token-v1', scopeVersion?: 2 | 3) {
        const c = this.owner(id, userID), now = this.now();
        if (this.retired(c)) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        if (c.state === 'expired') throw new ApiError('CONNECTION_EXPIRED', 403);
        if (c.state !== 'pending') throw new ApiError('APPROVAL_REPLAY', 409);
        if (now >= c.pendingUntil || now >= c.expiresAt) throw new ApiError('CONNECTION_EXPIRED', 403);
        if (c.credentialMode !== credentialMode) throw new ApiError(c.credentialMode ? 'SERVICE_TOKEN_APPROVAL_UPGRADE_REQUIRED' : 'APPROVAL_BINDING_MISMATCH', c.credentialMode ? 426 : 409);
        if (c.scopeVersion !== scopeVersion) throw new ApiError(c.scopeVersion ? 'PROJECT_SCOPE_APPROVAL_UPGRADE_REQUIRED' : 'APPROVAL_BINDING_MISMATCH', c.scopeVersion ? 426 : 409);
        if (c.digest !== digest || c.challenge !== challenge) throw new ApiError('APPROVAL_BINDING_MISMATCH', 409);
        this.checkClient(c);
        const worker = this.workers.find(w => w.id === c.workerID && w.userID === userID);
        if (!worker || hash(worker.publicKey) !== c.workerFingerprint) throw new ApiError('WORKER_IDENTITY_CHANGED', 403);
        checkBoundProjects(c, worker, now);
        c.state = 'approved'; this.persist(c); return this.view(c);
    }
    revoke(id: string, userID: string, detach = false) {
        const c = this.owner(id, userID);
        if (this.retired(c)) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        // Repeating an unbind can never convert an explicit revocation into read access.
        if (detach && c.dotBinding && c.state === 'approved') c.dotDetached = true;
        if (!detach && (c.state !== 'revoked' || c.dotDetached)) {
            delete c.dotDetached;
            rememberGrantRevocation(this.store, c);
        }
        c.state = 'revoked'; this.persist(c); return this.view(c);
    }
    /** Display-only label; editing it must not touch the approval digest or granted scope. */
    rename(id: string, userID: string, name: string) {
        const c = this.owner(id, userID), label = name.trim();
        if (c.dotOwnerPath) throw new ApiError('DOT_PROJECT_MANAGED', 409);
        if (this.retired(c)) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        if (label) c.name = label; else delete c.name;
        this.persist(c); return this.view(c);
    }
    /**
     * Owner in-place renewal and scope edit of an approved service grant on the
     * same worker/machine/client. The delivered bearer keeps working; the caller
     * syncs the token record expiry. The result is revalidated like an execution.
     */
    edit(id: string, userID: string, update: GrantEdit) {
        const c = this.owner(id, userID), now = this.now();
        if (this.retired(c)) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        if (c.dotBinding) throw new ApiError('DOT_PROJECT_MANAGED', 409);
        if (c.credentialMode !== 'service-token-v1') throw new ApiError('SERVICE_TOKEN_MODE_REQUIRED', 403);
        if (c.state !== 'approved') throw new ApiError('CONNECTION_NOT_APPROVED', 409);
        const worker = this.workers.find(w => w.id === c.workerID && w.userID === userID);
        if (!worker || hash(worker.publicKey) !== c.workerFingerprint) throw new ApiError('WORKER_IDENTITY_CHANGED', 403);
        if (update.name !== undefined) { const label = update.name.trim(); if (label) c.name = label; else delete c.name; }
        if (update.expiresAt !== undefined) {
            if (!Number.isSafeInteger(update.expiresAt) || update.expiresAt <= now || update.expiresAt > now + this.maxServiceGrantMs) throw new ApiError('SCOPE_DENIED', 403);
            c.expiresAt = update.expiresAt;
        }
        if (update.methods !== undefined) c.methods = [...update.methods];
        if (update.sessionIDs !== undefined) c.sessionIDs = [...update.sessionIDs];
        if (update.options !== undefined) c.options = update.options;
        if (update.codebuddyLaunch !== undefined) {
            const { updateAgentLimit, ...changes } = update.codebuddyLaunch;
            const approval = { machineModels: false, bypassPermissions: false, ...c.codebuddyLaunch, ...changes };
            const { machineModels, bypassPermissions } = approval;
            if (machineModels || bypassPermissions) {
                if (!worker.launchOptions?.allowCodeBuddyApproval || !worker.launchOptions.agents.some(a => a.agent === 'codebuddy')
                    || (c.options && !c.options.agents.some(a => a.agent === 'codebuddy'))) throw new ApiError('SCOPE_DENIED', 403);
                c.codebuddyLaunch = approval;
            } else delete c.codebuddyLaunch;
            const limit = c.options?.agents.find(row => row.agent === 'codebuddy');
            if (updateAgentLimit && limit) {
                if (changes.machineModels !== undefined) {
                    limit.models = [];
                    if (changes.machineModels) limit.modelSource = 'machine'; else delete limit.modelSource;
                }
                if (changes.bypassPermissions !== undefined) {
                    limit.permissionModes = limit.permissionModes.filter(mode => mode !== 'bypassPermissions');
                    if (changes.bypassPermissions) limit.permissionModes.push('bypassPermissions');
                }
            }
        }
        if (update.scope !== undefined) {
            const scope = update.scope;
            if ('projectID' in scope) {
                delete c.scopeVersion; delete c.projectIDs; delete c.projects;
                c.projectID = scope.projectID;
            } else {
                c.scopeVersion = scope.scopeVersion;
                c.projectIDs = [...scope.projectIDs].sort();
                delete c.projectID; delete c.projectDirectory;
                if (scope.scopeVersion === 3) {
                    c.projects = [...scope.projects].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map(p => ({ ...p }));
                    c.sessionIDs = [];
                } else delete c.projects;
            }
        }
        // Validate the resulting grant exactly the way execution does, then re-freeze the binding.
        const projects = checkScopeProjects(c, worker, now);
        if (!validateGrantOptions(c.options, policyForCodeBuddyApproval(worker.launchOptions, c.codebuddyLaunch))) throw new ApiError('SCOPE_DENIED', 403);
        if (c.scopeVersion === 2 || c.scopeVersion === 3) {
            if (projects.length !== c.projectIDs!.length || projects.some((p, i) => p.id !== c.projectIDs![i])) throw new ApiError('SCOPE_DENIED', 403);
            c.projects = projects.map(p => ({ id: p.id, directory: p.directory }));
        } else c.projectDirectory = projects[0].directory;
        this.persist(c); return this.view(c);
    }
    delete(id: string, userID: string) {
        const c = this.owner(id, userID);
        if (this.retired(c)) throw new ApiError('PROJECT_ACCESS_RETIRED', 410);
        if (c.dotBinding) throw new ApiError('DOT_PROJECT_MANAGED', 409);
        if (c.state !== 'revoked') throw new ApiError('CONNECTION_NOT_REVOKED', 409);
        this.store.delete(`connection:${id}`);
    }
    active(id: string, clientID?: string, method?: string) {
        const c = this.get(id);
        if (this.retired(c)) throw new ApiError('GRANT_REVOKED', 403);
        if (clientID !== undefined && c.clientID !== clientID) throw new ApiError('SCOPE_DENIED', 403);
        if (c.state === 'revoked') throw new ApiError('GRANT_REVOKED', 403);
        if (c.state === 'expired') throw new ApiError('GRANT_EXPIRED', 403);
        if (c.state !== 'approved') throw new ApiError('GRANT_NOT_APPROVED', 403);
        const worker = this.workers.find(w => w.id === c.workerID && w.userID === c.userID);
        if (!worker || hash(worker.publicKey) !== c.workerFingerprint) this.invalidate(c, 'WORKER_IDENTITY_CHANGED');
        this.checkClient(c);
        // A bearer handshake authenticates identity only. Dispatch, worker
        // checks and response delivery each authorize the actual method.
        if (method && ['requests.get', 'sessions.status', 'sessions.logs', 'sessions.result'].includes(method))
            assertReceiptAccess(this.store, c);
        else if (method !== 'authenticate') assertExecutor(this.store, c);
        // The owner choice is durable. The signed worker still receives a bounded
        // lease. Refresh only near its end, and persist only after identity/scope checks.
        const now = this.now();
        const refresh = persistentDot(c) && c.expiresAt <= now + Math.min(60000, this.maxServiceGrantMs / 4);
        const live = refresh ? { ...c, expiresAt: now + this.maxServiceGrantMs } : c;
        try { checkBoundProjects(live, worker, now); }
        catch (error) { if (error instanceof ApiError) this.invalidate(c, error.code); throw error; }
        // Owner allowlist shrinkage revokes grants that can no longer be honoured.
        if (!validateGrantOptions(c.options, policyForCodeBuddyApproval(worker.launchOptions, c.codebuddyLaunch))) this.invalidate(c, 'SCOPE_DENIED');
        if (refresh) this.persist(live);
        return live;
    }
    /** Withdrawal must not add a directory denial. Validate the entire batch before the first write. */
    retireProject(c: Connection, continuation: boolean) {
        if (c.credentialMode !== 'service-token-v1' || c.dotOwnerPath) throw new ApiError('SCOPE_DENIED', 403);
        if (!c.dotBinding && !this.retiredClient(c.userID, c.clientID)) this.store.set(retirementKey(c.userID, c.clientID), true);
        if (c.state === 'revoked' && !c.dotCredentialDigest && !!c.dotContinuation === continuation) return;
        const { dotCredentialDigest, dotPersistent, dotSourceBinding, dotRenewal, dotContinuation, ...identity } = c;
        this.persist({ ...identity, state: 'revoked', ...(continuation && { dotContinuation: true }) });
    }
    // A Worker receipt and queue item are keyed by the original grant ID. Only an
    // authenticated owner continuation or signed Worker check can use this view.
    continuation(c: Connection, method: string, deadline: number) {
        if (!this.retired(c) || !c.dotBinding || c.scopeVersion !== 3 || c.projects?.length !== 1
            || c.sessionIDs.length || deadline <= this.now() || !['requests.get','sessions.status','sessions.result',
                'sessions.logs','sessions.send','sessions.cancel','options.list'].includes(method))
            throw new ApiError('SCOPE_DENIED', 403);
        const client = dotClient(c.userID, c.dotBinding);
        const worker = this.workers.find(w => w.id === c.workerID && w.userID === c.userID);
        if (!worker || hash(worker.publicKey) !== c.workerFingerprint || client.id !== c.clientID
            || serviceClientFingerprint(client) !== c.clientFingerprint) throw new ApiError('SCOPE_DENIED', 403);
        const scoped = { ...withoutCredential(c), state: 'approved' as const, expiresAt: deadline };
        checkBoundProjects(scoped, worker, this.now());
        if (method === 'sessions.send' || method === 'sessions.cancel' || method === 'options.list') assertExecutor(this.store, scoped);
        assertReceiptAccess(this.store, scoped);
        if (!validateGrantOptions(c.options, policyForCodeBuddyApproval(worker.launchOptions, c.codebuddyLaunch)))
            throw new ApiError('SCOPE_DENIED', 403);
        // Check the original directory-selection roots above AND the current owner path on the Worker.
        return { ...scoped, dotOwnerPath: true as const, methods: c.methods.filter(m =>
            ['requests.get','sessions.status','sessions.result','sessions.logs','sessions.send','sessions.cancel','options.list'].includes(m)) };
    }
    forJob(id: string, method: string, deadline = this.now() + 60000) {
        const c = this.find(id);
        if (c?.dotContinuation && c.state === 'revoked' && !c.dotCredentialDigest) {
            const live = this.continuation(c, method, deadline);
            this.checkMethod(live, method);
            return live;
        }
        const live = this.active(id, undefined, method);
        if (live.dotOwnerPath) this.checkMethod(live, method);
        return live;
    }
    /** Ephemeral read scope for a specific stored intent. Never persist this projection
     * or return it through service-token authentication or ordinary worker authorization. */
    dotHistory(id: string, deadline: number, observation = false): Connection {
        const c = this.get(id);
        if (!c.dotBinding || c.state !== 'revoked' || (!observation && !c.dotDetached) || deadline <= this.now())
            throw new ApiError('GRANT_REVOKED', 403);
        this.checkClient(c);
        const worker = this.workers.find(w => w.id === c.workerID && w.userID === c.userID);
        if (!worker || hash(worker.publicKey) !== c.workerFingerprint) throw new ApiError('WORKER_IDENTITY_CHANGED', 403);
        const read: Connection = { ...c, state: 'approved', expiresAt: deadline,
            methods: c.methods.filter(m => m === 'sessions.status' || m === 'requests.get' || (!observation && ['sessions.result','sessions.logs'].includes(m))) };
        assertReceiptAccess(this.store, c);
        checkBoundProjects(read, worker, this.now());
        return read;
    }
    checkMethod(c: Pick<Scope, 'methods'>, method: string) { if (!c.methods.includes(method as Scope['methods'][number])) throw new ApiError('SCOPE_DENIED', 403); }
    reconcileRegistrations() {
        for (const c of [...this.store.list<Connection>('connection:'), ...this.store.list<Connection>('dot-grant:')]) if (c.state === 'approved' && !this.retired(c)) {
            try { this.active(c.id); }
            catch (error) {
                if (!(error instanceof ApiError)) throw error;
                if (error.code === 'GRANT_EXPIRED' || error.code === 'DOT_EXECUTOR_NOT_ISOLATED') continue;
                if (!['CLIENT_IDENTITY_CHANGED', 'WORKER_IDENTITY_CHANGED', 'PROJECT_BINDING_CHANGED', 'INVALID_PROJECT_SCOPE', 'SCOPE_DENIED'].includes(error.code)) throw error;
                c.state = 'revoked'; this.persist(c);
            }
        }
    }
    view(c: Connection) {
        this.expire(c);
        const { challenge: _challenge, ...view } = withoutCredential(c);
        const projects = c.projects ?? (c.projectID !== undefined && c.projectDirectory !== undefined ? [{ id: c.projectID, directory: c.projectDirectory }] : undefined);
        return { ...view, ...(projects ? { projects } : {}), state: c.state === 'revoked' ? 'revoked' : (!persistentDot(c) && this.now() >= c.expiresAt) || (c.state === 'pending' && this.now() >= c.pendingUntil) ? 'expired' : c.state };
    }
}
