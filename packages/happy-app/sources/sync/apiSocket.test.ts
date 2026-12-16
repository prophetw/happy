import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Encryption } from './encryption/encryption';

const mocks = vi.hoisted(() => ({
    socket: { on: vi.fn(), once: vi.fn(), off: vi.fn(), onAny: vi.fn(), offAny: vi.fn(), removeAllListeners: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), timeout: vi.fn(), connected: true },
    nextSocket: null as any,
    replyAfterMs: null as number | null,
}));

vi.mock('socket.io-client', () => ({ io: () => mocks.nextSocket ?? mocks.socket }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, AppState: { currentState: 'active' } }));
vi.mock('expo-constants', () => ({ default: { expoConfig: { version: 'test' } } }));
vi.mock('@/auth/tokenStorage', () => ({ TokenStorage: {} }));
vi.mock('./storage', () => ({ storage: { getState: () => ({}) } }));

import { apiSocket } from './apiSocket';

function callMachine(method: string) {
    // Capture rejections immediately so advancing timers cannot produce an
    // unhandled rejection before the test inspects the RPC result.
    return apiSocket.machineRPC('machine-1', method, {}).then(
        value => ({ value }),
        error => ({ error: error.message }),
    );
}

describe('App RPC startup deadlines', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        mocks.replyAfterMs = null;
        mocks.socket.timeout.mockImplementation((ms: number) => ({
            emitWithAck: () => new Promise((resolve, reject) => {
                const deadline = setTimeout(() => reject(new Error('ack timed out')), ms);
                if (mocks.replyAfterMs !== null) {
                    setTimeout(() => {
                        clearTimeout(deadline);
                        resolve({ ok: true, result: { type: 'success', sessionId: 'happy-claude' } });
                    }, mocks.replyAfterMs);
                }
            }),
        }));
        apiSocket.initialize({ endpoint: 'https://relay.test', token: 'test-token' }, {
            getMachineEncryption: () => ({ encryptRaw: async (value: unknown) => value, decryptRaw: async (value: unknown) => value }),
        } as unknown as Encryption);
    });

    afterEach(() => {
        apiSocket.disconnect();
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it.each(['spawn-happy-session', 'resume-happy-session'])('waits through reconnection and slow %s', async (method) => {
        // 14s for daemon reconnection, then 40s to create/register the session.
        mocks.replyAfterMs = 54_000;
        const result = callMachine(method);
        await vi.advanceTimersByTimeAsync(54_000);
        expect(await result).toEqual({ value: { type: 'success', sessionId: 'happy-claude' } });
    });

    it('bounds a startup whose socket never acknowledges', async () => {
        let completed = false;
        const result = callMachine('spawn-happy-session').then(value => { completed = true; return value; });
        await vi.advanceTimersByTimeAsync(69_999);
        expect(completed).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await result).toEqual({ error: 'The computer did not respond' });
    });

    it('rejects a provider list request without an ACK at the ordinary deadline', async () => {
        const result = callMachine('model-providers');
        await vi.advanceTimersByTimeAsync(50_000);
        expect(await result).toEqual({ error: 'The computer did not respond' });
    });

    it('keeps ordinary machine RPCs bounded at 50 seconds', async () => {
        mocks.replyAfterMs = 54_000;
        const result = callMachine('bash');
        await vi.advanceTimersByTimeAsync(50_000);
        expect(await result).toEqual({ error: 'The computer did not respond' });
    });
});

function createFakeSocket() {
    const handlers = new Map<string, Set<(...args: any[]) => void>>();
    const anyHandlers = new Set<(event: string, data: any) => void>();
    const sock: any = {
        connected: false,
        recovered: false,
        on(event: string, fn: (...args: any[]) => void) {
            if (!handlers.has(event)) handlers.set(event, new Set());
            handlers.get(event)!.add(fn);
        },
        once(event: string, fn: (...args: any[]) => void) {
            const wrapped = (...args: any[]) => {
                sock.off(event, wrapped);
                fn(...args);
            };
            sock.on(event, wrapped);
        },
        off(event: string, fn: (...args: any[]) => void) {
            handlers.get(event)?.delete(fn);
        },
        onAny(fn: (event: string, data: any) => void) {
            anyHandlers.add(fn);
        },
        offAny() {
            anyHandlers.clear();
        },
        removeAllListeners() {
            handlers.clear();
        },
        connect: vi.fn(),
        disconnect: vi.fn(() => { sock.connected = false; }),
        emitEvent(event: string, ...args: any[]) {
            for (const fn of [...(handlers.get(event) ?? [])]) fn(...args);
        },
        emitAny(event: string, data: any) {
            for (const fn of [...anyHandlers]) fn(event, data);
        },
    };
    return sock;
}

describe('ApiSocket smooth endpoint handoff', () => {
    afterEach(() => {
        mocks.nextSocket = null;
        apiSocket.disconnect();
    });

    it('commits a prepared socket without flashing disconnected and ignores late events from the old socket', async () => {
        const oldSock = createFakeSocket();
        const newSock = createFakeSocket();
        const statuses: string[] = [];
        const updates: any[] = [];
        let reconnected = 0;

        mocks.nextSocket = oldSock;
        apiSocket.initialize({ endpoint: 'https://a.test/home-relay', token: 'tok-a' }, {} as unknown as Encryption);
        const unsubStatus = apiSocket.onStatusChange(s => statuses.push(s));
        const unsubMsg = apiSocket.onMessage('update', d => updates.push(d));
        const unsubReconn = apiSocket.onReconnected(() => { reconnected++; });

        oldSock.connected = true;
        oldSock.emitEvent('connect');
        statuses.length = 0;
        reconnected = 0;

        mocks.nextSocket = newSock;
        newSock.connect.mockImplementation(() => {
            newSock.connected = true;
            newSock.emitEvent('connect');
        });
        const handoff = await apiSocket.prepareEndpoint({ endpoint: 'https://b.test/home-relay', token: 'tok-b' });
        handoff.commit();

        expect(oldSock.disconnect).toHaveBeenCalledOnce();
        expect(statuses).toEqual([]); // stayed 'connected' throughout, never flashed disconnected/error
        expect(reconnected).toBe(1);

        // Late events from the old socket must be ignored
        oldSock.emitEvent('disconnect', 'io client disconnect');
        oldSock.emitEvent('connect_error', new Error('late'));
        oldSock.emitAny('update', { stale: true });
        expect(statuses).toEqual([]);
        expect(updates).toEqual([]);

        // Events on the new socket are delivered normally
        newSock.emitAny('update', { fresh: true });
        expect(updates).toEqual([{ fresh: true }]);

        unsubStatus();
        unsubMsg();
        unsubReconn();
    });

    it('keeps the original socket untouched if prepareEndpoint fails or is aborted', async () => {
        const oldSock = createFakeSocket();
        const newSock = createFakeSocket();
        mocks.nextSocket = oldSock;
        apiSocket.initialize({ endpoint: 'https://a.test/home-relay', token: 'tok-a' }, {} as unknown as Encryption);
        oldSock.connected = true;
        oldSock.emitEvent('connect');

        mocks.nextSocket = newSock;
        newSock.connect.mockImplementation(() => {
            newSock.emitEvent('connect_error', new Error('rejected'));
        });
        await expect(apiSocket.prepareEndpoint({ endpoint: 'https://b.test/home-relay', token: 'tok-b' }))
            .rejects.toThrow('The new server rejected the connection.');

        expect(newSock.disconnect).toHaveBeenCalledOnce();
        expect(oldSock.disconnect).not.toHaveBeenCalled();
    });
});
