import { registeredProjectPolicies, enrolledGrants, workspaceAdmission, verifyWorkspaceGrant } from './workspaceAdmission';
import type { Workspace } from '../rest/taskQueue';
import { hash } from '../journal';
import { workspacePlanSchema, workspaceCardActionSchema, type WorkspaceAdmission } from '@slopus/happy-wire';
import { z } from 'zod';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { userInfo } from 'node:os';
import { workspacePolicySchema, type ActivityProbe } from '../rest/workspaceLifecycle';
import { TaskQueue } from '../rest/taskQueue';
import { privateRead } from '../rest/privateFs';
import { readProductionConfig } from './config';
import { ApiError, directoryAllowed, directoryProjectID } from '../rest/schema';
import { isServiceAuthorization } from '../rest/serviceTokens';
import { canonicalBody } from '../rest/auth';
import { openWorkspaceLifecycle } from './workspaces';
import { workspaceReadSchema, workspaceWriteSchema, workspaceDeliveryRequestSchema, workspaceRequestReclaimSchema } from '@slopus/happy-wire';

const absolute = z.string().startsWith('/').max(4096);
export const workspaceOwnerConfigSchema = z.object({ version: z.literal(1), workerConfig: absolute, stateDirectory: absolute,
    homeDirectory: absolute.optional(),
    processProbeSocket: absolute.optional(),
    listen: z.object({ host: z.literal('127.0.0.1'), port: z.number().int().min(1024).max(65535) }).strict(),
    origins: z.array(z.string().url().refine(s => new URL(s).origin === s)).min(1).max(10),
    projects: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), name: z.string().min(1).max(100), policyFile: absolute,
        localMainCheckout:absolute.refine(s=>!/[\x00-\x1f]/.test(s) && s!=='/').optional(),
        automaticReclaimGrants: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).max(100).optional(),
    }).strict()).max(50),
}).strict();
export function readWorkspaceOwnerConfig(file: string) {
    return workspaceOwnerConfigSchema.parse(JSON.parse(privateRead(file, 32768).toString('utf8')));
}
/** Re-read registration/policy for every authenticated request and every child job. */
export function workspaceOwnerScope(file: string, ownerID: string) {
    const config = readWorkspaceOwnerConfig(file), worker = readProductionConfig(config.workerConfig);
    if (worker.role !== 'worker' || worker.registration.userID !== ownerID) throw new ApiError('WORKSPACE_SCOPE_DENIED', 403);
    const configured = config.projects.map(project=>({...project,
        policy:workspacePolicySchema.parse(JSON.parse(privateRead(project.policyFile,32768).toString('utf8'))), registered:false, discovered:false}));
    const added = registeredProjectPolicies(config.stateDirectory).filter(p=>!configured.some(c=>c.id===p.projectID))
        .map(policy=>({id:policy.projectID,name:policy.projectID,policyFile:'',policy,automaticReclaimGrants:undefined,localMainCheckout:undefined,registered:true,discovered:false}));
    // Auto-discover owner-authorized projects present in the local machine queue so old/dynamic projects
    // have real self-service deletion without hand-written policy registration.
    const queueDir = join(config.homeDirectory ?? userInfo().homedir, '.local/state/happy-control/machines', hash(worker.registration.machineID));
    const queueGrantsByProject = new Map<string, Set<string>>();
    const discoveredEntries: typeof added = [];
    if (existsSync(join(queueDir, hash('queue') + '.json'))) {
        try {
            const queue = new TaskQueue(queueDir, {}, { machineID: worker.registration.machineID, readOnly: true });
            const seen = new Set([...configured, ...added].map(p => p.id));
            queue.transaction(state => {
                for (const w of state.workspaces) {
                    let set = queueGrantsByProject.get(w.projectID);
                    if (!set) { set = new Set(); queueGrantsByProject.set(w.projectID, set); }
                    set.add(w.grantID);
                    if (seen.has(w.projectID) || !w.branch) continue;
                    const known = worker.registration.projects.find(p => p.directory === w.root);
                    const allowedRoot = known ? known.id === w.projectID
                        : Boolean(worker.registration.directorySelection && directoryAllowed(w.root, worker.registration.directorySelection.roots)
                            && w.projectID === directoryProjectID(w.root));
                    if (!allowedRoot || !existsSync(w.root)) continue;
                    try { if (realpathSync(w.root) !== w.root) continue; } catch { continue; }
                    seen.add(w.projectID);
                    const mainRef = existsSync(join(w.repository, 'refs/heads/main')) ? 'refs/heads/main'
                        : existsSync(join(w.repository, 'refs/heads/master')) ? 'refs/heads/master' : 'refs/heads/main';
                    const policy = workspacePolicySchema.parse({
                        version: 1, id: `auto-${w.projectID}`.slice(0, 128), machineID: worker.registration.machineID,
                        grantID: w.grantID, projectID: w.projectID, root: w.root, mainRef,
                        protectedDirectories: [w.root], allowApply: true, allowArchive: false, allowDiscard: true,
                    });
                    discoveredEntries.push({
                        id: w.projectID, name: basename(w.root) || w.projectID, policyFile: '', policy,
                        automaticReclaimGrants: undefined, localMainCheckout: undefined, registered: false, discovered: true,
                    });
                }
            }, true);
        } catch { /* Queue unreadable: fall back to configured and registered projects. */ }
    }
    const projects = [...configured,...added,...discoveredEntries].map(project => {
        const {policy}=project;
        const known=worker.registration.projects.find(p=>p.directory===policy.root);
        if (policy.projectID !== project.id || policy.machineID !== worker.registration.machineID
            || !(known?known.id===policy.projectID:worker.registration.directorySelection&&directoryAllowed(policy.root,worker.registration.directorySelection.roots)
                &&policy.projectID===directoryProjectID(policy.root))) throw new ApiError('WORKSPACE_SCOPE_DENIED', 403);
        const configuredGrants = new Set([policy.grantID,...(project.automaticReclaimGrants??[])]);
        const observedGrants = queueGrantsByProject.get(project.id) ?? new Set<string>();
        return { ...project,configuredGrants,reclaimGrants:new Set([...configuredGrants,...enrolledGrants(config.stateDirectory,ownerID,policy),...observedGrants]) };
    });
    return { config, worker, projects };
}
/** Existing Control owner-management scope, including live signed Worker
 * capability projection. This never creates a connection, grant or task. */
export async function workspaceOwnerControlProjects(file:string,authorization:string|undefined,ownerID:string,readOnly=false, proposed?:{id:string;policy:{root:string}}) {
    if(!authorization?.startsWith('Bearer ')||isServiceAuthorization(authorization))throw new ApiError('OWNER_AUTH_REQUIRED',401);
    const scope=workspaceOwnerScope(file,ownerID),endpoint=new URL(scope.worker.endpoint);
    let response:Response;
    try {response=await fetch(endpoint.href.replace(/\/$/,'')+'/service-connections/options',{
        headers:{authorization,origin:endpoint.origin},redirect:'error',signal:AbortSignal.timeout(10000) as NonNullable<Parameters<typeof fetch>[1]>['signal'],
    });}catch{throw new ApiError('WORKSPACE_CONTROL_UNAVAILABLE',503);}
    if(!response.ok)throw new ApiError('WORKSPACE_CONTROL_UNAVAILABLE',503);
    const worker=z.object({id:z.string(),machineID:z.string(),projects:z.array(z.object({id:z.string(),directory:z.string()})).max(100),
        directorySelection:z.object({roots:z.array(z.string()).max(100)}).optional(),directoryScopes:z.literal(1).optional(),projectScopes:z.literal(1).optional()});
    let result:{data:{workers:z.infer<typeof worker>[]}};
    try {result=z.object({version:z.literal(1),ok:z.literal(true),data:z.object({workers:z.array(worker).max(100)})}).parse(await response.json());}
    catch{throw new ApiError('WORKSPACE_CONTROL_UNAVAILABLE',503);}
    const remote=result.data.workers.find(w=>w.id===scope.worker.registration.id&&w.machineID===scope.worker.registration.machineID);
    if(!remote||!readOnly&&!remote.projectScopes&&!remote.directoryScopes)throw new ApiError('WORKSPACE_CONTROL_UNAVAILABLE',503);
    return [...scope.projects,...(proposed?[proposed]:[])].filter(p=>{
        const known=remote.projects.find(x=>x.directory===p.policy.root);
        return known?known.id===p.id:(readOnly||remote.directoryScopes===1)&&remote.directorySelection&&directoryAllowed(p.policy.root,remote.directorySelection.roots)
            &&p.id===directoryProjectID(p.policy.root);
    }).map(p=>p.id);
}
export function reclaimPin(projectID:string) {
    return z.record(z.string(),z.string().min(1).max(4096)).parse(JSON.parse(process.env.HAPPY_WORKSPACE_RECLAIM_REMOTE_PINS??'{}'))[projectID];
}

function verifyAdmission(file:string,ownerID:string,credential?:string) {
    return async (workspace:Workspace) => {
        if (!workspace.admission || !credential) throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
        const scope=workspaceOwnerScope(file,ownerID), policy=scope.projects.find(p=>p.id===workspace.projectID)?.policy;
        const a=workspace.admission;
        if (!policy || a.policy!==hash(canonicalBody(policy)) || a.ownerID!==ownerID || a.machineID!==scope.worker.registration.machineID
            || a.grantID!==workspace.grantID || a.root!==workspace.root || a.projectID!==workspace.projectID
            || a.workspaceID!==workspace.id)
            throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
        workspaceAdmission(scope.config.stateDirectory,ownerID,policy,{...a,action:'check'},scope.projects.find(p=>p.id===workspace.projectID)!.configuredGrants);
        await verifyWorkspaceGrant(scope.worker.endpoint,credential,scope.worker.registration,a,a.root);
    };
}

const currentLocalCheckout=(file:string,ownerID:string,projectID:string)=>()=>
    workspaceOwnerScope(file,ownerID).projects.find(p=>p.id===projectID)?.localMainCheckout;

export async function executeWorkspaceOwnerJob(file: string, ownerID: string, raw: unknown, plan?: unknown, dependencies: { activity?: ActivityProbe;authorize?:()=>Promise<void>; credential?:string; verifyAdmission?:(workspace:Workspace)=>Promise<void> } = {}) {
    const read = workspaceReadSchema.safeParse(raw), delivery=workspaceDeliveryRequestSchema.safeParse(raw);
    const reclaim=z.discriminatedUnion('action',[
        workspaceRequestReclaimSchema.extend({action:z.literal('request-reclaim')}),
        workspaceRequestReclaimSchema.extend({action:z.literal('request-safe-reclaim')}),
    ]).safeParse(raw);
    const card=workspaceCardActionSchema.safeParse(raw);
    const request = card.success ? card.data : reclaim.success ? reclaim.data : read.success ? read.data : delivery.success ? delivery.data : workspaceWriteSchema.parse(raw);
    const scope = workspaceOwnerScope(file, ownerID), project = scope.projects.find(p => p.id === request.projectID);
    if (!project || request.machineID !== scope.worker.registration.machineID) throw new ApiError('WORKSPACE_SCOPE_DENIED', 403);
    const validateLocal=()=>{
        const latest=workspaceOwnerScope(file,ownerID),policy=latest.projects.find(p=>p.id===request.projectID)?.policy;
        if(latest.worker.registration.machineID!==request.machineID||!policy||canonicalBody(policy)!==canonicalBody(project.policy))throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
    };
    const verify = dependencies.verifyAdmission ?? verifyAdmission(file,ownerID,dependencies.credential);
    let adoption:WorkspaceAdmission|undefined;
    if (card.success && card.data.action==='adopt-workspace')
        adoption=workspaceAdmission(scope.config.stateDirectory,ownerID,project.policy,{...card.data,action:'check',choice:'reclaim'},project.configuredGrants);
    const task = 'task' in request ? request.task : request.action==='discard' ? workspacePlanSchema.parse(plan).task : undefined;
    const create = 'create' in request ? request.create : request.action==='discard' ? workspacePlanSchema.parse(plan).create : undefined;
    const requestedGrant = card.data?.grantID ?? task?.grantID ?? create?.grantID;
    if (card.success && requestedGrant && !project.reclaimGrants.has(requestedGrant))
        throw new ApiError('WORKSPACE_GRANT_NOT_ENROLLED',403);
    const { lifecycle } = openWorkspaceLifecycle(scope.config.workerConfig, project.policyFile, {
        automaticReclaimGrant:requestedGrant,policy:project.policy, verifyAdmission:verify,localMainCheckout:project.localMainCheckout,
        currentLocalCheckout:currentLocalCheckout(file,ownerID,project.id),
        homeDirectory: scope.config.homeDirectory,
        activity: dependencies.activity,
        reclaimRemoteURL:reclaim.success || request.action.includes('discard') ? reclaimPin(request.projectID) : undefined,
        legacyDeliveryReclaimPin:project.policy.delivery && !project.policy.reclaimRemoteURL ? reclaimPin(request.projectID) : undefined,
        processProbeSocket: scope.config.processProbeSocket,
        readOnly: ['inventory','delivery-inventory','detail','result','plan','discard-plan','task-discard-plan','create-discard-plan'].includes(request.action),
        ownerDirectorySelection:true,allProjectGrants:true,ownerSelfServiceDiscard:true,authorizationCurrent:validateLocal,
        authorize: async () => {
            validateLocal();await dependencies.authorize?.();validateLocal();
        },
    });
    if (card.success) {
        if (adoption) {
            const workspace=lifecycle.queue.workspaceForGrant(adoption.grantID, adoption.workspaceID);
            if (!workspace) throw new ApiError('WORKSPACE_CREATION_EVIDENCE_REQUIRED',409);
            await verify({...workspace,admission:adoption});
        }
        return lifecycle.cardAction(card.data,adoption,ownerID);
    }
    if (request.action === 'inventory') {
        const page = await lifecycle.inventory(request.limit, request.after);
        const items = [];
        for (const item of page.items) {
            const plan = await lifecycle.plan(item.id);
            items.push({ ...lifecycle.overview(item.id), plan, reasons: plan.reasons, lastVerification: plan.checkedAt });
        }
        return { total: page.total, returned: items.length, next: page.next, items };
    }
    if (request.action === 'delivery-inventory') return lifecycle.deliveryInventory(request.limit,request.after,request.view,request.requestID,request.guidance,request.reclaim,request.separateMissing);
    if (request.action === 'detail') return lifecycle.detail(request.workspaceID,request.guidance,request.reclaim);
    if (request.action === 'result') return lifecycle.result(request.workspaceID, request.operationID, true, request.task, request.create);
    if (request.action === 'request-reclaim' || request.action === 'request-safe-reclaim') return lifecycle.requestReclaim(request.workspaceID,ownerID,request.action==='request-safe-reclaim');
    if (request.action === 'plan') return lifecycle.plan(request.workspaceID);
    if (request.action === 'task-discard-plan') return lifecycle.taskDiscardPlan(request.task);
    if (request.action === 'create-discard-plan') return lifecycle.createDiscardPlan(request.create);
    if (request.action === 'discard-plan') return lifecycle.discardPlan(request.workspaceID);
    if (request.action === 'discard') return lifecycle.discard(plan,request.operationID);
    if (request.action === 'schedule-discard') return lifecycle.scheduleDiscard(request.workspaceID,request.operationID,ownerID,request.task,request.create);
    if (request.action === 'adopt') return lifecycle.adopt(request.workspaceID, request.operationID, request.revision, request.head);
    if (request.action === 'resolve') return lifecycle.resolve(request.workspaceID, { operationID: request.operationID,
        expectedRevision: request.revision, head: request.head, kind: request.kind, source: `owner-ui:${request.operationID}` });
    if (request.action === 'finalize-integrated') return lifecycle.finalizeIntegrated(request.workspaceID, request.operationID, request.head, request.evidence, ownerID);
    if (request.action==='start-delivery'||request.action==='resume-delivery') return lifecycle.deliver(request,ownerID);
    return lifecycle.apply(plan as Parameters<typeof lifecycle.apply>[0], request.operationID);
}

/** Internal Owner child operation. No HTTP or RPC route accepts this request. */
export async function executeWorkspaceReclamation(file: string, ownerID: string, projectID: string,
    authorize: () => Promise<void>, activity?: ActivityProbe, recover=false, requestedGrant?: string, credential?:string, verify?:(workspace:Workspace)=>Promise<void>) {
    const scope = workspaceOwnerScope(file,ownerID);
    const project = scope.projects.find(p => p.id === projectID);
    if (!project) throw new ApiError('WORKSPACE_SCOPE_DENIED',403);
    const grantID = requestedGrant ?? project.policy.grantID;
    if (!project.reclaimGrants.has(grantID)) throw new ApiError('WORKSPACE_SCOPE_DENIED',403);
    const current = () => {
        const latest=workspaceOwnerScope(file,ownerID), entry=latest.projects.find(p=>p.id===projectID);
        if (latest.worker.registration.machineID!==scope.worker.registration.machineID || !entry?.reclaimGrants.has(grantID)
            || canonicalBody(entry.policy)!==canonicalBody(project.policy)) throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
    };
    const allProjectGrants = !requestedGrant;
    const { lifecycle } = openWorkspaceLifecycle(scope.config.workerConfig,project.policyFile,{
        reclaimRemoteURL:reclaimPin(projectID),homeDirectory:scope.config.homeDirectory,processProbeSocket:scope.config.processProbeSocket,readOnly:false,activity,
        automaticReclaimGrant:grantID, policy:project.policy,localMainCheckout:project.localMainCheckout,currentLocalCheckout:currentLocalCheckout(file,ownerID,project.id),explicitAdmissionsOnly:requestedGrant ? (project.registered || !project.configuredGrants.has(grantID)) : false,verifyAdmission:verify ?? verifyAdmission(file,ownerID,credential),ownerDirectorySelection:true,allProjectGrants,ownerSelfServiceDiscard:true,authorizationCurrent:current,authorize:async()=>{current();await authorize();current();},
    });
    // The privileged occupancy probe is already pinned to this archive root.
    const archive=join(scope.config.stateDirectory,'requested-reclamation');
    let storage;
    if (process.env.HAPPY_DERIVED_ROOTS?.split(':').includes(project.policy.root)) {
        const batch=process.env.HAPPY_ARCHIVE_REVIEW_SHA256;
        let review;
        if(batch) {
            const raw=privateRead(join(scope.config.stateDirectory,'archive-review.json'),65536).toString('utf8');
            if(hash(raw)!==batch) throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
            const digest=z.string().regex(/^[a-f0-9]{64}$/);
            const input=z.strictObject({owner:digest,operations:z.record(digest,z.strictObject({id:digest,policy:digest,work:z.string()}))}).parse(JSON.parse(raw));
            if(input.owner!==hash(ownerID)) throw new ApiError('WORKSPACE_SCOPE_DENIED',403);
            review={batch,operations:input.operations};
        }
        const audit=await lifecycle.reapDerived(archive,ownerID,project.reclaimGrants,review);
        storage=audit;
    }
    await lifecycle.reconcileAutomaticReclaims(archive,ownerID,recover);
    await lifecycle.reclaimDue(join(scope.config.stateDirectory,'automatic-reclamation'),1,true);
    await lifecycle.requestedReclaimDue(archive,ownerID);
    return storage ? {storage} : {};
}
