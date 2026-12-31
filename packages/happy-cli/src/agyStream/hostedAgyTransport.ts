import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, realpath, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { ndJsonStream, type NewSessionRequest } from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { linuxChildPids } from '../codex/taskSleepProcesses';
import { HostedTaskGateway } from '../codex/hostedDotState';

export type HostedAgyMcpToolEvent =
    | { phase: 'start'; toolCallId: string; server: string; tool: string; args: Record<string, unknown> }
    | { phase: 'end'; toolCallId: string; server?: string; tool?: string; rawResult: unknown; isError: boolean };

type Options = {
    executable: string;
    agyHome: string;
    instructions: string;
    servers: Record<string, unknown>;
    currentServers(): Record<string, unknown>;
    onMcpToolEvent?(event: HostedAgyMcpToolEvent): void;
};

type McpCall = { ServerName: string; ToolName: string; Arguments: Record<string, unknown> };
type AcpStream = ReturnType<typeof ndJsonStream>;
type AcpMessage = AcpStream['readable'] extends ReadableStream<infer Message> ? Message : never;
const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function nativeMcpCall(tool: Record<string, unknown>): McpCall | undefined {
    const { ServerName, ToolName, Arguments } = record(tool.args);
    if (tool.name !== 'call_mcp_tool' || tool.kind !== 'execute' || typeof ServerName !== 'string'
        || typeof ToolName !== 'string' || !Arguments || typeof Arguments !== 'object' || Array.isArray(Arguments)) return;
    const call = { ServerName, ToolName, Arguments: Arguments as Record<string, unknown> };
    return isDeepStrictEqual(tool.args, call) && isDeepStrictEqual(tool.rawInput, call) ? call : undefined;
}

/** AGY ACP carries its typed tool identity in extension fields removed by the generic ACP SDK. */
class AgyApprovals {
    private session?: string;
    private request: unknown;
    private observed = new Map<string, McpCall>();
    private issued = new Set<string>();
    private pending = new Map<string, McpCall>();
    readonly active = new Map<string, AbortController>();
    constructor(
        private allows: (call: McpCall) => boolean,
        private onReject?: (toolCallId: string, call: McpCall, reason: string) => void,
    ) {}

    reset() {
        this.session = undefined;
        this.request = undefined;
        this.observed.clear();
        this.issued.clear();
        this.pending.clear();
        for (const controller of this.active.values()) controller.abort();
        this.active.clear();
    }

    outgoing(message: AcpMessage) {
        if (!('method' in message)) return;
        if (message.method === 'session/cancel') this.reset();
        if (message.method === 'session/prompt' && 'id' in message) {
            this.reset();
            const id = record(message.params).sessionId;
            if (typeof id === 'string') { this.session = id; this.request = message.id; }
        }
    }

    incoming(message: AcpMessage): AcpMessage | undefined {
        if (!('method' in message)) {
            if (message.id === this.request) this.reset();
            return;
        }
        const params = record(message.params);
        const active = this.session !== undefined && this.session === params.sessionId;
        if (message.method === 'session/update' && active) {
            const tool = record(params.update);
            const id = tool.toolCallId;
            if (typeof id !== 'string' || !['tool_call', 'tool_call_update'].includes(String(tool.sessionUpdate))) return;
            if (tool.status === 'completed' || tool.status === 'failed' || tool.status === 'cancelled') {
                this.active.get(id)?.abort();
                this.observed.delete(id); this.pending.delete(id); return;
            }
            const call = nativeMcpCall(tool);
            if (call && (tool.status === 'pending' || tool.status === 'in_progress')) this.observed.set(id, call);
        }
        if (message.method !== 'session/request_permission' || !('id' in message)) return;
        const tool = record(params.toolCall);
        const call = nativeMcpCall(tool);
        const id = tool.toolCallId;
        const accept = active && typeof id === 'string' && tool.status === 'pending' && !!call
            && !this.issued.has(id) && isDeepStrictEqual(this.observed.get(id), call) && this.allows(call);
        const kind = accept ? 'allow_once' : 'reject_once';
        const option = Array.isArray(params.options) ? params.options.find(o => record(o).kind === kind) : undefined;
        const optionId = record(option).optionId;
        if (accept && typeof optionId === 'string') { this.issued.add(id); this.pending.set(id, call); }
        else if (typeof id === 'string' && call) this.onReject?.(id, call, 'hosted_agy_tool_not_approved');
        return { jsonrpc: '2.0', id: message.id, result: { outcome: typeof optionId === 'string'
            ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } };
    }

    consume(call: McpCall): string | undefined {
        for (const [id, approved] of this.pending) {
            if (!isDeepStrictEqual(approved, call)) continue;
            this.pending.delete(id);
            return this.allows(call) ? id : undefined;
        }
        return undefined;
    }
}

async function writeProfileFile(profile: string, name: string, text: string) {
    const tmp = join(profile, '.' + randomUUID());
    await writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
    await rename(tmp, join(profile, name));
}

export async function openHostedAgyTransport(options: Options): Promise<{
    stream: AcpStream;
    mcpServers: NewSessionRequest['mcpServers'];
    resolveGateway?(alias: string): string | undefined;
    idle(): Promise<boolean>;
    close(): Promise<void>;
}> {
    if (!isAbsolute(options.executable) || !isAbsolute(options.agyHome) || !options.instructions.trim()) throw Error('hosted_agy_profile_invalid');
    const servers = HostedTaskGateway.shape.servers.parse(options.servers);
    // AGY ACP rejects mcp_<server>_<tool> names longer than 64 characters.
    // Stable aliases keep UUID-based Hosted gateway names out of that limit across session/load.
    const gateways = new Map(Object.entries(servers).map(([sourceName, config]) => {
        const alias = 'g' + createHash('sha256').update(sourceName).digest('hex').slice(0, 12);
        return [alias, { sourceName, config }] as const;
    }));
    if (gateways.size !== Object.keys(servers).length) throw Error('hosted_agy_gateway_name_conflict');
    const profile = join(options.agyHome, 'hosted-profile');
    await mkdir(profile, { recursive: true, mode: 0o700 });
    if (await realpath(profile) !== profile) throw Error('hosted_agy_profile_invalid');
    await writeProfileFile(profile, 'role.md', '---\nname: happy-hosted-dot\ndescription: Hosted Dot\nmainAgent: true\nsubagent: false\ntools: []\nmcpServers: []\n---\n' + options.instructions + '\n');
    await writeProfileFile(profile, 'policy.json', JSON.stringify({ useG1Credits: false, permissions: {
        ask: ['mcp(*)'], deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)'],
    } }));

    let closing: Promise<void> | undefined;
    let accepting = true;
    const current = (name: string) => {
        try {
            const binding = gateways.get(name);
            if (!accepting || !binding) return false;
            const currentServers = options.currentServers();
            return Object.hasOwn(currentServers, binding.sourceName) && isDeepStrictEqual(currentServers[binding.sourceName], binding.config);
        }
        catch { return false; }
    };
    const emitMcpToolEvent = (event: HostedAgyMcpToolEvent) => {
        try { options.onMcpToolEvent?.(event); } catch {}
    };
    const catalogs = new Map<string, Set<string>>();
    const approvals = new AgyApprovals(
        call => current(call.ServerName) && catalogs.get(call.ServerName)?.has(call.ToolName) === true,
        (toolCallId, call, reason) => {
            const binding = gateways.get(call.ServerName);
            if (!binding) return;
            emitMcpToolEvent({ phase: 'end', toolCallId, server: binding.sourceName, tool: call.ToolName, rawResult: reason, isError: true });
        },
    );
    const tokens = new Map([...gateways.keys()].map(name => [name, randomBytes(32).toString('base64url')]));
    const scrubToken = (name: string, text: string) => {
        const token = tokens.get(name);
        return token ? text.replaceAll(token, '[REDACTED]') : text;
    };
    const resolveGateway = (alias: string) => gateways.get(alias)?.sourceName;
    const clients = new Map<string, { client: Client; transport: StdioClientTransport; ready: Promise<void> }>();
    async function idle() {
        for (const { transport } of clients.values()) {
            if (!transport.pid || (await linuxChildPids(transport.pid)).length) return false;
        }
        return accepting && approvals.active.size === 0;
    }
    async function clientFor(name: string) {
        if (!current(name)) throw Error('hosted_agy_gateway_revoked');
        let existing = clients.get(name);
        if (!existing) {
            const client = new Client({ name: 'happy-hosted-agy', version: '1' }, { capabilities: {} });
            const { command, args } = gateways.get(name)!.config;
            const transport = new StdioClientTransport({ command, args, stderr: 'ignore' });
            const ready = client.connect(transport);
            existing = { client, transport, ready };
            clients.set(name, existing);
            // The SDK closes on handshake failure. Keep any still-live transport for shutdown.
            ready.catch(() => { if (!transport.pid && clients.get(name)?.client === client) clients.delete(name); });
        }
        await existing.ready;
        if (!current(name)) throw Error('hosted_agy_gateway_revoked');
        return existing.client;
    }

    const gateway = createServer(async (req, res) => {
        const name = req.url?.slice(1) ?? '';
        if (!current(name) || req.headers.authorization !== 'Bearer ' + tokens.get(name)) { res.writeHead(403).end(); return; }
        if (req.method !== 'POST') { res.writeHead(405).end(); return; }
        const server = new Server({ name, version: '1' }, { capabilities: { tools: {} } });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on('close', () => { void server.close().catch(() => {}); });
        server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
            const client = await clientFor(name);
            const result = await client.listTools(params);
            if (!current(name)) throw Error('hosted_agy_gateway_revoked');
            const names = params?.cursor ? (catalogs.get(name) ?? new Set<string>()) : new Set<string>();
            result.tools.forEach(tool => names.add(tool.name));
            catalogs.set(name, names);
            return result;
        });
        server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
            // Bind before awaiting the client so an old request cannot consume
            // an identical approval belonging to a later prompt.
            const args = params.arguments ?? {};
            const toolCallId = approvals.consume({ ServerName: name, ToolName: params.name, Arguments: args });
            if (!toolCallId) throw Error('hosted_agy_tool_not_approved');
            const binding = gateways.get(name)!;
            const controller = new AbortController();
            approvals.active.set(toolCallId, controller);
            const signal = AbortSignal.any([controller.signal, extra.signal]);
            emitMcpToolEvent({ phase: 'start', toolCallId, server: binding.sourceName, tool: params.name, args });
            try {
                const client = await clientFor(name);
                const rawResult = await client.callTool(params, undefined, { signal, timeout: binding.config.tool_timeout_sec * 1000 });
                signal.throwIfAborted();
                emitMcpToolEvent({ phase: 'end', toolCallId, server: binding.sourceName, tool: params.name, rawResult,
                    isError: record(rawResult).isError === true });
                return rawResult;
            } catch (error) {
                if (signal.aborted) throw error;
                const message = scrubToken(name, error instanceof Error ? error.message : String(error));
                emitMcpToolEvent({ phase: 'end', toolCallId, server: binding.sourceName, tool: params.name, rawResult: message, isError: true });
                throw error;
            } finally {
                if (approvals.active.get(toolCallId) === controller) approvals.active.delete(toolCallId);
            }
        });
        try {
            await server.connect(transport);
            await transport.handleRequest(req, res);
        } catch {
            if (!res.headersSent) res.writeHead(502);
            res.end();
        }
    });
    await new Promise<void>((resolve, reject) => { gateway.once('error', reject); gateway.listen(0, '127.0.0.1', resolve); });
    const address = gateway.address();
    if (!address || typeof address === 'string') throw Error('hosted_agy_gateway_unavailable');
    const mcpServers: NewSessionRequest['mcpServers'] = [...tokens].map(([name, token]) => ({
        type: 'http', name, url: 'http://127.0.0.1:' + address.port + '/' + name,
        headers: [{ name: 'Authorization', value: 'Bearer ' + token }],
    }));
    const child = spawn(options.executable, ['--profile', profile], { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'ignore'] });
    async function shutdown() {
        if (accepting) {
            accepting = false;
            approvals.reset();
            gateway.close(); gateway.closeAllConnections();
        }
        if (child.pid && child.exitCode === null && child.signalCode === null) {
            const exited = once(child, 'close').catch(() => {});
            child.kill('SIGTERM');
            const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
            try { await exited; } finally { clearTimeout(timer); }
        }
        const results = await Promise.allSettled([...clients].map(async ([name, { client, transport }]) => {
            await client.close();
            if (transport.pid) throw Error('hosted_agy_mcp_close_failed');
            clients.delete(name);
        }));
        if (results.some(result => result.status === 'rejected')) throw Error('hosted_agy_mcp_close_failed');
    }
    function close() {
        // Concurrent callers share the outcome. On failure only retry unfinished clients.
        return closing ??= shutdown().catch(error => { closing = undefined; throw error; });
    }
    try { await once(child, 'spawn'); } catch (error) { await close(); throw error; }
    child.once('exit', () => {
        if (accepting) void close().catch(() => console.error('[HostedDot] hosted_agy_mcp_close_failed'));
    });
    const raw = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    const writer = raw.writable.getWriter();
    const stream: AcpStream = {
        writable: new WritableStream({ async write(message) { approvals.outgoing(message); await writer.write(message); } }),
        readable: raw.readable.pipeThrough(new TransformStream({ async transform(message, controller) {
            const reply = approvals.incoming(message);
            if (reply) { await writer.write(reply); return; }
            // @agentclientprotocol/sdk only accepts pending|in_progress|completed|failed.
            // Preserve cancelled tool_call_update frames so ClientSideConnection does not drop them with -32602.
            if ('method' in message && message.method === 'session/update') {
                const params = record(message.params);
                const update = record(params.update);
                if (update.sessionUpdate === 'tool_call_update' && update.status === 'cancelled') {
                    controller.enqueue({
                        ...message,
                        params: {
                            ...params,
                            update: { ...update, status: 'failed', _meta: { ...record(update._meta), 'happy/toolStatus': 'cancelled' } },
                        },
                    } as AcpMessage);
                    return;
                }
            }
            controller.enqueue(message);
        } })),
    };
    return { stream, mcpServers, resolveGateway, idle, close };
}
