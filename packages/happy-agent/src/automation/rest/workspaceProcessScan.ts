import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { collectWin32Descendants, isWin32HostOrTest, normalizeHostPath, queryWin32ProcessSnapshotAsync } from './win32Process';

export type Activity = { confirmed: boolean; blockers: string[]; fingerprint: string };
export type ProcessScope = { pids: number[]; groups: number[]; sessions: string[] };
export const processProbeLimit = 64 * 1024;

const inside = (path: string, root: string) => path === root || path.startsWith(root + '/');
const decodeMountPath = (path: string) => path.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
const vanished = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');

/** Shared by local CLI inspection and the socket-activated Linux probe (plus native Windows Win32_Process scan). */
export async function scanWorkspaceProcesses(cwd: string, scope: ProcessScope, extra: string[] = []): Promise<Activity> {
    if (isWin32HostOrTest()) {
        const snapshot = await queryWin32ProcessSnapshotAsync({
            targetPids: [...scope.pids, ...scope.groups],
            includeAllProcesses: true,
        });
        if (!snapshot) {
            return { confirmed: false, blockers: ['process_visibility_unconfirmed'], fingerprint: '' };
        }
        const blockers = new Set<string>();
        const identities: string[] = [];
        const pids = new Set(scope.pids);
        const groups = new Set(scope.groups);
        const sessions = new Set(scope.sessions.filter(Boolean));
        const normalizedPaths = [cwd, ...extra].filter(Boolean).map(p => normalizeHostPath(p, 'win32'));
        const slashPaths = [cwd, ...extra].filter(Boolean).map(p => p.replace(/\\/g, '/').toLowerCase());
        const targetTreePids = new Set<number>([...pids, ...groups]);
        for (const rootPid of [...targetTreePids]) {
            if (!snapshot.processes.has(rootPid)) continue;
            for (const desc of collectWin32Descendants(snapshot, rootPid)) {
                targetTreePids.add(desc.pid);
            }
        }
        for (const proc of snapshot.processes.values()) {
            if (targetTreePids.has(proc.pid) || targetTreePids.has(proc.parentPid)) {
                blockers.add('live_session_or_process');
            }
            const cmdLower = proc.commandLine.toLowerCase();
            const exeLower = proc.executablePath ? normalizeHostPath(proc.executablePath, 'win32') : '';
            if (normalizedPaths.some(p => exeLower === p || exeLower.startsWith(p + '\\'))
                || normalizedPaths.some(p => cmdLower.includes(p))
                || slashPaths.some(p => cmdLower.includes(p))) {
                blockers.add('process_entrypoint_reference');
            }
            for (const sess of sessions) {
                if (cmdLower.includes(sess.toLowerCase())) {
                    blockers.add('live_session_or_process');
                    break;
                }
            }
            identities.push(`${proc.pid}:${proc.creationTicks}:${exeLower}`);
        }
        return {
            confirmed: true,
            blockers: [...blockers].sort(),
            fingerprint: createHash('sha256').update(JSON.stringify(identities.sort())).digest('hex'),
        };
    }
    const names = readdirSync('/proc').filter(name => /^\d+$/.test(name));
    if (names.length > 32768) throw new Error('process scan limit');
    const blockers = new Set<string>(), mounts = new Set<string>(), identities: string[] = [];
    const pids = new Set(scope.pids), groups = new Set(scope.groups), sessions = new Set(scope.sessions);
    const paths=[cwd,...extra];
    const targets=(path:string)=>paths.some(root=>inside(path,root));
    const pathArguments=paths.map(path=>Buffer.from(path));
    let inspected = 0;
    for (const name of names) {
        if (++inspected % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        try {
            const path = `/proc/${name}`;
            const first = readFileSync(path + '/stat', 'utf8');
            const fields = first.slice(first.lastIndexOf(')') + 2).split(/\s+/);
            if (['Z', 'X'].includes(fields[0])) continue;
            const workingDirectory = readlinkSync(path + '/cwd');
            if (targets(workingDirectory) || pids.has(Number(name)) || groups.has(Number(fields[2]))) blockers.add('live_session_or_process');
            const argv = readFileSync(path + '/cmdline');
            if (pathArguments.some(path=>argv.includes(path))) blockers.add('process_entrypoint_reference');
            if (argv.toString('utf8').split('\0').some(arg => sessions.has(arg))) blockers.add('live_session_or_process');
            for (const fd of readdirSync(path + '/fd')) {
                try {
                    if (targets(readlinkSync(path + '/fd/' + fd).replace(/ \(deleted\)$/, ''))) blockers.add('open_file_reference');
                } catch (error) { if (!vanished(error)) throw error; }
            }
            const namespace = readlinkSync(path + '/ns/mnt');
            if (!mounts.has(namespace)) {
                for (const line of readFileSync(path + '/mountinfo', 'utf8').split('\n').filter(Boolean)) {
                    const fields = line.split(' ');
                    const source = decodeMountPath(fields[3]), target = decodeMountPath(fields[4]);
                    if (targets(target) || source !== '/' && (targets(source) || paths.some(root=>inside(root,source)))) blockers.add('mount_reference');
                }
                mounts.add(namespace);
            }
            const last = readFileSync(path + '/stat', 'utf8');
            if (last.slice(last.lastIndexOf(')') + 2).split(/\s+/)[19] !== fields[19]) throw new Error('process identity changed');
            identities.push(`${name}:${fields[19]}:${workingDirectory}:${namespace}`);
        } catch (error) {
            if (!vanished(error)) blockers.add('process_visibility_unconfirmed');
        }
    }
    return { confirmed: !blockers.has('process_visibility_unconfirmed'), blockers: [...blockers].sort(),
        fingerprint: createHash('sha256').update(JSON.stringify(identities.sort())).digest('hex') };
}
