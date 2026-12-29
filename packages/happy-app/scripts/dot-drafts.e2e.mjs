import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The only scripted component is the model's reply. Observe the real Codex
// Responses request after it assembles the native thread's context.
const happy = fileURLToPath(new URL('../../..', import.meta.url));
const testloop = resolve(process.env.TESTLOOP_E2E_REPO ?? join(happy, '../testLoop'));
const testloopDist = resolve(process.env.TESTLOOP_E2E_DIST ?? join(testloop, 'dist'));
const cli = join(happy, 'packages/happy-cli');
const artifacts = join(happy, '.e2e-artifacts/dot-drafts', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(artifacts, { recursive: true });
process.env.TESTLOOP_E2E_HAPPY_REPO = happy;
process.chdir(testloop);
const { json, save, startHappyTaskFixture, until } = await import(join(testloop, 'test/e2e/assistant-conversation-tasks-fixture.mjs'));
const { taskModel } = await import(join(testloop, 'test/fixtures/hosted-task-model.mjs'));
const { dotsWorkspaceCommandRPC, initializeDotsWorkspace } = await import(join(testloopDist, 'assistant-dots.js'));
const { configureDotRuntimeDefaults, dotRuntimeStatus, stopHostedDots } = await import(join(testloopDist, 'assistant-dot-runtime.js'));
const { readAssistantStore } = await import(join(testloopDist, 'assistant-store.js'));
const { startAssistantDaemon, stopAssistantDaemon } = await import(join(testloopDist, 'assistant-daemon.js'));
const nacl = createRequire(join(happy, 'package.json'))('tweetnacl');
const lifecycle = join(cli, 'dist/codex/hostedDotLifecycle.cjs');
const report = { status: 'running', testloopDist, checks: [], modelInput: [], errors: [], expectedHttp: [] };
const check = label => { report.checks.push(label); console.log(label); };
const duties = ['独立职责甲', '独立职责乙', '独立职责丙'];
const kvPath = '/v1/kv/dots%3Aglobal-instructions';
const api = (token, path = kvPath, options = {}) => fetch(fixture.relayUrl + path, {
    ...options, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...options.headers },
});
let fixture, root, model, browser, desktop;
const contexts = [];
const offline = new Set();
const marker = '风车样稿';
console.log(artifacts);

try {
    fixture = await startHappyTaskFixture(artifacts, { standardEncryptionProfile: true, skipMachineCatalogDiscovery: true });
    root = join(fixture.base, 'assistant');
    model = await taskModel(fixture.base, '', async ({ text, input, message }) => {
        assert.ok(!JSON.stringify(input).includes(marker), 'unsent draft leaked to model');
        assert.ok(['发送甲', '发送乙', '发送丙'].includes(text), 'unexpected model request');
        report.modelInput.push(text);
        return message('核对完成 ' + text);
    });
    const catalog = json(join(fixture.base, 'models.json'));
    catalog.models[0].supported_reasoning_levels = [{ effort: 'low', description: 'Fixture' }];
    save(join(fixture.base, 'models.json'), catalog);
    await initializeDotsWorkspace(root, { requestId: randomUUID(), happyHome: fixture.happyHome, conversation: {
        planner: { kind: 'codex', executable: 'codex', globalArgs: [], runArgs: [], executionProfile: 'local-unattended', timeoutSeconds: 30 },
        templates: [{ id: 'draft', title: '草稿', description: '隔离测试', kind: 'draft', format: 'markdown' }],
    } });
    const state = () => readAssistantStore(root);
    const workspace = state().dots.workspace;
    save(join(root, 'hosted-models.json'), [{ code: model.model, value: '隔离模型', thinkingLevels: ['low'], defaultThinkingLevel: 'low' }]);
    configureDotRuntimeDefaults(root, { workspaceId: workspace.id, defaults: {
        runtime: { kind: 'happy-codex-hosted-v1', executable: process.execPath, entrypoint: join(cli, 'bin/happy-hosted-dot.mjs'),
            lifecycle: { mode: 'happy-module-v1', module: lifecycle }, args: model.args, provider: model.provider,
            providerConfig: model.providerConfig, model: model.model, effort: 'low', environment: [] },
        codexHomeRoot: join(fixture.base, 'codex'),
    } });
    for (const [index, name] of ['隔离甲', '隔离乙'].entries()) {
        const created = await dotsWorkspaceCommandRPC(root, workspace.sessionId, { schemaVersion: 1, workspaceId: workspace.id,
            command: { schemaVersion: 1, action: 'create', requestId: randomUUID(), name, instruction: duties[index],
                settings: { agent: 'codex', model: model.model, effort: 'low' } },
        });
        assert.equal(created.data?.status, 'applied', JSON.stringify(created));
    }
    await startAssistantDaemon(root, 0.3);
    const runtime = dot => {
        try { return dotRuntimeStatus(root, dot.id); }
        catch (error) {
            if (!['hosted_storage_file_changed', 'hosted_storage_file_invalid', 'hosted_storage_migration_incomplete'].includes(error.message)) throw error;
        }
    };
    const [a, b] = state().dots.items;
    const ready = dot => until(() => {
        const status = runtime(dot);
        return status?.status === 'ready' && status;
    }, 'ready ' + dot.name);
    await Promise.all([ready(a), ready(b)]);

    const cdp = process.env.HAPPY_E2E_BROWSER_CDP;
    browser = cdp ? await fixture.chromium.connectOverCDP(cdp) : await fixture.chromium.launch({
        headless: true, args: ['--no-sandbox', '--disable-gpu'],
        ...(process.env.HAPPY_E2E_BROWSER ? { executablePath: process.env.HAPPY_E2E_BROWSER } : {}),
    });
    const pageFor = async (account, viewport) => {
        const context = await browser.newContext({ viewport, locale: 'zh-CN' });
        contexts.push(context);
        await context.addInitScript(({ relayUrl, token, secret }) => {
            const config = { serverUrl: relayUrl, disableAnalytics: true };
            Object.defineProperty(window, '__HAPPY_CONFIG__', { get: () => config, set: () => {} });
            localStorage.setItem('auth_credentials', sessionStorage.getItem('testAccount') ?? JSON.stringify({ token, secret }));
        }, { relayUrl: fixture.relayUrl, token: account.token, secret: Buffer.from(account.secret).toString('base64url') });
        const page = await context.newPage();
        page.on('pageerror', error => report.errors.push({ page: error.message }));
        page.on('console', message => {
            if (message.text().includes(marker)) report.errors.push('draft in console');
            if (message.type() !== 'error') return;
            if (offline.has(page) && message.text().includes('net::ERR_INTERNET_DISCONNECTED')) {
                report.expectedHttp.push({ offline: true });
                return;
            }
            if (message.location().url.startsWith(fixture.relayUrl) && /status of (404|409|413|503)/.test(message.text())) return;
            report.errors.push({ console: message.text(), width: viewport.width, stage: report.checks.length });
        });
        page.on('response', response => {
            const path = new URL(response.url()).pathname;
            const keys = response.status() === 409 && path === '/v1/kv'
                ? response.request().postDataJSON()?.mutations?.map(item => item.key) : undefined;
            if ([413,503].includes(response.status()) && path === '/v3/sessions/' + a.sessionId + '/messages' || response.status() === 404 && (path.toLowerCase() === kvPath.toLowerCase()
                || path.toLowerCase() === '/v1/kv/dots%3aworker-instructions')
                || keys?.length && keys.every(key => key.startsWith('dot-draft-v1:') || key.startsWith('session-attention-v1:'))) {
                report.expectedHttp.push({ path, status: response.status(), keys });
            } else if (response.status() >= 400) report.errors.push({ path, status: response.status() });
        });
        page.on('requestfailed', request => {
            const reason = request.failure()?.errorText;
            if (offline.has(page) && reason === 'net::ERR_INTERNET_DISCONNECTED') return;
            if (reason !== 'net::ERR_ABORTED') report.errors.push({ path: new URL(request.url()).pathname, reason });
        });
        return page;
    };
    const go = (page, path) => page.goto(fixture.webUrl + path, { waitUntil: 'domcontentloaded' });
    const input = page => page.getByRole('textbox').last();
    const value = (page, text) => until(async () => await input(page).inputValue({ timeout: 25000 }) === text, 'draft value', 15000);
    const open = async (page, dot) => {
        await go(page, '/session/' + dot.sessionId);
        await input(page).waitFor({timeout: 65000});
    };
    desktop = await pageFor(fixture, { width: 1260, height: 920 });
    const mobile = await pageFor(fixture, { width: 390, height: 844 });
    await Promise.all([open(desktop, a), open(mobile, a)]);
    const group = desktop.getByTestId('testloop-dots-group').first();
    const rows = () => group.getByRole('button').evaluateAll(els => els.map(e => [e.getAttribute('aria-label'), e.offsetHeight]));
    const before = await rows();
    assert.equal(before.length, 3);
    report.rows = before;
    const first = marker + '  检查排版\n整理第二页';
    await input(mobile).fill(first);
    await value(desktop, first);
    await group.getByText('[草稿] 风车样稿 检查排版 整理第二页', { exact: true }).waitFor();
    assert.deepEqual(await rows(), before);
    assert.equal(await group.getByText('工作台入口', {exact:true}).count(), 1);
    await group.screenshot({ path: join(artifacts, 'list.png') });
    await input(desktop).fill(first + '。');
    await value(mobile, first + '。');
    let resume, held = false;
    const suspended = new Promise(resolve => { resume = resolve; });
    const pauseDrafts = async route => {
        if (route.request().postDataJSON()?.keys?.some(key => key.startsWith('dot-draft-v1:'))) {
            held = true;
            await suspended;
        }
        await route.continue();
    };
    await mobile.route('**/v1/kv/bulk', pauseDrafts);
    try {
        await mobile.reload({waitUntil:'domcontentloaded'});
        await until(() => held, 'held draft pull');
        await value(mobile, first + '。');
    } finally {
        const resumed = mobile.waitForResponse(response => response.url().endsWith('/v1/kv/bulk')
            && response.request().postDataJSON()?.keys?.some(key => key.startsWith('dot-draft-v1:')));
        resume();
        await resumed;
        await mobile.unroute('**/v1/kv/bulk', pauseDrafts);
    }
    check('手机视口与桌面双向同步、刷新恢复、摘要及行高顺序');
    await Promise.all([input(mobile).fill('早晨提纲'), input(desktop).fill('晚间提纲')]);
    const keep = page => page.getByRole('button', {name: '保留本机'});
    const loser = await until(async () => await keep(mobile).isVisible() ? mobile : await keep(desktop).isVisible() ? desktop : null, 'conflict', 12000);
    await value(mobile, '早晨提纲');
    await value(desktop, '晚间提纲');
    // Capture only the choice and fictional input, excluding the host and work path.
    const box = await keep(loser).boundingBox();
    const viewport = loser.viewportSize();
    const top = Math.floor(box.y - 26);
    await loser.screenshot({path: join(artifacts, 'conflict.png'), clip: {
        x: Math.max(0, Math.floor(box.x - 12)), y: top, width: Math.min(viewport.width, 375), height: viewport.height - top,
    }});
    await keep(loser).click();
    await value(loser === mobile ? desktop : mobile, loser === mobile ? '早晨提纲' : '晚间提纲');
    check('并发保留双方并选择本机');
    await input(desktop).fill('发送甲');
    await value(mobile, '发送甲');
    offline.add(mobile);
    await mobile.context().setOffline(true);
    await desktop.waitForTimeout(1000);
    await input(desktop).press('Enter');
    await value(desktop, '');
    await until(() => report.modelInput.includes('发送甲'), 'first model call');
    await mobile.context().setOffline(false);
    // Chrome can report the failed socket handshake after setOffline(false).
    await value(mobile, '');
    offline.delete(mobile);
    check('离线期间另一端发送，重连清空');
    const post = '**/v3/sessions/' + a.sessionId + '/messages';
    const delayAck = async (text, action) => {
        await input(desktop).fill(text);
        await value(mobile, text);
        let start, release;
        const started = new Promise(resolve => { start = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const intercept = async route => {
            if (route.request().method() !== 'POST') return route.continue();
            start();
            await gate;
            await route.continue();
        };
        await desktop.route(post, intercept);
        await input(desktop).press('Enter');
        try {
            await until(() => Promise.race([started.then(() => true), desktop.waitForTimeout(100).then(() => false)]), 'pending POST', 5000);
            await action();
        } finally { release(); }
        await until(() => report.modelInput.includes(text), 'confirmed delivery');
        await desktop.unroute(post, intercept);
    };
    await delayAck('发送乙', () => input(desktop).fill(marker + '续写'));
    await value(mobile, marker + '续写');
    await value(desktop, marker + '续写');
    await delayAck('发送丙', async () => {
        await group.getByRole('button', {name:b.name, exact:true}).click();
        await desktop.waitForURL('**/session/' + b.sessionId);
    });
    await value(mobile, '');
    await value(desktop, '');
    await until(async () => (await group.getByText('Dot 专属对话', {exact:true}).count()) === 2, 'empty subtitles');
    check('发送中继续输入保留，切走后确认清空');
    let failures = 0;
    await mobile.route(post, async route => {
        if (route.request().method() !== 'POST') return route.continue();
        if (++failures === 1) return route.fulfill({status:503, json:{error:'temporarily unavailable'}});
        if (failures > 2) return route.continue();
        assert.equal(await input(mobile).inputValue(), marker + '超限');
        await route.fulfill({status:413, json:{error:'too large'}});
    });
    await input(mobile).fill(marker + '超限');
    await input(mobile).press('Enter');
    await until(() => report.expectedHttp.some(e => e.status === 413), 'injected 413', 5000);
    await mobile.waitForTimeout(1500);
    await value(mobile, marker + '超限');
    await open(desktop, a);
    await value(desktop, marker + '超限');
    assert.ok(report.expectedHttp.some(e => e.status === 503));
    check('注入 503 重试和 413 超限后两端保留');
    const secret = randomBytes(32), challenge = randomBytes(32), pair = nacl.sign.keyPair.fromSeed(secret);
    const auth = await api('', '/v1/auth', { method: 'POST', body: JSON.stringify({ publicKey: Buffer.from(pair.publicKey).toString('base64'),
        challenge: challenge.toString('base64'), signature: Buffer.from(nacl.sign.detached(challenge, pair.secretKey)).toString('base64') }) });
    assert.equal(auth.status, 200);
    const { token } = await auth.json();
    const key = 'dot-draft-v1:' + a.id + ':' + a.sessionId;
    const read = async token => (await api(token, '/v1/kv/bulk', {method:'POST',body:JSON.stringify({keys:[key]})})).json();
    assert.equal((await read(fixture.token)).values.length,1);
    assert.deepEqual((await read(token)).values, []);
    await go(desktop, '/settings/account');
    await desktop.evaluate(auth => sessionStorage.setItem('testAccount', JSON.stringify(auth)), {token, secret: secret.toString('base64url')});
    await desktop.getByText('登出', {exact:true}).first().click({timeout:8000});
    await desktop.getByText('您确定要登出吗？请确保您已备份密钥！').waitFor({timeout:5000});
    await Promise.all([desktop.waitForEvent('domcontentloaded', {timeout:10000}), desktop.getByText('登出',{exact:true}).last().click()]);
    await go(desktop, '/');
    await desktop.waitForTimeout(2000);
    assert.equal(await desktop.evaluate(() => JSON.parse(localStorage.auth_credentials).token === JSON.parse(sessionStorage.testAccount).token),true);
    assert.ok(!await desktop.evaluate(marker => document.body.innerText.includes(marker) || JSON.stringify(localStorage).includes(marker), marker));
    check('同一浏览器退出后切入第二账号');
    const cleared = await dotsWorkspaceCommandRPC(root, workspace.sessionId, {schemaVersion:1,workspaceId:workspace.id,
        command:{schemaVersion:1,action:'clear',requestId:randomUUID(),dotId:a.id}});
    assert.equal(cleared.data?.status, 'applied');
    const replacement = await until(() => state().dots.items.find(dot => dot.id === a.id && dot.sessionId !== a.sessionId), 'replaced');
    await ready(replacement);
    await open(mobile, replacement);
    await value(mobile, '');
    check('第二账号 KV 隔离，清空对话更换 session');
    for (const dir of [artifacts, root, fixture.happyHome]) {
        for (const file of readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.log'))) {
            assert.ok(!readFileSync(join(dir, file), 'utf8').includes(marker), 'marker in ' + file);
        }
    }
    assert.deepEqual(model.failures, []);
    assert.deepEqual(report.modelInput, ['发送甲','发送乙','发送丙']);
    check('模型请求和夹具日志无未发送标记');
    assert.deepEqual(report.errors, []);
    report.status = 'passed';
} catch (error) {
    report.status = 'failed';
    report.failure = { message: error.message, stack: error.stack };
    console.error(report.failure);
    await desktop?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
} finally {
    for (const cleanup of [...contexts.map(context => () => context.close()), () => browser?.close(),
        () => root && stopAssistantDaemon(root), () => root && stopHostedDots(root),
        () => model?.close(), () => fixture?.close()]) {
        try { await cleanup(); } catch (error) { report.errors.push({ cleanup: error.message }); }
    }
    if (report.errors.length) report.status = 'failed';
    save(join(artifacts, 'report.json'), report);
    fixture?.finishRuntime(report);
    console.log(join(artifacts, 'report.json'));
    if (report.status !== 'passed') process.exitCode = 1;
}
