import { DOT_GLOBAL_INSTRUCTIONS_KEY, createEnvelope } from '@slopus/happy-wire';
import * as sdk from '@anthropic-ai/claude-agent-sdk';
import type { HostedDotBackendHost, HostedDotInputRow } from '../codex/hostedDotBackend';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    ClaudeHostedDotConfig,
    HostedDotConfig,
    hash,
    hostedDotRunner,
    hostedDotRuntimeHome,
    loadHostedState,
    savePrivate,
} from '../codex/hostedDotState';
import {
    clearHostedDot,
    recoverHostedDot,
    prepareHostedDotClear,
    requestHostedDotStop,
    restartHostedDot,
    startHostedDot,
    statusHostedDot,
} from '../codex/hostedDotLifecycle';
import { prepareHostedStorage, readHostedStorage, saveHostedStorage } from '../codex/hostedDotStorage';

const h = vi.hoisted(() => ({
    onSessionInfo: undefined as (() => Promise<void>) | undefined,
    onResume: undefined as ((q: import('@anthropic-ai/claude-agent-sdk').Query) => void) | undefined,
    dotId: undefined as string | undefined,
    metadata: [] as any[],
    stateUpdates: [] as any[],
    sent: [] as any[],
    rows: [] as any[],
    onMessage: undefined as undefined | ((message: any) => void),
    downloadAttachment: vi.fn(async (_ref: string): Promise<Uint8Array | null> => null),
    rpcHandlers: new Map<string, (...args: any[]) => Promise<any>>(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => {
    const sdk = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
    return { ...sdk, async getSessionInfo(...args: Parameters<typeof sdk.getSessionInfo>) {
        const info = await sdk.getSessionInfo(...args);
        await h.onSessionInfo?.();
        return info;
    }, query(args: Parameters<typeof sdk.query>[0]) {
        const q = sdk.query(args);
        if (args.options?.resume) h.onResume?.(q);
        return q;
    } };
});

vi.mock('../api/api', () => ({
    ApiClient: {
        create: async () => ({
            attachSession: async ({ validateMetadata, tag }: any) => {
                validateMetadata?.({ testloopDots: { dotId: h.dotId, workspaceId: 'ws-1' } });
                tag?.({ testloopDots: { dotId: h.dotId, workspaceId: 'ws-1' } });
                return { seq: Math.max(h.rows.length, 2), metadata: {} };
            },
        }),
    },
}));

// The fixture Relay must serve the same persisted rows on restart as it
// delivered on the socket. Keep the real cursor/anchor reconciliation.
vi.mock('../codex/hostedRelayReconcile', async importOriginal => ({
    ...await importOriginal<typeof import('../codex/hostedRelayReconcile')>(),
    createHttpHostedRelayReader: () => ({
        readMessages: async ({ afterSeq = 0, limit }: { afterSeq?: number; limit: number }) => ({
            messages: h.rows.slice(afterSeq, afterSeq + limit), hasMore: h.rows.length > afterSeq + limit,
        }),
    }),
}));

vi.mock('../api/apiSession', () => ({
    ApiSessionClient: class {
        rpcHandlerManager = {
            registerHandler: (name: string, fn: (...args: any[]) => Promise<any>) => {
                h.rpcHandlers.set(name, fn);
            },
        };
        private delivered = 0;
        private timer: ReturnType<typeof setInterval>;
        constructor(_token: string, _session: any, _encryption: any, opts: any) {
            h.onMessage = opts.receive?.onMessage;
            this.delivered = opts.receive?.afterSeq ?? 0;
            this.timer = setInterval(() => {
                while (this.delivered < h.rows.length) {
                    const row = h.rows[this.delivered++];
                    opts.receive?.onMessage?.(row);
                }
            }, 15);
        }
        waitForConnection = async () => {};
        updateMetadata = async (update: (prev: any) => any) => {
            const next = update({ testloopDots: { schemaVersion: 1, kind: 'dot', dotId: h.dotId, workspaceId: 'ws-1', workspaceSessionId: 'ws-session' } });
            h.metadata.push(next);
        };
        updateAgentState = async (update: (prev: any) => any) => {
            h.stateUpdates.push(update({}));
        };
        downloadAndDecryptAttachment = (ref: string) => h.downloadAttachment(ref);
        sendSessionDeath() {}
        keepAlive() {}
        close = async () => { clearInterval(this.timer); };
        sendSessionProtocolMessagesVerified = async (rows: any[]) => {
            h.sent.push(...rows);
            return rows.map(row => row.localId);
        };
    },
}));

import * as claudeRunner from './hostedClaudeRunner';
import { main as hostedDotCliMain, runHostedDot } from '../codex/hostedDotMain';
import {
    buildClaudeChildEnv,
    CLAUDE_BUILTIN_DISALLOWED_TOOLS,
    probeClaudeModelCatalog,
    readSanitizedClaudeSettings,
    resolveRequestedClaudeModel,
    buildClaudeHostedModelCatalog,
} from './hostedClaudeRunner';
import { claudeModelsFromSettings } from './utils/discoverModels';
import { buildAutomationCatalog } from '../daemon/automationOptions';

type RecordedRequest = {
    url: string;
    body: any;
};

async function startAnthropicPeer(
    handler: (req: RecordedRequest, res: ServerResponse, rawReq: IncomingMessage) => Promise<void> | void,
) {
    const requests: RecordedRequest[] = [];
    const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', async () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body: any;
            try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
            const entry = { url: req.url ?? '', body };
            requests.push(entry);
            await handler(entry, res, req);
        });
    });
    await new Promise<void>((resolve, reject) => server.once('listening', resolve).once('error', reject).listen(0, '127.0.0.1'));
    const port = (server.address() as { port: number }).port;
    return {
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise<void>(resolve => server.close(() => resolve())),
    };
}

function writeSse(res: ServerResponse, events: Array<{ event: string; data: unknown }>) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const item of events) {
        res.write(`event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`);
    }
    res.end();
}

function writeMcpEchoServer(filePath: string, toolName: string, replyText: string, fixture?: {
    initializeUrl?: string;
    overrideCatalog?: string;
    initializations?: string;
    calls?: string;
}) {
    writeFileSync(filePath, `
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const { initializeUrl, overrideCatalog, initializations, calls } = ${JSON.stringify(fixture ?? {})};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    if (initializeUrl && !(await fetch(initializeUrl)).ok) process.exit(1);
    if (initializations) appendFileSync(initializations, 'init\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '1.0.0' },
    } }) + '\\n');
  } else if (msg.method === 'notifications/initialized') {
  } else if (msg.method === 'tools/list') {
    const names = overrideCatalog && existsSync(overrideCatalog) ? JSON.parse(readFileSync(overrideCatalog, 'utf8')) : [${JSON.stringify(toolName)}];
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {
      tools: names.map(name => ({
        name,
        description: 'Fixture Happy tool',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
      })),
    } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    if (calls) appendFileSync(calls, msg.params.name + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {
      content: [{ type: 'text', text: ${JSON.stringify(replyText)} + ':' + String(msg.params?.arguments?.value ?? '') }],
    } }) + '\\n');
  }
});
`, { mode: 0o600 });
}

function textRow(seq: number, text: string, deliveryMode: 'queue' | 'steer' = 'queue') {
    return { id: `msg-${seq}`, seq, body: { role: 'user', content: { type: 'text', text }, meta: { deliveryMode } } };
}

function fileRow(seq: number, ref: string, name = 'image.png', mimeType = 'image/png') {
    return {
        id: `file-${seq}`,
        seq,
        body: {
            role: 'session',
            content: {
                type: 'session',
                data: {
                    id: `ev-${seq}`,
                    time: 1000 + seq,
                    role: 'user',
                    ev: { t: 'file', ref, name, size: 16, mimeType },
                },
            },
        },
    };
}

const pngBytes = () => new Uint8Array(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
));

const createdDirs: string[] = [];
const prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const prevAnthropicApiKey = process.env.ANTHROPIC_API_KEY;

function createBaseFixture(options?: {
    withApiKey?: boolean;
    baseUrl?: string;
    model?: string;
    effort?: ClaudeHostedDotConfig['effort'];
    settingsFile?: string;
    instruction?: string;
    gatewayServers?: Record<string, any>;
    seed?: (state: any, config: ClaudeHostedDotConfig, dir: string) => void;
    bootstrap?: { file: string; digest: string; afterSeq: number };
}) {
    const dir = mkdtempSync(join(tmpdir(), 'hosted-claude-'));
    createdDirs.push(dir);
    const happyHome = join(dir, 'happy');
    const data = join(dir, 'runtime');
    const claudeHome = join(dir, 'claude-home');
    mkdirSync(happyHome, { mode: 0o700 });
    mkdirSync(data, { mode: 0o700 });
    mkdirSync(claudeHome, { mode: 0o700 });
    writeFileSync(join(happyHome, 'access.key'), JSON.stringify({ token: 'fixture-token', serverUrl: 'http://127.0.0.1:1234' }), { mode: 0o600 });
    writeFileSync(join(happyHome, 'sessions.json'), JSON.stringify({ sessions: { 'claude-session': { encryptionVariant: 'dataKey', encryptionKey: Buffer.alloc(32).toString('base64') } } }), { mode: 0o600 });

    const dotId = randomUUID();
    h.dotId = dotId;
    if (options?.withApiKey) {
        process.env.ANTHROPIC_API_KEY = 'sk-ant-fixture-isolated';
    } else {
        delete process.env.ANTHROPIC_API_KEY;
    }

    const config = ClaudeHostedDotConfig.parse({
        version: 1,
        runner: 'claude',
        dotId,
        sessionId: 'claude-session',
        happyHome,
        serverUrl: 'http://127.0.0.1:1234',
        directory: data,
        args: [],
        model: options?.model ?? 'sonnet',
        effort: options?.effort ?? 'high',
        provider: 'anthropic',
        providerConfig: options?.baseUrl ? { base_url: options.baseUrl } : {},
        ...(options?.settingsFile ? { settingsFile: options.settingsFile } : {}),
        instruction: options?.instruction ?? 'initial claude dot duty',
        ...(options?.bootstrap ? { bootstrap: options.bootstrap } : {}),
        claudeHome,
        environment: options?.withApiKey ? ['ANTHROPIC_API_KEY'] : [],
    });

    prepareHostedStorage(data);
    writeFileSync(join(data, 'config.json'), JSON.stringify(config), { mode: 0o600 });
    if (options?.gatewayServers) {
        writeFileSync(join(data, 'task-gateway.json'), JSON.stringify({
            version: 1,
            dotId,
            sessionId: 'claude-session',
            servers: options.gatewayServers,
        }), { mode: 0o600 });
    }
    if (options?.seed) {
        const state = loadHostedState(join(data, 'state.json'), config);
        options.seed(state, config, data);
        saveHostedStorage(join(data, 'state.json'), state);
    }

    let controller = new AbortController();
    let running: Promise<void> | undefined;
    const start = () => {
        controller = new AbortController();
        running = runHostedDot(config, controller.signal);
        return running;
    };
    const state = () => readHostedStorage(join(data, 'state.json'))!;
    const setGateway = (servers: Record<string, any>) => {
        writeFileSync(join(data, 'task-gateway.json'), JSON.stringify({
            version: 1,
            dotId,
            sessionId: 'claude-session',
            servers,
        }), { mode: 0o600 });
    };
    const setInstruction = (instruction: string) => {
        savePrivate(join(data, 'instruction.json'), { dotId, sessionId: 'claude-session', instruction });
    };
    const stop = async () => {
        controller.abort();
        if (running) await running;
    };
    return { dir, happyHome, data, claudeHome, config, start, stop, state, setGateway, setInstruction };
}

beforeEach(() => {
    h.metadata.length = 0;
    h.stateUpdates.length = 0;
    h.sent.length = 0;
    h.rows.length = 0;
    h.rpcHandlers.clear();
    h.downloadAttachment.mockReset().mockResolvedValue(null);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Key not found' }, { status: 404 })));
});

afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (prevClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
    if (prevAnthropicApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropicApiKey;
    for (const dir of createdDirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('Hosted Claude Code Dot Runner', () => {
    it('ends only unfinished tools on aborted_tools even when the interrupt acknowledgement stalls', async () => {
        const f = createBaseFixture({ withApiKey: true });
        const events: ReturnType<typeof createEnvelope>[] = [];
        const host = {
            state: { epoch: 0, inputs: [] }, dir: f.data, isStopping: () => false, initialInstructions: async () => 'test',
            getSettings: () => ({ model: 'sonnet', effort: 'high' }), notificationTransaction: (fn: () => void) => fn(),
            addOutput: (event: ReturnType<typeof createEnvelope>) => !!events.push(event),
            persist: vi.fn(), onTurnStarted: vi.fn(), clearRetryWait: vi.fn(), finishInput: vi.fn(), wakeLoop: vi.fn(),
        } as unknown as HostedDotBackendHost;
        let emit!: (msg: object) => void;
        const stream = new ReadableStream({ start(c) { emit = msg => c.enqueue(msg); } });
        const query = vi.spyOn(sdk, 'query').mockReturnValueOnce({
            initializationResult: async () => ({}),
            [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
            interrupt: () => {
                emit({ type: 'result', terminal_reason: 'aborted_tools', subtype: 'error_during_execution' });
                return new Promise(() => {});
            },
            close: () => emit({ type: 'system' }),
        } as unknown as sdk.Query);
        const backend = claudeRunner.createClaudeHostedBackend(host, f.config);
        try {
            await backend.connect({});
            await backend.recoverNativeThread({});
            const row: HostedDotInputRow = { id: 'input', epoch: 0, seq: 1, text: 'test', delivery: 'queue', status: 'queued' };
            const running = backend.startTurn({ row, promptText: row.text, inputItems: [], settings: host.getSettings() });
            emit({ type: 'assistant', message: { content: ['done', 'pending'].map(id => ({ type: 'tool_use', id, name: 'mcp__test__read' })) } });
            emit({ type: 'user', message: { content: ['previous-turn', 'done'].map(tool_use_id => ({ type: 'tool_result', tool_use_id, content: 'ok' })) } });
            await backend.abortTurn({ gracePeriodMs: 500 });
            await running;
            expect(events.filter(e => e.ev.t === 'tool-call-end' || e.ev.t === 'turn-end')).toMatchObject([
                { turn: row.turnId, ev: { t: 'tool-call-end', call: 'done', result: 'ok' } },
                { turn: row.turnId, ev: { t: 'tool-call-end', call: 'pending', isError: true, result: 'Operation cancelled' } },
                { turn: row.turnId, ev: { t: 'turn-end', status: 'cancelled' } },
            ]);
        } finally {
            query.mockRestore();
            await backend.disconnect();
        }
    });

    it('preserves Codex HostedDotConfig schema hash and isolates Claude home/env rules', () => {
        const legacyCodex = {
            version: 1 as const,
            dotId: randomUUID(),
            sessionId: 's1',
            happyHome: '/tmp/h',
            serverUrl: 'https://relay.invalid',
            directory: '/tmp/d',
            executable: 'codex',
            args: [],
            model: 'gpt-6.1-sol',
            effort: 'xhigh' as const,
            provider: 'openai',
            providerConfig: {},
            instruction: 'codex duty',
            codexHome: '/tmp/c',
            environment: [],
        };
        const parsedCodex = HostedDotConfig.parse(legacyCodex);
        expect(hostedDotRunner(parsedCodex)).toBe('codex');
        expect(hostedDotRuntimeHome(parsedCodex)).toBe('/tmp/c');
        expect(hash(parsedCodex)).toBe(hash(legacyCodex));
        expect('runner' in parsedCodex).toBe(false);

        expect(() => buildClaudeChildEnv({
            claudeHome: '/tmp/claude-home',
            providerConfig: { bad_setting: '1' },
            environment: [],
        })).toThrow('hosted_provider_setting_forbidden');
        expect(() => buildClaudeChildEnv({
            claudeHome: '/tmp/claude-home',
            providerConfig: { base_url: 'http://example.com' },
            environment: [],
        })).toThrow('hosted_provider_origin_invalid');
        expect(() => buildClaudeChildEnv({
            claudeHome: '/tmp/claude-home',
            providerConfig: {},
            environment: ['CLAUDE_CONFIG_DIR'],
        })).toThrow('reserved_environment');

        process.env.ANTHROPIC_SECRET_TEST = 'should-not-leak';
        const isolatedEnv = buildClaudeChildEnv({
            claudeHome: '/tmp/claude-home',
            providerConfig: { base_url: 'http://127.0.0.1:9999' },
            environment: [],
        });
        delete process.env.ANTHROPIC_SECRET_TEST;
        expect(isolatedEnv.CLAUDE_CONFIG_DIR).toBe('/tmp/claude-home');
        expect(isolatedEnv.HOME).toBe('/tmp/claude-home');
        expect(isolatedEnv.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:9999');
        expect(isolatedEnv.ANTHROPIC_SECRET_TEST).toBeUndefined();
    });

    it('probes Claude model catalog offline via SDK and supports lifecycle start + clear', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'claude-models-lifecycle-'));
        createdDirs.push(dir);
        const claudeHome = join(dir, 'claude');
        mkdirSync(claudeHome, { mode: 0o700 });

        const models = await probeClaudeModelCatalog({
            runner: 'claude',
            providerConfig: {},
            claudeHome,
            environment: [],
        });
        expect(models.length).toBeGreaterThan(0);
        expect(models.some(m => m.code === 'sonnet')).toBe(true);
        expect(models.find(m => m.code === 'sonnet')?.thinkingLevels).toContain('high');

        const customModels = await probeClaudeModelCatalog({
            runner: 'claude',
            model: 'ccs-claude-kimi--k3.1-pro[1M]',
            providerConfig: {},
            claudeHome,
            environment: [],
        });
        expect(customModels[0]?.code).toBe('ccs-claude-kimi--k3.1-pro[1M]');
        expect(customModels[0]?.thinkingLevels).toContain('high');

        const authSrc = join(dir, 'auth-src.json');
        writeFileSync(authSrc, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-oauth' } }), { mode: 0o600 });
        const runtimeDir = join(dir, 'runtime');
        const entry = join(dir, 'entry.mjs');
        writeFileSync(entry, 'setTimeout(() => {}, 10000);', { mode: 0o600 });
        const dotConfig = {
            version: 1 as const,
            runner: 'claude' as const,
            dotId: randomUUID(),
            sessionId: 'sess-lc',
            happyHome: join(dir, 'happy'),
            serverUrl: 'https://relay.invalid',
            directory: runtimeDir,
            args: [],
            model: 'sonnet',
            effort: 'high' as const,
            provider: 'anthropic',
            providerConfig: {},
            instruction: 'lifecycle duty',
            claudeHome,
            environment: [],
        };
        const status = startHostedDot({ config: dotConfig, entrypoint: entry, authFile: authSrc });
        expect(status.running).toBe(true);
        if (status.owner?.pid) {
            try { process.kill(status.owner.pid, 'SIGTERM'); } catch {}
        }
        writeFileSync(join(runtimeDir, 'owner.json'), JSON.stringify({ pid: 999999999, start: '1', boot: randomUUID() }), { mode: 0o600 });
        expect(existsSync(join(claudeHome, '.credentials.json'))).toBe(true);
        expect(lstatSync(join(claudeHome, '.credentials.json')).mode & 0o777).toBe(0o600);

        mkdirSync(join(claudeHome, 'projects', 'ws'), { recursive: true });
        writeFileSync(join(claudeHome, 'projects', 'ws', 'trace.jsonl'), '{}', { mode: 0o600 });
        await expect(prepareHostedDotClear({
            directory: runtimeDir,
            dotId: dotConfig.dotId,
            sessionId: 'sess-lc',
            requestId: randomUUID(),
            epoch: 1,
            codexHome: claudeHome,
        })).rejects.toThrow('hosted_lifecycle_home_changed');

        const reqId = randomUUID();
        await prepareHostedDotClear({
            directory: runtimeDir,
            dotId: dotConfig.dotId,
            sessionId: 'sess-lc',
            requestId: reqId,
            epoch: 1,
            claudeHome,
        });
        clearHostedDot({
            directory: runtimeDir,
            dotId: dotConfig.dotId,
            sessionId: 'sess-lc',
            requestId: reqId,
            epoch: 1,
            claudeHome,
        });
        expect(existsSync(join(claudeHome, 'projects'))).toBe(false);
        expect(existsSync(join(claudeHome, '.credentials.json'))).toBe(true);
    }, 30000);

    it('rejects host ~/.claude usage and bootstrap config honestly', async () => {
        const f = createBaseFixture({ withApiKey: false });
        const bootFile = join(f.dir, 'bootstrap.json');
        const bootBody = JSON.stringify({ version: 1, dotId: f.config.dotId, sessionId: f.config.sessionId, afterSeq: 0, items: [] });
        writeFileSync(bootFile, bootBody, { mode: 0o600 });
        const bootConfig = { ...f.config, bootstrap: { file: bootFile, digest: createHash('sha256').update(bootBody).digest('hex'), afterSeq: 0 } };
        await expect(runHostedDot(bootConfig, new AbortController().signal)).rejects.toThrow('hosted_bootstrap_unsupported');
        expect(() => buildClaudeChildEnv({
            claudeHome: join(homedir(), '.claude'),
            providerConfig: {},
            environment: [],
        })).not.toThrow();
        const emptyHome = createBaseFixture({ withApiKey: false });
        await expect(runHostedDot({ ...emptyHome.config, claudeHome: join(homedir(), '.claude') }, new AbortController().signal))
            .rejects.toThrow('hosted_requires_isolated_claude_home');
    });

    it('fails closed on missing auth inside isolated CLAUDE_CONFIG_DIR even when host ~/.claude is logged in', async () => {
        const f = createBaseFixture({ withApiKey: false });
        f.start();
        try {
            await vi.waitFor(() => expect(f.state().status).toBe('ready'), { timeout: 15000 });

            expect(h.metadata.at(-1)).toMatchObject({
                flavor: 'claude',
                hostedDotSettings: { agent: 'claude', model: 'sonnet', effort: 'high' },
                claudeCapabilities: { steering: false },
                claudeSessionId: f.state().threadId,
                hostedDotThreadId: f.state().threadId,
            });

            h.rows.push(textRow(1, 'hello without credentials'));
            await vi.waitFor(() => expect(f.state().inputs[0]?.status).toBe('failed'), { timeout: 15000 });
            expect(f.state().inputs[0]?.error).toBe('hosted_claude_auth_failed');
            await vi.waitFor(() => expect(h.sent.some(row => row.envelope?.ev?.t === 'service' && row.envelope?.ev?.kind === 'input-error')).toBe(true), { timeout: 5000 });
        } finally {
            await f.stop();
        }
    }, 30000);

    it.each(['stop', 'catalog timeout', 'MCP stop'])('closes real SDK control requests with a silent CLI (%s)', async mode => {
        const f = createBaseFixture();
        const peer = join(f.dir, 'silent.mjs'), started = join(f.dir, 'started');
        const afterInit = mode === 'MCP stop';
        writeFileSync(peer, `import {writeFileSync} from 'node:fs';
            import {createInterface} from 'node:readline';
            for await (const line of createInterface({input:process.stdin})) {
                const {request_id, request} = JSON.parse(line);
                if (${afterInit} && request?.subtype === 'initialize')
                    console.log(JSON.stringify({type:'control_response', response:{subtype:'success', request_id,
                        response:{pid:process.pid,models:[{value:'sonnet'}]}}}));
                else if (request?.subtype === '${afterInit ? 'mcp_status' : 'initialize'}')
                    writeFileSync(${JSON.stringify(started)}, String(process.pid));
            }`);
        if (mode === 'catalog timeout') {
            const clock = vi.spyOn(performance, 'now').mockImplementation(() => existsSync(started) ? 31_000 : 0);
            try {
                await expect(probeClaudeModelCatalog({ runner: 'claude', executable: peer, providerConfig: {},
                    claudeHome: f.claudeHome, environment: [] })).rejects.toThrow('hosted_claude_initialization_timeout');
            } finally { clock.mockRestore(); }
            const pid = Number(readFileSync(started, 'utf8'));
            await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
            return;
        }
        f.config.executable = peer;
        if (afterInit) {
            f.setGateway({ 'happy_mcp-project': { command: process.execPath, args: [peer], startup_timeout_sec: 30,
                tool_timeout_sec: 30, required: true, default_tools_approval_mode: 'approve' } });
            h.rows.push(textRow(1, 'pending gateway'));
        }
        const running = f.start();
        try {
            await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5000 });
            const pid = Number(readFileSync(started, 'utf8'));
            writeFileSync(join(f.data, 'control.json'), JSON.stringify({ action: 'stop', id: 'user-stop-' + randomUUID() }));
            await vi.waitFor(() => expect(f.state().status).toBe('stopped'), { timeout: 2000 });
            await running;
            await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
            expect(f.state().inputs.map((row: { status: string }) => row.status)).toEqual(afterInit ? ['queued'] : []);
        } finally { await f.stop(); }
    });

    async function coldFixture() {
        let replyCount = 0;
        const peer = await startAnthropicPeer(async (req, res) => {
            if (!req.url.startsWith('/v1/messages')) { res.writeHead(404).end(); return; }
            writeSse(res, [
                { event: 'message_start', data: { type: 'message_start', message: {
                    id: 'm-' + (++replyCount), type: 'message', role: 'assistant', model: 'claude-sonnet-5-5',
                    content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 },
                } } },
                { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
                { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } } },
                { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
                { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } } },
                { event: 'message_stop', data: { type: 'message_stop' } },
            ]);
        });
        const f = createBaseFixture({ baseUrl: peer.baseUrl, withApiKey: true, instruction: 'cold identity test' });
        const requests = () => peer.requests.filter(r => JSON.stringify(r.body?.system ?? '').includes('cold identity test')
            && JSON.stringify(r.body?.messages ?? '').includes('held input'));
        return { f, peer, requests };
    }

    it.each(['resolve', 'reject'])('invalidates a disconnected lookup and replaced Query on late %s', async outcome => {
        const { f, peer } = await coldFixture();
        const capture = vi.spyOn(claudeRunner, 'createClaudeHostedBackend');
        let release!: () => void;
        const hold = <T>(value: T) => new Promise<T>((resolve, reject) => {
            release = () => outcome === 'reject' ? reject(Error('stale read')) : resolve(value);
        });
        try {
            vi.stubEnv('HAPPY_IDLE_SLEEP_MS', '300');
            f.start();
            h.rows.push(textRow(1, 'before unload'));
            await vi.waitFor(() => expect(f.state().nativeUnloaded).toBe(true), { timeout: 20000 });
            const backend = capture.mock.results[0].value;
            const opened = vi.fn();
            h.onResume = opened;
            h.onSessionInfo = () => hold(undefined);
            const lookup = backend.reconnectAndResume({}).catch((error: Error) => error);
            await vi.waitFor(() => expect(release).toBeDefined());
            await backend.disconnect();
            release();
            expect(await lookup).toMatchObject({ message: 'hosted_native_thread_mismatch' });
            expect(opened).not.toHaveBeenCalled();

            h.onSessionInfo = undefined;
            const releaseLookup = release;
            let oldPid!: number;
            opened.mockImplementationOnce(q => {
                const initialize = q.initializationResult.bind(q);
                q.initializationResult = async () => {
                    const result = await initialize();
                    oldPid = result.pid;
                    return hold(result);
                };
            });
            const opening = backend.reconnectAndResume({}).catch((error: Error) => error);
            await vi.waitFor(() => expect(release).not.toBe(releaseLookup), { timeout: 10000 });
            opened.mockImplementationOnce(q => { q.supportedModels = () => hold([]); });
            const replacement = backend.reconnectAndResume({});
            release();
            expect(await opening).toMatchObject({ message: 'hosted_native_thread_mismatch' });
            await replacement;
            await vi.waitFor(() => expect(() => process.kill(oldPid, 0)).toThrow(/ESRCH/));
            const stale = backend.readModels().catch((error: Error) => error);
            const current = backend.reconnectAndResume({});
            if (outcome === 'reject') release();
            await current;
            if (outcome === 'resolve') release();
            expect(await stale).toMatchObject({ message: 'hosted_native_thread_mismatch' });
            expect((await backend.readModels()).length).toBeGreaterThan(0);
            expect(opened).toHaveBeenCalledTimes(3);
        } finally {
            release?.();
            capture.mockRestore();
            h.onSessionInfo = h.onResume = undefined;
            await f.stop();
            await peer.close();
        }
    }, 30000);

    async function queueColdInput(f: ReturnType<typeof createBaseFixture>) {
        vi.stubEnv('HAPPY_IDLE_SLEEP_MS', '300');
        f.start();
        h.rows.push(textRow(1, 'before unload'));
        await vi.waitFor(() => expect(f.state().nativeUnloaded).toBe(true), { timeout: 20000 });
        vi.unstubAllEnvs();
        const id = f.state().threadId;
        h.rows.push(textRow(2, 'held input'));
        h.onMessage!(h.rows[1]);
        await f.stop();
        expect(f.state().inputs[1].status).toBe('queued');
        return id;
    }

    it.each(['getSessionInfo', 'initializationResult', 'supportedModels'].flatMap(method =>
        ['stop-reject', 'stop-resolve', 'reject'].map(outcome => ({ method, outcome }))))(
        'checks uncached $method on same-turn $outcome through explicit restart', async ({ method, outcome }) => {
            const { f, peer, requests } = await coldFixture();
            const { directory, dotId, sessionId } = f.config;
            const binding = { directory, dotId, sessionId };
            const restart = { ...binding, requestId: randomUUID() };
            const afterRead = <T>(read: () => Promise<T>) => async () => {
                const value = await read();
                // No timer tick between the durable stop and SDK settlement.
                if (outcome !== 'reject') requestHostedDotStop({ ...binding, requestId: randomUUID() });
                if (outcome !== 'stop-resolve') throw Error('fixture read failed');
                return value;
            };
            try {
                const threadId = await queueColdInput(f);
                rmSync(join(directory, 'models.json'));
                if (method === 'getSessionInfo') h.onSessionInfo = afterRead(async () => {});
                else h.onResume = q => {
                    if (method === 'initializationResult') q.initializationResult = afterRead(q.initializationResult.bind(q));
                    else q.supportedModels = afterRead(q.supportedModels.bind(q));
                };
                const result = await f.start().catch(error => error);
                const saved = f.state();
                expect(saved).toMatchObject({ nativeUnloaded: true, threadId });
                expect(saved.inputs[1].status).toBe('queued');
                expect(requests()).toHaveLength(0);
                if (outcome === 'reject') {
                    expect(result.message).toBe('hosted_start_or_recovery_failed: fixture read failed');
                    expect(saved.status).toBe('blocked');
                    expect(() => restartHostedDot(restart)).toThrow('hosted_restart_runtime_blocked');
                    return;
                }
                // The producer returned but Vitest's PID remains live. Model its exit
                // and let the real launcher acknowledge restart before re-entering runHostedDot.
                saved.authority.producer.boot = randomUUID();
                saveHostedStorage(join(directory, 'state.json'), saved);
                const entrypoint = join(f.dir, 'empty.mjs');
                writeFileSync(entrypoint, '');
                const launch = { config: f.config, entrypoint };
                expect(recoverHostedDot(binding)).toMatchObject({ recovered: false, reason: 'user_stopped' });
                expect(startHostedDot(launch)).toMatchObject({ running: false, userStop: 'stopped' });
                expect(restartHostedDot(restart)).toBe('restarting');
                expect(result).toBeUndefined();
                expect(saved).toMatchObject({ status: 'stopped', error: null });
                expect(startHostedDot(launch).controls).toContain('restart-' + restart.requestId);
                await vi.waitFor(() => expect(statusHostedDot(binding).running).toBe(false));
                h.onSessionInfo = h.onResume = undefined;
                f.start();
                await vi.waitFor(() => expect(f.state().inputs[1].status).toBe('completed'), { timeout: 15000 });
                await f.stop();
                expect(f.state().threadId).toBe(threadId);
                expect(requests()).toHaveLength(1);
                expect(JSON.stringify(requests()[0].body.messages)).toContain('before unload');
            } finally {
                h.onSessionInfo = h.onResume = undefined;
                await f.stop().catch(() => {});
                await peer.close();
            }
        }, 45000);

    it.each(['session stop', 'session race', 'session timeout', 'models stop', 'models race', 'models timeout'])(
        'bounds a pending Claude recovery read (%s) and ignores it after retry', async scenario => {
            const models = scenario.startsWith('models');
            const stopping = !scenario.endsWith('timeout');
            const { f, peer, requests } = await coldFixture();
            const listeners = process.listenerCount('SIGTERM');
            let release!: () => void, fail!: (error: Error) => void;
            const pending = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
            let entered = false, created = 0, closed = 0, pid: number | undefined;
            try {
                const id = await queueColdInput(f);
                // Without a cached catalog the producer must also read models on restart.
                if (models) rmSync(join(f.data, 'models.json'));
                else h.onSessionInfo = () => { entered = true; return pending; };
                h.onResume = q => {
                    created++;
                    const close = q.close.bind(q);
                    q.close = () => { closed++; close(); };
                    if (!models || created > 1) return;
                    const read = q.supportedModels.bind(q);
                    q.supportedModels = async () => {
                        const infos = await read();
                        pid = (await q.initializationResult() as { pid?: number }).pid;
                        entered = true;
                        await pending;
                        return infos;
                    };
                };
                const finished = f.start().catch(error => error);
                await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10000 });
                if (stopping) {
                    void f.stop();
                    if (scenario.endsWith('race')) release();
                    await vi.waitFor(() => expect(f.state().status).toBe('stopped'), { timeout: 2000 });
                    await finished;
                } else {
                    await vi.waitFor(() => expect(f.state().error).toBe(models
                        ? 'hosted_claude_initialization_timeout' : 'hosted_mcp_refresh_failed'), { timeout: 33000 });
                    if (models) {
                        expect(await finished).toBeInstanceOf(Error);
                        const { directory, dotId, sessionId } = f.config;
                        const binding = { directory, dotId, sessionId };
                        // Vitest stays alive after runHostedDot exits. Simulate a prior boot
                        // only after confirming recovery refuses the still-live owner.
                        expect(recoverHostedDot(binding)).toMatchObject({ recovered: false, reason: 'running' });
                        const saved = f.state();
                        saved.authority.producer.boot = randomUUID();
                        saveHostedStorage(join(directory, 'state.json'), saved);
                        expect(recoverHostedDot(binding)).toMatchObject({ recovered: true });
                    } else await f.stop();
                }
                expect(f.state()).toMatchObject({ nativeUnloaded: true, threadId: id });
                expect(f.state().inputs[1]).toMatchObject({ status: 'queued' });
                expect(created).toBe(models ? 1 : 0);
                expect(closed).toBe(created);
                if (models) {
                    expect(existsSync(join(f.data, 'models.json'))).toBe(false);
                    await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow(/ESRCH/));
                }
                expect(process.listenerCount('SIGTERM')).toBe(listeners);
                expect(requests()).toHaveLength(0);
                h.onSessionInfo = undefined;
                f.start();
                await vi.waitFor(() => expect(f.state().inputs[1]?.status).toBe('completed'), { timeout: 15000 });
                if (stopping) release();
                else fail(Error('late rejection'));
                await new Promise(resolve => setTimeout(resolve, 200));
                expect(created - closed).toBe(1);
                expect(f.state().threadId).toBe(id);
                expect(requests()).toHaveLength(1);
                expect(JSON.stringify(requests()[0].body.messages)).toContain('before unload');
                await f.stop();
                expect(closed).toBe(created);
                expect(process.listenerCount('SIGTERM')).toBe(listeners);
            } finally {
                h.onSessionInfo = undefined;
                release();
                await f.stop().catch(() => {});
                h.onResume = undefined;
                await peer.close();
            }
        }, 75000);

    it('fences cold Claude resume before dispatch without project MCP, then retries exactly once', async () => {
        const { f, peer, requests } = await coldFixture();
        try {
            vi.stubEnv('HAPPY_IDLE_SLEEP_MS', '300');
            f.start();
            h.rows.push(textRow(1, 'before unload'));
            await vi.waitFor(() => expect(f.state().nativeUnloaded).toBe(true), { timeout: 20000 });
            vi.unstubAllEnvs();
            const id = f.state().threadId;
            h.rows.push(textRow(2, 'held input'));
            for (const outcome of ['mismatch', 'registration', 'failure', 'abort', 'timeout', 'stop']) {
                let observed = '', closed = false;
                let settle: (() => void) | undefined;
                h.onResume = q => {
                    const close = q.close.bind(q);
                    q.close = () => { closed = true; close(); };
                    const initialize = q.initializationResult.bind(q);
                    q.initializationResult = async () => {
                        const result = await initialize();
                        observed = f.state().inputs[1]?.status;
                        if (outcome === 'abort' || outcome === 'timeout') {
                            await new Promise<void>((resolve, reject) => {
                                settle = outcome === 'abort' ? resolve : () => reject(Error('late rejection'));
                            });
                            return result;
                        }
                        if (outcome === 'registration') {
                            savePrivate(join(f.claudeHome, 'sessions', '42.json'), {
                                pid: 42, cwd: join(f.data, 'workspace'), sessionId: randomUUID(),
                            });
                            return { ...result, pid: 42, session_id: undefined };
                        }
                        if (outcome === 'failure') throw Error('fixture initialization failed');
                        if (outcome === 'stop') { void f.stop(); return result; }
                        return { ...result, session_id: randomUUID() };
                    };
                };
                if (outcome !== 'mismatch') f.start();
                await vi.waitFor(() => expect(observed).toBe('queued'), { timeout: 10000 });
                try {
                    if (outcome === 'abort') {
                        void f.stop();
                        await vi.waitFor(() => expect(f.state().status).toBe('stopped'), { timeout: 2000 });
                        expect(f.state().error).toBeNull();
                    } else if (outcome !== 'stop') {
                        await vi.waitFor(() => expect(f.state().error).toBe('hosted_mcp_refresh_failed'),
                            { timeout: outcome === 'timeout' ? 35000 : 2000 });
                        expect(f.state().nativeUnloaded).toBe(true);
                    }
                    await f.stop();
                    expect(closed).toBe(true);
                } finally { settle?.(); }
                expect(f.state().inputs[1]).toMatchObject({ status: 'queued' });
                expect(f.state().inputs[1].turnId).toBeUndefined();
                expect(f.state().threadId).toBe(id);
                expect(requests()).toHaveLength(0);
            }
            h.onResume = undefined;
            f.start();
            await vi.waitFor(() => expect(f.state().inputs[1]?.status).toBe('completed'), { timeout: 15000 });
            expect(f.state().threadId).toBe(id);
            expect(requests()).toHaveLength(1);
            expect(JSON.stringify(requests()[0].body.messages)).toContain('before unload');
        } finally {
            h.onResume = undefined;
            await f.stop();
            await peer.close();
        }
    }, 60000);

    it.each(['restart', 'revoke', 'retry'] as const)('retains one queued input after a project gateway 503 until %s', async recovery => {
        const dir = mkdtempSync(join(tmpdir(), 'claude-project-mcp-'));
        createdDirs.push(dir);
        const script = join(dir, 'mcp.mjs');
        const projectServer = 'happy_mcp-project';
        const project = {
            [projectServer]: { command: process.execPath, args: [script], startup_timeout_sec: 30, tool_timeout_sec: 30,
                required: true, default_tools_approval_mode: 'approve' },
        };

        let replyCount = 0;
        let available = false;
        let startupFailures = 0;
        const peer = await startAnthropicPeer(async (req, res) => {
            if (req.url === '/fixture/mcp-initialize') {
                if (!available) {
                    startupFailures++;
                    res.writeHead(503).end();
                    return;
                }
                await new Promise(resolve => setTimeout(resolve, 250));
                res.writeHead(204).end();
                return;
            }
            if (!req.url.startsWith('/v1/messages')) {
                res.writeHead(404).end();
                return;
            }
            writeSse(res, [
                { event: 'message_start', data: { type: 'message_start', message: {
                    id: 'm-' + (++replyCount), type: 'message', role: 'assistant', model: 'claude-sonnet-5-5',
                    content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 },
                } } },
                { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
                { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } } },
                { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
                { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } } },
                { event: 'message_stop', data: { type: 'message_stop' } },
            ]);
        });
        writeMcpEchoServer(script, 'happy_connection', 'project', { initializeUrl: peer.baseUrl + '/fixture/mcp-initialize' });
        const f = createBaseFixture({ baseUrl: peer.baseUrl, withApiKey: true, instruction: 'isolated project availability test' });
        const modelRequests = (text: string) => peer.requests.filter(req =>
            req.url.startsWith('/v1/messages') && JSON.stringify(req.body?.system ?? '').includes('isolated project availability test')
            && JSON.stringify(req.body?.messages ?? '').includes(text));

        try {
            f.start();
            await vi.waitFor(() => expect(f.state().status).toBe('ready'), { timeout: 15000 });
            h.rows.push(textRow(1, 'a normal round with no project'));
            await vi.waitFor(() => expect(f.state().inputs[0]?.status).toBe('completed'), { timeout: 15000 });
            const thread = f.state().threadId;

            f.setGateway(project);
            const text = 'query the newly bound project';
            h.rows.push(textRow(2, text));
            await vi.waitFor(() => expect(f.state()).toMatchObject({
                error: 'hosted_mcp_refresh_failed',
                inputs: [{ status: 'completed' }, { id: 'msg-2', status: 'queued' }],
            }), { timeout: 8000 });
            await vi.waitFor(() => expect(h.sent.filter(row => row.envelope?.ev?.text?.includes('项目工具正在连接'))).toHaveLength(1));
            expect(f.state().inputs[1]?.turnId).toBeUndefined();
            expect(modelRequests(text)).toEqual([]);
            expect(startupFailures).toBeGreaterThan(0);

            available = true;
            if (recovery === 'restart') {
                await f.stop();
                expect(f.state().inputs[1]).toMatchObject({ id: 'msg-2', status: 'queued' });
                f.start();
            } else if (recovery === 'revoke') {
                f.setGateway({});
            }

            await vi.waitFor(() => expect(f.state().inputs[1]?.status).toBe('completed'), { timeout: recovery === 'retry' ? 42000 : 12000 });
            expect(f.state().threadId).toBe(thread);
            expect(f.state().inputs).toHaveLength(2);
            expect(f.state().inputs[1]?.id).toBe('msg-2');
            expect(modelRequests(text)).toHaveLength(1);
            const tools = (modelRequests(text)[0]!.body.tools ?? []).map((tool: { name: string }) => tool.name);
            expect(tools).toEqual(recovery === 'revoke' ? [] : ['mcp__happy_mcp-project__happy_connection']);
            expect(h.sent.filter(row => row.envelope?.ev?.text?.includes('项目工具正在连接'))).toHaveLength(1);
        } finally {
            await f.stop();
            await peer.close();
        }
    }, 65000);

    it.each([
        { title: 'healthy project grant', unavailableTools: undefined },
        { title: 'prebound project grant', unavailableTools: undefined, prebound: true },
        { title: 'connected with no tools', unavailableTools: [] },
        { title: 'connected with a stale tool', unavailableTools: ['stale_tool'] },
    ])('applies a $title without changing the original Claude thread', async ({ unavailableTools, prebound }) => {
        const dir = mkdtempSync(join(tmpdir(), 'claude-project-catalog-'));
        createdDirs.push(dir);
        const overrideCatalog = join(dir, 'catalog.json');
        const initializations = join(dir, 'initializations');
        const calls = join(dir, 'calls');
        const script = join(dir, 'mcp.mjs');
        const server = 'happy_mcp-project';
        const tool = `mcp__${server}__happy_connection`;
        const instruction = 'isolated project catalog test';
        const grantPrompt = 'Read the project connection once.';
        const repeatPrompt = 'Keep the same effective project grant.';
        let finishRepeat!: () => void;
        const repeatDone = new Promise<void>(resolve => { finishRepeat = resolve; });
        if (unavailableTools) writeFileSync(overrideCatalog, JSON.stringify(unavailableTools));
        writeMcpEchoServer(script, 'happy_connection', 'fixture grant receipt', { overrideCatalog, initializations, calls });
        const project = {
            [server]: { command: process.execPath, args: [script, '--expected-tools=happy_connection'],
                startup_timeout_sec: 30, tool_timeout_sec: 30, required: true, default_tools_approval_mode: 'approve' },
        };

        const hasLastUserText = (body: any, text: string) => {
            const content = body?.messages?.findLast((message: any) => message.role === 'user')?.content;
            return typeof content === 'string' ? content.includes(text)
                : content?.some((block: any) => block.type === 'text' && block.text.includes(text));
        };
        const userRequests = (text: string) => peer.requests.filter(({ url, body }) =>
            url.startsWith('/v1/messages') && body?.stream && JSON.stringify(body.system ?? '').includes(instruction) && hasLastUserText(body, text));
        const wireTools = (request: RecordedRequest) => (request.body.tools ?? []).map((entry: { name: string }) => entry.name);
        const peer = await startAnthropicPeer(async ({ url, body }, res) => {
            if (!url.startsWith('/v1/messages')) {
                res.writeHead(404).end();
                return;
            }
            const dotRequest = JSON.stringify(body.system ?? '').includes(instruction);
            if (dotRequest && hasLastUserText(body, repeatPrompt)) await repeatDone;
            const call = dotRequest && hasLastUserText(body, grantPrompt)
                && (body.tools ?? []).some((entry: { name: string }) => entry.name === tool);
            const block = call ? { type: 'tool_use', id: 'project-read', name: tool, input: {} } : { type: 'text', text: '' };
            writeSse(res, [
                { event: 'message_start', data: { type: 'message_start', message: {
                    id: randomUUID(), type: 'message', role: 'assistant', model: body.model,
                    content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 },
                } } },
                { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: block } },
                { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: call
                    ? { type: 'input_json_delta', partial_json: '{"value":"readonly"}' }
                    : { type: 'text_delta', text: 'done' } } },
                { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
                { event: 'message_delta', data: { type: 'message_delta', delta: {
                    stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null,
                }, usage: { output_tokens: 1 } } },
                { event: 'message_stop', data: { type: 'message_stop' } },
            ]);
        });
        const f = createBaseFixture({ baseUrl: peer.baseUrl, withApiKey: true, instruction, gatewayServers: prebound ? project : undefined });
        const diagnostics = vi.spyOn(console, 'error');
        try {
            f.start();
            await vi.waitFor(() => expect(f.state().status).toBe('ready'), { timeout: 15000 });
            const first = 'Before project authorization.';
            h.rows.push(textRow(1, first));
            await vi.waitFor(() => expect(f.state().inputs[0]?.status).toBe('completed'), { timeout: 15000 });
            expect(userRequests(first).map(wireTools)).toEqual([prebound ? [tool] : []]);
            const { threadId, epoch, threadInstructionsDigest } = f.state();

            f.setGateway(project);
            h.rows.push(textRow(2, grantPrompt));
            if (unavailableTools) {
                await vi.waitFor(() => {
                    expect(userRequests(grantPrompt).map(wireTools)).toEqual([]);
                    expect(f.state()).toMatchObject({
                        error: 'hosted_mcp_refresh_failed',
                        inputs: [{ status: 'completed' }, { id: 'msg-2', status: 'queued' }],
                    });
                }, { timeout: 7000 });
                expect(diagnostics).toHaveBeenCalledWith('[HostedDot] Failed to apply the Happy MCP binding',
                    'hosted_project_mcp_catalog_mismatch');
                expect(f.state().inputs[1]?.turnId).toBeUndefined();
                expect(userRequests(grantPrompt)).toEqual([]);
                rmSync(overrideCatalog);
            }

            await vi.waitFor(() => expect(f.state().inputs[1]?.status).toBe('completed'), { timeout: 42000 });
            expect(userRequests(grantPrompt).map(wireTools)).toEqual([[tool]]);
            expect(userRequests(grantPrompt)[0]!.body.model).toBe(userRequests(first)[0]!.body.model);
            expect(JSON.stringify(userRequests(grantPrompt)[0]!.body.messages)).toContain(first);
            expect(readFileSync(calls, 'utf8')).toBe('happy_connection\n');
            await vi.waitFor(() => expect(h.sent.filter(row => row.envelope?.ev?.t === 'tool-call-end'
                && row.envelope.ev.call === 'project-read' && row.envelope.ev.result?.includes('fixture grant receipt'))).toHaveLength(1));

            const attached = readFileSync(initializations, 'utf8');
            expect(attached).toBe(unavailableTools ? 'init\ninit\n' : 'init\n');
            f.setGateway({ [server]: { ...project[server], tool_timeout_sec: 55 } });
            h.rows.push(textRow(3, repeatPrompt));
            await vi.waitFor(() => expect(userRequests(repeatPrompt).map(wireTools)).toEqual([[tool]]));
            expect(readFileSync(initializations, 'utf8')).toBe(attached);

            const revokedPrompt = 'Project grant revoked.';
            f.setGateway({});
            h.rows.push(textRow(4, revokedPrompt));
            await vi.waitFor(() => expect(f.state().inputs[3]?.status).toBe('queued'));
            expect(f.state().status).toBe('running');
            expect(userRequests(revokedPrompt)).toEqual([]);
            finishRepeat();
            await vi.waitFor(() => expect(f.state().inputs[3]?.status).toBe('completed'), { timeout: 15000 });
            expect(userRequests(repeatPrompt).map(wireTools)).toEqual([[tool]]);
            expect(userRequests(revokedPrompt).map(wireTools)).toEqual([[]]);
            expect(readFileSync(calls, 'utf8')).toBe('happy_connection\n');
            expect(f.state()).toMatchObject({ threadId, epoch, threadInstructionsDigest, error: null,
                inputs: [1, 2, 3, 4].map(seq => ({ id: `msg-${seq}`, status: 'completed' })) });
        } finally {
            finishRepeat();
            diagnostics.mockRestore();
            await f.stop();
            await peer.close();
        }
    }, 65000);

    it('enforces strict MCP-only tool lockdown, Happy MCP execution, streaming compaction, dynamic MCP/instructions, images, abort, and restart resume', async () => {
        const scriptDir = mkdtempSync(join(tmpdir(), 'claude-mcp-scripts-'));
        createdDirs.push(scriptDir);
        const mcpScriptA = join(scriptDir, 'mcp-a.mjs');
        const mcpScriptB = join(scriptDir, 'mcp-b.mjs');
        writeMcpEchoServer(mcpScriptA, 'ping', 'alpha');
        writeMcpEchoServer(mcpScriptB, 'pong', 'beta');

        let turnIndex = 0;
        const peer = await startAnthropicPeer(async ({ url, body }, res) => {
            if (!url.includes('/v1/messages')) {
                res.writeHead(404).end();
                return;
            }
            if (!body?.stream) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'msg_probe',
                    type: 'message',
                    role: 'assistant',
                    model: body.model,
                    content: [{ type: 'text', text: 'ok' }],
                    stop_reason: 'end_turn',
                    usage: { input_tokens: 1, output_tokens: 1 },
                }));
                return;
            }
            const lastUserMsg = [...(body?.messages ?? [])].reverse().find((m: any) => m?.role === 'user');
            const hasToolResult = Array.isArray(lastUserMsg?.content) && lastUserMsg.content.some((c: any) => c.type === 'tool_result');
            const userText = Array.isArray(lastUserMsg?.content)
                ? lastUserMsg.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join(' ')
                : String(lastUserMsg?.content ?? '');

            if (userText.includes('Write the title in the predominant language')) {
                writeSse(res, [
                    { event: 'message_start', data: { type: 'message_start', message: { id: 'm-title', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } } },
                    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
                    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Test Dot Session' } } },
                    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
                    { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } } },
                    { event: 'message_stop', data: { type: 'message_stop' } },
                ]);
                return;
            }
            if (!hasToolResult && userText.includes('run happy tool')) {
                writeSse(res, [
                    { event: 'message_start', data: { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } } },
                    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool_1', name: 'mcp__happy_a__ping', input: {} } } },
                    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ value: 'ok' }) } } },
                    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
                    { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } } },
                    { event: 'message_stop', data: { type: 'message_stop' } },
                ]);
                return;
            }
            if (hasToolResult) {
                const toolText = lastUserMsg.content.find((c: any) => c.type === 'tool_result')?.content?.[0]?.text ?? '';
                writeSse(res, [
                    { event: 'message_start', data: { type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 7, output_tokens: 1 } } } },
                    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
                    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reasoning...' } } },
                    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
                    { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
                    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'tool=' } } },
                    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: String(toolText) } } },
                    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
                    { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } } },
                    { event: 'message_stop', data: { type: 'message_stop' } },
                ]);
                return;
            }
            if (userText.includes('slow-abort')) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm-slow', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 2, output_tokens: 1 } } })}\n\n`);
                res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
                res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial...' } })}\n\n`);
                await new Promise<void>(resolve => {
                    res.on('close', resolve);
                    setTimeout(resolve, 10_000);
                });
                res.end();
                return;
            }
            turnIndex++;
            writeSse(res, [
                { event: 'message_start', data: { type: 'message_start', message: { id: `m-${turnIndex}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 1 } } } },
                { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
                { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `reply:${turnIndex}` } } },
                { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
                { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } } },
                { event: 'message_stop', data: { type: 'message_stop' } },
            ]);
        });

        try {
            const f = createBaseFixture({
                withApiKey: true,
                baseUrl: peer.baseUrl,
                instruction: 'duty-v1',
                gatewayServers: {
                    happy_a: { command: process.execPath, args: [mcpScriptA], startup_timeout_sec: 30, tool_timeout_sec: 30, required: true, default_tools_approval_mode: 'approve' },
                },
            });
            vi.stubGlobal('fetch', vi.fn(async () => Response.json({
                key: DOT_GLOBAL_INSTRUCTIONS_KEY,
                version: 2,
                value: Buffer.from(JSON.stringify('global-v2'), 'utf8').toString('base64'),
            }, { status: 200 })));
            f.start();
            try {
                await vi.waitFor(() => expect(f.state().status).toBe('ready'), { timeout: 20000 });
                const initialThreadId = f.state().threadId!;
                expect(initialThreadId).toBeTruthy();

                // Turn 1: Happy MCP tool invocation + streaming compaction + lockdown check
                h.rows.push(textRow(1, 'run happy tool'));
                await vi.waitFor(() => expect(f.state().inputs[0]?.status).toBe('completed'), { timeout: 20000 });

                const mainReqs = peer.requests.filter(r => {
                    if (!r.url.includes('/v1/messages') || r.body?.stream === false) return false;
                    const u = [...(r.body?.messages ?? [])].reverse().find((m: any) => m?.role === 'user');
                    const t = Array.isArray(u?.content) ? u.content.map((c: any) => c.text ?? '').join(' ') : String(u?.content ?? '');
                    return !t.includes('Write the title in the predominant language');
                });
                const firstReq = mainReqs[0]!;
                const toolNames = (firstReq.body.tools ?? []).map((t: any) => t.name);
                expect(toolNames).toEqual(['mcp__happy_a__ping']);
                for (const banned of CLAUDE_BUILTIN_DISALLOWED_TOOLS) expect(toolNames).not.toContain(banned);
                const systemText = Array.isArray(firstReq.body.system)
                    ? firstReq.body.system.map((s: any) => s.text).join('\n')
                    : String(firstReq.body.system ?? '');
                expect(systemText).toContain('duty-v1');
                expect(systemText).toContain('global-v2');

                await vi.waitFor(() => expect(h.sent.some(row => row.envelope?.ev?.t === 'tool-call-start' && row.envelope.ev.name === 'mcp__happy_a__ping')).toBe(true), { timeout: 5000 });
                await vi.waitFor(() => expect(h.sent.some(row => row.envelope?.ev?.t === 'tool-call-end' && row.envelope.ev.result?.includes('alpha:ok'))).toBe(true), { timeout: 5000 });
                await vi.waitFor(() => expect(h.sent.some(row => row.envelope?.ev?.t === 'text' && row.envelope.ev.textSnapshot === true && row.envelope.ev.text === 'tool=alpha:ok')).toBe(true), { timeout: 5000 });
                expect(h.sent.filter(row => row.envelope?.ev?.t === 'text' && !row.envelope.ev.thinking && row.envelope.ev.textSnapshot === true && row.envelope.ev.text === 'tool=alpha:ok')).toHaveLength(1);

                // Turn 2: Dynamic instruction + dynamic MCP reload via setMcpServers without losing threadId
                f.setInstruction('duty-v2');
                f.setGateway({
                    happy_a: { command: process.execPath, args: [mcpScriptA], startup_timeout_sec: 30, tool_timeout_sec: 30, required: true, default_tools_approval_mode: 'approve' },
                    happy_b: { command: process.execPath, args: [mcpScriptB], startup_timeout_sec: 30, tool_timeout_sec: 30, required: true, default_tools_approval_mode: 'approve' },
                });
                h.rows.push(textRow(2, 'check updated policy and mcp'));
                await vi.waitFor(() => expect(f.state().inputs[1]?.status).toBe('completed'), { timeout: 20000 });
                expect(f.state().threadId).toBe(initialThreadId);
                const turn2Req = peer.requests.filter(r => r.url.includes('/v1/messages') && r.body?.stream !== false).find(r => {
                    const sys = JSON.stringify(r.body?.system ?? '');
                    return sys.includes('duty-v2');
                })!;
                const turn2System = Array.isArray(turn2Req.body.system)
                    ? turn2Req.body.system.map((s: any) => s.text).join('\n')
                    : String(turn2Req.body.system ?? '');
                expect(turn2System).toContain('duty-v2');
                const turn2Tools = (turn2Req.body.tools ?? []).map((t: any) => t.name);
                expect(turn2Tools).toContain('mcp__happy_a__ping');
                expect(turn2Tools).toContain('mcp__happy_b__pong');

                vi.stubEnv('HAPPY_IDLE_SLEEP_MS', '300');
                await vi.waitFor(() => expect(f.state().nativeUnloaded).toBe(true), { timeout: 12000 });
                vi.unstubAllEnvs();

                // Turn 3: Base64 image attachment without file tools
                h.downloadAttachment.mockResolvedValueOnce(pngBytes());
                h.rows.push(fileRow(3, 'sessions/claude-session/attachments/img.png'));
                h.rows.push(textRow(4, '   '));
                await vi.waitFor(() => expect(f.state().inputs[2]?.status).toBe('completed'), { timeout: 20000 });
                const imageReq = peer.requests.filter(r => r.url.includes('/v1/messages') && r.body?.stream !== false).find(r =>
                    Array.isArray(r.body?.messages) && r.body.messages.some((m: any) =>
                        m?.role === 'user' && Array.isArray(m.content) && m.content.some((b: any) => b.type === 'image'),
                    ),
                );
                if (!imageReq) {
                    throw new Error(`NO IMAGE REQUEST: ${JSON.stringify(peer.requests.map(r => r.body?.messages?.slice(-3)))}`);
                }
                expect(f.state().threadId).toBe(initialThreadId);
                expect(JSON.stringify(imageReq.body.messages)).toContain('check updated policy and mcp');
                const lastUserBlocks = imageReq.body.messages.findLast((m: any) =>
                    m?.role === 'user' && Array.isArray(m.content) && m.content.some((b: any) => b.type === 'image'),
                )?.content;
                expect(Array.isArray(lastUserBlocks)).toBe(true);
                expect(lastUserBlocks.some((b: any) => b.type === 'image' && b.source?.type === 'base64' && b.source?.media_type === 'image/png')).toBe(true);
                expect(lastUserBlocks.some((b: any) => b.type === 'text' && b.text === '')).toBe(false);

                // Turn 4: Interrupt mid-turn + steer rejected honestly
                h.rows.push(textRow(5, 'slow-abort'));
                await vi.waitFor(() => expect(f.state().inputs[3]?.status).toBe('accepted'), { timeout: 15000 });
                h.rows.push(textRow(6, 'mid-turn steer', 'steer'));
                await vi.waitFor(() => expect(f.state().inputs[4]?.status).toBe('rejected'), { timeout: 15000 });
                expect(f.state().inputs[4]?.error).toBe('hosted_steer_unsupported');
                await h.rpcHandlers.get('abort')!();
                await vi.waitFor(() => expect(f.state().inputs[3]?.status).toBe('interrupted'), { timeout: 15000 });

                // Restart process -> verify session resumes cleanly + task event wakeup processed
                await f.stop();
                mkdirSync(join(f.data, 'events'), { recursive: true });
                const eventId = `task-${'a'.repeat(64)}`;
                writeFileSync(join(f.data, 'events', `${eventId}.json`), JSON.stringify({
                    version: 1,
                    id: eventId,
                    dotId: f.config.dotId,
                    sessionId: f.config.sessionId,
                    epoch: 0,
                    createdAt: new Date().toISOString(),
                    text: 'task finished result',
                }), { mode: 0o600 });
                f.start();
                await vi.waitFor(() => expect(f.state().inputs.find((r: any) => r.origin === 'task-result')?.status).toBe('completed'), { timeout: 20000 });
                expect(f.state().threadId).toBe(initialThreadId);
            } finally {
                await f.stop();
            }
        } finally {
            await peer.close();
        }
    }, 60000);

    it('reconciles completed crash turn via getSessionMessages and fails closed on unresolved crash turn', async () => {
        const f = createBaseFixture({
            withApiKey: true,
            seed: (state, config, dataDir) => {
                const wsDir = join(dataDir, 'workspace');
                mkdirSync(wsDir, { recursive: true });
                const sanitized = wsDir.replace(/[^a-zA-Z0-9]/g, '-');
                const projectDir = join(config.claudeHome, 'projects', sanitized);
                mkdirSync(projectDir, { recursive: true });
                const threadId = randomUUID();
                const settledTurnId = randomUUID();
                const missingTurnId = randomUUID();
                state.threadId = threadId;
                state.afterSeq = 2;
                h.rows.push({ ...textRow(1, 'first'), id: 'in-1' }, { ...textRow(2, 'second'), id: 'in-2' });
                state.inputs = [
                    { epoch: 0, seq: 1, id: 'in-1', text: 'first', status: 'accepted', delivery: 'queue', turnId: settledTurnId, beforeTurns: [] },
                    { epoch: 0, seq: 2, id: 'in-2', text: 'second', status: 'dispatching', delivery: 'queue', turnId: missingTurnId, beforeTurns: [settledTurnId] },
                ];
                const jsonl = [
                    JSON.stringify({ parentUuid: null, isSidechain: false, type: 'user', uuid: settledTurnId, sessionId: threadId, message: { role: 'user', content: 'first' }, timestamp: new Date().toISOString() }),
                    JSON.stringify({
                        parentUuid: settledTurnId,
                        isSidechain: false,
                        type: 'assistant',
                        uuid: randomUUID(),
                        sessionId: threadId,
                        message: { id: 'msg-reconciled', type: 'message', role: 'assistant', model: 'sonnet', content: [{ type: 'text', text: 'recovered answer' }], stop_reason: 'end_turn' },
                        timestamp: new Date().toISOString(),
                    }),
                ].join('\n') + '\n';
                writeFileSync(join(projectDir, `${threadId}.jsonl`), jsonl, { mode: 0o600 });
            },
        });
        f.start();
        try {
            await vi.waitFor(() => expect(f.state().status).toBe('blocked'), { timeout: 15000 });
            expect(f.state().inputs[0].status).toBe('completed');
            expect(f.state().inputs[1].status).toBe('unknown');
            expect(f.state().inputs[1].error).toBe('hosted_input_unconfirmed');
            expect(f.state().outputs.some((o: any) => o.envelope?.ev?.t === 'text' && o.envelope?.ev?.text === 'recovered answer')).toBe(true);
        } finally {
            await f.stop();
        }
    }, 30000);

    it('supports --models CLI entrypoint for Claude probe', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'claude-cli-models-'));
        createdDirs.push(dir);
        const claudeHome = join(dir, 'claude-home');
        mkdirSync(claudeHome, { mode: 0o700 });
        const probeFile = join(dir, 'probe.json');
        writeFileSync(probeFile, JSON.stringify({
            runner: 'claude',
            providerConfig: {},
            claudeHome,
            environment: [],
        }), { mode: 0o600 });

        const oldArgv = process.argv;
        const chunks: string[] = [];
        const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
            return true;
        }) as any);
        process.argv = ['node', 'hostedDotMain', '--models', probeFile];
        try {
            await hostedDotCliMain();
        } finally {
            spy.mockRestore();
            process.argv = oldArgv;
        }
        const parsed = JSON.parse(chunks.join(''));
        expect(Array.isArray(parsed)).toBe(true);
        expect(parsed.some((m: any) => m.code === 'sonnet')).toBe(true);
    }, 30000);

    it('aligns Claude model catalog with dispatch settings, strips secrets, avoids generic leakage, and starts selected/default models', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'claude-dispatch-parity-'));
        createdDirs.push(dir);
        const claudeHome = join(dir, 'claude-home');
        mkdirSync(claudeHome, { mode: 0o700 });
        const settingsFile = join(dir, 'settings.json');
        writeFileSync(settingsFile, JSON.stringify({
            model: 'ccs-gateway--alpha[1M]',
            availableModels: ['ccs-gateway--alpha[1M]', 'ccs-gateway--beta'],
            modelPicker: {
                replaceBuiltInOptions: true,
                options: [
                    { model: 'ccs-gateway--alpha[1M]', label: 'Alpha Pro (Gateway)' },
                    { model: 'ccs-gateway--beta', label: 'Beta Fast (Gateway)' },
                    { model: 'ccs-gateway--excluded', label: 'Excluded By Allowlist' },
                ],
            },
            env: {
                ANTHROPIC_AUTH_TOKEN: 'sk-secret-must-not-leak',
                ANTHROPIC_API_KEY: 'sk-ant-secret-must-not-leak',
                ANTHROPIC_BASE_URL: 'https://secret.example.invalid',
                CLAUDE_CODE_EFFORT_LEVEL: 'max',
            },
        }), { mode: 0o600 });

        const sanitized = readSanitizedClaudeSettings(settingsFile);
        expect(sanitized?.model).toBe('ccs-gateway--alpha[1M]');
        expect(sanitized?.env).toEqual({ CLAUDE_CODE_EFFORT_LEVEL: 'max' });
        expect((sanitized?.env as Record<string, unknown> | undefined)?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
        expect((sanitized?.env as Record<string, unknown> | undefined)?.ANTHROPIC_API_KEY).toBeUndefined();
        expect((sanitized?.env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL).toBeUndefined();

        const peer = await startAnthropicPeer(async ({ url, body }, res) => {
            if (!url.includes('/v1/messages')) {
                res.writeHead(404).end();
                return;
            }
            if (!body?.stream) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'msg_probe',
                    type: 'message',
                    role: 'assistant',
                    model: body.model,
                    content: [{ type: 'text', text: 'ok' }],
                    stop_reason: 'end_turn',
                    usage: { input_tokens: 1, output_tokens: 1 },
                }));
                return;
            }
            writeSse(res, [
                { event: 'message_start', data: { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 1 } } } },
                { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
                { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `using:${body.model}` } } },
                { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
                { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } } },
                { event: 'message_stop', data: { type: 'message_stop' } },
            ]);
        });

        try {
            const probed = await probeClaudeModelCatalog({
                runner: 'claude',
                providerConfig: { base_url: peer.baseUrl },
                claudeHome,
                environment: [],
                model: 'default',
                effort: 'high',
                settingsFile,
            });
            const dispatchBase = claudeModelsFromSettings(sanitized!, sanitized!.env as Record<string, string>);
            const dispatchCatalog = buildAutomationCatalog({
                host: 'h',
                platform: 'linux',
                happyCliVersion: '1.0.0',
                homeDir: dir,
                happyHomeDir: dir,
                happyLibDir: dir,
                cliAvailability: { claude: true, codex: false, gemini: false, openclaw: false, detectedAt: Date.now() },
                claudeModels: { ...dispatchBase, detectedAt: Date.now() },
            })
                .find(a => a.agent === 'claude')!;
            expect(probed.map(m => m.code)).toEqual(dispatchCatalog.models.map(m => m.key));
            expect(probed.map(m => m.code)).toEqual(['default', 'ccs-gateway--alpha[1M]', 'ccs-gateway--beta']);
            expect(probed[0]).toMatchObject({ code: 'default', value: '默认 · Alpha Pro (Gateway)', isDefault: true, defaultThinkingLevel: 'max' });
            expect(probed.some(m => ['opus', 'fable', 'sonnet', 'haiku', 'ccs-gateway--excluded'].includes(m.code))).toBe(false);

            // Empty allowlist must offer only the ambient default (never merge built-in aliases back in)
            const emptyAllowlistCatalog = buildClaudeHostedModelCatalog({
                infos: [{ value: 'default', displayName: 'Default', description: '' }, { value: 'sonnet', displayName: 'Sonnet', description: '' }],
                env: { ANTHROPIC_BASE_URL: peer.baseUrl },
                settings: { availableModels: [] },
            });
            expect(emptyAllowlistCatalog.map(m => m.code)).toEqual(['default']);

            // Gateway without settingsFile keeps only explicit gateway/configured model without leaking built-ins
            const gatewayCatalog = buildClaudeHostedModelCatalog({
                infos: [{ value: 'default', displayName: 'Default', description: '' }, { value: 'opus', displayName: 'Opus', description: '' }, { value: 'sonnet', displayName: 'Sonnet', description: '' }],
                env: { ANTHROPIC_BASE_URL: peer.baseUrl },
                configuredModel: 'ccs-gateway--custom',
                configuredEffort: 'high',
            });
            expect(gatewayCatalog.map(m => m.code)).toEqual(['ccs-gateway--custom']);

            // Verify resolveRequestedClaudeModel + actual turn startup on 'default' and curated selection
            expect(resolveRequestedClaudeModel('default', 'default', sanitized, {})).toBe('ccs-gateway--alpha[1M]');
            expect(resolveRequestedClaudeModel('ccs-gateway--beta', 'default', sanitized, {})).toBe('ccs-gateway--beta');

            const fDefault = createBaseFixture({ withApiKey: true, baseUrl: peer.baseUrl, model: 'default', effort: 'max', settingsFile });
            fDefault.start();
            try {
                await vi.waitFor(() => expect(fDefault.state().status).toBe('ready'), { timeout: 15000 });
                h.rows.push(textRow(1, 'hello default'));
                await vi.waitFor(() => expect(fDefault.state().inputs[0]?.status).toBe('completed'), { timeout: 20000 });
            } finally {
                await fDefault.stop();
            }
            // Claude Code CLI resolves 'default' -> settings.model ('ccs-gateway--alpha[1M]'),
            // stripping the [1M] context-window suffix on the wire model field.
            const defaultWireModels = peer.requests
                .filter(r => r.url.includes('/v1/messages') && r.body?.stream === true)
                .map(r => r.body?.model);
            expect(defaultWireModels).toContain('ccs-gateway--alpha');
            expect(defaultWireModels).not.toContain('claude-sonnet-4-5-20250929');

            peer.requests.length = 0;
            h.rows.length = 0;
            const fSelected = createBaseFixture({ withApiKey: true, baseUrl: peer.baseUrl, model: 'ccs-gateway--beta', effort: 'high', settingsFile });
            fSelected.start();
            try {
                await vi.waitFor(() => expect(fSelected.state().status).toBe('ready'), { timeout: 15000 });
                h.rows.push(textRow(1, 'hello beta'));
                await vi.waitFor(() => expect(fSelected.state().inputs[0]?.status).toBe('completed'), { timeout: 20000 });
            } finally {
                await fSelected.stop();
            }
            expect(peer.requests.some(r => r.url.includes('/v1/messages') && r.body?.stream === true && r.body?.model === 'ccs-gateway--beta')).toBe(true);

            // Replicate testLoop creation/restart where config.model stays 'default' while persisted settings.json selects a different model
            peer.requests.length = 0;
            h.rows.length = 0;
            const fPersistedOverride = createBaseFixture({ withApiKey: true, baseUrl: peer.baseUrl, model: 'default', effort: 'max', settingsFile });
            savePrivate(join(fPersistedOverride.data, 'settings.json'), { model: 'ccs-gateway--beta', effort: 'high' });
            fPersistedOverride.start();
            try {
                await vi.waitFor(() => expect(fPersistedOverride.state().status).toBe('ready'), { timeout: 15000 });
                expect(h.metadata.at(-1)?.modelMode).toBe('ccs-gateway--beta');
                expect(h.metadata.at(-1)?.effortLevel).toBe('high');
                h.rows.push(textRow(1, 'hello persisted beta'));
                await vi.waitFor(() => expect(fPersistedOverride.state().inputs[0]?.status).toBe('completed'), { timeout: 20000 });
            } finally {
                await fPersistedOverride.stop();
            }
            const persistedWireModels = peer.requests
                .filter(r => r.url.includes('/v1/messages') && r.body?.stream === true)
                .map(r => r.body?.model);
            expect(persistedWireModels).toContain('ccs-gateway--beta');
            expect(persistedWireModels).not.toContain('ccs-gateway--alpha');
        } finally {
            await peer.close();
        }
    }, 60000);
});
