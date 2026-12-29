import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskQueue } from './taskQueue';
import { TaskScheduler, type Observation, type QueueExecutor } from './taskScheduler';
import { ApiError } from './schema';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function fixture(resume?: QueueExecutor['resume']) {
    const root = mkdtempSync(join(tmpdir(), 'happy-partial-scheduler-'));
    roots.push(root);
    const queue = new TaskQueue(root, {}, { machineID: 'machine' });
    queue.enqueue({ requestID: 'send', grantID: 'grant', workerID: 'worker', sessionID: 'session', authorization: '', text: 'fixture', resources: [{ key: 'machine', mode: 'shared' }] });
    let observation: Observation = { process: 'running', cursor: 0, outcome: 'running' };
    let sends = 0, stops = 0;
    const executor: QueueExecutor = {
        authorize: async () => {}, resume,
        observe: async () => observation,
        send: async () => { sends++; return { seq: 1, id: 'message' }; },
        stop: async () => { stops++; },
    };
    const scheduler = new TaskScheduler(queue, executor, 'worker');
    return {
        root, queue, scheduler, executor,
        observe: (value: Observation) => { observation = value; },
        counts: () => ({ sends, stops }),
    };
}

it.each([true, false])('fences dispatch at the transport boundary during shutdown, cancelled = %s', async cancel => {
    const f = fixture();
    const send = vi.fn(async () => ({ seq: 1, id: 'never' }));
    const old = new TaskScheduler(f.queue, {
        ...f.executor,
        prepareAndSend: async (_, dispatch) => {
            old.fenceDispatch();
            if (cancel) await old.cancel('grant', 'session', 'cancel', 'send');
            return dispatch(send);
        },
    }, 'worker');
    await old.tick();
    expect(send).not.toHaveBeenCalled();
    expect(old.dispatch()).toEqual([]);
    expect(f.queue.tasks()[0]).toMatchObject({ dispatched: false, state: cancel ? 'cancelled' : 'queued' });
    await f.scheduler.tick();
    expect(f.counts()).toEqual({ sends: cancel ? 0 : 1, stops: 0 });
});

it('rejects late writes after the bounded handoff and leaves an unsent task for the new owner', async () => {
    const f = fixture();
    f.scheduler.fenceDispatch();
    f.queue.closeWriter();
    expect(() => f.queue.claim('worker')).toThrow();
    const next = new TaskQueue(f.root, {}, { machineID: 'machine' });
    await new TaskScheduler(next, f.executor, 'worker').tick();
    expect(next.tasks()[0]).toMatchObject({ dispatched: true, state: 'running' });
    expect(f.counts().sends).toBe(1);
});

it('keeps the original cancellation and lease across a late send receipt until group exit', async () => {
    const f = fixture();
    const stop = vi.fn(async (): Promise<void | 'unconfirmed'> => 'unconfirmed');
    const send = vi.fn(async () => {
        await old.cancel('grant', 'session', 'cancel', 'send');
        old.fenceDispatch();
        return { seq: 7, id: 'late' };
    });
    const old = new TaskScheduler(f.queue, { ...f.executor, send, stop }, 'worker');
    await old.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'canceling', seq: 7, messageID: 'late', dispatched: true });
    expect(f.queue.cancellation('grant', 'cancel')).toMatchObject({ queueReason: 'cancel_stop_unconfirmed' });
    f.observe({ process: 'stopping', outcome: 'cancelled', cursor: 11 });
    await f.scheduler.tick();
    expect(f.queue.cancellation('grant', 'cancel')).toMatchObject({ state: 'cancel_requested', queueReason: 'cancel_waiting_for_exit' });
    f.observe({ process: 'stopped', cursor: 11 });
    await f.scheduler.tick();
    expect(f.queue.cancellation('grant', 'cancel')).toMatchObject({ state: 'cancelled' });
    expect(send).toHaveBeenCalledOnce();
    expect(f.counts()).toEqual({ sends: 0, stops: 1 });
});

it('closes a partial turn without stopping or replaying the persistent CodeBuddy process', async () => {
    const f = fixture();
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'running', dispatched: true });
    f.observe({ process: 'running', cursor: 2, outcome: 'partial', externalRunning: false });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'failed', reason: 'partial_success', dispatched: true });
    expect(f.queue.tasks()[0].finishedAt).toEqual(expect.any(Number));
    expect(f.counts()).toEqual({ sends: 1, stops: 0 });
    expect(f.scheduler.reconcile()).toHaveLength(0);
});

it('preserves process-exit confirmation for an explicit failed turn', async () => {
    const f = fixture();
    await f.scheduler.tick();
    f.observe({ process: 'running', cursor: 2, outcome: 'failed', externalRunning: false });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'blocked', reason: 'turn_ended_process_unconfirmed' });
    expect(f.counts()).toEqual({ sends: 1, stops: 0 });
});

it('does not abandon a send when a later claim and the send receipt update both fail', async () => {
    const f = fixture();
    const unavailable = new ApiError('QUEUE_CORRUPT', 503);
    const claim = f.queue.claim.bind(f.queue);
    vi.spyOn(f.queue, 'claim').mockImplementationOnce(claim).mockImplementationOnce(() => { throw unavailable; });
    vi.spyOn(f.queue, 'update').mockImplementation(() => { throw unavailable; });

    expect(() => f.scheduler.dispatch()).toThrow(unavailable);
    // The failed dispatch never returns the launched promise to its caller.
    // Allow the event loop to observe an unhandled rejection before draining it.
    await new Promise<void>(resolve => setImmediate(resolve));
    await f.scheduler.drain();

    expect(f.queue.tasks()[0]).toMatchObject({ state: 'preparing', dispatched: true });
    expect(f.counts()).toEqual({ sends: 1, stops: 0 });
});

it.each([
    ['different-session', 'running', 'session_resume_failed'],
    [undefined, 'stopped', 'session_resume_failed'],
    ['session', 'unknown', 'session_resume_unconfirmed'],
] as const)('requires the original ID and a running process after resume (%s, %s)', async (id, process, reason) => {
    const f = fixture(async () => {
        f.observe({ process, cursor: 7, dispatchable: true });
        return id;
    });
    f.observe({ process: 'stopped', cursor: 7 });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'failed', reason, dispatched: false });
    expect(f.counts().sends).toBe(0);
});

it('honors cancellation while the original process is reconnecting', async () => {
    const f = fixture(async () => {
        expect(f.queue.tasks()[0]).toMatchObject({ reason: 'session_resuming', dispatched: false });
        await f.scheduler.cancel('grant', 'session', 'cancel', 'send');
        f.observe({ process: 'running', cursor: 6 });
        return 'session';
    });
    f.observe({ process: 'stopped', cursor: 6 });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'cancelled', dispatched: false });
    expect(f.counts()).toEqual({ sends: 0, stops: 0 });
});

it.each(['stopping', 'stopped'])('finishes a confirmed archived %s session without resume, delivery, or another retry', async process => {
    const resume = vi.fn(async () => { throw new ApiError('SESSION_ARCHIVED', 503); });
    const f = fixture(resume);
    f.observe({ process, archived: true, archiveConfirmed: true, cursor: 4 });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'failed', reason: 'session_archived', dispatched: false });
    expect(resume).not.toHaveBeenCalled();
    expect(f.counts().sends).toBe(0);
    expect(f.queue.receipt(f.queue.tasks()[0]!)).toMatchObject({ state: 'failed', executionState: 'failed',
        executionDispatched: false, queueReason: 'session_archived', recovery: '原会话已归档，本次未送达。' });
    expect(f.queue.receipt(f.queue.tasks()[0]!).seq).toBeUndefined();
    expect(f.scheduler.reconcile()).toHaveLength(0);
    const finishedAt = f.queue.tasks()[0]!.finishedAt;
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'failed', reason: 'session_archived', finishedAt });
    expect(resume).not.toHaveBeenCalled();
    expect(f.counts().sends).toBe(0);
});

it.each([
    ['execution_unavailable:SESSION_ARCHIVED', 'queued', 'stopped'],
    ['session_archived', 'waiting-resource', 'stopping'],
] as const)('settles persisted %s backlog on the first schedule after a Worker restart', async (reason, state, process) => {
    const resume = vi.fn(async () => { throw new ApiError('SESSION_ARCHIVED', 503); });
    const f = fixture(resume);
    f.queue.update(f.queue.tasks()[0]!.id, task => { task.state = state; task.reason = reason; task.notBefore = Date.now() - 1; });
    f.observe({ process, archived: true, archiveConfirmed: true, cursor: 4 });
    const queue = new TaskQueue(f.root, {}, { machineID: 'machine' });
    const restarted = new TaskScheduler(queue, f.executor, 'worker');
    await restarted.tick();
    expect(queue.tasks()[0]).toMatchObject({ state: 'failed', reason: 'session_archived', dispatched: false });
    expect(resume).not.toHaveBeenCalled();
    expect(f.counts().sends).toBe(0);
    await restarted.tick();
    expect(queue.tasks()[0]!.state).toBe('failed');
});

it('does not reclassify an already dispatched request when its session is later archived', async () => {
    const f = fixture();
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'running', dispatched: true });
    f.observe({ process: 'running', archived: true, archiveConfirmed: true, cursor: 2, outcome: 'completed', externalRunning: false });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'completed', dispatched: true });
    expect(f.queue.tasks()[0]!.reason).not.toBe('session_archived');
    expect(f.counts().sends).toBe(1);
});

it('keeps waiting for archive completion and Relay reconnect for a non-confirmed archive observation', async () => {
    const resume = vi.fn(async () => {
        f.observe({ process: 'running', archived: true, cursor: 4 });
        return 'session';
    });
    const f = fixture(resume);
    f.observe({ process: 'stopping', archived: true, cursor: 4 });
    await f.scheduler.tick();
    expect(resume).not.toHaveBeenCalled();
    const retry = async () => { f.queue.update(f.queue.tasks()[0].id, t => { delete t.notBefore; }); await f.scheduler.tick(); };
    f.observe({ process: 'stopped', archived: true, cursor: 4 });
    await retry();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'waiting-resource', dispatched: false });
    f.observe({ process: 'running', archived: false, cursor: 4 });
    await retry();
    expect(resume).toHaveBeenCalledOnce();
    expect(f.counts().sends).toBe(1);
});

it.each([
    ['GRANT_REVOKED', 'authorization_revoked', '项目连接授权已撤销或失效，本次未送达。'],
    ['GRANT_EXPIRED', 'authorization_revoked', '项目连接授权已撤销或失效，本次未送达。'],
    ['GRANT_NOT_APPROVED', 'authorization_revoked', '项目连接授权已撤销或失效，本次未送达。'],
    ['OPTION_DENIED', 'OPTION_DENIED', '执行器或启动选项未通过当前允许范围校验（OPTION_DENIED），本次未送达。'],
    ['DOT_FILE_INVALID', 'DOT_FILE_INVALID', '附件引用无效、已失效或无权访问（DOT_FILE_INVALID），本次未送达。'],
    ['SCOPE_DENIED', 'SCOPE_DENIED', '目标项目、机器或操作超出当前连接授权范围（SCOPE_DENIED），本次未送达。'],
    ['PROJECT_BINDING_CHANGED', 'PROJECT_BINDING_CHANGED', '项目目录绑定或路径已变化，本次未送达。'],
    ['PROJECT_PATH_CHANGED', 'PROJECT_PATH_CHANGED', '项目目录绑定或路径已变化，本次未送达。'],
    ['WORKTREE_BINDING_CHANGED', 'WORKTREE_BINDING_CHANGED', '会话工作目录绑定已变化，本次未送达。'],
] as const)('preserves concrete pre-dispatch denial reason for %s without misreporting authorization_revoked', async (code, expectedReason, expectedRecovery) => {
    const f = fixture(async () => { throw new ApiError(code, 403); });
    f.observe({ process: 'stopped', cursor: 3 });
    await f.scheduler.tick();
    const task = f.queue.tasks()[0]!;
    expect(task).toMatchObject({ state: 'failed', reason: expectedReason, dispatched: false });
    expect(f.queue.receipt(task)).toMatchObject({
        state: 'failed', executionState: 'failed', executionDispatched: false,
        queueReason: expectedReason, recovery: expectedRecovery,
    });
    expect(f.counts().sends).toBe(0);
});

it('keeps an uncertain send receipt blocked without re-dispatching on later ticks', async () => {
    const f = fixture();
    let attempts = 0;
    f.executor.send = async () => {
        attempts++;
        throw new ApiError('DISPATCH_UNKNOWN', 503);
    };
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'blocked', reason: 'dispatch_receipt_unknown', dispatched: true });
    expect(attempts).toBe(1);
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'blocked', reason: 'dispatch_receipt_unknown', dispatched: true });
    expect(attempts).toBe(1);
});

it('holds an interrupted live turn as non-terminal awaiting user and rebinds when a continued turn runs and completes', async () => {
    const f = fixture();
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'running', dispatched: true });

    f.observe({ process: 'running', cursor: 3, seq: 1, turnID: 'turn-1', outcome: 'cancelled', externalRunning: false });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({
        state: 'blocked',
        reason: 'turn_interrupted_awaiting_user',
        turnID: 'turn-1',
        dispatched: true,
    });
    expect(f.queue.tasks()[0]!.finishedAt).toBeUndefined();
    expect(f.queue.receipt(f.queue.tasks()[0]!)).toMatchObject({
        executionState: 'blocked',
        queueReason: 'turn_interrupted_awaiting_user',
        turnID: 'turn-1',
        canCancel: true,
    });

    // Continuation turn starts on the same session and rebinds the same task.
    f.observe({ process: 'running', cursor: 5, seq: 1, turnID: 'turn-2', turnContinued: true, outcome: 'running', externalRunning: false });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({
        state: 'running',
        turnID: 'turn-2',
        dispatched: true,
    });
    expect(f.queue.tasks()[0]!.reason).toBeUndefined();

    // Continuation turn completes and settles the original task.
    f.observe({ process: 'running', cursor: 7, seq: 1, turnID: 'turn-2', outcome: 'completed', externalRunning: false });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({
        state: 'completed',
        turnID: 'turn-2',
        dispatched: true,
    });
    expect(f.queue.tasks()[0]!.finishedAt).toEqual(expect.any(Number));
    expect(f.counts()).toEqual({ sends: 1, stops: 0 });
});

it('explicitly cancels an interrupted task once the session process stops', async () => {
    const f = fixture();
    await f.scheduler.tick();
    f.observe({ process: 'running', cursor: 3, seq: 1, turnID: 'turn-1', outcome: 'cancelled', externalRunning: false });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'blocked', reason: 'turn_interrupted_awaiting_user' });

    await f.scheduler.cancel('grant', 'session', 'explicit-cancel', 'send');
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'canceling' });
    expect(f.counts().stops).toBe(1);

    // A continued turn while explicitly canceling cannot reopen the task.
    f.observe({ process: 'running', cursor: 5, seq: 1, turnID: 'turn-2', turnContinued: true, outcome: 'running', externalRunning: false });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'canceling' });

    f.observe({ process: 'stopped', cursor: 5, seq: 1, turnID: 'turn-1', outcome: 'cancelled', externalRunning: false });
    await f.scheduler.tick();
    expect(f.queue.tasks()[0]).toMatchObject({ state: 'cancelled' });
});

it('preserves queued tasks in waiting-resource without auto-resuming a manually sleeping session', async () => {
    let resumeCalls = 0;
    const f = fixture(async () => {
        resumeCalls += 1;
        return 'session';
    });
    f.observe({ process: 'stopped', cursor: 10, manualSleeping: true });
    await f.scheduler.tick();
    expect(resumeCalls).toBe(0);
    expect(f.counts().sends).toBe(0);
    expect(f.queue.tasks()[0]).toMatchObject({
        state: 'waiting-resource',
        reason: 'session_sleeping',
        dispatched: false,
    });
    expect(f.queue.receipt(f.queue.tasks()[0]!)).toMatchObject({
        executionState: 'waiting-resource',
        queueReason: 'session_sleeping',
        recovery: '原会话已手动休眠，排队请求已保留，等待手动唤醒后继续执行。',
    });
});

it('avoids a write transaction for streaming progress but persists the terminal boundary immediately', async () => {
    const f = fixture();
    await f.scheduler.tick();
    const observe = async (cursor: number, outcome: 'running' | 'completed' = 'running') => {
        f.observe({ process: 'running', outcome, seq: 1, messageID: 'message', turnID: 'turn', cursor });
        await Promise.all(f.scheduler.reconcile(f.queue.hotTasks(), { worker: { lastSeen: Date.now() } }, true));
    };
    await observe(2);
    const updates = vi.spyOn(f.queue, 'update');
    await observe(3);
    expect(updates).not.toHaveBeenCalled();
    await observe(102);
    expect(f.queue.hotTasks()[0].cursor).toBe(102);
    await observe(103, 'completed');
    expect(f.queue.hotTasks()[0]).toMatchObject({ state: 'completed', cursor: 103, turnID: 'turn' });
    expect(f.counts().sends).toBe(1);
});
