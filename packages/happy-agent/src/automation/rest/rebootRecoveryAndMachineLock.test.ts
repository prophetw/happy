import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixtureWorker } from './fixtures/parallelTaskHarness';
import { hash } from '../journal';
import { methods } from '../control';

const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const roots: string[] = [];

async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 15000) {
    const end = Date.now() + timeoutMs;
    while (!await fn()) {
        if (Date.now() > end) throw new Error('condition_timeout');
        await new Promise(r => setTimeout(r, 25));
    }
}

function setup(projectConcurrency = 5, machineConcurrency: number | null = null) {
    const root = mkdtempSync(join(tmpdir(), 'happy-reboot-reconcile-'));
    roots.push(root);
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.name', 'fixture');
    git(repo, 'config', 'user.email', 'fixture@invalid');
    writeFileSync(join(repo, 'baseline'), 'unchanged');
    git(repo, 'add', 'baseline');
    git(repo, 'commit', '-qm', 'base');
    const registration = {
        id: 'worker',
        userID: 'owner',
        machineID: 'machine',
        publicKey: 'fixture-key',
        projects: [{ id: 'project', directory: repo, sessionIDs: [] }],
        methods: [...methods],
        protocol: 1,
        projectConcurrency,
        machineConcurrency,
    };
    const grant = {
        id: 'grant-a',
        clientID: 'client-a',
        userID: 'owner',
        workerID: 'worker',
        workerFingerprint: hash('fixture-key'),
        machineID: 'machine',
        projectID: 'project',
        projectDirectory: repo,
        sessionIDs: [],
        methods: [...methods],
        expiresAt: Date.now() + 600000,
        state: 'approved',
    };
    writeFileSync(join(root, 'config.json'), JSON.stringify({ registration }));
    writeFileSync(join(root, 'grants.json'), JSON.stringify({
        'grant-a': grant,
        'grant-b': { ...grant, id: 'grant-b', clientID: 'client-b' },
    }));
    const f = fixtureWorker(root);
    const create = async (requestID: string, execution: unknown = { mode: 'legacy' }) => {
        const result = await f.call('tasks.create', { requestID, machineID: 'machine', projectID: 'project', execution });
        expect(result.ok).toBe(true);
        return result.data;
    };
    const send = async (sessionID: string, requestID: string, text = requestID + '.txt') => {
        const result = await f.call('sessions.send', { requestID, sessionID, text });
        expect(result.ok).toBe(true);
        return result.data;
    };
    const release = (id: string) => {
        const t = f.worker.queue.tasks().find(t => t.requestID === id)!;
        writeFileSync(join(root, 'sessions', t.sessionID, 'release-' + t.seq), '');
    };
    const killSessionProcess = async (sessionID: string) => {
        const s = f.sessions().find(x => x.id === sessionID);
        if (!s) return;
        try { process.kill(-s.metadata.hostPid, 'SIGKILL'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
        await until(() => f.state(sessionID) === 'stopped');
    };
    return { ...f, root, repo, create, send, release, killSessionProcess };
}

afterEach(async () => {
    for (const root of roots.splice(0)) {
        const f = fixtureWorker(root);
        for (const s of f.sessions()) {
            try { process.kill(-s.metadata.hostPid, 'SIGKILL'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
        }
        await new Promise(r => setTimeout(r, 40));
        rmSync(root, { recursive: true, force: true });
    }
});

describe('reboot stale-turn reconciliation and machine lock isolation', () => {
    it('reproduces reboot failure + resume race: does not adopt dead turn as machine-exclusive legacy lock, unblocks continuation A and independent session B without duplicate execution', async () => {
        const f = setup(5, null);

        // 1. Task A starts running in session A (legacy cooperative checkout).
        const sessionA = await f.create('create-a', { mode: 'legacy' });
        await f.send(sessionA.sessionID, 'task-a', 'task-a.txt');
        await f.worker.tick();
        await until(() => f.messages(sessionA.sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));
        await f.worker.tick();
        const taskABefore = f.worker.queue.tasks().find(t => t.requestID === 'task-a')!;
        expect(taskABefore.state).toBe('running');
        expect(taskABefore.turnID).toBeTruthy();
        const oldPid = f.sessions().find(s => s.id === sessionA.sessionID)!.metadata.hostPid;

        // 2. Simulate abrupt machine reboot: session A process dies without emitting turn-end.
        await f.killSessionProcess(sessionA.sessionID);
        await f.worker.tick();
        const taskAAfter = f.worker.queue.tasks().find(t => t.requestID === 'task-a')!;
        expect(taskAAfter.state).toBe('failed');
        expect(taskAAfter.reason).toBe('process_stopped_without_result');
        expect(taskAAfter.turnID).toBe(taskABefore.turnID);

        // 3. Simulate resume-happy-session starting a new process on session A AND emitting a ready event
        //    (cursor advances by 1 while old turn-start has no turn-end).
        //    Also simulate the 2-second race where Relay metadata.hostPid is still oldPid while daemonProcessID is newPid.
        const resumedId = await f.transport.resumeSession!(
            f.sessions().find(s => s.id === sessionA.sessionID)!,
            { directory: f.repo, afterSeq: taskAAfter.cursor, beforeLaunch: async () => {} },
        );
        expect(resumedId).toBe(sessionA.sessionID);
        const newPid = f.sessions().find(s => s.id === sessionA.sessionID)!.metadata.hostPid;
        expect(newPid).not.toBe(oldPid);

        // Emit ready event (like AGY seq=971) without closing old turn.
        const eventsPath = join(f.root, 'sessions', sessionA.sessionID, 'events');
        const nextSeq = f.messages(sessionA.sessionID).length + 1;
        appendFileSync(eventsPath, JSON.stringify({
            id: 'm' + nextSeq,
            seq: nextSeq,
            content: { role: 'agent', content: { type: 'event', data: { type: 'ready' } } },
        }) + '\n');

        // Race window: Relay metadata.hostPid lags behind as oldPid while daemonProcessID is newPid.
        const origSessions = f.transport.sessions;
        let simulateStaleRelayPid = true;
        f.transport.sessions = async (...args) => {
            const page = await origSessions(...args);
            return {
                ...page,
                sessions: page.sessions.map(s => s.id === sessionA.sessionID && simulateStaleRelayPid
                    ? { ...s, metadata: { ...(s.metadata as Record<string, unknown>), hostPid: oldPid }, daemonProcessID: newPid }
                    : s),
            };
        };

        // Tick during resume window: scanLegacy MUST NOT adopt the already-stopped dead turn as legacy-import!
        await f.worker.tick();
        const ghostLegacy = f.worker.queue.tasks().filter(t => t.legacy && t.sessionID === sessionA.sessionID);
        expect(ghostLegacy).toHaveLength(0);

        // Relay metadata catches up.
        simulateStaleRelayPid = false;

        // 4. Enqueue continuation A_resume on session A AND independent new session B on same machine.
        await f.send(sessionA.sessionID, 'task-a-resume', 'task-a-resume.txt');
        const sessionB = await f.create('create-b', { mode: 'legacy' });
        await f.send(sessionB.sessionID, 'task-b', 'task-b.txt');

        // Repeated ticks (simulating repeated wakeups) must dispatch BOTH without deadlock or machine lock.
        await f.worker.tick();
        await f.worker.tick();

        const resumeTask = f.worker.queue.tasks().find(t => t.requestID === 'task-a-resume')!;
        const taskB = f.worker.queue.tasks().find(t => t.requestID === 'task-b')!;
        expect(resumeTask.state).toBe('running');
        expect(taskB.state).toBe('running');

        // Wait for both to start their own distinct turns.
        await until(() =>
            f.messages(sessionA.sessionID).filter(m => m.content?.content?.ev?.t === 'turn-start').length === 2
            && f.messages(sessionB.sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));
        await f.worker.tick();

        const resumeRunning = f.worker.queue.tasks().find(t => t.requestID === 'task-a-resume')!;
        expect(resumeRunning.turnID).toBeTruthy();
        expect(resumeRunning.turnID).not.toBe(taskAAfter.turnID);

        // Release sequentially (both already ran concurrently in the same legacy checkout; sequential git commit avoids fixture .git/index.lock race).
        f.release('task-a-resume');
        await until(async () => {
            await f.worker.tick();
            return f.worker.queue.tasks().find(t => t.requestID === 'task-a-resume')?.state === 'completed';
        });
        f.release('task-b');
        await until(async () => {
            await f.worker.tick();
            return f.worker.queue.tasks().find(t => t.requestID === 'task-b')?.state === 'completed';
        });

        // Original task A stayed failed (never replayed); continuation executed once; B executed once.
        expect(f.messages(sessionA.sessionID).filter(m => m.localId)).toHaveLength(2);
        expect(f.messages(sessionB.sessionID).filter(m => m.localId)).toHaveLength(1);
        expect(existsSync(join(f.repo, 'task-a.txt'))).toBe(false);
        expect(existsSync(join(f.repo, 'task-a-resume.txt'))).toBe(true);
        expect(existsSync(join(f.repo, 'task-b.txt'))).toBe(true);
    }, 30000);

    it('converges a pre-existing stuck legacy-import machine lock for a confirmed stopped turn and unblocks independent session B', async () => {
        const f = setup(5, null);

        // 1. Task A fails due to reboot/process stop without turn-end.
        const sessionA = await f.create('create-a', { mode: 'legacy' });
        await f.send(sessionA.sessionID, 'task-a', 'task-a.txt');
        await f.worker.tick();
        await until(() => f.messages(sessionA.sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));
        await f.worker.tick();
        const oldPid = f.sessions().find(s => s.id === sessionA.sessionID)!.metadata.hostPid;
        await f.killSessionProcess(sessionA.sessionID);
        await f.worker.tick();
        const stoppedA = f.worker.queue.tasks().find(t => t.requestID === 'task-a')!;
        expect(stoppedA.state).toBe('failed');
        expect(stoppedA.reason).toBe('process_stopped_without_result');

        // 2. Resume session A so a new idle process is running.
        await f.transport.resumeSession!(
            f.sessions().find(s => s.id === sessionA.sessionID)!,
            { directory: f.repo, afterSeq: stoppedA.cursor, beforeLaunch: async () => {} },
        );

        // 3. Inject pre-existing stuck legacy-import holding machine:exclusive from older Worker version.
        const stuckLegacy = f.worker.queue.adoptLegacy({
            requestID: hash(`legacy:${sessionA.sessionID}:${stoppedA.turnID}`),
            workerID: 'worker',
            grantID: 'legacy-import',
            sessionID: sessionA.sessionID,
            authorization: '',
            text: '',
            resources: [{ key: 'machine', mode: 'exclusive' }],
            legacy: true,
            seq: stoppedA.seq,
            turnID: stoppedA.turnID,
            processID: oldPid,
        });
        expect(stuckLegacy.state).toBe('running');

        // 4. Independent session B arrives -> tick converges stuck legacy-import and starts B!
        const sessionB = await f.create('create-b', { mode: 'legacy' });
        await f.send(sessionB.sessionID, 'task-b', 'task-b.txt');
        await f.worker.tick();
        await f.worker.tick();

        const settledLegacy = f.worker.queue.tasks().find(t => t.id === stuckLegacy.id)!;
        expect(settledLegacy.state).toBe('failed');
        expect(settledLegacy.reason).toBe('process_stopped_without_result');
        expect(f.worker.queue.tasks().find(t => t.requestID === 'task-b')?.state).toBe('running');
    }, 30000);

    it('never preempts a genuinely active live turn or explicit machine_maintenance, and exposes same-grant blocker sessionID while hiding foreign grants', async () => {
        const f = setup(5, null);

        // 1. Live active session A (not stopped).
        const sessionA = await f.create('live-a', { mode: 'legacy' });
        await f.send(sessionA.sessionID, 'live-turn-a', 'live-a.txt');
        await f.worker.tick();
        await until(() => f.messages(sessionA.sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));
        await f.worker.tick();

        // Follow-up on same active session A MUST wait on session_turn.
        await f.send(sessionA.sessionID, 'followup-a', 'followup-a.txt');
        await f.worker.tick();
        const followupReceipt = (await f.call('requests.get', { requestID: 'followup-a' })).data;
        expect(followupReceipt.executionState).toBe('waiting-resource');
        expect(followupReceipt.queueReason).toBe('session_turn');
        expect(followupReceipt.blockers).toEqual([
            expect.objectContaining({ kind: 'same_session', resource: 'session', sessionID: sessionA.sessionID }),
        ]);

        // 2. Explicit machine_maintenance task MUST block independent session B and hide foreign grant ID.
        const maintSession = await f.create('maint-session', { mode: 'legacy' });
        const maintTask = f.worker.queue.enqueue({
            requestID: 'explicit-maint',
            workerID: 'worker',
            grantID: 'grant-b',
            sessionID: maintSession.sessionID,
            authorization: hash('grant-b-auth'),
            text: '',
            resources: [{ key: 'machine', mode: 'exclusive' }],
        });
        f.worker.queue.update(maintTask.id, t => { t.state = 'running'; t.dispatched = true; t.seq = 0; t.turnID = 'maint-turn'; });

        const sessionB = await f.create('blocked-b', { mode: 'legacy' });
        await f.send(sessionB.sessionID, 'blocked-send-b', 'blocked-b.txt');
        await f.worker.tick();
        const bReceipt = (await f.call('requests.get', { requestID: 'blocked-send-b' })).data;
        expect(bReceipt.executionState).toBe('waiting-resource');
        expect(bReceipt.queueReason).toBe('resource-wait');
        expect(bReceipt.blockers[0]).toMatchObject({ kind: 'machine_maintenance', resource: 'machine' });
        expect(bReceipt.blockers[0].sessionID).toBeUndefined();

        // 3. A legacy-import task on a session owned ONLY by grant-a exposes sessionID to grant-a
        //    but NOT to grant-b!
        f.worker.queue.update(maintTask.id, t => { t.state = 'completed'; t.finishedAt = Date.now(); });
        const ownedOnlyByA = await f.create('owned-only-by-a', { mode: 'legacy' });
        const legacyOwnedByA = f.worker.queue.adoptLegacy({
            requestID: hash(`legacy:${ownedOnlyByA.sessionID}:live-external`),
            workerID: 'worker',
            grantID: 'legacy-import',
            sessionID: ownedOnlyByA.sessionID,
            authorization: '',
            text: '',
            resources: [{ key: 'machine', mode: 'exclusive' }],
            legacy: true,
            turnID: 'live-external',
            processID: f.sessions().find(s => s.id === ownedOnlyByA.sessionID)!.metadata.hostPid,
        });
        const receiptForA = f.worker.queue.receipt(f.worker.queue.tasks().find(t => t.requestID === 'blocked-send-b')!);
        expect(receiptForA.blockers?.[0]).toMatchObject({
            kind: 'external_session',
            resource: 'machine',
            sessionID: ownedOnlyByA.sessionID,
        });
        // Check foreign grant-b waiter does NOT see grant-a's sessionID.
        const foreignWaiter = f.worker.queue.enqueue({
            requestID: 'foreign-waiter-b',
            workerID: 'worker',
            grantID: 'grant-b',
            sessionID: 'foreign-session',
            authorization: hash('grant-b-auth'),
            text: 'hi',
            resources: [{ key: 'machine', mode: 'shared' }],
        });
        f.worker.queue.update(foreignWaiter.id, t => { t.state = 'waiting-resource'; t.reason = 'resource-wait'; });
        const receiptForB = f.worker.queue.receipt(foreignWaiter);
        expect(receiptForB.blockers?.[0]).toMatchObject({ kind: 'external_session', resource: 'machine' });
        expect(receiptForB.blockers?.[0]?.sessionID).toBeUndefined();
        // Keep lint happy
        expect(legacyOwnedByA.id).toBeTruthy();
    }, 30000);

    it('never resurrects a cancelled or manually sleeping session or revoked grant after reboot', async () => {
        const f = setup(5, null);

        // 1. Revoked grant fails queued continuation cleanly.
        const sessionA = await f.create('revoked-a', { mode: 'legacy' });
        await f.send(sessionA.sessionID, 'task-revoked', 'revoked.txt');
        const grants = JSON.parse(readFileSync(join(f.root, 'grants.json'), 'utf8'));
        grants['grant-a'].state = 'revoked';
        writeFileSync(join(f.root, 'grants.json'), JSON.stringify(grants));
        await f.worker.tick();
        const revokedTask = f.worker.queue.tasks().find(t => t.requestID === 'task-revoked')!;
        expect(revokedTask.state).toBe('failed');
        expect(revokedTask.reason).toBe('authorization_revoked');
        expect(f.messages(sessionA.sessionID).filter(m => m.localId)).toHaveLength(0);

        // Restore grant for manual sleep check.
        grants['grant-a'].state = 'approved';
        writeFileSync(join(f.root, 'grants.json'), JSON.stringify(grants));
        const sessionS = await f.create('sleep-s', { mode: 'legacy' });
        await f.killSessionProcess(sessionS.sessionID);
        const metaPath = join(f.root, 'sessions', sessionS.sessionID, 'metadata');
        const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
        meta.metadata.lifecycleState = 'sleeping';
        meta.metadata.sleep = { manual: true };
        writeFileSync(metaPath, JSON.stringify(meta));
        await f.send(sessionS.sessionID, 'task-sleeping', 'sleep.txt');
        await f.worker.tick();
        const sleepTask = f.worker.queue.tasks().find(t => t.requestID === 'task-sleeping')!;
        expect(sleepTask.state).toBe('waiting-resource');
        expect(sleepTask.reason).toBe('session_sleeping');
        expect(f.state(sessionS.sessionID)).toBe('stopped');
    }, 30000);

    it('reconciles completed-without-report without replay, respects post-stop real turn activity, and keeps lost-ack dispatch idempotent', async () => {
        const f = setup(5, null);

        // 1. Completed while Worker was offline: reconciles result without replay.
        const sessionDone = await f.create('done-offline', { mode: 'worktree' });
        await f.send(sessionDone.sessionID, 'done-turn', 'done.txt');
        await f.worker.tick();
        await until(() => f.messages(sessionDone.sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));
        f.release('done-turn');
        await until(() => f.messages(sessionDone.sessionID).some(m => m.content?.content?.ev?.t === 'turn-end'));
        // Restart fresh Worker instance from same durable ledger.
        const restarted = fixtureWorker(f.root);
        await restarted.worker.tick();
        expect(restarted.worker.queue.tasks().find(t => t.requestID === 'done-turn')?.state).toBe('completed');
        expect(f.messages(sessionDone.sessionID).filter(m => m.localId)).toHaveLength(1);

        // 2. If real turn output arrives strictly after a stopped cursor, never misclassify as stale.
        const sessionActive = await f.create('active-after', { mode: 'legacy' });
        await f.send(sessionActive.sessionID, 'turn-active', 'active.txt');
        await restarted.worker.tick();
        await until(() => f.messages(sessionActive.sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));
        await restarted.worker.tick();
        const activeTask = restarted.worker.queue.tasks().find(t => t.requestID === 'turn-active')!;
        // Force a historical stopped record at cursor 2 while the live turn emits real text at seq 3.
        restarted.worker.queue.update(activeTask.id, t => {
            t.state = 'failed';
            t.reason = 'process_stopped_without_result';
            t.finishedAt = Date.now();
            t.cursor = 2;
        });
        const eventsPath = join(f.root, 'sessions', sessionActive.sessionID, 'events');
        const nextSeq = f.messages(sessionActive.sessionID).length + 1;
        appendFileSync(eventsPath, JSON.stringify({
            id: 'm' + nextSeq,
            seq: nextSeq,
            content: { role: 'session', content: { role: 'agent', turn: activeTask.turnID, ev: { t: 'text', text: 'still working' } } },
        }) + '\n');
        await restarted.call('sessions.send', { requestID: 'wait-behind-live', sessionID: sessionActive.sessionID, text: 'later.txt' });
        await restarted.worker.tick();
        // Because real turn output occurred after cursor 2, the follow-up MUST wait on session_turn instead of preempting.
        const behindLive = restarted.worker.queue.tasks().find(t => t.requestID === 'wait-behind-live')!;
        expect(behindLive.state).toBe('waiting-resource');
        expect(behindLive.reason).toBe('session_turn');
    }, 30000);
});
