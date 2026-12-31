import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import httpProxy from 'http-proxy';
import { createGateway } from '../../happy-agent/src/automation/rest/gateway.ts';
import { methods } from '../../happy-agent/src/automation/control.ts';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const happy = fileURLToPath(new URL('../../..', import.meta.url));
const testloop = resolve(process.env.TESTLOOP_E2E_REPO ?? join(happy, '../testLoop'));
const testloopDist = resolve(process.env.TESTLOOP_E2E_DIST ?? join(testloop, 'dist'));
const cli = join(happy, 'packages/happy-cli');
const artifacts = join(happy, '.e2e-artifacts/dot-about', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(artifacts, { recursive: true });
process.env.TESTLOOP_E2E_HAPPY_REPO = happy;
process.chdir(testloop);
const { json, save, startHappyTaskFixture, until, openFixtureBrowser, fixtureContext } = await import(join(testloop, 'test/e2e/assistant-conversation-tasks-fixture.mjs'));
const { taskModel } = await import(join(testloop, 'test/fixtures/hosted-task-model.mjs'));
const { dotsWorkspaceCommandRPC, initializeDotsWorkspace } = await import(join(testloopDist, 'assistant-dots.js'));
const { configureDotRuntimeDefaults, dotRuntimeStatus, stopHostedDots } = await import(join(testloopDist, 'assistant-dot-runtime.js'));
const { readAssistantStore, mutateAssistantStore } = await import(join(testloopDist, 'assistant-store.js'));
const { startAssistantDaemon, stopAssistantDaemon } = await import(join(testloopDist, 'assistant-daemon.js'));
const lifecycle = join(cli, 'dist/codex/hostedDotLifecycle.cjs');
const report = { status: 'running', testloopDist, checks: [], errors: [], expectedHttp: [] };
const check = label => { report.checks.push(label); console.log(label); };
let fixture, root, model, browser, page, server, gateway;
const contexts = [];
console.log(artifacts);

try {
    fixture = await startHappyTaskFixture(artifacts, { standardEncryptionProfile: true, skipMachineCatalogDiscovery: true });
    // Only the Web bundle may come from a live entry. Auth and data stay isolated.
    const live = process.env.HAPPY_ABOUT_WEB;
    if (live) {
        assert.ok(['http://localhost:8989', 'https://szsp.suitbim.com.cn:7100/happy', 'https://desktop-8ut4p0p.taild92624.ts.net/happy'].includes(live));
        fixture.webUrl = live;
    }
    report.web = fixture.webUrl;
    // Use one loopback origin for the isolated workspace's Relay and Control.
    // Register a deliberately offline machine so a dispatch can never escape this fixture.
    const proxy = httpProxy.createProxyServer();
    let control;
    server = createServer((req, res) => proxy.web(req, res, {
        target: req.url.startsWith('/happy-control/') ? control : fixture.relayUrl,
    }, () => { res.writeHead(502); res.end(); }));
    server.on('upgrade', (req, socket, head) => proxy.ws(req, socket, head, { target: fixture.relayUrl }, () => socket.destroy()));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const profile = await fetch(fixture.relayUrl + '/v1/account/profile', { headers: { Authorization: 'Bearer ' + fixture.token } });
    assert.ok(profile.ok);
    const userID = String((await profile.json()).id);
    const key = () => generateKeyPairSync('ed25519').publicKey.export({type:'spki', format:'pem'}).toString();
    const directory = join(fixture.base, 'control-state');
    mkdirSync(directory, {mode: 0o700});
    gateway = createGateway({
        directory, origin, clients: [{ id: 'editor', name: 'Fixture', userID, publicKey: key() }],
        workers: [{ id: 'offline', name: '测试工作站', userID, machineID: 'demo', publicKey: key(), projects: [], methods: [...methods], protocol: 1 }],
        verifyOwner: async authorization => {
            if (authorization !== 'Bearer ' + fixture.token) throw Error('unauthorized');
            return userID;
        },
        audit: () => {},
    });
    control = await gateway.app.listen({host:'127.0.0.1', port:0});
    const keyPath = join(fixture.happyHome, 'access.key');
    save(keyPath, { ...json(keyPath), serverUrl: origin });
    root = join(fixture.base, 'assistant');
    model = await taskModel(fixture.base, '', async ({ text, message }) => message('收到 ' + text));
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
    const created = await dotsWorkspaceCommandRPC(root, workspace.sessionId, { schemaVersion: 1, workspaceId: workspace.id,
        command: { schemaVersion: 1, action: 'create', requestId: randomUUID(), name: '验收助理', instruction: '整理验收材料',
            settings: { agent: 'codex', model: model.model, effort: 'low' } },
    });
    assert.equal(created.data?.status, 'applied');
    const policy = process.argv.includes('--model-policy');
    const legacy = { agent: 'codex', effort: 'xhigh' };
    if (policy) mutateAssistantStore(root, state => {
        const [item] = state.dots.items;
        item.dispatchDefaults = legacy;
        item.dispatchByMachine = [{ machineID: 'demo', defaults: { agent: 'codex', model: 'retired' } }];
        item.dispatchModelPolicy = { automatic: true, fixed: [] };
    });
    await startAssistantDaemon(root, 0.3);
    const [dot] = state().dots.items;
    await until(() => {
        try { return dotRuntimeStatus(root, dot.id)?.status === 'ready'; }
        catch (error) {
            if (!['hosted_storage_file_changed', 'hosted_storage_file_invalid', 'hosted_storage_migration_incomplete'].includes(error.message)) throw error;
        }
    }, 'Dot ready');
    browser = await openFixtureBrowser(fixture.chromium);
    const duty = '# 交付检查\n按优先级整理验收材料，列出需要复核的改动。\n\n' +
        Array.from({length: 42}, (_, i) => '## 第 ' + (i+1) + ' 项\n- 复核 **测试结果**，记录范围和限制。\n- 保留必要证据。\n').join('\n');
    const worker = '## 执行要求\n' + '优先验证本地结果，标明未验证项。\n'.repeat(94);
    for (const width of [1360, 375]) {
        const mobile = width < 720;
        const viewport = { width, height: mobile ? 812 : 900 };
        const context = await fixtureContext(browser, fixture, { viewport, locale: 'zh-CN', colorScheme: mobile ? 'dark' : 'light' });
        contexts.push(context);
        page = await context.newPage();
        if (live?.startsWith('https:')) {
            const cdp = await context.newCDPSession(page);
            await cdp.send('Browser.grantPermissions', {
                permissions: ['localNetworkAccess', 'loopbackNetwork'], origin: new URL(live).origin,
                browserContextId: (await cdp.send('Target.getTargetInfo')).targetInfo.browserContextId,
            });
        }
        page.setDefaultTimeout(15000);
        page.on('pageerror', e => report.errors.push({page: e.message}));
        page.on('console', m => {
            if (m.type() !== 'error') return;
            if (m.location().url.startsWith(fixture.relayUrl + '/v1/kv/') && m.text().includes('404')) return;
            report.errors.push({console: m.text().slice(0, 240)});
        });
        page.on('response', r => {
            if (r.status() < 400) return;
            const path = new URL(r.url()).pathname;
            if (r.status() === 404 && /^\/v1\/kv\/dots%3a(global|worker)-instructions$/i.test(path)) report.expectedHttp.push(path);
            else report.errors.push({path, status: r.status()});
        });
        const id = name => page.getByTestId(name);
        const button = name => page.getByRole('button', { name, exact: true });
        const click = name => button(name).click();
        const document = id('dot-instruction-document');
        const open = async () => {
            await page.goto(fixture.webUrl + '/session/' + dot.sessionId, {waitUntil: 'domcontentloaded', timeout: 75000});
            const tab = page.getByRole('tab', { name: '本 Dot', exact: true });
            const expand = button('展开工作栏');
            await tab.or(expand).first().waitFor({timeout: 65000});
            if (await expand.isVisible()) await expand.click();
            await tab.click();
            await id('dot-about-panel').waitFor();
        };
        await open();
        if (policy) {
            const verify = async automatic => {
                await id(automatic ? 'dot-auto-model-options' : 'dot-fixed-model-options').waitFor();
                assert.doesNotMatch(await id('dot-about-panel').innerText(), /旧模型与强度|在 Agents 核对|如需沿用|xhigh|retired/);
                const [saved] = state().dots.items;
                assert.equal(saved.dispatchModelPolicy.automatic, automatic);
                assert.deepEqual(saved.dispatchModelPolicy.fixed, []);
                assert.deepEqual(saved.dispatchDefaults, legacy);
                assert.equal(saved.dispatchByMachine[0].defaults.model, 'retired');
                assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
            };
            await verify(true);
            for (const automatic of [false, true]) {
                await id('dot-auto-model').click();
                await verify(automatic);
                await open();
                await verify(automatic);
            }
            await id('dot-about-panel').screenshot({ path: join(artifacts, width + '-policy.png') });
            check(width + ' 自动和手动保存重进，旧共用和机器偏好保留且未启用');
            await context.close();
            contexts.pop();
            continue;
        }
        assert.equal(await button('执行机器与模型').count(), 0);
        assert.equal(await id('dot-about-worker-section').count(), 0);
        await page.goto(fixture.webUrl + '/settings/menu', {waitUntil:'domcontentloaded'});
        await id('menu-mode-developer').click();
        await open();
        await id('dot-about-worker-section').waitFor();
        check(width + ' 简洁版、开发版与本 Dot');
        if (process.argv.includes('--references')) {
            const plan = async command => {
                const result = await dotsWorkspaceCommandRPC(root, workspace.sessionId, {
                    schemaVersion: 1, action: 'plan', workspaceId: workspace.id, dotId: dot.id,
                    dotSessionId: dot.sessionId, requestId: randomUUID(), command,
                });
                assert.equal(result.ok, true, result.error);
                return result.data.id;
            };
            const { readDotWorkerInstructions, readDotGlobalInstructions } = await import('@slopus/happy-wire');
            const title = '部署服务器清单';
            const label = '〔' + title + '〕';
            const add = (body, scope = 'global') => plan({ operation: 'create', scope, title, body });
            const a = await add('隔离主机甲');
            const token = (id, scope = 'global') => '[[随记:' + scope + ':' + id + ']]';
            const markdown = id('dot-instruction-markdown');
            const link = name => markdown.getByRole('link', { name: '预览随记：' + name, exact: true });
            const editor = id('worker-instructions-input');
            const heading = '## 发布检查' + (mobile ? '（窄屏）' : '（桌面）') + '\n';
            const head = heading + '- 部署前查阅';
            const tail = '，再核对环境。';
            const original = await readDotWorkerInstructions(fixture.relayUrl, fixture.token);
            await click('查看通用执行要求');
            await click('编辑通用执行要求');
            await editor.fill(head + tail);
            await editor.evaluate((node, pos) => node.setSelectionRange(pos, pos), head.length);
            await click('引用随记');
            await button('选择随记：' + title).first().click();
            await until(async () => await editor.inputValue() === head + label + tail, 'insert at caret');
            assert.equal(await editor.evaluate(node => node.selectionStart), head.length + label.length);
            await editor.press('Backspace');
            assert.equal(await editor.inputValue(), head + tail);
            const b = await add('隔离主机乙');
            const raw = head + token(a) + tail + '\n- 复核' + token(b) + token(a);
            const display = head + label + tail + '\n- 复核' + label + label;
            await editor.fill(raw);
            await until(async () => await editor.inputValue() === display, 'titles replace tokens');
            await editor.evaluate((node, pos) => node.setSelectionRange(pos, pos), display.length - 2 * label.length);
            await editor.press('Delete');
            assert.equal(await editor.inputValue(), display.slice(0, -label.length));
            await click('Markdown 预览');
            await link(title).nth(1).click();
            await document.getByText('隔离主机甲', {exact:true}).waitFor();
            await click('编辑原文');
            await editor.fill(raw);
            await until(async () => await editor.inputValue() === display, 'same names');
            assert.equal(await document.getByRole('button', {name:/移除随记|预览随记/}).count(), 0);
            assert.equal(await editor.evaluate(node => getComputedStyle(node).outlineStyle), 'none');
            await document.screenshot({animations:'disabled', path: join(artifacts, width + '-editor.png')});
            await click('Markdown 预览');
            await link(title).nth(1).click();
            await document.getByText('隔离主机乙', {exact:true}).waitFor();
            await click('关闭随记预览');
            await click('取消');
            await click('放弃修改');
            assert.deepEqual(await readDotWorkerInstructions(fixture.relayUrl, fixture.token), original);
            await click('编辑通用执行要求');
            await editor.fill(raw);
            await click('保存通用执行要求');
            await link(title).nth(2).waitFor();
            await click('关闭全文');
            await open();
            await click('查看通用执行要求');
            await link(title).nth(2).waitFor();
            assert.equal((await readDotWorkerInstructions(fixture.relayUrl, fixture.token)).text, raw);
            assert.equal(await document.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
            await document.screenshot({animations:'disabled', path: join(artifacts, width + '-read.png')});
            await plan({operation:'update', id:a, revision:1, changes:{title:'新标题 *[甲]*', body:'已更新的正文'}});
            await link(title).first().click();
            await document.getByText('已更新的正文', {exact:true}).waitFor();
            await click('关闭随记预览');
            await plan({operation:'delete', id:b, revision:1});
            await link(title).click();
            await link('随记不可用').waitFor();
            await click('编辑通用执行要求');
            await editor.press('Control+End');
            await page.keyboard.insertText('补充');
            await click('保存通用执行要求');
            await link('随记不可用').waitFor();
            assert.equal((await readDotWorkerInstructions(fixture.relayUrl, fixture.token)).text, raw + '补充');
            await click('关闭全文');
            check(width + ' 光标插入、整体删除、同名重复、预览、取消、保存重开、改名和失效原文');
            const local = token(await add('仅本 Dot', 'dot'), 'dot');
            await click('查看全局偏好');
            await click('编辑全局偏好');
            await id('global-instructions-input').fill(local);
            assert.ok(await button('保存全局偏好').isDisabled());
            await id('global-instructions-input').fill(heading + token(a));
            await click('保存全局偏好');
            await link('新标题 *[甲]*').waitFor();
            assert.equal((await readDotGlobalInstructions(fixture.relayUrl, fixture.token)).text, heading + token(a));
            await click('关闭全文');
            await click('编辑职责');
            await id('dot-about-instruction-editor').fill(heading + local);
            await click('Markdown 预览');
            await link(title).click();
            await document.getByText('仅本 Dot', {exact:true}).waitFor();
            await click('保存职责');
            await click('关闭全文');
            await until(() => state().dots.items[0].instruction === heading + local, 'stored duty');
            await open();
            await click('查看完整职责');
            await link(title).waitFor();
            await click('关闭全文');
            check(width + ' 全局偏好限制与职责私有引用保存回读');
            if (mobile) await page.getByRole('tab', {name:'对话', exact:true}).click();
            const composer = page.getByTestId('dot-conversation').getByRole('textbox').last();
            await composer.fill('回读检查' + width);
            await composer.press('Enter');
            await page.getByText('收到 回读检查' + width, {exact:true}).first().waitFor({timeout:45000});
            check(width + ' 隔离 Relay 收发');
            await context.close();
            contexts.pop();
            continue;
        }
        const input = id('dot-about-instruction-editor');
        await click('编辑职责');
        await input.fill('x'.repeat(2001));
        assert.ok(await button('保存职责').isDisabled());
        const revised = duty + (mobile ? '窄屏复核' : '桌面复核');
        assert.ok(revised.length < 2000);
        await input.fill(revised);
        await input.press('Control+End');
        const box = await document.boundingBox();
        assert.ok(box.width >= (mobile ? width - 1 : 720));
        assert.ok(await input.evaluate(el => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 3));
        await document.screenshot({path: join(artifacts, width + '-edit.png')});
        if (mobile) {
            // Reduced Web viewport only. Native keyboard acceptance requires a device.
            await page.setViewportSize({width, height: 450});
            await page.keyboard.insertText('。');
            await until(() => input.evaluate(el => el.selectionEnd === el.value.length
                && el.scrollTop + el.clientHeight >= el.scrollHeight - 3
                && el.getBoundingClientRect().bottom <= window.innerHeight), 'caret in short viewport');
            assert.ok((await button('保存职责').boundingBox()).y >= 0);
            await input.press('Backspace');
            assert.equal(await input.inputValue(), revised);
            await page.setViewportSize(viewport);
            check('375 × 450 正文末尾继续输入与光标滚动');
        }
        await click('Markdown 预览');
        await id('dot-instruction-markdown').getByText('交付检查', {exact:true}).first().waitFor();
        await click('保存职责');
        await document.waitFor({state:'hidden'});
        await until(() => state().dots.items[0].instruction === revised, 'saved duty');
        assert.ok((await id('dot-about-instruction').boundingBox()).height <= 67);
        await open();
        await click('查看完整职责');
        await document.getByRole('button', {name:'编辑职责'}).click();
        assert.equal(await input.inputValue(), revised);
        await input.fill('尚未保存');
        await click('取消');
        await click('继续编辑');
        assert.equal(await input.inputValue(), '尚未保存');
        const dialog = page.waitForEvent('dialog', {timeout: 5000});
        await page.evaluate(() => { setTimeout(() => location.reload(), 0); });
        const guard = await dialog;
        assert.equal(guard.type(), 'beforeunload');
        await guard.dismiss();
        assert.equal(await input.inputValue(), '尚未保存');
        await page.keyboard.press('Escape');
        await click('放弃修改');
        assert.equal(state().dots.items[0].instruction, revised);
        check(width + ' 长职责、预览、保存重开、取消与离开');
        await click('查看执行要求');
        await click('编辑执行要求');
        const supplement = id('dot-about-worker-instruction-editor');
        assert.equal(await supplement.inputValue(), '');
        await document.getByText(/仅补充本 Dot 新任务/).waitFor();
        await supplement.fill(worker);
        await click('保存执行要求');
        await document.waitFor({state:'hidden'});
        await open();
        await button('执行机器与模型').getByText(/台异常|默认机器离线/).waitFor();
        await id('dot-about-panel').screenshot({path: join(artifacts, width + '-about.png')});
        await click('查看执行要求');
        await click('编辑执行要求');
        await document.getByText(/留空保存可清空 · v\d+/).waitFor();
        assert.equal(await supplement.inputValue(), worker);
        await supplement.fill('');
        await click('保存执行要求');
        await document.waitFor({state:'hidden'});
        await until(() => !state().dots.items[0].workerInstruction, 'cleared supplement');
        check(width + ' 补充保存重开及清空');
        await click('执行机器与模型');
        await id('dot-machine-card-demo').waitFor();
        await id(mobile ? 'dot-default-machine-none' : 'dot-default-machine-demo').click();
        await id('dot-machines-save').click();
        await button('执行机器与模型').getByText(mobile ? '未指定默认机器' : /默认机器离线/).waitFor();
        if (!mobile) await id('dot-about-panel').screenshot({path: join(artifacts, 'machine.png')});
        if (mobile) await page.getByRole('tab', {name:'对话', exact:true}).click();
        await page.getByRole('button', {name:/打开单次派活选择/}).click();
        await page.getByText(/管理机器、快捷目录/).click();
        await id('dot-machines-dispatch-panel').waitFor();
        await click('返回本 Dot 总览');
        check(width + ' 机器设置与聊天管理直达');
        await click('查看全局偏好');
        await click('编辑全局偏好');
        const global = page.getByRole('textbox', {name: '全局偏好原文'});
        assert.equal(await global.inputValue(), mobile ? '# 账号约定 1360' : '');
        await global.fill('# 账号约定 ' + width);
        await click('保存全局偏好');
        await page.getByText('已保存，从各 Dot 的下一轮开始生效。').waitFor();
        await open();
        await click('查看通用执行要求');
        await click('编辑通用执行要求');
        assert.equal(await id('worker-instructions-input').inputValue(), mobile ? '# 接单要求 1360' : '');
        await id('worker-instructions-input').fill('# 接单要求 ' + width);
        await click('保存通用执行要求');
        await page.getByText(/当前已保存 · v/).waitFor();
        await open();
        assert.doesNotMatch(await id('dot-about-worker-section').innerText(), /v\d+/);
        for (const [title, heading] of [['全局偏好', '账号约定'], ['通用执行要求', '接单要求']]) {
            await click('查看' + title);
            await id('dot-instruction-markdown').getByText(heading + ' ' + width, {exact:true}).waitFor();
            await click('编辑' + title);
            await page.getByText('当前已保存 · v' + (mobile ? 1 : 0), {exact:true}).waitFor();
            await page.goBack();
            await id('dot-about-panel').waitFor();
        }
        await page.getByRole('tab', {name: '工作', exact:true}).click();
        if (mobile) await page.getByRole('tab', {name:'对话', exact:true}).click();
        const composer = page.getByRole('textbox').last();
        await composer.fill('回读检查' + width);
        await composer.press('Enter');
        await page.getByText('收到 回读检查' + width, {exact:true}).first().waitFor({timeout: 45000});
        check(width + ' 隔离 Relay 消息收发');
        check(width + ' 账号设置跳转、保存、格式化全文');
        await context.close();
        contexts.pop();
    }
    assert.deepEqual(report.errors, []);
    report.status = 'passed';
} catch (error) {
    report.status = 'failed';
    report.failure = { message: error.message, stack: error.stack };
    console.error(report.failure);
    await page?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
} finally {
    for (const cleanup of [...contexts.map(context => () => context.close()), () => browser?.close(),
        () => root && stopAssistantDaemon(root), () => root && stopHostedDots(root),
        () => gateway?.app.close(), () => { server?.closeAllConnections(); server?.close(); },
        () => model?.close(), () => fixture?.close()]) {
        try { await cleanup(); } catch (error) { report.errors.push({ cleanup: error.message }); }
    }
    if (report.errors.length) report.status = 'failed';
    save(join(artifacts, 'report.json'), report);
    fixture?.finishRuntime(report);
    console.log(join(artifacts, 'report.json'));
    if (report.status !== 'passed') process.exitCode = 1;
}
