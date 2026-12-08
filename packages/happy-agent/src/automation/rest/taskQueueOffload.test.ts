import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { hash } from '../journal';
import { TaskQueue } from './taskQueue';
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
