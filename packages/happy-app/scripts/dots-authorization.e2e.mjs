// TESTLOOP_E2E_REPO=/absolute/compiled/testLoop pnpm --dir packages/happy-app exec node scripts/dots-authorization.e2e.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const app = fileURLToPath(new URL('../', import.meta.url));
const host = process.env.TESTLOOP_E2E_REPO;
assert(host, 'Set TESTLOOP_E2E_REPO to an isolated, compiled TestLoop checkout');
const load = path => import(pathToFileURL(resolve(host, path)).href);
const { peer, workspace } = await load('test/fixtures/hosted-happy-mcp.mjs');
const { mutateAssistantStore } = await load('dist/assistant-store.js');
const { attachDotsWorkspaceRPC } = await load('dist/assistant-workspace-rpc.js');
const { encryptHappyMessage, decryptHappyMessage } = await load('dist/happy-message-codec.js');

const artifacts = resolve(app, '../..', '.e2e-artifacts', `dots-authorization-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await mkdir(artifacts, { recursive: true });
const cleanup = [], errors = [], samples = [], t = { after: fn => cleanup.push(fn) };
let browser, server;
try {
    const remote = await peer(t);
    const fixture = await workspace(t, remote);
    const workspaceData = fixture.state().dots.workspace;
    const url = remote.origin + '/mcp';
    const config = { url, tool_policy: { happy_status: 'read', happy_send: 'confirm' } };
    for (const name of ['WorkBuddy','quant_mcp']) {
        const saved = await fixture.rpc({action:'save',name,config,token:remote.token});
        assert(saved.ok,saved.error);
    }
    const [buddy,quant] = fixture.state().mcpConnections.items;
    assert((await fixture.rpc({action:'bind',dotId:fixture.dot.id,connectionIDs:[quant.id]})).ok);
    // A stale host record must never appear, even if approved and enabled.
    mutateAssistantStore(fixture.root, state => {
        const {id:grantID,machineID,projects,methods,expiresAt} = remote.grant;
        state.mcpConnections.items.push({ ...buddy,id:'old',name:'Retired fixture',config:{url:remote.url},
            control:{grantID,machineID,projects,methods,expiresAt} });
    });
    const key = randomBytes(32);
    let handler;
    attachDotsWorkspaceRPC({ on: (_, callback) => { handler = callback; }, emit() {} },
        fixture.root, workspaceData.sessionId, key, () => true)();
    const sessions = {
        [workspaceData.sessionId]: { id: workspaceData.sessionId, active: true, presence: 'online',
            metadata: { testloopDots: { schemaVersion: 1, kind: 'workspace', workspaceId: workspaceData.id } } },
    };
    const theme = { colors: { text: '#e8e8ed', textSecondary: '#bdbdc8', textLink: '#aa9bff', surface: '#202023',
        surfaceHigh: '#29292d', surfaceHighest: '#35353b', surfacePressed: '#383840', divider: '#3a3a40',
        textDestructive: '#ffa395', success: '#a4e6ad', radio: { active: '#aa9bff', inactive: '#bdbdc8' } } };
    const mocks = {
        '@react-navigation/native': `import React from 'react';export const useFocusEffect=cb=>React.useEffect(cb,[cb]);export const useIsFocused=()=>true;`,
        'react-native-safe-area-context': `export const useSafeAreaInsets=()=>({top:0,left:0,right:0,bottom:0});`,
        'react-native-unistyles': `const theme=${JSON.stringify(theme)};export const useUnistyles=()=>({theme});export const StyleSheet={create:f=>typeof f==='function'?f(theme):f,hairlineWidth:1};`,
        'expo-crypto': `export const randomUUID=()=>crypto.randomUUID();`,
        '@expo/vector-icons': `export const Ionicons=()=>null;`,
        'expo-router': `export const useLocalSearchParams=()=>Object.fromEntries(new URLSearchParams(location.search));export const useRouter=()=>({push:()=>{}});`,
        '@/auth/AuthContext': `export const useAuth=()=>({isAuthenticated:true,credentials:{token:'fixture-account',secret:'fixture-secret'}});`,
        '@/sync/serverConfig': `export const getServerUrl=()=>location.origin;`,
        '@/sync/storage': `const state={sessions:${JSON.stringify(sessions)}};export const storage={getState:()=>state};export const useMachine=()=>null;`,
        '@/sync/sync': `export const sync={getCredentials:()=>({token:'fixture-account',secret:'fixture-secret'}),refreshDotsSessions:async()=>{},ensureSessionReady:async()=>{},encryption:{anonID:'fixture'}};`,
        '@/hooks/useNavigateToSession': `const go=()=>{};export const useNavigateToSession=()=>go;`,
        '@/modal': `export const Modal={confirm:async()=>true,alert:()=>{}};`,
        'react-native-mmkv': `export class MMKV{}`,
        '@/components/DirectoryPicker': 'export const DirectoryPicker=()=>null;',
        './DotRestartControl': `export const DotRestartControl=()=>null;`,
        './DotDispatchDefaultsFields': `export const DotDispatchDefaultsFields=()=>null;`,
        '@/text': `export const t=key=>key;`,
        './DotsWorkspacesPanel': `export const DotsWorkspacesPanel=()=>null;`,
        './useDotsWorkspace': `const result={projection:{snapshot:{dots:${JSON.stringify([fixture.dot, fixture.other])}},receipts:{}},ready:true,online:true,pendingCommands:[],pendingFor:()=>null,errorFor:()=>null};export const useDotsWorkspace=()=>result;`,
        './apiSocket': `export const apiSocket={sessionRPC:async(session,method,query)=>{
            (window.fixtureCalls ??= []).push(query.action);

            const result=await(await fetch('/rpc',{method:'POST',body:JSON.stringify({session,method,query})})).json();

            if(result.fixtureLostResponse) throw Error('isolated reply loss');
            return result;
        }};`,
    };
    const bundle = await build({
        stdin: { contents: `import React from 'react';import{createRoot}from'react-dom/client';import {DotsConnectionsPanel} from './sources/components/dots/DotsConnectionsPanel';
            createRoot(document.getElementById('root')).render(<DotsConnectionsPanel sessionId="${workspaceData.sessionId}" workspaceId="${workspaceData.id}" onClose={()=>{}}/>);`, resolveDir: app, loader: 'tsx' },
        bundle: true, write: false, platform: 'browser', jsx: 'automatic',
        resolveExtensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.jsx', '.js', '.json'],
        define: { __DEV__: 'false', global: 'globalThis', 'process.env.NODE_ENV': '"production"' },
        alias: { 'react-native': 'react-native-web', '@': join(app, 'sources') },
        plugins: [{ name: 'isolated-boundaries', setup(b) {
            b.onResolve({ filter: /.*/ }, a => a.path in mocks ? { path: a.path, namespace: 'mock' } : undefined);
            b.onLoad({ filter: /.*/, namespace: 'mock' }, a => ({ contents: mocks[a.path], loader: 'js', resolveDir: app }));
        } }],
    });

    server = createServer(async (request, response) => {
        try {
            if (request.url === '/rpc') {
                const chunks = []; for await (const part of request) chunks.push(part);
                const { session, method, query } = JSON.parse(Buffer.concat(chunks));
                assert.equal(session, workspaceData.sessionId);
                let result;
                if (method === 'testloop-host-read') {
                    const dotId=fixture.dot.id;
                    const dots = [fixture.dot,fixture.other].map(({id,name})=>({id,name}));
                    assert.ok(['access','list'].includes(query.action));
                    result = {ok:true,data:query.action==='access'?{dotId,dots,workers:[{machineID:'worker',name:'开发电脑',online:true,revision:1,roots:null,denied:[]}]}
                      :{grants:[{ id:'closed',workspaceId:workspaceData.id,dotId,workerID:'worker',machineID:'worker',
                          canonicalDirectory:'/example',operations:['list'],state:'expired',createdAt:1,expiresAt:2,remainingMs:0 }]}};
                } else {
                    assert.equal(method, 'testloop-mcp-connections');
                    await handler({ method: `${session}:${method}`, params: encryptHappyMessage(query, key) },
                        reply => { result = decryptHappyMessage(reply, key); });
                }
                response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(result)); return;
            }
            if (request.url === '/bundle.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(bundle.outputFiles[0].contents); return; }
            if (request.url === '/favicon.ico') { response.writeHead(204); response.end(); return; }
            response.setHeader('Content-Type', 'text/html');
            response.end('<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#root{height:100%;margin:0}body{background:#18181b}#root{display:flex;flex-direction:column}</style><div id="root"></div><script src="/bundle.js"></script></html>');
        } catch (error) { errors.push(error.message); response.writeHead(500); response.end(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const cdp=process.env.TESTLOOP_E2E_CHROME_CDP;
    browser = cdp ? await chromium.connectOverCDP(cdp) : await chromium.launch({ headless: true });
    for (const width of [1280, 390]) {
        const context=await browser.newContext({viewport:{width,height:844},locale:'zh-CN',serviceWorkers:'block'});
        try {
        const page=await context.newPage();
        page.setDefaultTimeout(8000);
        await page.route('**/*', route => {
            if (new URL(route.request().url()).origin === origin) return route.continue();
            errors.push('unexpected external request'); return route.abort();
        });
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
        page.on('response', response => { if (response.status() >= 400) errors.push(String(response.status())); });
        const button=name=>page.getByRole('button',{name,exact:true});
        const before = remote.requests.length;
        await page.goto(origin + '/dots');
        await button('查看 MCP：WorkBuddy').waitFor();
        await button('查看 MCP：quant_mcp').waitFor();
        await button('查看已过期或已撤销记录').waitFor();
        await page.getByText('开发电脑',{exact:true}).waitFor();
        assert.equal(await page.getByRole('button',{name:/^查看 MCP：/}).count(),2);
        assert.equal(await page.getByText(/Retired fixture|项目授权|条生效中|续期|搜索 MCP/).count(),0);
        assert.equal(await page.getByRole('alert').count(),0);
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
        await page.screenshot({ animations:'disabled',path:join(artifacts,`${width}.png`) });
        await button('查看已过期或已撤销记录').click();
        await page.getByText('/example',{exact:true}).waitFor();
        await button('隐藏已过期或已撤销记录').click();
        await button('刷新 MCP 连接').click();
        await page.waitForFunction(()=>window.fixtureCalls.filter(s=>s==='list').length>=3);
        assert.equal(remote.requests.length,before);
        await button('查看 MCP：WorkBuddy').click();
        const checkbox = page.getByRole('checkbox',{name:'为 Dot A 启用 MCP WorkBuddy'});
        await checkbox.click();
        await page.waitForFunction(()=>document.body.innerText.includes('已保存。'));
        assert.deepEqual(fixture.state().mcpConnections.bindings[fixture.dot.id],[quant.id,buddy.id]);
        await checkbox.click();
        await page.waitForFunction(()=>document.body.innerText.includes('已保存。'));
        assert.deepEqual(fixture.state().mcpConnections.bindings[fixture.dot.id],[quant.id]);
        await button('检查 MCP：WorkBuddy').click();
        await page.getByText('已更新检查结果。').waitFor();
        assert(remote.requests.length>before);
        await button('编辑 MCP：WorkBuddy').click();
        await page.getByLabel('MCP 名称').fill('WorkBuddy');
        await button('检查并保存 MCP').click();
        await page.getByLabel('MCP 名称').waitFor({state:'detached'});
        const state=fixture.state().mcpConnections;
        assert.deepEqual(state.items.find(c=>c.id===quant.id).config.tool_policy,config.tool_policy);
        assert.equal(await page.getByRole('alert').count(),0);
        samples.push({width,calls:await page.evaluate(()=>window.fixtureCalls)});
        } finally { await context.close(); }
    }
    assert.deepEqual(errors, []);
} catch (error) {
    errors.push(error.message);
    throw error;
} finally {
    await browser?.close();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    for (const close of cleanup.reverse()) await close();
    await writeFile(join(artifacts, 'report.json'), JSON.stringify({ samples, errors }, null, 2) + '\n');
    console.log(artifacts);
}
