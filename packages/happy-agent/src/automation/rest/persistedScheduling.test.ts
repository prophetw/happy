import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
// Runtime-load the actual CLI seam without adding CLI production sources to the agent package's TypeScript rootDir.
const cliSource = new URL('../../../../happy-cli/src/daemon/automationControl.ts', import.meta.url).href;
const { createAutomationControl, observeOwnedProcess, observePersistedProcess } = await import(/* @vite-ignore */ cliSource);
import { fixtureWorker } from './fixtures/parallelTaskHarness';
import { ScopedWorker } from './worker';
import { canonicalBody } from './auth';
import { pinTaskSleepDirectory } from './taskSleepWorkspace';
import { ApiError } from './schema';
import { SessionProcessProofs, readLinuxProcess } from './sessionProcessProofs';
import { requestWorkspaceIdleClose } from './workspaceIdleProof';
import { saveReclaimRequest } from './workspaceReclaimRequests';
import { methods } from '../control';
import { hash, Journal } from '../journal';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const fixtures: Array<{ root: string; children: Map<number, string> }> = [];
async function until(check: () => boolean | Promise<boolean>) { const end = Date.now() + 10000; while (!await check()) { if (Date.now() >= end) throw Error('persisted_fixture_timeout'); await new Promise(resolve => setTimeout(resolve, 20)); } }
function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'happy-persisted-scheduling-')), children = new Map<number, string>(); fixtures.push({ root, children });
    const repository = (name: string) => { const path = join(root, name); mkdirSync(path); git(path, 'init', '-q'); git(path, 'config', 'user.name', 'fixture'); git(path, 'config', 'user.email', 'fixture@invalid'); writeFileSync(join(path, 'baseline'), 'unchanged'); git(path, 'add', 'baseline'); git(path, 'commit', '-qm', 'base'); return path; };
    const repoA = repository('legacy-repo'), repoB = repository('queued-repo');
    const registration = { id: 'worker', userID: 'owner', machineID: 'machine', publicKey: 'fixture-key', projects: [{ id: 'project', directory: repoB, sessionIDs: [] }], methods: [...methods], protocol: 1, projectConcurrency: 2 };
    const grant = { id: 'grant-a', clientID: 'client-a', userID: 'owner', workerID: 'worker', workerFingerprint: hash('fixture-key'), machineID: 'machine', projectID: 'project', projectDirectory: repoB, sessionIDs: [], methods: [...methods], expiresAt: Date.now() + 600000, state: 'approved' };
    writeFileSync(join(root, 'config.json'), JSON.stringify({ registration })); writeFileSync(join(root, 'grants.json'), JSON.stringify({ 'grant-a': grant }));
    const f = fixtureWorker(root), originalRPC = f.transport.rpc, saved = new Map<string, { savedAt: number; metadata: any }>(); let noKillAuthorityCalls = 0;
    const bootTime = Date.now() - uptime() * 1000;
    // Actual CLI status/control logic: persisted PID existence remains unknown.
    const cli = createAutomationControl({ directory: join(root, 'cli-receipts'), spawn: async () => { throw Error('unexpected_cli_spawn'); }, stop: () => { noKillAuthorityCalls++; return false; }, observe: (id: string) => observePersistedProcess(saved.get(id), 'machine', bootTime) });
    f.transport.rpc = async (machine, input) => {
        if (['status', 'cancel'].includes(String(input.operation))) return await cli(input) as Record<string, unknown>;
        const reply = await originalRPC(machine, input);
        if (input.operation === 'create' && typeof reply.sessionID === 'string') {
            const session = f.sessions().find(item => item.id === reply.sessionID)!; session.metadata.startedBy = 'daemon'; session.metadata.startedFromDaemon = true;
            writeFileSync(join(root, 'sessions', session.id, 'metadata'), JSON.stringify(session)); saved.set(session.id, { savedAt: Date.now(), metadata: session.metadata });
            const identity = readLinuxProcess(session.metadata.hostPid); expect(identity).not.toBeNull(); children.set(identity!.pid, identity!.startTicks);
        }
        return reply;
    };
    const restore = (proofs?: SessionProcessProofs) => new ScopedWorker(registration as any, f.transport, join(root, 'worker'), async () => grant as any, Date.now, undefined, async () => grant as any, join(root, 'queue'), proofs);
    const call = (worker: ScopedWorker, method: string, args: Record<string, unknown>) => worker.execute({ id: 'job', workerID: 'worker', grantID: 'grant-a', deadline: Date.now() + 60000, command: { version: 1, method, ...args } }) as Promise<any>;
    const create = async (requestID: string) => { const reply = await call(f.worker, 'tasks.create', { requestID, machineID: 'machine', projectID: 'project', execution: { mode: 'worktree' } }); expect(reply.ok).toBe(true); return reply.data; };
    const send = async (worker: ScopedWorker, sessionID: string, requestID: string) => { const reply = await call(worker, 'sessions.send', { sessionID, requestID, text: requestID + '.txt' }); expect(reply.ok).toBe(true); return reply.data; };
    const session = (id: string) => f.sessions().find(item => item.id === id)!;
    const cliStatus = async (id: string) => (await f.transport.rpc((await f.transport.machines())[0], { version: 1, operation: 'status', sessionID: id })).process;
    const trustPreviousOwnedChild = (worker: ScopedWorker, id: string) => { const value = session(id), pid = value.metadata.hostPid, stat = readFileSync('/proc/' + pid + '/stat', 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/); expect(Number(fields[1])).toBe(process.pid);
        // The pre-restart owner is this test's real child, not a mocked running PID.
        const owned = observeOwnedProcess({ pid, owned: Number(fields[1]) === process.pid, stopping: false }); expect(owned).toBe('running'); expect(worker.processProofs.recordRunning(value, owned)).toBe(true); };
    const ordinaryLiveSession = async (relayPID?: number) => {
        const machine = (await f.transport.machines())[0], created = await f.transport.rpc(machine, { version: 1, operation: 'create', requestID: 'legacy-direct', directory: repoA });
        const id = String(created.sessionID); await f.transport.send(session(id), 'old-authorized-input', 'legacy-work.txt');
        await until(() => f.messages(id).some(row => row.content?.content?.ev?.t === 'turn-start'));
        const input = f.messages(id).find(row => row.localId), turn = f.messages(id).find(row => row.content?.content?.ev?.t === 'turn-start').content.content.turn;
        const task = f.worker.queue.adoptLegacy({ requestID: hash(`legacy:${id}:${turn}`), workerID: 'worker', grantID: 'legacy-import', sessionID: id, authorization: '', text: '', resources: [{ key: 'machine', mode: 'exclusive' }], legacy: true, seq: input.seq, turnID: turn, processID: relayPID ?? session(id).metadata.hostPid }); return { id, task };
    };
    return { ...f, root, repoA, repoB, saved, children, restore, call, create, send, session, cliStatus, trustPreviousOwnedChild, ordinaryLiveSession, noKillAuthorityCalls: () => noKillAuthorityCalls };
}
afterEach(async () => { for (const { root, children } of fixtures.splice(0)) { for (const [pid, start] of children) if (readLinuxProcess(pid)?.startTicks === start) { try { process.kill(-pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; } } await until(() => [...children].every(([pid, start]) => readLinuxProcess(pid)?.startTicks !== start)); rmSync(root, { recursive: true, force: true }); } });

it('uses a durable scheduling proof across the real persisted CLI unknown status without a machine-wide legacy lease', async () => {
    const f = fixture(), legacy = await f.ordinaryLiveSession(), queued = await f.create('other-project');
    const accepted = await f.send(f.worker, queued.sessionID, 'other-project-send'); expect(accepted.state).toBe('queued');
    expect(await f.cliStatus(legacy.id)).toBe('unknown'); expect(await f.cliStatus(queued.sessionID)).toBe('unknown');
    await f.worker.tick(); expect(f.worker.queue.tasks().find(task => task.id === legacy.task.id)!.resources).toEqual([{ key: 'machine', mode: 'exclusive' }]); expect(f.messages(queued.sessionID).filter(row => row.localId)).toHaveLength(0);
    f.trustPreviousOwnedChild(f.worker, legacy.id); f.trustPreviousOwnedChild(f.worker, queued.sessionID);
    const restarted = f.restore(); await restarted.tick(); expect(await f.cliStatus(legacy.id)).toBe('unknown');
    const retained = restarted.queue.tasks().find(task => task.id === legacy.task.id)!;
    expect(retained.resources).toContainEqual({ key: 'machine', mode: 'shared' }); expect(retained.resources).toContainEqual({ key: 'repo:' + hash(join(f.repoA, '.git')), mode: 'shared' });
    expect(retained.resources).toContainEqual({ key: 'checkout-cooperative:' + hash(f.repoA), mode: 'shared' });
    expect(retained.id).toBe(legacy.task.id); expect(retained.processID).toBe(legacy.task.processID); expect(retained.turnID).toBe(legacy.task.turnID);
    expect(restarted.queue.tasks().find(task => task.requestID === 'other-project-send')!.state).toBe('running');
    expect(f.messages(queued.sessionID).filter(row => row.localId)).toHaveLength(1); expect(f.messages(legacy.id).filter(row => row.localId)).toHaveLength(1);
}, 20000);

it('records the current child of a resumed session and verifies it after handoff despite a stale Relay PID', async () => {
    const relayPID = 99999999, f = fixture(), legacy = await f.ordinaryLiveSession(relayPID), queued = await f.create('other-repo');
    const current = f.session(legacy.id), list = f.transport.sessions, rpc = f.transport.rpc;
    f.transport.sessions = async (...args) => {
        const page = await list(...args);
        return { ...page, sessions: page.sessions.map(s => s.id === legacy.id
            ? { ...s, metadata: { ...current.metadata, hostPid: relayPID }, daemonProcessID: current.metadata.hostPid } : s) };
    };
    const identity = readLinuxProcess(current.metadata.hostPid)!;
    f.transport.rpc = async (machine, input) => input.operation === 'status' && input.sessionID === legacy.id
        ? { version: 1, process: observeOwnedProcess({ pid: identity.pid, owned: true, stopping: false }) } : rpc(machine, input);
    await f.worker.tick();
    expect(f.worker.processProofs.verify(current)).toBe(true);
    f.transport.rpc = rpc;
    f.trustPreviousOwnedChild(f.worker, queued.sessionID);
    await f.send(f.worker, queued.sessionID, 'after-resume');
    const restarted = f.restore();
    await restarted.tick();
    const retained = restarted.queue.tasks().find(t => t.id === legacy.task.id)!;
    expect(retained.processID).toBe(relayPID);
    expect(retained.resources).toContainEqual({ key: 'machine', mode: 'shared' });
    expect(await f.cliStatus(legacy.id)).toBe('unknown');
    expect(restarted.queue.tasks().find(t => t.requestID === 'after-resume')?.state).toBe('running');
    expect(f.messages(queued.sessionID).filter(row => row.localId)).toHaveLength(1);
    expect(f.noKillAuthorityCalls()).toBe(0);
}, 20000);

it('delivers a pre-restart queued session exactly once using reviewed proof while CLI lifecycle status remains unknown', async () => {
    const f = fixture(), created = await f.create('pre-restart'), accepted = await f.send(f.worker, created.sessionID, 'queued-before-restart');
    expect(accepted.state).toBe('queued'); expect(accepted.seq).toBeUndefined();
    expect(await f.cliStatus(created.sessionID)).toBe('unknown');
    await f.worker.tick(); expect(f.messages(created.sessionID)).toHaveLength(0);
    const original = f.worker.queue.tasks().find(task => task.requestID === 'queued-before-restart')!;
    expect(original.dispatched).toBe(false);
    expect(f.worker.processProofs.recordRunning(f.session(created.sessionID), await f.cliStatus(created.sessionID))).toBe(false);
    const identity = readLinuxProcess(f.session(created.sessionID).metadata.hostPid)!;
    expect(f.worker.processProofs.importVerified(f.session(created.sessionID), identity)).toBe(true);
    const restarted = f.restore();
    await until(async () => { await restarted.tick(); return restarted.queue.tasks().find(task => task.id === original.id)?.state === 'running'; });
    for (let i = 0; i < 3; i++) await restarted.tick();
    const replay = await f.send(restarted, created.sessionID, 'queued-before-restart');
    expect(replay.queueID).toBe(accepted.queueID); expect(f.messages(created.sessionID).filter(row => row.localId)).toHaveLength(1);
    expect(restarted.queue.tasks().find(task => task.id === original.id)!.seq).toBe(1);
    expect(await f.cliStatus(created.sessionID)).toBe('unknown');
    expect((await f.call(restarted, 'sessions.status', { sessionID: created.sessionID, cursor: 0, limit: 10 })).data.process).toBe('unknown');
}, 20000);

it('reconciles an expired legacy session through owner status when its message key is no longer listed', async () => {
    const f = fixture(), legacy = await f.ordinaryLiveSession(), queued = await f.create('after-expiry');
    f.trustPreviousOwnedChild(f.worker, queued.sessionID);
    await f.send(f.worker, queued.sessionID, 'after-expiry-send');
    await f.worker.tick();
    expect(f.worker.queue.tasks().find(t => t.requestID === 'after-expiry-send')?.state).toBe('waiting-resource');
    const list = f.transport.sessions;
    f.transport.sessions = async (...args) => { const page = await list(...args); return { ...page, sessions: page.sessions.filter(s => s.id !== legacy.id) }; };
    const restarted = f.restore();
    await restarted.tick(); // Losing the message key alone is not proof of exit.
    expect(restarted.queue.tasks().find(t => t.id === legacy.task.id)?.state).toBe('running');
    expect(restarted.queue.tasks().find(t => t.requestID === 'after-expiry-send')?.state).toBe('waiting-resource');
    process.kill(-f.session(legacy.id).metadata.hostPid, 'SIGTERM');
    await until(async () => await f.cliStatus(legacy.id) === 'stopped');
    await restarted.tick();
    expect(restarted.queue.tasks().find(t => t.id === legacy.task.id)?.state).toBe('failed');
    expect(restarted.queue.tasks().find(t => t.id === legacy.task.id)?.reason).toBe('execution_stopped');
    expect(restarted.queue.tasks().find(t => t.requestID === 'after-expiry-send')?.state).toBe('running');
    await restarted.tick();
    expect(f.messages(queued.sessionID).filter(row => row.localId)).toHaveLength(1);
    expect(f.noKillAuthorityCalls()).toBe(0);
}, 20000);

for (const invalid of ['missing', 'pid', 'boot'] as const) it(`keeps the original machine lease and queued message untouched with ${invalid} process proof`, async () => {
    const f = fixture(), legacy = await f.ordinaryLiveSession(), created = await f.create('waiter');
    await f.send(f.worker, created.sessionID, 'waiter-send');
    let proofs: SessionProcessProofs | undefined;
    if (invalid === 'missing') {
        expect(f.worker.processProofs.recordRunning(f.session(legacy.id), await f.cliStatus(legacy.id))).toBe(false);
    } else {
        f.trustPreviousOwnedChild(f.worker, legacy.id);
        if (invalid === 'pid') {
            const other = await f.transport.rpc((await f.transport.machines())[0], { version: 1, operation: 'create', requestID: 'other-real-owner', directory: f.repoA });
            const changed = f.session(legacy.id); changed.metadata.hostPid = f.session(String(other.sessionID)).metadata.hostPid;
            writeFileSync(join(f.root, 'sessions', legacy.id, 'metadata'), JSON.stringify(changed));
        } else {
            proofs = new SessionProcessProofs(f.worker.processProofs.directory, 'machine', { inspect: pid => { const identity = readLinuxProcess(pid); return identity ? { ...identity, bootID: '11111111-1111-4111-8111-111111111111' } : null; } });
        }
    }
    const restarted = f.restore(proofs); expect(restarted.processProofs.verify(f.session(legacy.id))).toBe(false);
    await restarted.tick();
    const retained = restarted.queue.tasks().find(task => task.id === legacy.task.id)!;
    expect(retained.resources).toEqual([{ key: 'machine', mode: 'exclusive' }]);
    expect(retained.processID).toBe(legacy.task.processID); expect(retained.turnID).toBe(legacy.task.turnID);
    expect(f.messages(created.sessionID).filter(row => row.localId)).toHaveLength(0);
    expect(await f.cliStatus(legacy.id)).toBe('unknown');
}, 20000);

it('does not turn scheduling proof into lifecycle ownership or confirmed cancellation of the persisted process', async () => {
    const f = fixture(), created = await f.create('pre-restart-cancel');
    await f.send(f.worker, created.sessionID, 'cancel-after-dispatch'); f.trustPreviousOwnedChild(f.worker, created.sessionID);
    const restarted = f.restore();
    await until(async () => { await restarted.tick(); return restarted.queue.tasks().find(task => task.requestID === 'cancel-after-dispatch')?.state === 'running'; });
    expect(await f.cliStatus(created.sessionID)).toBe('unknown');
    const cancelled = await f.call(restarted, 'sessions.cancel', { sessionID: created.sessionID, requestID: 'request-cancel', sendRequestID: 'cancel-after-dispatch' });
    expect(cancelled.data).toMatchObject({ state: 'cancel_requested', executionState: 'canceling', queueReason: 'cancel_stop_unconfirmed' });
    await restarted.tick();
    expect(restarted.queue.tasks().find(task => task.requestID === 'cancel-after-dispatch')!.state).toBe('canceling');
    expect(await f.cliStatus(created.sessionID)).toBe('unknown');
    expect(readLinuxProcess(f.session(created.sessionID).metadata.hostPid)).not.toBeNull();
    expect(f.noKillAuthorityCalls()).toBe(1);
    expect((await f.call(restarted, 'sessions.status', { sessionID: created.sessionID, cursor: 0, limit: 10 })).data.process).toBe('unknown');
    f.transport.machines = async () => [];
    const receipt = await f.call(f.restore(), 'requests.get', { requestID: 'request-cancel' });
    expect(receipt.data).toMatchObject({ executionState: 'canceling', queueReason: 'cancel_stop_unconfirmed' });
    expect(f.noKillAuthorityCalls()).toBe(1);
}, 20000);

it('freezes the local dispatch PID and reports an unverified replacement without retargeting', async () => {
    const f = fixture(), { sessionID } = await f.create('original');
    f.trustPreviousOwnedChild(f.worker, sessionID);
    await f.send(f.worker, sessionID, 'send');
    await f.worker.scheduler.tick();
    const first = f.worker.queue.taskByRequest('grant-a', 'send')!;
    expect(first.dispatched).toBe(true);
    expect(first.processID).toBe(f.session(sessionID).metadata.hostPid);
    const list = f.transport.sessions, rpc = f.transport.rpc;
    f.transport.sessions = async (...args) => {
        const page = await list(...args);
        return { ...page, sessions: page.sessions.map(s => ({ ...s, daemonProcessID: 99999999 })) };
    };
    const targets: unknown[] = [];
    f.transport.rpc = async (machine, input) => {
        if (input.operation !== 'cancel') return rpc(machine, input);
        targets.push(input.expectedPID);
        return { version: 1, errorCode: 'CANCEL_TARGET_CHANGED' };
    };
    const next = f.restore();
    await next.scheduler.tick();
    const receipt = await f.call(next, 'sessions.cancel', { sessionID, requestID: 'cancel', sendRequestID: 'send' });
    expect(receipt.data).toMatchObject({ executionState: 'canceling', queueReason: 'cancel_target_unverified' });
    expect(targets).toEqual([first.processID]);
    expect(f.noKillAuthorityCalls()).toBe(0);
}, 20000);

it('never replays an already dispatched unknown write merely because the persisted session has valid scheduling proof', async () => {
    const f = fixture(), created = await f.create('unknown-write'), accepted = await f.send(f.worker, created.sessionID, 'unknown-send');
    const original = f.worker.queue.tasks().find(task => task.requestID === 'unknown-send')!;
    f.worker.queue.update(original.id, task => { task.dispatched = true; task.state = 'blocked'; task.reason = 'dispatch_receipt_unknown'; });
    f.trustPreviousOwnedChild(f.worker, created.sessionID);
    const restarted = f.restore(); for (let i = 0; i < 3; i++) await restarted.tick();
    const receipt = await f.call(restarted, 'requests.get', { requestID: 'unknown-send' });
    expect(receipt.data.queueID).toBe(accepted.queueID); expect(receipt.data.executionState).toBe('blocked');
    expect(restarted.queue.tasks().find(task => task.id === original.id)!.dispatched).toBe(true);
    expect(f.messages(created.sessionID).filter(row => row.localId)).toHaveLength(0);
    expect(await f.cliStatus(created.sessionID)).toBe('unknown');
    expect((await f.call(restarted, 'sessions.status', { sessionID: created.sessionID, cursor: 0, limit: 10 })).data.process).toBe('unknown');
}, 20000);

it('restores machine exclusion when a previously verified legacy owner no longer matches the boot proof', async () => {
    const f = fixture(), legacy = await f.ordinaryLiveSession(); f.trustPreviousOwnedChild(f.worker, legacy.id);
    let changedBoot = false;
    const proofs = new SessionProcessProofs(f.worker.processProofs.directory, 'machine', { inspect: pid => { const identity = readLinuxProcess(pid); return identity && changedBoot ? { ...identity, bootID: '11111111-1111-4111-8111-111111111111' } : identity; } });
    const restarted = f.restore(proofs); await restarted.tick();
    const scoped = restarted.queue.tasks().find(task => task.id === legacy.task.id)!;
    expect(scoped.resources).toContainEqual({ key: 'machine', mode: 'shared' });
    changedBoot = true; expect(proofs.verify(f.session(legacy.id))).toBe(false); await restarted.tick();
    const unverified = restarted.queue.tasks().find(task => task.id === legacy.task.id)!;
    expect(unverified.resources).toContainEqual({ key: 'machine', mode: 'exclusive' });
    expect(unverified.resources.filter(resource => resource.key !== 'machine')).toEqual(scoped.resources.filter(resource => resource.key !== 'machine'));
    const queued = await f.create('wait-for-reverified-owner'); await f.send(restarted, queued.sessionID, 'boot-change-waiter'); await restarted.tick();
    expect(f.messages(queued.sessionID).filter(row => row.localId)).toHaveLength(0);
    expect(await f.cliStatus(legacy.id)).toBe('unknown'); expect(readLinuxProcess(legacy.task.processID!)).not.toBeNull();
}, 20000);

it('retains a real freshly owned running RPC scope even when optional proof capture is unavailable', async () => {
    const f = fixture(), legacy = await f.ordinaryLiveSession();
    const ownedCLI = createAutomationControl({ directory: join(f.root, 'fresh-owned-cli'), spawn: async () => { throw Error('unexpected_cli_spawn'); }, stop: () => false,
        observe: (id: string) => { const pid = f.session(id).metadata.hostPid, stat = readFileSync('/proc/' + pid + '/stat', 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/); return observeOwnedProcess({ pid, owned: Number(fields[1]) === process.pid, stopping: false }); } });
    const rpc = f.transport.rpc; f.transport.rpc = async (machine, input) => input.operation === 'status' ? await ownedCLI(input) as Record<string, unknown> : rpc(machine, input);
    const proofs = new SessionProcessProofs(join(f.root, 'unavailable-proof-capture'), 'machine', { inspect: () => null });
    const restarted = f.restore(proofs), queued = await f.create('fresh-other-project'); await f.send(restarted, queued.sessionID, 'fresh-other-send');
    expect(await f.cliStatus(legacy.id)).toBe('running'); expect(proofs.verify(f.session(legacy.id))).toBe(false);
    await restarted.tick();
    expect(restarted.queue.tasks().find(task => task.id === legacy.task.id)!.resources).toContainEqual({ key: 'machine', mode: 'shared' });
    expect(restarted.queue.tasks().find(task => task.requestID === 'fresh-other-send')!.state).toBe('running');
    expect(f.messages(queued.sessionID).filter(row => row.localId)).toHaveLength(1);
}, 20000);

it('restores conservative legacy exclusion when corroboration is lost and the read-only observation also fails', async () => {
    const f = fixture(), legacy = await f.ordinaryLiveSession(); f.trustPreviousOwnedChild(f.worker, legacy.id);
    let inspectionUnavailable = false;
    const proofs = new SessionProcessProofs(f.worker.processProofs.directory, 'machine', { inspect: pid => inspectionUnavailable ? null : readLinuxProcess(pid) });
    const restarted = f.restore(proofs); await restarted.tick();
    expect(restarted.queue.tasks().find(task => task.id === legacy.task.id)!.resources).toContainEqual({ key: 'machine', mode: 'shared' });
    inspectionUnavailable = true;
    const messages = f.transport.messages; f.transport.messages = async (session, cursor, limit) => { if (session.id === legacy.id) throw Error('fixture_observation_unavailable'); return messages(session, cursor, limit); };
    await restarted.tick();
    const retained = restarted.queue.tasks().find(task => task.id === legacy.task.id)!;
    expect(retained.resources).toContainEqual({ key: 'machine', mode: 'exclusive' });
    expect(retained.reason).toBe('observation_unavailable'); expect(retained.turnID).toBe(legacy.task.turnID);
    expect(readLinuxProcess(legacy.task.processID!)).not.toBeNull(); expect(f.messages(legacy.id).filter(row => row.localId)).toHaveLength(1);
}, 20000);

it('confirms previous-owner idle sleep for legacy claude tasks when launch proof matches', async () => {
    const f = fixture();
    const created = await f.call(f.worker, 'tasks.create', {
        requestID: 'legacy-claude-sleep', machineID: 'machine', projectID: 'project',
        execution: { mode: 'legacy' },
    });
    expect(created.ok).toBe(true);
    const sessionID = created.data.sessionID as string;
    const pid = f.session(sessionID).metadata.hostPid as number;
    f.trustPreviousOwnedChild(f.worker, sessionID);
    const identity = readLinuxProcess(pid)!;
    const sent = await f.send(f.worker, sessionID, 'claude-sleep-turn');
    expect(sent.state).toBe('queued');
    await until(async () => {
        await f.worker.tick();
        return f.worker.queue.tasks().find(t => t.requestID === 'claude-sleep-turn')?.state === 'running';
    });
    // Mark the turn completed and record claude as the resolved task agent.
    const running = f.worker.queue.tasks().find(t => t.requestID === 'claude-sleep-turn')!;
    let workspaceID = '';
    f.worker.queue.transaction(s => {
        const ws = s.workspaces.find(w => w.sessionID === sessionID)!;
        workspaceID = ws.id;
        ws.resolvedOptions = { agent: 'claude' };
        const task = s.tasks.find(t => t.id === running.id)!;
        task.state = 'completed';
        task.turnID = task.turnID ?? 'turn-1';
        task.messageID = task.messageID ?? 'msg-1';
        task.endedAt = Date.now();
        task.finishedAt = Date.now();
    });
    const restarted = f.restore();
    const idle = await restarted.confirmTaskIdle(sessionID, workspaceID, pid, running.seq!, identity);
    expect(idle).toBeTruthy();
    expect(idle && idle.stillIdle()).toBe(true);
    await expect(
        restarted.confirmTaskIdle(sessionID, workspaceID, pid, running.seq!, { ...identity, startTicks: '999999999' }),
    ).rejects.toMatchObject({ code: 'TASK_SLEEP_PREVIOUS_RUNNER_PROOF' });
}, 20000);

it('sets workspace.idleSleep on non-parked resume for pinned legacy, integration, worktree and read-only Codex inspections', async () => {
    const f = fixture();
    const origRpc = f.transport.rpc;
    const origResume = f.transport.resumeSession!;
    const catalog = {
        version: 1 as const,
        defaultAgent: 'codex',
        agents: [{
            agent: 'codex',
            models: ['gpt-5'],
            permissionModes: ['default', 'read-only'],
            efforts: ['medium'],
            defaultModel: 'gpt-5',
            defaultPermissionMode: 'default',
            defaultEffort: 'medium',
        }],
    };
    const grantWithOptions = {
        ...f.grant('grant-a'),
        options: { agents: [{ agent: 'codex', models: ['gpt-5'], permissionModes: ['default', 'read-only'], efforts: ['medium'] }] },
    };
    const workerRegistration = {
        ...JSON.parse(readFileSync(join(f.root, 'config.json'), 'utf8')).registration,
        launchOptions: { version: 1, agents: [{ agent: 'codex', models: ['gpt-5'], permissionModes: ['default', 'read-only'], efforts: ['medium'] }] },
    };
    const worker = new ScopedWorker(
        workerRegistration, f.transport, join(f.root, 'worker'),
        async () => grantWithOptions, Date.now, undefined, async () => grantWithOptions, join(f.root, 'queue'),
    );
    const createdTaskEnv = new Map<string, Record<string, string> | undefined>();
    f.transport.rpc = async (machine, input) => {
        if (input.operation === 'capabilities') {
            return { version: 1, operations: ['create', 'request', 'cancel', 'status', 'options'] };
        }
        if (input.operation === 'options') return catalog;
        const reply = await origRpc(machine, input);
        if (input.operation === 'create' && typeof reply.sessionID === 'string') {
            createdTaskEnv.set(reply.sessionID, input.taskEnvironment as Record<string, string> | undefined);
            const opts = (input.options as Record<string, unknown> | undefined) ?? {};
            return {
                ...reply,
                options: {
                    agent: opts.agent ?? 'codex',
                    model: opts.model ?? 'gpt-5',
                    permissionMode: opts.permissionMode ?? 'default',
                    effort: opts.effort ?? 'medium',
                },
            };
        }
        return reply;
    };
    const resumedWorkspaces = new Map<string, any>();
    f.transport.resumeSession = async (session, context) => {
        resumedWorkspaces.set(session.id, context.workspace);
        return origResume(session, context);
    };

    const cases = [
        { key: 'legacy', execution: { mode: 'legacy' }, options: { agent: 'codex', permissionMode: 'default' }, expectedIdleSleep: true },
        { key: 'worktree', execution: { mode: 'worktree' }, options: { agent: 'codex', permissionMode: 'default' }, expectedIdleSleep: true },
    ] as const;

    const sessionsByKey = new Map<string, string>();
    for (const c of cases) {
        const created = await f.call(worker, 'tasks.create', {
            requestID: `create-${c.key}`, machineID: 'machine', projectID: 'project',
            execution: c.execution, options: c.options,
        });
        expect(created.ok, JSON.stringify(created)).toBe(true);
        const sessionID = created.data.sessionID as string;
        sessionsByKey.set(c.key, sessionID);
        expect(createdTaskEnv.get(sessionID)?.HAPPY_CODEX_TASK_SLEEP, `create env for ${c.key}`)
            .toBe(c.expectedIdleSleep ? '1' : undefined);
        // Stop the created runner so the next send triggers non-parked resumeSession.
        const pid = f.session(sessionID).metadata.hostPid as number;
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already stopped */ }
        await until(() => f.state(sessionID) === 'stopped');
        // Update status RPC to return 'stopped' cleanly for this session.
        f.saved.delete(sessionID);
    }

    // Seed historical handoff workspace (must never get idleSleep on wake).
    const handoffId = hash('grant-a\ncreate-handoff');
    const handoffTemp = join(f.root, 'queue', 'temporary', handoffId);
    mkdirSync(handoffTemp, { recursive: true });
    const handoffCreated: any = await f.transport.rpc((await f.transport.machines())[0], {
        version: 1, operation: 'create', requestID: 'create-handoff', directory: f.repoB,
    });
    const handoffSessionID = handoffCreated.sessionID as string;
    worker.queue.transaction(s => {
        s.workspaces.push({
            id: handoffId, grantID: 'grant-a', projectID: 'project', root: f.repoB, repository: join(f.repoB, '.git'), cwd: f.repoB,
            execution: { mode: 'legacy', handoff: true, resources: [] }, fingerprint: hash('create-handoff'),
            sessionID: handoffSessionID, options: { agent: 'codex', permissionMode: 'default' },
            resolvedOptions: { agent: 'codex', model: 'gpt-5', permissionMode: 'default', effort: 'medium' },
            temporaryDirectory: handoffTemp, port: 20510, stage: 'ready',
        });
    });
    new Journal(join(f.root, 'worker', hash(`${grantWithOptions.clientID}\n${grantWithOptions.id}`))).save({
        requestID: 'create-handoff', method: 'tasks.create', machineID: grantWithOptions.machineID, directory: f.repoB,
        sessionID: handoffSessionID, fingerprint: hash('create-handoff'), state: 'confirmed',
    });
    const handoffPid = f.session(handoffSessionID).metadata.hostPid as number;
    try { process.kill(-handoffPid, 'SIGKILL'); } catch { /* already stopped */ }
    await until(() => f.state(handoffSessionID) === 'stopped');
    f.saved.delete(handoffSessionID);

    // Override status RPC to report live fixture state (stopped -> running after resume).
    const rpcAfterCreate = f.transport.rpc;
    f.transport.rpc = async (machine, input) => {
        if (input.operation === 'status') return { version: 1, process: f.state(String(input.sessionID)) };
        return rpcAfterCreate(machine, input);
    };

    for (const c of cases) {
        const sessionID = sessionsByKey.get(c.key)!;
        const sent = await f.send(worker, sessionID, `resume-${c.key}`);
        expect(sent.state).toBe('queued');
        if (c.key === 'legacy') {
            writeFileSync(join(f.root, 'sessions', sessionID, 'release-1'), '');
        }
        await until(async () => {
            await worker.tick();
            const task = worker.queue.tasks().find(t => t.requestID === `resume-${c.key}`);
            return resumedWorkspaces.has(sessionID)
                && (c.key !== 'legacy' || task?.state === 'completed');
        });
    }

    for (const c of cases) {
        const ws = resumedWorkspaces.get(sessionsByKey.get(c.key)!);
        expect(ws, `missing resumed workspace for ${c.key}`).toBeDefined();
        expect(ws.idleSleep, `unexpected idleSleep for ${c.key}`).toBe(c.expectedIdleSleep);
    }

    // Resume pre-existing historical handoff workspace directly via queue (new sends are retired).
    const handoffWs = worker.queue.workspaces('grant-a').find(w => w.id === handoffId)!;
    worker.queue.enqueue({
        requestID: 'resume-handoff', grantID: 'grant-a', workerID: 'worker', sessionID: handoffSessionID, workspaceID: handoffId,
        authorization: hash(canonicalBody(grantWithOptions)), text: 'resume-handoff',
        resources: [{ key: 'machine', mode: 'shared' }, { key: 'repo:' + hash(join(f.repoB, '.git')), mode: 'shared' }, { key: 'checkout:' + hash(f.repoB), mode: 'exclusive' }, { key: 'session:' + handoffSessionID, mode: 'exclusive' }],
    });
    pinTaskSleepDirectory(worker.queue, handoffWs);
    await until(async () => {
        await worker.tick();
        return resumedWorkspaces.has(handoffSessionID);
    });
    expect(resumedWorkspaces.get(handoffSessionID)?.idleSleep).toBeUndefined();

    // A pre-upgrade unpinned inspect workspace must not receive idleSleep or proceed without its sealed snapshot.
    const unpinnedId = hash('grant-a\ncreate-unpinned-inspect');
    const unpinnedTemp = join(f.root, 'queue', 'temporary', unpinnedId);
    mkdirSync(join(unpinnedTemp, 'source'), { recursive: true });
    const unpinnedCreated: any = await f.transport.rpc((await f.transport.machines())[0], {
        version: 1, operation: 'create', requestID: 'create-unpinned-inspect', directory: unpinnedTemp,
    });
    const unpinnedID = unpinnedCreated.sessionID as string;
    const unpinnedPid = f.session(unpinnedID).metadata.hostPid as number;
    try { process.kill(-unpinnedPid, 'SIGKILL'); } catch { /* already stopped */ }
    await until(() => f.state(unpinnedID) === 'stopped');
    f.saved.delete(unpinnedID);
    worker.queue.transaction(s => {
        s.workspaces.push({
            id: unpinnedId, grantID: 'grant-a', projectID: 'project', root: f.repoB, repository: join(f.repoB, '.git'), cwd: unpinnedTemp,
            baseCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.repoB, encoding: 'utf8' }).trim(),
            execution: { mode: 'inspect', source: 'baseline', resources: [] }, fingerprint: hash('create-unpinned-inspect'),
            sessionID: unpinnedID, options: { agent: 'codex', permissionMode: 'read-only' },
            resolvedOptions: { agent: 'codex', model: 'gpt-5', permissionMode: 'read-only', effort: 'medium' },
            temporaryDirectory: unpinnedTemp, port: 20511, stage: 'ready',
        });
    });
    new Journal(join(f.root, 'worker', hash(`${grantWithOptions.clientID}\n${grantWithOptions.id}`))).save({
        requestID: 'create-unpinned-inspect', method: 'tasks.create', machineID: grantWithOptions.machineID, directory: unpinnedTemp,
        sessionID: unpinnedID, fingerprint: hash('create-unpinned-inspect'), state: 'confirmed',
    });
    worker.queue.enqueue({
        requestID: 'prior-turn', grantID: 'grant-a', workerID: 'worker', sessionID: unpinnedID, workspaceID: unpinnedId,
        authorization: hash(canonicalBody(grantWithOptions)), text: 'prior-turn',
        resources: [{ key: 'machine', mode: 'shared' }, { key: 'repo:' + hash(join(f.repoB, '.git')), mode: 'shared' }, { key: 'session:' + unpinnedID, mode: 'exclusive' }],
    });
    const prior = worker.queue.tasks().find(t => t.requestID === 'prior-turn')!;
    worker.queue.update(prior.id, t => { t.state = 'completed'; t.dispatched = true; t.finishedAt = Date.now(); });
    worker.queue.enqueue({
        requestID: 'resume-unpinned-inspect', grantID: 'grant-a', workerID: 'worker', sessionID: unpinnedID, workspaceID: unpinnedId,
        authorization: hash(canonicalBody(grantWithOptions)), text: 'resume-unpinned-inspect',
        resources: [{ key: 'machine', mode: 'shared' }, { key: 'repo:' + hash(join(f.repoB, '.git')), mode: 'shared' }, { key: 'session:' + unpinnedID, mode: 'exclusive' }],
    });
    await until(async () => {
        await worker.tick();
        return worker.queue.tasks().find(t => t.requestID === 'resume-unpinned-inspect')?.state === 'failed';
    });
    expect(worker.queue.tasks().find(t => t.requestID === 'resume-unpinned-inspect')?.reason).toBe('INSPECTION_SOURCE_UNAVAILABLE');
    expect(resumedWorkspaces.has(unpinnedID)).toBe(false);
}, 20000);

it('confirms idle sleep for legacy and worktree tasks, respects reclaim fences, and preserves WORKSPACE_RETIRED after retirement', async () => {
    const f = fixture();
    const createAndComplete = async (key: string, execution: Record<string, unknown>, agent: 'codex' | 'claude') => {
        const created = await f.call(f.worker, 'tasks.create', {
            requestID: `create-${key}`, machineID: 'machine', projectID: 'project', execution,
        });
        expect(created.ok, JSON.stringify(created)).toBe(true);
        const sessionID = created.data.sessionID as string;
        const pid = f.session(sessionID).metadata.hostPid as number;
        f.trustPreviousOwnedChild(f.worker, sessionID);
        const identity = readLinuxProcess(pid)!;
        await f.send(f.worker, sessionID, `turn-${key}`);
        writeFileSync(join(f.root, 'sessions', sessionID, 'release-1'), '');
        await until(async () => {
            await f.worker.tick();
            return f.worker.queue.tasks().find(t => t.requestID === `turn-${key}`)?.state === 'completed';
        });
        const finished = f.worker.queue.tasks().find(t => t.requestID === `turn-${key}`)!;
        let workspaceID = '';
        f.worker.queue.transaction(s => {
            const ws = s.workspaces.find(w => w.sessionID === sessionID)!;
            workspaceID = ws.id;
            ws.resolvedOptions = { agent, permissionMode: 'yolo' };
            const task = s.tasks.find(t => t.id === finished.id)!;
            task.endedAt ??= Date.now();
            task.finishedAt ??= Date.now();
        });
        const ws = f.worker.queue.workspaces('grant-a').find(w => w.id === workspaceID)!;
        const completed = f.worker.queue.tasks().find(t => t.id === finished.id)!;
        return { sessionID, workspaceID, pid, identity, ws, completed };
    };

    const integ = await createAndComplete('integ', { mode: 'legacy', resources: ['service:db'] }, 'codex');
    const wt = await createAndComplete('wt', { mode: 'worktree' }, 'codex');
    const wtClaude = await createAndComplete('wt-claude', { mode: 'worktree' }, 'claude');
    expect(wt.ws.permanentReclaim).toBe(true);

    const restarted = f.restore();
    for (const item of [integ, wt, wtClaude]) {
        const idle = await restarted.confirmTaskIdle(item.sessionID, item.workspaceID, item.pid, item.completed.seq!, item.identity);
        expect(idle, `confirmTaskIdle failed for ${item.ws.execution.mode}/${item.ws.resolvedOptions}`).toBeTruthy();
        expect(idle && idle.stillIdle()).toBe(true);
    }

    // Active workspace idle-close request must fence 30-min sleep so reclaim closeout wins.
    const beforeFence = await restarted.confirmTaskIdle(wt.sessionID, wt.workspaceID, wt.pid, wt.completed.seq!, wt.identity);
    expect(beforeFence).toBeTruthy();
    expect(requestWorkspaceIdleClose(restarted.queue.directory, 'machine', wt.ws, wt.completed, Date.now())).toBe(true);
    expect(beforeFence && beforeFence.stillIdle()).toBe(false);
    expect(await restarted.confirmTaskIdle(wt.sessionID, wt.workspaceID, wt.pid, wt.completed.seq!, wt.identity)).toBe(false);

    // Active manual reclaim request must also fence 30-min sleep.
    const beforeReclaim = await restarted.confirmTaskIdle(wtClaude.sessionID, wtClaude.workspaceID, wtClaude.pid, wtClaude.completed.seq!, wtClaude.identity);
    expect(beforeReclaim).toBeTruthy();
    saveReclaimRequest(restarted.queue.directory, {
        workspaceID: wtClaude.workspaceID,
        binding: 'a'.repeat(64),
        policy: 'b'.repeat(64),
        projectID: 'project',
        ownerID: 'owner',
        progress: { state: 'archiving', operationID: 'reclaim-op', updatedAt: Date.now(), permanent: true },
        nextAt: Date.now(),
        attempts: 1,
    }, false);
    expect(beforeReclaim && beforeReclaim.stillIdle()).toBe(false);
    expect(await restarted.confirmTaskIdle(wtClaude.sessionID, wtClaude.workspaceID, wtClaude.pid, wtClaude.completed.seq!, wtClaude.identity)).toBe(false);

    // Retiring a pinned worktree and removing its directory must still report WORKSPACE_RETIRED on sessions.send.
    restarted.queue.transaction(s => {
        s.workspaces.find(w => w.id === wt.workspaceID)!.retirement = {
            operationID: 'retire-op', phase: 'retired', retainedRef: '', retainedCommit: 'c'.repeat(40),
        };
    });
    rmSync(wt.ws.cwd, { recursive: true, force: true });
    await expect(f.call(restarted, 'sessions.send', { sessionID: wt.sessionID, requestID: 'after-retire', text: 'follow-up' }))
        .rejects.toMatchObject({ code: 'WORKSPACE_RETIRED', status: 409 });
    expect(await restarted.confirmTaskIdle(wt.sessionID, wt.workspaceID, wt.pid, wt.completed.seq!, wt.identity)).toBe(false);
}, 20000);

it('resumes a parked session whose permissionMode came from account dispatch defaults, blocks real narrowing/revocation with concrete reasons, and keeps duplicate requestID idempotent', async () => {
    const f = fixture();
    const origRpc = f.transport.rpc;
    const origResume = f.transport.resumeSession!;
    const catalog = {
        version: 1 as const,
        defaultAgent: 'codex',
        agents: [
            {
                agent: 'codex',
                models: ['gpt-6.2-sol'],
                permissionModes: ['default', 'yolo'],
                efforts: ['high', 'xhigh'],
                defaultModel: 'gpt-6.2-sol',
                defaultPermissionMode: 'default',
                defaultEffort: 'xhigh',
            },
            {
                agent: 'agy',
                models: ['default', 'Gemini 4 Neon (High)', 'Orchestrator (Neon)'],
                permissionModes: ['default', 'bypassPermissions'],
                efforts: ['high', 'xhigh'],
                defaultModel: 'default',
                defaultPermissionMode: 'default',
                defaultEffort: '',
            },
        ],
    };
    let liveGrant = {
        ...f.grant('grant-a'),
        options: {
            agents: [
                { agent: 'codex' as const, models: ['gpt-6.2-sol'], permissionModes: ['default', 'yolo'] },
                { agent: 'agy' as const, models: ['default', 'Gemini 4 Neon (High)', 'Orchestrator (Neon)'], permissionModes: ['default', 'bypassPermissions'] },
            ],
        },
    };
    let grantRevoked = false;
    const workerRegistration = {
        ...JSON.parse(readFileSync(join(f.root, 'config.json'), 'utf8')).registration,
        launchOptions: {
            version: 1,
            agents: [
                { agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['default', 'yolo'] },
                { agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['default', 'bypassPermissions'] },
            ],
        },
    };
    const authorize = async () => {
        if (grantRevoked) throw new ApiError('GRANT_REVOKED', 403);
        return liveGrant;
    };
    const worker = new ScopedWorker(
        workerRegistration, f.transport, join(f.root, 'worker'),
        authorize, Date.now, undefined, authorize, join(f.root, 'queue'),
    );
    f.transport.dispatchModels = async () => ({
        version: 1 as const,
        agents: [
            { agent: 'agy', hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: [], defaultModel: 'Orchestrator (Neon)', defaultPermissionMode: 'bypassPermissions' },
        ],
    });
    const resolvedByCreate = new Map<string, Record<string, string>>();
    f.transport.rpc = async (machine, input) => {
        if (input.operation === 'capabilities') {
            return { version: 1, operations: ['create', 'request', 'cancel', 'status', 'options'] };
        }
        if (input.operation === 'options') return catalog;
        if (input.operation === 'status') return { version: 1, process: f.state(String(input.sessionID)) };
        const reply = await origRpc(machine, input);
        if (input.operation === 'create' && typeof reply.sessionID === 'string') {
            const opts = (input.options as Record<string, unknown> | undefined) ?? {};
            const resolved = resolvedByCreate.get(String(opts.model ?? '')) ?? {
                agent: String(opts.agent ?? 'agy'),
                model: String(opts.model ?? 'Orchestrator (Neon)'),
                permissionMode: 'bypassPermissions',
                effort: opts.effort !== undefined ? String(opts.effort) : '',
            };
            return { ...reply, options: resolved };
        }
        return reply;
    };
    let parkedResumeCount = 0;
    f.transport.resumeSession = async (session, context) => {
        parkedResumeCount++;
        // Exercise the exact parked idle-sleep beforeLaunch check.
        await context.beforeLaunch(true);
        return origResume(session, { ...context, beforeLaunch: async () => {} });
    };

    // 1. Exact reported scenario: agy with omitted permissionMode, resolved to bypassPermissions via account default.
    const created = await f.call(worker, 'tasks.create', {
        requestID: 'create-agy-sleep', machineID: 'machine', projectID: 'project',
        execution: { mode: 'legacy' },
        options: { agent: 'agy', model: 'Gemini 4 Neon (High)', effort: 'high' },
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const sessionID = created.data.sessionID as string;
    expect(created.data.options).toEqual({
        agent: 'agy', model: 'Gemini 4 Neon (High)', permissionMode: 'bypassPermissions', effort: 'high',
    });

    // Simulate idle sleep: kill runner so status reports stopped.
    const killSession = async (sid: string) => {
        const pid = f.session(sid).metadata.hostPid as number;
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already stopped */ }
        await until(() => f.state(sid) === 'stopped');
        f.saved.delete(sid);
    };
    await killSession(sessionID);

    // Follow-up send must resume cleanly via parked beforeLaunch and submit once.
    const firstFollowUp = await f.send(worker, sessionID, 'agy-resume-followup');
    expect(firstFollowUp.state).toBe('queued');
    const dupFollowUp = await f.send(worker, sessionID, 'agy-resume-followup');
    expect(dupFollowUp.queueID).toBe(firstFollowUp.queueID);
    writeFileSync(join(f.root, 'sessions', sessionID, 'release-1'), '');
    await until(async () => {
        await worker.tick();
        return worker.queue.tasks().find(t => t.requestID === 'agy-resume-followup')?.state === 'completed';
    });
    const completed = worker.queue.tasks().find(t => t.requestID === 'agy-resume-followup')!;
    expect(completed).toMatchObject({ state: 'completed', dispatched: true });
    expect(completed.reason).toBeUndefined();
    expect(parkedResumeCount).toBe(1);
    const dupAfterComplete = await f.send(worker, sessionID, 'agy-resume-followup');
    expect(dupAfterComplete).toMatchObject({ queueID: completed.id, executionState: 'completed', executionDispatched: true });

    // 2. Omitted agent + omitted permissionMode + empty effort (resolved to agy while daemon defaultAgent is codex).
    resolvedByCreate.set('', {
        agent: 'agy', model: 'Orchestrator (Neon)', permissionMode: 'bypassPermissions', effort: '',
    });
    const omittedAgentCreated = await f.call(worker, 'tasks.create', {
        requestID: 'create-agy-omitted-agent', machineID: 'machine', projectID: 'project',
        execution: { mode: 'legacy' },
    });
    expect(omittedAgentCreated.ok, JSON.stringify(omittedAgentCreated)).toBe(true);
    const omittedSessionID = omittedAgentCreated.data.sessionID as string;
    await killSession(omittedSessionID);
    await f.send(worker, omittedSessionID, 'agy-omitted-agent-resume');
    writeFileSync(join(f.root, 'sessions', omittedSessionID, 'release-1'), '');
    await until(async () => {
        await worker.tick();
        return worker.queue.tasks().find(t => t.requestID === 'agy-omitted-agent-resume')?.state === 'completed';
    });
    expect(worker.queue.tasks().find(t => t.requestID === 'agy-omitted-agent-resume')).toMatchObject({
        state: 'completed', dispatched: true,
    });

    // 3. Real option narrowing (owner removes bypassPermissions from grant) must fail with OPTION_DENIED, NOT authorization_revoked.
    await killSession(sessionID);
    liveGrant = {
        ...liveGrant,
        options: {
            agents: [
                { agent: 'codex' as const, models: ['gpt-6.2-sol'], permissionModes: ['default'] },
                { agent: 'agy' as const, models: ['default', 'Gemini 4 Neon (High)', 'Orchestrator (Neon)'], permissionModes: ['default'] },
            ],
        },
    };
    await f.send(worker, sessionID, 'agy-narrowed-denied');
    await until(async () => {
        await worker.tick();
        return worker.queue.tasks().find(t => t.requestID === 'agy-narrowed-denied')?.state === 'failed';
    });
    const narrowed = worker.queue.tasks().find(t => t.requestID === 'agy-narrowed-denied')!;
    expect(narrowed).toMatchObject({ state: 'failed', reason: 'OPTION_DENIED', dispatched: false });
    expect(worker.queue.receipt(narrowed)).toMatchObject({
        executionState: 'failed', executionDispatched: false, queueReason: 'OPTION_DENIED',
    });

    // 4. Real grant revocation must still block pre-dispatch with authorization_revoked.
    await f.send(worker, sessionID, 'agy-real-revoke');
    grantRevoked = true;
    await until(async () => {
        await worker.tick();
        return worker.queue.tasks().find(t => t.requestID === 'agy-real-revoke')?.state === 'failed';
    });
    const revokedTask = worker.queue.tasks().find(t => t.requestID === 'agy-real-revoke')!;
    expect(revokedTask).toMatchObject({ state: 'failed', reason: 'authorization_revoked', dispatched: false });
}, 25000);

it('dispatches exactly once per confirmed AGY input across running, stopped and parked sessions', async () => {
    const f = fixture();
    const { buildAutomationCatalog } = await import(/* @vite-ignore */ new URL('./automationOptions.ts', cliSource).href);
    const model = 'Gemini 4 Neon (High)';
    const options = { agent: 'agy', model, effort: 'high' };
    const expected = { ...options, permissionMode: 'bypassPermissions' };
    const entry = buildAutomationCatalog({
        cliAvailability: { agy: true },
        agyModels: { options: [{ code: model, value: model }], currentCode: model },
    })[0];
    const agy = { ...entry, models: entry.models.map((v: { key: string }) => v.key),
        permissionModes: entry.permissionModes.map((v: { key: string }) => v.key) };
    expect(agy).toMatchObject({ permissionModes: ['default', 'bypassPermissions'], defaultPermissionMode: 'default', modelEfforts: { [model]: ['high'] } });
    const policy = { version: 1, agents: [{ agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['default', 'bypassPermissions'] }] };
    const grant = { ...f.grant('grant-a'), options: { agents: [{ agent: 'agy', models: [model], permissionModes: ['default', 'bypassPermissions'] }] } };
    const owner = { agent: 'agy', hiddenModels: [] as string[], hiddenEfforts: {} as Record<string, string[]>,
        hiddenPermissionModes: [] as string[], defaultPermissionMode: 'bypassPermissions' };
    const dispatchModels = { version: 1 as const, agents: [owner] };
    const registration = { ...JSON.parse(readFileSync(join(f.root, 'config.json'), 'utf8')).registration, launchOptions: policy };
    const original = f.transport.rpc, resume = f.transport.resumeSession!;
    let creates = 0, resumes = 0, parked = false;
    const markAgy = (id: string) => {
        const session = f.session(id);
        Object.assign(session.metadata, { flavor: 'agy', agyEngine: 'stream-json', currentModelCode: model, currentThoughtLevelCode: 'high' });
        writeFileSync(join(f.root, 'sessions', id, 'metadata'), JSON.stringify(session));
    };
    const control = createAutomationControl({
        directory: join(f.root, 'agy-receipts'), stop: () => false, observe: f.state,
        options: () => ({ defaultAgent: 'codex', catalog: [agy], policy, dispatchModels }),
        spawn: async (directory: string, launch: unknown) => {
            expect(launch).toEqual(expected);
            const created = await original((await f.transport.machines())[0], { operation: 'create', directory, requestID: 'agy-' + ++creates });
            markAgy(String(created.sessionID));
            return { type: 'success', sessionId: created.sessionID };
        },
    });
    let unavailable = false;
    f.transport.dispatchModels = async fresh => fresh && unavailable ? undefined : dispatchModels;
    f.transport.rpc = async (_, input, scope) => control(input, scope);
    f.transport.resumeSession = async (session, context) => {
        expect(context.options).toEqual(expected);
        const id = await resume(session, { ...context, beforeLaunch: () => context.beforeLaunch(parked) });
        expect(id).toBe(session.id);
        const identity = readLinuxProcess(f.session(session.id).metadata.hostPid)!;
        f.children.set(identity.pid, identity.startTicks);
        markAgy(session.id);
        resumes++;
        return id;
    };
    const worker = new ScopedWorker(registration, f.transport, join(f.root, 'worker'), async () => grant, Date.now, undefined,
        async () => grant, join(f.root, 'queue'));
    const listing = await f.call(worker, 'options.list', { machineID: 'machine' });
    expect(listing.data.agents[0]).toMatchObject({ defaultPermissionMode: 'bypassPermissions', models: expect.arrayContaining([model]) });
    const create = () => f.call(worker, 'tasks.create', { requestID: 'agy-create', machineID: 'machine', projectID: 'project', options });
    const created = await create();
    expect(created.data).toMatchObject({ state: 'confirmed', process: 'running', execution: { mode: 'legacy' }, options: expected });
    const { sessionID } = created.data;
    expect((await create()).data.sessionID).toBe(sessionID);
    expect(creates).toBe(1);
    const trustedRpc = f.transport.rpc;
    f.transport.rpc = async (machine, input, scope) => {
        const result = await trustedRpc(machine, input, scope);
        return input.operation === 'request' ? { ...result, options: { ...expected, permissionMode: 'default' } } : result;
    };
    await expect(f.call(worker, 'requests.get', { requestID: 'agy-create' })).rejects.toMatchObject({ code: 'OPTION_DENIED' });
    f.transport.rpc = trustedRpc;
    expect((await f.call(worker, 'requests.get', { requestID: 'agy-create' })).data.options).toEqual(expected);
    const settle = async (requestID: string) => {
        const first = await f.send(worker, sessionID, requestID);
        expect(await f.send(worker, sessionID, requestID)).toMatchObject({ queueID: first.queueID });
        await until(async () => {
            await worker.tick();
            const row = worker.queue.taskById(first.queueID)!;
            return ['completed', 'failed'].includes(row.state);
        });
        const receipt = (await f.call(worker, 'requests.get', { requestID })).data;
        expect(receipt.queueID).toBe(first.queueID);
        return receipt;
    };
    for (const [i, phase] of ['first', 'followup', 'stopped', 'parked'].entries()) {
        // Old effort visibility records do not revoke a confirmed session.
        if (phase === 'followup') owner.hiddenEfforts = { [model]: ['high'] };
        if (i >= 2) {
            parked = phase === 'parked';
            process.kill(-f.session(sessionID).metadata.hostPid, 'SIGTERM');
            await until(() => f.state(sessionID) === 'stopped');
        }
        const seq = i * 4 + 1;
        writeFileSync(join(f.root, 'sessions', sessionID, 'release-' + seq), '');
        const receipt = await settle(phase);
        expect(receipt).toMatchObject({ executionState: 'completed', executionDispatched: true, seq, turnID: 'turn' + seq });
        expect(await f.send(worker, sessionID, phase)).toMatchObject({ queueID: receipt.queueID, turnID: receipt.turnID });
        expect(f.messages(sessionID).filter(m => m.content.content.ev?.t === 'turn-start')).toHaveLength(i + 1);
    }
    expect(resumes).toBe(2);
    const denied = async (id: string) => {
        expect(await settle(id)).toMatchObject({ executionState: 'failed', executionDispatched: false, queueReason: 'OPTION_DENIED' });
    };
    unavailable = true;
    await denied('unverified-policy');
    unavailable = false;
    agy.permissionModes = ['default', 'bypassPermissions'];
    grant.options.agents[0].permissionModes = ['default'];
    await denied('narrowed');
    grant.options.agents[0].permissionModes.push('bypassPermissions');
    policy.agents[0].permissionModes = ['default'];
    await denied('worker-narrowed');
    policy.agents[0].permissionModes.push('bypassPermissions');
    owner.defaultPermissionMode = 'default';
    await denied('preference-withdrawn');
    owner.defaultPermissionMode = 'bypassPermissions';
    agy.permissionModes = ['default'];
    await denied('mode-removed');
    agy.permissionModes.push('bypassPermissions');
    owner.hiddenPermissionModes = ['bypassPermissions'];
    await denied('hidden-permission');
    owner.hiddenPermissionModes = [];
    owner.hiddenModels = [model];
    await denied('hidden-model');
    owner.hiddenModels = [];
    owner.hiddenEfforts = {};
    agy.modelEfforts[model] = ['low'];
    await denied('effort-removed');
    agy.modelEfforts[model] = ['high'];
    agy.models = ['default'];
    await denied('model-removed');
    agy.models.push(model);
    process.kill(-f.session(sessionID).metadata.hostPid, 'SIGTERM');
    await until(() => f.state(sessionID) === 'stopped');
    for (const sleeping of [false, true]) {
        let checked = false;
        f.transport.resumeSession = async (_, context) => {
            checked = true;
            owner.hiddenPermissionModes = ['bypassPermissions'];
            await context.beforeLaunch(sleeping);
            throw new Error('unexpected_resume');
        };
        await denied(sleeping ? 'hidden-before-wake' : 'hidden-before-restart');
        expect(checked).toBe(true);
        owner.hiddenPermissionModes = [];
    }
    for (const [key, invalid] of Object.entries({ missing: undefined, incomplete: options,
        inconsistent: { ...expected, effort: 'low' }, forged: { ...expected, agent: 'codex' } })) {
        worker.queue.transaction(state => { state.workspaces.find(w => w.sessionID === sessionID)!.resolvedOptions = invalid; });
        await denied(key);
    }
    worker.queue.transaction(state => { delete state.workspaces.find(w => w.sessionID === sessionID)!.sessionID; });
    await expect(f.send(worker, sessionID, 'unbound')).rejects.toMatchObject({ code: 'OPTION_DENIED' });
    expect(f.messages(sessionID)).toHaveLength(16);
}, 30000);

it('continues legacy AGY display-name workspaces under canonical slug catalog and handles dot-file prose vs invalid refs', async () => {
    const f = fixture();
    const { buildAutomationCatalog } = await import(/* @vite-ignore */ new URL('./automationOptions.ts', cliSource).href);
    const { DotFileInvalidError } = await import('./dotFile');
    const canonicalSlug = 'gemini-4-neon-high';
    const displayLabel = 'Gemini Neon (High)';
    const legacyDisplayName = 'Gemini 4 Neon (High)';
    const entry = buildAutomationCatalog({
        cliAvailability: { agy: true }, agyRequiresBypass: true,
        agyModels: { options: [{ code: canonicalSlug, value: displayLabel }], currentCode: canonicalSlug },
    })[0];
    const agy = { ...entry, models: entry.models.map((v: { key: string }) => v.key),
        permissionModes: entry.permissionModes.map((v: { key: string }) => v.key) };
    const policy = { version: 1, agents: [{ agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['bypassPermissions'] }] };
    const dotBinding = { workspaceId: 'ws-1', dotId: 'dot-1' };
    const grant = { ...f.grant('grant-a'), dotBinding };
    const owner = { agent: 'agy', hiddenModels: [] as string[], hiddenEfforts: {} as Record<string, string[]>,
        hiddenPermissionModes: [] as string[], defaultPermissionMode: 'bypassPermissions' };
    const dispatchModels = { version: 1 as const, agents: [owner] };
    const registration = { ...JSON.parse(readFileSync(join(f.root, 'config.json'), 'utf8')).registration, launchOptions: policy };
    const original = f.transport.rpc;
    let creates = 0, dotFileCalls = 0;
    const markAgy = (id: string) => {
        const session = f.session(id);
        Object.assign(session.metadata, { flavor: 'agy', agyEngine: 'stream-json', currentModelCode: canonicalSlug, currentThoughtLevelCode: 'high' });
        writeFileSync(join(f.root, 'sessions', id, 'metadata'), JSON.stringify(session));
    };
    const control = createAutomationControl({
        directory: join(f.root, 'agy-compat-receipts'), stop: () => false, observe: f.state,
        options: () => ({ defaultAgent: 'codex', catalog: [agy], policy, dispatchModels }),
        spawn: async (directory: string, launch: unknown) => {
            expect(launch).toEqual({ agent: 'agy', model: canonicalSlug, permissionMode: 'bypassPermissions', effort: 'high' });
            const created = await original((await f.transport.machines())[0], { operation: 'create', directory, requestID: 'agy-compat-' + ++creates });
            markAgy(String(created.sessionID));
            return { type: 'success', sessionId: created.sessionID };
        },
    });
    f.transport.dispatchModels = async () => dispatchModels;
    f.transport.rpc = async (_, input, scope) => control(input, scope);
    f.transport.resolveDotFile = async () => {
        dotFileCalls++;
        throw new DotFileInvalidError('Attachment unavailable (404)');
    };
    const worker = new ScopedWorker(registration, f.transport, join(f.root, 'worker'), async () => grant, Date.now, undefined,
        async () => grant, join(f.root, 'queue'));

    // 1. Creating with display-name alias succeeds receipt confirmation when daemon canonicalizes to stable slug.
    const created = await f.call(worker, 'tasks.create', {
        requestID: 'agy-alias-create', machineID: 'machine', projectID: 'project',
        options: { agent: 'agy', model: displayLabel, effort: 'high' },
    });
    expect(created.data).toMatchObject({
        state: 'confirmed',
        options: { agent: 'agy', model: canonicalSlug, permissionMode: 'bypassPermissions', effort: 'high' },
    });
    const { sessionID } = created.data;

    // 2. Simulate pre-migration legacy workspace storing display name in options & resolvedOptions (including empty legacy effort).
    worker.queue.transaction(state => {
        const w = state.workspaces.find(row => row.sessionID === sessionID)!;
        w.options = { agent: 'agy', model: legacyDisplayName };
        w.resolvedOptions = { agent: 'agy', model: legacyDisplayName, permissionMode: 'bypassPermissions', effort: '' };
    });

    // 3. Plain prose mentioning `happy-file:` continues legacy workspace cleanly without calling resolveDotFile.
    writeFileSync(join(f.root, 'sessions', sessionID, 'release-1'), '');
    const proseSend = await f.call(worker, 'sessions.send', {
        sessionID, requestID: 'prose-happy-file', text: '请修复 happy-file: 字面量误触问题，保持正文原样送达。',
    });
    await until(async () => {
        await worker.tick();
        return worker.queue.taskById(proseSend.data.queueID)?.state === 'completed';
    });
    expect(worker.queue.taskById(proseSend.data.queueID)).toMatchObject({ state: 'completed', dispatched: true });
    expect(dotFileCalls).toBe(0);

    // 4. An unresolvable/404 valid-syntax attachment ref fails fast with DOT_FILE_INVALID instead of looping queued/preparing.
    const badRef = 'happy-file:source/11111111-2222-3333-4444-555555555555';
    const invalidSend = await f.call(worker, 'sessions.send', {
        sessionID, requestID: 'invalid-dot-file', text: '请查看附件\n' + badRef,
    });
    await until(async () => {
        await worker.tick();
        return worker.queue.taskById(invalidSend.data.queueID)?.state === 'failed';
    });
    expect(dotFileCalls).toBe(1);
    expect(worker.queue.taskById(invalidSend.data.queueID)).toMatchObject({
        state: 'failed', reason: 'DOT_FILE_INVALID', dispatched: false,
    });
    expect(worker.queue.receipt(worker.queue.taskById(invalidSend.data.queueID)!)).toMatchObject({
        executionState: 'failed', executionDispatched: false, queueReason: 'DOT_FILE_INVALID',
    });
}, 25000);
