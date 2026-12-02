import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { workspaceAdmissionSchema, type WorkspaceAdmission, type WorkspaceCreationScope } from '@slopus/happy-wire';
import { hash } from '../journal';
import { canonicalBody } from '../rest/auth';
import { ApiError, type WorkerRegistration } from '../rest/schema';
import { MetadataStore } from '../rest/store';
import { workspacePolicySchema, type WorkspacePolicy } from '../rest/workspaceLifecycle';

type Scope = Pick<WorkspaceCreationScope,'machineID'|'projectID'|'grantID'>;
const enrollment = z.strictObject({ ownerID:z.string(), machineID:z.string(), projectID:z.string(), grantID:z.string(), choice:z.enum(['reclaim','deliver']), policy:z.string() });
const key = (scope: Scope, choice:WorkspaceAdmission['choice']) => canonicalBody([scope.machineID,scope.projectID,scope.grantID,choice]);
const directory = (state: string) => join(state,'workspace-enrollments');

export function registeredProjectPolicies(state:string) {
    const dir=join(state,'enrolled-projects');
    return existsSync(dir) ? new MetadataStore(dir,32768,false).list<unknown>('project:').map(raw=>workspacePolicySchema.parse(raw)) : [];
}
export function registerProjectPolicy(state:string,policy:WorkspacePolicy) {
    const store=new MetadataStore(join(state,'enrolled-projects'),32768), id='project:'+policy.projectID;
    const value=workspacePolicySchema.parse(policy);
    if (!store.claim(id,value) && canonicalBody(store.get(id))!==canonicalBody(value)) throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
}

export function enrolledGrants(state: string, ownerID: string, policy: WorkspacePolicy) {
    const grants = new Set([policy.grantID]);
    if (existsSync(directory(state))) {
        const entries = new MetadataStore(directory(state),8192,false).list<unknown>('');
        for (const entry of entries) {
            const saved = enrollment.parse(entry);
            if (saved.ownerID === ownerID && saved.machineID === policy.machineID && saved.projectID === policy.projectID
                && saved.policy === hash(canonicalBody(policy))) grants.add(saved.grantID);
        }
    }
    return grants;
}

export function workspaceAdmission(state: string, ownerID: string, policy: WorkspacePolicy,
    request: WorkspaceCreationScope & { choice: WorkspaceAdmission['choice']; action:'check'|'register' }, configuredGrants:ReadonlySet<string> = new Set([policy.grantID])) {
    if (policy.projectID !== request.projectID || policy.machineID !== request.machineID || realpathSync(policy.root) !== policy.root)
        throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
    const scope = { machineID:request.machineID,projectID:request.projectID,grantID:request.grantID };
    const revision = hash(canonicalBody(policy));
    if (request.grantID !== policy.grantID && !(request.choice==='reclaim' && configuredGrants.has(request.grantID))) {
        const store = existsSync(directory(state)) || request.action === 'register' ? new MetadataStore(directory(state),8192) : undefined;
        const expected = enrollment.parse({ ...scope,ownerID,policy:revision,choice:request.choice });
        if (request.action === 'register') store!.set(key(scope,request.choice),expected);
        else if (canonicalBody(store?.get(key(scope,request.choice)) ?? null) !== canonicalBody(expected))
            throw new ApiError('WORKSPACE_GRANT_NOT_ENROLLED',403);
    }
    return workspaceAdmissionSchema.parse({ ...scope,ownerID,policy:revision,root:policy.root,
        createRequestID:request.createRequestID,workspaceID:hash(request.grantID+'\n'+request.createRequestID),choice:request.choice });
}

/** Read one approved grant from the account Owner's authenticated Control endpoint. */
export async function verifyWorkspaceGrant(endpoint: string, authorization: string, worker: WorkerRegistration,
    scope: Scope, root: string) {
    const url = new URL(endpoint);
    let response: Response;
    try {
        response=await fetch(url.href.replace(/\/$/,'')+'/connections/'+encodeURIComponent(scope.grantID)+'/consent',{
            headers:{authorization,origin:url.origin},redirect:'error',
            signal:AbortSignal.timeout(10000) as NonNullable<Parameters<typeof fetch>[1]>['signal']});
    } catch { throw new ApiError('WORKSPACE_CONTROL_UNAVAILABLE',503); }
    if (!response.ok) throw new ApiError(response.status>=500?'WORKSPACE_CONTROL_UNAVAILABLE':'WORKSPACE_GRANT_UNCONFIRMED',response.status>=500?503:403);
    const result = z.object({version:z.literal(1),ok:z.literal(true),data:z.object({
        id:z.string(),userID:z.string(),workerID:z.string(),workerFingerprint:z.string(),machineID:z.string(),state:z.string(),
        expiresAt:z.number(),methods:z.array(z.string()),projects:z.array(z.object({id:z.string(),directory:z.string()})),
    })}).parse(await response.json()).data;
    if (result.id !== scope.grantID || result.userID !== worker.userID || result.workerID !== worker.id
        || result.workerFingerprint !== hash(worker.publicKey) || result.machineID !== scope.machineID
        || result.state !== 'approved' || result.expiresAt <= Date.now()
        || !['tasks.create','sessions.send','requests.get','sessions.result'].every(method=>result.methods.includes(method))
        || !result.projects.some(p=>p.id===scope.projectID && p.directory===root))
        throw new ApiError('WORKSPACE_GRANT_UNCONFIRMED',403);
}
