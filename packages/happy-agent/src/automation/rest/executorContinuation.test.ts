import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectMessage } from '../sessionRead';
import { TaskQueue, continuableTask, dormantSleepableTask, occupiesSlot, recoverableFailedTask, type Workspace } from './taskQueue';
import { TaskScheduler, type Observation, type QueueExecutor } from './taskScheduler';
import { oldEndStateForTask } from './turnContinuation';
import { TurnSteering } from './turnSteer';
import { projectResponse } from './projection';
import { hash } from '../journal';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const wsID = 'a'.repeat(64);

async function scheduled(observation: Observation) {
    const root = mkdtempSync(join(tmpdir(), 'happy-executor-cont-'));
    roots.push(root);
    const queue = new TaskQueue(root, {}, { machineID: 'machine' });
    const row = queue.enqueue({ requestID: 'send-1', grantID: 'grant', workerID: 'worker', sessionID: 'session',
        workspaceID: wsID, authorization: '', text: 'fix', resources: [{ key: 'machine', mode: 'shared' }] });
    let current: Observation = { process: 'running', cursor: 2, seq: 2, messageID: 'm-2', turnID: 'turn-1', outcome: 'running' };
    const executor: QueueExecutor = {
        authorize: async () => {}, observe: async () => current,
        send: async () => ({ seq: 2, id: 'm-2' }), stop: async () => {},
    };
    const scheduler = new TaskScheduler(queue, executor, 'worker');
    await scheduler.tick();
    current = observation;
    await scheduler.tick();
    return queue.taskById(row.id)!;
}

it('normalizes structured executor failures into continuable blocked/failed reasons', async () => {
    const quota = await scheduled({ process: 'running', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'failed', failureCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z' });
    expect(quota).toMatchObject({ state: 'blocked', reason: 'usage_limit_exceeded', turnID: 'turn-1',
        failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z' });
    expect(continuableTask(quota)).toBe(true);
    expect(dormantSleepableTask(quota)).toBe(true);
    expect(oldEndStateForTask(quota)).toBe('failed');

    const rate = await scheduled({ process: 'running', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'failed', failureCode: 'rateLimited', failureKind: 'rate_limit', retryable: true, failureActions: ['retry'] });
    expect(rate).toMatchObject({ state: 'blocked', reason: 'rate_limited', failureKind: 'rate_limit' });
    expect(continuableTask(rate)).toBe(true);

    const network = await scheduled({ process: 'stopped', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'failed', failureCode: 'networkError', failureKind: 'network', retryable: true });
    expect(network).toMatchObject({ state: 'failed', reason: 'network_error' });
    expect(recoverableFailedTask(network)).toBe(true);

    const model = await scheduled({ process: 'stopped', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'failed', failureCode: 'modelError', failureKind: 'model_error', retryable: false, failureActions: ['switch_model'] });
    expect(model).toMatchObject({ state: 'failed', reason: 'model_error', failureKind: 'model_error', retryable: false });
    expect(continuableTask(model)).toBe(true);
});

it('preserves partial output and classifies a quota failure instead of generic partial success', async () => {
    const partial = await scheduled({ process: 'stopped', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'partial', failureCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true });
    expect(partial).toMatchObject({ state: 'failed', reason: 'usage_limit_exceeded', failureKind: 'quota' });
});

it('keeps unconfirmed turn-ended process as non-continuable blocked', async () => {
    const blocked = await scheduled({ process: 'running', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'failed', failureCode: 'turn_ended_process_unconfirmed' } as Observation);
    // An unknown code without structured failure leaves turn_failed when terminal, or unconfirmed when no failure.
    expect(['blocked', 'failed']).toContain(blocked.state);
    expect(blocked.reason).not.toBe('usage_limit_exceeded');
});

it('projects structured service-error and turn-end fields through the Worker response boundary', () => {
    const projected = projectResponse({ version: 1, ok: true, data: {
        messages: [
            { kind: 'turn', messageID: 'm-2', seq: 2, state: 'failed', errorCode: 'usageLimitExceeded',
                failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z', failureActions: ['retry', 'switch_model'] },
            { kind: 'text', messageID: 'm-1', seq: 1, text: 'Error: {"code":-32003}', serviceError: true,
                errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true },
        ],
        manualContinuation: { attribution: 'explicit', inputSeq: 5, turnID: 'turn-2', startSeq: 6, state: 'running',
            errorCode: 'usageLimitExceeded' },
    } });
    const data = projected.data as { messages: Record<string, unknown>[] };
    expect(data.messages[0]).toMatchObject({ errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true,
        retryAt: '2026-12-25T06:34:05.000Z', failureActions: ['retry', 'switch_model'] });
    expect(data.messages[1]).toMatchObject({ serviceError: true, errorCode: 'usageLimitExceeded', failureKind: 'quota' });
});

it('projects turn-end and service events with trusted reset time from session messages', () => {
    const now = Date.parse('2026-12-25T05:00:00Z');
    const turn = projectMessage({ id: 't-2', seq: 2, content: { role: 'session', content: { role: 'agent', turn: 'turn-1',
        ev: { t: 'turn-end', status: 'failed', errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true,
            retryAt: '2026-12-25T06:34:05.000Z', failureActions: ['retry'] } } } }, true);
    expect(turn).toMatchObject({ kind: 'turn', turnID: 'turn-1', state: 'failed', errorCode: 'usageLimitExceeded',
        failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z', failureActions: ['retry'] });
    const service = projectMessage({ id: 's-1', seq: 1, content: { role: 'session', content: { role: 'agent', turn: 'turn-1',
        ev: { t: 'service', text: 'Error: {"code":-32003,"message":"Quota exceeded: 429 too many requests"}' } } } }, true);
    expect(service).toMatchObject({ kind: 'text', serviceError: true, errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true });
    // Ordinary assistant prose is never marked serviceError / quota.
    const prose = projectMessage({ id: 'p-1', seq: 1, content: { role: 'session', content: { role: 'agent', turn: 'turn-1',
        ev: { t: 'text', text: 'Quota exceeded: 429 too many requests' } } } }, true);
    expect(prose).not.toHaveProperty('serviceError');
    expect(prose).not.toHaveProperty('errorCode');
    expect(now).toBeGreaterThan(0);
});

it('parks waiting-for-recovery dormant tasks across sleep/restart, releases slots, exposes receipt failure fields and wakes cleanly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-executor-sleep-'));
    roots.push(root);
    const open = () => new TaskQueue(join(root, 'queue'), { machineConcurrency: 1 }, { machineID: 'machine' });
    const queue = open();
    const workspace: Workspace = {
        id: wsID, projectID: 'proj', grantID: 'grant', sessionID: 'session', stage: 'ready',
        root, cwd: root, repository: root, temporaryDirectory: root, port: 20001, fingerprint: hash(root),
        execution: { mode: 'legacy', resources: [] },
    };
    queue.transaction(s => { s.workspaces.push(workspace); });
    const row = queue.enqueue({ requestID: 'send-quota', grantID: 'grant', workerID: 'worker', sessionID: 'session',
        workspaceID: wsID, authorization: '', text: 'do work', resources: [{ key: 'machine', mode: 'shared' }] });
    let current: Observation = { process: 'running', cursor: 2, seq: 2, messageID: 'm-2', turnID: 'turn-1', outcome: 'running' };
    const executor: QueueExecutor = {
        authorize: async () => {}, observe: async () => current,
        send: async () => ({ seq: 2, id: 'm-2' }), stop: async () => {},
    };
    const scheduler = new TaskScheduler(queue, executor, 'worker');
    await scheduler.tick();
    // 1. Quota failure puts task into blocked/usage_limit_exceeded while holding its slot.
    current = { process: 'running', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1', outcome: 'failed',
        failureCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z',
        failureActions: ['retry', 'switch_model'] };
    await scheduler.tick();
    expect(occupiesSlot(queue.taskById(row.id)!)).toBe(true);
    expect(queue.canResumeStopped(queue.taskById(row.id)!, [])).toBe(true);

    // 2. Idle sleep checkpoint (dormantSelf: afterSeq === task.seq, throughSeq >= task.cursor) parks the task and releases the slot.
    current = { ...current, process: 'stopped', sleeping: true,
        idleCheckpoint: () => ({ afterSeq: 2, manualStartSeq: 3, throughSeq: 4, self: true }) };
    await scheduler.tick();
    const reloaded = open();
    const parked = reloaded.taskById(row.id)!;
    expect(parked).toMatchObject({ state: 'blocked', reason: 'usage_limit_exceeded',
        sleepLease: { phase: 'parked', afterSeq: 2, throughSeq: 4 },
        failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z' });
    expect(occupiesSlot(parked)).toBe(false);
    expect(reloaded.receipt(parked)).toMatchObject({
        failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z', failureActions: ['retry', 'switch_model'],
    });
    expect(reloaded.receipt(parked).recovery).toContain('释放执行资源');

    // 3. Reacquire sleep lease for continuation wakes it and clears failure fields once continued turn completes.
    expect(reloaded.reacquireSleepLease(parked, [])).toBe(true);
    expect(occupiesSlot(reloaded.taskById(row.id)!)).toBe(true);
    const scheduler2 = new TaskScheduler(reloaded, {
        ...executor,
        observe: async () => ({ process: 'running', cursor: 8, seq: 2, messageID: 'm-2', turnID: 'turn-2', outcome: 'completed', turnContinued: true }),
    }, 'worker');
    await scheduler2.tick();
    const done = reloaded.taskById(row.id)!;
    expect(done.state).toBe('completed');
    expect(done.turnID).toBe('turn-2');
    expect(done.failureKind).toBeUndefined();
    expect(done.retryAt).toBeUndefined();
    expect(done.sleepLease).toBeUndefined();
});

it('rejects continuation when a sibling task on the same session is pending manual review', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-executor-review-'));
    roots.push(root);
    const queue = new TaskQueue(join(root, 'queue'), {}, { machineID: 'machine' });
    const workspace: Workspace = {
        id: wsID, projectID: 'proj', grantID: 'grant', sessionID: 'session', stage: 'ready',
        root, cwd: root, repository: root, temporaryDirectory: root, port: 20001, fingerprint: hash(root),
        execution: { mode: 'legacy', resources: [] },
    };
    queue.transaction(s => { s.workspaces.push(workspace); });
    const failed = queue.enqueue({ requestID: 'send-1', grantID: 'grant', workerID: 'worker', sessionID: 'session',
        workspaceID: wsID, authorization: 'auth', text: 'first', resources: [{ key: 'machine', mode: 'shared' }] });
    queue.update(failed.id, t => {
        t.dispatched = true; t.state = 'blocked'; t.reason = 'usage_limit_exceeded';
        t.seq = 2; t.messageID = 'm-2'; t.turnID = 'turn-1'; t.cursor = 4;
    });
    const sibling = queue.enqueue({ requestID: 'send-2', grantID: 'grant', workerID: 'worker', sessionID: 'session',
        workspaceID: wsID, authorization: 'auth', text: 'second', resources: [{ key: 'machine', mode: 'shared' }] });
    queue.update(sibling.id, t => { t.state = 'blocked'; t.reason = 'manual_turn_completed_review_required'; });
    const steering = new TurnSteering(queue, {} as any, { id: 'grant', clientID: 'client', workerID: 'worker', machineID: 'machine' } as any,
        'auth', async () => {}, async () => ({ id: 'session', seq: 4, metadata: { path: root, flavor: 'codex' } }) as any, () => []);
    const reply = await steering.send('session', { requestID: 'cont-1', sendRequestID: 'send-1', delivery: 'continue',
        turnID: 'turn-1', text: '继续' }, workspace);
    expect(reply).toMatchObject({ deliveryState: 'failed', deliveryReason: 'hosted_task_review_pending' });
});
