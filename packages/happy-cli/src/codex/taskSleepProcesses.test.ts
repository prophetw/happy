import { describe, expect, it, vi } from 'vitest';
import { readFile, readdir, readlink, stat } from 'node:fs/promises';
import { taskBackendExited, taskBackendIdle, taskRunnerProcessesIdle } from './taskSleepProcesses';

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
const bin = '/pkgs/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin';
const workspace = 'test-workspace';
const bridge = '/happy/bin/happy-mcp.mjs';

function fixture() {
    const processes = new Map<number, { parent: number; group: number; start: number; exe: string; args: string[]; tagged: boolean; unreadable?: boolean }>([
        [runner, { parent: 1, group: runner, start: 100, exe: '/usr/bin/node', args: ['node'], tagged: true }],
        [transport, { parent: runner, group: runner, start: 101, exe: '/usr/bin/dash', args: ['sh'], tagged: true }],
        [server, { parent: transport, group: runner, start: 102, exe: bin + '/codex', args: ['codex', 'app-server', '--listen', 'stdio://'], tagged: true }],
        [helper, { parent: server, group: helper, start: 103, exe: bin + '/codex-code-mode-host', args: ['codex-code-mode-host'], tagged: true }],
    ]);
    const proc = (path: string) => {
        const key = path.split('/')[2];
        const row = processes.get(key === 'self' ? runner : Number(key));
        if (!row) throw Object.assign(new Error(), { code: 'ENOENT' });
        return row;
    };
    // A group leader can have a lower PID than its parent after PID wrap.
    vi.mocked(readdir).mockImplementation(async () => [...processes.keys()].reverse().map(String) as never);
    vi.mocked(stat).mockImplementation(async path => ({
        uid: process.getuid!(), dev: 1, ino: String(path).endsWith('codex') ? 2 : 3, isFile: () => true, mode: 0o100755,
    }) as never);
    vi.mocked(readlink).mockImplementation(async path => proc(String(path)).exe);
    vi.mocked(readFile).mockImplementation(async path => {
        if (String(path).endsWith('/codex-package.json')) return '{"layoutVersion":1,"entrypoint":"bin/codex"}';
        const row = proc(String(path));
        if (String(path).endsWith('/stat')) {
            const fields = ['S', row.parent, row.group, ...Array(16).fill(0), row.start];
            return '1 (with a ) in comm) ' + fields.join(' ');
        }
        if (String(path).endsWith('/cmdline')) return row.args.join('\0') + '\0';
        if (row.unreadable) throw Object.assign(new Error(), { code: 'EACCES' });
        return Buffer.from(row.tagged ? `HAPPY_TASK_ID=${workspace}\0` : '');
    });
    return processes;
}

describe.skipIf(process.platform !== 'linux')('Codex task sleep process ownership', () => {
    it('parks with the packaged app-server helper in its own process group', async () => {
        fixture();
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toEqual({ idle: true, codeModeHost: helper, codeModeHostsChildless: true });
    });

    it('declines unmarked direct and deep Code Mode descendants before reporting a childless host', async () => {
        const rows = fixture();
        const child = helper + 1;
        const grandchild = helper + 2;
        rows.set(child, {
            parent: helper, group: child, start: 104, exe: '/usr/bin/bash', args: ['bash'], tagged: false,
        });
        rows.set(grandchild, {
            parent: child, group: grandchild, start: 105, exe: '/usr/bin/sleep', args: ['sleep'], tagged: false,
        });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({
            idle: false, reason: 'detached-task-process', pid: child,
        });
        rows.delete(child);
        rows.delete(grandchild);
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toEqual({
            idle: true, codeModeHost: helper, codeModeHostsChildless: true,
        });
    });

    it('requires every Code Mode host to be childless', async () => {
        const rows = fixture();
        const secondHost = helper + 1;
        const child = helper + 2;
        rows.set(secondHost, {
            parent: server, group: secondHost, start: 104,
            exe: bin + '/codex-code-mode-host', args: ['codex-code-mode-host'], tagged: true,
        });
        rows.set(child, {
            parent: secondHost, group: child, start: 105, exe: '/usr/bin/bash', args: ['bash'], tagged: false,
        });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({
            idle: false, reason: 'detached-task-process', pid: child,
        });
        rows.delete(child);
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({
            idle: true, codeModeHostsChildless: true,
        });
    });

    it('supports a directly launched app-server and the manifest resources layout', async () => {
        const rows = fixture();
        const appServer = rows.get(server)!;
        Object.assign(rows.get(transport)!, { exe: '/release/bin/codex', args: appServer.args });
        Object.assign(rows.get(helper)!, { parent: transport, exe: '/release/codex-resources/codex-code-mode-host' });
        rows.delete(server);
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({ idle: true, codeModeHost: helper, codeModeHostsChildless: true });
    });

    it('keeps the older transport and backend layout eligible without a helper', async () => {
        const rows = fixture();
        rows.delete(helper);
        rows.get(server)!.args = ['codex', 'app-server'];
        const probe = await taskRunnerProcessesIdle(transport, workspace, bridge);
        expect(probe).toMatchObject({ idle: true });
        expect(probe).not.toHaveProperty('codeModeHostsChildless');
    });

    it.each([true, false])('accepts only this app-server’s childless Happy bridge (tagged=%s)', async tagged => {
        const rows = fixture();
        const pid = helper + 1;
        rows.set(pid, {
            parent: server, group: pid, start: 105, exe: process.execPath,
            args: [process.execPath, '--no-warnings', '--no-deprecation', bridge, '--url', 'http://127.0.0.1:2000'], tagged,
        });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge, 'http://127.0.0.1:2000')).toMatchObject({ idle: true });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge, 'http://127.0.0.1:3000')).toMatchObject({ idle: false, pid });
        const extra = pid + 1;
        rows.set(extra, { parent: pid, group: extra, start: 110, exe: '/usr/bin/bash', args: ['bash'], tagged: false });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge, 'http://127.0.0.1:2000')).toMatchObject({ idle: false, reason: 'helper-active' });
        rows.delete(extra);
        rows.get(pid)!.args.splice(1, 0, '--require', '/unverified');
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge, 'http://127.0.0.1:2000')).toMatchObject({ idle: false, pid });
    });

    it('withholds a reused PID and never exposes a raw process title', async () => {
        const rows = fixture();
        rows.get(helper)!.exe = '/private/title';
        rows.get(helper)!.group = runner;
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({
            idle: false, process: { name: 'other', pid: helper },
        });
        const original = vi.mocked(readlink).getMockImplementation()!;
        vi.mocked(readlink).mockImplementation(async (...args) => {
            if (args[0] === `/proc/${helper}/exe`) rows.get(helper)!.start++;
            return original(...args);
        });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toEqual({ idle: false, reason: 'identity-changed' });
    });

    it.each(['claude', 'agy', 'codebuddy'])('checks the selected %s backend and protects extra processes', async agent => {
        const rows = fixture();
        rows.delete(server);
        rows.delete(helper);
        const url = 'http://127.0.0.1:2000';
        const backend = agent === 'claude' ? '/usr/bin/dash' : transport;
        const probe = () => taskBackendIdle(workspace, backend, agent === 'codebuddy' ? { entrypoint: bridge, url } : undefined);
        expect(await probe()).toEqual({ idle: true });
        rows.set(helper, { parent: transport, group: runner, start: 103, exe: process.execPath,
            args: [process.execPath, '--no-warnings', '--no-deprecation', bridge, '--url', url], tagged: true });
        expect((await probe()).idle).toBe(agent === 'codebuddy');
        rows.get(helper)!.args.push('unexpected');
        expect(await probe()).toMatchObject({ idle: false, reason: 'runner-group', process: { pid: helper, name: 'node' } });
        rows.delete(helper);
        rows.delete(transport);
        expect(await probe()).toMatchObject({ idle: false, reason: 'transport-missing' });
    });

    it.each([
        ['an orphaned tagged process', { parent: 1 }],
        ['a detached shell', { exe: '/usr/bin/bash' }],
        ['an executable with the same name outside the package', { exe: '/tmp/codex-code-mode-host' }],
        ['a helper with a missing task marker', { tagged: false }],
        ['a process older than its alleged parent', { start: 101 }],
        ['an unreadable process', { unreadable: true }],
        ['an unknown member in the runner group', { group: runner }],
    ] as const)('declines %s', async (_label, changes) => {
        const rows = fixture();
        Object.assign(rows.get(helper)!, changes);
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({ idle: false, pid: helper });
    });

    it('declines a reused app-server PID during the proof', async () => {
        const rows = fixture();
        const read = vi.mocked(readlink).getMockImplementation()!;
        vi.mocked(readlink).mockImplementation(async (...args) => {
            if (args[0] === `/proc/${helper}/exe`) rows.get(server)!.start++;
            return read(...args);
        });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({
            idle: false, reason: 'app-server-changed', pid: server,
        });
    });

    it('declines wake while the marked host is orphaned and permits wake after it exits', async () => {
        const rows = fixture();
        rows.delete(runner);
        rows.delete(server);
        rows.delete(transport);
        rows.get(helper)!.parent = 1;
        rows.set(transport, { parent: 1, group: transport, start: 99, exe: '/usr/bin/node', args: ['node'], tagged: false, unreadable: true });
        const task = { workspaceID: workspace, ownerStartTicks: 100 };
        expect(await taskBackendExited(runner, task)).toBe(false);
        rows.delete(helper);
        expect(await taskBackendExited(runner, task)).toBe(true);
        rows.set(helper, { parent: 1, group: helper, start: 110, exe: '/usr/bin/node', args: ['node'], tagged: false });
        expect(await taskBackendExited(runner, task)).toBe(true);
        rows.get(helper)!.unreadable = true;
        expect(await taskBackendExited(runner, task)).toBe(false);
    });

    it('retries transient EACCES on unrelated exiting or execing processes across idle and wake checks', async () => {
        const rows = fixture();
        const transient = helper + 10;
        rows.set(transient, { parent: 1, group: transient, start: 120, exe: '/usr/bin/git', args: ['git'], tagged: false });
        const baseRead = vi.mocked(readFile).getMockImplementation()!;
        let environReads = 0;
        vi.mocked(readFile).mockImplementation(async (...args) => {
            if (args[0] === `/proc/${transient}/environ` && ++environReads === 1) {
                throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            }
            return baseRead(...args);
        });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toEqual({ idle: true, codeModeHost: helper, codeModeHostsChildless: true });
        expect(environReads).toBe(2);

        // Process finishes exiting after a transient EACCES during exit_mm.
        environReads = 0;
        vi.mocked(readFile).mockImplementation(async (...args) => {
            if (args[0] === `/proc/${transient}/environ` && ++environReads === 1) {
                rows.delete(transient);
                throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            }
            return baseRead(...args);
        });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toEqual({ idle: true, codeModeHost: helper, codeModeHostsChildless: true });

        // Still declines if the transient EACCES resolves to a tagged process.
        rows.set(transient, { parent: 1, group: transient, start: 120, exe: '/usr/bin/bash', args: ['bash'], tagged: true });
        environReads = 0;
        vi.mocked(readFile).mockImplementation(async (...args) => {
            if (args[0] === `/proc/${transient}/environ` && ++environReads === 1) {
                throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            }
            return baseRead(...args);
        });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({
            idle: false, reason: 'detached-task-process', pid: transient,
        });

        // Still fails closed if the PID is reused by a newer process between retries.
        rows.set(transient, { parent: 1, group: transient, start: 120, exe: '/usr/bin/git', args: ['git'], tagged: false });
        environReads = 0;
        vi.mocked(readFile).mockImplementation(async (...args) => {
            if (args[0] === `/proc/${transient}/environ` && ++environReads === 1) {
                rows.get(transient)!.start = 121;
                throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            }
            return baseRead(...args);
        });
        expect(await taskRunnerProcessesIdle(transport, workspace, bridge)).toMatchObject({
            idle: false, reason: 'process-read', pid: transient,
        });

        // Wake fence also tolerates transient EACCES on an unrelated process.
        rows.delete(runner);
        rows.delete(server);
        rows.delete(transport);
        rows.delete(helper);
        rows.set(transient, { parent: 1, group: transient, start: 120, exe: '/usr/bin/git', args: ['git'], tagged: false });
        environReads = 0;
        vi.mocked(readFile).mockImplementation(async (...args) => {
            if (args[0] === `/proc/${transient}/environ` && ++environReads === 1) {
                throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            }
            return baseRead(...args);
        });
        expect(await taskBackendExited(runner, { workspaceID: workspace, ownerStartTicks: 100 })).toBe(true);
    });

    it('reports process-read vs busy states for non-Codex taskBackendIdle and retries transient EACCES', async () => {
        const rows = fixture();
        rows.delete(server);
        rows.delete(helper);
        const transient = helper + 10;
        rows.set(transient, { parent: 1, group: transient, start: 120, exe: '/usr/bin/git', args: ['git'], tagged: false });
        const baseRead = vi.mocked(readFile).getMockImplementation()!;
        let environReads = 0;
        vi.mocked(readFile).mockImplementation(async (...args) => {
            if (args[0] === `/proc/${transient}/environ` && ++environReads === 1) {
                throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            }
            return baseRead(...args);
        });
        expect(await taskBackendIdle(workspace, transport)).toEqual({ idle: true });
        expect(environReads).toBe(2);

        rows.get(transient)!.unreadable = true;
        vi.mocked(readFile).mockImplementation(baseRead);
        expect(await taskBackendIdle(workspace, transport)).toEqual({ idle: false, reason: 'process-read', pid: transient });

        rows.get(transient)!.unreadable = false;
        rows.get(transient)!.tagged = true;
        expect(await taskBackendIdle(workspace, transport)).toMatchObject({ idle: false, reason: 'detached-task-process', pid: transient, process: { pid: transient, name: 'other' } });
    });
});
