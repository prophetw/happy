import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import { hasPendingManualWakeInput, readManualCompletedTurn } from '../sessionRead';
import { fixtureWorker } from './fixtures/parallelTaskHarness';
import { occupiesSlot } from './taskQueue';
import { TaskScheduler } from './taskScheduler';
import { ScopedWorker } from './worker';
import { readLinuxProcess } from './sessionProcessProofs';
import { saveReclaimRequest } from './workspaceReclaimRequests';
import { claimContinuation } from './turnContinuation';
import { methods } from '../control';
import { hash } from '../journal';

const cliSource = new URL('../../../../happy-cli/src/daemon/automationControl.ts', import.meta.url).href;
const { createAutomationControl, observeOwnedProcess, observePersistedProcess } = await import(/* @vite-ignore */ cliSource);

const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const MANUAL_UUID = '11111111-1111-4111-8111-111111111111';
const MANUAL_UUID_2 = '22222222-2222-4222-8222-222222222222';

const fixtures: Array<{ root: string; children: Map<number, string> }> = [];

async function until(check: () => boolean | Promise<boolean>) {
    const end = Date.now() + 10000;
    while (!await check()) {
        if (Date.now() >= end) throw Error('manual_sleep_fixture_timeout');
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

afterEach(async () => {
    for (const { root, children } of fixtures.splice(0)) {
        for (const [pid, start] of children) {
            if (readLinuxProcess(pid)?.startTicks === start) {
                try { process.kill(-pid, 'SIGKILL'); } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
                }
            }
        }
        await until(() => [...children].every(([pid, start]) => readLinuxProcess(pid)?.startTicks !== start));
        rmSync(root, { recursive: true, force: true });
    }
});

function makePageReader(rows: Array<{ id: string; seq: number; localId?: string | null; content: unknown }>) {
    return async (cursor: number, limit: number) => {
        const slice = rows.filter(r => r.seq > cursor).slice(0, limit);
        const last = slice.at(-1)?.seq ?? cursor;
        return { messages: slice as any, hasMore: rows.some(r => r.seq > last) };
    };
}

describe('manual turn & wake Relay evidence', () => {
    it('follows a long verified output prefix through a manual turn and its next wake', async () => {
        const input = (seq: number) => ({ id: String(seq), seq, localId: MANUAL_UUID,
            content: { role: 'user', content: { type: 'text', text: 'continue' }, meta: { sentFrom: 'web' } } });
        const event = (seq: number, t: string) => ({ id: String(seq), seq,
            content: { role: 'session', content: { role: 'agent', turn: 'a', ev: { t, status: 'completed' } } } });
        const rows = [input(1), event(2, 'turn-start'), ...Array.from({ length: 3600 }, (_, i) => event(i + 3, 'text')),
            event(3603, 'turn-end')];
        expect(await readManualCompletedTurn(1, makePageReader(rows))).toBe(3603);
        expect(await hasPendingManualWakeInput(1, makePageReader([...rows, input(3604)]))).toBe(true);
        expect(await readManualCompletedTurn(1, makePageReader([...rows, input(3604)]))).toBeUndefined();
        rows.splice(3000, 1);
        expect(await hasPendingManualWakeInput(1, makePageReader([...rows, input(3604)]))).toBe(false);
    });

    it('proves ordinary and steered manual turns while rejecting unstarted or stale turns', async () => {
        const manualRow = (seq: number, meta: Record<string, unknown> = { sentFrom: 'ios' }, localId = MANUAL_UUID) => ({
            id: `u-${seq}`, seq, localId,
            content: { role: 'user', content: { type: 'text', text: 'manual msg' }, meta },
        });
        const turnStart = (seq: number, turn: string) => ({
            id: `s-${seq}`, seq, localId: null,
            content: { role: 'session', content: { id: `e-${seq}`, time: 1700000000000, role: 'agent', turn, ev: { t: 'turn-start' } } },
        });
        const turnEnd = (seq: number, turn: string, status = 'completed') => ({
            id: `e-${seq}`, seq, localId: null,
            content: { role: 'session', content: { id: `ee-${seq}`, time: 1700000001000, role: 'agent', turn, ev: { t: 'turn-end', status } } },
        });

        // 1. Ordinary manual turn completes cleanly.
        expect(await readManualCompletedTurn(15, makePageReader([
            manualRow(15), turnStart(16, 't-manual'), turnEnd(17, 't-manual', 'completed'),
        ]))).toBe(17);

        // 2. Ordinary manual input followed ONLY by preceding turn's turn-end MUST be rejected (prevents premature sleep).
        expect(await readManualCompletedTurn(15, makePageReader([
            manualRow(15), turnEnd(16, 't-old', 'completed'),
        ]))).toBeUndefined();

        // 3. Explicit steered manual input folded into active turn completes on that turn's completed turn-end.
        expect(await readManualCompletedTurn(15, makePageReader([
            manualRow(15, { sentFrom: 'ios', deliveryMode: 'steer' }), turnEnd(16, 't-active', 'completed'),
        ]))).toBe(16);

        // 4. Steered manual input whose active turn ended in a terminal state (failed/partial/cancelled) is also accepted as settled.
        expect(await readManualCompletedTurn(15, makePageReader([
            manualRow(15, { sentFrom: 'ios', deliveryMode: 'steer' }), turnEnd(16, 't-active', 'failed'),
        ]))).toBe(16);
        expect(await readManualCompletedTurn(15, makePageReader([
            manualRow(15), turnStart(16, 't-manual'), turnEnd(17, 't-manual', 'partial'),
        ]))).toBe(17);
        expect(await readManualCompletedTurn(15, makePageReader([
            manualRow(15), turnStart(16, 't-manual'), turnEnd(17, 't-manual', 'cancelled'),
        ]))).toBe(17);

        // 5. Steered input that fell back to queue requires the newly started turn to finish.
        expect(await readManualCompletedTurn(15, makePageReader([
            manualRow(15, { sentFrom: 'ios', deliveryMode: 'steer' }),
            turnEnd(16, 't-prev', 'completed'),
            turnStart(17, 't-next'),
        ]))).toBeUndefined();
        expect(await readManualCompletedTurn(15, makePageReader([
            manualRow(15, { sentFrom: 'ios', deliveryMode: 'steer' }),
            turnEnd(16, 't-prev', 'completed'),
            turnStart(17, 't-next'),
            turnEnd(18, 't-next', 'completed'),
        ]))).toBe(18);

        // 6. Any later user input after completion invalidates the checkpoint.
        expect(await readManualCompletedTurn(15, makePageReader([
            manualRow(15), turnStart(16, 't-manual'), turnEnd(17, 't-manual'), manualRow(18, { sentFrom: 'web' }, MANUAL_UUID_2),
        ]))).toBeUndefined();
    });

    it('proves pending manual wake inputs and rejects automation, /sleep, gaps, and stale completed inputs', async () => {
        const manualRow = (seq: number, text = 'wake up', meta: Record<string, unknown> = { sentFrom: 'web' }, localId = MANUAL_UUID) => ({
            id: `u-${seq}`, seq, localId,
            content: { role: 'user', content: { type: 'text', text }, meta },
        });
        const fileEvent = (seq: number) => ({
            id: `f-${seq}`, seq, localId: null,
            content: { role: 'session', content: { data: { ev: { t: 'file', ref: 'blob-1', name: 'img.png', size: 10 } } } },
        });
        const turnStart = (seq: number, turn: string) => ({
            id: `s-${seq}`, seq, localId: null,
            content: { role: 'session', content: { id: `e-${seq}`, time: 1700000000000, role: 'agent', turn, ev: { t: 'turn-start' } } },
        });
        const turnEnd = (seq: number, turn: string, status = 'completed') => ({
            id: `e-${seq}`, seq, localId: null,
            content: { role: 'session', content: { id: `ee-${seq}`, time: 1700000001000, role: 'agent', turn, ev: { t: 'turn-end', status } } },
        });

        expect(await hasPendingManualWakeInput(12, makePageReader([fileEvent(13), manualRow(14)]))).toBe(true);
        expect(await hasPendingManualWakeInput(12, makePageReader([manualRow(13, '/sleep')]))).toBe(false);
        expect(await hasPendingManualWakeInput(12, makePageReader([manualRow(13, 'from dot', { sentFrom: 'happy-automation' })]))).toBe(false);
        expect(await hasPendingManualWakeInput(12, makePageReader([manualRow(14)]))).toBe(false); // seq gap
        expect(await hasPendingManualWakeInput(12, makePageReader([
            manualRow(13), turnStart(14, 't1'), turnEnd(15, 't1', 'completed'),
        ]))).toBe(false); // stale already-completed manual input
        expect(await hasPendingManualWakeInput(12, makePageReader([
            manualRow(13), turnStart(14, 't1'), turnEnd(15, 't1', 'completed'), manualRow(16, 'new one', { sentFrom: 'ios' }, MANUAL_UUID_2),
        ]))).toBe(true);
    });
});

function createClosedLoopFixture() {
    const root = mkdtempSync(join(tmpdir(), 'happy-manual-task-sleep-'));
    const children = new Map<number, string>();
    fixtures.push({ root, children });
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.name', 'fixture');
    git(repo, 'config', 'user.email', 'fixture@invalid');
    writeFileSync(join(repo, 'baseline'), 'ok');
    git(repo, 'add', 'baseline');
    git(repo, 'commit', '-qm', 'base');

    const catalog = {
        version: 1 as const,
        defaultAgent: 'codex',
        agents: [
            { agent: 'codex', models: ['gpt-6.2-sol'], permissionModes: ['default', 'yolo', 'read-only'], efforts: ['high', 'max'], defaultModel: 'gpt-6.2-sol', defaultPermissionMode: 'default', defaultEffort: 'high' },
            { agent: 'claude', models: ['default'], permissionModes: ['default', 'bypassPermissions'], efforts: ['high'], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: 'high' },
            { agent: 'agy', models: ['default', 'Gemini 4 Neon (High)'], permissionModes: ['default', 'bypassPermissions'], efforts: ['high'], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' },
            { agent: 'codebuddy', models: ['default'], permissionModes: ['default', 'bypassPermissions'], efforts: [], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' },
        ],
    };
    const registration = {
        id: 'worker', userID: 'owner', machineID: 'machine', publicKey: 'fixture-key',
        projects: [{ id: 'project', directory: repo, sessionIDs: [] }],
        methods: [...methods], protocol: 1, projectConcurrency: 2,
        launchOptions: {
            version: 1,
            agents: [
                { agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['default', 'yolo', 'read-only'] },
                { agent: 'claude', modelSource: 'machine', models: [], permissionModes: ['default', 'bypassPermissions'] },
                { agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['default', 'bypassPermissions'] },
                { agent: 'codebuddy', modelSource: 'machine', models: [], permissionModes: ['default', 'bypassPermissions'] },
            ],
        },
    };
    let liveGrant: any = {
        id: 'grant-a', clientID: 'client-a', userID: 'owner', workerID: 'worker',
        workerFingerprint: hash('fixture-key'), machineID: 'machine',
        projectID: 'project', projectDirectory: repo, sessionIDs: [],
        methods: [...methods], expiresAt: Date.now() + 600000, state: 'approved',
        options: {
            agents: [
                { agent: 'codex', models: ['gpt-6.2-sol'], permissionModes: ['default', 'yolo', 'read-only'] },
                { agent: 'claude', models: ['default'], permissionModes: ['default', 'bypassPermissions'] },
                { agent: 'agy', models: ['default', 'Gemini 4 Neon (High)'], permissionModes: ['default', 'bypassPermissions'] },
                { agent: 'codebuddy', models: ['default'], permissionModes: ['default', 'bypassPermissions'] },
            ],
        },
    };
    let agyPolicyAllowed = true;
    writeFileSync(join(root, 'config.json'), JSON.stringify({ registration }));
    writeFileSync(join(root, 'grants.json'), JSON.stringify({ 'grant-a': liveGrant }));

    const f = fixtureWorker(root);
    const originalRPC = f.transport.rpc;
    const saved = new Map<string, { savedAt: number; metadata: any }>();
    const bootTime = Date.now() - uptime() * 1000;
    const cli = createAutomationControl({
        directory: join(root, 'cli-receipts'),
        spawn: async () => { throw Error('unexpected_cli_spawn'); },
        stop: () => false,
        observe: (id: string) => observePersistedProcess(saved.get(id), 'machine', bootTime),
    });

    f.transport.dispatchModels = async () => ({
        version: 1 as const,
        agents: [
            {
                agent: 'agy',
                hiddenModels: agyPolicyAllowed ? [] : ['Gemini 4 Neon (High)'],
                hiddenEfforts: {},
                hiddenPermissionModes: [],
                defaultModel: 'default',
                defaultPermissionMode: 'default',
            },
        ],
    });
    f.transport.rpc = async (machine, input) => {
        if (input.operation === 'capabilities') return { version: 1, operations: ['create', 'request', 'cancel', 'status', 'options'] };
        if (input.operation === 'options') return catalog;
        if (input.operation === 'status') return { version: 1, process: f.state(String(input.sessionID)) };
        if (input.operation === 'cancel') return await cli(input) as Record<string, unknown>;
        const reply = await originalRPC(machine, input);
        if (input.operation === 'create' && typeof reply.sessionID === 'string') {
            const opts = (input.options as Record<string, unknown> | undefined) ?? {};
            const agent = String(opts.agent ?? 'codex');
            const session = f.sessions().find(item => item.id === reply.sessionID)!;
            session.metadata.startedBy = 'daemon';
            session.metadata.startedFromDaemon = true;
            session.metadata.flavor = agent;
            if (input.taskEnvironment && typeof (input.taskEnvironment as any).HAPPY_TASK_RESTRICTION === 'string') {
                session.metadata.happyTaskRestriction = (input.taskEnvironment as any).HAPPY_TASK_RESTRICTION;
            }
            if (input.taskEnvironment && typeof (input.taskEnvironment as any).HAPPY_TASK_TITLE === 'string') {
                session.metadata.happyTask = {
                    schemaVersion: 1,
                    taskId: (input.taskEnvironment as any).HAPPY_TASK_ID,
                    origin: { path: repo },
                    displayTitle: (input.taskEnvironment as any).HAPPY_TASK_TITLE,
                };
            }
            writeFileSync(join(root, 'sessions', session.id, 'metadata'), JSON.stringify(session));
            saved.set(session.id, { savedAt: Date.now(), metadata: session.metadata });
            const identity = readLinuxProcess(session.metadata.hostPid);
            expect(identity).not.toBeNull();
            children.set(identity!.pid, identity!.startTicks);
            const resolved = agent === 'codex'
                ? { agent: 'codex', model: 'gpt-6.2-sol', permissionMode: String(opts.permissionMode ?? 'default'), effort: 'high' }
                : agent === 'agy'
                    ? { agent: 'agy', model: String(opts.model ?? 'Gemini 4 Neon (High)'), permissionMode: String(opts.permissionMode ?? 'default'), effort: 'high' }
                    : agent === 'claude'
                        ? { agent: 'claude', model: 'default', permissionMode: String(opts.permissionMode ?? 'default'), effort: 'high' }
                        : { agent: 'codebuddy', model: 'default', permissionMode: String(opts.permissionMode ?? 'default'), effort: '' };
            return { ...reply, options: resolved };
        }
        return reply;
    };

    const authorize = async () => liveGrant;
    const worker = new ScopedWorker(
        registration as any, f.transport, join(root, 'worker'),
        authorize, Date.now, undefined, authorize, join(root, 'queue'),
    );
    const call = (method: string, args: Record<string, unknown>) =>
        worker.execute({ id: `job-${Math.random().toString(36).slice(2)}`, workerID: 'worker', grantID: 'grant-a', deadline: Date.now() + 60000, command: { version: 1, method, ...args } }) as Promise<any>;

    const appendManualMessage = (sessionID: string, text: string, opts: { meta?: Record<string, unknown>; localId?: string } = {}) => {
        const sessionDir = join(root, 'sessions', sessionID);
        const rows = f.messages(sessionID);
        const userSeq = rows.length + 1;
        const row = {
            id: `m${userSeq}`,
            seq: userSeq,
            localId: opts.localId ?? MANUAL_UUID,
            content: {
                role: 'user',
                content: { type: 'text', text },
                meta: { sentFrom: 'ios', appendSystemPrompt: '# Options', ...(opts.meta ?? {}) },
            },
        };
        writeFileSync(join(sessionDir, 'events'), [...rows, row].map(r => JSON.stringify(r)).join('\n') + '\n');
        const session = f.sessions().find(s => s.id === sessionID)!;
        session.seq = userSeq;
        writeFileSync(join(sessionDir, 'metadata'), JSON.stringify(session));
        return userSeq;
    };

    const syncSessionSeq = (sessionID: string) => {
        const sessionDir = join(root, 'sessions', sessionID);
        const rows = f.messages(sessionID);
        const session = f.sessions().find(s => s.id === sessionID)!;
        session.seq = rows.at(-1)?.seq ?? 0;
        writeFileSync(join(sessionDir, 'metadata'), JSON.stringify(session));
        return session.seq;
    };

    const setSessionState = (sessionID: string, patch: { lifecycleState?: string; requests?: Record<string, unknown> }) => {
        const session = f.sessions().find(s => s.id === sessionID)!;
        if (patch.lifecycleState) session.metadata.lifecycleState = patch.lifecycleState;
        if (patch.requests !== undefined) session.agentState = { ...(session.agentState as any), requests: patch.requests };
        writeFileSync(join(root, 'sessions', sessionID, 'metadata'), JSON.stringify(session));
    };

    return {
        ...f, root, repo, worker, call, appendManualMessage, syncSessionSeq, setSessionState,
        setGrant: (patch: Record<string, unknown>) => { liveGrant = { ...liveGrant, ...patch }; },
        setAgyPolicyAllowed: (allowed: boolean) => { agyPolicyAllowed = allowed; },
        recordProof: (sessionID: string) => {
            const s = f.sessions().find(item => item.id === sessionID)!;
            const pid = s.metadata.hostPid;
            const owned = observeOwnedProcess({ pid, owned: true, stopping: false });
            expect(worker.processProofs.recordRunning(s, owned)).toBe(true);
            const identity = readLinuxProcess(pid)!;
            children.set(pid, identity.startTicks);
            return identity;
        },
    };
}

describe.skipIf(process.platform !== 'linux')('managed task manual sleep & wake closed loop (process-level)', () => {
    it.each([
        { agent: 'codex', title: 'Codex task', mode: 'legacy' as const, permissionMode: 'yolo' },
        { agent: 'claude', title: 'Claude task', mode: 'legacy' as const, permissionMode: 'default' },
        { agent: 'codebuddy', title: 'CodeBuddy task', mode: 'legacy' as const, permissionMode: 'default' },
        { agent: 'agy', title: undefined, mode: 'legacy' as const, permissionMode: 'default' }, // untitled AGY regression
    ])('confirms idle sleep after manual turn and authorizes safe manual wake for $agent (title=$title)', async ({ agent, title, mode, permissionMode }) => {
        const f = createClosedLoopFixture();
        const created = await f.call('tasks.create', {
            requestID: `create-${agent}`, machineID: 'machine', projectID: 'project',
            ...(title ? { title } : {}),
            execution: { mode },
            options: { agent, permissionMode, ...(agent === 'agy' ? { model: 'Gemini 4 Neon (High)' } : {}) },
        });
        expect(created.ok, JSON.stringify(created)).toBe(true);
        const sessionID = created.data.sessionID as string;
        const ws = f.worker.queue.workspaces('grant-a').find(w => w.sessionID === sessionID)!;
        const identity = f.recordProof(sessionID);

        expect(f.worker.manualSleepWorkspaceID(sessionID, ws.cwd, agent)).toBe(ws.id);
        expect(f.worker.manualSleepWorkspaceID(sessionID, ws.cwd, agent, 'other')).toBeUndefined();
        expect(f.worker.manualSleepWorkspaceID(sessionID, f.root, agent)).toBeUndefined();
        expect(f.worker.manualSleepWorkspaceID(sessionID, ws.cwd, 'other')).toBeUndefined();

        // 1. Complete an initial Dot turn in the real child process.
        const sent = await f.call('sessions.send', { sessionID, requestID: `dot-turn-${agent}`, text: `dot-${agent}.txt` });
        expect(sent.ok).toBe(true);
        writeFileSync(join(f.root, 'sessions', sessionID, 'release-1'), '');
        await until(async () => {
            await f.worker.tick();
            return f.worker.queue.tasks().find(t => t.requestID === `dot-turn-${agent}`)?.state === 'completed';
        });

        // 2. Manual Happy UI message arrives & executes in the real child process (NOT in worker.queue.tasks!).
        const userSeq = f.appendManualMessage(sessionID, `manual-${agent}.txt`);
        writeFileSync(join(f.root, 'sessions', sessionID, `release-${userSeq}`), '');
        await until(() => f.messages(sessionID).some(m => m.seq > userSeq && m.content?.content?.ev?.t === 'turn-end' && m.content?.content?.ev?.status === 'completed'));
        const tailSeq = f.syncSessionSeq(sessionID);
        f.setSessionState(sessionID, { lifecycleState: 'sleeping', requests: {} });

        // 3. Pending approval MUST block confirmTaskIdle.
        f.setSessionState(sessionID, { requests: { 'approval-1': { tool: 'bash' } } });
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, userSeq)).toBe(false);
        f.setSessionState(sessionID, { requests: {} });

        // 4. Clean manual turn MUST pass confirmTaskIdle with manualThrough === tailSeq.
        const idle = await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, userSeq);
        expect(idle).toBeTruthy();
        expect(idle && idle.grantID).toBe('grant-a');
        expect(idle && idle.manualThrough).toBe(tailSeq);
        expect(idle && idle.stillIdle()).toBe(true);

        // 5. Simulate runner exit on sleep handoff.
        try { process.kill(-identity.pid, 'SIGKILL'); } catch { /* already exited */ }
        await until(() => f.state(sessionID) === 'stopped');

        // 6. While sleeping with NO newer input (stale event), authorizeTaskManualWake MUST reject.
        const parked = { workspaceID: ws.id, grantID: 'grant-a', userID: 'owner' };
        expect(await f.worker.authorizeTaskManualWake(sessionID, parked, userSeq)).toBeNull();
        expect(await f.worker.authorizeTaskManualWake(sessionID, parked, tailSeq)).toBeNull();

        // 7. New manual Happy UI input arrives strictly after tailSeq (simulating wake input).
        const wakeSeq = f.appendManualMessage(sessionID, `wake-${agent}.txt`, { localId: MANUAL_UUID_2 });

        // 8. Cross-account userID MUST be rejected.
        expect(await f.worker.authorizeTaskManualWake(sessionID, { ...parked, userID: 'other-user' }, tailSeq)).toBeNull();

        // 9. Revoked or expired grant MUST be rejected.
        f.setGrant({ state: 'revoked' });
        expect(await f.worker.authorizeTaskManualWake(sessionID, parked, tailSeq)).toBeNull();
        f.setGrant({ state: 'approved', expiresAt: Date.now() - 1000 });
        expect(await f.worker.authorizeTaskManualWake(sessionID, parked, tailSeq)).toBeNull();
        f.setGrant({ state: 'approved', expiresAt: Date.now() + 600000 });

        // 10. AGY dispatch policy narrowing MUST be rejected on manual wake.
        if (agent === 'agy') {
            f.setAgyPolicyAllowed(false);
            expect(await f.worker.authorizeTaskManualWake(sessionID, parked, tailSeq)).toBeNull();
            f.setAgyPolicyAllowed(true);
        }

        // 11. Valid authorized manual wake MUST pass beforeLaunch and execute the waking turn exactly once in a new child process.
        const authorized = await f.worker.authorizeTaskManualWake(sessionID, parked, tailSeq);
        expect(authorized).not.toBeNull();
        expect(authorized!.task.grantID).toBe('grant-a');
        expect(authorized!.task.options?.agent).toBe(agent);
        expect(authorized!.task.options?.permissionMode).toBe(permissionMode);
        expect(authorized!.task.afterSeq).toBe(tailSeq);
        await authorized!.run(() => f.transport.resumeSession!(f.sessions().find(s => s.id === sessionID)!, authorized!.task));
        writeFileSync(join(f.root, 'sessions', sessionID, `release-${wakeSeq}`), '');
        await until(() => f.messages(sessionID).some(m => m.seq > wakeSeq && m.content?.content?.ev?.t === 'turn-end' && m.content?.content?.ev?.status === 'completed'));
        expect(f.messages(sessionID).filter(m => m.content?.content?.ev?.t === 'turn-end' && m.content?.content?.ev?.status === 'completed')).toHaveLength(3);
        const wokenPid = f.sessions().find(s => s.id === sessionID)!.metadata.hostPid;
        expect(wokenPid).not.toBe(identity.pid);
        try { process.kill(-wokenPid, 'SIGKILL'); } catch { /* ignore */ }

        // 12. Reclaim fence MUST block beforeLaunch even after initial authorization.
        saveReclaimRequest(f.worker.queue.directory, {
            workspaceID: ws.id, binding: 'a'.repeat(64), policy: 'b'.repeat(64),
            projectID: 'project', ownerID: 'owner',
            progress: { state: 'archiving', operationID: 'reclaim-1', updatedAt: Date.now(), permanent: true },
            nextAt: Date.now(), attempts: 1,
        }, false);
        await expect(authorized!.task.beforeLaunch(true)).rejects.toMatchObject({ code: 'WORKSPACE_RETIRED' });
        expect(await f.worker.authorizeTaskManualWake(sessionID, parked, tailSeq)).toBeNull();
    }, 20000);

    it.each([
        { agent: 'codex', permissionMode: 'yolo' },
        { agent: 'claude', permissionMode: 'default' },
        { agent: 'codebuddy', permissionMode: 'default' },
        { agent: 'agy', permissionMode: 'default' },
        { agent: 'agy', permissionMode: 'default', delayedEnd: true },
        { agent: 'agy', permissionMode: 'default', explicit: true },
        { agent: 'codex', permissionMode: 'default', explicit: true },
    ])('allows idle sleep and single manual/Dot wake past a dormant interruption for $agent (delayed end: $delayedEnd, explicit: $explicit)', async ({ agent, permissionMode, delayedEnd, explicit }) => {
        const f = createClosedLoopFixture();
        const created = await f.call('tasks.create', {
            requestID: `create-dormant-${agent}`, machineID: 'machine', projectID: 'project',
            title: `Dormant interrupted ${agent}`,
            execution: { mode: 'legacy', resources: ['service:shared'] },
            options: { agent, permissionMode, ...(agent === 'agy' ? { model: 'Gemini 4 Neon (High)' } : {}) },
        });
        expect(created.ok, JSON.stringify(created)).toBe(true);
        const sessionID = created.data.sessionID as string;
        const ws = f.worker.queue.workspaces('grant-a').find(w => w.sessionID === sessionID)!;
        const identity = f.recordProof(sessionID);

        const appendRawRow = (row: { localId: string | null; content: unknown }) => {
            const rows = f.messages(sessionID);
            const seq = (rows.at(-1)?.seq ?? 0) + 1;
            const full = { id: `m${seq}`, seq, ...row };
            writeFileSync(join(f.root, 'sessions', sessionID, 'events'), [...rows, full].map(r => JSON.stringify(r)).join('\n') + '\n');
            const s = f.sessions().find(item => item.id === sessionID)!;
            s.seq = seq;
            writeFileSync(join(f.root, 'sessions', sessionID, 'metadata'), JSON.stringify(s));
            return seq;
        };

        // 1. Original Dot work item starts, then user clicks Stop -> blocked / turn_interrupted_awaiting_user.
        const origReqID = `dot-interrupted-${agent}`;
        const sent = await f.call('sessions.send', { sessionID, requestID: origReqID, text: `orig-${agent}.txt` });
        expect(sent.ok).toBe(true);
        await until(async () => {
            await f.worker.tick();
            return f.messages(sessionID).some(m => m.content?.content?.ev?.t === 'turn-start');
        });
        const oldTurnID = f.messages(sessionID).find(m => m.content?.content?.ev?.t === 'turn-start')!.content.content.turn as string;
        const manualInput = () => f.appendManualMessage(sessionID, `direct-manual-${agent}.txt`);
        // A user's next message can reach storage before the old runner flushes cancellation.
        const earlyInput = delayedEnd ? manualInput() : undefined;
        appendRawRow({
            localId: null,
            content: { role: 'session', content: { role: 'agent', turn: oldTurnID, time: Date.now(), ev: { t: 'turn-end', status: 'cancelled' } } },
        });
        await f.worker.tick();
        const interruptedTask = f.worker.queue.tasks().find(t => t.requestID === origReqID)!;
        expect(interruptedTask).toMatchObject({ state: 'blocked', reason: 'turn_interrupted_awaiting_user', turnID: oldTurnID });

        // 2. An ended cancelled/failed Dot turn is itself eligible for idle sleep after its timeout,
        //    while an earlier seq or wrong PID is still rejected.
        f.setSessionState(sessionID, { lifecycleState: 'sleeping', requests: {} });
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, interruptedTask.seq!)).toMatchObject({ grantID: 'grant-a' });
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, interruptedTask.seq! - 1)).toBe(false);
        f.setSessionState(sessionID, { lifecycleState: 'running', requests: {} });

        // 3. User continues directly in ordinary Happy conversation (NO dotSendRequestId) and finishes + trailing usage envelopes.
        const manualSeq = earlyInput ?? manualInput();
        expect(manualSeq < interruptedTask.cursor).toBe(Boolean(delayedEnd));
        const manualTurnID = `manual-turn-${agent}`;
        appendRawRow({
            localId: null,
            content: { role: 'session', content: { role: 'agent', turn: manualTurnID, time: Date.now(), ev: { t: 'turn-start' } } },
        });
        appendRawRow({
            localId: null,
            content: { role: 'session', content: { role: 'agent', turn: manualTurnID, time: Date.now(), ev: { t: 'turn-end', status: 'completed' } } },
        });
        appendRawRow({
            localId: null,
            content: { role: 'session', content: { role: 'agent', time: Date.now(), ev: { t: 'service', text: '' }, usage: { input_tokens: 1000, output_tokens: 200 } } },
        });
        const tailSeq = appendRawRow({
            localId: null,
            content: { role: 'session', content: { role: 'agent', time: Date.now(), ev: { t: 'service', text: '' }, usage: { input_tokens: 1000, output_tokens: 200, context_window: 1000000 } } },
        });
        await f.worker.tick();

        // Ordinary manual continuation MUST NOT settle, clear, or rebind the original Dot work item.
        expect(f.worker.queue.tasks().find(t => t.requestID === origReqID)).toMatchObject({
            state: 'blocked', reason: 'turn_interrupted_awaiting_user', turnID: oldTurnID,
        });

        // 4. Pending approval or revoked grant MUST still reject confirmTaskIdle.
        f.setSessionState(sessionID, { lifecycleState: 'sleeping', requests: { 'perm-1': { tool: 'bash' } } });
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, manualSeq)).toBe(false);
        f.setSessionState(sessionID, { lifecycleState: 'sleeping', requests: {} });
        f.setGrant({ state: 'revoked' });
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, manualSeq)).toBe(false);
        f.setGrant({ state: 'approved', expiresAt: Date.now() + 600000 });

        // 5. Clean post-interruption manual completion MUST pass confirmTaskIdle without mutating origReqID.
        const idle = await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, manualSeq);
        expect(idle).toBeTruthy();
        expect(idle && idle.grantID).toBe('grant-a');
        expect(idle && idle.manualThrough).toBe(tailSeq);
        expect(idle && idle.stillIdle()).toBe(true);
        expect(f.worker.queue.tasks().find(t => t.requestID === origReqID)).toMatchObject({
            state: 'blocked', reason: 'turn_interrupted_awaiting_user', turnID: oldTurnID,
        });

        // 6. Runner exits for sleep; scheduler reconcile while sleeping MUST preserve origReqID as blocked/turn_interrupted_awaiting_user!
        try { process.kill(-identity.pid, 'SIGKILL'); } catch { /* already exited */ }
        await until(() => f.state(sessionID) === 'stopped');
        await f.worker.tick();
        expect(f.worker.queue.tasks().find(t => t.requestID === origReqID)).toMatchObject({
            state: 'blocked', reason: 'turn_interrupted_awaiting_user', turnID: oldTurnID,
        });

        // 7. While sleeping: no new input, cross-account userID, or revoked grant MUST reject authorizeTaskManualWake.
        const parked = { workspaceID: ws.id, grantID: 'grant-a', userID: 'owner' };
        const original = () => f.worker.queue.taskById(interruptedTask.id)!;
        expect(occupiesSlot(original())).toBe(true); // Relay sleeping + stopped alone is insufficient.
        const checkpoint = { ...parked, ownerPid: identity.pid, afterSeq: manualSeq, throughSeq: tailSeq };
        if (agent === 'codex') {
            for (const mismatch of [{ grantID: 'other' }, { workspaceID: 'other' }, { userID: 'other' },
                { ownerPid: identity.pid + 1 }, { afterSeq: manualSeq - 1 }, { throughSeq: tailSeq - 1 }]) {
                f.transport.taskSleepState = () => ({ ...checkpoint, ...mismatch });
                await f.worker.tick();
                expect(occupiesSlot(original())).toBe(true);
            }
            f.setSessionState(sessionID, { requests: { approval: {} } });
            f.transport.taskSleepState = () => checkpoint;
            await f.worker.tick();
            expect(occupiesSlot(original())).toBe(true);
            f.setSessionState(sessionID, { requests: {} });
            // A failed read can still get "stopped" from the local process owner.
            // That does not settle a send whose runner was handed off for sleep.
            const read = f.transport.messages;
            f.transport.taskSleepState = () => 'pending';
            f.transport.messages = async () => { throw Error('fixture unavailable'); };
            try { await f.worker.tick(); } finally { f.transport.messages = read; }
            expect(original().state).toBe('blocked');
            expect(occupiesSlot(original())).toBe(true);
            await f.worker.tick();
        }
        f.transport.taskSleepState = () => checkpoint;
        await f.worker.tick();
        expect(occupiesSlot(original())).toBe(false);
        expect(original()).toMatchObject({ state: 'blocked', reason: 'turn_interrupted_awaiting_user',
            turnID: oldTurnID, seq: interruptedTask.seq, messageID: interruptedTask.messageID, resources: interruptedTask.resources });
        expect(await f.worker.authorizeTaskManualWake(sessionID, parked, tailSeq)).toBeNull();
        expect(await f.worker.authorizeTaskManualWake(sessionID, parked, interruptedTask.seq!)).toBeNull();

        // Even if a successor Dot task queues behind the dormant interrupted work item while sleeping, manual Dot continuation MUST still be able to wake!
        const queued = !explicit || agent === 'agy';
        if (queued) {
            const queuedSuccessor = await f.call('sessions.send', { sessionID, requestID: `dot-next-${agent}`, text: `next-${agent}.txt` });
            expect(queuedSuccessor.ok).toBe(true);
            await f.worker.tick();
            expect(f.worker.queue.tasks().find(t => t.requestID === `dot-next-${agent}`)).toMatchObject({
                state: 'waiting-resource', reason: 'session_turn', dispatched: false,
            });
        }
        if (explicit) {
            const reply = await f.call('sessions.send', { sessionID, requestID: 'explicit-wake', sendRequestID: origReqID,
                turnID: oldTurnID, delivery: 'continue', text: 'wake-original.txt' });
            expect(reply.data?.deliveryState, JSON.stringify(reply)).toBe('delivered');
            expect(occupiesSlot(original())).toBe(true);
            const seq = f.messages(sessionID).find(m => m.seq > tailSeq && m.content?.role === 'user')!.seq;
            writeFileSync(join(f.root, 'sessions', sessionID, 'release-' + seq), '');
            await until(async () => { await f.worker.tick(); return original().state === 'completed'; });
            expect(original().turnID).not.toBe(oldTurnID);
            const owner = f.recordProof(sessionID);
            if (queued) return;
            f.setSessionState(sessionID, { lifecycleState: 'sleeping', requests: {} });
            const through = f.syncSessionSeq(sessionID);
            expect(await readManualCompletedTurn(seq, makePageReader(f.messages(sessionID)), oldTurnID)).toBeUndefined();
            expect(await readManualCompletedTurn(seq, makePageReader(f.messages(sessionID)))).toBeUndefined();
            const again = await f.worker.confirmTaskIdle(sessionID, ws.id, owner.pid, seq);
            expect(again && again.manualThrough).toBe(through);
            expect(original().seq).toBe(interruptedTask.seq);
            return;
        }

        // 8. A manual wake must still reacquire resources. Only explicit confirmation can settle the original send.
        const wakeSeq = f.appendManualMessage(sessionID, `dot-continue-${agent}.txt`, {
            localId: MANUAL_UUID_2,
            meta: { sentFrom: 'web' },
        });
        expect(await f.worker.authorizeTaskManualWake(sessionID, { ...parked, userID: 'other-user' }, tailSeq)).toBeNull();
        const authorized = await f.worker.authorizeTaskManualWake(sessionID, parked, manualSeq);
        expect(authorized).not.toBeNull();
        expect(authorized!.task.afterSeq).toBe(manualSeq);
        expect(occupiesSlot(original())).toBe(false);
        if (agent === 'codex') {
            // A different grant wins between authorization and the real launch boundary.
            f.worker.queue.enqueue({ grantID: 'other', workerID: 'peer', requestID: 'other-send', sessionID: 'other',
                authorization: 'fixture', text: 'fixture', resources: [{ key: 'declared:service:shared', mode: 'exclusive' }] });
            const other = new TaskScheduler(f.worker.queue, {
                authorize: async () => {}, stop: async () => {}, send: async () => ({ seq: 1, id: 'other' }),
                observe: async t => ({ process: 'running', cursor: 3, outcome: t.dispatched ? 'completed' : undefined }),
            }, 'peer');
            await other.tick();
            await expect(authorized!.run(() => f.transport.resumeSession!(f.sessions().find(s => s.id === sessionID)!, authorized!.task)))
                .rejects.toThrow('TASK_RESOURCES_UNAVAILABLE');
            await f.worker.tick();
            expect(f.state(sessionID)).toBe('stopped');
            expect(f.worker.queue.hotTasks().filter(occupiesSlot).map(t => t.requestID)).toEqual(['other-send']);
            await other.tick();
        }
        await authorized!.run(() => f.transport.resumeSession!(f.sessions().find(s => s.id === sessionID)!, authorized!.task));
        expect(occupiesSlot(original())).toBe(true);
        await expect(authorized!.task.beforeLaunch()).rejects.toThrow('TASK_RESOURCES_UNAVAILABLE');
        writeFileSync(join(f.root, 'sessions', sessionID, `release-${wakeSeq}`), '');
        await until(() => f.messages(sessionID).some(m => m.seq > wakeSeq && m.content?.content?.ev?.t === 'turn-end' && m.content?.content?.ev?.status === 'completed'));

        await f.worker.tick();
        expect(original()).toMatchObject({ state:'blocked', turnID:oldTurnID });
        const end = f.messages(sessionID).find(m => m.seq > wakeSeq && m.content?.content?.ev?.t === 'turn-end')!;
        const confirm = await f.call('sessions.send', { requestID:'confirm-wake', sessionID, sendRequestID:origReqID,
            turnID:oldTurnID, delivery:'confirm', confirmTurnID:end.content.content.turn, confirmSeq:end.seq, text:'确认关联' });
        expect(confirm.data.deliveryState).toBe('delivered');
        await until(async () => {
            await f.worker.tick();
            return f.worker.queue.tasks().find(t => t.requestID === origReqID)?.state === 'completed';
        });
        expect(await f.worker.authorizeTaskManualWake(sessionID, parked, tailSeq)).toBeNull();
        const wokenPid = f.sessions().find(s => s.id === sessionID)!.metadata.hostPid;
        expect(wokenPid).not.toBe(identity.pid);
        try { process.kill(-wokenPid, 'SIGKILL'); } catch { /* ignore */ }
    }, 25000);

    it.each([false, true])('guards sleep and reacquires before plain manual wake (cancel before launch: %s)', async cancel => {
        const f = createClosedLoopFixture();
        const created = await f.call('tasks.create', {
            requestID: 'create-guard-agy', machineID: 'machine', projectID: 'project',
            title: 'Guard checks AGY',
            execution: { mode: 'legacy' },
            options: { agent: 'agy', model: 'Gemini 4 Neon (High)', permissionMode: 'default' },
        });
        expect(created.ok).toBe(true);
        const sessionID = created.data.sessionID as string;
        const ws = f.worker.queue.workspaces('grant-a').find(w => w.sessionID === sessionID)!;
        const identity = f.recordProof(sessionID);

        const appendRawRow = (row: { localId: string | null; content: unknown }) => {
            const rows = f.messages(sessionID);
            const seq = (rows.at(-1)?.seq ?? 0) + 1;
            const full = { id: `m${seq}`, seq, ...row };
            writeFileSync(join(f.root, 'sessions', sessionID, 'events'), [...rows, full].map(r => JSON.stringify(r)).join('\n') + '\n');
            const s = f.sessions().find(item => item.id === sessionID)!;
            s.seq = seq;
            writeFileSync(join(f.root, 'sessions', sessionID, 'metadata'), JSON.stringify(s));
            return seq;
        };

        // 1. Original Dot work item interrupted -> blocked / turn_interrupted_awaiting_user.
        await f.call('sessions.send', { sessionID, requestID: 'dot-orig-guard', text: 'orig.txt' });
        await until(async () => {
            await f.worker.tick();
            return f.messages(sessionID).some(m => m.content?.content?.ev?.t === 'turn-start');
        });
        const oldTurnID = f.messages(sessionID).find(m => m.content?.content?.ev?.t === 'turn-start')!.content.content.turn as string;
        appendRawRow({ localId: null, content: { role: 'session', content: { role: 'agent', turn: oldTurnID, time: Date.now(), ev: { t: 'turn-end', status: 'cancelled' } } } });
        await f.worker.tick();

        // Manual continuation (no dotSendRequestId) completes cleanly.
        const manualSeq = f.appendManualMessage(sessionID, 'plain-continue.txt');
        appendRawRow({ localId: null, content: { role: 'session', content: { role: 'agent', turn: 'manual-1', time: Date.now(), ev: { t: 'turn-start' } } } });
        const tailSeq = appendRawRow({ localId: null, content: { role: 'session', content: { role: 'agent', turn: 'manual-1', time: Date.now(), ev: { t: 'turn-end', status: 'completed' } } } });
        await f.worker.tick();

        // 2. Non-interrupted blocked reason (e.g. external_turn_running) MUST reject confirmTaskIdle.
        const origTask = f.worker.queue.tasks().find(t => t.requestID === 'dot-orig-guard')!;
        f.worker.queue.update(origTask.id, t => { t.reason = 'external_turn_running'; });
        f.setSessionState(sessionID, { lifecycleState: 'sleeping', requests: {} });
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, manualSeq)).toBe(false);
        f.worker.queue.update(origTask.id, t => { t.reason = 'turn_interrupted_awaiting_user'; });

        // 3. Queued successor task existing BEFORE sleep MUST reject confirmTaskIdle.
        const queued = await f.call('sessions.send', { sessionID, requestID: 'dot-queued-before-sleep', text: 'queued.txt' });
        expect(queued.ok).toBe(true);
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, manualSeq)).toBe(false);
        // Cancel the queued-only task so only the dormant interrupted record remains.
        await f.worker.scheduler.cancel('grant-a', sessionID, 'cancel-queued-only', 'dot-queued-before-sleep', true);

        // 4. Now confirmTaskIdle passes, session sleeps, and a PLAIN manual wake (no dotSendRequestId) wakes once WITHOUT hijacking dot-orig-guard!
        const idle = await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, manualSeq);
        expect(idle).toBeTruthy();
        try { process.kill(-identity.pid, 'SIGKILL'); } catch { /* already exited */ }
        await until(() => f.state(sessionID) === 'stopped');

        const parked = { workspaceID: ws.id, grantID: 'grant-a', userID: 'owner' };
        f.transport.taskSleepState = () => ({ ...parked, ownerPid: identity.pid, afterSeq: manualSeq, throughSeq: tailSeq });
        await f.worker.tick();
        const original = () => f.worker.queue.taskById(origTask.id)!;
        expect(occupiesSlot(original())).toBe(false);
        const wakeSeq = f.appendManualMessage(sessionID, 'plain-wake.txt', { localId: MANUAL_UUID_2 });
        const authorized = await f.worker.authorizeTaskManualWake(sessionID, parked, manualSeq);
        expect(authorized).not.toBeNull();
        if (cancel) {
            await f.worker.scheduler.cancel('grant-a', sessionID, 'cancel-parked', origTask.requestID);
            await f.worker.tick();
            expect(original().state).toBe('cancelled');
            await expect(authorized!.task.beforeLaunch(true)).rejects.toMatchObject({ code: 'WORKTREE_BINDING_CHANGED' });
            expect(await f.worker.authorizeTaskManualWake(sessionID, parked, manualSeq)).toBeNull();
            expect(f.state(sessionID)).toBe('stopped');
            return;
        }
        await authorized!.run(() => f.transport.resumeSession!(f.sessions().find(s => s.id === sessionID)!, authorized!.task));
        expect(occupiesSlot(original())).toBe(true);
        writeFileSync(join(f.root, 'sessions', sessionID, `release-${wakeSeq}`), '');
        await until(() => f.messages(sessionID).some(m => m.seq > wakeSeq && m.content?.content?.ev?.t === 'turn-end' && m.content?.content?.ev?.status === 'completed'));
        await f.worker.tick();

        // Plain manual wake MUST NOT settle, clear, or rebind dot-orig-guard!
        expect(f.worker.queue.tasks().find(t => t.requestID === 'dot-orig-guard')).toMatchObject({
            state: 'blocked', reason: 'turn_interrupted_awaiting_user', turnID: oldTurnID,
        });
        const wokenPid = f.sessions().find(s => s.id === sessionID)!.metadata.hostPid;
        try { process.kill(-wokenPid, 'SIGKILL'); } catch { /* ignore */ }
    }, 25000);

    it('allows idle sleep after continuation when a terminal legacy-import shadow row matches the receipt turnID, while keeping active/mismatched/concurrent cases blocked', async () => {
        const f = createClosedLoopFixture();
        const created = await f.call('tasks.create', {
            requestID: 'create-cont-legacy-shadow', machineID: 'machine', projectID: 'project',
            title: 'AGY continuation legacy-import shadow',
            execution: { mode: 'legacy' },
            options: { agent: 'agy', model: 'Gemini 4 Neon (High)', permissionMode: 'default' },
        });
        expect(created.ok).toBe(true);
        const sessionID = created.data.sessionID as string;
        const ws = f.worker.queue.workspaces('grant-a').find(w => w.sessionID === sessionID)!;
        const identity = f.recordProof(sessionID);

        const appendRawRow = (row: { localId: string | null; content: unknown }) => {
            const rows = f.messages(sessionID);
            const seq = (rows.at(-1)?.seq ?? 0) + 1;
            const full = { id: `m${seq}`, seq, ...row };
            writeFileSync(join(f.root, 'sessions', sessionID, 'events'), [...rows, full].map(r => JSON.stringify(r)).join('\n') + '\n');
            const s = f.sessions().find(item => item.id === sessionID)!;
            s.seq = seq;
            writeFileSync(join(f.root, 'sessions', sessionID, 'metadata'), JSON.stringify(s));
            return seq;
        };

        // 1. Original task fails/interrupts without turn-end (process_stopped_without_result).
        await f.call('sessions.send', { sessionID, requestID: 'dot-orig-shadow', text: 'orig.txt' });
        await until(async () => {
            await f.worker.tick();
            return f.messages(sessionID).some(m => m.content?.content?.ev?.t === 'turn-start');
        });
        const oldTurnID = f.messages(sessionID).find(m => m.content?.content?.ev?.t === 'turn-start')!.content.content.turn as string;
        const origTaskBefore = f.worker.queue.tasks().find(t => t.requestID === 'dot-orig-shadow')!;
        f.worker.queue.update(origTaskBefore.id, t => {
            t.state = 'failed';
            t.reason = 'process_stopped_without_result';
            t.turnID = oldTurnID;
            t.cursor = f.messages(sessionID).at(-1)!.seq;
            t.finishedAt = Date.now();
        });
        const stoppedTask = f.worker.queue.taskById(origTaskBefore.id)!;
        const link = claimContinuation(f.worker.queue, stoppedTask, 'op-cont-shadow', 'machine')!;
        expect(link.localID).toBeTruthy();

        // 2. Continuation message (automation:<uuid>) starts contTurnID, and scanLegacy adopts a shadow legacy-import row on it.
        const contSeq = appendRawRow({
            localId: `automation:${link.localID}`,
            content: { role: 'user', content: { type: 'text', text: '汇报进度' }, meta: { sentFrom: 'happy-automation' } },
        });
        const contTurnID = 'cont-turn-shadow-1';
        const shadow = f.worker.queue.adoptLegacy({
            requestID: hash(`legacy:${sessionID}:${contTurnID}`),
            workerID: 'worker',
            grantID: 'legacy-import',
            sessionID,
            authorization: '',
            text: '',
            resources: [{ key: 'machine', mode: 'shared' }],
            legacy: true,
            seq: contSeq,
            turnID: contTurnID,
            processID: identity.pid,
        });
        appendRawRow({ localId: null, content: { role: 'session', content: { role: 'agent', turn: contTurnID, time: Date.now(), ev: { t: 'turn-start' } } } });
        const turnEndSeq = appendRawRow({ localId: null, content: { role: 'session', content: { role: 'agent', turn: contTurnID, time: Date.now(), ev: { t: 'turn-end', status: 'completed' } } } });
        // Trailing non-turn event (like AGY ready/usage envelope) so shadow cursor > receipt cursor.
        const tailSeq = appendRawRow({ localId: null, content: { role: 'agent', content: { type: 'event', data: { type: 'ready' } } } });
        await f.worker.tick();

        // 3. Original task must advance to completed on contTurnID.
        expect(f.worker.queue.taskById(origTaskBefore.id)).toMatchObject({
            state: 'completed', turnID: contTurnID, cursor: turnEndSeq,
        });

        f.setSessionState(sessionID, { lifecycleState: 'sleeping', requests: {} });

        // 4. While the shadow legacy-import task is still running -> MUST reject sleep.
        f.worker.queue.update(shadow.id, t => { t.state = 'running'; t.finishedAt = undefined; });
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, contSeq)).toBe(false);

        // 5. Terminal legacy-import task with a DIFFERENT turnID -> MUST reject sleep.
        f.worker.queue.update(shadow.id, t => { t.state = 'completed'; t.turnID = 'unrelated-turn-id'; t.finishedAt = Date.now(); t.cursor = tailSeq; });
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, contSeq)).toBe(false);

        // 6. Pending approval -> MUST reject sleep even when shadow matches receipt.turnID.
        f.worker.queue.update(shadow.id, t => { t.turnID = contTurnID; t.state = 'completed'; t.finishedAt = Date.now(); t.cursor = tailSeq; });
        f.setSessionState(sessionID, { lifecycleState: 'sleeping', requests: { 'perm-1': { tool: 'bash' } } });
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, contSeq)).toBe(false);
        f.setSessionState(sessionID, { lifecycleState: 'sleeping', requests: {} });

        // 7. Clean terminal shadow matching receipt.turnID -> MUST pass confirmTaskIdle with manualThrough === tailSeq!
        const idle = await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, contSeq);
        expect(idle).toBeTruthy();
        expect((idle as { manualThrough?: number }).manualThrough).toBe(tailSeq);

        // 8. Concurrent new message arriving after tailSeq -> MUST reject sleep.
        const wakeSeq = appendRawRow({
            localId: MANUAL_UUID,
            content: { role: 'user', content: { type: 'text', text: 'concurrent-msg' }, meta: { sentFrom: 'web' } },
        });
        expect(await f.worker.confirmTaskIdle(sessionID, ws.id, identity.pid, contSeq)).toBe(false);

        // 9. Authorized wake resumes the original session cleanly once the parked session stops.
        try { process.kill(-identity.pid, 'SIGKILL'); } catch { /* ignore */ }
        await until(() => f.state(sessionID) === 'stopped');
        const wakeAuthorized = await f.worker.authorizeTaskManualWake(
            sessionID,
            { workspaceID: ws.id, grantID: 'grant-a', userID: 'owner' },
            tailSeq,
        );
        expect(wakeAuthorized).not.toBeNull();
        expect(wakeSeq).toBe(tailSeq + 1);
    }, 25000);
});
