import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import type { ApiSessionClient } from '@/api/apiSession';
import { startHappyServer } from './startHappyServer';

describe('Happy MCP tools', () => {
    it.each(['http', 'stdio'] as const)('exposes only title management through real %s MCP', async transport => {
        const client = {
            sessionId: 'session-1',
            sendClaudeSessionMessage: vi.fn(),
            rpcHandlerManager: { registerHandler: vi.fn(), unregisterHandler: vi.fn() },
        };
        const server = await startHappyServer(client as unknown as ApiSessionClient);
        const mcp = new Client({ name: 'happy-tools-test', version: '1.0.0' });
        try {
            await mcp.connect(transport === 'http'
                ? new StreamableHTTPClientTransport(new URL(server.url))
                : new StdioClientTransport({ command: process.execPath, args: [
                    '--import', 'tsx', fileURLToPath(new URL('../../codex/happyMcpStdioBridge.ts', import.meta.url)), '--url', server.url,
                ], stderr: 'pipe' }));
            expect((await mcp.listTools()).tools.map(tool => tool.name)).toEqual(['change_title']);
            expect(server.toolNames).toEqual(['change_title']);
            expect(client.rpcHandlerManager.registerHandler).not.toHaveBeenCalled();
            expect(server.busy()).toBe(false);
            client.sendClaudeSessionMessage.mockImplementation(() => { expect(server.busy()).toBe(true); });
            const result = await mcp.callTool({ name: 'change_title', arguments: { title: 'New task' } });
            expect(result.isError).not.toBe(true);
            await vi.waitFor(() => expect(server.busy()).toBe(false));
            expect(client.sendClaudeSessionMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'summary', summary: 'New task' }));
        } finally {
            await mcp.close();
            server.stop();
        }
    });
});

it('forwards note reads and versioned updates over the real stdio bridge only for task sessions', async () => {
    const globalNote = vi.fn(async (input: object) => ({ ok: true, ...input }));
    const server = await startHappyServer({ sessionId: 'task', getMetadata: () => ({ automationTask: true }), globalNote } as unknown as ApiSessionClient);
    const mcp = new Client({ name: 'worker', version: '1' });
    const id = '11111111-1111-4111-8111-111111111111';
    try {
        await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [
            '--import', 'tsx', fileURLToPath(new URL('../../codex/happyMcpStdioBridge.ts', import.meta.url)), '--url', server.url,
        ], stderr: 'pipe' }));
        expect((await mcp.listTools()).tools.map(t => t.name)).toEqual(['change_title', 'dot_plan_read', 'dot_plan_update', 'happy_global_note_read', 'happy_global_note_update']);
        expect((await mcp.callTool({ name: 'happy_global_note_read', arguments: { id } })).isError).not.toBe(true);
        expect(globalNote).toHaveBeenCalledWith({ operation: 'read', id });
        const args = { id, requestId: id, changes: { body: '最新' } };
        expect((await mcp.callTool({ name: 'happy_global_note_update', arguments: args })).isError).toBe(true);
        expect((await mcp.callTool({ name: 'happy_global_note_update', arguments: { ...args, revision: 2 } })).isError).not.toBe(true);
        expect(globalNote).toHaveBeenLastCalledWith({ operation: 'update', ...args, revision: 2 });
        expect(server.toolNames).toEqual(['change_title', 'dot_plan_read', 'happy_global_note_read']);
        const read = await mcp.callTool({ name: 'dot_plan_read', arguments: { id } });
        expect(read.structuredContent).toMatchObject({ ok: true, data: { item: { id, scope: 'global' } } });
        const update = await mcp.callTool({ name: 'dot_plan_update', arguments: { ...args, revision: 2 } });
        expect(update.structuredContent).toEqual({ ok: true, data: { id, revision: 2, dispatched: false } });
    } finally {
        await mcp.close();
        server.stop();
    }
});
