import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, symlinkSync, linkSync, truncateSync, renameSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes, createCipheriv } from 'node:crypto';
import { hash } from '../journal';
import { projectResponse } from './projection';
import { TaskQueue } from './taskQueue';
import { MetadataStore } from './store';
import { TaskScheduler } from './taskScheduler';
import { prepareWorkspace, workspaceResult, workspaceResources, workspaceGit, verifyWorkspace, withManagedWorkspaceLaunch, withWorkspaceAccess } from './taskWorkspaces';
import { SessionProcessProofs, readLinuxProcess } from './sessionProcessProofs';
import { workspaceCommand, workspaceMain } from '../production/workspaces';
import { WorkspaceLifecycle, type WorkspacePolicy, type Activity, linuxWorkspaceActivity } from './workspaceLifecycle';
import { archiveTree } from './workspaceArchive';
import type { WorkspaceLocalMain } from '@slopus/happy-wire';
import { reconcileLocalMain } from './workspaceLocalMain';
import { proveReclaimTarget, readReclaimTarget } from './workspaceReclaimGit';
import { readReclaimRequest, wakeWorkspaceReclaim } from './workspaceReclaimRequests';
import { reclaimRecord, reclaimRecords } from './workspaceReclaimState';
import { failedWorkspaceCreate } from '../production/workspaceFailedCreate';

const roots:string[]=[];
const git=(cwd:string,...args:string[])=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
async function fixture(retireAfterIntegration = false, permanent = false, localMain = false) {
    const root=mkdtempSync(join(tmpdir(),'happy-lifecycle-'));roots.push(root);
    const repo=join(root,'repo');mkdirSync(repo);git(repo,'init','-q','-b','main');git(repo,'config','user.name','fixture');git(repo,'config','user.email','fixture@invalid');
    writeFileSync(join(repo,'base.txt'),'base\n');writeFileSync(join(repo,'.gitignore'),'private-note\n');git(repo,'add','base.txt','.gitignore');git(repo,'commit','-qm','base');
    const directory=join(root,'machine'),queue=new TaskQueue(directory,{}, {machineID:'machine'});
    const w=await prepareWorkspace(queue,{requestID:'create',grantID:'grant',projectID:'project',root:repo,execution:{mode:'worktree',...(retireAfterIntegration ? {retireAfterIntegration:true} : {})}});
    queue.transaction(s=>{
        const workspace=s.workspaces.find(x=>x.id===w.id)!;
        workspace.sessionID='session';
        if(!permanent) delete workspace.permanentReclaim;
    });
    const task=queue.enqueue({requestID:'send',grantID:'grant',workerID:'worker',sessionID:'session',workspaceID:w.id,authorization:'',text:'fixture',resources:workspaceResources(w,'session')});
    let activity:Activity={confirmed:true,blockers:[],fingerprint:'clear'},clock=1000;
    const policy:WorkspacePolicy={version:1,id:'fixture-policy',machineID:'machine',grantID:'grant',projectID:'project',root:repo,mainRef:'refs/heads/main',allowApply:true};
    const manager=(overrides:Partial<WorkspacePolicy>={},effect=workspaceGit,authorize:()=>void|Promise<void>=()=>{},current:()=>void=()=>{})=>new WorkspaceLifecycle(queue,{...policy,...overrides},async()=>activity,()=>clock,effect,authorize,current,async()=>activity,undefined,false,async()=>{},{
        directory:localMain?repo:undefined,activity:async()=>activity,
    });
    const scheduler=new TaskScheduler(queue,{authorize:async()=>{},send:async()=>({seq:1,id:'sent'}),stop:async()=>{},observe:async()=>({process:'running',cursor:1,seq:1,outcome:'completed',...await workspaceResult(w)})});
    const complete=async()=>{await scheduler.tick();await scheduler.tick();expect(queue.tasks()[0].state).toBe('completed');};
    const save=()=>{writeFileSync(join(w.cwd,'feature.txt'),'feature\n');git(w.cwd,'add','feature.txt');git(w.cwd,'commit','-qm','feature');queue.update(task.id,t=>{t.resultCommit=git(w.cwd,'rev-parse','HEAD');t.worktreeDirty=false;});};
    const integrate=()=>git(repo,'merge','--ff-only',git(w.cwd,'rev-parse','HEAD'));
    const resolve=async(m=manager(),kind:'integrated'|'archived'|'discarded'|'no-change'='integrated')=>m.resolve(w.id,{operationID:'resolve',expectedRevision:0,head:git(w.cwd,'rev-parse','HEAD'),kind,source:'fixture:review'});
    return {root,repo,queue,w,task,policy,manager,scheduler,complete,save,integrate,resolve,
        activity:(value:Activity)=>{activity=value;},advance:(n:number)=>{clock+=n;}};
}

it('allows the empty refs directory created by newer Git but retains worktree-local refs',async()=>{
    const f=await fixture(), m=f.manager();
    await f.complete();
    const refs=join(git(f.w.cwd,'rev-parse','--absolute-git-dir'),'refs');
    mkdirSync(refs,{recursive:true});
    expect((await m.plan(f.w.id)).reasons).toContain('no_change_needs_resolution');
    const ref=join(refs,'keep');
    writeFileSync(ref,git(f.w.cwd,'rev-parse','HEAD')+'\n');
    expect((await m.plan(f.w.id)).reasons).toContain('WORKSPACE_GITDIR_ARTIFACTS');
    expect(existsSync(ref)).toBe(true);
});

it('closes create -> queue/run -> pending result -> integrated -> planned -> removed -> query/rebuild, without losing refs',async()=>{
    const f=await fixture(),m=f.manager();
    expect((await m.plan(f.w.id)).reasons).toContain('queued_running_or_recovery_reference');
    await f.scheduler.tick();expect(f.queue.tasks()[0].state).toBe('running');
    expect((await m.plan(f.w.id)).eligible).toBe(false);
    await f.scheduler.tick();expect((await m.plan(f.w.id)).reasons).toContain('no_change_needs_resolution');
    f.save();await expect(f.resolve()).rejects.toThrow('WORKSPACE_NOT_IN_MAIN');
    f.integrate();await f.resolve();
    f.activity({confirmed:true,blockers:['live_session_or_process'],fingerprint:'idle-live'});
    expect((await m.plan(f.w.id)).reasons).toContain('live_session_or_process'); // completed != stopped
    f.activity({confirmed:true,blockers:[],fingerprint:'clear'});
    const plan=await m.plan(f.w.id);expect(plan.eligible).toBe(true);
    const main=git(f.repo,'rev-parse','main'),removed=await m.apply(plan,'retire');
    expect(removed.state).toBe('removed');expect(removed.removal).toBe('git-confirmed');expect(existsSync(f.w.cwd)).toBe(false);
    expect(git(f.repo,'rev-parse','main')).toBe(main);expect(git(f.repo,'rev-parse',f.w.branch!)).toBe(main);
    const result=m.result(f.w.id);expect(result.workspaceState).toBe('retired');expect(result.disposition!.sourceTaskID).toBe(f.task.id);
    expect(await m.plan(f.w.id)).toMatchObject({workspaceState:'retired',outcome:'resolved',eligible:false,reasons:['already_retired'],head:main});
    expect(git(f.repo,'show',`${result.disposition!.retainedRef}:feature.txt`)).toBe('feature');
    expect(f.queue.receipt(f.task).execution!.workspaceState).toBe('retired');
    expect((projectResponse({version:1,ok:true,data:f.queue.receipt(f.task)}).data as any).execution.retainedRef).toBe(result.disposition!.retainedRef);
    expect((projectResponse({version:1,ok:true,data:{execution:{retainedRef:'refs/heads/main'}}}).data as any).execution.retainedRef).toBe('unknown');
    if(process.env.WORKSPACE_LIFECYCLE_FIXTURE)writeFileSync(process.env.WORKSPACE_LIFECYCLE_FIXTURE,JSON.stringify(projectResponse({version:1,ok:true,data:f.queue.receipt(f.task)})),{mode:0o600});
    expect(()=>verifyWorkspace(f.queue.workspaces('grant')[0])).toThrow('WORKSPACE_RETIRED');
    await expect(prepareWorkspace(f.queue,{requestID:'create',grantID:'grant',projectID:'project',root:f.repo,execution:{mode:'worktree'}})).rejects.toThrow('WORKSPACE_RETIRED');
    expect(()=>f.queue.enqueue({requestID:'new-send',grantID:'grant',workerID:'worker',sessionID:'session',workspaceID:f.w.id,authorization:'',text:'new',resources:[]})).toThrow('WORKSPACE_RETIRED');
    const rebuild=result.rebuild!;execFileSync(rebuild.command,rebuild.args,{stdio:'pipe'});
    expect(readFileSync(join(rebuild.args.at(-2)!,'feature.txt'),'utf8')).toBe('feature\n');
    expect(await m.apply(plan,'retire')).toEqual(removed); // old operation cannot delete the new checkout
    expect(existsSync(rebuild.args.at(-2)!)).toBe(true);
});
it('rechecks the original plan expiry and local policy after a delayed final authorization',async()=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');let checks=0;
    const m=f.manager({},workspaceGit,async()=>{if(++checks===2)f.advance(60001);});
    const plan=await m.plan(f.w.id),result=await m.apply(plan,'expires-in-authorization');
    expect(result.state).toBe('failed');expect(result.reason).toBe('WORKSPACE_PLAN_EXPIRED_OR_BLOCKED');expect(existsSync(f.w.cwd)).toBe(true);
    f.advance(-60001);
    const guarded=f.manager({},workspaceGit,()=>{},()=>{throw Error('policy revoked');});
    const blocked=await guarded.apply(await guarded.plan(f.w.id),'policy-at-remove');
    expect(blocked.state).toBe('failed');expect(blocked.reason).toBe('WORKSPACE_AUTHORIZATION_CHANGED');expect(existsSync(f.w.cwd)).toBe(true);
});

it.each(['staged','unstaged','untracked','ignored'] as const)('retains %s files and never resolves them as an old clean HEAD',async layer=>{
    const f=await fixture();await f.complete();const path=join(f.w.cwd,layer==='untracked'?'new.txt':layer==='ignored'?'private-note':'base.txt');
    writeFileSync(path,'must retain\n');if(layer==='staged')git(f.w.cwd,'add','base.txt');
    const main=git(f.repo,'rev-parse','main'),m=f.manager(),plan=await m.plan(f.w.id);
    expect(plan.eligible).toBe(false);expect(plan.reasons).toContain(layer==='ignored'?'ignored_artifacts':'staged_unstaged_or_untracked');
    await expect(f.resolve(m,'no-change')).rejects.toThrow('WORKSPACE_UNSAVED_ARTIFACTS');
    expect(readFileSync(path,'utf8')).toBe('must retain\n');expect(git(f.repo,'rev-parse','main')).toBe(main);
});

it('requires result evidence, blocks recovery/queued references, and treats a completed task with live/unknown session as occupied',async()=>{
    const f=await fixture();await f.complete();
    f.queue.update(f.task.id,t=>{delete t.resultCommit;});expect((await f.manager().plan(f.w.id)).reasons).toContain('result_unconfirmed');
    await expect(f.resolve(f.manager(),'no-change')).rejects.toThrow('WORKSPACE_RESULT_UNCONFIRMED');
    f.queue.update(f.task.id,t=>{t.resultCommit=f.w.baseCommit;});await f.resolve(f.manager(),'no-change');
    f.activity({confirmed:false,blockers:['session_mapping_unconfirmed'],fingerprint:''});expect((await f.manager().plan(f.w.id)).eligible).toBe(false);
    f.activity({confirmed:true,blockers:['live_session_or_process'],fingerprint:'live'});expect((await f.manager().plan(f.w.id)).eligible).toBe(false);
    f.activity({confirmed:true,blockers:[],fingerprint:'clear'});
    f.queue.enqueue({requestID:'recovery',grantID:'grant',workerID:'worker',sessionID:'session',authorization:'',text:'recovery',resources:[]});
    expect((await f.manager().plan(f.w.id)).reasons).toContain('queued_running_or_recovery_reference');expect(existsSync(f.w.cwd)).toBe(true);
});

it.each(['archived','discarded'] as const)('requires explicit %s policy and pins unique committed results without calling merge/push',async kind=>{
    const f=await fixture();await f.complete();f.save();const main=git(f.repo,'rev-parse','main');
    await expect(f.resolve(f.manager(),kind)).rejects.toThrow('WORKSPACE_DISPOSITION_NOT_AUTHORIZED');
    const m=f.manager({allowArchive:kind==='archived',allowDiscard:kind==='discarded'});await f.resolve(m,kind);
    const result=await m.apply(await m.plan(f.w.id),'retire');expect(result.state).toBe('removed');
    expect(git(f.repo,'rev-parse','main')).toBe(main);expect(git(f.repo,'show',`${result.retainedRef}:feature.txt`)).toBe('feature');
});

it('proves complete patch equivalence without mistaking the original SHA for main ancestry',async()=>{
    const f=await fixture();await f.complete();f.save();const original=git(f.w.cwd,'rev-parse','HEAD');
    git(f.repo,'cherry-pick',original); // Force a distinct rewritten commit while retaining the same patch.
    git(f.repo,'commit','--amend','-qm','rewritten equivalent');expect(git(f.repo,'rev-parse','main')).not.toBe(original);
    await f.resolve();expect(f.manager().result(f.w.id).disposition!.proof).toBe('patch-equivalent');
    expect((await f.manager().apply(await f.manager().plan(f.w.id),'retire')).state).toBe('removed');
});

it('does not hide an older result commit when a later branch starts again from base',async()=>{
    const f=await fixture();await f.complete();f.save();git(f.w.cwd,'switch','-q','-c','other',f.w.baseCommit!);
    await expect(f.resolve(f.manager(),'no-change')).rejects.toThrow('WORKSPACE_RESULT_HISTORY_UNCONFIRMED');expect(existsSync(f.w.cwd)).toBe(true);
});

it('preserves missing legacy ownership until explicit adoption and reads queue/metadata without initialization or rewriting',async()=>{
    const f=await fixture();await f.complete();f.queue.transaction(s=>{delete s.workspaces[0].managedBy;});
    const names=readdirSync(f.queue.directory),before=new Map(names.filter(n=>n.endsWith('.json')||n==='.queue-lock'||n==='.payload-key').map(n=>[n,{bytes:readFileSync(join(f.queue.directory,n)).toString('base64'),mtime:statSync(join(f.queue.directory,n)).mtimeMs}]));
    const q=new TaskQueue(f.queue.directory,{}, {machineID:'machine',readOnly:true}),read=new WorkspaceLifecycle(q,f.policy,async()=>({confirmed:true,blockers:[],fingerprint:'clear'}));
    expect((await read.inventory()).items[0].state).toBe('legacy_unconfirmed');expect((await read.plan(f.w.id)).reasons).toContain('WORKSPACE_OWNER_UNCONFIRMED');
    expect(existsSync(join(f.queue.directory,'workspace-lifecycle'))).toBe(false);
    for(const [n,v] of before){expect(readFileSync(join(f.queue.directory,n)).toString('base64')).toBe(v.bytes);expect(statSync(join(f.queue.directory,n)).mtimeMs).toBe(v.mtime);}
    await expect(read.adopt(f.w.id,'adopt',0,f.w.baseCommit!)).rejects.toThrow('WORKSPACE_READ_ONLY');
    const m=f.manager();const a=await m.adopt(f.w.id,'adopt',0,f.w.baseCommit!);expect(a.state).toBe('adopted');expect(await m.adopt(f.w.id,'adopt',0,f.w.baseCommit!)).toEqual(a);
    await m.resolve(f.w.id,{operationID:'resolve',expectedRevision:1,head:f.w.baseCommit!,kind:'no-change',source:'fixture:adopt'});expect((await m.plan(f.w.id)).eligible).toBe(true);
    const absent=join(f.root,'nonexistent');expect(()=>new TaskQueue(absent,{}, {readOnly:true})).toThrow();expect(existsSync(absent)).toBe(false);
});

it.each(['owner','grant','project','machine','manual','traversal','protected','symlink','alternates','locked','index-flag'] as const)('blocks %s identity/path bypass without removing a directory',async kind=>{
    const f=await fixture();await f.complete();let m=f.manager();
    if(kind==='owner')f.queue.transaction(s=>{s.workspaces[0].managedBy!.uid++;});
    if(kind==='grant')m=f.manager({grantID:'other'});
    if(kind==='project')m=f.manager({projectID:'other'});
    if(kind==='machine'){expect(()=>f.manager({machineID:'other'})).toThrow('WORKSPACE_MACHINE_MISMATCH');return;}
    if(kind==='manual')f.queue.transaction(s=>{s.workspaces[0].cwd=f.repo;});
    if(kind==='traversal')f.queue.transaction(s=>{s.workspaces[0].cwd=join(f.queue.directory,'worktrees')+'/../repo';});
    if(kind==='protected')m=f.manager({protectedDirectories:[join(f.w.cwd,'service')]});
    if(kind==='symlink'){const moved=join(f.root,'moved');renameSync(f.w.cwd,moved);symlinkSync(moved,f.w.cwd,'dir');}
    if(kind==='alternates')writeFileSync(join(f.repo,'.git/objects/info/alternates'),join(f.root,'missing-objects')+'\n');
    if(kind==='locked')git(f.repo,'worktree','lock',f.w.cwd);
    if(kind==='index-flag')git(f.w.cwd,'update-index','--assume-unchanged','base.txt');
    if(['grant','project'].includes(kind))await expect(m.plan(f.w.id)).rejects.toThrow('WORKSPACE_SCOPE_DENIED');
    else expect((await m.plan(f.w.id)).eligible).toBe(false);
    expect(readFileSync(join(f.w.cwd,'base.txt'),'utf8')).toBe('base\n');expect(readFileSync(join(f.repo,'base.txt'),'utf8')).toBe('base\n');
});

it.each(['head','untracked','ignored','queue','expiry'] as const)('rejects a plan after %s changes',async kind=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');const m=f.manager(),plan=await m.plan(f.w.id);
    if(kind==='head')f.save();
    if(kind==='untracked')writeFileSync(join(f.w.cwd,'new.txt'),'keep');
    if(kind==='ignored')writeFileSync(join(f.w.cwd,'private-note'),'keep');
    if(kind==='queue')f.queue.enqueue({requestID:'later',grantID:'grant',workerID:'worker',sessionID:'session',authorization:'',text:'new',resources:[]});
    if(kind==='expiry')f.advance(60001);
    await expect(m.apply(plan,'retire')).rejects.toThrow(kind==='expiry'?'WORKSPACE_PLAN_EXPIRED_OR_BLOCKED':'WORKSPACE_PLAN_CHANGED');expect(existsSync(f.w.cwd)).toBe(true);
});

it('serializes repeated apply, rejects changed operation parameters, and never deletes a replacement checkout on replay',async()=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');const m=f.manager(),plan=await m.plan(f.w.id);
    const [a,b]=await Promise.all([m.apply(plan,'retire'),m.apply(plan,'retire')]);expect(a).toEqual(b);
    git(f.repo,'worktree','add','-q','-b','replacement',f.w.cwd,a.retainedRef!);
    expect(await m.apply(plan,'retire')).toEqual(a);expect(existsSync(f.w.cwd)).toBe(true);
    await expect(m.resolve(f.w.id,{operationID:'resolve',expectedRevision:0,head:plan.head!,kind:'integrated',source:'changed'})).rejects.toThrow('WORKSPACE_OPERATION_CONFLICT');
});

it('records a normal Git refusal, retains every file/ref and permits only a freshly planned retry',async()=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');let removes=0;
    const effect:typeof workspaceGit=async(cwd,args,fd)=>{if(args[0]==='worktree'&&args[1]==='remove'){removes++;expect(args).not.toContain('--force');expect(args).not.toContain('-f');throw Error('fixture denied');}return workspaceGit(cwd,args,fd);};
    const m=f.manager({},effect),plan=await m.plan(f.w.id),a=await m.apply(plan,'retire');expect(a.state).toBe('failed');expect(a.reason).toBe('WORKTREE_REMOVE_REFUSED');
    expect(await m.apply(plan,'retire')).toEqual(a);expect(removes).toBe(1);expect(existsSync(f.w.cwd)).toBe(true);expect(git(f.repo,'rev-parse',f.w.branch!)).toBe(f.w.baseCommit);
    expect((await f.manager().apply(await f.manager().plan(f.w.id),'retry')).state).toBe('removed');
});

it('reconciles an unknown remove result after restart/expiry without issuing a second remove',async()=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');let removes=0;
    const effect:typeof workspaceGit=async(cwd,args,fd)=>{const result=await workspaceGit(cwd,args,fd);if(args[0]==='worktree'&&args[1]==='remove'){removes++;throw Error('lost acknowledgement');}return result;};
    const m=f.manager({},effect),plan=await m.plan(f.w.id);await expect(m.apply(plan,'retire')).rejects.toThrow('WORKSPACE_REMOVAL_UNCONFIRMED');expect(existsSync(f.w.cwd)).toBe(false);
    f.advance(60001);const result=await f.manager().apply(plan,'retire');expect(result.state).toBe('removed');expect(result.removal).toBe('absence-after-intent');expect(removes).toBe(1);
    expect(f.manager().result(f.w.id).workspaceState).toBe('retired');expect(git(f.repo,'rev-parse',result.retainedRef!)).toBe(f.w.baseCommit);
});

it('never treats an already missing historical path as a successful removal',async()=>{
    const f=await fixture();await f.complete();const moved=join(f.root,'missing-original');renameSync(f.w.cwd,moved);
    const plan=await f.manager().plan(f.w.id);expect(plan.eligible).toBe(false);await expect(f.manager().apply(plan,'retire')).rejects.toThrow('WORKSPACE_PLAN_EXPIRED_OR_BLOCKED');
    expect(readFileSync(join(moved,'base.txt'),'utf8')).toBe('base\n');expect(f.manager().result(f.w.id).workspaceState).toBe('active');
});

it('rechecks expiry after the final slow activity probe before touching Git',async()=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');let probes=0;
    const m=new WorkspaceLifecycle(f.queue,f.policy,async()=>{if(++probes===3)f.advance(60001);return {confirmed:true,blockers:[],fingerprint:'clear'};},()=>1000+(probes>=3?60001:0));
    const result=await m.apply(await m.plan(f.w.id),'retire');expect(result.state).toBe('failed');expect(result.reason).toBe('WORKSPACE_PLAN_EXPIRED_OR_BLOCKED');expect(existsSync(f.w.cwd)).toBe(true);
});

it('keeps a recovery fence when Git partially removes files before failing',async()=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');
    const effect:typeof workspaceGit=async(cwd,args,fd)=>{if(args[0]==='worktree'&&args[1]==='remove'){rmSync(join(f.w.cwd,'base.txt'));throw Error('fixture partial I/O');}return workspaceGit(cwd,args,fd);};
    const m=f.manager({},effect),result=await m.apply(await m.plan(f.w.id),'retire');expect(result.state).toBe('applying');expect(result.reason).toBe('WORKSPACE_RECOVERY_UNCONFIRMED');
    expect(f.queue.workspaces('grant')[0].retirement?.phase).toBe('retiring');expect(()=>verifyWorkspace(f.queue.workspaces('grant')[0])).toThrow('WORKSPACE_RETIRING');
    expect(git(f.repo,'show',`${result.retainedRef}:base.txt`)).toBe('base');expect(existsSync(f.w.cwd)).toBe(true);
});

it('finishes a matching failed-receipt fence cleanup after an interrupted metadata transaction',async()=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');
    const effect:typeof workspaceGit=async(cwd,args,fd)=>{if(args[0]==='worktree'&&args[1]==='remove')throw Error('fixture refusal');return workspaceGit(cwd,args,fd);};
    const m=f.manager({},effect),plan=await m.plan(f.w.id),failed=await m.apply(plan,'retire');expect(failed.state).toBe('failed');
    // Valid durable state at the crash point: receipt written, queue fence not yet cleared.
    f.queue.transaction(s=>{s.workspaces[0].retirement={operationID:'retire',phase:'retiring',retainedRef:failed.retainedRef!,retainedCommit:failed.head!};});
    expect((await f.manager().apply(plan,'retire')).state).toBe('failed');expect(f.queue.workspaces('grant')[0].retirement).toBeUndefined();expect(existsSync(f.w.cwd)).toBe(true);
});

it('fails closed on missing authoritative session mapping even when no process has the workspace as cwd',async()=>{
    const f=await fixture();await f.complete();
    const activity=await linuxWorkspaceActivity(f.queue.workspaces('grant')[0],f.queue.tasks(),f.queue.directory,'machine');expect(activity.confirmed).toBe(false);expect(activity.blockers).toContain('session_mapping_unconfirmed');
    expect((await new WorkspaceLifecycle(f.queue,f.policy).plan(f.w.id)).eligible).toBe(false);
});

it('does not treat a reused launch PID or a prior boot process group as a workspace holder',async()=>{
    const f=await fixture();await f.complete();
    const identity=readLinuxProcess(process.pid)!;
    const store=new MetadataStore(join(f.queue.directory,'session-process-proofs'));
    f.queue.update(f.task.id,t=>{t.processID=identity.pid;});
    for(const stale of [
        {...identity,bootID:'00000000-0000-4000-8000-000000000000',processGroup:identity.pid},
        {...identity,bootID:'00000000-0000-4000-8000-000000000000',processGroup:undefined},
        {...identity,startTicks:String(Number(identity.startTicks)-1),processGroup:identity.pid},
    ]) {
        store.set('session:session',{version:1,machineID:'machine',sessionID:'session',directory:f.w.cwd,
            repository:f.w.repository,source:'operator-verified',recordedAt:100,identity:stale});
        const scan=vi.fn(async()=>({confirmed:true,blockers:['open_file_reference'],fingerprint:'foreign-fd'}));
        const result=await linuxWorkspaceActivity(f.queue.workspaces('grant')[0],f.queue.tasks(),f.queue.directory,'machine',scan);
        expect(scan).toHaveBeenCalledWith(f.w.cwd,{pids:[],groups:[],sessions:['session']});
        expect(result.blockers).toContain('open_file_reference');
    }
    store.set('session:session',{version:1,machineID:'machine',sessionID:'session',directory:f.w.cwd,
        repository:f.w.repository,source:'operator-verified',recordedAt:100,identity:{...identity,processGroup:undefined}});
    const scan=vi.fn();
    expect(await linuxWorkspaceActivity(f.w,f.queue.tasks(),f.queue.directory,'machine',scan))
        .toMatchObject({confirmed:false,blockers:['session_mapping_unconfirmed']});
    expect(scan).not.toHaveBeenCalled();
});

it('retires an integrated checkout only after the expired close request loses its active holder',async()=>{
    const f=await fixture(),archive=join(f.root,'archive'),remote=join(f.root,'remote.git');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    f.queue.update(f.task.id,t=>{t.seq=1;t.turnID='turn';});
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    const initial=await m.requestReclaim(f.w.id,'owner');
    const idle=new MetadataStore(join(f.queue.directory,'workspace-idle-proofs'));
    idle.set(f.w.id,{workspaceID:f.w.id,sessionID:'session',sequence:1,turnID:'turn',
        pid:12345,startTicks:'1',bootID:'00000000-0000-4000-8000-000000000000',expiresAt:50});
    f.activity({confirmed:true,blockers:['live_session_or_process'],fingerprint:'actual holder'});
    await m.requestedReclaimDue(archive,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({operationID:initial.operationID,state:'waiting'});
    expect(existsSync(f.w.cwd)).toBe(true);
    f.advance(40_000);
    f.activity({confirmed:true,blockers:[],fingerprint:'confirmed no holders'});
    await m.requestedReclaimDue(archive,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({operationID:initial.operationID,state:'released'});
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(git(f.repo,'worktree','list','--porcelain')).not.toContain(f.w.cwd);
});

it('requires the pinned target to contain the candidate before asking an occupied session to close',async()=>{
    const f=await fixture(),archive=join(f.root,'archive'),remote=join(f.root,'remote.git');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();f.save();
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    const initial=await m.requestReclaim(f.w.id,'owner');
    f.activity({confirmed:true,blockers:['live_session_or_process'],fingerprint:'actual holder'});
    await m.requestedReclaimDue(archive,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({operationID:initial.operationID,reason:'WORKSPACE_NOT_IN_MAIN'});
    expect(existsSync(f.w.cwd)).toBe(true);
});

it('does not grant apply from policy defaults or a modified plan',async()=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');const disabled=f.manager({allowApply:undefined});
    expect((await disabled.plan(f.w.id)).reasons).toContain('policy_apply_disabled');
    const plan=await f.manager().plan(f.w.id);await expect(f.manager().apply({...plan,revision:99},'retire')).rejects.toThrow('WORKSPACE_PLAN_INVALID');
    expect(existsSync(f.w.cwd)).toBe(true);
});

it('preserves temporary delivery artifacts and cannot release them based on a clean checkout',async()=>{
    const f=await fixture();await f.complete();writeFileSync(join(f.w.temporaryDirectory,'report.json'),'private fixture delivery');
    expect((await f.manager().plan(f.w.id)).reasons).toContain('WORKSPACE_TEMPORARY_ARTIFACTS');
    expect(readFileSync(join(f.w.temporaryDirectory,'report.json'),'utf8')).toBe('private fixture delivery');
});

it('detects an idle mapped session after it moves cwd and holds no workspace descriptor',async()=>{
    const f=await fixture();await f.complete();
    const child=spawn(process.execPath,['-e',"process.stdin.once('data',d=>{process.chdir(d.toString().trim());process.stdout.write('moved\\n')});process.stdout.write('ready\\n');setInterval(()=>{},1000)"],{cwd:f.w.cwd,detached:true,stdio:['pipe','pipe','pipe']});
    let output='';const wait=(word:string)=>new Promise<void>((resolve,reject)=>{const poll=()=>{if(output.includes(word)){clearInterval(timer);resolve();}};const timer=setInterval(poll,5);child.once('error',reject);});
    child.stdout.on('data',b=>{output+=b.toString();});
    try {
        await wait('ready');expect(readLinuxProcess(child.pid!)!.cwd).toBe(f.w.cwd);
        const proofs=new SessionProcessProofs(join(f.queue.directory,'session-process-proofs'),'machine');
        expect(proofs.recordRunning({id:'session',metadata:{machineId:'machine',hostPid:child.pid,path:f.w.cwd}},'running')).toBe(true);
        child.stdin.write(f.root+'\n');await wait('moved');expect(readLinuxProcess(child.pid!)!.cwd).toBe(f.root);
        const activity=await linuxWorkspaceActivity(f.queue.workspaces('grant')[0],f.queue.tasks(),f.queue.directory,'machine');
        expect(activity.blockers).toContain('live_session_or_process');expect(existsSync(f.w.cwd)).toBe(true);
    } finally {const stopped=new Promise<void>(resolve=>child.once('exit',()=>resolve()));process.kill(-child.pid!,'SIGTERM');await stopped;}
},15000);

it('provides scoped, read-only official inventory/plan and explicit resolve/apply without host startup',async()=>{
    const f=await fixture();await f.complete();const home=join(f.root,'home'),directory=join(home,'.local/state/happy-control/machines',hash('machine'));
    mkdirSync(join(home,'.local/state/happy-control/machines'),{recursive:true,mode:0o700});
    // The CLI only accepts its derived machine directory; move this fixture queue and registry normally.
    // Use a second fresh fixture registration in that directory instead of importing a manual worktree.
    const queue=new TaskQueue(directory,{}, {machineID:'machine'}),w=await prepareWorkspace(queue,{requestID:'cli-create',grantID:'grant',projectID:'project',root:f.repo,execution:{mode:'worktree'}});
    queue.transaction(s=>{s.workspaces[0].sessionID='cli-session';delete s.workspaces[0].permanentReclaim;});
    const task=queue.enqueue({requestID:'cli-send',grantID:'grant',workerID:'worker',sessionID:'cli-session',workspaceID:w.id,authorization:'',text:'fixture',resources:[]});
    queue.update(task.id,t=>{t.state='completed';t.dispatched=true;t.resultCommit=w.baseCommit;});
    const policyPath=join(f.root,'policy.json'),configPath=join(f.root,'worker.json'),planPath=join(f.root,'plan.json');
    writeFileSync(policyPath,JSON.stringify(f.policy),{mode:0o600});
    writeFileSync(configPath,JSON.stringify({version:1,role:'worker',endpoint:'https://fixture.invalid/happy-control/v1',relayURL:'https://fixture.invalid',happyHomeDirectory:home,identityRef:'identity',
        registration:{id:'worker',userID:'user',name:'fixture',publicKey:'-----BEGIN PUBLIC KEY-----fixture',machineID:'machine',projects:[{id:'project',directory:f.repo,sessionIDs:[]}],methods:['sessions.status'],protocol:1},
        secrets:{type:'encrypted-pkcs8-credentials',credentialsDirectory:join(f.root,'absent-secret-directory'),keys:{}}}),{mode:0o600});
    const run=(action:string,...args:string[])=>workspaceCommand([action,'--worker-config',configPath,'--policy',policyPath,...args],{homeDirectory:home,activity:async()=>({confirmed:true,blockers:[],fingerprint:'fixture-clear'})});
    const queueFile=join(directory,hash('queue')+'.json'),before=readFileSync(queueFile),mtime=statSync(queueFile).mtimeMs;
    expect((await run('inventory') as any).items).toHaveLength(1);expect((await run('plan','--id',w.id) as any).eligible).toBe(false);
    expect(readFileSync(queueFile)).toEqual(before);expect(statSync(queueFile).mtimeMs).toBe(mtime);expect(existsSync(join(directory,'workspace-lifecycle'))).toBe(false);
    await run('resolve','--id',w.id,'--operation-id','resolve','--revision','0','--head',w.baseCommit!,'--kind','no-change','--source','fixture:cli');
    let stdout='';const write=vi.spyOn(process.stdout,'write').mockImplementation(chunk=>{stdout+=String(chunk);return true;});
    try{await workspaceMain(['plan','--worker-config',configPath,'--policy',policyPath,'--id',w.id],{homeDirectory:home,activity:async()=>({confirmed:true,blockers:[],fingerprint:'fixture-clear'})});}finally{write.mockRestore();}
    expect(JSON.parse(stdout).ok).toBe(true);expect(JSON.parse(stdout).result.eligible).toBe(true);
    writeFileSync(planPath,stdout,{mode:0o600});
    expect((await run('apply','--plan-file',planPath,'--operation-id','retire') as any).state).toBe('removed');
    expect((await run('result','--id',w.id) as any).workspaceState).toBe('retired');expect(existsSync(w.cwd)).toBe(false);
    expect(existsSync(f.w.cwd)).toBe(true);expect(existsSync(join(f.root,'absent-secret-directory'))).toBe(false);
    await expect(run('inventory','--force','true')).rejects.toThrow('WORKSPACE_COMMAND_INVALID');
});

it('checks a new queue claim atomically when taking the retirement fence',async()=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');let probes=0,removes=0;
    const m=new WorkspaceLifecycle(f.queue,f.policy,async()=>{if(++probes===2)f.queue.enqueue({requestID:'racing',grantID:'grant',workerID:'worker',sessionID:'session',authorization:'',text:'fixture racing',resources:[]});return {confirmed:true,blockers:[],fingerprint:'clear'};},()=>1000,
        async(cwd,args,fd)=>{if(args[0]==='worktree'&&args[1]==='remove')removes++;return workspaceGit(cwd,args,fd);});
    const result=await m.apply(await m.plan(f.w.id),'retire');expect(result.state).toBe('failed');expect(result.reason).toBe('WORKSPACE_IN_USE');
    expect(removes).toBe(0);expect(existsSync(f.w.cwd)).toBe(true);expect(f.queue.tasks().find(t=>t.requestID==='racing')!.state).toBe('queued');
});

it('blocks unknown global recovery leases even when they have no workspace or session identity',async()=>{
    const f=await fixture();await f.complete();
    f.queue.enqueue({requestID:'unknown',grantID:'other',workerID:'other',sessionID:'other',authorization:'',text:'fixture',resources:[{key:'machine',mode:'exclusive'}]});
    expect((await f.manager().plan(f.w.id)).reasons).toContain('queued_running_or_recovery_reference');expect(existsSync(f.w.cwd)).toBe(true);
});

it('checks required remote main freshly and keeps an offline or unpushed result unresolved',async()=>{
    const f=await fixture();await f.complete();f.save();f.integrate();
    const remote=join(f.root,'remote.git');git(f.repo,'init','--bare','-q',remote);git(f.repo,'remote','add','personal',remote);git(f.repo,'push','-q','personal',f.w.baseCommit!+':refs/heads/main');
    const m=f.manager({remote:'personal'});await expect(f.resolve(m)).rejects.toThrow('WORKSPACE_MAIN_REMOTE_DIVERGED');
    git(f.repo,'push','-q','personal','main');await f.resolve(m);expect((await m.plan(f.w.id)).eligible).toBe(true);
    git(f.repo,'remote','set-url','personal',join(f.root,'unavailable.git'));expect((await m.plan(f.w.id)).reasons).toContain('WORKSPACE_REMOTE_UNCONFIRMED');
    expect(existsSync(f.w.cwd)).toBe(true);
});

it('retains manual gitdir evidence and dropped commits that survive only in this worktree HEAD reflog',async()=>{
    const f=await fixture();await f.complete();const gitdir=git(f.w.cwd,'rev-parse','--absolute-git-dir');
    writeFileSync(join(gitdir,'human-report.txt'),'fixture delivery');expect((await f.manager().plan(f.w.id)).reasons).toContain('WORKSPACE_GITDIR_ARTIFACTS');
    expect(readFileSync(join(gitdir,'human-report.txt'),'utf8')).toBe('fixture delivery');rmSync(join(gitdir,'human-report.txt'));
    f.save();const dropped=git(f.w.cwd,'rev-parse','HEAD');git(f.w.cwd,'reset','--hard',f.w.baseCommit!); // Destructive manipulation is only inside this synthetic repository.
    f.queue.update(f.task.id,t=>{t.resultCommit=f.w.baseCommit;});
    expect((await f.manager().plan(f.w.id)).reasons).toContain('WORKSPACE_REFLOG_ONLY_RESULTS');
    expect(git(f.repo,'show',dropped+':feature.txt')).toBe('feature');expect(existsSync(f.w.cwd)).toBe(true);
});

it('never resets corrupt/null queue or lifecycle records into an empty history',async()=>{
    const f=await fixture();await f.complete();
    const records=new MetadataStore(join(f.queue.directory,'workspace-lifecycle'));records.set('workspace:'+f.w.id,null);
    await expect(f.manager().plan(f.w.id)).rejects.toThrow();expect(records.get('workspace:'+f.w.id)).toBeNull();expect(existsSync(f.w.cwd)).toBe(true);
    const queueStore=new MetadataStore(f.queue.directory,64*1024*1024);queueStore.set('queue',null);
    const file=join(f.queue.directory,hash('queue')+'.json'),before=readFileSync(file);
    expect(()=>new TaskQueue(f.queue.directory,{}, {machineID:'machine'})).toThrow('QUEUE_CORRUPT');expect(readFileSync(file)).toEqual(before);
});

it('does not initialize a lost queue over an existing key or managed directories',async()=>{
    const f=await fixture(),file=join(f.queue.directory,hash('queue')+'.json');rmSync(file);
    expect(()=>new TaskQueue(f.queue.directory,{}, {machineID:'machine'})).toThrow('QUEUE_RECOVERY_REQUIRED');
    expect(existsSync(file)).toBe(false);expect(readFileSync(join(f.w.cwd,'base.txt'),'utf8')).toBe('base\n');
});

it('retains ORIG_HEAD-only delivery when HEAD reflog recording is disabled',async()=>{
    const f=await fixture();await f.complete();git(f.repo,'config','core.logAllRefUpdates','false');
    rmSync(join(git(f.w.cwd,'rev-parse','--absolute-git-dir'),'logs/HEAD'));f.save();const original=git(f.w.cwd,'rev-parse','HEAD');
    git(f.w.cwd,'reset','--hard',f.w.baseCommit!);f.queue.update(f.task.id,t=>{t.resultCommit=f.w.baseCommit;});
    rmSync(join(git(f.w.cwd,'rev-parse','--absolute-git-dir'),'logs/HEAD'),{force:true});
    rmSync(join(f.repo,'.git/logs/refs/heads',f.w.branch!),{force:true});
    expect(git(f.w.cwd,'rev-parse','ORIG_HEAD')).toBe(original);expect((await f.manager().plan(f.w.id)).reasons).toContain('WORKSPACE_GITDIR_ONLY_RESULTS');
    expect(git(f.repo,'show',original+':feature.txt')).toBe('feature');expect(existsSync(f.w.cwd)).toBe(true);
});

it('rejects an authenticated sealed null payload without replacing it with an empty queue',async()=>{
    const f=await fixture(),key=readFileSync(join(f.queue.directory,'.payload-key')),iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
    const ciphertext=Buffer.concat([cipher.update('null'),cipher.final()]);key.fill(0);
    new MetadataStore(f.queue.directory,64*1024*1024).set('queue',{sealed:Buffer.concat([iv,cipher.getAuthTag(),ciphertext]).toString('base64')});
    const file=join(f.queue.directory,hash('queue')+'.json'),before=readFileSync(file);
    expect(()=>new TaskQueue(f.queue.directory,{}, {machineID:'machine'})).toThrow('QUEUE_CORRUPT');expect(readFileSync(file)).toEqual(before);expect(existsSync(f.w.cwd)).toBe(true);
});

it('protects the current execution directory and revision/policy changes after a plan',async()=>{
    const f=await fixture();await f.complete();await f.resolve(f.manager(),'no-change');
    const cwd=vi.spyOn(process,'cwd').mockReturnValue(f.w.cwd);
    try{expect((await f.manager().plan(f.w.id)).reasons).toContain('WORKSPACE_PROTECTED_DIRECTORY');}finally{cwd.mockRestore();}
    const m=f.manager(),plan=await m.plan(f.w.id);
    await m.resolve(f.w.id,{operationID:'review-again',expectedRevision:1,head:f.w.baseCommit!,kind:'no-change',source:'fixture:new-review'});
    await expect(m.apply(plan,'retire')).rejects.toThrow('WORKSPACE_PLAN_CHANGED');
    await expect(f.manager({allowArchive:true}).apply(plan,'retire')).rejects.toThrow('WORKSPACE_PLAN_INVALID');
    expect(existsSync(f.w.cwd)).toBe(true);expect(git(f.repo,'rev-parse','main')).toBe(f.w.baseCommit);
});

it('never adopts or removes an independent clone replacing a historical registry path',async()=>{
    const f=await fixture();await f.complete();git(f.repo,'worktree','remove',f.w.cwd);git(f.repo,'clone','--no-hardlinks','-q',f.repo,f.w.cwd);
    await expect(f.manager().adopt(f.w.id,'adopt',0,f.w.baseCommit!)).rejects.toThrow('WORKSPACE_PATH_CHANGED');
    expect((await f.manager().plan(f.w.id)).eligible).toBe(false);expect(readFileSync(join(f.w.cwd,'base.txt'),'utf8')).toBe('base\n');
});


it('archives an explicitly accepted integrated result and safely repeats owner finalization',async()=>{
    const f=await fixture(true);await f.complete();f.save();f.integrate();
    const archive=join(f.root,'owner-archive');mkdirSync(archive,{mode:0o700});
    const m=f.manager({automaticRetirementArchive:archive}),head=git(f.w.cwd,'rev-parse','HEAD');
    const evidence='Isolated build and task behavior accepted';
    const finalize=()=>m.finalizeIntegrated(f.w.id,'owner-finalize',head,evidence,'owner');
    const first=await finalize();expect(first.state).toBe('removed');expect(await finalize()).toEqual(first);
    expect(existsSync(f.w.cwd)).toBe(false);
    const retained=new MetadataStore(archive).get<any>(`finalize:${f.w.id}:owner-finalize`);
    expect(retained.evidence).toMatchObject({acceptance:{evidence,acceptedBy:'owner'},tasks:[{id:f.task.id,resultCommit:head}]});
    expect(git(f.repo,'show',`${m.result(f.w.id).disposition!.retainedRef}:feature.txt`)).toBe('feature');
});

it('retains an opted-in workspace for dirty content, live sessions and unmerged commits',async()=>{
    const f=await fixture(true);await f.complete();f.save();
    const archive=join(f.root,'owner-archive');mkdirSync(archive,{mode:0o700});
    const m=f.manager({automaticRetirementArchive:archive}),head=git(f.w.cwd,'rev-parse','HEAD');
    const finalize=()=>m.finalizeIntegrated(f.w.id,'owner-finalize',head,'Business fixture accepted','owner');
    expect((await finalize()).reason).toBe('WORKSPACE_NOT_IN_MAIN');
    f.integrate();writeFileSync(join(f.w.cwd,'private-note'),'protected');
    f.activity({confirmed:true,blockers:['live_session_or_process'],fingerprint:'live'});
    const result=await finalize();expect(result.state).toBe('failed');
    expect(result.reason).toContain('ignored_artifacts');expect(result.reason).toContain('live_session_or_process');
    expect(readFileSync(join(f.w.cwd,'private-note'),'utf8')).toBe('protected');
});

it('leaves pre-existing managed workspaces out of owner finalization',async()=>{
    const f=await fixture();await f.complete();
    const archive=join(f.root,'owner-archive');mkdirSync(archive,{mode:0o700});
    await expect(f.manager({automaticRetirementArchive:archive}).finalizeIntegrated(f.w.id,'finalize',f.w.baseCommit!,'acceptance','owner'))
        .rejects.toThrow('WORKSPACE_AUTOMATIC_RETIREMENT_DISABLED');
    expect(existsSync(f.w.cwd)).toBe(true);
});

async function deliveryFixture(command=['/bin/sh','-c','test "$(cat feature.txt)" = feature']) {
    const f=await fixture(true,false,true);
    await f.complete();f.save();
    const remote=join(f.root,'remote.git'),archive=join(f.root,'archive');
    mkdirSync(archive,{mode:0o700});
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    const overrides:Partial<WorkspacePolicy>={remote:'origin',automaticRetirementArchive:archive,
        delivery:{strategy:'direct',remoteURL:remote,test:command}};
    const head=git(f.w.cwd,'rev-parse','HEAD');
    const scope={machineID:'machine',projectID:'project',workspaceID:f.w.id,operationID:'delivery'};
    const begin={action:'start-delivery' as const,...scope,head,requestID:'send',evidence:'isolated business acceptance'};
    const resume={action:'resume-delivery' as const,...scope};
    return {...f,archive,remote,overrides,head,begin,resume,
        remoteHead:()=>git(remote,'rev-parse','refs/heads/main')};
}

it('has the exact candidate in the original main ref and files before the first push',async()=>{
    const f=await deliveryFixture();
    const pushes: string[][]=[];
    const effect:typeof workspaceGit=async(cwd,args,fd,timeout)=>{
        if(args.includes('push')) pushes.push([cwd,git(f.repo,'rev-parse','HEAD'),git(f.repo,'rev-parse','refs/heads/main'),
            existsSync(join(f.repo,'feature.txt')) ? readFileSync(join(f.repo,'feature.txt'),'utf8') : 'missing']);
        return workspaceGit(cwd,args,fd,timeout);
    };
    const receipt=await f.manager(f.overrides,effect).deliver(f.begin,'owner');
    expect(receipt).toMatchObject({phase:'released',mergedTarget:f.head,localMain:{checkoutHead:f.head,localCommit:f.head,remoteCommit:f.head}});
    expect(pushes).toEqual([[f.repo,f.head,f.head,'feature\n']]);
    expect(f.remoteHead()).toBe(f.head);
});

it('fetches a previously unknown remote tip before integrating on the checked-out main',async()=>{
    const f=await deliveryFixture();
    const peer=join(f.root,'publisher');
    git(f.root,'clone','-qb','main',f.remote,peer);
    writeFileSync(join(peer,'peer.txt'),'published independently\n');
    git(peer,'add','peer.txt');
    git(peer,'-c','user.name=Peer','-c','user.email=peer@invalid','commit','-qm','advance main');
    const base=git(peer,'rev-parse','HEAD');
    git(peer,'push','origin','main');
    expect(()=>git(f.repo,'cat-file','-e',base)).toThrow();
    const receipt=await f.manager(f.overrides).deliver(f.begin,'owner');
    expect(receipt).toMatchObject({phase:'released',testedOn:base,localMain:{state:'fast-forwarded',previousLocal:f.w.baseCommit}});
    expect(git(f.repo,'rev-parse','HEAD')).toBe(f.remoteHead());
    expect(git(f.repo,'merge-base',f.head,f.remoteHead())).toBe(f.head);
    expect(git(f.repo,'merge-base',base,f.remoteHead())).toBe(base);
    expect(readFileSync(join(f.repo,'peer.txt'),'utf8')).toBe('published independently\n');
});

it.each(['dirty','git-operation','ahead','diverged','unchecked','occupied','ignored-collision'] as const)(
    'preserves a %s main checkout with zero remote updates',async kind=>{
        const f=await deliveryFixture();
        if(kind==='dirty') {
            writeFileSync(join(f.repo,'base.txt'),'staged\n');git(f.repo,'add','base.txt');
            writeFileSync(join(f.repo,'base.txt'),'working\n');writeFileSync(join(f.repo,'feature.txt'),'private\n');
        }
        if(kind==='ignored-collision') {
            writeFileSync(join(f.w.cwd,'private-note'),'candidate\n');git(f.w.cwd,'add','-f','private-note');git(f.w.cwd,'commit','-qm','candidate');
            f.begin.head=git(f.w.cwd,'rev-parse','HEAD');f.queue.update(f.task.id,t=>{t.resultCommit=f.begin.head;});
            writeFileSync(join(f.repo,'private-note'),'preserve me\n');
        }
        if(kind==='git-operation')writeFileSync(join(f.repo,'.git','index.lock'),'operation underway');
        if(kind==='unchecked')git(f.repo,'switch','--detach');
        if(kind==='diverged') {
            git(f.repo,'update-ref','refs/heads/peer',f.head);
            git(f.repo,'push','origin','peer:refs/heads/main');
        }
        if(kind==='ahead'||kind==='diverged')git(f.repo,'commit','--allow-empty','-qm','independent local');
        const before=git(f.repo,'rev-parse','HEAD'),patch=git(f.repo,'diff','--binary'),index=git(f.repo,'diff','--cached','--binary');
        const target=f.remoteHead();
        const owner=f.manager(f.overrides,workspaceGit,()=>{
            if(kind==='occupied')f.activity({confirmed:true,blockers:['open_file_reference'],fingerprint:'occupied'});
        });
        // Occupy just the primary checkout after the independent candidate scope check.
        if(kind==='occupied') {
            const manager=new WorkspaceLifecycle(f.queue,{...f.policy,...f.overrides},async()=>({confirmed:true,blockers:[],fingerprint:'clear'}),
                Date.now,workspaceGit,undefined,undefined,undefined,undefined,false,undefined,{
                    directory:f.repo,activity:async()=>({confirmed:true,blockers:['open_file_reference'],fingerprint:'occupied'}),
                });
            expect(await manager.deliver(f.begin,'owner')).toMatchObject({blocker:'WORKSPACE_DELIVERY_LOCAL_MAIN_BLOCKED',
                localMain:{reasons:['open_file_reference']}});
        } else {
            expect(await owner.deliver(f.begin,'owner')).toMatchObject({blocker:'WORKSPACE_DELIVERY_LOCAL_MAIN_BLOCKED'});
        }
        expect(f.remoteHead()).toBe(target);
        expect(git(f.remote,'for-each-ref','--format=%(refname)')).toBe('refs/heads/main');
        expect(git(f.repo,'rev-parse','HEAD')).toBe(before);
        expect(git(f.repo,'diff','--binary')).toBe(patch);
        expect(git(f.repo,'diff','--cached','--binary')).toBe(index);
        if(kind==='dirty')expect(readFileSync(join(f.repo,'feature.txt'),'utf8')).toBe('private\n');
        if(kind==='ignored-collision')expect(readFileSync(join(f.repo,'private-note'),'utf8')).toBe('preserve me\n');
        expect(existsSync(f.w.cwd)).toBe(true);
    });

it('observes unchecked and ahead main, and fences an active same-directory task and a late user branch change',async()=>{
    const f=await deliveryFixture(),base=git(f.repo,'rev-parse','main');
    git(f.repo,'push','origin',f.head+':refs/heads/main');
    const policy={root:f.repo,remote:'origin',mainRef:'refs/heads/main',delivery:{remoteURL:f.remote}};
    const receipt={phase:'merged' as const,operationID:'delivery',head:f.head,mergedTarget:f.head,updatedAt:0};
    const idle=async()=>({confirmed:true,blockers:[],fingerprint:'clear'});
    const run=async(activity=idle,currentDirectory=()=>f.repo as string|undefined)=>{
        let result:WorkspaceLocalMain|undefined;
        await reconcileLocalMain(f.queue,f.w,policy,receipt,{directory:f.repo,activity,currentDirectory},async()=>{},()=>{},v=>{result=v;});
        return result!;
    };
    const other=await prepareWorkspace(f.queue,{requestID:'concurrent',grantID:'grant',projectID:'project',root:f.repo,execution:{mode:'legacy'}});
    const task=f.queue.enqueue({requestID:'other-send',grantID:'grant',workerID:'worker',sessionID:'other-session',
        workspaceID:other.id,authorization:'',text:'other',resources:workspaceResources(other,'other-session',true)});
    expect(await run()).toMatchObject({relation:'behind',localOnly:0,remoteOnly:1,reasons:['checkout_task_in_use']});
    expect(git(f.repo,'rev-parse','HEAD')).toBe(base);
    f.queue.update(task.id,t=>{t.state='cancelled';});
    expect(await run(idle,()=>undefined)).toMatchObject({relation:'behind',reasons:['local_fast_forward_not_authorized']});
    expect(git(f.repo,'rev-parse','main')).toBe(base);
    const changed=await run(async()=>{
        // A user enters a different branch after the first registry read.
        git(f.repo,'checkout','-qb','user-branch');
        return {confirmed:true,blockers:[],fingerprint:'clear'};
    });
    expect(changed.state).toBe('pending');expect(git(f.repo,'rev-parse','main','HEAD')).toBe(base+'\n'+base);
    expect(await run()).toMatchObject({relation:'behind',reasons:['main_not_checked_out']});
    git(f.repo,'checkout','-q','main');
    expect(await run()).toMatchObject({state:'fast-forwarded',localCommit:f.head,checkoutHead:f.head});
    git(f.repo,'commit','--allow-empty','-qm','local developer');
    const local=git(f.repo,'rev-parse','main');
    expect(await run()).toMatchObject({state:'pending',relation:'ahead',localCommit:local,remoteCommit:f.head,remoteProof:'ancestor',localOnly:1,remoteOnly:0,reasons:['local_ahead']});
    expect(git(f.repo,'rev-parse','HEAD')).toBe(local);expect(f.remoteHead()).toBe(f.head);
});

it('protects an ignored personal file when a fast-forward would replace it',async()=>{
    const f=await deliveryFixture();writeFileSync(join(f.w.cwd,'private-note'),'incoming');
    git(f.w.cwd,'add','-f','--','private-note');git(f.w.cwd,'commit','-qm','track a new deliverable');
    const head=git(f.w.cwd,'rev-parse','HEAD'),base=git(f.repo,'rev-parse','main');
    git(f.repo,'push','origin',head+':refs/heads/main');writeFileSync(join(f.repo,'private-note'),'unique personal content');
    let receipt:WorkspaceLocalMain|undefined;
    await reconcileLocalMain(f.queue,f.w,{root:f.repo,remote:'origin',mainRef:'refs/heads/main',delivery:{remoteURL:f.remote}},
        {operationID:'delivery',phase:'merged',mergedTarget:head,head,updatedAt:0},
        {directory:f.repo,activity:async()=>({confirmed:true,blockers:[],fingerprint:'idle'})},async()=>{},()=>{},v=>{receipt=v;});
    expect(receipt).toMatchObject({state:'pending',relation:'behind'});
    expect(readFileSync(join(f.repo,'private-note'),'utf8')).toBe('unique personal content');expect(git(f.repo,'rev-parse','HEAD')).toBe(base);
});

it.each(['no-change','fast-forward','squash'] as const)('automatically reclaims %s using the real remote and keeps the original receipt',async kind=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    if (kind !== 'no-change') {
        f.save();
        const head=git(f.w.cwd,'rev-parse','HEAD');
        if (kind === 'fast-forward') git(f.repo,'push','origin',head+':refs/heads/main');
        else {
            const peer=join(f.root,'peer');git(f.root,'clone','--branch','main',remote,peer);git(peer,'config','user.name','fixture');
            git(peer,'config','user.email','fixture@invalid');
            writeFileSync(join(peer,'feature.txt'),'feature\n');git(peer,'add','feature.txt');
            git(peer,'commit','-qm','squash summary');git(peer,'push','origin','main');
            const target=git(peer,'rev-parse','HEAD');
            expect(()=>git(f.repo,'cat-file','-e',target+'^{commit}')).toThrow();
        }
    }
    const main=git(f.repo,'rev-parse','main'), m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    await Promise.all([m.reclaimDue(archive),f.manager({remote:'origin',reclaimRemoteURL:remote}).reclaimDue(archive)]);
    const result=m.result(f.w.id,undefined,true);
    expect(result.operation).toMatchObject({state:'removed',removal:'git-confirmed'});
    expect(result.disposition?.proof).toBe(kind==='squash'?'exact-content':'ancestor');
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(git(f.repo,'worktree','list','--porcelain')).not.toContain(f.w.cwd);
    expect(git(f.repo,'rev-parse','main')).toBe(main);
    expect(git(f.repo,'cat-file','-t',result.disposition!.retainedRef)).toBe('commit');
    expect(f.queue.receipt(f.task).execution).toMatchObject({reclaimState:'released',workspaceState:'retired',
        reclaimOperationID:result.operation!.id});
    await f.manager({remote:'origin',reclaimRemoteURL:remote}).reclaimDue(archive);
    expect(m.result(f.w.id,undefined,true).operations).toEqual(result.operations);
});

it('waits for remote, occupied sessions and unknown artifacts, then resumes the same workspace operation',async()=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'archive');
    git(f.repo,'remote','add','origin',remote);
    await f.complete();
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote}), status=()=>reclaimRecord(f.queue.directory,f.w)?.status;
    await m.reclaimDue(archive);expect(status()).toMatchObject({state:'waiting',reason:'WORKSPACE_REMOTE_UNCONFIRMED'});
    const id=status()?.operationID;
    git(f.repo,'init','--bare',remote);git(f.repo,'push','origin','main');
    f.activity({confirmed:true,blockers:['live_session_or_process'],fingerprint:'busy'});
    f.advance(120_000);await m.reclaimDue(archive);
    expect(status()).toMatchObject({state:'waiting',reason:'live_session_or_process',operationID:id});
    const report=join(f.w.temporaryDirectory,'report.json');writeFileSync(report,'retain');
    f.activity({confirmed:true,blockers:[],fingerprint:'stopped'});
    f.advance(120_000);await m.reclaimDue(archive);
    expect(status()).toMatchObject({state:'attention',reason:'WORKSPACE_TEMPORARY_ARTIFACTS',operationID:id});
    expect(readFileSync(report,'utf8')).toBe('retain');rmSync(report);
    f.advance(120_000);await f.manager({remote:'origin',reclaimRemoteURL:remote}).reclaimDue(archive);
    expect(status()).toMatchObject({state:'released',operationID:id});expect(existsSync(f.w.cwd)).toBe(false);
});

it('proves an unchanged checkout whose base was cherry-picked into the live target',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);
    f.save();
    const head=git(f.w.cwd,'rev-parse','HEAD');
    git(f.repo,'commit','--allow-empty','-qm','independent main commit');
    git(f.repo,'cherry-pick','-x',head);git(f.repo,'push','origin','main');
    const target=git(f.repo,'rev-parse','main'),repository=join(f.repo,'.git');
    const policy={root:f.repo,remote:'origin',mainRef:'refs/heads/main',reclaimRemoteURL:remote};
    const candidate={head,base:head,branch:f.w.branch!};
    expect(target).not.toBe(head);
    expect(await proveReclaimTarget(policy,repository,f.root,candidate)).toMatchObject({commit:target,proof:'exact-content'});
    git(f.repo,'revert','--no-edit',target);git(f.repo,'push','origin','main');
    await expect(proveReclaimTarget(policy,repository,f.root,candidate)).rejects.toThrow('WORKSPACE_NOT_IN_MAIN');
});

it.each(['lost-ack','refused'] as const)('reconciles an interrupted automatic removal before another Git write (%s)',async scenario=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    let calls=0;
    const interrupted:typeof workspaceGit=async(cwd,args,fd,timeout)=>{
        if (args[0]==='worktree' && args[1]==='remove' && ++calls===1) {
            if (scenario==='lost-ack') await workspaceGit(cwd,args,fd,timeout);
            throw Error('interrupted Git effect');
        }
        return workspaceGit(cwd,args,fd,timeout);
    };
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote},interrupted);
    await m.reclaimDue(archive);
    const prior=reclaimRecord(f.queue.directory,f.w)!.status;
    expect(prior.state).not.toBe('released');
    expect(existsSync(f.w.cwd)).toBe(scenario==='refused');
    f.advance(120_000);
    const afterRestart=f.manager({remote:'origin',reclaimRemoteURL:remote},interrupted);
    await afterRestart.reclaimDue(archive);
    const final=afterRestart.result(f.w.id);
    expect(final.operation).toMatchObject({state:'removed',removal:scenario==='lost-ack'?'absence-after-intent':'git-confirmed'});
    expect(calls).toBe(scenario==='lost-ack'?1:2);
    if (scenario==='lost-ack') expect(final.operation?.id).toBe(prior.operationID);
    expect(git(f.repo,'worktree','list','--porcelain')).not.toContain(f.w.cwd);
    expect(git(f.repo,'cat-file','-t',final.disposition!.retainedRef)).toBe('commit');
    expect(f.queue.receipt(f.task).execution).toMatchObject({workspaceState:'retired',reclaimState:'released'});
});

it('keeps pre-existing, shared and newly changed worktrees out of automatic removal',async()=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    const record=reclaimRecord(f.queue.directory,f.w)!, store=reclaimRecords(f.queue.directory)!;
    store.delete(f.w.id);
    const manager=f.manager({remote:'origin',reclaimRemoteURL:remote});
    await manager.reclaimDue(archive);expect(existsSync(f.w.cwd)).toBe(true);
    store.set(f.w.id,record);
    writeFileSync(join(f.w.cwd,'extra.txt'),'new');
    git(f.w.cwd,'add','extra.txt');git(f.w.cwd,'commit','-qm','additional change');
    await manager.reclaimDue(archive);
    expect(reclaimRecord(f.queue.directory,f.w)?.status).toMatchObject({state:'attention',reason:'WORKSPACE_HEAD_CHANGED'});
    expect(readFileSync(join(f.w.cwd,'extra.txt'),'utf8')).toBe('new');
    const other=f.manager({grantID:'someone-else',remote:'origin',reclaimRemoteURL:remote});f.advance(120_000);
    await other.reclaimDue(archive);expect(existsSync(f.w.cwd)).toBe(true);
});

it('rejects an unpinned remote and serializes direct Happy startup with removal',async()=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), other=join(f.root,'wrong.git'), archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'init','--bare',other);git(f.repo,'remote','add','origin',other);
    git(f.repo,'push','origin','main');await f.complete();
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    await m.reclaimDue(archive);
    expect(reclaimRecord(f.queue.directory,f.w)?.status).toMatchObject({state:'waiting',reason:'WORKSPACE_REMOTE_UNCONFIRMED'});
    expect(existsSync(f.w.cwd)).toBe(true);
    git(f.repo,'remote','set-url','origin',remote);git(f.repo,'push','origin','main');
    f.advance(120_000);
    await m.reclaimDue(archive);
    expect(m.result(f.w.id).operation?.state).toBe('removed');

    const machines=join(f.root,'machines');
    const machineDirectory=join(machines,hash('other-machine'));
    const queue=new TaskQueue(machineDirectory,{}, {machineID:'other-machine'});
    const w=await prepareWorkspace(queue,{requestID:'create-other',grantID:'grant',projectID:'project',root:f.repo,execution:{mode:'worktree'}});
    const launch=vi.fn(async()=>true);
    expect(await withManagedWorkspaceLaunch(w.cwd,launch,machines)).toBe(true);
    queue.transaction(state=>{state.workspaces[0].retirement={phase:'retiring',operationID:'op',retainedRef:'refs/keep',retainedCommit:w.baseCommit!};});
    await expect(withManagedWorkspaceLaunch(w.cwd,launch,machines)).rejects.toThrow('WORKSPACE_RETIRING');
    expect(launch).toHaveBeenCalledTimes(1);
});

it('starts a worker-managed session once while keeping its workspace locked through the daemon callback', async () => {
    const f = await fixture(), machines = join(f.root, 'machines');
    const directory = join(machines, hash('worker-machine'));
    const queue = new TaskQueue(directory, {}, { machineID: 'worker-machine' });
    const w = await prepareWorkspace(queue, { requestID: 'worker-create', grantID: 'grant', projectID: 'project',
        root: f.repo, execution: { mode: 'worktree' } });
    const lockAvailable = () => spawnSync('flock', ['-n', join(directory, 'workspace-locks', w.id), 'true']).status === 0;
    const launch = vi.fn(async () => { expect(lockAvailable()).toBe(false); return 'started'; });
    const result = await withWorkspaceAccess(queue, w.id, async () => {
        const result = await withManagedWorkspaceLaunch(w.cwd, launch, machines);
        expect(lockAvailable()).toBe(false);
        return result;
    }, true);
    expect(result).toBe('started');
    expect(launch).toHaveBeenCalledTimes(1);
    expect(lockAvailable()).toBe(true);
    await withWorkspaceAccess(queue, w.id, async () => {
        queue.transaction(state => { state.workspaces[0].retirement = { phase: 'retiring', operationID: 'op',
            retainedRef: 'refs/keep', retainedCommit: w.baseCommit! }; });
        await expect(withManagedWorkspaceLaunch(w.cwd, launch, machines)).rejects.toThrow('WORKSPACE_RETIRING');
    }, true);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(lockAvailable()).toBe(true);
}, 35_000);

it('one request reserves a legacy checkout, waits, preserves dirty and temporary content, and recovers a lost Git ACK',async()=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'archive');
    reclaimRecords(f.queue.directory)!.delete(f.w.id);
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.scheduler.tick();
    const policy={remote:'origin',reclaimRemoteURL:remote};
    const m=f.manager(policy), request=await m.requestReclaim(f.w.id,'owner');
    expect((await m.requestReclaim(f.w.id,'owner')).operationID).toBe(request.operationID);
    expect(()=>f.queue.enqueue({requestID:'new',grantID:'grant',workerID:'worker',sessionID:'session',workspaceID:f.w.id,
        authorization:'',text:'fixture',resources:[]})).toThrow('WORKSPACE_RECLAIM_REQUESTED');
    await m.requestedReclaimDue(archive,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress.reason).toBe('queued_running_or_recovery_reference');
    await f.scheduler.tick();
    const bytes=Buffer.from([0,255,12,233]);
    writeFileSync(join(f.w.cwd,'new.bin'),bytes);git(f.w.cwd,'add','new.bin');
    writeFileSync(join(f.w.cwd,'new.bin'),Buffer.from([0,3,4]));
    rmSync(join(f.w.cwd,'base.txt'));
    writeFileSync(join(f.w.cwd,'unsaved'),'preserve');
    const outside=join(f.root,'outside');writeFileSync(outside,'outside data');
    symlinkSync(outside,join(f.w.cwd,'link'));
    writeFileSync(join(f.w.temporaryDirectory,'unknown.txt'),'temporary evidence');
    f.activity({confirmed:true,blockers:['open_file_reference'],fingerprint:'external'});
    f.advance(120_000);await m.requestedReclaimDue(archive,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress.reason).toBe('open_file_reference');
    expect(existsSync(f.w.cwd)).toBe(true);
    f.activity({confirmed:true,blockers:[],fingerprint:'clear'});
    let removals=0;
    const lost:typeof workspaceGit=async(cwd,args,fd,timeout,indexFile)=>{
        const result=await workspaceGit(cwd,args,fd,timeout,indexFile);
        if(args[0]==='worktree'&&args[1]==='remove'){removals++;throw Error('lost acknowledgment');}
        return result;
    };
    f.advance(120_000);await f.manager(policy,lost).requestedReclaimDue(archive,'owner');
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress.state).not.toBe('released');
    f.advance(120_000);await f.manager(policy,lost).requestedReclaimDue(archive,'owner');
    const final=(await m.requestReclaim(f.w.id,'owner'));
    expect(final).toMatchObject({operationID:request.operationID,state:'released',archive:{integrated:true}});
    expect(removals).toBe(1);
    expect(git(f.repo,'worktree','list','--porcelain')).not.toContain(f.w.cwd);
    expect(readFileSync(join(final.archive!.checkout,'new.bin'))).toEqual(Buffer.from([0,3,4]));
    expect(execFileSync('git',['-C',f.repo,'show',final.archive!.indexRef+':new.bin'])).toEqual(bytes);
    expect(existsSync(join(final.archive!.checkout,'base.txt'))).toBe(false);
    expect(readFileSync(join(final.archive!.checkout,'unsaved'),'utf8')).toBe('preserve');
    expect(readFileSync(join(final.archive!.temporary!,'unknown.txt'),'utf8')).toBe('temporary evidence');
    expect(readlinkSync(join(final.archive!.checkout,'link'))).toBe(outside);
    expect(readFileSync(outside,'utf8')).toBe('outside data');
    expect(f.queue.receipt(f.task).execution?.workspaceState).toBe('retired');
},20_000);
it('can verify a pinned SSH main through a slow handshake',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),ssh=join(f.root,'fixture-ssh');
    git(f.repo,'init','--bare',remote);
    git(f.repo,'push',remote,'main');
    const url='ssh://git@fixture.invalid/owner/repository.git';
    git(f.repo,'remote','add','origin',url);
    writeFileSync(ssh,`#!/bin/sh\nsleep 5\nexec git-upload-pack '${remote}'\n`,{mode:0o700});
    git(f.repo,'config','core.sshCommand',ssh);
    git(f.repo,'config','ssh.variant','ssh');
    await expect(readReclaimTarget({root:f.repo,mainRef:'refs/heads/main',remote:'origin',reclaimRemoteURL:url}))
        .resolves.toEqual({commit:git(f.repo,'rev-parse','main'),remoteURL:url});
},15_000);
it('requires opt-in and corroboration from both existing Git refs for a pinned HTTP origin', async () => {
    const f = await fixture(), main = git(f.repo, 'rev-parse', 'main');
    let advertised = main;
    const server = createServer((request, response) => {
        if (request.url?.startsWith('/repo/info/refs')) response.end(advertised + '\trefs/heads/main\n');
        else { response.statusCode = 404; response.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (!address || typeof address === 'string') throw Error('missing test port');
        const url = 'http://127.0.0.1:' + address.port + '/repo';
        git(f.repo, 'remote', 'add', 'origin', url);
        const policy = { root: f.repo, mainRef: 'refs/heads/main', remote: 'origin', reclaimRemoteURL: url };
        const opted = { ...policy, allowHttpWithLocalMain: true };
        await expect(readReclaimTarget(opted)).rejects.toThrow('WORKSPACE_REMOTE_UNCONFIRMED'); // no tracking ref
        git(f.repo, 'update-ref', 'refs/remotes/origin/main', main);
        await expect(readReclaimTarget(policy)).rejects.toThrow('WORKSPACE_REMOTE_UNCONFIRMED');
        await expect(readReclaimTarget(opted)).resolves.toEqual({ commit: main, remoteURL: url });
        git(f.repo, 'commit', '--allow-empty', '-qm', 'local only');
        await expect(readReclaimTarget(opted)).rejects.toThrow('WORKSPACE_REMOTE_UNCONFIRMED');
        advertised = git(f.repo, 'rev-parse', 'main');
        await expect(readReclaimTarget(opted)).rejects.toThrow('WORKSPACE_REMOTE_UNCONFIRMED');
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
it('retires a checkout with ordinary fetched history and pins those objects',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    git(f.w.cwd,'fetch','origin','main');
    const fetched=git(f.w.cwd,'rev-parse','FETCH_HEAD');
    const original=readFileSync(join(git(f.w.cwd,'rev-parse','--absolute-git-dir'),'FETCH_HEAD'));
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    const receipt=await m.requestReclaim(f.w.id,'owner');
    await m.requestedReclaimDue(archive,'owner');
    const progress=readReclaimRequest(f.queue.directory,f.w.id)?.progress;
    expect(progress).toMatchObject({operationID:receipt.operationID,state:'released'});
    expect(git(f.repo,'rev-parse',`refs/happy/workspace-fetch/${receipt.operationID}/${fetched}`)).toBe(fetched);
    const guide=readFileSync(join(progress!.archive!.directory,'RECOVERY.txt'),'utf8');
    const savedFile=/FETCH_HEAD-[0-9a-f]{64}/.exec(guide)?.[0];
    expect(savedFile).toBeTruthy();
    expect(readFileSync(join(progress!.archive!.directory,savedFile!))).toEqual(original);
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(git(f.repo,'worktree','list','--porcelain')).not.toContain(f.w.cwd);
});
it('retains a checkout if FETCH_HEAD is the only reference to fetched work',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    const unknown=git(f.w.cwd,'commit-tree','HEAD^{tree}','-m','independent fetch result');
    const admin=git(f.w.cwd,'rev-parse','--absolute-git-dir');
    writeFileSync(join(admin,'FETCH_HEAD'),`${unknown}\t\tbranch 'independent' of fixture\n`);
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    await m.requestReclaim(f.w.id,'owner');
    await m.requestedReclaimDue(archive,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({state:'attention',reason:'WORKSPACE_GITDIR_ONLY_RESULTS'});
    expect(existsSync(f.w.cwd)).toBe(true);
    expect(git(f.repo,'worktree','list','--porcelain')).toContain(f.w.cwd);
});
it('retires integrated work while independently retaining commits only in its HEAD reflog',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    const base=git(f.w.cwd,'rev-parse','HEAD');
    git(f.w.cwd,'commit','--allow-empty','-m','retained off-branch work');
    const unique=git(f.w.cwd,'rev-parse','HEAD');
    git(f.w.cwd,'reset','--hard',base);
    await f.complete();
    const admin=git(f.w.cwd,'rev-parse','--absolute-git-dir');
    const log=readFileSync(join(admin,'logs','HEAD'));
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    const first=await m.requestReclaim(f.w.id,'owner');
    const lostPin:typeof workspaceGit=async(cwd,args,lock,timeout,index)=>{
        const result=await workspaceGit(cwd,args,lock,timeout,index);
        if(args[0]==='update-ref'&&args[1].endsWith('/'+unique))throw Error('lost history pin acknowledgment');
        return result;
    };
    await f.manager({remote:'origin',reclaimRemoteURL:remote},lostPin).requestedReclaimDue(archive,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({operationID:first.operationID,state:'attention'});
    expect(existsSync(f.w.cwd)).toBe(true);
    f.advance(60_000);
    await m.requestedReclaimDue(archive,'owner');
    const final=readReclaimRequest(f.queue.directory,f.w.id)?.progress;
    expect(final).toMatchObject({operationID:first.operationID,state:'released',archive:{integrated:true,commit:base}});
    const backup=final!.archive!.directory;
    const keep=`refs/happy/workspace-history/${first.operationID}/${unique}`;
    expect(git(f.repo,'rev-parse','--verify',keep)).toBe(unique);
    expect(readFileSync(join(backup,readdirSync(backup).find(x=>x.startsWith('HEAD-reflog-'))!))).toEqual(log);
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(git(f.repo,'worktree','list','--porcelain')).not.toContain(f.w.cwd);
    expect(git(f.repo,'rev-parse','main')).toBe(base);
});
it('keeps unique Git history independently readable even when shared files block retirement',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    const base=git(f.w.cwd,'rev-parse','HEAD');
    git(f.w.cwd,'commit','--allow-empty','-m','retain independent history');
    const unique=git(f.w.cwd,'rev-parse','HEAD');
    git(f.w.cwd,'reset','--hard',base);
    await f.complete();
    const original=readFileSync(join(git(f.w.cwd,'rev-parse','--absolute-git-dir'),'logs','HEAD'));
    linkSync(join(f.w.cwd,'base.txt'),join(f.root,'referenced-outside'));
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    const first=await m.requestReclaim(f.w.id,'owner');
    await m.requestedReclaimDue(archive,'owner');
    const progress=readReclaimRequest(f.queue.directory,f.w.id)?.progress;
    expect(progress).toMatchObject({state:'attention',reason:'WORKSPACE_ARCHIVE_UNSUPPORTED_FILE',operationID:first.operationID});
    const location=progress!.recoveryLocation!;
    expect(location).toBe(join(archive,first.operationID));
    expect(readFileSync(join(location,readdirSync(location).find(x=>x.startsWith('HEAD-reflog-'))!))).toEqual(original);
    expect(readFileSync(join(location,'GIT-HISTORY.txt'),'utf8')).toContain(first.operationID);
    expect(git(f.repo,'rev-parse',`refs/happy/workspace-history/${first.operationID}/${unique}`)).toBe(unique);
    expect(existsSync(f.w.cwd)).toBe(true);
    expect(git(f.repo,'worktree','list','--porcelain')).toContain(f.w.cwd);
});
it('checks larger workspace structures without reading data and rejects out-of-scope aliases',()=>{
    const root=mkdtempSync(join(tmpdir(),'happy-archive-structure-'));roots.push(root);
    const checkout=join(root,'checkout'),large=join(checkout,'archive-data');
    mkdirSync(checkout);
    writeFileSync(large,'fixture');
    truncateSync(large,2*1024**3+4096);
    expect(archiveTree(checkout,undefined,true)).toBeDefined();
    linkSync(large,join(root,'shared-alias'));
    expect(()=>archiveTree(checkout,undefined,true)).toThrow('WORKSPACE_ARCHIVE_UNSUPPORTED_FILE');
});
it('preserves hardlinks when every alias is inside the archived tree',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    linkSync(join(f.w.cwd,'base.txt'),join(f.w.cwd,'local-alias'));
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    await m.requestReclaim(f.w.id,'owner');
    await m.requestedReclaimDue(archive,'owner');
    const final=readReclaimRequest(f.queue.directory,f.w.id)?.progress;
    expect(final?.state).toBe('released');
    const a=statSync(join(final!.archive!.checkout,'base.txt')), b=statSync(join(final!.archive!.checkout,'local-alias'));
    expect(a.ino).toBe(b.ino);
    expect(a.nlink).toBe(2);
});
it('retains the checkout when a hardlink also exists outside the archive scope',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    const external=join(f.root,'external-alias');
    linkSync(join(f.w.cwd,'base.txt'),external);
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    await m.requestReclaim(f.w.id,'owner');
    await m.requestedReclaimDue(archive,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({state:'attention',reason:'WORKSPACE_ARCHIVE_UNSUPPORTED_FILE'});
    expect(statSync(join(f.w.cwd,'base.txt')).ino).toBe(statSync(external).ino);
    expect(git(f.repo,'worktree','list','--porcelain')).toContain(f.w.cwd);
});
it('a failed independent archive cannot release either directory',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),locked=join(f.root,'not-a-directory');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    writeFileSync(locked,'not a directory');
    writeFileSync(join(f.w.temporaryDirectory,'keep'),'original');
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote});
    await m.requestReclaim(f.w.id,'owner');
    await m.requestedReclaimDue(locked,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress.state).toBe('attention');
    expect(readFileSync(join(f.w.temporaryDirectory,'keep'),'utf8')).toBe('original');
    expect(existsSync(f.w.cwd)).toBe(true);
});
it('includes a concurrent new file on a fresh check before anything moves',async()=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    let indexRead=0;
    const duringArchive:typeof workspaceGit=async(cwd,args,fd,timeout,indexFile)=>{
        const data=await workspaceGit(cwd,args,fd,timeout,indexFile);
        if(args[0]==='write-tree'&&++indexRead===2)writeFileSync(join(f.w.cwd,'arrived-late'),'keep me');
        return data;
    };
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote},duringArchive), request=await m.requestReclaim(f.w.id,'owner');
    await m.requestedReclaimDue(archive,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({operationID:request.operationID,state:'waiting',reason:'WORKSPACE_ARCHIVE_SETTLING'});
    expect(readFileSync(join(f.w.cwd,'arrived-late'),'utf8')).toBe('keep me');
    f.advance(120_000);await m.requestedReclaimDue(archive,'owner');
    const final=readReclaimRequest(f.queue.directory,f.w.id)!.progress;
    expect(final).toMatchObject({operationID:request.operationID,state:'released'});
    expect(readFileSync(join(final.archive!.checkout,'arrived-late'),'utf8')).toBe('keep me');
},20_000);
it('performs no merge and keeps the unmerged commit in a repo whose policy permits an archive',async()=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();f.save();
    const sha=git(f.w.cwd,'rev-parse','HEAD'), base=f.w.baseCommit!;
    const m=f.manager({remote:'origin',reclaimRemoteURL:remote,allowArchive:true});
    await m.requestReclaim(f.w.id,'owner');await m.requestedReclaimDue(archive,'owner');
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({state:'released',archive:{commit:sha,integrated:false}});
    const result=m.result(f.w.id);
    expect(result.disposition).toMatchObject({kind:'archived',head:sha});
    expect(git(f.repo,'rev-parse',result.disposition!.retainedRef)).toBe(sha);
    expect(git(remote,'rev-parse','refs/heads/main')).toBe(base);
    expect(git(f.repo,'rev-parse','refs/heads/'+f.w.branch)).toBe(sha);
});
it('recovers a lost push reply under the original Owner operation without another Git write',async()=>{
    const f=await deliveryFixture();
    const calls:string[]=[];
    const interrupted:typeof workspaceGit=async(cwd,args,fd,timeout)=>{
        const result=await workspaceGit(cwd,args,fd,timeout);
        if(args.includes('merge'))calls.push('merge');
        if(args.includes('push')){calls.push('push');throw Error('reply lost after remote update');}
        return result;
    };
    const owner=f.manager(f.overrides,interrupted);
    expect(await owner.deliver(f.begin,'owner')).toMatchObject({phase:'merge-intent',testExitCode:0,blocker:'WORKSPACE_DELIVERY_UNCONFIRMED'});
    expect(f.remoteHead()).toBe(f.head);
    expect(git(f.repo,'rev-parse','main')).toBe(f.head);
    expect(existsSync(f.w.cwd)).toBe(true);
    await expect(owner.deliver(f.resume,'another-owner')).rejects.toThrow('WORKSPACE_DELIVERY_AUTHORIZATION_CHANGED');
    const result=await Promise.all([owner.deliver(f.resume,'owner'),owner.deliver(f.resume,'owner')]);
    expect(result.at(-1)).toMatchObject({phase:'released',head:f.head,mergedTarget:f.head,
        localMain:{checkoutHead:f.head,localCommit:f.head,remoteCommit:f.head}});
    expect(calls).toEqual(['merge','push']);
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(await owner.deliver(f.resume,'owner')).toMatchObject({phase:'released'});
    const record=new MetadataStore(f.archive).get<{evidence:unknown}>(`finalize:${f.w.id}:delivery`);
    expect(record?.evidence).toMatchObject({acceptance:{evidence:'isolated business acceptance'}});
});

it('keeps unsaved files and a failed exact candidate test from reaching the remote',async()=>{
    const f=await deliveryFixture(['/bin/false']);
    writeFileSync(join(f.w.cwd,'keep.txt'),'retain\n');
    const owner=f.manager(f.overrides);
    expect(await owner.deliver(f.begin,'owner')).toMatchObject({phase:'authorized',blocker:'WORKSPACE_UNSAVED_ARTIFACTS'});
    expect(readFileSync(join(f.w.cwd,'keep.txt'),'utf8')).toBe('retain\n');
    rmSync(join(f.w.cwd,'keep.txt'));
    expect(await owner.deliver(f.resume,'owner')).toMatchObject({phase:'tested',testExitCode:1,blocker:'WORKSPACE_DELIVERY_TEST_FAILED'});
    expect(f.remoteHead()).toBe(f.w.baseCommit);
    expect(()=>git(f.remote,'rev-parse','--verify',f.w.branch!)).toThrow();
});

it('retains local integration on an advertised remote race and stops the same operation on divergence',async()=>{
    const f=await deliveryFixture();
    const other=join(f.root,'other');
    git(f.root,'clone','--branch','main',f.remote,other);git(other,'config','user.name','other');git(other,'config','user.email','other@invalid');
    writeFileSync(join(other,'unrelated.txt'),'concurrent\n');git(other,'add','unrelated.txt');git(other,'commit','-qm','unrelated');
    let pushes=0;
    const advance:typeof workspaceGit=async(cwd,args,fd,timeout)=>{
        if(args.includes('push')) {
            expect(cwd).toBe(f.repo);
            expect(git(f.repo,'rev-parse','HEAD')).toBe(f.head);
            pushes++;
            git(other,'push','origin','main');
        }
        return workspaceGit(cwd,args,fd,timeout);
    };
    const owner=f.manager(f.overrides,advance);
    expect(await owner.deliver(f.begin,'owner')).toMatchObject({phase:'merge-intent',head:f.head,blocker:'WORKSPACE_DELIVERY_TARGET_ADVANCED',
        localMain:{localCommit:f.head,checkoutHead:f.head,relation:'diverged',reasons:['local_integration_pending_push']}});
    expect(f.remoteHead()).toBe(git(other,'rev-parse','HEAD'));
    expect(git(f.remote,'for-each-ref','--format=%(refname)')).toBe('refs/heads/main');
    expect(existsSync(f.w.cwd)).toBe(true);
    expect(await owner.deliver(f.resume,'owner')).toMatchObject({phase:'merge-intent',blocker:'WORKSPACE_DELIVERY_TARGET_ADVANCED'});
    expect(pushes).toBe(1);
    expect(git(f.repo,'rev-parse','HEAD')).toBe(f.head);
});

it.each(['squash','cherry-pick'])('reports exact %s content in the configured remote and unknown during an outage',async method=>{
    const f=await deliveryFixture();
    writeFileSync(join(f.w.cwd,'second.txt'),'second\n');
    git(f.w.cwd,'add','second.txt');git(f.w.cwd,'commit','-qm','second feature');
    if(method==='squash') {
        git(f.repo,'merge','--squash',f.w.branch!);
        git(f.repo,'commit','-qm','combined feature');
    } else {
        writeFileSync(join(f.repo,'unrelated.txt'),'independent remote improvement\n');
        git(f.repo,'add','unrelated.txt');git(f.repo,'commit','-qm','unrelated');
        git(f.repo,'cherry-pick',f.head,git(f.w.cwd,'rev-parse','HEAD'));
    }
    git(f.repo,'push','origin','main');
    expect(git(f.repo,'rev-parse','main')).not.toBe(git(f.w.cwd,'rev-parse','HEAD'));
    let view=await f.manager(f.overrides).deliveryInventory(5);
    expect(view.items[0].delivery).toMatchObject({state:'merged',proof:'exact-content',remoteHead:f.remoteHead()});
    renameSync(f.remote,f.remote+'-offline');
    view=await f.manager(f.overrides).deliveryInventory(5);
    expect(view.items[0].delivery).toMatchObject({state:'unknown',registration:'registered',directory:'present'});
    expect(existsSync(f.w.cwd)).toBe(true);
});

it('recovers an ordinary worktree without a registration and archives it after its last send finishes', async () => {
    const f = await fixture();
    const remote = join(f.root, 'remote.git'), archive = join(f.root, 'owner-archive');
    git(f.repo, 'init', '--bare', remote);
    git(f.repo, 'remote', 'add', 'origin', remote);
    git(f.repo, 'push', 'origin', 'main');
    await f.complete();
    reclaimRecords(f.queue.directory)!.delete(f.w.id);
    const later = f.queue.enqueue({requestID:'follow-up', grantID:'grant', workerID:'worker', sessionID:'session',
        workspaceID:f.w.id, authorization:'', text:'follow-up', resources:workspaceResources(f.w, 'session')});
    const manager = f.manager({remote:'origin', reclaimRemoteURL:remote});
    await manager.reconcileAutomaticReclaims(archive, 'owner', true);
    expect(existsSync(f.w.cwd)).toBe(true);
    expect(readReclaimRequest(f.queue.directory, f.w.id)).toBeUndefined();
    f.queue.update(later.id, task => { task.state = 'failed'; task.finishedAt = Date.now(); });
    writeFileSync(join(f.w.temporaryDirectory, 'evidence'), 'preserve');
    f.advance(300_000);
    await manager.reconcileAutomaticReclaims(archive, 'owner', true);
    const receipt = readReclaimRequest(f.queue.directory, f.w.id)!.progress;
    expect(receipt.state).toBe('released');
    expect(readFileSync(join(receipt.archive!.temporary!, 'evidence'), 'utf8')).toBe('preserve');
    expect(manager.result(f.w.id).operation).toMatchObject({id:receipt.operationID, state:'removed'});
    expect(f.queue.receipt(f.task).execution).toMatchObject({workspaceState:'retired', reclaimState:'released'});
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(git(f.repo, 'worktree', 'list', '--porcelain')).not.toContain(f.w.cwd);
});

it('holds a locally committed candidate even with archive permission, then resumes after a verified merge', async () => {
    const f=await fixture(true), remote=join(f.root,'remote.git'), archive=join(f.root,'owner-archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();f.save();
    const head=git(f.w.cwd,'rev-parse','HEAD');
    const policy={remote:'origin',reclaimRemoteURL:remote,allowArchive:true};
    // Consume the initial queue wake, which uses the wall clock.
    f.advance(Date.now());
    await f.manager(policy).reconcileAutomaticReclaims(archive,'owner');
    const status=()=>readReclaimRequest(f.queue.directory,f.w.id,true)!.progress;
    expect(status()).toMatchObject({state:'waiting',reason:'WORKSPACE_NOT_IN_MAIN'});
    expect(git(f.repo,'rev-parse',`refs/happy/workspaces/${f.w.id}/${head}`)).toBe(head);
    const op=status().operationID;
    const pending=()=>readReclaimRequest(f.queue.directory,f.w.id,true)!;
    for (const seconds of [30,60,120,240,480,960,1800,1800,1800]) {
        const before=pending();
        expect(before.nextAt-before.progress.updatedAt).toBe(seconds*1000);
        expect(reclaimRecord(f.queue.directory,f.w)?.nextAt).toBe(before.nextAt);
        f.advance(seconds*1000-1);
        await f.manager(policy).reconcileAutomaticReclaims(archive,'owner');
        expect(pending()).toEqual(before);
        f.advance(1);
        await f.manager(policy).reconcileAutomaticReclaims(archive,'owner');
        expect(status()).toMatchObject({operationID:op,state:'waiting',reason:'WORKSPACE_NOT_IN_MAIN'});
        expect(existsSync(f.w.cwd)).toBe(true);
    }
    expect(pending().attempts).toBe(8);
    const writer=f.queue.enqueue({requestID:'writer',grantID:'grant',workerID:'worker',sessionID:'session',workspaceID:f.w.id,
        authorization:'',text:'writer',resources:workspaceResources(f.w,'session')});
    git(f.repo,'push','origin',head+':refs/heads/main');
    const now=vi.spyOn(Date,'now').mockReturnValue(status().updatedAt+1);
    try { wakeWorkspaceReclaim(f.queue.directory,f.w.id); } finally { now.mockRestore(); }
    f.advance(1);
    const restarted=f.manager(policy);
    await restarted.reconcileAutomaticReclaims(archive,'owner');
    expect(status()).toMatchObject({operationID:op,state:'waiting',reason:'queued_running_or_recovery_reference'});
    expect(pending().attempts).toBe(0);
    expect(existsSync(f.w.cwd)).toBe(true);
    f.queue.cancel('grant','session','cancel-writer',writer.requestID);
    f.advance(300_000);
    await Promise.all([restarted.reconcileAutomaticReclaims(archive,'owner'),f.manager(policy).reconcileAutomaticReclaims(archive,'owner')]);
    expect(status()).toMatchObject({operationID:op,state:'released'});
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(restarted.result(f.w.id,undefined,true).operations?.filter(x=>x.state==='removed')).toHaveLength(1);
});

it('reclaims an unused checkout only after the Worker and daemon agree that creation failed without a session', async () => {
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'owner-archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    f.queue.transaction(s=>{s.tasks=[];delete s.workspaces[0].sessionID;});
    const worker=join(f.root,'automation-worker','a'.repeat(64)), daemon=join(f.root,'automation-receipts','machine');
    mkdirSync(worker,{recursive:true,mode:0o700});mkdirSync(daemon,{recursive:true,mode:0o700});
    const attempt={id:'create-attempt',digest:'b'.repeat(64),previous:null};
    writeFileSync(join(worker,hash('create')+'.json'),JSON.stringify({requestID:'create',machineID:'machine',directory:f.w.cwd,
        method:'tasks.create',state:'failed',createAttempt:attempt}),{mode:0o600});
    const policy={...f.policy,remote:'origin',reclaimRemoteURL:remote};
    const probe=vi.fn(async()=>({confirmed:true,blockers:[],fingerprint:'clear'}));
    const manager=()=>new WorkspaceLifecycle(f.queue,policy,probe,()=>Date.now(),workspaceGit,undefined,undefined,probe,failedWorkspaceCreate(f.root,'machine'));
    await manager().reconcileAutomaticReclaims(archive,'owner',true);
    expect(existsSync(f.w.cwd)).toBe(true);
    expect(readReclaimRequest(f.queue.directory,f.w.id)).toBeUndefined();
    writeFileSync(join(daemon,hash('daemon-create')+'.json'),JSON.stringify({operation:'create',state:'failed',
        errorCode:'SPAWN_NOT_STARTED',createAttempt:attempt}),{mode:0o600});
    const restarted=manager();
    await restarted.reconcileAutomaticReclaims(archive,'owner',true);
    expect(readReclaimRequest(f.queue.directory,f.w.id,true)?.progress.state).toBe('released');
    expect(restarted.result(f.w.id).disposition).toMatchObject({kind:'no-change',sourceTaskID:f.w.id,sourceRequestID:'create'});
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({id:f.w.id}),[],undefined,true);
});

it.each(['clean','dirty after request','unmerged'] as const)('runs an explicit safe reclaim using the automatic guard: %s',async mode=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),archive=join(f.root,'owner-archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    if(mode==='unmerged') f.save();
    const manager=f.manager({remote:'origin',reclaimRemoteURL:remote,allowArchive:true});
    const first=await manager.requestReclaim(f.w.id,'owner',true);
    expect(first.state).toBe('waiting');
    expect(await manager.requestReclaim(f.w.id,'owner',true)).toEqual(first);
    expect(readReclaimRequest(f.queue.directory,f.w.id,false)).toBeUndefined();
    if(mode==='dirty after request')writeFileSync(join(f.w.cwd,'keep.txt'),'new edit');
    await manager.reconcileAutomaticReclaims(archive,'owner',true);
    const receipt=(await manager.detail(f.w.id,false,true)).item.reclaimRequest;
    expect(receipt?.operationID).toBe(first.operationID);
    if(mode==='clean') {
        expect(receipt?.state).toBe('released');
        expect(existsSync(f.w.cwd)).toBe(false);
        expect(await manager.requestReclaim(f.w.id,'owner',true)).toEqual(receipt);
    } else {
        expect(receipt?.reason).toBe(mode==='unmerged'?'WORKSPACE_NOT_IN_MAIN':'WORKSPACE_UNSAVED_ARTIFACTS');
        expect(existsSync(f.w.cwd)).toBe(true);
        if(mode==='dirty after request')expect(readFileSync(join(f.w.cwd,'keep.txt'),'utf8')).toBe('new edit');
    }
});

it('retries an original legacy automatic archive from the Owner without creating a manual request',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),archive=join(f.root,'owner-archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    const manager=f.manager({remote:'origin',reclaimRemoteURL:remote});
    const shared=join(f.root,'dependency'),artifact=join(f.w.cwd,'private-note');
    writeFileSync(shared,'shared cache');linkSync(shared,artifact);
    const original=await manager.requestReclaim(f.w.id,'owner',true);
    await manager.requestedReclaimDue(archive,'owner',true);
    expect(readReclaimRequest(f.queue.directory,f.w.id,true)?.progress).toMatchObject({
        operationID:original.operationID,state:'attention',reason:'WORKSPACE_ARCHIVE_UNSUPPORTED_FILE'});
    renameSync(artifact,join(f.root,'retained-dependency'));
    expect(await manager.requestReclaim(f.w.id,'owner')).toMatchObject({operationID:original.operationID});
    expect(readReclaimRequest(f.queue.directory,f.w.id,false)).toBeUndefined();
    await manager.requestedReclaimDue(archive,'owner',true);
    const released=readReclaimRequest(f.queue.directory,f.w.id,true)!.progress;
    expect(released).toMatchObject({operationID:original.operationID,state:'released'});
    expect(await manager.requestReclaim(f.w.id,'owner')).toEqual(released);
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(readFileSync(shared,'utf8')).toBe('shared cache');
});

it('finishes the existing legacy archive with Owner patch proof for the current pinned target',async()=>{
    const f=await fixture(),remote=join(f.root,'remote.git'),archive=join(f.root,'owner-archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);
    await f.complete();f.save();
    const head=git(f.w.cwd,'rev-parse','HEAD');
    git(f.repo,'commit','--allow-empty','-qm','independent main commit');
    git(f.repo,'cherry-pick',head);
    writeFileSync(join(f.repo,'feature.txt'),'feature with a follow-up\n');
    git(f.repo,'commit','-qam','follow-up');git(f.repo,'push','origin','main');
    const manager=f.manager({remote:'origin',reclaimRemoteURL:remote});
    const owner=f.manager({remote:'origin'});
    const original=await manager.requestReclaim(f.w.id,'owner',true);
    await manager.requestedReclaimDue(archive,'owner',true);
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({reason:'WORKSPACE_NOT_IN_MAIN'});
    await f.resolve(owner);
    expect(manager.result(f.w.id).disposition?.proof).toBe('patch-equivalent');
    git(f.repo,'commit','--allow-empty','-qm','target advanced');git(f.repo,'push','origin','main');
    f.advance(120_000);
    await manager.requestedReclaimDue(archive,'owner',true);
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({operationID:original.operationID,state:'waiting'});
    expect(existsSync(f.w.cwd)).toBe(true);
    await owner.resolve(f.w.id,{operationID:'resolve-current',expectedRevision:1,head,kind:'integrated',source:'fixture:review'});
    f.advance(120_000);
    await manager.requestedReclaimDue(archive,'owner',true);
    expect(readReclaimRequest(f.queue.directory,f.w.id)?.progress).toMatchObject({
        operationID:original.operationID,state:'released',archive:{integrated:true,commit:head}});
    expect(manager.result(f.w.id).operation).toMatchObject({id:original.operationID,state:'removed'});
});

async function permanentFixture(accepted = false) {
    const f = await fixture(accepted, true);
    const remote = join(f.root, 'remote.git');
    git(f.repo, 'init', '--bare', remote);
    git(f.repo, 'remote', 'add', 'origin', remote);
    git(f.repo, 'push', 'origin', 'main');
    const manager = (effect = workspaceGit) => f.manager({ remote: 'origin', reclaimRemoteURL: remote, allowArchive: true }, effect);
    const archive = join(f.root, 'legacy-archives');
    return { ...f, remote, manager, archive };
}

it('automatically removes an integrated checkout and task artefacts without copying a shared hardlink or creating a ref', async () => {
    const f = await permanentFixture(), owner = f.manager();
    await f.complete();
    f.save();
    f.integrate();
    git(f.repo, 'push', 'origin', 'main');
    const ignored = join(f.w.cwd, 'private-note'), dependency = join(f.repo, 'shared-dependency');
    const temporary = join(f.w.temporaryDirectory, 'experiment.bin');
    mkdirSync(ignored);
    writeFileSync(dependency, Buffer.alloc(1024 * 1024, 5));
    linkSync(dependency, join(ignored, 'linked-dependency'));
    writeFileSync(join(ignored, 'generated.bin'), Buffer.alloc(8 * 1024 * 1024, 1));
    writeFileSync(temporary, Buffer.alloc(4 * 1024 * 1024, 2));
    const allocated = [temporary, join(ignored, 'generated.bin')].reduce((total,path)=>total+512*statSync(path).blocks,0);
    expect(allocated).toBeGreaterThanOrEqual(12 * 1024 * 1024);
    const shared = statSync(dependency);
    const admin = git(f.w.cwd, 'rev-parse', '--absolute-git-dir');
    await owner.reconcileAutomaticReclaims(f.archive, 'owner', true);
    const receipt = (await f.manager().detail(f.w.id, true, true)).item.reclaimRequest!;
    expect(receipt).toMatchObject({ state: 'released', permanent: true, source: { repository: f.remote, commit: git(f.repo, 'rev-parse', 'main') } });
    expect(receipt.archive).toBeUndefined();
    expect(await f.manager().requestReclaim(f.w.id, 'owner')).toEqual(receipt);
    for (const path of [f.w.cwd, f.w.temporaryDirectory, admin, f.archive]) expect(existsSync(path)).toBe(false);
    expect(git(f.repo, 'worktree', 'list', '--porcelain')).not.toContain(f.w.cwd);
    expect(git(f.repo, 'for-each-ref', 'refs/happy/', 'refs/heads/'+f.w.branch)).toBe('');
    expect(statSync(dependency)).toMatchObject({ ino: shared.ino, blocks: shared.blocks, nlink: 1 });
    expect(readFileSync(dependency)).toEqual(Buffer.alloc(1024 * 1024, 5));
    expect(f.manager().result(f.w.id).rebuild).toBeUndefined();
    expect(f.queue.receipt(f.task).execution).toMatchObject({ reclaimState:'released', reclaimOperationID:receipt.operationID });
    const wire = projectResponse({ version: 1, ok: true, data: f.queue.receipt(f.task) });
    const { execution } = wire.data as { execution: Record<string, unknown> };
    expect(execution).toMatchObject({ reclaimState: 'released', reclaimOperationID: receipt.operationID });
    expect(execution.retainedRef).toBeUndefined();
    expect(execution.workspaceState).toBeUndefined();
    const originalLaunch = { requestID:'create', grantID:'grant', projectID:'project', root:f.repo, execution:{mode:'worktree'} };
    await expect(prepareWorkspace(f.queue, originalLaunch)).rejects.toThrow('WORKSPACE_RETIRED');
    expect(() => f.queue.enqueue({ requestID:'follow-up', grantID:'grant', workerID:'worker', sessionID:'session',
        workspaceID:f.w.id, authorization:'', text:'fixture', resources:workspaceResources(f.w,'session') })).toThrow('WORKSPACE_RETIRED');
    expect(existsSync(f.w.cwd)).toBe(false);
});

it.each(['completed', 'failed', 'cancelled'] as const)('reuses the original explicit receipt for a %s unchanged experiment after a lost Git reply', async state => {
    const f = await permanentFixture();
    await f.complete();
    f.queue.update(f.task.id, t => { t.state = state; });
    writeFileSync(join(f.w.temporaryDirectory, 'run.log'), 'synthetic experiment');
    const removed = f.manager(async (cwd, args, fd, timeout) => {
        const result = await workspaceGit(cwd,args,fd,timeout);
        if(args[0] === 'worktree' && args[1] === 'remove') throw new Error('lost reply');
        return result;
    });
    const request = await removed.requestReclaim(f.w.id, 'owner', true);
    expect(await removed.requestReclaim(f.w.id, 'owner')).toEqual(request);
    await removed.requestedReclaimDue(f.archive, 'owner', true);
    expect(readReclaimRequest(f.queue.directory, f.w.id)?.progress.state).toBe('attention');
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(f.queue.receipt(f.task).execution?.workspaceState).toBe('retiring');
    f.advance(60_000);
    await f.manager().requestedReclaimDue(f.archive, 'owner', true);
    expect(await f.manager().requestReclaim(f.w.id, 'owner')).toMatchObject({operationID:request.operationID,state:'released'});
    expect(existsSync(f.w.temporaryDirectory)).toBe(false);
    expect(existsSync(f.archive)).toBe(false);
});

it.each(['active', 'dirty', 'unmerged', 'out-of-scope', 'concurrent-source'] as const)('protects a %s checkout in the permanent lane', async blocker => {
    const f = await permanentFixture();
    if (blocker !== 'active') await f.complete();
    if (blocker === 'dirty') writeFileSync(join(f.w.cwd, 'untracked-source.ts'), 'export {};');
    if (blocker === 'unmerged') f.save();
    if (blocker === 'out-of-scope') {
        rmSync(f.w.temporaryDirectory, { recursive:true });
        symlinkSync(f.repo, f.w.temporaryDirectory);
        await expect(f.manager().requestReclaim(f.w.id,'owner')).rejects.toThrow('UNSAFE_PRIVATE_DIRECTORY');
        expect(existsSync(join(f.repo,'base.txt'))).toBe(true);
        return;
    }
    const owner = f.manager(async (cwd, args, fd, timeout) => {
        if(blocker === 'concurrent-source' && args[0]==='worktree' && args[1]==='remove')
            writeFileSync(join(f.w.cwd, 'late-source.ts'), 'export {};');
        return workspaceGit(cwd,args,fd,timeout);
    });
    const request = await owner.requestReclaim(f.w.id,'owner');
    await owner.requestedReclaimDue(f.archive,'owner');
    expect(readReclaimRequest(f.queue.directory, f.w.id)?.progress).toMatchObject({
        operationID:request.operationID,
        reason:{active:'queued_running_or_recovery_reference',dirty:'WORKSPACE_UNSAVED_ARTIFACTS',
            unmerged:'WORKSPACE_NOT_IN_MAIN','concurrent-source':'WORKTREE_REMOVE_REFUSED'}[blocker],
    });
    expect(existsSync(f.w.cwd)).toBe(true);
    expect(git(f.repo,'for-each-ref','refs/happy/')).toBe('');
    expect(existsSync(f.archive)).toBe(false);
});

it('honors explicit business acceptance for a newly managed checkout without an archive policy', async () => {
    const f = await permanentFixture(true), owner = f.manager();
    await f.complete();
    f.save();
    f.integrate();
    git(f.repo,'push','origin','main');
    const head=git(f.repo,'rev-parse','main');
    writeFileSync(join(f.w.temporaryDirectory,'experiment.txt'),'result');
    await owner.reconcileAutomaticReclaims(f.archive,'owner',true);
    expect(existsSync(f.w.cwd)).toBe(true);
    const removed=await owner.finalizeIntegrated(f.w.id,'accept',head,'Synthetic result verified','owner');
    expect(removed.state).toBe('removed');
    expect(await f.manager().finalizeIntegrated(f.w.id,'accept',head,'Synthetic result verified','owner')).toEqual(removed);
    expect((await owner.detail(f.w.id,false,true)).item.reclaimRequest).toMatchObject({operationID:'accept',state:'released',permanent:true});
    expect(git(f.repo,'for-each-ref','refs/happy/')).toBe('');
});

it('Owner closeout uses the terminal clock and the delivery digest, with a fresh occupancy check',async()=>{
    for(const state of ['failed','completed'] as const) {
        const f=await fixture(), archive=join(f.root,'archive');
        const m=f.manager({allowDiscard:true}),run=()=>m.reapDerived(archive,'owner',new Set(['grant']));
        const dir=join(f.w.temporaryDirectory,'metro-cache','af');
        mkdirSync(dir,{recursive:true});
        const file=join(dir,'a'.repeat(70));
        writeFileSync(file,Buffer.alloc(65536));
        const note=join(f.w.temporaryDirectory,'note');
        writeFileSync(note,'user');
        expect((await run()).removed).toBe(0);
        f.queue.update(f.task.id,t=>{t.state=state;t.finishedAt=1000;});
        if(state==='failed') f.advance(86400000-1);
        expect((await run()).removed).toBe(0);
        if(state==='completed') f.queue.update(f.task.id,t=>{t.reportDigest='d'.repeat(64);});
        else f.advance(1);
        f.activity({confirmed:true,blockers:['live_session_or_process'],fingerprint:'busy'});
        expect((await run()).removed).toBe(0);
        f.activity({confirmed:true,blockers:[],fingerprint:'clear'});
        expect((await run()).releasedBytes).toBeGreaterThanOrEqual(65536);
        expect((await run()).removed).toBe(0);
        expect(existsSync(file)).toBe(false);
        expect(readFileSync(note,'utf8')).toBe('user');
    }
});
it('only an originally authorized and expired clean archive releases blocks',async()=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    f.queue.update(f.task.id,t=>{t.reportDigest='d'.repeat(64);t.finishedAt=1000;});
    const m=f.manager({allowArchive:true,allowDiscard:true,archiveRetentionDays:1,remote:'origin',reclaimRemoteURL:remote});
    const receipt=await m.requestReclaim(f.w.id,'owner');
    await m.requestedReclaimDue(archive,'owner');
    const dir=join(archive,receipt.operationID);
    const run=()=>m.reapDerived(archive,'owner',new Set(['grant']));
    f.advance(86400000-1);
    expect((await run()).releasedBytes).toBe(0);
    expect(existsSync(join(dir,'checkout'))).toBe(true);
    f.advance(1);
    const result=await run();
    expect(result.releasedBytes,JSON.stringify(result)).toBeGreaterThan(0);
    expect(existsSync(join(dir,'RECOVERY.txt'))).toBe(true);
    expect(existsSync(join(dir,'checkout'))).toBe(false);
    expect((await run()).releasedBytes).toBe(0);
});

it('reviews a named legacy checkout once and starts the full recovery period at approval',async()=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    await f.complete();
    const policy={allowArchive:true,allowDiscard:true,remote:'origin',reclaimRemoteURL:remote};
    const first=f.manager(policy);
    const {operationID:op}=await first.requestReclaim(f.w.id,'owner');
    await first.requestedReclaimDue(archive,'owner');
    const dir=join(archive,op), store=new MetadataStore(dir,128*1024,false);
    const prepared=store.get<{work:string}>('prepared')!;
    const {readReclaimRequest}=await import('./workspaceReclaimRequests');
    const prior=readReclaimRequest(f.queue.directory,f.w.id)!;
    const current=f.manager({...policy,archiveRetentionDays:1}),grants=new Set(['grant']);
    const review={batch:'d'.repeat(64),operations:{[op]:{id:f.w.id,policy:prior.policy,work:prepared.work}}};
    f.advance(86400000*20);
    expect((await current.reapDerived(archive,'owner',grants)).scheduled).toHaveLength(0);
    expect((await current.reapDerived(archive,'other',grants,review)).scheduled).toHaveLength(0);
    const result=await current.reapDerived(archive,'owner',grants,review);
    expect(result.scheduled,JSON.stringify(result)).toHaveLength(1);
    f.advance(86399999);
    expect((await current.reapDerived(archive,'owner',grants,review)).scheduled).toEqual(result.scheduled);
    expect(existsSync(join(dir,'checkout'))).toBe(true);
    f.advance(1);
    expect((await current.reapDerived(archive,'owner',grants)).releasedBytes).toBeGreaterThan(0);
    expect(existsSync(join(dir,'checkout'))).toBe(false);
    expect(store.get('prepared')).toEqual(prepared);
});

it('distinguishes finished ancestor inspection and settled cancellation from live leases',async()=>{
    const f=await fixture(), m=f.manager({allowDiscard:true});
    const run=()=>m.reapDerived(join(f.root,'archive'),'owner',new Set(['grant']));
    const peer=await prepareWorkspace(f.queue,{requestID:'inspection',grantID:'grant',projectID:'project',root:f.root,execution:{mode:'legacy'}});
    const t=f.queue.enqueue({requestID:'inspect',grantID:'grant',workerID:'worker',sessionID:'other',workspaceID:peer.id,
        authorization:'',text:'fixture',resources:workspaceResources(peer,'other')});
    const dir=join(f.w.temporaryDirectory,'metro-cache','af');
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'a'.repeat(70)),Buffer.alloc(4096));
    f.queue.update(f.task.id,v=>{v.state='cancelled';v.finishedAt=1000;});
    f.advance(86400000);
    expect((await run()).removed).toBe(0);
    f.queue.update(t.id,v=>{v.state='completed';v.finishedAt=1000;});
    f.queue.transaction(s=>s.cancellations.push({requestID:'c',grantID:'grant',sessionID:'session',
        fingerprint:'a'.repeat(64),taskIDs:[t.id]}));
    expect((await run()).removed).toBe(0);
    f.queue.transaction(s=>{s.cancellations[0].taskIDs=[f.task.id];});
    const final=await run();
    expect(final.removed,JSON.stringify(final)).toBe(1);
});

it('reapDerived cleans temporary testloop-web-tasks-* and metro-file-map-* on terminal workspaces while protecting active/occupied runs and unknown files',async()=>{
    const f=await fixture(), archive=join(f.root,'archive');
    const m=f.manager({allowDiscard:true}), run=()=>m.reapDerived(archive,'owner',new Set(['grant']));
    const twt=join(f.w.temporaryDirectory,'testloop-web-tasks-Ab12Cd');
    mkdirSync(join(twt,'pglite'),{recursive:true});
    mkdirSync(join(twt,'codex/sub/.tmp/plugins/.git'),{recursive:true});
    writeFileSync(join(twt,'pglite/data.bin'),Buffer.alloc(65536));
    writeFileSync(join(twt,'models.json'),'{}');
    writeFileSync(join(twt,'codex/sub/.tmp/plugins/.git/HEAD'),'ref: refs/heads/main\n');
    writeFileSync(join(twt,'keep-extra.txt'),'keep-in-fixture');
    const mapFile=join(f.w.temporaryDirectory,'metro-file-map-'+'a'.repeat(32)+'-'+'b'.repeat(32));
    writeFileSync(mapFile,Buffer.alloc(16384));
    const userNote=join(f.w.temporaryDirectory,'user.txt');
    writeFileSync(userNote,'precious');

    // Active task -> nothing removed.
    expect((await run()).removed).toBe(0);
    f.queue.update(f.task.id,t=>{t.state='completed';t.finishedAt=1000;t.reportDigest='d'.repeat(64);});
    // Occupied -> nothing removed.
    f.activity({confirmed:true,blockers:['open_file_reference'],fingerprint:'busy'});
    expect((await run()).removed).toBe(0);
    f.activity({confirmed:true,blockers:[],fingerprint:'clear'});
    const first=await run();
    expect(first.releasedBytes,JSON.stringify(first)).toBeGreaterThanOrEqual(81920);
    expect(existsSync(join(twt,'pglite'))).toBe(false);
    expect(existsSync(join(twt,'codex'))).toBe(false);
    expect(existsSync(mapFile)).toBe(false);
    expect(readFileSync(join(twt,'keep-extra.txt'),'utf8')).toBe('keep-in-fixture');
    expect(readFileSync(userNote,'utf8')).toBe('precious');
    // Idempotent second run.
    expect((await run()).removed).toBe(0);
});

it('reapDerived trims rebuildable node_modules and testloop-web-tasks-* inside unapproved archives without deleting source, RECOVERY.txt, Git refs or external symlink targets',async()=>{
    const f=await fixture(), remote=join(f.root,'remote.git'), archive=join(f.root,'archive');
    git(f.repo,'init','--bare',remote);git(f.repo,'remote','add','origin',remote);git(f.repo,'push','origin','main');
    const externalDir=join(f.root,'external-node-modules');
    mkdirSync(externalDir,{recursive:true});
    writeFileSync(join(externalDir,'keep.js'),'external-target');
    // Place lockfile, package.json, real node_modules, uncommitted source, and fixture temp in worktree before archiving.
    writeFileSync(join(f.w.cwd,'package.json'),'{"name":"demo"}\n');
    writeFileSync(join(f.w.cwd,'pnpm-lock.yaml'),'lockfileVersion: 9.0\n');
    mkdirSync(join(f.w.cwd,'node_modules/pkg'),{recursive:true});
    writeFileSync(join(f.w.cwd,'node_modules/pkg/index.js'),Buffer.alloc(65536));
    writeFileSync(join(f.w.cwd,'uncommitted-note.txt'),'keep-dirty');
    const twt=join(f.w.temporaryDirectory,'testloop-web-tasks-Zz99Aa');
    mkdirSync(join(twt,'pglite'),{recursive:true});
    writeFileSync(join(twt,'pglite/data.bin'),Buffer.alloc(65536));
    writeFileSync(join(twt,'models.json'),'{}');

    await f.complete();
    f.queue.update(f.task.id,t=>{t.reportDigest='d'.repeat(64);t.finishedAt=1000;});
    const m=f.manager({allowArchive:true,allowDiscard:true,remote:'origin',reclaimRemoteURL:remote});
    const {operationID:op}=await m.requestReclaim(f.w.id,'owner');
    await m.requestedReclaimDue(archive,'owner');
    const dir=join(archive,op);
    expect(existsSync(join(dir,'RECOVERY.txt'))).toBe(true);
    expect(existsSync(join(dir,'checkout/node_modules/pkg/index.js'))).toBe(true);
    expect(existsSync(join(dir,'temporary/testloop-web-tasks-Zz99Aa/pglite/data.bin'))).toBe(true);

    // Occupied archive must not be trimmed.
    f.activity({confirmed:true,blockers:['open_file_reference'],fingerprint:'busy'});
    expect((await m.reapDerived(archive,'owner',new Set(['grant']))).removed).toBe(0);
    f.activity({confirmed:true,blockers:[],fingerprint:'clear'});

    const res=await m.reapDerived(archive,'owner',new Set(['grant']));
    expect(res.releasedBytes,JSON.stringify(res)).toBeGreaterThanOrEqual(131072);
    expect(existsSync(join(dir,'checkout/node_modules'))).toBe(false);
    expect(existsSync(join(dir,'temporary/testloop-web-tasks-Zz99Aa'))).toBe(false);
    // Archive itself, RECOVERY.txt, MetadataStore, source, uncommitted files and Git refs remain intact!
    expect(existsSync(join(dir,'RECOVERY.txt'))).toBe(true);
    expect(readFileSync(join(dir,'checkout/uncommitted-note.txt'),'utf8')).toBe('keep-dirty');
    expect(existsSync(join(dir,'checkout/package.json'))).toBe(true);
    const store=new MetadataStore(dir,128*1024,false);
    expect(store.get('expired')).toBeNull();
    expect(store.get('prepared')).toBeTruthy();
    expect(git(f.repo,'for-each-ref','refs/happy/')).not.toBe('');
    // External target untouched even if a symlink node_modules were added.
    const {symlinkSync}=await import('node:fs');
    symlinkSync(externalDir,join(dir,'checkout/node_modules'));
    expect((await m.reapDerived(archive,'owner',new Set(['grant']))).removed).toBe(0);
    expect(readFileSync(join(externalDir,'keep.js'),'utf8')).toBe('external-target');
});

it('discard moves a paused reclaim record out of workspace-reclamation into released receipts', async () => {
    const f = await fixture();
    await f.complete();
    const pending = reclaimRecord(f.queue.directory, f.w)!;
    reclaimRecords(f.queue.directory)!.set(f.w.id, {
        ...pending,
        status: { state: 'attention', reason: 'WORKSPACE_ARCHIVE_UNAVAILABLE' },
        attempt: 8,
        nextAt: Number.MAX_SAFE_INTEGER,
    });
    const m = f.manager({ allowDiscard: true });
    const plan = await m.discardPlan(f.w.id);
    expect(plan.eligible).toBe(true);
    const op = await m.discard(plan, 'discard-clears-reclaim');
    expect(op.state).toBe('removed');
    expect(reclaimRecords(f.queue.directory)?.get(f.w.id)).toBeNull();
    expect(reclaimRecord(f.queue.directory, f.w)?.status).toMatchObject({
        state: 'released',
        reason: 'discarded',
        operationID: 'discard-clears-reclaim',
    });
});
