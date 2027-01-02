import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalBody } from './auth';
import { HTTPWorkerRunner, ScopedWorker } from './worker';
import { ApiError, type Connection, type WorkerRegistration } from './schema';
import { methods } from '../control';
import { setWin32ProcessProviderForTests } from './win32Process';
import { hash } from '../journal';
import type { DecryptedSession } from '../../api';
import type { MessagePage, Transport } from '../relay';

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'happy-worker-efficiency-')); roots.push(root);
    const registration: WorkerRegistration = { id: 'worker', userID: 'owner', name: 'Fixture', publicKey: 'fixture', machineID: 'machine', projects: [], methods: [], protocol: 1 };
    const sessions: DecryptedSession[] = [];
    const histories = new Map<string, MessagePage['messages']>();
    const transport: Transport = {
        machines: vi.fn(async () => [{ id: 'machine' }] as any),
        sessions: vi.fn(async () => ({ sessions, nextCursor: null })),
        messages: vi.fn(async (session, cursor, limit) => {
            const tail = (histories.get(session.id) ?? []).filter(message => message.seq > cursor);
            return { messages: tail.slice(0, limit), hasMore: tail.length > limit };
        }),
        rpc: vi.fn(async () => ({ version: 1, process: 'unknown' })),
        send: vi.fn(async () => { throw Error('unexpected_send'); }),
    };
    const worker = () => new ScopedWorker(registration, transport, join(root, 'worker'), async () => { throw Error('unexpected_authorization'); }, Date.now, undefined, undefined, join(root, 'queue'));
    const session = (id: string) => { const value = { id, seq: 1000, metadata: { machineId: 'machine', path: root, hostPid: 99999999 } } as DecryptedSession; sessions.push(value); histories.set(id, []); return value; };
    return { root, registration, transport, sessions, histories, worker, session };
}
const text = (seq: number) => ({ id: 'm' + seq, seq, localId: null, content: { role: 'user', content: { type: 'text', text: 'fixture' } } });
const input = (seq: number) => ({ ...text(seq), localId: 'automation:input-' + seq });
const turn = (seq: number, id: string, status?: 'completed' | 'failed') => ({ id: 'm' + seq, seq, localId: null,
    content: { role: 'session', content: { role: 'agent', turn: id, ev: status ? { t: 'turn-end', status } : { t: 'turn-start' } } } });

it('lists idle sessions once per page and reads the adoption queue once instead of once per session', async () => {
    const f = fixture(); for (let n = 0; n < 24; n++) f.session('session-' + n);
    const worker = f.worker(), reads = vi.spyOn(worker.queue, 'tasks');
    await worker.tick();
    expect(f.transport.sessions).toHaveBeenCalledTimes(1);
    // Upgrade snapshot, adoption snapshot, scheduler observation snapshot.
    expect(reads.mock.calls.length).toBeLessThanOrEqual(3);
    expect(f.transport.send).not.toHaveBeenCalled();
});

it('leaves confirmed stopped local sessions out of discovery until they resume', async () => {
    const f = fixture();
    const retired = Array.from({ length: 100 }, (_, n) => f.session('retired-' + n));
    const stopped = new Set(retired.map(session => session.id));
    const session = f.session('running');
    f.transport.localSessions = () => f.sessions;
    f.transport.localSessionStopped = id => stopped.has(id);
    const worker = f.worker();

    await worker.tick();
    expect(f.transport.sessions).not.toHaveBeenCalled();
    expect(f.transport.rpc).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.transport.messages).mock.calls.map(([record]) => record.id)).toEqual([session.id]);

    stopped.delete(retired[0].id);
    f.histories.set(retired[0].id, [input(1), turn(2, 'resumed')]);
    await worker.tick();
    expect(worker.queue.tasks()).toMatchObject([{ sessionID: retired[0].id, state: 'running', turnID: 'resumed' }]);
    expect(f.transport.send).not.toHaveBeenCalled();
});

it('uses one background claim pass while multiple old session checks finish', async () => {
    const f = fixture(), worker = f.worker();
    const gates = new Map(Array.from({ length: 8 }, (_, i) => {
        const session = f.session('old-' + i);
        let release!: () => void;
        const promise = new Promise<void>(resolve => { release = resolve; });
        return [session.id, { promise, release }] as const;
    }));
    vi.mocked(f.transport.messages).mockImplementation(async session => {
        await gates.get(session.id)?.promise;
        return { messages: [], hasMore: false };
    });
    const task = worker.queue.enqueue({ requestID: 'pending', workerID: 'worker', grantID: 'fixture',
        sessionID: 'target', authorization: '', text: 'fixture', resources: [] });
    worker.queue.update(task.id, current => { current.notBefore = Date.now() + 60000; });
    const claim = vi.spyOn(worker.queue, 'claim'), onError = vi.fn();
    await worker.tick({ signal: new AbortController().signal, onError });
    expect(claim).toHaveBeenCalledTimes(1);
    for (const gate of gates.values()) {
        gate.release();
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    await worker.drain();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
});

it('consumes only the new tail after a multi-page history and reconstructs it after restart', async () => {
    const f = fixture(), session = f.session('history');
    f.histories.set(session.id, [...Array.from({ length: 250 }, (_, n) => text(n + 1)), input(251), turn(252, 'first'), turn(253, 'first', 'completed')]);
    const worker = f.worker(); await worker.tick();
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([0, 100, 200]);
    vi.mocked(f.transport.messages).mockClear();
    await worker.tick();
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([253]);
    f.histories.get(session.id)!.push(input(254), turn(255, 'second'));
    vi.mocked(f.transport.messages).mockClear(); await worker.tick();
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([253]);
    vi.mocked(f.transport.messages).mockClear(); await f.worker().tick();
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([0, 100, 200]);
    expect(f.transport.send).not.toHaveBeenCalled();
});

it('does not commit a partial history when a later page fails', async () => {
    const f = fixture(), session = f.session('partial');
    f.histories.set(session.id, Array.from({ length: 150 }, (_, n) => text(n + 1)));
    const worker = f.worker(), read = vi.mocked(f.transport.messages).getMockImplementation()!;
    vi.mocked(f.transport.messages).mockImplementationOnce(read).mockRejectedValueOnce(Error('temporary_failure'));
    await expect(worker.tick()).rejects.toThrow('temporary_failure');
    vi.mocked(f.transport.messages).mockClear(); await worker.tick();
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([0, 100]);
});

it('rebuilds the observation if session ownership metadata changes or the stream sequence regresses', async () => {
    const f = fixture(), session = f.session('rebound'); f.histories.set(session.id, [text(1)]);
    const worker = f.worker(); await worker.tick();
    (session.metadata as any).hostPid++;
    vi.mocked(f.transport.messages).mockClear(); await worker.tick();
    expect(vi.mocked(f.transport.messages).mock.calls[0][1]).toBe(0);
    session.seq = 0;
    vi.mocked(f.transport.messages).mockClear(); await worker.tick();
    expect(vi.mocked(f.transport.messages).mock.calls[0][1]).toBe(0);
});

it('reconciles a terminal legacy turn after a stopped process is confirmed', async () => {
    const f = fixture(), session = f.session('running-legacy'), worker = f.worker();
    vi.mocked(f.transport.rpc).mockResolvedValue({ version: 1, process: 'unknown' });
    f.histories.set(session.id, [input(1), turn(2, 'first')]);
    const task = worker.queue.adoptLegacy({ requestID: 'legacy-first', workerID: 'worker', grantID: 'legacy-import', sessionID: session.id,
        authorization: '', text: '', resources: [{ key: 'machine', mode: 'exclusive' }], legacy: true, seq: 1, turnID: 'first', processID: 99999999 });
    await worker.tick(); expect(worker.queue.tasks().find(value => value.id === task.id)?.state).toBe('running');
    f.histories.get(session.id)!.push(...Array.from({ length: 150 }, (_, n) => text(n + 3)), turn(153, 'first', 'completed'));
    vi.mocked(f.transport.rpc).mockResolvedValue({ version: 1, process: 'stopped' });
    f.transport.localSessions = () => f.sessions;
    f.transport.localSessionStopped = id => id === session.id;
    vi.mocked(f.transport.messages).mockClear();
    await worker.tick();
    expect(worker.queue.tasks().find(value => value.id === task.id)?.state).toBe('completed');
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([2, 102]);
    expect(f.transport.rpc).toHaveBeenCalledTimes(2);
    expect(f.transport.send).not.toHaveBeenCalled();
});

it('does not attribute a new pending input to the cached completed turn or dispatch it again', async () => {
    const f = fixture(), session = f.session('followup'), worker = f.worker();
    vi.mocked(f.transport.rpc).mockResolvedValue({ version: 1, process: 'unknown' });
    f.histories.set(session.id, [input(1), turn(2, 'first'), turn(3, 'first', 'completed')]);
    await worker.tick(); expect(worker.queue.tasks()).toHaveLength(0);
    f.histories.get(session.id)!.push(input(4));
    await worker.tick();
    const [task] = worker.queue.tasks();
    expect(task.seq).toBe(4); expect(task.turnID).toBeUndefined(); expect(task.state).toBe('running');
    expect(task.resources).toEqual([{ key: 'machine', mode: 'exclusive' }]);
    f.histories.get(session.id)!.push(turn(5, 'second'), turn(6, 'second', 'completed'));
    await worker.tick();
    expect(worker.queue.tasks().find(value => value.id === task.id)?.state).toBe('completed');
    expect(f.transport.send).not.toHaveBeenCalled();
});

it('shares only unsent observation grant checks and keeps rechecks, sends and history proofs independent', async () => {
    const f = fixture();
    let revoked = false;
    const request = vi.fn(async (_method: string, route: string, { grantID, observe }: any) => {
        expect(route).toBe('/worker/authorize');
        if (revoked && !observe) return { ok: false, error: { code: 'GRANT_REVOKED' } };
        return { ok: true, data: { id: grantID, dotBinding: {}, methods: ['sessions.status'], expiresAt: observe?.deadline } };
    });
    const runner = new HTTPWorkerRunner({ request } as any, f.registration, f.transport, join(f.root, 'worker'), Date.now, undefined, join(f.root, 'queue'));
    const authorize = runner.worker['authorizeGrant']!;
    const a = { requestID: 'first', sessionID: 'one', deadline: Date.now() + 10000 };
    const b = { requestID: 'second', sessionID: 'two', deadline: a.deadline };
    const first = Promise.all([authorize('same', a), authorize('same', b), authorize('other', b), authorize('same')]);
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(3);
    revoked = true;
    const recheck = Promise.all([authorize('same', a), authorize('same', b)]);
    await expect(authorize('same')).rejects.toMatchObject({ code: 'GRANT_REVOKED' });
    expect((await first).map(g => g.id)).toEqual(['same', 'same', 'other', 'same']);
    await recheck;
    expect(request).toHaveBeenCalledTimes(7);
    expect(request.mock.calls.flatMap(([, , body]) => body.observe ? [body.observe] : [])).toEqual([a, b]);
});

function runnerFixture() {
    const f = fixture();
    const request = vi.fn(async (_method: string, path: string) => ({ ok: true, data: path === '/compatibility' ? { projectScopes: 1 } : null }));
    const runner = new HTTPWorkerRunner({ request } as any, f.registration, f.transport, join(f.root, 'worker'), Date.now, undefined, join(f.root, 'queue'));
    const tick = vi.spyOn(runner.worker, 'tick').mockResolvedValue();
    const controller = new AbortController(), events: { state: string; code?: string }[] = [];
    const running = runner.run(controller.signal, 250, event => { events.push(event); });
    return { ...f, runner, request, tick, events, stop: async () => { controller.abort(); await running; } };
}

it('keeps polling frequently but reports a steady connection only at startup and every 30 seconds', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1_000_000);
    const f = runnerFixture();
    try {
        await vi.advanceTimersByTimeAsync(29_750);
        expect(f.events).toEqual([{ state: 'connected' }]);
        expect(f.request.mock.calls.filter(call => call[1] === '/worker/poll').length).toBeGreaterThan(100);
        await vi.advanceTimersByTimeAsync(250);
        expect(f.events).toEqual([{ state: 'connected' }, { state: 'connected' }]);
    } finally { await f.stop(); }
});

it('retains scheduler failure across healthy polls and reports recovery only after a successful tick', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1_000_000);
    const f = runnerFixture(); f.tick.mockRejectedValue(new ApiError('QUEUE_UNAVAILABLE', 503));
    try {
        await vi.advanceTimersByTimeAsync(2250);
        expect(f.events.at(-1)).toEqual({ state: 'unavailable', code: 'QUEUE_UNAVAILABLE' });
        const count = f.events.length;
        await vi.advanceTimersByTimeAsync(500);
        expect(f.events).toHaveLength(count);
        f.tick.mockResolvedValue(); await vi.advanceTimersByTimeAsync(500);
        expect(f.events.at(-1)).toEqual({ state: 'connected' });
    } finally { await f.stop(); }
});

it('reports changed channel failures and recovery immediately and survives a throwing logger', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1_000_000);
    const f = runnerFixture();
    try {
        await vi.advanceTimersByTimeAsync(0);
        f.request.mockRejectedValue(new ApiError('FIRST_FAILURE', 503)); await vi.advanceTimersByTimeAsync(250);
        expect(f.events.at(-1)).toEqual({ state: 'unavailable', code: 'FIRST_FAILURE' });
        f.request.mockRejectedValue(new ApiError('SECOND_FAILURE', 503)); await vi.advanceTimersByTimeAsync(250);
        expect(f.events.at(-1)).toEqual({ state: 'unavailable', code: 'SECOND_FAILURE' });
        f.request.mockResolvedValue({ ok: true, data: null }); await vi.advanceTimersByTimeAsync(250);
        expect(f.events.at(-1)).toEqual({ state: 'connected' });
    } finally { await f.stop(); }
    const controller = new AbortController();
    const running = f.runner.run(controller.signal, 250, () => { throw Error('logger_failed'); });
    await vi.advanceTimersByTimeAsync(500); controller.abort(); await running;
});

function observeTaskFixture(sessionID = 'observed-session', admitted = false) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'happy-observe-efficiency-')));
    roots.push(root);
    const registration: WorkerRegistration = {
        id: 'worker', userID: 'owner', name: 'Fixture', publicKey: 'fixture-key', machineID: 'machine',
        projects: [{ id: 'project', directory: root, sessionIDs: [sessionID] }],
        methods: [...methods], protocol: 1,
    };
    const grant: Connection = {
        id: 'grant-a', clientID: 'client-a', clientName: 'Client A', clientFingerprint: 'client-fp',
        userID: 'owner', workerID: 'worker',
        workerFingerprint: hash('fixture-key'), machineID: 'machine', projectID: 'project', projectDirectory: root,
        sessionIDs: [sessionID], methods: [...methods], expiresAt: Date.now() + 600_000, state: 'approved',
        createdAt: Date.now(), pendingUntil: Date.now(), digest: '0'.repeat(64), challenge: 'challenge',
    };
    const session = {
        id: sessionID, seq: 1000, createdAt: 0, updatedAt: 0, active: true, activeAt: 0,
        encryption: { variant: 'dataKey', key: Buffer.alloc(32, 1) },
        metadata: { machineId: 'machine', path: root, hostPid: 99999999, flavor: 'codex' },
        agentState: {},
    } as unknown as DecryptedSession;
    const messages: MessagePage['messages'] = [];
    const authorizeGrant = vi.fn(async () => grant);
    const transport: Transport = {
        machines: vi.fn(async () => [{ id: 'machine', active: true }] as any),
        localSessions: () => [session],
        localSessionStopped: () => false,
        sessions: vi.fn(async () => ({ sessions: [session], nextCursor: null })),
        messages: vi.fn(async (_session, cursor = 0, limit = 100) => {
            const tail = messages.filter(message => message.seq > cursor);
            return { messages: tail.slice(0, limit), hasMore: tail.length > limit };
        }),
        rpc: vi.fn(async (_machine, input) => {
            if (input.operation === 'capabilities') return { version: 1, operations: ['create', 'request', 'status', 'cancel'] };
            if (input.operation === 'status') return { version: 1, process: 'running' };
            return { version: 1, errorCode: 'NOT_FOUND' };
        }),
        send: vi.fn(async () => { throw Error('unexpected_send'); }),
    };
    const restart = () => new ScopedWorker(registration, transport, join(root, 'worker'),
        async () => grant, () => Date.now(), undefined, authorizeGrant, join(root, 'queue'));
    const worker = restart();
    const workspaceID = hash('workspace');
    if (admitted) worker.queue.transaction(s => s.workspaces.push({
        id: workspaceID, grantID: grant.id, projectID: 'project', root, cwd: root, repository: root,
        temporaryDirectory: root, port: 20001, fingerprint: hash(root), sessionID, stage: 'ready',
        execution: { mode: 'worktree', resources: [], closeout: 'reclaim' },
        admission: { machineID: 'machine', projectID: 'project', grantID: grant.id, createRequestID: 'create',
            ownerID: 'owner', root: '/fixture', workspaceID, policy: hash('policy'), choice: 'reclaim' },
    }));
    const task = worker.queue.enqueue({
        workspaceID: admitted ? workspaceID : undefined,
        requestID: 'req-1', grantID: grant.id, workerID: registration.id, sessionID,
        authorization: hash(canonicalBody({
            id: grant.id, clientID: grant.clientID, userID: grant.userID, workerID: grant.workerID,
            machineID: grant.machineID, clientFingerprint: grant.clientFingerprint,
            workerFingerprint: grant.workerFingerprint, credentialMode: grant.credentialMode,
        })),
        text: 'work', resources: [],
    });
    worker.queue.update(task.id, current => {
        current.state = 'running';
        current.dispatched = true;
        current.seq = 250;
    });
    const read = (command: Record<string, unknown>, target = worker) => target.execute({
        id: 'lookup', grantID: grant.id, workerID: registration.id, command: { version: 1, ...command }, deadline: Date.now() + 15000,
    });
    return { root, session, messages, authorizeGrant, transport, worker, task, read, restart, grant, registration };
}

it('uses a scoped single-session read for foreground and background observation without reusing authorization', async () => {
    const f = observeTaskFixture();
    const lookup = vi.fn(async () => f.session);
    f.transport.sessionById = lookup;
    const query = { method: 'sessions.status', sessionID: f.session.id };
    expect(await f.read(query)).toMatchObject({ ok: true });
    expect(lookup).toHaveBeenCalledWith(f.session.id, expect.any(AbortSignal));
    lookup.mockClear();
    await f.worker.scheduler.tick();
    expect(lookup).toHaveBeenCalled();
    expect(f.transport.sessions).not.toHaveBeenCalled();
    const meta = f.session.metadata as Record<string, unknown>;
    vi.mocked(f.transport.messages).mockClear();
    for (const changed of [{ id: 'wrong' }, { metadata: { ...meta, machineId: 'other' } }, { metadata: { ...meta, path: '/other' } }]) {
        lookup.mockResolvedValueOnce({ ...f.session, ...changed });
        expect(await f.read(query)).toMatchObject({ ok: false });
    }
    expect(f.transport.messages).not.toHaveBeenCalled();
    lookup.mockImplementationOnce(async () => { f.grant.state = 'revoked'; return f.session; });
    await expect(f.read(query)).rejects.toMatchObject({ code: 'GRANT_REVOKED' });
});

it('binds only a new start after the original send, never a preceding end flushed late', async () => {
    const f = observeTaskFixture();
    f.messages.push(turn(251, 'old', 'completed'));
    await f.worker.scheduler.tick();
    expect(f.worker.queue.taskById(f.task.id)?.turnID).toBeUndefined();
    f.messages.push(turn(252, 'old'), turn(253, 'original'), turn(254, 'original', 'completed'));
    await f.worker.scheduler.tick();
    expect(f.worker.queue.taskById(f.task.id)).toMatchObject({ state: 'completed', turnID: 'original' });
});

function reportFixture() {
    const f = observeTaskFixture('report', true);
    const answer = { ...text(252), content: { role: 'session', content: {
        role: 'agent', turn: 'original', ev: { t: 'text', text: 'original report' } } } };
    f.messages.push(turn(251, 'original'), answer, turn(253, 'original', 'completed'));
    const before = vi.fn<NonNullable<Transport['messagesBefore']>>(async (_session, cursor, limit) => {
        const rows = f.messages.filter(row => row.seq < cursor).reverse();
        return { messages: rows.slice(0, limit), hasMore: rows.length > limit };
    });
    f.transport.messagesBefore = before;
    const receipt = () => f.read({ method: 'requests.get', requestID: f.task.requestID });
    return { ...f, before, receipt, answer };
}

it('commits completion and answers concurrent receipts while one background closeout read is stalled', async () => {
    const f = reportFixture();
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const read = f.before.getMockImplementation()!;
    f.before.mockImplementation(async (...args) => { await pause; return read(...args); });
    try {
        const observe = f.worker.scheduler.tick();
        await vi.waitFor(() => expect(f.worker.queue.taskById(f.task.id)?.state).toBe('completed'), { timeout: 800 });
        await observe;
        await f.worker.tick();
        await vi.waitFor(() => expect(f.before).toHaveBeenCalledTimes(1));
        const replies = await Promise.all([f.receipt(), f.receipt()]);
        for (const reply of replies) expect(reply).toMatchObject({ ok: true, data: { executionState: 'completed', turnID: 'original' } });
        await f.worker.tick();
        expect(f.before).toHaveBeenCalledTimes(1);
        expect(f.worker.queue.taskById(f.task.id)?.reportDigest).toBeUndefined();
    } finally { release(); await f.worker.drain(); }
    expect(f.worker.queue.taskById(f.task.id)?.reportDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(f.transport.send).not.toHaveBeenCalled();
});

it('backs off truncated reports, recovers after restart, and never signs an incomplete report', async () => {
    const f = reportFixture();
    f.answer.content.content.ev.text = '字'.repeat(16001);
    await f.worker.scheduler.tick();
    await f.worker.tick();
    await f.worker.drain();
    await Promise.all([f.receipt(), f.receipt()]);
    await f.worker.tick();
    expect(f.before).toHaveBeenCalledTimes(1);
    expect(f.worker.queue.taskById(f.task.id)?.reportDigest).toBeUndefined();
    expect(await f.read({ method: 'sessions.result', sessionID: 'report', turnID: 'original', after_seq: '250' }))
        .toMatchObject({ ok: true, data: { truncated: true, hasMore: false, messages: [{}, { truncated: true }, {}] } });
    f.answer.content.content.ev.text = 'recovered';
    const resumed = f.restart();
    await resumed.tick();
    await resumed.drain();
    expect(f.before).toHaveBeenCalledTimes(2);
    expect(resumed.queue.taskById(f.task.id)?.reportDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(f.transport.send).not.toHaveBeenCalled();
});

it('lets another session in the same batch finish and sign its report while the first is blocked', async () => {
    const f = reportFixture();
    const other = { ...f.session, id: 'quick' }, workspaceID = hash('quick-workspace');
    f.registration.projects[0].sessionIDs.push(other.id);
    f.grant.sessionIDs.push(other.id);
    f.transport.sessions = async () => ({ sessions: [f.session, other], nextCursor: null });
    f.transport.localSessions = () => [f.session, other];
    f.worker.queue.transaction(s => {
        const w = s.workspaces[0];
        s.workspaces.push({ ...w, id: workspaceID, sessionID: other.id,
            admission: { ...w.admission!, workspaceID, createRequestID: 'quick-create' } });
    });
    const quick = f.worker.queue.enqueue({ ...f.task, workspaceID, sessionID: other.id, requestID: 'req-2' });
    f.worker.queue.update(quick.id, t => { t.dispatched = true; t.state = 'running'; t.seq = 250; });
    const read = f.before.getMockImplementation()!;
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    f.before.mockImplementation(async (...args) => { if (args[0].id !== other.id) await pause; return read(...args); });
    try {
        await f.worker.scheduler.tick();
        await f.worker.tick();
        await vi.waitFor(() => expect(f.worker.queue.taskById(quick.id)?.reportDigest).toMatch(/^[a-f0-9]{64}$/));
        expect(await f.receipt()).toMatchObject({ ok: true, data: { executionState: 'completed' } });
        expect(f.worker.queue.taskById(f.task.id)?.reportDigest).toBeUndefined();
        expect(f.before).toHaveBeenCalledTimes(2);
    } finally { release(); await f.worker.drain(); }
    expect(f.worker.queue.taskById(f.task.id)?.reportDigest).toMatch(/^[a-f0-9]{64}$/);
});

it.each(['empty', 'duplicate', 'backward', 'overflow'])('rejects a %s forward result page before advancing its cursor', async kind => {
    const f = reportFixture();
    const rows = kind === 'empty' ? [] : kind === 'duplicate' ? [f.answer, f.answer]
        : kind === 'backward' ? [f.answer, f.messages[0]] : f.messages;
    f.transport.messages = async () => ({ messages: rows, hasMore: true });
    expect(await f.read({ method: 'sessions.result', sessionID: 'report', turnID: 'original', after_seq: '250', limit: 2 }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_RELAY_RESPONSE' } });
});

it('aborts a stalled read after 8s, rejects a late reply and retries only after 30s', async () => {
    const f = reportFixture();
    await f.worker.scheduler.tick();
    vi.useFakeTimers();
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const read = f.before.getMockImplementation()!;
    f.before.mockImplementationOnce(async (...args) => { await pause; return read(...args); });
    await f.worker.tick();
    await vi.advanceTimersByTimeAsync(8000);
    await f.worker.drain();
    expect(f.before.mock.calls[0][3]?.aborted).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(29999);
    await f.worker.tick();
    expect(f.before).toHaveBeenCalledTimes(1);
    expect(f.worker.queue.taskById(f.task.id)?.reportDigest).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await f.worker.tick();
    await f.worker.drain();
    expect(f.before).toHaveBeenCalledTimes(2);
    expect(f.worker.queue.taskById(f.task.id)?.reportDigest).toMatch(/^[a-f0-9]{64}$/);
});

it.each(['revocation', 'changed admission', 'missing start'] as const)('refuses to sign closeout after %s', async change => {
    const f = reportFixture();
    await f.worker.scheduler.tick();
    const read = f.before.getMockImplementation()!;
    f.before.mockImplementationOnce(async (...args) => {
        if (change === 'revocation') f.grant.state = 'revoked';
        if (change === 'changed admission') f.worker.queue.transaction(s => { s.workspaces[0].admission!.policy = hash('changed'); });
        if (change === 'missing start') f.messages.shift();
        return read(...args);
    });
    await f.worker.tick();
    await f.worker.drain();
    expect(f.before).toHaveBeenCalledTimes(1);
    expect(f.worker.queue.taskById(f.task.id)?.reportDigest).toBeUndefined();
    expect(f.worker.queue.taskById(f.task.id)?.state).toBe('completed');
});

it('assembles a long turn even with sparse Relay sequences and pages past the compact message limit', async () => {
    const f = reportFixture();
    // Relay's legacy socket path can allocate a seq before detecting a duplicate localId.
    f.messages.splice(1, 2, ...Array.from({ length: 100 }, (_, i) =>
        ({ ...f.answer, seq: 253 + i, id: 'reply-' + i })), turn(353, 'original', 'completed'));
    await f.worker.scheduler.tick();
    const query = { method: 'sessions.result', sessionID: 'report', turnID: 'original' };
    expect(await f.read({ ...query, view: 'compact' })).toMatchObject({ ok: true, data: { ready: true, truncated: true } });
    const first: any = await f.read({ ...query, after_seq: '250' });
    expect(first.data).toMatchObject({ nextCursor: 351, hasMore: true, ready: false });
    expect(first.data.messages).toHaveLength(100);
    expect(await f.read({ ...query, after_seq: String(first.data.nextCursor) })).toMatchObject({ ok: true, data: {
        nextCursor: 353, hasMore: false, ready: true, messages: [{ seq: 352, text: 'original report' }, { seq: 353, state: 'completed' }] } });
    await f.worker.tick();
    await f.worker.drain();
    expect(f.worker.queue.taskById(f.task.id)?.reportDigest).toMatch(/^[a-f0-9]{64}$/);
});

it('stops paging at the bound terminal even when a later round already ended in the same observation', async () => {
    const f = reportFixture();
    f.messages.push(turn(254, 'later'), turn(255, 'later', 'completed'));
    await f.worker.scheduler.tick();
    expect(f.worker.queue.taskById(f.task.id)).toMatchObject({ state: 'completed', turnID: 'original', cursor: 253 });
    const query = { method: 'sessions.result', sessionID: 'report', turnID: 'original' };
    expect(await f.read({ ...query, after_seq: '250', limit: 3 })).toMatchObject({
        ok: true, data: { nextCursor: 253, hasMore: false, ready: true, outcome: 'completed' },
    });
    expect(await f.read({ ...query, view: 'compact' }, f.restart())).toMatchObject({
        ok: true, data: { ready: true, truncated: false, messages: [{ seq: 251 }, { seq: 252 }, { seq: 253 }] },
    });
});

it('recovers the authorized original turn outside the compact history window using its durable cursor', async () => {
    const f = reportFixture();
    await f.worker.scheduler.tick();
    f.messages.push(...Array.from({ length: 6001 }, (_, i) => turn(254 + i, 'other')));
    const query = { method: 'sessions.result', sessionID: 'report', turnID: 'original', view: 'compact' };
    const reply = await f.read(query);
    expect(reply).toMatchObject({ ok: true, data: { ready: true, truncated: false, turnID: 'original',
        messages: [{ state: 'running' }, { text: 'original report' }, { state: 'completed' }] } });
    expect(f.before.mock.calls.length).toBeLessThan(3);
    expect(await f.read({ ...query, sessionID: 'unowned' })).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
});

it('starts observeTask at sentSeq, consumes only new tail messages, and minimizes authorize/sessions calls', async () => {
    const f = observeTaskFixture();
    f.messages.push(
        ...Array.from({ length: 249 }, (_, i) => text(i + 1)),
        input(250),
        ...Array.from({ length: 250 }, (_, i) => text(251 + i)),
    );
    await f.worker.scheduler.tick();
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([250, 350, 450]);
    expect(f.authorizeGrant).toHaveBeenCalledTimes(2);
    expect(f.transport.sessions).toHaveBeenCalledTimes(1);

    vi.mocked(f.transport.messages).mockClear();
    f.authorizeGrant.mockClear();
    vi.mocked(f.transport.sessions).mockClear();
    f.messages.push(turn(501, 'turn-1'), text(502));
    f.session.seq = 1002;
    await f.worker.scheduler.tick();
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([500]);
    expect(f.authorizeGrant).toHaveBeenCalledTimes(2);
    expect(f.transport.sessions).toHaveBeenCalledTimes(1);
    expect(f.worker.queue.tasks()[0]).toMatchObject({ state: 'running', turnID: 'turn-1' });
});

it('does not commit partial observeTask cursors on failure and invalidates cache on metadata or seq regression', async () => {
    const f = observeTaskFixture();
    f.messages.push(
        ...Array.from({ length: 249 }, (_, i) => text(i + 1)),
        input(250),
        ...Array.from({ length: 150 }, (_, i) => text(251 + i)),
    );
    const read = vi.mocked(f.transport.messages).getMockImplementation()!;
    vi.mocked(f.transport.messages).mockImplementationOnce(read).mockRejectedValueOnce(Error('transient_page_error'));
    await f.worker.scheduler.tick();

    vi.mocked(f.transport.messages).mockClear();
    await f.worker.scheduler.tick();
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([250, 350]);

    (f.session.metadata as any).hostPid++;
    vi.mocked(f.transport.messages).mockClear();
    await f.worker.scheduler.tick();
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([250, 350]);

    f.session.seq = 10;
    vi.mocked(f.transport.messages).mockClear();
    await f.worker.scheduler.tick();
    expect(vi.mocked(f.transport.messages).mock.calls.map(call => call[1])).toEqual([250, 350]);
});

it('defers Windows discovery probes for idle sessions but verifies a new active turn before adoption', async () => {
    const f = fixture(), worker = f.worker(), session = f.session('idle');
    setWin32ProcessProviderForTests({ querySnapshotSync: () => null, querySnapshotAsync: async () => null });
    try {
        f.histories.set(session.id, [input(1), turn(2, 'old'), turn(3, 'old', 'completed')]);
        await worker.tick();
        expect(f.transport.rpc).not.toHaveBeenCalled();
        f.histories.get(session.id)!.push(input(4), turn(5, 'fresh'));
        await worker.tick();
        expect(f.transport.rpc).toHaveBeenCalledTimes(1);
        expect(worker.queue.tasks()).toMatchObject([{ sessionID: session.id, turnID: 'fresh' }]);
        expect(f.transport.send).not.toHaveBeenCalled();
    } finally { setWin32ProcessProviderForTests(null); }
});

it('limits receipt-only lookups to the requested session and denies an unrelated turn', async () => {
    const f = observeTaskFixture();
    f.grant.dotReceiptOnly = true;
    const lookup = vi.spyOn(f.worker.queue as any, 'readColdTasksForSession');
    const all = vi.spyOn(f.worker.queue as any, 'listColdTasks');
    await expect(f.read({ method: 'sessions.result', sessionID: 'report', turnID: 'other' }))
        .rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    expect(lookup).toHaveBeenCalledWith('report', expect.any(Buffer));
    expect(all).not.toHaveBeenCalled();
});

it('recovers archived ordinary sessions.result scan window from cold.tasksForSession past the 6000-row window and after restart', async () => {
    const f = observeTaskFixture('report', false);
    const before = vi.fn<NonNullable<Transport['messagesBefore']>>(async (_session, cursor, limit) => {
        const rows = f.messages.filter(row => row.seq < cursor).reverse();
        return { messages: rows.slice(0, limit), hasMore: rows.length > limit };
    });
    f.transport.messagesBefore = before;
    const prefix = '首部103字校验_' + '甲'.repeat(94);
    expect(prefix.length).toBe(103);
    const tail = '乙'.repeat(6578);
    f.messages.push(
        turn(251, 'original'),
        { id: 'delta-1', seq: 252, localId: null, content: { role: 'session', content: { role: 'agent', turn: 'original', ev: { t: 'text', text: prefix } } } },
        ...Array.from({ length: 3000 }, (_, i) => ({
            id: `omit-${i}`, seq: 253 + i, localId: null, content: { role: 'session', content: { role: 'agent', turn: 'original', ev: { t: 'text', thinking: true, text: 't' } } },
        })),
        { id: 'delta-2', seq: 4149, localId: null, content: { role: 'session', content: { role: 'agent', turn: 'original', ev: { t: 'text', text: tail } } } },
        turn(4151, 'original', 'completed'),
    );
    await f.worker.scheduler.tick();
    expect(f.worker.queue.taskById(f.task.id)).toMatchObject({ state: 'completed', turnID: 'original', seq: 250, cursor: 4151 });

    // Push 3650 rows after turn end (total > 6650 rows) so an unwindowed 6000-row scan reaches end (4151)
    // and tail (4149) but misses start (251) and prefix (252, 103 chars).
    for (let i = 0; i < 3650; i++) f.messages.push(turn(4152 + i, 'later-turn'));

    // Hot hit stays on hot queue without touching cold archive.
    const hotColdLookup = vi.spyOn(f.worker.queue as any, 'readColdTasksForSession');
    const hotReply: any = await f.read({ method: 'sessions.result', sessionID: 'report', turnID: 'original', view: 'compact' });
    expect(hotReply).toMatchObject({ ok: true, data: { ready: true, truncated: false, totalChars: 6683 } });
    expect(hotColdLookup).not.toHaveBeenCalled();

    // Offload the completed task to cold storage by completing >64 newer terminal tasks.
    const auth = f.worker.queue.taskById(f.task.id)!.authorization;
    for (let i = 0; i < 70; i++) {
        const extra = f.worker.queue.enqueue({
            requestID: `fill-${i}`, grantID: f.grant.id, workerID: f.registration.id, sessionID: 'other-session',
            authorization: auth, text: 'fill', resources: [],
        });
        f.worker.queue.update(extra.id, t => {
            t.dispatched = true;
            t.state = 'completed';
            t.finishedAt = Date.now() + i;
            t.turnID = `fill-turn-${i}`;
            t.seq = i + 1;
            t.cursor = i + 2;
        });
    }
    expect(f.worker.queue.hotTasks().some(t => t.id === f.task.id)).toBe(false);

    // Ordinary grant (dotReceiptOnly unset) must recover the scan window via cold.tasksForSession.
    expect(f.grant.dotReceiptOnly).toBeUndefined();
    hotColdLookup.mockClear();
    before.mockClear();
    const coldReply: any = await f.read({ method: 'sessions.result', sessionID: 'report', turnID: 'original', view: 'compact' });
    expect(hotColdLookup).toHaveBeenCalledWith('report', expect.any(Buffer));
    expect(coldReply).toMatchObject({
        ok: true,
        data: { ready: true, truncated: false, totalChars: 6683, hasMoreChars: false, turnID: 'original' },
    });
    const joined = coldReply.data.messages.filter((m: any) => m.kind === 'text').map((m: any) => m.text).join('\n\n');
    expect(joined).toBe(`${prefix}\n\n${tail}`);
    expect(coldReply.data.messages[0]).toMatchObject({ kind: 'turn', seq: 251, state: 'running' });
    expect(coldReply.data.messages.at(-1)).toMatchObject({ kind: 'turn', seq: 4151, state: 'completed' });
    expect(before.mock.calls.length).toBeLessThanOrEqual(8);

    // Survives Worker restart using the persisted encrypted cold archive.
    const restarted = f.restart();
    const afterRestart: any = await f.read({ method: 'sessions.result', sessionID: 'report', turnID: 'original', view: 'compact' }, restarted);
    expect(afterRestart).toMatchObject({ ok: true, data: { ready: true, truncated: false, totalChars: 6683 } });
    // Strict integrity still fails closed when turn-start is genuinely absent from Relay.
    f.messages.shift();
    const missingStart: any = await f.read({ method: 'sessions.result', sessionID: 'report', turnID: 'original', view: 'compact' }, restarted);
    expect(missingStart).toMatchObject({ ok: true, data: { ready: true, truncated: true } });
});

it('rejects ambiguous, foreign-grant, foreign-worker, undispatched, or invalid-cursor cold tasks for sessions.result window recovery', async () => {
    const cases: Array<{ name: string; mutate: (cold: any, base: any) => any[] }> = [
        { name: 'duplicate', mutate: (_c, base) => [base, { ...base, id: 'dup-id', requestID: 'req-dup' }] },
        { name: 'other grant', mutate: (_c, base) => [{ ...base, grantID: 'grant-other' }] },
        { name: 'other worker', mutate: (_c, base) => [{ ...base, workerID: 'worker-other' }] },
        { name: 'undispatched', mutate: (_c, base) => [{ ...base, dispatched: false }] },
        { name: 'non-terminal', mutate: (_c, base) => [{ ...base, state: 'running' }] },
        { name: 'invalid cursor', mutate: (_c, base) => [{ ...base, seq: 250, cursor: 250 }] },
    ];
    for (const entry of cases) {
        const f = observeTaskFixture('report', false);
        f.transport.messagesBefore = vi.fn<NonNullable<Transport['messagesBefore']>>(async (_session, cursor, limit) => {
            const rows = f.messages.filter(row => row.seq < cursor).reverse();
            return { messages: rows.slice(0, limit), hasMore: rows.length > limit };
        });
        f.messages.push(
            turn(251, 'original'),
            { id: 'd1', seq: 252, localId: null, content: { role: 'session', content: { role: 'agent', turn: 'original', ev: { t: 'text', text: 'PREFIX_103' } } } },
            ...Array.from({ length: 3000 }, (_, i) => ({
                id: `o-${i}`, seq: 253 + i, localId: null, content: { role: 'session', content: { role: 'agent', turn: 'original', ev: { t: 'text', thinking: true, text: 't' } } },
            })),
            { id: 'd2', seq: 4149, localId: null, content: { role: 'session', content: { role: 'agent', turn: 'original', ev: { t: 'text', text: 'TAIL_BODY' } } } },
            turn(4151, 'original', 'completed'),
        );
        await f.worker.scheduler.tick();
        const saved = { ...f.worker.queue.taskById(f.task.id)! };
        // Remove from hot queue and push 3650 subsequent messages (total > 6650 rows)
        // so an unpinned 6000-row scan reaches end (4151) with ready=true but misses start (251) and PREFIX_103 (252).
        f.worker.queue.transaction(s => { s.tasks = []; });
        for (let i = 0; i < 3650; i++) f.messages.push(turn(4152 + i, 'later-turn'));
        vi.spyOn(f.worker.queue as any, 'readColdTasksForSession').mockReturnValue(entry.mutate(f.worker.queue, saved));
        const reply: any = await f.read({ method: 'sessions.result', sessionID: 'report', turnID: 'original', view: 'compact' });
        expect(reply, entry.name).toMatchObject({ ok: true, data: { ready: true, truncated: true } });
        const joined = reply.data.messages.filter((m: any) => m.kind === 'text').map((m: any) => m.text).join('\n\n');
        expect(joined, entry.name).not.toContain('PREFIX_103');
    }
});
