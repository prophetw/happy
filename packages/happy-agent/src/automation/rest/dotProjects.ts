import { assertExecutor } from './dotAccess';
import { z } from 'zod';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import { type Grants } from './grants';
import { ApiError, directoryPath, identifier, method, scopeProjectIDs, sessionReadQuerySchema, querySchema, type Connection, type WorkerRegistration } from './schema';

const bindingIdentity = z.object({ workspaceId: z.uuid(), dotId: z.uuid(), grantID: z.uuid() }).strict();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const revokeDotProjectSchema = bindingIdentity.extend({ detach: z.literal(true).optional() });
export const retirementSchema = z.strictObject({
    workspaceId: z.uuid(), apply: z.boolean(),
    entries: z.array(z.strictObject({
        grantID: z.uuid(), machineID: identifier, dotId: z.uuid().optional(), continuation: z.boolean(),
        projects: z.array(z.strictObject({ id: identifier, directory: directoryPath })).min(1).max(32),
        methods: z.array(method).min(1).max(16),
    })).min(1).max(832),
});
export const followSchema = bindingIdentity.extend({
    machineID: identifier, projectID: identifier, directory: directoryPath,
    method: z.enum(['sessions.send','sessions.cancel','sessions.status','sessions.logs','sessions.result','requests.get','options.list']),
    params: z.record(z.string(),z.unknown()),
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
export const requiredMethods = ['tasks.create', 'sessions.send', 'sessions.status', 'sessions.logs', 'sessions.result', 'requests.get', 'options.list'] as const;

function revokeKey(userID: string, identity: Identity) {
    return 'dot-revoked:' + hash(canonicalBody([userID, identity.workspaceId, identity.dotId, identity.grantID]));
}
function sameOwner(c: Connection, userID: string, identity: Identity) {
    return c.userID === userID && c.dotBinding?.dotId === identity.dotId && c.dotBinding.workspaceId === identity.workspaceId;
}
function summary(c: Connection) {
    return { grantID: c.id, machineID: c.machineID, methods: c.methods, expiresAt: c.expiresAt, persistent: true,
        projects: c.projects ?? [{ id: c.projectID!, directory: c.projectDirectory! }] };
}

/** Called only after the relay account verifier authenticates the workspace host. */
export class DotProjects {
    constructor(private grants: Grants, private now: () => number, private maxGrantMs: number) {}

    options(userID: string, online: (workerID: string) => boolean) {
        return { userID, workers: this.grants.workers.filter(w => w.userID === userID).map(w => ({
            id: w.id, name: w.name, machineID: w.machineID, online: online(w.id),
            projects: w.projects.map(({ id, directory }) => ({ id, directory })),
            ...(w.directorySelection && { directoryRoots: w.directorySelection.roots }),
        })) };
    }
    // The credential is only for the existing dispatch/receipt protocol. It is
    // never listed as a selected project, nor can a caller supply methods or sessions.
    taskPath(userID: string, w: WorkerRegistration, input: z.infer<typeof taskPathSchema>, projectID: string) {
        const binding = { workspaceId: input.workspaceId, dotId: input.dotId };
        if (!this.grants.workers.includes(w) || w.userID !== userID || w.machineID !== input.machineID || w.id !== input.workerID)
            throw new ApiError('SCOPE_DENIED', 403);
        assertExecutor(this.grants.store, { userID, dotBinding: binding, machineID: w.machineID });
        if (this.grants.store.get(revokeKey(userID, input))) throw new ApiError('GRANT_REVOKED', 403);
        const replay = this.grants.find(input.grantID);
        if (replay) {
            if (!replay.dotOwnerPath || !sameOwner(replay, userID, input) || replay.machineID !== w.machineID
                || replay.workerID !== w.id || scopeProjectIDs(replay)[0] !== projectID || replay.projects?.[0]?.directory !== input.directory
                || replay.dotCredentialDigest !== input.credentialDigest) throw new ApiError('REQUEST_ID_CONFLICT', 409);
            return summary(this.grants.active(replay.id));
        }
        if (!requiredMethods.every(method => w.methods.includes(method))) throw new ApiError('DOT_PROJECT_METHODS_UNAVAILABLE', 403);
        const scope = { workerID: w.id, machineID: w.machineID, scopeVersion: 3,
            methods: [...requiredMethods, ...(w.methods.includes('sessions.cancel') ? ['sessions.cancel'] : [])],
            sessionIDs: [], projectIDs: [projectID], projects: [{ id: projectID, directory: input.directory }],
            expiresAt: this.now() + this.maxGrantMs };
        return summary(this.grants.createDot(userID, binding, input.grantID, input.credentialDigest, scope,
            { persistent: true, ownerPath: true }));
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
