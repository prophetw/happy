import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixtureWorker } from './fixtures/parallelTaskHarness';
import { methods } from '../control';
import { hash, Journal } from '../journal';
import { TaskQueue } from './taskQueue';
import { checkoutInstructionFor } from './taskWorkspaces';
import { createCipheriv } from 'node:crypto';
import { canonicalBody } from './auth';

it('avoids unrelated Git checks on Windows file reads and keeps shared checkout protections for writes', () => {
    const windows = checkoutInstructionFor('win32');
    expect(windows).toContain('只读任务只做用户要求的操作，不额外运行 Git');
    expect(windows).toContain('需要修改仓库文件时，先看 Git 状态和目标文件现有差异');
    const linux = checkoutInstructionFor('linux');
    expect(linux).toContain('开工先看 Git 状态');
    expect(windows.slice(windows.indexOf('已有暂存'))).toEqual(linux.slice(linux.indexOf('已有暂存')));
});

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
async function until(fn: () => boolean | Promise<boolean>) {
    const deadline = Date.now() + 15000;
    while (!await fn()) { if (Date.now() > deadline) throw Error('condition_timeout'); await new Promise(r => setTimeout(r, 25)); }
}
function setup(policy: Record<string, unknown> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'happy-projects-')); roots.push(root);
    const projects = Array.from({length:5}, (_,i) => {
        const directory = join(root, 'repo'+i); mkdirSync(directory); git(directory,'init','-q');
        git(directory,'config','user.name','fixture'); git(directory,'config','user.email','fixture@invalid');
        writeFileSync(join(directory,'base'),'preserve'); git(directory,'add','base'); git(directory,'commit','-qm','base');
        // A real staged user change must survive both checkout and execution.
        writeFileSync(join(directory,'user-staged'),'preserve'); git(directory,'add','user-staged');
        return {id:'project'+i,directory,sessionIDs:[]};
    });
    const registration = {id:'worker',userID:'owner',machineID:'machine',publicKey:'fixture-key',projects,methods:[...methods],protocol:1,...policy};
    const grants = Object.fromEntries(projects.map((p,i) => ['grant-'+i,{id:'grant-'+i,clientID:'dot-'+i,userID:'owner',workerID:'worker',workerFingerprint:hash('fixture-key'),machineID:'machine',projectID:p.id,projectDirectory:p.directory,sessionIDs:[],methods:[...methods],expiresAt:Date.now()+600000,state:'approved'}]));
    writeFileSync(join(root,'config.json'),JSON.stringify({registration})); writeFileSync(join(root,'grants.json'),JSON.stringify(grants));
    const workers = projects.map((_,i)=>fixtureWorker(root,'grant-'+i)), queue = workers[0].worker.queue;
    const start = async (i: number, id: string, execution?: unknown) => {
        const created = await workers[i].call('tasks.create',{requestID:'create-'+id,machineID:'machine',projectID:projects[i].id,...(execution?{execution}:{})});
        expect(created.ok).toBe(true);
        const sent = await workers[i].call('sessions.send',{requestID:id,sessionID:created.data.sessionID,text:id+'.txt'}); expect(sent.ok).toBe(true);
        return created.data;
    };
    const state = (id: string) => queue.tasks().find(t=>t.requestID===id)!;
    const release = (id: string) => { const t=state(id); writeFileSync(join(root,'sessions',t.sessionID,'release-'+t.seq),''); };
    return {root,projects,workers,queue,start,state,release,tick:()=>workers[0].worker.scheduler.tick()};
}
afterEach(async()=>{
    for (const root of roots.splice(0)) {
        const sessions=join(root,'sessions');
        if (existsSync(sessions)) {
            const { readdirSync } = await import('node:fs');
            for (const id of readdirSync(sessions)) { const s=JSON.parse(readFileSync(join(sessions,id,'metadata'),'utf8')); try { process.kill(-s.metadata.hostPid,'SIGKILL'); } catch(e) { if((e as NodeJS.ErrnoException).code!=='ESRCH') throw e; } }
        }
        await new Promise(r=>setTimeout(r,40)); rmSync(root,{recursive:true,force:true});
    }
});

it('default policy runs five independent Git worktrees in five overlapping real children without changing original indices or HEADs',async()=>{
    const f=setup(), before=f.projects.map(p=>({head:git(p.directory,'rev-parse','HEAD'),status:git(p.directory,'status','--porcelain=v1')}));
    for(let i=0;i<5;i++) await f.start(i,'task'+i,{mode:'worktree'});
    expect(f.queue.tasks().every(t=>!t.dispatched)).toBe(true);
    await f.tick();
    expect(f.queue.tasks().filter(t=>t.state==='running')).toHaveLength(5);
    await until(()=>f.workers[0].sessions().every(s=>f.workers[0].messages(s.id).length>=2));
    const pids=f.workers[0].sessions().map(s=>s.metadata.hostPid);
    expect(new Set(pids).size).toBe(5);
    for(const pid of pids) expect(()=>process.kill(pid,0)).not.toThrow();
    // All five have a real turn-start and no turn-end at this same observation.
    expect(f.workers[0].sessions().every(s=>f.workers[0].messages(s.id).length===2)).toBe(true);
    if (process.env.HAPPY_SCHEDULING_EVIDENCE) appendFileSync(process.env.HAPPY_SCHEDULING_EVIDENCE,JSON.stringify({
        scenario:'five-project-overlap',observedAt:new Date().toISOString(),policy:f.queue.policy,
        children:f.workers[0].sessions().map(s=>({pid:s.metadata.hostPid,cwd:s.metadata.path,state:f.workers[0].state(s.id),events:f.workers[0].messages(s.id).length})),
        originalHeadsAndIndices:before,
    })+'\n');
    for(let i=0;i<5;i++) f.release('task'+i);
    await until(async()=>{await f.tick();return f.queue.tasks().every(t=>t.state==='completed');});
    for(let i=0;i<5;i++) {
        expect(git(f.projects[i].directory,'rev-parse','HEAD')).toBe(before[i].head);
        expect(git(f.projects[i].directory,'status','--porcelain=v1')).toBe(before[i].status);
        expect(readFileSync(join(f.projects[i].directory,'user-staged'),'utf8')).toBe('preserve');
    }
},30000);

it.each([1, 5])('releases a completed turn after restart with a live process and oversized Git status (limit %i)', async limit => {
    const f = setup({ projectConcurrency: limit });
    const first = await f.start(0, 'first');
    for (let i = 1; i < limit; i++) await f.start(0, 'active-' + i);
    const next = await f.start(0, 'next');
    await f.start(1, 'other-project');
    await f.tick();
    const waiting = f.state('next');
    expect(waiting).toMatchObject({ state: 'queued', reason: 'project-limit', dispatched: false });
    expect(f.state('other-project').state).toBe('running');
    expect(f.queue.tasks().filter(t => t.state === 'running')).toHaveLength(limit + 1);
    f.release('first');
    await until(() => f.workers[0].messages(first.sessionID).at(-1)?.content.content.ev?.t === 'turn-end');

    // Many long paths exceed the old 1 MiB limit even without expanding untracked directories.
    const repo = f.projects[0].directory;
    const deep = join(repo, ...Array(8).fill('x'.repeat(200)));
    mkdirSync(deep, { recursive: true });
    for (let i = 0; i < 700; i++) writeFileSync(join(deep, String(i)), '');
    git(repo, 'add', '--', deep);
    const recovered = fixtureWorker(f.root, 'grant-0');
    const receipt = async () => (await recovered.call('requests.get', { requestID: 'next' })).data;
    expect(await receipt()).toMatchObject({ queueID: waiting.id, queueReason: 'project-limit', executionDispatched: false });
    await recovered.worker.tick();
    expect(f.state('first')).toMatchObject({ state: 'completed', worktreeDirty: true, resultCommit: git(repo, 'rev-parse', 'HEAD') });
    expect(recovered.state(first.sessionID)).toBe('running');
    expect(await receipt()).toMatchObject({ queueID: waiting.id, executionState: 'running', executionDispatched: true, seq: 1 });
    await recovered.worker.tick();
    expect(f.queue.tasks().filter(t => t.state === 'running')).toHaveLength(limit + 1);
    for (const id of [first.sessionID, next.sessionID]) expect(recovered.messages(id).filter(m => m.localId)).toHaveLength(1);
}, 30000);

it('ordinary writes share the same checkout without needing independent worktrees',async()=>{
    const f=setup();
    for(let i=0;i<5;i++) await f.start(i,'legacy'+i);
    await f.start(0,'same-legacy'); await f.start(0,'same-isolated',{mode:'worktree'});
    await f.tick();
    expect(f.queue.tasks().filter(t=>t.state==='running')).toHaveLength(7);
    expect(f.state('same-legacy').state).toBe('running'); expect(f.state('same-isolated').state).toBe('running');
    const delivered=f.workers[0].messages(f.state('same-legacy').sessionID).filter(m=>m.localId);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].content.content.text).toContain('【共享目录协作规则】');
},30000);

it('new sends on authorized pre-queue idle sessions also use project-scoped legacy locks',async()=>{
    const f=setup();
    const sessions=[];
    for(let i=0;i<3;i++) {const created=await f.workers[i].call('tasks.create',{requestID:'prequeue-'+i,machineID:'machine',projectID:'project'+i});expect(created.ok).toBe(true);sessions.push(created.data.sessionID);}
    // Reproduce the upgrade seam: existing core sessions have no queue workspace binding.
    f.queue.transaction(s=>{s.workspaces=[];});
    for(let i=0;i<3;i++) await f.workers[i].call('sessions.send',{requestID:'new-turn-'+i,sessionID:sessions[i],text:'turn.txt'});
    await f.tick();
    expect(f.queue.tasks().filter(t=>t.state==='running')).toHaveLength(3);
    expect(f.queue.tasks().every(t=>t.resources.find(r=>r.key==='machine')?.mode==='shared')).toBe(true);
});

it('named shared services exclude across projects and unrelated resources bypass the waiter',async()=>{
    const f=setup();
    await f.start(0,'service-a',{mode:'worktree',resources:['service:shared']});
    await f.start(1,'service-b',{mode:'worktree',resources:['service:shared']});
    await f.start(2,'independent',{mode:'worktree',resources:['service:other']});
    await f.tick();
    expect(f.state('service-a').state).toBe('running'); expect(f.state('service-b').reason).toBe('resource-wait');
    expect(f.state('independent').state).toBe('running');
});

it('explicit machine ceiling counts every project and has an accurate durable receipt',async()=>{
    const f=setup({machineConcurrency:2});
    for(let i=0;i<5;i++) await f.start(i,'limited'+i,{mode:'worktree'});
    await f.tick(); expect(f.queue.tasks().filter(t=>t.state==='running')).toHaveLength(2);
    for(let i=2;i<5;i++) expect(f.queue.receipt(f.state('limited'+i)).queueReason).toBe('machine-limit');
    f.release('limited0'); await until(async()=>{await f.tick();return f.state('limited2').state==='running';});
    expect(f.state('limited3').reason).toBe('machine-limit');
},30000);

it('persists canonical project overrides and rejects policy disagreement across Workers',async()=>{
    const f=setup(), config=JSON.parse(readFileSync(join(f.root,'config.json'),'utf8'));
    config.registration.projectConcurrencyOverrides={[f.projects[0].directory]:1};
    // Only this idle fixture is reconfigured; production migration never drops a ledger.
    f.queue.configureConcurrency({projectConcurrency:5,projectOverrides:{[join(f.projects[0].directory,'.git')]:1}});
    writeFileSync(join(f.root,'config.json'),JSON.stringify(config));
    const owner=fixtureWorker(f.root,'grant-0');
    const tasks=[];
    for(const id of ['one','two']) {const a=await owner.call('tasks.create',{requestID:'create-'+id,machineID:'machine',projectID:'project0',execution:{mode:'worktree'}});await owner.call('sessions.send',{requestID:id,sessionID:a.data.sessionID,text:id+'.txt'});tasks.push(a);}
    await owner.worker.scheduler.tick();
    const reopened=fixtureWorker(f.root,'grant-0');
    expect(reopened.worker.queue.tasks().find(t=>t.requestID==='two')?.reason).toBe('project-limit');
    expect(()=>new TaskQueue(join(f.root,'queue'))).toThrow('QUEUE_CONFIGURATION_CHANGED');
    expect(()=>reopened.worker.queue.configureConcurrency({projectConcurrency:3})).toThrow('QUEUE_IN_USE');
});

it('different project IDs and Dot grants for one Git common directory share one project quota across Workers',async()=>{
    const f=setup({projectConcurrency:2}),config=JSON.parse(readFileSync(join(f.root,'config.json'),'utf8')),grants=JSON.parse(readFileSync(join(f.root,'grants.json'),'utf8'));
    config.registration.projects[1].directory=f.projects[0].directory;
    grants['grant-1'].projectDirectory=f.projects[0].directory; grants['grant-1'].workerID='worker-b';
    writeFileSync(join(f.root,'config.json'),JSON.stringify(config));writeFileSync(join(f.root,'grants.json'),JSON.stringify(grants));
    await f.start(0,'owner-a',{mode:'worktree'});
    const b=fixtureWorker(f.root,'grant-1','worker-b');
    for(const id of ['owner-b','owner-c']) {const created=await b.call('tasks.create',{requestID:'create-'+id,projectID:'project1',machineID:'machine',execution:{mode:'worktree'}});expect(created.ok).toBe(true);await b.call('sessions.send',{requestID:id,sessionID:created.data.sessionID,text:id+'.txt'});}
    b.worker.queue.noteScheduler('worker-b');
    await f.start(0,'later',{mode:'worktree'});
    await f.tick(); expect(f.state('owner-b').state).toBe('queued'); // a Worker cannot claim another owner's queue.
    expect(f.state('later')).toMatchObject({ reason: 'project-limit', dispatched: false }); // Live owner B reserves the second slot.
    await b.worker.scheduler.tick(); await f.tick();
    expect(f.state('owner-a').state).toBe('running');expect(f.state('owner-b').state).toBe('running');expect(f.state('owner-c').reason).toBe('project-limit');
},30000);

it('authorized Git worktree aliases share the original repository quota, and machine quotas span Worker owners',async()=>{
    const f=setup({machineConcurrency:2}), config=JSON.parse(readFileSync(join(f.root,'config.json'),'utf8')),grants=JSON.parse(readFileSync(join(f.root,'grants.json'),'utf8'));
    const alias=join(f.root,'approved-alias');git(f.projects[0].directory,'worktree','add','-qb','alias',alias);
    config.registration.projects[1].directory=alias;grants['grant-1'].projectDirectory=alias;grants['grant-1'].workerID='worker-b';
    writeFileSync(join(f.root,'config.json'),JSON.stringify(config));writeFileSync(join(f.root,'grants.json'),JSON.stringify(grants));
    await f.start(0,'primary',{mode:'worktree'});
    const b=fixtureWorker(f.root,'grant-1','worker-b');
    const created=await b.call('tasks.create',{requestID:'alias-create',projectID:'project1',machineID:'machine',execution:{mode:'worktree'}});
    expect(created.ok).toBe(true);await b.call('sessions.send',{requestID:'alias-send',sessionID:created.data.sessionID,text:'alias.txt'});
    await f.start(2,'different-project',{mode:'worktree'});b.worker.queue.noteScheduler('worker-b');
    await f.tick();await b.worker.scheduler.tick();await f.tick();
    expect(f.queue.tasks().filter(t=>t.state==='running')).toHaveLength(2);
    expect(f.state('different-project').reason).toBe('machine-limit');
    const workspaces=f.queue.transaction(s=>s.workspaces);
    expect(new Set(workspaces.filter(w=>['project0','project1'].includes(w.projectID)).map(w=>w.repository)).size).toBe(1);
},30000);

it('retains explicit legacy maxConcurrency=2 as a machine ceiling and removes the old maximum of four',async()=>{
    const f=setup({maxConcurrency:2});
    for(let i=0;i<3;i++) await f.start(i,'old-explicit'+i,{mode:'worktree'});
    await f.tick();expect(f.state('old-explicit2').reason).toBe('machine-limit');
    expect(new TaskQueue(join(f.root,'unlimited-new'),{machineConcurrency:5}).policy.machineConcurrency).toBe(5);
});

// Write a genuine authenticated V1 ledger, rather than bypassing the persisted migration.
function writeV1(f: ReturnType<typeof setup>, limit: number) {
    const dir=join(f.root,'queue'),snapshot=f.queue.transaction(s=>s);
    const tasks=snapshot.tasks.map(t=>{const v={...t,resources:t.resources.map(r=>r.key==='machine'?{...r,mode:'exclusive' as const}:r)};v.fingerprint=hash(canonicalBody({requestID:v.requestID,grantID:v.grantID,workerID:v.workerID,sessionID:v.sessionID,authorization:v.authorization,text:v.text,resources:v.resources,workspaceID:v.workspaceID,legacy:v.legacy}));return v;});
    const {policy:_policy,...rest}=snapshot,plain={...rest,version:1,maxConcurrency:limit,tasks};
    const file=join(dir,readdirSync(dir).find(p=>p.endsWith('.json'))!),data=JSON.parse(readFileSync(file,'utf8'));
    const key=readFileSync(join(dir,'.payload-key')),iv=Buffer.alloc(12,7),cipher=createCipheriv('aes-256-gcm',key,iv);
    const encrypted=Buffer.concat([cipher.update(JSON.stringify(plain)),cipher.final()]);
    data.value.sealed=Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64');writeFileSync(file,JSON.stringify(data));
}

it('migrates the old default into project 5, preserves live global exclusion and idempotent requests, and never widens a non-default machine limit',async()=>{
    const f=setup(); const active=await f.start(0,'old-active');await f.tick();
    await f.start(1,'new-project',{mode:'worktree'});writeV1(f,2);
    const upgraded=fixtureWorker(f.root,'grant-0');
    expect(upgraded.worker.queue.policy).toMatchObject({projectConcurrency:5,machineConcurrency:null});
    await upgraded.worker.scheduler.tick();expect(f.state('new-project').reason).toBe('resource-wait');
    const duplicate=await upgraded.call('sessions.send',{requestID:'old-active',sessionID:active.sessionID,text:'old-active.txt'});expect(duplicate.ok).toBe(true);
    f.release('old-active');await until(async()=>{await upgraded.worker.scheduler.tick();return f.state('new-project').state==='running';});
    // No replay of the old mutation at migration/reconciliation boundaries.
    expect(upgraded.messages(active.sessionID).filter(m=>m.localId)).toHaveLength(1);
    writeV1(f,3);
    expect(()=>new TaskQueue(join(f.root,'queue'))).toThrow('QUEUE_MIGRATION_REQUIRES_MACHINE_LIMIT');
    expect(new TaskQueue(join(f.root,'queue'),{machineConcurrency:3}).policy.machineConcurrency).toBe(3);
},30000);

it('an explicit limit of two is retained; a project waiter does not block another project',async()=>{
    const f=setup({projectConcurrency:2}), p=f.projects[0], head=git(p.directory,'rev-parse','HEAD'), status=git(p.directory,'status','--porcelain=v1');
    for(const id of ['a','b','c']) await f.start(0,id,{mode:'worktree'});
    await f.start(1,'other',{mode:'worktree'}); await f.tick();
    expect(f.state('a').state).toBe('running'); expect(f.state('b').state).toBe('running');
    expect(f.queue.receipt(f.state('c')).queueReason).toBe('project-limit'); expect(f.state('other').state).toBe('running');
    f.release('a'); await until(async()=>{await f.tick();return f.state('c').state==='running';});
    for(const id of ['b','c','other']) f.release(id);
    await until(async()=>{await f.tick();return f.queue.tasks().every(t=>t.state==='completed');});
    expect(git(p.directory,'rev-parse','HEAD')).toBe(head); expect(git(p.directory,'status','--porcelain=v1')).toBe(status);
},30000);

it('runs five writes in one checkout and lets a pinned read bypass the sixth write in the queue',async()=>{
    const f=setup(), repo=f.projects[0].directory, head=git(repo,'rev-parse','HEAD'), before=git(repo,'status','--porcelain=v1');
    expect(f.queue.policy).toMatchObject({projectConcurrency:5,machineConcurrency:null});
    for(let i=0;i<6;i++)await f.start(0,'same-project-'+i);
    const configPath=join(f.root,'config.json'),config=JSON.parse(readFileSync(configPath,'utf8'));
    config.registration.launchOptions={version:1,agents:[{agent:'codex',models:['fixture-model'],permissionModes:['default','read-only']}]};
    config.fixture={catalog:{version:1,defaultAgent:'codex',agents:[{agent:'codex',models:['fixture-model'],
        permissionModes:['default','read-only'],efforts:[],defaultModel:'fixture-model',defaultPermissionMode:'default',defaultEffort:''}]}};
    writeFileSync(configPath,JSON.stringify(config));
    const w=fixtureWorker(f.root,'grant-0');
    await expect(w.call('tasks.create',{requestID:'create-pinned-rejected',machineID:'machine',projectID:'project0',
        execution:{mode:'read-only',candidate:{kind:'commit',commit:head}},options:{permissionMode:'read-only'}}))
        .rejects.toMatchObject({code:'READ_ONLY_MODE_RETIRED_USE_ORDINARY_DISPATCH'});
    // Simulate a pre-upgrade historical pinned commit review already in the queue ledger.
    const wsId=hash('grant-0\ncreate-pinned'), tempDir=join(f.queue.directory,'temporary',wsId);
    mkdirSync(tempDir,{recursive:true});
    const sessionID=hash('historical-pinned-session');
    const created:any=await w.transport.rpc((await w.transport.machines())[0],{version:1,operation:'create',requestID:'historical-pinned-session',directory:tempDir});
    const tree=git(repo,'rev-parse',`${head}^{tree}`);
    const ws={id:wsId,grantID:'grant-0',projectID:'project0',root:repo,repository:join(repo,'.git'),cwd:tempDir,baseCommit:head,candidateTree:tree,
        execution:{mode:'read-only' as const,candidate:{kind:'commit' as const,commit:head},resources:[]},
        fingerprint:hash('historical-pinned'),sessionID:created.sessionID??sessionID,options:{permissionMode:'read-only'},resolvedOptions:{agent:'codex',model:'fixture-model',permissionMode:'read-only',effort:''},
        temporaryDirectory:tempDir,port:20500,stage:'ready' as const};
    w.worker.queue.transaction(s=>{s.workspaces.push(ws);});
    const g=w.grant('grant-0');
    new Journal(join(f.root,'worker',hash(`${g.clientID}\n${g.id}`))).save({
        requestID:'create-pinned',method:'tasks.create',machineID:g.machineID,directory:tempDir,
        sessionID:ws.sessionID,fingerprint:ws.fingerprint,state:'confirmed',
    });
    w.worker.queue.enqueue({requestID:'pinned-read',grantID:'grant-0',workerID:'worker',sessionID:ws.sessionID,workspaceID:wsId,
        authorization:hash(canonicalBody(w.grant('grant-0'))),text:'inspect objects',resources:[{key:'machine',mode:'shared'},{key:'repo:'+hash(join(repo,'.git')),mode:'shared'},{key:'session:'+ws.sessionID,mode:'exclusive'}]});
    await w.worker.scheduler.tick();
    for(let i=0;i<5;i++)expect(f.state('same-project-'+i).state).toBe('running');
    expect(f.state('same-project-5').reason).toBe('project-limit');
    expect(f.state('pinned-read').state).toBe('running');
    expect(git(repo,'worktree','list','--porcelain').split('\n').filter(line=>line.startsWith('worktree '))).toHaveLength(1);
    expect(git(repo,'status','--porcelain=v1')).toBe(before);
},30000);

it('upgrades only the implicit V2 project default without changing an in-flight receipt or its resources',async()=>{
    const f=setup({projectConcurrency:2,machineConcurrency:3}), active=await f.start(0,'running');
    await f.tick();
    const before=f.state('running');
    expect(before.dispatched).toBe(true);
    const configFile=join(f.root,'config.json'), config=JSON.parse(readFileSync(configFile,'utf8'));
    delete config.registration.projectConcurrency;
    writeFileSync(configFile,JSON.stringify(config));
    const upgraded=fixtureWorker(f.root,'grant-0'), queue=upgraded.worker.queue;
    expect(queue.policy).toMatchObject({projectConcurrency:5,machineConcurrency:3});
    expect(queue.tasks().find(t=>t.requestID==='running')).toEqual(before);
    expect((await upgraded.call('sessions.send',{requestID:'running',sessionID:active.sessionID,text:'running.txt'})).ok).toBe(true);
    expect(upgraded.messages(active.sessionID).filter(m=>m.localId)).toHaveLength(1);
});

it('delivers the collaboration rules to concurrent writers in one checkout and keeps unrelated or overlapping edits intact in the scripted executor',async()=>{
    const f=setup(),repo=f.projects[0].directory;
    // Committed targets are separate from the user's staged file.
    writeFileSync(join(repo,'left'),'base left');writeFileSync(join(repo,'right'),'base right');
    git(repo,'add','--','left','right');git(repo,'commit','--only','-qm','targets','--','left','right');
    writeFileSync(join(repo,'base'),'user unstaged overlap');
    writeFileSync(join(repo,'user-untracked'),'user untracked');
    const head=git(repo,'rev-parse','HEAD'), staged=git(repo,'diff','--cached','--binary');
    expect(staged).toContain('user-staged');
    const worktreePaths=()=>git(repo,'worktree','list','--porcelain').split('\n').filter(line=>line.startsWith('worktree '));
    const worktrees=worktreePaths();
    const configFile=join(f.root,'config.json'),config=JSON.parse(readFileSync(configFile,'utf8')),turnModule=join(f.root,'shared-edit.cjs');
    writeFileSync(turnModule,`
const fs=require('node:fs'), cp=require('node:child_process');
module.exports=(instruction,cwd)=>{
  const file=instruction.split('.')[0];
  const git=(...args)=>cp.execFileSync('git',args,{cwd,encoding:'utf8'});
  if(git('status','--porcelain','--',file))return 'blocked: overlapping edit';
  fs.writeFileSync(cwd+'/'+file,'changed by '+file);
  git('commit','--only','-qm','change '+file,'--',file);
  return 'committed '+file;
};`);
    config.fixture={turnModule};writeFileSync(configFile,JSON.stringify(config));
    const worker=fixtureWorker(f.root,'grant-0');
    const start=async(id:string)=>{
        const created=await worker.call('tasks.create',{requestID:'create-'+id,machineID:'machine',projectID:'project0'});
        expect(created.data.execution.directory).toBe(repo);
        const sent=await worker.call('sessions.send',{requestID:id,sessionID:created.data.sessionID,text:id+'.txt'});
        expect(sent.ok).toBe(true);return created.data.sessionID;
    };
    const sessions=await Promise.all(['left','right','base'].map(start));
    const tick=()=>worker.worker.scheduler.tick();
    await tick();
    for(const id of ['left','right','base'])expect(f.state(id).state).toBe('running');
    for(const id of sessions) {
        const event=worker.messages(id).filter(row=>row.localId);
        expect(event).toHaveLength(1);
        expect(event[0].content.content.text).toContain('【共享目录协作规则】');
        expect(event[0].content.content.text).toContain('只提交本任务的改动');
    }
    for(const id of ['left','right','base']) {
        f.release(id);await until(async()=>{await tick();return f.state(id).state==='completed';});
    }
    const [left,right]=git(repo,'rev-list','--reverse',head+'..HEAD').split('\n');
    expect(git(repo,'diff-tree','--no-commit-id','--name-only','-r',left)).toBe('left');
    expect(git(repo,'diff-tree','--no-commit-id','--name-only','-r',right)).toBe('right');
    expect(git(repo,'diff','--cached','--binary')).toBe(staged);
    expect(readFileSync(join(repo,'base'),'utf8')).toBe('user unstaged overlap');
    expect(readFileSync(join(repo,'user-untracked'),'utf8')).toBe('user untracked');
    expect(worker.messages(sessions[2]).some(m=>m.content?.content?.ev?.text==='blocked: overlapping edit')).toBe(true);
    expect(worktreePaths()).toEqual(worktrees);
},30000);
