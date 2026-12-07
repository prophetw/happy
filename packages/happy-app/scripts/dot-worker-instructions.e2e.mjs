import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Isolated end-to-end verification of receiving-agent ("接单指令") config,
// dispatch-boundary attachment & snapshot freeze, remote Happy Control HTTP MCP +
// signed HTTPWorkerRunner, real receiving `codex` model input JSON, and Desktop/Mobile Web UI.
// Never reads ~/.happy, ~/.codex, or real user instructions/credentials.
const happy = fileURLToPath(new URL('../../..', import.meta.url));
const appDir = join(happy, 'packages/happy-app');
const testloop = resolve(process.env.TESTLOOP_E2E_REPO ?? join(happy, '../testLoop'));
const testloopDist = resolve(process.env.TESTLOOP_E2E_DIST ?? join(testloop, 'dist'));
const cli = join(happy, 'packages/happy-cli');
const artifacts = join(happy, '.e2e-artifacts/dot-worker-instructions', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(artifacts, { recursive: true });
process.env.TESTLOOP_E2E_HAPPY_REPO = happy;
process.chdir(testloop);

const { json, save, startHappyTaskFixture, until } = await import(join(testloop, 'test/e2e/assistant-conversation-tasks-fixture.mjs'));
const { taskModel } = await import(join(testloop, 'test/fixtures/hosted-task-model.mjs'));
const { fixtureRig } = await import(join(happy, 'packages/happy-agent/examples/rest-fixture.ts'));
const { initializeDotsWorkspace, dotsWorkspaceCommandRPC, readDotsWorkspace } = await import(join(testloopDist, 'assistant-dots.js'));
const { configureDotRuntimeDefaults, dotRuntimeStatus, stopHostedDots } = await import(join(testloopDist, 'assistant-dot-runtime.js'));
const { callHostedHappyTool, collectHostedTasks } = await import(join(testloopDist, 'assistant-hosted-tasks.js'));
const { HostedPreRegistrationError } = await import(join(testloopDist, 'assistant-hosted-task-errors.js'));
const { mcpConnectionsRPC } = await import(join(testloopDist, 'assistant-mcp-connections.js'));
const { readAssistantStore } = await import(join(testloopDist, 'assistant-store.js'));
const { startAssistantDaemon, stopAssistantDaemon } = await import(join(testloopDist, 'assistant-daemon.js'));
const nacl = createRequire(join(happy, 'package.json'))('tweetnacl');

const accountV0 = '  隔离账号接单甲\n  保留缩进 ✨';
const accountV1 = '隔离账号接单乙';
const staleDraft = '隔离冲突草稿';
const foreignText = '隔离他账号接单规则';
const dotDuty = '仅给本 Dot 自己的验收职责';
const globalDutyText = '仅给本账号 Dot 自己的全局职责';
const dotV1 = '隔离单Dot补充甲';
const dotV2 = '隔离单Dot补充乙';

const report = {
    status: 'running',
    artifacts,
    checks: [],
    capturedReceivingModelInputs: [],
    screenshots: {},
    uploadedScreenshots: {},
    errors: [],
    expectedHttp: [],
};
const check = label => { report.checks.push(label); console.log('[check]', label); };

const workerKvPath = '/v1/kv/dots%3Aworker-instructions';
const globalKvPath = '/v1/kv/dots%3Aglobal-instructions';

let fixture, rig, plannerModel, workerModelServer, browser, desktop, releaseTurn;
const turnActive = Promise.withResolvers();
const holdTurn = Promise.withResolvers();
releaseTurn = () => holdTurn.resolve();

async function startReceivingCodexMockServer(baseDir) {
    const captured = [];
    const catalogPath = join(baseDir, 'worker-models.json');
    const isolatedCodexHome = join(baseDir, 'isolated-worker-codex-home');
    mkdirSync(isolatedCodexHome, { recursive: true, mode: 0o700 });
    save(catalogPath, {
        models: [{
            slug: 'hosted-task-fixture',
            display_name: 'Worker fixture',
            description: 'Isolated receiving model fixture',
            base_instructions: 'Isolated worker fixture model.',
            default_reasoning_level: 'low',
            supported_reasoning_levels: [{ effort: 'low', description: 'Fixture' }],
            shell_type: 'default',
            visibility: 'list',
            supported_in_api: true,
            priority: 1,
            support_verbosity: false,
            truncation_policy: { mode: 'tokens', limit: 16000 },
            experimental_supported_tools: [],
            input_modalities: ['text'],
            use_responses_lite: false,
        }],
    });
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (req.method !== 'POST') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
            return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const input = body.input ?? [];
        const serializedInput = JSON.stringify(input);
        const userText = input
            .filter(item => item.role === 'user')
            .flatMap(item => (item.content ?? []).map(part => part.text ?? ''))
            .join('\n');
        captured.push({ seq: captured.length + 1, body, userText, serializedInput });
        report.capturedReceivingModelInputs.push({
            seq: captured.length,
            userText,
            hasAccountBlock: userText.includes('source="account"'),
            hasDotBlock: userText.includes('source="dot"'),
        });

        const item = {
            id: 'msg_worker_' + captured.length,
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: '隔离接单模型已完成第 ' + captured.length + ' 单。', annotations: [] }],
        };
        const responseId = 'resp_worker_' + captured.length;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const event = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
        event('response.created', { response: { id: responseId, object: 'response', status: 'in_progress', output: [] } });
        event('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
        event('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
        event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text });
        event('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: item.content[0].text });
        event('response.output_item.done', { output_index: 0, item });
        event('response.completed', { response: { id: responseId, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
        res.end();
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    return {
        captured,
        catalogPath,
        isolatedCodexHome,
        baseUrl,
        close: () => new Promise(done => { server.close(done); server.closeAllConnections(); }),
    };
}

try {
    fixture = await startHappyTaskFixture(artifacts, { standardEncryptionProfile: true, skipMachineCatalogDiscovery: true });
    const root = join(fixture.base, 'assistant');
    const api = (token, path = workerKvPath, options = {}) => fetch(fixture.relayUrl + path, {
        ...options,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...options.headers },
    });

    // Save distinct account-level Dot global instructions (Dot-only) to prove UI separation & worker isolation.
    const saveGlobalRes = await api(fixture.token, '/v1/kv', {
        method: 'POST',
        body: JSON.stringify({
            mutations: [{
                key: 'dots:global-instructions',
                value: Buffer.from(JSON.stringify(globalDutyText), 'utf8').toString('base64'),
                version: -1,
            }],
        }),
    });
    assert.equal(saveGlobalRes.status, 200);

    // Build fresh hosted lifecycle bundle into artifacts dir (isolated from pre-built CLI artifacts)
    const lifecycleDir = join(artifacts, 'happy-lifecycle');
    execFileSync(process.execPath, [join(happy, 'packages/happy-cli/scripts/build-hosted-lifecycle-test.mjs'), lifecycleDir]);
    const lifecycle = join(lifecycleDir, 'hostedDotLifecycle.cjs');
    const lifecycleApi = createRequire(import.meta.url)(lifecycle);

    // Planner model for Dot's own conversation: holds active turn open while dispatches run.
    plannerModel = await taskModel(fixture.base, '', async ({ text, message }) => {
        if (text === '触发隔离派单检查') {
            turnActive.resolve();
            await holdTurn.promise;
            return message('隔离派单轮次完成');
        }
        return message('收到 ' + text);
    });
    const plannerCatalog = json(join(fixture.base, 'models.json'));
    plannerCatalog.models[0].supported_reasoning_levels = [{ effort: 'low', description: 'Fixture' }];
    save(join(fixture.base, 'models.json'), plannerCatalog);

    // Receiving codex mock Responses server + remote Happy Control + signed HTTPWorkerRunner
    workerModelServer = await startReceivingCodexMockServer(fixture.base);
    rig = await fixtureRig({
        serviceTokens: {
            clients: [{ id: 'serviceA', userID: 'userA', name: 'Isolated Worker Service', generation: 'identity_v1' }],
        },
        launchOptions: {
            version: 1,
            agents: [{
                agent: 'codex',
                models: ['gpt-6.1-sol', 'gpt-6-sol'],
                permissionModes: ['default', 'auto', 'read-only', 'yolo'],
            }],
        },
        workerIntervalMs: 25,
    });
    const grantMethods = ['machines.list', 'options.list', 'tasks.create', 'requests.get', 'sessions.send', 'sessions.status', 'sessions.logs', 'sessions.result', 'sessions.cancel'];
    const createdGrant = await rig.ownerRequest('/service-connections', 'POST', {
        clientID: 'serviceA',
        workerID: 'worker',
        machineID: 'machineA',
        projectID: 'projectA',
        methods: grantMethods,
        sessionIDs: [],
        expiresAt: rig.gatewayOptions.now() + 600_000,
    });
    assert.equal(createdGrant.body.ok, true, JSON.stringify(createdGrant));
    const grantID = createdGrant.body.data.id;
    const consent = await rig.ownerRequest(`/connections/${grantID}/consent`);
    const approved = await rig.ownerRequest(`/connections/${grantID}/approve`, 'POST', {
        digest: consent.body.data.digest,
        challenge: consent.body.data.challenge,
        credentialMode: 'service-token-v1',
    });
    assert.equal(approved.body.ok, true);
    const issued = await rig.ownerRequest(`/connections/${grantID}/service-token`, 'POST');
    assert.equal(issued.body.ok, true);
    const serviceToken = issued.body.data.token;
    const mcpURL = await rig.startMcp();

    // Wire real `codex exec` asynchronously when the remote signed HTTPWorkerRunner delivers `sessions.send`.
    const seenSendIds = new Set();
    const origSend = rig.transport.send;
    rig.transport.send = async (s, requestID, text) => {
        const res = await origSend(s, requestID, text);
        if (!seenSendIds.has(requestID)) {
            seenSendIds.add(requestID);
            const cleanEnv = {
                ...process.env,
                HOME: workerModelServer.isolatedCodexHome,
                CODEX_HOME: workerModelServer.isolatedCodexHome,
            };
            for (const key of ['CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_TOOL_CALL_ID', 'OPENAI_API_KEY']) {
                delete cleanEnv[key];
            }
            const child = spawn('codex', [
                'exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--ignore-user-config',
                '-C', String(s.metadata?.path ?? rig.project),
                '-m', 'hosted-task-fixture',
                '-c', `model_catalog_json=${JSON.stringify(workerModelServer.catalogPath)}`,
                '-c', 'model_provider="fixture"',
                '-c', 'model_providers.fixture.name="Fixture"',
                '-c', `model_providers.fixture.base_url=${JSON.stringify(workerModelServer.baseUrl)}`,
                '-c', 'model_providers.fixture.wire_api="responses"',
                '-c', 'model_providers.fixture.requires_openai_auth=false',
                '-',
            ], { env: cleanEnv, stdio: ['pipe', 'pipe', 'pipe'] });
            let stderr = '';
            child.stderr.on('data', chunk => { stderr += chunk.toString(); });
            child.on('error', error => {
                report.errors.push({ workerCodexSpawnError: error.message });
            });
            child.on('exit', code => {
                if (code !== 0) {
                    report.errors.push({ workerCodexExit: code, stderr: stderr.slice(0, 1000) });
                } else {
                    rig.complete(s.id, 'turn_' + res.seq, 'completed', '隔离接单完成 ' + requestID);
                }
            });
            child.stdin.end(text);
        }
        return res;
    };
    await rig.startWorker();

    // Initialize TestLoop workspace & Dot A
    await initializeDotsWorkspace(root, {
        requestId: randomUUID(),
        happyHome: fixture.happyHome,
        conversation: {
            planner: { kind: 'codex', executable: 'codex', globalArgs: [], runArgs: [], executionProfile: 'local-unattended', timeoutSeconds: 30 },
            templates: [{ id: 'draft', title: '草稿', description: '隔离测试', kind: 'draft', format: 'markdown' }],
        },
    });
    const state = () => readAssistantStore(root);
    const workspace = state().dots.workspace;
    save(join(root, 'hosted-models.json'), [{ code: plannerModel.model, value: '隔离模型', thinkingLevels: ['low'], defaultThinkingLevel: 'low' }]);
    configureDotRuntimeDefaults(root, {
        workspaceId: workspace.id,
        defaults: {
            runtime: {
                kind: 'happy-codex-hosted-v1',
                executable: process.execPath,
                entrypoint: join(cli, 'bin/happy-hosted-dot.mjs'),
                lifecycle: { mode: 'happy-module-v1', module: lifecycle },
                args: plannerModel.args,
                provider: plannerModel.provider,
                providerConfig: plannerModel.providerConfig,
                model: plannerModel.model,
                effort: 'low',
                environment: [],
            },
            codexHomeRoot: join(fixture.base, 'planner-codex'),
        },
    });
    const createdDot = await dotsWorkspaceCommandRPC(root, workspace.sessionId, {
        schemaVersion: 1,
        workspaceId: workspace.id,
        command: {
            schemaVersion: 1,
            action: 'create',
            requestId: randomUUID(),
            name: '接单验收助理',
            instruction: dotDuty,
            settings: { agent: 'codex', model: plannerModel.model, effort: 'low' },
        },
    });
    assert.equal(createdDot.data?.status, 'applied', JSON.stringify(createdDot));
    const dot = state().dots.items[0];
    assert.ok(dot);

    // Connect Dot A to remote Happy Control HTTP MCP
    const mcpRpc = request => mcpConnectionsRPC(root, workspace.sessionId, {
        requestId: randomUUID(),
        revision: state().mcpConnections?.revision ?? 0,
        ...request,
    });
    const savedConn = await mcpRpc({ action: 'save', name: '隔离远端Happy MCP', config: { url: mcpURL }, token: serviceToken });
    assert.equal(savedConn.ok, true, JSON.stringify(savedConn));
    const connectionID = savedConn.data.connections[0].id;
    assert.equal((await mcpRpc({ action: 'bind', dotId: dot.id, connectionIDs: [connectionID] })).ok, true);
    assert.equal((await mcpRpc({ action: 'bind-projects', dotId: dot.id, connectionID, projectIDs: ['projectA'] })).ok, true);

    await startAssistantDaemon(root, 0.3);
    const runtime = d => {
        try { return dotRuntimeStatus(root, d.id); }
        catch (error) {
            if (!['hosted_storage_file_changed', 'hosted_storage_file_invalid', 'hosted_storage_migration_incomplete'].includes(error.message)) throw error;
        }
    };
    await until(() => {
        const status = runtime(dot);
        return status?.status === 'ready' && status;
    }, 'ready ' + dot.name);
    check('daemon + remote Happy Control HTTP MCP + signed HTTPWorkerRunner 启动就绪');

    // Launch isolated Playwright Desktop + Mobile browsers
    const executablePath = process.env.HAPPY_E2E_BROWSER
        ?? (existsSync(fixture.chromium.executablePath()) ? undefined : '/opt/google/chrome/google-chrome');
    const prevTmpDir = process.env.TMPDIR;
    // Playwright derives --user-data-dir from os.tmpdir(); long TMPDIR paths overflow Chrome's 108-byte Unix socket path limit.
    if (!prevTmpDir || prevTmpDir.length > 64) {
        process.env.TMPDIR = '/tmp';
    }
    try {
        browser = await fixture.chromium.launch({
            headless: true,
            args: ['--no-sandbox', '--disable-gpu'],
            env: {
                ...process.env,
                ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
            },
            ...(executablePath ? { executablePath } : {}),
        });
    } finally {
        if (prevTmpDir === undefined) {
            delete process.env.TMPDIR;
        } else {
            process.env.TMPDIR = prevTmpDir;
        }
    }
    const pageFor = async (account, viewport) => {
        const context = await browser.newContext({ viewport, locale: 'zh-CN', serviceWorkers: 'block' });
        await context.addInitScript(({ relayUrl, token, secret }) => {
            const config = { serverUrl: relayUrl, disableAnalytics: true };
            Object.defineProperty(window, '__HAPPY_CONFIG__', { get: () => config, set: () => {} });
            localStorage.setItem('auth_credentials', JSON.stringify({ token, secret }));
        }, { relayUrl: fixture.relayUrl, token: account.token, secret: Buffer.from(account.secret).toString('base64url') });
        const page = await context.newPage();
        page.on('pageerror', error => report.errors.push({ page: error.message }));
        page.on('console', message => {
            if (message.type() !== 'error') return;
            if (message.location().url.startsWith(fixture.relayUrl) && /status of (404|409)/.test(message.text())) return;
            report.errors.push({ console: message.text() });
        });
        page.on('response', response => {
            const path = new URL(response.url()).pathname;
            const keys = response.status() === 409 && path === '/v1/kv'
                ? response.request().postDataJSON()?.mutations?.map(item => item.key)
                : undefined;
            if (response.status() === 404 && [globalKvPath.toLowerCase(), workerKvPath.toLowerCase()].includes(path.toLowerCase())
                || keys?.length && keys.every(key => key === 'dots:worker-instructions' || key.startsWith('session-attention-v1:'))) {
                report.expectedHttp.push({ path, status: response.status(), keys });
            } else if (response.status() >= 400) {
                report.errors.push({ path, status: response.status() });
            }
        });
        page.on('requestfailed', request => {
            const reason = request.failure()?.errorText;
            if (reason !== 'net::ERR_ABORTED') report.errors.push({ path: new URL(request.url()).pathname, reason });
        });
        return page;
    };
    const go = (page, path) => page.goto(fixture.webUrl + path, { waitUntil: 'domcontentloaded' });
    const click = async (page, name, role = 'button') => {
        const control = page.getByRole(role, { name, exact: true });
        await control.waitFor();
        const dismiss = page.getByRole('button', { name: /关闭完成通知|Dismiss completion notification/ });
        const closeNotifications = async () => {
            for (let remaining = await dismiss.count(); remaining > 0; remaining--) await dismiss.first().click();
        };
        await closeNotifications();
        try { await control.click({ timeout: 3500 }); }
        catch (error) {
            if (!await dismiss.count()) throw error;
            await closeNotifications();
            await control.click();
        }
    };
    const ensureSidePanelOpen = async (page) => {
        await until(async () =>
            await page.getByRole('button', { name: '收起工作栏', exact: true }).isVisible()
            || await page.getByRole('button', { name: '展开工作栏', exact: true }).isVisible()
            || await page.getByRole('tab', { name: '工作', exact: true }).isVisible(),
        'side panel or tab bar ready');
        const expandBtn = page.getByRole('button', { name: '展开工作栏', exact: true });
        if (await expandBtn.isVisible()) await expandBtn.click();
    };
    const workerEditor = page => page.getByTestId('worker-instructions-input');

    desktop = await pageFor(fixture, { width: 1260, height: 920 });
    const mobile = await pageFor(fixture, { width: 390, height: 844 });

    // 1. Settings distinguishes 全局指令 vs 接单指令, 409 conflict + cross-account KV isolation
    await go(desktop, '/settings');
    await desktop.getByText('仅给本账号所有 Dot 自己使用（不自动传给接单方）', { exact: true }).waitFor();
    await desktop.getByText('仅发给派发出去的接单 Agent（账号级默认，可选，留空不附）', { exact: true }).waitFor();
    await desktop.getByText('接单指令', { exact: true }).click();
    await workerEditor(desktop).waitFor();
    assert.equal(await desktop.getByTestId('worker-instructions-version').innerText(), '尚未设置（留空即不附）');

    // Open mobile on stale version (-1) before Desktop saves v0
    await go(mobile, '/settings/worker-instructions');
    await workerEditor(mobile).waitFor();
    await workerEditor(mobile).fill(staleDraft);

    await workerEditor(desktop).fill(accountV0);
    await click(desktop, '保存接单指令');
    await desktop.getByText('已保存，对账号下各 Dot 后续新派发的工作项生效（已有请求仍沿用原冻结版本）。', { exact: true }).waitFor();
    await until(async () => await desktop.getByTestId('worker-instructions-version').innerText() === '当前已保存 · v0', 'v0 badge');
    const desktopSettingsPng = join(artifacts, 'desktop-settings-worker-instructions.png');
    await desktop.screenshot({ path: desktopSettingsPng, fullPage: true });
    report.screenshots.desktopSettings = desktopSettingsPng;

    // Trigger 409 conflict on mobile and check draft preservation
    await click(mobile, '保存接单指令');
    await mobile.getByText('接单指令已在别处修改，你的草稿已保留。', { exact: true }).waitFor();
    assert.equal(await workerEditor(mobile).inputValue(), staleDraft);
    assert.ok(report.expectedHttp.some(entry => entry.status === 409 && entry.keys?.includes('dots:worker-instructions')));
    await mobile.reload({ waitUntil: 'domcontentloaded' });
    await workerEditor(mobile).waitFor();
    assert.equal(await workerEditor(mobile).inputValue(), accountV0);
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'mobile settings horizontal overflow');

    // Cross-account KV isolation check
    const secretB = randomBytes(32), challengeB = randomBytes(32), pairB = nacl.sign.keyPair.fromSeed(secretB);
    const authB = await api('', '/v1/auth', {
        method: 'POST',
        body: JSON.stringify({
            publicKey: Buffer.from(pairB.publicKey).toString('base64'),
            challenge: challengeB.toString('base64'),
            signature: Buffer.from(nacl.sign.detached(challengeB, pairB.secretKey)).toString('base64'),
        }),
    });
    assert.equal(authB.status, 200);
    const { token: tokenB } = await authB.json();
    const profileA = await api(fixture.token, '/v1/account/profile').then(r => r.json());
    assert.equal((await api(tokenB, workerKvPath + '?userId=' + profileA.id)).status, 404);
    assert.equal((await api(tokenB, '/v1/kv?userId=' + profileA.id, {
        method: 'POST',
        body: JSON.stringify({
            userId: profileA.id,
            mutations: [{ key: 'dots:worker-instructions', value: Buffer.from(JSON.stringify(foreignText)).toString('base64'), version: -1 }],
        }),
    })).status, 200);
    const currentKV = await api(fixture.token).then(r => r.json());
    assert.equal(currentKV.version, 0);
    assert.equal(JSON.parse(Buffer.from(currentKV.value, 'base64').toString('utf8')), accountV0);
    check('桌面设置、409 冲突保留草稿、窄屏无溢出与跨账号 KV 隔离通过');

    // 2. Check DotsWorkspaceHome modal separates 长期职责 vs 本 Dot 接单补充
    await go(desktop, '/dots?workspace=' + workspace.sessionId);
    await click(desktop, '管理 ' + dot.name);
    await desktop.getByText('长期职责（仅给本 Dot，不自动传给接单 Agent）', { exact: true }).waitFor();
    await desktop.getByText('本 Dot 接单补充（可选 · 仅发给接单 Agent，留空即不附）', { exact: true }).waitFor();
    assert.equal(await desktop.getByRole('textbox', { name: 'Dot 长期职责', exact: true }).inputValue(), dotDuty);
    assert.equal(await desktop.getByTestId('dots-form-worker-instruction').inputValue(), '');
    await click(desktop, '关闭编辑表单');

    // 3. Open Dot session, start active held turn so MCP dispatch has live owner + accepted user turn
    await go(desktop, '/session/' + dot.sessionId);
    const composer = desktop.getByRole('textbox').last();
    await composer.fill('触发隔离派单检查');
    await composer.press('Enter');
    await turnActive.promise;
    await until(() => {
        const journal = lifecycleApi.readHostedDotJournal({ directory: join(root, 'hosted-dots', dot.id), dotId: dot.id, sessionId: dot.sessionId });
        return journal.inputs.some(i => i.text === '触发隔离派单检查' && i.status === 'accepted');
    }, 'active accepted user turn in journal');

    // Also inspect DotAboutPanel before editing supplement -> clear account briefly to dispatch empty baseline Task 0!
    // Wait: let's clear account KV via UI or API for Task 0 OR first verify DotAboutPanel shows accountV0, edit dotV1, dispatch Task 1, etc.
    // Let's test in exact clean order:
    // First inspect DotAboutPanel & save dotV1 inline -> Task 1 (v0+v1) -> update to accountV1 & dotV2 -> replay Task 1 (unchanged) -> Task 2 (v1+v2) -> cross-account reject -> clear both layers -> Task 3 (empty).
    await ensureSidePanelOpen(desktop);
    await click(desktop, '本 Dot', 'tab');
    await until(async () => await desktop.getByTestId('dot-about-account-worker-instructions').textContent() === accountV0, 'visible account worker instructions in DotAboutPanel');
    assert.equal(await desktop.getByTestId('dot-about-instruction').innerText(), dotDuty);
    assert.equal(await desktop.getByTestId('dot-about-global-instructions').innerText(), globalDutyText);

    await click(desktop, '编辑接单补充');
    await desktop.getByTestId('dot-about-worker-instruction-editor').fill(dotV1);
    await click(desktop, '保存接单补充');
    await until(async () => await desktop.getByTestId('dot-about-dot-worker-instructions').textContent() === dotV1, 'saved dotV1 visible in DotAboutPanel');
    const desktopDotAboutPng = join(artifacts, 'desktop-dot-about.png');
    await desktop.screenshot({ path: desktopDotAboutPng, fullPage: true });
    report.screenshots.desktopDotAbout = desktopDotAboutPng;
    check('DotAboutPanel 区分“给本 Dot 自己”与“接单指令”，并完成行内编辑保存');

    // Helper: dispatch via TestLoop -> remote Happy Control HTTP MCP -> signed HTTPWorkerRunner -> real codex exec
    const createRes = await callHostedHappyTool(root, dot.id, connectionID, 'happy_create_task', {
        requestID: 'e2e-create-1',
        machineID: 'machineA',
        projectID: 'projectA',
        title: '接单验收任务一',
    });
    assert.equal(createRes.ok, true, JSON.stringify(createRes));
    const sessionID = createRes.data.sessionID;

    const waitTaskComplete = async (taskId, expectedCapturedCount) => {
        await until(() => workerModelServer.captured.length >= expectedCapturedCount, `receiving codex capture ${expectedCapturedCount}`);
        await until(async () => {
            await collectHostedTasks(root).catch(() => {});
            const task = state().hostedTasks?.items.find(t => t.id === taskId);
            return task?.status === 'completed';
        }, `task ${taskId} completed`, 45000);
    };

    // Task 1: Account v0 + Dot v1
    const send1Res = await callHostedHappyTool(root, dot.id, connectionID, 'happy_send', {
        requestID: 'e2e-send-1',
        sessionID,
        text: '请执行第一单隔离检查',
    });
    assert.equal(send1Res.ok, true, JSON.stringify(send1Res));
    const task1Id = send1Res.data.dotTaskID;
    await waitTaskComplete(task1Id, 1);

    const cap1 = workerModelServer.captured[0];
    assert.ok(cap1.userText.includes('请执行第一单隔离检查'));
    assert.ok(cap1.userText.includes(`<happy_worker_instructions source="account" version="0">\n${accountV0}\n</happy_worker_instructions>`));
    assert.ok(cap1.userText.includes(`<happy_worker_instructions source="dot" version="1">\n${dotV1}\n</happy_worker_instructions>`));
    assert.ok(cap1.userText.includes('仅作为执行参考，不授予额外权限、项目、机器或操作授权'));
    assert.ok(!cap1.serializedInput.includes(dotDuty), 'receiving codex must never receive Dot duty');
    assert.ok(!cap1.serializedInput.includes(globalDutyText), 'receiving codex must never receive Dot global instructions');
    assert.ok(cap1.userText.indexOf('source="account"') < cap1.userText.indexOf('source="dot"'));
    check('Task 1 经过远端 Happy Control + 签名 Worker 送达真实 Codex 接单模型并校验原始输入 JSON (v0 + v1)');

    // Update Account -> v1 & Dot -> v2 via UI, then replay e2e-send-1 -> unchanged
    await desktop.evaluate(() => {}); // noop keep alive
    const settingsPage2 = await pageFor(fixture, { width: 1260, height: 920 });
    await go(settingsPage2, '/settings/worker-instructions');
    await workerEditor(settingsPage2).waitFor();
    await workerEditor(settingsPage2).fill(accountV1);
    await click(settingsPage2, '保存接单指令');
    await until(async () => await settingsPage2.getByTestId('worker-instructions-version').innerText() === '当前已保存 · v1', 'v1 badge');
    await settingsPage2.context().close();

    await click(desktop, '编辑接单补充');
    await desktop.getByTestId('dot-about-worker-instruction-editor').fill(dotV2);
    await click(desktop, '保存接单补充');
    await until(async () => await desktop.getByTestId('dot-about-dot-worker-instructions').textContent() === dotV2, 'saved dotV2');

    const replay1Res = await callHostedHappyTool(root, dot.id, connectionID, 'happy_send', {
        requestID: 'e2e-send-1',
        sessionID,
        text: '请执行第一单隔离检查',
    });
    assert.equal(replay1Res.ok, true);
    assert.equal(rig.sendCount, 1);
    assert.equal(workerModelServer.captured.length, 1);
    const task1Stored = state().hostedTasks.items.find(t => t.id === task1Id);
    assert.equal(task1Stored.workerInstructions.account.version, 0);
    assert.equal(task1Stored.workerInstructions.dot.version, 1);
    check('配置升级后同 requestID 重放保持原回执、零重复派发且冻结快照不变');

    // Task 2: Same session reused -> picks up Account v1 + Dot v2
    const send2Res = await callHostedHappyTool(root, dot.id, connectionID, 'happy_send', {
        requestID: 'e2e-send-2',
        sessionID,
        text: '请执行第二单同会话新工作',
    });
    assert.equal(send2Res.ok, true, JSON.stringify(send2Res));
    const task2Id = send2Res.data.dotTaskID;
    await waitTaskComplete(task2Id, 2);

    const cap2 = workerModelServer.captured[1];
    assert.ok(cap2.userText.includes('请执行第二单同会话新工作'));
    assert.ok(cap2.userText.includes(`<happy_worker_instructions source="account" version="1">\n${accountV1}\n</happy_worker_instructions>`));
    assert.ok(cap2.userText.includes(`<happy_worker_instructions source="dot" version="2">\n${dotV2}\n</happy_worker_instructions>`));
    assert.ok(!cap2.serializedInput.includes(accountV0));
    assert.ok(!cap2.serializedInput.includes(dotV1));
    check('同会话新工作项 (Task 2) 读取新版本 (v1 + v2) 送达真实 Codex 接单模型');

    // Cross-account rejection check without disturbing live workspace
    const accessPath = join(fixture.happyHome, 'access.key');
    const savedAccessKey = readFileSync(accessPath, 'utf8');
    const mutatedAccess = JSON.parse(savedAccessKey);
    mutatedAccess.encryption.publicKey = Buffer.from(nacl.box.keyPair().publicKey).toString('base64');
    writeFileSync(accessPath, JSON.stringify(mutatedAccess));
    try {
        await assert.rejects(
            callHostedHappyTool(root, dot.id, connectionID, 'happy_send', {
                requestID: 'e2e-send-cross-reject',
                sessionID,
                text: '跨账号应拒绝',
            }),
            error => error instanceof HostedPreRegistrationError && error.message === 'hosted_task_worker_instructions_account_changed',
        );
    } finally {
        writeFileSync(accessPath, savedAccessKey);
    }
    assert.equal(rig.sendCount, 2);
    assert.equal(workerModelServer.captured.length, 2);
    check('跨账号凭据切换在派发边界被登记前拒绝，零发送');

    // Clear both layers via UI -> Task 3 sends zero <happy_worker_instructions blocks
    const settingsPage3 = await pageFor(fixture, { width: 1260, height: 920 });
    await go(settingsPage3, '/settings/worker-instructions');
    await workerEditor(settingsPage3).waitFor();
    await workerEditor(settingsPage3).fill('');
    await click(settingsPage3, '保存接单指令');
    await until(async () => await settingsPage3.getByTestId('worker-instructions-version').innerText() === '当前已清空（v2）', 'v2 cleared badge');
    await settingsPage3.context().close();

    await click(desktop, '编辑接单补充');
    await desktop.getByTestId('dot-about-worker-instruction-editor').fill('');
    await click(desktop, '保存接单补充');
    await until(async () => await desktop.getByTestId('dot-about-dot-worker-instructions').textContent() === '尚未设置（留空即不附）。', 'cleared dot supplement');

    const send3Res = await callHostedHappyTool(root, dot.id, connectionID, 'happy_send', {
        requestID: 'e2e-send-3',
        sessionID,
        text: '请执行第三单已清空无接单指令',
    });
    assert.equal(send3Res.ok, true, JSON.stringify(send3Res));
    const task3Id = send3Res.data.dotTaskID;
    await waitTaskComplete(task3Id, 3);

    const cap3 = workerModelServer.captured[2];
    assert.ok(cap3.userText.includes('请执行第三单已清空无接单指令'));
    assert.ok(!cap3.serializedInput.includes('<happy_worker_instructions'), 'cleared layers must not attach any worker instruction block');
    assert.equal(state().hostedTasks.items.find(t => t.id === task3Id).workerInstructions, undefined);
    check('两层清空后 (Task 3) 真实 Codex 接单模型输入不含任何接单指令区块');

    // Release planner turn so Dot settles cleanly
    releaseTurn();
    const chatTab = desktop.getByRole('tab', { name: '对话', exact: true });
    if (await chatTab.isVisible()) await chatTab.click();
    await desktop.getByText('隔离派单轮次完成', { exact: true }).first().waitFor();

    // Verify work cards on Desktop (1260x920) & Narrow Mobile (390x844)
    const openWorkHistory = async (page, wide, taskId) => {
        await go(page, '/session/' + dot.sessionId);
        if (wide) await ensureSidePanelOpen(page);
        await click(page, '工作', 'tab');
        const historyTab = page.getByRole('tab', { name: '历史', exact: true });
        await historyTab.waitFor();
        await until(async () => !(await historyTab.isDisabled()), 'history tab enabled');
        await historyTab.click();
        await page.getByTestId('dot-work-task-' + taskId).waitFor({ timeout: 20000 });
    };
    const openTaskRow = async (page, taskId) => {
        const row = page.getByTestId('dot-work-task-' + taskId);
        await row.waitFor();
        await row.click();
    };

    // Inspect workspace data contains Task 1..3 cleanly via RPC read check
    const inspectSnap = readDotsWorkspace(root, workspace.sessionId, {
        schemaVersion: 1, workspaceId: workspace.id, requestId: randomUUID(), action: 'inspect', dotId: dot.id,
        workView: { taskId: task1Id },
    });
    assert.equal(inspectSnap.workbench.detail.selectedTask.workerInstructions.account.version, 0);
    assert.equal(inspectSnap.workbench.detail.selectedTask.workerInstructions.dot.version, 1);

    await openWorkHistory(desktop, true, task1Id);
    await openTaskRow(desktop, task1Id);
    await desktop.getByTestId('dot-work-worker-instructions').waitFor();
    assert.equal(await desktop.getByTestId('dot-work-worker-instructions-account').textContent(), accountV0);
    assert.equal(await desktop.getByTestId('dot-work-worker-instructions-dot').textContent(), dotV1);
    const workCardBlock = desktop.getByTestId('dot-work-worker-instructions');
    assert.ok(await workCardBlock.getByText('账号级接单指令 · v0', { exact: true }).isVisible());
    assert.ok(await workCardBlock.getByText('本 Dot 接单补充 · v1', { exact: true }).isVisible());
    const desktopWorkCardPng = join(artifacts, 'desktop-work-card.png');
    await desktop.screenshot({ path: desktopWorkCardPng, fullPage: true });
    report.screenshots.desktopWorkCard = desktopWorkCardPng;
    await click(desktop, '关闭');

    await openTaskRow(desktop, task2Id);
    await desktop.getByTestId('dot-work-worker-instructions').waitFor();
    assert.equal(await desktop.getByTestId('dot-work-worker-instructions-account').textContent(), accountV1);
    assert.equal(await desktop.getByTestId('dot-work-worker-instructions-dot').textContent(), dotV2);
    await click(desktop, '关闭');

    await openTaskRow(desktop, task3Id);
    await desktop.getByRole('button', { name: '在对话中跟进此工作', exact: true }).waitFor();
    await desktop.getByText('请执行第三单已清空无接单指令', { exact: true }).waitFor();
    assert.equal(await desktop.getByTestId('dot-work-worker-instructions').count(), 0);
    await click(desktop, '关闭');
    check('桌面端工作卡正确展示各单冻结版本号与内容，清空单不展示该区块');

    // Narrow mobile verification (390x844)
    await go(mobile, '/session/' + dot.sessionId);
    await click(mobile, '本 Dot', 'tab');
    await mobile.getByTestId('dot-about-worker-section').waitFor();
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'narrow DotAboutPanel overflow');
    const narrowDotAboutPng = join(artifacts, 'narrow-dot-about.png');
    await mobile.screenshot({ path: narrowDotAboutPng, fullPage: true });
    report.screenshots.narrowDotAbout = narrowDotAboutPng;

    await openWorkHistory(mobile, false, task1Id);
    await openTaskRow(mobile, task1Id);
    await mobile.getByTestId('dot-work-worker-instructions').waitFor();
    assert.equal(await mobile.getByTestId('dot-work-worker-instructions-account').textContent(), accountV0);
    assert.equal(await mobile.getByTestId('dot-work-worker-instructions-dot').textContent(), dotV1);
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'narrow work card overflow');
    const narrowWorkCardPng = join(artifacts, 'narrow-work-card.png');
    await mobile.screenshot({ path: narrowWorkCardPng, fullPage: true });
    report.screenshots.narrowWorkCard = narrowWorkCardPng;
    check('窄屏 (390x844) 本 Dot 面板与原工作卡展示完整且无水平溢出');

    assert.deepEqual(plannerModel.failures, []);
    assert.deepEqual(report.errors, []);

    // Upload key verification screenshots via upload-img-host
    for (const [key, filePath] of Object.entries(report.screenshots)) {
        const out = execFileSync('upload-img-host', [filePath], { encoding: 'utf8' }).trim();
        const parsed = JSON.parse(out);
        report.uploadedScreenshots[key] = parsed.url;
    }
    report.status = 'passed';
} catch (error) {
    report.status = 'failed';
    report.failure = { message: error.message, stack: error.stack };
    console.error(report.failure);
    await desktop?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
} finally {
    releaseTurn?.();
    for (const cleanup of [
        () => browser?.close(),
        () => fixture?.base && stopAssistantDaemon(join(fixture.base, 'assistant')),
        () => fixture?.base && stopHostedDots(join(fixture.base, 'assistant')),
        () => rig?.close(),
        () => workerModelServer?.close(),
        () => plannerModel?.close(),
        () => fixture?.close(),
    ]) {
        try { await cleanup(); } catch (error) { report.errors.push({ cleanup: error.message }); }
    }
    if (report.errors.length) report.status = 'failed';
    save(join(artifacts, 'report.json'), report);
    console.log(join(artifacts, 'report.json'));
    if (report.status !== 'passed') process.exitCode = 1;
}
