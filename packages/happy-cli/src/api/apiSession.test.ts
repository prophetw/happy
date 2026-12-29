import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiSessionClient } from './apiSession';
import { decodeBase64, decrypt, decryptBlob, encodeBase64, encrypt, encryptBlob } from './encryption';
import type { Update } from './types';
import { logger } from '@/ui/logger';
import { registerCommonHandlers } from '../modules/common/registerCommonHandlers';
import { SDKToLogConverter } from '@/claude/utils/sdkToLogConverter';

const {
    mockIo,
    mockAxiosGet,
    mockAxiosPost,
    mockAxiosPut,
    mockBackoff,
    mockDelay,
    mockShouldReconnect
} = vi.hoisted(() => ({
    mockIo: vi.fn(),
    mockAxiosGet: vi.fn(),
    mockAxiosPost: vi.fn(),
    mockAxiosPut: vi.fn(),
    mockBackoff: vi.fn(async <T>(callback: () => Promise<T>) => {
        let lastError: unknown;
        for (let i = 0; i < 20; i += 1) {
            try {
                return await callback();
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError;
    }),
    mockDelay: vi.fn(async () => undefined),
    mockShouldReconnect: vi.fn(() => true)
}));

vi.mock('socket.io-client', () => ({
    io: mockIo
}));

vi.mock('axios', () => ({
    default: {
        get: mockAxiosGet,
        post: mockAxiosPost,
        put: mockAxiosPut
    }
}));

vi.mock('@/configuration', () => ({
    configuration: {
        serverUrl: 'https://server.test'
    }
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn()
    }
}));

vi.mock('@/api/rpc/RpcHandlerManager', () => ({
    RpcHandlerManager: class {
        registerHandler = vi.fn();
        onSocketConnect = vi.fn();
        onSocketDisconnect = vi.fn();
        handleRequest = vi.fn(async () => '');
    }
}));

vi.mock('@/modules/common/registerCommonHandlers', () => ({
    registerCommonHandlers: vi.fn()
}));

vi.mock('@/utils/time', () => ({
    backoff: mockBackoff,
    delay: mockDelay
}));

vi.mock('@/utils/lidState', () => ({
    shouldReconnect: mockShouldReconnect,
    retainReconnectCapabilityMonitor: vi.fn(),
    releaseReconnectCapabilityMonitor: vi.fn()
}));

type SocketHandler = (...args: any[]) => void;
type SocketHandlers = Record<string, SocketHandler[]>;

function makeSession() {
    return {
        id: 'test-session-id',
        seq: 0,
        metadata: {
            path: '/tmp',
            host: 'localhost',
            homeDir: '/home/user',
            happyHomeDir: '/home/user/.happy',
            happyLibDir: '/home/user/.happy/lib',
            happyToolsDir: '/home/user/.happy/tools'
        },
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        encryptionKey: new Uint8Array(32),
        encryptionVariant: 'legacy' as const
    };
}

function encryptContent(session: ReturnType<typeof makeSession>, content: unknown): string {
    return encodeBase64(encrypt(session.encryptionKey, session.encryptionVariant, content));
}

function createNewMessageUpdate(seq: number, encryptedContent: string): Update {
    return {
        id: `upd-${seq}`,
        seq,
        createdAt: Date.now(),
        body: {
            t: 'new-message',
            sid: 'test-session-id',
            message: {
                id: `msg-${seq}`,
                seq,
                localId: null,
                content: {
                    t: 'encrypted',
                    c: encryptedContent
                },
                createdAt: Date.now(),
                updatedAt: Date.now(),
            }
        }
    };
}

async function waitForCheck(check: () => void, timeoutMs = 2000) {
    const startedAt = Date.now();
    let lastError: unknown;
    while (Date.now() - startedAt < timeoutMs) {
        try {
            check();
            return;
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
    }
    throw lastError;
}

describe('ApiSessionClient v3 messages API migration', () => {
    let socketHandlers: SocketHandlers;
    let mockSocket: any;
    let session: ReturnType<typeof makeSession>;

    const emitSocketEvent = (event: string, ...args: any[]) => {
        const handlers = socketHandlers[event] || [];
        handlers.forEach((handler) => handler(...args));
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mockShouldReconnect.mockReturnValue(true);
        socketHandlers = {};
        session = makeSession();
        mockSocket = {
            connected: true,
            timeout: vi.fn(() => mockSocket),
            connect: vi.fn(),
            on: vi.fn((event: string, handler: SocketHandler) => {
                if (!socketHandlers[event]) {
                    socketHandlers[event] = [];
                }
                socketHandlers[event].push(handler);
            }),
            off: vi.fn(),
            emit: vi.fn(),
            emitWithAck: vi.fn(async () => ({ result: 'error' })),
            volatile: {
                emit: vi.fn()
            },
            close: vi.fn()
        };

        mockIo.mockReturnValue(mockSocket);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('checks Relay for late user input even after the session socket is closed', async () => {
        const client = new ApiSessionClient('fixture-token', session);
        const row = (seq: number, body: unknown) => ({
            seq, content: {t: 'encrypted', c: encryptContent(session, body)},
        });
        mockAxiosGet.mockResolvedValueOnce({data:{hasMore:false,messages:[row(11,{role:'agent',content:'done'})]}});
        expect(await client.confirmNoLaterUserInput(10)).toBe(true);
        await client.close();
        mockAxiosGet.mockResolvedValueOnce({data:{hasMore:false,messages:[row(11,{role:'user',content:'new input'})]}});
        expect(await client.confirmNoLaterUserInput(10)).toBe(false);
        mockAxiosGet.mockResolvedValueOnce({data:{hasMore:false,messages:[row(12,{role:'agent',content:'unexpected gap'})]}});
        expect(await client.confirmNoLaterUserInput(10)).toBe(false);
    });

    it('reports permission transitions without exposing the request details', async () => {
        const client = new ApiSessionClient('token', session);
        mockSocket.emitWithAck.mockImplementation(async (_event: string, { expectedVersion, agentState }: any) => ({
            result: 'success', version: expectedVersion + 1, agentState,
        }));
        try {
            await client.updateAgentState(state => ({ ...state, requests: { request: { tool: 'Bash', arguments: { input: 'private' }, createdAt: 1 } } }));
            expect(mockSocket.emitWithAck.mock.calls[0][1].attention).toEqual({ kind: 'permission', at: expect.any(Number), visibility: 'normal' });
            await client.updateAgentState(state => ({ ...state, controlledByUser: true }));
            expect(mockSocket.emitWithAck.mock.calls[1][1].attention).toBeUndefined();
            await client.updateAgentState(state => ({ ...state, requests: {} }));
            expect(mockSocket.emitWithAck.mock.calls[2][1].attention).toEqual({ kind: null, at: expect.any(Number), visibility: 'normal' });
        } finally {
            await client.close();
        }
    });

    it('uses the same receive loop for durable consumers and advances only after checkpoint', async () => {
        const checkpoint = vi.fn();
        mockAxiosGet.mockResolvedValueOnce({ data: { messages: [(createNewMessageUpdate(5, encryptContent(session, { role: 'user', content: { type: 'text', text: 'offline input' } })) as any).body.message], hasMore: false } });
        const client = new ApiSessionClient('fake-token', session, undefined, {
            serverUrl: 'http://127.0.0.1:1234', commonHandlers: false,
            receive: { afterSeq: 4, onMessage: checkpoint },
        });
        try {
            emitSocketEvent('connect');
            await waitForCheck(() => expect(checkpoint).toHaveBeenCalledTimes(1));
            expect(registerCommonHandlers).not.toHaveBeenCalled();
            expect(checkpoint.mock.calls[0][0]).toMatchObject({ seq: 5, body: { content: { text: 'offline input' } } });
            expect((client as any).lastReceivedSeq).toBe(5);
            expect(mockAxiosGet.mock.calls[0][0]).toBe('http://127.0.0.1:1234/v3/sessions/test-session-id/messages');
        } finally { await client.close(); }
    });

    it('does not advance a durable cursor until the checkpoint succeeds', async () => {
        let client: ApiSessionClient;
        const cursors: number[] = [];
        const checkpoint = vi.fn(() => {
            cursors.push((client as any).lastReceivedSeq);
            if (cursors.length === 1) throw Error('disk temporarily unavailable');
        });
        const message = (createNewMessageUpdate(1, encryptContent(session, { role: 'user', content: { type: 'text', text: 'one' } })) as any).body.message;
        mockAxiosGet.mockResolvedValue({ data: { messages: [message], hasMore: false } });
        client = new ApiSessionClient('fake-token', session, undefined, { commonHandlers: false, receive: { afterSeq: 0, onMessage: checkpoint } });
        try {
            emitSocketEvent('connect');
            await waitForCheck(() => expect((client as any).lastReceivedSeq).toBe(1));
            expect(cursors).toEqual([0, 0]);
        } finally { await client.close(); }
    });

    it('resumes ordinary input after the delivered cursor without replaying older prompts', async () => {
        const onUserMessage = vi.fn();
        const oldPrompt = { role: 'user', content: { type: 'text', text: 'already delivered' } };
        const pendingPrompt = { role: 'user', content: { type: 'text', text: 'still pending' } };
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    (createNewMessageUpdate(40, encryptContent(session, oldPrompt)) as any).body.message,
                    (createNewMessageUpdate(41, encryptContent(session, pendingPrompt)) as any).body.message,
                ],
                hasMore: false,
            },
        });
        const client = new ApiSessionClient('fake-token', session, undefined, {
            commonHandlers: false,
            initialReceivedSeq: 40,
        });
        client.onUserMessage(onUserMessage);
        try {
            emitSocketEvent('connect');
            await waitForCheck(() => expect(onUserMessage).toHaveBeenCalledTimes(1));
            expect(onUserMessage).toHaveBeenCalledWith(expect.objectContaining({
                seq: 41,
                content: { type: 'text', text: 'still pending' },
            }));
            expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(40);
            expect((client as any).lastReceivedSeq).toBe(41);
        } finally { await client.close(); }
    });

    it('delivers the new queued input even when the first reconnect fetch already contains it', async () => {
        vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', session.id);
        vi.stubEnv('HAPPY_RECONNECT_AFTER_SEQ', '40');
        const onUserMessage = vi.fn();
        const row = (seq: number) => (createNewMessageUpdate(seq, encryptContent(session, {
            role: 'user', content: { type: 'text', text: String(seq) },
        })) as any).body.message;
        mockAxiosGet.mockResolvedValueOnce({ data: { messages: [row(40), row(41)], hasMore: false } });
        const client = new ApiSessionClient('fake-token', session, undefined, { initialReceivedSeq: 3 });
        client.skipExistingMessages();
        client.onUserMessage(onUserMessage);
        try {
            emitSocketEvent('connect');
            await waitForCheck(() => expect(mockAxiosGet).toHaveBeenCalled());
            expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(40);
            await waitForCheck(() => expect(onUserMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seq: 41 })));
        } finally {
            await client.close();
            vi.unstubAllEnvs();
        }
    });

    it('holds socket and catch-up delivery until a waking runner releases its checkpoint', async () => {
        vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', session.id);
        vi.stubEnv('HAPPY_RECONNECT_AFTER_SEQ', '45');
        const client = new ApiSessionClient('fake-token', session, undefined, {
            initialReceivedSeq: 40, deferMessageReception: true,
        });
        const onUserMessage = vi.fn();
        const update = createNewMessageUpdate(41, encryptContent(session, {
            role: 'user', content: { type: 'text', text: 'wake input' },
        }));
        mockAxiosGet.mockResolvedValue({ data: { messages: [(update.body as any).message], hasMore: false } });
        client.onUserMessage(onUserMessage);
        try {
            emitSocketEvent('connect');
            emitSocketEvent('update', update);
            expect(mockAxiosGet).not.toHaveBeenCalled();
            expect(onUserMessage).not.toHaveBeenCalled();

            client.resumeMessageReception();
            await waitForCheck(() => expect(onUserMessage).toHaveBeenCalledOnce());
            expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(40);
            expect(onUserMessage).toHaveBeenCalledWith(expect.objectContaining({ seq: 41 }));

            emitSocketEvent('update', update);
            await waitForCheck(() => expect(mockAxiosGet).toHaveBeenCalledTimes(2));
            expect(onUserMessage).toHaveBeenCalledOnce();
        } finally {
            await client.close();
            vi.unstubAllEnvs();
        }
    });

    it('retries from the wake checkpoint through a gap and an unreadable row before routing later input', async () => {
        const client = new ApiSessionClient('fake-token', session, undefined, {
            initialReceivedSeq: 40, deferMessageReception: true,
        });
        const row = (seq: number) => ({
            id: String(seq), seq, localId: null, content: { t: 'encrypted', c: encryptContent(session, {
                role: 'user', content: { type: 'text', text: String(seq) },
            }) },
        });
        const later = row(42);
        const first = row(41);
        const unreadable = { ...first, content: { t: 'encrypted', c: 'invalid' } };
        mockAxiosGet.mockResolvedValueOnce({ data: { messages: [later], hasMore: false } })
            .mockResolvedValueOnce({ data: { messages: [unreadable, later], hasMore: false } })
            .mockResolvedValueOnce({ data: { messages: [first, later], hasMore: false } });
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        try {
            client.resumeMessageReception();
            await waitForCheck(() => expect(onUserMessage).toHaveBeenCalledTimes(2));
            expect(mockAxiosGet.mock.calls.map(([, options]) => options.params.after_seq)).toEqual([40, 40, 40]);
            expect(onUserMessage.mock.calls.map(([message]) => message.seq)).toEqual([41, 42]);
        } finally { await client.close(); }
    });

    it('requires a committed receipt for each output before confirming a sleep checkpoint', async () => {
        const client = new ApiSessionClient('fake-token', session, undefined, { requireOutboxReceipts: true });
        const deadline = new AbortController();
        vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
        let acknowledge!: (value: unknown) => void;
        mockAxiosPost.mockResolvedValueOnce({ data: { messages: [] } })
            .mockReturnValueOnce(new Promise(resolve => { acknowledge = resolve; }));
        mockAxiosGet.mockResolvedValue({ data: { messages: [], hasMore: false } });
        try {
            client.sendSessionEvent({ type: 'ready' });
            const unconfirmed = client.confirmSleepCheckpoint(40);
            await waitForCheck(() => expect(mockAxiosPost).toHaveBeenCalledTimes(2));
            expect(await client.confirmSleepCheckpoint(40, { waitForReceipts: false })).toBe(false);
            deadline.abort();
            expect(await unconfirmed).toBe(false);
            expect(mockAxiosGet).not.toHaveBeenCalled();
            const { localId } = mockAxiosPost.mock.calls[0][1].messages[0];
            expect(mockAxiosPost.mock.calls[1][1].messages[0].localId).toBe(localId);

            acknowledge({ data: { messages: [{ id: 'committed', seq: 41, localId }] } });
            expect(await client.confirmSleepCheckpoint(40)).toBe(true);
            expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(40);
        } finally {
            await client.close();
        }
    });

    it('checks receipts without reading history, then verifies a long turn without rescanning its prefix', async () => {
        const client = new ApiSessionClient('fake-token', session, undefined, { requireOutboxReceipts: true });
        const content = { t: 'encrypted', c: encryptContent(session, { role: 'agent', content: 'output' }) };
        const rows = Array.from({ length: 16084 }, (_, i) => ({ seq: i + 11, content }));
        mockAxiosGet.mockImplementation(async (_url, { params }) => {
            const later = rows.filter(row => row.seq > params.after_seq);
            return { data: { messages: later.slice(0, params.limit), hasMore: later.length > params.limit } };
        });
        try {
            expect(client.hasConfirmedOutbox()).toBe(true);
            expect(mockAxiosGet).not.toHaveBeenCalled();
            expect(await client.confirmSleepCheckpoint(10)).toBe(true);
            expect(mockAxiosGet.mock.calls.length).toBeLessThanOrEqual(33);
            expect(await client.confirmSleepCheckpoint(10)).toBe(true);
            expect(mockAxiosGet.mock.lastCall?.[1].params.after_seq).toBe(16094);

            rows.push({ seq: 16095, content: { t: 'encrypted', c: encryptContent(session, {
                role: 'user', content: { type: 'text', text: 'Arrived during handoff' },
            }) } });
            expect(await client.confirmSleepCheckpoint(10)).toBe(false);
            expect(mockAxiosGet.mock.lastCall?.[1].params.after_seq).toBe(16094);
        } finally { await client.close(); }
    });

    it('uses the shared outbox with stable identities, encrypted readback and independent receive cursor', async () => {
        const envelope = { id: 'native-item', time: 1000, role: 'agent', turn: 'turn', ev: { t: 'text', text: 'reply' } } as const;
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockRejectedValueOnce(Error('ack lost')).mockResolvedValue({ data: { messages: [{ localId: 'stable-output', seq: 7 }] } });
        const body = { role: 'session', content: envelope, meta: { sentFrom: 'cli' } };
        mockAxiosGet.mockResolvedValue({ data: { messages: [{ seq: 7, localId: 'stable-output', content: { t: 'encrypted', c: encryptContent(session, body) } }], hasMore: false } });
        try {
            await Promise.all([client.sendSessionProtocolMessageVerified(envelope, 'stable-output'), client.sendSessionProtocolMessageVerified(envelope, 'stable-output')]);
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
            expect(mockAxiosPost.mock.calls.map(call => call[1].messages[0].localId)).toEqual(['stable-output', 'stable-output']);
            expect((client as any).pendingOutbox).toHaveLength(0);
            expect((client as any).lastReceivedSeq).toBe(0);
        } finally { await client.close(); }
    });

    it('keeps a verified output pending until encrypted readback matches', async () => {
        const envelope = { id: 'native-item', time: 1000, role: 'agent', turn: 'turn', ev: { t: 'text', text: 'reply' } } as const;
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValue({ data: { messages: [{ localId: 'stable-output', seq: 7 }] } });
        const stored = (text: string) => ({ data: { messages: [{ seq: 7, localId: 'stable-output', content: { t: 'encrypted', c: encryptContent(session, { role: 'session', content: { ...envelope, ev: { ...envelope.ev, text } }, meta: { sentFrom: 'cli' } }) } }], hasMore: false } });
        let delivered = false;
        mockAxiosGet.mockResolvedValueOnce(stored('wrong reply')).mockImplementation(async () => { expect(delivered).toBe(false); return stored('reply'); });
        try {
            await client.sendSessionProtocolMessageVerified(envelope, 'stable-output').then(() => { delivered = true; });
            expect(delivered).toBe(true); expect(mockAxiosGet).toHaveBeenCalledTimes(2);
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        } finally { await client.close(); }
    });

    it.each([
        { source: 'automation', meta: { sentFrom: 'happy-automation' } },
        { source: 'Dot send', meta: { dotSendRequestId: 'resume' } },
        { source: 'resumed task', meta: {}, automationTask: true as const },
        { source: 'manual chat', meta: {} },
    ])('keeps the correct order and IDs after a disconnected POST with more than 50 queued events ($source)',
        async ({ source, meta, automationTask }) => {
            const client = new ApiSessionClient('fake-token', { ...session, metadata: { ...session.metadata, automationTask } });
            let release!: () => void;
            const gate = new Promise<void>(resolve => { release = resolve; });
            mockAxiosPost.mockImplementationOnce(async () => {
                await gate;
                throw new Error('connection lost');
            }).mockImplementation(async (_url, body) => ({ data: { messages: body.messages.map((row: any, n: number) =>
                ({ localId: row.localId, seq: n + 1, id: 'receipt-' + n })) } }));
            try {
                emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, {
                    role: 'user', content: { type: 'text', text: 'work' }, meta,
                })));
                const base = { time: 1, role: 'agent', turn: 'task' } as const;
                client.sendSessionProtocolMessage({ ...base, id: 'start', ev: { t: 'turn-start' } });
                await waitForCheck(() => expect(mockAxiosPost).toHaveBeenCalledTimes(1));
                for (let n = 0; n < 60; n++) {
                    client.sendSessionProtocolMessage({ ...base, id: 'item-' + n, ev: { t: 'text', text: 'item-' + n } });
                }
                client.sendSessionProtocolMessage({ ...base, id: 'end', ev: { t: 'turn-end', status: 'completed' } });
                const ids = (client as any).pendingOutbox.map((entry: any) => entry.localId);
                release();
                await waitForCheck(() => expect((client as any).pendingOutbox).toHaveLength(0));
                const batches = mockAxiosPost.mock.calls.map(([, body]) => body.messages);
                expect(batches.map(batch => batch.length)).toEqual([1, 50, 12]);
                const manual = source === 'manual chat';
                expect(batches[manual ? 2 : 1][0]).toEqual(batches[0][0]);
                expect(batches.slice(1).flat().map(row => row.localId)).toEqual(manual ? [...ids.slice(-50), ...ids.slice(0, -50)] : ids);
                expect(client.hasInput(1, 'msg-1')).toBe(source === 'automation');
            } finally { release(); await client.close(); }
        },
    );

    it('delivers 50 hosted envelopes FIFO with one POST/readback and leaves the receive cursor untouched', async () => {
        const entries = Array.from({ length: 50 }, (_, n) => ({ localId: `stable-${n}`, envelope: { id: `item-${n}`, time: 1000, role: 'agent', turn: 'turn', ev: { t: 'text', text: '文🙂', textOffset: n } } as const }));
        const client = new ApiSessionClient('fake-token', session);
        let stored: any[] = [];
        mockAxiosPost.mockImplementation(async (_url, body) => {
            stored = body.messages.map((row: any, n: number) => ({ seq: n + 7, localId: row.localId, content: { t: 'encrypted', c: row.content } }));
            expect(body.messages.every((row: any) => Object.keys(row).sort().join(',') === 'content,localId')).toBe(true);
            return { data: { messages: stored } };
        });
        mockAxiosGet.mockImplementation(async () => ({ data: { messages: stored, hasMore: false } }));
        try {
            expect(await client.sendSessionProtocolMessagesVerified(entries)).toEqual(entries.map(row => row.localId));
            expect(mockAxiosPost).toHaveBeenCalledTimes(1); expect(mockAxiosGet).toHaveBeenCalledTimes(1);
            expect((client as any).lastReceivedSeq).toBe(0);
            await expect(client.sendSessionProtocolMessagesVerified([...entries, entries[0]])).rejects.toThrow('session_output_batch_invalid');
        } finally { await client.close(); }
    });

    it('removes only verified partial receipts and retries the unknown IDs with their original bodies', async () => {
        const entries = [0, 1].map(n => ({ localId: `partial-${n}`, envelope: { id: `item-${n}`, time: 1, role: 'agent', ev: { t: 'text', text: '字' } } as const }));
        const client = new ApiSessionClient('fake-token', session); let stored: any[] = [];
        mockAxiosPost.mockImplementation(async (_url, body) => {
            stored = body.messages.map((row: any, n: number) => ({ seq: n + 7, localId: row.localId, content: { t: 'encrypted', c: row.content } }));
            return { data: { messages: mockAxiosPost.mock.calls.length === 1 ? stored.slice(0, 1) : stored } };
        });
        mockAxiosGet.mockImplementation(async () => ({ data: { messages: stored, hasMore: false } }));
        try {
            expect(await client.sendSessionProtocolMessagesVerified(entries)).toEqual(entries.map(row => row.localId));
            expect(mockAxiosPost.mock.calls.map(call => call[1].messages.map((row: any) => row.localId))).toEqual([['partial-0', 'partial-1'], ['partial-1']]);
            expect(mockAxiosPost.mock.calls[1][1].messages[0].content).toBe(mockAxiosPost.mock.calls[0][1].messages[1].content);
        } finally { await client.close(); }
    });

    it('rechecks a batch after relay generation changes during readback and rejects identity changes atomically', async () => {
        const entry = { localId: 'generation-id', envelope: { id: 'native', time: 1, role: 'agent', ev: { t: 'text', text: 'body' } } as const };
        const client = new ApiSessionClient('fake-token', session); let stored: any[] = [];
        mockAxiosPost.mockImplementation(async (_url, body) => {
            stored = body.messages.map((row: any) => ({ seq: 8, localId: row.localId, content: { t: 'encrypted', c: row.content } }));
            return { data: { messages: stored } };
        });
        mockAxiosGet.mockImplementation(async () => { if (mockAxiosGet.mock.calls.length === 1) (client as any).relayGeneration++; return { data: { messages: stored } }; });
        try {
            expect(await client.sendSessionProtocolMessagesVerified([entry])).toEqual([entry.localId]);
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
            (client as any).pendingOutbox.push({ localId: 'conflict', content: encryptContent(session, { different: true }) });
            await expect(client.sendSessionProtocolMessagesVerified([entry, { ...entry, localId: 'conflict' }])).rejects.toThrow('session_output_identity_conflict');
            expect((client as any).pendingOutbox.map((row: any) => row.localId)).toEqual(['conflict']);
        } finally { await client.close(); }
    });

    it('returns only the verified subset at the bounded deadline and retains unknown identities', async () => {
        vi.useFakeTimers();
        const entries = [0, 1].map(n => ({ localId: `deadline-${n}`, envelope: { id: `e-${n}`, time: 1, role: 'agent', ev: { t: 'text', text: '字' } } as const }));
        const client = new ApiSessionClient('fake-token', session); let stored: any[] = [], resume: (() => void) | undefined;
        mockAxiosPost.mockImplementation(async (_url, body) => {
            if (mockAxiosPost.mock.calls.length > 1) await new Promise<void>(resolve => { resume = resolve; });
            stored = body.messages.map((row: any, n: number) => ({ seq: n + 7, localId: row.localId, content: { t: 'encrypted', c: row.content } }));
            return { data: { messages: stored.filter(row => row.localId === 'deadline-0') } };
        });
        mockAxiosGet.mockImplementation(async () => ({ data: { messages: stored } }));
        try {
            const result = client.sendSessionProtocolMessagesVerified(entries);
            await vi.advanceTimersByTimeAsync(12001);
            expect(await result).toEqual(['deadline-0']);
            expect((client as any).pendingOutbox.map((row: any) => row.localId)).toEqual(['deadline-1']);
            expect((client as any).deliveryWaiters.size).toBe(0);
        } finally { await client.close(); resume?.(); await vi.advanceTimersByTimeAsync(0); vi.useRealTimers(); }
    });

    it('reports rejected durable metadata and state updates with bounded retries', async () => {
        const client = new ApiSessionClient('fake-token', session, undefined, { commonHandlers: false, receive: { afterSeq: 0, onMessage: () => {} } });
        try {
            mockSocket.emitWithAck.mockResolvedValue({ result: 'error' });
            await expect(client.updateMetadata(metadata => metadata)).rejects.toThrow('session_state_update_rejected');
            expect(mockSocket.emitWithAck).toHaveBeenCalledTimes(2);
            mockSocket.emitWithAck.mockClear();
            await expect(client.updateAgentState(state => state)).rejects.toThrow('session_state_update_rejected');
            expect(mockSocket.emitWithAck).toHaveBeenCalledTimes(2);
        } finally { await client.close(); }
    });

    it('skips emitting metadata updates when skipIfUnchanged returns the same reference', async () => {
        const client = new ApiSessionClient('fake-token', session, undefined, { commonHandlers: false, receive: { afterSeq: 0, onMessage: () => {} } });
        try {
            mockSocket.emitWithAck.mockClear();
            await client.updateMetadata(metadata => metadata, undefined, true);
            expect(mockSocket.emitWithAck).not.toHaveBeenCalled();
        } finally { await client.close(); }
    });

    it('scans backward for the newest meaningful message timestamp and ignores non-chat rows', async () => {
        const client = new ApiSessionClient('fake-token', session, undefined, { commonHandlers: false });
        const enc = (body: unknown) => encodeBase64(encrypt(session.encryptionKey, session.encryptionVariant, body));
        mockAxiosGet
            .mockResolvedValueOnce({
                data: {
                    hasMore: true,
                    messages: [
                        { id: 'e3', seq: 5, localId: null, createdAt: 9000, updatedAt: 9000, content: { t: 'encrypted', c: enc({ role: 'session', content: { type: 'session', data: { id: 'e3', time: 9000, role: 'agent', turn: 't1', ev: { t: 'turn-end', status: 'completed' } } } }) } },
                        { id: 'e2', seq: 4, localId: null, createdAt: 8000, updatedAt: 8000, content: { t: 'encrypted', c: enc({ role: 'session', content: { type: 'session', data: { id: 'e2', time: 8000, role: 'agent', turn: 't1', ev: { t: 'tool-call-start', call: 'c1', name: 'bash', title: 'bash', description: 'run', args: {} } } } }) } },
                    ],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    hasMore: false,
                    messages: [
                        { id: 'm2', seq: 3, localId: null, createdAt: 7000, updatedAt: 7000, content: { t: 'encrypted', c: enc({ role: 'session', content: { type: 'session', data: { id: 'm2', time: 7000, role: 'agent', turn: 't1', ev: { t: 'text', text: '09:03 回复' } } } }) } },
                        { id: 'm1', seq: 2, localId: null, createdAt: 6000, updatedAt: 6000, content: { t: 'encrypted', c: enc({ role: 'user', content: { type: 'text', text: '你好' } }) } },
                    ],
                },
            });
        try {
            expect(await client.findLatestMeaningfulMessageAt({ maxPages: 3, pageSize: 2 })).toBe(7000);
            expect(mockAxiosGet).toHaveBeenCalledTimes(2);
            expect(mockAxiosGet.mock.calls[0]?.[1]?.params).toEqual({ before_seq: 2_147_483_647, limit: 2 });
            expect(mockAxiosGet.mock.calls[1]?.[1]?.params).toEqual({ before_seq: 4, limit: 2 });
        } finally { await client.close(); }
    });

    it('passes server createdAt to receive.onMessage and onMessageCommitted', async () => {
        const received: any[] = [];
        const committed: any[] = [];
        const enc = (body: unknown) => encodeBase64(encrypt(session.encryptionKey, session.encryptionVariant, body));
        mockAxiosGet.mockResolvedValue({
            data: {
                hasMore: false,
                messages: [
                    { id: 'in-1', seq: 1, localId: 'l-in', createdAt: 4200, updatedAt: 4200, content: { t: 'encrypted', c: enc({ role: 'user', content: { type: 'text', text: 'hi' } }) } },
                ],
            },
        });
        mockAxiosPost.mockImplementation(async (_url, body) => ({
            data: {
                messages: body.messages.map((row: any, idx: number) => ({
                    id: `out-${idx}`, seq: 2 + idx, localId: row.localId, createdAt: 5500 + idx, updatedAt: 5500 + idx,
                })),
            },
        }));
        const client = new ApiSessionClient('fake-token', session, undefined, {
            commonHandlers: false,
            receive: { afterSeq: 0, onMessage: msg => { received.push(msg); } },
            onMessageCommitted: info => { committed.push(info); },
        });
        try {
            await (client as any).fetchMessages();
            expect(received[0]).toMatchObject({ id: 'in-1', seq: 1, createdAt: 4200 });
            client.sendSessionProtocolMessage({ id: 'env-1', time: 5000, role: 'agent', turn: 't1', ev: { t: 'text', text: 'ok' } });
            await vi.waitFor(() => expect(committed).toEqual([expect.objectContaining({ seq: 2, createdAt: 5500 })]));
        } finally { await client.close(); }
    });

    it('registers core socket handlers and connects', () => {
        new ApiSessionClient('fake-token', session);

        expect(mockSocket.on).toHaveBeenCalledWith('connect', expect.any(Function));
        expect(mockSocket.on).toHaveBeenCalledWith('disconnect', expect.any(Function));
        expect(mockSocket.on).toHaveBeenCalledWith('update', expect.any(Function));
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);
    });

    it('retries after initial socket connection error', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;

        const client = new ApiSessionClient('fake-token', session);

        expect(mockSocket.connect).toHaveBeenCalledTimes(1);

        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));

        await vi.advanceTimersByTimeAsync(1000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(3000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(3);

        await client.close();
    });

    it('rechecks reconnect eligibility before the delayed retry fires', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;

        const client = new ApiSessionClient('fake-token', session);
        mockShouldReconnect.mockReset();
        mockShouldReconnect.mockReturnValueOnce(true).mockReturnValue(false);
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));

        await vi.advanceTimersByTimeAsync(1000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);

        await client.close();
    });

    it('never reconnects after close, including from an already scheduled retry', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;

        const client = new ApiSessionClient('fake-token', session);
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));
        expect(vi.getTimerCount()).toBe(2);

        await client.close();
        await client.close();
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);
        emitSocketEvent('disconnect', 'transport close');
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(vi.getTimerCount()).toBe(0);
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);
        expect(mockSocket.close).toHaveBeenCalledOnce();
    });

    it('closes a late connection without registering RPC handlers or fetching messages', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;
        const client = new ApiSessionClient('fake-token', session);
        await client.close();

        mockSocket.close.mockImplementation(() => {
            mockSocket.connected = false;
            emitSocketEvent('disconnect', 'io client disconnect');
        });
        mockSocket.connected = true;
        emitSocketEvent('connect');
        await vi.advanceTimersByTimeAsync(10_000);

        expect(mockSocket.close).toHaveBeenCalledTimes(2);
        expect(mockSocket.connected).toBe(false);
        expect(mockSocket.connect).toHaveBeenCalledOnce();
        expect(client.rpcHandlerManager.onSocketConnect).not.toHaveBeenCalled();
        expect(mockAxiosGet).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('clears both retries on connect and can reconnect after a later disconnect', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;
        mockAxiosGet.mockResolvedValueOnce({ data: { messages: [], hasMore: false } });
        const client = new ApiSessionClient('fake-token', session);
        emitSocketEvent('connect_error', new Error('ECONNREFUSED'));
        expect(vi.getTimerCount()).toBe(2);

        mockSocket.connected = true;
        emitSocketEvent('connect');
        expect(vi.getTimerCount()).toBe(0);
        expect(client.rpcHandlerManager.onSocketConnect).toHaveBeenCalledWith(mockSocket);
        expect(mockAxiosGet).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mockSocket.connect).toHaveBeenCalledOnce();

        mockSocket.connected = false;
        emitSocketEvent('disconnect', 'transport close');
        expect(vi.getTimerCount()).toBe(2);
        await vi.advanceTimersByTimeAsync(1000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(2000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(3);

        await client.close();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('queues codex message to v3 outbox, sends once, and drains outbox', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        localId: 'local-1',
                        createdAt: 1,
                        updatedAt: 1
                    }
                ]
            }
        });

        client.sendCodexMessage({ type: 'delta', text: 'hello' });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);
        expect(typeof payload.messages[0].localId).toBe('string');
        expect((client as any).pendingOutbox).toHaveLength(0);
        // Sending must not move the receive cursor: that seq is ours.
        expect((client as any).lastReceivedSeq).toBe(0);

        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'delta', text: 'hello' }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('accumulates multiple pending outbox messages into one follow-up batch', async () => {
        const client = new ApiSessionClient('fake-token', session);

        type PostResponse = {
            data: {
                messages: Array<{ id: string; seq: number; localId: string; createdAt: number; updatedAt: number }>;
            };
        };
        let resolveFirstPost!: (value: PostResponse) => void;
        mockAxiosPost
            .mockImplementationOnce(() => new Promise<PostResponse>((resolve) => {
                resolveFirstPost = resolve;
            }))
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        { id: 'msg-2', seq: 2, localId: 'local-2', createdAt: 2, updatedAt: 2 },
                        { id: 'msg-3', seq: 3, localId: 'local-3', createdAt: 3, updatedAt: 3 }
                    ]
                }
            });

        client.sendCodexMessage({ type: 'first' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        client.sendCodexMessage({ type: 'second' });
        client.sendCodexMessage({ type: 'third' });

        resolveFirstPost({
            data: {
                messages: [
                    { id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }
                ]
            }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        });

        const secondPayload = mockAxiosPost.mock.calls[1][1];
        expect(secondPayload.messages).toHaveLength(2);
        expect((client as any).pendingOutbox).toHaveLength(0);
        expect((client as any).lastReceivedSeq).toBe(0);
    });

    it('retries failed POST and succeeds without dropping queued messages', async () => {
        const client = new ApiSessionClient('fake-token', session);

        mockAxiosPost
            .mockRejectedValueOnce(new Error('network down'))
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        { id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }
                    ]
                }
            });

        client.sendCodexMessage({ type: 'retry-me' });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        });

        const firstPayload = mockAxiosPost.mock.calls[0][1];
        const secondPayload = mockAxiosPost.mock.calls[1][1];
        expect(secondPayload).toEqual(firstPayload);
        expect((client as any).pendingOutbox).toHaveLength(0);
        expect((client as any).lastReceivedSeq).toBe(0);
    });

    it('sends claude user text as modern session envelope', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendClaudeSessionMessage({
            type: 'user',
            message: { content: 'hi there' },
            isSidechain: false,
            isMeta: false
        } as any);

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionUser = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(sessionUser).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                ev: {
                    t: 'text',
                    text: 'hi there'
                }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
        expect(typeof (sessionUser as any).content.time).toBe('number');
    });

    it('sends the first cc-switch context snapshot without reporting assistant usage twice', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const reportUsage = vi.spyOn(client, 'sendUsageData');
        mockAxiosPost.mockResolvedValue({ data: { messages: [] } });
        const converter = new SDKToLogConverter({
            sessionId: session.id, cwd: '/tmp', gitBranch: 'main',
        });
        const assistant = converter.convert({
            type: 'assistant',
            message: {
                role: 'assistant', model: 'k3', content: [{ type: 'text', text: 'done' }],
                usage: { input_tokens: 432, cache_read_input_tokens: 39_424, output_tokens: 388 },
            },
        } as any)!;
        client.sendClaudeSessionMessage(assistant);
        const snapshot = converter.convert({
            type: 'result',
            modelUsage: { 'ccs-claude-kimi--k3[1m]': { contextWindow: 1_000_000 } },
            usage: { input_tokens: 400_000, output_tokens: 5000 },
        } as any)!;
        expect(snapshot).not.toBeNull();
        client.sendClaudeSessionMessage(snapshot);
        client.closeClaudeSessionTurn();

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalled();
            expect((client as any).pendingOutbox).toHaveLength(0);
        });
        const envelopes = mockAxiosPost.mock.calls.flatMap(([, payload]) => payload.messages.map((message: any) => {
            const decoded = decrypt(session.encryptionKey, session.encryptionVariant, decodeBase64(message.content)) as any;
            return decoded.content;
        }));
        expect(envelopes.filter(envelope => envelope.ev.t === 'text')).toHaveLength(1);
        expect(envelopes.find(envelope => envelope.ev.t === 'service')).toMatchObject({
            usage: { input_tokens: 432, cache_read_input_tokens: 39_424, output_tokens: 388, context_window: 1_000_000 },
        });
        expect(reportUsage).toHaveBeenCalledTimes(1);
        expect(mockSocket.emit.mock.calls.filter(([event]: [string]) => event === 'usage-report')).toHaveLength(1);
        await client.close();
    });

    it.each(['https://private-relay.test/home-relay', 'https://public-relay.test/public-relay'])(
        'downloads and decrypts a Relay attachment advertised by %s',
        async (advertisedRelay) => {
            const serverUrl = 'https://private-relay.test/home-relay';
            const client = new ApiSessionClient('fake-token', session, undefined, { serverUrl });
            const ref = `sessions/${session.id}/attachments/image.enc`;
            const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
            try {
                mockAxiosPost.mockResolvedValueOnce({ data: { downloadUrl: `${advertisedRelay}/v1/${ref}` } });
                mockAxiosGet.mockResolvedValueOnce({ data: encryptBlob(image, await client.getBlobKey()) });

                await expect(client.downloadAndDecryptAttachment(ref)).resolves.toEqual(image);
                expect(mockAxiosGet).toHaveBeenCalledWith(`${serverUrl}/v1/${ref}`, expect.objectContaining({
                    headers: { Authorization: 'Bearer fake-token' },
                }));
            } finally {
                await client.close();
            }
        },
    );

    it('uses presigned attachment URLs without Relay credentials even on the same origin', async () => {
        const serverUrl = 'https://relay.test/home-relay';
        const client = new ApiSessionClient('fake-token', session, undefined, { serverUrl });
        const ref = `sessions/${session.id}/attachments/image.enc`;
        const downloadUrl = `${serverUrl}/v1/${ref}?X-Amz-Signature=test-signature`;
        try {
            mockAxiosPost.mockResolvedValueOnce({ data: { downloadUrl } });
            mockAxiosGet.mockResolvedValueOnce({ data: new Uint8Array([1]) });

            await client.downloadAttachment(ref);
            expect(mockAxiosGet).toHaveBeenCalledWith(downloadUrl, expect.objectContaining({ headers: {} }));
        } finally {
            await client.close();
        }
    });

    it('uploads local Claude transcript image blocks and sends file before user text', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x01, 0x02, 0x03]);

        mockAxiosPost.mockImplementation(async (url: string, payload: any) => {
            if (url.endsWith('/attachments/request-upload')) {
                expect(payload).toMatchObject({
                    filename: 'claude-image-1.png',
                });
                expect(payload.size).toBeGreaterThan(pngBytes.length);
                return {
                    data: {
                        ref: 'sessions/test-session-id/attachments/image.enc',
                        uploadUrl: 'https://server.test/v1/sessions/test-session-id/attachments/image.enc',
                        method: 'PUT',
                    },
                };
            }

            return {
                data: {
                    messages: payload.messages.map((_message: unknown, index: number) => ({
                        id: `msg-${index + 1}`,
                        seq: index + 1,
                        localId: `local-${index + 1}`,
                        createdAt: 1,
                        updatedAt: 1,
                    })),
                },
            };
        });
        mockAxiosPut.mockResolvedValueOnce({ data: { ok: true } });

        await client.sendClaudeSessionMessageFromLocalTranscript({
            type: 'user',
            uuid: 'u-image-1',
            isSidechain: false,
            isMeta: false,
            message: {
                role: 'user',
                content: [
                    { type: 'text', text: 'please inspect this' },
                    {
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: 'image/png',
                            data: Buffer.from(pngBytes).toString('base64'),
                        },
                    },
                ],
            },
        } as any);

        await waitForCheck(() => {
            expect(mockAxiosPut).toHaveBeenCalledTimes(1);
            expect(mockAxiosPost.mock.calls.some(([url]) => url === 'https://server.test/v3/sessions/test-session-id/messages')).toBe(true);
        });

        const uploadBody = mockAxiosPut.mock.calls[0][1];
        const blobKey = await client.getBlobKey();
        expect(decryptBlob(new Uint8Array(uploadBody), blobKey)).toEqual(pngBytes);

        const messagesPost = mockAxiosPost.mock.calls.find(([url]) => {
            return url === 'https://server.test/v3/sessions/test-session-id/messages';
        });
        expect(messagesPost).toBeDefined();
        const sentMessages = messagesPost![1].messages;
        expect(sentMessages).toHaveLength(2);

        const decrypted = sentMessages.map((message: { content: string }) => {
            return decrypt(
                session.encryptionKey,
                session.encryptionVariant,
                decodeBase64(message.content),
            );
        });

        expect(decrypted[0]).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                claudeUuid: 'u-image-1',
                ev: {
                    t: 'file',
                    ref: 'sessions/test-session-id/attachments/image.enc',
                    name: 'claude-image-1.png',
                    size: pngBytes.length,
                    mimeType: 'image/png',
                },
            },
            meta: {
                sentFrom: 'cli',
            },
        });
        expect(decrypted[1]).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                claudeUuid: 'u-image-1',
                ev: {
                    t: 'text',
                    text: 'please inspect this',
                },
            },
            meta: {
                sentFrom: 'cli',
            },
        });
    });

    it('uploads local Codex image files with codex item ids', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

        mockAxiosPost.mockImplementation(async (url: string, payload: any) => {
            if (url.endsWith('/attachments/request-upload')) {
                expect(payload).toMatchObject({
                    filename: 'codex-image-1.png',
                });
                return {
                    data: {
                        ref: 'sessions/test-session-id/attachments/codex-image.enc',
                        uploadUrl: 'https://public.test/home-relay/v1/sessions/test-session-id/attachments/codex-image.enc',
                        method: 'PUT',
                    },
                };
            }

            return {
                data: {
                    messages: payload.messages.map((_message: unknown, index: number) => ({
                        id: `msg-${index + 1}`,
                        seq: index + 1,
                        localId: `local-${index + 1}`,
                        createdAt: 1,
                        updatedAt: 1,
                    })),
                },
            };
        });
        mockAxiosPut.mockResolvedValueOnce({ data: { ok: true } });

        const envelope = await client.uploadLocalImageAttachmentEnvelope({
            data: pngBytes,
            mimeType: 'image/png',
            name: 'codex-image-1.png',
        }, {
            codexItemId: 'codex-user-item-1',
        });

        expect(envelope).toMatchObject({
            role: 'user',
            codexItemId: 'codex-user-item-1',
            ev: {
                t: 'file',
                ref: 'sessions/test-session-id/attachments/codex-image.enc',
                name: 'codex-image-1.png',
                size: pngBytes.length,
                mimeType: 'image/png',
            },
        });

        expect(mockAxiosPut).toHaveBeenCalledWith('https://server.test/v1/sessions/test-session-id/attachments/codex-image.enc',
            expect.any(Buffer), expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer fake-token' }) }));
        const uploadBody = mockAxiosPut.mock.calls[0][1];
        const blobKey = await client.getBlobKey();
        expect(decryptBlob(new Uint8Array(uploadBody), blobKey)).toEqual(pngBytes);
    });

    it('sends session protocol messages through enqueueMessage with session envelope', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        const envelope = {
            id: 'env-1',
            time: 1000,
            role: 'agent' as const,
            turn: 'turn-1',
            ev: { t: 'text' as const, text: 'hello from session protocol' }
        };
        client.sendSessionProtocolMessage(envelope);

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'session',
            content: envelope,
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('sends only modern payload for user session envelopes', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionProtocolMessage({
            id: 'env-user-1',
            time: 1001,
            role: 'user',
            ev: { t: 'text', text: 'shadow this' }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionUser = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(sessionUser).toMatchObject({
            role: 'session',
            content: {
                id: 'env-user-1',
                time: 1001,
                role: 'user',
                ev: { t: 'text', text: 'shadow this' }
            }
        });
    });

    it('sends modern session envelope for user text', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionProtocolMessage({
            id: 'env-user-flag-on-1',
            time: 1002,
            role: 'user',
            ev: { t: 'text', text: 'session only' }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionOnly = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(sessionOnly).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                ev: { t: 'text', text: 'session only' }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
        expect(typeof (sessionOnly as any).content.time).toBe('number');
    });

    it('sends ACP agent messages through enqueueMessage', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendAgentMessage('codex', {
            type: 'message',
            message: 'hi'
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                type: 'acp',
                provider: 'codex',
                data: {
                    type: 'message',
                    message: 'hi'
                }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('sends session events through enqueueMessage', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionEvent({ type: 'ready' }, 'event-1');

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                id: 'event-1',
                type: 'event',
                data: {
                    type: 'ready'
                }
            }
        });
    });

    describe('legacy intervention reply metadata', () => {
        const legacyState = { humanIntervention: { id: 'old-request', kind: 'manual', instructions: 'Old reminder', createdAt: 1 } };
        const body = {
            role: 'user', content: { type: 'text', text: '继续检查结果' },
            meta: { sentFrom: 'ios', humanInterventionId: 'old-request', permissionMode: 'default', model: 'chosen-model' },
        };

        it('delivers fetched replies once without requiring an intervention acknowledgement', async () => {
            const client = new ApiSessionClient('fake-token', session);
            (client as any).agentState = legacyState;
            const received = vi.fn();
            client.onUserMessage(received);
            mockAxiosGet.mockResolvedValue({ data: { hasMore: false, messages: [{
                id: 'msg-1', seq: 1, content: { t: 'encrypted', c: encryptContent(session, body) },
            }] } });
            await (client as any).fetchMessages();
            await (client as any).fetchMessages();
            expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(body));
            expect(mockSocket.emitWithAck).not.toHaveBeenCalled();
            await client.close();
        });

        it('delivers socket replies without requiring an intervention acknowledgement', async () => {
            const client = new ApiSessionClient('fake-token', session);
            (client as any).agentState = legacyState;
            const received = vi.fn();
            client.onUserMessage(received);
            emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, body)));
            expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(body));
            expect(mockSocket.emitWithAck).not.toHaveBeenCalled();
            await client.close();
        });
    });

    it('fetchMessages uses after_seq=0 initially and routes user messages to callback', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        const userMessage = {
            role: 'user',
            content: {
                type: 'text',
                text: 'from fetch'
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: {
                            t: 'encrypted',
                            c: encryptContent(session, userMessage)
                        },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet.mock.calls[0][0]).toBe('https://server.test/v3/sessions/test-session-id/messages');
        expect(mockAxiosGet.mock.calls[0][1].params).toEqual({
            after_seq: 0,
            limit: 100
        });
        expect(onUserMessage).toHaveBeenCalledWith(expect.objectContaining(userMessage));
        expect((client as any).lastReceivedSeq).toBe(1);
    });

    it('fetchMessages uses incremental cursor and paginates while hasMore is true', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        (client as any).lastReceivedSeq = 2;

        const message3 = {
            role: 'user',
            content: { type: 'text', text: 'm3' }
        };
        const message4 = {
            role: 'user',
            content: { type: 'text', text: 'm4' }
        };

        mockAxiosGet
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        {
                            id: 'msg-3',
                            seq: 3,
                            content: { t: 'encrypted', c: encryptContent(session, message3) },
                            localId: null,
                            createdAt: 3000,
                            updatedAt: 3000
                        }
                    ],
                    hasMore: true
                }
            })
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        {
                            id: 'msg-4',
                            seq: 4,
                            content: { t: 'encrypted', c: encryptContent(session, message4) },
                            localId: null,
                            createdAt: 4000,
                            updatedAt: 4000
                        }
                    ],
                    hasMore: false
                }
            });

        await (client as any).fetchMessages();

        expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(2);
        expect(mockAxiosGet.mock.calls[1][1].params.after_seq).toBe(3);
        expect(onUserMessage).toHaveBeenCalledTimes(2);
        expect((client as any).lastReceivedSeq).toBe(4);
    });

    it('fetchMessages stops pagination when hasMore is true but seq cursor does not advance', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastReceivedSeq = 2;

        mockAxiosGet
            .mockResolvedValueOnce({
                data: {
                    messages: [],
                    hasMore: true
                }
            })
            .mockRejectedValueOnce(new Error('should not request another page when cursor is stalled'));

        await expect((client as any).fetchMessages()).resolves.toBeUndefined();

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(2);
        expect((client as any).lastReceivedSeq).toBe(2);
    });

    it('routes non-user fetched messages through EventEmitter message event', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        const onMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        client.on('message', onMessage);

        const userMessage = {
            role: 'user',
            content: { type: 'text', text: 'user text' }
        };
        const agentMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: { answer: 'agent response' }
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: { t: 'encrypted', c: encryptContent(session, userMessage) },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    },
                    {
                        id: 'msg-2',
                        seq: 2,
                        content: { t: 'encrypted', c: encryptContent(session, agentMessage) },
                        localId: null,
                        createdAt: 2000,
                        updatedAt: 2000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith(expect.objectContaining(userMessage));
        expect(onMessage).toHaveBeenCalledTimes(1);
        expect(onMessage).toHaveBeenCalledWith(agentMessage);
    });

    it('routes file events without logging sensitive names or refs', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onFileEvent = vi.fn();
        const sensitiveName = 'https://upload.example.test/image.png?token=secret';
        const sensitiveRef = 'sessions/test-session-id/attachments/secret-ref.enc?signature=secret';
        client.onFileEvent(onFileEvent);

        const fileMessage = {
            role: 'session',
            content: {
                type: 'session',
                data: {
                    id: 'file-event-1',
                    time: 1000,
                    role: 'user',
                    ev: {
                        t: 'file',
                        ref: sensitiveRef,
                        name: sensitiveName,
                        size: 42,
                        mimeType: 'image/png',
                    }
                }
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: { t: 'encrypted', c: encryptContent(session, fileMessage) },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(onFileEvent).toHaveBeenCalledWith(fileMessage);
        const debugOutput = JSON.stringify(vi.mocked(logger.debug).mock.calls);
        expect(debugOutput).not.toContain(sensitiveName);
        expect(debugOutput).not.toContain(sensitiveRef);
        expect(debugOutput).not.toContain('signature=secret');
    });

    it('applies file event socket updates directly without logging sensitive names or refs', () => {
        const client = new ApiSessionClient('fake-token', session);
        const onFileEvent = vi.fn();
        const sensitiveName = 'https://upload.example.test/image.png?token=socket-secret';
        const sensitiveRef = 'sessions/test-session-id/attachments/socket-secret-ref.enc?signature=socket-secret';
        client.onFileEvent(onFileEvent);

        (client as any).lastReceivedSeq = 1;
        const fileMessage = {
            role: 'session',
            content: {
                type: 'session',
                data: {
                    id: 'file-event-2',
                    time: 1000,
                    role: 'user',
                    ev: {
                        t: 'file',
                        ref: sensitiveRef,
                        name: sensitiveName,
                        size: 64,
                        mimeType: 'image/png',
                    }
                }
            }
        };

        emitSocketEvent('update', createNewMessageUpdate(2, encryptContent(session, fileMessage)));

        expect(onFileEvent).toHaveBeenCalledWith(fileMessage);
        expect((client as any).lastReceivedSeq).toBe(2);
        const debugOutput = JSON.stringify([
            ...vi.mocked(logger.debug).mock.calls,
            ...vi.mocked(logger.debugLargeJson).mock.calls,
        ]);
        expect(debugOutput).not.toContain(sensitiveName);
        expect(debugOutput).not.toContain(sensitiveRef);
        expect(debugOutput).not.toContain('socket-secret');
    });

    it('binds only automation input IDs observed in live or catch-up Relay records', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const body = { role: 'user', content: { type: 'text', text: 'work' }, meta: { sentFrom: 'happy-automation' } };
        mockAxiosGet.mockResolvedValueOnce({ data: { hasMore: false, messages: [{
            id: 'old', seq: 1, content: { t: 'encrypted', c: encryptContent(session, body) },
        }] } });
        await (client as any).fetchMessages();
        expect(client.hasInput(1, 'old')).toBe(true);
        emitSocketEvent('update', createNewMessageUpdate(2, encryptContent(session, body)));
        expect(client.hasInput(1, 'old')).toBe(false);
        expect(client.hasInput(2, 'msg-2')).toBe(true);
        emitSocketEvent('update', createNewMessageUpdate(3, encryptContent(session, { ...body, meta: {} })));
        expect(client.hasInput(3, 'msg-3')).toBe(false);
        expect(client.startClaudeAutomationTurn(3)).toBeUndefined();
        const original = client.startClaudeAutomationTurn(2);
        expect(original).toBeTruthy();
        expect(client.closeClaudeSessionTurn()).toBe(original);
    });

    it('applies consecutive new-message updates directly (fast path)', () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        (client as any).lastReceivedSeq = 1;
        const userMessage = {
            role: 'user',
            content: { type: 'text', text: 'fast-path' }
        };

        emitSocketEvent('update', createNewMessageUpdate(2, encryptContent(session, userMessage)));

        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith(expect.objectContaining(userMessage));
        expect((client as any).lastReceivedSeq).toBe(2);
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it('invalidates receive sync and fetches on seq gap', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastReceivedSeq = 1;

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(3, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'gap' }
        })));

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(1);
    });

    it('applies first live new-message update directly when lastReceivedSeq is 0', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        const firstMessage = {
            role: 'user',
            content: { type: 'text', text: 'first' }
        };

        try {
            emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, firstMessage)));

            expect(onUserMessage).toHaveBeenCalledTimes(1);
            expect(onUserMessage).toHaveBeenCalledWith(expect.objectContaining(firstMessage));
            expect((client as any).lastReceivedSeq).toBe(1);
            expect(mockAxiosGet).not.toHaveBeenCalled();
        } finally {
            await client.close();
        }
    });

    it('invalidates receive sync for duplicate and stale seq values', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastReceivedSeq = 5;

        mockAxiosGet.mockResolvedValue({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(5, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'duplicate' }
        })));
        emitSocketEvent('update', createNewMessageUpdate(4, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'stale' }
        })));

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(5);
        expect(mockAxiosGet.mock.calls[1][1].params.after_seq).toBe(5);
    });

    it('never moves the receive cursor from its own outbox flush', async () => {
        // The session's seq counter is shared, so a seq in our own POST
        // response says nothing about what we have consumed. Advancing the
        // receive cursor onto it steps over anything the app wrote in between.
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastReceivedSeq = 10;

        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-11', seq: 11, localId: 'l11', createdAt: 11, updatedAt: 11 }]
            }
        });

        client.sendCodexMessage({ type: 'newer' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });
        expect((client as any).lastReceivedSeq).toBe(10);
    });

    it('routes an app message whose seq lost the race to our own send', async () => {
        // The app posts a prompt and takes seq 1; our own startup event takes
        // seq 2 and its POST response comes back first. Seq 1 must still be
        // delivered — this is the new-session first-prompt loss.
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-2', seq: 2, localId: 'l2', createdAt: 2, updatedAt: 2 }]
            }
        });

        client.sendSessionEvent({ type: 'ready' }, 'event-1');
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const prompt = { role: 'user', content: { type: 'text', text: 'first prompt' } };
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: { t: 'encrypted', c: encryptContent(session, prompt) },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        // The catch-up has to start from what we have actually seen, not from
        // the seq our own send happened to be given.
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(0);
        expect(onUserMessage).toHaveBeenCalledWith(expect.objectContaining(prompt));
    });

    it('flushOutbox tolerates missing response.data.messages and keeps the cursor unchanged', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastReceivedSeq = 7;

        mockAxiosPost.mockResolvedValueOnce({
            data: {}
        });

        client.sendCodexMessage({ type: 'no-messages-field' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        expect((client as any).lastReceivedSeq).toBe(7);
        expect((client as any).pendingOutbox).toHaveLength(0);
    });

    it('triggers receive catch-up fetch on socket reconnect', async () => {
        new ApiSessionClient('fake-token', session);

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('connect');

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(0);
    });

    it('stops send and receive sync loops on close', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await client.close();

        mockAxiosGet.mockResolvedValue({
            data: {
                messages: [],
                hasMore: false
            }
        });
        mockAxiosPost.mockResolvedValue({
            data: {
                messages: []
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'after-close' }
        })));
        client.sendCodexMessage({ type: 'after-close-send' });

        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(mockSocket.close).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet).not.toHaveBeenCalled();
        expect(mockAxiosPost).not.toHaveBeenCalled();
    });
});
