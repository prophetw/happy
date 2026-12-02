// Run from the repo root after exporting Expo web and generating Prisma.
// TSX_TSCONFIG_PATH=packages/happy-cli/tsconfig.json node --import tsx packages/happy-app/scripts/hosted-dot-chat.e2e.mjs <web-export>
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createConnection, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../../', import.meta.url));
assert(process.argv[2], 'Pass the path to a local Expo web export');
const web = resolve(process.argv[2]);
await readFile(join(web, 'index.html'));
const temporary = await mkdtemp(join(tmpdir(), 'happy-dot-chat-'));
const evidence = join(root, '.e2e-artifacts', `dot-chat-${Date.now()}`);
await mkdir(evidence, { recursive: true });
console.log(`Fixture evidence: ${evidence}`);
const baseEnv = { PATH: process.env.PATH, LANG: process.env.LANG ?? 'C.UTF-8' };
const children = [];
const controller = new AbortController();
const browserErrors = [];
const badResponses = [];
const modelCalls = [];
const modelErrors = [];
const retryCase = process.env.HAPPY_E2E_RETRY_CASE;
const coverage = retryCase === 'coverage';
const retryAfterSeconds = Number(process.env.HAPPY_E2E_RETRY_AFTER ?? 36);
const timeline = [];
const mark = (event, data = {}) => timeline.push({ event, at: Date.now(), ...data });
let chromiumBrowser, running, releaseHeldResponse;
const fixtureCert = join(temporary, 'model.pem');
const fixtureKey = join(temporary, 'model-key.pem');
const fixtureCA = join(temporary, 'model-ca.pem');
if (retryCase) {
    const caKey = join(temporary, 'model-ca-key.pem');
    const csr = join(temporary, 'model.csr');
    const openssl = args => execFileSync('openssl', args, { stdio: 'ignore' });
    openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=Happy Dot fixture CA', '-keyout', caKey, '-out', fixtureCA]);
    openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1',
        '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', fixtureKey, '-out', csr]);
    openssl(['x509', '-req', '-in', csr, '-CA', fixtureCA, '-CAkey', caKey, '-CAcreateserial',
        '-copy_extensions', 'copy', '-days', '1', '-out', fixtureCert]);
}

const digest = text => ({
    sha256: createHash('sha256').update(text).digest('hex'),
    utf8Bytes: Buffer.byteLength(text), utf16Units: text.length,
    head: text.slice(0, 24), tail: text.slice(-24),
});
const textCase = (name, text) => `[DOT-TEST:${name}]\n${text}\n[END:${name}]`;
const identify = text => /^\[DOT-TEST:([a-z-]+)\]/.exec(text)?.[1];
const syntheticLine = '今天整理旧照片和读书笔记，明天去公园散步。';
const serveModel = async (req, res) => {
    try {
        if (req.url !== '/v1/responses' || req.method !== 'POST') {
            res.writeHead(404).end(); return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        const userInputs = body.input.filter(item => item.role === 'user')
            .flatMap(item => item.content.filter(part => part.type === 'input_text').map(part => part.text));
        const latest = userInputs.findLast(text => identify(text));
        const tag = identify(latest ?? '');
        assert(tag, 'Model request carried a synthetic input');
        modelCalls.push(retryCase ? { tag } : { tag, ...digest(latest) });
        const attempt = modelCalls.filter(call => call.tag === tag).length;
        mark('responses-request', { tag, attempt });
        if (tag === 'retry-first' && attempt === 2) {
            mark('429', { retryAfterSeconds });
            res.writeHead(429, { 'Retry-After': String(retryAfterSeconds), 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Isolated fixture' } }));
            return;
        }
        if (tag === 'context-limit') {
            res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
                error: { message: 'The input exceeds the context window', type: 'invalid_request_error', code: 'context_length_exceeded' },
            }));
            return;
        }
        const id = `response_${modelCalls.length}`;
        const response = { id, object: 'response', status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 8, total_tokens: 108 } };
        const item = { id: `message_${modelCalls.length}`, type: 'message', role: 'assistant', status: 'in_progress', content: [] };
        const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        send('response.created', { response: { ...response, status: 'in_progress' } });
        if (coverage && tag === 'slow-tool' && attempt <= 2) {
            const call = attempt === 1
                ? { type: 'tool_search_call', call_id: 'fixture-search', execution: 'client', arguments: { query: 'wait' } }
                : { type: 'function_call', call_id: 'fixture-wait', namespace: 'mcp__happy_fixture', name: 'wait', arguments: '{}' };
            if (attempt === 2) assert(body.input.some(item => item.type === 'tool_search_output'
                && item.call_id === 'fixture-search'), 'Codex answered the tool search');
            send('response.output_item.done', { item: call, output_index: 0 });
            send('response.completed', { response: { ...response, output: [call] } });
            res.end();
            return;
        }
        if (coverage && tag === 'retry-first' && attempt === 3) {
            mark('model-stream-restored');
            await new Promise(done => setTimeout(done, 33_000));
        }
        if (tag === 'hold-for-steer') await new Promise(done => { releaseHeldResponse = done; });
        send('response.output_item.added', { output_index: 0, item });
        const text = `fixture received ${tag}`;
        if (tag === 'retry-first' && attempt === 1) {
            send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: 'fixture partial output' });
            await new Promise(done => { releaseHeldResponse = done; });
            mark('stream-cut');
            res.destroy();
            return;
        }
        if (!coverage && tag === 'retry-first' && attempt === 3) await new Promise(done => setTimeout(done, 5000));
        if (tag === 'retry-second') await new Promise(done => setTimeout(done, 1500));
        send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text });
        const complete = { ...item, status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
        send('response.output_item.done', { output_index: 0, item: complete });
        send('response.completed', { response: { ...response, output: [complete] } });
        res.end();
    } catch (error) {
        modelErrors.push(error.message);
        if (!res.headersSent) res.writeHead(500);
        res.end();
    }
};
const model = retryCase
    ? createHttpsServer({ key: await readFile(fixtureKey), cert: await readFile(fixtureCert) }, serveModel)
    : createServer(serveModel);
if (retryCase) model.on('upgrade', (_req, socket) => { mark('ws-handshake-failure'); socket.destroy(); });
const modelSockets = new Set();
let modelConnections = 0;
const modelEdge = createTcpServer(socket => {
    if (++modelConnections <= 2) {
        mark('tls-handshake-failure');
        socket.destroy();
        return;
    }
    modelSockets.add(socket);
    const target = createConnection(model.address().port, '127.0.0.1');
    socket.pipe(target).pipe(socket);
    socket.on('error', () => target.destroy());
    target.on('error', () => socket.destroy());
    socket.on('close', () => { modelSockets.delete(socket); target.destroy(); });
});

async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
}
async function waitFor(check, label, timeout = 45_000) {
    const deadline = Date.now() + timeout;
    do {
        if (await check()) return;
        await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw new Error(`Timed out: ${label}`);
}
async function relayProcess(mode, env) {
    const log = await open(join(evidence, `relay-${mode}.log`), 'w');
    try {
        const child = spawn(process.execPath, ['--import', 'tsx', 'sources/standalone.ts', mode], {
            cwd: join(root, 'packages/happy-server'), env, stdio: ['ignore', log.fd, log.fd],
        });
        children.push(child);
        return child;
    } finally {
        await log.close();
    }
}

try {
    const modelPort = await listen(model);
    const baseUrl = retryCase ? `https://127.0.0.1:${await listen(modelEdge)}/v1` : `http://127.0.0.1:${modelPort}/v1`;
    const portFinder = createServer();
    const relayPort = await listen(portFinder);
    await new Promise(done => portFinder.close(done));
    const serverUrl = `http://127.0.0.1:${relayPort}`;
    const env = {
        ...baseEnv, NODE_ENV: 'development', DB_PROVIDER: 'pglite', PGLITE_DIR: join(temporary, 'db'),
        DATA_DIR: temporary, HANDY_MASTER_SECRET: randomBytes(32).toString('hex'),
        HOST: '127.0.0.1', PORT: String(relayPort), PUBLIC_URL: serverUrl,
        HAPPY_STATIC_DIR: web, HAPPY_INJECT_HTML_CONFIG: JSON.stringify({ serverUrl, disableAnalytics: true }),
        HAPPY_ALLOWED_ACCOUNT_IDS: '*', METRICS_ENABLED: 'false',
    };
    assert.equal((await once(await relayProcess('migrate', env), 'exit'))[0], 0, 'Temporary Prisma migrations');
    const relay = await relayProcess('serve', env);
    await waitFor(async () => {
        assert.equal(relay.exitCode, null, 'Isolated Relay exited');
        try { return (await fetch(`${serverUrl}/health`)).ok; } catch { return false; }
    }, 'isolated Relay');

    process.env.HAPPY_HOME_DIR = join(temporary, 'happy');
    process.env.HAPPY_SERVER_URL = serverUrl;
    const { ApiClient } = await import('../../happy-cli/src/api/api.ts');
    const { authChallenge, decodeBase64, decrypt, encodeBase64, encrypt, libsodiumPublicKeyFromSecretKey } = await import('../../happy-cli/src/api/encryption.ts');
    const { deriveKey } = await import('../../happy-cli/src/utils/deriveKey.ts');
    const { runHostedDot } = await import('../../happy-cli/src/codex/hostedDotMain.ts');
    const { prepareHostedStorage, readHostedStorage } = await import('../../happy-cli/src/codex/hostedDotStorage.ts');
    const secret = new Uint8Array(randomBytes(32));
    const auth = authChallenge(secret);
    const login = await fetch(`${serverUrl}/v1/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(Object.entries(auth).map(([name, value]) => [name, encodeBase64(value)]))),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const api = await ApiClient.create({ token, encryption: { type: 'dataKey',
        publicKey: libsodiumPublicKeyFromSecretKey(await deriveKey(secret, 'Happy EnCoder', ['content'])), machineKey: randomBytes(32),
    } }, { serverUrl });
    const workspaceId = randomUUID(), dotId = randomUUID(), tag = `testloop-dot:${workspaceId}:${dotId}`;
    const workspace = await api.getOrCreateSession({
        tag: `testloop-dots:${workspaceId}`,
        metadata: { path: temporary, host: 'fixture', summary: { text: 'Dot fixture workspace', updatedAt: Date.now() },
            testloopDots: { schemaVersion: 1, kind: 'workspace', workspaceId } },
        state: { controlledByUser: false, requests: {} },
    });
    const dot = await api.getOrCreateSession({
        tag,
        metadata: { path: temporary, host: 'fixture', flavor: 'codex', summary: { text: '长消息验收 Dot', updatedAt: Date.now() },
            testloopDots: { schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: workspace.id, dotId } },
        state: { controlledByUser: false, requests: {} },
    });
    assert(dot);
    const happyHome = process.env.HAPPY_HOME_DIR;
    await mkdir(happyHome, { recursive: true, mode: 0o700 });
    await writeFile(join(happyHome, 'access.key'), JSON.stringify({ token, serverUrl }), { mode: 0o600 });
    await writeFile(join(happyHome, 'sessions.json'), JSON.stringify({ sessions: {
        [dot.id]: { encryptionVariant: 'dataKey', encryptionKey: encodeBase64(dot.encryptionKey) },
    } }), { mode: 0o600 });
    const config = {
        version: 1, dotId, sessionId: dot.id, happyHome, serverUrl, directory: join(temporary, 'runtime'),
        codexHome: join(temporary, 'codex'), executable: process.env.HAPPY_E2E_CODEX ?? 'codex',
        args: retryCase ? [
            '-c', 'model_provider="fixture"',
            '-c', 'model_providers.fixture.name="Fixture"',
            '-c', `model_providers.fixture.base_url="${baseUrl}"`,
            '-c', 'model_providers.fixture.supports_websockets=true',
            '-c', 'model_providers.fixture.stream_max_retries=2',
        ] : [],
        // The tool fixture uses a model with native function calling enabled.
        model: coverage ? 'gpt-5.5' : 'gpt-6.2-sol',
        effort: 'high', provider: 'fixture', instruction: 'Isolated conversation test.',
        environment: retryCase ? ['CODEX_CA_CERTIFICATE'] : [],
        providerConfig: { 'model_providers.fixture.name': 'Fixture', 'model_providers.fixture.base_url': baseUrl,
            'model_providers.fixture.wire_api': 'responses', 'model_providers.fixture.requires_openai_auth': false },
    };
    await mkdir(config.directory, { mode: 0o700 });
    prepareHostedStorage(config.directory);
    await writeFile(join(config.directory, 'config.json'), JSON.stringify(config), { mode: 0o600 });
    const toolEvidence = join(evidence, 'tool.jsonl');
    if (coverage) await writeFile(join(config.directory, 'task-gateway.json'), JSON.stringify({
        version: 1, dotId, sessionId: dot.id,
        servers: { happy_fixture: { command: process.execPath, startup_timeout_sec: 30, tool_timeout_sec: 90,
            required: true, default_tools_approval_mode: 'approve',
            args: [fileURLToPath(new URL('./fixtures/hosted-dot-slow-tool.mjs', import.meta.url)), toolEvidence] } },
    }), { mode: 0o600 });
    const state = async () => readHostedStorage(join(config.directory, 'state.json'));
    let hostedError;
    if (process.env.HAPPY_E2E_HOSTED_ENTRY) {
        const log = await open(join(evidence, 'producer.log'), 'w', 0o600);
        const producer = spawn(process.execPath, [process.env.HAPPY_E2E_HOSTED_ENTRY, join(config.directory, 'config.json')], {
            env: { ...baseEnv, HAPPY_HOME_DIR: happyHome, HAPPY_HOSTED_RETRY_TRACE: '1',
                ...(retryCase && { CODEX_CA_CERTIFICATE: fixtureCA }) },
            stdio: ['ignore', log.fd, log.fd],
        });
        children.push(producer);
        producer.on('exit', (code, signal) => { hostedError = Error(`Producer exited: ${code ?? signal}`); });
        await log.close();
    } else {
        if (retryCase) {
            process.env.HAPPY_HOSTED_RETRY_TRACE = '1';
            process.env.CODEX_CA_CERTIFICATE = fixtureCA;
        }
        running = runHostedDot(config, controller.signal).catch(error => { hostedError = error; });
    }
    await waitFor(async () => {
        if (hostedError) throw hostedError;
        return (await state().catch(() => null))?.status === 'ready';
    }, 'Hosted Dot runtime');

    const messagesPath = `/v3/sessions/${dot.id}/messages`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    async function postFixture(localId, message) {
        const response = await fetch(serverUrl + messagesPath, { method: 'POST', headers, body: JSON.stringify({
            messages: [{ localId, content: encodeBase64(encrypt(dot.encryptionKey, 'dataKey', message)) }],
        }) });
        assert.equal(response.status, 200);
    }
    const getMessages = async (query = '') => {
        const response = await fetch(`${serverUrl}${messagesPath}${query}`, { headers });
        assert.equal(response.status, 200);
        return response.json();
    };
    await postFixture('legacy:input-rejected:347', {
        role: 'session', content: { type: 'session', data: { id: 'input-rejected:347', time: Date.now(), role: 'agent',
            ev: { t: 'service', text: '这条消息超过12000字符，请拆分后发送。' } } },
    });

    chromiumBrowser = await chromium.launch({
        headless: true,
        ...(process.env.HAPPY_E2E_BROWSER ? { executablePath: process.env.HAPPY_E2E_BROWSER } : {}),
    });
    const context = await chromiumBrowser.newContext({ locale: 'zh-CN', viewport: { width: 870, height: 920 } });
    await context.addInitScript(({ secret, token }) => {
        localStorage.setItem('auth_credentials', JSON.stringify({ secret, token }));
        const prefix = 'mmkv.default' + String.fromCharCode(92, 92);
        localStorage.setItem(prefix + 'settings', JSON.stringify({ settings: { preferredLanguage: 'zh-Hans', agentInputEnterToSend: true }, version: null }));
    }, { secret: encodeBase64(secret), token });
    // The test has only temporary credentials. Block external browser requests.
    await context.route('**/*', route => new URL(route.request().url()).origin === serverUrl ? route.continue() : route.abort());
    const page = await context.newPage();
    page.on('pageerror', error => browserErrors.push(error.message));
    page.on('console', entry => {
        const isExpectedProxyError = entry.location().url === serverUrl + messagesPath
            && /^Failed to load resource:.*status of 413\b/.test(entry.text());
        if (entry.type() === 'error' && !isExpectedProxyError) browserErrors.push(entry.text().slice(0, 300));
    });
    page.on('response', response => {
        if (response.status() >= 400 && new URL(response.url()).origin === serverUrl) {
            badResponses.push({ status: response.status(), path: new URL(response.url()).pathname });
        }
    });
    await page.goto(`${serverUrl}/session/${dot.id}`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('testloop-dot-header').waitFor();
    const composer = page.locator('textarea:visible');
    const legacy = page.getByText(/12,000 个 UTF-16 码元/);
    await legacy.waitFor();
    async function visibleNotice(locator, label, timeout = 15_000) {
        await locator.waitFor({ timeout });
        await waitFor(() => locator.evaluate(element => {
            const bounds = element.getBoundingClientRect();
            if (bounds.top < 0 || bounds.bottom > innerHeight) return false;
            for (let parent = element.parentElement; parent; parent = parent.parentElement) {
                if (getComputedStyle(parent).overflowY === 'visible') continue;
                const clip = parent.getBoundingClientRect();
                if (bounds.top < clip.top || bounds.bottom > clip.bottom) return false;
            }
            return true;
        }), label, timeout);
        assert.equal(await locator.count(), 1);
    }
    async function send(text, steer = false) {
        await composer.fill(text);
        assert.equal(await composer.inputValue(), text, 'Composer value is complete');
        if (steer) await page.getByRole('button', { name: '立即发送' }).click();
        else await composer.press('Enter');
    }
    async function verifyModel(tag, text, steer = false) {
        await send(text, steer);
        await waitFor(() => modelCalls.some(call => call.tag === tag), `${tag} reaches Responses API`);
        assert.deepEqual(modelCalls.find(call => call.tag === tag), { tag, ...digest(text) });
        await page.getByText(`fixture received ${tag}`, { exact: true }).waitFor({ timeout: 45_000 });
        console.log(`PASS ${tag} ${JSON.stringify(digest(text))}`);
    }

    if (retryCase) {
        const first = textCase('retry-first', '');
        const second = textCase('retry-second', '');
        const third = textCase('retry-third', '');
        const inputs = async () => (await state()).inputs;
        const observe = async (text, status, event, timeout) => {
            let input;
            await waitFor(async () => {
                if (hostedError) throw hostedError;
                input = (await inputs()).find(row => row.text === text);
                return input && (status === undefined || input.status === status);
            }, event, timeout);
            mark(event, { seq: input.seq, turnId: input.turnId, status: input.status, reason: input.error });
            return input;
        };
        await send(first);
        await observe(first, 'accepted', 'first-started');
        await page.getByText('fixture partial output', { exact: true }).waitFor();
        mark('first-partial-visible');
        await send(second);
        await observe(second, 'queued', 'second-durable');
        await send(third);
        await observe(third, 'queued', 'third-durable');
        if (retryCase !== 'baseline') {
            await page.getByTestId('hosted-input-status').getByText('正在等待前一轮', { exact: true }).first().waitFor();
            mark('waiting-visible');
            assert.equal(await page.getByText(/模型限流|正在重新连接|模型连接重试中/).count(), 0);
        }
        releaseHeldResponse();
        await waitFor(() => timeline.some(row => row.event === '429'), '429 from the model');
        if (retryCase !== 'baseline') {
            const assertRedRetryAlerts = async () => {
                const banner = page.getByTestId('hosted-retry-banner');
                await banner.waitFor();
                await banner.getByText(/模型限流（429）· 正在重新连接/).waitFor();
                const queuedStatus = page.getByTestId('hosted-input-status').filter({ hasText: /正在等待前一轮 · 模型限流（429）· 正在重新连接/ }).first();
                await queuedStatus.waitFor();
                const parseRgb = value => {
                    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(value);
                    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
                };
                const colors = await page.evaluate(() => {
                    const b = document.querySelector('[data-testid="hosted-retry-banner"]');
                    const bText = b ? Array.from(b.querySelectorAll('*')).find(el => el.children.length === 0 && (el.textContent || '').includes('模型限流')) : null;
                    const statuses = Array.from(document.querySelectorAll('[data-testid="hosted-input-status"]'));
                    const s = statuses.find(el => (el.textContent || '').includes('模型限流'));
                    return {
                        bannerBg: b ? getComputedStyle(b).backgroundColor : null,
                        bannerBorder: b ? getComputedStyle(b).borderTopColor : null,
                        bannerText: bText ? getComputedStyle(bText).color : null,
                        statusColor: s ? getComputedStyle(s).color : null,
                        statusBg: s?.parentElement ? getComputedStyle(s.parentElement).backgroundColor : null,
                    };
                });
                const isRed = rgb => {
                    const parsed = parseRgb(rgb ?? '');
                    return Boolean(parsed && parsed[0] >= 200 && parsed[1] < 120 && parsed[2] < 120);
                };
                assert(isRed(colors.bannerBorder), `Expected red banner border, got ${colors.bannerBorder}`);
                assert(isRed(colors.bannerText), `Expected red banner text, got ${colors.bannerText}`);
                assert(isRed(colors.statusColor), `Expected red status text, got ${colors.statusColor}`);
            };
            await assertRedRetryAlerts();
            mark('retry-visible');
            await page.reload({ waitUntil: 'domcontentloaded' });
            await assertRedRetryAlerts();
            mark('retry-visible-after-reload');
            await page.screenshot({ path: join(evidence, 'waiting.png') });
        }
        if (coverage) {
            await waitFor(() => timeline.some(row => row.event === 'model-stream-restored'), 'restored response stream');
            await page.getByText('正在等待前一轮', { exact: true }).first().waitFor();
            mark('recovered-waiting-visible');
            await page.getByText('fixture received retry-first', { exact: true }).waitFor({ timeout: 45_000 });
            await observe(first, 'completed', 'first-ended');
        } else {
            const completed = await observe(first, 'completed', 'first-ended', (retryAfterSeconds + 45) * 1000);
            assert.equal(completed.error, undefined);
            if (retryCase !== 'baseline') {
                await page.getByText('fixture received retry-first', { exact: true }).waitFor({ timeout: 15_000 });
                await page.getByText('fixture partial output', { exact: true }).waitFor();
                assert.equal(await page.getByText(/等待预算/).count(), 0);
            }
        }
        for (const [text, tag] of [[second, 'retry-second'], [third, 'retry-third']]) {
            if (tag === 'retry-second' && retryCase !== 'baseline') {
                await page.getByText('已开始处理', { exact: true }).waitFor({ timeout: (retryAfterSeconds + 15) * 1000 });
                mark('second-started-visible');
            }
            await page.getByText(`fixture received ${tag}`, { exact: true }).waitFor();
            mark('reply-visible', { tag });
            await observe(text, 'completed', `${tag}-ended`);
            assert.equal(modelCalls.filter(call => call.tag === tag).length, 1);
        }
        if (retryCase !== 'baseline') {
            await page.getByTestId('hosted-retry-banner').waitFor({ state: 'detached' });
            await page.getByTestId('hosted-input-status').first().waitFor({ state: 'detached' });
        }
        const deadline = timeline.find(row => row.event === '429').at + retryAfterSeconds * 1000;
        assert(timeline.find(row => row.tag === 'retry-second').at >= deadline, 'Follow-up honored Retry-After');
        assert.equal(modelCalls.filter(call => call.tag === 'retry-first').length, 3);
        assert(timeline.some(row => row.event === 'ws-handshake-failure'));
        assert(timeline.some(row => row.event === 'tls-handshake-failure'));
        assert.deepEqual(modelErrors, []);
        assert.deepEqual(badResponses, []);
        assert.deepEqual(browserErrors, []);
        if (coverage) {
            const toolText = textCase('slow-tool', '');
            const afterTool = textCase('after-tool', '');
            await send(toolText);
            await waitFor(async () => Boolean(await readFile(toolEvidence, 'utf8').catch(() => '')), 'tool started');
            await send(afterTool);
            await observe(afterTool, 'queued', 'after-tool-durable');
            await page.getByText('正在等待前一轮', { exact: true }).first().waitFor();
            mark('tool-waiting-visible');
            assert.equal(await page.getByText(/模型连接重试中/).count(), 0);
            await page.getByText('fixture received slow-tool', { exact: true }).waitFor({ timeout: 45_000 });
            await observe(toolText, 'completed', 'slow-tool-ended');
            await page.getByText('fixture received after-tool', { exact: true }).waitFor();
            await observe(afterTool, 'completed', 'after-tool-ended');
            assert.equal(modelCalls.filter(call => call.tag === 'after-tool').length, 1);
            const toolTimes = (await readFile(toolEvidence, 'utf8')).trim().split('\n').map(JSON.parse);
            assert.deepEqual(toolTimes.map(row => row.event), ['tool-started', 'tool-ended']);
            assert(toolTimes[1].at - toolTimes[0].at >= 30_000);
            assert.deepEqual(modelErrors, []);
            assert.deepEqual(badResponses, []);
            assert.deepEqual(browserErrors, []);
        }
        console.log(`PASS ${retryCase} (browser, Relay, native Codex). Evidence: ${evidence}`);
    } else {
    const exactOverLegacy = textCase('over-old', '');
    await verifyModel('over-old', textCase('over-old', 'a'.repeat(12001 - exactOverLegacy.length)));
    await verifyModel('han', textCase('han', `${syntheticLine}\n`.repeat(2500)));
    await verifyModel('ascii', textCase('ascii', '  This is ASCII with "quotes", \\ and tabs\t.\n'.repeat(1160)));
    await verifyModel('emoji', textCase('emoji', '日记🏳️‍🌈🙂👩🏽‍💻\n'.repeat(4000)));

    const holdText = textCase('hold-for-steer', 'Hold the fixture response until the steer is accepted.');
    await send(holdText);
    await waitFor(() => releaseHeldResponse, 'first model request on active turn');
    const steerText = textCase('steer', `${syntheticLine}🏳️‍🌈\n`.repeat(1800));
    await send(steerText, true);
    await waitFor(async () => (await state()).inputs.some(row => row.delivery === 'steer' && row.status === 'accepted'
        && digest(row.text).sha256 === digest(steerText).sha256), 'Hosted Dot accepted long steer');
    releaseHeldResponse();
    await waitFor(() => modelCalls.some(call => call.tag === 'steer'), 'steered text reaches Responses API');
    assert.deepEqual(modelCalls.find(call => call.tag === 'steer'), { tag: 'steer', ...digest(steerText) });
    await page.getByText('fixture received steer', { exact: true }).waitFor({ timeout: 45_000 });
    console.log(`PASS steer ${JSON.stringify(digest(steerText))}`);

    const nativeMax = textCase('native-max', 'a'.repeat(1048576 - textCase('native-max', '').length));
    await verifyModel('native-max', nativeMax);
    const tooLongTemplate = textCase('native-limit', '');
    const tooLong = textCase('native-limit', '🙂'.repeat(1048577 - tooLongTemplate.length));
    await send(tooLong);
    const native = page.getByText(/1,048,576 个 Unicode 码点/);
    await visibleNotice(native, 'native limit notice in the foreground', 45_000);
    assert(!modelCalls.some(call => call.tag === 'native-limit'));
    await page.screenshot({ path: join(evidence, 'native-limit.png') });
    const browserSocket = page.waitForEvent('websocket');
    await context.setOffline(true);
    await context.setOffline(false);
    await browserSocket;
    await visibleNotice(native, 'native limit notice after reconnect');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await visibleNotice(native, 'native limit notice after reload', 45_000);
    console.log('PASS native limit receipt, socket reconnect, refresh and deduplication');

    const contextText = textCase('context-limit', syntheticLine.repeat(400));
    await send(contextText);
    const contextFailure = page.getByText(/超出了模型的上下文容量/);
    await visibleNotice(contextFailure, 'model context notice in the foreground', 45_000);
    assert.deepEqual(modelCalls.find(call => call.tag === 'context-limit'), { tag: 'context-limit', ...digest(contextText) });
    await page.screenshot({ path: join(evidence, 'context-limit.png') });
    assert.equal(await contextFailure.count(), 1);

    const proxyText = textCase('proxy-limit', 'a'.repeat(60000));
    await page.route(serverUrl + messagesPath, route => {
        if (route.request().method() === 'POST' && route.request().postDataBuffer().length > 32 * 1024) {
            return route.fulfill({ status: 413, body: 'Fixture reverse proxy refused the request' });
        }
        return route.continue();
    });
    await send(proxyText);
    const proxyFailure = page.getByText(/Relay 拒收了这条消息/);
    await visibleNotice(proxyFailure, 'proxy rejection in the foreground');
    assert.equal(await composer.inputValue(), proxyText);
    await waitFor(async () => (await getMessages('?before_seq=2147483647')).messages.some(row => row.localId?.startsWith('relay-rejected:')), 'durable Relay rejection');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await visibleNotice(proxyFailure, 'proxy rejection after reload');
    assert.equal(await composer.inputValue(), proxyText);
    assert.equal(await contextFailure.count(), 1);
    assert(!modelCalls.some(call => call.tag === 'proxy-limit'));
    console.log('PASS proxy 413, original draft retained and one compact alert survives reload');

    const latest = (await getMessages('?before_seq=2147483647')).messages;
    const storedErrors = latest.flatMap(row => {
        const envelope = decrypt(dot.encryptionKey, 'dataKey', decodeBase64(row.content.c))?.content;
        return envelope?.ev?.kind === 'input-error' ? [{ id: envelope.id, ...envelope.ev }] : [];
    });
    assert.deepEqual(storedErrors.map(error => error.id.split(':')[0]), ['input-rejected', 'input-rejected']);
    assert(storedErrors.every(event => event.text.length < 160));
    assert.deepEqual(badResponses, [{ status: 413, path: messagesPath }]);
    assert.deepEqual(modelErrors, []);
    assert.deepEqual(browserErrors, []);
    if (hostedError) throw hostedError;

    await chromiumBrowser.close();
    const budgetPath = `/v3/sessions/${workspace.id}/messages`;
    const fullPageRows = ['fixture-page-one', 'fixture-page-two'].map(localId => ({
        localId, content: encodeBase64(encrypt(workspace.encryptionKey, 'dataKey', 'a'.repeat(3 * 1024 * 1024))),
    }));
    const putPage = await fetch(serverUrl + budgetPath, { method: 'POST', headers, body: JSON.stringify({ messages: fullPageRows }) });
    assert.equal(putPage.status, 200);
    for (const cursor of ['after_seq=0', 'before_seq=3']) {
        const index = cursor.startsWith('before') ? 1 : 0;
        const result = await fetch(`${serverUrl}${budgetPath}?${cursor}`, { headers });
        assert.equal(result.status, 200);
        const { messages, hasMore } = await result.json();
        assert.equal(hasMore, true);
        assert.equal(messages.length, 1);
        assert.equal(messages[0].localId, fullPageRows[index].localId);
        assert.equal(messages[0].content.c.length, fullPageRows[index].content.length);
    }
    console.log('PASS Relay byte-budget pagination in both directions');
    await writeFile(join(evidence, 'model-digests.json'), JSON.stringify(modelCalls, null, 2));
    console.log(`PASS isolated Relay, real Codex app-server, loopback model fixture and browser. Evidence: ${evidence}`);
    }
} catch (error) {
    console.error(JSON.stringify({ modelCalls, modelErrors, browserErrors, badResponses }, null, 2));
    throw error;
} finally {
    if (retryCase) await writeFile(join(evidence, 'timeline.json'), JSON.stringify(timeline, null, 2));
    releaseHeldResponse?.();
    controller.abort();
    await chromiumBrowser?.close();
    await running;
    model.closeAllConnections();
    model.close();
    for (const socket of modelSockets) socket.destroy();
    modelEdge.close();
    for (const child of children.reverse()) {
        if (child.exitCode === null && child.signalCode === null) {
            const stopped = once(child, 'exit');
            child.kill('SIGTERM');
            await stopped;
        }
    }
    await rm(temporary, { recursive: true, force: true });
}
