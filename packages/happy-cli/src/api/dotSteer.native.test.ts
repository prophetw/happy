// Opt in with HAPPY_TEST_DOT_STEER=1. Real native processes, temporary homes,
// loopback-only model fixtures. No credentials, user projects, or live Relay.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDotSteerCodex } from '../testing/dotSteerCodex';
import type { SessionEnvelope } from '@slopus/happy-wire';
import type { Session } from '../claude/session';

const binding = { version: 1, sessionID: 'session', messageID: 'original', seq: 11, requestID: 'add' };
const original = 'start the long task';
const enabled = process.env.HAPPY_TEST_DOT_STEER === '1';

describe.skipIf(!enabled)('Dot native turn supplements', () => {
    let home: string;
    beforeEach(async () => {
        const root = join(process.cwd(), '.e2e-artifacts');
        await mkdir(root, { recursive: true });
        home = await mkdtemp(join(root, 'happy-dot-steer-'));
        for (const key of Object.keys(process.env)) {
            if (/^(CODEX|OPENAI|ANTHROPIC|CLAUDE|HAPPY|XDG|AWS)_/.test(key)) vi.stubEnv(key, undefined);
        }
        const isolated = { CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, HAPPY_HOME_DIR: home, HOME: home,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ANTHROPIC_API_KEY: 'sk-ant-fixture',
            HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' };
        for (const [key, value] of Object.entries(isolated)) vi.stubEnv(key, value);
    });
    afterEach(async () => {
        vi.unstubAllEnvs();
        await rm(home, { force: true, recursive: true, maxRetries: 5 });
    });

    it('accepts Codex turn/steer during generation and returns the new requirement in one native turn', async () => {
        let latest = binding;
        const session = { sessionId: binding.sessionID, hasInput: (seq: number, id: string) => seq === latest.seq && id === latest.messageID };
        const { turnID, rpc, events, requests, release, finished, close } = await startDotSteerCodex({ home, original, session });
        try {
            expect(requests[0]).toContain(original);
            const requirement = 'legacy-' + randomUUID();
            const data = { ...binding, turnID, text: requirement, operation: 'steer' };
            expect(await rpc(data)).toMatchObject({ state: 'delivered' });
            // A newly received automation message doesn't own the running turn.
            latest = { ...binding, requestID: 'other', seq: 12, messageID: 'next' };
            expect(await rpc({ ...data, ...latest })).toMatchObject({ state: 'failed', reason: 'steer_target_changed' });
            expect(await rpc(data)).toMatchObject({ state: 'delivered' });
            release();
            expect(await finished).toEqual({ aborted: false });
            expect(requests).toHaveLength(2);
            expect(requests[1].split(requirement)).toHaveLength(2);
            expect(events.filter(event => event.type === 'task_started')).toHaveLength(1);
            expect(events.filter(event => event.type === 'task_complete')).toMatchObject([{ turn_id: data.turnID }]);
            expect(events.filter(event => event.type === 'agent_message').at(-1)).toMatchObject({ message: 'applied ' + requirement });
            latest = binding;
            expect(await rpc({ ...data, requestID: 'late' })).toMatchObject({ state: 'failed' });
        } finally {
            await close();
        }
    }, 25_000);

    it.each(['Stop', 'PostToolBatch'])('injects at Claude %s with only one SDK result', async boundary => {
        const file = join(home, 'fixture.txt');
        await writeFile(file, 'fixture');
        const { claudeRemoteLauncher } = await import('../claude/claudeRemoteLauncher');
        const { RpcHandlerManager } = await import('./rpc/RpcHandlerManager');
        const { ApiSessionClient } = await import('./apiSession');
        const { MessageQueue2 } = await import('../utils/MessageQueue2');
        const rpcHandlerManager = new RpcHandlerManager({ scopePrefix: binding.sessionID,
            encryptionKey: new Uint8Array(32), encryptionVariant: 'dataKey' });
        const rpc = (input: object) => rpcHandlerManager.invokeHandlerIfRegistered('dot-steer', input);
        const envelopes: SessionEnvelope[] = [];
        const hookSettingsPath = join(home, 'settings.json');
        await writeFile(hookSettingsPath, '{}');
        // Keep the real receiver, turn mapper, RPC registration, launcher and
        // bundled SDK. Replace only the remote session's persistence and push.
        const client = Object.assign(Object.create(ApiSessionClient.prototype), {
            sessionId: binding.sessionID, rpcHandlerManager,
            claudeSessionProtocolState: { currentTurnId: null },
            enqueueSessionProtocolEnvelopes: (batch: SessionEnvelope[]) => envelopes.push(...batch),
            getMetadata: () => ({ automationTask: true }), updateMetadata: vi.fn(), updateAgentState: vi.fn(),
            markUserMessageDelivered: vi.fn(), sendUsageData: vi.fn(), sendSessionEvent: vi.fn(),
        });
        const queue = new MessageQueue2(() => 'fixed');
        client.pendingMessageCallback = () => queue.push(original, { model: 'sonnet' }, [], binding.seq);
        client.routeIncomingMessage({ role: 'user', content: { type: 'text', text: original },
            meta: { sentFrom: 'happy-automation' } }, binding.seq, binding.messageID);
        const notify = vi.fn();
        const launcher = { client, queue, path: home, hookSettingsPath, allowedTools: [], sessionId: null,
            consumeOneTimeFlags: vi.fn(), onSessionFound: vi.fn(), onThinkingChange: vi.fn(),
            api: { push: () => ({ sendSessionNotification: notify }) } } as unknown as Session;
        const requests: string[] = [];
        let requirement = '';
        let release!: () => void;
        const peer = createServer(async (request, response) => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(chunk);
            if (!request.url?.startsWith('/v1/messages')) return void response.writeHead(404).end();
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const inputs = JSON.stringify(body.messages);
            const reply = () => {
                const text = requirement && inputs.includes(requirement) ? 'applied ' + requirement : 'first response';
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                const send = (type: string, fields: object) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
                send('message_start', { message: { id: randomUUID(), type: 'message', role: 'assistant', model: body.model,
                    content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } });
                const tool = boundary === 'PostToolBatch' && inputs.includes(original) && requests.length === 1;
                if (tool) {
                    send('content_block_start', { index: 0, content_block: { type: 'tool_use', name: 'Read', id: 'toolu_fixture', input: {} } });
                    send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: file }) } });
                } else {
                    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
                    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
                }
                send('content_block_stop', { index: 0 });
                send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
                send('message_stop', {});
                response.end();
            };
            if (inputs.includes(original) && requests.push(inputs) === 1) release = reply;
            else reply();
        });
        await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
        vi.stubEnv('ANTHROPIC_BASE_URL', 'http://127.0.0.1:' + (peer.address() as { port: number }).port);
        const running = claudeRemoteLauncher(launcher);
        try {
            await vi.waitFor(() => expect(requests[0]).toContain(original), { timeout: 15_000 });
            requirement = 'legacy-' + randomUUID();
            const turnID = client.claudeTurnID;
            expect(turnID).toBeTruthy();
            const data = { ...binding, turnID, operation: 'steer', text: requirement };
            const sent = rpc(data);
            expect(await rpc({ ...data, operation: 'receipt' })).toMatchObject({ state: 'pending' });
            release();
            await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce(), { timeout: 10_000 });
            await sent;
            expect(requests).toHaveLength(2);
            expect(requests[1].split(requirement)).toHaveLength(2);
            expect(envelopes.filter(row => row.ev.t === 'turn-start')).toMatchObject([{ turn: turnID }]);
            expect(envelopes.filter(row => row.ev.t === 'turn-end')).toMatchObject([{ turn: turnID, ev: { status: 'completed' } }]);
            expect(envelopes.filter(row => row.ev.t === 'text').at(-1)).toMatchObject({ turn: turnID, ev: { text: 'applied ' + requirement } });
            expect(await rpc({ ...data, operation: 'receipt' })).toMatchObject({ state: 'delivered' });
        } finally {
            await rpcHandlerManager.invokeHandlerIfRegistered('switch', {});
            await running;
            peer.close();
            peer.closeAllConnections();
        }
    }, 30_000);
});
