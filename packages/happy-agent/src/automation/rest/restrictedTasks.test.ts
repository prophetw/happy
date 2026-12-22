import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import { callControlTool } from './mcp';
import { TaskQueue, type QueueTask, type Workspace } from './taskQueue';
import { prepareWorkspace, workspaceResources } from './taskWorkspaces';
import { pinTaskSleepDirectory, verifyTaskInspection, verifyTaskSleepDirectory } from './taskSleepWorkspace';

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const retiredPayloads = [
    ['text', { mode: 'text' }, 'TEXT_MODE_RETIRED_USE_AUTHORIZED_ORDINARY_DISPATCH'],
    ['read-only', { mode: 'read-only' }, 'READ_ONLY_MODE_RETIRED_USE_ORDINARY_DISPATCH'],
    ['read-only-commit', { mode: 'read-only', candidate: { kind: 'commit', commit: 'a'.repeat(40) } }, 'READ_ONLY_MODE_RETIRED_USE_ORDINARY_DISPATCH'],
    ['inspect', { mode: 'inspect' }, 'INSPECT_MODE_RETIRED_USE_ORDINARY_DISPATCH'],
    ['inspect-baseline', { mode: 'inspect', source: 'baseline' }, 'INSPECT_MODE_RETIRED_USE_ORDINARY_DISPATCH'],
    ['inspect-checkout', { mode: 'inspect', source: 'checkout' }, 'INSPECT_MODE_RETIRED_USE_ORDINARY_DISPATCH'],
    ['integration', { mode: 'integration' }, 'INTEGRATION_MODE_RETIRED_USE_ORDINARY_DISPATCH'],
    ['integration-resource', { mode: 'integration', resources: ['service:fixture'] }, 'INTEGRATION_MODE_RETIRED_USE_ORDINARY_DISPATCH'],
    ['legacy-handoff', { mode: 'legacy', handoff: true }, 'EXECUTION_OPTION_RETIRED_USE_ORDINARY_DISPATCH'],
    ['omitted-handoff', { handoff: true }, 'EXECUTION_OPTION_RETIRED_USE_ORDINARY_DISPATCH'],
    ['legacy-source', { mode: 'legacy', source: 'baseline' }, 'EXECUTION_OPTION_RETIRED_USE_ORDINARY_DISPATCH'],
    ['worktree-candidate', { mode: 'worktree', candidate: { kind: 'commit', commit: 'a'.repeat(40) } }, 'EXECUTION_OPTION_RETIRED_USE_ORDINARY_DISPATCH'],
] as const;

it('rejects all retired execution modes and parameters with zero side effects across prepareWorkspace, MCP, and Worker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-retired-')); roots.push(root);
    const repo = join(root, 'repo'); mkdirSync(repo);
    const queue = new TaskQueue(join(root, 'machine'), {}, { machineID: 'machine' });
    for (const [id, execution, code] of retiredPayloads) {
        await expect(prepareWorkspace(queue, { requestID: id, grantID: 'grant', projectID: 'project', root: repo, execution }))
            .rejects.toMatchObject({ code });
    }
    expect(queue.workspaces('grant')).toHaveLength(0);

    const request = vi.fn();
    for (const [id, execution, code] of retiredPayloads) {
        await expect(callControlTool({ request } as any, 'grant', 'happy_create_task', {
            requestID: id, machineID: 'machineA', projectID: 'projectA', execution,
        })).rejects.toMatchObject({ code });
    }
    expect(request).not.toHaveBeenCalled();

    const fixturePath = new URL('../../../examples/rest-fixture.ts', import.meta.url).pathname;
    const { fixtureRig } = await import(fixturePath);
    const fixture = await fixtureRig({
        executeText: (text: string) => text,
        launchOptions: { version: 1, agents: [{ agent: 'codex', models: [], permissionModes: ['default', 'read-only'] }] },
    });
    try {
        git(fixture.project, 'init', '-q', '-b', 'main');
        writeFileSync(join(fixture.project, 'seed.txt'), 'original');
        git(fixture.project, 'add', 'seed.txt');
        git(fixture.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'initial');
        const grant = await fixture.connect();
        await fixture.startWorker();
        for (const [id, execution, code] of retiredPayloads) {
            const rejected = await fixture.client.request('POST', '/tasks', {
                requestID: `rest-${id}`, machineID: 'machineA', projectID: 'projectA',
                options: { agent: 'codex', permissionMode: 'read-only' }, execution,
            }, grant);
            expect(rejected).toMatchObject({ ok: false, error: { code, retryable: false } });
        }
        expect(fixture.spawnCount).toBe(0);

        // Ordinary legacy and worktree tasks retain real read-only permission.
        const ordinaryReadOnly = await callControlTool(fixture.client, grant, 'happy_create_task', {
            requestID: 'legacy-ro-perm', machineID: 'machineA', projectID: 'projectA',
            options: { agent: 'codex', permissionMode: 'read-only' },
        });
        expect(ordinaryReadOnly.ok, JSON.stringify(ordinaryReadOnly)).toBe(true);
        const worktreeReadOnly = await callControlTool(fixture.client, grant, 'happy_create_task', {
            requestID: 'worktree-ro-perm', machineID: 'machineA', projectID: 'projectA',
            options: { agent: 'codex', permissionMode: 'read-only' },
            execution: { mode: 'worktree' },
        });
        expect(worktreeReadOnly.ok, JSON.stringify(worktreeReadOnly)).toBe(true);
        expect(fixture.spawnCount).toBe(2);
    } finally {
        await fixture.close();
    }
}, 15_000);

function seedHistoricalWorkspace(queue: TaskQueue, repo: string, requestID: string, execution: Workspace['execution'], sessionID?: string) {
    const id = hash(`grant\n${requestID}`);
    const baseCommit = git(repo, 'rev-parse', '--verify', 'HEAD^{commit}');
    const cwd = execution.mode === 'inspect' ? join(queue.directory, 'temporary', id) : repo;
    mkdirSync(cwd, { recursive: true });
    const ws: Workspace = {
        id,
        grantID: 'grant',
        projectID: 'project',
        root: repo,
        repository: join(repo, '.git'),
        cwd,
        baseCommit,
        execution,
        fingerprint: hash(canonicalBody({ requestID, grantID: 'grant', projectID: 'project', root: repo, execution })),
        sessionID,
        temporaryDirectory: execution.mode === 'legacy' ? '/tmp' : join(queue.directory, 'temporary', id),
        port: 20000 + queue.workspaces('grant').length,
        stage: 'ready',
    };
    mkdirSync(ws.temporaryDirectory, { recursive: true });
    queue.transaction(s => { s.workspaces.push(ws); });
    return ws;
}

it('reads and verifies pre-existing historical inspect snapshots without creating new ones', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-hist-inspect-')); roots.push(root);
    const repo = join(root, 'repo'); mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.name', 'fixture'); git(repo, 'config', 'user.email', 'test@example.invalid');
    writeFileSync(join(repo, 'file.txt'), 'committed'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'baseline');
    const queue = new TaskQueue(join(root, 'machine'), {}, { machineID: 'machine' });

    const baseline = seedHistoricalWorkspace(queue, repo, 'baseline', { mode: 'inspect', source: 'baseline', resources: [] });
    const checkout = seedHistoricalWorkspace(queue, repo, 'checkout', { mode: 'inspect', source: 'checkout', resources: [] });
    expect(workspaceResources(baseline, 'baseline').some(r => r.key.startsWith('checkout:'))).toBe(false);
    expect(workspaceResources(checkout, 'checkout').find(r => r.key.startsWith('checkout:'))?.mode).toBe('shared');

    // Unpinned historical snapshot cannot proceed or create a snapshot.
    expect(await verifyTaskInspection(queue, checkout)).toBe(false);

    // Pre-existing sealed snapshot can still be pinned/verified read-only and refuses tampering/replacement.
    mkdirSync(join(checkout.cwd, 'source'), { recursive: true });
    writeFileSync(join(checkout.cwd, 'source', 'file.txt'), 'sealed');
    pinTaskSleepDirectory(queue, checkout);
    await verifyTaskInspection(queue, checkout, true);
    expect(verifyTaskSleepDirectory(queue, checkout)).toBe(true);
    expect(await verifyTaskInspection(queue, checkout)).toBe(true);
    writeFileSync(join(checkout.cwd, 'source', 'file.txt'), 'replaced');
    await expect(verifyTaskInspection(queue, checkout)).rejects.toMatchObject({ code: 'INSPECTION_SOURCE_UNAVAILABLE' });
    renameSync(repo, join(root, 'previous-repo'));
    mkdirSync(repo);
    expect(() => verifyTaskSleepDirectory(queue, checkout)).toThrow('WORKTREE_BINDING_CHANGED');
});

it('keeps historical inspect sessions readable and refuses brand-new sends on retired modes', async () => {
    const fixturePath = new URL('../../../examples/rest-fixture.ts', import.meta.url).pathname;
    const { fixtureRig } = await import(fixturePath);
    const fixture = await fixtureRig({
        executeText: (text: string) => text,
        launchOptions: { version: 1, agents: [{ agent: 'codex', models: [], permissionModes: ['default', 'read-only'] }] },
    });
    try {
        git(fixture.project, 'init', '-q', '-b', 'main');
        writeFileSync(join(fixture.project, 'seed.txt'), 'original');
        git(fixture.project, 'add', 'seed.txt');
        git(fixture.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'initial');
        const grant = await fixture.connect();
        await fixture.startWorker();

        // Create a real ordinary session, then simulate its historical inspect ledger record.
        const created = await callControlTool(fixture.client, grant, 'happy_create_task', {
            requestID: 'seed-ordinary', machineID: 'machineA', projectID: 'projectA',
            options: { agent: 'codex', permissionMode: 'read-only' },
        });
        expect(created.ok, JSON.stringify(created)).toBe(true);
        const sessionID = created.data.sessionID as string;
        const queue = new TaskQueue(join(fixture.dir, 'queue'), {}, { machineID: 'machineA' });
        queue.transaction(s => {
            const ws = s.workspaces.find(w => w.sessionID === sessionID)!;
            ws.execution = { mode: 'inspect', source: 'baseline', resources: [] };
        });
        const rejected = await callControlTool(fixture.client, grant, 'happy_send', {
            requestID: 'new-send-on-retired', sessionID, text: 'should not dispatch',
        });
        expect(rejected).toMatchObject({ ok: false, error: { code: 'INSPECT_MODE_RETIRED_USE_ORDINARY_DISPATCH' } });
        expect(fixture.sendCount).toBe(0);
        expect((await callControlTool(fixture.client, grant, 'happy_status', { sessionID })).ok).toBe(true);
        expect(existsSync(fixture.project)).toBe(true);
    } finally {
        await fixture.close();
    }
}, 15_000);

it('keeps pre-existing baseline inspections out of the project write quota while limiting ordinary writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-read-slots-')); roots.push(root);
    git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.name', 'fixture'); git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'commit', '--allow-empty', '-qm', 'initial');
    const queue = new TaskQueue(join(root, 'queue'), { projectConcurrency: 1 }, { machineID: 'machine' });
    const add = async (id: string, historicalInspect = false) => {
        const workspace = historicalInspect
            ? seedHistoricalWorkspace(queue, root, 'create-' + id, { mode: 'inspect', source: 'baseline', resources: [] }, id)
            : await prepareWorkspace(queue, { requestID: 'create-' + id, grantID: 'grant', projectID: 'project', root, execution: { mode: 'legacy' } });
        if (!historicalInspect) queue.transaction(s => { s.workspaces.find(w => w.id === workspace.id)!.sessionID = id; });
        return queue.enqueue({
            requestID: id, sessionID: id, grantID: 'grant', workerID: 'worker', authorization: '', text: 'fixture', workspaceID: workspace.id,
            resources: workspaceResources(workspace, id),
        });
    };
    const first = await add('first'); await add('second');
    for (let i = 0; i < 6; i++) await add('inspect-' + i, true);
    expect(queue.claim('worker')?.id).toBe(first.id);
    const claimed: QueueTask[] = [];
    for (let task = queue.claim('worker'); task; task = queue.claim('worker')) claimed.push(task);
    expect(claimed).toHaveLength(6);
    expect(claimed.every(task => queue.receipt(task).execution?.workspaceState === undefined)).toBe(true);
    expect(queue.tasks().find(t => t.requestID === 'second')?.reason).toBe('project-limit');
});
