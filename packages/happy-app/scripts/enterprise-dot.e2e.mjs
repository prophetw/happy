// See docs/features/dots-mcp.md. Real Web, Relay, hosted Codex, testLoop and Enterprise.
// The Responses service and CRM use synthetic data. Only the test harness can access the admin session.
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { readdir, mkdir, mkdtemp, writeFile, readFile, rm, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
assert(process.argv[2] && process.env.TESTLOOP_DIST && process.env.HAPPY_ENTERPRISE_DIST, 'Provide web export and both dist paths');
await mkdir('.e2e-artifacts', { recursive: true });
let browser;
const contexts = [],
    browserErrors = [];
const dir = await mkdtemp(resolve('.e2e-artifacts/dot-'));
const temporary = join(dir, 'data');
await mkdir(temporary, { mode: 0o700 });
process.env.HOME = temporary;
process.env.HAPPY_HOME_DIR = join(temporary, 'happy');
process.env.TMPDIR = temporary;
process.env.HAPPY_ENTERPRISE_USAGE_MODULE = resolve(process.env.TESTLOOP_DIST, 'assistant-enterprise-usage.js');
const load = (name) => import(resolve(process.env.TESTLOOP_DIST, name + '.js'));
const { effectiveModels } = await import(resolve(process.env.HAPPY_ENTERPRISE_DIST, 'src/model-types.js'));
const { sandbox } = await import(resolve(process.env.HAPPY_ENTERPRISE_DIST, 'tests/support.js'));
const { configureEnterprise, revokeEnterprise, revokeEnterpriseModel } = await load('assistant-enterprise-config');
const { readHostedDotJournal } = await import(resolve('packages/happy-cli/dist/codex/hostedDotLifecycle.cjs'));
const { initializeDotsWorkspace, enqueueDotsWorkspaceCommandInState, processDotsWorkspaceCommands } = await load('assistant-dots');
const { configureDotRuntimeDefaults, startHostedDots, stopHostedDots, dotRuntimeStatus } = await load('assistant-dot-runtime');
const { mutateAssistantStore, readAssistantStore } = await load('assistant-store');
const { mcpConnectionsRPC } = await load('assistant-mcp-connections');
const { acquireLock } = await load('process');
const children = [],
    hosts = [],
    errors = [];
const listen = async (server) => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
};
async function waitFor(check, label) {
    for (let i = 0; i < 160; i++) {
        if (errors.length) throw errors[0];
        if (await check()) return;
        await delay(200);
    }
    throw Error('Timed out: ' + label);
}
const code = 'gpt-5.5';
const secrets = [];
let current;
const model = createServer(async (req, res) => {
    try {
        assert.equal(req.url, '/v1/responses');
        assert(req.headers.authorization === 'Bearer ' + current.credential, 'model credential mismatch');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString();
        assert(!secrets.some((secret) => raw.includes(secret)));
        const body = JSON.parse(raw);
        assert.equal(body.model, code);
        current.arrivals++;
        if (current.denied) return res.writeHead(403).end('provider_denied');
        if (current.transient && current.arrivals === 1) return res.writeHead(503).end();
        const { key, expected, id } = current;
        const attempt = ++current.calls;
        if (current.lockMs && attempt === 1) {
            const usage = join(current.root, 'enterprise-usage');
            await mkdir(usage, { recursive: true, mode: 0o700 });
            // The real host waits one second per write. Force one timeout or exhaust all three attempts.
            const release = acquireLock(join(usage, 'write.lock'));
            setTimeout(release, current.lockMs);
        }
        const response = {
            id: 'resp_' + randomUUID(),
            object: 'response',
            model: code,
            status: 'completed',
            output: [],
            usage: {
                input_tokens: 100,
                input_tokens_details: { cached_tokens: 20, cache_write_tokens: 4 },
                output_tokens: 8,
                total_tokens: 108,
            },
        };
        const send = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        send('response.created', { response: { ...response, status: 'in_progress' } });
        let item;
        if (attempt === 1)
            item = { type: 'tool_search_call', call_id: 'find_' + key, execution: 'client', arguments: { query: 'query_orders' } };
        else if (attempt === 2) {
            const namespace = body.input
                .find((i) => i.type === 'tool_search_output' && i.call_id === 'find_' + key)
                .tools.find((t) => t.tools?.some((x) => x.name === 'query_orders')).name;
            assert(namespace);
            item = { type: 'function_call', call_id: 'call_' + key, namespace, name: 'query_orders', arguments: '{}' };
        } else {
            assert.equal(attempt, 3);
            const output = body.input.find((i) => i.type === 'function_call_output' && i.call_id === 'call_' + key);
            assert(output);
            const data = JSON.stringify(output.output);
            if (expected) {
                const result = JSON.parse(output.output.at(-1).text);
                assert.deepEqual(result.rows, [{ customerId: 'C' + id, orderId: 'O' + id, amount: expected }]);
                assert.equal(result.total, expected);
            } else assert(data.includes('访问被拒绝') && !data.includes('total'));
            const text = expected
                ? (current.repeat ? '重新查询，' : '') + '本月销售额为 ' + expected + ' 元。'
                : '订单权限已撤销，本次未取得数据。';
            item = { id: 'msg_' + key, type: 'message', role: 'assistant', status: 'in_progress', content: [] };
            send('response.output_item.added', { output_index: 0, item });
            send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text });
            item = { ...item, status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
            current.text = text;
        }
        send('response.output_item.done', { output_index: 0, item });
        send('response.completed', { response: { ...response, output: [item] } });
        res.end();
    } catch (error) {
        errors.push(error);
        if (!res.headersSent) res.writeHead(400);
        res.end();
    }
});
const baseUrl = 'http://127.0.0.1:' + (await listen(model)) + '/v1';
// Billing catalog and Codex transport are provisioned separately. Never direct a probe to the scripted provider.
const lab = await sandbox(baseUrl + '/chat/completions,' + baseUrl + '/responses');
const { crm, config } = lab;
secrets.push(config.admin, ...Object.values(crm.tokens));
let cookie = '';
async function request(path, input, status = 200) {
    const r = await fetch(lab.url + '/api/' + path, {
        method: input ? 'POST' : 'GET',
        redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-enterprise': 'admin', cookie },
        body: input && JSON.stringify(input),
    });
    if (r.headers.has('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
    assert.equal(r.status, status, path);
    return r.json();
}
const admin = (input) => request('admin', input);
try {
    const finder = createServer();
    const port = await listen(finder);
    await new Promise((done) => finder.close(done));
    const serverUrl = 'http://127.0.0.1:' + port;
    const env = {
        PATH: process.env.PATH,
        HOME: temporary,
        TMPDIR: temporary,
        NODE_ENV: 'development',
        DB_PROVIDER: 'pglite',
        HAPPY_STATIC_DIR: resolve(process.argv[2]),
        HAPPY_INJECT_HTML_CONFIG: JSON.stringify({ serverUrl, disableAnalytics: true }),
        PGLITE_DIR: join(temporary, 'db'),
        DATA_DIR: temporary,
        HANDY_MASTER_SECRET: randomBytes(32).toString('hex'),
        HOST: '127.0.0.1',
        PORT: String(port),
        PUBLIC_URL: serverUrl,
        HAPPY_ALLOWED_ACCOUNT_IDS: '*',
        METRICS_ENABLED: 'false',
    };
    for (const mode of ['migrate', 'serve']) {
        const log = await open(join(temporary, mode + '.log'), 'w', 0o600);
        const child = spawn(process.execPath, ['--import', 'tsx', 'sources/standalone.ts', mode], {
            cwd: resolve('packages/happy-server'),
            env,
            stdio: ['ignore', log.fd, log.fd],
        });
        children.push(child);
        await log.close();
        if (mode === 'migrate') assert.equal((await once(child, 'exit'))[0], 0, 'migrate');
        else
            await waitFor(async () => {
                assert.equal(child.exitCode, null);
                try {
                    return (await fetch(serverUrl + '/health')).ok;
                } catch {
                    return false;
                }
            }, 'Relay');
    }
    console.log('Relay 已就绪');
    process.env.HAPPY_SERVER_URL = serverUrl;
    browser = process.env.HAPPY_E2E_CDP ? await chromium.connectOverCDP(process.env.HAPPY_E2E_CDP) : await chromium.launch();
    const { authChallenge, encodeBase64, libsodiumPublicKeyFromSecretKey } = await import(
        resolve('packages/happy-cli/src/api/encryption.ts')
    );
    const { deriveKey } = await import(resolve('packages/happy-cli/src/utils/deriveKey.ts'));
    await request('login', { token: config.admin });
    const departmentId = (await admin({ action: 'department', name: '销售部' })).id;
    const connectionId = (await admin({ action: 'connect', name: '销售 CRM', url: crm.url, token: crm.tokens.catalog })).id;
    await admin({ action: 'grant', kind: 'department', subject: departmentId, connectionId, tool: 'query_customers' });
    const providerId = (
        await admin({ action: 'provider', protocol: 'chat', url: baseUrl + '/chat/completions', name: 'Fixture', token: randomUUID() })
    ).id;
    const modelId = (await admin({ action: 'model', providerId, code, name: '授权模型' })).id;
    const modelGrant = await admin({ action: 'modelGrant', kind: 'department', subject: departmentId, modelId, preferred: true });
    async function employee(id) {
        const credentialEnv = 'TESTLOOP_ENTERPRISE_MODEL_' + id;
        const credential = randomUUID();
        process.env[credentialEnv] = credential;
        secrets.push(credential);
        await admin({ action: 'member', id, departmentId, name: '销售' + id });
        const grant = await admin({ action: 'grant', kind: 'member', subject: id, connectionId, tool: 'query_orders' });
        const issued = await admin({
            action: 'issue',
            memberId: id,
            connectionId,
            scope: ['query_customers', 'query_orders'],
            token: crm.tokens[id],
            days: 1,
        });
        secrets.push(issued.token);
        const home = join(temporary, 'home-' + id),
            root = join(temporary, 'host-' + id);
        await mkdir(home, { mode: 0o700 });
        const secret = new Uint8Array(randomBytes(32));
        const login = await fetch(serverUrl + '/v1/auth', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(Object.fromEntries(Object.entries(authChallenge(secret)).map(([k, v]) => [k, encodeBase64(v)]))),
        });
        assert.equal(login.status, 200);
        const { token } = await login.json();
        const publicKey = encodeBase64(libsodiumPublicKeyFromSecretKey(await deriveKey(secret, 'Happy EnCoder', ['content'])));
        await writeFile(join(home, 'access.key'), JSON.stringify({ token, serverUrl, encryption: { publicKey } }), { mode: 0o600 });
        const workspaceId = randomUUID(),
            dotId = randomUUID();
        await initializeDotsWorkspace(root, {
            requestId: workspaceId,
            happyHome: home,
            conversation: {
                planner: {
                    kind: 'codex',
                    executable: process.execPath,
                    globalArgs: [],
                    runArgs: [],
                    executionProfile: 'inherit',
                    timeoutSeconds: 15,
                },
                templates: [{ kind: 'draft', id: 'draft', title: '草稿', description: '本地验收' }],
            },
        });
        const cli = resolve('packages/happy-cli');
        configureDotRuntimeDefaults(root, {
            workspaceId,
            defaults: {
                codexHomeRoot: join(temporary, 'codex-' + id),
                memoryAccess: [],
                runtime: {
                    kind: 'happy-codex-hosted-v1',
                    entrypoint: join(cli, 'bin/happy-hosted-dot.mjs'),
                    executable: 'codex',
                    args: [],
                    model: code,
                    effort: 'high',
                    lifecycle: { mode: 'happy-module-v1', module: join(cli, 'dist/codex/hostedDotLifecycle.cjs') },
                    inputAuthority: { mode: 'happy-module-v1', module: join(cli, 'dist/codex/hostedDotAuthority.mjs') },
                    provider: 'fixture',
                    environment: [credentialEnv],
                    providerConfig: {
                        'model_providers.fixture.env_key': credentialEnv,
                        'model_providers.fixture.name': 'Fixture',
                        'model_providers.fixture.base_url': baseUrl,
                        'model_providers.fixture.wire_api': 'responses',
                        'model_providers.fixture.requires_openai_auth': false,
                    },
                },
            },
        });
        await writeFile(
            join(root, 'hosted-models.json'),
            JSON.stringify([{ code, value: code, thinkingLevels: ['high'], defaultThinkingLevel: 'high' }]),
            { mode: 0o600 },
        );
        mutateAssistantStore(root, (state) => {
            const channel = state.connections.channels.find((c) => c.config.dotsWorkspace);
            const command = {
                schemaVersion: 1,
                action: 'create',
                requestId: dotId,
                name: '销售助手 ' + id,
                instruction: '使用获准的 MCP 查询本月销售',
                settings: { agent: 'codex', model: code, effort: 'high' },
            };
            enqueueDotsWorkspaceCommandInState(state, channel, { seq: 1, text: '/dots ' + JSON.stringify(command) });
        });
        await processDotsWorkspaceCommands(root);
        const state = () => readAssistantStore(root);
        const dot = state().dots.items[0];
        assert(dot, state().dots.commands.at(-1)?.error);
        const file = join(home, 'binding.json');
        const expiresAt = Date.now() + 300000;
        const snapshot = await request('state');
        // Simulate operator provisioning from the effective grant, never from a browser message.
        const allowed = effectiveModels(
            snapshot,
            snapshot.members.find((row) => row.id === id),
        );
        assert.deepEqual(allowed.ids, [modelId]);
        assert.equal(allowed.preferred.modelId, modelId);
        const binding = {
            tenantId: 'demo',
            memberId: id,
            workspaceId,
            dotId,
            sessionId: dot.sessionId,
            accountDigest: state().dots.workspace.accountDigest,
            url: issued.url,
            token: issued.token,
            expiresAt,
        };
        const provision = async (data) => {
            await writeFile(file, JSON.stringify({ ...binding, ...data }), { mode: 0o600 });
            try {
                await configureEnterprise(root, file);
            } finally {
                await rm(file);
            }
        };
        await mkdir(join(root, 'hosted-dots', dotId), { recursive: true, mode: 0o700 });
        await assert.rejects(provision({ sessionId: randomUUID() }), /binding_denied/);
        await provision({});
        assert.equal(startHostedDots(root), 'enterprise_model_denied');
        await provision({
            model: { modelId: allowed.preferred.modelId, provider: 'fixture', runner: 'codex', code, baseUrl, credentialEnv, expiresAt },
        });
        assert(!secrets.some((val) => JSON.stringify(state()).includes(val)));
        const list = await mcpConnectionsRPC(root, state().dots.workspace.sessionId, { action: 'list' }, 'workspace');
        assert.equal(list.ok, true);
        assert(!secrets.some((val) => JSON.stringify(list).includes(val)));
        const change = await mcpConnectionsRPC(
            root,
            state().dots.workspace.sessionId,
            { action: 'bind', dotId, connectionIDs: [], requestId: randomUUID(), revision: list.data.revision },
            'workspace',
        );
        assert.equal(change.error, 'mcp_enterprise_host_managed');
        hosts.push(root);
        assert.equal(startHostedDots(root), null);
        await waitFor(() => {
            const s = dotRuntimeStatus(root, dotId);
            if (s.error) throw Error(s.error);
            return s.status === 'ready';
        }, 'Dot ready');
        console.log(id, '错误会话、无模型授权和客户端改绑均被拒，授权后托管对话就绪。');
        const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 960, height: 860 }, serviceWorkers: 'block' });
        contexts.push(context);
        await context.addInitScript(
            ({ secret, token }) => {
                localStorage.setItem('auth_credentials', JSON.stringify({ secret, token }));
                localStorage.setItem(
                    'mmkv.default' + String.fromCharCode(92, 92) + 'settings',
                    JSON.stringify({ settings: { preferredLanguage: 'zh-Hans', agentInputEnterToSend: true }, version: null }),
                );
            },
            { secret: encodeBase64(secret), token },
        );
        await context.route('**/*', (route) => (new URL(route.request().url()).origin === serverUrl ? route.continue() : route.abort()));
        const page = await context.newPage();
        page.on('pageerror', (err) => browserErrors.push(err.name));
        page.on('console', (msg) => {
            if (msg.type() === 'error') browserErrors.push('console error');
        });
        page.on('response', (r) => {
            if (r.status() >= 400) browserErrors.push(r.status() + ':' + new URL(r.url()).pathname.split('/')[1]);
        });
        await page.goto(serverUrl + '/session/' + dot.sessionId, { waitUntil: 'domcontentloaded' });
        await page
            .getByTestId('testloop-dot-header')
            .getByText('企业模型 · ' + code)
            .waitFor();
        const composer = page.locator('textarea:visible');
        let turn = 0;
        return {
            root,
            grant,
            probe: async (scenario) => {
                const local = scenario === 'host';
                const receiptFailure = scenario === 'receipt';
                if (local) revokeEnterpriseModel(root, dotId, modelId);
                current = { credential, denied: !receiptFailure, arrivals: 0, calls: 0, key: randomUUID(), root, lockMs: receiptFailure ? 4000 : 0 };
                const text = receiptFailure ? '回执持续写锁探测' : local ? '宿主撤销后探测' : '企业撤销后探测';
                await composer.fill(text);
                await composer.press('Enter');
                const directory = join(root, 'hosted-dots', dotId);
                let row;
                await waitFor(() => {
                    row = readHostedDotJournal({ directory, dotId, sessionId: dot.sessionId }).inputs.find((i) => i.text === text);
                    return row?.status === 'failed';
                }, text);
                console.log(text, '供应商收到', current.arrivals, '次，错误', row.error);
                assert.equal(current.arrivals, receiptFailure ? 1 : 0);
                assert.equal(row.error, receiptFailure ? 'hosted_enterprise_usage_unconfirmed' : 'hosted_enterprise_denied');
                const notice = receiptFailure ? '企业模型用量回执未确认' : '企业模型授权未通过';
                await page.getByText(notice, { exact: false }).last().waitFor({ timeout: 8000 });
                if (!local) await page.screenshot({ path: join(dir, scenario + '.png') });
                if (receiptFailure) {
                    const files = (await readdir(directory)).filter((name) => name.startsWith('usage-unconfirmed-'));
                    assert.equal(files.length, 1);
                    const pending = JSON.parse(await readFile(join(directory, files[0]), 'utf8'));
                    assert.equal(pending.inputId, row.id);
                    assert.equal(pending.result.usage.input, 76);
                    assert(!secrets.some((val) => JSON.stringify(pending).includes(val)));
                }
            },
            deny: async () => {
                await revokeEnterprise(root, dotId);
                assert.equal(dotRuntimeStatus(root, dotId).running, false);
                console.log('撤销宿主委托后，甲的对话进程已停止。');
            },
            ask: async (expected) => {
                const transient = id === 'B' && turn === 0;
                current = { key: randomUUID(), calls: 0, arrivals: 0, expected, id, credential, repeat: turn > 0, transient,
                    root, lockMs: id === 'A' && turn === 0 ? 1400 : 0 };
                const before = crm.events.length;
                const prior = (await request('state')).audit[0]?.seq ?? 0;
                await composer.fill(
                    ++turn === 1 ? '请调用 query_orders 查询我本月的销售额' : '请再查一次本月销售额，重新调用 query_orders。',
                );
                await composer.press('Enter');
                await waitFor(() => current.text && page.getByText(current.text, { exact: true }).isVisible(), 'reply');
                await waitFor(() => dotRuntimeStatus(root, dotId).status === 'ready', 'turn completion');
                assert.equal(current.calls, 3);
                assert.equal(current.arrivals, transient ? 4 : 3);
                if (transient) console.log('首次 503 后恢复，供应商收到 4 次，其中成功推理 3 次。');
                if (current.lockMs) console.log('回执写锁超过单次超时后恢复，供应商仍只收到 3 次请求。');
                assert.equal(await page.getByRole('alert').count(), 0);
                if (turn === 2) await page.screenshot({ path: join(dir, id + '.png') });
                assert.deepEqual(
                    crm.events.slice(before).filter((e) => e.endsWith(':orders')),
                    expected ? [id + ':orders'] : [],
                );
                assert(
                    (await request('state')).audit.some(
                        (a) =>
                            a.seq > prior && a.memberId === id && a.tool === 'query_orders' && a.outcome === (expected ? '允许' : '拒绝'),
                    ),
                );
                console.log(id, current.text);
            },
        };
    }
    const a = await employee('A'),
        b = await employee('B');
    await a.ask(100);
    await b.ask(200);
    await admin({ action: 'revoke', grantId: a.grant.id });
    await a.ask(null);
    await b.ask(200);
    await b.probe('receipt');
    await admin({ action: 'modelRevoke', grantId: modelGrant.id });
    const state = await request('state');
    assert.deepEqual(effectiveModels(state, state.members.find((m) => m.id === 'A')).ids, []);
    await a.probe('enterprise');
    await a.probe('host');
    await a.deny();
    const events = new Set();
    let tokens = 0;
    for (const [memberId, host] of [
        ['A', a],
        ['B', b],
    ]) {
        const files = join(host.root, 'enterprise-usage');
        const names = (await readdir(files)).filter((name) => name.endsWith('.json'));
        assert.equal(names.length, 6);
        for (const name of names) {
            const { receipt } = JSON.parse(await readFile(join(files, name), 'utf8'));
            assert.equal(receipt.memberId, memberId);
            assert.equal(receipt.modelId, modelId);
            assert.deepEqual(receipt.usage, { input: 76, output: 8, cacheRead: 20, cacheWrite: 4 });
            assert(!events.has(receipt.eventId));
            events.add(receipt.eventId);
            tokens += Object.values(receipt.usage).reduce((sum, value) => sum + value, 0);
        }
    }
    const { summary } = await request('usage', { test: false });
    assert.equal(summary.count, events.size);
    assert.equal(summary.tokens, tokens);
    assert.equal(tokens, 1296);
    console.log('宿主自动回执', events.size, '笔，共', tokens, 'Token，Enterprise 自动入账', summary.count, '笔，无管理员代登记。');
    if (errors.length) throw errors[0];
    assert.deepEqual(browserErrors, []);
    console.log('浏览器无异常，截图目录', dir.split('/').at(-1));
} finally {
    if (errors.length || browserErrors.length) console.log('异常', errors.length, browserErrors);
    try {
        await Promise.all(contexts.map((c) => c.close()));
        await browser?.close();
    } finally {
        const stopped = await Promise.allSettled(hosts.map(stopHostedDots));
        await lab.close();
        model.closeAllConnections();
        model.close();
        for (const child of children.reverse())
            if (child.exitCode === null && child.signalCode === null) {
                const exit = once(child, 'exit');
                child.kill('SIGTERM');
                await exit;
            }
        for (const result of stopped) if (result.status === 'rejected') throw result.reason;
        await rm(temporary, { recursive: true, force: true });
    }
}
