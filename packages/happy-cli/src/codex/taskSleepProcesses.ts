import { readFile, readdir, readlink, stat } from 'node:fs/promises';
import { basename } from 'node:path';

const readProcessStat = async (path: string) => {
    const row = await readFile(path + '/stat', 'utf8');
    return row.slice(row.lastIndexOf(')') + 2).split(' ');
};

/** Check for children outside the app-server's own terminal/task inventory. */
export function taskRunnerProcessesIdle(transportPID: number, workspaceID: string, bridgeEntrypoint: string) {
    return taskProcessesIdle(workspaceID, pid => Promise.resolve(pid === transportPID), { transportPID, bridgeEntrypoint });
}

export function taskBackendIdle(workspaceID: string, backend: number | string, bridge?: { entrypoint: string; url: string }) {
    return taskProcessesIdle(workspaceID, (pid, path) => typeof backend === 'number'
        ? Promise.resolve(pid === backend)
        : readlink(path + '/exe').then(executable => executable === backend), undefined, bridge && typeof backend === 'number' ? { ...bridge, parent: backend } : undefined);
}

async function taskProcessesIdle(
    workspaceID: string, isBackend: (pid: number, path: string) => Promise<boolean>,
    codex?: { transportPID: number; bridgeEntrypoint: string },
    companion?: { entrypoint: string; url: string; parent: number },
) {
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
            if (!transportSeen && Number(parent) === runnerPID && Number(group) === runnerPID && await isBackend(pid, path)) {
                transportSeen = true;
                continue;
            }
            if (Number(group) === runnerPID) {
                if (!codex && (!companion || Number(parent) !== companion.parent)) return false;
                const args = (await readFile(path + '/cmdline', 'utf8')).split('\0');
                const exe = basename(await readlink(path + '/exe'));
                const node = exe === 'node' || exe === 'nodejs';
                if (codex && (Number(parent) === codex.transportPID && exe === 'codex' && args.includes('app-server')
                    || node && args.includes(codex.bridgeEntrypoint))) continue;
                if (companion && node && args.includes(companion.entrypoint) && args.includes(companion.url)) continue;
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

// A backend can outlive its Happy parent if the runner crashes. A stale
// process group is still an owner even when the leader's PID has disappeared.
export async function taskBackendExited(group: number) {
    if (process.platform !== 'linux') return false;
    const names = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
    for (const name of names) {
        try {
            const [state, , processGroup] = await readProcessStat('/proc/' + name);
            if (Number(processGroup) === group && state !== 'Z' && state !== 'X') return false;
        } catch (error) {
            if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
        }
    }
    return true;
}
