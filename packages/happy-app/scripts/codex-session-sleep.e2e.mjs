// Run from the repo root with a local Expo web export, generated Prisma client,
// built Happy CLI, Playwright Chromium and a native Codex executable. An
// optional second argument selects the checkout containing the built CLI/Relay.
// HAPPY_SLEEP_CODEX_BINARY=/absolute/native/codex node packages/happy-app/scripts/codex-session-sleep.e2e.mjs <web-export> [checkout]
// For ordinary Claude/CodeBuddy, set HAPPY_SLEEP_TEST_AGENT and HAPPY_SLEEP_NATIVE_BINARY.
// HAPPY_SLEEP_BASELINE_CLI can point to a pre-change CLI to reproduce the old behavior.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, cp, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import nacl from 'tweetnacl';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
assert(process.argv[2], 'Pass the path to a local Expo web export');
const webExport = resolve(process.argv[2]);
const checkout = process.argv[3] ? resolve(process.argv[3]) : repo;
const baseline = process.env.HAPPY_SLEEP_BASELINE_CLI;
const cli = baseline ?? join(checkout, 'packages/happy-cli/dist/index.mjs');
const agent = process.env.HAPPY_SLEEP_TEST_AGENT ?? 'codex';
assert.ok(['claude', 'codebuddy', 'codex'].includes(agent));
const codexBinary = process.env.HAPPY_SLEEP_CODEX_BINARY;
const nativeBinary = agent === 'codex' ? codexBinary : process.env.HAPPY_SLEEP_NATIVE_BINARY;
assert.ok(nativeBinary && isAbsolute(nativeBinary), 'Set the absolute path to the native executable');
await Promise.all([access(join(webExport, 'index.html')), access(cli), access(nativeBinary)]);

const artifacts = join(repo, '.e2e-artifacts', `${agent}-sleep-${Date.now()}`);
const temporary = await mkdtemp(join(tmpdir(), `happy-${agent}-sleep-`));
const happyHome = join(temporary, 'happy');
const codexHome = join(temporary, 'codex');
const project = join(temporary, 'project');
const bin = join(temporary, 'bin');
const scratch = join(temporary, 'scratch');
const nativeTrace = join(artifacts, 'codex-protocol.jsonl');
const handoffGate = join(temporary, 'hold-handoff');
const baseEnv = { PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), HOME: temporary,
    LANG: 'C.UTF-8', TMPDIR: scratch, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' };
const children = [];
const browserErrors = [];
const attentionConflicts = [];
let conflictConsoleCount = 0;
const runnerPids = new Set();
let daemon, browser, page, controlPort;
const first = 'Before sleep fixture prompt';
const resumed = 'After sleep fixture prompt';
const late = 'Late message after archive';
const modelCalls = [];
const modelErrors = [];
const duringHandoff = 'Handoff fixture prompt';
const concurrent = 'Concurrent fixture prompt';
const nativeContext = [];
const nonCodexResult = async (req, res, body) => {
    const history = (body.messages ?? []).filter(item => item.role === 'user')
        .flatMap(item => Array.isArray(item.content) ? item.content.map(part => part.text ?? '') : [item.content]);
    const prompt = history.at(-1) ?? '';
    const input = [first, resumed, duringHandoff, concurrent].filter(text => prompt.includes(text));
    if (input.length && (agent !== 'codebuddy' || body.tools?.length)) {
        modelCalls.push(...input);
        nativeContext.push({ input, prior: history.slice(0, -1).some(text => text.includes(first)) });
    }
    const text = input.map(message => `Fixture received ${message}`).join('\n') || 'Fixture auxiliary response';
    const id = randomUUID();
    if (req.url.startsWith('/v1/messages')) {
        const message = { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model,
            content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 32, output_tokens: 8 } };
        if (!body.stream) {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message));
            return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        send('message_start', { message: { ...message, content: [], stop_reason: null } });
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
        send('content_block_stop', { index: 0 });
        send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } });
        send('message_stop');
        res.end();
        return;
    }
    assert.equal(req.url, '/chat/completions');
    const completion = { id: `chatcmpl-${id}`, created: Math.floor(Date.now() / 1000), model: body.model };
    if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...completion, object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 } }));
        return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (choices, usage) => res.write(`data: ${JSON.stringify({ ...completion, object: 'chat.completion.chunk', choices, usage })}\n\n`);
    send([{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]);
    send([{ index: 0, delta: {}, finish_reason: 'stop' }], { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 });
    res.end('data: [DONE]\n\n');
};
const model = createServer(async (req, res) => {
    try {
        assert.equal(req.method, 'POST');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        if (agent !== 'codex') return await nonCodexResult(req, res, body);
        assert.equal(req.url, '/v1/responses');
        assert.equal(req.headers.authorization, undefined, 'Fixture model received an authorization header');
        const prompt = body.input.filter(item => item.role === 'user')
            .flatMap(item => item.content.filter(part => part.type === 'input_text'))
            .map(part => part.text.split('\n')[0]).findLast(text => [first, resumed, late, '/sleep'].includes(text));
        assert.ok(prompt, 'Real Codex sent a test prompt to the loopback provider');
        modelCalls.push(prompt);
        const response = { id: `response_${modelCalls.length}`, object: 'response', status: 'completed', output: [],
            usage: { input_tokens: 100, output_tokens: 8, total_tokens: 108 } };
        const item = { id: `message_${modelCalls.length}`, type: 'message', role: 'assistant', status: 'in_progress', content: [] };
        const text = `Fixture received ${prompt}`;
        const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        send('response.created', { response: { ...response, status: 'in_progress' } });
        send('response.output_item.added', { output_index: 0, item });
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
});

async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
}

async function waitFor(check, label, timeout = 30_000) {
    const deadline = Date.now() + timeout;
    do {
        const result = await check();
        if (result) return result;
        await delay(100);
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for ${label}`);
}

async function start(args, env, name, cwd) {
    const log = await open(join(artifacts, `${name}.log`), 'w');
    try {
        const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', log.fd, log.fd] });
        children.push(child);
        await once(child, 'spawn');
        return child;
    } finally {
        await log.close();
    }
}

async function readJson(file) {
    return readFile(file, 'utf8').then(JSON.parse);
}

async function trace() {
    const lines = await readFile(nativeTrace, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
    });
    return lines.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function isAlive(pid) {
    try { process.kill(pid, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function groupMembers(group) {
    const rows = await Promise.all((await readdir('/proc')).filter(name => /^\d+$/.test(name)).map(async name => {
        const file = await readFile(`/proc/${name}/stat`, 'utf8').catch(error => {
            if (['ENOENT', 'ESRCH'].includes(error.code)) return '';
            throw error;
        });
        const parts = file.slice(file.lastIndexOf(')') + 2).split(' ');
        if (Number(parts[2]) !== group || ['Z', 'X'].includes(parts[0])) return null;
        const rollup = await readFile(`/proc/${name}/smaps_rollup`, 'utf8').catch(() => '');
        return { pid: Number(name), startTicks: parts[19], pssKiB: Number(/^Pss:\s+(\d+) kB/m.exec(rollup)?.[1]) || null };
    }));
    return rows.filter(Boolean);
}

function happyMcpPid(codexPid) {
    const result = spawnSync('ps', ['-o', 'pid=,args=', '--ppid', String(codexPid)], { env: baseEnv, encoding: 'utf8' });
    if (result.error) throw result.error;
    return Number(/^\s*(\d+) .+happy-mcp\.mjs/m.exec(result.stdout)?.[1]) || undefined;
}

async function request(url, options) {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000), ...options });
    assert.ok(response.ok, `${response.status} ${new URL(url).pathname}`);
    return response.json();
}

async function control(route, body = {}) {
    return request(`http://127.0.0.1:${controlPort}${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
}

try {
    await Promise.all([artifacts, happyHome, codexHome, bin, project, scratch].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
    console.log(`Fixture evidence: ${artifacts}`);
    const modelUrl = await listen(model);
    const portProbe = createServer();
    const serverUrl = await listen(portProbe);
    await new Promise(resolve => portProbe.close(resolve));
    const relayEnv = {
        ...baseEnv, NODE_ENV: 'development', DB_PROVIDER: 'pglite', DATA_DIR: temporary,
        PGLITE_DIR: join(temporary, 'db'), HANDY_MASTER_SECRET: randomBytes(32).toString('hex'),
        HOST: '127.0.0.1', PORT: new URL(serverUrl).port, PUBLIC_URL: serverUrl, HAPPY_STATIC_DIR: webExport,
        HAPPY_INJECT_HTML_CONFIG: JSON.stringify({ serverUrl, disableAnalytics: true }),
        HAPPY_ALLOWED_ACCOUNT_IDS: '*', METRICS_ENABLED: 'false',
    };
    const relayCwd = join(checkout, 'packages/happy-server');
    const migration = await start(['--import', 'tsx', 'sources/standalone.ts', 'migrate'], relayEnv, 'migrate', relayCwd);
    assert.equal((await once(migration, 'exit'))[0], 0, 'Temporary Relay database migration');
    const relay = await start(['--import', 'tsx', 'sources/standalone.ts', 'serve'], relayEnv, 'relay', relayCwd);
    await waitFor(async () => {
        assert.equal(relay.exitCode, null, 'Temporary Relay exited');
        return (await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null))?.ok;
    }, 'isolated Relay');

    const secret = randomBytes(32);
    const keys = nacl.sign.keyPair.fromSeed(secret);
    const challenge = randomBytes(32);
    const b64 = bytes => Buffer.from(bytes).toString('base64');
    const { token } = await request(`${serverUrl}/v1/auth`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
            publicKey: b64(keys.publicKey), challenge: b64(challenge), signature: b64(nacl.sign.detached(challenge, keys.secretKey)),
        }),
    });
    const headers = { authorization: `Bearer ${token}` };
    const machineId = randomUUID();
    const credentials = { token, secret: b64(secret) };
    await writeFile(join(happyHome, 'access.key'), JSON.stringify(credentials), { mode: 0o600 });
    await writeFile(join(happyHome, 'settings.json'), JSON.stringify({
        schemaVersion: 2, machineId, onboardingCompleted: true, machineIdConfirmedByServer: true,
    }));
    await writeFile(join(codexHome, 'config.toml'), `model_provider = "fixture"
model = "gpt-6.2-sol"
web_search = "disabled"
[model_providers.fixture]
name = "Loopback fixture"
base_url = "${modelUrl}/v1"
wire_api = "responses"
requires_openai_auth = false
`, { mode: 0o600 });
    if (agent === 'codex') await writeFile(join(bin, 'codex'), `#!/bin/sh
if [ "$1" = app-server ]; then
    exec "$HAPPY_SLEEP_NODE" "$HAPPY_SLEEP_APP_SERVER" "$@"
fi
exec "$HAPPY_SLEEP_CODEX_BINARY" "$@"
`, { mode: 0o700 });
    else await writeFile(join(bin, agent), '#!/bin/sh\nexec "$HAPPY_SLEEP_NATIVE_BINARY" "$@"\n', { mode: 0o700 });
    const sandboxHome = join(temporary, 'home.cjs');
    await writeFile(sandboxHome, `
const os = require('node:os');
const userInfo = os.userInfo;
os.userInfo = (...args) => ({ ...userInfo(...args), homedir: process.env.HOME });
const mod = require('node:module');
const resolve = mod._resolveFilename;
mod._resolveFilename = function(id, ...args) {
    if (process.env.FIXTURE_CLAUDE_BIN && id === '@anthropic-ai/claude-agent-sdk-linux-x64/claude') return process.env.FIXTURE_CLAUDE_BIN;
    return resolve.call(this, id, ...args);
};
mod.syncBuiltinESMExports();
const fs = require('node:fs');
const gate = process.env.HAPPY_SLEEP_HANDOFF_GATE;
const fetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
    const response = await fetch(url, options);
    if (gate && String(url).endsWith('/session-hibernate') && fs.existsSync(gate)
        && (await response.clone().json()).status === 'accepted') {
        fs.writeFileSync(gate + '.accepted', String(process.pid));
        while (fs.existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 50));
    }
    return response;
};
`, { mode: 0o600 });
    const cliEnv = { ...baseEnv, HAPPY_HOME_DIR: happyHome, CODEX_HOME: codexHome, HAPPY_DISABLE_CAFFEINATE: '1',
        HAPPY_SERVER_URL: serverUrl, HAPPY_WEBAPP_URL: serverUrl, HAPPY_SLEEP_NATIVE_TRACE: nativeTrace,
        HAPPY_SLEEP_CODEX_BINARY: codexBinary, HAPPY_SLEEP_NODE: process.execPath,
        HAPPY_SLEEP_APP_SERVER: fileURLToPath(new URL('./fixtures/trace-codex-app-server.mjs', import.meta.url)),
        ...(agent !== 'codex' && {
            NODE_OPTIONS: `--require=${sandboxHome}`, HAPPY_SLEEP_NATIVE_BINARY: nativeBinary,
            HAPPY_SLEEP_HANDOFF_GATE: handoffGate,
            ...(agent === 'claude' && { FIXTURE_CLAUDE_BIN: nativeBinary }),
            HAPPY_TASK_IDLE_SLEEP_MS: '4000',
            CLAUDE_CONFIG_DIR: join(temporary, 'claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            ANTHROPIC_BASE_URL: modelUrl, ANTHROPIC_AUTH_TOKEN: 'fixture',
            CODEBUDDY_CONFIG_DIR: join(temporary, '.codebuddy'), CODEBUDDY_BASE_URL: modelUrl,
            CODEBUDDY_API_KEY: 'fixture', CODEBUDDY_MODEL: 'deepseek-v4-pro',
        }),
    };
    const bootDaemon = async label => {
        daemon = await start([cli, 'daemon', 'start-sync'], cliEnv, label, project);
        await waitFor(async () => {
            assert.equal(daemon.exitCode, null, 'Fixture daemon exited');
            const state = await readJson(join(happyHome, 'daemon.state.json')).catch(error => {
                if (error.code === 'ENOENT') return null;
                throw error;
            });
            if (state?.pid !== daemon.pid) return false;
            controlPort = state.httpPort;
            const status = await control('/status');
            assert.equal(status.machineId, machineId);
            return status.connected;
        }, 'ordinary daemon and machine socket');
    };
    await bootDaemon('daemon');

    // Create one ordinary background session through the real daemon's control
    // API. All three messages are sent from the existing chat in Chromium.
    const spawned = await control('/spawn-session', { directory: project, agent, permissionMode: 'default' });
    assert.equal(spawned.success, true);
    const sessionId = spawned.sessionId;
    const tracked = async () => (await control('/list')).children.find(child => child.happySessionId === sessionId);
    const originalRunner = await waitFor(tracked, 'the daemon to track the original runner');
    runnerPids.add(originalRunner.pid);
    assert.equal(originalRunner.startedBy, 'daemon');

    function decrypt(content) {
        const encrypted = Buffer.from(content, 'base64');
        const offset = nacl.secretbox.nonceLength;
        const plain = nacl.secretbox.open(encrypted.subarray(offset), encrypted.subarray(0, offset), secret);
        assert.ok(plain, 'Read encrypted Relay data using the fixture account');
        return JSON.parse(Buffer.from(plain).toString());
    }
    const sessions = async () => (await request(`${serverUrl}/v1/sessions`, { headers })).sessions;
    const session = async () => (await sessions()).find(row => row.id === sessionId);
    const messagesUrl = `${serverUrl}/v3/sessions/${sessionId}/messages`;
    const history = async () => (await request(`${messagesUrl}?after_seq=0&limit=100`, { headers }))
        .messages.map(message => decrypt(message.content.c));
    const archiveVersion = async () => (await request(`${messagesUrl}?after_seq=0&limit=1&include_sleep_state=true`, { headers }))
        .sleepState.archiveVersion;
    const turnStatus = async () => (await history()).filter(item => item.role === 'session' && item.content.ev.t === 'turn-end')
        .map(item => item.content.ev.status);

    browser = process.env.HAPPY_SLEEP_CDP
        ? await chromium.connectOverCDP(process.env.HAPPY_SLEEP_CDP)
        : await chromium.launch({ headless: true, env: baseEnv, executablePath: process.env.HAPPY_SLEEP_CHROME });
    const context = await browser.newContext({ locale: 'en-US', viewport: agent === 'codex'
        ? { width: 1100, height: 900 } : { width: 390, height: 844 }, serviceWorkers: 'block' });
    await context.addInitScript(({ token, secret }) => {
        localStorage.setItem('auth_credentials', JSON.stringify({ token, secret }));
        const prefix = 'mmkv.default' + String.fromCharCode(92, 92);
        localStorage.setItem(prefix + 'settings', JSON.stringify({ settings: { preferredLanguage: 'en', agentInputEnterToSend: true }, version: null }));
    }, credentials);
    await context.route('**/*', route => new URL(route.request().url()).origin === serverUrl ? route.continue() : route.abort());
    await context.routeWebSocket(url => url.host !== new URL(serverUrl).host, socket => socket.close());
    page = await context.newPage();
    page.on('pageerror', error => browserErrors.push(`Page: ${error.message}`));
    page.on('console', message => {
        if (message.type() !== 'error') return;
        if (message.location().url === `${serverUrl}/v1/kv`
            && /^Failed to load resource:.*\b409\b/.test(message.text())) {
            conflictConsoleCount++;
        } else {
            browserErrors.push(`Console: ${message.text()}`);
        }
    });
    page.on('response', response => {
        // The runner's completion notification and the open chat can write
        // the same attention record concurrently. The app merges this versioned reply.
        if (response.url() === `${serverUrl}/v1/kv` && response.request().method() === 'POST' && response.status() === 409) {
            attentionConflicts.push(response.json().then(body => body.success === false && body.errors.length > 0
                && body.errors.every(error => error.key === `session-attention-v1:${sessionId}` && error.error === 'version-mismatch')
            ).catch(() => false));
            return;
        }
        if (response.status() >= 400) browserErrors.push(`HTTP ${response.status()} ${new URL(response.url()).pathname}`);
    });
    page.on('requestfailed', request => {
        if (new URL(request.url()).origin === serverUrl && request.failure()?.errorText !== 'net::ERR_ABORTED') {
            browserErrors.push(`Request: ${new URL(request.url()).pathname} ${request.failure()?.errorText}`);
        }
    });

    const sessionUrl = `${serverUrl}/session/${sessionId}`;
    await page.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
    const composer = page.locator('textarea:visible');
    const send = async text => {
        const previous = await page.getByText(text, { exact: true }).count();
        await composer.fill(text);
        if (text === '/sleep') {
            // Move the caret outside the command so Enter sends the exact text
            // instead of selecting a slash-command completion.
            await composer.press('Home');
            await waitFor(async () => (await page.getByText('/sleep', { exact: true }).count()) === previous, 'slash suggestion to close');
        }
        assert.equal(await composer.inputValue(), text);
        await composer.press('Enter');
    };
    const reply = text => page.getByText(`Fixture received ${text}`, { exact: true });
    const chatInDefaultList = page.getByTestId('sessions-list').getByText('New chat', { exact: true });
    const publish = (localId, text) => {
        const nonce = randomBytes(nacl.secretbox.nonceLength);
        const msg = Buffer.from(JSON.stringify({ role: 'user', content: { type: 'text', text } }));
        const content = b64(Buffer.concat([nonce, nacl.secretbox(msg, nonce, secret)]));
        return request(messagesUrl, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ messages: [{ localId, content }] }) });
    };
    const checkOrdinary = async () => {
        const nativeKey = agent === 'claude' ? 'claudeSessionId' : 'codebuddySessionId';
        const readMetadata = async () => decrypt((await session()).metadata);
        const metadata = await waitFor(async () => {
            const data = await readMetadata();
            return data[nativeKey] && data;
        }, 'persistent native identity');
        const oldMembers = await waitFor(async () => {
            const members = await groupMembers(originalRunner.pid);
            return members.length >= 2 && members;
        }, 'old runner and native backend');
        const archiveBefore = await archiveVersion();
        if (baseline) {
            await delay(10_000);
            assert.equal((await tracked()).pid, originalRunner.pid);
            assert.equal((await readMetadata()).lifecycleState, 'running');
            assert.equal((await readMetadata()).sleep, undefined);
            await writeFile(join(artifacts, 'ordinary.json'), JSON.stringify({ baseline, sessionId, oldMembers, archiveBefore }, null, 2));
            console.log('PASS baseline has no automatic idle sleep for this ordinary session');
            return;
        }
        assert.equal(metadata.sleep.applicable, true);
        assert.equal(metadata.sleep.idleMs, 4000);
        const asleep = await waitFor(async () => {
            const data = await readMetadata();
            return data.lifecycleState === 'sleeping' && data.sleep?.sleepingAt && data;
        }, 'durable sleep and old generation exit evidence', 25_000);
        assert.deepEqual(await groupMembers(originalRunner.pid), []);
        assert.equal(await archiveVersion(), archiveBefore);
        assert.ok(asleep.sleep.sleepingAt >= asleep.sleep.dueAt);
        assert.ok(asleep.sleep.probedAt >= asleep.sleep.idleSince);
        await page.goto(`${sessionUrl}/info`, { waitUntil: 'domcontentloaded' });
        await page.getByText('Asleep', { exact: true }).waitFor();
        await page.getByText('4 sec', { exact: true }).waitFor();
        await page.screenshot({ path: join(artifacts, 'sleep-details-narrow.png') });
        const oldDaemon = daemon.pid;
        const exited = once(daemon, 'exit');
        daemon.kill('SIGTERM');
        await exited;
        await bootDaemon('daemon-restarted');
        assert.notEqual(daemon.pid, oldDaemon);
        assert.equal(await tracked(), undefined);
        await page.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
        await page.getByText('This chat is asleep. Send a message to continue when its machine is online.', { exact: true }).waitFor();
        await writeFile(handoffGate, '');
        await send(resumed);
        await waitFor(() => modelCalls.includes(resumed), 'the normal composer input after the daemon restart');
        const newRunner = await waitFor(tracked, 'new runner');
        runnerPids.add(newRunner.pid);
        assert.notEqual(newRunner.pid, originalRunner.pid);
        const newMembers = await groupMembers(newRunner.pid);
        const awake = await readMetadata();
        const heldPid = await waitFor(() => readFile(handoffGate + '.accepted', 'utf8').catch(() => null),
            'second handoff recorded while the previous runner is paused', 30_000);
        assert.equal(Number(heldPid), newRunner.pid);
        assert.equal((await readMetadata()).sleep?.sleepingAt, undefined);
        assert.ok(isAlive(newRunner.pid));
        const localId = randomUUID();
        await Promise.all([publish(localId, duringHandoff), publish(localId, duringHandoff), publish(randomUUID(), concurrent)]);
        assert.deepEqual(modelCalls, [first, resumed]);
        await rm(handoffGate);
        const finalRunner = await waitFor(async () => {
            const current = await tracked();
            return current && current.pid !== newRunner.pid && current;
        }, 'a single replacement for the second handoff');
        runnerPids.add(finalRunner.pid);
        await waitFor(() => modelCalls.includes(duringHandoff) && modelCalls.includes(concurrent), 'the concurrent durable inputs to execute');
        assert.deepEqual(await groupMembers(newRunner.pid), []);
        const finalMembers = await groupMembers(finalRunner.pid);
        const final = await readMetadata();
        assert.equal(awake[nativeKey], metadata[nativeKey]);
        assert.equal(awake.path, metadata.path);
        assert.equal(awake.dangerouslySkipPermissions, metadata.dangerouslySkipPermissions);
        assert.ok(awake.sleep.wokeAt >= asleep.sleep.sleepingAt);
        assert.equal(final[nativeKey], metadata[nativeKey]);
        assert.ok(final.sleep.wokeAt >= final.sleep.sleepingAt);
        assert.deepEqual(modelCalls.toSorted(), [first, resumed, duringHandoff, concurrent].toSorted());
        assert.ok(nativeContext.slice(1).every(call => call.prior), 'Native requests contain the original context');
        assert.equal((await history()).filter(item => item.role === 'user' && item.content.text === duringHandoff).length, 1);
        assert.deepEqual((await sessions()).map(row => row.id), [sessionId]);
        await writeFile(join(artifacts, 'ordinary.json'), JSON.stringify({ sessionId, nativeId: awake[nativeKey],
            archiveBefore, oldDaemon, newDaemon: daemon.pid, oldMembers, newMembers, finalMembers,
            asleep: asleep.sleep, awake: awake.sleep, final: final.sleep, nativeContext }, null, 2));
        console.log(`PASS ${agent} ordinary session sleep, daemon restart, narrow detail and duplicate/concurrent continuation`);
    };
    await send(first);
    await reply(first).waitFor();
    await waitFor(async () => (await turnStatus()).includes('completed'), 'the initial turn to commit');
    if (agent !== 'codex') {
        await checkOrdinary();
    } else {
    const originalTrace = await trace();
    const nativeStart = originalTrace.find(item => item.method === 'thread/start-result');
    assert.ok(nativeStart, 'The first turn created a native thread');
    assert.equal(nativeStart.runnerPid, originalRunner.pid);
    const originalMcp = await waitFor(() => happyMcpPid(nativeStart.pid), 'the original Codex Happy MCP bridge');
    const { threadId } = nativeStart;
    await waitFor(async () => {
        const row = await session();
        return row?.active && decrypt(row.metadata).codexThreadId === threadId;
    }, 'the original active chat and persisted Codex thread ID');
    await chatInDefaultList.waitFor();
    console.log(`PASS first turn completed in Happy ${sessionId}, Codex ${threadId}, runner ${originalRunner.pid}, app-server ${nativeStart.pid}`);
    const pss = await Promise.all([['runner', originalRunner.pid], ['appServer', nativeStart.pid], ['mcp', originalMcp]]
        .map(async ([component, pid]) => {
            const rollup = await readFile(`/proc/${pid}/smaps_rollup`, 'utf8').catch(() => '');
            const kib = /^Pss:\s+(\d+) kB/m.exec(rollup)?.[1];
            return { component, pid, pssKiB: kib === undefined ? null : Number(kib) };
        }));
    if (pss.every(item => item.pssKiB !== null)) {
        const totalKiB = pss.reduce((sum, item) => sum + item.pssKiB, 0);
        await writeFile(join(artifacts, 'session-pss-before-sleep.json'), JSON.stringify({ pss, totalKiB }, null, 2) + '\n');
        console.log(`Fixture session PSS before sleep: ${totalKiB} KiB across runner, Codex and MCP`);
    }

    const asleepHint = page.getByText('This chat is asleep. Send a message to continue when its machine is online.', { exact: true });
    const sleep = async (runner, native, mcpPid) => {
        await send('/sleep');
        await waitFor(async () => {
            const pids = [runner.pid, native.pid, native.wrapperPid, mcpPid];
            return !await tracked() && pids.every(pid => !isAlive(pid));
        }, 'the runner, app-server and MCP bridge to exit', 15_000);
        await waitFor(async () => (await session())?.active === false, 'the Relay to mark the original chat inactive');
        const metadata = decrypt((await session()).metadata);
        assert.equal(metadata.codexThreadId, threadId);
        assert.equal(metadata.lifecycleState, 'sleeping');
        await asleepHint.waitFor();
    };
    await sleep(originalRunner, nativeStart, originalMcp);
    const initialArchiveVersion = await archiveVersion();
    assert.equal(initialArchiveVersion, 0);
    assert.equal(await composer.isEditable(), true);
    const sessionAppServers = calls => calls.filter(item => item.method === 'app-server' && item.runnerPid !== daemon.pid);
    const asleepTrace = await trace();
    assert.equal(sessionAppServers(asleepTrace).length, 1);
    assert.deepEqual(asleepTrace.filter(item => item.method === 'turn/start').map(item => item.prompt), [first]);
    console.log(`PASS /sleep stopped the runner, app-server and MCP ${originalMcp}, and retained the chat and thread`);

    await page.getByText('Settings', { exact: true }).click();
    await page.waitForURL(`${serverUrl}/settings`);
    await chatInDefaultList.click({ timeout: 10_000 });
    await page.waitForURL(sessionUrl);
    await reply(first).waitFor();
    await asleepHint.waitFor();
    assert.equal(await composer.isEditable(), true);
    // Let the daemon poll once with the old chat open and no new input.
    await delay(5_500);
    assert.equal(await tracked(), undefined);
    assert.equal((await session()).active, false);
    assert.deepEqual(await trace(), asleepTrace);
    assert.deepEqual(modelCalls, [first]);
    await page.screenshot({ path: join(artifacts, 'chat-asleep.png') });
    console.log('PASS the sleeping chat reopened from the default list without starting a runner or dispatching a turn');

    await send(resumed);
    await reply(resumed).waitFor();
    await waitFor(async () => (await turnStatus()).length >= 2, 'the resumed turn to commit');
    const nextRunner = await waitFor(tracked, 'the daemon to track the replacement runner');
    runnerPids.add(nextRunner.pid);
    assert.notEqual(nextRunner.pid, originalRunner.pid);
    await waitFor(async () => (await session())?.active === true, 'the resumed chat to be active');
    assert.equal(page.url(), sessionUrl);
    await asleepHint.waitFor({ state: 'hidden' });
    await page.getByText('This session is inactive.', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await reply(first).count(), 1);
    assert.equal(await reply(resumed).count(), 1);
    await page.screenshot({ path: join(artifacts, 'chat-resumed.png') });

    const calls = await trace();
    const processes = sessionAppServers(calls);
    assert.deepEqual(processes.map(item => item.runnerPid), [originalRunner.pid, nextRunner.pid]);
    const newCodexPid = processes[1].pid;
    assert.notEqual(newCodexPid, nativeStart.pid);
    assert.ok(isAlive(nextRunner.pid) && isAlive(newCodexPid));
    assert.deepEqual(calls.filter(item => ['thread/start-result', 'thread/resume-result'].includes(item.method))
        .map(item => [item.method, item.threadId, item.pid]), [
        ['thread/start-result', threadId, nativeStart.pid], ['thread/resume-result', threadId, newCodexPid],
    ]);
    assert.deepEqual(calls.filter(item => ['thread/start', 'thread/resume'].includes(item.method))
        .map(item => [item.method, item.threadId]), [['thread/start', undefined], ['thread/resume', threadId]]);
    assert.deepEqual(calls.filter(item => item.method === 'turn/start').map(item => [item.threadId, item.prompt]), [
        [threadId, first], [threadId, resumed],
    ]);
    const rows = await sessions();
    assert.deepEqual(rows.map(row => row.id), [sessionId]);
    assert.equal(decrypt(rows[0].metadata).codexThreadId, threadId);
    assert.deepEqual(await turnStatus(), ['completed', 'completed']);
    assert.deepEqual((await history()).filter(item => item.role === 'user').map(item => item.content.text), [first, '/sleep', resumed]);
    assert.deepEqual(modelCalls, [first, resumed]);
    assert.equal(await page.getByText(/^(Codex error:|Failed to send message|Execution failed)/).count(), 0);
    console.log(`PASS Chromium resumed the same chat and thread with runner ${nextRunner.pid}, app-server ${newCodexPid}, one dispatch`);

    const nextMcp = await waitFor(() => happyMcpPid(newCodexPid), 'the resumed Codex Happy MCP bridge');
    await sleep(nextRunner, processes[1], nextMcp);
    assert.equal(await archiveVersion(), initialArchiveVersion, 'Sleep does not count as explicit archive');
    await chatInDefaultList.click({ button: 'right' });
    await page.getByText('Archive', { exact: true }).click();
    await chatInDefaultList.waitFor({ state: 'hidden' });
    await waitFor(async () => (await archiveVersion()) > initialArchiveVersion, 'the explicit Web archive to advance the Relay cursor');

    // Publish a delayed user message as another client could after Web archived
    // the chat, independently of the archived chat's composer state.
    const nonce = randomBytes(nacl.secretbox.nonceLength);
    const delayed = Buffer.from(JSON.stringify({ role: 'user', content: { type: 'text', text: late } }));
    const content = b64(Buffer.concat([nonce, nacl.secretbox(delayed, nonce, secret)]));
    await request(messagesUrl, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ localId: randomUUID(), content }] }),
    });
    await waitFor(async () => (await history()).some(item => item.role === 'user' && item.content.text === late), 'the late message to commit');
    // Give the automatic wake poll two chances to see the archived conversation.
    await delay(11_000);
    assert.equal(await tracked(), undefined);
    const archivedSession = await session();
    assert.equal(archivedSession.active, false);
    assert.equal(decrypt(archivedSession.metadata).lifecycleState, 'archived');
    assert.deepEqual(await trace(), calls, 'Archived chat did not spawn or dispatch');
    assert.deepEqual(modelCalls, [first, resumed]);
    console.log('PASS the Web archive removed the row, cancelled automatic wake and retained the late message');
    }
} catch (error) {
    console.error(error);
    process.exitCode = 1;
    if (page) await page.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
} finally {
    const cleanupErrors = [];
    await rm(handoffGate, { force: true });
    const verifiedConflicts = (await Promise.all(attentionConflicts)).filter(Boolean).length;
    if (verifiedConflicts !== attentionConflicts.length || conflictConsoleCount > verifiedConflicts) {
        browserErrors.push('Unexpected KV 409 response or browser console error');
    }
    if (browserErrors.length) {
        console.error('Browser console, page and HTTP errors:', browserErrors);
        process.exitCode = 1;
    }
    try { await browser?.close(); } catch (error) { cleanupErrors.push(error.message); }
    if (controlPort && daemon.exitCode === null && daemon.signalCode === null) {
        try {
            const { children: tracked } = await control('/list');
            for (const child of tracked) {
                runnerPids.add(child.pid);
                assert.ok((await control('/stop-session', { sessionId: child.happySessionId })).success);
            }
            const nativePids = (await trace()).filter(item => item.method === 'app-server').flatMap(item => [item.pid, item.wrapperPid]);
            await waitFor(async () => [...runnerPids, ...nativePids].every(pid => !isAlive(pid))
                && (await Promise.all([...runnerPids].map(groupMembers))).every(group => !group.length), 'fixture session cleanup', 15_000);
        } catch (error) { cleanupErrors.push(error.message); }
    }
    for (const child of children.reverse()) {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid) continue;
        child.kill('SIGTERM');
        try { await once(child, 'exit', { signal: AbortSignal.timeout(5000) }); }
        catch {
            child.kill('SIGKILL');
            await once(child, 'exit', { signal: AbortSignal.timeout(5000) }).catch(error => cleanupErrors.push(error.message));
        }
    }
    if (model.listening) {
        model.closeAllConnections();
        await new Promise(resolve => model.close(resolve));
    }
    if (modelErrors.length) {
        console.error('Fixture model errors:', modelErrors);
        process.exitCode = 1;
    }
    await writeFile(join(artifacts, 'model-calls.json'), JSON.stringify(modelCalls, null, 2) + '\n');
    await cp(join(happyHome, 'logs'), join(artifacts, 'happy-logs'), { recursive: true }).catch(error => {
        if (error.code !== 'ENOENT') cleanupErrors.push(error.message);
    });
    await writeFile(join(artifacts, 'browser-errors.json'), JSON.stringify({ browserErrors, verifiedConflicts }, null, 2) + '\n');
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
    if (cleanupErrors.length) {
        console.error('Fixture cleanup:', cleanupErrors);
        process.exitCode = 1;
    }
}
