import {afterEach,expect,it,vi} from 'vitest';
import {existsSync,mkdirSync,mkdtempSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {hash} from '../journal';
import {fixtureGit as git} from './fixtures/workspaceOwnerFixture';
import {TaskQueue} from './taskQueue';
import {prepareWorkspace,workspaceResources} from './taskWorkspaces';
import {WorkspaceLifecycle,type WorkspacePolicy} from './workspaceLifecycle';
import {recoverWorkspaceIdentity} from './workspaceIdentity';
import {ApiError} from './schema';
import type {WorkspaceAdmission} from '@slopus/happy-wire';

const roots:string[]=[];
afterEach(()=>{vi.restoreAllMocks();for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true});});
function setup(){
    const root=mkdtempSync('/tmp/dot-closeout-recovery-');roots.push(root);
    const repo=join(root,'source');mkdirSync(repo);git(repo,'init','-qb','main');
    git(repo,'-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','--allow-empty','-qm','base');
    const scope={projectID:'project',grantID:'grant',machineID:'machine',createRequestID:'original'};
    const input={requestID:scope.createRequestID,grantID:scope.grantID,projectID:scope.projectID,root:repo,execution:{mode:'worktree',closeout:'reclaim'}};
    const workspaceID=hash(scope.grantID+'\n'+scope.createRequestID);
    const admission:WorkspaceAdmission={...scope,workspaceID,root:repo,ownerID:'owner',policy:hash('fixture-policy'),choice:'reclaim'};
    const directory=join(root,'queue'),open=()=>new TaskQueue(directory,{},{machineID:scope.machineID}),queue=open();
    return {root,scope,repo,input,workspaceID,admission,open,queue,path:join(directory,'worktrees',workspaceID)};
}
it('limits a local-main process probe to the configured Owner checkout and returns occupancy without exposing process details',()=>{
    const f=setup(),config=join(f.root,'owner.json');
    writeFileSync(config,JSON.stringify({projects:[{id:'project',localMainCheckout:f.repo}]}),{mode:0o600});
    const entry=fileURLToPath(new URL('../production/workspaceProcessProbeMain.ts',import.meta.url));
    const loader=createRequire(import.meta.url).resolve('tsx');
    const probe=(request:object)=>JSON.parse(execFileSync(process.execPath,['--import',loader,entry,f.queue.directory],{
        cwd:f.repo,input:JSON.stringify(request)+'\n',encoding:'utf8',env:{...process.env,HAPPY_WORKSPACE_PROBE_OWNER_CONFIG:config},
    }));
    const allowed=probe({project:'project',checkout:hash(f.repo)});
    expect(allowed.blockers).toContain('live_session_or_process'); // The probe's own cwd is the fixture checkout.
    expect(Object.keys(allowed).sort()).toEqual(['blockers','confirmed','fingerprint']);
    for (const request of [{project:'other',checkout:hash(f.repo)},{project:'project',checkout:hash(f.root)},{project:'project',checkout:hash(f.repo),path:f.root}])
        expect(probe(request)).toEqual({confirmed:false,blockers:['activity_visibility_unconfirmed'],fingerprint:''});
});
it('rechecks live write permission after admission and before Git; replays one bound checkout after ready persistence fails',async()=>{
    const f=setup(),args=f.input,grant=vi.fn(async()=>f.admission);
    await expect(prepareWorkspace(f.queue,args,async()=>{throw new ApiError('GRANT_REVOKED',403);},grant)).rejects.toThrow('GRANT_REVOKED');
    expect(existsSync(f.path)).toBe(false);
    expect(f.queue.workspaces('grant')[0].admission).toEqual(f.admission);
    const write=f.queue.transaction.bind(f.queue);
    let interrupted=false;
    vi.spyOn(f.queue,'transaction').mockImplementation((fn,readOnly)=>write(state=>{
        const result=fn(state);
        if(!readOnly && !interrupted && state.workspaces[0]?.stage==='ready') {interrupted=true;throw Error('fixture lost ready write');}
        return result;
    },readOnly));
    await expect(prepareWorkspace(f.queue,args,async()=>{},grant)).rejects.toThrow('fixture lost ready write');
    expect(interrupted).toBe(true);
    const ino=statSync(f.path).ino;
    expect(f.open().workspaces('grant')[0].stage).toBe('preparing');
    const ready=await prepareWorkspace(f.open(),args,async()=>{},grant);
    expect(ready.stage).toBe('ready');expect(ready.admission).toEqual(f.admission);
    expect(statSync(f.path).ino).toBe(ino);
    expect(git(f.repo,'worktree','list','--porcelain').split('worktree '+f.path+'\n')).toHaveLength(2);
    expect(recoverWorkspaceIdentity(f.open(),ready,ready.id)?.baseCommit).toBe(ready.baseCommit);
});
it('rejects a replaced path during recovery before publishing a ready identity',async()=>{
    const f=setup();
    await expect(prepareWorkspace(f.queue,f.input,async()=>{throw Error('stopped before Git');},async()=>f.admission)).rejects.toThrow();
    git(f.repo,'worktree','add','-b','dot-task/'+f.workspaceID,f.path,'HEAD');
    renameSync(f.path,f.path+'-original');git(f.repo,'clone','--quiet','--',f.repo,f.path);
    await expect(prepareWorkspace(f.open(),f.input,async()=>{},async()=>f.admission)).rejects.toThrow('WORKTREE_BINDING_CHANGED');
    expect(f.open().workspaces('grant')[0].stage).toBe('preparing');
    expect(existsSync(f.path+'-original')).toBe(true);
});
it('adopts a pre-upgrade queue entry from its independent identity and original send; rejects incomplete or multiple bindings',async()=>{
    const f=setup();
    const old=await prepareWorkspace(f.queue,{...f.input,execution:{mode:'worktree'}});
    const sessionID='original-session';
    f.queue.transaction(state=>{const w=state.workspaces[0];delete w.createRequestID;delete w.permanentReclaim;w.sessionID=sessionID;});
    const enqueue=(requestID:string)=>f.queue.enqueue({requestID,grantID:'grant',workerID:'worker',sessionID,workspaceID:old.id,text:'isolated task',authorization:'',resources:workspaceResources(old,sessionID)});
    const task=enqueue('send');
    f.queue.update(task.id,t=>{t.state='completed';t.dispatched=true;t.resultCommit=old.baseCommit;});
    const policy:WorkspacePolicy={version:1,id:'fixture',machineID:'machine',grantID:'grant',projectID:'project',root:f.repo,mainRef:'refs/heads/main',allowApply:true};
    const manager=new WorkspaceLifecycle(f.queue,policy);
    const action={...f.scope,action:'adopt-workspace' as const,operationID:'adopt',directory:old.cwd,baseCommit:old.baseCommit!,task:{sessionID,requestID:'send',queueID:task.id}};
    await expect(manager.cardAction({...action,baseCommit:'1'.repeat(40)},f.admission)).rejects.toThrow('WORKSPACE_TASK_DISCARD_BINDING');
    const receipt=await manager.cardAction(action,f.admission);
    expect(await manager.cardAction(action,f.admission)).toEqual(receipt);
    expect(f.open().workspaces('grant')[0]).toMatchObject({createRequestID:'original',admission:f.admission,permanentReclaim:true});
    enqueue('second');
    await expect(manager.cardAction({...action,operationID:'second-adopt'},f.admission)).rejects.toThrow('WORKSPACE_TASK_DISCARD_BINDING');
    writeFileSync(join(old.cwd,'untouched'),'preserved');
    expect(existsSync(old.cwd)).toBe(true);
});
