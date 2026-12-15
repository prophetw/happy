import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { hash } from '../journal';
import { occupiesSlot, TaskQueue, type Workspace } from './taskQueue';
import { TaskScheduler, type Observation, type QueueExecutor } from './taskScheduler';
import { workspaceResources } from './taskWorkspaces';

const roots: string[] = [];
afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const interrupted: Observation = {
    process: 'running', outcome: 'cancelled', cursor: 3, turnID: 'original', seq: 1, messageID: 'receipt',
    startedAt: 1797308392405, endedAt: 1797312090090,
};
const idle: Observation = {
    ...interrupted, process: 'stopped', sleeping: true, laterTurnCompleted: true,
    idleCheckpoint: () => ({ afterSeq: 4, manualStartSeq: 5, throughSeq: 6 }),
};
const running: Observation = { process: 'running', outcome: 'running', cursor: 2 };

async function fixture(policy = {}) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(interrupted.endedAt!);
    const root = mkdtempSync(join(tmpdir(), 'happy-sleep-lease-'));
    roots.push(root);
    const open = () => new TaskQueue(join(root, 'queue'), policy);
    const queue = open();
    const workspace: Workspace = {
        id: hash('workspace'), projectID: 'project', grantID: 'first', sessionID: 'session', stage: 'ready',
        root, cwd: root, repository: root, temporaryDirectory: root, port: 20001, fingerprint: hash(root),
        execution: { mode: 'legacy', resources: ['service:testloop-host', 'service:happy-worker', 'service:happy-web'] },
    };
    queue.transaction(s => { s.workspaces.push(workspace); });
    const input = {
        grantID: 'first', workerID: 'owner', sessionID: 'session', requestID: 'send', authorization: 'fixture',
        workspaceID: workspace.id, resources: workspaceResources(workspace, 'session', true), text: 'fixture',
    };
    const task = queue.enqueue(input);
    const original = () => queue.taskById(task.id)!;
    const holder = () => queue.hotTasks().filter(occupiesSlot).map(t => t.requestID);
    const sent: string[] = [], overlaps: string[][] = [];
    let status = interrupted, peerStatus = running;
    const executor: QueueExecutor = {
        authorize: async () => {}, stop: async () => {},
        observe: async t => !t.dispatched ? { process: 'running', cursor: 0 } : t.id === task.id ? status : peerStatus,
        send: async t => {
            const owners = holder();
            if (owners.length !== 1 || owners[0] !== t.requestID) overlaps.push(owners);
            sent.push(t.requestID);
            return { id: 'receipt', seq: 1 };
        },
    };
    const owner = new TaskScheduler(queue, executor, 'owner');
    const peer = () => new TaskScheduler(open(), executor, 'peer');
    const enqueue = (requestID: string, resources = workspaceResources(workspace, requestID, true)) =>
        queue.enqueue({ requestID, resources, sessionID: requestID, workerID: 'peer', grantID: 'other', authorization: 'other', text: 'fixture' });
    const observe = async (next: Observation) => { status = next; await Promise.all(owner.reconcile()); };
    await owner.tick();
    await observe(interrupted);
    return { queue, open, peer, owner, executor, input, original, holder, enqueue, observe, sent, overlaps,
        finishPeer: () => { peerStatus = { process: 'running', outcome: 'completed', cursor: 3 }; } };
}

it('parks only on confirmed idle exit, preserves session order and dispatches one cross-grant waiter across restarts', async () => {
    const f = await fixture();
    const waiter = f.enqueue('waiter');
    const same = f.queue.enqueue({ ...f.input, requestID: 'successor' });
    await f.peer().tick();
    expect(f.queue.receipt(waiter).blockers).toEqual([
        { kind: 'other_grant', resource: 'declared', resourceName: 'service:testloop-host', since: interrupted.startedAt },
    ]);
    for (const changed of [
        { process: 'running' }, { process: 'unknown' }, { process: 'stopping' }, { laterTurnCompleted: false },
        { pendingInput: true }, { externalRunning: true }, { idleCheckpoint: undefined },
        { idleCheckpoint: () => ({ afterSeq: 3, manualStartSeq: 5, throughSeq: 6 }) },
        { idleCheckpoint: () => ({ afterSeq: 2, manualStartSeq: 3, throughSeq: 6 }) },
        { idleCheckpoint: () => ({ afterSeq: 4, manualStartSeq: 5, throughSeq: 5 }) },
    ]) {
        vi.setSystemTime(Date.now() + 30 * 86400000);
        await f.observe({ ...idle, ...changed });
        await f.peer().tick();
        expect(f.holder()).toEqual(['send']);
        expect(f.sent).toEqual(['send']);
    }
    await f.observe(idle);
    const reopened = f.open(), parked = reopened.taskById(f.original().id)!;
    expect(reopened.enqueue(f.input)).toEqual(parked);
    expect(reopened.workspaces('first')[0].options).toBeUndefined();
    expect(f.holder()).toEqual([]);
    expect(reopened.receipt(parked)).toMatchObject({ executionState: 'blocked', queueReason: 'turn_interrupted_awaiting_user',
        turnID: 'original', messageID: 'receipt', timing: { startedAt: interrupted.startedAt, endedAt: interrupted.endedAt } });
    expect(reopened.receipt(parked).recovery).toContain('执行资源已释放');
    expect(reopened.receipt(waiter).blockers).toBeUndefined();
    expect(reopened.reacquireSleepLease(parked, [])).toBe(false); // earlier ready peer wins
    await Promise.all([f.peer().tick(), f.peer().tick(), f.owner.tick()]);
    expect(reopened.receipt(same).queueReason).toBe('session_turn');
    expect(f.holder()).toEqual(['waiter']);
    vi.setSystemTime(Date.now() + 365 * 86400000);
    await f.peer().tick();
    expect(reopened.reacquireSleepLease(parked, [])).toBe(false);
    expect(f.sent).toEqual(['send', 'waiter']);
    expect(f.overlaps).toEqual([]);
    f.finishPeer();
    await f.peer().tick();
    expect(reopened.reacquireSleepLease(parked, [{ sessionID: 'legacy', resources: waiter.resources }])).toBe(false);
    expect(reopened.reacquireSleepLease(parked, [])).toBe(true);
    expect(f.queue.reacquireSleepLease(parked, [])).toBe(false);
    await f.observe(idle); // same checkpoint cannot be used to release twice
    expect(f.holder()).toEqual(['send']);
    await f.observe({ ...idle, idleCheckpoint: () => ({ afterSeq: 7, manualStartSeq: 8, throughSeq: 10 }) });
    expect(f.holder()).toEqual([]);
    expect(reopened.reacquireSleepLease(parked, [])).toBe(false);
    expect(f.sent).toEqual(['send', 'waiter']);
});

it.each(['machine', 'project'] as const)('requires the %s slot again before wake', async limit => {
    const f = await fixture(limit === 'machine' ? { machineConcurrency: 1 } : { projectConcurrency: 1 });
    await f.observe(idle);
    const parked = f.original();
    f.enqueue('other', parked.resources.filter(r => r.key.startsWith('repo:') || r.key === 'machine'));
    await f.peer().tick();
    expect(f.holder()).toEqual(['other']);
    expect(f.queue.reacquireSleepLease(parked, [])).toBe(false);
    f.finishPeer();
    await f.peer().tick();
    expect(f.queue.reacquireSleepLease(parked, [])).toBe(true);
});

it.each(['success', 'error'] as const)('ignores a delayed observation %s across sleep and wake', async result => {
    const f = await fixture();
    let finish!: () => void;
    const delayed = new TaskScheduler(f.open(), {
        ...f.executor, stopped: async () => true,
        observe: () => new Promise((resolve, reject) => {
            finish = () => result === 'error' ? reject(Error('late')) : resolve({ ...idle, outcome: 'completed' });
        }),
    }, 'owner');
    const reads = delayed.reconcile();
    await f.observe(idle);
    expect(f.queue.reacquireSleepLease(f.original(), [])).toBe(true);
    finish();
    await Promise.all(reads);
    expect(f.holder()).toEqual(['send']);
    expect(f.original()).toMatchObject({ state: 'blocked', sleepLease: { phase: 'resumed' } });
});

it('retains the interrupted lease on incomplete history despite a stopped sleep owner', async () => {
    const f = await fixture();
    f.enqueue('waiter');
    for (const outcome of [undefined, 'running'] as const) {
        await f.observe({ ...idle, outcome, cursor: 2 });
        await f.peer().tick();
        expect(f.original()).toMatchObject({ state: 'blocked', turnID: 'original', cursor: 3 });
        expect(f.holder()).toEqual(['send']);
        expect(f.sent).toEqual(['send']);
    }
});

it('keeps the grant fenced on a failed checkpoint write even when the runner exited', async () => {
    const f = await fixture();
    f.executor.stopped = async () => true;
    vi.spyOn(f.queue, 'update').mockImplementationOnce(() => { throw Error('fixture write failed'); });
    await expect(f.observe(idle)).rejects.toThrow('fixture write failed');
    expect(f.original()).toMatchObject({ state: 'blocked', reason: 'turn_interrupted_awaiting_user' });
    expect(f.holder()).toEqual(['send']);
    await f.observe(idle);
    expect(f.holder()).toEqual([]);
});

it('ignores an old idle response after a newer turn has obtained the same request', async () => {
    const f = await fixture();
    const previous = f.original();
    await f.observe({ ...running, cursor: 8, turnContinued: true, turnID: 'current' });
    const late = new TaskScheduler(f.open(), { ...f.executor, observe: async () => idle }, 'owner');
    await Promise.all(late.reconcile([previous]));
    expect(f.original()).toMatchObject({ state: 'running', turnID: 'current', cursor: 8 });
    expect(f.holder()).toEqual(['send']);
});

it('cancels a parked send without taking the peer lease back or permitting a stale wake', async () => {
    const f = await fixture();
    await f.observe(idle);
    const parked = f.original();
    f.enqueue('waiter');
    await f.peer().tick();
    expect(() => f.queue.cancel('first', 'session', 'queued-only', 'send', true)).toThrow('TASK_NO_LONGER_QUEUED');
    await f.owner.cancel('first', 'session', 'cancel', 'send');
    expect(f.queue.reacquireSleepLease(parked, [])).toBe(false);
    await f.observe({ process: 'unknown', cursor: 3 });
    expect(f.original().state).toBe('canceling');
    expect(f.holder()).toEqual(['waiter']);
    await f.observe({ process: 'stopped', cursor: 3 });
    expect(f.original().state).toBe('cancelled');
    expect(f.holder()).toEqual(['waiter']);
    expect(f.sent).toEqual(['send', 'waiter']);
});
