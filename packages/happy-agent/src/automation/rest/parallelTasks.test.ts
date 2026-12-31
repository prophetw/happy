import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, appendFileSync, readdirSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { fixtureWorker } from './fixtures/parallelTaskHarness';
import { hash, Journal } from '../journal';
import { ApiError } from './schema';
import { ScopedWorker } from './worker';
import { canonicalBody } from './auth';
import { methods } from '../control';
import { TaskQueue, type Workspace } from './taskQueue';
import { cleanCompletedWorkspace, workspaceResources } from './taskWorkspaces';
import { projectResponse } from './projection';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
const roots: string[] = [], dispatchers: ChildProcess[] = [];
async function until(fn: () => boolean | Promise<boolean>) { const end = Date.now() + 15000; while (!await fn()) { if (Date.now() > end) throw Error('condition_timeout'); await new Promise(r => setTimeout(r, 25)); } }
function setup(maxConcurrency = 2, lookupReclaimPolicy?: Parameters<typeof fixtureWorker>[4]) {
    const root = mkdtempSync(join(tmpdir(), 'happy-parallel-')); roots.push(root); const repo = join(root, 'repo'); mkdirSync(repo);
    git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'fixture'); git(repo, 'config', 'user.email', 'fixture@invalid');
    writeFileSync(join(repo, 'baseline'), 'unchanged'); git(repo, 'add', 'baseline'); git(repo, 'commit', '-qm', 'base');
    const registration = { id: 'worker', userID: 'owner', machineID: 'machine', publicKey: 'fixture-key', projects: [{ id: 'project', directory: repo, sessionIDs: [] }], methods: [...methods], protocol: 1, projectConcurrency: maxConcurrency, machineConcurrency: maxConcurrency };
    const grant = { id: 'grant-a', clientID: 'client-a', userID: 'owner', workerID: 'worker', workerFingerprint: hash('fixture-key'), machineID: 'machine', projectID: 'project', projectDirectory: repo, sessionIDs: [], methods: [...methods], expiresAt: Date.now() + 600000, state: 'approved' };
    writeFileSync(join(root, 'config.json'), JSON.stringify({ registration }));
    writeFileSync(join(root, 'grants.json'), JSON.stringify({ 'grant-a': grant, 'grant-b': { ...grant, id: 'grant-b', clientID: 'client-b' } }));
    const f = fixtureWorker(root, undefined, undefined, undefined, lookupReclaimPolicy);
    const create = async (requestID: string, execution: unknown = { mode: 'worktree' }) => {
        const result = await f.call('tasks.create', { requestID, machineID: 'machine', projectID: 'project', execution }); expect(result.ok).toBe(true); return result.data;
    };
    const send = async (sessionID: string, requestID: string, text = requestID + '.txt') => {
        const result = await f.call('sessions.send', { requestID, sessionID, text }); expect(result.ok).toBe(true); return result.data;
    };
    const release = (id: string) => { const t = f.worker.queue.tasks().find(t => t.requestID === id)!; writeFileSync(join(root, 'sessions', t.sessionID, 'release-' + t.seq), ''); };
    const tick = () => f.worker.scheduler.tick();
    const state = (id: string) => f.worker.queue.tasks().find(t => t.requestID === id)?.state;
    return { ...f, root, repo, create, send, release, tick, state };
}
afterEach(async () => {
    for (const p of dispatchers.splice(0)) if (p.exitCode === null && p.signalCode === null) { p.kill('SIGKILL'); await once(p, 'exit'); }
    for (const root of roots.splice(0)) {
        const f = fixtureWorker(root);
        for (const s of f.sessions()) { try { process.kill(-s.metadata.hostPid, 'SIGKILL'); } catch(e) { if ((e as any).code !== 'ESRCH') throw e; } }
        await new Promise(r => setTimeout(r, 40)); rmSync(root, { recursive: true, force: true });
    }
});

describe('durable machine queue with actual Git worktrees and session processes', () => {
    it('returns Owner coverage for the exact new worktree and preserves a confirmed create when the Owner is offline', async () => {
        const lookup = vi.fn<NonNullable<Parameters<typeof fixtureWorker>[4]>>().mockResolvedValueOnce('automatic')
            .mockRejectedValueOnce(new Error('offline'));
        const f = setup(2, lookup);
        const created = await f.create('new-worktree');
        expect(created.execution.reclaimPolicy).toBe('automatic');
        expect(lookup).toHaveBeenCalledWith({ machineID: 'machine', projectID: 'project', grantID: 'grant-a' });
        const replay = await f.call('requests.get', { requestID: 'new-worktree' });
        expect(replay.data).toMatchObject({ sessionID: created.sessionID, execution: { directory: created.execution.directory, reclaimPolicy: 'unknown' } });
        expect((await f.create('shared-checkout', { mode: 'legacy' })).execution.reclaimPolicy).toBeUndefined();
        expect(lookup).toHaveBeenCalledTimes(2);
    });
    it('runs two distinct worktrees; third waits and auto-starts; main remains byte-for-byte unchanged', async () => {
        const f = setup(), before = git(f.repo, 'status', '--porcelain=v1'), base = git(f.repo, 'rev-parse', 'HEAD');
        writeFileSync(join(f.repo, 'user-dirty'), 'preserve');
        const a = await f.create('a'), b = await f.create('b'), c = await f.create('c');
        expect(new Set([a.execution.directory,b.execution.directory,c.execution.directory]).size).toBe(3);
        expect(f.worker.queue.tasks()).toHaveLength(0); // create never executes instructions
        await f.send(a.sessionID,'one'); await f.send(b.sessionID,'two'); const queued = await f.send(c.sessionID,'three');
        expect(queued.state).toBe('queued'); expect(queued.seq).toBeUndefined();
        await f.tick(); expect(f.state('one')).toBe('running'); expect(f.state('two')).toBe('running'); expect(f.state('three')).toBe('queued');
        await until(() => f.messages(a.sessionID).length >= 2 && f.messages(b.sessionID).length >= 2);
        f.release('one'); await until(() => existsSync(join(a.execution.directory, 'one.txt')));
        await until(async () => { await f.tick(); return f.state('three') === 'running'; });
        f.release('two'); f.release('three');
        await until(async () => { await f.tick(); return f.worker.queue.tasks().every(t => t.state === 'completed'); });
        expect(git(f.repo,'rev-parse','HEAD')).toBe(base); expect(readFileSync(join(f.repo,'user-dirty'),'utf8')).toBe('preserve');
        expect(git(f.repo,'status','--porcelain=v1')).toBe('?? user-dirty'); expect(before).toBe('');
        for (const [w,file] of [[a,'one.txt'],[b,'two.txt'],[c,'three.txt']] as const) { expect(existsSync(join(w.execution.directory,file))).toBe(true); expect(git(w.execution.directory,'rev-parse','HEAD')).not.toBe(base); }
    }, 30000);
    it('serializes the same service while unrelated resources bypass its waiter; session follow-ups never steer', async () => {
        const f=setup(3), a=await f.create('a',{mode:'worktree',resources:['service:relay']}), b=await f.create('b',{mode:'worktree',resources:['service:relay']}), c=await f.create('c',{mode:'worktree',resources:['service:other']});
        await f.send(a.sessionID,'one'); await f.send(b.sessionID,'two'); await f.send(c.sessionID,'three'); await f.send(a.sessionID,'four'); await f.tick();
        expect(f.state('two')).toBe('waiting-resource');expect(f.state('three')).toBe('running'); expect(f.state('four')).toBe('waiting-resource');
        expect(f.messages(a.sessionID).filter(m=>m.localId)).toHaveLength(1);
        await until(()=>f.messages(a.sessionID).length>=2);f.release('one');
        await until(async()=>{await f.tick();return f.state('two')==='running';});expect(f.state('four')).toBe('waiting-resource');
        await until(()=>f.messages(b.sessionID).length>=2);f.release('two');
        await until(async()=>{await f.tick();return f.state('four')==='running';});
    },30000);
    it('deduplicates accepted and lost responses, rejects content conflicts, and cancels queued without stopping the active turn', async()=>{
        const f=setup(),a=await f.create('a');const first=await f.send(a.sessionID,'one');const duplicate=await f.send(a.sessionID,'one'); expect(duplicate.queueID).toBe(first.queueID);
        await expect(f.call('sessions.send',{sessionID:a.sessionID,requestID:'one',text:'different'})).rejects.toThrow('REQUEST_ID_CONFLICT');
        await f.tick(); await f.send(a.sessionID,'two');
        const cancel=await f.call('sessions.cancel',{sessionID:a.sessionID,requestID:'cancel',sendRequestID:'two'});expect(cancel.data.state).toBe('cancelled');expect(f.state('one')).toBe('running');expect(f.state('two')).toBe('cancelled');
        expect((await f.call('requests.get',{requestID:'one'})).data.seq).toBeGreaterThan(0);
        expect(f.messages(a.sessionID).filter(m=>m.localId)).toHaveLength(1);
        await f.call('sessions.cancel',{sessionID:a.sessionID,requestID:'cancel-running',sendRequestID:'one'});expect(f.state('one')).toBe('canceling');
        await until(async()=>{await f.tick();return f.state('one')==='cancelled';});
    });
    it('guards queued-only cancellation atomically from a same-session turn that already dispatched', async () => {
        const f = setup(), session = await f.create('queued-only');
        await f.send(session.sessionID, 'first');
        await f.tick();
        await f.send(session.sessionID, 'second');
        const cancel = { sessionID: session.sessionID, requestID: 'panel-cancel', sendRequestID: 'second', queuedOnly: true };
        const [a, b] = await Promise.all([f.call('sessions.cancel', cancel), f.call('sessions.cancel', cancel)]);
        expect(a.data.executionState).toBe('cancelled');
        expect(b.data.executionState).toBe('cancelled');
        await expect(f.call('sessions.cancel', { ...cancel, requestID: 'wrong-phase', sendRequestID: 'first' }))
            .rejects.toThrow('TASK_NO_LONGER_QUEUED');
        await expect(f.call('sessions.cancel', { ...cancel, requestID: 'no-target', sendRequestID: undefined }))
            .rejects.toThrow();
        const original = await f.call('requests.get', {requestID: 'second'});
        expect(original.data).toMatchObject({sessionID: session.sessionID, requestID: 'second', executionState: 'cancelled'});
        expect(f.state('first')).toBe('running');
        expect(f.messages(session.sessionID).filter(m => m.localId)).toHaveLength(1);
    });
    it('rechecks revoked grants before running, retains dirty/failed worktrees, and validates concurrency',async()=>{
        const f=setup(),a=await f.create('a');await f.send(a.sessionID,'one');const g=JSON.parse(readFileSync(join(f.root,'grants.json'),'utf8'));g['grant-a'].state='revoked';writeFileSync(join(f.root,'grants.json'),JSON.stringify(g));
        await f.tick();expect(f.state('one')).toBe('failed');expect(f.messages(a.sessionID)).toHaveLength(0);
        writeFileSync(join(a.execution.directory,'dirty'),'keep');expect(()=>cleanCompletedWorkspace(f.worker.queue, f.worker.queue.workspaces('grant-a')[0].id)).toThrow('WORKTREE_LIFECYCLE_POLICY_REQUIRED');
        expect(readFileSync(join(a.execution.directory,'dirty'),'utf8')).toBe('keep');expect(()=>new TaskQueue(join(f.root,'bad'),0)).toThrow('INVALID_CONCURRENCY');expect(()=>new TaskQueue(join(f.root,'invalid'),1.5)).toThrow('INVALID_CONCURRENCY');expect(()=>new TaskQueue(join(f.root,'queue'),3)).toThrow('QUEUE_CONFIGURATION_CHANGED');
    });
    it('holds a single cross-Dot/process ceiling and reconnects running processes after real scheduler SIGKILL',async()=>{
        const f=setup(),a=await f.create('a'),b=await f.create('b'),c=await f.create('c');await f.send(a.sessionID,'one');await f.send(b.sessionID,'two');await f.send(c.sessionID,'three');
        const harness=join(import.meta.dirname,'fixtures/parallelTaskHarness.ts');
        const start=async()=>{const p=spawn(process.execPath,['--import','tsx',harness,'--dispatch',f.root],{stdio:['ignore','ignore','pipe','ipc']});dispatchers.push(p);await new Promise<void>((resolve,reject)=>{p.on('message',(m:any)=>{if(m.ready)resolve();if(m.error)reject(Error(m.error));});p.on('exit',()=>reject(Error('dispatcher_exit')));});return p;};
        const p=await start(),q=await start();await until(()=>f.state('one')==='running'&&f.state('two')==='running');expect(f.state('three')).toBe('queued');
        p.kill('SIGKILL');await once(p,'exit');q.kill('SIGKILL');await once(q,'exit');
        expect(f.sessions().filter(s=>f.transport&&s.active)).toHaveLength(3);
        await start();await until(()=>f.messages(a.sessionID).length>=2);f.release('one');
        await until(()=>f.state('three')==='running');expect(f.messages(a.sessionID).filter(m=>m.localId)).toHaveLength(1);
        const other=fixtureWorker(f.root,'grant-b');const r=await other.call('tasks.create',{requestID:'other-create',machineID:'machine',projectID:'project',execution:{mode:'worktree'}});await other.call('sessions.send',{requestID:'other-send',sessionID:r.data.sessionID,text:'other.txt'});
        await new Promise(r=>setTimeout(r,150));expect(f.worker.queue.tasks().filter(t=>t.state==='running')).toHaveLength(2);expect(f.worker.queue.tasks().find(t=>t.requestID==='other-send')?.state).toBe('queued');
    },30000);
});


it.each(['current owner', 'previous owner'])('releases a failed turn after a later turn completes under the %s', async owner => {
    const f = setup();
    const session = await f.create('session');
    await f.send(session.sessionID, 'failed', 'missing-directory/failed.txt');
    await f.tick();
    f.release('failed');
    await until(async () => { await f.tick(); return f.state('failed') === 'blocked'; });
    const blocked = (await f.call('requests.get', { requestID: 'failed' })).data;
    expect(blocked).toMatchObject({ queueReason: 'turn_ended_process_unconfirmed', turnID: expect.any(String) });
    const accepted = await f.send(session.sessionID, 'follow-up');

    const liveSession = f.sessions().find(s => s.id === session.sessionID)!;
    const restarted = owner === 'previous owner';
    const current = restarted ? fixtureWorker(f.root) : f;
    if (restarted) {
        expect(current.worker.processProofs.verify(liveSession)).toBe(true);
        const rpc = current.transport.rpc;
        current.transport.rpc = (machine, input, grant) => input.operation === 'status' && input.sessionID === session.sessionID
            ? Promise.resolve({ version: 1, process: 'unknown' }) : rpc(machine, input, grant);
    }
    const tick = () => current.worker.scheduler.tick();
    const receipt = async (requestID: string) => (await current.call('requests.get', { requestID })).data;
    await tick();
    expect(await receipt('follow-up')).toMatchObject({ queueReason: 'session_turn', executionDispatched: false });

    const later = await f.transport.send(liveSession, 'external-input', 'later.txt');
    await until(() => f.messages(session.sessionID).some(m => m.content?.content?.turn === `turn${later.seq}`));
    await tick();
    expect(await receipt('follow-up')).toMatchObject({ queueReason: 'session_turn', executionDispatched: false });

    writeFileSync(join(f.root, 'sessions', session.sessionID, `release-${later.seq}`), '');
    await until(() => f.messages(session.sessionID).some(m => m.content?.content?.turn === `turn${later.seq}`
        && m.content.content.ev?.t === 'turn-end'));
    await tick();

    const failed = await receipt('failed');
    expect(failed).toMatchObject({ executionState: 'failed', executionDispatched: true, turnID: blocked.turnID, seq: blocked.seq });
    expect(failed).not.toHaveProperty('process');
    const resumed = await receipt('follow-up');
    expect(resumed).toMatchObject({ queueID: accepted.queueID, sessionID: session.sessionID, executionState: 'running' });
    await tick();
    expect(f.messages(session.sessionID).filter(m => m.localId).map(m => m.seq)).toEqual([failed.seq, later.seq, resumed.seq]);
    expect(f.sessions().find(s => s.id === session.sessionID)?.metadata.hostPid).toBe(liveSession.metadata.hostPid);
});

it.each(['native', 'different thread', 'pending input', 'permission prompt'])('uses %s evidence to gate a Dot continuation after a quota failure', async evidence => {
    const f = setup();
    const { sessionID } = await f.create('session');
    const sessions = f.transport.sessions;
    f.transport.sessions = async (...args) => {
        const page = await sessions(...args);
        for (const s of page.sessions.filter(s => s.id === sessionID)) {
            s.metadata = { ...s.metadata as object, codexThreadId: 'codex-thread' };
            if (evidence === 'permission prompt') s.agentState = { requests: { approval: {} } };
        }
        return page;
    };
    const messages = f.transport.messages;
    f.transport.messages = async (session, cursor, limit) => {
        const page = await messages(session, cursor, limit);
        if (session.id === sessionID) {
            for (const row of page.messages) {
                const body = (row.content as { content?: { id?: string; turn?: string; ev?: { status?: string; errorCode?: string } } }).content;
                if (body?.ev?.status !== 'failed') continue;
                body.id = `${evidence === 'different thread' ? 'other-thread' : 'codex-thread'}:${body.turn}:end`;
                body.ev.errorCode = 'usageLimitExceeded';
            }
        }
        return page;
    };

    await f.send(sessionID, 'quota-failed', 'missing-directory/failure.txt');
    await f.tick();
    f.release('quota-failed');
    await until(async () => { await f.tick(); return f.state('quota-failed') === 'blocked'; });
    const readReceipt = async (requestID: string) => (await f.call('requests.get', { requestID })).data;
    const failure = await readReceipt('quota-failed');
    const inputCount = f.messages(sessionID).length;
    if (evidence === 'pending input') {
        appendFileSync(join(f.root, 'sessions', sessionID, 'events'), JSON.stringify({ id: 'manual', seq: inputCount + 1,
            content: { role: 'user', content: { type: 'text', text: 'manual input before a turn starts' } } }) + '\n');
    }
    const followup = await f.send(sessionID, 'continue');
    await f.tick();
    if (evidence !== 'native') {
        await f.tick();
        expect(await readReceipt('continue')).toMatchObject({ queueID: followup.queueID, executionDispatched: false });
        expect(f.state('quota-failed')).toBe('blocked');
        return;
    }
    const accepted = await readReceipt('continue');
    expect(accepted).toMatchObject({ queueID: followup.queueID, sessionID, executionState: 'running', seq: expect.any(Number) });
    expect(await readReceipt('quota-failed')).toMatchObject({ executionState: 'failed', seq: failure.seq, turnID: failure.turnID });
    f.release('continue');
    await until(async () => { await f.tick(); return f.state('continue') === 'completed'; });
    const completed = await readReceipt('continue');
    expect(completed.turnID).not.toBe(failure.turnID);
    expect((await f.call('sessions.result', { sessionID, turnID: completed.turnID, cursor: accepted.seq })).data)
        .toMatchObject({ ready: true, outcome: 'completed', turnID: completed.turnID });
    expect(f.messages(sessionID).filter(m => m.localId).map(m => m.seq)).toEqual([failure.seq, accepted.seq]);
});

it('keeps distinct Worker owners separate while sharing the machine ceiling',async()=>{
    const f=setup(),g=JSON.parse(readFileSync(join(f.root,'grants.json'),'utf8'));g['grant-b'].workerID='worker-b';writeFileSync(join(f.root,'grants.json'),JSON.stringify(g));
    const other=fixtureWorker(f.root,'grant-b','worker-b'),a=await f.create('a');await f.send(a.sessionID,'one');
    const b=await other.call('tasks.create',{requestID:'b',machineID:'machine',projectID:'project',execution:{mode:'worktree'}});
    await other.call('sessions.send',{requestID:'two',sessionID:b.data.sessionID,text:'two.txt'});await f.tick();
    expect(f.state('two')).toBe('queued');await other.worker.scheduler.tick();expect(f.state('one')).toBe('running');expect(f.state('two')).toBe('running');
    const c=await f.create('c');await f.send(c.sessionID,'three');await Promise.all([f.tick(),other.worker.scheduler.tick()]);expect(f.state('three')).toBe('queued');
});

// Intercept the fresh grant check between the durable core claim and Relay.
function atFinalAuthorization(f: ReturnType<typeof setup>, action: () => Promise<void>) {
    const { registration } = JSON.parse(readFileSync(join(f.root, 'config.json'), 'utf8'));
    const directory = join(f.root, 'worker');
    const journal = new Journal(join(directory, hash('client-a\ngrant-a')));
    const worker = new ScopedWorker(registration, f.transport, directory, async () => f.grant('grant-a'),
        Date.now, undefined, async id => {
            if (journal.get('first')?.state === 'unknown') await action();
            return f.grant(id);
        }, join(f.root, 'queue'));
    return { worker, journal };
}

it.each(['INVALID_PROOF', 'CONTROL_UNAVAILABLE_OR_UNKNOWN', 'GRANT_REVOKED'])(
    'keeps a final authorization failure (%s) before dispatch and recovers only an eligible original send', async code => {
        const f = setup(), { sessionID } = await f.create('create', { mode: 'legacy' });
        const { queueID } = await f.send(sessionID, 'first');
        const send = vi.spyOn(f.transport, 'send');
        const { worker, journal } = atFinalAuthorization(f, async () => { throw new ApiError(code, code === 'CONTROL_UNAVAILABLE_OR_UNKNOWN' ? 503 : 403); });
        await worker.scheduler.tick();
        expect(journal.get('first')).toMatchObject({ state: 'unknown', sessionID });
        expect(send).not.toHaveBeenCalled();
        const receipt = () => f.call('requests.get', { requestID: 'first' }).then(reply => reply.data);
        const revoked = code === 'GRANT_REVOKED';
        expect(await receipt()).toMatchObject({ queueID, executionDispatched: false, executionState: revoked ? 'failed' : 'queued',
            queueReason: revoked ? 'authorization_revoked' : 'execution_unavailable:' + code });
        const restarted = fixtureWorker(f.root);
        restarted.transport.send = f.transport.send;
        if (!revoked) restarted.worker.queue.update(queueID, task => { delete task.notBefore; });
        await Promise.all([f.tick(), restarted.worker.scheduler.tick()]);
        expect((await f.send(sessionID, 'first')).queueID).toBe(queueID);
        expect(await receipt()).toMatchObject({ queueID, executionDispatched: !revoked, executionState: revoked ? 'failed' : 'running' });
        expect(send).toHaveBeenCalledTimes(revoked ? 0 : 1);
        expect(f.messages(sessionID).filter(row => row.localId)).toHaveLength(revoked ? 0 : 1);
        if (!revoked) expect(journal.get('first')).toMatchObject({ state: 'submitted', seq: 1 });
    });

it('lets a targeted cancellation win during final authorization without sending or stopping a session', async () => {
    const f = setup(), { sessionID } = await f.create('create', { mode: 'legacy' });
    await f.send(sessionID, 'first');
    const peer = fixtureWorker(f.root);
    const { worker } = atFinalAuthorization(f, async () => {
        await peer.call('sessions.cancel', { sessionID, requestID: 'cancel', sendRequestID: 'first', queuedOnly: true });
    });
    await worker.scheduler.tick();
    await peer.worker.scheduler.tick();
    expect((await f.call('requests.get', { requestID: 'first' })).data).toMatchObject({ executionDispatched: false, executionState: 'cancelled' });
    expect(f.messages(sessionID)).toHaveLength(0);
    expect(peer.state(sessionID)).toBe('running');
});

it('persists dispatch before transport and never retries a missing delivery on an empty session', async () => {
    const f = setup(), { sessionID } = await f.create('create', { mode: 'legacy' });
    const { queueID } = await f.send(sessionID, 'first');
    const peer = fixtureWorker(f.root);
    let committed: boolean | undefined;
    const send = vi.spyOn(f.transport, 'send').mockImplementation(async () => {
        committed = peer.worker.queue.taskByRequest('grant-a', 'first')?.dispatched;
        throw new ApiError('CONTROL_UNAVAILABLE_OR_UNKNOWN', 503);
    });
    peer.transport.send = f.transport.send;
    await f.tick();
    expect(committed).toBe(true);
    await peer.worker.scheduler.tick();
    await Promise.all([peer.worker.scheduler.tick(), f.tick()]);
    expect(await f.send(sessionID, 'first')).toMatchObject({ queueID, executionState: 'blocked',
        executionDispatched: true, queueReason: 'dispatch_receipt_unknown' });
    expect(f.messages(sessionID)).toHaveLength(0);
    expect(send).toHaveBeenCalledTimes(1);
});

it.each(['ACK', 'journal update'])('reconciles an actual persisted send after its %s is lost without duplicate process input', async loss => {
    const f = setup(), { sessionID } = await f.create('a');
    await f.send(sessionID, 'one');
    const send = vi.spyOn(f.transport, 'send');
    if (loss === 'ACK') writeFileSync(join(f.root, 'lose-ack'), '');
    const failingSave = loss === 'journal update' ? vi.spyOn(Journal.prototype, 'save').mockImplementationOnce(() => {
        throw Error('fixture_receipt_write_failed');
    }) : undefined;
    try { await f.tick(); } finally { failingSave?.mockRestore(); }
    expect(f.state('one')).toBe('blocked');
    const restarted = fixtureWorker(f.root);
    restarted.transport.send = f.transport.send;
    await restarted.worker.scheduler.tick();
    expect(f.state('one')).toBe('running');
    expect(f.messages(sessionID).filter(m => m.localId)).toHaveLength(1);
    await until(() => f.messages(sessionID).length >= 2);
    f.release('one');
    await until(async () => { await restarted.worker.scheduler.tick(); return f.state('one') === 'completed'; });
    expect(send).toHaveBeenCalledTimes(1);
});
it('recovers a genuinely killed dispatcher before its send boundary and fails stopped task processes without replay',async()=>{
    const f=setup(),a=await f.create('a');await f.send(a.sessionID,'one');
    const p=spawn(process.execPath,['--import','tsx',join(import.meta.dirname,'fixtures/parallelTaskHarness.ts'),'--claim-only',f.root],{stdio:['ignore','ignore','pipe','ipc']});dispatchers.push(p);
    await once(p,'message');expect(f.state('one')).toBe('preparing');p.kill('SIGKILL');await once(p,'exit');await f.tick();expect(f.state('one')).toBe('running');
    const session=f.sessions().find(s=>s.id===a.sessionID);process.kill(-session.metadata.hostPid,'SIGKILL');
    await until(async()=>{await f.tick();return f.state('one')==='failed';});expect(f.messages(a.sessionID).filter(m=>m.localId)).toHaveLength(1);
});

it('releases a stale later turn after confirmed exit and dispatches only the original waiter', async () => {
    const f = setup(), { sessionID } = await f.create('stale-turn', { mode: 'legacy' });
    const receipt = async (requestID: string) => (await f.call('requests.get', { requestID })).data;
    await f.send(sessionID, 'old', 'missing-directory/failure.txt');
    await f.tick();
    f.release('old');
    await until(() => f.messages(sessionID).some(m => m.content.content.ev?.status === 'failed'));
    const old = await receipt('old');
    const ghostSeq = f.messages(sessionID).length + 1;
    appendFileSync(join(f.root, 'sessions', sessionID, 'events'), JSON.stringify({
        id: 'stale-start', seq: ghostSeq,
        content: { role: 'session', content: { role: 'agent', turn: 'stale-child-turn', ev: { t: 'turn-start' } } },
    }) + '\n');
    const waiter = await f.send(sessionID, 'next');
    await f.tick();
    expect(await receipt('old')).toMatchObject({ executionState: 'blocked', queueReason: 'external_turn_running' });
    expect(await receipt('next')).toMatchObject({ queueID: waiter.queueID, queueReason: 'session_turn', executionDispatched: false });

    const [previous] = f.sessions();
    const rpc = f.transport.rpc;
    f.transport.rpc = async (machine, command, grant) => {
        const reply = await rpc(machine, command, grant);
        if (command.operation === 'status' && command.sessionID === sessionID && reply.process === 'running'
            && f.sessions()[0].metadata.hostPid === previous.metadata.hostPid) return { ...reply, process: 'unknown' };
        return reply;
    };
    await f.tick();
    expect(await receipt('next')).toMatchObject({ queueID: waiter.queueID, queueReason: 'session_turn', executionDispatched: false });

    process.kill(-previous.metadata.hostPid, 'SIGKILL');
    const [machine] = await f.transport.machines();
    await until(async () => (await f.transport.rpc(machine, { version: 1, operation: 'status', sessionID })).process === 'stopped');
    await f.tick();

    expect(await receipt('old')).toMatchObject({ executionState: 'failed', seq: old.seq, turnID: 'turn' + old.seq });
    const resumed = await receipt('next');
    expect(resumed).toMatchObject({ queueID: waiter.queueID, sessionID, executionState: 'running', executionDispatched: true });
    expect(resumed.seq).toBeGreaterThan(ghostSeq);
    expect(f.sessions()).toHaveLength(1);
    expect(f.sessions()[0].metadata.hostPid).not.toBe(previous.metadata.hostPid);
    f.release('next');
    await until(async () => { await f.tick(); return f.state('next') === 'completed'; });
    expect(f.messages(sessionID).filter(m => m.localId).map(m => m.seq)).toEqual([old.seq, resumed.seq]);
});

it('resumes an inactive session before delivering only the new request, even with an interrupted historical turn', async () => {
    const f = setup(), { sessionID } = await f.create('original');
    await f.send(sessionID, 'old');
    await f.tick();
    await until(() => f.messages(sessionID).length >= 2);
    const original = f.sessions().find(s => s.id === sessionID);
    process.kill(-original.metadata.hostPid, 'SIGKILL');
    await until(async () => { await f.tick(); return f.state('old') === 'failed'; });
    const history = f.messages(sessionID);
    const metadataFile = join(f.root, 'sessions', sessionID, 'metadata');
    writeFileSync(metadataFile, JSON.stringify({ ...original, active: false, metadata: { ...original.metadata, lifecycleState: undefined } }));
    // Before the owner reconnects, Relay knows the session is inactive but
    // only the local daemon can attest that the previous process exited.
    f.transport.localSessionStopped = id => id === sessionID && f.sessions()[0].metadata.hostPid === original.metadata.hostPid;
    const rpc = f.transport.rpc;
    f.transport.rpc = (machine, input, grant) => input.operation === 'status' && f.transport.localSessionStopped!(sessionID)
        ? Promise.resolve({ version: 1, process: 'unknown' }) : rpc(machine, input, grant);

    expect((await f.send(sessionID, 'new')).executionState).toBe('queued');
    await f.worker.tick();
    expect(f.state('new')).toBe('running');
    expect(f.sessions()).toHaveLength(1);
    const resumed = f.sessions()[0];
    expect(resumed.id).toBe(sessionID);
    expect(resumed.metadata.path).toBe(original.metadata.path);
    expect(resumed.metadata.hostPid).not.toBe(original.metadata.hostPid);
    await f.send(sessionID, 'new');
    f.release('new');
    await until(async () => { await f.worker.tick(); return f.state('new') === 'completed'; });
    const events = f.messages(sessionID);
    expect(events.slice(0, history.length)).toEqual(history);
    expect(events.filter(e => e.localId).map(e => e.content.content.text.split('\n\n【共享目录协作规则】',1)[0])).toEqual(['old.txt', 'new.txt']);
    expect(f.state('old')).toBe('failed');
});

it.each(['before-submit', 'after-enqueue'])('finishes a confirmed archived session %s without resume or delivery', async timing => {
    const f = setup(), { sessionID } = await f.create('original');
    await f.send(sessionID, 'old');
    await f.tick();
    await until(() => f.messages(sessionID).length >= 2);
    const original = f.sessions().find(s => s.id === sessionID);
    process.kill(-original.metadata.hostPid, 'SIGKILL');
    await until(async () => { await f.tick(); return f.state('old') === 'failed'; });
    const history = f.messages(sessionID);
    const metadataFile = join(f.root, 'sessions', sessionID, 'metadata');
    const archive = () => writeFileSync(metadataFile, JSON.stringify({ ...original, active: false,
        metadata: { ...original.metadata, lifecycleState: 'archived' } }));
    if (timing === 'before-submit') archive();
    const accepted = await f.send(sessionID, 'new');
    expect(accepted.executionState).toBe('queued');
    if (timing === 'after-enqueue') archive();
    await f.worker.tick();
    expect(f.state('new')).toBe('failed');
    const task = f.worker.queue.tasks().find(task => task.requestID === accepted.requestID);
    expect(task).toMatchObject({ state: 'failed', reason: 'session_archived', dispatched: false });
    expect(f.worker.queue.receipt(task!)).toMatchObject({ executionDispatched: false, queueReason: 'session_archived',
        recovery: '原会话已归档，本次未送达。' });
    expect(f.sessions()).toHaveLength(1);
    expect(f.sessions()[0].metadata.hostPid).toBe(original.metadata.hostPid);
    expect(f.messages(sessionID)).toEqual(history);
    await f.send(sessionID, 'new');
    await f.worker.tick();
    await f.worker.tick();
    expect(f.messages(sessionID)).toEqual(history);
    expect(f.state('new')).toBe('failed');
});

it('adopts old live turns atomically and reduces all pages instead of treating old running as current',async()=>{
    const f=setup(),machine=(await f.transport.machines())[0];
    const old:any=await f.transport.rpc(machine,{version:1,operation:'create',requestID:'legacy-session',directory:f.repo});
    const events=join(f.root,'sessions',old.sessionID,'events');
    const turn=(seq:number,state:string)=>({id:'m'+seq,seq,content:{role:'session',content:{role:'agent',turn:'old-turn',ev:state==='running'?{t:'turn-start'}:{t:'turn-end',status:state}}}});
    appendFileSync(events,JSON.stringify(turn(1,'running'))+'\n');
    const a=await f.create('a');await f.send(a.sessionID,'one');await f.worker.tick();
    expect(f.worker.queue.tasks().find(t=>t.legacy)?.state).toBe('running');expect(f.state('one')).toBe('running');
    for(let seq=2;seq<130;seq++)appendFileSync(events,JSON.stringify({id:'m'+seq,seq,content:{role:'unknown'}})+'\n');
    appendFileSync(events,JSON.stringify(turn(130,'completed'))+'\n');await f.worker.tick();
    expect(f.worker.queue.tasks().find(t=>t.legacy)?.state).toBe('completed');expect(f.state('one')).toBe('running');
    // The old session PID is still alive, but its ended turn holds no execution slot.
    expect(f.transport).toBeDefined();expect(f.sessions().find(s=>s.id===old.sessionID)).toBeDefined();
});
it('scopes an ordinary live legacy turn to its canonical repository instead of blocking unrelated projects',async()=>{
    const f=setup(),other=join(f.root,'other');mkdirSync(other);git(other,'init','-q');
    const old:any=await f.transport.rpc((await f.transport.machines())[0],{version:1,operation:'create',requestID:'ordinary-other',directory:other});
    appendFileSync(join(f.root,'sessions',old.sessionID,'events'),JSON.stringify({id:'m1',seq:1,content:{role:'session',content:{role:'agent',turn:'ordinary-turn',ev:{t:'turn-start'}}}})+'\n');
    const task=await f.create('new-project');await f.send(task.sessionID,'new-project-send');await f.worker.tick();
    const adopted=f.worker.queue.tasks().find(t=>t.legacy)!;
    expect(adopted.resources).toEqual([{key:'machine',mode:'shared'},{key:'repo:'+hash(join(other,'.git')),mode:'shared'},{key:'checkout-cooperative:'+hash(other),mode:'shared'},{key:'session:'+old.sessionID,mode:'exclusive'}]);
    expect(adopted.state).toBe('running');expect(f.state('new-project-send')).toBe('running');
});

for (const failure of [false, true]) it(`dispatches independent work while an older checkout history ${failure ? 'fails' : 'is held'}`, async () => {
    const f = setup(4), other = join(f.root, 'legacy-project'); mkdirSync(other); git(other, 'init', '-q');
    const old = await f.transport.rpc((await f.transport.machines())[0], { version: 1, operation: 'create', requestID: 'old-project-a', directory: other });
    const events = join(f.root, 'sessions', String(old.sessionID), 'events');
    for (let seq = 1; seq <= 101; seq++) appendFileSync(events, JSON.stringify({ id: `m${seq}`, seq, content: { role: 'unknown' } }) + '\n');
    const b = await f.create('independent-project-b', { mode: 'legacy' });
    await f.send(b.sessionID, 'independent-send');
    const rpc = f.transport.rpc;
    f.transport.rpc = async (machine, input) => input.operation === 'status' && input.sessionID === old.sessionID
        ? { version: 1, process: 'unknown' } : rpc(machine, input);
    let entered!: () => void, release!: () => void;
    const enteredPage = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const read = f.transport.messages;
    let attempts = 0;
    f.transport.messages = async (session, cursor, limit) => {
        if (session.id === old.sessionID && cursor === 100) {
            attempts++;
            entered();
            if (failure) throw Error('fixture_history_read_failed');
            await held;
        }
        return read(session, cursor, limit);
    };
    const round = f.worker.tick().catch(error => error);
    try {
        await enteredPage;
        const deadline = Date.now() + 2500;
        while (!f.messages(b.sessionID).some(m => m.content?.content?.ev?.t === 'turn-start') && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(f.state('independent-send'), 'B is durably sent before A resumes').toBe('running');
        expect(f.messages(b.sessionID).filter(m => m.localId)).toHaveLength(1);
        expect(f.messages(b.sessionID).filter(m => m.content?.content?.ev?.t === 'turn-start')).toHaveLength(1);
        expect(attempts).toBe(1);
        f.release('independent-send');
        await until(() => existsSync(join(f.repo, 'independent-send.txt')));
    } finally { release(); await round; }
}, 10000);

it('dispatches without reading the history of a stopped session whose checkout is gone', async () => {
    const f = setup(4);
    const checkout = join(f.root, 'retired-checkout');
    mkdirSync(checkout);
    const old = await f.transport.rpc((await f.transport.machines())[0], { version: 1, operation: 'create', requestID: 'retired-session', directory: checkout });
    rmSync(checkout, { recursive: true });
    const next = await f.create('ready-after-exit', { mode: 'legacy' });
    await f.send(next.sessionID, 'ready-after-exit-send');
    const rpc = f.transport.rpc, read = f.transport.messages;
    f.transport.rpc = async (machine, input) => input.operation === 'status' && input.sessionID === old.sessionID
        ? { version: 1, process: 'stopped' } : rpc(machine, input);
    let oldReads = 0;
    f.transport.messages = async (session, cursor, limit) => {
        if (session.id === old.sessionID) { oldReads++; throw Error('retired_history_unavailable'); }
        return read(session, cursor, limit);
    };

    await expect(f.worker.tick()).resolves.toBeUndefined();
    expect(oldReads).toBe(0);
    expect(f.state('ready-after-exit-send')).toBe('running');
    expect(f.messages(next.sessionID).filter(message => message.localId)).toHaveLength(1);
    f.release('ready-after-exit-send');
    await until(() => existsSync(join(f.repo, 'ready-after-exit-send.txt')));
});

it('dispatches after the last conflicting legacy check settles, within the same background round', async () => {
    const f = setup(4), machine = (await f.transport.machines())[0];
    const gates = new Map<string, { promise: Promise<void>; release: () => void }>();
    for (const requestID of ['older-one', 'older-two']) {
        const previous = await f.transport.rpc(machine, { version: 1, operation: 'create', requestID, directory: f.repo });
        let release!: () => void;
        const promise = new Promise<void>(resolve => { release = resolve; });
        gates.set(String(previous.sessionID), { promise, release });
    }
    const seedHistInteg = async (target: ReturnType<typeof setup>, requestID: string) => {
        const id = hash(`grant-a\n${requestID}`);
        const created: any = await target.transport.rpc((await target.transport.machines())[0], { version: 1, operation: 'create', requestID, directory: target.repo });
        const execution: Workspace['execution'] = { mode: 'integration', resources: [] };
        const ws: Workspace = {
            id, grantID: 'grant-a', projectID: 'project', root: target.repo, repository: join(target.repo, '.git'), cwd: target.repo,
            execution, fingerprint: hash(canonicalBody({ requestID, execution })), sessionID: created.sessionID,
            temporaryDirectory: join(target.root, 'queue', 'temporary', id), port: 20000 + target.worker.queue.workspaces('grant-a').length, stage: 'ready',
        };
        mkdirSync(ws.temporaryDirectory, { recursive: true });
        target.worker.queue.transaction(s => { s.workspaces.push(ws); });
        const g = target.grant('grant-a');
        new Journal(join(target.root, 'worker', hash(`${g.clientID}\n${g.id}`))).save({
            requestID, method: 'tasks.create', machineID: g.machineID, directory: target.repo,
            sessionID: ws.sessionID, fingerprint: ws.fingerprint, state: 'confirmed',
        });
        return { sessionID: ws.sessionID!, ws };
    };
    const next = await seedHistInteg(f, 'after-last-check');
    f.worker.queue.enqueue({
        requestID: 'after-last-check-send', grantID: 'grant-a', workerID: 'worker', sessionID: next.sessionID, workspaceID: next.ws.id,
        authorization: hash(canonicalBody(f.grant('grant-a'))), text: 'after-last-check-send.txt', resources: workspaceResources(next.ws, next.sessionID),
    });
    const read = f.transport.messages, entered = new Set<string>();
    f.transport.messages = async (session, cursor, limit) => {
        const gate = gates.get(session.id);
        if (gate) { entered.add(session.id); await gate.promise; }
        return read(session, cursor, limit);
    };
    const controller = new AbortController(), backgroundErrors: unknown[] = [];
    try {
        await f.worker.tick({ signal: controller.signal, onError: error => backgroundErrors.push(error) });
        await until(() => entered.size === 2);
        expect(f.state('after-last-check-send')).toBe('waiting-resource');
        const [first, last] = gates.values();
        first.release();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(f.state('after-last-check-send')).toBe('waiting-resource');
        expect(f.messages(next.sessionID)).toHaveLength(0);

        last.release();
        await until(() => f.state('after-last-check-send') === 'running');
        const inputs = f.messages(next.sessionID).filter(message => message.localId);
        expect(inputs).toHaveLength(1);
        expect(inputs[0].content.content.text).toContain('after-last-check-send.txt\n\n【Worker 执行环境】');
        expect(inputs[0].content.content.text).toContain(JSON.stringify(next.ws.cwd));
        expect(backgroundErrors).toEqual([]);
        f.release('after-last-check-send');
        await until(() => existsSync(join(f.repo, 'after-last-check-send.txt')));
    } finally {
        controller.abort();
        for (const gate of gates.values()) gate.release();
        await f.worker.drain();
    }
});

it('holds the checkout while another session on the same path is being checked', async () => {
    const f = setup(4);
    const old = await f.transport.rpc((await f.transport.machines())[0], { version: 1, operation: 'create', requestID: 'same-checkout-old', directory: f.repo });
    const bId = hash('grant-a\nsame-checkout-b');
    const bCreated: any = await f.transport.rpc((await f.transport.machines())[0], { version: 1, operation: 'create', requestID: 'same-checkout-b', directory: f.repo });
    const bWs: Workspace = {
        id: bId, grantID: 'grant-a', projectID: 'project', root: f.repo, repository: join(f.repo, '.git'), cwd: f.repo,
        execution: { mode: 'integration', resources: [] }, fingerprint: hash('same-checkout-b'), sessionID: bCreated.sessionID,
        temporaryDirectory: join(f.root, 'queue', 'temporary', bId), port: 20000 + f.worker.queue.workspaces('grant-a').length, stage: 'ready',
    };
    mkdirSync(bWs.temporaryDirectory, { recursive: true });
    f.worker.queue.transaction(s => { s.workspaces.push(bWs); });
    const bg = f.grant('grant-a');
    new Journal(join(f.root, 'worker', hash(`${bg.clientID}\n${bg.id}`))).save({
        requestID: 'same-checkout-b', method: 'tasks.create', machineID: bg.machineID, directory: f.repo,
        sessionID: bWs.sessionID, fingerprint: bWs.fingerprint, state: 'confirmed',
    });
    const b = { sessionID: bWs.sessionID! };
    f.worker.queue.enqueue({
        requestID: 'waiting-b', grantID: 'grant-a', workerID: 'worker', sessionID: b.sessionID, workspaceID: bWs.id,
        authorization: hash(canonicalBody(f.grant('grant-a'))), text: 'waiting-b.txt', resources: workspaceResources(bWs, b.sessionID),
    });
    let release!: () => void, entered = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    const read = f.transport.messages;
    f.transport.messages = async (session, cursor, limit) => {
        if (session.id === old.sessionID) { entered = true; await held; }
        return read(session, cursor, limit);
    };
    const round = f.worker.tick();
    try {
        await until(() => entered && f.state('waiting-b') === 'waiting-resource');
        const info = (await f.call('requests.get', {requestID:'waiting-b'})).data;
        expect(info).toMatchObject({ queueReason: 'legacy_observation', execution: {directory:f.repo} });
        expect(info.recovery).toContain(f.repo);
        expect(info.recovery).not.toContain(old.sessionID);
        expect(f.messages(b.sessionID)).toHaveLength(0);
    } finally { release(); await round; }
    expect(f.messages(b.sessionID).filter(m => m.localId)).toHaveLength(1);
});

function candidateFixture(f: ReturnType<typeof setup>) {
    const configPath = join(f.root, 'config.json'), config = JSON.parse(readFileSync(configPath, 'utf8'));
    const turnModule = join(f.root, 'candidate-turn.cjs');
    writeFileSync(turnModule, `const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path');
const repo = ${JSON.stringify(f.repo)};
module.exports = (instruction, cwd) => {
    if (instruction.startsWith('inspect objects')) {
        const oid = /绑定的提交 ([a-f0-9]+)/.exec(instruction)[1];
        const git = (...args) => cp.execFileSync('git', ['--git-dir='+path.join(repo,'.git'), ...args], {cwd, encoding:'utf8'});
        const files = git('ls-tree','--name-only','-r',oid), diff = git('show','--format=','--no-ext-diff',oid,'--','baseline');
        return JSON.stringify({oid,files,diff,blob:git('cat-file','blob',oid+':baseline')});
    }
    if (instruction.startsWith('write candidate')) { fs.writeFileSync(path.join(cwd,'new.txt'),'candidate bytes');return 'written'; }
    if (instruction.startsWith('read candidate')) return fs.readFileSync(path.join(cwd,'new.txt'),'utf8');
    if (instruction.startsWith('isolated test')) {
        const command = 'node --test candidate.test.cjs';
        const result = cp.spawnSync(process.execPath,['--test','candidate.test.cjs'],{cwd,encoding:'utf8'});
        if (instruction.startsWith('isolated test with artifacts')) fs.writeFileSync(path.join(cwd,'kept.log'),'test evidence');
        return {text: result.stdout, events:[{t:'tool-call-start',call:'test-one',name:'CodexBash',args:{command,cwd}},
            {t:'tool-call-end',call:'test-one',exitCode:result.status}]};
    }
    return null;
};`);
    config.fixture = { turnModule, catalog: { version: 1, defaultAgent: 'codex', agents: [{ agent: 'codex', models: ['fixture-model'],
        permissionModes: ['default', 'read-only'], efforts: [], defaultModel: 'fixture-model', defaultPermissionMode: 'default', defaultEffort: '' }] } };
    config.registration.launchOptions = { version: 1, agents: [{ agent: 'codex', models: ['fixture-model'], permissionModes: ['default', 'read-only'] }] };
    writeFileSync(configPath, JSON.stringify(config));
    const scope = fixtureWorker(f.root);
    const seedHistorical = async (requestID: string, execution: Workspace['execution'], options?: Record<string, unknown>) => {
        const id = hash(`grant-a\n${requestID}`);
        const tempDir = join(f.root, 'queue', 'temporary', id);
        mkdirSync(tempDir, { recursive: true });
        let cwd = f.repo, baseCommit: string | undefined, candidateTree: string | undefined;
        const candidate = execution.candidate;
        if (candidate?.kind === 'commit') {
            if (git(f.repo, 'cat-file', '-t', candidate.commit) !== 'commit') throw new ApiError('CANDIDATE_UNAVAILABLE', 409);
            cwd = tempDir; baseCommit = candidate.commit;
            candidateTree = git(f.repo, 'rev-parse', `${candidate.commit}^{tree}`);
        } else if (candidate?.kind === 'test') {
            cwd = join(f.root, 'queue', 'worktrees', id); baseCommit = candidate.commit;
            candidateTree = git(f.repo, 'rev-parse', `${candidate.commit}^{tree}`);
            mkdirSync(join(f.root, 'queue', 'worktrees'), { recursive: true });
            git(f.repo, 'worktree', 'add', '--detach', cwd, candidate.commit);
        } else if (candidate?.kind === 'checkout') {
            const srcTask = scope.worker.queue.tasks().find(t => t.requestID === candidate.requestID);
            cwd = scope.worker.queue.workspaces('grant-a').find(w => w.id === srcTask?.workspaceID)!.cwd;
        }
        const created: any = await scope.transport.rpc((await scope.transport.machines())[0], {
            version: 1, operation: 'create', requestID, directory: cwd,
        });
        const ws: Workspace = {
            id, grantID: 'grant-a', projectID: 'project', root: f.repo, repository: join(f.repo, '.git'), cwd,
            baseCommit, candidateTree, execution, fingerprint: hash(canonicalBody({ requestID, execution })),
            sessionID: created.sessionID, options,
            resolvedOptions: { agent: 'codex', model: 'fixture-model', permissionMode: options?.permissionMode ?? 'default', effort: '' },
            temporaryDirectory: tempDir, port: 20000 + scope.worker.queue.workspaces('grant-a').length, stage: 'ready',
        };
        scope.worker.queue.transaction(s => { s.workspaces.push(ws); });
        const g = scope.grant('grant-a');
        new Journal(join(f.root, 'worker', hash(`${g.clientID}\n${g.id}`))).save({
            requestID, method: 'tasks.create', machineID: g.machineID, directory: cwd,
            sessionID: ws.sessionID, fingerprint: ws.fingerprint, state: 'confirmed',
        });
        return {
            sessionID: ws.sessionID!,
            execution: {
                mode: ws.execution.mode, directory: ws.cwd,
                candidateCommit: candidate && candidate.kind !== 'checkout' ? candidate.commit : undefined,
                candidateTree, checkoutDigest: candidate?.kind === 'checkout' ? candidate.digest : undefined,
            },
        };
    };
    const createReview = async (requestID: string, candidate: any) => {
        if (!candidate) {
            const rejected = await scope.call('tasks.create', { requestID, machineID: 'machine', projectID: 'project',
                options: { permissionMode: 'read-only' }, execution: { mode: 'read-only' } });
            throw new ApiError(rejected.error.code, 409);
        }
        let exists = true;
        if (candidate.kind === 'commit') {
            try { git(f.repo, 'cat-file', '-e', `${candidate.commit}^{commit}`); } catch { exists = false; }
        }
        if (!exists) throw new ApiError('CANDIDATE_UNAVAILABLE', 409);
        return seedHistorical(requestID, { mode: 'read-only', candidate, resources: [] }, { permissionMode: 'read-only' });
    };
    const gitState = () => ({ worktrees: git(f.repo,'worktree','list','--porcelain'), branches: git(f.repo,'for-each-ref','refs/heads','--format=%(refname) %(objectname)') });
    const send = async (sessionID: string, requestID: string, text: string) => {
        const ws = scope.worker.queue.workspaces('grant-a').find(w => w.sessionID === sessionID);
        if (ws && (ws.execution.mode === 'read-only' || ws.execution.handoff)) {
            return scope.worker.queue.enqueue({
                requestID, grantID: 'grant-a', workerID: 'worker', sessionID, workspaceID: ws.id,
                authorization: hash(canonicalBody(scope.grant('grant-a'))), text, resources: workspaceResources(ws, sessionID),
            });
        }
        return scope.call('sessions.send',{sessionID,requestID,text});
    };
    const tick = () => scope.worker.tick();
    const receipt = async (requestID: string) => (await scope.call('requests.get', {requestID})).data;
    const finish = async (id: string, sessionID: string) => {
        f.release(id);
        await until(() => scope.messages(sessionID).some(m => m.content?.content?.ev?.t === 'turn-end'));
        await tick();
        return scope.messages(sessionID).find(m => m.content?.content?.ev?.t === 'text')?.content.content.ev.text;
    };
    return { ...scope, seedHistorical, createReview, send, tick, receipt, finish, gitState };
}

it('reviews an exact historic commit, tree, diff and blob without changing Git worktrees or branches', async () => {
    const f = setup(), a = candidateFixture(f), baseCommit = git(f.repo, 'rev-parse', 'HEAD');
    writeFileSync(join(f.repo,'baseline'),'fixed candidate\n');git(f.repo,'commit','-qam','candidate');
    const commit = git(f.repo,'rev-parse','HEAD'), tree = git(f.repo,'rev-parse','HEAD^{tree}');
    writeFileSync(join(f.repo,'baseline'),'unrelated HEAD\n');git(f.repo,'commit','-qam','current');
    writeFileSync(join(f.repo,'uncommitted'),'existing work');
    const before = a.gitState();
    await expect(a.createReview('unknown-commit', {kind:'commit',commit:'a'.repeat(40)})).rejects.toThrow('CANDIDATE_UNAVAILABLE');
    await expect(a.createReview('no-commit', undefined)).rejects.toThrow('READ_ONLY_MODE_RETIRED_USE_ORDINARY_DISPATCH');
    const review = await a.createReview('pinned-review', {kind:'commit',commit,baseCommit});
    expect(review.execution).toMatchObject({candidateCommit:commit,candidateTree:tree});
    expect(review.execution.directory).not.toBe(f.repo);
    await a.send(review.sessionID,'pinned-read','inspect objects');await a.tick();
    const proof = JSON.parse(await a.finish('pinned-read',review.sessionID));
    expect(proof).toMatchObject({oid:commit,files:'baseline\n',blob:'fixed candidate\n'});
    expect(proof.diff).toContain('+fixed candidate');
    expect(a.gitState()).toEqual(before);
    expect(readFileSync(join(f.repo,'uncommitted'),'utf8')).toBe('existing work');
});

for (const changed of [false, true]) it(`hands the original checkout to an independent reviewer${changed ? ' and refuses changed bytes' : ' including an untracked file'}`, async () => {
    const f = setup(3), a = candidateFixture(f), before = a.gitState();
    const source = await a.seedHistorical('source', { mode: 'legacy', handoff: true, resources: [] });
    const writer = (await a.call('tasks.create',{requestID:'writer',machineID:'machine',projectID:'project'})).data;
    await a.send(source.sessionID,'source-send','write candidate');await a.tick();
    await a.send(writer.sessionID,'waiting-write','parallel.txt');
    expect(await a.finish('source-send',source.sessionID)).toBe('written');
    const proof = await a.receipt('source-send');
    expect(proof.executionState).toBe('completed');
    expect(proof.execution.checkoutDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect((await a.receipt('waiting-write')).recovery).toContain(source.sessionID);
    const review = await a.createReview('review',{kind:'checkout',requestID:'source-send',digest:proof.execution.checkoutDigest});
    expect(review.sessionID).not.toBe(source.sessionID);
    expect(review.execution.directory).toBe(f.repo);
    if (changed) writeFileSync(join(f.repo,'new.txt'),'changed after launch');
    await a.send(review.sessionID,'review-send','read candidate');await a.tick();
    if (changed) {
        expect(await a.receipt('review-send')).toMatchObject({ executionState:'failed', queueReason:'CANDIDATE_CHANGED', executionDispatched:false });
        expect(a.messages(review.sessionID)).toHaveLength(0);
    } else {
        expect((await a.receipt('waiting-write')).queueReason).toBe('candidate_review');
        expect(a.messages(writer.sessionID)).toHaveLength(0);
        expect(await a.finish('review-send',review.sessionID)).toBe('candidate bytes');
    }
    await until(async () => { await a.tick(); return f.state('waiting-write') === 'running'; });
    expect(a.messages(writer.sessionID).filter(m=>m.localId)).toHaveLength(1);
    expect(a.gitState()).toEqual(before);
});

it('releases a completed handoff through its original targeted cancel receipt', async () => {
    const f = setup(3), a = candidateFixture(f);
    const source = await a.seedHistorical('source', { mode: 'legacy', handoff: true, resources: [] });
    const writer = (await a.call('tasks.create',{requestID:'writer',machineID:'machine',projectID:'project'})).data;
    await a.send(source.sessionID,'source-send','write candidate');await a.tick();await a.finish('source-send',source.sessionID);
    await a.send(writer.sessionID,'waiting-write','parallel.txt');await a.tick();
    expect((await a.receipt('waiting-write')).queueReason).toBe('candidate_review');
    const release = { sessionID:source.sessionID,requestID:'release-candidate',sendRequestID:'source-send' };
    for (let retry=0;retry<2;retry++) expect((await a.call('sessions.cancel',release)).data.state).toBe('cancelled');
    expect(await a.receipt('source-send')).toMatchObject({ executionState:'completed',execution:{reviewPending:false} });
    expect(a.state(source.sessionID)).toBe('running');
    await a.tick();expect(f.state('waiting-write')).toBe('running');
    expect(a.messages(writer.sessionID).filter(m=>m.localId)).toHaveLength(1);
});

for (const scenario of ['success', 'artifacts', 'failure']) it(`runs actual ${scenario} tests on a detached candidate and settles the checkout`, async () => {
    const f = setup(), a = candidateFixture(f);
    const keepArtifacts = scenario === 'artifacts', exitCode = scenario === 'failure' ? 1 : 0;
    writeFileSync(join(f.repo,'candidate.test.cjs'),`require('node:test')('fixed candidate',()=>require('node:assert/strict').equal(${exitCode},0));\n`);
    writeFileSync(join(f.repo,'.gitignore'),'kept.log\n');git(f.repo,'add','.');git(f.repo,'commit','-qm','candidate test');
    const commit = git(f.repo,'rev-parse','HEAD');
    writeFileSync(join(f.repo,'candidate.test.cjs'),'throw Error("wrong HEAD");');git(f.repo,'commit','-qam','current');
    const before = a.gitState(), command = 'node --test candidate.test.cjs';
    const session = await a.createReview('test-create',{kind:'test',commit,command}), cwd = session.execution.directory;
    expect(git(cwd,'rev-parse','HEAD')).toBe(commit);
    expect(a.gitState().worktrees).toContain('detached');
    expect(a.gitState().branches).toBe(before.branches);
    await a.send(session.sessionID,'test-send',keepArtifacts?'isolated test with artifacts':'isolated test');await a.tick();
    expect(await a.finish('test-send',session.sessionID)).toContain(exitCode ? '# fail 1' : '# pass 1');
    await until(async () => { await a.tick(); return Boolean((await a.receipt('test-send')).execution.testCleanup); });
    expect((await a.receipt('test-send')).execution).toMatchObject({candidateCommit:commit,resultCommit:commit,testResult:{command,exitCode},testCleanup:keepArtifacts?'retained':'removed'});
    expect(a.gitState().branches).toBe(before.branches);
    if (keepArtifacts) expect(readFileSync(join(cwd,'kept.log'),'utf8')).toBe('test evidence');
    else expect(a.gitState()).toEqual(before);
}, 20000);
it('reclassifies a persisted generated legacy machine lease without changing its turn or replaying input',async()=>{
    const f=setup(),other=join(f.root,'other');mkdirSync(other);git(other,'init','-q');
    const old:any=await f.transport.rpc((await f.transport.machines())[0],{version:1,operation:'create',requestID:'persisted-other',directory:other});
    appendFileSync(join(f.root,'sessions',old.sessionID,'events'),JSON.stringify({id:'m1',seq:1,content:{role:'session',content:{role:'agent',turn:'persisted-turn',ev:{t:'turn-start'}}}})+'\n');
    const previous=f.worker.queue.adoptLegacy({requestID:hash(`legacy:${old.sessionID}:persisted-turn`),workerID:'worker',grantID:'legacy-import',sessionID:old.sessionID,authorization:'',text:'',resources:[{key:'machine',mode:'exclusive'}],legacy:true,turnID:'persisted-turn',processID:f.sessions().find(s=>s.id===old.sessionID)!.metadata.hostPid});
    const task=await f.create('new-project');await f.send(task.sessionID,'after-restart');const restarted=fixtureWorker(f.root);await restarted.worker.tick();
    const adopted=restarted.worker.queue.tasks().find(t=>t.id===previous.id)!;
    expect(adopted.resources.find(r=>r.key==='machine')?.mode).toBe('shared');expect(adopted.turnID).toBe(previous.turnID);expect(adopted.processID).toBe(previous.processID);expect(adopted.requestID).toBe(previous.requestID);
    expect(restarted.worker.queue.tasks().filter(t=>t.sessionID===old.sessionID)).toHaveLength(1);expect(f.messages(old.sessionID).filter(m=>m.localId)).toHaveLength(0);expect(f.state('after-restart')).toBe('running');
    expect(fixtureWorker(f.root).worker.queue.tasks().find(t=>t.id===previous.id)?.resources).toEqual(adopted.resources);
});
it('keeps the declared scope of an explicitly managed worktree when adopting its ordinary follow-up',async()=>{
    const f=setup(3),old=await f.create('explicit-worktree',{mode:'worktree',resources:['service:old']});
    appendFileSync(join(f.root,'sessions',old.sessionID,'events'),JSON.stringify({id:'m1',seq:1,content:{role:'session',content:{role:'agent',turn:'ordinary-turn',ev:{t:'turn-start'}}}})+'\n');
    const sameRepo=await f.create('other-worktree'),sameService=await f.create('service-waiter',{mode:'worktree',resources:['service:old']});
    await f.send(sameRepo.sessionID,'other-worktree-send');await f.send(sameService.sessionID,'service-waiter-send');await f.worker.tick();
    const adopted=f.worker.queue.tasks().find(t=>t.legacy)!;
    expect(adopted.resources.find(r=>r.key.startsWith('repo:'))?.mode).toBe('shared');expect(adopted.resources).toContainEqual({key:'declared:service:old',mode:'exclusive'});
    expect(f.state('other-worktree-send')).toBe('running');expect(f.state('service-waiter-send')).toBe('waiting-resource');
});
it('retains an unverified legacy scope until a real terminal turn, without treating the idle PID as a lease',async()=>{
    const f=setup(),old:any=await f.transport.rpc((await f.transport.machines())[0],{version:1,operation:'create',requestID:'unknown-scope',directory:f.repo});
    const metadata=join(f.root,'sessions',old.sessionID,'metadata'),record=JSON.parse(readFileSync(metadata,'utf8'));record.metadata.path=join(f.root,'missing-directory');writeFileSync(metadata,JSON.stringify(record));
    const events=join(f.root,'sessions',old.sessionID,'events');appendFileSync(events,JSON.stringify({id:'m1',seq:1,content:{role:'session',content:{role:'agent',turn:'unknown-turn',ev:{t:'turn-start'}}}})+'\n');
    const task=await f.create('waiter');await f.send(task.sessionID,'unknown-scope-waiter');await f.worker.tick();
    expect(f.worker.queue.tasks().find(t=>t.legacy)?.resources).toEqual([{key:'machine',mode:'exclusive'}]);expect(f.state('unknown-scope-waiter')).toBe('waiting-resource');
    appendFileSync(events,JSON.stringify({id:'m2',seq:2,content:{role:'session',content:{role:'agent',turn:'unknown-turn',ev:{t:'turn-end',status:'completed'}}}})+'\n');await f.worker.tick();
    expect(f.worker.queue.tasks().find(t=>t.legacy)?.state).toBe('completed');expect(f.state('unknown-scope-waiter')).toBe('running');expect(f.state(old.sessionID)).toBeUndefined();
    expect(f.sessions().find(s=>s.id===old.sessionID)).toBeDefined();
});
it('never reclassifies an explicit machine maintenance task or a legacy lease with changed process identity',async()=>{
    const f=setup(3),old:any=await f.transport.rpc((await f.transport.machines())[0],{version:1,operation:'create',requestID:'maintenance-session',directory:f.repo});
    appendFileSync(join(f.root,'sessions',old.sessionID,'events'),JSON.stringify({id:'m1',seq:1,content:{role:'session',content:{role:'agent',turn:'maintenance-turn',ev:{t:'turn-start'}}}})+'\n');
    const explicit=f.worker.queue.enqueue({requestID:'explicit-machine-maintenance',workerID:'worker',grantID:'grant-a',sessionID:old.sessionID,authorization:hash(canonicalBody(f.grant('grant-a'))),text:'',resources:[{key:'machine',mode:'exclusive'}]});
    f.worker.queue.update(explicit.id,t=>{t.state='running';t.dispatched=true;t.seq=0;t.turnID='maintenance-turn';});
    const task=await f.create('waiter');await f.send(task.sessionID,'maintenance-waiter');await f.worker.tick();
    expect(f.worker.queue.tasks().find(t=>t.id===explicit.id)?.resources).toEqual([{key:'machine',mode:'exclusive'}]);expect(f.state('maintenance-waiter')).toBe('waiting-resource');
    const ordinary:any=await f.transport.rpc((await f.transport.machines())[0],{version:1,operation:'create',requestID:'changed-owner',directory:f.repo});
    appendFileSync(join(f.root,'sessions',ordinary.sessionID,'events'),JSON.stringify({id:'m1',seq:1,content:{role:'session',content:{role:'agent',turn:'changed-turn',ev:{t:'turn-start'}}}})+'\n');
    const imported=f.worker.queue.adoptLegacy({requestID:hash(`legacy:${ordinary.sessionID}:changed-turn`),workerID:'worker',grantID:'legacy-import',sessionID:ordinary.sessionID,authorization:'',text:'',resources:[{key:'machine',mode:'exclusive'}],legacy:true,turnID:'changed-turn',processID:1});
    await f.worker.tick();expect(f.worker.queue.tasks().find(t=>t.id===imported.id)?.resources).toEqual([{key:'machine',mode:'exclusive'}]);
});
it('keeps a known repository globally conservative while its execution process is unverified',async()=>{
    const f=setup(),other=join(f.root,'other');mkdirSync(other);git(other,'init','-q');
    const old:any=await f.transport.rpc((await f.transport.machines())[0],{version:1,operation:'create',requestID:'unknown-process',directory:other});
    appendFileSync(join(f.root,'sessions',old.sessionID,'events'),JSON.stringify({id:'m1',seq:1,content:{role:'session',content:{role:'agent',turn:'unknown-process-turn',ev:{t:'turn-start'}}}})+'\n');
    const rpc=f.transport.rpc;f.transport.rpc=async(machine,input)=>input.operation==='status'&&input.sessionID===old.sessionID?{version:1,process:'unknown'}:rpc(machine,input);
    const task=await f.create('waiter');await f.send(task.sessionID,'unknown-process-waiter');await f.worker.tick();
    expect(f.worker.queue.tasks().find(t=>t.legacy)?.resources).toEqual([{key:'machine',mode:'exclusive'}]);expect(f.state('unknown-process-waiter')).toBe('waiting-resource');
});
it('does not refine an old pending input lease from a different pending sequence',async()=>{
    const f=setup(),other=join(f.root,'other');mkdirSync(other);git(other,'init','-q');
    const old:any=await f.transport.rpc((await f.transport.machines())[0],{version:1,operation:'create',requestID:'pending-owner',directory:other});
    const previous=f.worker.queue.adoptLegacy({requestID:hash(`legacy:${old.sessionID}:input-1`),workerID:'worker',grantID:'legacy-import',sessionID:old.sessionID,authorization:'',text:'',resources:[{key:'machine',mode:'exclusive'}],legacy:true,seq:1,processID:f.sessions().find(s=>s.id===old.sessionID)!.metadata.hostPid});
    const messages=f.transport.messages;f.transport.messages=async(session,cursor,limit)=>session.id===old.sessionID?{messages:[{id:'m2',seq:2,localId:'automation:other-input',content:{role:'user',content:{type:'text',text:'pending'}}}],hasMore:false}:messages(session,cursor,limit);
    const task=await f.create('waiter');await f.send(task.sessionID,'pending-waiter');await f.worker.tick();
    expect(f.worker.queue.tasks().find(t=>t.id===previous.id)?.resources).toEqual([{key:'machine',mode:'exclusive'}]);expect(f.state('pending-waiter')).toBe('waiting-resource');
    const snapshot=f.worker.queue.tasks().find(t=>t.id===previous.id)!;f.worker.queue.update(previous.id,t=>{t.seq=3;});
    f.worker.queue.refineLegacyResources(snapshot,[{key:'machine',mode:'shared'},{key:'repo:'+hash(join(other,'.git')),mode:'exclusive'}]);
    expect(f.worker.queue.tasks().find(t=>t.id===previous.id)?.resources).toEqual([{key:'machine',mode:'exclusive'}]);
});
it('rejects subdirectory and symlink worktree authorization, preserves dirty completed work and requires stopped cleanup',async()=>{
    const f=setup(),sub=join(f.repo,'approved-child');mkdirSync(sub);writeFileSync(join(sub,'keep'),'a');git(f.repo,'add','approved-child');git(f.repo,'commit','-qm','subdir');
    const config=JSON.parse(readFileSync(join(f.root,'config.json'),'utf8')),grants=JSON.parse(readFileSync(join(f.root,'grants.json'),'utf8'));config.registration.projects[0].directory=sub;grants['grant-a'].projectDirectory=sub;writeFileSync(join(f.root,'config.json'),JSON.stringify(config));writeFileSync(join(f.root,'grants.json'),JSON.stringify(grants));
    const scoped=fixtureWorker(f.root);await expect(scoped.call('tasks.create',{requestID:'subdir',projectID:'project',machineID:'machine',execution:{mode:'worktree'}})).rejects.toThrow('WORKTREE_REQUIRES_REPOSITORY_ROOT');
    const link=join(f.root,'link');symlinkSync(f.repo,link);config.registration.projects[0].directory=link;grants['grant-a'].projectDirectory=link;writeFileSync(join(f.root,'config.json'),JSON.stringify(config));writeFileSync(join(f.root,'grants.json'),JSON.stringify(grants));
    await expect(fixtureWorker(f.root).call('tasks.create',{requestID:'symlink',projectID:'project',machineID:'machine',execution:{mode:'worktree'}})).rejects.toThrow('PROJECT_PATH_CHANGED');
    // Restore only this fixture's configuration.
    config.registration.projects[0].directory=f.repo;grants['grant-a'].projectDirectory=f.repo;writeFileSync(join(f.root,'config.json'),JSON.stringify(config));writeFileSync(join(f.root,'grants.json'),JSON.stringify(grants));
    const fresh=fixtureWorker(f.root),a:any=await fresh.call('tasks.create',{requestID:'clean',projectID:'project',machineID:'machine',execution:{mode:'worktree'}});await fresh.call('sessions.send',{requestID:'one',sessionID:a.data.sessionID,text:'one.txt'});await fresh.worker.scheduler.tick();
    await until(()=>f.messages(a.data.sessionID).length>=2);f.release('one');await until(async()=>{await fresh.worker.scheduler.tick();return f.state('one')==='completed';});
    const w=f.worker.queue.workspaces('grant-a').find(w=>w.sessionID===a.data.sessionID)!;writeFileSync(join(w.cwd,'dirty'),'preserve');expect(()=>cleanCompletedWorkspace(f.worker.queue,w.id)).toThrow('WORKTREE_LIFECYCLE_POLICY_REQUIRED');
    expect(readFileSync(join(w.cwd,'dirty'),'utf8')).toBe('preserve');rmSync(join(w.cwd,'dirty'));expect(()=>cleanCompletedWorkspace(f.worker.queue,w.id)).toThrow('WORKTREE_LIFECYCLE_POLICY_REQUIRED');
    const pid=f.sessions().find(s=>s.id===a.data.sessionID).metadata.hostPid;process.kill(-pid,'SIGTERM');const stopped=()=>{try{process.kill(pid,0);return false;}catch(e){if((e as any).code!=='ESRCH')return false;}try{process.kill(-pid,0);return false;}catch(e){return (e as any).code==='ESRCH';}};await until(stopped);expect(()=>cleanCompletedWorkspace(f.worker.queue,w.id,stopped)).toThrow('WORKTREE_LIFECYCLE_POLICY_REQUIRED');expect(existsSync(w.cwd)).toBe(true);expect(git(f.repo,'rev-parse',w.branch!)).toBeTruthy();
});
it('authenticates durable payloads, refuses corrupt state, and reconfigures only an idle machine',()=>{
    const f=setup(), queue=f.worker.queue;
    const input={requestID:'capacity-0',grantID:'grant-a',workerID:'worker',sessionID:'fixture-session',authorization:'',text:'migration',resources:[]};
    const template=queue.enqueue(input);
    queue.transaction(s=>{s.tasks=Array.from({length:1000},(_,order)=>{const value={...input,requestID:`capacity-${order}`};return {...template,...value,order,id:hash(`${value.grantID}\n${value.requestID}`),fingerprint:hash(canonicalBody(value))};});s.nextOrder=1000;});
    expect(()=>queue.adoptLegacy({...input,requestID:'legacy-overflow'})).toThrow('QUEUE_CAPACITY_EXCEEDED');
    expect(new TaskQueue(join(f.root,'queue'),2).tasks()).toHaveLength(1000);
    expect(() => queue.enqueue({...input, requestID:'active-overflow'})).toThrow('QUEUE_CAPACITY_EXCEEDED');
    queue.transaction(s => { for (const task of s.tasks) { task.state = 'completed'; task.dispatched = true; task.seq = 1; } });
    expect(queue.cancel('grant-a','fixture-session','past-cancel')).toEqual([]);
    expect(queue.enqueue({...input, requestID:'after-history'}).order).toBe(1000);
    const reopened = new TaskQueue(join(f.root,'queue'), 2);
    expect(reopened.tasks()).toHaveLength(1001);
    expect(reopened.cancel('grant-a','fixture-session','past-cancel')).toEqual([]);
    expect(reopened.enqueue(input)).toMatchObject({ id: template.id, state: 'completed' });
    expect(reopened.claim('worker')?.requestID).toBe('after-history');
    expect(reopened.claim('worker')).toBeNull();
    reopened.update(template.id, row => { row.turnID = 'late-original-turn'; });
    expect(reopened.receipt(reopened.enqueue(input))).toMatchObject({ executionState:'completed', turnID:'late-original-turn' });
    expect(() => reopened.enqueue({...input, text:'changed'})).toThrow('REQUEST_ID_CONFLICT');
    expect(reopened.enqueue({...input, grantID:'another-grant'}).id).not.toBe(template.id);
    queue.transaction(s=>{s.tasks=[];}); // Isolated fixture only: restore an idle ledger for the encryption checks.
    queue.configureConcurrency(3);expect(new TaskQueue(join(f.root,'queue'),3).maxConcurrency).toBe(3);
    const file=readdirSync(join(f.root,'queue')).find(p=>p.endsWith('.json'))!,path=join(f.root,'queue',file);const data=JSON.parse(readFileSync(path,'utf8'));const original=structuredClone(data),key=readFileSync(join(f.root,'queue/.payload-key')),bytes=Buffer.from(data.value.sealed,'base64'),decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));decipher.setAuthTag(bytes.subarray(12,28));const plain=JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString());plain.nextOrder='corrupt';const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv),payload=Buffer.concat([cipher.update(JSON.stringify(plain)),cipher.final()]);data.value.sealed=Buffer.concat([iv,cipher.getAuthTag(),payload]).toString('base64');writeFileSync(path,JSON.stringify(data));expect(()=>new TaskQueue(join(f.root,'queue'),3)).toThrow('QUEUE_CORRUPT');Object.assign(data,original);data.value.sealed=data.value.sealed.slice(0,-10)+'AAAAAAAAAA';writeFileSync(path,JSON.stringify(data));expect(()=>new TaskQueue(join(f.root,'queue'),3)).toThrow('QUEUE_CORRUPT');
    // afterEach only needs the unchanged fixture config, not the deliberately corrupt ledger.
    rmSync(join(f.root,'queue'),{recursive:true,force:true});
});

it('runs the signed HTTP/MCP contract through the outbound Worker into actual Git session processes',async()=>{
    const {generateKeyPairSync}=await import('node:crypto'),{createGateway}=await import('./gateway'),{ProofClient}=await import('./client'),{HTTPWorkerRunner}=await import('./worker'),{callControlTool}=await import('./mcp');
    const f=setup(),identity=(id:string)=>{const p=generateKeyPairSync('ed25519');return {id,privateKey:p.privateKey,publicKey:p.publicKey.export({type:'spki',format:'pem'}).toString()};};
    const owner=identity('client'),workerIdentity=identity('worker'),registration={...JSON.parse(readFileSync(join(f.root,'config.json'),'utf8')).registration,publicKey:workerIdentity.publicKey};
    const audit:any[]=[],gateway=createGateway({directory:join(f.root,'gateway'),origin:'http://127.0.0.1',clients:[{...owner,userID:'owner',name:'fixture'}],workers:[registration],verifyOwner:async auth=>{if(auth!=='Bearer fixture-owner')throw Error('fixture_unauthorized');return 'owner';},audit:e=>audit.push(e)});
    const address=await gateway.app.listen({port:0,host:'127.0.0.1'}),client=new ProofClient(address+'/happy-control/v1',owner,'client',{allowLoopback:true}),workerClient=new ProofClient(address+'/happy-control/v1',workerIdentity,'worker',{allowLoopback:true});
    const abort=new AbortController(),events:any[]=[];let running:Promise<void>|undefined;
    try{
        const pending=await client.request('POST','/connections',{workerID:'worker',machineID:'machine',projectID:'project',methods:[...methods],sessionIDs:[],expiresAt:Date.now()+120000});expect(pending.ok).toBe(true);
        const grantID=pending.data.id,consent=await gateway.app.inject({method:'GET',url:'/happy-control/v1/connections/'+grantID+'/consent',headers:{origin:'http://127.0.0.1',authorization:'Bearer fixture-owner'}});
        const view=consent.json().data;expect((await gateway.app.inject({method:'POST',url:'/happy-control/v1/connections/'+grantID+'/approve',headers:{origin:'http://127.0.0.1',authorization:'Bearer fixture-owner'},payload:{digest:view.digest,challenge:view.challenge}})).statusCode).toBe(200);
        const runner=new HTTPWorkerRunner(workerClient,registration,f.transport,join(f.root,'http-worker'),Date.now,undefined,join(f.root,'queue'));await runner.pollOnce();running=runner.run(abort.signal,250,e=>events.push(e));
        const a:any=await callControlTool(client,grantID,'happy_create_task',{requestID:'http-a',machineID:'machine',projectID:'project',execution:{mode:'worktree'}}),b:any=await callControlTool(client,grantID,'happy_create_task',{requestID:'http-b',machineID:'machine',projectID:'project',execution:{mode:'worktree'}}),c:any=await callControlTool(client,grantID,'happy_create_task',{requestID:'http-c',machineID:'machine',projectID:'project',execution:{mode:'worktree'}});
        for(const [s,id]of [[a,'http-one'],[b,'http-two'],[c,'http-three']] as const){expect(s.ok).toBe(true);const receipt:any=await callControlTool(client,grantID,'happy_send',{requestID:id,sessionID:s.data.sessionID,text:id+'.txt'});expect(receipt.data.state).toBe('queued');}
        await until(()=>f.state('http-one')==='running'&&f.state('http-two')==='running');expect(f.state('http-three')).toBe('queued');
        const count=()=>audit.filter(e=>e.method==='/happy-control/v1/worker/authorize').length,baseline=count();await new Promise(r=>setTimeout(r,2100));expect(count()-baseline).toBeLessThanOrEqual(16);
        f.release('http-one');await until(()=>f.state('http-three')==='running');f.release('http-two');f.release('http-three');await until(()=>f.worker.queue.tasks().every(t=>t.state==='completed'));
        const receipt:any=await callControlTool(client,grantID,'happy_request_status',{requestID:'http-three'});expect(receipt.data.executionState).toBe('completed');expect(receipt.data.execution.directory).toBe(c.data.execution.directory);expect(receipt.data.execution.resultCommit).not.toBe(c.data.execution.baseCommit);
        expect(git(f.repo,'status','--porcelain=v1')).toBe('');expect(events.filter(e=>e.state==='unavailable')).toEqual([]);expect(audit.filter(e=>e.status>=400)).toEqual([]);
    }finally{abort.abort();await running;await gateway.app.close();}
},30000);

it('does not hide a legacy running turn behind a newly queued follow-up on that same session',async()=>{
    const f=setup(),old=await f.create('old',{mode:'legacy'}),events=join(f.root,'sessions',old.sessionID,'events');
    appendFileSync(events,JSON.stringify({id:'m1',seq:1,content:{role:'session',content:{role:'agent',turn:'old-turn',ev:{t:'turn-start'}}}})+'\n');
    await f.send(old.sessionID,'follow');const a=await f.create('a'),b=await f.create('b');await f.send(a.sessionID,'one');await f.send(b.sessionID,'two');await f.worker.tick();
    expect(f.worker.queue.tasks().filter(t=>t.legacy&&t.state==='running')).toHaveLength(1);expect(f.state('follow')).toBe('waiting-resource');expect(f.state('one')).toBe('running');expect(f.state('two')).toBe('queued');expect(f.messages(old.sessionID).filter(m=>m.localId)).toHaveLength(0);
});
it('prepares a slow actual worktree outside the global queue lock without executing checkout hooks',async()=>{
    const f=setup(),a=await f.create('a'),marker=join(f.root,'hook-ran');writeFileSync(join(f.repo,'.git/hooks/post-checkout'),'#!/bin/sh\ntouch '+marker+'\n',{mode:0o755});
    const previousPath=process.env.PATH!,realGit=realpathSync(previousPath.split(':').map(dir=>join(dir,'git')).find(existsSync)!),bin=join(f.root,'git-bin');mkdirSync(bin);
    const entered=join(f.root,'git-entered'), release=join(f.root,'git-release');
    // Prove send can finish while checkout is still held, independently of CPU load.
    writeFileSync(join(bin,'git'),`#!${process.execPath}
const {spawn}=require('node:child_process');
const {writeFileSync,existsSync}=require('node:fs');
const run=()=>{
    const p=spawn(${JSON.stringify(realGit)},process.argv.slice(2),{stdio:['inherit','inherit','inherit',3]});
    p.on('exit',code=>process.exit(code??1));
};
if(process.argv.includes('worktree')&&process.argv.includes('add')){
    writeFileSync(${JSON.stringify(entered)},'started');
    const timer=setInterval(()=>{if(existsSync(${JSON.stringify(release)})){clearInterval(timer);run();}},20);
}else run();
`,{mode:0o755});
    process.env.PATH=bin+':'+previousPath;
    let pending:Promise<any>|undefined;
    try{pending=f.create('slow');await until(()=>existsSync(entered));
        await f.send(a.sessionID,'one');expect(f.state('one')).toBe('queued');
        const during=await f.call('requests.get',{requestID:'slow'});expect(during.data.state).toBe('pending');expect(during.data.sessionID).toBeUndefined();
    }finally{writeFileSync(release,'continue');try{await pending;}finally{process.env.PATH=previousPath;}}
    expect(existsSync(marker)).toBe(false);
},25000);
it('retries an old core cancellation without cancelling any later queue item',async()=>{
    const f=setup(),a=await f.create('a');await f.call('sessions.cancel',{requestID:'old-cancel',sessionID:a.sessionID});await f.send(a.sessionID,'later');
    const repeated=await f.call('sessions.cancel',{requestID:'old-cancel',sessionID:a.sessionID});expect(repeated.data.state).toBe('cancel_requested');expect(f.state('later')).toBe('queued');
    await expect(f.call('sessions.cancel',{requestID:'a',sessionID:a.sessionID})).rejects.toThrow('REQUEST_ID_CONFLICT');expect(f.state('later')).toBe('queued');
});
it('prevents A+B resource starvation while allowing unrelated C to pass',async()=>{
    const f=setup(3),a=await f.create('a',{mode:'worktree',resources:['A']}),both=await f.create('both',{mode:'worktree',resources:['A','B']}),b=await f.create('b',{mode:'worktree',resources:['B']}),c=await f.create('c',{mode:'worktree',resources:['C']});
    await f.send(a.sessionID,'one');await f.send(both.sessionID,'two');await f.send(b.sessionID,'three');await f.send(c.sessionID,'four');await f.tick();
    expect(f.state('one')).toBe('running');expect(f.state('two')).toBe('waiting-resource');expect(f.state('three')).toBe('waiting-resource');expect(f.state('four')).toBe('running');
    await until(()=>f.messages(a.sessionID).length>=2);f.release('one');await until(async()=>{await f.tick();return f.state('two')==='running';});expect(f.state('three')).toBe('waiting-resource');
});

it('uses the existing legacy mode for authorized service work with staged edits and keeps named resource exclusion', async () => {
    const f = setup();
    writeFileSync(join(f.repo, 'baseline'), 'existing staged work');
    git(f.repo, 'add', 'baseline');
    const index = readFileSync(join(f.repo, '.git', 'index'));
    const a = await f.create('service-a', { mode: 'legacy', resources: ['service:fixture'] });
    const b = await f.create('service-b', { mode: 'worktree', resources: ['service:fixture'] });
    await f.send(a.sessionID, 'service-send');
    await f.send(b.sessionID, 'other-service-send');
    await f.tick();
    expect(f.state('service-send')).toBe('running');
    expect(f.state('other-service-send')).toBe('waiting-resource');
    expect(f.worker.queue.tasks().find(t => t.requestID === 'service-send')?.resources)
        .toContainEqual({ key: 'declared:service:fixture', mode: 'exclusive' });
    expect(a.execution.directory).toBe(f.repo);
    expect(readFileSync(join(f.repo, 'baseline'), 'utf8')).toBe('existing staged work');
    expect(readFileSync(join(f.repo, '.git', 'index'))).toEqual(index);
});

it('allows cooperative legacy writes alongside an ordinary active legacy-import session while blocking exclusive checkout modes with structured external_session blockers', async () => {
    const f = setup(4), machine = (await f.transport.machines())[0];
    const old: any = await f.transport.rpc(machine, { version: 1, operation: 'create', requestID: 'ext-session', directory: f.repo });
    appendFileSync(join(f.root, 'sessions', old.sessionID, 'events'), JSON.stringify({ id: 'm1', seq: 1, content: { role: 'session', content: { role: 'agent', turn: 'ext-turn', ev: { t: 'turn-start' } } } }) + '\n');
    const seedRetired = async (target: ReturnType<typeof setup>, requestID: string, execution: Workspace['execution']) => {
        const id = hash(`grant-a\n${requestID}`);
        const created: any = await target.transport.rpc((await target.transport.machines())[0], { version: 1, operation: 'create', requestID, directory: target.repo });
        const ws: Workspace = {
            id, grantID: 'grant-a', projectID: 'project', root: target.repo, repository: join(target.repo, '.git'), cwd: target.repo,
            execution, fingerprint: hash(canonicalBody({ requestID, execution })), sessionID: created.sessionID,
            temporaryDirectory: join(target.root, 'queue', 'temporary', id), port: 20000 + target.worker.queue.workspaces('grant-a').length, stage: 'ready',
        };
        mkdirSync(ws.temporaryDirectory, { recursive: true });
        target.worker.queue.transaction(s => { s.workspaces.push(ws); });
        const g = target.grant('grant-a');
        new Journal(join(target.root, 'worker', hash(`${g.clientID}\n${g.id}`))).save({
            requestID, method: 'tasks.create', machineID: g.machineID, directory: target.repo,
            sessionID: ws.sessionID, fingerprint: ws.fingerprint, state: 'confirmed',
        });
        return { sessionID: ws.sessionID!, ws };
    };
    const sendSeeded = (target: ReturnType<typeof setup>, seeded: { sessionID: string; ws: Workspace }, requestID: string) =>
        target.worker.queue.enqueue({
            requestID, grantID: 'grant-a', workerID: 'worker', sessionID: seeded.sessionID, workspaceID: seeded.ws.id,
            authorization: hash(canonicalBody(target.grant('grant-a'))), text: requestID + '.txt', resources: workspaceResources(seeded.ws, seeded.sessionID),
        });
    const coop = await f.create('coop', { mode: 'legacy' });
    const integ = await seedRetired(f, 'integ', { mode: 'integration', resources: [] });
    const handoff = await seedRetired(f, 'handoff', { mode: 'legacy', handoff: true, resources: [] });
    await f.send(coop.sessionID, 'coop-send');
    sendSeeded(f, integ, 'integ-send');
    sendSeeded(f, handoff, 'handoff-send');
    await f.worker.tick();
    expect(f.state('coop-send')).toBe('running');
    expect(f.state('integ-send')).toBe('waiting-resource');
    expect(f.state('handoff-send')).toBe('waiting-resource');
    const integWait = (await f.call('requests.get', { requestID: 'integ-send' })).data;
    expect(integWait).toMatchObject({
        queueReason: 'resource-wait',
        blockers: [
            { kind: 'same_grant_session', resource: 'checkout', sessionID: coop.sessionID, since: expect.any(Number) },
            { kind: 'external_session', resource: 'checkout', since: expect.any(Number) },
        ],
    });
    expect(integWait.blockers[1].sessionID).toBeUndefined();
    expect(integWait.recovery).not.toContain(old.sessionID);

    const handoffWait = (await f.call('requests.get', { requestID: 'handoff-send' })).data;
    expect(handoffWait).toMatchObject({
        queueReason: 'resource-wait',
        blockers: [
            { kind: 'same_grant_session', resource: 'checkout', sessionID: coop.sessionID, since: expect.any(Number) },
            { kind: 'external_session', resource: 'checkout', since: expect.any(Number) },
            { kind: 'reserved_waiter', resource: 'checkout', sessionID: integ.sessionID, since: expect.any(Number) },
        ],
    });
    expect(handoffWait.blockers[1].sessionID).toBeUndefined();
    expect(handoffWait.recovery).not.toContain(old.sessionID);

    await until(() => f.messages(coop.sessionID).length >= 2);
    f.release('coop-send');
    await until(async () => { await f.worker.tick(); return f.state('coop-send') === 'completed'; });
    await f.worker.tick();
    expect(f.state('integ-send')).toBe('waiting-resource');
    expect(f.state('handoff-send')).toBe('waiting-resource');

    const integAfter = (await f.call('requests.get', { requestID: 'integ-send' })).data;
    expect(integAfter).toMatchObject({
        queueReason: 'resource-wait',
        blockers: [{ kind: 'external_session', resource: 'checkout', since: expect.any(Number) }],
    });
    expect(integAfter.blockers[0].sessionID).toBeUndefined();
    expect(integAfter.recovery).not.toContain(old.sessionID);
    expect(integAfter.recovery).toContain('本机外部会话');
    expect(projectResponse({ version: 1, ok: true, data: integAfter }).data).toMatchObject({ blockers: integAfter.blockers });

    const handoffAfter = (await f.call('requests.get', { requestID: 'handoff-send' })).data;
    expect(handoffAfter).toMatchObject({
        queueReason: 'resource-wait',
        blockers: [
            { kind: 'external_session', resource: 'checkout', since: expect.any(Number) },
            { kind: 'reserved_waiter', resource: 'checkout', sessionID: integ.sessionID, since: expect.any(Number) },
        ],
    });
    expect(handoffAfter.blockers[0].sessionID).toBeUndefined();
    expect(handoffAfter.recovery).not.toContain(old.sessionID);
    expect(projectResponse({ version: 1, ok: true, data: handoffAfter }).data).toMatchObject({ blockers: handoffAfter.blockers });
});

it('reports structured blockers for same_grant_session, other_grant, reserved_waiter, review_hold, legacy_observation and session_turn through projection', async () => {
    const f = setup(4), otherGrant = fixtureWorker(f.root, 'grant-b');
    const a = await f.create('svc-a', { mode: 'worktree', resources: ['service:shared'] });
    const bSame = await f.create('svc-b-same', { mode: 'worktree', resources: ['service:shared'] });
    const bOther: any = (await otherGrant.call('tasks.create', { requestID: 'svc-b-other', machineID: 'machine', projectID: 'project', execution: { mode: 'worktree', resources: ['service:shared'] } })).data;
    const both = await f.create('both-waiter', { mode: 'worktree', resources: ['service:shared', 'service:beta'] });
    const beta = await f.create('beta-waiter', { mode: 'worktree', resources: ['service:beta'] });

    await f.send(a.sessionID, 'svc-a-send');
    await otherGrant.call('sessions.send', { requestID: 'svc-b-other-send', sessionID: bOther.sessionID, text: 'other.txt' });
    await f.send(bSame.sessionID, 'svc-b-same-send');
    await f.send(both.sessionID, 'both-waiter-send');
    await f.send(beta.sessionID, 'beta-waiter-send');
    await f.send(a.sessionID, 'svc-a-followup');
    await f.worker.tick();

    const sameGrantReceipt = (await f.call('requests.get', { requestID: 'svc-b-same-send' })).data;
    expect(sameGrantReceipt.blockers).toEqual([
        { kind: 'same_grant_session', resource: 'declared', resourceName: 'service:shared', sessionID: a.sessionID, since: expect.any(Number) },
        { kind: 'reserved_waiter', resource: 'declared', resourceName: 'service:shared', since: expect.any(Number) },
    ]);
    expect(sameGrantReceipt.blockers[1].sessionID).toBeUndefined();
    expect(projectResponse({ version: 1, ok: true, data: sameGrantReceipt }).data).toMatchObject({ blockers: sameGrantReceipt.blockers });

    const otherGrantReceipt = (await otherGrant.call('requests.get', { requestID: 'svc-b-other-send' })).data;
    expect(otherGrantReceipt.blockers).toEqual([
        { kind: 'other_grant', resource: 'declared', resourceName: 'service:shared', since: expect.any(Number) },
    ]);
    expect(otherGrantReceipt.blockers[0].sessionID).toBeUndefined();
    expect(otherGrantReceipt.recovery).not.toContain(a.sessionID);
    expect(projectResponse({ version: 1, ok: true, data: otherGrantReceipt }).data).toMatchObject({ blockers: otherGrantReceipt.blockers });

    const betaReceipt = (await f.call('requests.get', { requestID: 'beta-waiter-send' })).data;
    expect(betaReceipt.blockers).toEqual([
        { kind: 'reserved_waiter', resource: 'declared', resourceName: 'service:beta', sessionID: both.sessionID, since: expect.any(Number) },
    ]);

    const sessionTurnReceipt = (await f.call('requests.get', { requestID: 'svc-a-followup' })).data;
    expect(sessionTurnReceipt).toMatchObject({
        queueReason: 'session_turn',
        blockers: [{ kind: 'same_session', resource: 'session', sessionID: a.sessionID }],
    });
    expect(projectResponse({ version: 1, ok: true, data: sessionTurnReceipt }).data).toMatchObject({ blockers: sessionTurnReceipt.blockers });

    // Running task must not carry blockers.
    expect((await f.call('requests.get', { requestID: 'svc-a-send' })).data.blockers).toBeUndefined();

    // Verify review_hold blocker for a pre-upgrade handoff record in a clean checkout.
    const fHandoff = setup(4);
    const handoffId = hash('grant-a\nhandoff-src');
    const handoffCreated: any = await fHandoff.transport.rpc((await fHandoff.transport.machines())[0], { version: 1, operation: 'create', requestID: 'handoff-src', directory: fHandoff.repo });
    const handoffWs: Workspace = {
        id: handoffId, grantID: 'grant-a', projectID: 'project', root: fHandoff.repo, repository: join(fHandoff.repo, '.git'), cwd: fHandoff.repo,
        execution: { mode: 'legacy', handoff: true, resources: [] }, fingerprint: hash('handoff-src'), sessionID: handoffCreated.sessionID,
        temporaryDirectory: join(fHandoff.root, 'queue', 'temporary', handoffId), port: 20500, stage: 'ready',
    };
    mkdirSync(handoffWs.temporaryDirectory, { recursive: true });
    fHandoff.worker.queue.transaction(s => { s.workspaces.push(handoffWs); });
    const hg = fHandoff.grant('grant-a');
    new Journal(join(fHandoff.root, 'worker', hash(`${hg.clientID}\n${hg.id}`))).save({
        requestID: 'handoff-src', method: 'tasks.create', machineID: hg.machineID, directory: fHandoff.repo,
        sessionID: handoffWs.sessionID, fingerprint: handoffWs.fingerprint, state: 'confirmed',
    });
    const handoffSource = { sessionID: handoffWs.sessionID! };
    const writer = await fHandoff.create('handoff-writer', { mode: 'legacy' });
    fHandoff.worker.queue.enqueue({
        requestID: 'handoff-src-send', grantID: 'grant-a', workerID: 'worker', sessionID: handoffSource.sessionID, workspaceID: handoffWs.id,
        authorization: hash(canonicalBody(fHandoff.grant('grant-a'))), text: 'handoff-src-send.txt', resources: workspaceResources(handoffWs, handoffSource.sessionID),
    });
    await fHandoff.worker.tick();
    await until(() => fHandoff.messages(handoffSource.sessionID).length >= 2);
    fHandoff.release('handoff-src-send');
    await until(async () => { await fHandoff.worker.tick(); return fHandoff.state('handoff-src-send') === 'completed'; });
    await fHandoff.send(writer.sessionID, 'handoff-waiter-send');
    await fHandoff.worker.tick();
    const reviewReceipt = (await fHandoff.call('requests.get', { requestID: 'handoff-waiter-send' })).data;
    expect(reviewReceipt).toMatchObject({
        queueReason: 'candidate_review',
        blockers: [{ kind: 'review_hold', resource: 'checkout', sessionID: handoffSource.sessionID, since: expect.any(Number) }],
    });
    expect(projectResponse({ version: 1, ok: true, data: reviewReceipt }).data).toMatchObject({ blockers: reviewReceipt.blockers });

    // Verify legacy_observation blocker in an isolated checkout without review holds.
    const f2 = setup(4);
    const ext: any = await f2.transport.rpc((await f2.transport.machines())[0], { version: 1, operation: 'create', requestID: 'obs-ext', directory: f2.repo });
    const obsId = hash('grant-a\nobs-integ');
    const obsCreated: any = await f2.transport.rpc((await f2.transport.machines())[0], { version: 1, operation: 'create', requestID: 'obs-integ', directory: f2.repo });
    const obsWs: Workspace = {
        id: obsId, grantID: 'grant-a', projectID: 'project', root: f2.repo, repository: join(f2.repo, '.git'), cwd: f2.repo,
        execution: { mode: 'integration', resources: [] }, fingerprint: hash('obs-integ'), sessionID: obsCreated.sessionID,
        temporaryDirectory: join(f2.root, 'queue', 'temporary', obsId), port: 20000 + f2.worker.queue.workspaces('grant-a').length, stage: 'ready',
    };
    mkdirSync(obsWs.temporaryDirectory, { recursive: true });
    f2.worker.queue.transaction(s => { s.workspaces.push(obsWs); });
    const og = f2.grant('grant-a');
    new Journal(join(f2.root, 'worker', hash(`${og.clientID}\n${og.id}`))).save({
        requestID: 'obs-integ', method: 'tasks.create', machineID: og.machineID, directory: f2.repo,
        sessionID: obsWs.sessionID, fingerprint: obsWs.fingerprint, state: 'confirmed',
    });
    f2.worker.queue.enqueue({
        requestID: 'obs-integ-send', grantID: 'grant-a', workerID: 'worker', sessionID: obsWs.sessionID!, workspaceID: obsWs.id,
        authorization: hash(canonicalBody(f2.grant('grant-a'))), text: 'obs-integ-send.txt', resources: workspaceResources(obsWs, obsWs.sessionID!),
    });
    let releaseRead!: () => void, enteredRead = false;
    const heldRead = new Promise<void>(resolve => { releaseRead = resolve; });
    const baseMessages = f2.transport.messages;
    f2.transport.messages = async (session, cursor, limit) => {
        if (session.id === ext.sessionID) { enteredRead = true; await heldRead; }
        return baseMessages(session, cursor, limit);
    };
    const tickRound = f2.worker.tick();
    try {
        await until(() => enteredRead && f2.state('obs-integ-send') === 'waiting-resource');
        const obsReceipt = (await f2.call('requests.get', { requestID: 'obs-integ-send' })).data;
        expect(obsReceipt).toMatchObject({
            queueReason: 'legacy_observation',
            blockers: [{ kind: 'legacy_observation', resource: 'checkout' }],
        });
        expect(projectResponse({ version: 1, ok: true, data: obsReceipt }).data).toMatchObject({ blockers: obsReceipt.blockers });
    } finally { releaseRead(); await tickRound; }
}, 30000);

it('rebinds an interrupted task only to a matching source work-item continuation and ignores unrelated or foreign-task turns', async () => {
    const f = setup(2);
    const session = await f.create('interrupt-session');
    await f.send(session.sessionID, 'work-a', 'work-a.txt');
    const queuedSuccessor = await f.send(session.sessionID, 'work-b', 'work-b.txt');
    await f.tick();
    await until(() => f.messages(session.sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));
    const liveTask = f.worker.queue.tasks().find(t => t.requestID === 'work-a')!;
    const msgFile = join(f.root, 'sessions', session.sessionID, 'events');
    const appendMsg = (localId: string | null, content: unknown) => {
        const current = f.messages(session.sessionID);
        const seq = (current.at(-1)?.seq ?? 0) + 1;
        appendFileSync(msgFile, JSON.stringify({ id: `m${seq}`, seq, localId, content }) + '\n');
        return seq;
    };

    // Simulate user clicking Stop: active turn ends with cancelled while process remains alive.
    const firstTurn = f.messages(session.sessionID).find(m => m.content?.content?.ev?.t === 'turn-start')!.content.content.turn;
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: firstTurn, time: Date.now(), ev: { t: 'turn-end', status: 'cancelled' } } });
    await f.tick();
    expect(f.state('work-a')).toBe('blocked');
    expect((await f.call('requests.get', { requestID: 'work-a' })).data).toMatchObject({
        executionState: 'blocked',
        queueReason: 'turn_interrupted_awaiting_user',
        turnID: firstTurn,
    });
    // Successor on the same session stays blocked behind work-a while paused.
    expect((await f.call('requests.get', { requestID: 'work-b' })).data).toMatchObject({
        queueID: queuedSuccessor.queueID,
        executionDispatched: false,
        queueReason: 'session_turn',
    });

    // Unrelated manual turn (no dotSendRequestId) must NOT be treated as work-a's delivery.
    appendMsg('manual-unrelated', { role: 'user', content: { type: 'text', text: 'side question' }, meta: { sentFrom: 'web' } });
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-unrelated', time: Date.now(), ev: { t: 'turn-start' } } });
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-unrelated', time: Date.now(), ev: { t: 'text', text: 'unrelated answer' } } });
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-unrelated', time: Date.now(), ev: { t: 'turn-end', status: 'completed' } } });
    await f.tick();
    expect((await f.call('requests.get', { requestID: 'work-a' })).data).toMatchObject({
        executionState: 'blocked',
        queueReason: 'turn_interrupted_awaiting_user',
        turnID: firstTurn,
    });

    // Foreign work-item attribution in the same shared session must NOT hijack work-a.
    appendMsg('manual-foreign', { role: 'user', content: { type: 'text', text: 'for another task' }, meta: { sentFrom: 'web', dotSendRequestId: 'work-other' } });
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-foreign', time: Date.now(), ev: { t: 'turn-start' } } });
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-foreign', time: Date.now(), ev: { t: 'turn-end', status: 'completed' } } });
    await f.tick();
    expect((await f.call('requests.get', { requestID: 'work-a' })).data).toMatchObject({
        executionState: 'blocked',
        queueReason: 'turn_interrupted_awaiting_user',
        turnID: firstTurn,
    });

    // The new input must have a durable grant-scoped continuation receipt.
    const resume = await f.call('sessions.send', { sessionID: session.sessionID, requestID: 'continue-1',
        sendRequestID: liveTask.requestID, turnID: firstTurn, delivery: 'continue', text: 'Please focus on section 2 instead.' });
    expect(resume.data.deliveryState).toBe('delivered');
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-continued', time: Date.now(), ev: { t: 'turn-start' } } });
    await f.tick();
    expect((await f.call('requests.get', { requestID: 'work-a' })).data).toMatchObject({
        executionState: 'running',
        turnID: 'turn-continued',
    });

    // Restart worker while turn-continued is active, then complete turn-continued -> settles work-a and releases work-b!
    const restarted = fixtureWorker(f.root);
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-continued', time: Date.now(), ev: { t: 'text', text: 'Corrected result for A' } } });
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-continued', time: Date.now(), ev: { t: 'turn-end', status: 'completed' } } });
    await restarted.worker.scheduler.tick();
    expect((await restarted.call('requests.get', { requestID: 'work-a' })).data).toMatchObject({
        executionState: 'completed',
        turnID: 'turn-continued',
    });
    await restarted.worker.scheduler.tick();
    expect((await restarted.call('requests.get', { requestID: 'work-b' })).data).toMatchObject({
        executionState: 'running',
        executionDispatched: true,
    });
}, 30000);

it('requires explicit confirmation when a manual input beats turn-end(cancelled) to Relay', async () => {
    const f = setup(2);
    const session = await f.create('fast-continue-session');
    await f.send(session.sessionID, 'work-fast', 'work-fast.txt');
    await f.tick();
    await until(() => f.messages(session.sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));
    const liveTask = f.worker.queue.tasks().find(t => t.requestID === 'work-fast')!;
    const msgFile = join(f.root, 'sessions', session.sessionID, 'events');
    const appendMsg = (localId: string | null, content: unknown) => {
        const current = f.messages(session.sessionID);
        const seq = (current.at(-1)?.seq ?? 0) + 1;
        appendFileSync(msgFile, JSON.stringify({ id: `m${seq}`, seq, localId, content }) + '\n');
        return seq;
    };
    const firstTurn = f.messages(session.sessionID).find(m => m.content?.content?.ev?.t === 'turn-start')!.content.content.turn;

    // Fast-send race: user sends matching continuation BEFORE old turn-end(cancelled) is written, then turn-fast-2 starts & finishes.
    appendMsg('439ff746-c3ad-4579-a50a-75af75994f7b', {
        role: 'user',
        content: { type: 'text', text: 'Updated requirement right after Stop.' },
        meta: { sentFrom: 'web' },
    });
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: firstTurn, time: Date.now(), ev: { t: 'turn-end', status: 'cancelled' } } });
    appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-fast-2', time: Date.now(), ev: { t: 'turn-start' } } });
    await f.tick();
    expect((await f.call('requests.get', { requestID: 'work-fast' })).data).toMatchObject({
        executionState: 'blocked',
        turnID: firstTurn,
    });

    appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-fast-2', time: Date.now(), ev: { t: 'text', text: 'Fast continued answer' } } });
    const confirmSeq = appendMsg(null, { role: 'session', content: { role: 'agent', turn: 'turn-fast-2', time: Date.now(), ev: { t: 'turn-end', status: 'completed' } } });
    await f.tick();
    expect((await f.call('sessions.send', { sessionID:session.sessionID, requestID:'confirm-fast',
        sendRequestID: liveTask.requestID, turnID: firstTurn, delivery:'confirm',
        confirmTurnID:'turn-fast-2', confirmSeq, text:'确认关联' })).data.deliveryState).toBe('delivered');
    await f.tick();
    expect((await f.call('requests.get', { requestID: 'work-fast' })).data).toMatchObject({
        executionState: 'completed',
        turnID: 'turn-fast-2',
    });
}, 30000);

for (const history of [false, true]) it('binds only a verified interrupted send via ' + (history ? 'confirmation' : 'continuation'), async () => {
    const f = setup(1);
    const { sessionID } = await f.create('resume-check');
    const first = await f.send(sessionID, 'paused-send');
    await f.tick();
    await until(() => f.messages(sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));
    const turnID = f.messages(sessionID).find(m => m.content?.content?.ev?.t === 'turn-start').content.content.turn;
    const append = (content: unknown, localId?: string) => {
        const seq = f.messages(sessionID).length + 1;
        appendFileSync(join(f.root, 'sessions', sessionID, 'events'), JSON.stringify({ id: 'm' + seq, seq, content, localId }) + '\n');
        return seq;
    };
    const turn = (turn: string, status?: string) => append({role:'session',content:{role:'agent',turn,time:Date.now(),
        ev:status ? {t:'turn-end',status} : {t:'turn-start'}}});
    turn(turnID, 'cancelled');
    await f.tick();
    const input = { sessionID, requestID:'resume-1', sendRequestID:'paused-send', turnID, text:'resume.txt', delivery:'continue' };
    const user = { role: 'user', content: { type:'text', text:'继续' }, meta:{sentFrom:'web'} };
    append({...user,meta:{...user.meta,dotTaskId:'wrong',dotSendRequestId:'paused-send'}}, 'other');
    turn('unrelated'); turn('unrelated','completed');
    await f.tick();
    const receipt = () => f.worker.queue.taskById(first.queueID)!;
    expect(receipt()).toMatchObject({state:'blocked',turnID});
    if (history) {
        append(user, '0d76661f-8785-45b9-bbf1-bcf70beeb93a');
        turn('manual');
        Object.assign(input, {delivery:'confirm',confirmTurnID:'manual',confirmSeq:turn('manual','completed')});
        await f.tick();
        expect(receipt()).toMatchObject({state:'blocked',turnID});
    }
    const before = f.messages(sessionID).length;
    for (const extra of [{turnID:'wrong'}, {sendRequestID:'missing'}, ...(history ? [{confirmSeq:before+1},{confirmTurnID:'unrelated'}] : [])]) {
        const result = await f.call('sessions.send', {...input,...extra,requestID:'wrong-'+JSON.stringify(extra).length+Object.keys(extra)[0]});
        expect(result.data.deliveryState).toBe('failed');
    }
    const twin = fixtureWorker(f.root);
    const results = await Promise.all([f.call('sessions.send',input),twin.call('sessions.send',{...input,requestID:'resume-2'})]);
    expect(results.filter(r => r.data.deliveryState === 'delivered')).toHaveLength(1);
    expect(f.messages(sessionID)).toHaveLength(before + (history ? 0 : 1));
    const winner = results.find(r => r.data.deliveryState === 'delivered')!.data;
    expect((await twin.call('requests.get',{requestID:winner.requestID})).data).toEqual(winner);
    if (!history) {
        turn('next'); turn(turnID,'cancelled');
        await twin.worker.scheduler.tick();
        expect(receipt()).toMatchObject({state:'running',turnID:'next'});
        turn('next','cancelled'); await f.tick();
        expect(receipt()).toMatchObject({state:'blocked',turnID:'next'});
        expect((await f.call('sessions.send',{...input,turnID:'next',requestID:'resume-3'})).data.deliveryState).toBe('delivered');
        turn('last'); turn('last','completed');
    }
    await fixtureWorker(f.root).worker.scheduler.tick();
    expect(receipt()).toMatchObject({state:'completed',turnID:history?'manual':'last',seq:1,requestID:'paused-send'});
    expect(f.worker.queue.tasks()).toHaveLength(1);
}, 30000);
