import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodexAppServerClient } from './codexAppServerClient';
import { runHostedDot } from './hostedDotMain';
import type { HostedState } from './hostedDotState';
import { prepareHostedStorage, readHostedStorage } from './hostedDotStorage';

// Only Relay is simulated. The App Server, thread, MCP subprocesses and protocol
// messages returned to the loopback Responses model are real.
const relay = vi.hoisted(() => ({ receive: null as null | ((input: unknown) => void), attach: vi.fn() }));
vi.mock('../api/api', () => ({ ApiClient: { create: async () => ({ attachSession: relay.attach }) } }));
vi.mock('../api/apiSession', () => ({ ApiSessionClient: class {
    constructor(_token: string, _session: unknown, _credential: unknown, options: { receive: { onMessage: (row: unknown) => void } }) {
        relay.receive = options.receive.onMessage;
    }
    rpcHandlerManager = { registerHandler() {} };
    async waitForConnection() {}
    async updateMetadata() {}
    async updateAgentState() {}
    async sendSessionProtocolMessagesVerified(rows: { localId: string }[]) { return rows.map(row => row.localId); }
    keepAlive() {}
    sendSessionDeath() {}
    async close() {}
} }));

const gateway = `
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const [, , name, root] = process.argv;
const hold = root + '/hold';
const job = name === 'left' && existsSync(hold) ? spawn(process.execPath, ['-e',
    "setInterval(() => { if (!require('node:fs').existsSync(process.argv[1])) process.exit(); }, 50)", hold],
    { stdio: 'ignore' }) : null;
writeFileSync(root + '/' + name, JSON.stringify([process.pid, process.ppid, job?.pid]));
for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    let result;
    if (request.method === 'initialize') result = { protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name, version: '1' } };
    else if (request.method === 'tools/list') result = { tools: [{ name: 'happy_connection',
        description: 'Read fixture connection', inputSchema: { type: 'object', properties: {} } }] };
    else if (request.method === 'tools/call' && request.params.name === 'happy_connection')
        result = { content: [{ type: 'text', text: 'receipt-' + name }] };
    else result = {};
    console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
}
`;

const executable = process.env.HAPPY_TEST_CODEX_APP_SERVER;
it.skipIf(!executable || process.platform !== 'linux').each([false, true])(
    'refreshes real Codex gateways, preserves background work and revokes tools on the same thread (unload=%s)', async unload => {
    relay.attach.mockClear();
    const probe = vi.spyOn(CodexAppServerClient.prototype, 'readSleepReadyThread');
    let requested = 0, firstRequestMs = 0;
    const root = mkdtempSync(join(tmpdir(), 'dot-native-mcp-'));
    const directory = join(root, 'runtime'), happyHome = join(root, 'happy'), codexHome = join(root, 'codex');
    const dotId = randomUUID(), sessionId = 'fixture-session', serverUrl = 'http://127.0.0.1:1234';
    const controller = new AbortController();
    let running: Promise<void> | undefined;
    let releaseFirst!: () => void;
    // Pause the model after the old gateway has answered, while the first
    // turn still owns the native writer. A second input arrives during the swap.
    const firstReply = new Promise<void>(resolve => { releaseFirst = resolve; });
    const probes = [['old'], ['left', 'right', 'old'], ['left', 'right'], ['left', 'right']];
    const receipts: string[][] = [[], [], [], []];
    const steps = [0, 0, 0, 0];
    const catalogs: string[][] = [], histories: string[][] = [];
    const model = createServer(async (req, res) => {
        if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const { input } = JSON.parse(Buffer.concat(chunks).toString());
        const prompts = input.filter((row: { role: string }) => row.role === 'user')
            .flatMap((row: { content: { text?: string }[] }) => row.content.map(part => part.text))
            .filter((text?: string) => text?.startsWith('Inspect gateways '));
        const turn = Number(prompts.at(-1)?.slice(-1)) - 1;
        if (!probes[turn]) { res.writeHead(400).end(); return; }
        const step = steps[turn]++;
        if (!step) histories.push(prompts);
        if (!step && turn === 2) firstRequestMs = performance.now() - requested;
        const response = { id: randomUUID(), object: 'response', status: 'completed',
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
        const send = (type: string, data: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        send('response.created', { response: { ...response, status: 'in_progress', output: [] } });
        const call_id = 'call-' + turn + '-' + step;
        let item;
        const result = input.at(-1);
        if (step === 1) catalogs.push((result.tools ?? []).map((tool: { name: string }) => tool.name).sort());
        if (step > 1) receipts[turn].push(JSON.stringify(result.output));
        if (!step) item = { type: 'tool_search_call', call_id, execution: 'client', arguments: { query: 'happy_connection' } };
        else if (step <= probes[turn].length) item = { type: 'function_call', call_id,
            namespace: 'mcp__happy_mcp_' + probes[turn][step - 1], name: 'happy_connection', arguments: '{}' };
        else {
            if (!turn) await firstReply;
            item = { type: 'message', role: 'assistant', id: randomUUID(), status: 'completed',
                content: [{ type: 'output_text', text: 'done', annotations: [] }] };
            send('response.output_item.added', { output_index: 0, item: { ...item, content: [], status: 'in_progress' } });
            send('response.output_text.delta', { output_index: 0, item_id: item.id, content_index: 0, delta: 'done' });
        }
        send('response.output_item.done', { output_index: 0, item });
        send('response.completed', { response: { ...response, output: [item] } });
        res.end();
    });
    try {
        vi.stubEnv('HOME', root);
        vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
        vi.stubEnv('HAPPY_IDLE_SLEEP_MS', unload ? '650' : '0');
        vi.stubEnv('CODEX_HOME', codexHome);
        // Codex refuses to install its helpers under its own temp directory.
        const scratch = join(root, 'tmp');
        vi.stubEnv('TMPDIR', scratch);
        vi.stubGlobal('fetch', async () => Response.json({ error: 'Key not found' }, { status: 404 }));
        relay.attach.mockResolvedValue({ seq: 0 });
        for (const dir of [directory, happyHome, codexHome, scratch]) mkdirSync(dir, { mode: 0o700 });
        const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
        save(join(happyHome, 'access.key'), { token: 'fixture', serverUrl });
        save(join(happyHome, 'sessions.json'), { sessions: { [sessionId]: { encryptionVariant: 'dataKey', encryptionKey: Buffer.alloc(32).toString('base64') } } });
        const script = join(root, 'gateway.mjs');
        writeFileSync(script, gateway);
        const publish = (...names: string[]) => save(join(directory, 'task-gateway.json'), { version: 1, dotId, sessionId,
            servers: Object.fromEntries(names.map(name => ['happy_mcp-' + name, { command: process.execPath, args: [script, name, root],
                startup_timeout_sec: 30, tool_timeout_sec: 30, required: true, default_tools_approval_mode: 'approve' }])) });
        model.listen(0, '127.0.0.1');
        await once(model, 'listening');
        const address = model.address();
        if (!address || typeof address === 'string') throw Error('missing fixture model listener');
        const providerConfig = { 'model_providers.fixture.name': 'Fixture', 'model_providers.fixture.requires_openai_auth': false,
            'model_providers.fixture.base_url': 'http://127.0.0.1:' + address.port + '/v1', 'model_providers.fixture.wire_api': 'responses' };
        const config = { version: 1, dotId, sessionId, happyHome, serverUrl, directory, codexHome, executable,
            args: Object.entries({ ...providerConfig, model_provider: 'fixture', check_for_update_on_startup: false })
                .flatMap(([key, value]) => ['-c', key + '=' + JSON.stringify(value)]),
            model: 'gpt-5.5', effort: 'high', provider: 'fixture', providerConfig, instruction: 'Isolated MCP test.', environment: [] };
        prepareHostedStorage(directory);
        save(join(directory, 'config.json'), config);
        publish('old');
        running = runHostedDot(config, controller.signal);
        const state = () => readHostedStorage(join(directory, 'state.json')) as HostedState;
        const ask = (seq: number) => relay.receive!({ id: String(seq), seq, body: { role: 'user',
            content: { type: 'text', text: 'Inspect gateways ' + seq }, meta: { deliveryMode: 'queue' } } });
        const until = (check: () => void) => Promise.race([vi.waitFor(check, { timeout: 12_000 }),
            running!.then(() => { throw Error('fixture producer stopped'); })]);
        await until(() => expect(state().status).toBe('ready'));
        const original = state().threadId;
        expect(original).toBeTruthy();
        ask(1);
        await until(() => expect(receipts[0]).toHaveLength(1));
        expect(catalogs[0]).toEqual(['mcp__happy_mcp_old']);
        expect(receipts[0][0]).toContain('receipt-old');
        save(join(root, 'hold'), true);
        publish('left', 'right');
        ask(2);
        expect(state().inputs.map(row => row.status)).toEqual(['accepted', 'queued']);
        releaseFirst();
        await until(() => expect(state().inputs.map(row => row.status)).toEqual(['completed', 'completed']));
        expect(state().threadId).toBe(original);
        expect(catalogs[1]).toEqual(['mcp__happy_mcp_left', 'mcp__happy_mcp_right']);
        expect(receipts[1][0]).toContain('receipt-left');
        expect(receipts[1][1]).toContain('receipt-right');
        expect(receipts[1][2]).toContain('unsupported call');
        const pids = (name: string): number[] => JSON.parse(readFileSync(join(root, name), 'utf8'));
        const [left, server, job] = pids('left'), [right] = pids('right');
        const wrapper = Number(readFileSync(`/proc/${server}/stat`, 'utf8').split(') ')[1].split(' ')[1]);
        const agents = wrapper === process.pid ? [server] : [wrapper, server];
        const alive = (pid: number) => existsSync(`/proc/${pid}`);
        const pss = (pid: number) => Number(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+)/m)![1]);
        probe.mockClear();
        if (unload) await until(() => expect(probe.mock.settledResults).toContainEqual({ type: 'fulfilled', value: null }));
        else await new Promise(resolve => setTimeout(resolve, 1800));
        expect([...agents, left, right, job].every(alive)).toBe(true);
        expect(state().nativeUnloaded).toBeUndefined();
        rmSync(join(root, 'hold'));
        await until(() => expect(alive(job)).toBe(false));
        const loaded = { producer: pss(process.pid), agents: agents.map(pss), mcp: [left, right].map(pss) };
        if (unload) await until(() => expect(state().nativeUnloaded).toBe(true));
        else await new Promise(resolve => setTimeout(resolve, 1800));
        await until(() => expect([...agents, left, right].filter(alive)).toHaveLength(unload ? 0 : agents.length + 2));
        const idle = { producer: pss(process.pid), agents: agents.filter(alive).map(pss), mcp: [left, right].filter(alive).map(pss) };
        requested = performance.now();
        ask(3);
        await until(() => expect(state().inputs[2]?.status).toBe('completed'));
        console.log('Hosted idle KiB', JSON.stringify({ unload, loaded, idle, firstRequestMs, completionMs: performance.now() - requested }));
        expect(state().threadId).toBe(original);
        expect(pids('left')[0] !== left).toBe(unload);
        expect(receipts[2][0]).toContain('receipt-left');
        expect(receipts[2][1]).toContain('receipt-right');
        publish();
        ask(4);
        await until(() => expect(state().inputs[3]?.status).toBe('completed'));
        expect(state().threadId).toBe(original);
        expect(catalogs[3]).toEqual([]);
        expect(receipts[3]).toEqual([expect.stringContaining('unsupported call'), expect.stringContaining('unsupported call')]);
        const [a, b, c, d] = [1, 2, 3, 4].map(seq => 'Inspect gateways ' + seq);
        expect(histories).toEqual([[a], [a, b], [a, b, c], [a, b, c, d]]);
        expect(relay.attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId }));
    } finally {
        releaseFirst();
        controller.abort();
        try { await running; } finally {
            model.closeAllConnections();
            model.close();
            probe.mockRestore();
            vi.unstubAllGlobals();
            vi.unstubAllEnvs();
            rmSync(root, { recursive: true, force: true });
        }
    }
}, 60_000);
