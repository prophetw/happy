import { z } from 'zod';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import type { DirectorySelections } from './directories';
import type { Grants } from './grants';
import { ApiError, checkBoundProjects, directoryAllowed, directoryPath, identifier, method, scopeProjectIDs, type Connection, type WorkerRegistration } from './schema';

const bindingIdentity = z.object({ workspaceId: z.uuid(), dotId: z.uuid(), grantID: z.uuid() }).strict();
export const revokeDotProjectSchema = bindingIdentity;
export const bindDotProjectSchema = bindingIdentity.extend({ workerID: identifier, machineID: identifier,
    projectID: identifier, directory: directoryPath.optional(), credentialDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const renewDotProjectSchema = bindingIdentity.extend({ requestId: z.uuid(), machineID: identifier, projectID: identifier,
    directory: directoryPath, methods: z.array(method).min(1).max(16), expectedExpiresAt: z.number().int().positive(),
    credentialDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
type Identity = z.infer<typeof bindingIdentity>;
type Selection = z.infer<typeof bindDotProjectSchema>;
const requiredMethods = ['tasks.create', 'sessions.send', 'sessions.status', 'sessions.logs', 'sessions.result', 'requests.get', 'options.list'] as const;

function revokeKey(userID: string, identity: Identity) {
    return 'dot-revoked:' + hash(canonicalBody([userID, identity.workspaceId, identity.dotId, identity.grantID]));
}
function sameOwner(c: Connection, userID: string, identity: Identity) {
    return c.userID === userID && c.dotBinding?.dotId === identity.dotId && c.dotBinding.workspaceId === identity.workspaceId;
}
function summary(c: Connection) {
    return { grantID: c.id, machineID: c.machineID, methods: c.methods, expiresAt: c.expiresAt,
        projects: c.projects ?? [{ id: c.projectID!, directory: c.projectDirectory! }] };
}

/** Called only after the relay account verifier authenticates the workspace host. */
export class DotProjects {
    constructor(private grants: Grants, private directories: DirectorySelections, private now: () => number,
        private maxGrantMs: number, private directoryWorker: (id: string, userID: string) => WorkerRegistration) {}

    private ownerConnections(userID: string) {
        return [...this.grants.store.list<Connection>('connection:'), ...this.grants.store.list<Connection>('dot-grant:')]
            .filter(c => c.userID === userID);
    }
    private knownProjects(w: WorkerRegistration, owned: Connection[]) {
        const projects = new Map(w.projects.map(p => [p.id, { id: p.id, directory: p.directory }]));
        for (const c of owned) {
            if (c.workerID !== w.id || c.machineID !== w.machineID || c.scopeVersion !== 3 || c.state !== 'approved') continue;
            if (c.workerFingerprint !== hash(w.publicKey)) continue;
            try { checkBoundProjects(c, w, this.now()); }
            catch (error) {
                if (error instanceof ApiError && error.status === 403) continue;
                throw error;
            }
            for (const p of c.projects ?? []) projects.set(p.id, { id: p.id, directory: p.directory });
        }
        return [...projects.values()];
    }
    options(userID: string, online: (workerID: string) => boolean, query?: unknown) {
        const lookup = z.object({ workspaceId: z.uuid(), dotId: z.uuid(), grantIDs: z.string().max(16 * 37) }).safeParse(query);
        const checks = lookup.success ? z.array(z.uuid()).max(16).parse(lookup.data.grantIDs.split(',')).flatMap(grantID => {
            const c = this.grants.find(grantID);
            if (!c || !sameOwner(c, userID, { ...lookup.data, grantID })) return [];
            const w = this.grants.workers.find(worker => worker.userID === userID && worker.id === c.workerID);
            if (!w || c.workerFingerprint !== hash(w.publicKey) || !['approved', 'expired'].includes(c.state)) return [];
            try { checkBoundProjects({ ...c, expiresAt: this.now() + this.maxGrantMs }, w, this.now()); }
            catch (error) { if (error instanceof ApiError && error.status === 403) return []; throw error; }
            return [summary(c)];
        }) : undefined;
        const owned = this.ownerConnections(userID);
        return { userID, ...(checks && { checks }), workers: this.grants.workers.filter(w => w.userID === userID).map(w => ({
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
            || c.dotCredentialDigest !== input.credentialDigest) throw new ApiError('REQUEST_ID_CONFLICT', 409);
        return this.grants.active(c.id);
    }
    async bind(userID: string, input: Selection) {
        const replay = this.replay(userID, input);
        if (replay) return summary(replay);
        const w = this.grants.workers.find(w => w.userID === userID && w.id === input.workerID && w.machineID === input.machineID);
        if (!w) throw new ApiError('SCOPE_DENIED', 403);
        if (!requiredMethods.every(m => w.methods.includes(m))) throw new ApiError('DOT_PROJECT_METHODS_UNAVAILABLE', 403);
        const known = w.projects.find(p => p.id === input.projectID);
        let dynamic: { id: string; directory: string } | undefined;
        if (known) {
            if (input.directory !== undefined && known.directory !== input.directory) throw new ApiError('PROJECT_PATH_CHANGED', 403);
        } else {
            const directory = input.directory ?? this.knownProjects(w, this.ownerConnections(userID)).find(p => p.id === input.projectID)?.directory;
            if (!directory || !w.directorySelection || !directoryAllowed(directory, w.directorySelection.roots)) throw new ApiError('SCOPE_DENIED', 403);
            const current = this.directoryWorker(w.id, userID);
            [dynamic] = await this.directories.resolve(current, userID, { workerID: w.id, machineID: w.machineID, directories: [directory] });
            if (!dynamic || dynamic.id !== input.projectID || dynamic.directory !== directory) throw new ApiError('PROJECT_PATH_CHANGED', 403);
            const concurrent = this.replay(userID, input);
            if (concurrent) return summary(concurrent);
        }
        const binding = { workspaceId: input.workspaceId, dotId: input.dotId };
        // Do not permit an older or concurrently issued grant to survive a later deselection.
        const duplicate = this.grants.store.list<Connection>('dot-grant:').some(c => sameOwner(c, userID, input)
            && c.state === 'approved' && c.expiresAt > this.now() && c.workerID === w.id && scopeProjectIDs(c).includes(input.projectID));
        if (duplicate) throw new ApiError('DOT_PROJECT_ALREADY_BOUND', 409);
        const methods = [...requiredMethods, ...(w.methods.includes('sessions.cancel') ? ['sessions.cancel' as const] : [])];
        const scope = { workerID: w.id, machineID: w.machineID, methods, sessionIDs: [], expiresAt: this.now() + this.maxGrantMs,
            ...(dynamic ? { scopeVersion: 3, projectIDs: [dynamic.id], projects: [dynamic] } : { projectID: input.projectID }) };
        return summary(this.grants.createDot(userID, binding, input.grantID, input.credentialDigest, scope));
    }
    async renew(userID: string, input: z.infer<typeof renewDotProjectSchema>) {
        const receipt = { requestId: input.requestId, digest: hash(canonicalBody(input)) };
        const current = () => {
            const c = this.grants.find(input.grantID);
            if (!c || !sameOwner(c, userID, input)) throw new ApiError('NOT_FOUND', 404);
            if (c.state === 'revoked' || this.grants.store.get(revokeKey(userID, input))) throw new ApiError('GRANT_REVOKED', 403);
            const projects = summary(c).projects;
            if (c.dotCredentialDigest !== input.credentialDigest || c.machineID !== input.machineID || projects.length !== 1
                || projects[0].id !== input.projectID || projects[0].directory !== input.directory
                || canonicalBody(c.methods) !== canonicalBody(input.methods) || c.sessionIDs.length || c.options || c.codebuddyLaunch)
                throw new ApiError('SCOPE_DENIED', 403);
            const replay = c.dotRenewal?.requestId === input.requestId;
            if (replay ? c.dotRenewal?.digest !== receipt.digest : c.expiresAt !== input.expectedExpiresAt)
                throw new ApiError('REQUEST_ID_CONFLICT', 409);
            return { c, replay };
        };
        let { c, replay } = current();
        if (!replay && c.scopeVersion === 3) {
            const worker = this.directoryWorker(c.workerID, userID);
            const [project] = await this.directories.resolve(worker, userID, { workerID: c.workerID, machineID: input.machineID, directories: [input.directory] });
            if (!project || project.id !== input.projectID || project.directory !== input.directory) throw new ApiError('PROJECT_PATH_CHANGED', 403);
            ({ c, replay } = current()); // revoke or a competing renewal may have won while resolving
        }
        if (replay) return summary(this.grants.active(c.id));
        if (this.grants.store.list<Connection>('dot-grant:').some(other => other.id !== c.id && sameOwner(other, userID, input)
            && other.machineID === c.machineID && other.state === 'approved' && other.expiresAt > this.now()
            && scopeProjectIDs(other).includes(input.projectID))) throw new ApiError('DOT_PROJECT_ALREADY_BOUND', 409);
        return summary(this.grants.renewDot(c, receipt));
    }
    revoke(userID: string, input: Identity) {
        const c = this.grants.find(input.grantID);
        if (c) {
            if (!sameOwner(c, userID, input)) throw new ApiError('NOT_FOUND', 404);
            if (c.state !== 'revoked') this.grants.revoke(c.id, userID);
        } else {
            // A compensation can overtake a bind still at the worker or in transit.
            const key = revokeKey(userID, input);
            if (!this.grants.store.get(key)) this.grants.store.set(key, true);
        }
        return { grantID: input.grantID, state: 'revoked' };
    }
}
