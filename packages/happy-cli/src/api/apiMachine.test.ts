import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiMachineClient } from './apiMachine';
import type { Machine } from './types';

const {
    mockIo,
    mockShouldReconnect,
    mockDetectCLIAvailability,
    mockDetectResumeSupport,
    mockDiscoverDshModels,
    mockDiscoverClaudeModels,
    mockDiscoverCodexModels,
    mockDiscoverAgyModels,
    mockDiscoverCodeBuddyOptions,
} = vi.hoisted(() => ({
    mockIo: vi.fn(),
    mockShouldReconnect: vi.fn(() => true),
    mockDetectCLIAvailability: vi.fn(() => ({
        claude: false,
        codex: false,
        gemini: false,
        openclaw: false,
        agy: false,
        dsh: false
    })),
    mockDetectResumeSupport: vi.fn(() => ({
        rpcAvailable: false,
        requiresSameMachine: false,
        requiresHappyAgentAuth: false,
        happyAgentAuthenticated: false
    })),
    mockDiscoverDshModels: vi.fn(),
    mockDiscoverClaudeModels: vi.fn().mockResolvedValue(null),
    mockDiscoverCodexModels: vi.fn(),
    mockDiscoverCodeBuddyOptions: vi.fn(),
    mockDiscoverAgyModels: vi.fn().mockResolvedValue([]),
}));

vi.mock('socket.io-client', () => ({
    io: mockIo
}));

vi.mock('@/configuration', () => ({
    configuration: {
        serverUrl: 'http://127.0.0.1:3005',
        currentCliVersion: 'test'
    }
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn()
    }
}));

vi.mock('@/modules/common/registerCommonHandlers', () => ({
    registerCommonHandlers: vi.fn()
}));

vi.mock('@/api/rpc/RpcHandlerManager', () => ({
    RpcHandlerManager: class {
        onSocketConnect = vi.fn();
        onSocketDisconnect = vi.fn();
        handleRequest = vi.fn(async () => '');
        registerHandler = vi.fn();
        unregisterHandler = vi.fn();
        hasHandler = vi.fn(() => false);
    }
}));

vi.mock('@/utils/detectCLI', () => ({
    detectCLIAvailability: mockDetectCLIAvailability
}));

vi.mock('@/dsh/discoverModels', () => ({
    discoverDshModels: mockDiscoverDshModels
}));

vi.mock('@/claude/utils/discoverModels', () => ({ discoverClaudeModels: mockDiscoverClaudeModels }));
vi.mock('@/codex/discoverModels', () => ({ discoverCodexModels: mockDiscoverCodexModels }));
vi.mock('@/codebuddy/runCodeBuddy', () => ({ discoverCodeBuddyOptions: mockDiscoverCodeBuddyOptions }));
vi.mock('@/agyStream/discoverModels', () => ({ discoverAgyModels: mockDiscoverAgyModels }));
vi.mock('@/persistence', async importOriginal => ({
    ...await importOriginal<typeof import('@/persistence')>(),
}));

vi.mock('@/resume/localHappyAgentAuth', () => ({
    detectResumeSupport: mockDetectResumeSupport
}));

vi.mock('@/utils/lidState', () => ({
    shouldReconnect: mockShouldReconnect,
    retainReconnectCapabilityMonitor: vi.fn(),
    releaseReconnectCapabilityMonitor: vi.fn()
}));

type SocketHandler = (...args: any[]) => void;
type SocketHandlers = Record<string, SocketHandler[]>;

function makeMachine(): Machine {
    return {
        id: 'test-machine-id',
        metadata: {
            host: 'localhost',
            platform: 'darwin',
            happyCliVersion: 'test',
            homeDir: '/home/user',
            happyHomeDir: '/home/user/.happy',
            happyLibDir: '/home/user/.happy/lib'
        },
        metadataVersion: 0,
        daemonState: null,
        daemonStateVersion: 0,
        encryptionKey: new Uint8Array(32),
        encryptionVariant: 'legacy'
    };
}

describe('ApiMachineClient socket reconnection', () => {
    let socketHandlers: SocketHandlers;
    let mockSocket: any;

    const emitSocketEvent = (event: string, ...args: any[]) => {
        const handlers = socketHandlers[event] || [];
        handlers.forEach((handler) => handler(...args));
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mockShouldReconnect.mockReturnValue(true);
        mockDiscoverDshModels.mockResolvedValue(null);
        mockDiscoverClaudeModels.mockResolvedValue(null);
        socketHandlers = {};
        mockSocket = {
            connected: false,
            connect: vi.fn(),
            on: vi.fn((event: string, handler: SocketHandler) => {
                if (!socketHandlers[event]) {
                    socketHandlers[event] = [];
                }
                socketHandlers[event].push(handler);
            }),
            emit: vi.fn(),
            emitWithAck: vi.fn(),
            close: vi.fn(),
            io: {
                on: vi.fn()
            }
        };

        mockIo.mockReturnValue(mockSocket);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('retries after initial socket connection error', async () => {
        vi.useFakeTimers();

        const client = new ApiMachineClient('fake-token', makeMachine());
        client.connect();

        expect(mockIo).toHaveBeenCalledWith('ws://127.0.0.1:3005', expect.objectContaining({
            reconnection: false
        }));
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);

        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));

        await vi.advanceTimersByTimeAsync(1000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(3000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(3);

        client.shutdown();
    });

    it('rechecks reconnect eligibility before the delayed retry fires', async () => {
        vi.useFakeTimers();
        const client = new ApiMachineClient('fake-token', makeMachine());
        client.connect();

        mockSocket.connect.mockClear();
        mockShouldReconnect.mockReset();
        mockShouldReconnect.mockReturnValueOnce(true).mockReturnValue(false);
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));

        await vi.advanceTimersByTimeAsync(1000);
        expect(mockSocket.connect).not.toHaveBeenCalled();

        client.shutdown();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mockSocket.connect).not.toHaveBeenCalled();
    });

    it('emits machine-alive immediately when the socket connects', async () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));

        const client = new ApiMachineClient('fake-token', makeMachine());
        client.connect();

        expect(mockSocket.emit.mock.calls.filter(([event]: [string]) => event === 'machine-alive')).toHaveLength(0);

        emitSocketEvent('connect');

        let aliveCalls = mockSocket.emit.mock.calls.filter(([event]: [string]) => event === 'machine-alive');
        expect(aliveCalls).toHaveLength(1);
        expect(aliveCalls[0][1]).toEqual(expect.objectContaining({
            machineId: 'test-machine-id',
            time: expect.any(Number)
        }));

        await vi.advanceTimersByTimeAsync(19999);
        aliveCalls = mockSocket.emit.mock.calls.filter(([event]: [string]) => event === 'machine-alive');
        expect(aliveCalls).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);
        aliveCalls = mockSocket.emit.mock.calls.filter(([event]: [string]) => event === 'machine-alive');
        expect(aliveCalls).toHaveLength(2);

        client.shutdown();
    });

    it('reports readiness only after both spawn and resume are acknowledged, and resets on disconnect', () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));
        const client = new ApiMachineClient('fake-token', makeMachine());
        client.setRPCHandlers({ spawnSession: vi.fn(), resumeSession: vi.fn(), stopSession: vi.fn(), requestShutdown: vi.fn() });
        client.connect();
        expect(client.isReady()).toBe(false);
        mockSocket.connected = true;
        emitSocketEvent('connect');
        emitSocketEvent('rpc-registered', { method: 'other:spawn-happy-session' });
        expect(client.isReady()).toBe(false);
        emitSocketEvent('rpc-registered', { method: 'test-machine-id:spawn-happy-session' });
        expect(client.isReady()).toBe(false);
        emitSocketEvent('rpc-registered', { method: 'test-machine-id:resume-happy-session' });
        expect(client.isReady()).toBe(true);
        emitSocketEvent('rpc-unregistered', { method: 'test-machine-id:resume-happy-session' });
        expect(client.isReady()).toBe(false);
        emitSocketEvent('rpc-registered', { method: 'test-machine-id:resume-happy-session' });
        emitSocketEvent('disconnect', 'transport close');
        expect(client.isReady()).toBe(false);
        emitSocketEvent('connect');
        expect(client.isReady()).toBe(false);
        client.shutdown();
    });

    it('does not require a resume acknowledgment when no resume handler exists', () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));
        const client = new ApiMachineClient('fake-token', makeMachine());
        client.setRPCHandlers({ spawnSession: vi.fn(), stopSession: vi.fn(), requestShutdown: vi.fn() });
        client.connect();
        mockSocket.connected = true;
        emitSocketEvent('connect');
        emitSocketEvent('rpc-registered', null);
        emitSocketEvent('rpc-registered', { method: 'test-machine-id:spawn-happy-session' });
        expect(client.isReady()).toBe(true);
        client.shutdown();
    });

    it('republishes the running CLI version without dropping stored machine fields', async () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));
        const machine = makeMachine();
        machine.metadata.happyCliVersion = '1.0.0';
        const storedMetadata = machine.metadata as Machine['metadata'] & { displayName?: string };
        storedMetadata.displayName = 'My Mac';
        const client = new ApiMachineClient('fake-token', machine);
        let publishedMetadata: (Machine['metadata'] & { displayName?: string }) | null = null;
        vi.spyOn(client, 'updateMachineMetadata').mockImplementation(async (handler) => {
            publishedMetadata = handler(storedMetadata);
        });
        client.connect();

        emitSocketEvent('connect');

        await vi.advanceTimersByTimeAsync(0);
        expect(publishedMetadata).toEqual(expect.objectContaining({
            displayName: 'My Mac',
            happyCliVersion: 'test',
            cliAvailability: expect.objectContaining({
                claude: false,
                codex: false,
            }),
        }));

        client.shutdown();
    });
});

describe('ApiMachineClient keepalive availability republish', () => {
    let socketHandlers: SocketHandlers;
    let mockSocket: any;

    const emitSocketEvent = (event: string, ...args: any[]) => {
        const handlers = socketHandlers[event] || [];
        handlers.forEach((handler) => handler(...args));
    };

    const availabilityWith = (overrides: Record<string, boolean>) => ({
        claude: false,
        codex: false,
        gemini: false,
        openclaw: false,
        agy: false,
        dsh: false,
        ...overrides,
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mockDiscoverDshModels.mockResolvedValue(null);
        socketHandlers = {};
        mockSocket = {
            connected: false,
            connect: vi.fn(),
            on: vi.fn((event: string, handler: SocketHandler) => {
                if (!socketHandlers[event]) {
                    socketHandlers[event] = [];
                }
                socketHandlers[event].push(handler);
            }),
            emit: vi.fn(),
            emitWithAck: vi.fn(),
            close: vi.fn(),
            io: {
                on: vi.fn()
            }
        };
        mockIo.mockReturnValue(mockSocket);
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({}));
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('rechecks the frozen executor without waiting for unrelated login or catalog discovery', async () => {
        vi.useFakeTimers();
        const client = new ApiMachineClient('fake-token', makeMachine());
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ codex: true, claude: true }));
        const auth = vi.spyOn(client as any, 'isRealBinaryAuthenticated').mockImplementation(async agent => {
            if (agent === 'claude') await new Promise(resolve => setTimeout(resolve, 5000));
            return true;
        });
        mockDiscoverCodexModels.mockResolvedValueOnce({ options: [{ code: 'verified' }] });
        mockDiscoverClaudeModels.mockResolvedValueOnce({ options: [] });
        const full = client.getAutomationMetadata();
        let ready = false;
        const selected = client.getAutomationMetadata('codex').then(result => {
            ready = result?.cliAvailability?.codex === true;
        });
        await vi.advanceTimersByTimeAsync(10);
        expect(ready).toBe(true);
        expect(mockDiscoverClaudeModels).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5000);
        await selected;
        expect((await full)?.cliAvailability?.claude).toBe(true);
        auth.mockResolvedValueOnce(false);
        expect((await client.getAutomationMetadata('codex'))?.cliAvailability?.codex).toBe(false);
        expect(mockDiscoverCodexModels).toHaveBeenCalledOnce();
    });

    it('shares live CodeBuddy discovery and drops stale data on failure or uninstall', async () => {
        vi.useFakeTimers();
        const machine = makeMachine();
        const buddy = (code: string) => ({ currentModelCode: code, models: [{ code, value: code }], permissionModes: [] });
        machine.metadata.codebuddyOptions = buddy('stale');
        const client = new ApiMachineClient('fake-token', machine);
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ codebuddy: true }));
        mockDiscoverCodeBuddyOptions.mockRejectedValueOnce(new Error('ACP offline'));
        const [first, second] = await Promise.all([client.getAutomationMetadata(), client.getAutomationMetadata()]);
        expect(first?.cliAvailability?.codebuddy).toBe(false);
        expect(second?.codebuddyOptions).toBeUndefined();
        expect(mockDiscoverCodeBuddyOptions).toHaveBeenCalledOnce();
        mockDiscoverCodeBuddyOptions.mockResolvedValue(buddy('live'));
        await vi.advanceTimersByTimeAsync(60_000);
        expect((await client.getAutomationMetadata())?.codebuddyOptions).toEqual(buddy('live'));
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({}));
        expect((await client.getAutomationMetadata())?.codebuddyOptions).toBeUndefined();
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ codebuddy: true }));
        mockDiscoverCodeBuddyOptions.mockResolvedValue(buddy('reinstalled'));
        expect((await client.getAutomationMetadata())?.codebuddyOptions).toEqual(buddy('reinstalled'));
        mockDiscoverCodeBuddyOptions.mockResolvedValue(undefined);
        await vi.advanceTimersByTimeAsync(300_000);
        expect((await client.getAutomationMetadata())?.cliAvailability?.codebuddy).toBe(false);
        expect(mockDiscoverCodeBuddyOptions).toHaveBeenCalledTimes(4);
    });

    it('keeps a verified executor during routine refresh, bounded even if discovery hangs', async () => {
        vi.useFakeTimers();
        const client = new ApiMachineClient('fake-token', makeMachine());
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ codex: true }));
        mockDiscoverCodexModels.mockResolvedValueOnce({ options: [{ code: 'verified' }] });
        expect((await client.getAutomationMetadata())?.cliAvailability?.codex).toBe(true);
        await vi.advanceTimersByTimeAsync(300_000);
        mockDiscoverCodexModels.mockReturnValueOnce(new Promise(() => {}));
        const refreshing = client.getAutomationMetadata();
        await vi.advanceTimersByTimeAsync(2000);
        expect((await refreshing)?.cliAvailability?.codex).toBe(true);
        // A create immediately following options must not start another 2s wait.
        const create = client.getAutomationMetadata();
        await vi.advanceTimersByTimeAsync(0);
        expect((await create)?.cliAvailability?.codex).toBe(true);
        await vi.advanceTimersByTimeAsync(40_000);
        const expired = client.getAutomationMetadata();
        await vi.advanceTimersByTimeAsync(2000);
        expect((await expired)?.cliAvailability?.codex).toBe(false);
        expect(mockDiscoverCodexModels).toHaveBeenCalledTimes(2);
    });

    it('cannot revive an executor when an old probe completes after removal', async () => {
        const client = new ApiMachineClient('fake-token', makeMachine());
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ codex: true }));
        let finish!: (result: unknown) => void;
        mockDiscoverCodexModels.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        const discovery = client.getAutomationMetadata();
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({}));
        expect((await client.getAutomationMetadata())?.cliAvailability?.codex).toBe(false);
        finish({ options: [{ code: 'retired' }] });
        expect((await discovery)?.cliAvailability?.codex).toBe(false);
    });

    it('publishes the dynamic Agy directory and refreshes model additions and removals', async () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ agy: true }));
        mockDiscoverAgyModels.mockResolvedValue([{ code: 'Gemini Future (High)', value: 'Gemini Future (High)' }]);
        const machine = makeMachine(), client = new ApiMachineClient('fake-token', machine);
        vi.spyOn(client, 'updateMachineMetadata').mockImplementation(async handler => { machine.metadata = handler(machine.metadata); });
        client.connect(); emitSocketEvent('connect'); await vi.advanceTimersByTimeAsync(0);
        expect(mockDiscoverAgyModels).toHaveBeenCalledWith({ fallback: 'none', log: expect.any(Function) });
        expect(machine.metadata.agyModels?.options.map(m => m.code)).toEqual(['Gemini Future (High)']);
        expect(machine.metadata.agyModels?.currentCode).toBeNull();
        mockDiscoverAgyModels.mockResolvedValue([{ code: 'Fresh model', value: 'Fresh model' }]);
        await vi.advanceTimersByTimeAsync(300_000);
        expect(machine.metadata.agyModels?.options.map(m => m.code)).toEqual(['Fresh model']);
        mockDiscoverAgyModels.mockResolvedValue([]);
        await vi.advanceTimersByTimeAsync(300_000);
        expect(machine.metadata.agyModels?.options.map(m => m.code)).toEqual(['Fresh model']);
        expect((await client.getAutomationMetadata())?.cliAvailability?.agy).toBe(false);
        client.shutdown();
    });

    it('prefers stable AGY slugs as agyModels.options[].code while preserving display names in value', async () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ agy: true }));
        mockDiscoverAgyModels.mockResolvedValue([
            { code: 'Gemini Neon (High)', value: 'Gemini Neon (High)', slug: 'gemini-4-neon-high', description: null },
        ]);
        const machine = makeMachine(), client = new ApiMachineClient('fake-token', machine);
        vi.spyOn(client, 'updateMachineMetadata').mockImplementation(async handler => { machine.metadata = handler(machine.metadata); });
        client.connect(); emitSocketEvent('connect'); await vi.advanceTimersByTimeAsync(0);
        expect(machine.metadata.agyModels?.options).toEqual([
            { code: 'gemini-4-neon-high', value: 'Gemini Neon (High)', description: null },
        ]);
        expect(machine.metadata.agyModels?.currentCode).toBeNull();
        client.shutdown();
    });

    it('refreshes Codex models every five minutes and retains the catalog on failure', async () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ codex: true }));
        const catalog = {
            currentCode: 'gpt-6.1-terra',
            options: [{ code: 'gpt-6.1-terra', value: 'GPT-6.1 Terra', thinkingLevels: ['low', 'ultra'], defaultThinkingLevel: 'low' }],
        };
        mockDiscoverCodexModels.mockResolvedValue(catalog);
        const machine = makeMachine();
        const client = new ApiMachineClient('fake-token', machine);
        vi.spyOn(client, 'updateMachineMetadata').mockImplementation(async handler => {
            machine.metadata = handler(machine.metadata);
        });
        client.connect();
        emitSocketEvent('connect');
        await vi.advanceTimersByTimeAsync(0);
        expect(machine.metadata.codexModels).toMatchObject(catalog);
        await vi.advanceTimersByTimeAsync(280_000);
        expect(mockDiscoverCodexModels).toHaveBeenCalledTimes(1);
        mockDiscoverCodexModels.mockRejectedValueOnce(new Error('offline'));
        await vi.advanceTimersByTimeAsync(20_000);
        expect(mockDiscoverCodexModels).toHaveBeenCalledTimes(2);
        expect(machine.metadata.codexModels).toMatchObject(catalog);
        expect((await client.getAutomationMetadata())?.cliAvailability?.codex).toBe(false);
        const updated = { ...catalog, currentCode: 'new-model' };
        mockDiscoverCodexModels.mockResolvedValue(updated);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(mockDiscoverCodexModels).toHaveBeenCalledTimes(3);
        expect(machine.metadata.codexModels?.currentCode).toBe('new-model');
        client.shutdown();
    });

    it('does not run concurrent Codex catalog probes or publish after shutdown', async () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ codex: true }));
        let finish!: (catalog: unknown) => void;
        mockDiscoverCodexModels.mockReturnValue(new Promise(resolve => { finish = resolve; }));
        const machine = makeMachine();
        const client = new ApiMachineClient('fake-token', machine);
        vi.spyOn(client, 'updateMachineMetadata').mockImplementation(async handler => {
            machine.metadata = handler(machine.metadata);
        });
        client.connect();
        emitSocketEvent('connect');
        await vi.advanceTimersByTimeAsync(80_000);
        expect(mockDiscoverCodexModels).toHaveBeenCalledTimes(1);
        client.shutdown();
        finish({ options: [], currentCode: null });
        await vi.advanceTimersByTimeAsync(0);
        expect(machine.metadata.codexModels).toBeUndefined();
    });

    it('publishes Claude host models and refreshes them when settings change', async () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ claude: true }));
        mockDiscoverClaudeModels.mockResolvedValue({
            currentCode: 'host-model', options: [{ code: 'host-model', value: 'host-model' }],
        });
        const machine = makeMachine();
        const client = new ApiMachineClient('fake-token', machine);
        const updateSpy = vi.spyOn(client, 'updateMachineMetadata').mockImplementation(async handler => {
            machine.metadata = handler(machine.metadata);
        });
        client.connect();
        emitSocketEvent('connect');
        await vi.advanceTimersByTimeAsync(20000);
        expect(machine.metadata.claudeModels).toEqual({
            currentCode: 'host-model', options: [{ code: 'host-model', value: 'host-model' }], detectedAt: expect.any(Number),
        });
        updateSpy.mockClear();
        await vi.advanceTimersByTimeAsync(20000);
        expect(updateSpy).not.toHaveBeenCalled();
        mockDiscoverClaudeModels.mockResolvedValue({ currentCode: 'new-model', options: [] });
        // The Claude probe refreshes every 120 seconds, on the sixth heartbeat.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(updateSpy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(20000);
        expect(machine.metadata.claudeModels?.currentCode).toBe('new-model');
        expect(updateSpy).toHaveBeenCalledOnce();
        client.shutdown();
    });

    it('republishes machine metadata when dsh availability appears between keepalives', async () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));

        const client = new ApiMachineClient('fake-token', makeMachine());
        const updateSpy = vi.spyOn(client as any, 'updateMachineMetadata').mockResolvedValue(undefined);
        client.connect();
        emitSocketEvent('connect');

        await vi.advanceTimersByTimeAsync(0);
        // First keepalive publishes everything, whatever the values are.
        expect(updateSpy).toHaveBeenCalledTimes(1);
        updateSpy.mockClear();

        // dsh gets installed mid-session; the next keepalive must republish.
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ dsh: true }));
        await vi.advanceTimersByTimeAsync(20000);
        expect(updateSpy).toHaveBeenCalledTimes(1);

        // Nothing changed since the last keepalive; stay quiet.
        updateSpy.mockClear();
        await vi.advanceTimersByTimeAsync(20000);
        expect(updateSpy).not.toHaveBeenCalled();

        client.shutdown();
    });

    it('probes and publishes the dsh model catalog once per daemon lifetime', async () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ dsh: true }));
        mockDiscoverDshModels.mockResolvedValue({
            options: [
                { code: '["deepseek-official","deepseek-v4-flash"]', value: 'deepseek-v4-flash' },
                { code: '["deepseek-official","deepseek-v4-pro"]', value: 'DeepSeek-V4-Pro' },
            ],
            currentCode: '["deepseek-official","deepseek-v4-flash"]',
        });

        const client = new ApiMachineClient('fake-token', makeMachine());
        const updateSpy = vi.spyOn(client as any, 'updateMachineMetadata').mockResolvedValue(undefined);
        client.connect();
        emitSocketEvent('connect');

        // First keepalive: capabilities update, then the probe's catalog update.
        await vi.advanceTimersByTimeAsync(20000);
        expect(mockDiscoverDshModels).toHaveBeenCalledTimes(1);
        expect(updateSpy).toHaveBeenCalledTimes(2);
        const catalogHandler = updateSpy.mock.calls[1][0] as (metadata: unknown) => Record<string, unknown>;
        expect(catalogHandler(null)).toEqual(expect.objectContaining({
            dshModels: {
                options: [
                    { code: '["deepseek-official","deepseek-v4-flash"]', value: 'deepseek-v4-flash' },
                    { code: '["deepseek-official","deepseek-v4-pro"]', value: 'DeepSeek-V4-Pro' },
                ],
                currentCode: '["deepseek-official","deepseek-v4-flash"]',
                detectedAt: expect.any(Number),
            },
        }));

        // Later keepalives re-detect dsh but never re-probe.
        updateSpy.mockClear();
        await vi.advanceTimersByTimeAsync(40000);
        expect(mockDiscoverDshModels).toHaveBeenCalledTimes(1);
        expect(updateSpy).not.toHaveBeenCalled();

        client.shutdown();
    });

    it('re-arms the dsh model probe when dsh availability drops and returns', async () => {
        vi.useFakeTimers();
        mockSocket.emitWithAck.mockImplementation(() => new Promise(() => {}));
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ dsh: true }));
        mockDiscoverDshModels.mockResolvedValue(null);

        const client = new ApiMachineClient('fake-token', makeMachine());
        const updateSpy = vi.spyOn(client as any, 'updateMachineMetadata').mockResolvedValue(undefined);
        client.connect();
        emitSocketEvent('connect');

        await vi.advanceTimersByTimeAsync(20000);
        expect(mockDiscoverDshModels).toHaveBeenCalledTimes(1);

        // dsh disappears: the probe re-arms (a reinstall should re-probe).
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({}));
        await vi.advanceTimersByTimeAsync(20000);

        // And it is back: probe again.
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ dsh: true }));
        await vi.advanceTimersByTimeAsync(20000);
        expect(mockDiscoverDshModels).toHaveBeenCalledTimes(2);

        client.shutdown();
    });

    it('waits past 2s for cold AGY discovery and preserves verified AGY catalog across long-idle refreshes', async () => {
        vi.useFakeTimers();
        const client = new ApiMachineClient('fake-token', makeMachine());
        mockDetectCLIAvailability.mockReturnValue(availabilityWith({ agy: true }));
        // Cold start: agy models takes 4s (> 2s routine cap, < 8s cold cap).
        mockDiscoverAgyModels.mockImplementationOnce(() => new Promise(resolve => {
            setTimeout(() => resolve([{ code: 'Gemini Neon (High)', value: 'Gemini Neon (High)', slug: 'gemini-4-neon-high' }]), 4_000);
        }));
        const cold = client.getAutomationMetadata();
        await vi.advanceTimersByTimeAsync(4_000);
        const coldMeta = await cold;
        expect(coldMeta?.cliAvailability?.agy).toBe(true);
        expect(coldMeta?.agyModels?.options.map(o => o.code)).toEqual(['gemini-4-neon-high']);

        // Idle for 30 minutes (well past 5m TTL + 40s), then a slow routine refresh (> 2s).
        // The 40s grace window must be measured from refresh start, not stale previous.next.
        await vi.advanceTimersByTimeAsync(30 * 60_000);
        mockDiscoverAgyModels.mockReturnValueOnce(new Promise(() => {}));
        const afterIdle = client.getAutomationMetadata();
        await vi.advanceTimersByTimeAsync(2_000);
        expect((await afterIdle)?.cliAvailability?.agy).toBe(true);

        // Once the refresh itself exceeds 40s, the grace window expires.
        await vi.advanceTimersByTimeAsync(40_000);
        const hung = client.getAutomationMetadata();
        await vi.advanceTimersByTimeAsync(2_000);
        expect((await hung)?.cliAvailability?.agy).toBe(false);
    });
});
