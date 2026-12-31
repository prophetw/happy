import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, it, vi } from 'vitest';
import { openHostedAgyTransport, type HostedAgyMcpToolEvent } from './hostedAgyTransport';

const execFileAsync = promisify(execFile);
const launcherSource = resolve(__dirname, '../../scripts/hosted-agy-launcher.py');

it('binds gateway calls to the prompt and retries only the failed MCP close', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hosted-agy-authority-'));
    const executable = join(root, 'agent.mjs'), gateway = join(root, 'gateway.mjs'), calls = join(root, 'calls');
    const fixture = "import {createInterface} from 'node:readline';\nconst line=(m)=>console.log(JSON.stringify({jsonrpc:'2.0',...m}));\n";
    await writeFile(executable, '#!' + process.execPath + '\n' + fixture + `
for await (const text of createInterface({input:process.stdin})) {
    const m=JSON.parse(text);
    if(m.method==='session/prompt') {
        const {sessionId,callId,tool,observed}=m.params;
        if(observed) line({method:'session/update',params:{sessionId,update:{...observed,sessionUpdate:'tool_call',toolCallId:callId,status:'in_progress'}}});
        line({id:'ask',method:'session/request_permission',params:{sessionId,toolCall:{...tool,toolCallId:callId,status:'pending'},options:[
            {kind:'allow_once',optionId:'yes'}, {kind:'reject_once',optionId:'no'}]}});
    } else if(m.id==='ask') line({method:'fixture/decision',params:m.result});
}`, { mode: 0o700 });
    await writeFile(gateway, fixture + `
import {appendFileSync, existsSync} from 'node:fs';
appendFileSync(process.argv[2]+'.pids',process.pid+'\\n');
for await(const text of createInterface({input:process.stdin})) {
    const m=JSON.parse(text);
    if(m.method==='notifications/cancelled') appendFileSync(process.argv[2]+'.cancel', m.params.requestId+'\\n');
    if(!('id' in m))continue;
    let result={};
    if(m.method==='initialize') result={protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'read',version:'1'}};
    if(m.method==='tools/list') result={tools:[{name:'read',inputSchema:{type:'object',properties:{}}}]};
    if(m.method==='tools/call') { appendFileSync(process.argv[2],m.params.name+'\\n');
        if(existsSync(process.argv[2]+'.hold')) { appendFileSync(process.argv[2]+'.held',m.id+'\\n'); continue; }
        while (!existsSync(process.argv[2]+'.release')) await new Promise(r => setTimeout(r, 20));
        result={content:[{type:'text',text:'fixture receipt'}]}; }
    line({id:m.id,result});
}`);
    const descriptor = { command: process.execPath, args: [gateway, calls],
        startup_timeout_sec: 30, tool_timeout_sec: 30, required: true, default_tools_approval_mode: 'approve' };
    const sourceName = 'happy_mcp-139600ec-9661-4adc-9b81-3f074bba36b1';
    const servers = { [sourceName]: descriptor, happy_second: descriptor };
    let current: Record<string, unknown> = servers;
    const mcpEvents: HostedAgyMcpToolEvent[] = [];
    const peer = await openHostedAgyTransport({ executable, agyHome: join(root, 'profile'),
        instructions: 'Fixture duty', servers, currentServers: () => current,
        onMcpToolEvent: event => { mcpEvents.push(event); } });
    try {
        const http = peer.mcpServers[0];
        if (!('url' in http)) throw Error('HTTP MCP endpoint missing');
        const gatewayToken = http.headers[0].value.replace(/^Bearer\s+/, '');
        expect(peer.resolveGateway?.(http.name)).toBe(sourceName);
        expect(('mcp_' + sourceName + '_happy_create_task').length).toBeGreaterThan(64);
        expect('mcp_' + http.name + '_happy_create_task').toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
        const exchange = async (method: string, params: unknown, authenticated = true, endpoint = http, signal?: AbortSignal) => {
            const res = await fetch(endpoint.url, { method: 'POST', signal, headers: { 'content-type': 'application/json',
                accept: 'application/json, text/event-stream', authorization: authenticated ? endpoint.headers[0].value : 'Bearer unrelated' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
            return { status: res.status, body: res.ok ? await res.json() : null };
        };
        expect((await exchange('tools/list', {}, false)).status).toBe(403);
        expect((await exchange('tools/list', {})).body).toMatchObject({ result: { tools: [{ name: 'read' }] } });
        const invoke = () => exchange('tools/call', { name: 'read', arguments: {} });
        const reader = peer.stream.readable.getReader(), writer = peer.stream.writable.getWriter();
        const args = { ServerName: http.name, ToolName: 'read', Arguments: {} };
        const native = { name: 'call_mcp_tool', kind: 'execute', args, rawInput: args };
        const ask = async (tool: object, observed?: object) => {
            await writer.write({ jsonrpc: '2.0', id: 11, method: 'session/prompt',
                params: { sessionId: 'native', callId: 'one', observed, tool } });
            for (;;) {
                const { value } = await reader.read();
                if (!value) throw Error('unexpected EOF');
                if ('method' in value && value.method === 'fixture/decision') return (value.params as { outcome: { optionId: string } }).outcome.optionId;
            }
        };
        expect((await invoke()).body).toHaveProperty('error');
        expect(await ask(native)).toBe('no');
        expect(await ask({ ...native, name: 'run_command' }, native)).toBe('no');
        expect(await ask({ ...native, args: { ...args, ToolName: 'delete' } }, native)).toBe('no');
        expect(await ask(native, native)).toBe('yes');
        expect((await exchange('tools/call', { name: 'read', arguments: { changed: true } })).body).toHaveProperty('error');
        const request = invoke();
        await vi.waitFor(async () => expect(await readFile(calls, 'utf8')).toBe('read\n'));
        expect(await peer.idle()).toBe(false);
        await writeFile(calls + '.release', '');
        expect((await request).body).toMatchObject({ result: { content: [{ text: 'fixture receipt' }] } });
        expect(await peer.idle()).toBe(true);
        expect(mcpEvents.some(e => e.phase === 'end' && e.toolCallId === 'one' && e.server === sourceName
            && e.tool === 'read' && e.isError === true && e.rawResult === 'hosted_agy_tool_not_approved')).toBe(true);
        expect(mcpEvents.some(e => e.phase === 'start' && e.toolCallId === 'one' && e.server === sourceName
            && e.tool === 'read' && Object.keys(e.args).length === 0)).toBe(true);
        expect(mcpEvents.some(e => e.phase === 'end' && e.toolCallId === 'one' && e.server === sourceName
            && e.tool === 'read' && e.isError === false
            && (e.rawResult as { content?: Array<{ text?: string }> })?.content?.[0]?.text === 'fixture receipt')).toBe(true);
        expect(JSON.stringify(mcpEvents)).not.toContain(gatewayToken);
        expect((await invoke()).body).toHaveProperty('error');
        expect(await ask(native, native)).toBe('yes');
        current = { [sourceName]: { ...descriptor, args: [gateway, 'different-target'] } };
        expect((await invoke()).status).toBe(403);
        current = servers;
        const second = peer.mcpServers[1];
        if (!('url' in second)) throw Error('HTTP MCP endpoint missing');
        expect((await exchange('tools/list', {}, true, second)).body).toHaveProperty('result');
        current = {};
        expect((await invoke()).status).toBe(403);
        expect(await ask(native, native)).toBe('no');
        expect(await readFile(calls, 'utf8')).toBe('read\n');
        current = servers;
        await writeFile(calls + '.hold', '');
        const before = mcpEvents.length;
        for (const mode of ['cancel', 'disconnect']) {
            expect(await ask(native, native)).toBe('yes');
            const httpAbort = new AbortController();
            const held = exchange('tools/call', { name: 'read', arguments: {} }, true, http, httpAbort.signal);
            await vi.waitFor(() => expect(mcpEvents.length).toBe(before + (mode === 'cancel' ? 1 : 2)));
            await vi.waitFor(async () => expect((await readFile(calls + '.held', 'utf8')).trim().split('\n'))
                .toHaveLength(mode === 'cancel' ? 1 : 2));
            if (mode === 'cancel') {
                await writer.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'native' } });
                expect((await held).body).toHaveProperty('error');
            } else {
                httpAbort.abort();
                await expect(held).rejects.toMatchObject({ name: 'AbortError' });
            }
            await vi.waitFor(async () => expect(await readFile(calls + '.cancel', 'utf8')).toBe(await readFile(calls + '.held', 'utf8')));
            expect(await peer.idle()).toBe(true);
        }
        expect(mcpEvents.slice(before).map(event => event.phase)).toEqual(['start', 'start']);
        const pids = (await readFile(calls + '.pids', 'utf8')).trim().split('\n').map(Number);
        expect(pids).toHaveLength(2);
        const close = vi.spyOn(Client.prototype, 'close').mockRejectedValueOnce(Error('fixture refusal'));
        const attempts = await Promise.allSettled([peer.close(), peer.close()]);
        await peer.close();
        await peer.close();
        expect(attempts.map(r => r.status)).toEqual(['rejected', 'rejected']);
        expect(close).toHaveBeenCalledTimes(3);
        expect(close.mock.instances[2]).toBe(close.mock.instances[0]);
        for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    } finally {
        vi.restoreAllMocks();
        await peer.close();
        await rm(root, { recursive: true, force: true });
    }
});

it.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
    'hosted-agy-launcher resolves auto/symlinked/explicit AGY binaries in bwrap while enforcing credential and profile boundaries',
    async () => {
        const root = await mkdtemp(join(tmpdir(), 'hosted-agy-launcher-'));
        try {
            const launcher = join(root, 'hosted-agy-launcher.py');
            await copyFile(launcherSource, launcher);
            await chmod(launcher, 0o700);
            const configFile = join(root, 'hosted-agy-launcher.json');
            const oauth = join(root, 'oauth-token');
            await writeFile(oauth, 'oauth-fixture', { mode: 0o600 });
            const profile = join(root, 'hosted-profile');
            await mkdir(profile, { mode: 0o700 });
            await writeFile(join(profile, 'role.md'), 'role-v1', { mode: 0o600 });
            await writeFile(join(profile, 'policy.json'), '{"useG1Credits":false}', { mode: 0o600 });

            const fakeBinDir = join(root, 'fake-home/.local/bin');
            await mkdir(fakeBinDir, { recursive: true, mode: 0o700 });
            const realBin = join(root, 'agy-1.6.7');
            await writeFile(realBin, '#!/bin/sh\nprintf "%s|%s|%s\\n" "$*" "$(cat /project/.agents/agents/happy-hosted-dot.md)" "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")"\n', { mode: 0o700 });
            const linkedBin = join(fakeBinDir, 'agy');
            await symlink(realBin, linkedBin);

            // 1. Verify resolve_hosted_binary supports omitted, "auto", symlinked explicit path, and rejects invalid paths.
            const { stdout: resolvedJson } = await execFileAsync('/usr/bin/python3', ['-c', `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('launcher', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
home = Path(sys.argv[2])
real_bin = sys.argv[3]
linked_bin = sys.argv[4]
print(json.dumps({
    'omitted': str(mod.resolve_hosted_binary(None, home)),
    'auto': str(mod.resolve_hosted_binary('auto', home)),
    'explicit': str(mod.resolve_hosted_binary(real_bin, home)),
    'symlink': str(mod.resolve_hosted_binary(linked_bin, home)),
    'relative': mod.resolve_hosted_binary('bin/agy', home),
    'missing': mod.resolve_hosted_binary('/nonexistent/agy', home),
}))
`, launcher, join(root, 'fake-home'), realBin, linkedBin], { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
            expect(JSON.parse(resolvedJson)).toEqual({
                omitted: realBin,
                auto: realBin,
                explicit: realBin,
                symlink: realBin,
                relative: null,
                missing: null,
            });

            // 2. Verify real bwrap execution with a symlinked binary mounts role.md & oauthFile cleanly and passes ACP flags.
            await writeFile(configFile, JSON.stringify({ binary: linkedBin, oauthFile: oauth }), { mode: 0o600 });
            const { stdout: bwrapOut } = await execFileAsync(launcher, ['--profile', profile], {
                env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
            });
            expect(bwrapOut.trim()).toBe('acp --disable-telemetry --agent happy-hosted-dot|role-v1|oauth-fixture');

            // 3. Verify fail-closed checks: symlinked oauthFile, non-executable binary, and relative binary are rejected.
            const linkedOauth = join(root, 'oauth-link');
            await symlink(oauth, linkedOauth);
            await writeFile(configFile, JSON.stringify({ binary: realBin, oauthFile: linkedOauth }), { mode: 0o600 });
            await expect(execFileAsync(launcher, ['--profile', profile], {
                env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
            })).rejects.toThrow();

            const nonExec = join(root, 'not-exec');
            await writeFile(nonExec, '#!/bin/sh\n', { mode: 0o600 });
            await writeFile(configFile, JSON.stringify({ binary: nonExec, oauthFile: oauth }), { mode: 0o600 });
            await expect(execFileAsync(launcher, ['--profile', profile], {
                env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
            })).rejects.toThrow();

            await writeFile(configFile, JSON.stringify({ binary: 'relative/agy', oauthFile: oauth }), { mode: 0o600 });
            await expect(execFileAsync(launcher, ['--profile', profile], {
                env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
            })).rejects.toThrow();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    },
);

it('reports dot_memory business isError results and thrown errors without leaking bearer tokens', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hosted-agy-events-'));
    const executable = join(root, 'agent.mjs'), gateway = join(root, 'gateway.mjs');
    const fixture = "import {createInterface} from 'node:readline';\nconst line=(m)=>console.log(JSON.stringify({jsonrpc:'2.0',...m}));\n";
    await writeFile(executable, '#!' + process.execPath + '\n' + fixture + `
for await (const text of createInterface({input:process.stdin})) {
    const m=JSON.parse(text);
    if(m.method==='session/prompt') {
        const {sessionId,callId,tool,cancelUpdate}=m.params;
        if(cancelUpdate) { line({method:'session/update',params:{sessionId,update:cancelUpdate}}); continue; }
        line({method:'session/update',params:{sessionId,update:{...tool,sessionUpdate:'tool_call',toolCallId:callId,status:'in_progress'}}});
        line({id:'ask',method:'session/request_permission',params:{sessionId,toolCall:{...tool,toolCallId:callId,status:'pending'},options:[
            {kind:'allow_once',optionId:'yes'}, {kind:'reject_once',optionId:'no'}]}});
    } else if(m.id==='ask') line({method:'fixture/decision',params:m.result});
}`, { mode: 0o700 });
    await writeFile(gateway, fixture + `
for await(const text of createInterface({input:process.stdin})) {
    const m=JSON.parse(text); if(!('id' in m))continue;
    if(m.method==='initialize') line({id:m.id,result:{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'mem',version:'1'}}});
    else if(m.method==='tools/list') line({id:m.id,result:{tools:[{name:'dot_memory_recall',inputSchema:{type:'object',properties:{}}}]}});
    else if(m.method==='tools/call') {
        if(m.params.arguments?.mode==='throw') line({id:m.id,error:{code:-32000,message:'boom '+(m.params.arguments.echo ?? '')}});
        else line({id:m.id,result:{isError:true,content:[{type:'text',text:'{"ok":false,"error":{"code":"unavailable"}}'}]}});
    } else line({id:m.id,result:{}});
}`);
    const servers = { dot_memory: { command: process.execPath, args: [gateway],
        startup_timeout_sec: 30, tool_timeout_sec: 30, required: true, default_tools_approval_mode: 'approve' } };
    const mcpEvents: HostedAgyMcpToolEvent[] = [];
    const peer = await openHostedAgyTransport({ executable, agyHome: join(root, 'profile'),
        instructions: 'Memory duty', servers, currentServers: () => servers,
        onMcpToolEvent: event => { mcpEvents.push(event); } });
    try {
        const http = peer.mcpServers[0];
        if (!('url' in http)) throw Error('HTTP MCP endpoint missing');
        const bearerToken = http.headers[0].value.replace(/^Bearer\s+/, '');
        expect(peer.resolveGateway?.(http.name)).toBe('dot_memory');
        expect(peer.resolveGateway?.('unknown-alias')).toBeUndefined();
        const exchange = async (method: string, params: unknown) => {
            const res = await fetch(http.url, { method: 'POST', headers: { 'content-type': 'application/json',
                accept: 'application/json, text/event-stream', authorization: http.headers[0].value },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
            return await res.json();
        };
        await exchange('tools/list', {});
        const reader = peer.stream.readable.getReader(), writer = peer.stream.writable.getWriter();
        const approveAndCall = async (callId: string, toolArgs: Record<string, unknown>) => {
            const call = { ServerName: http.name, ToolName: 'dot_memory_recall', Arguments: toolArgs };
            await writer.write({ jsonrpc: '2.0', id: 1, method: 'session/prompt',
                params: { sessionId: 'native', callId, tool: { name: 'call_mcp_tool', kind: 'execute', args: call, rawInput: call } } });
            for (;;) {
                const { value } = await reader.read();
                if (!value) throw Error('unexpected EOF');
                if ('method' in value && value.method === 'fixture/decision') {
                    expect((value.params as { outcome: { optionId: string } }).outcome.optionId).toBe('yes');
                    break;
                }
            }
            return await exchange('tools/call', { name: 'dot_memory_recall', arguments: toolArgs });
        };

        const business = await approveAndCall('call-biz-err', { query: 'prefs' });
        expect(business).toMatchObject({ result: { isError: true } });
        expect(mcpEvents.slice(-2)).toMatchObject([
            { phase: 'start', toolCallId: 'call-biz-err', server: 'dot_memory', tool: 'dot_memory_recall', args: { query: 'prefs' } },
            { phase: 'end', toolCallId: 'call-biz-err', server: 'dot_memory', tool: 'dot_memory_recall', isError: true,
                rawResult: { isError: true, content: [{ type: 'text', text: '{"ok":false,"error":{"code":"unavailable"}}' }] } },
        ]);

        const thrown = await approveAndCall('call-throw', { mode: 'throw', echo: bearerToken });
        expect(thrown).toHaveProperty('error');
        const throwEnd = mcpEvents.at(-1);
        expect(throwEnd).toMatchObject({ phase: 'end', toolCallId: 'call-throw', server: 'dot_memory', tool: 'dot_memory_recall', isError: true });
        expect(String(throwEnd?.phase === 'end' ? throwEnd.rawResult : '')).toContain('boom');
        expect(String(throwEnd?.phase === 'end' ? throwEnd.rawResult : '')).toContain('[REDACTED]');
        expect(JSON.stringify(mcpEvents.filter(e => e.phase === 'end'))).not.toContain(bearerToken);

        await writer.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt',
            params: { sessionId: 'native', cancelUpdate: { sessionUpdate: 'tool_call_update', toolCallId: 'cancel-1', status: 'cancelled' } } });
        const { value: cancelledMsg } = await reader.read();
        expect(cancelledMsg).toMatchObject({
            method: 'session/update',
            params: { sessionId: 'native', update: { sessionUpdate: 'tool_call_update', toolCallId: 'cancel-1',
                status: 'failed', _meta: { 'happy/toolStatus': 'cancelled' } } },
        });
    } finally {
        vi.restoreAllMocks();
        await peer.close();
        await rm(root, { recursive: true, force: true });
    }
});

it.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
    'hosted-agy-launcher resolves auto/symlinked/explicit AGY binaries in bwrap while enforcing credential and profile boundaries',
    async () => {
        const root = await mkdtemp(join(tmpdir(), 'hosted-agy-launcher-'));
        try {
            const launcher = join(root, 'hosted-agy-launcher.py');
            await copyFile(launcherSource, launcher);
            await chmod(launcher, 0o700);
            const configFile = join(root, 'hosted-agy-launcher.json');
            const oauth = join(root, 'oauth-token');
            await writeFile(oauth, 'oauth-fixture', { mode: 0o600 });
            const profile = join(root, 'hosted-profile');
            await mkdir(profile, { mode: 0o700 });
            await writeFile(join(profile, 'role.md'), 'role-v1', { mode: 0o600 });
            await writeFile(join(profile, 'policy.json'), '{"useG1Credits":false}', { mode: 0o600 });

            const fakeBinDir = join(root, 'fake-home/.local/bin');
            await mkdir(fakeBinDir, { recursive: true, mode: 0o700 });
            const realBin = join(root, 'agy-1.6.7');
            await writeFile(realBin, '#!/bin/sh\nprintf "%s|%s|%s\\n" "$*" "$(cat /project/.agents/agents/happy-hosted-dot.md)" "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")"\n', { mode: 0o700 });
            const linkedBin = join(fakeBinDir, 'agy');
            await symlink(realBin, linkedBin);

            // 1. Verify resolve_hosted_binary supports omitted, "auto", symlinked explicit path, and rejects invalid paths.
            const { stdout: resolvedJson } = await execFileAsync('/usr/bin/python3', ['-c', `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('launcher', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
home = Path(sys.argv[2])
real_bin = sys.argv[3]
linked_bin = sys.argv[4]
print(json.dumps({
    'omitted': str(mod.resolve_hosted_binary(None, home)),
    'auto': str(mod.resolve_hosted_binary('auto', home)),
    'explicit': str(mod.resolve_hosted_binary(real_bin, home)),
    'symlink': str(mod.resolve_hosted_binary(linked_bin, home)),
    'relative': mod.resolve_hosted_binary('bin/agy', home),
    'missing': mod.resolve_hosted_binary('/nonexistent/agy', home),
}))
`, launcher, join(root, 'fake-home'), realBin, linkedBin], { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
            expect(JSON.parse(resolvedJson)).toEqual({
                omitted: realBin,
                auto: realBin,
                explicit: realBin,
                symlink: realBin,
                relative: null,
                missing: null,
            });

            // 2. Verify real bwrap execution with a symlinked binary mounts role.md & oauthFile cleanly and passes ACP flags.
            await writeFile(configFile, JSON.stringify({ binary: linkedBin, oauthFile: oauth }), { mode: 0o600 });
            const { stdout: bwrapOut } = await execFileAsync(launcher, ['--profile', profile], {
                env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
            });
            expect(bwrapOut.trim()).toBe('acp --disable-telemetry --agent happy-hosted-dot|role-v1|oauth-fixture');

            // 3. Verify fail-closed checks: symlinked oauthFile, non-executable binary, and relative binary are rejected.
            const linkedOauth = join(root, 'oauth-link');
            await symlink(oauth, linkedOauth);
            await writeFile(configFile, JSON.stringify({ binary: realBin, oauthFile: linkedOauth }), { mode: 0o600 });
            await expect(execFileAsync(launcher, ['--profile', profile], {
                env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
            })).rejects.toThrow();

            const nonExec = join(root, 'not-exec');
            await writeFile(nonExec, '#!/bin/sh\n', { mode: 0o600 });
            await writeFile(configFile, JSON.stringify({ binary: nonExec, oauthFile: oauth }), { mode: 0o600 });
            await expect(execFileAsync(launcher, ['--profile', profile], {
                env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
            })).rejects.toThrow();

            await writeFile(configFile, JSON.stringify({ binary: 'relative/agy', oauthFile: oauth }), { mode: 0o600 });
            await expect(execFileAsync(launcher, ['--profile', profile], {
                env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
            })).rejects.toThrow();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    },
);
