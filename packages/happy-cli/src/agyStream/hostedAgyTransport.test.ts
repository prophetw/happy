import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openHostedAgyTransport } from './hostedAgyTransport';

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
    const m=JSON.parse(text); if(!('id' in m))continue;
    let result={};
    if(m.method==='initialize') result={protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'read',version:'1'}};
    if(m.method==='tools/list') result={tools:[{name:'read',inputSchema:{type:'object',properties:{}}}]};
    if(m.method==='tools/call') { appendFileSync(process.argv[2],m.params.name+'\\n');
        while (!existsSync(process.argv[2]+'.release')) await new Promise(r => setTimeout(r, 20));
        result={content:[{type:'text',text:'fixture receipt'}]}; }
    line({id:m.id,result});
}`);
    const descriptor = { command: process.execPath, args: [gateway, calls],
        startup_timeout_sec: 30, tool_timeout_sec: 30, required: true, default_tools_approval_mode: 'approve' };
    const sourceName = 'happy_mcp-139600ec-9661-4adc-9b81-3f074bba36b1';
    const servers = { [sourceName]: descriptor, happy_second: descriptor };
    let current: Record<string, unknown> = servers;
    const peer = await openHostedAgyTransport({ executable, agyHome: join(root, 'profile'),
        instructions: 'Fixture duty', servers, currentServers: () => current });
    try {
        const http = peer.mcpServers[0];
        if (!('url' in http)) throw Error('HTTP MCP endpoint missing');
        expect(('mcp_' + sourceName + '_happy_create_task').length).toBeGreaterThan(64);
        expect('mcp_' + http.name + '_happy_create_task').toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
        const exchange = async (method: string, params: unknown, authenticated = true, endpoint = http) => {
            const res = await fetch(endpoint.url, { method: 'POST', headers: { 'content-type': 'application/json',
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
