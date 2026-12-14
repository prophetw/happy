import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    Win32LaunchBindingsStore,
    deriveWin32BootID,
    formatWin32Cgroup,
    readHostProcess,
    setWin32ProcessProviderForTests,
    type Win32ProcessRecord,
    type Win32ProcessSnapshot,
} from 'happy-agent/automation';
import { sessionSleepPolicy, defaultIdleSleepMs } from './sessionSleepPolicy';
import { taskIdleSleepWorkspace } from './taskIdleSleep';
import { readOrdinarySleepProcess, readPreviousCodexTaskProcess } from './codexSleep';
import { recoverTaskOwner } from './automationHandoff';
import { taskBackendExited, taskBackendIdle, taskRunnerProcessesIdle, taskRunnerStartTicks } from '@/codex/taskSleepProcesses';
import type { Metadata } from '@/api/types';
import type { PersistedSession } from '@/persistence';

const OWNER_SID = 'S-1-5-21-111111111-222222222-333333333-1001';
const OTHER_SID = 'S-1-5-21-111111111-222222222-333333333-1002';
const BOOT_MS = 1765000000000;
const WORKSPACE_ID = 'c'.repeat(64);
const GENERATION = 'd'.repeat(32);

function snap(procs: Win32ProcessRecord[], bootTimeMs = BOOT_MS): Win32ProcessSnapshot {
    const bootID = deriveWin32BootID(bootTimeMs);
    const map = new Map<number, Win32ProcessRecord>();
    for (const p of procs) map.set(p.pid, { ...p, bootID });
    return { bootID, bootTimeMs, currentOwnerSid: OWNER_SID, processes: map };
}

describe('Windows native idle sleep, child checks, and cross-restart handoff', () => {
    const tempDirs: string[] = [];
    const makeTempDir = () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-win32-sleep-'));
        tempDirs.push(dir);
        return dir;
    };

    const origEnv = { ...process.env };
    afterEach(() => {
        setWin32ProcessProviderForTests(null);
        for (const k of ['HAPPY_TASK_ID', 'HAPPY_TASK_IDLE_SLEEP', 'HAPPY_TASK_RESTRICTION', 'HAPPY_SESSION_SLEEP_CUSTOM_LAUNCH', 'HAPPY_TASK_IDLE_SLEEP_MS']) {
            if (origEnv[k] === undefined) delete process.env[k];
            else process.env[k] = origEnv[k];
        }
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    it('enables default 30-minute idle sleep policy on Windows for background & managed sessions', () => {
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => snap([]),
            querySnapshotAsync: async () => snap([]),
        });
        const meta = { startedBy: 'daemon', path: 'C:\\Work\\proj', machineId: 'm1', hostPid: process.pid } as Metadata;
        const origInTTY = process.stdin.isTTY;
        const origOutTTY = process.stdout.isTTY;
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
        try {
            const policy = sessionSleepPolicy(meta, { managed: true, nativeSupported: true });
            expect(policy.applicable).toBe(true);
            expect(policy.reason).toBe('managed-task');
            expect(policy.idleMs).toBe(defaultIdleSleepMs);

            process.env.HAPPY_TASK_ID = WORKSPACE_ID;
            process.env.HAPPY_TASK_IDLE_SLEEP = '1';
            delete process.env.HAPPY_TASK_RESTRICTION;
            expect(taskIdleSleepWorkspace('daemon')).toBe(WORKSPACE_ID);

            process.env.HAPPY_TASK_RESTRICTION = 'inspect';
            expect(taskIdleSleepWorkspace('daemon')).toBeUndefined();
        } finally {
            Object.defineProperty(process.stdin, 'isTTY', { value: origInTTY, configurable: true });
            Object.defineProperty(process.stdout, 'isTTY', { value: origOutTTY, configurable: true });
        }
    });

    it('taskRunnerProcessesIdle allows codex app-server, bridge, childless conhost & childless code-mode-host, and blocks active children', async () => {
        const bootID = deriveWin32BootID(BOOT_MS);
        const runnerPid = process.pid;
        const transportPid = runnerPid + 100;
        const bridgePid = runnerPid + 101;
        const conhostPid = runnerPid + 102;
        const codeModePid = runnerPid + 103;
        const activeShellPid = runnerPid + 104;
        const bridgeEntrypoint = 'C:\\Happy\\worker-win\\packages\\happy-cli\\dist\\codex\\happyMcpStdioBridge.mjs';
        const bridgeUrl = 'http://127.0.0.1:49123/mcp';

        const baseProcs: Win32ProcessRecord[] = [
            {
                pid: runnerPid, parentPid: 1, creationTicks: '179723520001000', bootID,
                ownerSid: OWNER_SID, logonSessionId: 1,
                executablePath: 'C:\\Happy\\runtime-win\\node.exe',
                commandLine: '"C:\\Happy\\runtime-win\\node.exe" happy.mjs codex',
            },
            {
                pid: transportPid, parentPid: runnerPid, creationTicks: '179723520001050', bootID,
                ownerSid: OWNER_SID, logonSessionId: 1,
                executablePath: 'C:\\Happy\\runtime-win\\codex\\bin\\codex.exe',
                commandLine: '"C:\\Happy\\runtime-win\\codex\\bin\\codex.exe" app-server --listen stdio://',
            },
            {
                pid: bridgePid, parentPid: transportPid, creationTicks: '179723520001060', bootID,
                ownerSid: OWNER_SID, logonSessionId: 1,
                executablePath: 'C:\\Happy\\runtime-win\\node.exe',
                commandLine: `"C:\\Happy\\runtime-win\\node.exe" "${bridgeEntrypoint}" --url ${bridgeUrl}`,
            },
            {
                pid: conhostPid, parentPid: transportPid, creationTicks: '179723520001065', bootID,
                ownerSid: OWNER_SID, logonSessionId: 1,
                executablePath: 'C:\\Windows\\System32\\conhost.exe',
                commandLine: '\\??\\C:\\Windows\\system32\\conhost.exe 0x4',
            },
            {
                pid: codeModePid, parentPid: transportPid, creationTicks: '179723520001070', bootID,
                ownerSid: OWNER_SID, logonSessionId: 1,
                executablePath: 'C:\\Happy\\runtime-win\\codex\\bin\\codex-code-mode-host.exe',
                commandLine: '"C:\\Happy\\runtime-win\\codex\\bin\\codex-code-mode-host.exe"',
            },
        ];

        // Truly idle with childless conhost + childless code-mode-host
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => snap(baseProcs),
            querySnapshotAsync: async () => snap(baseProcs),
        });
        const idleRes = await taskRunnerProcessesIdle(transportPid, WORKSPACE_ID, bridgeEntrypoint, bridgeUrl);
        expect(idleRes).toEqual({ idle: true, codeModeHost: codeModePid, codeModeHostsChildless: true });

        // Active child command spawned under codex => MUST block sleep
        const busyProcs = [...baseProcs, {
            pid: activeShellPid, parentPid: transportPid, creationTicks: '179723520001200', bootID,
            ownerSid: OWNER_SID, logonSessionId: 1,
            executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
            commandLine: 'powershell.exe -Command "Start-Sleep 60"',
        }];
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => snap(busyProcs),
            querySnapshotAsync: async () => snap(busyProcs),
        });
        const busyRes = await taskRunnerProcessesIdle(transportPid, WORKSPACE_ID, bridgeEntrypoint, bridgeUrl);
        expect(busyRes.idle).toBe(false);

        // Active child spawned under code-mode-host => MUST block sleep
        const codeModeBusy = [...baseProcs, {
            pid: activeShellPid, parentPid: codeModePid, creationTicks: '179723520001210', bootID,
            ownerSid: OWNER_SID, logonSessionId: 1,
            executablePath: 'C:\\Windows\\System32\\cmd.exe',
            commandLine: 'cmd.exe /c echo busy',
        }];
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => snap(codeModeBusy),
            querySnapshotAsync: async () => snap(codeModeBusy),
        });
        const cmBusyRes = await taskRunnerProcessesIdle(transportPid, WORKSPACE_ID, bridgeEntrypoint, bridgeUrl);
        expect(cmBusyRes.idle).toBe(false);

        // taskBackendIdle for Claude/AGY backend
        const backendProcs: Win32ProcessRecord[] = [
            baseProcs[0],
            {
                pid: transportPid, parentPid: runnerPid, creationTicks: '179723520001050', bootID,
                ownerSid: OWNER_SID, logonSessionId: 1,
                executablePath: 'C:\\Users\\Admin\\AppData\\Roaming\\npm\\claude.exe',
                commandLine: 'claude.exe --output-format stream-json',
            },
            baseProcs[3],
        ];
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => snap(backendProcs),
            querySnapshotAsync: async () => snap(backendProcs),
        });
        expect(await taskBackendIdle(WORKSPACE_ID, transportPid)).toEqual({ idle: true });
        expect(await taskRunnerStartTicks(transportPid)).toBe(179723520001050);
    });

    it('recoverTaskOwner safely adopts live Windows task runner across daemon restart and blocks reused PID kill', () => {
        const dir = makeTempDir();
        const cwd = makeTempDir();
        const bindings = new Win32LaunchBindingsStore(join(dir, 'win32-launch-bindings'));
        const bootID = deriveWin32BootID(BOOT_MS);
        const exe = 'C:\\Happy\\runtime-win\\node.exe';
        let liveProc: Win32ProcessRecord = {
            pid: 6060,
            parentPid: 999,
            creationTicks: '179723520002000',
            bootID,
            ownerSid: OWNER_SID,
            logonSessionId: 1,
            executablePath: exe,
            commandLine: `"${exe}" happy.mjs codex`,
        };
        const killed: number[] = [];

        setWin32ProcessProviderForTests({
            querySnapshotSync: () => snap([liveProc]),
            querySnapshotAsync: async () => snap([liveProc]),
            killTreeSync: (pid) => { killed.push(pid); return true; },
        });

        const identity = readHostProcess(6060, cwd)!;
        expect(identity).not.toBeNull();
        bindings.record({
            version: 1,
            pid: 6060,
            startTicks: identity.startTicks,
            bootID,
            ownerSid: OWNER_SID,
            executablePath: exe,
            cgroup: formatWin32Cgroup(OWNER_SID, 1, exe),
            cwd,
            machineId: 'machine-win-1',
            workerID: 'win-worker-1',
            workspaceID: WORKSPACE_ID,
            flavor: 'codex',
            taskSleep: true,
            recordedAt: Date.now(),
        });

        const savedAt = Date.now() - 1000;
        const session: PersistedSession = {
            encryptionKey: Buffer.alloc(32, 7).toString('base64'),
            encryptionVariant: 'dataKey',
            seq: 5,
            metadataVersion: 2,
            agentStateVersion: 1,
            savedAt,
            metadata: {
                machineId: 'machine-win-1',
                hostPid: 6060,
                startedBy: 'daemon',
                startedFromDaemon: true,
                path: cwd,
                flavor: 'codex',
                happyTask: { taskId: WORKSPACE_ID, displayTitle: 'test', origin: { path: cwd } },
            } as unknown as Metadata,
            taskOwner: { workerID: 'win-worker-1', workspaceID: WORKSPACE_ID, identity },
        };

        const latestProcess = {
            savedAt,
            metadata: { machineId: 'machine-win-1', hostPid: 6060, startedBy: 'daemon' as const, startedFromDaemon: true as const },
        };

        const handoff = recoverTaskOwner({
            sessionID: 'sess-handoff-1',
            session,
            machineID: 'machine-win-1',
            workerID: 'win-worker-1',
            workspace: { id: WORKSPACE_ID, cwd },
            latest: () => latestProcess,
            confirmLegacy: () => false,
            win32Bindings: bindings,
        });
        expect(handoff).toBeDefined();
        expect(handoff!.valid()).toBe(true);

        // Unauthorized workerID must be rejected
        expect(recoverTaskOwner({
            sessionID: 'sess-handoff-1',
            session,
            machineID: 'machine-win-1',
            workerID: 'other-worker',
            workspace: { id: WORKSPACE_ID, cwd },
            latest: () => latestProcess,
            confirmLegacy: () => false,
            win32Bindings: bindings,
        })).toBeUndefined();

        // readPreviousCodexTaskProcess verifies the same daemon-private binding
        const prev = readPreviousCodexTaskProcess(6060, cwd, 'codex', bindings);
        expect(prev?.workspaceID).toBe(WORKSPACE_ID);
        expect(prev?.identity).toEqual(identity);

        // PID reuse invalidates handoff and refuses to kill the new unrelated process!
        liveProc = { ...liveProc, creationTicks: '179723520099999', executablePath: 'C:\\Windows\\notepad.exe' };
        expect(handoff!.valid()).toBe(false);
        expect(handoff!.stop()).toBe(false);
        expect(killed).toEqual([]);
        expect(readPreviousCodexTaskProcess(6060, cwd, 'codex', bindings)).toBeUndefined();

        // Restoring original process allows verified tree stop
        liveProc = { ...liveProc, creationTicks: '179723520002000', executablePath: exe };
        expect(handoff!.valid()).toBe(true);
        expect(handoff!.stop()).toBe(true);
        expect(killed).toEqual([6060]);
    });

    it('readOrdinarySleepProcess and taskBackendExited enforce generation binding and cross-user isolation', async () => {
        const dir = makeTempDir();
        const cwd = makeTempDir();
        const bindings = new Win32LaunchBindingsStore(join(dir, 'win32-launch-bindings'));
        const bootID = deriveWin32BootID(BOOT_MS);
        const exe = 'C:\\Happy\\runtime-win\\node.exe';
        const ticks = 179723520003000;
        const proc: Win32ProcessRecord = {
            pid: 7070,
            parentPid: 999,
            creationTicks: String(ticks),
            bootID,
            ownerSid: OWNER_SID,
            logonSessionId: 1,
            executablePath: exe,
            commandLine: `"${exe}" happy.mjs codex`,
        };
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => snap([proc]),
            querySnapshotAsync: async () => snap([proc]),
        });
        bindings.record({
            version: 1,
            pid: 7070,
            startTicks: String(ticks),
            bootID,
            ownerSid: OWNER_SID,
            executablePath: exe,
            cgroup: formatWin32Cgroup(OWNER_SID, 1, exe),
            cwd,
            machineId: 'machine-win-1',
            sleepGeneration: GENERATION,
            flavor: 'codex',
            recordedAt: Date.now(),
        });

        expect(readOrdinarySleepProcess(7070, cwd, GENERATION, bindings)?.startTicks).toBe(String(ticks));
        expect(readOrdinarySleepProcess(7070, cwd, 'e'.repeat(32), bindings)).toBeUndefined();
        expect(await taskBackendExited(7070, { generation: GENERATION, ownerStartTicks: ticks })).toBe(false);

        // Foreign owner SID process on same PID cannot spoof ordinary sleep
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => snap([{ ...proc, ownerSid: OTHER_SID }]),
            querySnapshotAsync: async () => snap([{ ...proc, ownerSid: OTHER_SID }]),
        });
        expect(readOrdinarySleepProcess(7070, cwd, GENERATION, bindings)).toBeUndefined();

        // Once process exits, taskBackendExited returns true
        setWin32ProcessProviderForTests({
            querySnapshotSync: () => snap([]),
            querySnapshotAsync: async () => snap([]),
        });
        expect(await taskBackendExited(7070, { generation: GENERATION, ownerStartTicks: ticks })).toBe(true);
    });
});
