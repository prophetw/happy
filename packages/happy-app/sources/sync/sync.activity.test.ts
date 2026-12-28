import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sodium from 'libsodium-wrappers';
import { randomBytes, randomUUID, webcrypto } from 'node:crypto';

const mocks = vi.hoisted(() => ({
    state: {} as any,
    request: vi.fn(),
    updateMeaningful: vi.fn(async () => {}),
    setModes: vi.fn(),
    docHandlers: new Map<string, Array<(event: Event) => void>>(),
    winHandlers: new Map<string, Array<(event: Event) => void>>(),
    appState: 'active',
}));

vi.mock('expo-constants', () => ({ default: {} }));
vi.mock('expo-device', () => ({}));
vi.mock('expo-crypto', () => ({
    randomUUID: () => randomUUID(),
    getRandomBytes: (size: number) => new Uint8Array(randomBytes(size)),
    CryptoDigestAlgorithm: { SHA512: 'SHA-512' },
    digest: (algorithm: string, bytes: Uint8Array) => webcrypto.subtle.digest(algorithm, bytes),
}));
vi.mock('expo-notifications', () => ({}));
vi.mock('react-native', () => ({ Platform: { OS: 'web' }, AppState: { currentState: 'active', addEventListener: vi.fn() } }));
vi.mock('@/encryption/libsodium.lib', () => ({ default: sodium }));
vi.mock('@/encryption/aes', () => import('@/encryption/aes.web'));
vi.mock('@/utils/platform', () => ({ isRunningOnMac: () => false }));
vi.mock('@/sync/apiSocket', () => ({
    apiSocket: {
        request: mocks.request,
        onMessage: vi.fn(),
        onStatusChange: vi.fn(),
        onReconnected: vi.fn(),
        sendAppState: vi.fn(),
        recovered: true,
    },
    getCurrentAppState: () => mocks.appState,
    getHappyClientId: () => 'test-web',
}));
vi.mock('@/sync/webTabTitle', () => ({ notifyUnreadMessage: vi.fn() }));
vi.mock('@/sync/storage', () => ({
    storage: {
        setState: (patch: object) => { mocks.state = { ...mocks.state, ...patch }; },
        getState: () => mocks.state,
    },
}));
vi.mock('@/sync/ops', () => ({
    sessionSetAgentModes: mocks.setModes,
    sessionUpdateLastMeaningfulMessageAt: mocks.updateMeaningful,
}));
vi.mock('@/sync/rigComposer', () => ({ rigComposerClear: vi.fn() }));
vi.mock('@/sync/persistence', () => ({ loadPendingSettings: () => ({}), savePendingSettings: vi.fn() }));
vi.mock('@/sync/revenueCat', () => ({ RevenueCat: {}, LogLevel: {}, PaywallResult: {} }));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => 'https://example.invalid' }));
vi.mock('@/sync/relayMigrations', () => ({ waitForRelaySessionMigration: async () => {} }));
vi.mock('@/sync/pushRegistration', () => ({ syncCurrentPushToken: vi.fn() }));
vi.mock('@/sync/apiArtifacts', () => ({ fetchArtifact: vi.fn(), fetchArtifacts: vi.fn(), createArtifact: vi.fn(), updateArtifact: vi.fn() }));
vi.mock('@/sync/apiFriends', () => ({ getFriendsList: vi.fn(), getUserProfile: vi.fn() }));
vi.mock('@/sync/apiFeed', () => ({ fetchFeed: vi.fn() }));
vi.mock('@/sync/apiAttachments', () => ({ requestAttachmentUpload: vi.fn(), uploadEncryptedBlob: vi.fn() }));
vi.mock('@/sync/apiProjects', () => ({ fetchProjects: vi.fn() }));
vi.mock('@/sync/projects', () => ({ decryptProjectRecord: vi.fn(), loadProjectAvatar: vi.fn() }));
vi.mock('@/config', () => ({ config: {} }));
vi.mock('@/log', () => ({ log: { log: vi.fn() } }));
vi.mock('@/utils/readFileBytes', () => ({}));
vi.mock('@/sync/gitStatusSync', () => ({ gitStatusSync: { invalidate: vi.fn(), clearForSession: vi.fn(), getSync: () => ({ invalidate: vi.fn() }) } }));
vi.mock('@/realtime/hooks/voiceHooks', () => ({ voiceHooks: { onSessionFocus: vi.fn(), onSessionOnline: vi.fn(), onSessionOffline: vi.fn() } }));
vi.mock('@/track', () => ({ tracking: null, trackMessageSent: vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));

import { Encryption } from './encryption/encryption';
import { sync } from './sync';
import { mergeActivityTimestamp } from '@slopus/happy-wire';
import { getSessionActivityAt } from '@/utils/sessionActivity';
import { buildTestloopDotsListItem, testloopDotsKind } from './testloopDotsList';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const accountSecret = new Uint8Array(32).fill(7);

function dotSession(id: string, dotId: string, overrides: Record<string, unknown> = {}) {
    return {
        id,
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: true,
        activeAt: 1000,
        metadata: {
            path: '/dots',
            host: 'local',
            summary: { text: id, updatedAt: 1000 },
            testloopDots: { schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'ws', dotId },
            ...(overrides.metadata as Record<string, unknown> | undefined),
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

let engine: any;
let writer: Encryption;

beforeEach(async () => {
    await sodium.ready;
    vi.clearAllMocks();
    mocks.appState = 'active';
    mocks.docHandlers.clear();
    mocks.winHandlers.clear();
    mocks.state = {
        sessions: {},
        sessionMessages: {},
        settings: { markdownCopyV2: false },
        appIsActive: true,
        sessionsReadError: false,
        currentViewingSessionId: null,
        getActiveSessions: () => Object.values(mocks.state.sessions).filter((s: any) => s.active),
        applySessions: (sessions: any[]) => {
            const next = { ...mocks.state.sessions };
            for (const incoming of sessions) {
                const existing = next[incoming.id];
                const mergedObserved = mergeActivityTimestamp(existing?.observedMeaningfulMessageAt, incoming.observedMeaningfulMessageAt);
                next[incoming.id] = {
                    ...incoming,
                    ...(mergedObserved !== undefined ? { observedMeaningfulMessageAt: mergedObserved } : {}),
                };
            }
            mocks.state.sessions = next;
        },
        markSessionMessageSent: vi.fn(),
        applyUserMessageServerIds: vi.fn(),
        applyMessagesLoaded: vi.fn(),
        applyOlderMessagesPagination: vi.fn(),
        applyMessages: vi.fn(() => ({ changed: [], settledMessageIds: [], hasReadyEvent: false, enteredPlanMode: false })),
    };

    engine = new (sync.constructor as any)();
    engine.credentials = { token: 'test-only', secret: 'test-only' };
    engine.encryption = await Encryption.create(accountSecret);
    writer = await Encryption.create(accountSecret);
    const keyA = new Uint8Array(32).fill(2);
    const keyB = new Uint8Array(32).fill(3);
    await engine.encryption.initializeSessions(new Map([['dot-a', keyA], ['dot-b', keyB]]));
    await writer.initializeSessions(new Map([['dot-a', keyA], ['dot-b', keyB]]));
    vi.spyOn(engine, 'enqueueMessages').mockImplementation(() => {});
    vi.spyOn(engine, 'queueStreamMessage').mockImplementation(() => {});
    vi.spyOn(engine, 'onSessionDataUpdated').mockImplementation(() => {});
    vi.spyOn(engine, 'getMessagesSync').mockReturnValue({ invalidate: vi.fn() });
});

afterEach(() => {
    clearTimeout(engine.activityTimer);
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

function dotsOrder() {
    const ws = {
        ...dotSession('ws', '22222222-2222-4222-8222-222222222222'),
        metadata: { path: '/dots', host: 'local', summary: { text: '工作台', updatedAt: 1000 },
            testloopDots: { schemaVersion: 1, kind: 'workspace', workspaceId } },
    };
    const all = [ws, ...Object.values(mocks.state.sessions)] as any[];
    return buildTestloopDotsListItem(all, s => ({
        id: s.id, name: s.id, testloopDotsKind: testloopDotsKind(s) ?? undefined,
        lastActivityAt: getSessionActivityAt(s), createdAt: s.createdAt,
        active: s.active, archived: false, hasUnread: false, machineOffline: false,
    } as any))!.sessions.map(s => s.id);
}

describe('cross-device Dot activity synchronization', () => {
    it('updates Dot timestamp and sort order live on new-message without opening the Dot, ignores noise, and never regresses', async () => {
        vi.useFakeTimers();
        mocks.state.sessions = {
            'dot-a': dotSession('dot-a', '33333333-3333-4333-8333-333333333333', { lastMessageSentAt: 2000 }),
            'dot-b': dotSession('dot-b', '44444444-4444-4444-8444-444444444444', { lastMessageSentAt: 3000 }),
        };
        expect(dotsOrder()).toEqual(['ws', 'dot-b', 'dot-a']);

        const encA = writer.getSessionEncryption('dot-a')!;
        // Meaningful message from the phone updates Dot A ahead of Dot B.
        await engine.handleUpdate({
            id: 'u1', seq: 2, createdAt: 9000,
            body: {
                t: 'new-message', sid: 'dot-a',
                message: { id: 'm1', seq: 2, localId: 'l1', createdAt: 9000, updatedAt: 9000,
                    content: { t: 'encrypted', c: await encA.encryptRawRecord({ role: 'user', content: { type: 'text', text: '手机消息' } }) } },
            },
        });
        await vi.advanceTimersByTimeAsync(200);
        expect(getSessionActivityAt(mocks.state.sessions['dot-a'])).toBe(9000);
        expect(dotsOrder()).toEqual(['ws', 'dot-a', 'dot-b']);

        // Tool call, reasoning/thinking, service notice, and turn-end do NOT bump Dot B.
        for (const [idx, raw] of [
            { role: 'session', content: { type: 'session', data: { id: 't1', time: 15000, role: 'agent', turn: 'turn', ev: { t: 'tool-call-start', call: 'c1', name: 'bash', title: 'bash', description: 'run', args: {} } } } },
            { role: 'session', content: { type: 'session', data: { id: 't2', time: 15000, role: 'agent', turn: 'turn', ev: { t: 'text', text: '思考', thinking: true } } } },
            { role: 'session', content: { type: 'session', data: { id: 't3', time: 15000, role: 'agent', turn: 'turn', ev: { t: 'service', text: '心跳提示' } } } },
            { role: 'agent', content: { type: 'codex', data: { type: 'reasoning', message: 'internal' } } },
        ].entries()) {
            const encB = writer.getSessionEncryption('dot-b')!;
            await engine.handleUpdate({
                id: `noise-${idx}`, seq: 10 + idx, createdAt: 15000,
                body: {
                    t: 'new-message', sid: 'dot-b',
                    message: { id: `nm-${idx}`, seq: 10 + idx, localId: null, createdAt: 15000, updatedAt: 15000,
                        content: { t: 'encrypted', c: await encB.encryptRawRecord(raw as any) } },
                },
            });
        }
        await vi.advanceTimersByTimeAsync(200);
        expect(getSessionActivityAt(mocks.state.sessions['dot-b'])).toBe(3000);
        expect(dotsOrder()).toEqual(['ws', 'dot-a', 'dot-b']);

        // Out-of-order older message on Dot A never rolls back its timestamp.
        await engine.handleUpdate({
            id: 'old', seq: 1, createdAt: 4000,
            body: {
                t: 'new-message', sid: 'dot-a',
                message: { id: 'm0', seq: 1, localId: null, createdAt: 4000, updatedAt: 4000,
                    content: { t: 'encrypted', c: await encA.encryptRawRecord({ role: 'user', content: { type: 'text', text: '乱序旧消息' } }) } },
            },
        });
        await vi.advanceTimersByTimeAsync(200);
        expect(getSessionActivityAt(mocks.state.sessions['dot-a'])).toBe(9000);
    });

    it('heals legacy Dot date from fetched server history without jumping to now and persists metadata', async () => {
        mocks.state.sessions = {
            'dot-a': dotSession('dot-a', '33333333-3333-4333-8333-333333333333', { lastMessageSentAt: 2000 }),
        };
        const encA = writer.getSessionEncryption('dot-a')!;
        const serverHistoryTime = 777777;
        await engine.applyFetchedMessages('dot-a', engine.encryption.getSessionEncryption('dot-a'), [
            { id: 'old-msg', seq: 1, localId: null, createdAt: 2000, updatedAt: 2000,
                content: { t: 'encrypted', c: await encA.encryptRawRecord({ role: 'user', content: { type: 'text', text: '旧消息' } }) } },
            { id: 'reply-msg', seq: 2, localId: null, createdAt: serverHistoryTime, updatedAt: serverHistoryTime,
                content: { t: 'encrypted', c: await encA.encryptRawRecord({ role: 'session', content: { type: 'session', data: { id: 'r1', time: serverHistoryTime, role: 'agent', turn: 't1', ev: { t: 'text', text: '09:03 回复' } } } }) } },
            { id: 'end-msg', seq: 3, localId: null, createdAt: 999999, updatedAt: 999999,
                content: { t: 'encrypted', c: await encA.encryptRawRecord({ role: 'session', content: { type: 'session', data: { id: 'e1', time: 999999, role: 'agent', turn: 't1', ev: { t: 'turn-end', status: 'completed' } } } }) } },
        ]);
        expect(getSessionActivityAt(mocks.state.sessions['dot-a'])).toBe(serverHistoryTime);
        expect(mocks.updateMeaningful).toHaveBeenCalledWith('dot-a', serverHistoryTime);
    });

    it('uses server ACK timestamp on Dot send and does not stamp local time for failed sends', async () => {
        mocks.state.sessions = {
            'dot-a': dotSession('dot-a', '33333333-3333-4333-8333-333333333333', { createdAt: 1000 }),
        };
        vi.spyOn(engine, 'getSendSync').mockReturnValue({ invalidate: vi.fn(), invalidateAndAwait: vi.fn(async () => {}) });
        const sendPromise = engine.sendMessage('dot-a', '你好');
        for (let i = 0; i < 10 && !engine.pendingOutbox.get('dot-a')?.length; i++) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(mocks.state.markSessionMessageSent).not.toHaveBeenCalled();

        const pending = engine.pendingOutbox.get('dot-a');
        expect(pending).toHaveLength(1);
        mocks.request.mockRejectedValueOnce(new Error('offline'));
        await expect(engine.flushOutbox('dot-a')).rejects.toThrow('offline');
        expect(getSessionActivityAt(mocks.state.sessions['dot-a'])).toBe(1000);
        expect(mocks.updateMeaningful).not.toHaveBeenCalled();

        const ackTime = 123456;
        mocks.request.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                messages: [{ id: 'srv-1', seq: 5, localId: pending[0].localId, createdAt: ackTime, updatedAt: ackTime }],
            }),
        });
        await engine.flushOutbox('dot-a');
        await expect(sendPromise).resolves.toBe(true);
        expect(getSessionActivityAt(mocks.state.sessions['dot-a'])).toBe(ackTime);
        expect(mocks.updateMeaningful).toHaveBeenCalledWith('dot-a', ackTime);
    });

    it('refreshes sessionsSync when Web tab becomes visible again', () => {
        vi.stubGlobal('document', {
            visibilityState: 'visible',
            addEventListener: (name: string, fn: (event: Event) => void) => {
                mocks.docHandlers.set(name, [...(mocks.docHandlers.get(name) ?? []), fn]);
            },
        });
        vi.stubGlobal('window', {
            addEventListener: (name: string, fn: (event: Event) => void) => {
                mocks.winHandlers.set(name, [...(mocks.winHandlers.get(name) ?? []), fn]);
            },
        });
        const webEngine = new (sync.constructor as any)();
        const invalidate = vi.spyOn(webEngine.sessionsSync, 'invalidate').mockImplementation(() => {});
        mocks.state.appIsActive = false;
        mocks.state.sessionsReadError = false;
        mocks.appState = 'active';
        for (const fn of mocks.docHandlers.get('visibilitychange') ?? []) {
            fn({ type: 'visibilitychange' } as Event);
        }
        expect(invalidate).toHaveBeenCalledTimes(1);
    });
});
