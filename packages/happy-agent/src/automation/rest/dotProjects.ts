import { assertExecutor } from './dotAccess';
import { z } from 'zod';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import type { DirectorySelections } from './directories';
import { persistentDot, type Grants } from './grants';
import type { ServiceTokens } from './serviceTokens';
import { ApiError, checkBoundProjects, directoryAllowed, directoryPath, identifier, method, scopeProjectIDs, sessionReadQuerySchema, querySchema, type Connection, type WorkerRegistration } from './schema';

const bindingIdentity = z.object({ workspaceId: z.uuid(), dotId: z.uuid(), grantID: z.uuid() }).strict();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const methods = z.array(method).min(1).max(16).refine(list => new Set(list).size === list.length);
export const revokeDotProjectSchema = bindingIdentity.extend({ detach: z.literal(true).optional() });
export const bindDotProjectSchema = bindingIdentity.extend({ workerID: identifier, machineID: identifier,
    projectID: identifier, directory: directoryPath.optional(), credentialDigest: digest,
    persistent: z.literal(true).optional(), methods: methods.optional(),
    fromGrantID: identifier.optional(), fromCredentialDigest: digest.optional(), fromMethods: methods.optional(),
}).strict().refine(v => {
    const shared = v.fromGrantID !== undefined || v.fromCredentialDigest !== undefined || v.fromMethods !== undefined;
    if (shared) return !!(v.persistent && v.directory && v.fromGrantID && v.fromCredentialDigest && v.fromMethods && !v.methods);
    return !v.methods || !!(v.persistent && v.directory);
});
export const taskPathSchema = bindingIdentity.extend({
    workerID: identifier, machineID: identifier, directory: directoryPath, credentialDigest: digest,
});
const receipt = bindingIdentity.extend({ requestID: identifier });
export const dotReceiptSchema = z.discriminatedUnion('method', [
    receipt.extend({ method: z.literal('requests.get'), params: z.object({}).strict() }),
    receipt.extend({ method: z.literal('sessions.status'), params: sessionReadQuerySchema.safeExtend({ sessionID: identifier }) }),
    receipt.extend({ method: z.literal('sessions.logs'), params: querySchema.safeExtend({ sessionID: identifier }) }),
    receipt.extend({ method: z.literal('sessions.result'), params: sessionReadQuerySchema.safeExtend({ sessionID: identifier, turnID: identifier }) }),
]);
type Identity = z.infer<typeof bindingIdentity>;
type Selection = z.infer<typeof bindDotProjectSchema>;
export const requiredMethods = ['tasks.create', 'sessions.send', 'sessions.status', 'sessions.logs', 'sessions.result', 'requests.get', 'options.list'] as const;

function revokeKey(userID: string, identity: Identity) {
    return 'dot-revoked:' + hash(canonicalBody([userID, identity.workspaceId, identity.dotId, identity.grantID]));
}
function sameOwner(c: Connection, userID: string, identity: Identity) {
    return c.userID === userID && c.dotBinding?.dotId === identity.dotId && c.dotBinding.workspaceId === identity.workspaceId;
}
function sourceBinding(input: Selection) {
    return input.fromGrantID ? hash(canonicalBody([input.fromGrantID, input.fromCredentialDigest, input.fromMethods?.slice().sort()])) : undefined;
}
function summary(c: Connection, persistent = false) {
    return { grantID: c.id, machineID: c.machineID, methods: c.methods, expiresAt: c.expiresAt, ...(persistent && persistentDot(c) && { persistent: true }),
        projects: c.projects ?? [{ id: c.projectID!, directory: c.projectDirectory! }] };
}

/** Called only after the relay account verifier authenticates the workspace host. */
export class DotProjects {
    constructor(private grants: Grants, private directories: DirectorySelections, private now: () => number,
        private maxGrantMs: number, private directoryWorker: (id: string, userID: string) => WorkerRegistration,
        private tokens?: ServiceTokens) {}

    private knownProjects(w: WorkerRegistration, owned: Connection[]) {
        const projects = new Map(w.projects.map(p => [p.id, { id: p.id, directory: p.directory }]));
        for (const c of owned) {
            if (c.dotOwnerPath || c.workerID !== w.id || c.machineID !== w.machineID || c.scopeVersion !== 3 || c.state !== 'approved') continue;
            if (c.workerFingerprint !== hash(w.publicKey)) continue;
            try { checkBoundProjects(persistentDot(c) ? this.grants.active(c.id) : c, w, this.now()); }
            catch (error) {
                if (error instanceof ApiError && error.status === 403) continue;
                throw error;
            }
            for (const p of c.projects ?? []) projects.set(p.id, { id: p.id, directory: p.directory });
        }
        return [...projects.values()];
    }
    options(userID: string, online: (workerID: string) => boolean, query?: unknown) {
        const lookup = z.object({ workspaceId: z.uuid(), dotId: z.uuid(), grantIDs: z.string().max(16 * 129) }).safeParse(query);
        const checked = lookup.success ? z.array(identifier).max(16).parse(lookup.data.grantIDs.split(',')).flatMap(grantID => {
            const c = this.grants.find(grantID);
            if (!c || c.userID !== userID || c.dotBinding && !sameOwner(c, userID, { ...lookup.data, grantID })) return [];
            try {
                const active = c.dotBinding ? this.grants.active(c.id) : this.tokens?.sourceForDot(c.id, userID);
                return active ? [active] : [];
            }
            catch (error) { if (error instanceof ApiError && error.status === 403) return []; throw error; }
        }) : undefined;
        const owned = this.grants.ownerConnections(userID);
        return { userID, ...(checked && { checks: checked.map(c => summary(c)), persistentGrantIDs: checked.filter(persistentDot).map(c => c.id) }), workers: this.grants.workers.filter(w => w.userID === userID).map(w => ({
            id: w.id, name: w.name, machineID: w.machineID, online: online(w.id), projects: this.knownProjects(w, owned),
            ...(w.directorySelection && { directoryRoots: w.directorySelection.roots }),
        })) };
    }
    private replay(userID: string, input: Selection): Connection | undefined {
        if (this.grants.store.get(revokeKey(userID, input))) throw new ApiError('GRANT_REVOKED', 403);
        const c = this.grants.find(input.grantID);
        if (!c) return;
        if (!sameOwner(c, userID, input)) throw new ApiError('NOT_FOUND', 404);
        if (c.workerID !== input.workerID || c.machineID !== input.machineID || scopeProjectIDs(c)[0] !== input.projectID
            || (input.directory !== undefined && summary(c).projects[0].directory !== input.directory)
            || c.dotCredentialDigest !== input.credentialDigest || scopeProjectIDs(c).length !== 1
            || (input.methods && canonicalBody(c.methods.slice().sort()) !== canonicalBody(input.methods.slice().sort()))
            || (input.fromGrantID && c.dotSourceBinding !== sourceBinding(input))) throw new ApiError('REQUEST_ID_CONFLICT', 409);
        return this.grants.active(c.id);
    }
    private source(userID: string, input: Selection) {
        if (!input.fromGrantID) return;
        const source = this.tokens?.sourceForDot(input.fromGrantID, userID, input.fromCredentialDigest!);
        if (!source || source.workerID !== input.workerID || source.machineID !== input.machineID
            || !summary(source).projects.some(p => p.id === input.projectID && p.directory === input.directory)
            || canonicalBody(source.methods.slice().sort()) !== canonicalBody(input.fromMethods!.slice().sort()))
            throw new ApiError('SCOPE_DENIED', 403);
        return source;
    }
    private async verifyDirectory(w: WorkerRegistration, userID: string, projectID: string, directory?: string) {
        if (!directory || !w.directorySelection || !directoryAllowed(directory, w.directorySelection.roots)) throw new ApiError('SCOPE_DENIED', 403);
        const current = this.directoryWorker(w.id, userID);
        const [resolved] = await this.directories.resolve(current, userID, { workerID: w.id, machineID: w.machineID, directories: [directory] });
        if (!resolved || resolved.id !== projectID || resolved.directory !== directory) throw new ApiError('PROJECT_PATH_CHANGED', 403);
        return resolved;
    }
    // The credential is only for the existing dispatch/receipt protocol. It is
    // never listed as a selected project, nor can a caller supply methods or sessions.
    taskPath(userID: string, w: WorkerRegistration, input: z.infer<typeof taskPathSchema>, projectID: string) {
        const binding = { workspaceId: input.workspaceId, dotId: input.dotId };
        if (!this.grants.workers.includes(w) || w.userID !== userID || w.machineID !== input.machineID || w.id !== input.workerID)
            throw new ApiError('SCOPE_DENIED', 403);
        assertExecutor(this.grants.store, { userID, dotBinding: binding, machineID: w.machineID });
        const replay = this.replay(userID, { ...input, projectID });
        if (replay) {
            if (!replay.dotOwnerPath) throw new ApiError('REQUEST_ID_CONFLICT', 409);
            return summary(replay, true);
        }
        if (!requiredMethods.every(method => w.methods.includes(method))) throw new ApiError('DOT_PROJECT_METHODS_UNAVAILABLE', 403);
        const scope = { workerID: w.id, machineID: w.machineID, scopeVersion: 3,
            methods: [...requiredMethods, ...(w.methods.includes('sessions.cancel') ? ['sessions.cancel'] : [])],
            sessionIDs: [], projectIDs: [projectID], projects: [{ id: projectID, directory: input.directory }],
            expiresAt: this.now() + this.maxGrantMs };
        return summary(this.grants.createDot(userID, binding, input.grantID, input.credentialDigest, scope,
            { persistent: true, ownerPath: true }), true);
    }
    async bind(userID: string, input: Selection) {
        const replay = this.replay(userID, input);
        assertExecutor(this.grants.store, { userID, dotBinding: input, machineID: input.machineID });
        if (replay?.dotOwnerPath) throw new ApiError('REQUEST_ID_CONFLICT', 409);
        if (replay && (!input.persistent || persistentDot(replay))) return summary(replay, !!input.persistent);
        const w = this.grants.workers.find(w => w.userID === userID && w.id === input.workerID && w.machineID === input.machineID);
        if (!w) throw new ApiError('SCOPE_DENIED', 403);
        if (replay) {
            if (!input.directory || !input.methods) throw new ApiError('SCOPE_DENIED', 403);
            if (replay.scopeVersion === 3) await this.verifyDirectory(w, userID, input.projectID, input.directory);
            // Re-check the exact original after a signed path check. Revocation wins.
            if (!this.replay(userID, input)) throw new ApiError('NOT_FOUND', 404);
            return summary(this.grants.adoptDot(replay.id), true);
        }
        if (input.methods) throw new ApiError('NOT_FOUND', 404);
        let source = this.source(userID, input);
        if (!source && !requiredMethods.every(m => w.methods.includes(m))) throw new ApiError('DOT_PROJECT_METHODS_UNAVAILABLE', 403);
        const known = w.projects.find(p => p.id === input.projectID);
        let dynamic: { id: string; directory: string } | undefined;
        if (known && source?.scopeVersion !== 3) {
            if (input.directory !== undefined && known.directory !== input.directory) throw new ApiError('PROJECT_PATH_CHANGED', 403);
        } else {
            const directory = input.directory ?? this.knownProjects(w, this.grants.ownerConnections(userID)).find(p => p.id === input.projectID)?.directory;
            dynamic = await this.verifyDirectory(w, userID, input.projectID, directory);
            const concurrent = this.replay(userID, input);
            if (concurrent) return summary(concurrent, !!input.persistent);
            source = this.source(userID, input);
        }
        const binding = { workspaceId: input.workspaceId, dotId: input.dotId };
        const origin = sourceBinding(input);
        for (const other of this.grants.store.list<Connection>('dot-grant:')) {
            if (other.dotOwnerPath || !sameOwner(other, userID, input) || other.workerID !== w.id || !scopeProjectIDs(other).includes(input.projectID)) continue;
            if (persistentDot(other) || other.state === 'approved' && other.expiresAt > this.now()) throw new ApiError('DOT_PROJECT_ALREADY_BOUND', 409);
            if (origin && other.dotSourceBinding === origin) throw new ApiError('GRANT_REVOKED', 403);
        }
        const methods = source?.methods ?? [...requiredMethods, ...(w.methods.includes('sessions.cancel') ? ['sessions.cancel' as const] : [])];
        const sessionIDs = source?.sessionIDs.filter(id => !dynamic && known?.sessionIDs.includes(id)) ?? [];
        const scope = { workerID: w.id, machineID: w.machineID, methods, sessionIDs, options: source?.options, expiresAt: this.now() + this.maxGrantMs,
            ...(dynamic ? { scopeVersion: 3, projectIDs: [dynamic.id], projects: [dynamic] } : { projectID: input.projectID }) };
        return summary(this.grants.createDot(userID, binding, input.grantID, input.credentialDigest, scope,
            { persistent: input.persistent, sourceBinding: origin, codebuddyLaunch: source?.codebuddyLaunch }), !!input.persistent);
    }
    revoke(userID: string, input: z.infer<typeof revokeDotProjectSchema>) {
        const c = this.grants.find(input.grantID);
        if (c) {
            if (!sameOwner(c, userID, input)) throw new ApiError('NOT_FOUND', 404);
            if (c.state !== 'revoked' || c.dotDetached && !input.detach) this.grants.revoke(c.id, userID, input.detach);
        } else {
            // A compensation can overtake a bind still at the worker or in transit.
            const key = revokeKey(userID, input);
            if (!this.grants.store.get(key)) this.grants.store.set(key, true);
        }
        return { grantID: input.grantID, state: 'revoked' };
    }
}
