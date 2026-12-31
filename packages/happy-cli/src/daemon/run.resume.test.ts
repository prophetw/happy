import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBase64, encrypt } from '@/api/encryption';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTOMATION_CREATE_ENV } from './automationCreate';
import { readLinuxProcess, withManagedWorkspaceLaunch } from 'happy-agent/automation';

const mocks = vi.hoisted(() => ({
  handlers: null as any,
  webhook: null as any,
  sleep: null as any,
  startupFailed: null as any,
  children: null as any,
  controlServer: undefined as { port: number; stop: () => Promise<void> } | undefined,
  useRealControl: false,
  createTimeout: undefined as number | undefined,
  happyHomeDir: '',
  tmuxAvailable: false,
  tmuxSpawn: vi.fn(),
  persisted: {} as Record<string, any>,
  get: vi.fn(),
  spawn: vi.fn(),
  access: vi.fn(),
  stat: vi.fn(),
  persistSession: vi.fn(),
  persistCodexSleepSession: vi.fn(),
  lookupSession: vi.fn(),
  deactivateSession: vi.fn(),
  connect: vi.fn(),
  clearManagedState: vi.fn(),
  releaseManagedLock: vi.fn(),
  startAutomation: vi.fn(),
  previousTaskProcess: vi.fn(),
  logger: { debug: vi.fn(), debugLargeJson: vi.fn(), warn: vi.fn() },
}));

vi.mock('axios', () => ({ default: { get: mocks.get } }));
vi.mock('happy-agent/automation', async original => {
  const actual = await original<typeof import('happy-agent/automation')>();
  return { ...actual, withManagedWorkspaceLaunch: vi.fn(actual.withManagedWorkspaceLaunch) };
});
vi.mock('os', async (importOriginal) => {
  const original = await importOriginal<typeof import('os')>();
  return { ...original, default: { ...original, homedir: () => process.env.HAPPY_HOME_DIR! } };
});
vi.mock('fs/promises', () => ({ default: { access: mocks.access, stat: mocks.stat } }));
vi.mock('@/ui/logger', () => ({ logger: mocks.logger }));
vi.mock('@/configuration', () => ({ configuration: { setRelayServerUrl: vi.fn(), serverUrl: 'http://test.invalid', get happyHomeDir() { return mocks.happyHomeDir; } } }));
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: async () => ({ credentials: { token: 'test-token' }, machineId: 'machine-1' }) }));
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }));
vi.mock('@/utils/caffeinate', () => ({ startCaffeinate: () => false, stopCaffeinate: vi.fn() }));
vi.mock('@/utils/detectCLI', () => ({ detectCLIAvailability: () => ({}) }));
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: mocks.spawn }));
vi.mock('@/utils/tmux', () => ({
  isTmuxAvailable: async () => mocks.tmuxAvailable,
  getTmuxUtilities: () => ({ spawnInTmux: mocks.tmuxSpawn }),
}));
vi.mock('@/resume/localHappyAgentAuth', () => ({ detectResumeSupport: () => ({}), hasLocalHappyAgentAuth: () => false }));
vi.mock('./happyTerminalBoot', () => ({ startHappyTerminalDaemon: vi.fn() }));
vi.mock('./dotDispatchModels', () => ({ createDotDispatchModelsReader: () => ({ get: async () => ({ version: 1, agents: [{ agent: 'codex', hiddenModels: [], hiddenEfforts: {}, defaultEffort: 'max' }] }) }) }));
vi.mock('./automationWorker', () => ({ startDaemonAutomation: mocks.startAutomation }));
vi.mock('./codexSleep', async original => ({
  ...await original<typeof import('./codexSleep')>(),
  readPreviousCodexTaskProcess: mocks.previousTaskProcess,
  readOrdinarySleepProcess: (pid: number, cwd: string, generation?: string) => {
    if (pid === 12345 && cwd === '/project' && generation && /^[a-f0-9]{32}$/.test(generation))
      return { pid, cwd, startTicks: '100', processGroup: pid };
    return undefined;
  },
}));
// Sleep owners here are event emitters. Simulate their group exit using the fixture PID table.
vi.mock('@/codex/taskSleepProcesses', async original => ({
  ...await original<typeof import('@/codex/taskSleepProcesses')>(),
  taskBackendExited: async (pids: number | number[]) => (Array.isArray(pids) ? pids : [pids]).every(pid => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  }),
}));
vi.mock('./automationBootstrap', async importOriginal => ({
  ...await importOriginal<typeof import('./automationBootstrap')>(),
  acquireAutomationDaemonLock: async () => ({}),
  clearOwnedAutomationState: mocks.clearManagedState,
  releaseOwnedAutomationLock: mocks.releaseManagedLock,
}));
vi.mock('@/persistence', () => ({
  readCredentialsWithRelay: async () => ({ credentials: { token: 'fixture-token', encryption: { type: 'dataKey' } }, serverUrl: 'https://test.invalid' }),
  readSettings: async () => ({ machineId: 'machine-1' }),
  readPersistedSessions: () => mocks.persisted,
  readPersistedSession: (id: string) => { mocks.lookupSession(id); return mocks.persisted[id]; },
  readPersistedSessionProcess: (id: string) => { mocks.lookupSession(id); return mocks.persisted[id]; },
  archivePersistedSessionProcesses: vi.fn(),
  readCreateRegistration: vi.fn(), persistSession: mocks.persistSession, markSessionStopped: vi.fn(), writeDaemonState: vi.fn(), readDaemonState: vi.fn(),
  persistCodexSleepSession: mocks.persistCodexSleepSession,
  acquireDaemonLock: async () => ({}), releaseDaemonLock: vi.fn(),
}));
vi.mock('./controlClient', () => ({
  isDaemonRunningCurrentlyInstalledHappyVersion: async () => false,
  stopDaemon: vi.fn(), cleanupDaemonState: vi.fn(),
}));
vi.mock('./controlServer', async (importOriginal) => ({ startDaemonControlServer: async (options: any) => {
  mocks.webhook = options.onHappySessionWebhook;
  mocks.sleep = options.onCodexSessionSleep;
  mocks.startupFailed = options.onHappySessionStartupFailed;
  mocks.children = options.getChildren;
  if (mocks.useRealControl) {
    const original = await importOriginal<typeof import('./controlServer')>();
    mocks.controlServer = await original.startDaemonControlServer(options);
    return mocks.controlServer;
  }
  return { port: 0, stop: vi.fn() };
} }));
vi.mock('./spawnModeArgs', async (importOriginal) => {
  const original = await importOriginal<typeof import('./spawnModeArgs')>();
  return { ...original, spawnWebhookTimeoutMs: (agent: string, resuming: boolean) => mocks.createTimeout ?? original.spawnWebhookTimeoutMs(agent, resuming) };
});
// The real launch guard requires a discovered model and its supported efforts.
const codexMachine = { cliAvailability: { codex: true }, codexModels: {
  currentCode: 'gpt-6.2-sol',
  options: ['gpt-6.2-sol','gpt-6.1-sol'].map(code => ({ code, value:code, thinkingLevels:['medium','high','max'] })),
} };
vi.mock('@/api/api', () => ({ ApiClient: { create: async () => ({
  deactivateSession: mocks.deactivateSession,
  getOrCreateMachine: async () => ({ id: 'machine-1' }),
  getExistingAutomationMachine: async () => ({ id: 'machine-1' }),
  machineSyncClient: () => ({
    setRPCHandlers: (handlers: any) => { mocks.handlers = handlers; },
    machineMetadata: codexMachine,
    getAutomationMetadata: async () => codexMachine,
    isReady: () => true, setWorkspaceKeepHandler: vi.fn(),
    connect: mocks.connect,
    updateDaemonState: async () => {},
    updateSessionMetadata: async () => true,
    shutdown: () => {},
  }),
}) } }));

import { startDaemon } from './run';
import { SLOW_SPAWN_STARTUP_TIMEOUT_MS } from './spawnModeArgs';

const dataKey = new Uint8Array(32).fill(1);
const metadata = { path: '/project', machineId: 'machine-1', flavor: 'claude', claudeSessionId: 'claude-old' };
const fallback = {
  metadata, metadataVersion: 3, agentStateVersion: 4, seq: 12,
  encryptionKey: encodeBase64(dataKey), encryptionVariant: 'dataKey',
};
const realKill = process.kill.bind(process);

async function boot(options?: Parameters<typeof startDaemon>[0]) {
  await expect(startDaemon(options)).rejects.toThrow('test exit');
}

describe('daemon resume fallback', () => {
  let testHome: string;
  beforeEach(() => {
    testHome = mkdtempSync(join(tmpdir(), 'happy-daemon-resume-'));
    mocks.happyHomeDir = testHome;
    vi.clearAllMocks();
    mocks.persisted = {};
    mocks.children = null;
    mocks.handlers = null;
    mocks.useRealControl = false;
    mocks.createTimeout = undefined;
    // Most fixtures boot only until RPC setup, before heartbeat timers.
    mocks.connect.mockReset().mockImplementation(() => { throw new Error('test boot complete'); });
    mocks.deactivateSession.mockReset().mockResolvedValue(true);
    mocks.tmuxAvailable = false;
    mocks.tmuxSpawn.mockResolvedValue({ success: true, pid: 12345, sessionId: 'test-window' });
    mocks.persistSession.mockReset();
    mocks.previousTaskProcess.mockReset();
    mocks.persistCodexSleepSession.mockReset().mockImplementation((id, record) => { mocks.persisted[id] = record; });
    mocks.access.mockReset().mockResolvedValue(undefined);
    mocks.stat.mockReset().mockResolvedValue({ isDirectory: () => true, dev: 1n, ino: 2n });
    // Never register real process handlers, stop daemons, bind ports, or spawn providers.
    vi.spyOn(process, 'on').mockReturnValue(process);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('test exit'); });
    vi.spyOn(process, 'kill').mockReturnValue(true);
    mocks.get.mockReset().mockResolvedValue({ data: { sessions: Array.from({ length: 150 }, (_, i) => ({ id: `recent-${i}`, metadata: '' })) } });
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => mocks.webhook('old-session', { ...metadata, hostPid: 12345 }));
      return { pid: 12345, on: vi.fn() };
    });
  });

  it.each([['unhandledRejection', 1], ['uncaughtException', 1], ['SIGTERM', 0]] as const)(
    'releases the managed owner after %s and exits with code %s', async (event, expectedExit) => {
      vi.useFakeTimers();
      mocks.connect.mockImplementationOnce(() => {});
      const stop = vi.fn(async () => {});
      mocks.startAutomation.mockResolvedValueOnce({ stop });
      const done = expect(startDaemon({ existingOnly: true, automation: {
        endpoint: 'https://fixture.invalid/happy-control/v1', report: vi.fn(),
        identity: { id: 'worker', sign: async () => Buffer.alloc(0) },
        registration: { id: 'worker', userID: 'owner', name: 'Fixture Worker', publicKey: 'fixture',
          machineID: 'machine-1', projects: [], methods: [], protocol: 1 },
      } })).rejects.toThrow('test exit');
      await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledOnce());

      vi.mocked(process.on).mock.calls.find(([name]) => name === event)![1](new Error('QUEUE_CORRUPT'));

      await done;
      expect(vi.mocked(process.exit).mock.calls[0]).toEqual([expectedExit]);
      expect(stop).toHaveBeenCalledOnce();
      expect(mocks.clearManagedState).toHaveBeenCalledOnce();
      expect(mocks.releaseManagedLock).toHaveBeenCalledOnce();
    });

  afterEach(async () => {
    await mocks.controlServer?.stop();
    mocks.controlServer = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(testHome, { recursive: true, force: true });
  });

  it('attests a stopped automation session after daemon restart without taking ownership of a saved PID', async () => {
    mocks.persisted = { 'old-session': { ...fallback, savedAt: Date.now(), metadata: { ...metadata,
      hostPid: 12344, startedBy: 'daemon', startedFromDaemon: true } } };
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    await boot(); vi.mocked(process.kill).mockClear();
    expect(await mocks.handlers.automationControl({ version: 1, operation: 'status', sessionID: 'old-session' }))
      .toMatchObject({ sessionID: 'old-session', process: 'stopped' });
    expect(vi.mocked(process.kill).mock.calls).toEqual([[12344, 0], [-12344, 0]]);
    expect(mocks.lookupSession).toHaveBeenCalledExactlyOnceWith('old-session');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('persists a workspace admission refusal before spawning and returns it on lookup', async () => {
    const home = mkdtempSync(join(tmpdir(), 'happy-workspace-refusal-'));
    mocks.happyHomeDir = home;
    try {
      await boot();
      vi.mocked(withManagedWorkspaceLaunch).mockRejectedValueOnce(new Error('WORKSPACE_RECLAIM_REQUESTED'));
      const request = { version: 1, operation: 'create', requestID: 'fenced', directory: '/project' };
      const proof = { state: 'failed', errorCode: 'SPAWN_NOT_STARTED', workspaceFailure: 'WORKSPACE_RECLAIM_REQUESTED' };
      expect(await mocks.handlers.automationControl(request)).toMatchObject(proof);
      expect(await mocks.handlers.automationControl({ version: 1, operation: 'request', requestID: 'fenced' })).toMatchObject(proof);
      expect(await mocks.handlers.automationControl(request)).toMatchObject(proof);
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      mocks.happyHomeDir = testHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('observes and stops a verified detached runner across daemon startup without a new child handle', async () => {
    const id = 'a'.repeat(64), sessionID = 'old-session';
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      cwd: testHome, detached: true, stdio: 'ignore', env: { HAPPY_TASK_ID: id },
    });
    await once(child, 'spawn');
    const pid = child.pid!;
    try {
      vi.mocked(process.kill).mockImplementation((target, signal) => {
        if (Math.abs(target) !== pid || (signal !== 0 && (target !== -pid || signal !== 'SIGTERM'))) throw Error('unexpected signal');
        return realKill(target, signal);
      });
      const savedAt = Date.now();
      mocks.persisted[sessionID] = { ...fallback, savedAt, metadata: {
        ...metadata, path: testHome, hostPid: pid, startedBy: 'daemon', startedFromDaemon: true,
      }, taskOwner: { workerID: 'worker', workspaceID: id, identity: readLinuxProcess(pid) } };
      await boot({ automation: {
        endpoint: 'https://fixture.invalid/happy-control/v1', report: vi.fn(),
        identity: { id: 'worker', sign: async () => Buffer.alloc(0) },
        registration: { id: 'worker', userID: 'owner', name: 'Worker', publicKey: 'fixture', machineID: 'machine-1', projects: [], methods: [], protocol: 1 },
      } });
      const { restoreSessions, control } = mocks.startAutomation.mock.calls[0][1];
      const status = { version: 1, operation: 'status', sessionID, expectedPID: pid, registeredBy: savedAt };
      expect(await control(status)).toMatchObject({ process: 'unknown' });
      restoreSessions({ queue: { transaction: (fn: Function) => fn({ tasks: [], workspaces: [{ id, cwd: testHome, sessionID }] }) } });
      expect(await control(status)).toMatchObject({ process: 'running' });
      expect(mocks.children()).toHaveLength(1);
      expect(mocks.spawn).not.toHaveBeenCalled();
      const cancel = { ...status, operation: 'cancel', requestID: 'cancel' };
      const exited = once(child, 'exit');
      expect(await control(cancel)).toMatchObject({ state: 'cancel_requested' });
      await exited;
      expect(await control(status)).toMatchObject({ process: 'stopped' });
      expect(await control(cancel)).toMatchObject({ state: 'cancel_requested' });
      expect(vi.mocked(process.kill).mock.calls.filter(([, signal]) => signal === 'SIGTERM')).toEqual([[-pid, 'SIGTERM']]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
  });

  it('resumes an archived automation session on its original native thread and waits for the matching child', async () => {
    const saved = { ...metadata, hostPid: 12344, flavor: 'codex' };
    mocks.persisted = { 'old-session': { ...fallback, savedAt: 1, metadata: saved } };
    await boot({ automation: {
      endpoint: 'https://fixture.invalid/happy-control/v1', report: vi.fn(),
      identity: { id: 'worker', sign: async () => Buffer.alloc(0) },
      registration: { id: 'worker', userID: 'owner', name: 'Worker', publicKey: 'fixture', machineID: 'machine-1', projects: [], methods: [], protocol: 1 },
    } });
    const binding = mocks.startAutomation.mock.calls[0][1];
    const session = { id: 'old-session', metadata: { ...saved, codexThreadId: 'native-thread', lifecycleState: 'archived' } };
    const context = { directory: '/project', afterSeq: 41, beforeLaunch: vi.fn(async () => {}),
      options: { agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'read-only', effort: 'high' },
      workspace: { id: 'workspace', temporaryDirectory: '/tmp/fixture', port: 28901, restriction: 'text' } };

    expect(binding.localSessionStopped(session.id)).toBe(true);
    // The directory used to authorize the new task must match the owner's record.
    expect(await binding.resumeSession({ ...session, metadata: { ...session.metadata, path: '/other' } }, context)).toBeUndefined();
    expect(mocks.spawn).not.toHaveBeenCalled();

    mocks.spawn.mockReturnValue({ pid: 12345, on: vi.fn() });
    const resume = binding.resumeSession(session, context);
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    expect(context.beforeLaunch).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledWith(['codex', '--resume', 'native-thread', '--started-by', 'daemon',
      '--permission-mode', 'read-only', '--model', 'gpt-6.1-sol', '--effort', 'high'], expect.objectContaining({
      cwd: '/project', env: expect.objectContaining({ HAPPY_RECONNECT_SESSION_ID: 'old-session', HAPPY_RECONNECT_AFTER_SEQ: '41',
        HAPPY_TASK_ID: 'workspace', HAPPY_TASK_RESTRICTION: 'text', HAPPY_TASK_PORT: '28901', TMPDIR: '/tmp/fixture' }),
    }));
    expect(await mocks.handlers.automationControl({ version: 1, operation: 'status', sessionID: 'old-session' })).toMatchObject({ process: 'unknown' });
    mocks.webhook('old-session', { ...session.metadata, hostPid: 12345 });
    expect(await resume).toBe('old-session');
    expect(await mocks.handlers.automationControl({ version: 1, operation: 'status', sessionID: 'old-session' })).toMatchObject({ process: 'running' });
  });

  it.each([
    {
      label: 'codex legacy with idleSleep',
      flavor: 'codex',
      native: { codexThreadId: 'native-thread' },
      options: { agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'default', effort: 'high' },
      workspace: { id: 'a'.repeat(64), temporaryDirectory: '/tmp/fixture', port: 28901, idleSleep: true },
      expectedEnv: 'HAPPY_CODEX_TASK_SLEEP',
    },
    {
      label: 'codex read-only text with idleSleep',
      flavor: 'codex',
      native: { codexThreadId: 'native-thread' },
      options: { agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'read-only', effort: 'high' },
      workspace: { id: 'a'.repeat(64), temporaryDirectory: '/tmp/fixture', port: 28901, restriction: 'text' as const, idleSleep: true },
      expectedEnv: 'HAPPY_CODEX_TASK_SLEEP',
    },
    {
      label: 'codex read-only inspect with idleSleep',
      flavor: 'codex',
      native: { codexThreadId: 'native-thread' },
      options: { agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'read-only', effort: 'high' },
      workspace: { id: 'a'.repeat(64), temporaryDirectory: '/tmp/fixture', port: 28901, restriction: 'inspect' as const, idleSleep: true },
      expectedEnv: 'HAPPY_CODEX_TASK_SLEEP',
    },
    {
      label: 'codex non-read-only restricted with idleSleep (guarded)',
      flavor: 'codex',
      native: { codexThreadId: 'native-thread' },
      options: { agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'default', effort: 'high' },
      workspace: { id: 'a'.repeat(64), temporaryDirectory: '/tmp/fixture', port: 28901, restriction: 'inspect' as const, idleSleep: true },
      expectedEnv: undefined,
    },
    {
      label: 'codex without idleSleep',
      flavor: 'codex',
      native: { codexThreadId: 'native-thread' },
      options: { agent: 'codex', model: 'gpt-6.1-sol', permissionMode: 'default', effort: 'high' },
      workspace: { id: 'a'.repeat(64), temporaryDirectory: '/tmp/fixture', port: 28901 },
      expectedEnv: undefined,
    },
    {
      label: 'claude legacy with idleSleep',
      flavor: 'claude',
      native: { claudeSessionId: 'native-claude' },
      options: { agent: 'claude', permissionMode: 'default' },
      workspace: { id: 'a'.repeat(64), temporaryDirectory: '/tmp/fixture', port: 28901, idleSleep: true },
      expectedEnv: 'HAPPY_TASK_IDLE_SLEEP',
    },
    {
      label: 'agy ACP with idleSleep',
      flavor: 'agy',
      native: { agyAcpPermissionMode: 'default', agyAcpSessionId: 'native-agy' },
      options: { agent: 'agy', permissionMode: 'default' },
      workspace: { id: 'a'.repeat(64), temporaryDirectory: '/tmp/fixture', port: 28901, idleSleep: true },
      expectedEnv: 'HAPPY_TASK_IDLE_SLEEP',
    },
    {
      label: 'codebuddy legacy with idleSleep',
      flavor: 'codebuddy',
      native: { codebuddySessionId: 'native-cb' },
      options: { agent: 'codebuddy', permissionMode: 'default' },
      workspace: { id: 'a'.repeat(64), temporaryDirectory: '/tmp/fixture', port: 28901, idleSleep: true },
      expectedEnv: 'HAPPY_TASK_IDLE_SLEEP',
    },
    {
      label: 'claude restricted with idleSleep (guarded)',
      flavor: 'claude',
      native: { claudeSessionId: 'native-claude' },
      options: { agent: 'claude', permissionMode: 'read-only' },
      workspace: { id: 'a'.repeat(64), temporaryDirectory: '/tmp/fixture', port: 28901, restriction: 'text' as const, idleSleep: true },
      expectedEnv: undefined,
    },
  ])('propagates non-parked task sleep env on automation resume: $label', async ({ flavor, native, options, workspace, expectedEnv }) => {
    const saved = { ...metadata, claudeSessionId: undefined, hostPid: 12344, flavor, ...native };
    mocks.persisted = { 'old-session': { ...fallback, savedAt: 1, metadata: saved } };
    await boot({ automation: {
      endpoint: 'https://fixture.invalid/happy-control/v1', report: vi.fn(),
      identity: { id: 'worker', sign: async () => Buffer.alloc(0) },
      registration: { id: 'worker', userID: 'owner', name: 'Worker', publicKey: 'fixture', machineID: 'machine-1', projects: [], methods: [], protocol: 1 },
    } });
    const binding = mocks.startAutomation.mock.calls[0][1];
    const session = { id: 'old-session', metadata: { ...saved, lifecycleState: 'archived' } };
    mocks.spawn.mockReturnValue({ pid: 12345, on: vi.fn() });
    const resume = binding.resumeSession(session, {
      directory: '/project', afterSeq: 41, beforeLaunch: vi.fn(async () => {}),
      options, workspace,
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    const spawnedEnv = mocks.spawn.mock.calls[0][1].env;
    expect(spawnedEnv.HAPPY_CODEX_TASK_SLEEP).toBe(expectedEnv === 'HAPPY_CODEX_TASK_SLEEP' ? '1' : undefined);
    expect(spawnedEnv.HAPPY_TASK_IDLE_SLEEP).toBe(expectedEnv === 'HAPPY_TASK_IDLE_SLEEP' ? '1' : undefined);
    mocks.webhook('old-session', { ...session.metadata, hostPid: 12345 });
    expect(await resume).toBe('old-session');
  });

  it('passes Codex automation defaults and independent overrides to the session CLI', async () => {
    const home = mkdtempSync(join(tmpdir(), 'happy-automation-spawn-'));
    mocks.happyHomeDir = home;
    try {
      mocks.spawn.mockImplementation((_args, options) => {
        const [requestID, launchID] = options.env[AUTOMATION_CREATE_ENV].split(':');
        queueMicrotask(() => mocks.webhook('new-session', { ...metadata, hostPid: 12345 },
          { ...fallback, encryptionKey: dataKey }, { requestID, launchID }));
        return { pid: 12345, on: vi.fn() };
      });
      await boot({ automation: {
        endpoint: 'https://fixture.invalid/happy-control/v1', report: vi.fn(),
        identity: { id: 'worker', sign: async () => Buffer.alloc(0) },
        registration: {
          id: 'worker', userID: 'owner', name: 'Fixture Worker', publicKey: 'fixture', machineID: 'machine-1',
          projects: [], methods: [], protocol: 1,
          launchOptions: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: [] }] },
        },
      } });
      const cases = [
        { options: undefined, model: 'gpt-6.2-sol', effort: 'max' },
        { options: { model: 'gpt-6.1-sol' }, model: 'gpt-6.1-sol', effort: 'max' },
        { options: { effort: 'medium' }, model: 'gpt-6.2-sol', effort: 'medium' },
        { options: { model: 'gpt-6.1-sol', effort: 'high' }, model: 'gpt-6.1-sol', effort: 'high' },
      ];
      for (const [index, { options, model, effort }] of cases.entries()) {
        expect(await mocks.handlers.automationControl({ version: 1, operation: 'create', requestID: `launch-${index}`, directory: '/project',
          ...(options ? { options } : {}) })).toMatchObject({ state: 'confirmed', options: { agent: 'codex', model, effort, permissionMode: 'default' } });
        expect(mocks.spawn).toHaveBeenLastCalledWith(
          ['codex', '--happy-starting-mode', 'remote', '--started-by', 'daemon', '--permission-mode', 'default', '--model', model, '--effort', effort],
          expect.objectContaining({ cwd: '/project' }),
        );
      }
      expect(mocks.spawn).toHaveBeenCalledTimes(cases.length);
    } finally {
      mocks.happyHomeDir = testHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('passes confirmed AGY variants without a native default to the session CLI', async () => {
    const home = mkdtempSync(join(tmpdir(), 'happy-automation-spawn-'));
    mocks.happyHomeDir = home;
    try {
      const models = ['gemini-4-neon-high', 'gemini-4-carbon-high', 'gemini-4-carbon-low'];
      Object.assign(codexMachine, { cliAvailability: { agy: true }, agyModels: { options: models.map(code => ({ code, value: code })) } });
      mocks.spawn.mockImplementation((_args, options) => {
        const [requestID, launchID] = options.env[AUTOMATION_CREATE_ENV].split(':');
        queueMicrotask(() => mocks.webhook('new-session', { ...metadata, hostPid: 12345 },
          { ...fallback, encryptionKey: dataKey }, { requestID, launchID }));
        return { pid: 12345, on: vi.fn() };
      });
      await boot({ automation: {
        endpoint: 'https://fixture.invalid/happy-control/v1', report: vi.fn(),
        identity: { id: 'worker', sign: async () => Buffer.alloc(0) },
        registration: {
          id: 'worker', userID: 'owner', name: 'Fixture Worker', publicKey: 'fixture', machineID: 'machine-1',
          projects: [], methods: [], protocol: 1,
          launchOptions: { version: 1, agents: [{ agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['default'] }] },
        },
      } });
      for (const [index, model] of models.entries()) {
        const effort = index === 2 ? 'low' : 'high';
        const reply = await mocks.handlers.automationControl({ version: 1, operation: 'create',
          requestID: 'variant-' + index, directory: '/project', options: { agent: 'agy', model } });
        expect(reply).toMatchObject({ state: 'confirmed', options: { agent: 'agy', model, effort, permissionMode: 'default' } });
        expect(mocks.spawn.mock.calls.at(-1)?.[0]).toEqual(
          ['agy', '--happy-starting-mode', 'remote', '--started-by', 'daemon', '--permission-mode', 'default', '--model', model, '--effort', effort]);
      }
      expect(await mocks.handlers.automationControl({ version: 1, operation: 'create',
        requestID: 'missing', directory: '/project', options: { agent: 'agy' } })).toMatchObject({ errorCode: 'OPTION_DENIED' });
      expect(mocks.spawn).toHaveBeenCalledTimes(models.length);
    } finally {
      codexMachine.cliAvailability = { codex: true };
      Reflect.deleteProperty(codexMachine, 'agyModels');
      mocks.happyHomeDir = testHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(['pre-request-exit', 'unverified-exit', 'late-registration', 'agy-incompatible'])(
    'reconciles a claimed REST create with a real child and %s', async (scenario) => {
      const fixturePath = new URL('../../../happy-agent/examples/rest-fixture.ts', import.meta.url).pathname;
      const { fixtureRig } = await import(fixturePath);
      const agy = scenario === 'agy-incompatible';
      const rig = await fixtureRig({ timeoutMs: 3000, workerIntervalMs: 10 });
      mocks.happyHomeDir = rig.dir;
      mocks.useRealControl = true;
      mocks.createTimeout = 180;
      const children: ChildProcess[] = [];
      try {
        if (agy) {
          // Make AGY the daemon's ambient executor for this isolated child.
          Object.assign(codexMachine, { cliAvailability: { agy: true }, agyModels: { currentCode: 'gemini-helium-xhigh', options: [{ code: 'gemini-helium-xhigh', value: 'Helium' }] } });
        }
        await boot();
        rig.transport.rpc = async (_machine: unknown, input: unknown) => await mocks.handlers.automationControl(input);
        const fixture = new URL('./automationCreate.ts', import.meta.url).href;
        const childScript = `
          import { installAutomationCreateExitProof, markAgyStartupFailure, markRelaySessionRequest, readAutomationCreateBinding } from ${JSON.stringify(fixture)};
          installAutomationCreateExitProof();
          if (process.env.HAPPY_AUTOMATION_CREATE !== undefined) process.exit(4);
          const [scenario, port, project, key] = process.argv.slice(1);
          if (scenario !== 'pre-request-exit') markRelaySessionRequest();
          process.stdin.once('data', async () => {
            if (scenario === 'agy-incompatible') markAgyStartupFailure('AGY_ACP_LOAD_REQUIRED');
            if (scenario !== 'late-registration') process.exit(1);
            const bind = readAutomationCreateBinding();
            const report = (automationCreate, hostPid = process.pid) => fetch('http://127.0.0.1:' + port + '/session-started', {
              method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({sessionId:'late-session', automationCreate,
                metadata:{hostPid, machineId:'machine-1', path:project, flavor:'codex'},
                encryption:{encryptionKey:key,encryptionVariant:'dataKey',seq:0,metadataVersion:1,agentStateVersion:0}}) });
            if ((await report({...bind, launchID:'ad78efc0-ec23-49e8-b78c-a458771ea7f6'})).status !== 409) process.exit(3);
            if ((await report(bind, process.pid + 1)).status !== 409) process.exit(5);
            const result = await report(bind);
            const ack = (await result.json()).automationCreate;
            process.exit(result.ok && ack?.requestID === bind.requestID && ack?.launchID === bind.launchID ? 0 : 2);
          });`;
        mocks.spawn.mockImplementation((_args, options) => {
          const stdio = ['pipe', ...options.stdio.slice(1)] as ('pipe' | 'ignore')[];
          const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, scenario,
            String(mocks.controlServer!.port), rig.project, fallback.encryptionKey], {
            cwd: rig.project, detached: options.detached, stdio,
            env: { [AUTOMATION_CREATE_ENV]: options.env[AUTOMATION_CREATE_ENV] },
          });
          children.push(child);
          return child;
        });
        const grant = await rig.connect();
        await rig.startWorker();
        const requestID = 'original-create';
        const body = { requestID, machineID: 'machineA', projectID: 'projectA' };
        const create = () => rig.client.request('POST', '/tasks', body, grant);
        const lookup = () => rig.client.request('GET', `/requests/${requestID}`, undefined, grant);
        const started = await create();
        const pending = { requestID, taskID: requestID, state: 'unknown', errorCode: 'SPAWN_REGISTRATION_PENDING', safeToRetrySameRequestID: false };
        expect(started).toMatchObject({ ok: true, data: pending });
        for (const response of await Promise.all([lookup(), create(), lookup()])) expect(response).toMatchObject({ ok: true, data: pending });
        expect(children).toHaveLength(1);
        const closed = once(children[0], 'close');
        children[0].stdin!.end('continue');
        await expect(closed).resolves.toEqual([scenario === 'late-registration' ? 0 : 1, null]);
        const settled = scenario === 'late-registration' ? { state: 'confirmed', sessionID: 'late-session' }
          : { requestID, taskID: requestID, safeToRetrySameRequestID: false,
              ...(scenario === 'pre-request-exit' ? { state: 'failed', errorCode: 'SPAWN_EXITED_BEFORE_SESSION_REQUEST' }
                : agy ? { state: 'failed', errorCode: 'AGY_ACP_LOAD_REQUIRED' }
                  : { state: 'unknown', errorCode: 'SPAWN_EXITED_UNVERIFIED' }) };
        for (const response of await Promise.all([lookup(), lookup(), create()])) {
          expect(response).toMatchObject({ ok: true, data: settled });
          if (scenario !== 'late-registration') expect(response.data.sessionID).toBeUndefined();
        }
        expect(children).toHaveLength(1);
      } finally {
        if (agy) {
          codexMachine.cliAvailability = { codex: true };
          Reflect.deleteProperty(codexMachine, 'agyModels');
        }
        await Promise.all(children.map(async child => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const closed = once(child, 'close');
          realKill(child.pid!, 'SIGKILL');
          await closed;
        }));
        await rig.close();
        mocks.happyHomeDir = testHome;
      }
    }, 10_000);

  it.each(['regular', 'tmux'])('returns a native Codex startup failure to the caller in %s mode', async (mode) => {
    await boot();
    mocks.tmuxAvailable = mode === 'tmux';
    mocks.spawn.mockReturnValue({ pid: 12345, on: vi.fn() });
    const spawning = mocks.handlers.spawnSession({
      directory: '/project', agent: 'codex', resumeCodexThreadId: 'native-thread',
      environmentVariables: { TMUX_SESSION_NAME: 'test-session' },
    });
    await vi.waitFor(() => expect(mocks.children().some((child: any) => child.pid === 12345)).toBe(true));
    const errorMessage = 'Failed to resume Codex thread native-thread: already has an active writer. Close the other Codex conversation first.';
    mocks.startupFailed(12345, errorMessage);
    expect(await spawning).toEqual({ type: 'error', errorMessage });
    expect(mocks.persistSession).not.toHaveBeenCalled();
    if (mode === 'tmux') expect(mocks.tmuxSpawn).toHaveBeenCalledOnce();
  });

  it.each(['regular', 'tmux'])('allows a slow native Codex resume to become ready in %s mode', async (mode) => {
    vi.useFakeTimers();
    await boot();
    mocks.tmuxAvailable = mode === 'tmux';
    mocks.spawn.mockReturnValue({ pid: 12345, on: vi.fn() });
    let completed = false;
    const spawning = mocks.handlers.spawnSession({
      directory: '/project', agent: 'codex', resumeCodexThreadId: 'native-thread',
      environmentVariables: { TMUX_SESSION_NAME: 'test-session' },
    }).then((result: unknown) => { completed = true; return result; });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(completed).toBe(false);
    mocks.webhook('happy-resumed', { ...metadata, flavor: 'codex', codexThreadId: 'native-thread', hostPid: 12345 });
    expect(await spawning).toEqual({ type: 'success', sessionId: 'happy-resumed' });
  });

  it.each([
    { mode: 'regular', resuming: false },
    { mode: 'tmux', resuming: false },
    { mode: 'regular', resuming: true },
    { mode: 'tmux', resuming: true },
  ])('allows a slow Claude startup in $mode mode (resuming: $resuming)', async ({ mode, resuming }) => {
    vi.useFakeTimers();
    await boot();
    mocks.tmuxAvailable = mode === 'tmux';
    mocks.spawn.mockReturnValue({ pid: 12345, on: vi.fn() });
    let completed = false;
    const spawning = mocks.handlers.spawnSession({
      directory: '/project', agent: 'claude',
      ...(resuming ? { resumeClaudeSessionId: 'claude-old' } : {}),
      environmentVariables: { TMUX_SESSION_NAME: 'test-session' },
    }).then((result: unknown) => { completed = true; return result; });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(completed).toBe(false);
    mocks.webhook('happy-claude', { ...metadata, hostPid: 12345 });
    expect(await spawning).toEqual({ type: 'success', sessionId: 'happy-claude' });
    expect(mocks.children()).toHaveLength(1);
  });

  it('resumes an untracked old session across fresh daemon boots without listing sessions', async () => {
    for (let restart = 0; restart < 2; restart++) {
      await boot();
      expect(await mocks.handlers.resumeSession('old-session', { fallback })).toEqual({ type: 'success', sessionId: 'old-session' });
    }
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledWith(
      ['claude', '--happy-starting-mode', 'remote', '--started-by', 'daemon', '--resume', 'claude-old'],
      expect.objectContaining({ cwd: '/project', env: expect.objectContaining({
        HAPPY_RECONNECT_SESSION_ID: 'old-session', HAPPY_RECONNECT_ENCRYPTION_KEY: fallback.encryptionKey,
        HAPPY_RECONNECT_ENCRYPTION_VARIANT: 'dataKey', HAPPY_RECONNECT_SEQ: '12',
      }) }),
    );
  });

  it('keeps explicit Happy Task display fields while removing their ambient copies', async () => {
    await boot();
    const result = await mocks.handlers.spawnSession({ directory: '/project', agent: 'claude', environmentVariables: {
      HAPPY_TASK_ID: 'task-a', HAPPY_TASK_ROOT: '/project', HAPPY_TASK_TITLE: '可读任务',
    } });
    expect(result).toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn.mock.calls[0][1].env).toMatchObject({
      HAPPY_TASK_ID: 'task-a', HAPPY_TASK_ROOT: '/project', HAPPY_TASK_TITLE: '可读任务',
    });
  });

  it('restores Happy Task display metadata through the same resumed session environment', async () => {
    const happyTask = { schemaVersion: 1 as const, taskId: 'task-a', origin: { path: '/project' }, displayTitle: '可读任务' };
    await boot();
    expect(await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadata: { ...metadata, happyTask } } }))
      .toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn.mock.calls[0][1].env).toMatchObject({
      HAPPY_RECONNECT_SESSION_ID: 'old-session',
      HAPPY_TASK_ID: 'task-a', HAPPY_TASK_ROOT: '/project', HAPPY_TASK_TITLE: '可读任务',
    });
  });

  it.each(['codex', 'claude', 'agy', 'codebuddy'])('restores managed idle checks on manual %s resume', async flavor => {
    const happyTask = { schemaVersion: 1, taskId: 'a'.repeat(64), origin: { path: '/project' }, displayTitle: 'test' };
    const saved = { ...metadata, flavor, happyTask: flavor === 'agy' ? undefined : happyTask, codexThreadId: 'thread', codebuddySessionId: 'cb', agyAcpPermissionMode: 'default', agyAcpSessionId: 'agy',
      sleep: { applicable: true, reason: 'managed-task', idleMs: 1800000 } };
    mocks.persisted = { 'old-session': { ...fallback, metadata: saved } };
    mocks.startAutomation.mockResolvedValueOnce({ stop: vi.fn(), confirmTaskIdle: vi.fn(), manualSleepWorkspaceID: () => happyTask.taskId });
    await boot({ automation: {
      endpoint: 'https://fixture.invalid/happy-control/v1', report: vi.fn(),
      identity: { id: 'worker', sign: async () => Buffer.alloc(0) },
      registration: { id: 'worker', userID: 'owner', name: 'Worker', publicKey: 'fixture', machineID: 'machine-1', projects: [], methods: [], protocol: 1 },
    } });
    mocks.get.mockResolvedValue({ data: { sessions: [{ id: 'old-session', metadata: encodeBase64(encrypt(dataKey, 'dataKey', saved)) }] } });
    expect(await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadata: saved } }))
      .toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn.mock.calls[0][1].env).toMatchObject({
      HAPPY_TASK_ID: happyTask.taskId, [flavor === 'codex' ? 'HAPPY_CODEX_TASK_SLEEP' : 'HAPPY_TASK_IDLE_SLEEP']: '1',
    });
  });

  it('refuses a retired AGY session before any native launch', async () => {
    const saved = { path: '/project', machineId: 'machine-1', flavor: 'agy', agyConversationId: 'old-id' };
    mocks.persisted = { 'old-session': { ...fallback, metadata: saved } };
    await boot();
    expect(await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadata: saved } }))
      .toMatchObject({ type: 'error', errorMessage: expect.stringContaining('predates ACP') });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each([undefined, 1])('preserves the AGY execution steering capability on resume (%s)', async dotSteerVersion => {
    const saved = { path: '/project', machineId: 'machine-1', automationTask: true, flavor: 'agy', agyEngine: 'acp', dotSteerVersion,
      agyAcpSessionId: '12345678-1234-1234-1234-123456789abc', agyAcpPermissionMode: 'default' };
    mocks.persisted = { 'old-session': { ...fallback, metadata: saved } };
    await boot();
    mocks.get.mockResolvedValue({ data: { sessions: [{ id: 'old-session', metadata: encodeBase64(encrypt(dataKey, 'dataKey', saved)) }] } });
    expect(await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadata: saved } }))
      .toMatchObject({ type: 'success' });
    const [args, { env }] = mocks.spawn.mock.calls[0];
    expect(args).toContain('acp');
    expect(args).toContain(saved.agyAcpSessionId);
    expect(env.HAPPY_AGY_DOT_STEER_VERSION).toBe(dotSteerVersion?.toString());
  });

  it('resumes a task with the saved explicit effort and latest reported model from Relay', async () => {
    const started = { ...metadata, automationTask: true, currentModelCode: 'launch-model', currentThoughtLevelCode: 'low' };
    const latest = { ...started, currentModelCode: 'current-model', currentThoughtLevelCode: 'high', modelMode: 'next-model', effortLevel: 'max' };
    mocks.persisted = { 'old-session': { ...fallback, metadata: started } };
    await boot();
    mocks.get.mockResolvedValue({ data: { sessions: [{ id: 'old-session', metadata: encodeBase64(encrypt(dataKey, 'dataKey', latest)) }] } });
    expect(await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadataVersion: 9, metadata: latest } }))
      .toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn).toHaveBeenCalledWith(
      ['claude', '--happy-starting-mode', 'remote', '--started-by', 'daemon', '--resume', 'claude-old', '--model', 'current-model', '--effort', 'max'],
      expect.objectContaining({ env: expect.objectContaining({ HAPPY_AUTOMATION_EXECUTION: '1' }) }),
    );
  });

  it('falls back to the latest reported effort when no saved pick exists', async () => {
    const started = { ...metadata, automationTask: true, currentModelCode: 'launch-model', currentThoughtLevelCode: 'low' };
    const latest = { ...started, currentModelCode: 'current-model', currentThoughtLevelCode: 'high', modelMode: 'next-model' };
    mocks.persisted = { 'old-session': { ...fallback, metadata: started } };
    await boot();
    mocks.get.mockResolvedValue({ data: { sessions: [{ id: 'old-session', metadata: encodeBase64(encrypt(dataKey, 'dataKey', latest)) }] } });
    expect(await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadataVersion: 9, metadata: latest } }))
      .toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn).toHaveBeenCalledWith(
      ['claude', '--happy-starting-mode', 'remote', '--started-by', 'daemon', '--resume', 'claude-old', '--model', 'current-model', '--effort', 'high'],
      expect.objectContaining({ env: expect.objectContaining({ HAPPY_AUTOMATION_EXECUTION: '1' }) }),
    );
  });

  it.each(['claude', 'codex'])('refreshes a missing %s provider ID from server metadata', async (flavor) => {
    await boot();
    const complete = flavor === 'codex'
      ? { path: '/project', machineId: 'machine-1', flavor, codexThreadId: 'thread-old' }
      : metadata;
    mocks.get.mockResolvedValue({ data: { sessions: [{ id: 'old-session', metadata: encodeBase64(encrypt(dataKey, 'dataKey', complete)) }] } });
    expect(await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadata: { path: '/project', machineId: 'machine-1', flavor } } }))
      .toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.spawn.mock.calls[0][0]).toContain(flavor === 'codex' ? 'thread-old' : 'claude-old');
  });

  it.each(['claude', 'codex'])('uses a client %s ID when persisted startup metadata is stale beyond the 150-row page', async (flavor) => {
    const complete = flavor === 'codex'
      ? { path: '/client-stale-path', machineId: 'machine-1', flavor, codexThreadId: 'thread-old' }
      : { ...metadata, path: '/client-stale-path' };
    mocks.persisted = { 'old-session': { ...fallback, metadata: { path: '/tracked-path', machineId: 'machine-1', flavor } } };
    await boot();
    expect(await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadata: complete } }))
      .toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn.mock.calls[0][1].cwd).toBe('/tracked-path');
    expect(mocks.spawn.mock.calls[0][0]).toContain(flavor === 'codex' ? 'thread-old' : 'claude-old');
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it('does not fill a tracked provider ID from a different provider fallback', async () => {
    mocks.persisted = { 'old-session': { ...fallback, metadata: { ...metadata, claudeSessionId: undefined } } };
    await boot();
    expect(await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadata: { ...metadata, flavor: 'codex', codexThreadId: 'other-thread' } } }))
      .toMatchObject({ type: 'error' });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('preserves live tracked metadata and encryption over fallback', async () => {
    mocks.persisted = { 'old-session': { ...fallback, metadata: { ...metadata, claudeSessionId: 'tracked-id' }, encryptionVariant: 'legacy' } };
    await boot();
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn.mock.calls[0][0]).toContain('tracked-id');
    expect(mocks.spawn.mock.calls[0][1].env.HAPPY_RECONNECT_ENCRYPTION_VARIANT).toBe('legacy');
  });

  it('fails without spawning when an old session has no provider ID anywhere', async () => {
    await boot();
    const result = await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadata: { ...metadata, claudeSessionId: undefined } } });
    expect(result).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('missing its Claude session ID') });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('keeps untracked legacy sessions unsupported without asking for a master secret', async () => {
    await boot();
    expect(await mocks.handlers.resumeSession('old-session')).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('Legacy sessions') });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('reuses a live Codex owner instead of starting another producer for the same session/thread', async () => {
    await boot();
    const codexMetadata = { ...metadata, flavor: 'codex', codexThreadId: 'thread-old', hostPid: 12344 };
    mocks.webhook('old-session', codexMetadata, { ...fallback, encryptionKey: dataKey });
    expect(await mocks.handlers.resumeSession('old-session')).toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn.mock.calls.length).toBe(0);
  });

  const codexOwner = { ...metadata, flavor: 'codex', startedBy: 'daemon', startedFromDaemon: true, hostPid: 12345 };
  const sleepingCodex = { ...codexOwner, lifecycleState: 'sleeping', codexThreadId: 'thread-old' };
  const codexEncryption = { ...fallback, encryptionKey: dataKey };
  const sleepRequest = { sessionId: 'old-session', pid: 12345, threadId: 'thread-old', afterSeq: 12, proof: fallback.encryptionKey };
  const encrypted = (body: unknown) => encodeBase64(encrypt(dataKey, 'dataKey', body));
  const message = (seq: number, body: unknown) => ({ seq, content: { t: 'encrypted', c: encrypted(body) } });
  const completedUserLine = message(12, { role: 'user', content: { type: 'text', text: 'Already completed' } });
  const userLine = message(14, { role: 'user', content: { type: 'text', text: 'Wake from mobile' } });
  const sleepLine = message(12, { role: 'user', content: { type: 'text', text: '/sleep' } });
  const attachment = message(13, { role: 'session', content: { type: 'session', data: {
    id: 'asset', role: 'user', time: 123, ev: { t: 'file', ref: 'sessions/old-session/attachments/asset.enc', name: 'asset', size: 1 },
  } } });
  const ownerPage = (owner: Record<string, unknown> = sleepingCodex, messages = [attachment, userLine], archiveVersion = 0) => ({
    status: 200, data: { messages, hasMore: (messages.at(-1)?.seq ?? 0) < 15, sleepState: {
      metadata: encrypted(owner), metadataVersion: 15, agentStateVersion: 4, archiveVersion, seq: 15,
    } },
  });
  const acceptSleep = (trigger?: 'idle') => {
    mocks.get.mockResolvedValueOnce(ownerPage(sleepingCodex, [trigger === 'idle' ? completedUserLine : sleepLine]));
    return mocks.sleep({ ...sleepRequest, trigger });
  };

  async function spawnSleepOwner() {
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null });
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => mocks.webhook('old-session', codexOwner, codexEncryption));
      return child;
    });
    expect(await mocks.handlers.spawnSession({ directory: '/project', agent: 'codex' })).toMatchObject({ type: 'success' });
    return child;
  }

  function mockOwnerExited() {
    vi.mocked(process.kill).mockImplementation(pid => {
      if (Math.abs(pid) === 12345) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
  }

  async function bootWithPreviousTaskOwner(
    flavor: 'codex' | 'claude' | 'agy' | 'codebuddy' = 'codex',
    native: Record<string, string> = { codexThreadId: 'thread-old' },
  ) {
    const task = { workspaceID: 'a'.repeat(64), grantID: 'grant', userID: 'owner' };
    const identity = { pid: 12345, uid: process.getuid!(), bootID: 'b20e865a-fee0-4496-ba89-57a3cc93ae1f',
      cwd: '/project', cgroup: '0::/test', startTicks: '100', processGroup: 12345 };
    const owner = { ...codexOwner, flavor, codexThreadId: undefined, claudeSessionId: undefined, ...native };
    mocks.previousTaskProcess.mockReturnValue({ workspaceID: task.workspaceID, identity });
    mocks.persisted = { 'old-session': { ...fallback, savedAt: Date.now(), metadata: { ...owner, lifecycleState: 'running' } } };
    const confirmTaskIdle = vi.fn(async (): Promise<{ grantID: string; manualThrough?: number; stillIdle: () => boolean }> =>
      ({ grantID: task.grantID, stillIdle: () => true }));
    const restart = () => {
      mocks.startAutomation.mockResolvedValueOnce({ stop: vi.fn(), confirmTaskIdle });
      return boot({ automation: {
        endpoint: 'https://fixture.invalid/happy-control/v1', report: vi.fn(),
        identity: { id: 'worker', sign: async () => Buffer.alloc(0) },
        registration: { id: 'worker', userID: task.userID, name: 'Fixture Worker', publicKey: 'fixture',
          machineID: 'machine-1', projects: [], methods: [], protocol: 1 },
      } });
    };
    await restart();
    return { identity, task, confirmTaskIdle, restart, sleeping: { ...owner, lifecycleState: 'sleeping' } };
  }

  it.skipIf(process.platform !== 'linux').each([
    ['codex', { codexThreadId: 'thread-old' }],
    ['claude', { claudeSessionId: 'thread-old' }],
    ['agy', { agyAcpPermissionMode: 'default', agyAcpSessionId: 'thread-old' }],
    ['codebuddy', { codebuddySessionId: 'thread-old' }],
  ] as const)('accepts a proved previous %s task owner only for its sleep handoff', async (flavor, native) => {
    const { identity, task, confirmTaskIdle, restart, sleeping } = await bootWithPreviousTaskOwner(flavor, native);
    mocks.get.mockResolvedValue(ownerPage(sleeping, [completedUserLine]));
    expect(await mocks.sleep({ ...sleepRequest, trigger: 'idle' })).toEqual({ status: 'accepted' });
    expect(mocks.previousTaskProcess).toHaveBeenCalledWith(12345, '/project', flavor, undefined);
    expect(confirmTaskIdle).toHaveBeenCalledWith('old-session', task.workspaceID, 12345, 12, identity);
    expect(mocks.persisted['old-session'].codexSleep).toMatchObject({ ownerStartTicks: 100, task, phase: 'sleeping' });
    expect(await mocks.sleep({ ...sleepRequest, trigger: 'idle' })).toEqual({ status: 'accepted' });
    expect(mocks.persistCodexSleepSession).toHaveBeenCalledOnce();
    expect(mocks.children()).toEqual([]);
    expect(mocks.handlers.stopSession('PID-12345')).toBe(false);
    await restart();
    expect(await mocks.sleep({ ...sleepRequest, trigger: 'idle' })).toEqual({ status: 'accepted' });
    expect(mocks.persistCodexSleepSession).toHaveBeenCalledOnce();
    const bindings = mocks.startAutomation.mock.calls.at(-1)![1];
    await expect(bindings.resumeSession({ id: 'old-session' }, {
      grantID: task.grantID, options: { agent: flavor }, workspace: { id: task.workspaceID },
    })).rejects.toThrow('could not be woken safely');
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(vi.mocked(process.kill).mock.calls.every(([, signal]) => signal === 0)).toBe(true);
  });

  it.skipIf(process.platform !== 'linux').each(['process changed', 'new work', 'newer registration'])(
    'declines a previous task runner when %s during the handoff', async change => {
      const { identity, task, confirmTaskIdle } = await bootWithPreviousTaskOwner();
      mocks.get.mockImplementationOnce(async () => {
        if (change === 'process changed') {
          mocks.previousTaskProcess.mockReturnValue({ workspaceID: task.workspaceID, identity: { ...identity, startTicks: '101' } });
        } else if (change === 'newer registration') {
          mocks.persisted['old-session'] = { ...mocks.persisted['old-session'], savedAt: Date.now() + 1 };
        }
        return ownerPage(sleepingCodex, [completedUserLine]);
      });
      if (change === 'new work') {
        confirmTaskIdle.mockResolvedValueOnce({ grantID: task.grantID, stillIdle: () => false });
      }
      expect(await mocks.sleep({ ...sleepRequest, trigger: 'idle' })).toMatchObject({ status: 'rejected' });
      expect(mocks.persistCodexSleepSession).not.toHaveBeenCalled();
      expect(mocks.children()).toEqual([]);
    },
  );

  it.skipIf(process.platform !== 'linux')('requires the Relay tail to match the proved manual AGY turn before persisting handoff', async () => {
    const { task, confirmTaskIdle, sleeping } = await bootWithPreviousTaskOwner('agy', { agyAcpPermissionMode: 'default', agyAcpSessionId: 'thread-old' });
    const verified = { grantID: task.grantID, manualThrough: 15, stillIdle: () => true };
    confirmTaskIdle.mockResolvedValue(verified);
    const page = ownerPage(sleeping, [completedUserLine]);
    mocks.get.mockResolvedValueOnce({ ...page, data: { ...page.data, sleepState: { ...page.data.sleepState, seq: 16 } } });
    expect(await mocks.sleep({ ...sleepRequest, trigger: 'idle' })).toMatchObject({ status: 'rejected' });
    expect(mocks.persistCodexSleepSession).not.toHaveBeenCalled();
    mocks.get.mockResolvedValueOnce(page);
    expect(await mocks.sleep({ ...sleepRequest, trigger: 'idle' })).toEqual({ status: 'accepted' });
    expect(mocks.persisted['old-session'].codexSleep).toMatchObject({ afterSeq: 12, task, phase: 'sleeping' });
  });

  it.each([undefined, 'idle'] as const)('waits for a detached owner and wakes the same session/thread for trigger %s', async (trigger) => {
    await boot();
    const child = await spawnSleepOwner();
    mocks.get.mockResolvedValue(ownerPage());
    expect(await mocks.sleep({ ...sleepRequest, proof: encodeBase64(new Uint8Array(32)) })).toMatchObject({ status: 'rejected' });
    expect(mocks.get).not.toHaveBeenCalled();
    expect(await acceptSleep(trigger)).toEqual({ status: 'accepted' });
    const parked = mocks.persisted['old-session'].codexSleep;
    expect(parked).toMatchObject({ ownerPid: 12345, threadId: 'thread-old', phase: 'sleeping', afterSeq: 12 });
    expect(parked.trigger).toBe(trigger);
    expect(await mocks.sleep({ ...sleepRequest, trigger: trigger === 'idle' ? undefined : 'idle' })).toMatchObject({ status: 'rejected' });
    // A new Relay message already exists and can signal the daemon before
    // the old process exits. It must wait for the original owner's exit.
    mocks.handlers.wakeSleepingCodex('old-session');
    expect(await mocks.handlers.resumeSession('old-session')).toMatchObject({ type: 'error' });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.get).toHaveBeenCalledTimes(1);

    const woken = Object.assign(new EventEmitter(), { pid: 23456 });
    mocks.spawn.mockImplementationOnce(() => {
      expect(mocks.persisted['old-session'].codexSleep).toMatchObject({ phase: 'dispatching', afterSeq: 12 });
      return woken;
    });
    mockOwnerExited();
    child.emit('exit', 0);
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    const manualResume = mocks.handlers.resumeSession('old-session');
    expect(mocks.spawn).toHaveBeenLastCalledWith(['codex', '--resume', 'thread-old', '--started-by', 'daemon'],
      expect.objectContaining({ cwd: '/project', env: expect.objectContaining({
        HAPPY_CODEX_WAKE_AFTER_SEQ: '12', HAPPY_RECONNECT_SESSION_ID: 'old-session',
      }) }));
    expect(mocks.persisted['old-session'].codexSleep).toMatchObject({ phase: 'dispatching', dispatchPid: 23456 });

    const running = { ...sleepingCodex, lifecycleState: 'running', hostPid: 23456 };
    expect(await mocks.webhook('old-session', running, codexEncryption, undefined, 13)).toBe(false);
    expect(await mocks.webhook('old-session', running, codexEncryption, undefined, 12)).toBe(false);
    mocks.get.mockResolvedValue(ownerPage(running, [userLine]));
    expect(await mocks.webhook('old-session', running, codexEncryption, undefined, 12)).toBe(false);
    expect(mocks.persisted['old-session'].codexSleep.phase).toBe('dispatching');
    mocks.get.mockResolvedValue(ownerPage(running));
    expect(await mocks.webhook('old-session', running, codexEncryption, undefined, 12)).toBe(true);
    expect(mocks.persisted['old-session'].codexSleep).toMatchObject({ phase: 'confirmed', dispatchPid: 23456, afterSeq: 12 });
    expect(await manualResume).toEqual({ type: 'success', sessionId: 'old-session' });
    // The daemon restarted after committing the receipt, before the child
    // received the response. The same verified child may obtain it again.
    await boot();
    expect(await mocks.webhook('old-session', running, codexEncryption, undefined, 13)).toBe(false);
    expect(await mocks.webhook('old-session', running, codexEncryption, undefined, 12)).toBe(true);
    expect(await mocks.webhook('old-session', running, codexEncryption)).toBe(true);
    expect(mocks.persisted['old-session'].codexSleep).toBeUndefined();
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a manual /sleep row', sleepLine, sleepingCodex, 0],
    ['an attachment', { ...attachment, seq: 12 }, sleepingCodex, 0],
    ['an assistant row', message(12, { role: 'agent', content: { type: 'text', text: 'Output' } }), sleepingCodex, 0],
    ['a system row', message(12, { role: 'system', content: { type: 'text', text: 'Notice' } }), sleepingCodex, 0],
    ['malformed user content', message(12, { role: 'user', content: { type: 'text' } }), sleepingCodex, 0],
    ['invalid ciphertext', { ...completedUserLine, content: { t: 'encrypted', c: 'bad' } }, sleepingCodex, 0],
    ['a later user row', userLine, sleepingCodex, 0],
    ['an archived checkpoint', completedUserLine, sleepingCodex, 12],
    ['the wrong native thread', completedUserLine, { ...sleepingCodex, codexThreadId: 'other' }, 0],
  ] as const)('rejects idle sleep when Relay supplies %s', async (_label, row, owner, archiveVersion) => {
    await boot();
    await spawnSleepOwner();
    mocks.get.mockResolvedValueOnce(ownerPage(owner, [row], archiveVersion));
    expect(await mocks.sleep({ ...sleepRequest, trigger: 'idle' })).toMatchObject({ status: 'rejected' });
    expect(mocks.persistCodexSleepSession).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it('finds a pending wake behind long output in the same poll without moving the replay fence', async () => {
    vi.useFakeTimers();
    await boot();
    await spawnSleepOwner();
    expect(await acceptSleep()).toEqual({ status: 'accepted' });
    mockOwnerExited();
    mocks.connect.mockImplementationOnce(() => {});
    mocks.spawn.mockImplementationOnce(() => Object.assign(new EventEmitter(), { pid: 23456 }));
    mocks.get.mockImplementation(async (_url, { params }) => {
      const rows = Array.from({ length: Math.min(3013 - params.after_seq, params.limit) }, (_, i) => {
        const seq = params.after_seq + i + 1;
        return seq === 3013 ? { ...userLine, seq } : message(seq, { role: 'agent', content: 'output' });
      });
      const page = ownerPage(sleepingCodex, rows);
      return { data: { ...page.data, sleepState: { ...page.data.sleepState, seq: 3013 }, hasMore: rows.at(-1)?.seq !== 3013 } };
    });
    const done = expect(startDaemon()).rejects.toThrow('test exit');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(mocks.spawn.mock.lastCall?.[1].env.HAPPY_CODEX_WAKE_AFTER_SEQ).toBe('12');
    [...vi.mocked(process.on).mock.calls].reverse().find(([name]) => name === 'SIGTERM')![1]();
    await vi.advanceTimersByTimeAsync(100);
    await done;
  });

  it('continues polling a stopped handoff across a daemon restart without waking for an attachment alone', async () => {
    vi.useFakeTimers();
    await boot();
    await spawnSleepOwner();
    mocks.get.mockResolvedValue(ownerPage(sleepingCodex, [attachment]));
    expect(await acceptSleep()).toEqual({ status: 'accepted' });
    // A later row arriving before its predecessor does not open the handoff.
    mocks.get.mockResolvedValue(ownerPage(sleepingCodex, [userLine]));
    mockOwnerExited();
    mocks.connect.mockImplementationOnce(() => {});
    const done = expect(startDaemon()).rejects.toThrow('test exit');
    const woken = Object.assign(new EventEmitter(), { pid: 23456 });
    mocks.spawn.mockImplementationOnce(() => woken);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.persisted['old-session'].codexSleep.phase).toBe('ready');
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.deactivateSession).not.toHaveBeenCalled();

    mocks.get.mockResolvedValue(ownerPage(sleepingCodex, [attachment, { ...sleepLine, seq: 14 }]));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    mocks.get.mockResolvedValue(ownerPage(sleepingCodex, [{ ...userLine, seq: 15 }]));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.get).toHaveBeenLastCalledWith(
      'http://test.invalid/v3/sessions/old-session/messages',
      expect.objectContaining({ params: { after_seq: 14, include_sleep_state: true, limit: 50 } }),
    );
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(mocks.spawn.mock.lastCall?.[1].env.HAPPY_CODEX_WAKE_AFTER_SEQ).toBe('12');
    await vi.advanceTimersByTimeAsync(SLOW_SPAWN_STARTUP_TIMEOUT_MS);
    woken.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(mocks.persisted['old-session'].codexSleep.phase).toBe('dispatching');
    [...vi.mocked(process.on).mock.calls].reverse().find(([name]) => name === 'SIGTERM')![1]();
    await vi.advanceTimersByTimeAsync(100);
    await done;
  });

  it('requires a real sleep command checkpoint and reports failures during the durable write as unknown', async () => {
    await boot();
    await spawnSleepOwner();
    mocks.get.mockResolvedValueOnce(ownerPage(sleepingCodex, [{ ...userLine, seq: 12 }]));
    expect(await mocks.sleep(sleepRequest)).toMatchObject({ status: 'rejected' });
    expect(mocks.persistCodexSleepSession).not.toHaveBeenCalled();
    mocks.persistCodexSleepSession.mockImplementationOnce(() => { throw new Error('cannot prove commit'); });
    await expect(acceptSleep()).rejects.toThrow('cannot prove commit');
  });

  it('retains a published handoff when its directory sync fails', async () => {
    await boot();
    const owner = await spawnSleepOwner();
    const cannotSync = Object.assign(new Error('directory fsync failed'), { code: 'CODEX_SLEEP_PUBLISHED_UNCONFIRMED' });
    mocks.persistCodexSleepSession.mockImplementationOnce((id, record) => {
      mocks.persisted[id] = record;
      throw cannotSync;
    }).mockImplementationOnce(() => { throw cannotSync; });
    await expect(acceptSleep()).rejects.toThrow('directory fsync failed');
    await expect(mocks.sleep(sleepRequest)).rejects.toThrow('directory fsync failed');

    mockOwnerExited();
    mocks.get.mockResolvedValue(ownerPage(sleepingCodex, [userLine]));
    expect(await mocks.handlers.resumeSession('old-session')).toMatchObject({
      type: 'error', errorMessage: expect.stringContaining('could not be verified on Relay'),
    });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.persisted['old-session'].codexSleep.phase).toBe('ready');
    owner.emit('exit', 0);
  });

  it('keeps a confirmed wake with uncertain delivery from falling back to resume that skips history', async () => {
    const savedAt = Date.now();
    mocks.persisted = { 'old-session': {
      ...fallback, savedAt, metadata: { ...sleepingCodex, lifecycleState: 'running', hostPid: 23456 },
      codexSleep: { phase: 'confirmed', ownerPid: 12345, ownerSavedAt: savedAt, dispatchPid: 23456, dispatchStartedAt: savedAt,
        afterSeq: 12, threadId: 'thread-old', archiveVersion: 0, relayUrl: 'http://test.invalid' },
    } };
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    await boot();
    expect(await mocks.handlers.resumeSession('old-session')).toMatchObject({
      type: 'error', errorMessage: expect.stringContaining('may have processed your queued message'),
    });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.handlers.stopSession('old-session')).toBe(true);
    expect(mocks.persisted['old-session'].codexSleep).toBeUndefined();
  });

  it.each([
    ['codex', { codexThreadId: 'thread-old', happyTaskRestriction: 'inspect' }],
    ['claude', { claudeSessionId: 'thread-old' }],
    ['agy', { agyAcpPermissionMode: 'default', agyAcpSessionId: 'thread-old' }],
    ['codebuddy', { codebuddySessionId: 'thread-old' }],
  ])('preserves a parked %s task fence across restart, raw wake and stop requests', async (flavor, native) => {
    const savedAt = Date.now();
    const task = { workspaceID: 'a'.repeat(64), grantID: 'grant', userID: 'owner' };
    mocks.persisted = { 'old-session': {
      ...fallback, savedAt, metadata: { ...codexOwner, flavor, lifecycleState: 'sleeping', ...native },
      codexSleep: { phase: 'ready', ownerPid: 12345, ownerSavedAt: savedAt, afterSeq: 12, threadId: 'thread-old',
        archiveVersion: 0, relayUrl: 'http://test.invalid', task },
    } };
    await boot();
    mocks.handlers.wakeSleepingCodex('old-session');
    expect(await mocks.handlers.resumeSession('old-session')).toMatchObject({
      type: 'error', errorMessage: expect.stringContaining('original automation grant'),
    });
    expect(mocks.handlers.stopSession('old-session')).toBe(true);
    expect(mocks.persisted['old-session'].codexSleep.task).toEqual(task);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it.each(['archived', 'deleted', 'inaccessible'] as const)('does not wake a %s sleeping session', async outcome => {
    await boot();
    const child = await spawnSleepOwner();
    mocks.get.mockResolvedValue(ownerPage());
    expect(await acceptSleep()).toEqual({ status: 'accepted' });
    if (outcome === 'archived') mocks.get.mockResolvedValue(ownerPage(sleepingCodex, [userLine], 12));
    if (outcome === 'deleted') mocks.get.mockResolvedValue({ status: 404 });
    if (outcome === 'inaccessible') mocks.access.mockClear().mockRejectedValueOnce(new Error('EACCES'));
    mockOwnerExited();
    child.emit('exit', 0);
    await vi.waitFor(() => {
      if (outcome === 'inaccessible') expect(mocks.access).toHaveBeenCalledTimes(1);
      else expect(mocks.persisted['old-session'].codexSleep).toBeUndefined();
    });
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.persisted['old-session'].codexSleep?.phase).toBe(outcome === 'inaccessible' ? 'ready' : undefined);
  });

  it('coalesces concurrent resumes into one owner before its webhook', async () => {
    await boot();
    let nextPid = 12345;
    mocks.spawn.mockImplementation(() => {
      const pid = nextPid++;
      queueMicrotask(() => mocks.webhook('old-session', { ...metadata, hostPid: pid }));
      return { pid, on: vi.fn() };
    });
    const results = await Promise.all(Array.from({ length: 5 }, () => mocks.handlers.resumeSession('old-session', { fallback })));
    expect(results).toEqual(Array(5).fill({ type: 'success', sessionId: 'old-session' }));
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.children()).toHaveLength(1);
  });

  it('relaunches a dead tracked owner without waiting for the heartbeat', async () => {
    await boot();
    mocks.webhook('old-session', { ...metadata, hostPid: 12344 }, { ...fallback, encryptionKey: dataKey });
    vi.mocked(process.kill).mockImplementation((pid) => {
      if (pid === 12344) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
    expect(await mocks.handlers.resumeSession('old-session')).toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn.mock.calls.length).toBe(1);
    expect(mocks.children().map((child: any) => child.pid)).toEqual([12345]);
  });

  it('does not infer death from permission-denied liveness checks', async () => {
    await boot();
    mocks.webhook('old-session', { ...metadata, hostPid: 12344 }, { ...fallback, encryptionKey: dataKey });
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    await mocks.handlers.resumeSession('old-session');
    expect(mocks.spawn.mock.calls.length).toBe(0);
  });

  it('releases the inflight slot after failed spawn so retry can succeed', async () => {
    await boot();
    mocks.spawn.mockImplementationOnce(() => { throw new Error('spawn failed'); });
    const results = await Promise.all(Array.from({ length: 3 }, () => mocks.handlers.resumeSession('old-session', { fallback })));
    expect(results.every((result) => result.type === 'error')).toBe(true);
    expect(mocks.spawn.mock.calls.length).toBe(1);
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn.mock.calls.length).toBe(2);
  });

  it('keeps ownership after a webhook timeout, then reuses a late registration', async () => {
    vi.useFakeTimers();
    await boot();
    mocks.spawn.mockReturnValue({ pid: 12345, on: vi.fn() });
    const first = mocks.handlers.resumeSession('old-session', { fallback });
    await vi.advanceTimersByTimeAsync(SLOW_SPAWN_STARTUP_TIMEOUT_MS - 1);
    expect(mocks.logger.debug).not.toHaveBeenCalledWith(expect.stringContaining('Session webhook timeout'));
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('timeout') });
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'error' });
    expect(mocks.spawn.mock.calls.length).toBe(1);
    mocks.webhook('old-session', { ...metadata, hostPid: 12345 }, { ...fallback, encryptionKey: dataKey });
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toEqual({ type: 'success', sessionId: 'old-session' });
    expect(mocks.spawn.mock.calls.length).toBe(1);
  });

  it('persists the new owner before webhook so a daemon restart cannot duplicate it', async () => {
    vi.useFakeTimers();
    await boot();
    mocks.persistSession.mockImplementation((id, record) => { mocks.persisted[id] = record; });
    mocks.spawn.mockReturnValue({ pid: 12345, on: vi.fn() });
    const first = mocks.handlers.resumeSession('old-session', { fallback });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.persisted['old-session'].metadata.hostPid).toBe(12345);
    await boot();
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('ownership cannot be verified') });
    expect(mocks.spawn.mock.calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(SLOW_SPAWN_STARTUP_TIMEOUT_MS);
    expect(await first).toMatchObject({ type: 'error' });
  });

  it('rejects a mismatched reconnect webhook before persistence or registration', async () => {
    await boot();
    mocks.spawn.mockReturnValue({ pid: 12345, on: vi.fn() });
    const resume = mocks.handlers.resumeSession('old-session', { fallback });
    await vi.waitFor(() => expect(mocks.spawn.mock.calls.length).toBe(1));
    const writes = mocks.persistSession.mock.calls.length;
    mocks.webhook('wrong-session', { ...metadata, hostPid: 12345 }, { ...fallback, encryptionKey: dataKey });
    expect(mocks.persistSession.mock.calls.length).toBe(writes);
    expect(mocks.children()[0].happySessionId).toBe('old-session');
    mocks.webhook('old-session', { ...metadata, hostPid: 12345 }, { ...fallback, encryptionKey: dataKey });
    expect(await resume).toMatchObject({ type: 'success', sessionId: 'old-session' });
  });

  it('allows distinct session IDs to launch in parallel', async () => {
    await boot();
    let nextPid = 12345;
    mocks.spawn.mockImplementation((_args, options) => {
      const pid = nextPid++;
      queueMicrotask(() => mocks.webhook(options.env.HAPPY_RECONNECT_SESSION_ID, { ...metadata, hostPid: pid }));
      return { pid, on: vi.fn() };
    });
    expect(await Promise.all(['one', 'two'].map((id) => mocks.handlers.resumeSession(id, { fallback })))).toEqual([
      { type: 'success', sessionId: 'one' }, { type: 'success', sessionId: 'two' },
    ]);
    expect(mocks.spawn.mock.calls.length).toBe(2);
  });

  it('cancels a resume stopped before directory validation completes', async () => {
    await boot();
    let releaseAccess!: () => void;
    mocks.access.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseAccess = resolve; }));
    const resume = mocks.handlers.resumeSession('old-session', { fallback });
    await vi.waitFor(() => expect(releaseAccess).toBeTypeOf('function'));
    expect(mocks.handlers.stopSession('old-session')).toBe(true);
    releaseAccess();
    expect(await resume).toMatchObject({ type: 'error' });
    expect(mocks.spawn.mock.calls.length).toBe(0);
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'success' });
  });

  it('retains a stopping owner until exit, then permits a clean relaunch', async () => {
    await boot();
    const child = Object.assign(new EventEmitter(), { pid: 12345, kill: vi.fn() });
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => mocks.webhook('old-session', { ...metadata, hostPid: child.pid }, { ...fallback, encryptionKey: dataKey }));
      return child;
    });
    await mocks.handlers.resumeSession('old-session', { fallback });
    expect(mocks.handlers.stopSession('old-session')).toBe(true);
    expect(mocks.children()).toHaveLength(1);
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('stopping') });
    expect(mocks.spawn.mock.calls.length).toBe(1);
    child.emit('exit', 0, null);
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'success' });
    expect(mocks.spawn.mock.calls.length).toBe(2);
  });

  it('fails a child exit before webhook promptly and permits retry', async () => {
    await boot();
    const child = Object.assign(new EventEmitter(), { pid: 12344 });
    mocks.spawn.mockReturnValueOnce(child);
    const resume = mocks.handlers.resumeSession('old-session', { fallback });
    await vi.waitFor(() => expect(mocks.spawn.mock.calls.length).toBe(1));
    child.emit('exit', 1, null);
    expect(await resume).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('exited') });
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'success' });
    expect(mocks.spawn.mock.calls.length).toBe(2);
  });

  it('handles no-PID spawn errors and permits retry', async () => {
    await boot();
    const child = new EventEmitter();
    mocks.spawn.mockReturnValueOnce(child);
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'error' });
    expect(() => child.emit('error', new Error('ENOENT'))).not.toThrow();
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'success' });
  });

  it('rechecks ownership when another owner registers during async preparation', async () => {
    await boot();
    mocks.access.mockImplementationOnce(async () => {
      mocks.webhook('old-session', { ...metadata, hostPid: 12344 }, { ...fallback, encryptionKey: dataKey });
    });
    expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'success' });
    expect(mocks.spawn.mock.calls.length).toBe(0);
  });

  it('does not trust a live hostPid supplied only by a client fallback', async () => {
    await boot();
    expect(await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadata: { ...metadata, hostPid: 12344 } } })).toMatchObject({ type: 'success' });
    expect(mocks.spawn.mock.calls.length).toBe(1);
    expect(vi.mocked(process.kill).mock.calls.length).toBe(0);
  });

  it('allows a pre-reboot persisted record even if that PID now exists', async () => {
    mocks.persisted = { 'old-session': { ...fallback, metadata: { ...metadata, hostPid: 12344 }, savedAt: 1 } };
    await boot();
    expect(mocks.deactivateSession).toHaveBeenCalledExactlyOnceWith('old-session');
    expect(await mocks.handlers.resumeSession('old-session')).toMatchObject({ type: 'success' });
    expect(mocks.spawn.mock.calls.length).toBe(1);
    expect(vi.mocked(process.kill).mock.calls.length).toBe(0);
  });

  it('deactivates a same-boot session only when its process is confirmed gone', async () => {
    mocks.persisted = { 'old-session': { ...fallback, metadata: { ...metadata, hostPid: 12344 }, savedAt: Date.now() } };
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });

    await boot();

    expect(mocks.deactivateSession).toHaveBeenCalledExactlyOnceWith('old-session');
    expect(vi.mocked(process.kill).mock.calls).toEqual([[12344, 0]]);
    expect(mocks.persistSession).not.toHaveBeenCalled();
  });

  it.each(['alive', 'EPERM', 'EACCES', 'unknown'])('keeps a same-boot session when its process is %s', async (status) => {
    mocks.persisted = { 'old-session': { ...fallback, metadata: { ...metadata, hostPid: 12344 }, savedAt: Date.now() } };
    if (status !== 'alive') {
      vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error('probe failed'), { code: status }); });
    }

    await boot();

    expect(mocks.deactivateSession).not.toHaveBeenCalled();
    expect(vi.mocked(process.kill).mock.calls).toEqual([[12344, 0]]);
  });

  it.each(['other-machine', undefined])('does not deactivate persisted sessions belonging to %s', async (machineId) => {
    mocks.persisted = { 'old-session': { ...fallback, metadata: { ...metadata, machineId, hostPid: 12344 }, savedAt: 1 } };

    await boot();

    expect(mocks.deactivateSession).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it.each([undefined, NaN, Infinity, 0, -1])('does not infer a reboot from an invalid savedAt (%s)', async (savedAt) => {
    mocks.persisted = { 'old-session': { ...fallback, metadata: { ...metadata, hostPid: 12344 }, savedAt } };

    await boot();

    expect(mocks.deactivateSession).not.toHaveBeenCalled();
  });

  it.each([undefined, 0, -1, 1.5])('does not infer process death from an invalid same-boot PID (%s)', async (hostPid) => {
    mocks.persisted = { 'old-session': { ...fallback, metadata: { ...metadata, hostPid }, savedAt: Date.now() } };

    await boot();

    expect(mocks.deactivateSession).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it('finishes startup reconciliation before accepting local or remote session operations', async () => {
    mocks.persisted = { 'old-session': { ...fallback, metadata: { ...metadata, hostPid: 12344 }, savedAt: 1 } };
    let complete!: (result: boolean) => void;
    mocks.deactivateSession.mockReturnValue(new Promise<boolean>((resolve) => { complete = resolve; }));

    const starting = boot();
    await vi.waitFor(() => expect(mocks.deactivateSession).toHaveBeenCalled());
    expect(mocks.children).toBeNull();
    expect(mocks.handlers).toBeNull();
    complete(true);
    await starting;
    expect(mocks.handlers).not.toBeNull();
  });

  it('keeps startup and resume available when the server cannot deactivate an old session', async () => {
    mocks.persisted = { 'old-session': { ...fallback, metadata: { ...metadata, hostPid: 12344 }, savedAt: 1 } };
    mocks.deactivateSession.mockResolvedValue(false);

    await boot();

    expect(mocks.deactivateSession).toHaveBeenCalledExactlyOnceWith('old-session');
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('old-session'));
    expect(mocks.persistSession).not.toHaveBeenCalled();
    expect(await mocks.handlers.resumeSession('old-session')).toMatchObject({ type: 'success' });
  });

  it('bounds offline reconciliation attempts when there are many persisted sessions', async () => {
    mocks.persisted = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [
      `old-${i}`, { ...fallback, metadata: { ...metadata, hostPid: 12344 }, savedAt: 1 },
    ]));
    mocks.deactivateSession.mockResolvedValue(false);

    await boot();

    expect(mocks.deactivateSession.mock.calls.length).toBeLessThan(20);
    expect(mocks.handlers).not.toBeNull();
    expect(mocks.persistSession).not.toHaveBeenCalled();
  });

  it('prevents a fresh archive from starting a second real owner before the first exits', async () => {
    await boot();
    const owners: ChildProcess[] = [];
    const codexMetadata = { ...metadata, flavor: 'codex', codexThreadId: 'thread-old' };
    mocks.spawn.mockImplementation(() => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/resume-owner.cjs', import.meta.url))], {
        detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { HAPPY_HOME_DIR: process.env.HAPPY_HOME_DIR, HAPPY_BOOT_AGENT: '0', HAPPY_EXPERIMENTAL: '0' },
      });
      owners.push(child);
      child.on('message', (message: any) => {
        if (message.backendPid) mocks.webhook('old-session', { ...codexMetadata, hostPid: child.pid }, { ...fallback, encryptionKey: dataKey });
      });
      return child;
    });
    vi.mocked(process.kill).mockImplementation((pid, signal) => {
      if (!owners.some((child) => child.pid === Math.abs(pid))) throw new Error('Unexpected fixture PID');
      return realKill(pid, signal);
    });
    try {
      expect(await mocks.handlers.spawnSession({ directory: '/project', agent: 'codex' })).toMatchObject({ type: 'success' });
      const stopping = once(owners[0], 'message');
      expect(mocks.handlers.stopSession('old-session')).toBe(true);
      await stopping;
      expect(realKill(owners[0].pid!, 0)).toBe(true);
      const result = await mocks.handlers.resumeSession('old-session', { fallback: { ...fallback, metadata: codexMetadata } });
      expect(owners.every((child) => realKill(child.pid!, 0))).toBe(true);
      expect(owners.length).toBe(1);
      expect(result.type).toBe('error');
    } finally {
      await Promise.all(owners.map(async (child) => {
        const exited = once(child, 'exit');
        child.send('finish');
        await exited;
      }));
    }
  });

  it('keeps one real owner/backend tree through concurrent resumes, archive, and daemon restart', async () => {
    await boot();
    const owners: ChildProcess[] = [];
    const backends: number[] = [];
    const codexMetadata = { ...metadata, flavor: 'codex', codexThreadId: 'thread-old' };
    mocks.spawn.mockImplementation(() => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/resume-owner.cjs', import.meta.url))], {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { HAPPY_HOME_DIR: process.env.HAPPY_HOME_DIR, HAPPY_BOOT_AGENT: '0', HAPPY_EXPERIMENTAL: '0' },
      });
      owners.push(child);
      child.on('message', (message: any) => {
        if (message.backendPid) {
          backends.push(message.backendPid);
          mocks.webhook('old-session', { ...codexMetadata, hostPid: child.pid }, { ...fallback, encryptionKey: dataKey });
        }
      });
      return child;
    });
    vi.mocked(process.kill).mockImplementation((pid, signal) => {
      // Only this fixture's explicit PIDs/process groups may be probed/signalled.
      if (!owners.some((child) => child.pid === Math.abs(pid))) throw new Error('Unexpected fixture PID');
      return realKill(pid, signal);
    });
    const finishOwner = async (child: ChildProcess) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.send('finish');
      await exited;
    };
    try {
      const results = await Promise.all(Array.from({ length: 3 }, () => mocks.handlers.resumeSession('old-session', {
        fallback: { ...fallback, metadata: codexMetadata },
      })));
      for (const child of owners) expect(realKill(child.pid!, 0)).toBe(true);
      for (const pid of backends) expect(realKill(pid, 0)).toBe(true);
      expect(results).toEqual(Array(3).fill({ type: 'success', sessionId: 'old-session' }));
      expect(owners).toHaveLength(1);
      expect(backends).toHaveLength(1);
      expect(await mocks.handlers.resumeSession('old-session')).toMatchObject({ type: 'success' });
      expect(owners).toHaveLength(1);

      const stopping = once(owners[0], 'message');
      expect(mocks.handlers.stopSession('old-session')).toBe(true);
      await stopping;
      expect(realKill(owners[0].pid!, 0)).toBe(true);
      expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('stopping') });
      expect(owners).toHaveLength(1);
      await finishOwner(owners[0]);
      expect(await mocks.handlers.resumeSession('old-session', { fallback })).toMatchObject({ type: 'success' });
      expect(owners).toHaveLength(2);

      mocks.persisted = { 'old-session': { ...fallback, metadata: { ...codexMetadata, hostPid: owners[1].pid }, savedAt: Date.now() } };
      await boot();
      expect(mocks.deactivateSession).not.toHaveBeenCalled();
      expect(await mocks.handlers.resumeSession('old-session')).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('ownership cannot be verified') });
      expect(owners).toHaveLength(2);
      await finishOwner(owners[1]);
      expect(await mocks.handlers.resumeSession('old-session')).toMatchObject({ type: 'success' });
      expect(owners).toHaveLength(3);
    } finally {
      await Promise.all(owners.map(finishOwner));
      for (const child of owners) expect(() => realKill(child.pid!, 0)).toThrow();
      for (const pid of backends) expect(() => realKill(pid, 0)).toThrow();
    }
  });

  it.skipIf(process.platform !== 'linux').each([
    ['codex', { codexThreadId: 'thread-old' }],
    ['claude', { claudeSessionId: 'thread-old' }],
    ['agy', { agyAcpPermissionMode: 'default', agyAcpSessionId: 'thread-old' }],
    ['codebuddy', { codebuddySessionId: 'thread-old' }],
  ] as const)('wakes a parked %s managed task on authorized manual UI input, rejects unauthorized or automation-only wakes, and deduplicates concurrent hints', async (flavor, native) => {
    const savedAt = Date.now();
    const task = { workspaceID: 'a'.repeat(64), grantID: 'grant', userID: 'owner' };
    const parkedMetadata = {
      ...codexOwner, flavor, codexThreadId: undefined, claudeSessionId: undefined,
      ...native, lifecycleState: 'sleeping' as const,
      sleep: { applicable: true as const, reason: 'managed-task' as const, idleMs: 30 * 60_000, sleepingAt: savedAt },
    };
    mocks.persisted = { 'old-session': {
      ...fallback, savedAt, metadata: parkedMetadata,
      codexSleep: { phase: 'ready', ownerPid: 12345, ownerSavedAt: savedAt, afterSeq: 12, threadId: 'thread-old',
        archiveVersion: 0, relayUrl: 'http://test.invalid', task },
    } };
    mockOwnerExited();
    const authorizeTaskManualWake = vi.fn();
    mocks.startAutomation.mockResolvedValueOnce({ stop: vi.fn(), confirmTaskIdle: vi.fn(), authorizeTaskManualWake });
    await boot({ automation: {
      endpoint: 'https://fixture.invalid/happy-control/v1', report: vi.fn(),
      identity: { id: 'worker', sign: async () => Buffer.alloc(0) },
      registration: { id: 'worker', userID: task.userID, name: 'Fixture Worker', publicKey: 'fixture',
        machineID: 'machine-1', projects: [], methods: [], protocol: 1 },
    } });

    // 1. Automation message must NOT trigger manual wake path.
    const autoMsg = {
      seq: 13,
      content: { t: 'encrypted', c: encodeBase64(encrypt(dataKey, 'dataKey', {
        role: 'user', content: { type: 'text', text: 'from dot' }, meta: { sentFrom: 'happy-automation' },
      })) },
    };
    mocks.get.mockResolvedValueOnce(ownerPage(parkedMetadata, [autoMsg]));
    mocks.handlers.wakeSleepingCodex('old-session');
    await vi.waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));
    expect(authorizeTaskManualWake).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();

    // 2. Manual message with declined authorization (e.g. revoked grant / cross-account / stale) must NOT wake.
    const manualMsg = {
      seq: 13,
      content: { t: 'encrypted', c: encodeBase64(encrypt(dataKey, 'dataKey', {
        role: 'user', content: { type: 'text', text: 'manual followup' }, meta: { sentFrom: 'ios' },
      })) },
    };
    authorizeTaskManualWake.mockResolvedValueOnce(null);
    mocks.get.mockResolvedValueOnce(ownerPage(parkedMetadata, [manualMsg]));
    mocks.handlers.wakeSleepingCodex('old-session');
    await vi.waitFor(() => expect(authorizeTaskManualWake).toHaveBeenCalledTimes(1));
    expect(authorizeTaskManualWake).toHaveBeenCalledWith('old-session', task, 12);
    expect(mocks.spawn).not.toHaveBeenCalled();

    // 3. Authorized manual wake spawns exactly once even with concurrent wake hints.
    authorizeTaskManualWake.mockResolvedValue({
      task: {
        directory: '/project',
        metadata: parkedMetadata,
        options: { agent: flavor, model: 'default', permissionMode: 'default', effort: '' },
        afterSeq: 12,
        grantID: task.grantID,
        workspace: { id: task.workspaceID, temporaryDirectory: '/tmp/task-tmp', port: 28901, idleSleep: true },
        beforeLaunch: vi.fn(async () => {}),
      },
      run: async <T>(fn: () => Promise<T>) => await fn(),
    });
    mocks.get.mockResolvedValue(ownerPage(parkedMetadata, [manualMsg]));
    const child = Object.assign(new EventEmitter(), { pid: 23456 });
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        mocks.get.mockResolvedValue(ownerPage({ ...parkedMetadata, hostPid: 23456, lifecycleState: 'running' }, [manualMsg]));
        void mocks.webhook('old-session', { ...parkedMetadata, hostPid: 23456, lifecycleState: 'running' }, codexEncryption, undefined, 12);
      });
      return child;
    });
    mocks.handlers.wakeSleepingCodex('old-session');
    mocks.handlers.wakeSleepingCodex('old-session');
    await vi.waitFor(() => expect(mocks.persisted['old-session'].codexSleep).toMatchObject({ phase: 'confirmed', dispatchPid: 23456, afterSeq: 12, task }));
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it('wakes a manually-slept session without codexSleep using HAPPY_RECONNECT_AFTER_SEQ and fresh context when native checkpoint is missing', async () => {
    await boot();
    const manualFallback = {
      ...fallback,
      seq: 37,
      metadata: {
        path: '/project',
        machineId: 'machine-1',
        flavor: 'agy',
        agyEngine: 'acp', agyAcpPermissionMode: 'bypassPermissions',
        dangerouslySkipPermissions: true,
        lifecycleState: 'sleeping',
        sleep: {
          applicable: true,
          reason: 'managed-task',
          manual: true,
          sleepingAt: 1700000000000,
          releaseState: 'released',
          nativeContinuity: 'fresh-context',
        },
      },
    };
    mocks.spawn.mockImplementationOnce((_args, options) => {
      const pid = 24680;
      queueMicrotask(() => mocks.webhook(options.env.HAPPY_RECONNECT_SESSION_ID, { ...manualFallback.metadata, hostPid: pid, lifecycleState: 'running' }, { ...manualFallback, encryptionKey: dataKey }));
      return Object.assign(new EventEmitter(), { pid });
    });
    mocks.get.mockResolvedValue({ data: { sessions: [{ id: 'manual-agy-session', metadata: encodeBase64(encrypt(dataKey, 'dataKey', manualFallback.metadata)) }] } });
    const res = await mocks.handlers.resumeSession('manual-agy-session', { fallback: manualFallback });
    expect(res).toMatchObject({ type: 'success', sessionId: 'manual-agy-session' });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    const [args, spawnOpts] = mocks.spawn.mock.calls[0];
    expect(args).toEqual(['agy', '--started-by', 'daemon', '--engine', 'acp', '--permission-mode', 'bypassPermissions']);
    expect(spawnOpts.env).toMatchObject({
      HAPPY_RECONNECT_SESSION_ID: 'manual-agy-session',
      HAPPY_RECONNECT_AFTER_SEQ: '37',
      HAPPY_WAKE_FRESH_CONTEXT: '1',
    });
  });

  it('manualSleepSession stops a tracked process once, coalesces concurrent requests, and reports already-exited cleanly', async () => {
    await boot();
    let alive = true;
    const child = Object.assign(new EventEmitter(), {
      pid: 31415,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn(),
    });
    vi.mocked(process.kill).mockImplementation((pid: number, sig?: string | number) => {
      if (sig === 0) {
        if (pid === 31415 && alive) return true;
        const err = new Error('ESRCH') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }
      if (pid === -31415 || pid === 31415) {
        alive = false;
        child.signalCode = 'SIGTERM';
        queueMicrotask(() => child.emit('exit', null, 'SIGTERM'));
      }
      return true;
    });
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => mocks.webhook('live-manual-session', { ...metadata, hostPid: 31415 }, { ...fallback, encryptionKey: dataKey }));
      return child;
    });
    await mocks.handlers.resumeSession('live-manual-session', { fallback });

    const [r1, r2] = await Promise.all([
      mocks.handlers.manualSleepSession('live-manual-session'),
      mocks.handlers.manualSleepSession('live-manual-session'),
    ]);
    expect(r1).toMatchObject({ success: true, releaseState: 'released', pid: 31415 });
    expect(r2).toEqual(r1);

    // Calling again after exit reports alreadyExited cleanly without killing anything else
    const r3 = await mocks.handlers.manualSleepSession('live-manual-session');
    expect(r3).toMatchObject({ success: true, releaseState: 'released', alreadyExited: true });
  });
});
