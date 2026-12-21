import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { expect, it } from 'vitest';

// Run the real release path inside a dedicated process group. Vitest and
// unrelated test workers must never be candidates for cleanup.
it.skipIf(process.platform !== 'linux')('protects foreign children and detects orphaned work in the runner group', async () => {
    const runner = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        import { spawn, execFileSync } from 'node:child_process';
        import { readFileSync } from 'node:fs';
        import { taskBackendIdle, snapshotOwnedDescendants, releaseOwnProcessTree } from './src/codex/taskSleepProcesses.ts';
        const scope = { generation: 'own' };
        const env = generation => ({ HAPPY_SESSION_SLEEP_GENERATION: generation });
        const child = (generation, detached) => spawn('/bin/sleep', ['6'], { env: env(generation), detached, stdio: 'ignore' });
        const foreign = child('foreign', true), independent = child('', true);
        const alive = pid => {
            try { return !readFileSync('/proc/' + pid + '/stat', 'utf8').includes(') Z '); } catch { return false; }
        };
        const probe = () => taskBackendIdle(scope, null);
        const work = child('own', true);
        try {
            const blocked = await probe();
            work.kill();
            while (alive(work.pid)) await new Promise(r => setTimeout(r, 10));
            const orphan = Number(execFileSync('/bin/sh', ['-c', '/bin/sleep 6 </dev/null >/dev/null 2>&1 & echo $!'],
                { env: env('own'), encoding: 'utf8' }));
            const group = await probe();
            if (alive(orphan)) process.kill(orphan, 'SIGTERM');
            while (alive(orphan)) await new Promise(r => setTimeout(r, 10));
            const idle = await probe();
            const helper = child('own', false);
            const before = await snapshotOwnedDescendants();
            const late = child('own', true);
            try {
                await releaseOwnProcessTree(before, process.pid, 200, scope);
                console.log(JSON.stringify({ blocked: blocked.pid === work.pid, orphan: group.pid === orphan,
                    idle: idle.idle, helper: alive(helper.pid), foreign: alive(foreign.pid),
                    independent: alive(independent.pid), late: alive(late.pid) }));
            } finally { helper.kill(); late.kill(); }
        } finally { work.kill(); foreign.kill(); independent.kill(); }
    `], { detached: true, timeout: 9000 });
    let stdout = '', stderr = '';
    runner.stdout.on('data', chunk => { stdout += chunk; });
    runner.stderr.on('data', chunk => { stderr += chunk; });
    const [status] = await once(runner, 'close');
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ blocked: true, orphan: true, idle: true, helper: false,
        foreign: true, independent: true, late: true });
});
