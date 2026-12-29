import { workspaceAdmissionRequestSchema, workspaceCardActionSchema, workspaceCardReceiptSchema } from '@slopus/happy-wire';
import { registerProjectPolicy, verifyWorkspaceGrant, workspaceAdmission } from './workspaceAdmission';
import { workspacePolicySchema } from '../rest/workspaceLifecycle';
import { readReclaimTarget } from '../rest/workspaceReclaimGit';
import Fastify from 'fastify';
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { fork } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { z, ZodError } from 'zod';
import { workspaceCatalogSchema, workspaceDetailSchema, workspaceListSchema, workspacePlanSchema, workspaceReclaimScopeSchema,
    workspaceReadSchema, workspaceResultSchema, workspaceWriteSchema, workspaceRequestReclaimSchema, workspaceReclaimProgressSchema, workspaceDeliveryRequestSchema, workspaceDeliveryReceiptSchema, workspaceOperationSchema, type WorkspaceMutation } from '@slopus/happy-wire';
import { happyOwnerVerifier, canonicalBody } from '../rest/auth';
import { MetadataStore } from '../rest/store';
import { ApiError, directoryAllowed, directoryProjectID } from '../rest/schema';
import { isServiceAuthorization } from '../rest/serviceTokens';
import { hash } from '../journal';
import { readWorkspaceOwnerConfig, workspaceOwnerScope, workspaceOwnerControlProjects, reclaimPin } from './workspaceOwner';
import { reclaimRemotePin } from '../rest/workspaceReclaimGit';
import { readProductionConfig } from './config';
import { dueRequestedReclaims, listScheduledDiscards } from '../rest/workspaceReclaimRequests';
import { dueReclaimProjects } from '../rest/workspaceReclaimState';

type JobReply = { ok: true; data: unknown } | { ok: false; error: { code: string } };
export type WorkspaceOwnerRunner = (ownerID: string, request: unknown, plan?: unknown, authorization?:string) => Promise<JobReply>;
type Intent = { ownerID: string; fingerprint: string; request: WorkspaceMutation;
    status: 'pending'|'unknown'|'settled'; receipt?: z.infer<typeof workspaceOperationSchema>; error?: string; plan?: z.infer<typeof workspacePlanSchema> };
const base = '/api/workspace-owner/v1';
const mcpPath = base + '/mcp';
const beforeEffect = new Set(['WORKSPACE_MANAGER_BUSY','WORKSPACE_SCOPE_DENIED','OWNER_AUTH_REQUIRED','WORKSPACE_AUTHORIZATION_CHANGED',
    'WORKSPACE_PERMANENT_RECLAIM_REQUIRED','WORKSPACE_RECLAIM_REQUESTED','WORKSPACE_PLAN_INVALID','WORKSPACE_PLAN_EXPIRED_OR_BLOCKED','WORKSPACE_PLAN_CHANGED','WORKSPACE_REVISION_CHANGED','WORKSPACE_HEAD_CHANGED',
    'WORKSPACE_UNSAVED_ARTIFACTS','WORKSPACE_NOT_IN_MAIN','WORKSPACE_NOT_UNCHANGED','WORKSPACE_EQUIVALENCE_UNCONFIRMED',
    'WORKSPACE_AUTOMATIC_RETIREMENT_DISABLED','WORKSPACE_BUSINESS_ACCEPTANCE_REQUIRED','WORKSPACE_ARCHIVE_NOT_INDEPENDENT','WORKSPACE_RESULT_UNCONFIRMED','WORKSPACE_MAIN_REMOTE_DIVERGED','WORKSPACE_DISPOSITION_NOT_AUTHORIZED','WORKSPACE_OPERATION_LIMIT']);
const discardBeforeEffect = new Set(['WORKSPACE_DISCARD_OPERATION_IN_PROGRESS','WORKSPACE_TASK_DISCARD_BINDING','WORKSPACE_PATH_CHANGED',
    'WORKSPACE_REGISTRY_CHANGED','WORKSPACE_PROTECTED_DIRECTORY','WORKTREE_NOT_MANAGED','WORKTREE_PREPARATION_UNCONFIRMED','WORKSPACE_RECOVERY_UNCONFIRMED',
    'queued_running_or_recovery_reference','activity_unconfirmed','activity_visibility_unconfirmed','session_mapping_unconfirmed',
    'WORKSPACE_OWNER_UNCONFIRMED','WORKSPACE_OWNER_MISMATCH','WORKSPACE_TEMP_BINDING_CHANGED','UNSAFE_PRIVATE_DIRECTORY','process_visibility_unconfirmed','mount_reference','live_session_or_process','open_file_reference','process_entrypoint_reference']);
const storedIntentSchema=z.object({ownerID:z.string(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
    request:workspaceWriteSchema.refine(r=>r.action!=='plan'&&r.action!=='discard-plan'&&r.action!=='task-discard-plan'&&r.action!=='create-discard-plan'),status:z.enum(['pending','unknown','settled']),
    receipt:workspaceOperationSchema.optional(),error:z.string().optional(),plan:workspacePlanSchema.optional()}).strict();
const storedPlanSchema=z.object({ownerID:z.string(),machineID:z.string(),projectID:z.string(),workspaceID:z.string(),plan:workspacePlanSchema,expiresAt:z.number()}).strict();

/** Fixed child module, <=2 jobs. No Git/proc scan runs on the HTTP event loop. */
export function workspaceOwnerRunner(configFile: string, jobEntry: string): WorkspaceOwnerRunner {
    let running = 0;
    return (ownerID, request, plan, authorization) => {
        if (running >= 2) throw new ApiError('WORKSPACE_MANAGER_BUSY', 429);
        running++;
        return new Promise<JobReply>(resolve => {
            const child = fork(jobEntry, [], { stdio: ['ignore','ignore','ignore','ipc'], env: { ...process.env, HAPPY_WORKSPACE_OWNER_JOB: '1' } });
            let done = false,released=false;
            const release=()=>{if(!released){released=true;running--;}};
            const finish = (result: JobReply) => { if (!done) { done = true; resolve(result); } };
            child.once('error', () => {release();finish({ ok: false, error: { code: 'WORKSPACE_RESULT_UNKNOWN' } });});
            child.once('exit', () => {release();finish({ ok: false, error: { code: 'WORKSPACE_RESULT_UNKNOWN' } });});
            child.once('message', result => finish(result as JobReply));
            child.send({ configFile, ownerID, request, plan, authorization });
        });
    };
}

/** Browser owner control plane. Bearer is verified with the same Relay verifier
 * as Control owner routes, never persisted/logged/delegated to a model. A fixed
 * trusted backend child receives it only in private IPC for final authorization. */
export function createWorkspaceOwnerApi(options: { configFile: string; jobEntry: string; verifyOwner?: (authorization: string|undefined) => Promise<string>;
    verifyControl?: (authorization:string|undefined,ownerID:string,readOnly?:boolean,proposed?:{id:string;policy:{root:string}})=>Promise<string[]>; run?: WorkspaceOwnerRunner; now?: () => number;
    verifyGrant?: typeof verifyWorkspaceGrant;
    reclaimCredential?: () => string | undefined }) {
    const config = readWorkspaceOwnerConfig(options.configFile), now = options.now ?? Date.now;
    // Read only registration to select the account verifier; no signing keys loaded.
    const worker = readProductionConfig(config.workerConfig);
    if (worker.role !== 'worker') throw new ApiError('WORKSPACE_SCOPE_DENIED', 403);
    const verifyOwner = options.verifyOwner ?? happyOwnerVerifier(worker.relayURL);
    const verifyControl=options.verifyControl??((authorization,ownerID,readOnly,proposed)=>workspaceOwnerControlProjects(options.configFile,authorization,ownerID,readOnly,proposed));
    const run = options.run ?? workspaceOwnerRunner(options.configFile, options.jobEntry);
    const plans = new MetadataStore(join(config.stateDirectory, 'plans'), 128 * 1024);
    const intents = new MetadataStore(join(config.stateDirectory, 'intents'), 128 * 1024);
    const active = new Map<string, Promise<unknown>>(), reads = new Set<Promise<unknown>>();
    const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
    const owners = new WeakMap<object,string>();
    const allowedProjects = new WeakMap<object,Set<string>>();
    const admitted = new WeakSet<object>();
    const limits=new Map<string,{count:number;until:number}>();
    const readIntent=(key:string):Intent|null=>{const value=intents.get<unknown>(key);return value?storedIntentSchema.parse(value) as Intent:null;};
    app.addHook('onRequest', async (req, reply) => {
        reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff');
        if (req.url === '/health') return;
        // All management routes are POST. A fixture may mount public GET assets;
        // production has no file-serving route and unknown paths remain 404.
        if (req.method === 'GET') return;
        const old=limits.get(req.ip),limit=old&&old.until>now()?old:{count:0,until:now()+60000};
        if(++limit.count>240)throw new ApiError('RATE_LIMITED',429);limits.set(req.ip,limit);
        if(limits.size>1000)for(const [key,value]of limits)if(value.until<now())limits.delete(key);
        const mcp = req.url === mcpPath;
        if ((!mcp || req.headers.origin !== undefined) && !config.origins.includes(req.headers.origin ?? ''))
            throw new ApiError('OWNER_ORIGIN_REQUIRED',403);
        if(mcp && !req.headers.authorization?.startsWith('Bearer ')) throw new ApiError('OWNER_AUTH_REQUIRED',401);
        if (req.headers.authorization?.startsWith('Happy')||isServiceAuthorization(req.headers.authorization)) throw new ApiError('OWNER_AUTH_REQUIRED',401);
        const ownerID = await verifyOwner(req.headers.authorization);
        workspaceOwnerScope(options.configFile, ownerID); owners.set(req, ownerID);
        if(mcp || req.url === `${base}/reclaim-policy` || req.url === `${base}/admission`) return; // These routes select their own Control scope.
        allowedProjects.set(req,new Set(await verifyControl(req.headers.authorization,ownerID,req.url===`${base}/read`||req.url===`${base}/catalog`)));
    });
    app.setErrorHandler((error,req,reply) => {
        const code = error instanceof ApiError ? error.code : error instanceof ZodError ? 'INVALID_REQUEST' : 'WORKSPACE_INSPECTION_UNCONFIRMED';
        reply.code(error instanceof ApiError ? error.status : error instanceof ZodError ? 400 : 503).send({ version:1,ok:false,error:{code},dispatch:admitted.has(req)?'unknown':'not_started' });
    });
    app.setNotFoundHandler((_req,reply) => reply.code(404).send({ version:1,ok:false,error:{code:'NOT_FOUND'} }));
    const ok = (data: unknown) => ({ version:1,ok:true,data });
    let reclaimTimer: ReturnType<typeof setTimeout> | undefined;
    let reclaiming: Promise<void> | undefined;
    let closing = false;
    const recoveryAt = new Map<string,number>();
    const machineQueue = join(config.homeDirectory ?? userInfo().homedir,'.local/state/happy-control/machines',hash(worker.registration.machineID));
    let observedWake=0n;
    const background = async () => {
        // Terminal transitions and the later report digest both replace a wake record.
        const backgroundRoots = process.env.HAPPY_BACKGROUND_ROOTS?.split(':').filter(Boolean);
        const wake=(process.env.HAPPY_DERIVED_ROOTS || !backgroundRoots?.length)
            ? lstatSync(join(machineQueue,'workspace-closeout-wake'),{bigint:true,throwIfNoEntry:false})?.mtimeNs ?? 0n : 0n;
        const changed=wake!==observedWake;
        const at=now(), due = dueReclaimProjects(machineQueue,at);
        for (const automatic of [true,false])
            for(const pending of dueRequestedReclaims(machineQueue,at,automatic)) due.add(pending.projectID);
        for (const scheduled of listScheduledDiscards(machineQueue)) due.add(scheduled.projectID);
        if (closing || !changed && !due.size && config.projects.every(project => (recoveryAt.get(project.id) ?? 0) > at)) return;
        const authorization = options.reclaimCredential?.();
        if (!authorization) return;
        const ownerID = await verifyOwner(authorization);
        const allowed = new Set(await verifyControl(authorization,ownerID));
        for (const project of workspaceOwnerScope(options.configFile,ownerID).projects) {
            if (closing) break;
            // Background patrol only acts on explicitly configured or registered authorized projects,
            // never unconfigured auto-discovered repos whose mainRef/policy were heuristically inferred.
            if (project.discovered) continue;
            if (changed && (process.env.HAPPY_DERIVED_ROOTS?.split(':').includes(project.policy.root) || !backgroundRoots?.length)) due.add(project.id);
            const recover=(recoveryAt.get(project.id)??0)<=at;
            if (recover) recoveryAt.set(project.id,at+300_000);
            if (backgroundRoots?.length && !backgroundRoots.includes(project.policy.root)) continue;
            if ((recover||due.has(project.id)) && allowed.has(project.id) && project.policy.allowApply) {
                try {
                    const result=await run(ownerID,{action:'automatic-reclamation',projectID:project.id,recover},undefined,authorization);
                    if (!result.ok) throw new ApiError(result.error.code,503);
                    const storage=(result.data as {storage?:unknown})?.storage;
                    if(storage) console.info('owner-storage',JSON.stringify({project:project.id,storage}));
                } catch(error) {
                    console.warn('workspace-owner project closeout:',project.id,error instanceof ApiError?error.code:'WORKSPACE_INSPECTION_UNCONFIRMED');
                }
            }
        }
        observedWake=wake;
    };
    let reclaimWakePending = false;
    const schedule = (delay=10_000) => {
        if (!options.reclaimCredential || closing) return;
        if (reclaiming) {
            if (delay===0) reclaimWakePending=true;
            return;
        }
        clearTimeout(reclaimTimer);
        reclaimTimer = setTimeout(() => {
            reclaiming = background().catch(error => {
                console.warn('workspace-owner background closeout:',error instanceof ApiError?error.code:'WORKSPACE_INSPECTION_UNCONFIRMED');
            }).finally(()=>{
                reclaiming=undefined;
                const wake=reclaimWakePending;
                reclaimWakePending=false;
                schedule(wake?0:10_000);
            });
        },delay);
    };
    app.addHook('onReady',async()=>schedule());
    app.addHook('preClose',async()=>{closing=true;clearTimeout(reclaimTimer);});
    const scope = (ownerID: string, request: { machineID:string;projectID:string }, allowed?:Set<string>) => {
        const s = workspaceOwnerScope(options.configFile,ownerID);
        if (request.machineID !== s.worker.registration.machineID || !s.projects.some(p=>p.id===request.projectID) || allowed&&!allowed.has(request.projectID)) throw new ApiError('WORKSPACE_SCOPE_DENIED',403);
        return s;
    };
    const execute = async (ownerID: string, request: unknown, plan?: unknown,authorization?:string) => {
        const job = run(ownerID,request,plan,authorization); reads.add(job);
        let result: JobReply;
        try { result = await job; } finally { reads.delete(job); }
        if (!result.ok) throw new ApiError(result.error.code,409);
        return result.data;
    };
    app.get('/health', async () => ({ service:'workspace-owner',contractVersion:1,sourceSHA:process.env.HAPPY_WORKSPACE_SOURCE_SHA ?? 'development',activeJobs:reads.size }));
    app.post(mcpPath,async(req,reply)=>{
        const ownerID=owners.get(req)!;
        const authorization=req.headers.authorization;
        const server=new McpServer({name:'happy-workspace-owner',version:'1.0.0'});
        const workspaceScope=workspaceRequestReclaimSchema.pick({machineID:true,projectID:true});
        const list=workspaceScope.extend({
            workspaceID:workspaceRequestReclaimSchema.shape.workspaceID.optional(),
            after:workspaceRequestReclaimSchema.shape.workspaceID.optional(),
            view:z.enum(['pending','released','missing']).optional(),
        }).strict();
        const checked=async(readOnly:boolean,request:{machineID:string;projectID:string;action:string;[key:string]:unknown})=>{
            const check=async()=>scope(ownerID,request,new Set(await verifyControl(authorization,ownerID,readOnly)));
            await check();
            const data=await execute(ownerID,request,undefined,authorization);
            await check();
            return data;
        };
        const tool=async(action:()=>Promise<unknown>):Promise<CallToolResult>=>{
            let result:Record<string,unknown>;
            let isError=false;
            try {result=ok(await action());}
            catch(error) {
                isError=true;
                result={version:1,ok:false,error:{code:error instanceof ApiError ? error.code :
                    error instanceof ZodError ? 'INVALID_REQUEST' : 'WORKSPACE_INSPECTION_UNCONFIRMED'}};
            }
            return {content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result,isError};
        };
        server.registerTool('happy_workspaces',{
            description:'List managed workspaces and blockers for one machine and project. Use next as after to paginate, view released for confirmed releases, view missing for historical absences, or pass workspaceID to check the original reclaim receipt. Missing observations do not establish reclaim eligibility.',
            inputSchema:list,annotations:{readOnlyHint:true},
        },input=>tool(async()=>{
            const {machineID,projectID,workspaceID,after,view}=input;
            if(workspaceID) {
                if(after||view)throw new ApiError('INVALID_REQUEST',400);
                const data=await checked(true,{action:'detail',machineID,projectID,workspaceID,guidance:true,reclaim:true});
                return workspaceDetailSchema.parse(data).item;
            }
            const data=await checked(true,{action:'delivery-inventory',machineID,projectID,after,view,guidance:true,reclaim:true,separateMissing:true});
            return workspaceListSchema.parse(data);
        }));
        server.registerTool('happy_reclaim_workspace',{
            description:'Request reclamation for one managed worktree. For newly created workspaces this permanently deletes the checkout and its task temporary directory when the task has ended, the workspace is unused, and source is safely delivered. Existing intents keep their recorded semantics. Use happy_workspaces with the same workspaceID to check the original receipt; only released confirms completion.',
            inputSchema:workspaceRequestReclaimSchema,annotations:{destructiveHint:true,idempotentHint:true},
        },input=>tool(async()=>{
            if(!options.reclaimCredential?.())throw new ApiError('WORKSPACE_RECLAIM_UNAVAILABLE',503);
            const data=await checked(false,{action:'request-safe-reclaim',...input});
            const progress=workspaceReclaimProgressSchema.parse(data);
            if(progress.state==='waiting'||progress.state==='attention')schedule(0);
            return progress;
        }));
        const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
        try {
            await server.connect(transport);
            reply.hijack();
            reply.raw.on('close',()=>{void server.close().catch(()=>{});});
            await transport.handleRequest(req.raw,reply.raw,req.body);
        } catch {
            if(!reply.raw.headersSent) {reply.raw.writeHead(503,{'content-type':'application/json'});reply.raw.end('{"error":"mcp_unavailable"}');}
            await server.close();
        }
    });
    app.post(`${base}/reclaim-policy`, async req => {
        const target = workspaceReclaimScopeSchema.parse(req.body);
        const ownerID = owners.get(req)!;
        const { config, worker, projects } = workspaceOwnerScope(options.configFile, ownerID);
        if (worker.registration.machineID !== target.machineID) throw new ApiError('WORKSPACE_SCOPE_DENIED', 403);
        const project = projects.find(p => p.id === target.projectID);
        if (!project?.reclaimGrants.has(target.grantID)) return ok({ ...target, policy: 'manual' });
        const policy = project.policy;
        if (!policy.allowApply || !config.processProbeSocket) return ok({ ...target, policy: 'manual' });
        if (!lstatSync(config.processProbeSocket, { throwIfNoEntry: false })?.isSocket())
            throw new ApiError('WORKSPACE_INSPECTION_UNCONFIRMED', 503);
        try {
            await reclaimRemotePin({ ...policy, reclaimRemoteURL: policy.reclaimRemoteURL ?? reclaimPin(target.projectID) });
        } catch (error) {
            if (error instanceof ApiError && error.code === 'WORKSPACE_REMOTE_UNCONFIRMED') return ok({ ...target, policy: 'manual' });
            throw error;
        }
        // The background job must have its own credential and write scope, even when the caller can read the catalog.
        const credential = options.reclaimCredential?.();
        if (!credential) return ok({ ...target, policy: 'manual' });
        if (credential !== req.headers.authorization && await verifyOwner(credential) !== ownerID)
            throw new ApiError('WORKSPACE_SCOPE_DENIED', 403);
        const allowed = await verifyControl(credential, ownerID);
        return ok({ ...target, policy: allowed.includes(target.projectID) ? 'automatic' : 'manual' });
    });
    app.post(`${base}/closeout`,async req=>{
        const target=workspaceCardActionSchema.parse(req.body),ownerID=owners.get(req)!;
        scope(ownerID,target,allowedProjects.get(req));
        admitted.add(req);
        let receipt;
        try {
            receipt=workspaceCardReceiptSchema.parse(await execute(ownerID,target,undefined,req.headers.authorization));
        } catch (error) {
            // The child rejects these preconditions before recording the card operation.
            if (error instanceof ApiError && ['WORKSPACE_TASK_DISCARD_BINDING','WORKSPACE_CREATION_EVIDENCE_REQUIRED',
                'WORKSPACE_DISCARD_OPERATION_IN_PROGRESS','WORKSPACE_GRANT_NOT_ENROLLED','WORKSPACE_OPERATION_LIMIT','WORKSPACE_DELIVERY_AUTHORIZATION_REQUIRED','WORKSPACE_DELIVERY_MERGE_UNCONFIRMED',
                'WORKSPACE_OPERATION_CONFLICT','WORKSPACE_GRANT_UNCONFIRMED','WORKSPACE_AUTHORIZATION_CHANGED'].includes(error.code))
                admitted.delete(req);
            throw error;
        }
        scope(ownerID,target,new Set(await verifyControl(req.headers.authorization,ownerID)));
        if (target.action!=='sync-local-main') schedule(0);
        return ok(receipt);
    });
    app.post(`${base}/admission`, async req => {
        const request = workspaceAdmissionRequestSchema.parse(req.body);
        const ownerID = owners.get(req)!;
        const current = workspaceOwnerScope(options.configFile,ownerID);
        if (current.worker.registration.machineID !== request.machineID) throw new ApiError('WORKSPACE_SCOPE_DENIED',403);
        const project = current.projects.find(p => p.id === request.projectID);
        const input=request.projectPolicy;
        if (!project && (request.action!=='register' || !input)) throw new ApiError('WORKSPACE_PROJECT_NOT_ENROLLED',403);
        if (input && (request.action!=='register' || request.choice!=='reclaim' || project && (!project.registered
            || project.policy.root!==input.root || project.policy.mainRef!=='refs/heads/'+input.mainBranch
            || project.policy.remote!==input.remote || project.policy.reclaimRemoteURL!==input.remoteURL)))
            throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
        const policy=project?.policy ?? workspacePolicySchema.parse({version:1,id:request.projectID,machineID:request.machineID,
            projectID:request.projectID,grantID:request.grantID,root:input!.root,remote:input!.remote,reclaimRemoteURL:input!.remoteURL,
            mainRef:'refs/heads/'+input!.mainBranch,allowApply:true});
        const candidate={id:request.projectID,policy};
        const worker=current.worker.registration, known=worker.projects.find(p=>p.directory===policy.root);
        if (!(known ? known.id===candidate.id : worker.directorySelection && directoryAllowed(policy.root,worker.directorySelection.roots)
            && directoryProjectID(policy.root)===candidate.id)) throw new ApiError('WORKSPACE_SCOPE_DENIED',403);
        if (!(await verifyControl(req.headers.authorization,ownerID,false,candidate)).includes(candidate.id)) throw new ApiError('WORKSPACE_SCOPE_DENIED',403);
        if (!policy.allowApply || !current.config.processProbeSocket || !lstatSync(current.config.processProbeSocket,{throwIfNoEntry:false})?.isSocket()) throw new ApiError('WORKSPACE_RECLAIM_POLICY_REQUIRED',409);
        if (request.choice === 'deliver' && !policy.delivery?.automatic) throw new ApiError('WORKSPACE_AUTOMATIC_DELIVERY_DISABLED',403);
        const credential = options.reclaimCredential?.();
        if (!credential || await verifyOwner(credential) !== ownerID || !(await verifyControl(credential,ownerID,false,candidate)).includes(candidate.id))
            throw new ApiError('WORKSPACE_OWNER_BACKGROUND_UNAVAILABLE',503);
        await readReclaimTarget({...policy,reclaimRemoteURL:policy.reclaimRemoteURL ?? reclaimPin(candidate.id)});
        await (options.verifyGrant ?? verifyWorkspaceGrant)(current.worker.endpoint,credential,current.worker.registration,request,policy.root);
        const latest = workspaceOwnerScope(options.configFile,ownerID).projects.find(p=>p.id===candidate.id);
        if (project && !latest || latest && canonicalBody(latest.policy)!==canonicalBody(policy)) throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED',403);
        if (request.action==='register') admitted.add(req);
        const allowedGrants = request.choice === 'reclaim'
            ? new Set([...(project?.configuredGrants ?? [policy.grantID]), request.grantID])
            : project?.configuredGrants;
        const evidence = workspaceAdmission(current.config.stateDirectory,ownerID,policy,request,allowedGrants);
        if (!project) registerProjectPolicy(current.config.stateDirectory,policy);
        return ok(evidence);
    });
    app.post(`${base}/catalog`,async req => {
        const s = workspaceOwnerScope(options.configFile,owners.get(req)!);
        return ok(workspaceCatalogSchema.parse({ ownerID:owners.get(req)!, machineID:s.worker.registration.machineID,machineName:s.worker.registration.name,automaticGC:false,
            ...((req.body as {ownerDiscard?:unknown}|undefined)?.ownerDiscard===true?{ownerDiscard:true,taskDiscard:true}:{}),
            projects:s.projects.filter(p=>allowedProjects.get(req)!.has(p.id)).map(p=>({id:p.id,name:p.name,allowApply:p.policy.allowApply,allowArchive:p.policy.allowArchive,allowDiscard:p.policy.allowApply})) }));
    });
    app.post(`${base}/read`,async req => {
        const request=workspaceReadSchema.parse(req.body),ownerID=owners.get(req)!;scope(ownerID,request,allowedProjects.get(req));
        const data=await execute(ownerID,request,undefined,req.headers.authorization);
        scope(ownerID,request,new Set(await verifyControl(req.headers.authorization,ownerID,true)));
        if(request.action==='inventory'||request.action==='delivery-inventory')return ok(workspaceListSchema.parse(data));
        if(request.action==='detail')return ok(workspaceDetailSchema.parse(data));
        const result=workspaceResultSchema.parse(data);
        if(request.operationID) {
            const intentKey = `operation:${ownerID}:${request.operationID}`;
            const intent=readIntent(intentKey);
            if(intent && (intent.request.machineID!==request.machineID||intent.request.projectID!==request.projectID||intent.request.workspaceID!==request.workspaceID))throw new ApiError('WORKSPACE_SCOPE_DENIED',403);
            if (result.operation?.state === 'removed' && intent && intent.status !== 'settled') {
                intents.set(intentKey, { ...intent, status: 'settled', receipt: result.operation, error: undefined });
            }
            const isScheduledPending = result.operation?.state === 'applying' && (intent?.request.action === 'schedule-discard' || result.operation.reason === 'scheduled_after_task_end');
            return ok({operationID:request.operationID,status:result.operation?(result.operation.state==='applying'?(isScheduledPending?'pending':'unknown'):'settled')
                :active.has(intentKey)?'pending':intent?.status==='settled'?'settled':'unknown',receipt:result.operation??intent?.receipt,error:result.operation?.state==='removed'?undefined:intent?.error});
        }
        return ok(result);
    });
    app.post(`${base}/delivery`,async req=>{
        const request=workspaceDeliveryRequestSchema.parse(req.body),ownerID=owners.get(req)!;
        scope(ownerID,request,allowedProjects.get(req));
        admitted.add(req);
        const result=workspaceDeliveryReceiptSchema.parse(await execute(ownerID,request,undefined,req.headers.authorization));
        scope(ownerID,request,new Set(await verifyControl(req.headers.authorization,ownerID)));
        return ok(result);
    });
    app.post(`${base}/reclaim`,async req=>{
        const request=workspaceRequestReclaimSchema.parse(req.body),ownerID=owners.get(req)!;
        scope(ownerID,request,allowedProjects.get(req));
        admitted.add(req);
        const result=workspaceReclaimProgressSchema.parse(await execute(ownerID,{action:'request-reclaim',...request},undefined,req.headers.authorization));
        scope(ownerID,request,new Set(await verifyControl(req.headers.authorization,ownerID)));
        if(result.state==='waiting'||result.state==='attention')schedule(0);
        return ok(result);
    });
    app.post(`${base}/write`,async req => {
        const request=workspaceWriteSchema.parse(req.body),ownerID=owners.get(req)!;scope(ownerID,request,allowedProjects.get(req));
        if(request.action==='plan'||request.action==='discard-plan'||request.action==='task-discard-plan'||request.action==='create-discard-plan') {
            plans.pruneExpired(now());
            if(plans.list('proof:').length>=100)throw new ApiError('WORKSPACE_PLAN_LIMIT',429);
            const plan=workspacePlanSchema.parse(await execute(ownerID,request,undefined,req.headers.authorization)),ticket=randomUUID();
            scope(ownerID,request,new Set(await verifyControl(req.headers.authorization,ownerID)));
            plans.set(`proof:${ticket}`,{ownerID,machineID:request.machineID,projectID:request.projectID,workspaceID:plan.workspaceID,plan,expiresAt:plan.expiresAt});
            return ok({ticket,plan});
        }
        const key=`operation:${ownerID}:${request.operationID}`,fp=hash(canonicalBody(request));
        let intent=readIntent(key);
        if(intent)admitted.add(req);
        if(intent && intent.fingerprint!==fp)throw new ApiError('WORKSPACE_OPERATION_CONFLICT',409);
        if(intent?.status==='settled')return ok({operationID:request.operationID,status:intent.status,receipt:intent.receipt,error:intent.error});
        if(active.has(key))return active.get(key);
        let plan: unknown;
        if(request.action==='apply'||request.action==='discard') {
            const raw=plans.get<unknown>(`proof:${request.ticket}`),saved=raw?storedPlanSchema.parse(raw):null;
            if(saved && (saved.ownerID!==ownerID||saved.machineID!==request.machineID||saved.projectID!==request.projectID||saved.workspaceID!==request.workspaceID))throw new ApiError('WORKSPACE_PLAN_INVALID',409);
            plan=saved?.plan ?? intent?.plan;
            const proof=workspacePlanSchema.safeParse(plan);
            if(!proof.success||proof.data.id!==request.confirmedPlanID || proof.data.workspaceID!==request.workspaceID
                || (proof.data.purpose==='discard')!==(request.action==='discard'))throw new ApiError('WORKSPACE_PLAN_INVALID',409);
            if((request.action==='discard'&&!proof.data.eligible || now()>proof.data.expiresAt) && !intent)throw new ApiError('WORKSPACE_PLAN_EXPIRED_OR_BLOCKED',409);
        }
        const previouslyUncertain=!!intent;
        if(!intent) {
            if(intents.list('operation:').length>=2000)throw new ApiError('WORKSPACE_OPERATION_LIMIT',409);
            intent={ownerID,fingerprint:fp,request,status:'pending',...(plan?{plan:workspacePlanSchema.parse(plan)}:{})};
            if(!intents.claim(key,intent))throw new ApiError('WORKSPACE_OPERATION_CONFLICT',409);
        }
        admitted.add(req);
        const current=intent;
        const promise=(async()=>{
            try {
                current.receipt=workspaceOperationSchema.parse(await execute(ownerID,request,plan,req.headers.authorization));
                current.status=current.receipt.state==='applying'?(request.action==='schedule-discard'?'pending':'unknown'):'settled';
                delete current.error;
                if (request.action==='schedule-discard' && current.status==='pending') schedule(0);
            }
            catch(error) {
                const code=error instanceof ApiError?error.code:'WORKSPACE_RESULT_UNKNOWN';
                const rejected=beforeEffect.has(code)||(request.action==='discard'||request.action==='schedule-discard')&&discardBeforeEffect.has(code);
                // A discard can report expiry only before it has written any lifecycle intent.
                const expiredWithoutIntent=request.action==='discard'&&code==='WORKSPACE_PLAN_EXPIRED_OR_BLOCKED';
                current.status=expiredWithoutIntent||(!previouslyUncertain&&rejected)?'settled':'unknown';
                current.error=code;
            }
            intents.set(key,current);
            // Revocation/account/project changes while a job ran do not return content.
            scope(ownerID,request,new Set(await verifyControl(req.headers.authorization,ownerID)));
            return ok({operationID:request.operationID,status:current.status,receipt:current.receipt,error:current.error});
        })().finally(()=>active.delete(key));
        active.set(key,promise);return promise;
    });
    app.addHook('onClose',async()=>{await Promise.allSettled([...active.values(),...reads,...(reclaiming?[reclaiming]:[])]);});
    return app;
}
