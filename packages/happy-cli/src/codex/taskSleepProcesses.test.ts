import { describe, expect, it, vi } from 'vitest';
import { readFile, readdir, readlink, stat } from 'node:fs/promises';
import {
    releaseOwnProcessTree,
    snapshotOwnedDescendants,
    taskBackendExited,
    taskBackendIdle,
    taskRunnerProcessesIdle,
} from './taskSleepProcesses';

vi.mock('node:fs/promises', () => ({
    readFile: vi.fn(),
    readdir: vi.fn(),
    readlink: vi.fn(),
    stat: vi.fn(),
}));

const runner = process.pid;
const transport = runner + 1;
const server = runner + 2;
const helper = runner + 3;
const unrelated = runner + 50;
const workspace = 'test-workspace';
const bridge = '/happy/bin/happy-mcp.mjs';

function fixture() {
    const processes = new Map<number, { parent: number; group: number; start: number; exe: string; uid?: number }>([
        [runner, { parent: 1, group: runner, start: 100, exe: '/usr/bin/node' }],
        [transport, { parent: runner, group: runner, start: 101, exe: '/usr/bin/dash' }],
        [server, { parent: transport, group: runner, start: 102, exe: '/pkgs/codex' }],
        [helper, { parent: server, group: helper, start: 103, exe: '/pkgs/codex-code-mode-host' }],
        [unrelated, { parent: 1, group: unrelated, start: 104, exe: '/usr/bin/node' }],
    ]);
    const proc = (path: string) => {
        const key = path.split('/')[2];
        const row = processes.get(key === 'self' ? runner : Number(key));
        if (!row) throw Object.assign(new Error(), { code: 'ENOENT' });
        return row;
    };
    vi.mocked(readdir).mockImplementation(async () => [...processes.keys()].map(String) as never);
    vi.mocked(stat).mockImplementation(async path => {
        const row = proc(String(path));
        return { uid: row.uid ?? process.getuid!() } as never;
    });
    vi.mocked(readlink).mockImplementation(async path => proc(String(path)).exe);
    vi.mocked(readFile).mockImplementation(async path => {
        const row = proc(String(path));
        if (String(path).endsWith('/stat')) {
            const fields = ['S', row.parent, row.group, ...Array(16).fill(0), row.start];
            return '1 (with a ) in comm) ' + fields.join(' ');
        }
        return 'HAPPY_TASK_ID=' + workspace + '\0';
    });
    return processes;
}

describe.skipIf(process.platform !== 'linux')('task sleep process ownership and cleanup', () => {
    it('allows Codex sleep when runner and transport ownership match even with helper or unrelated processes', async () => {
        const rows = fixture();
        const deepHelperChild = helper + 1;
        rows.set(deepHelperChild, { parent: helper, group: deepHelperChild, start: 105, exe: '/usr/bin/sleep' });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toEqual({ idle: true });
    });

    it('declines Codex sleep if transport is missing or owned by another group/parent', async () => {
        const rows = fixture();
        rows.get(transport)!.parent = 1;
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({
            idle: false, reason: 'transport-owner', pid: transport,
        });
        rows.delete(transport);
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({
            idle: false, reason: 'transport-missing',
        });
    });

    it.each(['claude', 'agy', 'codebuddy'])('verifies owned %s backend and ignores unrelated processes', async agent => {
        const rows = fixture();
        rows.delete(server);
        rows.delete(helper);
        const backend = agent === 'claude' ? '/usr/bin/dash' : transport;
        expect(await taskBackendIdle(workspace, backend)).toEqual({ idle: true });

        rows.delete(transport);
        expect(await taskBackendIdle(workspace, backend)).toMatchObject({
            idle: false, reason: 'transport-missing',
        });
    });

    it('snapshots only runner-owned descendants and process-group members, excluding unrelated processes', async () => {
        fixture();
        const owned = await snapshotOwnedDescendants(runner);
        const pids = owned.map(p => p.pid).sort((a, b) => a - b);
        expect(pids).toEqual([transport, server, helper].sort((a, b) => a - b));
        expect(pids).not.toContain(runner);
        expect(pids).not.toContain(unrelated);
    });

    it('blocks same-task work with a live backend and never signals a recycled PID', async () => {
        const rows = fixture();
        expect(await taskBackendIdle(workspace, transport)).toMatchObject({ idle: false, pid: server });
        const before = await snapshotOwnedDescendants(runner, workspace);
        rows.get(server)!.start++;
        const kill = vi.spyOn(process, 'kill').mockImplementation(pid => {
            rows.get(pid)!.start++;
            return true;
        });
        try {
            await releaseOwnProcessTree(before, runner, 0, workspace);
            expect(kill.mock.calls).toEqual([[transport, 'SIGTERM'], [helper, 'SIGTERM']]);
        } finally { kill.mockRestore(); }
    });

    it('confirms every absent Linux group without scanning unrelated processes on wake', async () => {
        const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
            throw Object.assign(new Error(), { code: 'ESRCH' });
        });
        vi.mocked(readdir).mockClear();
        try {
            expect(await taskBackendExited([runner, helper])).toBe(true);
            expect(kill.mock.calls).toEqual([[-runner, 0], [-helper, 0]]);
            expect(readdir).not.toHaveBeenCalled();
        } finally { kill.mockRestore(); }
    });

    it.each(['present', 'EPERM'])('checks surviving group members after leader exit (%s)', async status => {
        const rows = fixture();
        rows.delete(runner);
        rows.delete(server);
        const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
            if (status === 'EPERM') throw Object.assign(new Error(), { code: status });
            return true;
        });
        try {
            expect(await taskBackendExited(runner, { workspaceID: workspace, ownerStartTicks: 100 })).toBe(false);
            rows.delete(transport);
            // helper and unrelated processes in their own groups do not block wake
            expect(await taskBackendExited(runner, { workspaceID: workspace, ownerStartTicks: 100 })).toBe(true);
        } finally { kill.mockRestore(); }
    });
});
