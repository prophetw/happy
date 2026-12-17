import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixtureWorker } from './fixtures/parallelTaskHarness';
import { hash, Journal } from '../journal';
import { methods } from '../control';
import { canonicalBody } from './auth';
import { projectResponse } from './projection';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const roots: string[] = [];

async function until(fn: () => boolean | Promise<boolean>) {
    const end = Date.now() + 15000;
    while (!await fn()) {
        if (Date.now() > end) throw Error('condition_timeout');
        await new Promise(r => setTimeout(r, 25));
    }
}

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'happy-quota-reconcile-'));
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
        id: 'worker', userID: 'owner', machineID: 'machine', publicKey: 'fixture-key',
        projects: [{ id: 'project', directory: repo, sessionIDs: [] }], methods: [...methods],
        protocol: 1, projectConcurrency: 2, machineConcurrency: 2,
    };
    const grant = {
        id: 'grant-a', clientID: 'client-a', userID: 'owner', workerID: 'worker', workerFingerprint: hash('fixture-key'),
        machineID: 'machine', projectID: 'project', projectDirectory: repo, sessionIDs: [], methods: [...methods],
        expiresAt: Date.now() + 600000, state: 'approved',
    };
    writeFileSync(join(root, 'config.json'), JSON.stringify({ registration }));
    writeFileSync(join(root, 'grants.json'), JSON.stringify({ 'grant-a': grant }));
    const f = fixtureWorker(root);
    const create = async (requestID: string, execution: unknown = { mode: 'legacy' }) => {
        const result = await f.call('tasks.create', { requestID, machineID: 'machine', projectID: 'project', execution });
        expect(result.ok).toBe(true);
        return result.data;
    };
    const send = async (sessionID: string, requestID: string, text = requestID + '.txt', extra: Record<string, unknown> = {}) => {
        const result = await f.call('sessions.send', { requestID, sessionID, text, ...extra });
        expect(result.ok).toBe(true);
        return result.data;
    };
    const receipt = async (requestID: string) => (await f.call('requests.get', { requestID })).data;
    const release = (id: string) => {
        const t = f.worker.queue.tasks().find(t => t.requestID === id)!;
        writeFileSync(join(root, 'sessions', t.sessionID, 'release-' + t.seq), '');
    };
    const appendEvent = (sessionID: string, content: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
        const seq = f.messages(sessionID).length + 1;
        const row = { id: `ev-${seq}`, seq, content, ...extra };
        appendFileSync(join(root, 'sessions', sessionID, 'events'), JSON.stringify(row) + '\n');
        return row;
    };
    const markCodexQuota = (sessionID: string, threadId = 'codex-thread-1') => {
        const sessions = f.transport.sessions;
        f.transport.sessions = async (...args) => {
            const page = await sessions(...args);
            for (const s of page.sessions.filter(s => s.id === sessionID)) {
                s.metadata = { ...s.metadata as object, flavor: 'codex', codexThreadId: threadId };
            }
            return page;
        };
        const messages = f.transport.messages;
        f.transport.messages = async (session, cursor, limit) => {
            const page = await messages(session, cursor, limit);
            if (session.id === sessionID) {
                for (const row of page.messages) {
                    const body = (row.content as { content?: { id?: string; turn?: string; ev?: { status?: string; errorCode?: string } } }).content;
                    if (body?.ev?.status === 'failed' && !body.ev.errorCode) {
                        body.id = `${threadId}:${body.turn}:end`;
                        body.ev.errorCode = 'usageLimitExceeded';
                    }
                }
            }
            return page;
        };
    };
    return { ...f, root, repo, create, send, receipt, release, appendEvent, markCodexQuota };
}

afterEach(async () => {
    for (const root of roots.splice(0)) {
        const f = fixtureWorker(root);
        for (const s of f.sessions()) {
            try { process.kill(-s.metadata.hostPid, 'SIGKILL'); } catch (e) { if ((e as any).code !== 'ESRCH') throw e; }
        }
        await new Promise(r => setTimeout(r, 40));
        rmSync(root, { recursive: true, force: true });
    }
});

describe('Codex quota failure, stale synthetic occupation, manual recovery, and queued supplement dedupe', () => {
    it('safely releases a proven stale synthetic turn caused by a late tool-call-end, without false-releasing real turns or approvals', async () => {
        const f = setup();
        const { sessionID } = await f.create('create-stale');
        f.markCodexQuota(sessionID);

        await f.send(sessionID, 'orig', 'missing-directory/quota-fail.txt');
        await f.worker.scheduler.tick();
        const origTask = f.worker.queue.tasks().find(t => t.requestID === 'orig')!;
        await until(() => f.messages(sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));
        const origTurn = f.messages(sessionID).find(m => m.content?.content?.ev?.t === 'turn-start')!.content.content.turn;
        // Tool call started during the original turn
        f.appendEvent(sessionID, {
            role: 'session',
            content: { role: 'agent', turn: origTurn, ev: { t: 'tool-call-start', call: 'codex-thread-1:call-99', name: 'CodexBash', title: 'test', description: 'test', args: {} } },
        });
        f.release('orig');
        await until(() => f.messages(sessionID).some(m => m.content?.content?.ev?.t === 'turn-end'));

        // Simulate legacy CLI bug: synthetic unclosed turn containing ONLY the late tool-call-end for call-99
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'ngsye4qwxelkqjjrx68bhgfe', ev: { t: 'turn-start' } } });
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'ngsye4qwxelkqjjrx68bhgfe', ev: { t: 'tool-call-end', call: 'codex-thread-1:call-99', result: 'late' } } });

        await f.worker.scheduler.tick();
        expect(await f.receipt('orig')).toMatchObject({ executionState: 'blocked', queueReason: 'usage_limit_exceeded' });

        // Queued continuation must NOT stay permanently stuck on the proven synthetic turn
        const cont = await f.send(sessionID, 'resume-1', 'resume-ok.txt');
        await f.worker.scheduler.tick();
        await f.worker.scheduler.tick();
        expect(await f.receipt('resume-1')).toMatchObject({ queueID: cont.queueID, executionState: 'running', executionDispatched: true });
        expect(await f.receipt('orig')).toMatchObject({ executionState: 'failed', queueReason: 'usage_limit_exceeded' });
    }, 20000);

    it('never releases a real newly started turn, auto-continuation, or pending approval', async () => {
        const f = setup();
        const { sessionID } = await f.create('create-guard');
        f.markCodexQuota(sessionID);
        await f.send(sessionID, 'orig', 'missing-directory/fail.txt');
        await f.worker.scheduler.tick();
        const origTurn = f.messages(sessionID).find(m => m.content?.content?.ev?.t === 'turn-start')!.content.content.turn;
        f.appendEvent(sessionID, {
            role: 'session',
            content: { role: 'agent', turn: origTurn, ev: { t: 'tool-call-start', call: 'codex-thread-1:call-guard', name: 'CodexBash', title: 'test', description: 'test', args: {} } },
        });
        f.release('orig');
        await until(() => f.messages(sessionID).some(m => m.content?.content?.ev?.t === 'turn-end'));

        // Case A: A real turn with just turn-start (no late cross-turn tool-call-end proof)
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'real-new-turn', ev: { t: 'turn-start' } } });
        await f.send(sessionID, 'waiter', 'waiter.txt');
        await f.worker.scheduler.tick();
        await f.worker.scheduler.tick();
        expect(await f.receipt('waiter')).toMatchObject({ executionState: 'waiting-resource', queueReason: 'session_turn', executionDispatched: false });

        // Case B: A turn that has BOTH a late tool-call-end AND real own work (text/tool-start) -> MUST NOT be released!
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'real-new-turn', ev: { t: 'tool-call-end', call: 'codex-thread-1:call-guard', result: 'late' } } });
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'real-new-turn', ev: { t: 'text', text: 'continuing real work' } } });
        await f.worker.scheduler.tick();
        expect(await f.receipt('waiter')).toMatchObject({ executionState: 'waiting-resource', queueReason: 'session_turn', executionDispatched: false });

        // Case C: Even a synthetic-looking turn MUST NOT be released if an approval/blocking input is pending!
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'real-new-turn', ev: { t: 'turn-end', status: 'completed' } } });
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'approval-turn', ev: { t: 'turn-start' } } });
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'approval-turn', ev: { t: 'tool-call-end', call: 'codex-thread-1:call-guard', result: 'late' } } });
        const sessions = f.transport.sessions;
        f.transport.sessions = async (...args) => {
            const page = await sessions(...args);
            for (const s of page.sessions.filter(s => s.id === sessionID)) {
                s.agentState = { requests: { 'req-1': { tool: 'CodexBash', arguments: {} } } };
            }
            return page;
        };
        await f.worker.scheduler.tick();
        expect(await f.receipt('waiter')).toMatchObject({ executionState: 'waiting-resource', queueReason: 'session_turn', executionDispatched: false });
    }, 20000);

    it('only projects the scoped queue review proof, never generic tokens or private fields', () => {
        const review = { token: 'a'.repeat(64), canCancel: true, canResume: false };
        const project = (overrides: object) => projectResponse(projectResponse({ version: 1, ok: true, data: {
            requestID: 'queued', sessionID: 'session', executionState: 'blocked', executionDispatched: false,
            queueReason: 'manual_turn_completed_review_required', token: 'private',
            review: { ...review, text: 'private' }, ...overrides,
        } })).data;
        expect(project({})).toHaveProperty('review', review);
        expect(project({})).not.toHaveProperty('token');
        for (const overrides of [{ executionDispatched: true }, { turnID: 'actual' }, { seq: 2 },
            { queueReason: 'turn_interrupted_awaiting_user' }, { review: { ...review, token: 'wrong' } }]) {
            expect(project(overrides)).not.toHaveProperty('review');
        }
    });

    it.each(['ack', 'remove', 'resume'] as const)('reviews only the selected unsent item (%s)', async action => {
        const f = setup();
        const { sessionID } = await f.create('review-create');
        await f.send(sessionID, 'first');
        await f.send(sessionID, 'second');
        const manual = (turn: string, status: string) => {
            f.appendEvent(sessionID, { role: 'user', content: { type: 'text', text: 'private' }, meta: { sentFrom: 'web' } });
            for (const t of ['turn-start', 'turn-end'])
                f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn, time: Date.now() + 1000, ev: { t, status } } });
        };
        f.appendEvent(sessionID, {role:'session',content:{role:'agent',turn:'old',ev:{t:'turn-start'}}});
        for (let i=1; i<246; i++) f.appendEvent(sessionID, {role:'session',content:{role:'agent',ev:{t:'text',text:'omitted'}}});
        manual('one', 'completed');
        await f.worker.scheduler.tick();
        // Worker and Control both project the response before TestLoop sees it.
        const receipt = async () => {
            const raw = await f.call('requests.get', { requestID: 'first' });
            const wire = projectResponse(projectResponse(raw));
            expect(wire.data).toHaveProperty('review', raw.data.review);
            return wire.data as typeof raw.data;
        };
        const initial = await receipt();
        expect(initial.review).toMatchObject({ turnID: 'one', seq: 249, state: 'completed', canResume: true });
        expect(initial.turnID).toBeUndefined();
        const command = (token: string, id = sessionID) => {
            const target = { sessionID: id, requestID: action + '_' + token, sendRequestID: 'first' };
            return action === 'resume'
                ? f.call('sessions.send', { ...target, turnID: 'queue_review_' + token, delivery: 'continue', text: '继续执行' })
                : f.call('sessions.cancel', { ...target, queuedOnly: true });
        };
        const other = await f.create('independent');
        await f.send(other.sessionID, 'independent-send');
        await f.worker.scheduler.tick();
        expect((await f.receipt('independent-send')).executionDispatched).toBe(true);
        f.release('independent-send');
        manual('two', 'completed');
        await expect(command(initial.review.token)).rejects.toThrow('TASK_REVIEW_CHANGED');
        const { review } = await receipt();
        expect(review.turnID).toBe('two');
        expect((await command(review.token, 'wrong').catch(() => ({ ok: false }))).ok).toBe(false);
        expect((await f.receipt('second')).queueReason).toBe('session_turn');
        expect((await command(review.token)).ok).toBe(true);
        if (action === 'resume') await expect(command(review.token)).rejects.toThrow('TASK_REVIEW_CHANGED');
        else expect((await command(review.token)).ok).toBe(true);
        const restarted = fixtureWorker(f.root);
        await restarted.worker.scheduler.tick();
        await restarted.worker.scheduler.tick();
        expect(f.messages(sessionID).filter(m => m.localId?.startsWith('automation:'))).toHaveLength(action === 'resume' ? 1 : 0);
        const result = await f.receipt('first');
        expect(result.executionDispatched).toBe(action === 'resume');
        expect((await f.receipt('second')).executionDispatched).toBe(false);
        if (action === 'resume') {
            expect(result.seq).toBeGreaterThan(review.seq);
            await expect(f.call('sessions.cancel', { sessionID, requestID: 'remove_' + review.token,
                sendRequestID: 'first', queuedOnly: true })).rejects.toThrow('TASK_REVIEW_CHANGED');
            f.release('first');
        } else {
            expect(result.queueReason).toBe(action === 'ack' ? 'manual_completion_acknowledged' : 'manual_review_cancelled');
            expect(result.seq).toBeUndefined();
            expect(result.turnID).toBeUndefined();
        }
    }, 20000);

    it.each(['failed','cancelled'])('holds queued tasks when a post-admission manual turn ends %s', async status => {
        const f = setup();
        const { sessionID } = await f.create('create-manual-fail');
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'initial-turn', ev: { t: 'turn-start' } } });
        await f.send(sessionID, 'queued-after-fail', 'queued-after-fail.txt');
        await f.worker.scheduler.tick();
        expect(await f.receipt('queued-after-fail')).toMatchObject({ executionState: 'waiting-resource', queueReason: 'session_turn', executionDispatched: false });

        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'initial-turn', ev: { t: 'turn-end', status: 'cancelled' } } });
        f.appendEvent(sessionID, { role: 'user', content: { type: 'text', text: 'manual retry' }, meta: { sentFrom: 'web' } });
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'manual-fail-turn', time: Date.now() + 1000, ev: { t: 'turn-start' } } });
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'manual-fail-turn', time: Date.now() + 2000, ev: { t: 'turn-end', status } } });
        await until(async () => {
            await f.worker.scheduler.tick();
            return (await f.receipt('queued-after-fail')).executionState === 'blocked';
        });
        expect(await f.receipt('queued-after-fail')).toMatchObject({
            executionState: 'blocked',
            queueReason: 'manual_turn_interrupted_review_required', review: { state: status, canResume: true },
            executionDispatched: false,
            canCancel: true,
        });
    }, 20000);

    it('distinguishes unattributed manual turn (no false claim; holds queued tasks after manual completion/failure) from verified continuation', async () => {
        const f = setup();
        const { sessionID } = await f.create('create-manual');
        f.markCodexQuota(sessionID);
        await f.send(sessionID, 'orig', 'missing-directory/fail.txt');
        await f.worker.scheduler.tick();
        f.release('orig');
        await until(async () => {
            await f.worker.scheduler.tick();
            return (await f.receipt('orig')).executionState === 'blocked';
        });
        expect(await f.receipt('orig')).toMatchObject({ queueReason: 'usage_limit_exceeded' });
        const origReceipt = await f.receipt('orig');

        // Queue a follow-up while blocked on an earlier synthetic turn, then manual user sends seq 2649 + real turn seq 2650
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'manual-turn-running', ev: { t: 'turn-start' } } });
        await f.send(sessionID, 'queued-cont', 'dup-risk.txt');
        await f.worker.scheduler.tick();
        expect(await f.receipt('queued-cont')).toMatchObject({ executionState: 'waiting-resource', queueReason: 'session_turn', executionDispatched: false });

        // Manual UI input (no dotSendRequestId) + real manual turn starting AFTER queued-cont was admitted
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'manual-turn-running', ev: { t: 'turn-end', status: 'cancelled' } } });
        f.appendEvent(sessionID, { role: 'user', content: { type: 'text', text: 'manual continue' }, meta: { sentFrom: 'web' } });
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'turn-2650', time: Date.now() + 1000, ev: { t: 'turn-start' } } });
        await f.worker.scheduler.tick();
        // Original task must NOT falsely claim turn-2650
        expect((await f.receipt('orig')).turnID).toBe(origReceipt.turnID);
        expect(await f.receipt('queued-cont')).toMatchObject({ executionState: 'waiting-resource', queueReason: 'session_turn', executionDispatched: false });

        // Manual turn completes -> queued-cont must NOT blindly auto-dispatch (prevent duplicate execution/deploy)
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'turn-2650', time: Date.now() + 2000, ev: { t: 'turn-end', status: 'completed' } } });
        await f.worker.scheduler.tick();
        await f.worker.scheduler.tick();
        expect(await f.receipt('queued-cont')).toMatchObject({
            executionState: 'blocked',
            queueReason: 'manual_turn_completed_review_required',
            executionDispatched: false,
            canCancel: true,
        });
    }, 20000);

    it('associates verified manual continuation (matching dotSendRequestId) after usageLimitExceeded and settles cleanly', async () => {
        const f = setup();
        const { sessionID } = await f.create('create-verified');
        f.markCodexQuota(sessionID);
        await f.send(sessionID, 'orig', 'missing-directory/fail.txt');
        await f.worker.scheduler.tick();
        f.release('orig');
        await until(async () => {
            await f.worker.scheduler.tick();
            return (await f.receipt('orig')).executionState === 'blocked';
        });

        // Verified manual continuation carrying dotSendRequestId === 'orig'
        f.appendEvent(sessionID, { role: 'user', content: { type: 'text', text: 'continue after quota' }, meta: { sentFrom: 'web', dotSendRequestId: 'orig' } });
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'turn-verified-2', time: Date.now(), ev: { t: 'turn-start' } } });
        await f.worker.scheduler.tick();
        expect(await f.receipt('orig')).toMatchObject({ executionState: 'running', turnID: 'turn-verified-2' });

        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'turn-verified-2', time: Date.now() + 100, ev: { t: 'text', text: 'done' } } });
        f.appendEvent(sessionID, { role: 'session', content: { role: 'agent', turn: 'turn-verified-2', time: Date.now() + 200, ev: { t: 'turn-end', status: 'completed' } } });
        await f.worker.scheduler.tick();
        expect(await f.receipt('orig')).toMatchObject({ executionState: 'completed', turnID: 'turn-verified-2' });
    }, 20000);

    it('folds immediate supplement targeting an undispatched queued task without creating a second task, preserves requirement across restart, and keeps explicit delivery=queue independent', async () => {
        const f = setup();
        const { sessionID } = await f.create('create-supp');
        // Occupy session with an active turn so queued-1 stays waiting-resource with no turnID
        await f.send(sessionID, 'active-0', 'active-0.txt');
        await f.worker.scheduler.tick();
        await until(() => f.messages(sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));

        const queued1 = await f.send(sessionID, 'queued-1', 'first-resume.txt');
        await f.worker.scheduler.tick();
        expect(await f.receipt('queued-1')).toMatchObject({ executionState: 'waiting-resource', queueReason: 'session_turn', executionDispatched: false });

        // Immediate supplement targeting queued-1 (no turnID yet) -> MUST fold into queued-1, NOT create a 2nd task!
        const folded = await f.send(sessionID, 'supp-1', 'extra requirement A', { sendRequestID: 'queued-1', delivery: 'immediate' });
        expect(folded).toMatchObject({
            queueID: queued1.queueID,
            deliveryState: 'queued',
            deliveryReason: 'merged_into_queued_send',
        });
        expect(f.worker.queue.tasks().filter(t => t.sessionID === sessionID)).toHaveLength(2); // active-0 + queued-1 ONLY

        // Retry same supplement after Worker restart -> idempotent dedupe
        const restarted = fixtureWorker(f.root);
        const replay = await restarted.call('sessions.send', { requestID: 'supp-1', sessionID, text: 'extra requirement A', sendRequestID: 'queued-1', delivery: 'immediate' });
        expect(replay.ok).toBe(true);
        expect(replay.data).toMatchObject({ queueID: queued1.queueID, deliveryState: 'queued', deliveryReason: 'merged_into_queued_send' });

        // Explicit delivery='queue' is an independent follow-up intent -> MUST remain a separate queued task!
        const independent = await restarted.call('sessions.send', { requestID: 'indep-2', sessionID, text: 'independent.txt', sendRequestID: 'queued-1', delivery: 'queue' });
        expect(independent.ok).toBe(true);
        expect(independent.data.queueID).not.toBe(queued1.queueID);
        expect(independent.data).toMatchObject({ deliveryState: 'queued', deliveryReason: 'requested_queue' });
        expect(restarted.worker.queue.tasks().filter(t => t.sessionID === sessionID)).toHaveLength(3);

        // Release active-0 -> queued-1 dispatches ONCE with combined text containing extra requirement A
        f.release('active-0');
        await until(async () => {
            await restarted.worker.scheduler.tick();
            return restarted.worker.queue.tasks().find(t => t.requestID === 'queued-1')?.state === 'running';
        });
        const sentMsg = restarted.messages(sessionID).find(m => m.localId && m.content?.content?.text?.includes('first-resume.txt'));
        expect(sentMsg?.content?.content?.text).toContain('extra requirement A');
        expect(restarted.worker.queue.tasks().find(t => t.requestID === 'indep-2')?.state).toBe('waiting-resource');
    }, 20000);

    it('consolidates pre-existing overlapping steer_turn_unavailable queued tasks (15b190f7 + 615e06b9 pattern) before dispatch without losing added requirements', async () => {
        const f = setup();
        const { sessionID } = await f.create('create-legacy-overlap');
        await f.send(sessionID, 'active-0', 'active-0.txt');
        await f.worker.scheduler.tick();
        await until(() => f.messages(sessionID).some(m => m.content?.content?.ev?.t === 'turn-start'));

        const target = await f.send(sessionID, 'resume-15b', 'resume-base.txt');
        // Simulate legacy Worker state: a second queued task enqueued via steer_turn_unavailable targeting resume-15b
        const overlap = await f.send(sessionID, 'supp-615', 'added-constraint-615');
        const steerDir = join(f.worker.queue.directory, 'turn-steer', hash('client-a\ngrant-a'));
        const steerJournal = new Journal<any>(steerDir);
        const taskRow = f.worker.queue.taskByRequest('grant-a', 'supp-615')!;
        steerJournal.save({
            requestID: 'supp-615',
            method: 'sessions.send',
            sessionID,
            machineID: 'machine',
            sendRequestID: 'resume-15b',
            authorization: taskRow.authorization,
            fingerprint: hash(canonicalBody({ sessionID, requestID: 'supp-615', text: 'added-constraint-615', sendRequestID: 'resume-15b', delivery: 'immediate' })),
            state: 'queued',
            reason: 'steer_turn_unavailable',
        });

        await f.worker.scheduler.tick();
        f.release('active-0');
        await until(async () => {
            await f.worker.scheduler.tick();
            return f.worker.queue.tasks().find(t => t.requestID === 'resume-15b')?.state === 'running';
        });

        // resume-15b dispatched ONCE with added-constraint-615 folded in; supp-615 cancelled/merged so it never runs a second time!
        const sentMsg = f.messages(sessionID).find(m => m.localId && m.content?.content?.text?.includes('resume-base.txt'));
        expect(sentMsg?.content?.content?.text).toContain('added-constraint-615');
        expect(await f.receipt('supp-615')).toMatchObject({
            queueID: overlap.queueID,
            executionState: 'cancelled',
            queueReason: 'merged_into_target_send',
            deliveryState: 'queued',
            deliveryReason: 'merged_into_target_send',
        });
        expect(f.worker.queue.taskByRequest('grant-a', 'supp-615')?.state).toBe('cancelled');
        expect(f.worker.queue.taskByRequest('grant-a', 'supp-615')?.reason).toBe('merged_into_target_send');
    }, 20000);
});
