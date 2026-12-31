import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The only scripted component is the model's reply. Observe the real Codex
// Responses request after it assembles the native thread's context.
const happy = fileURLToPath(new URL('../../..', import.meta.url));
const testloop = resolve(process.env.TESTLOOP_E2E_REPO ?? join(happy, '../testLoop'));
const testloopDist = resolve(process.env.TESTLOOP_E2E_DIST ?? join(testloop, 'dist'));
const cli = join(happy, 'packages/happy-cli');
const artifacts = join(happy, '.e2e-artifacts/dot-global-instructions', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(artifacts, { recursive: true });
process.env.TESTLOOP_E2E_HAPPY_REPO = happy;
process.chdir(testloop);
const { json, save, startHappyTaskFixture, until } = await import(join(testloop, 'test/e2e/assistant-conversation-tasks-fixture.mjs'));
const { taskModel } = await import(join(testloop, 'test/fixtures/hosted-task-model.mjs'));
const { dotsWorkspaceCommandRPC, initializeDotsWorkspace } = await import(join(testloopDist, 'assistant-dots.js'));
const { configureDotRuntimeDefaults, dotRuntimeStatus, stopHostedDots } = await import(join(testloopDist, 'assistant-dot-runtime.js'));
const { readAssistantStore } = await import(join(testloopDist, 'assistant-store.js'));
const { assistantDaemonStatus, startAssistantDaemon, stopAssistantDaemon } = await import(join(testloopDist, 'assistant-daemon.js'));
const nacl = createRequire(join(happy, 'package.json'))('tweetnacl');
const lifecycle = join(cli, 'dist/codex/hostedDotLifecycle.cjs');
const report = { status: 'running', testloopDist, checks: [], modelInput: [], errors: [], expectedHttp: [] };
const check = label => { report.checks.push(label); console.log(label); };
const versionOne = '  隔离全局甲\n\n  保留原文缩进 ✨';
const versionTwo = '隔离全局乙\n  第二行保留空格';
const staleText = '隔离冲突草稿';
const foreignText = '第二账号自己的正文';
const duties = ['独立职责甲', '独立职责乙', '独立职责丙'];
const expected = new Map();
const kvPath = '/v1/kv/dots%3Aglobal-instructions';
const api = (token, path = kvPath, options = {}) => fetch(fixture.relayUrl + path, {
    ...options, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...options.headers },
});
async function stopFixtureDaemon(root) {
    try { await stopAssistantDaemon(root); }
    catch (error) {
        if (error.message !== 'assistant_daemon_stop_unconfirmed') throw error;
        await until(() => !assistantDaemonStatus(root).running, 'confirm slow scanner shutdown', 20000);
    }
}

let fixture, root, model, browser, desktop, releaseTurn;
const contexts = [];

try {
    fixture = await startHappyTaskFixture(artifacts, { standardEncryptionProfile: true, skipMachineCatalogDiscovery: true });
    root = join(fixture.base, 'assistant');
    const hold = new Promise(done => { releaseTurn = done; });
    model = await taskModel(fixture.base, '', async ({ text, input, message }) => {
        assert.ok(expected.has(text), 'unexpected native input: ' + text);
        const { duty, version, global, held } = expected.get(text);
        const developer = input.filter(item => item.role === 'developer')
            .flatMap(item => item.content.map(part => part.text ?? '')).join('\n');
        const snapshots = [...developer.matchAll(/<happy_dot_global_instructions version="(-?\d+)">\n([\s\S]*?)\n<\/happy_dot_global_instructions>/g)];
        assert.equal(snapshots.length, 1, 'native input contains only the current developer snapshot');
        assert.equal(Number(snapshots[0][1]), version, 'native input uses the latest version');
        assert.equal(snapshots[0][2], global || '（空，当前没有全局默认）', 'native input keeps exact text');
        assert.ok(developer.includes(duty), 'native input includes the current Dot duty');
        assert.ok(duties.filter(other => other !== duty).every(other => !developer.includes(other)), 'other Dot duties are absent');
        assert.match(developer, /仅采用当前职责和快照/);
        assert.match(developer, /本轮真实用户明确要求、本 Dot 的具体职责、账号全局默认/);
        assert.match(developer, /不能授权工具、推定用户要求派活或发起交办/);
        report.modelInput.push({ text, duty, version, global, historyVersions: snapshots.map(item => Number(item[1])) });
        if (held) await hold;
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
    const [beforeA, beforeB] = await Promise.all([ready(a), ready(b)]);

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
            localStorage.setItem('mmkv.default' + String.fromCharCode(92) + 'local-settings', JSON.stringify({ menuMode: 'developer' }));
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
                ? response.request().postDataJSON()?.mutations?.map(item => item.key) : undefined;
            if (response.status() === 404 && (path.toLowerCase() === kvPath.toLowerCase()
                || path.toLowerCase() === '/v1/kv/dots%3aworker-instructions')
                || keys?.length && keys.every(key => key === 'dots:global-instructions' || key.startsWith('session-attention-v1:'))) {
                report.expectedHttp.push({ path, status: response.status(), keys });
            } else if (response.status() >= 400) report.errors.push({ path, status: response.status() });
        });
        page.on('requestfailed', request => {
            const reason = request.failure()?.errorText;
            if (reason !== 'net::ERR_ABORTED') report.errors.push({ path: new URL(request.url()).pathname, reason });
        });
        return page;
    };
    const go = (page, path) => page.goto(fixture.webUrl + path, { waitUntil: 'domcontentloaded' });
    const editor = page => page.getByTestId('global-instructions-input');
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
    const saveText = async (page, text) => {
        await editor(page).fill(text);
        await click(page, '保存全局偏好');
        await page.getByTestId('dot-instruction-document').getByText('已保存', { exact: true }).waitFor();
        await click(page, '编辑全局偏好');
        assert.equal(await editor(page).inputValue(), text);
    };
    const enter = async (page, dot, text, version, global, held = false) => {
        expected.set(text, { duty: dot.instruction, version, global, held });
        await go(page, '/session/' + dot.sessionId);
        const composer = page.getByRole('textbox').last();
        await composer.fill(text);
        await composer.press('Enter');
        await until(() => {
            assert.deepEqual(model.failures, []);
            return report.modelInput.some(entry => entry.text === text);
        }, 'model got ' + text);
        if (!held) await page.getByText('核对完成 ' + text, { exact: true }).first().waitFor();
    };
    desktop = await pageFor(fixture, { width: 1260, height: 920 });
    const mobile = await pageFor(fixture, { width: 390, height: 844 });
    await enter(desktop, a, '初次读取空值', -1, '');
    await go(desktop, '/settings');
    await desktop.getByText('全局偏好', { exact: true }).click();
    await go(mobile, '/settings/global-instructions');
    await editor(mobile).waitFor();
    await editor(mobile).fill(staleText);
    await saveText(desktop, versionOne);
    await click(mobile, '保存全局偏好');
    await mobile.getByText('全局偏好已在别处修改，草稿已保留。请核对已保存版本。').waitFor();
    assert.equal(await editor(mobile).inputValue(), staleText);
    await mobile.screenshot({ path: join(artifacts, 'mobile-conflict.png') });
    assert.ok(report.expectedHttp.some(entry => entry.status === 409 && entry.keys?.includes('dots:global-instructions')));
    await mobile.reload({ waitUntil: 'domcontentloaded' });
    await editor(mobile).waitFor();
    assert.equal(await editor(mobile).inputValue(), versionOne);
    check('桌面设置保存原文，手机旧版本保存冲突且保留草稿');

    await enter(desktop, a, '甲读取版本一', 0, versionOne);
    await click(desktop, '本 Dot', 'tab');
    assert.equal(await desktop.getByTestId('dot-about-instruction').innerText(), duties[0]);
    await click(desktop, '编辑职责');
    assert.equal(await desktop.getByTestId('dot-about-instruction-editor').inputValue(), duties[0]);
    await click(desktop, '取消');
    await desktop.screenshot({ path: join(artifacts, 'desktop-dot-profile.png') });
    await click(desktop, '查看全局偏好');
    await desktop.getByTestId('dot-instruction-markdown').getByText(/隔离全局甲/).waitFor();
    await click(desktop, '编辑全局偏好');
    await editor(desktop).waitFor();
    assert.equal(await editor(desktop).inputValue(), versionOne);
    await enter(desktop, b, '乙读取版本一', 0, versionOne);
    assert.ok(beforeA.owner?.pid && beforeB.owner?.pid);
    assert.equal(runtime(a).owner?.pid, beforeA.owner.pid);
    assert.equal(runtime(b).owner?.pid, beforeB.owner.pid);
    const board = await pageFor(fixture, { width: 1260, height: 920 });
    await go(board, '/dots?workspace=' + workspace.sessionId);
    // Wait until the board has loaded and any queued completion cards are dismissible.
    await board.getByRole('button', { name: '管理 ' + a.name, exact: true }).waitFor();
    await click(board, '新建 Dot');
    await board.getByRole('textbox', { name: 'Dot 名称', exact: true }).fill('隔离丙');
    await board.getByLabel('对话模型', { exact: true }).selectOption(model.model);
    await click(board, '编辑Dot 长期职责');
    await board.getByTestId('dots-form-duty').fill(duties[2]);
    await click(board, '保存Dot 长期职责');
    await click(board, '创建 Dot');
    const c = await until(() => state().dots.items.find(dot => dot.name === '隔离丙'), 'created from the real board');
    await ready(c);
    await board.close();
    await enter(desktop, c, '丙首次读取版本一', 0, versionOne);
    check('同账号两个已有 Dot 和页面新建 Dot 都把原文和各自职责发送给模型');

    const [versionOneA, versionOneB] = await Promise.all([ready(a), ready(b)]);
    await enter(desktop, a, '甲在途版本一', 0, versionOne, true);
    assert.equal(runtime(a).threadId, versionOneA.threadId);
    await saveText(mobile, versionTwo);
    await go(mobile, '/session/' + b.sessionId);
    await click(mobile, '本 Dot', 'tab');
    await click(mobile, '查看全局偏好');
    await mobile.getByTestId('dot-instruction-markdown').getByText(/隔离全局乙/).waitFor();
    await click(mobile, '编辑全局偏好');
    releaseTurn();
    await desktop.getByText('核对完成 甲在途版本一', { exact: true }).first().waitFor();
    await enter(desktop, a, '甲下一轮读版本二', 1, versionTwo);
    await enter(desktop, b, '乙读取版本二', 1, versionTwo);
    const [versionTwoA, versionTwoB] = await Promise.all([ready(a), ready(b)]);
    assert.notEqual(versionTwoA.threadId, versionOneA.threadId);
    assert.notEqual(versionTwoB.threadId, versionOneB.threadId);
    assert.equal(versionTwoA.owner.pid, beforeA.owner.pid);
    assert.equal(versionTwoB.owner.pid, beforeB.owner.pid);
    check('运行中编辑后在途请求仍是版本一，原会话续接的新原生线程使用版本二');

    const secret = randomBytes(32), challenge = randomBytes(32), pair = nacl.sign.keyPair.fromSeed(secret);
    const auth = await api('', '/v1/auth', { method: 'POST', body: JSON.stringify({ publicKey: Buffer.from(pair.publicKey).toString('base64'),
        challenge: challenge.toString('base64'), signature: Buffer.from(nacl.sign.detached(challenge, pair.secretKey)).toString('base64') }) });
    assert.equal(auth.status, 200);
    const { token } = await auth.json();
    const profile = await api(fixture.token, '/v1/account/profile').then(response => response.json());
    assert.ok(profile.id);
    assert.equal((await api(token, kvPath + '?userId=' + profile.id)).status, 404);
    const foreign = await pageFor({ token, secret }, { width: 390, height: 844 });
    await go(foreign, '/settings/global-instructions');
    await editor(foreign).waitFor();
    assert.equal(await editor(foreign).inputValue(), '');
    await saveText(foreign, foreignText);
    const spoofed = await api(token, '/v1/kv?userId=' + profile.id, { method: 'POST', body: JSON.stringify({
        userId: profile.id, owner: profile.id, mutations: [{ key: 'dots:global-instructions', value: Buffer.from(JSON.stringify(foreignText)).toString('base64'), version: 0 }],
    }) });
    assert.equal(spoofed.status, 200);
    const current = await api(fixture.token).then(response => response.json());
    assert.equal(current.version, 1);
    assert.equal(JSON.parse(Buffer.from(current.value, 'base64')), versionTwo);
    assert.equal((await api('invalid')).status, 401);
    check('第二个已认证账号看不到第一份原文，伪造账号字段只影响自己的记录');

    await stopFixtureDaemon(root);
    await stopHostedDots(root);
    assert.equal((await startAssistantDaemon(root, 0.3)).reused, false);
    assert.equal((await ready(a)).threadId, versionTwoA.threadId);
    await enter(desktop, a, '甲重启读版本二', 1, versionTwo);
    await go(mobile, '/settings/global-instructions');
    await saveText(mobile, '');
    await enter(desktop, a, '甲清空后的下一轮', 2, '');
    await enter(desktop, b, '乙清空后的下一轮', 2, '');
    await enter(desktop, c, '丙清空后的下一轮', 2, '');
    await go(mobile, '/settings/global-instructions');
    await editor(mobile).waitFor();
    assert.equal(await editor(mobile).inputValue(), '');
    check('producer 重启读回版本二，清空在三个长线程中撤销历史全局默认');
    assert.deepEqual(model.failures, []);
    assert.deepEqual(report.errors, []);
    report.status = 'passed';
} catch (error) {
    report.status = 'failed';
    report.failure = { message: error.message, stack: error.stack };
    console.error(report.failure);
    await desktop?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
} finally {
    releaseTurn?.();
    for (const cleanup of [...contexts.map(context => () => context.close()), () => browser?.close(),
        () => root && stopFixtureDaemon(root), () => root && stopHostedDots(root),
        () => model?.close(), () => fixture?.close()]) {
        try { await cleanup(); } catch (error) { report.errors.push({ cleanup: error.message }); }
    }
    if (report.errors.length) report.status = 'failed';
    save(join(artifacts, 'report.json'), report);
    console.log(join(artifacts, 'report.json'));
    if (report.status !== 'passed') process.exitCode = 1;
}
