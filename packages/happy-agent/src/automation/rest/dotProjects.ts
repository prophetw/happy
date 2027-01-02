import { z } from 'zod';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import { type Grants } from './grants';
import { ApiError, directoryPath, identifier, method, scopeProjectIDs, sessionReadQuerySchema, querySchema, type Connection, type WorkerRegistration } from './schema';

export const dotIdentity = z.strictObject({ workspaceId: z.uuid(), dotId: z.uuid() });
export const taskOptions = dotIdentity.extend({ machineID: identifier, workerID: identifier, directory: directoryPath.optional() });
const bindingIdentity = z.object({ workspaceId: z.uuid(), dotId: z.uuid(), grantID: z.uuid() }).strict();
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
export const dispatchSchema = followSchema.extend({
    method: z.enum(['tasks.create', ...followSchema.shape.method.options]),
});

export function directoryRouteID(origin: string, input: Pick<z.infer<typeof dispatchSchema>, 'workspaceId' | 'dotId' | 'machineID' | 'directory'>) {
    const hex = hash(JSON.stringify(['owner-directory-v1', origin, input.workspaceId, input.dotId, input.machineID, input.directory]));
    return [hex.slice(0,8), hex.slice(8,12), '4' + hex.slice(13,16), '8' + hex.slice(17,20), hex.slice(20,32)].join('-');
}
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

/** Called only after the relay account verifier authenticates the workspace host. */
export class DotProjects {
    constructor(private grants: Grants) {}

    options(userID: string, online: (workerID: string) => boolean) {
        return { userID, workers: this.grants.workers.filter(w => w.userID === userID).map(w => ({
            id: w.id, name: w.name, machineID: w.machineID, online: online(w.id),
            projects: w.projects.map(({ id, directory }) => ({ id, directory })),
            ...(w.directorySelection && { directoryRoots: w.directorySelection.roots }),
        })) };
    }
    // The request is authenticated by the account owner. A directory alone
    // never authorizes an existing session. The gateway still checks its intent.
    dispatch(userID: string, w: WorkerRegistration, input: z.infer<typeof dispatchSchema>, origin: string) {
        if (input.grantID !== directoryRouteID(origin, input) || w.userID !== userID || w.machineID !== input.machineID)
            throw new ApiError('SCOPE_DENIED', 403);
        if (this.grants.store.get(revokeKey(userID, input))) throw new ApiError('GRANT_REVOKED', 403);
        const prior = this.grants.find(input.grantID);
        if (prior) {
            if (!prior.dotOwnerPath || !sameOwner(prior, userID, input) || prior.workerID !== w.id
                || prior.machineID !== input.machineID || prior.projects?.length !== 1 || prior.projects[0].id !== input.projectID
                || prior.projects[0].directory !== input.directory) throw new ApiError('SCOPE_DENIED', 403);
            return this.grants.forJob(prior.id, input.method);
        }
        if (input.method !== 'tasks.create') throw new ApiError('NOT_FOUND', 404);
        if (!requiredMethods.every(m => w.methods.includes(m))) throw new ApiError('DOT_PROJECT_METHODS_UNAVAILABLE', 403);
        return this.grants.registerTarget({ id: input.grantID, userID, workerID: w.id, workerFingerprint: hash(w.publicKey),
            machineID: w.machineID, dotBinding: { workspaceId: input.workspaceId, dotId: input.dotId }, state: 'approved',
            project: { id: input.projectID, directory: input.directory },
            methods: [...requiredMethods, ...(w.methods.includes('sessions.cancel') ? ['sessions.cancel' as const] : [])] });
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
