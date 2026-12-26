import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    getConversationId: vi.fn(() => 'cid-with-title'),
    config: {},
    isBusy: vi.fn(() => false),
    hasPendingTools: vi.fn(() => false),
    sendTurn: vi.fn(),
    cancel: vi.fn(),
    dispose: vi.fn(async () => {}),
    reset: vi.fn(),
    setPermissionMode: vi.fn(),
    setModelSelection: vi.fn(),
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
vi.mock('./AgyAcpBackend', () => ({ AgyAcpBackend: class {
  constructor(options: unknown) { return mocks.createBackend(options); }
} }));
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
}));

import { PushNotificationClient } from '@/api/pushNotifications';
import { runAgy } from './runAgy';
import { AgyTurnCancelledError } from './types';
import { fetchAgyUsage } from './usage';
import * as conversationSummary from './conversationSummary';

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
    mocks.backend.sendTurn.mockImplementationOnce(async () => {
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
    mocks.backend.sendTurn.mockReset().mockImplementation(async () => {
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

  async function start(resumeConversationId?: string) {
    running = runAgy({ credentials: {} as any, resumeConversationId, permissionMode: 'default' });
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
      const real = await vi.importActual<typeof import('./AgyAcpBackend')>('./AgyAcpBackend');
      mocks.createBackend.mockImplementationOnce(opts => new real.AgyAcpBackend(opts));
      running = runAgy({ credentials: {} as any });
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

  it.each(['read-only', 'safe-yolo'] as const)('rejects unsupported %s launches before starting AGY', async permissionMode => {
    await expect(runAgy({ credentials: {} as any, permissionMode })).rejects.toThrow(permissionMode);
    expect(mocks.createBackend).not.toHaveBeenCalled();
  });

  it('never guesses the saved permission mode on a raw ACP resume', async () => {
    await expect(runAgy({ credentials: {} as any, resumeConversationId: 'cid' })).rejects.toThrow('saved permission mode');
    expect(mocks.createBackend).not.toHaveBeenCalled();
  });

  it('uses ACP for ordinary sessions and never retries a failed launch with another engine', async () => {
    mocks.backend.startSession.mockRejectedValueOnce(new Error('Unsupported AGY ACP server'));
    await expect(runAgy({ credentials: {} as any, model: 'gemini-4-neon', effort: 'low' })).rejects.toThrow('Unsupported AGY ACP');
    expect(mocks.createBackend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model: 'gemini-4-neon', effort: 'low', permissionMode: 'default',
    }));
  });

  it('clears the old archive state when the original AGY conversation reconnects', async () => {
    vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', 'session-1');
    vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
    vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_VARIANT', 'dataKey');
    try {
      await start('cid-with-title');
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
    expect(mocks.backend.sendTurn).not.toHaveBeenCalled();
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
      await start('cid-with-title');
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

  it('sends one server-routed push per successful ACP turn', async () => {
    await start();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(session.getMetadata()).toMatchObject({ agyEngine: 'acp', agyAcpSessionId: 'cid-with-title' });
    expect(mocks.rpcHandlers.has('dot-steer')).toBe(false);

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
    expect(mocks.backend.sendTurn).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it.each(['read-only', 'safe-yolo'])('refuses a %s turn before handing input to ACP', async permissionMode => {
    await start();
    const onMessage = session.onUserMessage.mock.calls[0][0];
    await onMessage({ content: { text: 'Must stay restricted' }, meta: { permissionMode }, seq: 11 });
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['failed']));
    expect(mocks.backend.sendTurn).not.toHaveBeenCalled();
    expect(mocks.backend.setPermissionMode).not.toHaveBeenCalled();
    expect(session.markUserMessageDelivered).toHaveBeenCalledWith(11);
    expect(session.sendSessionProtocolMessage).toHaveBeenCalledWith(expect.objectContaining({
      ev: expect.objectContaining({ t: 'service', text: expect.stringContaining(permissionMode) }),
    }));
    await onMessage({ content: { text: 'Normal input' }, meta: { permissionMode: 'default' }, seq: 12 });
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['failed', 'completed']));
    expect(mocks.backend.sendTurn).toHaveBeenCalledOnce();
  });

  it('does not re-model or change permissions from a read-only command envelope', async () => {
    await start();
    const onMessage = session.onUserMessage.mock.calls[0][0];
    await onMessage({ content: { text: 'Real turn' }, meta: { model: 'Orchestrator (Neon)' } });
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed']));
    expect(mocks.backend.setModelSelection).toHaveBeenCalledWith('Orchestrator (Neon)', undefined);
    const usageCalls = vi.mocked(fetchAgyUsage).mock.calls.length;

    // Older app builds attached the account default to /usage and /skills.
    // Those commands answer without a model turn and must not switch the
    // session that is actually running.
    await onMessage({
      content: { text: '/usage' },
      meta: { model: 'Gemini 4 Hydrogen (XHigh)', permissionMode: 'bypassPermissions' },
    });
    await vi.waitFor(() => expect(fetchAgyUsage).toHaveBeenCalledTimes(usageCalls + 1));

    expect(mocks.backend.setModelSelection).toHaveBeenCalledTimes(1);
    expect(mocks.backend.setPermissionMode).not.toHaveBeenCalled();
  });

  it('handles both queued /usage requests without discarding user input', async () => {
    vi.spyOn(mocks.quota, 'hasQuota').mockReturnValue(true);
    holdPrompt();
    await start();
    await send('In progress');
    await vi.waitFor(() => expect(finishPrompt).toBeDefined());
    await send('/usage');
    await send('/review my changes');
    await send('/usage');
    finishPrompt!();

    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed', 'completed', 'completed', 'completed']));
    // Startup, one after each of the two model turns, and one per /usage.
    expect(fetchAgyUsage).toHaveBeenCalledTimes(5);
    expect(mocks.backend.sendTurn.mock.calls.map(([prompt]) => prompt)).toEqual(['In progress', '/review my changes']);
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
    mocks.backend.sendTurn.mockRejectedValueOnce(new Error('Quota exceeded'));
    mocks.backend.sendTurn.mockRejectedValueOnce(new AgyTurnCancelledError());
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
    await start();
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
    const handler = mocks.createBackend.mock.calls[0][0].permissionHandler;
    const approval = handler.handleToolCall('tool-1', 'run_command', { CommandLine: 'ls' });
    const duplicate = handler.handleToolCall('tool-1', 'run_command', { CommandLine: 'ls' });
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.post.mock.calls[0][1]).toMatchObject({
      kind: 'permission',
      data: { sessionId: 'session-1', provider: 'agy', requestId: 'tool-1', tool: 'run_command', type: 'permission_request' },
    });
    expect(session.getAgentState().requests['tool-1']).toBeDefined();
    await mocks.rpcHandlers.get('permission')!({ id: 'tool-1', approved: true });
    await Promise.all([approval, duplicate]);
    expect(session.getAgentState().requests['tool-1']).toBeUndefined();
    expect(session.getAgentState().completedRequests['tool-1'].status).toBe('approved');
    finishPrompt!();
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    expect(mocks.post.mock.calls[1][1].kind).toBe('done');
  });

  it('passes images as ACP content alongside the original text', async () => {
    const image = { name: 'image.png', data: 'aW1hZ2U=', mimeType: 'image/png' };
    session.drainAttachmentsForUserMessage.mockResolvedValueOnce([image]);
    await start();
    await send('Check image');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed']));
    expect(mocks.backend.sendTurn.mock.calls[0].slice(0, 2)).toEqual(['Check image', [image]]);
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
    const approval = mocks.createBackend.mock.calls[0][0].permissionHandler.handleToolCall('new-tool', 'run_command', {});
    expect(mocks.post.mock.calls[1][1]).toMatchObject({
      kind: 'permission', body: 'New title', data: { sessionId: 'session/new', requestId: 'new-tool' },
    });
    await mocks.rpcHandlers.get('permission')!({ id: 'new-tool', approved: false, decision: 'denied' });
    await approval;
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

  it('schedules post-turn title sync with the confirmed ACP identity', async () => {
    const scheduleSpy = vi.spyOn(conversationSummary, 'scheduleAgyTitleSync').mockReturnValue(() => {});
    await start();

    await send('New user turn');
    await vi.waitFor(() => expect(turnStatuses()).toEqual(['completed']));
    expect(scheduleSpy).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'cid-with-title',
    }));

    scheduleSpy.mockRestore();
  });

  it('handles forced manual sleep during an active turn without overwriting sleeping metadata to archived', async () => {
    let finishTurn!: () => void;
    mocks.backend.sendTurn.mockImplementationOnce(() => new Promise<void>(resolve => { finishTurn = resolve; }));
    mocks.backend.cancel.mockImplementationOnce(async () => { finishTurn?.(); });
    await start();
    await send('Long running task');
    await vi.waitFor(() => expect(mocks.backend.sendTurn).toHaveBeenCalledTimes(1));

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
});
