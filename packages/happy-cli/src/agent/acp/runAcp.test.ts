import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const sessionHandlers = new Map<string, (params: any) => Promise<any> | any>();
  let userMessageHandler: ((message: any) => void) | null = null;
  let killHandler: (() => Promise<void>) | null = null;

  const mockSession = {
    onUserMessage: vi.fn((handler: (message: any) => void) => {
      userMessageHandler = handler;
    }),
    keepAlive: vi.fn(),
    sendSessionProtocolMessage: vi.fn(),
    sendSessionEvent: vi.fn(),
    updateMetadata: vi.fn(),
    sendSessionDeath: vi.fn(),
    flush: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    updateAgentState: vi.fn((handler: (state: Record<string, unknown>) => Record<string, unknown>) => {
      handler({});
    }),
    getMetadata: vi.fn(() => null),
    markUserMessageDelivered: vi.fn(),
    suppressNextArchiveSignal: vi.fn(),
    rpcHandlerManager: {
      registerHandler: vi.fn((name: string, handler: (params: any) => Promise<any> | any) => {
        sessionHandlers.set(name, handler);
      }),
    },
  };

  const backendState = {
    listeners: [] as Array<(message: any) => void>,
    prompts: [] as Array<{ sessionId: string; prompt: string }>,
    setConfigOptionCalls: [] as Array<{ configId: string; value: string }>,
    setConfigOptionResult: true,
    setModeCalls: [] as string[],
    setModelCalls: [] as string[],
    startSessionMessages: [] as any[],
    sendPromptError: null as Error | null,
    sendPromptStatusErrorDetail: null as string | null,
    startSessionCalls: 0,
    cancelCalls: [] as string[],
    disposeCalls: 0,
    hangPrompt: false,
    hangPromptResolve: null as (() => void) | null,
    hangPromptReject: null as ((error: Error) => void) | null,
    constructorArgs: null as any,
  };

  return {
    mockReadSettings: vi.fn(async () => ({ machineId: 'machine-1', sandboxConfig: undefined })),
    mockApiCreate: vi.fn(),
    mockGetOrCreateMachine: vi.fn(async () => ({})),
    mockGetOrCreateSession: vi.fn(async () => ({ id: 'session-1' })),
    mockSetupOfflineReconnection: vi.fn(),
    mockNotifyDaemonSessionStarted: vi.fn(async () => ({ error: null })),
    mockStartHappyServer: vi.fn(),
    mockProjectPath: vi.fn(() => '/tmp/happy'),
    mockSetBackend: vi.fn(),
    mockKillRegister: vi.fn((_rpc: unknown, handler: () => Promise<void>) => {
      killHandler = handler;
    }),
    mockLoggerDebug: vi.fn(),
    mockConsoleLog: vi.spyOn(console, 'log').mockImplementation(() => {}),
    sessionHandlers,
    getUserMessageHandler: () => userMessageHandler,
    setUserMessageHandler: (handler: ((message: any) => void) | null) => {
      userMessageHandler = handler;
    },
    getKillHandler: () => killHandler,
    setKillHandler: (handler: (() => Promise<void>) | null) => {
      killHandler = handler;
    },
    mockSession,
    backendState,
  };
});

vi.mock('@/persistence', async () => {
  const actual = await vi.importActual<typeof import('@/persistence')>('@/persistence');
  return {
    ...actual,
    readSettings: mocks.mockReadSettings,
  };
});

vi.mock('@/api/api', () => ({
  ApiClient: {
    create: mocks.mockApiCreate,
  },
}));

vi.mock('@/daemon/run', () => ({
  initialMachineMetadata: { host: 'host', platform: 'darwin', happyCliVersion: 'test', homeDir: '/tmp', happyHomeDir: '/tmp/.happy', happyLibDir: '/tmp/happy' },
}));

vi.mock('@/utils/setupOfflineReconnection', () => ({
  setupOfflineReconnection: mocks.mockSetupOfflineReconnection,
}));

vi.mock('@/daemon/controlClient', () => ({
  notifyDaemonSessionStarted: mocks.mockNotifyDaemonSessionStarted,
}));

vi.mock('@/claude/registerKillSessionHandler', () => ({
  registerKillSessionHandler: mocks.mockKillRegister,
}));

vi.mock('@/claude/utils/startHappyServer', () => ({
  startHappyServer: mocks.mockStartHappyServer,
}));

vi.mock('@/projectPath', () => ({
  projectPath: mocks.mockProjectPath,
}));

vi.mock('@/utils/serverConnectionErrors', () => ({
  connectionState: {
    setBackend: mocks.mockSetBackend,
  },
}));

vi.mock('@/ui/logger', () => ({
  logger: {
    debug: mocks.mockLoggerDebug,
  },
}));

vi.mock('./AcpBackend', () => ({
  USER_CANCELLED_DETAIL: 'Cancelled by user',
  AcpBackend: class MockAcpBackend {
    constructor(args: any) {
      mocks.backendState.constructorArgs = args;
    }

    onMessage(handler: (message: any) => void) {
      mocks.backendState.listeners.push(handler);
    }

    offMessage(handler: (message: any) => void) {
      mocks.backendState.listeners = mocks.backendState.listeners.filter((item) => item !== handler);
    }

    async startSession() {
      mocks.backendState.startSessionCalls += 1;
      for (const message of mocks.backendState.startSessionMessages) {
        for (const listener of mocks.backendState.listeners) {
          listener(message);
        }
      }
      return { sessionId: 'acp-session-1' };
    }

    async sendPrompt(sessionId: string, prompt: string) {
      mocks.backendState.prompts.push({ sessionId, prompt });
      if (mocks.backendState.sendPromptError) {
        throw mocks.backendState.sendPromptError;
      }
      if (mocks.backendState.sendPromptStatusErrorDetail) {
        for (const listener of mocks.backendState.listeners) {
          listener({ type: 'status', status: 'error', detail: mocks.backendState.sendPromptStatusErrorDetail });
        }
        return;
      }
      if (mocks.backendState.hangPrompt) {
        return new Promise<void>((resolve, reject) => {
          mocks.backendState.hangPromptResolve = resolve;
          mocks.backendState.hangPromptReject = reject;
        });
      }
      for (const listener of mocks.backendState.listeners) {
        listener({ type: 'status', status: 'running' });
        listener({ type: 'model-output', textDelta: 'hello' });
        listener({ type: 'tool-call', toolName: 'ReadFile', args: { path: 'README.md' }, callId: 'tool-1' });
        listener({ type: 'tool-result', toolName: 'ReadFile', result: { ok: true }, callId: 'tool-1' });
        listener({ type: 'status', status: 'idle' });
      }
    }

    async setSessionConfigOption(configId: string, value: string) {
      mocks.backendState.setConfigOptionCalls.push({ configId, value });
      return mocks.backendState.setConfigOptionResult;
    }

    async setSessionMode(modeId: string) {
      mocks.backendState.setModeCalls.push(modeId);
      return true;
    }

    async setSessionModel(modelId: string) {
      mocks.backendState.setModelCalls.push(modelId);
      return true;
    }

    async cancel(sessionId: string) {
      mocks.backendState.cancelCalls.push(sessionId);
      for (const listener of mocks.backendState.listeners) {
        listener({ type: 'status', status: 'stopped', detail: 'Cancelled by user' });
      }
    }

    async dispose() {
      mocks.backendState.disposeCalls += 1;
    }
  },
}));

import { runAcp } from './runAcp';
import { DefaultTransport } from '@/agent/transport/DefaultTransport';

describe('runAcp', () => {
  const stripAnsi = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, '');
  const stripLogPrefix = (line: string) => stripAnsi(line).replace(/^\[\d{2}:\d{2}\] /, '');
  const consoleLines = () => mocks.mockConsoleLog.mock.calls
    .map((args) => args.map((arg) => String(arg)).join(' '))
    .map(stripLogPrefix);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessionHandlers.clear();
    mocks.setUserMessageHandler(null);
    mocks.setKillHandler(null);
    mocks.backendState.listeners = [];
    mocks.backendState.prompts = [];
    mocks.backendState.setConfigOptionCalls = [];
    mocks.backendState.setConfigOptionResult = true;
    mocks.backendState.setModeCalls = [];
    mocks.backendState.setModelCalls = [];
    mocks.backendState.startSessionMessages = [];
    mocks.backendState.sendPromptError = null;
    mocks.backendState.sendPromptStatusErrorDetail = null;
    mocks.backendState.startSessionCalls = 0;
    mocks.backendState.cancelCalls = [];
    mocks.backendState.disposeCalls = 0;
    mocks.backendState.hangPrompt = false;
    mocks.backendState.hangPromptResolve = null;
    mocks.backendState.hangPromptReject = null;
    mocks.backendState.constructorArgs = null;

    mocks.mockApiCreate.mockResolvedValue({
      push: () => ({ sendSessionNotification: vi.fn() }),
      getOrCreateMachine: mocks.mockGetOrCreateMachine,
      getOrCreateSession: mocks.mockGetOrCreateSession,
      sessionSyncClient: vi.fn(() => mocks.mockSession),
    });
    mocks.mockSetupOfflineReconnection.mockImplementation(() => ({
      session: mocks.mockSession,
      reconnectionHandle: { cancel: vi.fn() },
      isOffline: false,
    }));
    mocks.mockStartHappyServer.mockResolvedValue({
      url: 'http://127.0.0.1:9876',
      stop: vi.fn(),
    });
  });

  it('wires backend messages through mapper into session envelopes', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['--acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Build a test plan' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.constructorArgs.command).toBe('opencode');
    expect(mocks.backendState.constructorArgs.args).toEqual(['--acp']);
    // The first prompt carries the change-title instruction after the user's
    // message, wrapped in the happy-system sentinel (see the dedicated test).
    expect(mocks.backendState.prompts[0].sessionId).toBe('acp-session-1');
    expect(mocks.backendState.prompts[0].prompt).toMatch(
      /^Build a test plan\n\n<happy-system>\n[\s\S]*change_title[\s\S]*<\/happy-system>$/,
    );

    const envelopeTypes = mocks.mockSession.sendSessionProtocolMessage.mock.calls.map(([envelope]) => envelope.ev.t);
    expect(envelopeTypes).toEqual(['turn-start', 'text', 'tool-call-start', 'tool-call-end', 'turn-end']);
    expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' });
    expect(mocks.mockSession.close).toHaveBeenCalled();
    expect(consoleLines()).toEqual(expect.arrayContaining([
      'Happy Session ID: session-1',
      'Incoming prompt: Build a test plan',
      'Status: running',
      'Outgoing message: "hello"',
      'Tool: ReadFile started (callId=tool-1)',
      'Tool: ReadFile completed (callId=tool-1)',
      'Status: idle',
    ]));
  });

  it('registers abort handler that cancels the ACP backend session', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'gemini',
      command: 'gemini',
      args: ['--experimental-acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.startSessionCalls).toBe(1);
    });

    const abortHandler = mocks.sessionHandlers.get('abort');
    expect(abortHandler).toBeTypeOf('function');

    await abortHandler!({});
    await vi.waitFor(() => {
      expect(mocks.backendState.cancelCalls).toEqual(['acp-session-1']);
    });

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('emits thinking messages in default mode', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['--acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    const listener = mocks.backendState.listeners[0];
    const prompts = mocks.backendState.prompts;
    if (!listener) {
      throw new Error('Expected backend listener to be registered');
    }

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Think first' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    listener({ type: 'event', name: 'thinking', payload: { text: 'Analyzing request' } });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(prompts).toHaveLength(1);
    expect(consoleLines()).toEqual(expect.arrayContaining([
      'Thinking: "Analyzing request"',
    ]));
  });

  it('emits raw backend and envelope logs when verbose is enabled', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
      verbose: true,
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Run the command' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    const lines = consoleLines();
    expect(lines.some((line) => line.startsWith('Outgoing raw backend message from opencode: '))).toBe(true);
    expect(lines.some((line) => line.startsWith('Incoming raw envelope for opencode: '))).toBe(true);
    expect(lines).toEqual(expect.arrayContaining([
      'Outgoing message: "hello"',
      'Tool: ReadFile started (callId=tool-1)',
    ]));
  });

  it('logs slash commands, modes, and models line by line when verbose is enabled', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'available_commands',
        payload: [
          { name: 'init', description: 'create/update AGENTS.md' },
          { name: 'review', description: 'review uncommitted changes' },
        ],
      },
      {
        type: 'event',
        name: 'modes_update',
        payload: {
          availableModes: [
            { id: 'build', name: 'build', description: 'Executes tools' },
            { id: 'plan', name: 'plan', description: 'Disallows edit tools' },
          ],
          currentModeId: 'build',
        },
      },
      {
        type: 'event',
        name: 'models_update',
        payload: {
          currentModelId: 'gemini-2.5-pro',
          availableModels: [
            { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
            { modelId: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'gemini',
      command: 'gemini',
      args: ['--experimental-acp'],
      verbose: true,
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.startSessionCalls).toBe(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    const lines = consoleLines();
    expect(lines).toEqual(expect.arrayContaining([
      'Outgoing slash commands from gemini (2):',
      '  /init - create/update AGENTS.md',
      '  /review - review uncommitted changes',
      'Outgoing modes from gemini (2), current=build:',
      '  mode=build name=build - Executes tools',
      '  mode=plan name=plan - Disallows edit tools',
      'Outgoing models from gemini (2), current=gemini-2.5-pro:',
      '  model=gemini-2.5-pro name=Gemini 2.5 Pro',
      '  model=gemini-2.5-flash name=Gemini 2.5 Flash',
    ]));
  });

  it('exits when backend reports terminal startup status', async () => {
    mocks.backendState.startSessionMessages = [
      { type: 'status', status: 'error', detail: 'spawn opencode ENOENT' },
    ];

    await runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    expect(consoleLines()).toContain('Status: error: spawn opencode ENOENT');
    expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({
      type: 'message',
      message: 'opencode error: spawn opencode ENOENT',
    });
    expect(mocks.mockSession.close).toHaveBeenCalled();
    expect(mocks.backendState.disposeCalls).toBe(1);
  });

  it('surfaces a prompt exception and keeps the runner alive for later turns', async () => {
    mocks.backendState.sendPromptError = new Error('model switch failed');
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });
    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Use that model' },
    });

    await vi.waitFor(() => {
      expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({
        type: 'message',
        message: 'opencode error: model switch failed',
      });
    });
    expect(mocks.mockSession.close).not.toHaveBeenCalled();

    // A later turn succeeds: the runner must still be waiting for messages.
    mocks.backendState.sendPromptError = null;
    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Try again' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts.map((entry) => entry.prompt)).toContain('Try again');
    });
    await vi.waitFor(() => {
      expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' });
    });
    expect(mocks.mockSession.close).not.toHaveBeenCalled();
    expect(mocks.backendState.disposeCalls).toBe(0);

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('keeps the runner alive when the backend reports an error status mid-session', async () => {
    mocks.backendState.sendPromptStatusErrorDetail = 'turn failed: effort not supported';
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });
    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'hello' },
    });

    // The failure lands as a service envelope inside the failed turn.
    await vi.waitFor(() => {
      const serviceEnvelope = mocks.mockSession.sendSessionProtocolMessage.mock.calls
        .map((call) => call[0])
        .find((envelope) => envelope?.ev?.t === 'service');
      expect(serviceEnvelope?.ev?.text).toBe('Error: turn failed: effort not supported');
    });
    await vi.waitFor(() => {
      expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' });
    });
    expect(mocks.mockSession.close).not.toHaveBeenCalled();
    expect(mocks.backendState.disposeCalls).toBe(0);

    mocks.backendState.sendPromptStatusErrorDetail = null;
    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'retry' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts.map((entry) => entry.prompt)).toContain('retry');
    });
    await vi.waitFor(() => {
      expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' });
    });
    expect(mocks.mockSession.close).not.toHaveBeenCalled();

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('ends the turn as cancelled on user abort and keeps the session alive for the next message', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      mocks.backendState.hangPrompt = true;
      const runPromise = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'dsh',
        command: 'dsh',
        args: ['--profile', 'acp'],
      });

      await vi.waitFor(() => {
        expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
      });
      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'long running task' },
      });

      await vi.waitFor(() => {
        expect(mocks.backendState.prompts).toHaveLength(1);
      });

      const abortHandler = mocks.sessionHandlers.get('abort');
      await abortHandler!({});

      // In production the cancel RPC round-trip means the agent's prompt
      // response lands several event-loop turns after the stop signal; the
      // rejection raised by the stop signal must not be left unhandled in
      // between (that crash exits the runner right after the abort).
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);

      // The agent settles the in-flight prompt RPC in response to the cancel
      mocks.backendState.hangPromptResolve?.();

      await vi.waitFor(() => {
        const turnEndStatuses = mocks.mockSession.sendSessionProtocolMessage.mock.calls
          .map((call) => call[0]?.ev)
          .filter((ev) => ev?.t === 'turn-end')
          .map((ev) => ev.status);
        expect(turnEndStatuses).toEqual(['cancelled']);
      });
      await vi.waitFor(() => {
        expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' });
      });
      // A user cancel is not an agent error and must not tear the runner down
      for (const call of mocks.mockSession.sendSessionEvent.mock.calls) {
        expect(String(call[0]?.message ?? '')).not.toContain('error');
      }
      expect(mocks.mockSession.close).not.toHaveBeenCalled();
      expect(mocks.backendState.disposeCalls).toBe(0);

      // The conversation continues: the next prompt runs to completion.
      mocks.backendState.hangPrompt = false;
      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'keep going' },
      });

      await vi.waitFor(() => {
        expect(mocks.backendState.prompts.map((entry) => entry.prompt)).toContain('keep going');
      });
      await vi.waitFor(() => {
        const turnEndStatuses = mocks.mockSession.sendSessionProtocolMessage.mock.calls
          .map((call) => call[0]?.ev)
          .filter((ev) => ev?.t === 'turn-end')
          .map((ev) => ev.status);
        expect(turnEndStatuses).toEqual(['cancelled', 'completed']);
      });
      expect(mocks.mockSession.close).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);

      await mocks.getKillHandler()!();
      await runPromise;
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('still tears the runner down when the agent process exits mid-session', async () => {
    mocks.backendState.hangPrompt = true;
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'dsh',
      command: 'dsh',
      args: ['--profile', 'acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });
    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'long running task' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    // Agent process death arrives as a stopped status without the user-cancel marker;
    // the dying agent also settles the in-flight prompt RPC with a failure
    for (const listener of mocks.backendState.listeners) {
      listener({ type: 'status', status: 'stopped', detail: 'Exit code: 1' });
    }
    mocks.backendState.hangPromptReject?.(new Error('connection closed'));

    await runPromise;

    expect(mocks.mockSession.close).toHaveBeenCalled();
    expect(mocks.backendState.disposeCalls).toBe(1);
  });

  it('updates session metadata with ACP config options (models and operating modes)', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              currentValue: 'code',
              options: [
                { value: 'ask', name: 'Ask', description: 'Q&A mode' },
                { value: 'code', name: 'Code', description: 'Implementation mode' },
              ],
            },
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: 'claude-sonnet',
              options: [
                { value: 'claude-sonnet', name: 'Claude Sonnet', description: 'Balanced model' },
                { value: 'claude-opus', name: 'Claude Opus', description: 'Deep reasoning model' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.startSessionCalls).toBe(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    const metadataHandlers = mocks.mockSession.updateMetadata.mock.calls.map((call) => call[0]);
    const baseMetadata = {
      path: '/repo',
      host: 'host',
      homeDir: '/home/user',
      happyHomeDir: '/home/user/.happy',
      happyLibDir: '/repo/.happy/lib',
      happyToolsDir: '/repo/.happy/tools',
    };
    const appliedMetadata = metadataHandlers.map((handler) => handler(baseMetadata));

    expect(appliedMetadata).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          currentModelCode: 'claude-sonnet',
          currentOperatingModeCode: 'code',
          models: [
            { code: 'claude-sonnet', value: 'Claude Sonnet', description: 'Balanced model' },
            { code: 'claude-opus', value: 'Claude Opus', description: 'Deep reasoning model' },
          ],
          operatingModes: [
            { code: 'ask', value: 'Ask', description: 'Q&A mode' },
            { code: 'code', value: 'Code', description: 'Implementation mode' },
          ],
        }),
      ]),
    );
  });

  it('switches ACP model and permission mode when requested values match config options', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'permission-mode',
              name: 'Permission Mode',
              category: 'mode',
              currentValue: 'ask',
              options: [
                { value: 'ask', name: 'Ask' },
                { value: 'code', name: 'Code' },
              ],
            },
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: 'claude-sonnet',
              options: [
                { value: 'claude-sonnet', name: 'Claude Sonnet' },
                { value: 'claude-opus', name: 'Claude Opus' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Apply settings then run' },
      meta: {
        permissionMode: 'Code',
        model: 'claude-opus',
      },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'permission-mode', value: 'code' },
      { configId: 'model', value: 'claude-opus' },
    ]);
    expect(mocks.backendState.setModeCalls).toEqual([]);
    expect(mocks.backendState.setModelCalls).toEqual([]);
  });

  it('ignores ACP model and permission mode requests when values do not match advertised options', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'permission-mode',
              name: 'Permission Mode',
              category: 'mode',
              currentValue: 'ask',
              options: [
                { value: 'ask', name: 'Ask' },
                { value: 'code', name: 'Code' },
              ],
            },
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: 'claude-sonnet',
              options: [
                { value: 'claude-sonnet', name: 'Claude Sonnet' },
                { value: 'claude-opus', name: 'Claude Opus' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Run without switching' },
      meta: {
        permissionMode: 'invalid-mode',
        model: 'invalid-model',
      },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([]);
    expect(mocks.backendState.setModeCalls).toEqual([]);
    expect(mocks.backendState.setModelCalls).toEqual([]);
  });

  it('rejects CodeBuddy effort advertised by the selector but unsupported by the selected model', async () => {
    mocks.mockApiCreate.mockResolvedValueOnce({
      getOrCreateMachine: mocks.mockGetOrCreateMachine,
      getOrCreateSession: mocks.mockGetOrCreateSession,
      sessionSyncClient: () => mocks.mockSession,
    });
    mocks.backendState.startSessionMessages = [
      { type: 'event', name: 'models_update', payload: {
        currentModelId: 'hy4flash-free', availableModels: [
          { modelId: 'hy4flash-free', name: 'Flash Free', _meta: { effortOptions: [{ value: 'high', name: 'High' }] } },
        ],
      } },
      { type: 'event', name: 'config_options_update', payload: { configOptions: [{
        type: 'select', id: 'thought_level', category: 'thought_level', name: 'Reasoning', currentValue: 'high',
        options: [{ value: 'high', name: 'High' }, { value: 'max', name: 'Max' }],
      }] } },
    ];

    await expect(runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'codebuddy', command: 'codebuddy', args: ['--acp'], initialEffort: 'max',
    })).rejects.toThrow('reasoning level "max" could not be confirmed for model "hy4flash-free"');
    expect(mocks.backendState.setConfigOptionCalls).toEqual([]);
    expect(mocks.backendState.prompts).toEqual([]);
    expect(mocks.mockNotifyDaemonSessionStarted).not.toHaveBeenCalled();
  });

  const codeBuddyModeOptions = {
    type: 'event',
    name: 'config_options_update',
    payload: {
      configOptions: [
        {
          type: 'select',
          id: 'mode',
          name: 'Permission Mode',
          category: 'mode',
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Always Ask' },
            { value: 'bypassPermissions', name: 'Bypass Permissions' },
            { value: 'fullAccess', name: 'Full Access' },
          ],
        },
      ],
    },
  } as const;

  it('applies the authenticated CodeBuddy fullAccess mode through the native ACP selector', async () => {
    mocks.backendState.startSessionMessages = [codeBuddyModeOptions];
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'codebuddy',
      command: 'codebuddy',
      args: ['--acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });
    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Run the isolated check' },
      meta: { permissionMode: 'fullAccess' },
    });
    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([{ configId: 'mode', value: 'fullAccess' }]);
    expect(mocks.backendState.setModeCalls).toEqual([]);
  });

  it('reapplies CodeBuddy fullAccess after a session load and fails loudly when ACP cannot confirm it', async () => {
    mocks.backendState.startSessionMessages = [codeBuddyModeOptions];
    mocks.backendState.setConfigOptionResult = false;
    const failed = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'codebuddy',
      command: 'codebuddy',
      args: ['--acp'],
      resumeSessionId: 'native-session-1',
      initialPermissionMode: 'fullAccess',
    });
    await expect(failed).rejects.toThrow('CodeBuddy did not accept permission mode "fullAccess".');
    expect(mocks.backendState.setConfigOptionCalls).toEqual([{ configId: 'mode', value: 'fullAccess' }]);
    expect(mocks.backendState.prompts).toEqual([]);
  });

  it('fails loudly when the CodeBuddy catalog does not advertise fullAccess', async () => {
    mocks.backendState.startSessionMessages = [{
      type: 'event',
      name: 'config_options_update',
      payload: { configOptions: [{
        type: 'select', id: 'mode', name: 'Permission Mode', category: 'mode', currentValue: 'default',
        options: [{ value: 'default', name: 'Always Ask' }],
      }] },
    }];
    const failed = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'codebuddy',
      command: 'codebuddy',
      args: ['--acp'],
      initialPermissionMode: 'fullAccess',
    });
    await expect(failed).rejects.toThrow('CodeBuddy did not accept permission mode "fullAccess".');
    expect(mocks.backendState.setConfigOptionCalls).toEqual([]);
    expect(mocks.backendState.prompts).toEqual([]);
  });

  it('switches dsh thought level through its reasoning_effort config option and back to the provider default', async () => {
    // dsh's ACP profile advertises reasoning as a thought_level-category
    // select whose values are provider effort names; the provider default is
    // the empty-string option.
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'reasoning_effort',
              name: 'Reasoning Effort',
              category: 'thought_level',
              currentValue: '',
              options: [
                { value: '', name: 'Provider default' },
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'dsh',
      command: 'dsh',
      args: ['--profile', 'acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Reason harder' },
      meta: { effort: 'high' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Back to default' },
      meta: { effort: null },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(2);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'reasoning_effort', value: 'high' },
      { configId: 'reasoning_effort', value: '' },
    ]);
  });

  it('auto-approves dsh tool permission requests locally once the app asks for bypassPermissions', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'dsh',
      command: 'dsh',
      args: ['--profile', 'acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.constructorArgs).toBeTruthy();
    });

    const permissionHandler = mocks.backendState.constructorArgs.permissionHandler;

    // Default mode: the request is forwarded to the app and stays pending.
    const pending = permissionHandler.handleToolCall('tool-0', 'Bash', { command: 'ls' });
    pending.catch(() => {});
    await expect(Promise.race([pending, Promise.resolve('still-pending')])).resolves.toBe('still-pending');

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Yolo mode' },
      meta: { permissionMode: 'bypassPermissions' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await expect(permissionHandler.handleToolCall('tool-1', 'Bash', { command: 'rm -rf build' }))
      .resolves.toEqual({ decision: 'approved' });

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('appends the change-title instruction to the first prompt only and leaves the title to the model', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'dsh',
      command: 'dsh',
      args: ['--profile', 'acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Fix the login timeout bug' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'second turn, no instruction please' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(2);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    // First prompt: the user's message, then the instruction wrapped in the
    // happy-system sentinel so transcript reconstruction can strip it.
    const [firstPrompt, secondPrompt] = mocks.backendState.prompts;
    expect(firstPrompt.prompt).toMatch(/^Fix the login timeout bug\n\n<happy-system>\n/);
    expect(firstPrompt.prompt).toContain('change_title');
    expect(firstPrompt.prompt).toMatch(/<\/happy-system>$/);
    // The second prompt carries the user's message alone.
    expect(secondPrompt.prompt).toBe('second turn, no instruction please');

    // The runner no longer writes the title itself — the model calls the
    // change_title MCP tool, which lands in metadata through the Happy MCP
    // server. No summary writes here.
    const metadataHandlers = mocks.mockSession.updateMetadata.mock.calls.map((call) => call[0]);
    const baseMetadata = { path: '/repo', host: 'host' };
    const applied = metadataHandlers.map((handler) => handler(baseMetadata));
    expect(applied.every((metadata) => (metadata as { summary?: unknown }).summary === undefined)).toBe(true);
  });

  it('auto-approves the change_title tool locally so renaming never prompts', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'dsh',
      command: 'dsh',
      args: ['--profile', 'acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.constructorArgs).toBeTruthy();
    });

    const permissionHandler = mocks.backendState.constructorArgs.permissionHandler;

    // The agent-facing name is agent-specific; every spelling of the
    // Happy change-title tool is approved without a prompt.
    await expect(permissionHandler.handleToolCall('title-1', 'mcp__happy__change_title', { title: 'Fix login bug' }))
      .resolves.toEqual({ decision: 'approved' });
    await expect(permissionHandler.handleToolCall('title-2', 'happy__change_title', { title: 'Fix login bug' }))
      .resolves.toEqual({ decision: 'approved' });

    // Any other tool still goes through the app as a permission request.
    const pending = permissionHandler.handleToolCall('tool-9', 'Bash', { command: 'ls' });
    pending.catch(() => {});
    await expect(Promise.race([pending, Promise.resolve('still-pending')])).resolves.toBe('still-pending');

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('times out hung turns for agents that infer turn end from output inactivity', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.backendState.hangPrompt = true;
      const runPromise = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'opencode',
        command: 'opencode',
        args: ['acp'],
      });

      await vi.waitFor(() => {
        expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
      });
      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'stuck turn' },
      });

      await vi.waitFor(() => {
        expect(mocks.backendState.prompts).toHaveLength(1);
      });

      // Past the hard cap the turn is stale: the loop is still awaiting the
      // prompt RPC, so the rejection surfaces only once the agent settles.
      vi.advanceTimersByTime(5 * 60 * 1000 + 1000);
      mocks.backendState.hangPromptResolve?.();

      await vi.waitFor(() => {
        expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({
          type: 'message',
          message: 'opencode error: Timed out waiting for opencode to finish the turn',
        });
      });

      await mocks.getKillHandler()!();
      await runPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it('never times out turns for agents that end turns on the prompt response (dsh)', async () => {
    class PromptResponseTransport extends DefaultTransport {
      turnEndOnPromptResponse(): boolean {
        return true;
      }
    }

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.backendState.hangPrompt = true;
      const runPromise = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'dsh',
        command: 'dsh',
        args: ['--profile', 'acp'],
        transportHandler: new PromptResponseTransport('dsh'),
      });

      await vi.waitFor(() => {
        expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
      });
      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'long running task' },
      });

      await vi.waitFor(() => {
        expect(mocks.backendState.prompts).toHaveLength(1);
      });

      // Real dsh turns run many minutes past the old 5-minute hard cap.
      vi.advanceTimersByTime(10 * 60 * 1000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (const call of mocks.mockSession.sendSessionEvent.mock.calls) {
        expect(String(call[0]?.message ?? '')).not.toContain('error');
      }

      // The prompt response ends the turn no matter how late it lands; the
      // real backend signals it as an idle status once the RPC settles.
      mocks.backendState.hangPromptResolve?.();
      for (const listener of mocks.backendState.listeners) {
        listener({ type: 'status', status: 'idle' });
      }

      await vi.waitFor(() => {
        expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' });
      });
      const turnEndStatuses = mocks.mockSession.sendSessionProtocolMessage.mock.calls
        .map((call) => call[0]?.ev)
        .filter((ev) => ev?.t === 'turn-end')
        .map((ev) => ev.status);
      expect(turnEndStatuses).toEqual(['completed']);

      await mocks.getKillHandler()!();
      await runPromise;
    } finally {
      vi.useRealTimers();
    }
  });
});
