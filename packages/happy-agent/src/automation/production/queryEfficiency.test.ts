import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mountHttpMcp } from './httpMcp';
import { loadControlSkills } from '../rest/skills';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const serviceClient = { id: 'serviceA', userID: 'userA', name: 'Fixture service', generation: 'identity_v1' };
async function serviceRig() {
    const module = await import(resolve('examples/rest-fixture.ts'));
    const r = await module.fixtureRig({ serviceTokens: { clients: [serviceClient] } });
    cleanup.push(() => r.close()); return r;
}
async function serviceGrant(r: any, scope: { methods?: string[]; sessionIDs?: string[] } = {}) {
    const created = await r.ownerRequest('/service-connections', 'POST', { clientID: serviceClient.id, workerID: 'worker', machineID: 'machineA', projectID: 'projectA',
        methods: ['machines.list'], sessionIDs: [], expiresAt: r.gatewayOptions.now() + 120000, ...scope });
    const id = created.body.data.id;
    const consent = await r.ownerRequest(`/connections/${id}/consent`);
    await r.ownerRequest(`/connections/${id}/approve`, 'POST', { digest: consent.body.data.digest, challenge: consent.body.data.challenge, credentialMode: 'service-token-v1' });
    const issued = await r.ownerRequest(`/connections/${id}/service-token`, 'POST');
    return { id, token: issued.body.data.token as string };
}
async function serviceMcp(r: any, token: string) {
    const app = Fastify({ logger: false });
    mountHttpMcp(app, { mode: 'service-token-v1', resource: 'http://127.0.0.1/happy-control/mcp', controlURL: r.address + '/happy-control/v1',
        authenticateService: r.gateway.authenticateService, allowLoopback: true, skills: await loadControlSkills() });
    const address = await app.listen({ port: 0, host: '127.0.0.1' }); cleanup.push(() => app.close());
    const client = new Client({ name: 'query-efficiency-fixture', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(address + '/happy-control/mcp'), {
        requestInit: { headers: { authorization: 'Bearer ' + token } },
    }));
    cleanup.push(() => client.close());
    return client;
}
function result(value: any) { return value.structuredContent ?? JSON.parse(value.content[0].text); }

describe('query efficiency over the isolated Control/Worker/MCP interface', () => {
    it('omits hidden placeholder rows while preserving visible evidence, cursors and summary reads', async () => {
        const r = await serviceRig();
        const sessionID = 'existing', turnID = 'turn-hidden';
        const grant = await serviceGrant(r, { methods: ['sessions.status', 'sessions.result', 'sessions.logs'], sessionIDs: [sessionID] });
        r.append(sessionID, { role: 'user', content: { type: 'text', text: 'start' } });
        r.append(sessionID, { role: 'session', content: { role: 'agent', turn: turnID, ev: { t: 'turn-start' } } });
        for (let seq = 0; seq < 300; seq++) r.append(sessionID, { role: 'session', content: { role: 'agent', turn: turnID, ev: { t: 'tool-call-start', call: `call-${seq}` } } });
        r.append(sessionID, { role: 'session', content: { role: 'agent', turn: turnID, ev: { t: 'text', text: 'final visible answer' } } });
        r.append(sessionID, { role: 'session', content: { role: 'agent', turn: turnID, ev: { t: 'turn-end', status: 'completed' } } });
        await r.startWorker();
        const client = await serviceMcp(r, grant.token);
        const call = async (name: string, args: Record<string, unknown>) => result(await client.callTool({ name, arguments: args }));

        const messagesSpy = vi.spyOn(r.transport, 'messages');
        const status = await call('happy_status', { sessionID, after_seq: 2, limit: 8 });
        expect(status.ok).toBe(true);
        expect(status.data).toMatchObject({ sessionID, process: 'running', waitingForPermission: false,
            messages: [
                { kind: 'text', seq: 303, text: 'final visible answer', turnID },
                { kind: 'turn', seq: 304, state: 'completed', turnID },
            ],
            omittedCount: 300, nextCursor: 304, hasMore: false, turn: { state: 'completed' } });
        expect(JSON.stringify(status)).not.toContain('"kind":"omitted"');
        expect(JSON.stringify(status)).not.toContain('call-0');
        expect(messagesSpy.mock.calls.length).toBeLessThanOrEqual(3);

        messagesSpy.mockClear();
        const events = await call('happy_events', { sessionID, after_seq: 2, limit: 8 });
        expect(events.ok).toBe(true);
        expect(events.data).toMatchObject({ messages: [
            { kind: 'text', seq: 303, text: 'final visible answer', turnID },
            { kind: 'turn', seq: 304, state: 'completed', turnID },
        ], omittedCount: 300, nextCursor: 304, hasMore: false });
        expect(JSON.stringify(events)).not.toContain('"kind":"omitted"');
        expect(messagesSpy.mock.calls.length).toBeLessThanOrEqual(3);

        const turn = await call('happy_result', { sessionID, turnID, after_seq: 1, limit: 8 });
        expect(turn.ok).toBe(true);
        expect(turn.data).toMatchObject({ sessionID, turnID, attribution: 'session_turn_only', ready: true, outcome: 'completed',
            omittedCount: 300, nextCursor: 304, hasMore: false });
        expect(turn.data.messages).toMatchObject([
            { kind: 'turn', seq: 2, state: 'running', turnID },
            { kind: 'text', seq: 303, text: 'final visible answer', turnID },
            { kind: 'turn', seq: 304, state: 'completed', turnID },
        ]);
        expect(turn.data.messages.every((message: any) => message.kind !== 'omitted' && message.turnID === turnID)).toBe(true);

        const summary = await call('happy_status', { sessionID });
        expect(summary).toMatchObject({ ok: true, data: { sessionID, messages: [], turn: { state: 'completed', turnID } } });
        expect(summary.data.omittedCount).toBeUndefined();
    }, 15000);
});
