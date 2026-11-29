import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import type { ClientConnection } from '@/app/events/eventRouter';

const db = vi.hoisted(() => ({
    session: { findUnique: vi.fn(), updateMany: vi.fn() },
    userKVStore: { findUnique: vi.fn() },
}));
const emitActivity = vi.hoisted(() => vi.fn());
vi.mock('@/storage/db', () => ({ db }));
vi.mock('@/storage/inTx', () => ({ inTx: (operation: (tx: typeof db) => unknown) => operation(db) }));
vi.mock('@/app/monitoring/metrics2', () => ({
    getMetricsLabelsFromSocket: () => ({}),
    sessionAliveEventsCounter: { inc: vi.fn() },
    websocketEventsCounter: { inc: vi.fn() },
    sessionCacheCounter: { inc: vi.fn() },
    databaseUpdatesSkippedCounter: { inc: vi.fn() },
}));
vi.mock('@/app/events/eventRouter', () => ({
    buildSessionActivityEphemeral: (id: string, active: boolean, time: number) => ({ id, active, time }),
    eventRouter: { emitEphemeral: emitActivity },
}));
vi.mock('@/app/push/sessionAttention', () => ({ archiveSessionAttention: vi.fn() }));
vi.mock('@/utils/log', () => ({ log: vi.fn() }));

import { activityCache } from '@/app/presence/sessionCache';
import { sessionUpdateHandler } from './sessionUpdateHandler';

const sessionId = 'existing-codex-session';
const accountId = 'session-account';

function bindSocket(sessionScopeId?: string) {
    const handlers = new Map<string, (...args: any[]) => Promise<void>>();
    const socket = { on: (event: string, cb: (...args: any[]) => Promise<void>) => handlers.set(event, cb) } as unknown as Socket;
    const connection: ClientConnection = sessionScopeId
        ? { connectionType: 'session-scoped', socket, userId: accountId, sessionId: sessionScopeId }
        : { connectionType: 'user-scoped', socket, userId: accountId };
    sessionUpdateHandler(accountId, socket, connection);
    return {
        emit: (event: string, ...args: any[]) => handlers.get(event)!(...args),
        wake: async (metadataVersion = 7) => {
            const acknowledge = vi.fn();
            await handlers.get('session-wake')!({ sid: sessionId, afterSeq: 40, metadataVersion }, acknowledge);
            return acknowledge.mock.calls[0][0];
        },
    };
}

beforeEach(() => {
    vi.resetAllMocks();
    activityCache.resumeSessionUpdates(sessionId);
    db.session.findUnique.mockResolvedValue({ lastActiveAt: new Date() });
    db.session.updateMany.mockImplementation(async ({ where }) => ({
        count: where.metadataVersion === undefined || where.metadataVersion === 7 ? 1 : 0,
    }));
    db.userKVStore.findUnique.mockResolvedValue(null);
});

afterAll(() => activityCache.shutdown());

describe('Codex wake presence', () => {
    it('activates the same session immediately while ignoring heartbeats from its ended runner', async () => {
        const old = bindSocket(sessionId);
        const fresh = bindSocket(sessionId);
        await old.emit('session-end', { sid: sessionId, time: Date.now() });
        await old.emit('session-alive', { sid: sessionId, time: Date.now() });
        expect(emitActivity).toHaveBeenCalledOnce();

        await expect(fresh.wake()).resolves.toEqual({ active: true });
        expect(db.session.updateMany).toHaveBeenCalledWith({
            where: { id: sessionId, accountId, metadataVersion: 7, seq: { gte: 40 } },
            data: { active: true, lastActiveAt: expect.any(Date) },
        });
        expect(emitActivity).toHaveBeenLastCalledWith(expect.objectContaining({
            payload: expect.objectContaining({ id: sessionId, active: true }),
        }));
        await old.emit('session-alive', { sid: sessionId, time: Date.now() });
        expect(emitActivity).toHaveBeenCalledTimes(2);
        await fresh.emit('session-alive', { sid: sessionId, time: Date.now() });
        expect(emitActivity).toHaveBeenCalledTimes(3);
    });

    it.each(['before the write', 'after the write'])('ignores a sleep exit delayed %s past the next wake', async delayPoint => {
        const old = bindSocket(sessionId);
        const fresh = bindSocket(sessionId);
        const row = { metadataVersion: 7, active: true };
        let announceDelay!: () => void;
        const delayStarted = new Promise<void>(resolve => { announceDelay = resolve; });
        let continueWrite!: () => void;
        const delay = new Promise<void>(resolve => { continueWrite = resolve; });
        db.session.updateMany.mockImplementation(async ({ where, data }) => {
            if (!data.active && delayPoint === 'before the write') {
                announceDelay();
                await delay;
            }
            if (where.metadataVersion !== row.metadataVersion) return { count: 0 };
            row.active = data.active;
            if (!data.active && delayPoint === 'after the write') {
                announceDelay();
                await delay;
            }
            return { count: 1 };
        });

        const ending = old.emit('session-end', { sid: sessionId, time: Date.now(), sleepMetadataVersion: 7 });
        await delayStarted;
        try {
            row.metadataVersion = 8;
            await expect(fresh.wake(8)).resolves.toEqual({ active: true });
        } finally {
            continueWrite();
            await ending;
        }

        expect(db.session.updateMany).toHaveBeenCalledWith({
            where: { id: sessionId, accountId, metadataVersion: 7 },
            data: { active: false, lastActiveAt: expect.any(Date) },
        });
        expect(row.active).toBe(true);
        expect(emitActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            payload: expect.objectContaining({ id: sessionId, active: true }),
        }));
        expect(activityCache.sessionWakeFence(sessionId)).toMatchObject({ state: 'awake', metadataVersion: 8 });
    });

    it('keeps archive suppression and refuses a changed archive cursor or metadata version', async () => {
        const socket = bindSocket(sessionId);
        activityCache.clearSessionUpdates(sessionId);
        await expect(socket.wake()).resolves.toEqual({ active: false });
        expect(db.session.updateMany).not.toHaveBeenCalled();

        activityCache.resumeSessionUpdates(sessionId);
        db.userKVStore.findUnique.mockResolvedValueOnce({ version: 40 });
        await expect(socket.wake()).resolves.toEqual({ active: false });
        expect(db.session.updateMany).not.toHaveBeenCalled();

        await expect(socket.wake(6)).resolves.toEqual({ active: false });
        expect(emitActivity).not.toHaveBeenCalled();
    });

    it('limits wake to the authenticated session socket', async () => {
        await expect(bindSocket().wake()).resolves.toEqual({ active: false });
        await expect(bindSocket('other-session').wake()).resolves.toEqual({ active: false });
        expect(db.session.updateMany).not.toHaveBeenCalled();
    });
});
