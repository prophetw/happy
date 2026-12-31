import { beforeEach, expect, it, vi } from 'vitest';
import type { HostedDotBackendHost, HostedDotInputRow } from '../codex/hostedDotBackend';
import { AgyHostedDotConfig, hash, type HostedState } from '../codex/hostedDotState';
import { createAgyHostedBackend, probeAgyHostedModels } from './hostedAgyRunner';

import type { HostedAgyMcpToolEvent } from './hostedAgyTransport';

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('./hostedAgyTransport', () => ({ openHostedAgyTransport: mocks.open }));
const model = 'claude-sonnet-5-5', originalId = 'agy-native-session';
const config = AgyHostedDotConfig.parse({ runner: 'agy', version: 1, dotId: '00000000-0000-4000-8000-000000000001',
    directory: '/tmp/fixture-dot', sessionId: 'happy-session', happyHome: '/tmp/fixture-happy', agyHome: '/tmp/private-agy',
    executable: '/fixture/isolated-launcher', serverUrl: 'http://127.0.0.1:8123', instruction: 'Test role', model, effort: 'high' });

function setup(protocolVersion = 1, loadSession = true, agentVersion = '1.6.7') {
    const prompts: any[] = [], loads: string[] = [], news: string[] = [], events: any[] = [], saved: Array<{ status: string; input?: string; pendingContinuation?: string }> = [];
    let send!: (value: object) => void, cut!: () => void, promptId: number, activeSessionId = originalId, newCount = 0;
    let terminal = 'end_turn', loadSessionIdMode: 'echo' | 'mismatch' | 'omit' = 'echo', respond = true, modelVisible = true;
    let failNextNew = false, allowRotate = true, allowAdmission = true;
    let emitMcpEvent: ((event: HostedAgyMcpToolEvent) => void) | undefined;
    const aliases = new Map<string, string>();
    const state = { epoch: 0, threadId: null, inputs: [], outputs: [], creating: false, status: 'starting' } as unknown as HostedState;
    const host = { dir: config.directory, config, state, getSettings: () => ({ model, effort: 'high' }),
        currentInstructions: () => 'Test role', readGlobalInstructions: async () => ({}),
        notificationTransaction: (fn: () => void) => fn(),
        addOutput: (event: any) => {
            events.push(event);
            state.outputs.push({ localId: `hosted:${state.epoch}:${event.id}`, envelope: event, sent: true });
            return true;
        },
        persist: () => { saved.push({ status: state.status, input: state.inputs.at(-1)?.status, pendingContinuation: state.pendingContinuation }); },
        onTurnStarted: (row: HostedDotInputRow) => { row.status = 'accepted'; },
        finishInput: (row: HostedDotInputRow, outcome: { status: HostedDotInputRow['status'] }) => { row.status = outcome.status; },
        markUnconfirmed: (row: HostedDotInputRow) => { row.status = 'unknown'; state.status = 'blocked'; },
        canRotate: () => allowRotate,
        saveModelsCatalog: vi.fn(), onTransportLost: vi.fn(), wakeLoop: vi.fn(), isStopping: () => false, admissionPermits: () => allowAdmission,
        readPreparedImages: () => [], rejectInput: vi.fn() } as unknown as HostedDotBackendHost;
    mocks.open.mockImplementation(async ({ agyHome, onMcpToolEvent }) => {
        if (agyHome === config.agyHome) emitMcpEvent = onMcpToolEvent;
        let emit!: (value: object) => void, close!: () => void;
        let selected = 'other', effort = 'low', closed = false, connSessionId = originalId;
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
            if (msg.method === 'initialize') reply({ protocolVersion, agentInfo: { name: 'Antigravity ACP Server', version: agentVersion },
                agentCapabilities: { loadSession, promptCapabilities: { image: true } } });
            if (msg.method === 'session/new') {
                if (agyHome === config.agyHome && failNextNew) {
                    failNextNew = false;
                    emit({ id: msg.id, error: { code: -32000, message: 'new session failed' } });
                    return;
                }
                const createdId = agyHome === config.agyHome
                    ? (++newCount === 1 ? originalId : `${originalId}-${newCount}`)
                    : 'probe-session';
                connSessionId = createdId;
                if (agyHome === config.agyHome) { activeSessionId = createdId; news.push(createdId); }
                reply({ sessionId: createdId, configOptions: options() });
            }
            if (msg.method === 'session/load') {
                loads.push(msg.params.sessionId);
                connSessionId = msg.params.sessionId;
                if (agyHome === config.agyHome) activeSessionId = msg.params.sessionId;
                emit({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Old transcript' } } } });
                const loadReply: Record<string, unknown> = { configOptions: options() };
                if (loadSessionIdMode === 'echo') loadReply.sessionId = msg.params.sessionId;
                else if (loadSessionIdMode === 'mismatch') loadReply.sessionId = 'foreign-session';
                reply(loadReply);
            }
            if (msg.method === 'session/set_config_option') {
                if (msg.params.configId === 'model') selected = msg.params.value; else effort = msg.params.value;
                reply({ configOptions: options() });
            }
            if (msg.method === 'session/prompt') {
                promptId = msg.id; prompts.push({ ...msg.params, persisted: saved.at(-1) });
                if (respond) {
                    emit({ method: 'session/update', params: { sessionId: connSessionId, update: { sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: 'Hello' } } } });
                    reply({ stopReason: terminal });
                }
            }
            if (msg.method === 'session/cancel') emit({ id: promptId, result: { stopReason: 'cancelled' } });
        } });
        return {
            stream: { readable, writable },
            mcpServers: [],
            resolveGateway: (alias: string) => aliases.get(alias),
            idle: async () => !closed,
            close: async () => close(),
        };
    });
    let servers: Record<string, unknown> = {};
    const backend = createAgyHostedBackend(host, config, () => servers);
    const row: HostedDotInputRow = { id: 'happy-input', seq: 1, epoch: 0, text: 'hello', delivery: 'queue', status: 'queued' };
    state.inputs.push(row);
    const start = (targetRow = row) => backend.startTurn({ row: targetRow, promptText: targetRow.text, inputItems: [], settings: host.getSettings() });
    return { backend, state, row, host, events, prompts, loads, news, start, saved, cut: () => cut(),
        end: () => send({ id: promptId, result: { stopReason: 'end_turn' } }),
        wait: () => { respond = false; },
        mismatch: () => { loadSessionIdMode = 'mismatch'; },
        omitLoadSessionId: () => { loadSessionIdMode = 'omit'; },
        hideModel: () => { modelVisible = false; },
        showModel: () => { modelVisible = true; },
        failNew: () => { failNextNew = true; },
        setCanRotate: (value: boolean) => { allowRotate = value; },
        setAdmission: (value: boolean) => { allowAdmission = value; },
        gateway: (next: Record<string, unknown>) => { servers = next; }, stopWith: (reason: string) => { terminal = reason; },
        alias: (short: string, source: string) => { aliases.set(short, source); },
        mcpEvent: (event: HostedAgyMcpToolEvent) => emitMcpEvent?.(event),
        update: (update: object) => send({ method: 'session/update', params: { sessionId: activeSessionId, update } }) };
}
beforeEach(() => { mocks.open.mockReset(); });

it.each([[2, true, 'AGY_ACP_PROTOCOL_UNSUPPORTED'], [1, false, 'AGY_ACP_LOAD_REQUIRED']] as const)(
    'rejects incompatible hosted ACP (%s, load %s) before prompting', async (protocol, load, code) => {
        const f = setup(protocol, load);
        await expect(f.backend.connect({})).rejects.toMatchObject({ code });
        expect(f.prompts).toEqual([]);
    });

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

it.each(['1.5.27', '1.6.4', '1.6.5', '1.6.7', '9.8.7'] as const)(
    'accepts ACP-capable AGY %s and supports omitted optional sessionId on session/load', async version => {
        const f = setup(1, true, version);
        await f.backend.connect({});
        expect(f.state.threadId).toBe(originalId);
        expect(f.state.threadInstructionsThreadId).toBe(originalId);
        expect(f.state.threadInstructionsDigest).toBe(hash('Test role'));
        f.omitLoadSessionId();
        await f.backend.reconnectAndResume({});
        expect(f.state.threadId).toBe(originalId);
        expect(f.loads).toEqual([originalId]);
        await f.backend.disconnect();
    });

it('persists handoff, streams only live output, rotates to a fresh native session with continuation on instruction change, and retains legacy metadata', async () => {
    const f = setup();
    await f.backend.connect({});
    expect(f.state.threadInstructionsDigest).toBe(hash('Test role'));
    expect(f.state.threadInstructionsThreadId).toBe(originalId);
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
    f.gateway(next);
    await f.backend.applyTaskServers(next, {});
    expect(f.loads).toEqual([originalId]);
    expect(f.state.threadId).toBe(originalId);
    expect(f.state.threadInstructionsDigest).toBe(hash('Test role'));
    expect(f.events.some(e => e.ev.text === 'Old transcript')).toBe(false);

    const rotated = await f.backend.rotateNativeThreadIfNeeded(next, 'Updated test role');
    expect(rotated).toEqual({ metadataDirty: true });
    expect(f.loads).toEqual([originalId]);
    expect(f.news).toEqual([originalId, `${originalId}-2`]);
    expect(f.state.threadId).toBe(`${originalId}-2`);
    expect(f.state.threadInstructionsDigest).toBe(hash('Updated test role'));
    expect(f.state.threadInstructionsThreadId).toBe(`${originalId}-2`);
    expect(f.state.pendingContinuation).toContain('hello');
    expect(f.state.pendingContinuation).toContain('Hello');
    expect(mocks.open.mock.lastCall?.[0]).toMatchObject({ instructions: 'Updated test role', servers: next });

    // Guarded bail-out must not prematurely consume pendingContinuation.
    const row2: HostedDotInputRow = { id: 'happy-input-2', seq: 2, epoch: 0, text: 'second turn', delivery: 'queue', status: 'queued' };
    f.state.inputs.push(row2);
    f.setAdmission(false);
    await f.start(row2);
    expect(f.prompts).toHaveLength(1);
    expect(f.state.pendingContinuation).toBeDefined();

    // First turn on rotated thread prepends continuation and persists its removal atomically with dispatching.
    f.setAdmission(true);
    await f.start(row2);
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1].sessionId).toBe(`${originalId}-2`);
    expect(f.prompts[1].prompt[0].text).toContain('<hosted_thread_continuation>');
    expect(f.prompts[1].prompt[0].text).toContain('hello');
    expect(f.prompts[1].prompt[0].text).toContain('second turn');
    expect(f.prompts[1].persisted).toMatchObject({ input: 'dispatching', status: 'running', pendingContinuation: undefined });
    expect(f.state.pendingContinuation).toBeUndefined();

    // Subsequent turn does not repeat continuation.
    const row3: HostedDotInputRow = { id: 'happy-input-3', seq: 3, epoch: 0, text: 'third turn', delivery: 'queue', status: 'queued' };
    f.state.inputs.push(row3);
    await f.start(row3);
    expect(f.prompts[2].prompt[0].text).toBe('third turn');
    await f.backend.disconnect();
});

it('does not overwrite digest on session/load and self-heals legacy threads missing threadInstructionsThreadId', async () => {
    const f = setup();
    const legacyId = 'legacy-agy-session';
    // Simulate a legacy persisted AGY thread created before threadInstructionsThreadId existed.
    f.state.threadId = legacyId;
    f.state.threadInstructionsDigest = hash('Test role');
    f.state.inputs[0].status = 'completed';
    f.state.outputs.push({ localId: 'hosted:0:old', envelope: { role: 'agent', ev: { t: 'text', text: 'Legacy answer' } }, sent: true });

    await f.backend.connect({});
    expect(f.loads).toEqual([legacyId]);
    expect(f.news).toEqual([]);
    expect(f.state.threadId).toBe(legacyId);
    // Clearing digest on legacy session/load schedules a single self-healing rotation before the next turn.
    expect(f.state.threadInstructionsDigest).toBeUndefined();

    const healed = await f.backend.rotateNativeThreadIfNeeded({}, 'Test role');
    expect(healed).toEqual({ metadataDirty: true });
    expect(f.state.threadId).toBe(originalId);
    expect(f.state.threadInstructionsDigest).toBe(hash('Test role'));
    expect(f.state.threadInstructionsThreadId).toBe(originalId);
    expect(f.state.pendingContinuation).toContain('Legacy answer');

    // Subsequent session/load when instructions are unchanged must preserve digest and avoid re-rotating.
    await f.backend.reconnectAndResume({});
    expect(f.state.threadInstructionsDigest).toBe(hash('Test role'));
    expect(await f.backend.rotateNativeThreadIfNeeded({}, 'Test role')).toEqual({ metadataDirty: false });
    expect(f.news).toEqual([originalId]);

    // If global instructions change while offline, reconnectAndResume must NOT stamp the new digest on session/load.
    f.host.currentInstructions = () => 'Updated while offline';
    await f.backend.reconnectAndResume({});
    expect(f.state.threadInstructionsDigest).toBe(hash('Test role'));
    expect(await f.backend.rotateNativeThreadIfNeeded({}, 'Updated while offline')).toEqual({ metadataDirty: true });
    expect(f.state.threadId).toBe(`${originalId}-2`);
    expect(f.state.threadInstructionsDigest).toBe(hash('Updated while offline'));
    expect(f.state.threadInstructionsThreadId).toBe(`${originalId}-2`);
    await f.backend.disconnect();
});

it('preserves old threadId and instruction state on rotation failure and throws hosted_instruction_thread_unavailable', async () => {
    const f = setup();
    await f.backend.connect({});
    const oldDigest = f.state.threadInstructionsDigest;
    expect(f.state.threadId).toBe(originalId);

    // Case 1: session/new fails during rotation.
    f.failNew();
    await expect(f.backend.rotateNativeThreadIfNeeded({}, 'Updated role v2')).rejects.toThrow('hosted_instruction_thread_unavailable');
    expect(f.state.threadId).toBe(originalId);
    expect(f.state.creating).toBe(false);
    expect(f.state.threadInstructionsDigest).toBe(oldDigest);
    expect(f.state.threadInstructionsThreadId).toBe(originalId);
    expect(f.state.pendingContinuation).toBeUndefined();

    // Case 2: session/new succeeds but model/effort apply fails during rotation -> still preserves old threadId.
    f.hideModel();
    await expect(f.backend.rotateNativeThreadIfNeeded({}, 'Updated role v2')).rejects.toThrow('hosted_instruction_thread_unavailable');
    expect(f.state.threadId).toBe(originalId);
    expect(f.state.creating).toBe(false);
    expect(f.state.threadInstructionsDigest).toBe(oldDigest);
    expect(f.state.threadInstructionsThreadId).toBe(originalId);
    expect(f.state.pendingContinuation).toBeUndefined();

    // If instructions revert while disconnected after a failed rotation, startTurn signals transport loss instead of spinning silently.
    await expect(f.start()).rejects.toThrow('hosted_agy_not_connected');
    expect(f.host.onTransportLost).toHaveBeenCalledTimes(1);
    expect(f.host.wakeLoop).toHaveBeenCalledTimes(1);

    // Recovery and retry succeed once the model is available again.
    f.showModel();
    await f.backend.reconnectAndResume({});
    expect(await f.backend.rotateNativeThreadIfNeeded({}, 'Updated role v2')).toEqual({ metadataDirty: true });
    expect(f.state.threadId).toBe(`${originalId}-3`);
    expect(f.state.threadInstructionsDigest).toBe(hash('Updated role v2'));
    expect(f.state.threadInstructionsThreadId).toBe(`${originalId}-3`);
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
    expect(f.events.slice(-2)).toMatchObject([
        { turn: f.row.turnId, ev: { t: 'tool-call-end', call: 'fixture-tool', isError: true, result: 'Operation cancelled' } },
        { turn: f.row.turnId, ev: { t: 'turn-end', status: 'cancelled' } },
    ]);
    const next = f.start({ ...f.row, id: 'second', seq: 2, status: 'queued', turnId: undefined });
    await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
    f.update({ sessionUpdate: 'tool_call_update', toolCallId: 'fixture-tool', status: 'completed', rawOutput: 'late' });
    f.update({ sessionUpdate: 'tool_call', toolCallId: 'second-tool', title: 'MCP test', kind: 'execute', status: 'in_progress' });
    await vi.waitFor(() => expect(f.events.at(-1).ev.call).toBe('second-tool'));
    f.mcpEvent({ phase: 'end', toolCallId: 'second-tool', rawResult: 'receipt', isError: false });
    f.end();
    await next;
    expect(f.events.filter(e => e.ev.t === 'tool-call-end')).toMatchObject([
        { ev: { call: 'fixture-tool', isError: true } },
        { ev: { call: 'second-tool', isError: false, result: 'receipt' } },
    ]);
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

it('maps bound dot_memory calls to Codex-compatible McpTool events and preserves recall JSON', async () => {
    const f = setup();
    f.alias('g123456789abc', 'dot_memory');
    f.gateway({ dot_memory: {} });
    await f.backend.connect({ dot_memory: {} });
    f.wait();
    const active = f.start();
    await vi.waitFor(() => expect(f.prompts).toHaveLength(1));

    const recallPayload = { ok: true, scope: 'user', memories: [{ key: 'reply_lang', value: 'zh-CN', source: 'explicit' }] };
    f.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'mem-1',
        title: 'call_mcp_tool',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { ServerName: 'g123456789abc', ToolName: 'dot_memory_recall', Arguments: { query: '偏好' } },
    });
    await vi.waitFor(() => expect(f.events.some(e => e.ev.t === 'tool-call-start')).toBe(true));
    f.mcpEvent({ phase: 'start', toolCallId: 'mem-1', server: 'dot_memory', tool: 'dot_memory_recall', args: { query: '偏好' } });
    f.mcpEvent({
        phase: 'end',
        toolCallId: 'mem-1',
        server: 'dot_memory',
        tool: 'dot_memory_recall',
        rawResult: {
            structuredContent: recallPayload,
            content: [{ type: 'text', text: '{"ok":true,"memories":[]}' }],
        },
        isError: false,
    });
    f.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'mem-1',
        status: 'completed',
        rawOutput: { ignored: true },
        content: [{ type: 'content', content: { type: 'text', text: 'fallback ignored' } }],
    });
    f.end();
    await active;

    const startEv = f.events.find(e => e.ev.t === 'tool-call-start')?.ev;
    expect(startEv).toEqual({
        t: 'tool-call-start',
        call: 'mem-1',
        name: 'McpTool',
        title: 'dot_memory.dot_memory_recall',
        description: 'dot_memory.dot_memory_recall',
        args: { server: 'dot_memory', tool: 'dot_memory_recall', arguments: { query: '偏好' } },
    });
    expect(f.events.some(e => e.ev.t === 'tool-call-update')).toBe(false);
    const endEv = f.events.find(e => e.ev.t === 'tool-call-end')?.ev;
    expect(endEv).toMatchObject({ t: 'tool-call-end', call: 'mem-1', isError: false });
    expect(JSON.parse(endEv.result)).toEqual(recallPayload);
    await f.backend.disconnect();
});

it('supplements args via tool-call-update without name, handles business isError, thrown errors, and cancelled', async () => {
    const f = setup();
    const serverName = 'happy_mcp-139600ec-9661-4adc-9b81-3f074bba36b1';
    f.gateway({ [serverName]: {} });
    await f.backend.connect({ [serverName]: {} });
    f.wait();
    const active = f.start();
    await vi.waitFor(() => expect(f.prompts).toHaveLength(1));

    const refusal = { ok: false, dispatch: 'not_sent', error: { code: 'DOT_AGENT_NOT_ALLOWED', retryable: false } };
    f.update({ sessionUpdate: 'tool_call', toolCallId: 'dispatch-1', title: 'MCP', kind: 'execute', status: 'pending' });
    await vi.waitFor(() => expect(f.events.some(e => e.ev.t === 'tool-call-start' && e.ev.call === 'dispatch-1')).toBe(true));
    f.mcpEvent({ phase: 'start', toolCallId: 'dispatch-1', server: serverName, tool: 'happy_create_task', args: { title: 'fix' } });
    f.mcpEvent({
        phase: 'end',
        toolCallId: 'dispatch-1',
        server: serverName,
        tool: 'happy_create_task',
        rawResult: { isError: true, content: [{ type: 'text', text: JSON.stringify(refusal) }] },
        isError: true,
    });
    f.update({ sessionUpdate: 'tool_call_update', toolCallId: 'dispatch-1', status: 'completed' });

    f.update({ sessionUpdate: 'tool_call', toolCallId: 'err-1', title: 'MCP', kind: 'execute', status: 'pending' });
    await vi.waitFor(() => expect(f.events.some(e => e.ev.t === 'tool-call-start' && e.ev.call === 'err-1')).toBe(true));
    f.mcpEvent({ phase: 'end', toolCallId: 'err-1', server: serverName, tool: 'happy_send', rawResult: 'gateway boom Bearer secret123', isError: true });
    f.update({ sessionUpdate: 'tool_call_update', toolCallId: 'err-1', status: 'failed' });

    f.update({ sessionUpdate: 'tool_call', toolCallId: 'cancel-1', title: 'Shell', kind: 'execute', status: 'pending' });
    await vi.waitFor(() => expect(f.events.some(e => e.ev.t === 'tool-call-start' && e.ev.call === 'cancel-1')).toBe(true));
    f.update({ sessionUpdate: 'tool_call_update', toolCallId: 'cancel-1', status: 'failed', _meta: { 'happy/toolStatus': 'cancelled' } });

    f.end();
    await active;

    const updateEv = f.events.find(e => e.ev.t === 'tool-call-update' && e.ev.call === 'dispatch-1')?.ev;
    expect(updateEv).toEqual({
        t: 'tool-call-update',
        call: 'dispatch-1',
        args: { server: serverName, tool: 'happy_create_task', arguments: { title: 'fix' } },
    });
    expect(updateEv).not.toHaveProperty('name');

    const dispatchEnd = f.events.find(e => e.ev.t === 'tool-call-end' && e.ev.call === 'dispatch-1')?.ev;
    expect(dispatchEnd).toMatchObject({ t: 'tool-call-end', call: 'dispatch-1', isError: true });
    expect(JSON.parse(dispatchEnd.result)).toEqual(refusal);

    const errEnd = f.events.find(e => e.ev.t === 'tool-call-end' && e.ev.call === 'err-1')?.ev;
    expect(errEnd).toEqual({ t: 'tool-call-end', call: 'err-1', result: 'gateway boom Bearer [REDACTED]', isError: true });

    const cancelEnd = f.events.find(e => e.ev.t === 'tool-call-end' && e.ev.call === 'cancel-1')?.ev;
    expect(cancelEnd).toEqual({ t: 'tool-call-end', call: 'cancel-1', isError: true });
    await f.backend.disconnect();
});

it('falls back to ACP rawInput, rawOutput, and content and applies recursive redaction and 16KB truncation', async () => {
    const f = setup();
    f.alias('gdeadbeef0001', 'dot_memory');
    f.gateway({ dot_memory: {} });
    await f.backend.connect({ dot_memory: {} });
    f.wait();
    const active = f.start();
    await vi.waitFor(() => expect(f.prompts).toHaveLength(1));

    f.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'raw-1',
        title: 'Custom',
        kind: 'other',
        status: 'in_progress',
        rawInput: { note: 'hello', api_key: 'sk-topsecret', auth: 'Bearer abcdef' },
    });
    f.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'raw-1',
        status: 'completed',
        rawOutput: { ok: true, access_token: 'raw-tok', nested: { secret: 's' } },
        content: [{ type: 'content', content: { type: 'text', text: 'should lose to rawOutput' } }],
    });

    f.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'content-1',
        title: '',
        kind: 'other',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'input Bearer tok999' } }],
    });
    f.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'content-1',
        status: 'completed',
        content: [
            { type: 'content', content: { type: 'text', text: 'line1' } },
            { type: 'content', content: { type: 'text', text: 'line2 token=xyz' } },
        ],
    });

    const huge = 'x'.repeat(15_900) + '😀'.repeat(60);
    f.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'big-1',
        title: 'call_mcp_tool',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { ServerName: 'gdeadbeef0001', ToolName: 'dot_memory_write', Arguments: { api_key: 'raw-key', body: huge } },
    });
    f.mcpEvent({ phase: 'end', toolCallId: 'big-1', server: 'dot_memory', tool: 'dot_memory_write', rawResult: 'r'.repeat(20_000), isError: false });
    f.update({ sessionUpdate: 'tool_call_update', toolCallId: 'big-1', status: 'completed' });

    await vi.waitFor(() => expect(f.events.some(e => e.ev.t === 'tool-call-end' && e.ev.call === 'big-1')).toBe(true));
    f.end();
    await active;

    const rawStart = f.events.find(e => e.ev.t === 'tool-call-start' && e.ev.call === 'raw-1')?.ev;
    expect(rawStart).toMatchObject({ name: 'Custom', title: 'Custom', args: { note: 'hello', api_key: '[REDACTED]', auth: 'Bearer [REDACTED]' } });
    const rawEnd = f.events.find(e => e.ev.t === 'tool-call-end' && e.ev.call === 'raw-1')?.ev;
    expect(JSON.parse(rawEnd.result)).toEqual({ ok: true, access_token: '[REDACTED]', nested: { secret: '[REDACTED]' } });

    const contentStart = f.events.find(e => e.ev.t === 'tool-call-start' && e.ev.call === 'content-1')?.ev;
    expect(contentStart).toMatchObject({ name: 'MCP', title: 'MCP', args: { content: 'input Bearer [REDACTED]' } });
    const contentEnd = f.events.find(e => e.ev.t === 'tool-call-end' && e.ev.call === 'content-1')?.ev;
    expect(contentEnd).toEqual({ t: 'tool-call-end', call: 'content-1', result: 'line1\nline2 token=[REDACTED]', isError: false });

    const bigStart = f.events.find(e => e.ev.t === 'tool-call-start' && e.ev.call === 'big-1')?.ev;
    expect(bigStart.args.server).toBe('dot_memory');
    expect(bigStart.args.tool).toBe('dot_memory_write');
    expect(typeof bigStart.args.arguments).toBe('string');
    expect(bigStart.args.arguments).toContain('[REDACTED]');
    expect(bigStart.args.arguments).not.toContain('raw-key');
    expect(bigStart.args.arguments.endsWith('…[truncated]')).toBe(true);
    expect(bigStart.args.arguments.isWellFormed()).toBe(true);
    expect(JSON.stringify(bigStart.args).length).toBeLessThanOrEqual(16_000);

    const bigEnd = f.events.find(e => e.ev.t === 'tool-call-end' && e.ev.call === 'big-1')?.ev;
    expect(bigEnd.result.length).toBeLessThanOrEqual(16_000);
    expect(bigEnd.result.endsWith('…[truncated]')).toBe(true);
    await f.backend.disconnect();
});
