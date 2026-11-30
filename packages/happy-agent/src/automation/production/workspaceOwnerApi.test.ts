import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceOwnerFixture, fixtureGit } from '../rest/fixtures/workspaceOwnerFixture';
import { ApiError } from '../rest/schema';
import { workspaceOwnerScope, workspaceOwnerControlProjects } from './workspaceOwner';
import { openWorkspaceLifecycle } from './workspaces';
import { directoryProjectID } from '../rest/schema';
import { createWorkspaceOwnerApi } from './workspaceOwnerApi';
const fixtures:Awaited<ReturnType<typeof workspaceOwnerFixture>>[]=[];
const fixture=async()=>{const f=await workspaceOwnerFixture();fixtures.push(f);return f;};
afterEach(async()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();for(const f of fixtures.splice(0)){await f.app.close();rmSync(f.root,{recursive:true,force:true});}});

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
