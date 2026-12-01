import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { callControlTool } from './mcp';
import { TaskQueue, type QueueTask } from './taskQueue';
import { prepareInspection, prepareWorkspace, workspaceResources } from './taskWorkspaces';
import { pinTaskSleepDirectory, verifyTaskInspection, verifyTaskSleepDirectory } from './taskSleepWorkspace';

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trim();
afterEach(() => { for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true}); });

it('isolates text without Git and captures committed and checkout sources without a worktree', async () => {
    const root = mkdtempSync(join(tmpdir(),'happy-restricted-')); roots.push(root);
    const repo = join(root,'repo'); mkdirSync(repo);
    const queue = new TaskQueue(join(root,'machine'),{}, { machineID:'machine' });
    const create = (requestID: string, execution: unknown) => prepareWorkspace(queue,{requestID,grantID:'grant',projectID:'project',root:repo,execution});
    const text = await create('text', {mode:'text'});
    expect(workspaceResources(text,'text')).toEqual([{key:'machine',mode:'shared'},{key:'session:text',mode:'exclusive'}]);
    git(repo,'init','-q','-b','main'); git(repo,'config','user.name','fixture');git(repo,'config','user.email','test@example.invalid');
    writeFileSync(join(repo,'file.txt'),'committed');writeFileSync(join(repo,'.gitignore'),'ignored\n');
    git(repo,'add','.');git(repo,'commit','-qm','baseline');
    const baseline = await create('baseline',{mode:'inspect',source:'baseline'});
    writeFileSync(join(repo,'file.txt'),'new commit');git(repo,'commit','-qam','next');
    writeFileSync(join(repo,'file.txt'),'unstaged');
    writeFileSync(join(repo,'untracked'),'new');
    writeFileSync(join(repo,'binary'),Buffer.from([0,1,2]));
    writeFileSync(join(repo,'ignored'),'ignored');
    writeFileSync(join(repo,'.env'),'private');
    symlinkSync('/etc/passwd',join(repo,'link'));
    const checkout = await create('checkout',{mode:'inspect',source:'checkout'});
    expect(workspaceResources(baseline,'baseline').some(r=>r.key.startsWith('checkout:'))).toBe(false);
    expect(workspaceResources(checkout,'checkout').find(r=>r.key.startsWith('checkout:'))?.mode).toBe('shared');
    await Promise.all([prepareInspection(baseline),prepareInspection(checkout)]);
    expect(readFileSync(join(baseline.cwd,'source','file.txt'),'utf8')).toBe('committed');
    expect(readFileSync(join(checkout.cwd,'source','file.txt'),'utf8')).toBe('unstaged');
    expect(readFileSync(join(checkout.cwd,'source','untracked'),'utf8')).toBe('new');
    for (const name of ['.env','ignored','link','.git','binary']) expect(existsSync(join(checkout.cwd,'source',name))).toBe(false);
    writeFileSync(join(repo,'file.txt'),'further edits');
    await prepareInspection(checkout);
    expect(readFileSync(join(checkout.cwd,'source','file.txt'),'utf8')).toBe('unstaged');
    expect(git(repo,'worktree','list','--porcelain').split('\n').filter(line=>line.startsWith('worktree '))).toHaveLength(1);

    pinTaskSleepDirectory(queue, checkout);
    await verifyTaskInspection(queue, checkout, true);
    expect(verifyTaskSleepDirectory(queue, checkout)).toBe(true);
    expect(await verifyTaskInspection(queue, checkout)).toBe(true);
    writeFileSync(join(checkout.cwd,'source','file.txt'),'replaced');
    await expect(verifyTaskInspection(queue, checkout)).rejects.toMatchObject({ code: 'INSPECTION_SOURCE_UNAVAILABLE' });
    renameSync(join(checkout.cwd,'source'), join(checkout.cwd,'previous'));
    await expect(prepareInspection(checkout, false)).rejects.toMatchObject({ code: 'INSPECTION_SOURCE_UNAVAILABLE' });
    expect(existsSync(join(checkout.cwd,'source'))).toBe(false);
    renameSync(repo, join(root,'previous-repo'));
    mkdirSync(repo);
    expect(() => verifyTaskSleepDirectory(queue, checkout)).toThrow('WORKTREE_BINDING_CHANGED');
});

it('refuses inspection follow-ups after the snapshot or original directory changes', async () => {
    const fixturePath = new URL('../../../examples/rest-fixture.ts', import.meta.url).pathname;
    const { fixtureRig } = await import(fixturePath);
    const fixture = await fixtureRig({
        executeText: (text: string) => text,
        launchOptions: { version: 1, agents: [{ agent: 'codex', models: [], permissionModes: ['read-only'] }] },
    });
    try {
        git(fixture.project, 'init', '-q', '-b', 'main');
        writeFileSync(join(fixture.project, 'seed.txt'), 'original');
        git(fixture.project, 'add', 'seed.txt');
        git(fixture.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'initial');
        const grant = await fixture.connect();
        await fixture.startWorker();
        const created = await callControlTool(fixture.client, grant, 'happy_create_task', {
            requestID: 'create-inspection', machineID: 'machineA', projectID: 'projectA',
            options: { agent: 'codex', permissionMode: 'read-only' }, execution: { mode: 'inspect', source: 'baseline' },
        });
        expect(created.ok, JSON.stringify(created)).toBe(true);
        const send = (requestID: string) => callControlTool(fixture.client, grant, 'happy_send', {
            requestID, sessionID: created.data.sessionID, text: requestID,
        });
        expect((await send('initial')).data.state).toBe('queued');
        const receipt = (requestID: string) => (fixture.queueTasks() as QueueTask[]).find(task => task.requestID === requestID);
        await vi.waitFor(() => expect(receipt('initial')?.state).toBe('completed'), { timeout: 3000 });
        writeFileSync(join(fixture.launches[0].directory, 'source', 'seed.txt'), 'replaced');
        expect((await send('follow-up')).data.state).toBe('queued');
        await vi.waitFor(() => expect(receipt('follow-up')).toMatchObject({
            state: 'failed', reason: 'INSPECTION_SOURCE_UNAVAILABLE', dispatched: false,
        }), { timeout: 3000 });
        renameSync(fixture.project, fixture.project + '-moved');
        mkdirSync(fixture.project);
        const rejected = await send('replaced-project');
        expect(rejected).toMatchObject({ ok: false, error: { code: 'WORKTREE_BINDING_CHANGED' } });
        expect(receipt('replaced-project')).toBeUndefined();
        expect(fixture.sendCount).toBe(1);
    } finally {
        await fixture.close();
    }
}, 10_000);

it('dispatches every text or baseline inspection even while the configured project write quota is full',async()=>{
    const root=mkdtempSync(join(tmpdir(),'happy-read-slots-'));roots.push(root);
    git(root,'init','-q','-b','main');git(root,'config','user.name','fixture');git(root,'config','user.email','test@example.invalid');
    git(root,'commit','--allow-empty','-qm','initial');const before=git(root,'worktree','list','--porcelain');
    const queue=new TaskQueue(join(root,'queue'),{projectConcurrency:1},{machineID:'machine'});
    const add=async(id:string,execution:unknown)=>{
        const workspace=await prepareWorkspace(queue,{requestID:'create-'+id,grantID:'grant',projectID:'project',root,execution});
        queue.transaction(s=>{s.workspaces.find(w=>w.id===workspace.id)!.sessionID=id;});
        return queue.enqueue({requestID:id,sessionID:id,grantID:'grant',workerID:'worker',authorization:'',text:'fixture',workspaceID:workspace.id,
            resources:workspaceResources(workspace,id)});
    };
    const first=await add('first',{mode:'legacy'});await add('second',{mode:'legacy'});
    for(let i=0;i<6;i++) {
        await add('inspect-'+i,{mode:'inspect',source:'baseline'});
        await add('text-'+i,{mode:'text'});
    }
    expect(queue.claim('worker')?.id).toBe(first.id);
    const claimed=[];
    for(let task=queue.claim('worker');task;task=queue.claim('worker'))claimed.push(task);
    expect(claimed).toHaveLength(12);
    expect(claimed.every(task=>queue.receipt(task).execution?.workspaceState===undefined)).toBe(true);
    expect(queue.tasks().find(t=>t.requestID==='second')?.reason).toBe('project-limit');
    expect(git(root,'worktree','list','--porcelain')).toBe(before);
});
