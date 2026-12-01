import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const evidence = process.argv[2];
const mark = event => appendFileSync(evidence, JSON.stringify({ event, at: Date.now() }) + '\n', { mode: 0o600 });
const tools = [{ name: 'wait', description: 'Wait for the isolated fixture', inputSchema: { type: 'object', properties: {} } }];
for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    let result;
    if (request.method === 'initialize') {
        result = {
            protocolVersion: request.params.protocolVersion,
            serverInfo: { name: 'happy-dot-fixture', version: '1' },
            capabilities: { tools: {} },
        };
    } else if (request.method === 'tools/list') {
        result = { tools };
    } else if (request.method === 'tools/call' && request.params.name === 'wait') {
        mark('tool-started');
        await new Promise(resolve => setTimeout(resolve, 33_000));
        mark('tool-ended');
        result = { content: [{ type: 'text', text: 'fixture tool completed' }] };
    } else {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unknown fixture method' } }) + '\n');
        continue;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
}
