import { readFile, readdir, readlink, stat } from 'node:fs/promises';
import { basename } from 'node:path';

const readProcessStat = async (path: string) => {
    const row = await readFile(path + '/stat', 'utf8');
    return row.slice(row.lastIndexOf(')') + 2).split(' ');
};

/** Check for children outside the app-server's own terminal/task inventory. */
export async function taskRunnerProcessesIdle(transportPID: number, workspaceID: string, bridgeEntrypoint: string) {
    const runnerPID = process.pid;
    const uid = process.getuid?.();
    if (process.platform !== 'linux' || uid === undefined) return false;
    const taskEnvironment = Buffer.from(`\0HAPPY_TASK_ID=${workspaceID}\0`);
    const names = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
    const runnerStartedAt = Number((await readProcessStat('/proc/self'))[19]);
    if (names.length > 32_768 || !Number.isSafeInteger(runnerStartedAt)) return false;
    let transportSeen = false;
    for (const name of names) {
        const pid = Number(name);
        if (pid === runnerPID) continue;
        const path = `/proc/${name}`;
        try {
            if ((await stat(path)).uid !== uid) continue;
            const fields = await readProcessStat(path);
            const [state, parent, group] = fields;
            if (state === 'Z' || state === 'X') continue;
            if (pid === transportPID && Number(parent) === runnerPID && Number(group) === runnerPID) {
                transportSeen = true;
                continue;
            }
            if (Number(group) === runnerPID) {
                const args = (await readFile(path + '/cmdline', 'utf8')).split('\0');
                const exe = basename(await readlink(path + '/exe'));
                const native = Number(parent) === transportPID && exe === 'codex' && args.includes('app-server');
                const bridge = (exe === 'node' || exe === 'nodejs') && args.includes(bridgeEntrypoint);
                if (native || bridge) continue;
                return false;
            }
            // An older process in another group could not inherit this task.
            if (Number(fields[19]) < runnerStartedAt) continue;
            const env = await readFile(path + '/environ');
            if (Buffer.concat([Buffer.from([0]), env]).includes(taskEnvironment)) return false;
        } catch (error) {
            if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
        }
    }
    return transportSeen;
}
