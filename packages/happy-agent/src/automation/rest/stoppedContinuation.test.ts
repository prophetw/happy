import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import type { MessagePage, Transport } from '../relay';
import { TaskQueue, continuableTask, recoverableFailedTask } from './taskQueue';
import { TaskScheduler } from './taskScheduler';
import { claimContinuation, continuationLink, verifyManualTurn, oldEndStateForTask } from './turnContinuation';
import { TurnSteering } from './turnSteer';
import { ScopedWorker } from './worker';
import type { Connection, WorkerRegistration } from './schema';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

const userRow = (seq: number, text: string, localId: string, meta: Record<string, unknown> = {}) => ({
    id: `u-${seq}`,
    seq,
    localId,
    content: { role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'happy-automation', ...meta } },
});
const turnRow = (seq: number, turnID: string, status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled', time = 1000 + seq) => ({
    id: `t-${seq}`,
    seq,
    localId: null as string | null,
    content: {
        role: 'session',
        content: {
            role: 'agent',
            turn: turnID,
            time,
            ev: status === 'running' ? { t: 'turn-start' } : { t: 'turn-end', status },
        },
    },
});
const textRow = (seq: number, turnID: string, text: string) => ({
    id: `m-${seq}`,
    seq,
    localId: null as string | null,
    content: { role: 'session', content: { role: 'agent', turn: turnID, ev: { t: 'text', text } } },
});

function createRig() {
    const root = mkdtempSync(join(tmpdir(), 'happy-stopped-cont-'));
    roots.push(root);
    const projectDir = join(root, 'repo');
    mkdirSync(projectDir, { recursive: true });
    const sessionID = 'sess-1';
    const machineID = 'mach-1';
    const workerID = 'worker-1';
    const grantA = {
        id: 'grant-a', clientID: 'client-a', userID: 'user-a', workerID, machineID,
        clientFingerprint: hash('client-a'), workerFingerprint: hash('worker-pub'),
        credentialMode: 'bearer',
        state: 'approved', methods: ['machines.list', 'sessions.list', 'tasks.create', 'requests.get', 'sessions.send', 'sessions.status', 'sessions.logs', 'sessions.result', 'sessions.cancel', 'options.list'],
        projectID: 'proj-a', projectDirectory: projectDir, sessionIDs: [sessionID],
        createdAt: 1, expiresAt: Date.now() + 3600_000,
    } as unknown as Connection;
    const grantB: Connection = {
        ...grantA, id: 'grant-b', clientID: 'client-b', userID: 'user-b', clientFingerprint: hash('client-b'),
    } as Connection;
    const grantC: Connection = {
        ...grantA, id: 'grant-c', clientID: 'client-c', clientFingerprint: hash('client-c'), dotReceiptOnly: true,
    } as Connection;
    const grants = new Map<string, Connection>([['grant-a', grantA], ['grant-b', grantB], ['grant-c', grantC]]);
    const registration: WorkerRegistration = {
        id: workerID, userID: 'user-a', name: 'test', publicKey: 'worker-pub', machineID,
        projects: [{ id: 'proj-a', directory: projectDir, sessionIDs: [sessionID] }],
        methods: grantA.methods, protocol: 1,
        directorySelection: { roots: [projectDir] }, projectConcurrency: 2,
    } as WorkerRegistration;

    const rows: MessagePage['messages'] = [
        userRow(2, 'original task', 'automation:orig-send'),
        turnRow(3, 'turn-1', 'running'),
        textRow(4, 'turn-1', 'working before reboot'),
    ];
    let processState: 'running' | 'stopped' = 'stopped';
    let hostPid = 1001;
    const sessionObj = () => ({
        id: sessionID,
        seq: rows.at(-1)?.seq ?? 0,
        encryption: { variant: 'dataKey' as const, key: new Uint8Array(32) },
        metadata: { machineId: machineID, path: projectDir, flavor: 'agy', hostPid, lifecycleState: processState === 'running' ? 'running' : 'archived' },
        daemonProcessID: processState === 'running' ? hostPid : undefined,
    });
    const transport: Transport = {
        machines: async () => [{ id: machineID, seq: 1, encryption: { variant: 'dataKey', key: new Uint8Array(32) }, metadata: {} }] as any,
        sessions: async () => ({ sessions: [sessionObj()], nextCursor: null }) as any,
        localSessions: () => [sessionObj()] as any,
        localSessionStopped: () => processState === 'stopped',
        rpc: async (_m, input) => {
            if (input.operation === 'capabilities') return { version: 1, operations: ['create', 'request', 'status', 'cancel', 'options'] };
            if (input.operation === 'status') return { version: 1, process: processState };
            return { version: 1 };
        },
        messages: async (_s, cursor, limit) => {
            const slice = rows.filter(r => r.seq > cursor).slice(0, limit);
            const last = slice.at(-1)?.seq ?? cursor;
            return { messages: slice, hasMore: rows.some(r => r.seq > last) };
        },
        messagesBefore: async (_s, before, limit) => {
            const slice = rows.filter(r => r.seq < before).reverse().slice(0, limit);
            const min = slice.at(-1)?.seq ?? before;
            return { messages: slice, hasMore: rows.some(r => r.seq < min) };
        },
        send: async () => ({ id: 'sent', seq: 999 }),
    };

    const queueDir = join(root, 'queue');
    const authDir = join(root, 'auth');
    mkdirSync(authDir, { recursive: true });
    const openWorker = () => new ScopedWorker(
        registration,
        transport,
        authDir,
        async jobID => grants.get(jobID.startsWith('b:') ? 'grant-b' : jobID.startsWith('c:') ? 'grant-c' : 'grant-a')!,
        () => Date.now(),
        p => p,
        async id => grants.get(id)!,
        queueDir,
    );
    let worker = openWorker();
    const wsID = hash('ws-1');
    worker.queue.transaction(state => {
        state.workspaces.push({
            id: wsID, grantID: 'grant-a', projectID: 'proj-a', root: projectDir, cwd: projectDir,
            repository: projectDir, stage: 'ready', execution: { mode: 'legacy', resources: [] },
            fingerprint: hash('ws-1'), sessionID, temporaryDirectory: join(root, 'tmp'), port: 22000,
        });
    });
    const task = worker.queue.enqueue({
        requestID: 'orig-req', grantID: 'grant-a', workerID, sessionID, workspaceID: wsID,
        authorization: hash(canonicalBody({
            id: grantA.id, clientID: grantA.clientID, userID: grantA.userID, workerID: grantA.workerID,
            machineID: grantA.machineID, clientFingerprint: grantA.clientFingerprint,
            workerFingerprint: grantA.workerFingerprint, credentialMode: grantA.credentialMode,
        })),
        text: 'original task', resources: [{ key: 'machine', mode: 'shared' }],
    });
    // Settle exactly like a post-reboot worker stop with no turn-end event.
    worker.queue.update(task.id, t => {
        t.dispatched = true;
        t.state = 'failed';
        t.reason = 'process_stopped_without_result';
        t.seq = 2;
        t.messageID = 'u-2';
        t.turnID = 'turn-1';
        t.cursor = 4;
        t.finishedAt = 2000;
    });

    const getTask = () => worker.queue.taskById(task.id)!;
    const restart = () => { worker = openWorker(); return worker; };
    const call = (grant: Connection, command: Record<string, unknown>) =>
        worker.execute({ id: (grant.id === 'grant-b' ? 'b:' : grant.id === 'grant-c' ? 'c:' : '') + hash(Math.random().toString()),
            workerID, grantID: grant.id, deadline: Date.now() + 30_000, command });
    const setProcess = (next: 'running' | 'stopped', pid = hostPid) => { processState = next; hostPid = pid; };

    return { root, projectDir, sessionID, grantA, grantB, grantC, rows, worker: () => worker, restart, getTask, call, setProcess, transport, sessionObj };
}

describe('stopped task continuation recovery', () => {
    it('sends once across resume events, a late old end and a lost Relay reply', async () => {
        const rig = createRig();
        const queue = rig.worker().queue, task = rig.getTask();
        const [workspace] = queue.workspaces(task.grantID);
        const steering = () => new TurnSteering(queue, rig.transport, rig.grantA, task.authorization,
            async () => {}, async () => rig.sessionObj() as any, () => []);
        const body = { requestID: 'resume-1', sendRequestID: task.requestID, delivery: 'continue' as const,
            turnID: task.turnID, text: '继续' };
        let launches = 0, sends = 0;
        const wake = async () => {
            launches++;
            expect(queue.canResumeStopped(task, [])).toBe(true);
            rig.setProcess('running', 2002);
            rig.rows.push({ id: 'event', seq: 5, localId: null, content: { role: 'agent', content: { type: 'event' } } },
                { id: 'usage', seq: 6, localId: null, content: { role: 'session', content: { role: 'agent', ev: { t: 'service' } } } },
                turnRow(7, 'turn-1', 'failed'));
            return true;
        };
        rig.transport.send = async (_, id, text) => {
            sends++;
            rig.rows.push(userRow(8, text, 'automation:' + id));
            throw Error('lost response');
        };
        expect(await steering().send(task.sessionID, body, workspace, wake)).toMatchObject({ deliveryState: 'pending' });
        expect(await steering().send(task.sessionID, { ...body, requestID: 'resume-2' }, workspace, wake))
            .toMatchObject({ deliveryReason: 'continuation_already_requested' });
        expect(await steering().send(task.sessionID, body, workspace, wake))
            .toMatchObject({ deliveryState: 'delivered', deliveryReason: 'continuation_submitted' });
        expect([launches, sends]).toEqual([1, 1]);
        rig.rows.push(turnRow(9, 'new', 'running'), turnRow(10, 'turn-1', 'completed'), turnRow(11, 'new', 'completed'));
        await rig.restart().tick();
        expect(rig.getTask()).toMatchObject({ turnID: 'new', state: 'completed' });
    });

    it.each(['before', 'during'])('refuses unrelated input %s wake and never sends the continuation', async when => {
        const rig = createRig();
        const queue = rig.worker().queue, task = rig.getTask();
        const steering = new TurnSteering(queue, rig.transport, rig.grantA, task.authorization,
            async () => {}, async () => rig.sessionObj() as any, () => []);
        const unrelated = () => rig.rows.push(userRow(5, 'other', 'manual', { sentFrom: 'web' }), turnRow(6, 'other', 'running'));
        if (when === 'before') unrelated();
        const result = await steering.send(task.sessionID, { requestID: 'resume-1', sendRequestID: task.requestID,
            delivery: 'continue', turnID: task.turnID, text: '继续' }, queue.workspaces(task.grantID)[0],
            async () => { unrelated(); return true; });
        expect(result).toMatchObject({ deliveryState: 'failed', deliveryReason: 'continuation_unverified' });
        expect(continuationLink(queue, task, 'turn-1')).toBeUndefined();
    });

    it('advances a reboot-stopped task across continuation link, serves paginated result, rejects cross-grant read, and stays idempotent on restart and late reads', async () => {
        const rig = createRig();
        const stopped = rig.getTask();
        expect(recoverableFailedTask(stopped)).toBe(true);
        expect(continuableTask(stopped)).toBe(true);

        const link = claimContinuation(rig.worker().queue, stopped, 'op-cont-1', 'mach-1');
        expect(link?.localID).toBeTruthy();

        // Simulate a stale legacy-import task already adopted for the continued turn.
        rig.worker().queue.adoptLegacy({
            requestID: 'legacy-turn-2', workerID: 'worker-1', grantID: 'legacy-import',
            sessionID: rig.sessionID, authorization: '', text: '',
            resources: [{ key: 'machine', mode: 'shared' }], legacy: true,
            seq: 6, turnID: 'turn-2', processID: 2002,
        });

        // Push 120 filler rows so pagination splits automation input (seq 6) and turn-start (seq 7) across ticks/pages.
        rig.setProcess('running', 2002);
        rig.rows.push(userRow(6, '请按原要求继续处理。', 'automation:' + link!.localID!));
        // Tick while turn-start has not yet arrived (caches lastInputLocalID at seq 6).
        await rig.worker().tick();
        expect(rig.getTask()).toMatchObject({ state: 'failed', reason: 'process_stopped_without_result', turnID: 'turn-1' });

        // Now turn-2 starts on the next page, emits work, and completes.
        rig.rows.push(turnRow(7, 'turn-2', 'running'));
        await rig.worker().tick();
        expect(rig.getTask()).toMatchObject({ state: 'running', turnID: 'turn-2', seq: 2, messageID: 'u-2' });
        expect(rig.getTask().reason).toBeUndefined();
        expect(rig.getTask().finishedAt).toBeUndefined();

        for (let i = 8; i <= 65; i++) {
            rig.rows.push(textRow(i, 'turn-2', `chunk-${i}`));
        }
        rig.rows.push(textRow(66, 'turn-2', 'FINAL REPORT BODY'));
        rig.rows.push(turnRow(67, 'turn-2', 'completed'));

        // Restart worker from durable disk state to verify persistence and idempotency.
        rig.restart();
        await rig.worker().tick();
        const done = rig.getTask();
        expect(done).toMatchObject({ state: 'completed', turnID: 'turn-2', cursor: 67, seq: 2, messageID: 'u-2' });
        expect(done.reason).toBeUndefined();
        expect(done.finishedAt).toBeGreaterThan(0);

        // Repeated ticks never revert completed state or turnID.
        await rig.worker().tick();
        expect(rig.getTask()).toMatchObject({ state: 'completed', turnID: 'turn-2', cursor: 67 });

        // Grant A can read the new turn via paginated sessions.result and compact view.
        const page1 = await rig.call(rig.grantA, { version: 1, method: 'sessions.result', sessionID: rig.sessionID, turnID: 'turn-2', cursor: 0, limit: 50 });
        expect(page1).toMatchObject({ ok: true, data: { hasMore: true } });
        const compact = await rig.call(rig.grantA, { version: 1, method: 'sessions.result', sessionID: rig.sessionID, turnID: 'turn-2', view: 'compact' });
        expect(compact).toMatchObject({ ok: true, data: { ready: true, outcome: 'completed', truncated: false } });
        expect((compact as any).data.messages.some((m: any) => m.kind === 'text' && m.text === 'FINAL REPORT BODY')).toBe(true);

        // Receipt points to turn-2 and preserves original requestID and seq.
        const receipt = await rig.call(rig.grantA, { version: 1, method: 'requests.get', requestID: 'orig-req' });
        expect(receipt).toMatchObject({ ok: true, data: { requestID: 'orig-req', executionState: 'completed', turnID: 'turn-2', seq: 2 } });

        // Cross-account and cross-grant reads are strictly rejected.
        await expect(rig.call(rig.grantB, { version: 1, method: 'sessions.result', sessionID: rig.sessionID, turnID: 'turn-2' })).rejects.toMatchObject({ code: 'GRANT_REVOKED' });
        await expect(rig.call(rig.grantC, { version: 1, method: 'sessions.result', sessionID: rig.sessionID, turnID: 'turn-2' })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });

        // Continuation link remains persisted on disk for full audit history.
        expect(continuationLink(rig.worker().queue, { ...done, turnID: 'turn-1' }, 'turn-1')?.localID).toBe(link!.localID);
    });

    it('rejects unrelated completed turn in the same session when no matching continuation link exists', async () => {
        const rig = createRig();
        const link = claimContinuation(rig.worker().queue, rig.getTask(), 'op-cont-1', 'mach-1');
        expect(link?.localID).toBeTruthy();

        rig.setProcess('running', 2002);
        rig.rows.push(
            userRow(5, 'unrelated user task', '11111111-1111-4111-8111-111111111111', { sentFrom: 'web' }),
            turnRow(6, 'unrelated-turn', 'running'),
            textRow(7, 'unrelated-turn', 'UNRELATED OUTPUT'),
            turnRow(8, 'unrelated-turn', 'completed'),
        );
        await rig.worker().tick();
        expect(rig.getTask()).toMatchObject({ state: 'failed', reason: 'process_stopped_without_result', turnID: 'turn-1', cursor: 4 });
    });

    it('supports multiple consecutive post-stop continuations and preserves all links', async () => {
        const rig = createRig();
        const link1 = claimContinuation(rig.worker().queue, rig.getTask(), 'op-cont-1', 'mach-1')!;
        rig.setProcess('running', 2002);
        rig.rows.push(
            userRow(5, 'continue 1', 'automation:' + link1.localID!),
            turnRow(6, 'turn-2', 'running'),
            textRow(7, 'turn-2', 'partial before second reboot'),
        );
        await rig.worker().tick();
        expect(rig.getTask()).toMatchObject({ state: 'running', turnID: 'turn-2' });

        // Second reboot stops turn-2 without turn-end.
        rig.setProcess('stopped', 2002);
        await rig.worker().tick();
        const stopped2 = rig.getTask();
        expect(stopped2).toMatchObject({ state: 'failed', reason: 'process_stopped_without_result', turnID: 'turn-2', cursor: 7 });

        // Second continuation launches turn-3 and finishes.
        const link2 = claimContinuation(rig.worker().queue, stopped2, 'op-cont-2', 'mach-1')!;
        rig.setProcess('running', 3003);
        rig.rows.push(
            userRow(8, 'continue 2', 'automation:' + link2.localID!),
            turnRow(9, 'turn-3', 'running'),
            textRow(10, 'turn-3', 'THIRD TURN FINAL'),
            turnRow(11, 'turn-3', 'completed'),
        );
        await rig.worker().tick();
        expect(rig.getTask()).toMatchObject({ state: 'completed', turnID: 'turn-3', cursor: 11, seq: 2 });
        expect(rig.getTask().reason).toBeUndefined();
        expect(continuationLink(rig.worker().queue, { ...rig.getTask(), turnID: 'turn-1' }, 'turn-1')?.localID).toBe(link1.localID);
        expect(continuationLink(rig.worker().queue, { ...rig.getTask(), turnID: 'turn-2' }, 'turn-2')?.localID).toBe(link2.localID);
    });

    it('advances a reboot-stopped task via verified manual confirmation link (link.confirmed)', async () => {
        const rig = createRig();
        const stopped = rig.getTask();
        rig.setProcess('running', 2002);
        rig.rows.push(
            userRow(5, '继续', '22222222-2222-4222-8222-222222222222', { sentFrom: 'web' }),
            turnRow(6, 'manual-2', 'running'),
            textRow(7, 'manual-2', 'manual done'),
            turnRow(8, 'manual-2', 'completed'),
        );
        const ok = await verifyManualTurn(rig.transport, rig.sessionObj() as any, stopped, { turnID: 'manual-2', seq: 8 },
            { oldEndState: oldEndStateForTask(stopped), allowActive: true });
        expect(ok).toBe(true);
        const link = claimContinuation(rig.worker().queue, stopped, 'op-confirm-1', 'mach-1', { turnID: 'manual-2', seq: 8 });
        expect(link?.confirmed).toEqual({ turnID: 'manual-2', seq: 8 });

        await rig.worker().tick();
        expect(rig.getTask()).toMatchObject({ state: 'completed', turnID: 'manual-2', cursor: 8, seq: 2 });
        expect(rig.getTask().reason).toBeUndefined();
    });
});
