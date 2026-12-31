import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_MESSAGE_BATCH_BYTES, SESSION_MESSAGE_POST_MAX_COUNT } from '@slopus/happy-wire';
import { messagePlanMode } from './messagePlanMode';

const mocks = vi.hoisted(() => ({
    state: { sessions: {}, sessionMessages: {}, currentViewingSessionId: null } as any,
    request: vi.fn(),
    applyMessages: vi.fn(),
    applyMessagesLoaded: vi.fn(),
    applyOlderMessagesPagination: vi.fn(),
    setModes: vi.fn(),
    gitInvalidate: vi.fn(),
    voiceFocus: vi.fn(),
    voiceMessages: vi.fn(),
    voiceReady: vi.fn(),
    loadAvatar: vi.fn(async () => null),
    serverUrl: 'https://example.invalid',
}));

// Exercise the real Sync orchestration, locking and pagination with only the
// native services/network/store boundary replaced. No Expo runtime or sockets.
vi.mock('expo-constants', () => ({ default: {} }));
vi.mock('expo-device', () => ({}));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'id' }));
vi.mock('expo-notifications', () => ({}));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, AppState: { currentState: 'active', addEventListener: vi.fn() } }));
vi.mock('@/utils/platform', () => ({ isRunningOnMac: () => false }));
vi.mock('@/sync/apiSocket', () => ({ apiSocket: { request: mocks.request, onMessage: vi.fn(), onStatusChange: vi.fn(), onReconnected: vi.fn(), recovered: true }, getCurrentAppState: () => 'active', getHappyClientId: () => 'test' }));
vi.mock('@/sync/webTabTitle', () => ({ notifyUnreadMessage: vi.fn() }));
vi.mock('@/sync/encryption/encryption', () => ({ Encryption: class {} }));
vi.mock('@/sync/encryption/artifactEncryption', () => ({ ArtifactEncryption: class {} }));
vi.mock('@/sync/encryption/encryptionCache', () => ({ EncryptionCache: class {} }));
vi.mock('@/sync/storage', () => ({ storage: { setState: (patch: object) => Object.assign(mocks.state, patch), getState: () => ({
    ...mocks.state,
    getActiveSessions: () => [],
    applySessions: (sessions: any[]) => {
        mocks.state.sessions = { ...mocks.state.sessions };
        for (const session of sessions) mocks.state.sessions[session.id] = session;
    },
    applyMessages: mocks.applyMessages,
    applyMessagesLoaded: mocks.applyMessagesLoaded,
    applyOlderMessagesPagination: mocks.applyOlderMessagesPagination,
    applyOlderMessagesLoading: (id: string, isLoading: boolean) => {
        if (mocks.state.sessionMessages[id]) mocks.state.sessionMessages[id].isLoadingOlder = isLoading;
    },
    deleteSession: (id: string) => {
        delete mocks.state.sessions[id];
        delete mocks.state.sessionMessages[id];
    },
}) } }));
vi.mock('@/sync/ops', () => ({ sessionSetAgentModes: mocks.setModes, sessionUpdateLastMeaningfulMessageAt: vi.fn(async () => {}) }));
vi.mock('@/sync/persistence', () => ({ loadPendingSettings: () => ({}), savePendingSettings: vi.fn() }));
vi.mock('@/sync/revenueCat', () => ({ RevenueCat: {}, LogLevel: {}, PaywallResult: {} }));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => mocks.serverUrl }));
vi.mock('@/sync/relayMigrations', () => ({ waitForRelaySessionMigration: async () => {} }));
vi.mock('@/sync/pushRegistration', () => ({ syncCurrentPushToken: vi.fn() }));
vi.mock('@/sync/apiArtifacts', () => ({ fetchArtifact: vi.fn(), fetchArtifacts: vi.fn(), createArtifact: vi.fn(), updateArtifact: vi.fn() }));
vi.mock('@/sync/apiFriends', () => ({ getFriendsList: vi.fn(), getUserProfile: vi.fn() }));
vi.mock('@/sync/apiFeed', () => ({ fetchFeed: vi.fn() }));
vi.mock('@/sync/apiAttachments', () => ({ requestAttachmentUpload: vi.fn(), uploadEncryptedBlob: vi.fn() }));
vi.mock('@/sync/apiProjects', () => ({ fetchProjects: vi.fn() }));
vi.mock('@/sync/projects', () => ({ decryptProjectRecord: vi.fn(), loadProjectAvatar: vi.fn() }));
vi.mock('@/sync/sessionAvatars', () => ({ loadSessionAvatar: mocks.loadAvatar }));
vi.mock('@/sync/typesRaw', () => ({ normalizeRawMessage: (_id: string, _localId: string, _time: number, content: unknown) => content }));
vi.mock('@/config', () => ({ config: {} }));
vi.mock('@/log', () => ({ log: { log: vi.fn() } }));
vi.mock('@/track', () => ({ tracking: null }));
vi.mock('@/modal', () => ({ Modal: {} }));
vi.mock('@/text', () => ({ t: (key: string) => key }));
vi.mock('@/encryption/blob', () => ({}));
vi.mock('@/utils/readFileBytes', () => ({}));
vi.mock('@/sync/gitStatusSync', () => ({ gitStatusSync: { getSync: () => ({ invalidate: mocks.gitInvalidate }), clearForSession: vi.fn() } }));
vi.mock('@/realtime/hooks/voiceHooks', () => ({ voiceHooks: {
    onSessionFocus: mocks.voiceFocus, onMessages: mocks.voiceMessages, onReady: mocks.voiceReady,
} }));

import { sync } from './sync';

let engine: any;
let encryption: { decryptMessages: ReturnType<typeof vi.fn> };
afterEach(() => { engine?.sessionAvatars.clear(); vi.unstubAllGlobals(); vi.useRealTimers(); });
function response(messages: any[], hasMore = false) {
    return { ok: true, json: async () => ({ messages, hasMore }) };
}
function message(name?: string) {
    return {
        id: 'message', seq: 100, localId: null, createdAt: 1,
        content: { role: 'agent', content: name ? [{ type: 'tool-call', name }] : [{ type: 'text', text: 'Hello' }] },
    };
}
async function waitForPreload() {
    await vi.waitFor(() => expect(mocks.applyMessagesLoaded).toHaveBeenCalled());
    await Promise.resolve();
}

beforeEach(() => {
    vi.resetAllMocks();
    mocks.serverUrl = 'https://example.invalid';
    mocks.state = {
        sessions: { a: { id: 'a', permissionMode: 'auto', metadata: {} }, b: { id: 'b', permissionMode: 'auto', metadata: {} } },
        sessionMessages: {}, currentViewingSessionId: null,
    };
    mocks.request.mockResolvedValue(response([message()]));
    mocks.applyMessages.mockImplementation((id, messages, source) => {
        mocks.state.sessionMessages[id] = { messages, messagesMap: { message: messages[0] }, hasMoreOlder: false };
        const enteredPlanMode = messagePlanMode(messages) === true;
        if (enteredPlanMode && source !== 'preload') mocks.state.sessions[id].permissionMode = 'plan';
        return { changed: ['message'], hasReadyEvent: true, enteredPlanMode };
    });
    mocks.applyOlderMessagesPagination.mockImplementation((id, { hasMore }) => {
        if (mocks.state.sessionMessages[id]) mocks.state.sessionMessages[id].hasMoreOlder = hasMore;
    });
    mocks.applyMessagesLoaded.mockImplementation((id) => {
        mocks.state.sessionMessages[id] ??= { messages: [], messagesMap: {}, hasMoreOlder: false, isLoadingOlder: false };
        mocks.state.sessionMessages[id].isLoaded = true;
    });
    mocks.setModes.mockImplementation((id, patch) => Object.assign(mocks.state.sessions[id], patch));
    engine = new (sync.constructor as new () => typeof sync)();
    encryption = { decryptMessages: vi.fn(async (messages: any[]) => messages) };
    engine.encryption = { getSessionEncryption: (id: string) => mocks.state.sessions[id] ? encryption : undefined };
});

it('limits and retries outbox batches without splitting or reordering individual records', async () => {
    const cipher = 'a'.repeat(Math.floor(SESSION_MESSAGE_BATCH_BYTES / 3));
    const first = ['first', 'second', 'third'].map(localId => ({ kind: 'attachment', localId, content: cipher }));
    const tail = Array.from({ length: SESSION_MESSAGE_POST_MAX_COUNT + 1 }, (_, index) => ({
        kind: 'attachment', localId: `tail-${index}`, content: 'small',
    }));
    engine.getMessagesSync = () => ({ invalidate: vi.fn() });
    engine.pendingOutbox.set('a', [...first, ...tail]);
    const delivered: string[] = [];
    let proxyRejected = false;
    mocks.request.mockImplementation(async (_url, options) => {
        const { messages } = JSON.parse(options.body) as { messages: { localId: string; content: string }[] };
        expect(messages.length).toBeLessThanOrEqual(SESSION_MESSAGE_POST_MAX_COUNT);
        expect(options.body.length).toBeLessThanOrEqual(SESSION_MESSAGE_BATCH_BYTES);
        if (!proxyRejected) {
            expect(messages.map(message => message.localId)).toEqual(['first', 'second']);
            proxyRejected = true;
            return { ok: false, status: 413 };
        }
        for (const message of messages) {
            expect(message.content.length).toBe(message.localId.startsWith('tail-') ? 5 : cipher.length);
            delivered.push(message.localId);
        }
        return response(messages);
    });
    await engine.flushOutbox('a');
    expect(delivered).toEqual([...first, ...tail].map(message => message.localId));
    expect(engine.pendingOutbox.has('a')).toBe(false);
});

describe('background history budget', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        engine.historyPrefetchSessions.add('a');
        mocks.request.mockImplementation(async (url: string) => {
            const query = new URL(url, 'https://example.invalid').searchParams;
            if (query.has('after_seq')) return response([]);
            const end = Math.min(Number(query.get('before_seq')) - 1, 10000);
            const page = Array.from({ length: Math.min(100, end) }, (_, index) => ({
                ...message(), id: `m${end - index}`, seq: end - index,
            }));
            return response(page, end > 100);
        });
        mocks.applyMessages.mockImplementation((id, messages) => {
            const previous = mocks.state.sessionMessages[id]?.messagesMap ?? {};
            const messagesMap = { ...previous, ...Object.fromEntries(messages.map((m: any) => [m.id, m])) };
            mocks.state.sessionMessages[id] = { ...mocks.state.sessionMessages[id], messagesMap };
            return { changed: [], hasReadyEvent: false, enteredPlanMode: false };
        });
        // Preserve IDs in this fixture's normalized payload (the boundary mock
        // returns content directly) so duplicate/missing pages are observable.
        encryption.decryptMessages.mockImplementation(async (messages: any[]) => messages.map(m => ({
            ...m, content: { ...m.content, id: m.id },
        })));
    });

    async function openHistory() {
        await engine.fetchMessages('a');
        await vi.runAllTimersAsync();
    }

    it('shares five attempts across visits, reconnects and gap invalidations', async () => {
        await openHistory();
        expect(Object.keys(mocks.state.sessionMessages.a.messagesMap)).toHaveLength(600);
        expect(engine.sessionOldestSeq.get('a')).toBe(9401);
        for (let i = 0; i < 20; i++) {
            // The same invalidation entry point used by reconnect/gap handling;
            // visibility also re-adds history eligibility on every visit.
            engine.historyPrefetchSessions.add('a');
            await engine.getMessagesSync('a').invalidateAndAwait();
            await vi.runAllTimersAsync();
        }
        expect(mocks.request.mock.calls.filter(([url]) => url.includes('before_seq='))).toHaveLength(6);
        expect(engine.sessionOldestSeq.get('a')).toBe(9401);
        expect(mocks.state.sessionMessages.a.hasMoreOlder).toBe(true);
    });

    it('keeps every older page reachable with a continuous exclusive cursor', async () => {
        await openHistory();
        while (mocks.state.sessionMessages.a.hasMoreOlder) await engine.loadOlderMessages('a');
        expect(Object.keys(mocks.state.sessionMessages.a.messagesMap)).toHaveLength(10000);
        expect(engine.sessionOldestSeq.get('a')).toBe(1);
        const cursors = mocks.request.mock.calls.slice(1).map(([url]) => Number(new URL(url, 'https://example.invalid').searchParams.get('before_seq')));
        expect(cursors).toEqual(Array.from({ length: 99 }, (_, i) => 9901 - i * 100));
        expect(engine.sessionLastSeq.get('a')).toBe(10000);
    });

    it('does not multiply the budget for concurrent triggers or replenish it after manual loading', async () => {
        await engine.fetchInitialLatestPage('a', encryption);
        const pending = Promise.all(Array.from({ length: 20 }, () => engine.prefetchOlderMessagesInBackground('a')));
        await vi.runAllTimersAsync();
        await pending;
        expect(mocks.request).toHaveBeenCalledTimes(6);
        await engine.loadOlderMessages('a');
        await engine.prefetchOlderMessagesInBackground('a');
        expect(mocks.request).toHaveBeenCalledTimes(7);
        expect(engine.sessionOldestSeq.get('a')).toBe(9301);
    });

    it('bounds retries after failures while allowing on-demand recovery', async () => {
        await engine.fetchInitialLatestPage('a', encryption);
        const requestPage = mocks.request.getMockImplementation()!;
        mocks.request.mockRejectedValue(new Error('synthetic offline'));
        for (let i = 0; i < 20; i++) await engine.prefetchOlderMessagesInBackground('a');
        expect(mocks.request).toHaveBeenCalledTimes(6);
        expect(engine.sessionOldestSeq.get('a')).toBe(9901);
        mocks.request.mockImplementation(requestPage);
        await engine.loadOlderMessages('a');
        expect(engine.sessionOldestSeq.get('a')).toBe(9801);
    });

    it('stops between pages when history is unloaded or its key disappears', async () => {
        await engine.fetchInitialLatestPage('a', encryption);
        delete mocks.state.sessionMessages.a;
        await engine.prefetchOlderMessagesInBackground('a');
        mocks.state.sessionMessages.a = { hasMoreOlder: true };
        engine.encryption.getSessionEncryption = () => undefined;
        await engine.prefetchOlderMessagesInBackground('a');
        expect(mocks.request).toHaveBeenCalledTimes(1);
        expect(engine.olderMessagesPrefetchAttempts.has('a')).toBe(false);
    });

    it('clears the budget together with deleted history and cursors', async () => {
        await openHistory();
        engine.encryption.removeSessionEncryption = vi.fn();
        engine.projectsSync = { invalidate: vi.fn() };
        await engine.handleUpdate({ id: 'delete', seq: 1, createdAt: 1, body: { t: 'delete-session', sid: 'a' } });
        expect(engine.olderMessagesPrefetchAttempts.has('a')).toBe(false);
        expect(engine.sessionOldestSeq.has('a')).toBe(false);
        expect(mocks.state.sessionMessages.a).toBeUndefined();
        await engine.prefetchOlderMessagesInBackground('a');
        expect(mocks.request).toHaveBeenCalledTimes(6);
    });
});

describe('session avatar sync integration', () => {
    const avatar = { ref: 'sessions/a/avatar/a.enc', preview: 'opaque', version: 1 };
    const update = (seq: number, value: unknown) => ({ id: `u${seq}`, seq, createdAt: seq, body: { t: 'update-session', id: 'a', avatar: value } });

    it('applies artwork events and prevents reordered updates from undoing removal', async () => {
        engine.projectsSync = { invalidate: vi.fn() };
        await engine.handleUpdate(update(10, avatar));
        expect(mocks.state.sessions.a.avatarDescriptor).toEqual(avatar);
        await engine.handleUpdate(update(12, null));
        await engine.handleUpdate(update(11, { ...avatar, version: 2 }));
        expect(mocks.state.sessions.a.avatarDescriptor).toBeNull();
        expect(mocks.state.sessions.a.avatar).toBeNull();
        expect(mocks.state.sessions.a.avatarUpdateSeq).toBe(12);
        expect(mocks.state.sessions.a.seq).toBe(12);
    });

    it('does not resurrect an image when an old event arrives after a removal snapshot', async () => {
        engine.projectsSync = { invalidate: vi.fn() };
        engine.credentials = { token: 'test', secret: 'secret' };
        engine.encryption = {
            initializeSessions: vi.fn(),
            getSessionEncryption: () => ({ decryptMetadata: async () => ({}), decryptAgentState: async () => null }),
        };
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ sessions: [{ id: 'a', seq: 0, metadata: 'opaque', metadataVersion: 1, agentState: null, agentStateVersion: 0, dataEncryptionKey: null, active: false, updatedAt: 10, createdAt: 1, avatar: null, avatarVersion: 3 }] })));
        await engine.fetchSessions();
        await engine.handleUpdate({ ...update(100, { ...avatar, version: 2 }), body: { t: 'update-session', id: 'a', avatar: { ...avatar, version: 2 }, avatarVersion: 2 } });
        expect(mocks.state.sessions.a.avatarDescriptor).toBeNull();
        expect(mocks.state.sessions.a.avatarRevision).toBe(3);
    });

    it('preserves a removal delivered while a stale session snapshot is downloading', async () => {
        engine.projectsSync = { invalidate: vi.fn() };
        engine.credentials = { token: 'test', secret: 'secret' };
        engine.encryption = {
            initializeSessions: vi.fn(),
            getSessionEncryption: () => ({ decryptMetadata: async () => ({}), decryptAgentState: async () => null }),
        };
        await engine.handleUpdate(update(10, avatar));
        let finish!: (value: Response) => void;
        vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
        const fetching = engine.fetchSessions();
        await engine.handleUpdate(update(11, null));
        finish(Response.json({ sessions: [{ id: 'a', seq: 0, metadata: 'opaque', metadataVersion: 1, agentState: null, agentStateVersion: 0, dataEncryptionKey: null, active: false, updatedAt: 1, createdAt: 1, avatar }] }));
        await fetching;
        expect(mocks.state.sessions.a.avatarDescriptor).toBeNull();
        expect(mocks.state.sessions.a.avatarUpdateSeq).toBe(11);
    });
});

describe('Dots directory Sync integration', () => {
    const workspaceMetadata = { summary: { text: '旧工作台' }, testloopDots: {
        schemaVersion: 1, kind: 'workspace', workspaceId: '11111111-1111-4111-8111-111111111111',
    } };
    const row = (id: string, metadata: unknown = {}) => ({
        id, seq: 1, metadata: JSON.stringify(metadata), metadataVersion: 1,
        agentState: null, agentStateVersion: 0, dataEncryptionKey: null as string | null,
        active: false, activeAt: 1, createdAt: 1, updatedAt: 1,
    });
    const complete = () => ({ sessions: [row('old-manager', workspaceMetadata)], hasNext: false, nextCursor: null });

    beforeEach(() => {
        engine.projectsSync = { invalidate: vi.fn() };
        engine.attentionSync = { invalidate: vi.fn() };
        engine.credentials = { token: 'test', secret: 'secret' };
        engine.encryption = {
            decryptEncryptionKey: vi.fn(async () => new Uint8Array([1, 2, 3])),
            initializeSessions: vi.fn(),
            getSessionEncryption: vi.fn(() => ({
                decryptMetadata: async (_version: number, text: string) => JSON.parse(text),
                decryptAgentState: async () => null,
            })),
        };
    });

    it('hydrates an inactive old workspace beyond the recent-session cap using the shared keys/decryption/apply path', async () => {
        const first = Array.from({ length: 200 }, (_, index) => row(`recent-${index}`));
        const older = { ...row('old-manager', workspaceMetadata), dataEncryptionKey: 'encrypted-key' };
        const fetcher = vi.fn()
            .mockResolvedValueOnce(Response.json({ sessions: first, hasNext: true, nextCursor: 'cursor_v1_recent-199' }))
            .mockResolvedValueOnce(Response.json({ sessions: [older], hasNext: false, nextCursor: null }));
        vi.stubGlobal('fetch', fetcher);
        await engine.refreshDotsSessions();
        expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
            'https://example.invalid/v2/sessions?limit=200',
            'https://example.invalid/v2/sessions?limit=200&cursor=cursor_v1_recent-199',
        ]);
        expect(engine.encryption.decryptEncryptionKey).toHaveBeenCalledExactlyOnceWith('encrypted-key');
        const keys = engine.encryption.initializeSessions.mock.calls[0][0] as Map<string, Uint8Array | null>;
        expect(keys.size).toBe(201);
        expect(keys.get('old-manager')).toEqual(new Uint8Array([1, 2, 3]));
        expect(mocks.state.sessions['old-manager']).toMatchObject({
            metadata: workspaceMetadata, agentState: null, active: false, lastMessage: null,
        });
        expect(mocks.state.sessions.a).toBeDefined();
        expect(mocks.state.sessions.b).toBeDefined();
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it('stops on the old binding before the tail of history with a non-streaming native fetch', async () => {
        const nativePage = (id: string, metadata: unknown) => ({
            ok: true, body: null, text: async () => JSON.stringify({
                sessions: [row(id, metadata)], hasNext: true, nextCursor: 'cursor_v1_' + id,
            }),
        });
        const fetcher = vi.fn()
            .mockResolvedValueOnce(nativePage('recent', {}))
            .mockResolvedValueOnce(nativePage('old-manager', workspaceMetadata));
        vi.stubGlobal('fetch', fetcher);
        await engine.findDotsEntry(() => !!mocks.state.sessions['old-manager']?.metadata);
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(fetcher.mock.calls[1][0]).toContain('cursor=cursor_v1_recent');
        expect(mocks.state.sessions['old-manager'].metadata).toEqual(workspaceMetadata);
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it('does not report an empty account when directory metadata cannot be decrypted', async () => {
        engine.encryption.getSessionEncryption = () => ({ decryptMetadata: async () => null, decryptAgentState: async () => null });
        vi.stubGlobal('fetch', vi.fn(async () => Response.json(complete())));
        await expect(engine.findDotsEntry(() => false)).rejects.toThrow('decryption incomplete');
    });

    it('does not hydrate or publish a partial directory when a later page fails', async () => {
        const before = mocks.state.sessions;
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(Response.json({ sessions: [row('first')], hasNext: true, nextCursor: 'cursor_v1_first' }))
            .mockResolvedValueOnce(new Response('offline', { status: 503 })));
        await expect(engine.refreshDotsSessions()).rejects.toThrow('503');
        expect(engine.encryption.initializeSessions).not.toHaveBeenCalled();
        expect(mocks.state.sessions).toBe(before);
    });

    it.each(['encryption', 'token', 'server'])('fences a %s change while session metadata is decrypting', async reason => {
        const before = mocks.state.sessions;
        let finish!: (metadata: unknown) => void;
        const decryptMetadata = vi.fn(() => new Promise(resolve => { finish = resolve; }));
        engine.encryption.getSessionEncryption = () => ({ decryptMetadata, decryptAgentState: async () => null });
        vi.stubGlobal('fetch', vi.fn(async () => Response.json(complete())));
        const pending = engine.refreshDotsSessions();
        const rejected = expect(pending).rejects.toThrow('canceled or account changed');
        await vi.waitFor(() => expect(decryptMetadata).toHaveBeenCalledOnce());
        if (reason === 'encryption') engine.encryption = {};
        if (reason === 'token') engine.credentials = { token: 'new-account', secret: 'secret' };
        if (reason === 'server') mocks.serverUrl = 'https://another.invalid';
        finish(workspaceMetadata);
        await rejected;
        expect(mocks.state.sessions).toBe(before);
    });

    it('rejects caller cancellation promptly and ignores a transport that resolves after abort', async () => {
        const controller = new AbortController();
        const before = mocks.state.sessions;
        let finish!: (response: unknown) => void;
        const fetcher = vi.fn(() => new Promise(resolve => { finish = resolve; }));
        vi.stubGlobal('fetch', fetcher);
        const pending = engine.refreshDotsSessions(controller.signal);
        const rejected = expect(pending).rejects.toThrow('canceled');
        controller.abort();
        await rejected;
        expect((fetcher.mock.calls[0] as any)[1].signal.aborted).toBe(true);
        const text = vi.fn(async () => JSON.stringify(complete()));
        finish({ ok: true, text });
        await Promise.resolve(); await Promise.resolve();
        expect(text).not.toHaveBeenCalled();
        expect(engine.encryption.initializeSessions).not.toHaveBeenCalled();
        expect(mocks.state.sessions).toBe(before);
    });

    it('bounds an unresponsive fetch and ignores its late result', async () => {
        vi.useFakeTimers();
        const before = mocks.state.sessions;
        let finish!: (response: unknown) => void;
        const fetcher = vi.fn(() => new Promise(resolve => { finish = resolve; }));
        vi.stubGlobal('fetch', fetcher);
        const pending = engine.refreshDotsSessions();
        const rejected = expect(pending).rejects.toThrow('Timed out');
        await vi.advanceTimersByTimeAsync(12000);
        await rejected;
        expect((fetcher.mock.calls[0] as any)[1].signal.aborted).toBe(true);
        const text = vi.fn(async () => JSON.stringify(complete()));
        finish({ ok: true, text });
        await Promise.resolve(); await Promise.resolve();
        expect(text).not.toHaveBeenCalled();
        expect(engine.encryption.initializeSessions).not.toHaveBeenCalled();
        expect(mocks.state.sessions).toBe(before);
    });

    it('rejects an unsigned or already canceled caller without fetching', async () => {
        const fetcher = vi.fn();
        vi.stubGlobal('fetch', fetcher);
        engine.credentials = null;
        await expect(engine.refreshDotsSessions()).rejects.toThrow('Not signed in');
        engine.credentials = { token: 'test', secret: 'secret' };
        const controller = new AbortController(); controller.abort();
        await expect(engine.refreshDotsSessions(controller.signal)).rejects.toThrow('canceled');
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('retains v1 as the ordinary refresh source and merges previously supplemented sessions', async () => {
        mocks.state.sessions['old-manager'] = { id: 'old-manager', metadata: workspaceMetadata, active: false };
        const fetcher = vi.fn(async (_url: string) => Response.json({ sessions: [row('a')] }));
        vi.stubGlobal('fetch', fetcher);
        await engine.fetchSessions();
        expect(fetcher.mock.calls[0][0]).toBe('https://example.invalid/v1/sessions');
        expect(mocks.state.sessions['old-manager'].metadata).toEqual(workspaceMetadata);
    });

    it('inspects sessions beyond top-150 by ID and distinguishes ready, missing, ambiguous 404 fallback, unauthorized, unloaded, and network errors', async () => {
        engine.encryption.getSessionBlobKey = vi.fn((id: string) => id === 'broken-key' ? null : new Uint8Array([9]));
        const archivedMeta = { lifecycleState: 'archived', testloopDots: { schemaVersion: 1, kind: 'dot', workspaceId: '11111111-1111-4111-8111-111111111111', workspaceSessionId: 'old-manager', dotId: '22222222-2222-4222-8222-222222222222' } };

        // 1. Direct GET /v1/sessions/:id -> found & ready
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ session: row('beyond-150', archivedMeta) })));
        await expect(engine.inspectSessionById('beyond-150')).resolves.toBe('ready');
        expect(mocks.state.sessions['beyond-150']).toMatchObject({ id: 'beyond-150', active: false, metadata: archivedMeta });

        // 2. Authoritative 404 { code: 'session_not_found' } -> missing
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Session not found', code: 'session_not_found' }, { status: 404 })));
        await expect(engine.inspectSessionById('gone-session')).resolves.toBe('missing');

        // 3. Ambiguous 404 (legacy server without GET /v1/sessions/:id) -> falls back to paginated /v2/sessions
        const fallbackFound = vi.fn()
            .mockResolvedValueOnce(Response.json({ message: 'Route GET:/v1/sessions/legacy-old not found', statusCode: 404 }, { status: 404 }))
            .mockResolvedValueOnce(Response.json({ sessions: [row('newer-1')], hasNext: true, nextCursor: 'cursor_v1_newer-1' }))
            .mockResolvedValueOnce(Response.json({ sessions: [row('legacy-old', archivedMeta)], hasNext: true, nextCursor: 'cursor_v1_legacy-old' }));
        vi.stubGlobal('fetch', fallbackFound);
        await expect(engine.inspectSessionById('legacy-old')).resolves.toBe('ready');
        // Stopped early on page 2 without fetching page 3, and only decrypted the matched session
        expect(fallbackFound).toHaveBeenCalledTimes(3);
        expect(mocks.state.sessions['legacy-old']).toMatchObject({ id: 'legacy-old', metadata: archivedMeta });

        // 4. Ambiguous 404 + full v2 scan completes without target -> authoritative missing
        const fallbackMissing = vi.fn()
            .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
            .mockResolvedValueOnce(Response.json({ sessions: [row('other-1')], hasNext: false, nextCursor: null }));
        vi.stubGlobal('fetch', fallbackMissing);
        await expect(engine.inspectSessionById('legacy-missing')).resolves.toBe('missing');

        // 5. Ambiguous 404 + v2 fails with 503 -> network_error (NEVER treated as missing)
        const fallbackFail = vi.fn()
            .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
            .mockResolvedValueOnce(new Response('down', { status: 503 }));
        vi.stubGlobal('fetch', fallbackFail);
        await expect(engine.inspectSessionById('legacy-error')).resolves.toBe('network_error');

        // 6. Unauthorized (401/403)
        vi.stubGlobal('fetch', vi.fn(async () => new Response('denied', { status: 403 })));
        await expect(engine.inspectSessionById('denied-session')).resolves.toBe('unauthorized');

        // 7. Found but missing blob key / undecryptable -> unloaded (NEVER ready or missing)
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ session: row('broken-key', archivedMeta) })));
        await expect(engine.inspectSessionById('broken-key')).resolves.toBe('unloaded');
    });
});

describe('chat preload sync integration', () => {
    it('hydrates one latest page without read, voice, git, or history side effects', async () => {
        mocks.request.mockResolvedValue(response([message()], true));
        const older = vi.spyOn(engine, 'loadOlderMessages');
        engine.preloadSession('a');
        await waitForPreload();
        expect(mocks.request).toHaveBeenCalledOnce();
        expect(mocks.request.mock.calls[0][0]).toBe('/v3/sessions/a/messages?before_seq=2147483647&limit=100');
        expect(mocks.applyMessages.mock.calls[0][2]).toBe('preload');
        expect(mocks.state.currentViewingSessionId).toBeNull();
        expect(mocks.voiceFocus).not.toHaveBeenCalled();
        expect(mocks.voiceMessages).not.toHaveBeenCalled();
        expect(mocks.voiceReady).not.toHaveBeenCalled();
        expect(mocks.gitInvalidate).not.toHaveBeenCalled();
        expect(older).not.toHaveBeenCalled();
        engine.preloadSession('a');
        await Promise.resolve();
        expect(mocks.request).toHaveBeenCalledOnce();
    });

    it('shares the in-flight first page with touch-up and activates it normally', async () => {
        let finish!: (value: unknown) => void;
        mocks.request.mockReturnValue(new Promise(resolve => { finish = resolve; }));
        engine.preloadSession('a');
        await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
        mocks.state.currentViewingSessionId = 'a';
        engine.onSessionVisible('a');
        finish(response([message()]));
        await engine.getMessagesSync('a').awaitQueue();
        expect(mocks.request).toHaveBeenCalledOnce();
        expect(encryption.decryptMessages).toHaveBeenCalledOnce();
        expect(mocks.applyMessages.mock.calls[0][2]).toBe('sync');
        expect(mocks.voiceMessages).toHaveBeenCalledOnce();
        expect(mocks.voiceFocus).toHaveBeenCalledWith('a', {});
    });

    it('revalidates a completed preload and starts older history only after a visit', async () => {
        mocks.request.mockResolvedValueOnce(response([message()], true)).mockResolvedValue(response([]));
        // End this test's history loop after its first attempt, without timers.
        const older = vi.spyOn(engine, 'loadOlderMessages').mockRejectedValue(new Error('test stop'));
        engine.preloadSession('a');
        await waitForPreload();
        expect(older).not.toHaveBeenCalled();
        mocks.state.currentViewingSessionId = 'a';
        engine.onSessionVisible('a');
        await engine.getMessagesSync('a').awaitQueue();
        expect(mocks.request.mock.calls[1][0]).toBe('/v3/sessions/a/messages?after_seq=100&limit=100');
        expect(older).toHaveBeenCalledExactlyOnceWith('a');
    });

    it('defers plan-mode changes until the session is actually opened, exactly once', async () => {
        mocks.request.mockResolvedValueOnce(response([message('EnterPlanMode')])).mockResolvedValue(response([]));
        engine.preloadSession('a');
        await waitForPreload();
        expect(mocks.state.sessions.a.permissionMode).toBe('auto');
        expect(mocks.setModes).not.toHaveBeenCalled();
        engine.onSessionVisible('a');
        await engine.getMessagesSync('a').awaitQueue();
        expect(mocks.setModes).toHaveBeenCalledExactlyOnceWith('a', { permissionMode: 'plan' });
        expect(mocks.state.sessions.a.permissionMode).toBe('plan');
    });

    it.each(['new-choice', 'exit-event', 'exit-on-refresh'])('does not replay an obsolete plan transition: %s', async (reason) => {
        mocks.request.mockResolvedValueOnce(response([message('EnterPlanMode')])).mockResolvedValue(response([]));
        engine.preloadSession('a');
        await waitForPreload();
        if (reason === 'new-choice') mocks.state.sessions.a.permissionMode = 'yolo';
        else if (reason === 'exit-event') engine.applyMessages('a', [message('ExitPlanMode').content]);
        else mocks.request.mockResolvedValue(response([{ ...message('ExitPlanMode'), seq: 101 }]));
        engine.onSessionVisible('a');
        await engine.getMessagesSync('a').awaitQueue();
        expect(mocks.setModes).not.toHaveBeenCalled();
    });

    it('drops an abandoned page even if the transport ignores abort', async () => {
        let finish!: (value: unknown) => void;
        mocks.request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue(response([message()]));
        engine.preloadSession('a');
        await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
        engine.preloadSession('b');
        expect(mocks.request.mock.calls[0][1].signal.aborted).toBe(true);
        finish(response([message()]));
        await vi.waitFor(() => expect(mocks.applyMessagesLoaded).toHaveBeenCalledWith('b'));
        expect(mocks.applyMessagesLoaded).not.toHaveBeenCalledWith('a');
        expect(engine.sessionLastSeq.has('a')).toBe(false);
    });

    it('does not hydrate after the session is deleted during decryption', async () => {
        let finish!: (value: unknown) => void;
        encryption.decryptMessages.mockReturnValue(new Promise(resolve => { finish = resolve; }));
        engine.preloadSession('a');
        await vi.waitFor(() => expect(encryption.decryptMessages).toHaveBeenCalledOnce());
        const pending = engine.messagePreloader.take('a');
        delete mocks.state.sessions.a;
        finish([message()]);
        await expect(pending).resolves.toBe(false);
        expect(mocks.applyMessages).not.toHaveBeenCalled();
        expect(engine.sessionLastSeq.has('a')).toBe(false);
    });

    it('server events preserve voice-follow without claiming a visit or fetching all history', async () => {
        mocks.request.mockResolvedValue(response([message()], true));
        const older = vi.spyOn(engine, 'loadOlderMessages');
        engine.onSessionDataUpdated('a');
        expect(mocks.gitInvalidate).not.toHaveBeenCalled();
        await engine.getMessagesSync('a').awaitQueue();
        expect(mocks.voiceFocus).toHaveBeenCalledWith('a', {});
        expect(mocks.state.currentViewingSessionId).toBeNull();
        expect(older).not.toHaveBeenCalled();
        mocks.state.currentViewingSessionId = 'a';
        engine.onSessionDataUpdated('a');
        expect(mocks.gitInvalidate).toHaveBeenCalledOnce();
        await engine.getMessagesSync('a').awaitQueue();
    });
});

describe('history recovery and live batches', () => {
    it('releases a handed-off hung preload, ignores its late result and falls back once', async () => {
        vi.useFakeTimers();
        let late!: (value: unknown) => void;
        mocks.request.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
        engine.preloadSession('a');
        await vi.advanceTimersByTimeAsync(1);
        const read = engine.getMessagesSync('a').invalidateAndAwait();
        engine.preloadSession('b');
        await vi.advanceTimersByTimeAsync(3500);
        await read;
        expect(mocks.request.mock.calls[0][1].signal.aborted).toBe(true);
        expect(mocks.request.mock.calls.filter(([path]) => path.includes('/a/'))).toHaveLength(2);
        late(response([{ ...message(), seq: 200 }]));
        await vi.runAllTimersAsync();
        expect(engine.sessionLastSeq.get('a')).toBe(100);
        expect(mocks.applyMessages.mock.calls.filter(([id]) => id === 'a')).toHaveLength(1);
    });

    it('bounds unresponsive bodies, releases all waiters and retries on a new visit', async () => {
        vi.useFakeTimers();
        mocks.request.mockResolvedValue({ ok: true, json: () => new Promise(() => {}) });
        const read = engine.getMessagesSync('a').invalidateAndAwait();
        // A Dot and its embedded workspace can claim the same page in one commit.
        engine.onSessionVisible('a');
        engine.onSessionVisible('a');
        const waiter = engine.getMessagesSync('a').awaitQueue();
        await vi.advanceTimersByTimeAsync(17000);
        await Promise.all([read, waiter]);
        expect(mocks.request).toHaveBeenCalledTimes(2);
        expect(mocks.request.mock.calls.every(([, init]) => init.signal.aborted)).toBe(true);
        expect(mocks.state.messageReadErrors.has('a')).toBe(true);
        expect(engine.sessionLastSeq.has('a')).toBe(false);
        mocks.request.mockResolvedValue(response([]));
        engine.onSessionVisible('a');
        await engine.getMessagesSync('a').awaitQueue();
        expect(mocks.state.messageReadErrors.has('a')).toBe(false);
        expect(engine.sessionLastSeq.get('a')).toBe(0);
        expect(mocks.state.sessionMessages.a.isLoaded).toBe(true);
    });

    it('does not skip or partially apply a page on transient decryption failure', async () => {
        vi.useFakeTimers();
        engine.sessionLastSeq.set('a', 98);
        mocks.request.mockResolvedValue(response([{ ...message(), seq: 99 }, message()]));
        encryption.decryptMessages.mockResolvedValueOnce([message(), null]);
        const read = engine.getMessagesSync('a').invalidateAndAwait();
        await vi.advanceTimersByTimeAsync(300);
        expect(engine.sessionLastSeq.get('a')).toBe(98);
        expect(mocks.applyMessages).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        await read;
        expect(mocks.request.mock.calls.map(([path]) => path)).toEqual(Array(2).fill('/v3/sessions/a/messages?after_seq=98&limit=100'));
        expect(engine.sessionLastSeq.get('a')).toBe(100);
        expect(mocks.applyMessages).toHaveBeenCalledOnce();
    });

    it('orders and deduplicates the live tail per session and reads only the gap', async () => {
        vi.useFakeTimers();
        for (const id of ['a', 'b']) engine.sessionLastSeq.set(id, 0);
        const msg = (id: string) => ({ ...message().content, id });
        for (let i = 100; i > 0; i--) engine.queueStreamMessage('a', i, msg('a' + i));
        engine.queueStreamMessage('a', 90, msg('a90'));
        engine.queueStreamMessage('b', 1, msg('b1'));
        await vi.runAllTimersAsync();
        expect(mocks.request).not.toHaveBeenCalled();
        const ids = (id: string) => mocks.applyMessages.mock.calls.filter(([sid]) => sid === id)
            .flatMap(([, msgs]) => msgs.map((m: any) => m.id));
        expect(ids('a')).toEqual(Array.from({ length: 100 }, (_, i) => 'a' + (i + 1)));
        expect(ids('b')).toEqual(['b1']);
        expect(engine.sessionLastSeq.get('a')).toBe(100);
        mocks.request.mockResolvedValue(response([{ ...message(), seq: 101 }, { ...message(), seq: 102 }]));
        engine.queueStreamMessage('a', 102, msg('a102'));
        await vi.runAllTimersAsync();
        expect(mocks.request).toHaveBeenCalledOnce();
        expect(mocks.request.mock.calls[0][0]).toContain('after_seq=100');
        expect(engine.sessionLastSeq.get('a')).toBe(102);
    });
});

describe('native home discovery', () => {
    beforeEach(() => {
        engine.credentials = { token: 'isolated', secret: 'fixture' };
        engine.encryption.initializeMachines = vi.fn();
        engine.encryption.getMachineEncryption = vi.fn();
        Object.assign(mocks.state, {
            isDataReady: true, sessionsReadError: false, sessions: {}, machines: {}, settingsVersion: null,
            machineDirectory: 'loading',
            applyMachines(rows: any[]) { mocks.state.machines = Object.fromEntries(rows.map(row => [row.id, row])); },
        });
    });

    it('waits for a successful empty response even if sessions finish first', async () => {
        const { confirmedEmptyAccount } = await import('./sessionRead');
        let release!: () => void;
        vi.stubGlobal('fetch', () => new Promise(resolve => { release = () => resolve({ ok: true, json: async () => [] }); }));
        const pending = engine.refreshMachines();
        expect(confirmedEmptyAccount(mocks.state)).toBe(false);
        release();
        await pending;
        expect(confirmedEmptyAccount(mocks.state)).toBe(true);
        expect(confirmedEmptyAccount({ ...mocks.state, sessions: { archived: {} } })).toBe(false);
        expect(confirmedEmptyAccount({ ...mocks.state, sessionsReadError: true })).toBe(false);
        expect(confirmedEmptyAccount({ ...mocks.state, isDataReady: false })).toBe(false);
    });

    it.each([401, 503, 200])('does not pair after HTTP %s or malformed data, recovers an offline computer without sessions', async status => {
        const { confirmedEmptyAccount } = await import('./sessionRead');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: status === 200, status, json: async () => ({}) })
            .mockResolvedValueOnce({ ok: true, json: async () => [{ id: 'computer', active: false }] }));
        await engine.refreshMachines();
        expect(mocks.state.machineDirectory).toBe(status === 401 ? 'unauthorized' : 'error');
        expect(confirmedEmptyAccount(mocks.state)).toBe(false);
        await engine.refreshMachines();
        expect(mocks.state.machineDirectory).toBe('ready');
        expect(mocks.state.machines.computer.active).toBe(false);
        expect(confirmedEmptyAccount(mocks.state)).toBe(false);
    });

    it('refetches a discarded machine GET on a recovered native socket without waiting for another foreground', async () => {
        const { apiSocket } = await import('./apiSocket');
        engine.subscribeToUpdates();
        const status = vi.mocked(apiSocket.onStatusChange).mock.calls.at(-1)![0];
        let finish!: () => void;
        vi.stubGlobal('fetch', vi.fn()
            .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(Response.json([])); }))
            .mockResolvedValueOnce(Response.json([{ id: 'linked', active: true }])));
        const first = engine.refreshMachines();
        status('disconnected');
        finish();
        await first;
        expect(mocks.state.machineDirectory).toBe('error');
        status('connected');
        await engine.machinesSync.awaitQueue();
        expect(mocks.state.machineDirectory).toBe('ready');
        expect(Object.keys(mocks.state.machines)).toEqual(['linked']);
    });

    it('bounds a hanging read and ignores late snapshots after a change of account', async () => {
        vi.useFakeTimers();
        let finish!: () => void;
        vi.stubGlobal('fetch', () => new Promise(resolve => { finish = () => resolve({ ok: true, json: async () => [] }); }));
        const stuck = engine.refreshMachines();
        await vi.advanceTimersByTimeAsync(8100);
        await stuck;
        expect(mocks.state.machineDirectory).toBe('error');
        finish();
        const old = engine.refreshMachines();
        engine.credentials = { token: 'other' };
        finish();
        await old;
        expect(mocks.state.machineDirectory).toBe('loading');
        expect(mocks.state.machines).toEqual({});
    });
});
