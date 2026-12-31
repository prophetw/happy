import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClientSideConnection, type ContentBlock, type SessionConfigOption, type SessionNotification } from '@agentclientprotocol/sdk';
import { classifyAgyFailure, classifyExecutorServiceError, createEnvelope, executorFailureWire, type ExecutorFailure, type SessionEnvelope } from '@slopus/happy-wire';
import { redact, redactValue } from 'happy-agent/automation';
import { flattenConfigSelectOptions } from '../agent/acp/sessionConfigMetadata';
import { AgyHostedLaunch, hash, hostedDotEffortSchema, type AgyHostedDotConfig } from '../codex/hostedDotState';
import { formatStateContinuationText } from '../codex/hostedThreadMaintenance';
import { CodexSessionTextStream } from '../codex/utils/sessionTextStream';
import { unfinishedToolCall } from '../sessionProtocol/unfinishedToolCall';
import type { HostedDotBackend, HostedDotBackendHost, HostedDotInputRow, HostedDotSettings, HostedModelOption } from '../codex/hostedDotBackend';
import { requireAgyAcp } from './engine';
import { openHostedAgyTransport, type HostedAgyMcpToolEvent } from './hostedAgyTransport';

type Transport = Awaited<ReturnType<typeof openHostedAgyTransport>>;
type Servers = Record<string, unknown>;
const nativeNotFound = '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n';
const TOOL_TEXT_LIMIT = 16_000;
const TRUNCATED_SUFFIX = '…[truncated]';

function stringifyValue(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value); } catch { return String(value); }
}

function truncateText(text: string, limit = TOOL_TEXT_LIMIT): string {
    if (text.length <= limit) return text;
    let end = Math.max(0, limit - TRUNCATED_SUFFIX.length);
    if (end > 0) {
        const code = text.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    return text.slice(0, end) + TRUNCATED_SUFFIX;
}

function extractContentText(content: unknown): string | undefined {
    if (!Array.isArray(content)) return undefined;
    const parts: string[] = [];
    for (const item of content) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const block = item as Record<string, unknown>;
        const inner = block.type === 'content' && block.content && typeof block.content === 'object' && !Array.isArray(block.content)
            ? block.content as Record<string, unknown>
            : block;
        if (inner.type === 'text' && typeof inner.text === 'string' && inner.text.length > 0) parts.push(inner.text);
    }
    return parts.length > 0 ? parts.join('\n') : undefined;
}

function formatMcpArgs(server: string, tool: string, rawArgs: unknown): Record<string, unknown> {
    const safeArgs = redactValue(rawArgs ?? {});
    const payload: Record<string, unknown> = { server, tool, arguments: safeArgs };
    if ((stringifyValue(payload)?.length ?? 0) <= TOOL_TEXT_LIMIT) return payload;
    const overhead = stringifyValue({ server, tool, arguments: '' })?.length ?? 0;
    const serialized = stringifyValue(safeArgs) ?? '';
    let budget = Math.max(0, TOOL_TEXT_LIMIT - overhead);
    let result: Record<string, unknown> = { server, tool, arguments: truncateText(serialized, budget) };
    while (budget > TRUNCATED_SUFFIX.length) {
        const overflow = (stringifyValue(result)?.length ?? 0) - TOOL_TEXT_LIMIT;
        if (overflow <= 0) break;
        budget = Math.max(TRUNCATED_SUFFIX.length, budget - overflow);
        result = { server, tool, arguments: truncateText(serialized, budget) };
    }
    return result;
}

function formatFallbackStartArgs(rawInput: unknown, content: unknown): Record<string, unknown> {
    const hasInput = rawInput !== undefined && rawInput !== null
        && !(typeof rawInput === 'object' && !Array.isArray(rawInput) && Object.keys(rawInput).length === 0);
    if (hasInput) {
        const safe = redactValue(rawInput);
        const asObject = safe !== null && typeof safe === 'object' && !Array.isArray(safe)
            ? safe as Record<string, unknown>
            : { value: safe };
        const serialized = stringifyValue(asObject) ?? '{}';
        return serialized.length <= TOOL_TEXT_LIMIT ? asObject : { truncated: true, text: truncateText(serialized) };
    }
    const text = extractContentText(content);
    return text !== undefined ? { content: truncateText(redact(text)) } : {};
}

function formatResultText(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    const safe = redactValue(raw);
    let text: string | undefined;
    if (typeof safe === 'string') {
        text = safe;
    } else if (typeof safe === 'object' && !Array.isArray(safe)) {
        const value = safe as Record<string, unknown>;
        const structured = value.structuredContent ?? value.structured_content;
        text = structured !== undefined && structured !== null
            ? stringifyValue(structured)
            : extractContentText(value.content) ?? stringifyValue(value);
    } else {
        text = stringifyValue(safe);
    }
    return text === undefined ? undefined : truncateText(text);
}

function formatContentFallback(content: unknown): string | undefined {
    const text = extractContentText(content);
    return text === undefined ? undefined : truncateText(redact(text));
}

function boundMcpFromRawInput(
    rawInput: unknown,
    resolveGateway?: (alias: string) => string | undefined,
): { server: string; tool: string; args: unknown } | undefined {
    if (!resolveGateway || !rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined;
    const input = rawInput as Record<string, unknown>;
    if (typeof input.ServerName !== 'string' || typeof input.ToolName !== 'string') return undefined;
    const server = resolveGateway(input.ServerName);
    return server ? { server, tool: input.ToolName, args: input.Arguments ?? {} } : undefined;
}

// The installed SDK leaves a request pending if its peer exits. Every RPC is also fenced by its transport.
function rpc<T>(operation: Promise<T>, signal: AbortSignal, timeoutMs?: number): Promise<T> {
    return new Promise((resolve, reject) => {
        const clean = () => { signal.removeEventListener('abort', lost); clearTimeout(timer); };
        const lost = () => { clean(); reject(Error('hosted_agy_transport_lost')); };
        const timer = timeoutMs === undefined ? undefined : setTimeout(() => { clean(); reject(Error('hosted_agy_rpc_timeout')); }, timeoutMs);
        signal.addEventListener('abort', lost, { once: true });
        if (signal.aborted) lost();
        operation.then(value => { clean(); resolve(value); }, error => { clean(); reject(error); });
    });
}

class AgySession {
    readonly connection: ClientSideConnection;
    id?: string;
    images = false;
    private options: SessionConfigOption[] = [];

    constructor(readonly transport: Transport, update: (event: SessionNotification) => void) {
        this.connection = new ClientSideConnection(() => ({
            sessionUpdate: async event => {
                if (event.update.sessionUpdate === 'config_option_update') this.options = event.update.configOptions;
                update(event);
            },
            // The transport handles only its currently authorized MCP tools. Deny any other request.
            requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        }), transport.stream);
    }

    async start(prior?: string, beforeNew?: () => void) {
        const c = this.connection;
        const info = await rpc(c.initialize({ protocolVersion: 1, clientInfo: { name: 'happy-hosted-dot', version: '1' },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }), c.signal, 15_000);
        requireAgyAcp(info.protocolVersion, info.agentCapabilities?.loadSession === true);
        this.images = info.agentCapabilities?.promptCapabilities?.image === true;
        const params = { cwd: '/project', mcpServers: this.transport.mcpServers };
        if (!prior) beforeNew?.();
        const result = prior ? await rpc(c.loadSession({ ...params, sessionId: prior }), c.signal, 30_000)
            : await rpc(c.newSession(params), c.signal, 30_000);
        // AGY typically echoes the loaded ID although base ACP makes it optional in the load response.
        const resolvedId = prior
            ? (!('sessionId' in result) || result.sessionId === undefined ? prior
                : typeof result.sessionId === 'string' && result.sessionId === prior ? result.sessionId : undefined)
            : ('sessionId' in result && typeof result.sessionId === 'string' && result.sessionId ? result.sessionId : undefined);
        if (!resolvedId) throw Error('hosted_native_thread_mismatch');
        this.id = resolvedId;
        this.options = result.configOptions ?? [];
    }

    private selector(name: string) {
        return this.options.find(option => option.type === 'select' && (option.id === name || option.category === name));
    }

    private async select(name: string, code: string) {
        const selector = this.selector(name);
        if (!selector || !flattenConfigSelectOptions(selector.options).some(option => option.code === code))
            throw Error('hosted_model_effort_unsupported');
        if (selector.currentValue === code) return;
        const response = await rpc(this.connection.setSessionConfigOption({ sessionId: this.id!, configId: selector.id, value: code }),
            this.connection.signal, 15_000);
        this.options = response.configOptions;
        if (this.selector(name)?.currentValue !== code) throw Error('hosted_model_effort_unsupported');
    }

    private modelChoices() {
        return flattenConfigSelectOptions(this.selector('model')?.options ?? []);
    }

    private currentOption(): HostedModelOption {
        const model = this.modelChoices().find(option => option.code === this.selector('model')?.currentValue);
        if (!model) throw Error('hosted_model_effort_unsupported');
        const thought = this.selector('thought_level');
        const normalize = (value: string) => value === 'extra' ? 'xhigh' : value;
        const levels = thought ? flattenConfigSelectOptions(thought.options).map(option => normalize(option.code))
            .filter(level => hostedDotEffortSchema.safeParse(level).success) : ['none'];
        const preferred = thought ? normalize(thought.currentValue) : 'none';
        if (!levels.includes(preferred)) throw Error('hosted_model_effort_unsupported');
        return { code: model.code, value: model.value, thinkingLevels: [...new Set(levels)], defaultThinkingLevel: preferred };
    }

    /** Only the disposable discovery session visits every model. */
    async discover(defaults: HostedDotSettings): Promise<HostedModelOption[]> {
        const initialModel = this.selector('model')?.currentValue;
        const models: HostedModelOption[] = [];
        for (const choice of this.modelChoices()) {
            try {
                await this.select('model', choice.code);
                models.push(this.currentOption());
            } catch (error) {
                if (!(error instanceof Error && error.message === 'hosted_model_effort_unsupported')
                    && !(error && typeof error === 'object' && 'code' in error && error.code === -32602)) throw error;
            }
        }
        if (!models.length) throw Error('hosted_model_effort_unsupported');
        const configured = models.find(option => option.code === defaults.model);
        const preferred = configured
            ?? models.find(option => option.code === initialModel) ?? models[0];
        preferred.isDefault = true;
        if (configured?.thinkingLevels.includes(defaults.effort)) configured.defaultThinkingLevel = defaults.effort;
        return models;
    }

    assertSettings(settings: HostedDotSettings) {
        const active = this.currentOption();
        if (active.code !== settings.model || active.defaultThinkingLevel !== settings.effort)
            throw Error('hosted_model_effort_unsupported');
    }

    async apply(settings: HostedDotSettings) {
        await this.select('model', settings.model);
        const option = this.currentOption();
        if (settings.model !== option.code || !option.thinkingLevels.includes(settings.effort)) throw Error('hosted_model_effort_unsupported');
        const thought = this.selector('thought_level');
        if (thought) {
            const choices = flattenConfigSelectOptions(thought.options);
            const native = choices.find(value => value.code === settings.effort)
                ?? choices.find(value => settings.effort === 'xhigh' && value.code === 'extra');
            if (!native) throw Error('hosted_model_effort_unsupported');
            await this.select('thought_level', native.code);
        }
        this.assertSettings(settings);
    }
}

export async function probeAgyHostedModels(raw: unknown): Promise<HostedModelOption[]> {
    const launch = AgyHostedLaunch.strict().parse(raw);
    return discoverHostedModels(launch.executable, launch);
}

async function discoverHostedModels(executable: string, defaults: HostedDotSettings): Promise<HostedModelOption[]> {
    const directory = await mkdtemp(join(tmpdir(), 'happy-agy-models-'));
    let transport: Transport | undefined;
    try {
        transport = await openHostedAgyTransport({ executable, agyHome: directory,
            instructions: 'Return the available model configuration.', servers: {}, currentServers: () => ({}) });
        const native = new AgySession(transport, () => {});
        await native.start();
        return await native.discover(defaults);
    } finally {
        try { await transport?.close(); } finally { await rm(directory, { recursive: true, force: true }); }
    }
}

type McpCallRecord = {
    started: boolean;
    updateSeq: number;
    server?: string;
    tool?: string;
    args?: unknown;
    publishedArgs?: string;
    hasEnd?: boolean;
    rawResult?: unknown;
    isError?: boolean;
};

type LiveTurn = {
    id: string; row: HostedDotInputRow; number: number; text: string; warning: boolean;
    started: boolean; textStream: CodexSessionTextStream; closed: Promise<void>;
    mcpCalls: Map<string, McpCallRecord>;
};

export function createAgyHostedBackend(host: HostedDotBackendHost, config: AgyHostedDotConfig, currentServers: () => Servers): HostedDotBackend {
    const state = host.state;
    let session: AgySession | undefined, live: LiveTurn | undefined;
    let currentInstructions = '', servers: Servers = {};
    const add = (envelope: SessionEnvelope) => { if (host.addOutput(envelope)) host.persist(); };
    function started(turn: LiveTurn) {
        if (turn.started) return;
        turn.started = true;
        host.onTurnStarted(turn.row, turn.id);
        add(createEnvelope('agent', { t: 'turn-start' }, { id: 'turn-start:' + turn.id, turn: turn.id }));
    }
    function visible(turn: LiveTurn, delta?: string) {
        if (!turn.text && !delta) return;
        if (delta !== undefined) turn.text += delta;
        const item = turn.id + '-' + turn.number;
        for (const envelope of turn.textStream.map({ thread_id: state.threadId, turn_id: turn.id, item_id: item,
            ...(delta === undefined ? { type: 'agent_message', message: turn.text } : { type: 'agent_message_delta', delta }) }) ?? []) add(envelope);
        if (delta === undefined) { turn.text = ''; turn.number++; }
    }
    function update(event: SessionNotification) {
        // session/load can replay complete history. Only a live local handoff owns output and receipts.
        const turn = live;
        if (!turn || event.sessionId !== state.threadId) return;
        const u = event.update;
        if (!['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(u.sessionUpdate)) return;
        // ACP updates carry a session id but no prompt id. A late completion
        // must not start the next turn or attach to it.
        if (u.sessionUpdate === 'tool_call_update' && !turn.mcpCalls.get(u.toolCallId)?.started) return;
        host.notificationTransaction(() => {
            started(turn);
            if (turn.warning) { visible(turn, nativeNotFound); turn.warning = false; }
            if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
                if (u.content.text === nativeNotFound) turn.warning = true;
                else visible(turn, u.content.text);
                return;
            }
            visible(turn);
            if (u.sessionUpdate === 'agent_thought_chunk' && u.content.type === 'text') {
                add(createEnvelope('agent', { t: 'text', text: u.content.text, thinking: true },
                    { id: turn.id + ':thought:' + turn.number++, turn: turn.id }));
            } else if (u.sessionUpdate === 'tool_call') {
                const entry = turn.mcpCalls.get(u.toolCallId) ?? { started: false, updateSeq: 0 };
                const fromRaw = entry.server && entry.tool && entry.args !== undefined
                    ? undefined
                    : boundMcpFromRawInput(u.rawInput, session?.transport.resolveGateway);
                const server = entry.server ?? fromRaw?.server;
                const tool = entry.tool ?? fromRaw?.tool;
                const rawArgs = entry.args ?? fromRaw?.args;
                let name: string;
                let args: Record<string, unknown>;
                if (server && tool) {
                    name = 'McpTool';
                    args = formatMcpArgs(server, tool, rawArgs);
                    entry.server = server;
                    entry.tool = tool;
                    entry.args = rawArgs;
                } else {
                    name = u.title || 'MCP';
                    args = formatFallbackStartArgs(u.rawInput, u.content);
                }
                const title = server && tool ? `${server}.${tool}` : name;
                entry.started = true;
                entry.publishedArgs = stringifyValue(args);
                turn.mcpCalls.set(u.toolCallId, entry);
                add(createEnvelope('agent', { t: 'tool-call-start', call: u.toolCallId, name, title, description: title, args },
                    { id: turn.id + ':call:' + u.toolCallId, turn: turn.id }));
            } else if (u.sessionUpdate === 'tool_call_update'
                && (u.status === 'completed' || u.status === 'failed' || (u.status as string) === 'cancelled')) {
                const meta = u._meta && typeof u._meta === 'object' && !Array.isArray(u._meta)
                    ? u._meta as Record<string, unknown> : undefined;
                const cancelled = (u.status as string) === 'cancelled' || meta?.['happy/toolStatus'] === 'cancelled';
                const mcp = turn.mcpCalls.get(u.toolCallId);
                const result = mcp?.hasEnd && mcp.rawResult !== undefined && mcp.rawResult !== null
                    ? formatResultText(mcp.rawResult)
                    : u.rawOutput !== undefined && u.rawOutput !== null
                        ? formatResultText(u.rawOutput)
                        : formatContentFallback(u.content);
                const isError = u.status === 'failed' || cancelled || mcp?.isError === true
                    || (u.rawOutput !== null && typeof u.rawOutput === 'object' && !Array.isArray(u.rawOutput)
                        && (u.rawOutput as Record<string, unknown>).isError === true);
                turn.mcpCalls.delete(u.toolCallId);
                add(createEnvelope('agent', {
                    t: 'tool-call-end',
                    call: u.toolCallId,
                    ...(result !== undefined ? { result } : {}),
                    isError,
                }, { id: turn.id + ':result:' + u.toolCallId, turn: turn.id }));
            }
        });
    }
    const lost = () => { host.onTransportLost(); host.wakeLoop(); };
    async function disconnect() {
        const old = session;
        if (!old) return;
        old.connection.signal.removeEventListener('abort', lost);
        await old.transport.close();
        if (session === old) session = undefined;
    }
    async function open(
        nextServers: Servers,
        instructions: string,
        options?: { forceNew?: boolean; pendingContinuation?: string },
    ) {
        await disconnect();
        const forceNew = options?.forceNew === true;
        const priorThreadId = state.threadId;
        if (!priorThreadId && (state.creating || state.inputs.some(row => ['dispatching', 'accepted', 'unknown'].includes(row.status))))
            throw Error('hosted_thread_creation_unconfirmed');
        const createNew = forceNew || !priorThreadId;
        let native!: AgySession;
        const onMcpToolEvent = (event: HostedAgyMcpToolEvent) => {
            if (session !== native) return;
            const turn = live;
            if (!turn) return;
            const entry = turn.mcpCalls.get(event.toolCallId) ?? { started: false, updateSeq: 0 };
            if (event.phase === 'start') {
                entry.server = event.server;
                entry.tool = event.tool;
                entry.args = event.args;
                turn.mcpCalls.set(event.toolCallId, entry);
                if (!entry.started) return;
                const formattedArgs = formatMcpArgs(event.server, event.tool, event.args);
                const signature = stringifyValue(formattedArgs);
                if (entry.publishedArgs === signature) return;
                entry.publishedArgs = signature;
                host.notificationTransaction(() => {
                    if (live !== turn) return;
                    started(turn);
                    visible(turn);
                    // Never pass `name` here; the app reducer overwrites `tool.title` when `name` is present.
                    add(createEnvelope('agent', { t: 'tool-call-update', call: event.toolCallId, args: formattedArgs },
                        { id: turn.id + ':call-update:' + event.toolCallId + ':' + entry.updateSeq++, turn: turn.id }));
                });
                return;
            }
            if (event.server !== undefined && entry.server === undefined) entry.server = event.server;
            if (event.tool !== undefined && entry.tool === undefined) entry.tool = event.tool;
            entry.hasEnd = true;
            entry.rawResult = event.rawResult;
            entry.isError = event.isError;
            turn.mcpCalls.set(event.toolCallId, entry);
        };
        native = new AgySession(await openHostedAgyTransport({ executable: config.executable, agyHome: config.agyHome,
            instructions, servers: nextServers, currentServers, onMcpToolEvent }), update);
        try {
            await native.start(
                createNew ? undefined : priorThreadId ?? undefined,
                !priorThreadId ? () => { state.creating = true; host.persist(); } : undefined,
            );
            if (forceNew) {
                // Validate settings before switching the durable thread anchor so a failed rotation keeps the prior thread intact.
                await native.apply(host.getSettings());
                state.threadId = native.id!;
                state.creating = false;
                state.threadInstructionsDigest = hash(instructions);
                state.threadInstructionsThreadId = native.id!;
                if (options?.pendingContinuation) state.pendingContinuation = options.pendingContinuation;
                else delete state.pendingContinuation;
                host.persist();
            } else {
                // Persist the returned anchor as soon as new/load succeeds, before a separate model RPC can fail.
                state.threadId = native.id!;
                state.creating = false;
                if (createNew) {
                    state.threadInstructionsDigest = hash(instructions);
                    state.threadInstructionsThreadId = native.id!;
                } else if (state.threadInstructionsThreadId !== state.threadId) {
                    // Legacy native threads predate thread-bound instruction tracking; clear the digest to trigger one self-healing rotation.
                    delete state.threadInstructionsDigest;
                }
                host.persist();
                await native.apply(host.getSettings());
            }
            session = native;
            servers = nextServers;
            currentInstructions = instructions;
            native.connection.signal.addEventListener('abort', lost, { once: true });
        } catch (error) {
            session = native;
            await disconnect();
            throw error;
        }
    }
    const instructionsNow = async () => host.currentInstructions(await host.readGlobalInstructions());
    const reconcile = async () => {
        host.notificationTransaction(() => {
            for (const row of state.inputs) if (row.epoch === state.epoch && ['dispatching', 'accepted', 'unknown'].includes(row.status))
                host.markUnconfirmed(row, 'hosted_input_unconfirmed');
            host.persist();
        });
    };
    return {
        runner: 'agy', supportsSteering: false, supportsBootstrap: false,
        async connect(initial) { await open(initial, await instructionsNow()); },
        async readModels() {
            const models = await discoverHostedModels(config.executable, config);
            host.saveModelsCatalog(models);
            return models;
        },
        async sleepReady() {
            return !!session && !live && session.id === state.threadId && !session.connection.signal.aborted && await session.transport.idle();
        },
        recoverNativeThread: reconcile, reconcileNativeThread: reconcile,
        async applyTaskServers(next) { await open(next, session ? currentInstructions : await instructionsNow()); return true; },
        async ensureProjectGateways(next) {
            if (!session || hash(next) !== hash(servers) || hash(next) !== hash(currentServers()))
                throw Error('hosted_project_mcp_unavailable');
        },
        async rotateNativeThreadIfNeeded(next, instructions) {
            if (!instructions) return { metadataDirty: false };
            if (live || (host.canRotate && !host.canRotate(true)) || !state.threadId || !host.admissionPermits(false)) {
                return { metadataDirty: false };
            }
            const digest = hash(instructions);
            if (state.threadInstructionsDigest === digest && state.threadInstructionsThreadId === state.threadId) {
                return { metadataDirty: false };
            }
            const pendingContinuation = formatStateContinuationText(state) ?? state.pendingContinuation;
            try {
                await open(next, instructions, { forceNew: true, pendingContinuation });
                return { metadataDirty: true };
            } catch {
                throw Error('hosted_instruction_thread_unavailable');
            }
        },
        async applySettings(next) {
            if (!session) {
                await open(servers, currentInstructions || await instructionsNow());
                return;
            }
            await session.apply(next);
        },
        async reconnectAndResume(next) { await open(next, await instructionsNow()); return true; },
        async ensureMemoryPolicy() {},
        async startTurn({ row, promptText, inputItems, settings }) {
            const native = session;
            if (!native || live || !state.threadId || native.id !== state.threadId) {
                if (!native && !live && state.threadId) { host.onTransportLost(); host.wakeLoop(); }
                throw Error('hosted_agy_not_connected');
            }
            const images = host.readPreparedImages(inputItems);
            if (images.length && !native.images) {
                host.rejectInput(row, { code: 'hosted_model_image_unsupported', reason: '当前 AGY 模型不支持图片输入。' }); host.persist(); return;
            }
            if (!promptText && !images.length) throw Error('hosted_agy_empty_input');
            if (hash(currentServers()) !== hash(servers) ||
                !host.admissionPermits(false) || host.isStopping() || session !== native) return;
            native.assertSettings(settings);
            const continuation = state.pendingContinuation;
            const effectiveText = continuation ? (promptText ? `${continuation}\n\n${promptText}` : continuation) : promptText;
            const content: ContentBlock[] = effectiveText ? [{ type: 'text', text: effectiveText }] : [];
            for (const image of images) content.push({ type: 'image', data: image.data, mimeType: image.mediaType });
            let settled!: () => void;
            const closed = new Promise<void>(resolve => { settled = resolve; });
            const turn: LiveTurn = { id: 'agy-' + hash([state.epoch, row.id]), row, started: false, number: 0, text: '',
                warning: false, textStream: new CodexSessionTextStream(), closed, mcpCalls: new Map() };
            row.status = 'dispatching'; row.turnId = turn.id; row.beforeTurns = []; state.status = 'running';
            if (continuation !== undefined) delete state.pendingContinuation;
            host.persist(); // Durable intent precedes the only native send. Never replay it from session/load history.
            live = turn;
            const nativeAgyOutputFailure = (text: string): ExecutorFailure | undefined => {
                const trimmed = text.trim();
                if (!trimmed) return undefined;
                const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
                const tail = lines.at(-1) ?? '';
                // Only anchored AGY provider warnings or strict JSON-RPC error envelopes count;
                // ordinary model prose discussing quota/429 must never be misclassified as failure.
                if (/^⚠\s*Individual quota reached\b/i.test(tail)) return classifyAgyFailure(tail);
                if (/^⚠\s*Individual quota reached\b/i.test(trimmed)) return classifyAgyFailure(trimmed);
                if (/^(?:Error:\s*)?\{[\s\S]*\}$/.test(tail)) return classifyExecutorServiceError(tail);
                return undefined;
            };
            const hostedAgyInputFailure = (failure: ExecutorFailure | undefined) => {
                if (!failure) return { code: 'hosted_model_failed', reason: 'AGY 未能完成本轮回复。' };
                const byKind: Record<string, { code: string; reason: string }> = {
                    quota: { code: 'hosted_model_usage_limit', reason: 'AGY 账号配额已用尽。' },
                    rate_limit: { code: 'hosted_model_rate_limited', reason: 'AGY 服务临时限流或过载，请稍后重试。' },
                    network: { code: 'hosted_model_network_error', reason: '连接 AGY 服务失败，请检查网络后重试。' },
                    model_error: { code: 'hosted_model_unavailable', reason: '当前 AGY 模型不可用，请切换其他可用模型后重试。' },
                    process_interrupted: { code: 'hosted_model_failed', reason: 'AGY 执行进程意外中断。' },
                };
                const base = byKind[failure.failureKind] ?? { code: 'hosted_model_failed', reason: 'AGY 未能完成本轮回复。' };
                return { ...base, ...executorFailureWire(failure) };
            };
            const finish = (status: 'completed' | 'failed' | 'interrupted', explicitFailure?: ExecutorFailure) => host.notificationTransaction(() => {
                const outputFailure = explicitFailure ?? (status === 'completed' ? nativeAgyOutputFailure(turn.text) : undefined);
                if (outputFailure) status = 'failed';
                started(turn); visible(turn);
                const turnStatus = status === 'interrupted' ? 'cancelled' : status;
                for (const [call, entry] of turn.mcpCalls) {
                    if (!entry.started) continue;
                    // A gateway receipt may have arrived without ACP's final update.
                    add(entry.hasEnd ? createEnvelope('agent', {
                        t: 'tool-call-end', call, result: formatResultText(entry.rawResult), isError: entry.isError,
                    }, { id: turn.id + ':result:' + call, turn: turn.id }) : unfinishedToolCall(turn.id, call, turnStatus));
                }
                add(createEnvelope('agent', { t: 'turn-end', status: turnStatus,
                    ...(outputFailure ? { errorCode: outputFailure.errorCode } : {}), ...executorFailureWire(outputFailure) },
                    { id: 'turn-end:' + turn.id, turn: turn.id }));
                host.finishInput(row, { status, ...(status === 'failed' ? { failure: hostedAgyInputFailure(outputFailure) } : {}) });
                host.persist();
            });
            try {
                const result = await rpc(native.connection.prompt({ sessionId: native.id!, prompt: content,
                    _meta: { hostedDotInputId: turn.id } }), native.connection.signal);
                if (result.stopReason === 'cancelled') finish('interrupted');
                else if (result.stopReason === 'end_turn') finish(turn.warning ? 'failed' : 'completed');
                else if (['max_tokens', 'max_turn_requests', 'refusal'].includes(result.stopReason)) finish('failed');
                else throw Error('hosted_input_unconfirmed');
            } catch (error) {
                if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'number') {
                    const errObj = error as Record<string, unknown>;
                    const payload = JSON.stringify({
                        code: errObj.code,
                        message: typeof errObj.message === 'string' ? errObj.message : 'AGY error',
                        ...(errObj.data && typeof errObj.data === 'object' ? { data: errObj.data } : {}),
                    });
                    finish('failed', classifyExecutorServiceError(payload));
                }
                else { host.markUnconfirmed(row, 'hosted_input_unconfirmed'); host.persist(); }
            } finally { turn.mcpCalls.clear(); live = undefined; settled(); }
        },
        async abortTurn(options) {
            const turn = live, native = session;
            if (!turn || !native?.id) return;
            try {
                await rpc(Promise.all([native.connection.cancel({ sessionId: native.id }), turn.closed]), native.connection.signal,
                    options?.gracePeriodMs ?? 3_000);
            } catch {
                if (live === turn) { host.markUnconfirmed(turn.row, 'hosted_input_unconfirmed'); host.persist(); }
                await disconnect(); host.onTransportLost(); host.wakeLoop();
            }
        },
        sessionMetadataPatch(settings) { return { flavor: 'agy', agyAcpSessionId: state.threadId ?? undefined,
            hostedDotThreadId: state.threadId ?? undefined, hostedDotAgent: 'agy', hostedDotSettings: { ...settings },
            currentModelCode: settings.model, currentThoughtLevelCode: settings.effort }; },
        disconnect,
    };
}
