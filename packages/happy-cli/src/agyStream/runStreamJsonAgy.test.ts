import { spawn, type ChildProcess } from 'node:child_process';
import * as taskSleep from '@/daemon/taskIdleSleep';
import * as taskSleepProcesses from '@/codex/taskSleepProcesses';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@/agent/core';
import type { AgyStatusLineQuota } from './statusLine';

const mocks = vi.hoisted(() => {
  const metadata = { path: '/work/project', flavor: 'agy', summary: { text: 'AGY task', updatedAt: 1 }, automationTask: false };
  const rpcHandlers = new Map<string, (value?: any) => Promise<any>>();
  const listeners = new Set<(message: AgentMessage) => void>();
  const makeSession = (sessionId: string) => {
    let currentMetadata = { ...metadata };
    let agentState: any = { requests: {}, completedRequests: {} };
    return {
      sessionId,
      hasInput: (seq: number, id: string) => seq === 7 && id === 'input-7',
      getMetadata: vi.fn(() => currentMetadata),
      suppressNextArchiveSignal: vi.fn(),
      skipExistingMessages: vi.fn(),
      pauseMessageReception: vi.fn(),
      getAgentState: () => agentState,
      updateMetadata: vi.fn((update: any) => { currentMetadata = update(currentMetadata); }),
      updateAgentState: vi.fn((update: any) => { agentState = update(agentState); }),
      onUserMessage: vi.fn((_handler: (message: any) => Promise<void>) => {}),
      onFileEvent: vi.fn(),
      markUserMessageDelivered: vi.fn(),
      drainAttachmentsForUserMessage: vi.fn(async (): Promise<any[]> => []),
      keepAlive: vi.fn(),
      sendAgentMessage: vi.fn(),
      sendSessionProtocolMessage: vi.fn((_envelope: any) => {}),
      sendSessionEvent: vi.fn(),
      sendSessionDeath: vi.fn(),
      flush: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      rpcHandlerManager: {
        registerHandler: vi.fn((name: string, handler: any) => { rpcHandlers.set(name, handler); }),
      },
    };
  };
  const backend = {
    startSession: vi.fn(async () => ({})),
    getConversationId: vi.fn(() => undefined),
    sendPrompt: vi.fn(),
    cancel: vi.fn(),
    dispose: vi.fn(async () => {}),
    reset: vi.fn(),
    setPermissionMode: vi.fn(),
    setModel: vi.fn(),
    onMessage: vi.fn((listener: (message: AgentMessage) => void) => { listeners.add(listener); }),
    offMessage: vi.fn((listener: (message: AgentMessage) => void) => { listeners.delete(listener); }),
  };
  return {
    metadata, makeSession, rpcHandlers, listeners, backend,
    apiCreate: vi.fn<(...args: any[]) => Promise<any>>(),
    push: vi.fn<(...args: any[]) => any>(), post: vi.fn<(...args: any[]) => Promise<any>>(),
    reconnect: vi.fn<(...args: any[]) => any>(),
    readDeliveryCursor: vi.fn<() => number | null>(() => null),
    registerKill: vi.fn((_rpc: unknown, _handler: () => Promise<void>) => {}),
    createBackend: vi.fn<(...args: any[]) => any>(),
    prepareImages: vi.fn<(...args: any[]) => Promise<any>>(),
    quota: {
      loadFromFile: vi.fn(), getQuota: vi.fn<() => AgyStatusLineQuota | null>(() => null),
      hasQuota: vi.fn(() => false), updateFromUsageStatus: vi.fn(),
      subscribe: vi.fn((_callback: (quota: AgyStatusLineQuota) => void) => vi.fn()),
    },
  };
});

vi.mock('axios', () => ({ default: { post: mocks.post } }));
vi.mock('@/api/api', () => ({ ApiClient: { create: mocks.apiCreate } }));
vi.mock('@/persistence', () => ({ readSettings: vi.fn(async () => ({ machineId: 'machine-1' })) }));
vi.mock('@/claude/sessionDeliveryCursor', () => ({ ensureSessionDeliveryCursor: () => 0, readSessionDeliveryCursor: mocks.readDeliveryCursor }));
vi.mock('@/daemon/run', () => ({ initialMachineMetadata: {} }));
vi.mock('@/daemon/controlClient', () => ({ notifyDaemonSessionStarted: vi.fn(async () => ({})) }));
vi.mock('@/utils/createSessionMetadata', () => ({
  createSessionMetadata: vi.fn(() => ({ state: {}, metadata: { ...mocks.metadata } })),
}));
vi.mock('@/utils/setupOfflineReconnection', () => ({ setupOfflineReconnection: mocks.reconnect }));
vi.mock('@/claude/registerKillSessionHandler', () => ({ registerKillSessionHandler: mocks.registerKill }));
vi.mock('@/utils/serverConnectionErrors', () => ({ connectionState: { setBackend: vi.fn() } }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));
vi.mock('ink', () => ({ render: vi.fn() }));
vi.mock('@/ui/ink/AgyDisplay', () => ({ AgyDisplay: vi.fn() }));
vi.mock('./createAgyBackend', () => ({
  createAgyBackend: mocks.createBackend,
  shouldUseSdkEngine: (options: { forceEngine?: string }) => options.forceEngine === 'sdk',
}));
vi.mock('./discoverModels', async importOriginal => ({
  ...await importOriginal<typeof import('./discoverModels')>(),
  discoverAgyModels: vi.fn(async () => []),
  resolveAgyModelSelection: vi.fn(() => 'Gemini 3.8 Flash (High)'),
}));
vi.mock('./skills', () => ({
  discoverAgySkillsFilesystem: vi.fn(async () => []), getAgySkillCommandNames: vi.fn(() => []),
  fetchAgySkills: vi.fn(async () => ({ skills: [] })),
  formatAgySkillsMarkdown: vi.fn(() => 'Skills'), formatAgySkillsTerminal: vi.fn(),
}));
vi.mock('./usage', () => ({
  fetchAgyUsage: vi.fn(async () => ({})),
  formatAgyUsageMarkdown: vi.fn(() => 'Usage'), formatAgyUsageTerminal: vi.fn(),
}));
vi.mock('./statusLine', () => ({ AgyQuotaStore: { getInstance: () => mocks.quota } }));
vi.mock('./imageInput', () => ({
  detectSupportedImageType: () => 'image/png',
  prepareAgyImageAttachments: mocks.prepareImages,
  formatAgyPromptWithAttachments: vi.fn((text: string) => text),
}));

import { PushNotificationClient } from '@/api/pushNotifications';
import { runStreamJsonAgy, wslCommandGuidance } from './runStreamJsonAgy';
import { AgyTurnCancelledError } from './types';
import { AgyBackend, type SpawnFn } from './AgyBackend';
import { fetchAgyUsage } from './usage';
import { discoverAgyModels, resolveAgyModelSelection } from './discoverModels';
import * as conversationSummary from './conversationSummary';

it('limits terminal guidance to ordinary WSL prompts and preserves stdin-dependent commands', () => {
  expect(wslCommandGuidance('hello', '6.6-microsoft-standard-WSL2')).toContain('</dev/null');
  expect(wslCommandGuidance('hello', 'WSL')).toContain('Preserve input for pipes');
  expect(wslCommandGuidance('hello', '6.6-generic')).toBe('hello');
  expect(wslCommandGuidance(' /review this', 'WSL')).toBe(' /review this');
});

describe('AGY session push notifications', () => {
  let session: ReturnType<typeof mocks.makeSession>;
  let running: Promise<void> | undefined;
  let finishPrompt: (() => void) | undefined;

  const emit = (message: AgentMessage) => { for (const listener of mocks.listeners) listener(message); };
  const turnStatuses = () => session.sendSessionProtocolMessage.mock.calls
    .map(([envelope]) => envelope.ev)
    .filter((event) => event.t === 'turn-end')
    .map((event) => event.status);
  const holdPrompt = () => {
    mocks.backend.sendPrompt.mockImplementationOnce(async () => {
      emit({ type: 'status', status: 'running' });
      await new Promise<void>((resolve) => { finishPrompt = resolve; });
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    mocks.readDeliveryCursor.mockReset().mockReturnValue(null);
    mocks.listeners.clear();
    mocks.rpcHandlers.clear();
    session = mocks.makeSession('session-1');
    running = undefined;
    finishPrompt = undefined;
    mocks.reconnect.mockReturnValue({ session, reconnectionHandle: null });
    mocks.createBackend.mockReturnValue(mocks.backend);
    mocks.prepareImages.mockReset().mockResolvedValue({ savedFiles: [] });
    mocks.post.mockReset().mockResolvedValue({ data: { result: 'sent', tokens: 1 } });
    mocks.push.mockReset().mockReturnValue(new PushNotificationClient('test-auth', 'http://happy.test'));
    mocks.apiCreate.mockResolvedValue({
      getOrCreateMachine: vi.fn(async () => ({})),
      getOrCreateSession: vi.fn(async () => ({
        id: 'session-1', encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey',
        seq: 0, metadataVersion: 0, agentStateVersion: 0,
      })),
      push: mocks.push,
    });
    mocks.backend.sendPrompt.mockReset().mockImplementation(async () => {
      emit({ type: 'status', status: 'running' });
      emit({ type: 'model-output', textDelta: 'Done' });
      emit({ type: 'status', status: 'idle' });
    });
    mocks.backend.cancel.mockReset().mockImplementation(async () => { finishPrompt?.(); });
    mocks.quota.getQuota.mockReturnValue(null);
    mocks.quota.updateFromUsageStatus.mockReset();
    vi.mocked(fetchAgyUsage).mockResolvedValue({} as any);
  });

  afterEach(async () => {
    try {
      if (running) {
        const kill = mocks.registerKill.mock.calls[0]?.[1];
        await kill?.();
        await running;
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  async function start(forceEngine?: 'cli' | 'sdk') {
    running = runStreamJsonAgy({ credentials: {} as any, forceEngine });
    await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' }));
  }

  it.skipIf(process.platform === 'win32')('steers twice through the registered RPC within one AGY execution turn', async () => {
    vi.mocked(fs.existsSync).mockRestore();
    const dir = fs.mkdtempSync(join(tmpdir(), 'happy-agy-run-'));
    const peer = join(dir, 'agy');
    fs.writeFileSync(peer, '#!' + process.execPath + '\n' + fs.readFileSync(new URL('./fixtures/agy-acp-peer.cjs', import.meta.url), 'utf8'), { mode: 0o700 });
    vi.stubEnv('HAPPY_AGY_PATH', peer);
    vi.stubEnv('AGY_TEST_VERSION', '1.6.4');
    vi.stubEnv('AGY_TEST_JOURNAL', join(dir, 'peer.jsonl'));
    mocks.metadata.automationTask = true;
    try {
      running = runStreamJsonAgy({ credentials: {} as any, forceEngine: 'acp' });
      await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' }), { timeout: 4000 });
      expect(session.getMetadata()).toMatchObject({ dotSteerVersion: 1 });
      const rpc = mocks.rpcHandlers.get('dot-steer')!;
      const events = (type: string) => session.sendSessionProtocolMessage.mock.calls.map(([e]) => e).filter(e => e.ev.t === type);
      await session.onUserMessage.mock.calls[0][0]({ content: { text: 'handoff' }, meta: {}, seq: 7 });
      await vi.waitFor(() => expect(events('tool-call-start')).toHaveLength(1));
      const turnID = events('turn-start')[0].turn;
      const input = { version: 1, operation: 'steer', sessionID: session.sessionId, messageID: 'input-7',
        seq: 7, turnID, requestID: 'one', text: 'first' };
      expect(await rpc({ ...input, requestID: 'wrong', turnID: 'old' })).toMatchObject({ reason: 'steer_target_changed' });
      expect(await rpc({ ...input, requestID: 'stale', messageID: 'other' })).toMatchObject({ reason: 'steer_target_changed' });
      expect(await rpc(input)).toMatchObject({ state: 'delivered' });
      expect(await rpc(input)).toMatchObject({ state: 'delivered' });
      expect(turnStatuses()).toEqual([]);
      expect(await rpc({ ...input, requestID: 'two', text: 'second' })).toMatchObject({ state: 'delivered' });
      await vi.waitFor(() => expect(turnStatuses()).toHaveLength(1));
      expect(events('turn-start')).toHaveLength(1);
      expect(events('turn-end')[0].turn).toBe(turnID);
      expect(events('tool-call-start')).toHaveLength(1);
      expect(events('tool-call-end')).toHaveLength(1);
      expect(events('text').map(e => [e.turn, e.ev.textOffset, e.ev.text])).toEqual([
        [turnID, 0, 'earlier'], [turnID, 7, ' late'], [turnID, 0, 'combined'],
      ]);
      expect(session.markUserMessageDelivered).toHaveBeenCalledExactlyOnceWith(7);
      expect(await rpc({ ...input, requestID: 'late' })).toMatchObject({ reason: 'steer_target_changed' });
      expect(await rpc({ ...input, operation: 'receipt' })).toMatchObject({ state: 'delivered' });
      expect(fs.readFileSync(join(dir, 'peer.jsonl'), 'utf8').match(/session\/prompt/g)).toHaveLength(3);
    } finally {
      mocks.metadata.automationTask = false;
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux').each(['eof', 'ignore-term', 'unconfirmed'])(
    'bounds AGY sleep disposal with a real child (%s)', async mode => {
      const scope = { generation: 'agy-exit-' + process.pid };
      let child!: ChildProcess;
      vi.spyOn(taskSleep, 'backendIdleSleep').mockReturnValueOnce({
        scope, generation: scope.generation, policy: { applicable: true, reason: 'managed-task', idleMs: 100 },
      });
      // Simulate an approved handoff and run the actual runner shutdown path.
      vi.spyOn(taskSleep, 'createTaskIdleSleep').mockReturnValueOnce({
        closing: true, trySleep: async () => true, dispose() {}, cancelManual() {},
      } as unknown as ReturnType<typeof taskSleep.createTaskIdleSleep>);
      mocks.createBackend.mockImplementationOnce(options => new AgyBackend({ ...options,
        spawnFn: (() => child = spawn(process.execPath, ['-e', `
          if ('${mode}' === 'ignore-term') process.on('SIGTERM', () => {});
          process.stdin.resume();
          if ('${mode}' !== 'eof') setInterval(() => {}, 1000);
          console.log(JSON.stringify({event:'init',conversation_id:'original'}));
        `], { env: { HAPPY_SESSION_SLEEP_GENERATION: mode === 'unconfirmed' ? 'other' : scope.generation } })) as unknown as SpawnFn }));
      try {
        const dispose = runStreamJsonAgy({ credentials: {} as any, forceEngine: 'cli' });
        const deadline = new Promise<never>((_, reject) => setTimeout(() => reject(Error('dispose hung')), 8500).unref());
        if (mode === 'unconfirmed') {
          await expect(Promise.race([dispose, deadline])).rejects.toThrow('agy_sleep_exit_unconfirmed');
          expect(child.exitCode).toBeNull();
          expect(child.signalCode).toBeNull();
        } else {
          await Promise.race([dispose, deadline]);
          if (mode === 'eof') expect(child.exitCode).toBe(0);
          else expect(child.signalCode).toBe('SIGKILL');
        }
        expect(session.close).toHaveBeenCalledOnce();
      } finally { if (child?.exitCode === null && !child.signalCode) child.kill('SIGKILL'); }
    }, 12000);

  it('starts with a live native catalog model when the old default is unavailable', async () => {
    vi.mocked(discoverAgyModels).mockResolvedValueOnce([
      { code: 'Native model', value: 'Native model', slug: 'native-model', description: null },
    ]);
    vi.mocked(resolveAgyModelSelection).mockReturnValueOnce(undefined);
    await start('cli');
    expect(mocks.createBackend).toHaveBeenCalledWith(expect.objectContaining({ model: 'Native model', forceEngine: 'cli' }));
  });

  it('passes launch effort to the native model selector before constructing the backend', async () => {
    vi.mocked(resolveAgyModelSelection).mockReturnValueOnce('Gemini 3.8 Flash (Low)');
    running = runStreamJsonAgy({ credentials: {} as any, forceEngine: 'cli', model: 'Gemini 3.8 Flash', effort: 'low' });
    await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' }));
    expect(resolveAgyModelSelection).toHaveBeenCalledWith('Gemini 3.8 Flash', 'low', expect.any(Array));
    expect(mocks.createBackend).toHaveBeenCalledWith(expect.objectContaining({ model: 'Gemini 3.8 Flash (Low)' }));
  });

  it('clears the old archive state when the original AGY conversation reconnects', async () => {
    vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', 'session-1');
    vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
    vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_VARIANT', 'dataKey');
    try {
      await start();
      expect(session.suppressNextArchiveSignal).toHaveBeenCalledOnce();
      expect(session.getMetadata()).toMatchObject({ lifecycleState: 'running' });
      expect(mocks.reconnect.mock.calls[0][0].response).toMatchObject({ id: 'session-1', metadataVersion: -1 });
    } finally { vi.unstubAllEnvs(); }
  });

  it('refreshes quota for the popup without starting a turn or sending a message', async () => {
    const gemini = {
      name: 'Gemini',
      fiveHour: { percentage: 63, resetTime: '2026-12-08T05:11:40Z' },
      weekly: { percentage: 89, resetTime: '2026-12-14T09:33:52Z' },
    };
    mocks.quota.getQuota.mockReturnValue({ updatedAt: 1_700_000_000_000, gemini });
    vi.mocked(fetchAgyUsage).mockResolvedValue({
      source: 'agy-cli', models: [], email: 'first@example.test', state: 'ok',
      queriedAt: '2026-12-08T04:20:00.000Z',
      groups: { gemini },
    } as any);

    await start();
    const fetchCallsAtStartup = vi.mocked(fetchAgyUsage).mock.calls.length;
    session.updateAgentState.mockClear();

    const refresh = mocks.rpcHandlers.get('agy-usage-refresh');
    expect(refresh).toBeDefined();
    const result = await refresh!();

    expect(result).toMatchObject({
      state: 'ok',
      lastSuccessAt: Date.parse('2026-12-08T04:20:00.000Z'),
      retryAt: null,
    });
    expect(vi.mocked(fetchAgyUsage).mock.calls.length).toBe(fetchCallsAtStartup + 1);
    // A quota read is not a chat turn.
    expect(mocks.backend.sendPrompt).not.toHaveBeenCalled();
    expect(session.sendAgentMessage).not.toHaveBeenCalled();

    const update = session.updateAgentState.mock.calls.at(-1)?.[0];
    const state = update?.({ requests: {}, completedRequests: {} });
    expect(state?.usageLimits).toMatchObject({
      capturedAt: 1_700_000_000_000,
      refresh: { state: 'ok', lastSuccessAt: Date.parse('2026-12-08T04:20:00.000Z') },
    });
    expect(state?.usageLimits?.windows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'five_hour', resetsAt: Date.parse('2026-12-08T05:11:40Z') }),
      expect.objectContaining({ id: 'seven_day', resetsAt: Date.parse('2026-12-14T09:33:52Z') }),
    ]));
  });

  it('publishes a failed popup refresh without replacing the cached windows', async () => {
    const gemini = {
      name: 'Gemini',
      fiveHour: { percentage: 63, resetTime: '2026-12-08T05:11:40Z' },
      weekly: { percentage: 89, resetTime: '2026-12-14T09:33:52Z' },
    };
    mocks.quota.getQuota.mockReturnValue({ updatedAt: 1_700_000_000_000, gemini });
    vi.mocked(fetchAgyUsage).mockResolvedValue({
      source: 'none', models: [], state: 'rate_limited',
      queriedAt: '2026-12-08T04:20:00.000Z',
      retryAt: '2026-12-08T04:21:00.000Z',
      error: 'limited',
    } as any);

    await start();
    session.updateAgentState.mockClear();
    const result = await mocks.rpcHandlers.get('agy-usage-refresh')!();

    expect(result).toMatchObject({
      state: 'rate_limited',
      retryAt: Date.parse('2026-12-08T04:21:00.000Z'),
    });
    const state = session.updateAgentState.mock.calls.at(-1)?.[0]?.({ requests: {}, completedRequests: {} });
    expect(state?.usageLimits).toMatchObject({
      capturedAt: 1_700_000_000_000,
      refresh: {
        state: 'rate_limited',
        lastSuccessAt: Date.parse('2026-12-08T04:20:00.000Z'),
        retryAt: Date.parse('2026-12-08T04:21:00.000Z'),
      },
    });
    expect(state?.usageLimits?.windows).toHaveLength(2);
  });

  it.each([17, null])('uses the AGY delivery receipt or legacy history policy when reconnecting (%s)', async cursor => {
    vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', 'session-1');
    vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
    vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_VARIANT', 'dataKey');
    mocks.readDeliveryCursor.mockReturnValue(cursor);
    try {
      await start('cli');
      const { sessionOptions } = mocks.reconnect.mock.calls[0][0];
      expect(sessionOptions.initialReceivedSeq).toBe(cursor ?? undefined);
      expect(session.skipExistingMessages).toHaveBeenCalledTimes(cursor === null ? 1 : 0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  async function send(text: string) {
    const onMessage = session.onUserMessage.mock.calls[0][0];
    await onMessage({ content: { text }, meta: {} });
  }

  it('publishes deduplicated silence/recovery notices and never pushes done for print_timeout', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const timers = vi.spyOn(globalThis, 'setInterval');
    const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    const stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    const frame = (event: object) => stdout.emit('data', JSON.stringify(event) + '\n');
    const tool = (state: string) => frame({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool',
      state, tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'private-command' } } } });
    const child = Object.assign(new EventEmitter(), { stdout, stderr, killed: false,
      stdin: Object.assign(new EventEmitter(), { writable: true, write: vi.fn(), end: vi.fn() }), kill: vi.fn() });
    child.kill.mockImplementation(() => { child.killed = true; queueMicrotask(() => child.emit('close', 0)); return true; });
    mocks.createBackend.mockImplementationOnce(options => new AgyBackend({ ...options,
      spawnFn: (() => {
        queueMicrotask(() => frame({ event: 'init', conversation_id: 'long' }));
        return child;
      }) as unknown as SpawnFn,
    }));
    await start('cli');
    const tick = timers.mock.calls.find(([, ms]) => ms === 2000)![0] as () => void;
    const frames = () => session.sendSessionProtocolMessage.mock.calls.map(([e]) => e);
    const notices = () => frames().filter(e => e.ev.t === 'service' && e.ev.text).map(e => e.ev.text);
    await send('long');
    await vi.waitFor(() => expect(child.stdin.write).toHaveBeenCalledOnce());
    tool('ACTIVE');
    now = 119999;
    tick();
    tool('ACTIVE');
    stderr.emit('data', 'private-stderr');
    expect(notices()).toHaveLength(0);
    now++;
    tick();
    now += 3600000;
    tick();
    expect(notices()).toEqual([expect.stringContaining('等待 1 个工具')]);
    expect(turnStatuses()).toEqual([]);
    tool('DONE');
    now += 120000;
    tick();
    expect(notices()).toEqual([expect.any(String), expect.stringContaining('有新进展'), expect.stringContaining('等待模型')]);
    frame({ event: 'result', result: { status: 'SUCCESS', finished_reason: 'print_timeout' } });
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['partial']));
    now += 120000;
    tick();
    expect(notices()).toHaveLength(4);
    expect(notices().join('')).not.toContain('private-');
    expect(frames().find(e => e.ev.t === 'turn-end').ev.errorCode).toBe('agyPrintTimeout');
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.stdin.write).toHaveBeenCalledOnce();
    expect(mocks.post.mock.calls.map(([, body]) => body.data.kind)).toEqual(['permission']);
  });

  it('returns the actual result beyond the former one-hour limit and still honors abort', async () => {
    const formerLimitMs = 60 * 60_000;
    const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    const stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    const frame = (event: object) => stdout.emit('data', JSON.stringify(event) + '\n');
    const result = (response: string) => frame({ event: 'result', result: { status: 'SUCCESS', response } });
    const child = Object.assign(new EventEmitter(), { stdout, stderr, killed: false,
      stdin: Object.assign(new EventEmitter(), { writable: true, write: vi.fn(), end: vi.fn() }), kill: vi.fn() });
    child.kill.mockImplementation((signal: string) => {
      child.killed = true;
      queueMicrotask(() => child.emit('close', null, signal));
      return true;
    });
    mocks.createBackend.mockImplementationOnce(options => new AgyBackend({ ...options,
      spawnFn: ((_bin: string, args: readonly string[]) => {
        // The installed CLI can return partial output as a successful result at its print deadline.
        if (args[args.indexOf('--print-timeout') + 1] === '60m') {
          child.stdin.write.mockImplementationOnce(() => setTimeout(() => result('Partial output'), formerLimitMs));
        }
        queueMicrotask(() => frame({ event: 'init', conversation_id: 'native-long-turn' }));
        return child;
      }) as unknown as SpawnFn,
    }));
    await start('cli');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await send('Wait for background work');
      await vi.waitFor(() => expect(child.stdin.write).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(formerLimitMs + 1000);
      expect(turnStatuses()).toEqual([]);
      expect(child.kill).not.toHaveBeenCalled();
      expect(mocks.post).not.toHaveBeenCalled();

      const finalText = 'Background work finished';
      frame({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response',
        state: 'DONE', text_delta: finalText } });
      result(finalText);
      await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed']));
      const sent = session.sendSessionProtocolMessage.mock.calls.map(([envelope]) => envelope);
      const completed = sent.find(({ ev }) => ev.t === 'turn-end');
      expect(sent).toContainEqual(expect.objectContaining({ turn: completed.turn, ev: { t: 'text', text: finalText } }));
      expect(mocks.post).toHaveBeenCalledTimes(1);

      await send('Wait for a user abort');
      await vi.waitFor(() => expect(child.stdin.write).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(formerLimitMs + 1000);
      expect(turnStatuses()).toEqual(['completed']);
      await mocks.rpcHandlers.get('abort')!();
      await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed', 'cancelled']));
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      expect(mocks.post).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('carries native stdout through the real backend and runner into generation/wait usage envelopes', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    const stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    const child = Object.assign(new EventEmitter(), { stdout, stderr, killed: false,
      stdin: Object.assign(new EventEmitter(), { writable: true, write: vi.fn(), end: vi.fn() }), kill: vi.fn() });
    child.kill.mockImplementation(() => { child.killed = true; queueMicrotask(() => child.emit('close', 0)); return true; });
    child.stdin.write.mockImplementation(() => {
      queueMicrotask(() => {
        now = 8000;
        stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_index: 1,
          state: 'ACTIVE', step_type: 'agent_response', text_delta: 'First ' } }) + '\n');
        now = 10000;
        stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_index: 1,
          state: 'DONE', step_type: 'agent_response', text_delta: 'last', duration_seconds: 10,
          usage: { input_tokens: 500, output_tokens: 120, thinking_tokens: 20 } } }) + '\n');
        stdout.emit('data', '{"event":"result","result":{"status":"SUCCESS"}}\n');
      });
    });
    mocks.createBackend.mockImplementationOnce(options => new AgyBackend({ ...options,
      spawnFn: (() => {
        queueMicrotask(() => stdout.emit('data', '{"event":"init","conversation_id":"native-generation"}\n'));
        return child;
      }) as unknown as SpawnFn,
    }));
    await start('cli');
    await send('Controlled generation');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed']));
    const usage = session.sendSessionProtocolMessage.mock.calls.map(([e]) => e).filter(e => e.usage).at(-1)?.usage;
    expect(usage).toMatchObject({
      input_tokens: 500, output_tokens: 120,
      generation_tokens_per_second: 50, time_to_first_token_ms: 8000,
      generation_tokens_per_second_sample: { tokens: 100, duration_ms: 2000, requests: 1 },
    });
  });

  it('reports measured model speed, preserves it through statusline snapshots, and resets it for the next turn', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    mocks.backend.sendPrompt.mockImplementationOnce(async () => {
      now += 2000;
      emit({ type: 'token-count', agy_usage_scope: 'step', agy_step_index: 1, input_tokens: 500, output_tokens: 100,
        agy_step_type: 'agent_response', agy_step_state: 'DONE', duration_seconds: 2 });
      emit({ type: 'token-count', agy_usage_scope: 'session', input_tokens: 50000, output_tokens: 1100, duration_seconds: 2000 });
    });
    await start();
    mocks.createBackend.mock.calls[0][0].onConversationId('speed-conversation');
    await send('First task');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed']));
    const usageEnvelopes = () => session.sendSessionProtocolMessage.mock.calls
      .map(([envelope]) => envelope).filter((envelope) => envelope.usage);
    expect(usageEnvelopes().at(-1)).toMatchObject({
      ev: { t: 'service', text: '' }, usage: { input_tokens: 500, output_tokens: 100, output_tokens_per_second: 50,
        output_tokens_per_second_scope: 'model_request',
        output_tokens_per_second_sample: { tokens: 100, duration_ms: 2000, requests: 1 } },
    });
    expect(usageEnvelopes().at(-1)?.turn).toBeUndefined();

    const syncQuota = mocks.quota.subscribe.mock.calls[0][0];
    const quota = {
      updatedAt: Date.now(),
      contextWindow: { conversationId: 'speed-conversation', totalInputTokens: 500, totalOutputTokens: 100 },
    };
    syncQuota(quota);
    expect(usageEnvelopes().at(-1)?.usage.output_tokens_per_second).toBe(50);
    mocks.backend.sendPrompt.mockImplementationOnce(async () => {
      syncQuota(quota);
      emit({ type: 'token-count', input_tokens: 500 });
    });
    await send('Second task without output counts');
    await vi.waitFor(() => expect(turnStatuses()).toHaveLength(2));
    expect(usageEnvelopes().at(-1)?.usage.output_tokens_per_second).toBeUndefined();
  });

  it('preserves known context for summary-only turns and clears it with /clear', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    mocks.backend.sendPrompt.mockImplementationOnce(async () => {
      now += 2000;
      emit({ type: 'token-count', agy_usage_scope: 'step', agy_step_index: 1, input_tokens: 1100, output_tokens: 100,
        agy_step_type: 'agent_response', agy_step_state: 'DONE', duration_seconds: 2 });
      emit({ type: 'token-count', agy_usage_scope: 'session', input_tokens: 2100, output_tokens: 1100 });
    });
    await start();
    const usageEnvelopes = () => session.sendSessionProtocolMessage.mock.calls
      .map(([envelope]) => envelope).filter((envelope) => envelope.usage);
    await send('First');
    await vi.waitFor(() => expect(turnStatuses()).toHaveLength(1));
    expect(usageEnvelopes().at(-1)?.usage).toMatchObject({ input_tokens: 1100, output_tokens: 100, output_tokens_per_second: 50 });

    mocks.backend.sendPrompt.mockImplementationOnce(async () => {
      now += 2000;
      emit({ type: 'token-count', agy_usage_scope: 'session', input_tokens: 9000, output_tokens: 1200 });
    });
    await send('Summary only');
    await vi.waitFor(() => expect(turnStatuses()).toHaveLength(2));
    expect(usageEnvelopes().at(-1)?.usage).toMatchObject({ input_tokens: 1100, output_tokens: 100 });
    expect(usageEnvelopes().at(-1)?.usage.output_tokens_per_second).toBeUndefined();

    const readyCount = session.sendSessionEvent.mock.calls.length;
    await send('/clear');
    await vi.waitFor(() => expect(session.sendSessionEvent.mock.calls.length).toBeGreaterThan(readyCount));
    const count = usageEnvelopes().length;
    mocks.backend.sendPrompt.mockImplementationOnce(async () => {
      now += 2000;
      emit({ type: 'token-count', agy_usage_scope: 'session', input_tokens: 50000, output_tokens: 2000 });
    });
    await send('Unknown context after clear');
    await vi.waitFor(() => expect(turnStatuses()).toHaveLength(3));
    expect(usageEnvelopes()).toHaveLength(count);
  });

  it('keeps the latest statusline context when a partial turn ends without a result', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    await start();
    mocks.createBackend.mock.calls[0][0].onConversationId('partial-turn');
    const syncQuota = mocks.quota.subscribe.mock.calls[0][0];
    mocks.backend.sendPrompt.mockImplementationOnce(async () => {
      now += 1000;
      emit({ type: 'token-count', agy_usage_scope: 'step', agy_step_index: 1, input_tokens: 1000, output_tokens: 100,
        agy_step_type: 'agent_response', agy_step_state: 'DONE', duration_seconds: 2 });
      syncQuota({ updatedAt: Date.now(), contextWindow: {
        conversationId: 'partial-turn', totalInputTokens: 50000,
        currentUsage: { inputTokens: 2000, outputTokens: 100 },
      } });
      now += 1000;
      throw new Error('Connection dropped');
    });
    await send('Partial output');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['failed']));
    const envelopes = session.sendSessionProtocolMessage.mock.calls.map(([envelope]) => envelope).filter((envelope) => envelope.usage);
    expect(envelopes.at(-1)?.usage).toMatchObject({ input_tokens: 2000, output_tokens: 100, output_tokens_per_second: 50 });
  });

  it.each([undefined, 'cli', 'sdk'] as const)('sends one server-routed push per successful turn (engine %s)', async (engine) => {
    await start(engine);
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.createBackend).toHaveBeenCalledWith(expect.objectContaining({ forceEngine: engine ?? 'cli' }));

    await send('First task');
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post).toHaveBeenCalledWith(
      'http://happy.test/v1/sessions/session-1/push-event',
      expect.objectContaining({
        kind: 'done', title: "It's ready!", body: 'AGY task',
        data: expect.objectContaining({ sessionId: 'session-1', provider: 'agy', type: 'ready', url: '/session/session-1' }),
      }),
      expect.any(Object),
    );
    emit({ type: 'status', status: 'idle' });
    emit({ type: 'status', status: 'idle' });
    expect(mocks.post).toHaveBeenCalledTimes(1);

    await send('Second task');
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    expect(turnStatuses()).toEqual(['completed', 'completed']);
  });

  it('does not push for local /clear, /usage or /skills commands', async () => {
    await start();
    for (const command of ['/clear', '/usage', '/skills']) {
      const count = session.sendSessionEvent.mock.calls.length;
      await send(command);
      await vi.waitFor(() => expect(session.sendSessionEvent.mock.calls.length).toBeGreaterThan(count));
    }
    expect(mocks.backend.sendPrompt).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it.each(['read-only', 'safe-yolo'])('refuses a %s turn before handing input to stream-json', async permissionMode => {
    await start('cli');
    const onMessage = session.onUserMessage.mock.calls[0][0];
    await onMessage({ content: { text: 'Must stay restricted' }, meta: { permissionMode }, seq: 11 });
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['failed']));
    expect(mocks.backend.sendPrompt).not.toHaveBeenCalled();
    expect(mocks.backend.setPermissionMode).not.toHaveBeenCalled();
    expect(session.markUserMessageDelivered).toHaveBeenCalledWith(11);
    expect(session.sendSessionProtocolMessage).toHaveBeenCalledWith(expect.objectContaining({
      ev: expect.objectContaining({ t: 'service', text: expect.stringContaining(permissionMode) }),
    }));
    await onMessage({ content: { text: 'Normal input' }, meta: { permissionMode: 'default' }, seq: 12 });
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['failed', 'completed']));
    expect(mocks.backend.sendPrompt).toHaveBeenCalledOnce();
  });

  it('does not re-model or change permissions from a read-only command envelope', async () => {
    vi.mocked(resolveAgyModelSelection).mockImplementation((model?: string) => model);
    await start();
    const onMessage = session.onUserMessage.mock.calls[0][0];
    await onMessage({ content: { text: 'Real turn' }, meta: { model: 'Orchestrator (Neon)' } });
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed']));
    expect(mocks.backend.setModel).toHaveBeenCalledWith('Orchestrator (Neon)');
    expect((session.getMetadata() as { currentModelCode?: string }).currentModelCode).toBe('Orchestrator (Neon)');
    const usageCalls = vi.mocked(fetchAgyUsage).mock.calls.length;

    // Older app builds attached the account default to /usage and /skills.
    // Those commands answer without a model turn and must not switch the
    // session that is actually running.
    await onMessage({
      content: { text: '/usage' },
      meta: { model: 'Gemini 4 Hydrogen (XHigh)', permissionMode: 'bypassPermissions' },
    });
    await vi.waitFor(() => expect(fetchAgyUsage).toHaveBeenCalledTimes(usageCalls + 1));

    expect(mocks.backend.setModel).toHaveBeenCalledTimes(1);
    expect(mocks.backend.setPermissionMode).not.toHaveBeenCalled();
    expect((session.getMetadata() as { currentModelCode?: string }).currentModelCode).toBe('Orchestrator (Neon)');
  });

  it.each(['cli', 'sdk'] as const)('handles both queued /usage requests without discarding user input in %s mode', async (engine) => {
    vi.spyOn(mocks.quota, 'hasQuota').mockReturnValue(true);
    holdPrompt();
    await start(engine);
    await send('In progress');
    await vi.waitFor(() => expect(finishPrompt).toBeDefined());
    await send('/usage');
    await send('/review my changes');
    await send('/usage');
    finishPrompt!();

    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed', 'completed', 'completed', 'completed']));
    // Startup, one after each of the two model turns, and one per /usage.
    expect(fetchAgyUsage).toHaveBeenCalledTimes(5);
    expect(mocks.backend.sendPrompt.mock.calls.map(([, prompt]) => prompt)).toEqual(['In progress', '/review my changes']);
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it('publishes the native /usage result to the quota store', async () => {
    await start();
    // Startup already asked the native command once; the /usage query below
    // must not be mistaken for it.
    await vi.waitFor(() => expect(fetchAgyUsage).toHaveBeenCalledTimes(1));
    mocks.quota.updateFromUsageStatus.mockClear();

    const status = {
      source: 'agy-cli' as const,
      models: [],
      groups: {
        gemini: {
          name: 'Gemini',
          fiveHour: { remainingFraction: 0.44, percentage: 44 },
          weekly: { remainingFraction: 0.85, percentage: 85 },
        },
      },
      email: 'testuser@example.com',
      queriedAt: '2026-12-07T00:59:12.782Z',
    };
    vi.mocked(fetchAgyUsage).mockResolvedValueOnce(status);

    await send('/usage');
    await vi.waitFor(() => expect(mocks.quota.updateFromUsageStatus).toHaveBeenCalledWith(status));
  });

  it('does not announce failed or provider-cancelled turns, and can notify a later successful turn', async () => {
    mocks.backend.sendPrompt.mockRejectedValueOnce(new Error('Quota exceeded'));
    mocks.backend.sendPrompt.mockRejectedValueOnce(new AgyTurnCancelledError());
    await start();
    await send('Fail');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['failed']));
    await send('Cancel');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['failed', 'cancelled']));
    expect(mocks.post).not.toHaveBeenCalled();

    await send('Recover');
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(turnStatuses()).toEqual(['failed', 'cancelled', 'completed']);
  });

  it('does not announce completion if abort resolves the backend prompt successfully', async () => {
    holdPrompt();
    await start('sdk');
    await send('Long task');
    await vi.waitFor(() => expect(finishPrompt).toBeDefined());
    await mocks.rpcHandlers.get('abort')!();
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['cancelled']));
    expect(mocks.post).not.toHaveBeenCalled();

    await send('Next task');
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
  });

  it('pushes once for a real pending permission, preserving the approval RPC flow', async () => {
    holdPrompt();
    await start();
    await send('Run command');
    await vi.waitFor(() => expect(finishPrompt).toBeDefined());
    const tool = { type: 'tool-call', callId: 'tool-1', toolName: 'run_command', args: { CommandLine: 'ls' } } as const;
    emit(tool);
    emit(tool);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.post.mock.calls[0][1]).toMatchObject({
      kind: 'permission',
      data: { sessionId: 'session-1', provider: 'agy', requestId: 'tool-1', tool: 'run_command', type: 'permission_request' },
    });
    expect(session.getAgentState().requests['tool-1']).toBeDefined();
    await mocks.rpcHandlers.get('permission')!({ id: 'tool-1', approved: true });
    expect(session.getAgentState().requests['tool-1']).toBeUndefined();
    expect(session.getAgentState().completedRequests['tool-1'].status).toBe('approved');
    finishPrompt!();
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    expect(mocks.post.mock.calls[1][1].kind).toBe('done');
  });

  it('does not start or announce a task aborted while its images are being prepared', async () => {
    let finishImages: ((result: { savedFiles: string[] }) => void) | undefined;
    mocks.prepareImages.mockImplementationOnce(() => new Promise((resolve) => { finishImages = resolve; }));
    session.drainAttachmentsForUserMessage.mockResolvedValueOnce([{ name: 'image.png' }]);
    await start();
    await send('Check image');
    await vi.waitFor(() => expect(finishImages).toBeDefined());
    await mocks.rpcHandlers.get('abort')!();
    finishImages!({ savedFiles: ['/tmp/image.png'] });

    await send('Next task');
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.backend.sendPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.backend.sendPrompt.mock.calls[0][1]).toBe('Next task');
    expect(turnStatuses()).toEqual(['completed']);
  });

  it('uses the current session and title after an offline session swap', async () => {
    await start();
    const replacement = mocks.makeSession('session/new');
    replacement.updateMetadata((value: any) => ({ ...value, summary: { text: 'New title', updatedAt: 2 } }));
    mocks.reconnect.mock.calls[0][0].onSessionSwap(replacement);
    await send('A task after reconnect');
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][0]).toBe('http://happy.test/v1/sessions/session%2Fnew/push-event');
    expect(mocks.post.mock.calls[0][1]).toMatchObject({
      body: 'New title', data: { sessionId: 'session/new', url: '/session/session%2Fnew' },
    });
    emit({ type: 'tool-call', callId: 'new-tool', toolName: 'run_command', args: {} });
    expect(mocks.post.mock.calls[1][1]).toMatchObject({
      kind: 'permission', body: 'New title', data: { sessionId: 'session/new', requestId: 'new-tool' },
    });
    await mocks.rpcHandlers.get('permission')!({ id: 'new-tool', approved: false, decision: 'denied' });
  });

  it('keeps the turn completed when push delivery or push client setup fails', async () => {
    mocks.post.mockRejectedValueOnce(new Error('Push network unavailable'));
    await start();
    await send('First task');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed']));
    mocks.push.mockImplementationOnce(() => { throw new Error('Push client unavailable'); });
    await send('Second task');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed', 'completed']));
  });

  it('synchronizes model-generated title on conversation confirmation and schedules post-turn sync', async () => {
    const readSpy = vi.spyOn(conversationSummary, 'readAgyConversationTitle')
      .mockReturnValue('Model-Generated Task Title');
    const scheduleSpy = vi.spyOn(conversationSummary, 'scheduleAgyTitleSync')
      .mockReturnValue(() => {});

    await start();
    mocks.createBackend.mock.calls[0][0].onConversationId('cid-with-title');

    expect(session.updateMetadata).toHaveBeenCalledWith(expect.any(Function));
    const updater = session.updateMetadata.mock.calls.at(-1)![0];
    const updated = updater({ summary: { text: 'Old title', updatedAt: 0 } });
    expect(updated.summary.text).toBe('Model-Generated Task Title');

    await send('New user turn');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed']));
    expect(scheduleSpy).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'cid-with-title',
    }));

    readSpy.mockRestore();
    scheduleSpy.mockRestore();
  });

  it('handles forced manual sleep during an active turn without overwriting sleeping metadata to archived', async () => {
    let finishTurn!: () => void;
    mocks.backend.sendPrompt.mockImplementationOnce(() => new Promise<void>(resolve => { finishTurn = resolve; }));
    mocks.backend.cancel.mockImplementationOnce(async () => { finishTurn?.(); });
    await start();
    await send('Long running task');
    await vi.waitFor(() => expect(mocks.backend.sendPrompt).toHaveBeenCalledTimes(1));

    const sleepRes = await mocks.rpcHandlers.get('sleepSession')!({ force: true, interrupted: true });
    expect(sleepRes).toMatchObject({ success: true, status: 'sleeping', forced: true, interrupted: true });
    expect(mocks.backend.cancel).toHaveBeenCalled();

    await running;
    const finalMeta = session.getMetadata() as Record<string, any>;
    expect(finalMeta.lifecycleState).toBe('sleeping');
    expect(finalMeta.sleep).toMatchObject({
      manual: true,
      interrupted: true,
      releaseState: 'released',
    });
    expect(session.sendSessionDeath).toHaveBeenCalledWith(true);
  });

  it('wakes into a fresh native context with clear notice when HAPPY_WAKE_FRESH_CONTEXT=1', async () => {
    vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', 'session-1');
    vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_VARIANT', 'dataKey');
    vi.stubEnv('HAPPY_WAKE_FRESH_CONTEXT', '1');
    try {
      await start();
      const notices = session.sendSessionEvent.mock.calls.filter(([event]) => event.type === 'message');
      expect(notices).toEqual([[{ type: 'message', message: expect.stringContaining('新的原生上下文') }]]);
      expect((session.getMetadata() as Record<string, any>).lifecycleState).toBe('running');
      await send('Continue in same Happy session');
      await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed']));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps sleeping blocked while a pending AGY tool is still running, then sleeps once transcript confirms exit', async () => {
    const scope = { generation: 'agy-pending-reconcile-' + process.pid };
    let capturedIsIdle!: () => boolean;
    let capturedNativeReady!: (id: string) => Promise<unknown>;
    let shouldResolveSleep = false;
    let triggerCheck!: () => void;

    vi.spyOn(taskSleep, 'backendIdleSleep').mockReturnValueOnce({
      scope, generation: scope.generation, policy: { applicable: true, reason: 'managed-task', idleMs: 100 },
    });
    vi.spyOn(taskSleep, 'createTaskIdleSleep').mockReturnValueOnce({
      closing: false,
      trySleep: async (isIdle: () => boolean, nativeReady: (id: string) => Promise<unknown>) => {
        capturedIsIdle = isIdle;
        capturedNativeReady = nativeReady;
        return shouldResolveSleep;
      },
      waitSignal: (signal: AbortSignal) => {
        const controller = new AbortController();
        triggerCheck = () => controller.abort();
        return AbortSignal.any([signal, controller.signal]);
      },
      completed: vi.fn(),
      settledWithoutCheckpoint: vi.fn(),
      received: vi.fn(),
      dispose: vi.fn(),
      cancelManual: vi.fn(),
    } as unknown as ReturnType<typeof taskSleep.createTaskIdleSleep>);
    const processProbe = vi.spyOn(taskSleepProcesses, 'taskBackendIdle');

    const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    const stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    const child = Object.assign(new EventEmitter(), {
      pid: 99999,
      stdout,
      stderr,
      killed: false,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: Object.assign(new EventEmitter(), { writable: true, write: vi.fn(), end: vi.fn() }),
      kill: vi.fn(),
    });
    child.kill.mockImplementation(() => {
      child.killed = true;
      child.exitCode = 0;
      queueMicrotask(() => child.emit('close', 0));
      return true;
    });

    const cid = '0e171791-7f86-4850-9883-aae6025a0a41';
    let backendInstance!: AgyBackend;
    mocks.createBackend.mockImplementationOnce(options => {
      backendInstance = new AgyBackend({
        ...options,
        spawnFn: (() => {
          queueMicrotask(() => stdout.emit('data', JSON.stringify({ event: 'init', conversation_id: cid }) + '\n'));
          return child;
        }) as unknown as SpawnFn,
      });
      vi.spyOn(backendInstance, 'hasSavedConversation').mockResolvedValue(true);
      return backendInstance;
    });
    const reconcileSpy = vi.spyOn(AgyBackend.prototype, 'reconcilePendingTools').mockResolvedValue(0);

    await start('cli');
    // Start a turn that ends with agyToolsPending (step 131 unclosed)
    await send('launch background task');
    await vi.waitFor(() => expect(child.stdin.write).toHaveBeenCalledOnce());
    // While the turn is actively running, isIdle must be false (never sleep mid-turn or long tool call)
    expect(capturedIsIdle()).toBe(false);

    stdout.emit('data', JSON.stringify({
      event: 'step_update',
      step_update: { conversation_id: cid, step_index: 131, step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command' },
    }) + '\n');
    stdout.emit('data', JSON.stringify({
      event: 'result',
      result: { conversation_id: cid, status: 'SUCCESS', response: 'started' },
    }) + '\n');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['partial']));
    expect(backendInstance.hasPendingTools()).toBe(true);
    // Residual pending tool marker must not spin isIdle()=false forever
    expect(capturedIsIdle()).toBe(true);

    // Real lingering child process blocks sleep with detached-task-process
    processProbe.mockResolvedValueOnce({ idle: false, reason: 'detached-task-process', pid: 123456 });
    expect(await capturedNativeReady(cid)).toEqual({ idle: false, reason: 'detached-task-process', pid: 123456 });

    // No lingering child process, but transcript still shows task running -> blocks as native-work
    processProbe.mockResolvedValueOnce({ idle: true });
    expect(await capturedNativeReady(cid)).toBe('native-work');
    expect(reconcileSpy).toHaveBeenCalledTimes(1);

    // Transcript confirms task-131 finished -> releases marker and permits sleep
    reconcileSpy.mockImplementationOnce(async () => {
      // Simulate release of step 131 without emitting a synthetic tool-result
      const parser = (backendInstance as any).liveParsers.get(child);
      return parser.releaseConfirmedEndedTools([131]);
    });
    processProbe.mockResolvedValueOnce({ idle: true });
    expect(await capturedNativeReady(cid)).toBe(true);
    expect(backendInstance.hasPendingTools()).toBe(false);
    expect(backendInstance.getConversationId()).toBe(cid);

    // Concurrent incoming message blocks sleep immediately (Wait: isIdle checks messageQueue; here check clean exit)
    shouldResolveSleep = true;
    triggerCheck();
    await running;
    running = undefined;
    expect(reconcileSpy).toHaveBeenCalledTimes(2);
  });
});
