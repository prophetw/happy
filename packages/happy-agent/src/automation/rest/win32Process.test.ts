import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    SessionProcessProofs,
    Win32LaunchBindingsStore,
    deriveWin32BootID,
    formatWin32Cgroup,
    isWin32ProcessTreeExitedFromSnapshot,
    parseWin32SnapshotJson,
    readHostProcess,
    setWin32ProcessProviderForTests,
    win32OwnerUidFromSid,
    type Win32ProcessRecord,
    type Win32ProcessSnapshot,
} from './index';
import { scanWorkspaceProcesses } from './workspaceProcessScan';

const OWNER_SID = 'S-1-5-21-100000000-200000000-300000000-1001';
const OTHER_SID = 'S-1-5-21-100000000-200000000-300000000-1002';
const BOOT_MS_1 = 1765000000000;
const BOOT_MS_2 = 1765000360000;

function makeSnap(procs: Win32ProcessRecord[], bootTimeMs = BOOT_MS_1, currentOwnerSid = OWNER_SID): Win32ProcessSnapshot {
    const bootID = deriveWin32BootID(bootTimeMs);
    const map = new Map<number, Win32ProcessRecord>();
    for (const p of procs) map.set(p.pid, { ...p, bootID });
    return { bootID, bootTimeMs, currentOwnerSid, processes: map };
}

describe('win32Process native Windows identity & tree safety', () => {
    const tempDirs: string[] = [];
    const makeTempDir = () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-win32-proc-'));
        tempDirs.push(dir);
        return dir;
    };

    afterEach(() => {
        setWin32ProcessProviderForTests(null);
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    it('derives stable bootID UUID per boot and changes across host reboot', () => {
        const b1a = deriveWin32BootID(BOOT_MS_1);
        const b1b = deriveWin32BootID(BOOT_MS_1);
        const b2 = deriveWin32BootID(BOOT_MS_2);
        expect(b1a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(b1a).toBe(b1b);
        expect(b1a).not.toBe(b2);
    });

    it('reads live Windows process identity and fails closed on foreign ownerSid or TOCTOU PID reuse', () => {
        const cwd = makeTempDir();
        const bootID = deriveWin32BootID(BOOT_MS_1);
        const proc: Win32ProcessRecord = {
            pid: 4242,
            parentPid: 1000,
            creationTicks: '179723520000100',
            bootID,
            ownerSid: OWNER_SID,
            logonSessionId: 2,
            executablePath: 'C:\\Happy\\runtime-win\\node.exe',
            commandLine: '"C:\\Happy\\runtime-win\\node.exe" happy.mjs codex',
        };
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => makeSnap([proc]),
            querySnapshotAsync: async () => makeSnap([proc]),
        });

        const identity = readHostProcess(4242, cwd);
        expect(identity).not.toBeNull();
        expect(identity!.pid).toBe(4242);
        expect(identity!.uid).toBe(win32OwnerUidFromSid(OWNER_SID));
        expect(identity!.bootID).toBe(bootID);
        expect(identity!.startTicks).toBe('179723520000100');
        expect(identity!.cgroup).toBe(formatWin32Cgroup(OWNER_SID, 2, proc.executablePath));

        // Foreign owner SID must fail closed
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => makeSnap([{ ...proc, ownerSid: OTHER_SID }]),
            querySnapshotAsync: async () => makeSnap([{ ...proc, ownerSid: OTHER_SID }]),
        });
        expect(readHostProcess(4242, cwd)).toBeNull();

        // Mid-read PID reuse (different creationTicks on second read) must fail closed
        let reads = 0;
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => {
                reads += 1;
                return makeSnap([{ ...proc, creationTicks: reads === 1 ? '179723520000100' : '179723520099999' }]);
            },
            querySnapshotAsync: async () => makeSnap([proc]),
        });
        expect(readHostProcess(4242, cwd)).toBeNull();
    });

    it('SessionProcessProofs verifies Windows identity across restarts and rejects PID reuse or reboot', () => {
        const root = makeTempDir();
        const cwd = makeTempDir();
        const bootID = deriveWin32BootID(BOOT_MS_1);
        let currentProc: Win32ProcessRecord = {
            pid: 5150,
            parentPid: 900,
            creationTicks: '179723520000500',
            bootID,
            ownerSid: OWNER_SID,
            logonSessionId: 1,
            executablePath: 'C:\\Happy\\runtime-win\\node.exe',
            commandLine: 'node.exe happy.mjs codex',
        };
        let currentBoot = BOOT_MS_1;

        setWin32ProcessProviderForTests({
            querySnapshotSync: () => makeSnap([currentProc], currentBoot),
            querySnapshotAsync: async () => makeSnap([currentProc], currentBoot),
        });

        const proofs = new SessionProcessProofs(join(root, 'proofs'), 'machine-win-1');
        const session = { id: 'sess-win-1', metadata: { machineId: 'machine-win-1', hostPid: 5150, path: cwd } };
        expect(proofs.recordRunning(session, 'running')).toBe(true);
        expect(proofs.verify(session, true)).toBe(true);

        // Simulated Worker/daemon restart (new store instance, same boot, same live process)
        const restartedProofs = new SessionProcessProofs(join(root, 'proofs'), 'machine-win-1');
        expect(restartedProofs.verify(session, true)).toBe(true);

        // PID reuse (new creationTicks) must be rejected
        currentProc = { ...currentProc, creationTicks: '179723520009999' };
        expect(restartedProofs.verify(session, true)).toBe(false);

        // Restore ticks, simulate executable replacement => cgroup changes => rejected
        currentProc = { ...currentProc, creationTicks: '179723520000500', executablePath: 'C:\\Windows\\notepad.exe' };
        expect(restartedProofs.verify(session, true)).toBe(false);

        // Restore exe, simulate host reboot => bootID changes => rejected
        currentProc = { ...currentProc, executablePath: 'C:\\Happy\\runtime-win\\node.exe' };
        currentBoot = BOOT_MS_2;
        expect(restartedProofs.verify(session, true)).toBe(false);
    });

    it('detects live descendants/orphans while allowing cleanly exited or reused owner PIDs', () => {
        const bootID = deriveWin32BootID(BOOT_MS_1);
        const ownerTicks = 179723520001000;
        const workspaceID = 'a'.repeat(64);

        // 1. Owner still alive => NOT exited
        const snapLive = makeSnap([{
            pid: 3001, parentPid: 100, creationTicks: String(ownerTicks), bootID,
            ownerSid: OWNER_SID, logonSessionId: 1, executablePath: 'C:\\node.exe', commandLine: 'node happy.mjs',
        }]);
        expect(isWin32ProcessTreeExitedFromSnapshot(snapLive, [3001], { ownerPid: 3001, ownerStartTicks: ownerTicks })).toBe(false);

        // 2. Owner exited, BUT orphaned codex.exe child still alive (parentPid=3001) => NOT exited
        const snapOrphan = makeSnap([{
            pid: 3002, parentPid: 3001, creationTicks: String(ownerTicks + 50), bootID,
            ownerSid: OWNER_SID, logonSessionId: 1, executablePath: 'C:\\codex.exe', commandLine: 'codex app-server',
        }]);
        expect(isWin32ProcessTreeExitedFromSnapshot(snapOrphan, [3001], { ownerPid: 3001, ownerStartTicks: ownerTicks })).toBe(false);

        // 3. Owner exited, PID 3001 reused by notepad.exe + notepad's own child => EXITED (no false hang!)
        const snapReused = makeSnap([
            {
                pid: 3001, parentPid: 500, creationTicks: String(ownerTicks + 5000), bootID,
                ownerSid: OWNER_SID, logonSessionId: 1, executablePath: 'C:\\Windows\\notepad.exe', commandLine: 'notepad.exe',
            },
            {
                pid: 3099, parentPid: 3001, creationTicks: String(ownerTicks + 5010), bootID,
                ownerSid: OWNER_SID, logonSessionId: 1, executablePath: 'C:\\Windows\\helper.exe', commandLine: 'helper.exe',
            },
        ]);
        expect(isWin32ProcessTreeExitedFromSnapshot(snapReused, [3001], { ownerPid: 3001, ownerStartTicks: ownerTicks })).toBe(true);

        // 4. Detached process referencing workspaceID => NOT exited
        const snapMarker = makeSnap([{
            pid: 9999, parentPid: 1, creationTicks: String(ownerTicks + 100), bootID,
            ownerSid: OWNER_SID, logonSessionId: 1, executablePath: 'C:\\tool.exe', commandLine: `tool.exe --ws ${workspaceID}`,
        }]);
        expect(isWin32ProcessTreeExitedFromSnapshot(snapMarker, [3001], {
            ownerPid: 3001, ownerStartTicks: ownerTicks, scopeMarkers: [workspaceID],
        })).toBe(false);

        // 5. All gone => EXITED
        expect(isWin32ProcessTreeExitedFromSnapshot(makeSnap([]), [3001], {
            ownerPid: 3001, ownerStartTicks: ownerTicks, scopeMarkers: [workspaceID],
        })).toBe(true);
    });

    it('Win32LaunchBindingsStore keys bindings by (pid, startTicks) so PID reuse cannot match', () => {
        const dir = makeTempDir();
        const store = new Win32LaunchBindingsStore(join(dir, 'bindings'));
        const bootID = deriveWin32BootID(BOOT_MS_1);
        const exe = 'C:\\Happy\\runtime-win\\node.exe';
        expect(store.record({
            version: 1,
            pid: 7001,
            startTicks: '179723520001234',
            bootID,
            ownerSid: OWNER_SID,
            executablePath: exe,
            cgroup: formatWin32Cgroup(OWNER_SID, 1, exe),
            cwd: dir,
            machineId: 'machine-1',
            workerID: 'win-worker-1',
            workspaceID: 'b'.repeat(64),
            flavor: 'codex',
            taskSleep: true,
            recordedAt: Date.now(),
        })).toBe(true);
        expect(store.read(7001, '179723520001234')?.workspaceID).toBe('b'.repeat(64));
        expect(store.read(7001, '179723520099999')).toBeNull();
    });

    it('scanWorkspaceProcesses detects active Windows workspace processes and fails closed on read error', async () => {
        const bootID = deriveWin32BootID(BOOT_MS_1);
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => null,
            querySnapshotAsync: async () => null,
        });
        const failed = await scanWorkspaceProcesses('C:\\Work\\proj', { pids: [], groups: [], sessions: ['s1'] });
        expect(failed.confirmed).toBe(false);
        expect(failed.blockers).toContain('process_visibility_unconfirmed');

        const activeSnap = makeSnap([{
            pid: 888, parentPid: 1, creationTicks: '179723520001000', bootID,
            ownerSid: OWNER_SID, logonSessionId: 1, executablePath: 'C:\\Windows\\cmd.exe',
            commandLine: 'cmd.exe /c cd c:\\work\\proj && npm test',
        }]);
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => activeSnap,
            querySnapshotAsync: async () => activeSnap,
        });
        const busy = await scanWorkspaceProcesses('C:\\Work\\proj', { pids: [], groups: [], sessions: ['s1'] });
        expect(busy.confirmed).toBe(true);
        expect(busy.blockers).toContain('process_entrypoint_reference');
    });

    it('parseWin32SnapshotJson strips only the self-probe PowerShell helper and its childless conhost', () => {
        const callerPid = 33500;
        const payload = JSON.stringify({
            sid: OWNER_SID,
            bootMs: BOOT_MS_1,
            probePid: 33104,
            procs: [
                {
                    pid: callerPid, ppid: 33768, ct: '179722763217888', sid: OWNER_SID, sess: 1,
                    exe: 'C:\\Happy\\runtime-win\\node.exe', cmd: 'node.exe index.mjs codex',
                },
                {
                    pid: 33104, ppid: callerPid, ct: '179722763500000', sid: OWNER_SID, sess: 1,
                    exe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', cmd: 'powershell.exe -EncodedCommand ...',
                },
                {
                    pid: 33105, ppid: 33104, ct: '179722763500010', sid: OWNER_SID, sess: 1,
                    exe: 'C:\\Windows\\System32\\conhost.exe', cmd: 'conhost.exe 0x4',
                },
                {
                    pid: 33200, ppid: callerPid, ct: '179722763400000', sid: OWNER_SID, sess: 1,
                    exe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', cmd: 'powershell.exe -Command Start-Sleep 60',
                },
                {
                    pid: 32420, ppid: callerPid, ct: '179722763220000', sid: OWNER_SID, sess: 1,
                    exe: 'C:\\Happy\\runtime-win\\codex\\bin\\codex.exe', cmd: 'codex app-server --listen stdio://',
                },
            ],
        });
        const snap = parseWin32SnapshotJson(payload, callerPid);
        expect(snap).not.toBeNull();
        expect(snap!.processes.has(33104)).toBe(false);
        expect(snap!.processes.has(33105)).toBe(false);
        // Unrelated user powershell.exe under callerPid and codex.exe must NEVER be stripped
        expect(snap!.processes.has(33200)).toBe(true);
        expect(snap!.processes.has(32420)).toBe(true);
    });
});
