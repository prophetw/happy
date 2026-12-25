import { beforeEach, expect, it, vi } from 'vitest';
import type { HostedDotBackendHost, HostedDotInputRow } from '../codex/hostedDotBackend';
import { AgyHostedDotConfig, type HostedState } from '../codex/hostedDotState';
import { createAgyHostedBackend, probeAgyHostedModels } from './hostedAgyRunner';

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('./hostedAgyTransport', () => ({ openHostedAgyTransport: mocks.open }));
const model = 'claude-sonnet-5-5', originalId = 'agy-native-session';
const config = AgyHostedDotConfig.parse({ runner: 'agy', version: 1, dotId: '00000000-0000-4000-8000-000000000001',
    directory: '/tmp/fixture-dot', sessionId: 'happy-session', happyHome: '/tmp/fixture-happy', agyHome: '/tmp/private-agy',
    executable: '/fixture/isolated-launcher', serverUrl: 'http://127.0.0.1:8123', instruction: 'Test role', model, effort: 'high' });

function setup() {
    const prompts: any[] = [], loads: string[] = [], events: any[] = [], saved: Array<{ status: string; input?: string }> = [];
    let send!: (value: object) => void, cut!: () => void, promptId: number;
    let terminal = 'end_turn', echoLoad = true, respond = true, modelVisible = true;
    const state = { epoch: 0, threadId: null, inputs: [], creating: false, status: 'starting' } as unknown as HostedState;
    const host = { dir: config.directory, config, state, getSettings: () => ({ model, effort: 'high' }),
        currentInstructions: () => 'Test role', readGlobalInstructions: async () => ({}),
        notificationTransaction: (fn: () => void) => fn(), addOutput: (event: unknown) => { events.push(event); return true; },
        persist: () => { saved.push({ status: state.status, input: state.inputs[0]?.status }); },
        onTurnStarted: (row: HostedDotInputRow) => { row.status = 'accepted'; },
        finishInput: (row: HostedDotInputRow, outcome: { status: HostedDotInputRow['status'] }) => { row.status = outcome.status; },
        markUnconfirmed: (row: HostedDotInputRow) => { row.status = 'unknown'; state.status = 'blocked'; },
        saveModelsCatalog: vi.fn(), onTransportLost: vi.fn(), wakeLoop: vi.fn(), isStopping: () => false, admissionPermits: () => true,
        readPreparedImages: () => [], rejectInput: vi.fn() } as unknown as HostedDotBackendHost;
    mocks.open.mockImplementation(async ({ agyHome }) => {
        let emit!: (value: object) => void, close!: () => void;
        let selected = 'other', effort = 'low', closed = false;
        const options = () => [
            { id: 'model', type: 'select', name: 'Model', currentValue: selected,
                options: [{ value: 'other', name: 'Other' }, ...(modelVisible ? [{ value: model, name: 'Claude Sonnet 5.5' }] : [])] },
            ...(selected === model ? [{ id: 'thought_level', type: 'select', name: 'Thought level', currentValue: effort,
                options: ['low', 'high'].map(value => ({ name: value, value })) }] : []),
        ];
        const readable = new ReadableStream({ start(c) { emit = v => c.enqueue({ jsonrpc: '2.0', ...v });
            close = () => { if (!closed) { closed = true; c.close(); } };
            if (agyHome === config.agyHome) { send = emit; cut = close; }
        } });
        const writable = new WritableStream({ write(msg) {
            const reply = (result: object) => emit({ id: msg.id, result });
            if (msg.method === 'initialize') reply({ protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
                agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
            if (msg.method === 'session/new') reply({ sessionId: originalId, configOptions: options() });
            if (msg.method === 'session/load') {
                loads.push(msg.params.sessionId);
                emit({ method: 'session/update', params: { sessionId: originalId, update: { sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Old transcript' } } } });
                reply({ sessionId: echoLoad ? originalId : 'foreign-session', configOptions: options() });
            }
            if (msg.method === 'session/set_config_option') {
                if (msg.params.configId === 'model') selected = msg.params.value; else effort = msg.params.value;
                reply({ configOptions: options() });
            }
            if (msg.method === 'session/prompt') {
                promptId = msg.id; prompts.push({ ...msg.params, persisted: saved.at(-1) });
                if (respond) {
                    emit({ method: 'session/update', params: { sessionId: originalId, update: { sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: 'Hello' } } } });
                    reply({ stopReason: terminal });
                }
            }
            if (msg.method === 'session/cancel') emit({ id: promptId, result: { stopReason: 'cancelled' } });
        } });
        return { stream: { readable, writable }, mcpServers: [], idle: async () => !closed, close: async () => close() };
    });
    let servers: Record<string, unknown> = {};
    const backend = createAgyHostedBackend(host, config, () => servers);
    const row: HostedDotInputRow = { id: 'happy-input', seq: 1, epoch: 0, text: 'hello', delivery: 'queue', status: 'queued' };
    state.inputs.push(row);
    const start = () => backend.startTurn({ row, promptText: row.text, inputItems: [], settings: host.getSettings() });
    return { backend, state, row, host, events, prompts, loads, start, saved, cut: () => cut(),
        end: () => send({ id: promptId, result: { stopReason: 'end_turn' } }),
        wait: () => { respond = false; }, mismatch: () => { echoLoad = false; }, hideModel: () => { modelVisible = false; },
        gateway: (next: Record<string, unknown>) => { servers = next; }, stopWith: (reason: string) => { terminal = reason; },
        update: (update: object) => send({ method: 'session/update', params: { sessionId: originalId, update } }) };
}
beforeEach(() => { mocks.open.mockReset(); });

it('holds a live prompt, unloads after completion and loads the original AGY session without replay', async () => {
    const f = setup();
    await f.backend.connect({});
    f.wait();
    const turn = f.start();
    await vi.waitFor(() => expect(f.prompts).toHaveLength(1));
    expect(await f.backend.sleepReady()).toBe(false);
    f.end();
    await turn;
    expect(await f.backend.sleepReady()).toBe(true);
    await f.backend.disconnect();
    await f.backend.applyTaskServers({}, {});
    expect(f.loads).toEqual([originalId]);
    expect(f.prompts).toHaveLength(1);
    expect(f.host.onTransportLost).not.toHaveBeenCalled();
    await f.backend.disconnect();
});

it('persists handoff, streams only live output, reloads policy in the same native session, and retains legacy metadata', async () => {
    const f = setup();
    await f.backend.connect({});
    expect(await f.backend.readModels()).toEqual([{ code: 'other', value: 'Other', thinkingLevels: ['none'], defaultThinkingLevel: 'none' },
        { code: model, value: 'Claude Sonnet 5.5', thinkingLevels: ['low', 'high'],
        defaultThinkingLevel: 'high', isDefault: true }]);
    await f.start();
    expect(f.prompts[0]).toMatchObject({ sessionId: originalId, persisted: { input: 'dispatching', status: 'running' } });
    expect(f.saved.some(row => row.input === 'accepted')).toBe(true);
    expect(f.row.status).toBe('completed');
    expect(f.events.some(e => e.ev.text === 'Hello' && e.ev.textOffset === 0)).toBe(true);
    expect(f.backend.sessionMetadataPatch(f.host.getSettings())).toMatchObject({ hostedDotAgent: 'agy', hostedDotThreadId: originalId,
        hostedDotSettings: { model, effort: 'high' } });
    expect(f.backend.sessionMetadataPatch(f.host.getSettings()).hostedDotSettings).not.toHaveProperty('agent');
    const next = { dot_memory: {} };
    f.gateway(next); await f.backend.applyTaskServers(next, {});
    await f.backend.rotateNativeThreadIfNeeded(next, 'Updated test role');
    expect(f.loads).toEqual([originalId, originalId]); expect(f.prompts).toHaveLength(1);
    expect(f.events.some(e => e.ev.text === 'Old transcript')).toBe(false);
    expect(mocks.open.mock.lastCall?.[0]).toMatchObject({ instructions: 'Updated test role', servers: next });
    await f.backend.disconnect();
});

it('blocks a dropped in-flight prompt without replay, including when native load returns its text', async () => {
    const f = setup(); await f.backend.connect({}); f.wait();
    const active = f.start(); await vi.waitFor(() => expect(f.prompts).toHaveLength(1));
    f.cut(); await active; expect(f.row.status).toBe('unknown');
    await f.backend.reconnectAndResume({}); await f.backend.reconcileNativeThread();
    expect(f.state.status).toBe('blocked'); expect(f.prompts).toHaveLength(1); expect(f.loads).toEqual([originalId]);
    await f.backend.disconnect();
});

it('records the terminal native quota notice as a failed reply', async () => {
    const f = setup(); await f.backend.connect({}); f.wait();
    const active = f.start(); await vi.waitFor(() => expect(f.prompts).toHaveLength(1));
    const warning = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 78h38m57s.';
    f.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: warning } });
    f.end(); await active;
    expect(f.row.status).toBe('failed');
    expect(f.events.some(event => event.ev.text === warning)).toBe(true);
    await f.backend.disconnect();
});

it('does not misclassify ordinary model prose discussing quota or 429 as a native failure, while preserving partial output before quota notice', async () => {
    const prose = setup(); await prose.backend.connect({}); prose.wait();
    const proseTurn = prose.start(); await vi.waitFor(() => expect(prose.prompts).toHaveLength(1));
    const explanation = 'Summary: when an API returns 429 Too Many Requests or Quota exceeded, retry with exponential backoff.';
    prose.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: explanation } });
    prose.end(); await proseTurn;
    expect(prose.row.status).toBe('completed');
    await prose.backend.disconnect();

    const partial = setup(); await partial.backend.connect({}); partial.wait();
    const partialTurn = partial.start(); await vi.waitFor(() => expect(partial.prompts).toHaveLength(1));
    partial.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Step 1 completed: updated fileA.ts.\n' } });
    partial.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Individual quota reached. Resets in 2h15m.' } });
    partial.end(); await partialTurn;
    expect(partial.row.status).toBe('failed');
    expect(partial.events.some(event => String(event.ev.text ?? '').includes('Step 1 completed'))).toBe(true);
    await partial.backend.disconnect();
});

it('accepts a tool turn only when the native packet arrives and confirms cancel from the prompt response', async () => {
    const f = setup(); await f.backend.connect({}); f.wait();
    const active = f.start(); await vi.waitFor(() => expect(f.prompts).toHaveLength(1));
    expect(f.row.status).toBe('dispatching');
    f.update({ sessionUpdate: 'tool_call', toolCallId: 'fixture-tool', title: 'MCP test', kind: 'execute', status: 'in_progress' });
    await vi.waitFor(() => expect(f.row.status).toBe('accepted'));
    await f.backend.abortTurn(); await active; expect(f.row.status).toBe('interrupted');
    expect(f.events.at(-1).ev).toMatchObject({ t: 'turn-end', status: 'cancelled' });
    await f.backend.disconnect();
});

it('probes without prompting, rejects a missing native model and never accepts a mismatched loaded ID', async () => {
    const f = setup();
    const request = { runner: 'agy', executable: config.executable, agyHome: config.agyHome, model, effort: 'high' };
    expect((await probeAgyHostedModels(request)).find(option => option.isDefault)?.code).toBe(model);
    expect(f.prompts).toHaveLength(0);
    await f.backend.connect({}); f.mismatch();
    await expect(f.backend.reconnectAndResume({})).rejects.toThrow('hosted_native_thread_mismatch');
    f.hideModel(); expect((await probeAgyHostedModels(request)).map(option => option.code)).toEqual(['other']);
    const missing = setup(); missing.hideModel();
    await expect(missing.backend.connect({})).rejects.toThrow('hosted_model_effort_unsupported');
});

it('retains a failed close until confirmed before loading the original AGY session', async () => {
    const f = setup();
    await f.backend.connect({});
    const peer = await mocks.open.mock.results[0].value;
    const close = vi.spyOn(peer, 'close').mockRejectedValueOnce(Error('refused')).mockRejectedValueOnce(Error('still open'));
    await expect(f.backend.disconnect()).rejects.toThrow('refused');
    await expect(f.backend.applyTaskServers({}, {})).rejects.toThrow('still open');
    expect(mocks.open).toHaveBeenCalledTimes(1);
    await f.backend.applyTaskServers({}, {});
    expect(close).toHaveBeenCalledTimes(3);
    expect(f.loads).toEqual([originalId]);
    expect(f.host.onTransportLost).not.toHaveBeenCalled();
    await f.backend.disconnect();
});
