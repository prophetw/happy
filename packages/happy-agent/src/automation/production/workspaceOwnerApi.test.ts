import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, renameSync, linkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { WorkspaceLifecycle } from '../rest/workspaceLifecycle';
import { prepareWorkspace, workspaceGit, workspaceResources, workspaceResult } from '../rest/taskWorkspaces';
import { TaskScheduler } from '../rest/taskScheduler';
import { dueRequestedReclaims, readReclaimRequest, saveReclaimRequest } from '../rest/workspaceReclaimRequests';
import { workspaceOwnerFixture, fixtureGit } from '../rest/fixtures/workspaceOwnerFixture';
import { ApiError } from '../rest/schema';
import { executeWorkspaceReclamation, workspaceOwnerScope, workspaceOwnerControlProjects } from './workspaceOwner';
import { openWorkspaceLifecycle } from './workspaces';
import { directoryProjectID } from '../rest/schema';
import { createWorkspaceOwnerApi } from './workspaceOwnerApi';
const fixtures:Awaited<ReturnType<typeof workspaceOwnerFixture>>[]=[];
const fixture=async()=>{const f=await workspaceOwnerFixture();fixtures.push(f);return f;};
it('checks the exact automatic reclaim scope with the background credential without scheduling a cleanup', async () => {
    const f = await fixture();
    const config = JSON.parse(readFileSync(f.configFile, 'utf8'));
    const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
    const socket = join(f.root, 'probe.sock'), probe = createServer();
    await new Promise<void>(resolve => probe.listen(socket, resolve));
    save(f.configFile, { ...config, processProbeSocket: socket,
        projects: [{ ...config.projects[0], automaticReclaimGrants: ['second-dot'] }] });
    fixtureGit(f.repo, 'remote', 'add', 'origin', f.repo);
    const policy = { ...f.policy, remote: 'origin', reclaimRemoteURL: f.repo };
    save(f.policyFile, policy);
    const scope = { ...f.scope, grantID: f.policy.grantID };
    let authorized = true;
    const verifyControl = vi.fn(async (credential: string | undefined) => {
        expect(credential).toBe('Bearer background');
        return authorized ? [scope.projectID] : [];
    });
    const run = vi.fn(f.run);
    const app = createWorkspaceOwnerApi({ configFile: f.configFile, jobEntry: 'unused', verifyControl, run,
        verifyOwner: async () => 'fixture-owner', reclaimCredential: () => 'Bearer background' });
    const check = async (target = scope) => (await app.inject({ method: 'POST', url: '/api/workspace-owner/v1/reclaim-policy',
        headers: f.headers, payload: target })).json();
    try {
        expect((await check()).data).toEqual({ ...scope, policy: 'automatic' });
        expect((await check({ ...scope, grantID: 'second-dot' })).data.policy).toBe('automatic');
        expect((await check({ ...scope, grantID: 'other' })).data.policy).toBe('manual');
        expect((await check({ ...scope, projectID: 'unmanaged' })).data.policy).toBe('manual');
        expect((await check({ ...scope, machineID: 'other' })).error.code).toBe('WORKSPACE_SCOPE_DENIED');
        authorized = false;
        expect((await check()).data.policy).toBe('manual');
        save(f.policyFile, { ...policy, reclaimRemoteURL: undefined });
        authorized = true;
        expect((await check()).data.policy).toBe('manual');
        save(f.policyFile, { ...policy, reclaimRemoteURL: join(f.root, 'wrong-remote') });
        expect((await check()).data.policy).toBe('manual');
        expect(verifyControl).toHaveBeenCalledTimes(3);
        await new Promise<void>(resolve => probe.close(() => resolve()));
        save(f.policyFile, policy);
        expect((await check()).error.code).toBe('WORKSPACE_INSPECTION_UNCONFIRMED');
        expect(run).not.toHaveBeenCalled();
    } finally { if (probe.listening) probe.close(); await app.close(); }
});
afterEach(async()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();for(const f of fixtures.splice(0)){await f.app.close();rmSync(f.root,{recursive:true,force:true});}});

it('reclaims a second Dot on the same repository without consuming another grant’s pending request', async () => {
    const f = await fixture(), owner = 'fixture-owner';
    const config = JSON.parse(readFileSync(f.configFile, 'utf8'));
    config.projects[0].automaticReclaimGrants = ['second-dot'];
    writeFileSync(f.configFile, JSON.stringify(config));
    fixtureGit(f.repo, 'remote', 'add', 'origin', f.repo);
    writeFileSync(f.policyFile, JSON.stringify({ ...f.policy, remote: 'origin', reclaimRemoteURL: f.repo }));
    const w = await prepareWorkspace(f.queue, { requestID: 'second', grantID: 'second-dot', projectID: f.scope.projectID,
        root: f.repo, execution: { mode: 'worktree' } });
    const sessionID = 'second-session';
    f.queue.transaction(state => { state.workspaces.find(item => item.id === w.id)!.sessionID = sessionID; });
    const task = f.queue.enqueue({ requestID: 'second-send', grantID: w.grantID, workerID: 'fixture-worker', sessionID,
        workspaceID: w.id, authorization: '', text: 'work', resources: workspaceResources(w, sessionID) });
    const scheduler = new TaskScheduler(f.queue, { authorize: async () => {}, send: async () => ({ seq: 1, id: 'second-message' }),
        observe: async () => ({ process: 'stopped', cursor: 1, seq: 1, outcome: 'completed', ...await workspaceResult(w) }), stop: async () => {} });
    await scheduler.tick(); await scheduler.tick();
    const activity = async () => ({ confirmed: true, blockers: [], fingerprint: 'fixture-clear' });
    const scan = (grant: string) => executeWorkspaceReclamation(f.configFile, owner, f.scope.projectID, async () => {}, activity, true, grant);
    // Create a due request using the second Dot's binding, then run a different grant first.
    const lifecycle = openWorkspaceLifecycle(f.workerFile, f.policyFile, { homeDirectory: f.home, readOnly: false,
        activity, automaticReclaimGrant: w.grantID }).lifecycle;
    const request = await lifecycle.requestReclaim(w.id, owner);
    await scan(f.policy.grantID);
    expect(readReclaimRequest(f.queue.directory, w.id)?.progress).toEqual(request);
    expect(existsSync(w.cwd)).toBe(true);
    await expect(scan('unregistered')).rejects.toThrow('WORKSPACE_SCOPE_DENIED');
    await scan(w.grantID);
    expect(f.queue.receipt(task).execution).toMatchObject({ reclaimState: 'released', reclaimOperationID: request.operationID });
    expect(existsSync(w.cwd)).toBe(false);
}, 20_000);

it('uses account-owner auth and exact project scope; rejects model/service credentials and unknown request fields',async()=>{
    const f=await fixture();
    expect((await f.api('/catalog',{}, {authorization:'Bearer other-owner'})).status).toBe(403);
    expect((await f.api('/catalog',{}, {authorization:'HappyService fixture'})).status).toBe(401);
    expect((await f.api('/catalog',{}, {authorization:'Bearer hsvc1.fixture.invalid'})).status).toBe(401);
    expect((await f.api('/catalog',{}, {origin:'https://evil.invalid'})).status).toBe(403);
    expect((await f.api('/catalog',{})).body.data.projects.map((p:any)=>p.id)).toEqual([f.scope.projectID]);
    expect((await f.api('/read',{action:'inventory',...f.scope,projectID:'other-project'})).status).toBe(403);
    expect((await f.api('/read',{action:'inventory',...f.scope,path:'/tmp'})).status).toBe(400);
});
it('projects bounded identifiers without task text, policy secrets or duplicate Dot/task rows',async()=>{
    const f=await fixture();const a=await f.api('/read',{action:'inventory',...f.scope,limit:5});
    expect(a.body.data.total).toBe(6);expect(a.body.data.items).toHaveLength(5);expect(a.body.data.next).toBeTruthy();
    const b=await f.api('/read',{action:'inventory',...f.scope,after:a.body.data.next,limit:5});expect(b.body.data.items).toHaveLength(1);
    expect(new Set([...a.body.data.items,...b.body.data.items].map((x:any)=>x.directory)).size).toBe(6);
    expect(JSON.stringify(a.body)).not.toContain('synthetic fixture input');expect(JSON.stringify(a.body)).not.toContain('publicKey');
});
it('returns simultaneous scoped blockers and a bounded temporary listing only to opted-in reads',async()=>{
    const f=await fixture(), w=f.workspaces.live;
    const temporary=join(w.temporaryDirectory,'known-name-unverified-content');
    writeFileSync(temporary,'retained workspace material');
    const request=f.request('live','detail');
    const older=await f.api('/read',request);
    expect(older.body.data.item).not.toHaveProperty('reclaimGuidance');
    const scoped=await f.api('/read',{action:'delivery-inventory',...f.scope,requestID:'send-live',guidance:true});
    const summary=scoped.body.data.items[0].reclaimGuidance;
    expect(summary.reasons).toEqual(expect.arrayContaining(['WORKSPACE_TEMPORARY_ARTIFACTS','live_session_or_process']));
    expect(summary.temporary).toEqual({directory:w.temporaryDirectory,count:1,bounded:false});
    const details=await f.api('/read',{...request,guidance:true});
    expect(details.body.data.item.reclaimGuidance.temporary.names).toEqual(['known-name-unverified-content']);
    expect(details.body.data.plan.eligible).toBe(false);
    expect(readFileSync(temporary,'utf8')).toBe('retained workspace material');
    expect((await f.api('/read',{...request,guidance:true,projectID:'foreign'})).status).toBe(403);
    rmSync(temporary);f.blockers.delete(w.id);
    const fresh=await f.api('/read',{...request,guidance:true});
    expect(fresh.body.data.item.reclaimGuidance.reasons).toEqual([]);
    expect(existsSync(w.cwd)).toBe(true);
});
it('keeps the older guided contract and records one scoped one-click intent',async()=>{
    const f=await fixture(), w=f.workspaces.live;
    const request={...f.scope,workspaceID:w.id};
    expect((await f.api('/reclaim',{...request,projectID:'foreign'})).status).toBe(403);
    const old=await f.api('/read',{...request,action:'detail',guidance:true});
    expect(old.body.data.item).not.toHaveProperty('canRequestReclaim');
    expect(old.body.data.item).not.toHaveProperty('reclaimRequest');
    const receipt=await f.api('/reclaim',request);
    const again=await f.api('/reclaim',request);
    expect(receipt.body.data).toMatchObject({state:'waiting'});
    expect(again.body.data.operationID).toBe(receipt.body.data.operationID);
    const observed=await f.api('/read',{...request,action:'detail',guidance:true,reclaim:true});
    expect(observed.body.data.item.reclaimRequest).toEqual(receipt.body.data);
    expect(existsSync(w.cwd)).toBe(true);
});
it('wakes closeout after a registered reclaim and continues with another project if the first fails',async()=>{
    const f=await fixture();
    const save=(path:string,data:unknown)=>writeFileSync(path,JSON.stringify(data),{mode:0o600});
    const worker=JSON.parse(readFileSync(f.workerFile,'utf8')), config=JSON.parse(readFileSync(f.configFile,'utf8'));
    const secondRoot=join(f.root,'second'), secondPolicy=join(f.root,'second.json');
    mkdirSync(secondRoot);
    worker.registration.projects.push({id:'second',directory:secondRoot,sessionIDs:[]});
    config.projects.push({id:'second',name:'Second project',policyFile:secondPolicy});
    save(f.workerFile,worker);save(f.configFile,config);
    save(f.policyFile,{...f.policy,remote:'origin'});
    save(secondPolicy,{...f.policy,remote:'origin',projectID:'second',root:secondRoot});
    const seen:string[]=[];
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
    const app=createWorkspaceOwnerApi({configFile:f.configFile,jobEntry:'fixture-not-spawned',
        reclaimCredential:()=>f.headers.authorization,verifyOwner:async()=>worker.registration.userID,
        verifyControl:async()=>[f.scope.projectID,'second'],run:async(owner,request,plan,authorization)=>{
            const action=request as {action:string;projectID:string};
            if(action.action!=='automatic-reclamation')return f.run(owner,request,plan,authorization);
            seen.push(action.projectID);
            return action.projectID==='second'?{ok:true,data:{}}:{ok:false,error:{code:'WORKSPACE_INSPECTION_UNCONFIRMED'}};
        }});
    try {
        const response=await app.inject({method:'POST',url:'/api/workspace-owner/v1/reclaim',headers:f.headers,
            payload:{...f.scope,workspaceID:f.workspaces.live.id}});
        expect(response.statusCode).toBe(200);
        expect(response.json().data.state).toBe('waiting');
        await vi.waitFor(()=>expect(seen).toEqual([f.scope.projectID,'second']));
        expect(existsSync(f.workspaces.live.cwd)).toBe(true);
    } finally {
        await app.close();
        warn.mockRestore();
    }
});
it('requires server proof for resolution; plans/explicit apply retain task query, refs and reconstruction data',async()=>{
    const f=await fixture(),w=f.workspaces.ready,main=fixtureGit(f.repo,'rev-parse','main');
    const before=await f.api('/write',f.request('ready','plan'));expect(before.body.data.plan.eligible).toBe(false);
    await f.resolve('ready');const planned=await f.api('/write',f.request('ready','plan'));const {ticket,plan}=planned.body.data;
    expect(plan.eligible).toBe(true);
    const request=f.request('ready','apply',{operationID:'remove-ready',ticket,confirmedPlanID:plan.id});
    const result=await f.api('/write',request);expect(result.body.data.receipt.state).toBe('removed');expect(existsSync(w.cwd)).toBe(false);
    expect(fixtureGit(f.repo,'rev-parse','main')).toBe(main);expect(fixtureGit(f.repo,'rev-parse',w.branch!)).toBe(main);
    expect((await f.api('/read',f.request('ready','result',{operationID:'remove-ready'}))).body.data.receipt.state).toBe('removed');
    const history=(await f.api('/read',f.request('ready','result'))).body.data;expect(history.operations).toHaveLength(2);expect(history.rebuild.command).toBe('git');
    const rebuild=history.rebuild;fixtureGit(rebuild.args[1],...rebuild.args.slice(2));expect(readFileSync(join(rebuild.args.at(-2),'base.txt'),'utf8')).toBe('synthetic code\n');
    expect((await f.api('/write',request)).body.data.receipt.state).toBe('removed');expect(existsSync(rebuild.args.at(-2))).toBe(true);
});
it('rejects forged/other-project tickets and rechecks dirty or live state after planning',async()=>{
    const f=await fixture();await f.resolve('ready');const p=(await f.api('/write',f.request('ready','plan'))).body.data;
    expect((await f.api('/write',f.request('ready','apply',{ticket:'forged',confirmedPlanID:p.plan.id,operationID:'forged'}))).status).toBe(409);
    writeFileSync(join(f.workspaces.ready.cwd,'new.txt'),'must retain');
    const result=await f.api('/write',f.request('ready','apply',{ticket:p.ticket,confirmedPlanID:p.plan.id,operationID:'dirty-change'}));
    expect(result.body.data.receipt?.state??result.body.data.error).not.toBe('removed');expect(existsSync(f.workspaces.ready.cwd)).toBe(true);
    await f.resolve('unknown-reply');const other=(await f.api('/write',f.request('unknown-reply','plan'))).body.data;
    f.blockers.set(f.workspaces['unknown-reply'].id,['live_session_or_process']);
    const blocked=await f.api('/write',f.request('unknown-reply','apply',{ticket:other.ticket,confirmedPlanID:other.plan.id,operationID:'live-change'}));
    expect(blocked.body.data.error??blocked.body.data.receipt?.state).not.toBe('removed');expect(existsSync(f.workspaces['unknown-reply'].cwd)).toBe(true);
});
it('keeps a stable operation during concurrent duplicate calls and rejects parameter changes',async()=>{
    const f=await fixture();await f.resolve('ready');const p=(await f.api('/write',f.request('ready','plan'))).body.data;
    let release!:()=>void;f.pause(()=>new Promise<void>(r=>{release=r;}));
    const request=f.request('ready','apply',{ticket:p.ticket,confirmedPlanID:p.plan.id,operationID:'duplicate'});
    const a=f.api('/write',request);await new Promise(r=>setTimeout(r,30));const b=f.api('/write',request);
    const conflict=await f.api('/write',{...request,confirmedPlanID:'a'.repeat(64)});expect(conflict.status).toBe(409);
    f.pause();release();const results=await Promise.all([a,b]);expect(results[0].body).toEqual(results[1].body);
    expect(results[0].body.data.receipt.state).toBe('removed');
});
it('does not accept fake integration, archive permission or an unknown result as completion',async()=>{
    const f=await fixture(),w=f.workspaces.ready;
    writeFileSync(join(w.cwd,'new-code.txt'),'new code');fixtureGit(w.cwd,'add','new-code.txt');fixtureGit(w.cwd,'commit','-qm','unique');
    const detail=(await f.api('/read',f.request('ready','detail'))).body.data;
    for(const kind of ['integrated','archived']) {
        const r=await f.api('/write',f.request('ready','resolve',{operationID:'deny-'+kind,revision:detail.item.revision,head:detail.inspectedHead,kind}));
        expect(r.body.data.error).toBe(kind==='integrated'?'WORKSPACE_NOT_IN_MAIN':'WORKSPACE_DISPOSITION_NOT_AUTHORIZED');
    }
    const unknown=await f.api('/read',f.request('ready','result',{operationID:'no-such-operation'}));expect(unknown.body.data.status).toBe('unknown');expect(unknown.body.data.receipt).toBeUndefined();
});
it('refuses expired plans and policy or project changes without removing a directory',async()=>{
    const f=await fixture();await f.resolve('ready');const p=(await f.api('/write',f.request('ready','plan'))).body.data;
    f.advance(70000);
    expect((await f.api('/write',f.request('ready','apply',{ticket:p.ticket,confirmedPlanID:p.plan.id,operationID:'expired'}))).status).toBe(409);
    expect(existsSync(f.workspaces.ready.cwd)).toBe(true);
    f.advance(-70000);const fresh=(await f.api('/write',f.request('ready','plan'))).body.data;
    writeFileSync(f.policyFile,JSON.stringify({...f.policy,allowApply:false}),{mode:0o600});
    const blocked=await f.api('/write',f.request('ready','apply',{ticket:fresh.ticket,confirmedPlanID:fresh.plan.id,operationID:'policy-changed'}));
    expect(blocked.body.data.receipt?.state??blocked.body.data.error).not.toBe('removed');expect(existsSync(f.workspaces.ready.cwd)).toBe(true);
    const worker=JSON.parse(readFileSync(f.workerFile,'utf8'));worker.registration.projects=[];writeFileSync(f.workerFile,JSON.stringify(worker));
    expect((await f.api('/catalog',{})).status).not.toBe(200);
});
it('does not settle an old unknown operation merely because its retry was rejected as busy',async()=>{
    const f=await fixture();await f.resolve('ready');const p=(await f.api('/write',f.request('ready','plan'))).body.data;
    const request=f.request('ready','apply',{ticket:p.ticket,confirmedPlanID:p.plan.id,operationID:'unknown-retry'});
    f.pause(async()=>{throw new ApiError('WORKSPACE_RESULT_UNKNOWN',503);});expect((await f.api('/write',request)).body.data.status).toBe('unknown');
    f.pause(async()=>{throw new ApiError('WORKSPACE_MANAGER_BUSY',429);});expect((await f.api('/write',request)).body.data.status).toBe('unknown');
    expect(existsSync(f.workspaces.ready.cwd)).toBe(true);f.pause();
});
it('marks a response withheld after completed side effects as unknown, then queries the original receipt after reauthorization',async()=>{
    const f=await fixture();await f.resolve('ready');const p=(await f.api('/write',f.request('ready','plan'))).body.data;
    f.afterJob(()=>f.control(false));
    const result=await f.api('/write',f.request('ready','apply',{ticket:p.ticket,confirmedPlanID:p.plan.id,operationID:'post-revocation'}));
    expect(result.status).toBe(403);expect(result.body.dispatch).toBe('unknown');expect(existsSync(f.workspaces.ready.cwd)).toBe(false);
    f.afterJob();f.control(true);
    expect((await f.api('/read',f.request('ready','result',{operationID:'post-revocation'}))).body.data.receipt.state).toBe('removed');
});
it('accepts genuine directory-selection scope using the same Control/Worker rule, without changing the registration or CLI permissions',async()=>{
    const f=await fixture(),projectID=directoryProjectID(f.repo);
    const worker=JSON.parse(readFileSync(f.workerFile,'utf8'));worker.registration.projects=[{id:'other',directory:join(f.root,'other'),sessionIDs:[]}];worker.registration.directorySelection={roots:[f.root]};writeFileSync(f.workerFile,JSON.stringify(worker));
    writeFileSync(f.policyFile,JSON.stringify({...f.policy,projectID}));const config=JSON.parse(readFileSync(f.configFile,'utf8'));config.projects[0].id=projectID;writeFileSync(f.configFile,JSON.stringify(config));
    expect(workspaceOwnerScope(f.configFile,'fixture-owner').projects[0].id).toBe(projectID);
    expect(()=>openWorkspaceLifecycle(f.workerFile,f.policyFile,{homeDirectory:f.home})).toThrow('WORKSPACE_SCOPE_DENIED');
    expect(openWorkspaceLifecycle(f.workerFile,f.policyFile,{homeDirectory:f.home,ownerDirectorySelection:true}).lifecycle.policy.projectID).toBe(projectID);
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,json:async()=>({version:1,ok:true,data:{workers:[{id:'fixture-worker',machineID:'fixture-machine',projects:[{id:'other',directory:join(f.root,'other')}],directorySelection:{roots:[f.root]},directoryScopes:1}]}})}));
    expect(await workspaceOwnerControlProjects(f.configFile,'Bearer fixture-owner','fixture-owner')).toEqual([projectID]);
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,json:async()=>({version:1,ok:true,data:{workers:[
        {id:'fixture-worker',machineID:'fixture-machine',projects:[],directorySelection:{roots:[f.root]}}
    ]}})}));
    expect(await workspaceOwnerControlProjects(f.configFile,'Bearer fixture-owner','fixture-owner',true)).toEqual([projectID]);
    await expect(workspaceOwnerControlProjects(f.configFile,'Bearer fixture-owner','fixture-owner')).rejects.toThrow('WORKSPACE_CONTROL_UNAVAILABLE');
});


it('automatically settles opted-in work through owner-authorized business acceptance and retains occupied work',async()=>{
    const f=await workspaceOwnerFixture(undefined,true);fixtures.push(f);
    const finalize=(name:string)=>f.request(name,'finalize-integrated',{
        operationID:'finalize-'+name,head:f.workspaces[name].baseCommit,evidence:'Fixture acceptance confirmed independently',
    });
    expect((await f.api('/write',finalize('ready'),{authorization:'Bearer other-owner'})).status).toBe(403);
    expect((await f.api('/read',f.request('ready','detail'))).body.data.item.canFinalizeIntegrated).toBe(true);
    const ready=await f.api('/write',finalize('ready'));
    expect(ready.body.data.receipt.state).toBe('removed');
    expect(existsSync(f.workspaces.ready.cwd)).toBe(false);
    expect((await f.api('/write',finalize('ready'))).body.data.receipt).toEqual(ready.body.data.receipt);
    expect((await f.api('/read',f.request('ready','result',{operationID:'finalize-ready'}))).body.data.receipt.state).toBe('removed');
    for(const [name,reason] of [['dirty','staged_unstaged_or_untracked'],['live','live_session_or_process']]){
        const blocked=await f.api('/write',finalize(name));
        expect(blocked.body.data.receipt).toMatchObject({state:'failed',reason});
        expect(existsSync(f.workspaces[name].cwd)).toBe(true);
    }
});

it('exposes only the two workspace tools through Owner MCP and routes reclaim through the strict action',async()=>{
    const f=await fixture(),calls:string[]=[],remote=join(f.root,'remote.git');
    fixtureGit(f.repo,'init','--bare',remote);fixtureGit(f.repo,'remote','add','origin',remote);fixtureGit(f.repo,'push','origin','main');
    writeFileSync(f.policyFile,JSON.stringify({...f.policy,remote:'origin'}));
    vi.stubEnv('HAPPY_WORKSPACE_RECLAIM_REMOTE_PINS',JSON.stringify({[f.scope.projectID]:remote}));
    const app=createWorkspaceOwnerApi({
        configFile:f.configFile,jobEntry:'fixture-not-spawned',reclaimCredential:()=>f.headers.authorization,
        verifyOwner:async auth=>{if(auth!==f.headers.authorization)throw new ApiError('OWNER_AUTH_REQUIRED',401);return 'fixture-owner';},
        verifyControl:async()=>[f.scope.projectID],
        run:async(owner,request,plan,auth)=>{
            const {action}=request as {action:string};
            calls.push(action);
            if(action==='automatic-reclamation')return {ok:true,data:{}};
            return f.run(owner,request,plan,auth);
        },
    });
    try {
        const url=await app.listen({host:'127.0.0.1',port:0})+'/api/workspace-owner/v1/mcp';
        const rpc=(method:string,params:unknown={},headers:Record<string,string>={})=>fetch(url,{
            method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json',
                authorization:f.headers.authorization,...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
        });
        expect((await rpc('tools/list',{}, {authorization:'Bearer hsvc1.fixture.invalid'})).status).toBe(401);
        expect((await rpc('tools/list',{}, {origin:'https://evil.invalid'})).status).toBe(403);
        const list=await (await rpc('tools/list')).json() as {result:{tools:{name:string}[]}};
        expect(list.result.tools.map((t:{name:string})=>t.name)).toEqual(['happy_workspaces','happy_reclaim_workspace']);
        const args={...f.scope,workspaceID:f.workspaces.ready.id};
        const call=async(name:string,input:Record<string,unknown>)=>{
            const response=await rpc('tools/call',{name,arguments:input});
            expect(response.status).toBe(200);
            return (await response.json() as {result:{isError?:boolean;structuredContent:{data?:unknown;error?:{code:string}}}}).result;
        };
        const inspected=await call('happy_workspaces',args);
        expect(inspected.structuredContent.data).toMatchObject({id:args.workspaceID});
        expect(JSON.stringify(inspected)).not.toContain('synthetic fixture input');
        const denied=await call('happy_reclaim_workspace',{...args,projectID:'foreign'});
        expect(denied.isError).toBe(true);expect(denied.structuredContent.error?.code).toBe('WORKSPACE_SCOPE_DENIED');
        const queued=await call('happy_reclaim_workspace',args);
        expect(queued.structuredContent.data).toMatchObject({operationID:expect.stringMatching(/^[0-9a-f]{64}$/),state:'waiting'});
        expect((await call('happy_workspaces',args)).structuredContent.data).toMatchObject({reclaimRequest:queued.structuredContent.data});
        expect(calls.filter(x=>x==='request-safe-reclaim')).toHaveLength(1);
        expect(calls).not.toContain('request-reclaim');
    } finally {await app.close();}
});


it('allows self-service owner confirmation to discard a dirty, unmerged checkout even when policy omits allowDiscard',async()=>{
    const f=await fixture(),w=f.workspaces.dirty;
    expect((await f.api('/catalog',{})).body.data.ownerDiscard).toBeUndefined();
    expect((await f.api('/catalog',{ownerDiscard:true})).body.data.ownerDiscard).toBe(true);
    // Authenticated Owner self-service manual deletion works without manually flipping allowDiscard.
    expect((await f.api('/write',f.request('dirty','discard-plan'))).body.data.plan.eligible).toBe(true);
    const old=await f.api('/reclaim',{...f.scope,workspaceID:w.id});
    const pending=readReclaimRequest(f.queue.directory,w.id)!;
    expect(pending.progress.state).toBe('waiting');
    // Waiting reclaim (before archiving moves files) does not trap user manual deletion; active archiving still blocks.
    expect((await f.api('/write',f.request('dirty','discard-plan'))).body.data.plan.eligible).toBe(true);
    saveReclaimRequest(f.queue.directory,{...pending,progress:{...pending.progress,state:'archiving'}});
    expect((await f.api('/write',f.request('dirty','discard-plan'))).body.data.plan.reasons).toContain('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
    saveReclaimRequest(f.queue.directory,{...pending,progress:{...pending.progress,state:'attention',reason:'WORKSPACE_ARCHIVE_UNSUPPORTED_FILE'}});
    const base=fixtureGit(f.repo,'rev-parse','main');
    writeFileSync(join(w.cwd,'local.txt'),'unmerged commit');
    fixtureGit(w.cwd,'add','local.txt');fixtureGit(w.cwd,'commit','-qm','local only');
    writeFileSync(join(w.cwd,'base.txt'),'staged material');fixtureGit(w.cwd,'add','base.txt');
    writeFileSync(join(w.cwd,'base.txt'),'unstaged material');
    const outside=join(f.repo,'base.txt');
    symlinkSync(f.repo,join(w.temporaryDirectory,'outside'));
    linkSync(outside,join(w.temporaryDirectory,'hardlink'));
    execFileSync('mkfifo',[join(w.temporaryDirectory,'pipe')]);
    const protectedFile=readFileSync(outside,'utf8');
    const head=fixtureGit(w.cwd,'rev-parse','HEAD');
    const proof=(await f.api('/write',f.request('dirty','discard-plan'))).body.data;
    expect(proof.plan).toMatchObject({eligible:true,head,branch:w.branch,purpose:'discard'});
    const confirm=f.request('dirty','discard',{operationID:'owner-discard',ticket:proof.ticket,confirmedPlanID:proof.plan.id});
    expect((await f.api('/write',{...confirm,workspaceID:f.workspaces.ready.id})).status).toBe(409);
    expect((await f.api('/write',confirm,{authorization:'Bearer other-owner'})).status).toBe(403);
    expect((await f.api('/write',{...confirm,action:'apply'})).status).toBe(409);
    const ordinary=(await f.api('/write',f.request('dirty','plan'))).body.data;
    expect((await f.api('/write',{...confirm,ticket:ordinary.ticket,confirmedPlanID:ordinary.plan.id})).status).toBe(409);
    const applied=await f.api('/write',confirm), replay=await f.api('/write',confirm);
    expect(applied.body.data).toMatchObject({status:'settled',receipt:{state:'removed',head,branch:w.branch}});
    expect(replay.body.data).toEqual(applied.body.data);
    expect(existsSync(w.cwd)).toBe(false);
    expect(existsSync(w.temporaryDirectory)).toBe(false);
    expect(fixtureGit(f.repo,'worktree','list','--porcelain')).not.toContain(w.cwd);
    expect(fixtureGit(f.repo,'for-each-ref','--format=%(refname)','refs/heads/'+w.branch)).toBe('');
    expect(fixtureGit(f.repo,'rev-parse','main')).toBe(base);
    expect(readFileSync(outside,'utf8')).toBe(protectedFile);
    expect(existsSync(f.workspaces.ready.cwd)).toBe(true);
    const history=await f.api('/read',f.request('dirty','detail',{reclaim:true}));
    expect(history.body.data.item).toMatchObject({state:'retired',tasks:[{requestID:'send-dirty',state:'completed'}],
        reclaimRequest:{operationID:old.body.data.operationID,state:'attention',reason:'WORKSPACE_ARCHIVE_UNSUPPORTED_FILE'}});
    expect(history.body.data.result.rebuild).toBeUndefined();
    expect(dueRequestedReclaims(f.queue.directory,Date.now()+120000).map(r=>r.workspaceID)).not.toContain(w.id);
});

it('keeps two-sided absence in history; blocks occupied, replaced or out-of-scope objects',async()=>{
    const f=await fixture();
    writeFileSync(f.policyFile,JSON.stringify({...f.policy,allowDiscard:true}));
    const list=async(view:string)=> (await f.api('/read',{action:'delivery-inventory',...f.scope,limit:5,view,separateMissing:true})).body.data;
    const occupied=await f.api('/write',f.request('live','discard-plan'));
    expect(occupied.body.data.plan.reasons).toContain('live_session_or_process');
    expect(occupied.body.data.plan.canScheduleDiscard).toBe(true);
    f.blockers.set(f.workspaces.live.id,['mount_reference']);
    expect((await f.api('/write',f.request('live','discard-plan'))).body.data.plan.reasons).toContain('mount_reference');
    // Verifiable legacy worktrees auto-verify ownership for self-service deletion; foreign-owned worktrees are rejected.
    const legacy=await f.api('/write',f.request('legacy','discard-plan'));
    expect(legacy.body.data.plan.eligible).toBe(true);
    f.queue.transaction(s => { s.workspaces.find(x => x.id === f.workspaces.legacy.id)!.managedBy = { machineID: 'other-machine', uid: 99999 }; });
    expect((await f.api('/write',f.request('legacy','discard-plan'))).body.data.plan.reasons).toContain('WORKSPACE_OWNER_MISMATCH');
    f.queue.transaction(s => { delete s.workspaces.find(x => x.id === f.workspaces.legacy.id)!.managedBy; });
    const w=f.workspaces.ready, peer=f.workspaces.dirty;
    const policy={...f.policy,allowDiscard:true};
    writeFileSync(f.policyFile,JSON.stringify({...policy,protectedDirectories:[w.cwd]}));
    expect((await f.api('/write',f.request('ready','discard-plan'))).body.data.plan.reasons).toContain('WORKSPACE_PROTECTED_DIRECTORY');
    writeFileSync(f.policyFile,JSON.stringify(policy));
    const proof=(await f.api('/write',f.request('ready','discard-plan'))).body.data;
    renameSync(w.temporaryDirectory,w.temporaryDirectory+'-preserved');
    symlinkSync(peer.temporaryDirectory,w.temporaryDirectory);
    const result=await f.api('/write',f.request('ready','discard',{operationID:'changed-dir',ticket:proof.ticket,confirmedPlanID:proof.plan.id}));
    expect(result.body.data).toMatchObject({status:'settled',error:'WORKSPACE_PATH_CHANGED'});
    expect(existsSync(w.cwd)).toBe(true);expect(existsSync(peer.temporaryDirectory)).toBe(true);
    const both=f.workspaces.unconfirmed, one=f.workspaces.live;
    fixtureGit(f.repo,'worktree','remove','--',both.cwd);
    renameSync(one.cwd,one.cwd+'-alone');
    expect((await list('missing')).items.map((i:{id:string})=>i.id)).toEqual([both.id]);
    expect((await list('released')).total).toBe(0);
    const pending=await list('pending');
    expect(pending.total).toBe(5);
    expect(pending.items.at(-1)).toMatchObject({id:one.id,delivery:{directory:'missing',registration:'registered'}});
});

it.each(['worktree-registration','branch-ref'])('resumes the confirmed discard after interruption at %s',async step=>{
    const f=await fixture(),w=f.workspaces.ready;
    const policy={...f.policy,allowDiscard:true};
    const clear=async()=>({confirmed:true,blockers:[],fingerprint:'fixture-idle'});
    let abort=true, attempts=0;
    const io:typeof workspaceGit=async(cwd,args,...rest)=>{
        if(step==='worktree-registration'?args[0]==='worktree'&&args[1]==='remove':args.includes('update-ref')&&args.includes('--no-deref')) {
            attempts++;
            if(abort) {
                if(step==='worktree-registration') rmSync(w.cwd,{recursive:true});
                throw Error('fixture interrupted before Git metadata cleanup');
            }
        }
        return workspaceGit(cwd,args,...rest);
    };
    const active=new WorkspaceLifecycle(f.queue,policy,clear,Date.now,io,undefined,undefined,clear);
    const plan=await active.discardPlan(w.id);
    const first=await active.discard(plan,'same-operator-intent');
    expect(first.state).toBe('applying');
    expect(active.result(w.id,'same-operator-intent')).toMatchObject({workspaceState:'retiring',operation:{state:'applying'}});
    expect(existsSync(w.cwd)).toBe(false);
    expect(fixtureGit(f.repo,'worktree','list','--porcelain').includes(w.cwd)).toBe(step==='worktree-registration');
    expect(fixtureGit(f.repo,'for-each-ref','--format=%(refname)','refs/heads/'+w.branch)).not.toBe('');
    abort=false;
    const newOwner=new WorkspaceLifecycle(f.queue,policy,clear,()=>plan.expiresAt+1000,io,undefined,undefined,clear);
    expect((await newOwner.discard(plan,'same-operator-intent')).state).toBe('removed');
    expect((await newOwner.discard(plan,'same-operator-intent')).state).toBe('removed');
    expect(attempts).toBe(2);
    expect(fixtureGit(f.repo,'for-each-ref','--format=%(refname)','refs/heads/'+w.branch)).toBe('');
    expect(newOwner.result(w.id)).toMatchObject({workspaceState:'retired'});
});

it('derives one failed task workspace from queue evidence and rechecks exact binding before removing it',async()=>{
    const f=await fixture(),w=f.workspaces.dirty;
    const failed=f.queue.tasks().find(task=>task.workspaceID===w.id)!;
    f.queue.update(failed.id,task=>{task.state='failed';});
    const task={queueID:failed.id,requestID:failed.requestID,sessionID:failed.sessionID};
    const input={action:'task-discard-plan',...f.scope,task};
    expect((await f.api('/write',input)).body.data.plan).toMatchObject({eligible:true,reasons:[]});
    expect((await f.api('/write',{...input,task:{...task,requestID:'foreign'}})).status).toBe(409);
    expect((await f.api('/write',{...input,task:{...task,sessionID:f.workspaces.ready.sessionID??'foreign'}})).status).toBe(409);
    expect((await f.api('/write',{...input,workspaceID:f.workspaces.ready.id})).status).toBe(400);
    expect((await f.api('/write',input,{authorization:'Bearer other-owner'})).status).toBe(403);
    const proof=(await f.api('/write',input)).body.data;
    expect(proof.plan).toMatchObject({eligible:true,workspaceID:w.id,task,branch:w.branch,
        discardTarget:{directory:w.cwd,temporaryDirectory:w.temporaryDirectory}});
    const confirm={...f.scope,workspaceID:w.id,action:'discard',operationID:'task-confirmed-discard',
        ticket:proof.ticket,confirmedPlanID:proof.plan.id};
    f.queue.update(failed.id,task=>{task.state='completed';});
    expect((await f.api('/write',{...confirm,operationID:'state-changed'})).body.data).toMatchObject({
        status:'settled',error:'WORKSPACE_TASK_DISCARD_BINDING'});
    expect(existsSync(w.cwd)).toBe(true);
    f.queue.update(failed.id,task=>{task.state='failed';});
    const [one,two]=await Promise.all([f.api('/write',confirm),f.api('/write',confirm)]);
    expect(two.body.data).toEqual(one.body.data);
    expect(one.body.data).toMatchObject({status:'settled',receipt:{state:'removed',planID:proof.plan.id}});
    const read={action:'result',...f.scope,workspaceID:w.id,operationID:confirm.operationID,task};
    expect((await f.api('/read',read)).body.data).toMatchObject({status:'settled',receipt:{state:'removed',id:confirm.operationID}});
    expect((await f.api('/read',{...read,task:{...task,sessionID:'wrong'}})).status).toBe(409);
    expect(existsSync(w.cwd)).toBe(false);
    expect(existsSync(w.temporaryDirectory)).toBe(false);
    expect(existsSync(f.workspaces.ready.cwd)).toBe(true);
    expect(fixtureGit(f.repo,'for-each-ref','--format=%(refname)','refs/heads/'+w.branch)).toBe('');
});

it('binds a failed send to its shared checkout, rechecking every sibling before removal',async()=>{
    const f=await fixture(),w=f.workspaces.ready;
    writeFileSync(f.policyFile,JSON.stringify({...f.policy,allowDiscard:true}));
    const first=f.queue.tasks().find(task=>task.workspaceID===w.id)!;
    f.queue.update(first.id,t=>{t.state='failed';});
    const next=f.queue.enqueue({requestID:'second',grantID:first.grantID,workerID:first.workerID,sessionID:first.sessionID,
        workspaceID:w.id,authorization:'',text:'isolated second request',resources:first.resources});
    const input={action:'task-discard-plan',...f.scope,
        task:{queueID:first.id,sessionID:first.sessionID,requestID:first.requestID}};
    expect((await f.api('/write',input)).body.data.plan.reasons).toContain('queued_running_or_recovery_reference');
    f.queue.update(next.id,t=>{t.state='completed';});
    const proof=(await f.api('/write',input)).body.data;
    expect(proof.plan).toMatchObject({eligible:true,reasons:[]});
    writeFileSync(join(w.cwd,'sibling.txt'),'keep');
    const confirm=f.request('ready','discard',{operationID:'shared-dirty',ticket:proof.ticket,confirmedPlanID:proof.plan.id});
    expect((await f.api('/write',confirm)).body.data.error).toBe('WORKSPACE_UNSAVED_ARTIFACTS');
    expect(existsSync(w.cwd)).toBe(true);
    rmSync(join(w.cwd,'sibling.txt'));
    const fresh=(await f.api('/write',input)).body.data;
    expect((await f.api('/write',{...confirm,operationID:'shared-clean',ticket:fresh.ticket,confirmedPlanID:fresh.plan.id})).body.data.receipt.state).toBe('removed');
    expect(existsSync(w.cwd)).toBe(false);
    const {workspaceReclaimReceipt}=await import('../rest/workspaceCloseout');
    const retired=f.queue.workspaceById(w.id)!;
    expect(workspaceReclaimReceipt(f.queue.directory,retired,next).reclaim?.state).toBe('released');
    expect(workspaceReclaimReceipt(f.queue.directory,retired,{...next,sessionID:'foreign'}).reclaim).toBeUndefined();
},30000);

it('retires an archived read-only checkout under its original binding and preserves cold history',async()=>{
    const f=await fixture(),w=f.workspaces.legacy;
    const first=f.queue.tasks().find(t=>t.workspaceID===w.id)!;
    f.queue.transaction((state,cold)=>{
        const saved=state.workspaces.splice(state.workspaces.findIndex(row=>row.id===w.id),1)[0];
        saved.execution.mode='read-only';
        cold!.saveWorkspace(saved);
        cold!.saveTask(state.tasks.splice(state.tasks.findIndex(row=>row.id===first.id),1)[0]);
    });
    const proof=(await f.api('/write',f.request('legacy','discard-plan'))).body.data;
    expect(proof.plan).toMatchObject({eligible:true,reasons:[]});
    const res=await f.api('/write',f.request('legacy','discard',{operationID:'cold',ticket:proof.ticket,confirmedPlanID:proof.plan.id}));
    expect(res.body.data.receipt.state).toBe('removed');
    expect(f.queue.workspaceById(w.id)?.retirement?.phase).toBe('retired');
    expect(f.queue.tasks().find(row=>row.id===first.id)?.state).toBe('completed');
    expect(existsSync(w.cwd)).toBe(false);
},30000);

it('rechecks the same failed automatic operation on manual retry and preserves the original branch after detaching',async()=>{
    const f=await fixture(), w=f.workspaces.ready;
    const current=f.queue.tasks().find(t=>t.workspaceID===w.id)!;
    f.queue.update(current.id,t=>{t.state='failed';});
    const original=fixtureGit(w.cwd,'rev-parse','HEAD');
    fixtureGit(w.cwd,'checkout','--detach','-q');
    writeFileSync(join(w.cwd,'pending.txt'),'unique');
    fixtureGit(w.cwd,'add','pending.txt');fixtureGit(w.cwd,'commit','-qm','detached result');
    const head=fixtureGit(w.cwd,'rev-parse','HEAD');
    const run=()=>executeWorkspaceReclamation(f.configFile,'fixture-owner',f.policy.projectID,async()=>{},async()=>({confirmed:true,blockers:[],fingerprint:'idle'}),false);
    const binding=(await f.api('/read',f.request('ready','detail'))).body.data.plan.binding;
    const {hash}=await import('../journal');
    const {canonicalBody}=await import('../rest/auth');
    const {workspacePolicySchema}=await import('../rest/workspaceLifecycle');
    const policy=hash(canonicalBody(workspacePolicySchema.parse(f.policy)));
    const operationID='a'.repeat(64);
    saveReclaimRequest(f.queue.directory,{workspaceID:w.id,binding,projectID:f.policy.projectID,ownerID:'fixture-owner',policy,
        progress:{operationID,permanent:true,state:'waiting',updatedAt:Date.now()},nextAt:0,attempts:0},true);
    await run();
    expect(existsSync(w.cwd)).toBe(true);
    expect(readReclaimRequest(f.queue.directory,w.id)?.progress.reason).toBe('WORKSPACE_NOT_IN_MAIN');
    expect((await f.api('/write',f.request('ready','discard-plan'))).body.data.plan.eligible).toBe(false);
    fixtureGit(f.repo,'merge','--ff-only',head);
    const prior=readReclaimRequest(f.queue.directory,w.id)!;
    saveReclaimRequest(f.queue.directory,{...prior,progress:{...prior.progress,state:'attention',reason:'WORKSPACE_HEAD_UNREFERENCED'},nextAt:Date.now()+1800000,attempts:6},true);
    const reply=await f.api('/reclaim',{...f.scope,workspaceID:w.id});
    expect(reply.body.data).toMatchObject({operationID,state:'waiting',permanent:true});
    expect(readReclaimRequest(f.queue.directory,w.id,true)?.attempts).toBe(0);
    expect(readReclaimRequest(f.queue.directory,w.id,false)).toBeUndefined();
    await run();
    expect(readReclaimRequest(f.queue.directory,w.id)?.progress).toMatchObject({operationID,state:'released',releaseKind:'merged'});
    expect(existsSync(w.cwd)).toBe(false);
    expect(fixtureGit(f.repo,'rev-parse',w.branch!)).toBe(original);
},30000);

it('manually removes a merged detached checkout with no branch deletion',async()=>{
    const f=await fixture(), w=f.workspaces.ready;
    fixtureGit(w.cwd,'checkout','--detach','-q');
    const proof=(await f.api('/write',f.request('ready','discard-plan'))).body.data;
    expect(proof.plan).toMatchObject({eligible:true,discardImpact:{branchPreserved:true}});
    const res=await f.api('/write',f.request('ready','discard',{operationID:'detached',ticket:proof.ticket,confirmedPlanID:proof.plan.id}));
    expect(res.body.data.receipt.state).toBe('removed');
    expect(fixtureGit(f.repo,'rev-parse',w.branch!)).toBe(w.baseCommit);
},30000);

it('only releases an unstaged executable bit when both mode and bytes match the pinned main',async()=>{
    const f=await fixture(), w=f.workspaces.ready;
    fixtureGit(f.repo,'remote','add','origin',f.repo);
    writeFileSync(f.policyFile,JSON.stringify({...f.policy,remote:'origin',reclaimRemoteURL:f.repo}));
    f.queue.transaction(s=>{s.workspaces.find(x=>x.id===w.id)!.permanentReclaim=true;});
    const run=()=>executeWorkspaceReclamation(f.configFile,'fixture-owner',f.policy.projectID,async()=>{},async()=>({confirmed:true,blockers:[],fingerprint:'idle'}),false);
    const retry=async()=>{await f.api('/reclaim',{...f.scope,workspaceID:w.id});await run();};
    chmodSync(join(w.cwd,'base.txt'),0o755);
    await retry();
    expect(readReclaimRequest(f.queue.directory,w.id)?.progress.reason).toBe('WORKSPACE_UNSAVED_ARTIFACTS');
    chmodSync(join(f.repo,'base.txt'),0o755);
    fixtureGit(f.repo,'commit','-am','make executable');
    writeFileSync(join(w.cwd,'base.txt'),'local changes');
    await retry();
    expect(existsSync(w.cwd)).toBe(true);
    writeFileSync(join(w.cwd,'base.txt'),readFileSync(join(f.repo,'base.txt')));
    await retry();
    expect(readReclaimRequest(f.queue.directory,w.id)?.progress).toMatchObject({state:'released'});
    expect(existsSync(w.cwd)).toBe(false);
},45000);

it('releases physical checkout while preserving local branch on clean unmerged permanentReclaim worktrees',async()=>{
    const f=await fixture();
    const w=await prepareWorkspace(f.queue,{requestID:'branch-keep-create',grantID:f.policy.grantID,projectID:f.policy.projectID,root:f.repo,execution:{mode:'worktree'}});
    f.queue.transaction(s=>{s.workspaces.find(x=>x.id===w.id)!.sessionID='session-branch-keep';});
    writeFileSync(join(w.cwd,'local-only.ts'),'export const kept = 1;\n');
    fixtureGit(w.cwd,'add','local-only.ts');
    fixtureGit(w.cwd,'-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','-qm','local branch commit');
    const head=fixtureGit(w.cwd,'rev-parse','HEAD');
    const task=f.queue.enqueue({requestID:'send-branch-keep',grantID:f.policy.grantID,workerID:'fixture-worker',sessionID:'session-branch-keep',workspaceID:w.id,authorization:'',text:'work',resources:workspaceResources(w,'session-branch-keep')});
    f.queue.update(task.id,t=>{t.state='completed';t.dispatched=true;t.resultCommit=head;t.worktreeDirty=false;});
    await executeWorkspaceReclamation(f.configFile,'fixture-owner',f.policy.projectID,async()=>{},async()=>({confirmed:true,blockers:[],fingerprint:'idle'}),true);
    expect(existsSync(w.cwd)).toBe(false);
    expect(existsSync(w.temporaryDirectory)).toBe(false);
    expect(fixtureGit(f.repo,'worktree','list','--porcelain')).not.toContain(w.cwd);
    expect(fixtureGit(f.repo,'rev-parse','--verify','refs/heads/'+w.branch)).toBe(head);
    expect(fixtureGit(f.repo,'rev-parse','--verify',`refs/happy/workspaces/${w.id}/${head}`)).toBe(head);
    const detail=(await f.api('/read',{action:'detail',...f.scope,workspaceID:w.id,reclaim:true})).body.data;
    expect(detail.item).toMatchObject({state:'retired',releaseKind:'branch-retained',retainedBranch:w.branch});
    expect(f.queue.receipt(task).execution).toMatchObject({reclaimState:'released',releaseKind:'branch-retained',retainedBranch:w.branch});
});

it('auto-releases canceled-before-first-send worktrees and supports create-discard-plan',async()=>{
    const f=await fixture();
    const w1=await prepareWorkspace(f.queue,{requestID:'cancel-before-send-1',grantID:f.policy.grantID,projectID:f.policy.projectID,root:f.repo,execution:{mode:'worktree',retireAfterIntegration:true}});
    f.queue.transaction(s=>{s.workspaces.find(x=>x.id===w1.id)!.sessionID='session-cancel-1';});
    f.queue.markWorkspaceSessionCancelled(f.policy.grantID,'session-cancel-1','cancel-req-1');
    await executeWorkspaceReclamation(f.configFile,'fixture-owner',f.policy.projectID,async()=>{},async()=>({confirmed:true,blockers:[],fingerprint:'idle'}),true);
    expect(existsSync(w1.cwd)).toBe(false);
    expect(fixtureGit(f.repo,'for-each-ref','--format=%(refname)','refs/heads/'+w1.branch)).toBe('');

    const w2=await prepareWorkspace(f.queue,{requestID:'cancel-before-send-2',grantID:f.policy.grantID,projectID:f.policy.projectID,root:f.repo,execution:{mode:'worktree'}});
    f.queue.transaction(s=>{s.workspaces.find(x=>x.id===w2.id)!.sessionID='session-cancel-2';});
    const plan=(await f.api('/write',{action:'create-discard-plan',...f.scope,create:{createRequestID:'cancel-before-send-2',sessionID:'session-cancel-2',grantID:f.policy.grantID,state:'cancelled'}})).body.data;
    expect(plan.plan).toMatchObject({eligible:true,workspaceID:w2.id});
    const discarded=(await f.api('/write',{action:'discard',...f.scope,workspaceID:w2.id,operationID:'discard-presend',ticket:plan.ticket,confirmedPlanID:plan.plan.id})).body.data;
    expect(discarded).toMatchObject({status:'settled',receipt:{state:'removed'}});
    expect(existsSync(w2.cwd)).toBe(false);
});

it('auto-discovers dynamic unregistered projects and discards legacy cross-grant absent worktree with leftover branch (a7f53e3f2ca9-like)',async()=>{
    const f=await fixture();
    const dynamicRoot=join(f.root,'dynamic-console');
    mkdirSync(dynamicRoot);
    fixtureGit(dynamicRoot,'init','-qb','main');
    writeFileSync(join(dynamicRoot,'index.ts'),'export const consoleApp = true;\n');
    fixtureGit(dynamicRoot,'add','index.ts');
    fixtureGit(dynamicRoot,'-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','-qm','init');
    const workerConfigPath=JSON.parse(readFileSync(f.configFile,'utf8')).workerConfig;
    const workerCfg=JSON.parse(readFileSync(workerConfigPath,'utf8'));
    workerCfg.registration.directorySelection={roots:[f.root]};
    writeFileSync(workerConfigPath,JSON.stringify(workerCfg));
    const dynProjectID=directoryProjectID(dynamicRoot);
    const oldGrant='legacy-other-grant';
    const w=await prepareWorkspace(f.queue,{requestID:'dyn-failed',grantID:oldGrant,projectID:dynProjectID,root:dynamicRoot,execution:{mode:'worktree'}});
    f.queue.transaction(s=>{const row=s.workspaces.find(x=>x.id===w.id)!; delete row.managedBy; row.sessionID='dyn-session';});
    const task=f.queue.enqueue({requestID:'dyn-send',grantID:oldGrant,workerID:'fixture-worker',sessionID:'dyn-session',workspaceID:w.id,authorization:'',text:'failed work',resources:workspaceResources(w,'dyn-session')});
    f.queue.update(task.id,t=>{t.state='failed';t.dispatched=true;});
    // Simulate a7f53e3f2ca9: checkout directory and Git worktree registration vanished, only dot-task/<id> branch remains.
    fixtureGit(dynamicRoot,'worktree','remove','--force','--',w.cwd);
    rmSync(w.temporaryDirectory,{recursive:true,force:true});
    expect(existsSync(w.cwd)).toBe(false);
    expect(fixtureGit(dynamicRoot,'for-each-ref','--format=%(refname)','refs/heads/'+w.branch)).toBe('refs/heads/'+w.branch);
    const app=createWorkspaceOwnerApi({configFile:f.configFile,jobEntry:'unused',verifyOwner:async()=>'fixture-owner',
        verifyControl:async()=>[f.policy.projectID,dynProjectID],run:f.run});
    try {
        const post=async(path:string,payload:object)=>JSON.parse((await app.inject({method:'POST',url:'/api/workspace-owner/v1'+path,headers:f.headers,payload})).body);
        const cat=await post('/catalog',{ownerDiscard:true});
        expect(cat.data.projects.some((p:{id:string;allowDiscard:boolean})=>p.id===dynProjectID&&p.allowDiscard)).toBe(true);
        const plan=await post('/write',{action:'task-discard-plan',machineID:f.scope.machineID,projectID:dynProjectID,
            task:{requestID:'dyn-send',sessionID:'dyn-session',queueID:task.id,grantID:oldGrant}});
        expect(plan.data.plan).toMatchObject({eligible:true,workspaceID:w.id,discardImpact:{absent:true,leftoverBranch:w.branch}});
        const res=await post('/write',{action:'discard',machineID:f.scope.machineID,projectID:dynProjectID,
            workspaceID:w.id,operationID:'dyn-discard-op',ticket:plan.data.ticket,confirmedPlanID:plan.data.plan.id});
        expect(res.data).toMatchObject({status:'settled',receipt:{state:'removed',removal:'git-confirmed'}});
        expect(fixtureGit(dynamicRoot,'for-each-ref','--format=%(refname)','refs/heads/'+w.branch)).toBe('');
    } finally { await app.close(); }
});

it('schedules in-use discard after task ends under the same operationID and preserves renamed non-task branches',async()=>{
    const f=await fixture(), live=f.workspaces.live, renamed=f.workspaces.ready;
    // 1. In-use workspace offers schedule-discard and settles under the exact same operationID once idle.
    const blocked=(await f.api('/write',f.request('live','discard-plan'))).body.data;
    expect(blocked.plan).toMatchObject({eligible:false,canScheduleDiscard:true});
    const schedReq={action:'schedule-discard',...f.scope,workspaceID:live.id,operationID:'sched-op-1'};
    const first=await f.api('/write',schedReq);
    expect(first.body.data).toMatchObject({operationID:'sched-op-1',status:'pending',receipt:{state:'applying'}});
    expect((await f.api('/write',schedReq)).body.data).toMatchObject({operationID:'sched-op-1',status:'pending'});
    expect(existsSync(live.cwd)).toBe(true);
    f.blockers.delete(live.id);
    await executeWorkspaceReclamation(f.configFile,'fixture-owner',f.policy.projectID,async()=>{},async()=>({confirmed:true,blockers:[],fingerprint:'idle'}),false);
    expect(existsSync(live.cwd)).toBe(false);
    const read=(await f.api('/read',{action:'result',...f.scope,workspaceID:live.id,operationID:'sched-op-1'})).body.data;
    expect(read).toMatchObject({operationID:'sched-op-1',status:'settled',receipt:{id:'sched-op-1',state:'removed'}});

    // 2. Worktree switched to a non-task branch removes physical checkout while preserving the named branch.
    const renamedW = await prepareWorkspace(f.queue, { requestID: 'renamed-branch-ws', grantID: f.policy.grantID, projectID: f.policy.projectID, root: f.repo, execution: { mode: 'worktree', closeout: 'keep' } });
    f.queue.transaction(s => { s.workspaces.find(x => x.id === renamedW.id)!.sessionID = 'session-renamed'; });
    fixtureGit(renamedW.cwd, 'checkout', '-qb', 'deploy/keep-this-branch');
    const keptHead = fixtureGit(renamedW.cwd, 'rev-parse', 'HEAD');
    const rPlan = (await f.api('/write', { action: 'discard-plan', ...f.scope, workspaceID: renamedW.id })).body.data;
    expect(rPlan.plan).toMatchObject({ eligible: true, branch: 'deploy/keep-this-branch', discardImpact: { branchPreserved: true } });
    const rDone = (await f.api('/write', { action: 'discard', ...f.scope, workspaceID: renamedW.id, operationID: 'discard-renamed', ticket: rPlan.ticket, confirmedPlanID: rPlan.plan.id })).body.data;
    expect(rDone).toMatchObject({ status: 'settled', receipt: { state: 'removed' } });
    expect(existsSync(renamedW.cwd)).toBe(false);
    expect(fixtureGit(f.repo, 'rev-parse', '--verify', 'refs/heads/deploy/keep-this-branch')).toBe(keptHead);
});

it('allows discarding a worktree when the main repository root itself is listed in protectedDirectories', async () => {
    const f = await fixture();
    writeFileSync(f.policyFile, JSON.stringify({ ...f.policy, allowDiscard: true, protectedDirectories: [f.repo] }));
    const ready = f.workspaces.ready;
    const plan = (await f.api('/write', { action: 'discard-plan', ...f.scope, workspaceID: ready.id })).body.data;
    expect(plan.plan).toMatchObject({ eligible: true, purpose: 'discard' });
    const done = (await f.api('/write', { action: 'discard', ...f.scope, workspaceID: ready.id, operationID: 'discard-with-protected-root', ticket: plan.ticket, confirmedPlanID: plan.plan.id })).body.data;
    expect(done).toMatchObject({ status: 'settled', receipt: { state: 'removed' } });
    expect(existsSync(ready.cwd)).toBe(false);
    expect(existsSync(f.repo)).toBe(true);
});

it('recovers from policy rotation and releases a legacy rebased local-branch checkout while preserving its branch and original operationID', async () => {
    const f = await fixture();
    const w = f.workspaces.ready;
    // Create a local commit, then amend/rebase it so a superseded commit stays in reflog/ORIG_HEAD.
    writeFileSync(join(w.cwd, 'unique-local.txt'), 'unique-v1\n');
    fixtureGit(w.cwd, 'add', 'unique-local.txt');
    fixtureGit(w.cwd, 'commit', '-qm', 'unique local source');
    const preAmend = fixtureGit(w.cwd, 'rev-parse', 'HEAD');
    // Simulate rebase onto same commit history (patch-equivalent superseded commit in reflog).
    fixtureGit(w.cwd, 'commit', '--amend', '-qm', 'unique local source (amended message)');
    const finalHead = fixtureGit(w.cwd, 'rev-parse', 'HEAD');
    expect(finalHead).not.toBe(preAmend);
    f.queue.transaction(s => {
        const ws = s.workspaces.find(x => x.id === w.id)!;
        delete ws.permanentReclaim;
        const task = s.tasks.find(t => t.workspaceID === w.id)!;
        task.resultCommit = finalHead;
    });
    // Record a pre-rotation legacy automatic reclaim request that stops at WORKSPACE_AUTHORIZATION_CHANGED after policy changes.
    const { saveReclaimRequest } = await import('../rest/workspaceReclaimRequests');
    const oldOpID = '6a6a9c0b5430d70de61c1864c197bf48c53e67cb0caac1968394112118f943b8';
    const binding = (await f.api('/read', { action: 'detail', ...f.scope, workspaceID: w.id, guidance: true, reclaim: true })).body.data.plan.binding;
    saveReclaimRequest(f.queue.directory, {
        workspaceID: w.id, binding, projectID: f.policy.projectID, ownerID: 'fixture-owner',
        policy: '0'.repeat(64), // Old rotated policy digest
        progress: { operationID: oldOpID, state: 'attention', reason: 'WORKSPACE_AUTHORIZATION_CHANGED', updatedAt: Date.now() - 1000 },
        nextAt: Date.now() + 60_000, attempts: 3,
    }, true);

    // Owner clicks reclaim -> reuses exact original operationID, refreshes policy, upgrades to permanent branch-retained release.
    const reqReply = await f.api('/reclaim', { ...f.scope, workspaceID: w.id });
    expect(reqReply.status).toBe(200);
    expect(reqReply.body.data).toMatchObject({ operationID: oldOpID, state: 'waiting', permanent: true });

    await executeWorkspaceReclamation(f.configFile, 'fixture-owner', f.policy.projectID, async () => {}, async () => ({ confirmed: true, blockers: [], fingerprint: 'idle' }), false);
    expect(existsSync(w.cwd)).toBe(false);
    expect(existsSync(w.temporaryDirectory)).toBe(false);
    expect(fixtureGit(f.repo, 'rev-parse', '--verify', `refs/heads/${w.branch}`)).toBe(finalHead);
    expect(fixtureGit(f.repo, 'rev-parse', '--verify', `refs/happy/workspaces/${w.id}/${finalHead}`)).toBe(finalHead);
    expect(fixtureGit(f.repo, 'show', `${finalHead}:unique-local.txt`)).toBe('unique-v1');
    const detail = (await f.api('/read', { action: 'detail', ...f.scope, workspaceID: w.id, guidance: true, reclaim: true })).body.data;
    expect(detail.item.reclaimRequest).toMatchObject({ operationID: oldOpID, state: 'released', branchRetained: true, retainedBranch: w.branch, releaseKind: 'branch-retained' });
});

it('reschedules Owner checks on a durable task wake before the periodic sweep',async()=>{
    const f=await fixture(),worker=JSON.parse(readFileSync(f.workerFile,'utf8'));
    const {wakeWorkspaceReclaim}=await import('../rest/workspaceReclaimRequests');
    const observed:string[]=[];
    vi.stubEnv('HAPPY_DERIVED_ROOTS',f.policy.root);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const app=createWorkspaceOwnerApi({configFile:f.configFile,jobEntry:'fixture-not-spawned',
        reclaimCredential:()=>f.headers.authorization,verifyOwner:async()=>worker.registration.userID,
        verifyControl:async()=>[f.scope.projectID],run:async(_owner,request)=>{
            observed.push((request as {projectID:string}).projectID);
            return {ok:true,data:{}};
        }});
    try {
        await app.ready();
        await vi.advanceTimersByTimeAsync(10000);
        expect(observed).toContain(f.scope.projectID);
        observed.length=0;
        wakeWorkspaceReclaim(f.queue.directory,f.workspaces.live.id);
        await vi.advanceTimersByTimeAsync(10000);
        expect(observed).toContain(f.scope.projectID);
    } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        await app.close();
    }
});

it('syncs absence-confirmed and create-only release receipts distinctly and exempts completed enclosing legacy workspaces', async () => {
    const f = await fixture();
    const { workspaceReclaimReceipt } = await import('../rest/workspaceCloseout');
    const { projectResponse } = await import('../rest/projection');
    const { dirname } = await import('node:path');

    // 1) Add a completed enclosing legacy workspace (like ~/.local/state) that encloses queue.directory.
    const enclosingDir = dirname(f.queue.directory);
    const legacyWsId = 'f'.repeat(64);
    f.queue.transaction(s => {
        s.workspaces.push({
            id: legacyWsId, fingerprint: 'e'.repeat(64), grantID: 'other-grant', projectID: 'enclosing-proj',
            root: enclosingDir, repository: enclosingDir, cwd: enclosingDir, temporaryDirectory: '/tmp',
            execution: { mode: 'legacy', resources: [] }, port: 29999, stage: 'ready', sessionID: 'legacy-enclosing-sess',
            managedBy: { machineID: f.policy.machineID, uid: process.getuid!() },
        });
    });
    const legacyTask = f.queue.enqueue({
        requestID: 'legacy-req', grantID: 'other-grant', workerID: 'fixture-worker',
        sessionID: 'legacy-enclosing-sess', workspaceID: legacyWsId, authorization: '', text: 'inspect', resources: [],
    });
    f.queue.update(legacyTask.id, t => { t.state = 'completed'; t.dispatched = true; t.finishedAt = Date.now(); });

    // 2) Simulate an absent checkout (dir, worktree registration, temp dir, and branch all gone).
    const wAbs = await prepareWorkspace(f.queue, { requestID: 'create-absent-sync', grantID: f.policy.grantID, projectID: f.policy.projectID, root: f.repo, execution: { mode: 'worktree' } });
    f.queue.transaction(s => { s.workspaces.find(x => x.id === wAbs.id)!.sessionID = 'session-absent-sync'; });
    const absTask = f.queue.enqueue({ requestID: 'send-absent-sync', grantID: f.policy.grantID, workerID: 'fixture-worker', sessionID: 'session-absent-sync', workspaceID: wAbs.id, authorization: '', text: 'absent work', resources: workspaceResources(wAbs, 'session-absent-sync') });
    f.queue.update(absTask.id, t => { t.state = 'completed'; t.dispatched = true; t.resultCommit = wAbs.baseCommit; t.worktreeDirty = false; t.finishedAt = Date.now(); });
    fixtureGit(f.repo, 'worktree', 'remove', '--force', wAbs.cwd);
    fixtureGit(f.repo, 'branch', '-D', wAbs.branch!);
    rmSync(wAbs.temporaryDirectory, { recursive: true, force: true });

    // 3) Create-only canceled worktree (no send task -> retired as no-change).
    const wNoSend = await prepareWorkspace(f.queue, { requestID: 'create-only-sync', grantID: f.policy.grantID, projectID: f.policy.projectID, root: f.repo, execution: { mode: 'worktree' } });
    f.queue.transaction(s => { s.workspaces.find(x => x.id === wNoSend.id)!.sessionID = 'session-only-sync'; });
    f.queue.markWorkspaceSessionCancelled(f.policy.grantID, 'session-only-sync', 'cancel-only-sync');

    await executeWorkspaceReclamation(f.configFile, 'fixture-owner', f.policy.projectID, async () => {}, async () => ({ confirmed: true, blockers: [], fingerprint: 'idle' }), true);

    // Enclosing completed legacy workspace did NOT block absence-confirmed OR create-only no-change retirement!
    const absReceipt = f.queue.receipt(absTask);
    expect(absReceipt.execution).toMatchObject({ reclaimState: 'released', reclaimReason: 'absence_confirmed', releaseKind: 'absent' });
    const absWire = projectResponse({ version: 1, ok: true, data: absReceipt }).data as { execution: Record<string, unknown> };
    expect(absWire.execution).toMatchObject({ reclaimState: 'released', reclaimReason: 'absence_confirmed', releaseKind: 'absent' });
    expect(absWire.execution.workspaceState).toBeUndefined();

    // Create-only retired workspace exposes no-change release receipt via workspaceReclaimReceipt (used by worker requests.get).
    const retiredNoSend = f.queue.transaction((s, cold) => s.workspaces.find(x => x.id === wNoSend.id) ?? cold?.workspace(wNoSend.id), true)!;
    expect(retiredNoSend.retirement?.phase).toBe('retired');
    const createReceipt = workspaceReclaimReceipt(f.queue.directory, retiredNoSend);
    expect(createReceipt).toMatchObject({ reclaim: { state: 'released' }, releaseKind: 'no-change' });
    expect(createReceipt.reclaim?.operationID).toBeTruthy();

    // 4) An ACTIVE (non-terminal) enclosing legacy workspace MUST still block child worktree plans.
    f.queue.transaction(s => {
        const t = s.tasks.find(x => x.id === legacyTask.id)!;
        t.state = 'running';
        delete t.finishedAt;
    });
    const blockedDetail = (await f.api('/read', { action: 'detail', ...f.scope, workspaceID: f.workspaces.dirty.id })).body.data;
    expect(blockedDetail.plan.reasons).toContain('queued_running_or_recovery_reference');
});

it('protects sleeping sessions, protected ignored artifacts, and unmerged ignored checkouts while patrolling configured repos only', async () => {
    const f = await fixture();
    const { linuxWorkspaceActivity } = await import('../rest/workspaceLifecycle');
    const { SessionProcessProofs } = await import('../rest/sessionProcessProofs');
    const { hash } = await import('../journal');

    // 1) Protected ignored artifact (.secrets / .e2e-artifacts) blocks permanent reclaim even on integrated permanentReclaim worktree.
    const wSecret = await prepareWorkspace(f.queue, { requestID: 'create-secret-ignored', grantID: f.policy.grantID, projectID: f.policy.projectID, root: f.repo, execution: { mode: 'worktree' } });
    f.queue.transaction(s => { s.workspaces.find(x => x.id === wSecret.id)!.sessionID = 'session-secret-ignored'; });
    writeFileSync(join(wSecret.cwd, '.gitignore'), '.secrets/\n.e2e-artifacts/\nlocal-cache/\n');
    fixtureGit(wSecret.cwd, 'add', '.gitignore');
    fixtureGit(wSecret.cwd, 'commit', '-qm', 'ignore rules');
    const secretHead = fixtureGit(wSecret.cwd, 'rev-parse', 'HEAD');
    mkdirSync(join(wSecret.cwd, '.secrets'), { recursive: true });
    writeFileSync(join(wSecret.cwd, '.secrets', 'key.txt'), 'must-not-delete');
    const tSecret = f.queue.enqueue({ requestID: 'send-secret-ignored', grantID: f.policy.grantID, workerID: 'fixture-worker', sessionID: 'session-secret-ignored', workspaceID: wSecret.id, authorization: '', text: 'work', resources: workspaceResources(wSecret, 'session-secret-ignored') });
    f.queue.update(tSecret.id, t => { t.state = 'completed'; t.dispatched = true; t.resultCommit = secretHead; t.worktreeDirty = false; t.finishedAt = Date.now(); });

    // 2) Unmerged branch-retained checkout with ANY ignored file (even local-cache/) must NOT be auto-removed.
    const wUnmerged = await prepareWorkspace(f.queue, { requestID: 'create-unmerged-ignored', grantID: f.policy.grantID, projectID: f.policy.projectID, root: f.repo, execution: { mode: 'worktree' } });
    f.queue.transaction(s => { s.workspaces.find(x => x.id === wUnmerged.id)!.sessionID = 'session-unmerged-ignored'; });
    writeFileSync(join(wUnmerged.cwd, '.gitignore'), 'local-cache/\n');
    fixtureGit(wUnmerged.cwd, 'add', '.gitignore');
    fixtureGit(wUnmerged.cwd, 'commit', '-qm', 'unmerged commit');
    const unmergedHead = fixtureGit(wUnmerged.cwd, 'rev-parse', 'HEAD');
    mkdirSync(join(wUnmerged.cwd, 'local-cache'), { recursive: true });
    writeFileSync(join(wUnmerged.cwd, 'local-cache', 'artifact.dat'), 'keep');
    const tUnmerged = f.queue.enqueue({ requestID: 'send-unmerged-ignored', grantID: f.policy.grantID, workerID: 'fixture-worker', sessionID: 'session-unmerged-ignored', workspaceID: wUnmerged.id, authorization: '', text: 'work', resources: workspaceResources(wUnmerged, 'session-unmerged-ignored') });
    f.queue.update(tUnmerged.id, t => { t.state = 'completed'; t.dispatched = true; t.resultCommit = unmergedHead; t.worktreeDirty = false; t.finishedAt = Date.now(); });

    await executeWorkspaceReclamation(f.configFile, 'fixture-owner', f.policy.projectID, async () => {}, async () => ({ confirmed: true, blockers: [], fingerprint: 'idle' }), true);
    expect(existsSync(join(wSecret.cwd, '.secrets', 'key.txt'))).toBe(true);
    expect(existsSync(join(wUnmerged.cwd, 'local-cache', 'artifact.dat'))).toBe(true);
    expect(readReclaimRequest(f.queue.directory, wSecret.id)?.progress).toMatchObject({ state: 'attention', reason: 'WORKSPACE_UNSAVED_ARTIFACTS' });
    expect(readReclaimRequest(f.queue.directory, wUnmerged.id)?.progress).toMatchObject({ state: 'attention', reason: 'WORKSPACE_UNSAVED_ARTIFACTS' });

    // 3) Active sleeping session in sessions.json.sleep reports sleeping_session blocker in linuxWorkspaceActivity.
    const happyHome = join(f.root, 'happy-home');
    mkdirSync(join(happyHome, 'sessions.json.sleep'), { recursive: true, mode: 0o700 });
    writeFileSync(join(happyHome, 'sessions.json.sleep', `${hash('session-secret-ignored')}.json`), JSON.stringify({
        version: 1, id: 'session-secret-ignored', session: { codexSleep: { phase: 'ready', trigger: 'idle' } },
    }), { mode: 0o600 });
    const proofs = new SessionProcessProofs(join(f.queue.directory, 'session-process-proofs'), f.policy.machineID, {
        inspect: () => ({ pid: process.pid, uid: process.getuid!(), bootID: '00000000-0000-4000-8000-000000000001', startTicks: '1', cwd: wSecret.cwd, cgroup: '0::/', processGroup: process.pid }),
    });
    expect(proofs.recordRunning({ id: 'session-secret-ignored', metadata: { machineId: f.policy.machineID, hostPid: process.pid, path: wSecret.cwd } }, 'running')).toBe(true);
    const sleepActivity = await linuxWorkspaceActivity(wSecret, [tSecret], f.queue.directory, f.policy.machineID, async () => ({ confirmed: true, blockers: [], fingerprint: 'idle' }), false, happyHome);
    expect(sleepActivity.confirmed).toBe(true);
    expect(sleepActivity.blockers).toContain('sleeping_session');

    // 4) Background patrol with cleared HAPPY_BACKGROUND_ROOTS patrols all configured repos, skipping auto-discovered ones.
    const repo2 = join(f.root, 'repo-second'), repo3 = join(f.root, 'repo-discovered');
    for (const r of [repo2, repo3]) {
        mkdirSync(r);
        fixtureGit(r, 'init', '-qb', 'main');
        fixtureGit(r, 'config', 'user.name', 'Fixture');
        fixtureGit(r, 'config', 'user.email', 'fixture@invalid');
        writeFileSync(join(r, 'a.txt'), 'ok\n');
        fixtureGit(r, 'add', 'a.txt');
        fixtureGit(r, 'commit', '-qm', 'init');
    }
    const p2Id = directoryProjectID(repo2), p3Id = directoryProjectID(repo3);
    const p2Policy = join(f.root, 'policy2.json');
    writeFileSync(p2Policy, JSON.stringify({ ...f.policy, id: 'policy-2', projectID: p2Id, root: repo2 }), { mode: 0o600 });
    const workerCfg = JSON.parse(readFileSync(f.workerFile, 'utf8'));
    workerCfg.registration.directorySelection = { roots: [f.root] };
    writeFileSync(f.workerFile, JSON.stringify(workerCfg), { mode: 0o600 });
    const ownerCfg = JSON.parse(readFileSync(f.configFile, 'utf8'));
    ownerCfg.projects.push({ id: p2Id, name: 'Second Repo', policyFile: p2Policy });
    writeFileSync(f.configFile, JSON.stringify(ownerCfg), { mode: 0o600 });
    await prepareWorkspace(f.queue, { requestID: 'create-disc-3', grantID: f.policy.grantID, projectID: p3Id, root: repo3, execution: { mode: 'worktree' } });

    const patrolled: string[] = [];
    vi.stubEnv('HAPPY_BACKGROUND_ROOTS', '');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const app = createWorkspaceOwnerApi({
        configFile: f.configFile, jobEntry: 'fixture-not-spawned',
        reclaimCredential: () => f.headers.authorization, verifyOwner: async () => 'fixture-owner',
        verifyControl: async () => [f.scope.projectID, p2Id, p3Id],
        run: async (_owner, request) => { patrolled.push((request as { projectID: string }).projectID); return { ok: true, data: {} }; },
    });
    try {
        await app.ready();
        await vi.advanceTimersByTimeAsync(10000);
        expect(patrolled).toContain(f.scope.projectID);
        expect(patrolled).toContain(p2Id);
        expect(patrolled).not.toContain(p3Id);
    } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        await app.close();
    }
});
