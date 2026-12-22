import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { methods } from '../control';
import { hash, Journal } from '../journal';
import { canonicalBody } from './auth';
import { fixtureWorker } from './fixtures/parallelTaskHarness';
import { workspaceResources } from './taskWorkspaces';
import { type Workspace } from './taskQueue';
import { ApiError } from './schema';

const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const roots: string[] = [];

async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 15_000) {
    const end = Date.now() + timeoutMs;
    while (!await fn()) {
        if (Date.now() > end) throw new Error('condition_timeout');
        await new Promise(r => setTimeout(r, 25));
    }
}

function setupCandidateEnv(maxConcurrency = 3) {
    const root = mkdtempSync(join(tmpdir(), 'happy-cand-cleanup-'));
    roots.push(root);
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.name', 'fixture');
    git(repo, 'config', 'user.email', 'fixture@invalid');
    writeFileSync(join(repo, 'baseline'), 'base\n');
    git(repo, 'add', 'baseline');
    git(repo, 'commit', '-qm', 'base');

    const turnModule = join(root, 'candidate-turn.cjs');
    writeFileSync(turnModule, `const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path');
const repo = ${JSON.stringify(repo)};
module.exports = (instruction, cwd) => {
    if (instruction.startsWith('inspect objects')) {
        const oid = /绑定的提交 ([a-f0-9]+)/.exec(instruction)[1];
        const runGit = (...args) => cp.execFileSync('git', ['--git-dir=' + path.join(repo, '.git'), ...args], { cwd, encoding: 'utf8' });
        return JSON.stringify({ oid, blob: runGit('cat-file', 'blob', oid + ':baseline') });
    }
    if (instruction.startsWith('write candidate')) {
        fs.writeFileSync(path.join(cwd, 'new.txt'), 'candidate bytes');
        return 'written';
    }
    if (instruction.startsWith('read candidate')) {
        return fs.readFileSync(path.join(cwd, 'new.txt'), 'utf8');
    }
    if (instruction.startsWith('isolated test')) {
        const command = 'node --test candidate.test.cjs';
        const result = cp.spawnSync(process.execPath, ['--test', 'candidate.test.cjs'], { cwd, encoding: 'utf8' });
        return {
            text: result.stdout,
            events: [
                { t: 'tool-call-start', call: 'test-one', name: 'CodexBash', args: { command, cwd } },
                { t: 'tool-call-end', call: 'test-one', exitCode: result.status },
            ],
        };
    }
    return 'ok:' + instruction.split('\\n', 1)[0];
};`);

    const registration = {
        id: 'worker',
        userID: 'owner',
        machineID: 'machine',
        publicKey: 'fixture-key',
        projects: [{ id: 'project', directory: repo, sessionIDs: [] }],
        methods: [...methods],
        protocol: 1,
        projectConcurrency: maxConcurrency,
        machineConcurrency: maxConcurrency,
        launchOptions: {
            version: 1,
            agents: [{ agent: 'codex', models: ['fixture-model'], permissionModes: ['default', 'read-only'] }],
        },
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
        expiresAt: Date.now() + 600_000,
        state: 'approved',
    };
    const fixture = {
        turnModule,
        catalog: {
            version: 1,
            defaultAgent: 'codex',
            agents: [{
                agent: 'codex',
                models: ['fixture-model'],
                permissionModes: ['default', 'read-only'],
                efforts: [],
                defaultModel: 'fixture-model',
                defaultPermissionMode: 'default',
                defaultEffort: '',
            }],
        },
    };
    writeFileSync(join(root, 'config.json'), JSON.stringify({ registration, fixture }));
    writeFileSync(join(root, 'grants.json'), JSON.stringify({ 'grant-a': grant }));

    const attach = () => {
        const scope = fixtureWorker(root);
        const leaseAuth = hash(canonicalBody(scope.grant('grant-a')));
        const createReview = async (requestID: string, candidate: any) => {
            if (!candidate) throw new ApiError('READ_ONLY_MODE_RETIRED_USE_ORDINARY_DISPATCH', 409);
            const id = hash(`grant-a\n${requestID}`);
            const tempDir = join(root, 'queue', 'temporary', id);
            mkdirSync(tempDir, { recursive: true });
            const repository = join(repo, '.git');
            let cwd = tempDir;
            let baseCommit: string | undefined;
            let candidateTree: string | undefined;
            if (candidate.kind === 'commit') {
                baseCommit = candidate.commit;
                candidateTree = git(repo, 'rev-parse', `${candidate.commit}^{tree}`);
            } else if (candidate.kind === 'test') {
                cwd = join(root, 'queue', 'worktrees', id);
                baseCommit = candidate.commit;
                candidateTree = git(repo, 'rev-parse', `${candidate.commit}^{tree}`);
                mkdirSync(join(root, 'queue', 'worktrees'), { recursive: true });
                git(repo, 'worktree', 'add', '--detach', cwd, candidate.commit);
            } else if (candidate.kind === 'checkout') {
                const srcTask = scope.worker.queue.tasks().find(t => t.requestID === candidate.requestID);
                const srcWs = scope.worker.queue.workspaces('grant-a').find(w => w.id === srcTask?.workspaceID);
                cwd = srcWs!.cwd;
            }
            const created: any = await scope.transport.rpc((await scope.transport.machines())[0], {
                version: 1, operation: 'create', requestID, directory: cwd,
            });
            const execution: Workspace['execution'] = { mode: 'read-only', candidate, resources: [] };
            const ws: Workspace = {
                id, grantID: 'grant-a', projectID: 'project', root: repo, repository, cwd,
                baseCommit, candidateTree, execution, fingerprint: hash(canonicalBody({ requestID, execution })),
                sessionID: created.sessionID, options: { permissionMode: 'read-only' },
                resolvedOptions: { agent: 'codex', model: 'fixture-model', permissionMode: 'read-only', effort: '' },
                temporaryDirectory: tempDir, port: 20000 + scope.worker.queue.workspaces('grant-a').length, stage: 'ready',
            };
            scope.worker.queue.transaction(s => { s.workspaces.push(ws); });
            const grant = scope.grant('grant-a');
            new Journal(join(root, 'worker', hash(`${grant.clientID}\n${grant.id}`))).save({
                requestID, method: 'tasks.create', machineID: grant.machineID, directory: cwd,
                sessionID: ws.sessionID, fingerprint: ws.fingerprint, state: 'confirmed',
            });
            return {
                sessionID: ws.sessionID!,
                execution: {
                    mode: ws.execution.mode, directory: ws.cwd,
                    candidateCommit: candidate.kind !== 'checkout' ? candidate.commit : undefined,
                    candidateTree, checkoutDigest: candidate.kind === 'checkout' ? candidate.digest : undefined,
                },
            };
        };
        const createOrdinary = async (requestID: string, mode: 'legacy' | 'worktree' = 'legacy', extra: Record<string, unknown> = {}) => {
            if (extra.handoff) {
                const id = hash(`grant-a\n${requestID}`);
                const tempDir = join(root, 'queue', 'temporary', id);
                mkdirSync(tempDir, { recursive: true });
                const created: any = await scope.transport.rpc((await scope.transport.machines())[0], {
                    version: 1, operation: 'create', requestID, directory: repo,
                });
                const execution: Workspace['execution'] = { mode, handoff: true, resources: [] };
                const ws: Workspace = {
                    id, grantID: 'grant-a', projectID: 'project', root: repo, repository: join(repo, '.git'), cwd: repo,
                    execution, fingerprint: hash(canonicalBody({ requestID, execution })),
                    sessionID: created.sessionID, resolvedOptions: { agent: 'codex', model: 'fixture-model', permissionMode: 'default', effort: '' },
                    temporaryDirectory: tempDir, port: 20000 + scope.worker.queue.workspaces('grant-a').length, stage: 'ready',
                };
                scope.worker.queue.transaction(s => { s.workspaces.push(ws); });
                const grant = scope.grant('grant-a');
                new Journal(join(root, 'worker', hash(`${grant.clientID}\n${grant.id}`))).save({
                    requestID, method: 'tasks.create', machineID: grant.machineID, directory: repo,
                    sessionID: ws.sessionID, fingerprint: ws.fingerprint, state: 'confirmed',
                });
                return { sessionID: ws.sessionID!, execution: { mode, directory: repo } };
            }
            return (await scope.call('tasks.create', {
                requestID,
                machineID: 'machine',
                projectID: 'project',
                execution: { mode, ...extra },
            })).data;
        };
        const send = (sessionID: string, requestID: string, text: string) => {
            const ws = scope.worker.queue.workspaces('grant-a').find(w => w.sessionID === sessionID);
            if (ws && (ws.execution.mode === 'read-only' || ws.execution.handoff)) {
                return Promise.resolve(scope.worker.queue.enqueue({
                    requestID, grantID: 'grant-a', workerID: 'worker', sessionID, workspaceID: ws.id,
                    authorization: leaseAuth, text, resources: workspaceResources(ws, sessionID),
                }));
            }
            return scope.call('sessions.send', { sessionID, requestID, text });
        };
        const receipt = async (requestID: string) => (await scope.call('requests.get', { requestID })).data;
        const release = (requestID: string) => {
            const t = scope.worker.queue.tasks().find(row => row.requestID === requestID)!;
            writeFileSync(join(root, 'sessions', t.sessionID, 'release-' + t.seq), '');
        };
        const finishTurn = async (requestID: string, sessionID: string) => {
            await until(() => scope.worker.queue.tasks().some(row => row.requestID === requestID && row.seq !== undefined));
            const seq = scope.worker.queue.tasks().find(row => row.requestID === requestID)!.seq!;
            release(requestID);
            await until(() => scope.messages(sessionID).some(m => m.seq > seq && m.content?.content?.ev?.t === 'turn-end'));
            await scope.worker.tick();
        };
        const gitState = () => ({
            worktrees: git(repo, 'worktree', 'list', '--porcelain'),
            branches: git(repo, 'for-each-ref', 'refs/heads', '--format=%(refname) %(objectname)'),
        });
        return { ...scope, root, repo, createReview, createOrdinary, send, receipt, release, finishTurn, gitState };
    };

    return { root, repo, attach };
}

afterEach(async () => {
    for (const root of roots.splice(0)) {
        const f = fixtureWorker(root);
        for (const s of f.sessions()) {
            try { process.kill(-s.metadata.hostPid, 'SIGKILL'); }
            catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
        }
        await new Promise(r => setTimeout(r, 40));
        rmSync(root, { recursive: true, force: true });
    }
});

describe('read-only candidate session terminal cleanup', () => {
    it('stops completed commit review session without deleting temporary dir, losing results, or repeating cancel', async () => {
        const env = setupCandidateEnv();
        const a = env.attach();
        writeFileSync(join(a.repo, 'baseline'), 'candidate-v1\n');
        git(a.repo, 'commit', '-qam', 'candidate');
        const commit = git(a.repo, 'rev-parse', 'HEAD');
        writeFileSync(join(a.repo, 'uncommitted'), 'keep-me');
        const beforeGit = a.gitState();

        const cancelCalls: Array<Record<string, unknown>> = [];
        const origRpc = a.transport.rpc;
        a.transport.rpc = async (machine, input, grant) => {
            if (input.operation === 'cancel') cancelCalls.push({ ...input });
            return origRpc(machine, input, grant);
        };

        const review = await a.createReview('commit-create', { kind: 'commit', commit });
        expect(a.state(review.sessionID)).toBe('running');
        const reviewDir = review.execution.directory as string;
        expect(reviewDir).toContain('temporary');

        await a.send(review.sessionID, 'commit-send', 'inspect objects');
        await a.worker.tick();
        await a.finishTurn('commit-send', review.sessionID);

        await until(async () => {
            await a.worker.tick();
            return a.state(review.sessionID) === 'stopped';
        });

        // Duplicate ticks must be idempotent and issue no further cancel RPCs.
        const cancelsAfterStop = cancelCalls.length;
        expect(cancelsAfterStop).toBe(1);
        const task = a.worker.queue.tasks().find(t => t.requestID === 'commit-send')!;
        expect(cancelCalls[0]).toMatchObject({
            operation: 'cancel',
            sessionID: review.sessionID,
            expectedPID: task.processID,
            registeredBy: task.resourceAt,
        });

        await a.worker.tick();
        await a.worker.tick();
        expect(cancelCalls).toHaveLength(cancelsAfterStop);

        // Task receipt, session result, temporary dir, and repo remain intact.
        const r = await a.receipt('commit-send');
        expect(r).toMatchObject({ executionState: 'completed', execution: { candidateCommit: commit } });
        expect(r.execution.testCleanup).toBeUndefined();
        const res = await a.call('sessions.result', { sessionID: review.sessionID, turnID: r.turnID });
        expect(res.ok).toBe(true);
        expect(JSON.stringify(res.data)).toContain('candidate-v1');
        expect(existsSync(reviewDir)).toBe(true);
        expect(readFileSync(join(a.repo, 'uncommitted'), 'utf8')).toBe('keep-me');
        expect(a.gitState()).toEqual(beforeGit);
    }, 20_000);

    it('stops completed checkout review session while keeping writer checkout, files, and writer session alive', async () => {
        const env = setupCandidateEnv();
        const a = env.attach();
        const beforeGit = a.gitState();

        const source = await a.createOrdinary('src-create', 'legacy', { handoff: true });
        const writer = await a.createOrdinary('writer-create', 'legacy');
        await a.send(source.sessionID, 'src-send', 'write candidate');
        await a.worker.tick();
        await a.finishTurn('src-send', source.sessionID);

        const srcReceipt = await a.receipt('src-send');
        const review = await a.createReview('chk-create', {
            kind: 'checkout',
            requestID: 'src-send',
            digest: srcReceipt.execution.checkoutDigest,
        });
        expect(review.execution.directory).toBe(a.repo);
        expect(a.state(review.sessionID)).toBe('running');

        await a.send(review.sessionID, 'chk-send', 'read candidate');
        await a.send(writer.sessionID, 'writer-send', 'after-review');
        await a.worker.tick();
        await a.finishTurn('chk-send', review.sessionID);

        await until(async () => {
            await a.worker.tick();
            return a.state(review.sessionID) === 'stopped' && a.worker.queue.tasks().find(t => t.requestID === 'writer-send')?.state === 'running';
        });

        // Writer session & original checkout files must remain alive and intact.
        expect(a.state(writer.sessionID)).toBe('running');
        expect(a.state(source.sessionID)).toBe('running');
        expect(readFileSync(join(a.repo, 'new.txt'), 'utf8')).toBe('candidate bytes');
        expect(a.gitState()).toEqual(beforeGit);
        expect((await a.receipt('chk-send')).executionState).toBe('completed');
        expect((await a.receipt('chk-send')).execution.testCleanup).toBeUndefined();
    }, 20_000);

    it('stops failed checkout review (CANDIDATE_CHANGED) without harming ordinary sessions or checkout', async () => {
        const env = setupCandidateEnv();
        const a = env.attach();

        const source = await a.createOrdinary('src-create', 'legacy', { handoff: true });
        await a.send(source.sessionID, 'src-send', 'write candidate');
        await a.worker.tick();
        await a.finishTurn('src-send', source.sessionID);

        const digest = (await a.receipt('src-send')).execution.checkoutDigest;
        const review = await a.createReview('chk-fail-create', { kind: 'checkout', requestID: 'src-send', digest });
        writeFileSync(join(a.repo, 'new.txt'), 'modified-by-user');

        await a.send(review.sessionID, 'chk-fail-send', 'read candidate');
        await a.worker.tick();
        expect(await a.receipt('chk-fail-send')).toMatchObject({ executionState: 'failed', queueReason: 'CANDIDATE_CHANGED' });

        await until(async () => {
            await a.worker.tick();
            return a.state(review.sessionID) === 'stopped';
        });
        expect(a.state(source.sessionID)).toBe('running');
        expect(readFileSync(join(a.repo, 'new.txt'), 'utf8')).toBe('modified-by-user');
    }, 20_000);

    it('preserves detached test worktree cleanup and never auto-stops ordinary legacy/worktree sessions', async () => {
        const env = setupCandidateEnv();
        const a = env.attach();
        writeFileSync(join(a.repo, 'candidate.test.cjs'), "require('node:test')('ok', () => {});\n");
        git(a.repo, 'add', '.');
        git(a.repo, 'commit', '-qm', 'test commit');
        const commit = git(a.repo, 'rev-parse', 'HEAD');
        const beforeGit = a.gitState();

        const ordinaryLegacy = await a.createOrdinary('ord-legacy', 'legacy');
        const ordinaryWt = await a.createOrdinary('ord-wt', 'worktree');
        await a.send(ordinaryLegacy.sessionID, 'ord-legacy-send', 'ordinary legacy');
        await a.send(ordinaryWt.sessionID, 'ord-wt-send', 'ordinary worktree');
        await a.worker.tick();
        await a.finishTurn('ord-legacy-send', ordinaryLegacy.sessionID);
        await a.finishTurn('ord-wt-send', ordinaryWt.sessionID);

        const testSess = await a.createReview('test-create', { kind: 'test', commit, command: 'node --test candidate.test.cjs' });
        await a.send(testSess.sessionID, 'test-send', 'isolated test');
        await a.worker.tick();
        await a.finishTurn('test-send', testSess.sessionID);

        await until(async () => {
            await a.worker.tick();
            return (await a.receipt('test-send')).execution.testCleanup === 'removed';
        });

        expect(a.state(testSess.sessionID)).toBe('stopped');
        expect(existsSync(testSess.execution.directory)).toBe(false);
        expect(a.gitState().worktrees).not.toContain(testSess.execution.directory);
        // Ordinary sessions stay running for their normal idle sleep policy.
        expect(a.state(ordinaryLegacy.sessionID)).toBe('running');
        expect(a.state(ordinaryWt.sessionID)).toBe('running');
        expect(a.gitState().branches).toContain('dot-task/');
        expect(beforeGit.worktrees).toContain(a.repo);
    }, 20_000);

    it('does not stop during in-flight or queued follow-up input, including async race during status check', async () => {
        const env = setupCandidateEnv();
        const a = env.attach();
        const commit = git(a.repo, 'rev-parse', 'HEAD');
        const review = await a.createReview('race-create', { kind: 'commit', commit });

        // First turn in-flight + second turn queued behind it: must stay running.
        await a.send(review.sessionID, 'turn-1', 'inspect objects');
        await a.worker.tick();
        await a.send(review.sessionID, 'turn-2', 'inspect objects');
        await a.finishTurn('turn-1', review.sessionID);
        await a.worker.tick();
        expect(a.state(review.sessionID)).toBe('running');
        expect(a.worker.queue.tasks().find(t => t.requestID === 'turn-2')?.state).toBe('running');

        // Async race: inject turn-3 while stopCandidateSession awaits status RPC after turn-2 completes.
        await a.finishTurn('turn-2', review.sessionID);
        let injected = false;
        let cancelCount = 0;
        const origRpc = a.transport.rpc;
        a.transport.rpc = async (machine, input, grant) => {
            if (input.operation === 'cancel') cancelCount++;
            const reply = await origRpc(machine, input, grant);
            if (!injected && input.operation === 'status' && input.sessionID === review.sessionID) {
                injected = true;
                await a.send(review.sessionID, 'turn-3', 'inspect objects');
            }
            return reply;
        };

        await a.worker.tick();
        expect(injected).toBe(true);
        expect(cancelCount).toBe(0);
        expect(a.state(review.sessionID)).toBe('running');

        // Once turn-3 finishes with no more queued input, the session stops cleanly.
        await a.worker.tick();
        await a.finishTurn('turn-3', review.sessionID);
        await until(async () => {
            await a.worker.tick();
            return a.state(review.sessionID) === 'stopped';
        });
        expect(cancelCount).toBe(1);
        expect((await a.receipt('turn-3')).executionState).toBe('completed');
    }, 20_000);

    it('retries cleanly after transient stop failure without losing task result', async () => {
        const env = setupCandidateEnv();
        const a = env.attach();
        const commit = git(a.repo, 'rev-parse', 'HEAD');
        const review = await a.createReview('retry-create', { kind: 'commit', commit });

        await a.send(review.sessionID, 'retry-send', 'inspect objects');
        await a.worker.tick();
        await a.finishTurn('retry-send', review.sessionID);

        let cancelAttempts = 0;
        const origRpc = a.transport.rpc;
        a.transport.rpc = async (machine, input, grant) => {
            if (input.operation === 'cancel' && input.sessionID === review.sessionID) {
                cancelAttempts++;
                if (cancelAttempts === 1) return { version: 1, errorCode: 'DISPATCH_NOT_CONFIRMED' };
            }
            return origRpc(machine, input, grant);
        };

        // First tick fails transiently; session remains alive and result remains completed.
        await a.worker.tick();
        expect(cancelAttempts).toBe(1);
        expect(a.state(review.sessionID)).toBe('running');
        expect((await a.receipt('retry-send')).executionState).toBe('completed');

        // Next tick retries and succeeds.
        await until(async () => {
            await a.worker.tick();
            return a.state(review.sessionID) === 'stopped';
        });
        expect(cancelAttempts).toBe(2);
        await a.worker.tick();
        expect(cancelAttempts).toBe(2);
    }, 20_000);

    it('reclaims lingering commit session after worker restart and skips already-stopped ones via localSessionStopped', async () => {
        const env = setupCandidateEnv();
        const a = env.attach();
        const commit = git(a.repo, 'rev-parse', 'HEAD');
        const review = await a.createReview('restart-create', { kind: 'commit', commit });

        await a.send(review.sessionID, 'restart-send', 'inspect objects');
        await a.worker.tick();

        // Finish turn while simulating worker crash before cleanup runs (block cancel once).
        const origRpc = a.transport.rpc;
        a.transport.rpc = async (machine, input, grant) => {
            if (input.operation === 'cancel') return { version: 1, errorCode: 'DISPATCH_NOT_CONFIRMED' };
            return origRpc(machine, input, grant);
        };
        await a.finishTurn('restart-send', review.sessionID);
        expect(a.state(review.sessionID)).toBe('running');

        // Restarted worker picks up the lingering completed commit session and stops it.
        const restarted = env.attach();
        await until(async () => {
            await restarted.worker.tick();
            return restarted.state(review.sessionID) === 'stopped';
        });

        // A second restart with localSessionStopped=true skips all status/cancel RPCs for the already-stopped session.
        const third = env.attach();
        const rpcsAfterStop: string[] = [];
        const thirdRpc = third.transport.rpc;
        third.transport.rpc = async (machine, input, grant) => {
            if (input.sessionID === review.sessionID) rpcsAfterStop.push(String(input.operation));
            return thirdRpc(machine, input, grant);
        };
        third.transport.localSessionStopped = id => id === review.sessionID;
        await third.worker.tick();
        await third.worker.tick();
        expect(rpcsAfterStop).toEqual([]);
        expect((await third.receipt('restart-send')).executionState).toBe('completed');
    }, 20_000);

    it('refuses to kill when process identity changes (CANCEL_TARGET_CHANGED) and halts repeat attempts', async () => {
        const env = setupCandidateEnv();
        const a = env.attach();
        const commit = git(a.repo, 'rev-parse', 'HEAD');
        const review = await a.createReview('idchange-create', { kind: 'commit', commit });

        await a.send(review.sessionID, 'idchange-send', 'inspect objects');
        await a.worker.tick();
        await a.finishTurn('idchange-send', review.sessionID);

        const task = a.worker.queue.tasks().find(t => t.requestID === 'idchange-send')!;
        const cancelAttempts: Array<{ expectedPID?: unknown; registeredBy?: unknown }> = [];
        const origRpc = a.transport.rpc;
        a.transport.rpc = async (machine, input, grant) => {
            if (input.operation === 'cancel' && input.sessionID === review.sessionID) {
                cancelAttempts.push({ expectedPID: input.expectedPID, registeredBy: input.registeredBy });
                return { version: 1, errorCode: 'CANCEL_TARGET_CHANGED' };
            }
            return origRpc(machine, input, grant);
        };

        await a.worker.tick();
        await a.worker.tick();
        expect(cancelAttempts).toEqual([{ expectedPID: task.processID, registeredBy: task.resourceAt }]);
        // Process was NOT killed because identity verification failed closed.
        expect(a.state(review.sessionID)).toBe('running');
        expect((await a.receipt('idchange-send')).executionState).toBe('completed');
    }, 20_000);
});
