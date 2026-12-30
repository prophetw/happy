import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { hash } from '../journal';
import { TaskQueue } from './taskQueue';
import { TaskScheduler } from './taskScheduler';
import { prepareWorkspace } from './taskWorkspaces';

const roots: string[] = [];
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createQueue(options: { hotTerminalLimit?: number; hotCancellationLimit?: number; hotPayloadTargetBytes?: number } = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'happy-queue-offload-'));
    roots.push(directory);
    const queue = new TaskQueue(directory, {}, options);
    return { directory, queue, queueFile: join(directory, hash('queue') + '.json') };
}

it('shrinks a previous default ledger on changed writes only and preserves replay after restart', () => {
    const { directory, queue: old, queueFile } = createQueue({ hotTerminalLimit: 128 });
    const input = (i: number) => ({
        requestID: `send-${i}`, sessionID: 'session', grantID: 'grant', workerID: 'worker',
        authorization: 'auth', text: 'payload', resources: [{ key: 'machine', mode: 'shared' as const }],
    });
    for (let i = 0; i < 66; i++) old.enqueue(input(i));
    old.transaction(state => {
        for (const t of state.tasks) {
            t.state = 'completed';
            t.dispatched = true;
            t.finishedAt = 123;
        }
    });
    const queue = new TaskQueue(directory);
    const inode = statSync(queueFile).ino;
    queue.transaction(() => {});
    expect(statSync(queueFile).ino).toBe(inode);
    const active = queue.enqueue(input(66));
    expect(queue.hotTasks()).toHaveLength(66);
    expect(queue.hotTasks().some(t => t.requestID === 'send-0')).toBe(false);
    queue.update(active.id, t => { t.cursor = 42; });
    expect(queue.hotTasks()).toHaveLength(65);
    const restarted = new TaskQueue(directory);
    expect(restarted.taskById(active.id)?.cursor).toBe(42);
    expect(restarted.enqueue(input(0))).toMatchObject({ state: 'completed', finishedAt: 123 });
    expect(restarted.tasks()).toHaveLength(67);
    expect(() => restarted.enqueue({ ...input(1), text: 'conflict' })).toThrow('REQUEST_ID_CONFLICT');
});

it('offloads settled terminal tasks and cancellations to encrypted cold storage while keeping hot queue bounded', () => {
    const f = createQueue({ hotTerminalLimit: 4, hotCancellationLimit: 2, hotPayloadTargetBytes: 64 * 1024 });
    const sessionID = 'session-long-lived';
    const bigText = 'secret-prompt-' + 'x'.repeat(16 * 1024);

    for (let i = 0; i < 12; i++) {
        const task = f.queue.enqueue({
            requestID: `req-${i}`,
            grantID: 'grant-1',
            workerID: 'worker-1',
            sessionID,
            authorization: 'auth-1',
            text: `${bigText}-${i}`,
            resources: [{ key: 'machine', mode: 'shared' }],
        });
        f.queue.update(task.id, current => {
            current.dispatched = true;
            current.state = 'completed';
            current.finishedAt = 1000 + i;
            current.seq = i + 1;
            current.messageID = `msg-${i}`;
        });
        f.queue.cancel('grant-1', sessionID, `cancel-${i}`, `req-${i}`);
    }

    // Active task stays hot regardless of cold offload.
    const active = f.queue.enqueue({
        requestID: 'req-active',
        grantID: 'grant-1',
        workerID: 'worker-1',
        sessionID,
        authorization: 'auth-1',
        text: 'still-running',
        resources: [{ key: 'machine', mode: 'shared' }],
    });

    const hotTasks = f.queue.hotTasks();
    expect(hotTasks.length).toBeLessThanOrEqual(5);
    expect(hotTasks.some(t => t.id === active.id)).toBe(true);
    expect(f.queue.tasks().length).toBe(13);
    expect(statSync(f.queueFile).size).toBeLessThan(200 * 1024);

    // Cold archive exists, never leaks plaintext prompt text, and preserves receipts + idempotency + 409 conflicts.
    const archiveDir = join(f.directory, 'queue-archive');
    const archiveFiles = readdirSync(archiveDir).filter(name => name.endsWith('.json'));
    expect(archiveFiles.length).toBeGreaterThanOrEqual(2);
    for (const file of archiveFiles) {
        expect(readFileSync(join(archiveDir, file), 'utf8')).not.toContain('secret-prompt-');
    }

    const coldTask = f.queue.taskByRequest('grant-1', 'req-0');
    expect(coldTask).toMatchObject({ requestID: 'req-0', state: 'completed', seq: 1 });
    expect(f.queue.receipt(coldTask!)).toMatchObject({ requestID: 'req-0', state: 'submitted', executionState: 'completed' });

    const replayed = f.queue.enqueue({
        requestID: 'req-0',
        grantID: 'grant-1',
        workerID: 'worker-1',
        sessionID,
        authorization: 'auth-1',
        text: `${bigText}-0`,
        resources: [{ key: 'machine', mode: 'shared' }],
    });
    expect(replayed.id).toBe(coldTask!.id);

    expect(() => f.queue.enqueue({
        requestID: 'req-0',
        grantID: 'grant-1',
        workerID: 'worker-1',
        sessionID,
        authorization: 'auth-1',
        text: 'conflicting-text',
        resources: [{ key: 'machine', mode: 'shared' }],
    })).toThrow(expect.objectContaining({ code: 'REQUEST_ID_CONFLICT', status: 409 }));

    expect(f.queue.cancellation('grant-1', 'cancel-0')).toMatchObject({
        requestID: 'cancel-0',
        targeted: true,
        state: 'cancelled',
    });
    expect(() => f.queue.cancel('grant-1', sessionID, 'cancel-0', 'other-req')).toThrow(expect.objectContaining({
        code: 'REQUEST_ID_CONFLICT',
        status: 409,
    }));
});

it('keeps review-held and active-workspace tasks hot and rejects conflicting workspace reuse after offload', async () => {
    const f = createQueue({ hotTerminalLimit: 2, hotCancellationLimit: 2 });
    const repo = mkdtempSync(join(tmpdir(), 'happy-offload-repo-'));
    roots.push(repo);
    const w = await prepareWorkspace(f.queue, {
        requestID: 'ws-create',
        grantID: 'grant-1',
        projectID: 'proj-1',
        root: repo,
        execution: { mode: 'legacy', resources: [] },
    });
    f.queue.transaction(s => {
        const ws = s.workspaces.find(item => item.id === w.id)!;
        ws.sessionID = 'sess-ws';
    });

    const review = f.queue.enqueue({
        requestID: 'req-review',
        grantID: 'grant-1',
        workerID: 'worker-1',
        sessionID: 'sess-ws',
        workspaceID: w.id,
        authorization: 'auth-1',
        text: 'review me',
        resources: [{ key: 'machine', mode: 'shared' }],
    });
    f.queue.update(review.id, current => {
        current.dispatched = true;
        current.state = 'completed';
        current.checkoutDigest = 'sha256:' + 'a'.repeat(64);
        current.finishedAt = 1000;
    });

    for (let i = 0; i < 6; i++) {
        const t = f.queue.enqueue({
            requestID: `req-ws-${i}`,
            grantID: 'grant-1',
            workerID: 'worker-1',
            sessionID: 'sess-ws',
            workspaceID: w.id,
            authorization: 'auth-1',
            text: `work ${i}`,
            resources: [{ key: 'machine', mode: 'shared' }],
        });
        f.queue.update(t.id, current => {
            current.dispatched = true;
            current.state = 'completed';
            current.finishedAt = 2000 + i;
        });
    }

    const hotIds = new Set(f.queue.hotTasks().map(t => t.requestID));
    expect(hotIds.has('req-review')).toBe(true);
    expect(hotIds.has('req-ws-5')).toBe(true);
    expect(hotIds.has('req-ws-0')).toBe(false);
    expect(f.queue.taskByRequest('grant-1', 'req-ws-0')).toMatchObject({ requestID: 'req-ws-0', state: 'completed' });

    await expect(prepareWorkspace(f.queue, {
        requestID: 'req-ws-0',
        grantID: 'grant-1',
        projectID: 'proj-1',
        root: repo,
        execution: { mode: 'legacy', resources: [] },
    })).rejects.toMatchObject({ code: 'REQUEST_ID_CONFLICT', status: 409 });
});

it('bounds hot queue across 80 sessions/workspaces, preserves sleep/wake and rehydrates cold workspaces across restart', async () => {
    const f = createQueue({ hotTerminalLimit: 16, hotCancellationLimit: 8, hotPayloadTargetBytes: 128 * 1024 });
    const repo = mkdtempSync(join(tmpdir(), 'happy-offload-long-growth-'));
    roots.push(repo);
    const bigText = 'growth-secret-' + 'p'.repeat(12 * 1024);
    const createdWorkspaces: string[] = [];

    for (let i = 0; i < 80; i++) {
        const sessionID = `sess-growth-${i}`;
        const ws = await prepareWorkspace(f.queue, {
            requestID: `ws-growth-${i}`,
            grantID: 'grant-1',
            projectID: `proj-${i % 8}`,
            root: repo,
            execution: { mode: 'legacy', resources: [] },
        });
        createdWorkspaces.push(ws.id);
        f.queue.transaction(s => {
            const target = s.workspaces.find(item => item.id === ws.id)!;
            target.sessionID = sessionID;
        });
        const task = f.queue.enqueue({
            requestID: `req-growth-${i}`,
            grantID: 'grant-1',
            workerID: 'worker-1',
            sessionID,
            workspaceID: ws.id,
            authorization: 'auth-1',
            text: `${bigText}-${i}`,
            resources: [{ key: 'machine', mode: 'shared' }],
        });
        f.queue.update(task.id, current => {
            current.dispatched = true;
            current.state = 'cancelled';
            current.reason = 'execution_stopped';
            current.finishedAt = 10_000 + i;
            current.seq = 1;
            current.turnID = `turn-growth-${i}`;
            current.messageID = `msg-growth-${i}`;
        });
    }

    // 80 x 12 KiB (~1 MiB raw) must stay well below target in hot queue and bounded in workspaces.
    expect(statSync(f.queueFile).size).toBeLessThan(384 * 1024);
    expect(f.queue.hotTasks().length).toBeLessThanOrEqual(20);
    expect(f.queue.transaction(s => s.workspaces.length, true)).toBeLessThanOrEqual(64);
    expect(f.queue.tasks().length).toBe(80);
    expect(f.queue.workspaces('grant-1').length).toBe(80);

    // Cold archive must never expose plaintext prompts.
    const archiveDir = join(f.directory, 'queue-archive');
    for (const file of readdirSync(archiveDir).filter(name => name.endsWith('.json'))) {
        expect(readFileSync(join(archiveDir, file), 'utf8')).not.toContain('growth-secret-');
    }

    // Simulate process restart with a brand-new TaskQueue instance (cold in-memory cache).
    const restarted = new TaskQueue(f.directory, {}, { hotTerminalLimit: 16, hotCancellationLimit: 8, hotPayloadTargetBytes: 128 * 1024 });
    const coldTask0 = restarted.taskByRequest('grant-1', 'req-growth-0');
    expect(coldTask0).toMatchObject({ requestID: 'req-growth-0', state: 'cancelled', sessionID: 'sess-growth-0' });
    expect(restarted.receipt(coldTask0!)).toMatchObject({ requestID: 'req-growth-0', executionState: 'cancelled' });
    expect(restarted.stoppedTurnsForSession('sess-growth-0').has('turn-growth-0')).toBe(true);
    expect(restarted.workspaceBySession('sess-growth-0')?.id).toBe(createdWorkspaces[0]);
    expect(restarted.workspaceById(createdWorkspaces[0]!)?.sessionID).toBe('sess-growth-0');

    expect(restarted.workspaceForGrant('grant-1', createdWorkspaces[0])?.sessionID).toBe('sess-growth-0');
    expect(restarted.workspaceForGrant('other', createdWorkspaces[0])).toBeUndefined();
    expect(restarted.workspaceForGrant('grant-1', undefined)).toBeUndefined();

    // Follow-up enqueue on a cold workspace rehydrates it into hot workspaces and preserves receipt metadata.
    const followUp = restarted.enqueue({
        requestID: 'req-growth-followup-0',
        grantID: 'grant-1',
        workerID: 'worker-1',
        sessionID: 'sess-growth-0',
        workspaceID: createdWorkspaces[0],
        authorization: 'auth-1',
        text: 'resume after restart',
        resources: [{ key: 'machine', mode: 'shared' }],
    });
    expect(restarted.transaction(s => s.workspaces.some(w => w.id === createdWorkspaces[0]), true)).toBe(true);
    expect(restarted.receipt(followUp)).toMatchObject({
        requestID: 'req-growth-followup-0',
        execution: expect.objectContaining({ mode: 'legacy', projectID: 'proj-0' }),
    });

    // Idempotency and 409 conflict against cold requests survive restart.
    expect(restarted.enqueue({
        requestID: 'req-growth-0',
        grantID: 'grant-1',
        workerID: 'worker-1',
        sessionID: 'sess-growth-0',
        workspaceID: createdWorkspaces[0],
        authorization: 'auth-1',
        text: `${bigText}-0`,
        resources: [{ key: 'machine', mode: 'shared' }],
    }).id).toBe(coldTask0!.id);
    expect(() => restarted.enqueue({
        requestID: 'req-growth-0',
        grantID: 'grant-1',
        workerID: 'worker-1',
        sessionID: 'sess-growth-0',
        workspaceID: createdWorkspaces[0],
        authorization: 'auth-1',
        text: 'conflicting-after-restart',
        resources: [{ key: 'machine', mode: 'shared' }],
    })).toThrow(expect.objectContaining({ code: 'REQUEST_ID_CONFLICT', status: 409 }));
}, 60_000);

it('skips idle background scheduler rewrites and stays consistent across multi-instance concurrent updates', async () => {
    const f = createQueue({ hotTerminalLimit: 4, hotCancellationLimit: 4, hotPayloadTargetBytes: 64 * 1024 });
    const scheduler = new TaskScheduler(f.queue, {
        authorize: async () => {},
        observe: async () => ({ process: 'running', cursor: 0 }),
        stop: async () => {},
        send: async () => ({ seq: 1, id: 'msg-1' }),
    }, 'worker-idle');

    // First background reconcile registers the scheduler once.
    const initialSnap = f.queue.transaction(s => ({ tasks: s.tasks, schedulers: s.schedulers }), true);
    await Promise.all(scheduler.reconcile(initialSnap.tasks, initialSnap.schedulers, true));
    const afterReg = statSync(f.queueFile, { bigint: true });

    // Subsequent idle background reconciles (even with an aged scheduler timestamp) must not rewrite the queue file.
    const agedSchedulers = { 'worker-idle': { lastSeen: Date.now() - 60_000 } };
    for (let i = 0; i < 5; i++) {
        await Promise.all(scheduler.reconcile([], agedSchedulers, true));
    }
    const afterIdle = statSync(f.queueFile, { bigint: true });
    expect(afterIdle.ino).toBe(afterReg.ino);
    expect(afterIdle.mtimeNs).toBe(afterReg.mtimeNs);

    // Background reconcile throttles unchanged blocked/failing observations while direct reconcile stays immediate.
    let observeCalls = 0;
    const blockedScheduler = new TaskScheduler(f.queue, {
        authorize: async () => {},
        observe: async () => { observeCalls++; throw new Error('observation_unavailable'); },
        stop: async () => {},
        send: async () => ({ seq: 1, id: 'msg-b' }),
    }, 'worker-idle');
    const stuck = f.queue.enqueue({
        requestID: 'stuck-obs',
        grantID: 'grant-c',
        workerID: 'worker-idle',
        sessionID: 'sess-stuck',
        authorization: 'auth-c',
        text: 'stuck',
        resources: [{ key: 'machine', mode: 'shared' }],
    });
    f.queue.update(stuck.id, t => { t.dispatched = true; t.state = 'running'; t.seq = 1; t.turnID = 'turn-stuck'; });
    for (let i = 0; i < 5; i++) {
        await Promise.all(blockedScheduler.reconcile(f.queue.hotTasks(), undefined, true));
    }
    expect(observeCalls).toBe(1);
    // Direct non-background reconcile bypasses background backoff immediately.
    await Promise.all(blockedScheduler.reconcile(f.queue.hotTasks(), undefined, false));
    expect(observeCalls).toBe(2);
    f.queue.update(stuck.id, t => { t.state = 'failed'; t.finishedAt = Date.now(); });

    // Multi-instance concurrent rounds verify flock + fileStamp cache invalidation + offload integrity.
    const peer = new TaskQueue(f.directory, {}, { hotTerminalLimit: 4, hotCancellationLimit: 4, hotPayloadTargetBytes: 64 * 1024 });
    for (let round = 0; round < 10; round++) {
        const writer = round % 2 === 0 ? f.queue : peer;
        const reader = round % 2 === 0 ? peer : f.queue;
        const t = writer.enqueue({
            requestID: `conc-${round}`,
            grantID: 'grant-c',
            workerID: 'worker-idle',
            sessionID: `sess-c-${round}`,
            authorization: 'auth-c',
            text: `round-${round}-` + 'z'.repeat(8 * 1024),
            resources: [{ key: 'machine', mode: 'shared' }],
        });
        writer.update(t.id, current => {
            current.dispatched = true;
            current.state = 'completed';
            current.finishedAt = 20_000 + round;
            current.seq = 1;
            current.messageID = `m-${round}`;
        });
        expect(reader.taskByRequest('grant-c', `conc-${round}`)?.state).toBe('completed');
    }
    expect(f.queue.tasks().length).toBe(11);
    expect(peer.tasks().length).toBe(11);
    expect(f.queue.hotTasks().length).toBeLessThanOrEqual(5);
});
