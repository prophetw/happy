import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sodium from 'libsodium-wrappers';
import { randomBytes, randomUUID, webcrypto } from 'node:crypto';

const mocks = vi.hoisted(() => ({
    state: {} as any,
    request: vi.fn(),
    alert: vi.fn(),
    clearDraft: vi.fn(),
    waitForMigration: vi.fn(),
}));

// Real Sync, key wrapping, key derivation, session decryption and outbox.
// Only platform services and the authenticated HTTP/store boundaries are replaced.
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
vi.mock('@/sync/apiSocket', () => ({ apiSocket: { request: mocks.request }, getCurrentAppState: () => 'active', getHappyClientId: () => 'test' }));
vi.mock('@/sync/webTabTitle', () => ({ notifyUnreadMessage: vi.fn() }));
vi.mock('@/sync/storage', () => ({ storage: { getState: () => mocks.state } }));
vi.mock('@/sync/ops', () => ({ sessionSetAgentModes: vi.fn(), sessionUpdateLastMeaningfulMessageAt: vi.fn(async () => {}) }));
vi.mock('@/sync/rigComposer', () => ({ rigComposerClear: mocks.clearDraft }));
vi.mock('@/sync/persistence', () => ({ loadPendingSettings: () => ({}), savePendingSettings: vi.fn() }));
vi.mock('@/sync/revenueCat', () => ({ RevenueCat: {}, LogLevel: {}, PaywallResult: {} }));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => 'https://example.invalid' }));
vi.mock('@/sync/relayMigrations', () => ({ waitForRelaySessionMigration: mocks.waitForMigration }));
vi.mock('@/sync/pushRegistration', () => ({ syncCurrentPushToken: vi.fn() }));
vi.mock('@/sync/apiArtifacts', () => ({ fetchArtifact: vi.fn(), fetchArtifacts: vi.fn(), createArtifact: vi.fn(), updateArtifact: vi.fn() }));
vi.mock('@/sync/apiFriends', () => ({ getFriendsList: vi.fn(), getUserProfile: vi.fn() }));
vi.mock('@/sync/apiFeed', () => ({ fetchFeed: vi.fn() }));
vi.mock('@/sync/apiAttachments', () => ({ requestAttachmentUpload: vi.fn(), uploadEncryptedBlob: vi.fn() }));
vi.mock('@/sync/apiProjects', () => ({ fetchProjects: vi.fn() }));
vi.mock('@/sync/projects', () => ({ decryptProjectRecord: vi.fn(), loadProjectAvatar: vi.fn() }));
vi.mock('@/config', () => ({ config: {} }));
vi.mock('@/log', () => ({ log: { log: vi.fn() } }));
vi.mock('@/track', () => ({ tracking: null, trackMessageSent: vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { alert: mocks.alert } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));
vi.mock('@/utils/readFileBytes', () => ({}));
vi.mock('@/sync/gitStatusSync', () => ({ gitStatusSync: {} }));
vi.mock('@/realtime/hooks/voiceHooks', () => ({ voiceHooks: { onSessionOnline: vi.fn(), onSessionOffline: vi.fn() } }));

import { sync } from './sync';
import { Encryption } from './encryption/encryption';
import { encodeBase64 } from '@/encryption/base64';
import { settingsDefaults } from './settings';
import { rigMetadataFixture } from './__testdata__/rigMetadata';

let engine: any;
let writer: Encryption;
let fetchMock: ReturnType<typeof vi.fn>;
const accountSecret = new Uint8Array(32).fill(7);

async function sessionRecord(id: string, legacy = false, metadata: Record<string, unknown> = { path: '/test', host: 'test', flavor: 'claude' }) {
    const key = legacy ? null : new Uint8Array(32).fill(9);
    await writer.initializeSessions(new Map([[id, key]]));
    return {
        id, seq: 0, createdAt: 2, updatedAt: 2, active: true, activeAt: 2,
        metadata: await writer.getSessionEncryption(id)!.encryptMetadata(metadata as any),
        metadataVersion: 1, agentState: null, agentStateVersion: 0,
        dataEncryptionKey: key ? encodeBase64(await writer.encryptEncryptionKey(key)) : null,
        lastMessage: null,
    };
}

beforeEach(async () => {
    await sodium.ready;
    vi.clearAllMocks();
    mocks.waitForMigration.mockReset().mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.state = {
        sessions: {}, sessionMessages: {}, settings: settingsDefaults, applyReady: vi.fn(),
        getActiveSessions: () => [],
        applySessions: (sessions: any[]) => { for (const session of sessions) mocks.state.sessions[session.id] = session; },
        markSessionMessageSent: vi.fn(),
    };
    engine = new (sync.constructor as any)();
    engine.credentials = { token: 'test-only', secret: 'test-only' };
    engine.encryption = await Encryption.create(accountSecret);
    writer = await Encryption.create(accountSecret);
    // UI reduction is unrelated to placement; retain the real encrypted outbox.
    vi.spyOn(engine, 'enqueueMessages').mockImplementation(() => {});
    vi.spyOn(engine, 'getMessagesSync').mockReturnValue({ invalidate: vi.fn() });
    vi.spyOn(engine.projectsSync, 'invalidate').mockImplementation(() => {});
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mocks.request.mockResolvedValue({ ok: true, json: async () => ({ messages: [] }) });
});

afterEach(() => {
    engine.sessionsSync.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('first message session hydration', () => {
    it.each(['处理好了，先检查结果再继续。', '没有处理，取消这一步。\n先看其他问题。'])('preserves authored text when awaiting message delivery: %s', async text => {
        const target = await sessionRecord('reply-session');
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        await expect(engine.sendMessage('reply-session', text, {
            awaitDelivery: true,
        })).resolves.toBe(true);
        const batch = JSON.parse(mocks.request.mock.calls[0][1].body).messages;
        expect(batch).toHaveLength(1);
        const content = await writer.getSessionEncryption('reply-session')!.decryptRaw(batch[0].content);
        expect(content).toMatchObject({
            role: 'user', content: { type: 'text', text },
            meta: { sentFrom: 'web' },
        });
    });

    it('keeps a new message in the outbox until its relay migration finishes', async () => {
        const target = await sessionRecord('new-session');
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        let release!: () => void;
        mocks.waitForMigration.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
        await expect(engine.sendMessage('new-session', 'during relay switch')).resolves.toBe(true);
        await vi.waitFor(() => expect(mocks.waitForMigration).toHaveBeenCalled());
        expect(mocks.request).not.toHaveBeenCalled();
        expect(engine.pendingOutbox.get('new-session')).toHaveLength(1);
        release();
        await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
        const batch = JSON.parse(mocks.request.mock.calls[0][1].body).messages;
        expect(await writer.getSessionEncryption('new-session')!.decryptRaw(batch[0].content))
            .toMatchObject({ role: 'user', content: { type: 'text', text: 'during relay switch' } });
    });
    it('sends only the Codex speed selected for each message, independently of the previous receipt', async () => {
        const target = await sessionRecord('codex-session', false, {
            path: '/test', host: 'test', flavor: 'codex',
            codexSpeed: { turnId: 'previous', requested: 'fast', sent: 'priority' },
        });
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        for (const speed of ['fast', undefined, 'standard']) {
            const onAccepted = vi.fn();
            await expect(engine.sendMessage('codex-session', 'Next turn', { speed, onAccepted, awaitDelivery: true })).resolves.toBe(true);
            expect(onAccepted).toHaveBeenCalledOnce();
            const [message] = JSON.parse(mocks.request.mock.lastCall![1].body).messages;
            const record = await writer.getSessionEncryption('codex-session')!.decryptRaw(message.content);
            expect(record?.meta?.speed).toBe(speed);
        }
    });

    it('preserves the immediate delivery mode through the encrypted message outbox', async () => {
        const target = await sessionRecord('codex-session', false, { path: '/test', host: 'test', flavor: 'codex' });
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        await expect(engine.sendMessage('codex-session', 'Focus on tests', { deliveryMode: 'steer', awaitDelivery: true })).resolves.toBe(true);
        const batch = JSON.parse(mocks.request.mock.calls[0][1].body).messages;
        expect(await writer.getSessionEncryption('codex-session')!.decryptRaw(batch[0].content)).toMatchObject({
            role: 'user', content: { type: 'text', text: 'Focus on tests' }, meta: { deliveryMode: 'steer' },
        });
    });
    it.each([false, true])('sends a new top-of-list session despite an unrelated corrupt record (legacy=%s)', async (legacy) => {
        const target = await sessionRecord('new-session', legacy);
        const unrelated = { ...await sessionRecord('old-session'), metadata: 'not valid base64!' };
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target, unrelated] }) });

        // Model the initial account sync. Before the fix it rejects after
        // initializing keys and leaves even the healthy new row unpublished.
        await engine.fetchSessions().catch(() => {});
        vi.useFakeTimers();
        const sending = engine.sendMessage('new-session', 'first prompt', { awaitDelivery: true });
        await vi.advanceTimersByTimeAsync(13_000);
        await sending;
        expect(mocks.request).toHaveBeenCalledOnce();
        const [path, request] = mocks.request.mock.calls[0];
        expect(path).toBe('/v3/sessions/new-session/messages');
        const batch = JSON.parse(request.body).messages;
        expect(batch).toHaveLength(1);
        expect(await writer.getSessionEncryption('new-session')!.decryptRaw(batch[0].content))
            .toMatchObject({ role: 'user', content: { type: 'text', text: 'first prompt' } });
        expect(mocks.alert).not.toHaveBeenCalled();
    });

    it('hydrates a cold new session with its own key before its first send', async () => {
        const target = await sessionRecord('new-session');
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        await expect(engine.sendMessage('new-session', 'cold start', { awaitDelivery: true })).resolves.toBe(true);
        expect(mocks.state.sessions['new-session'].metadata.path).toBe('/test');
        expect(engine.encryption.getSessionBlobKey('new-session')).not.toBeNull();
        expect(mocks.request).toHaveBeenCalledOnce();
    });

    it.each(['key', 'metadata'])('sends the first message while an unrelated session is still decrypting its %s', async (phase) => {
        const target = await sessionRecord('new-session');
        const unrelated = await sessionRecord('old-session');
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [unrelated, target] }) });
        // Keep the real crypto path, but hold an unrelated record beyond the
        // readiness budget to model a slow account-wide sync on a phone.
        let release!: () => void;
        const blocked = new Promise<void>(resolve => { release = resolve; });
        let entered!: () => void;
        const decrypting = new Promise<void>(resolve => { entered = resolve; });
        if (phase === 'key') {
            const decryptKey = engine.encryption.decryptEncryptionKey.bind(engine.encryption);
            vi.spyOn(engine.encryption, 'decryptEncryptionKey').mockImplementation(async (key: any) => {
                if (key === unrelated.dataEncryptionKey) {
                    entered();
                    await blocked;
                }
                return decryptKey(key);
            });
        } else {
            await engine.encryption.initializeSessions(new Map([['old-session', new Uint8Array(32).fill(9)]]));
            const encryption = engine.encryption.getSessionEncryption('old-session');
            const decryptMetadata = encryption.decryptMetadata.bind(encryption);
            vi.spyOn(encryption, 'decryptMetadata').mockImplementation(async (...args: any[]) => {
                entered();
                await blocked;
                return decryptMetadata(...args);
            });
        }

        vi.useFakeTimers();
        engine.sessionsSync.invalidate();
        await decrypting;
        let accepted: boolean | undefined;
        const sending = engine.sendMessage('new-session', 'first prompt', { awaitDelivery: true })
            .then((result: boolean) => { accepted = result; });
        try {
            // Advance in small steps so the real WebCrypto callbacks can run
            // before their fake-time request deadline.
            await vi.waitFor(() => expect(accepted).toBe(true), { timeout: 13_000, interval: 100 });
            expect(mocks.alert).not.toHaveBeenCalled();
            expect(mocks.request).toHaveBeenCalledOnce();
            const [path, request] = mocks.request.mock.calls[0];
            expect(path).toBe('/v3/sessions/new-session/messages');
            const batch = JSON.parse(request.body).messages;
            expect(await writer.getSessionEncryption('new-session')!.decryptRaw(batch[0].content))
                .toMatchObject({ role: 'user', content: { type: 'text', text: 'first prompt' } });
        } finally {
            release();
            await engine.sessionsSync.awaitQueue();
            await sending;
        }
    });

    it.each(['missing', 'foreign-key', 'bad-metadata', 'bad-state', 'network'])('preserves a real failure without sending under another key: %s', async (failure) => {
        const target = await sessionRecord('new-session');
        if (failure === 'foreign-key') {
            const foreignAccount = await Encryption.create(new Uint8Array(32).fill(42));
            target.dataEncryptionKey = encodeBase64(await foreignAccount.encryptEncryptionKey(new Uint8Array(32).fill(9)));
        }
        if (failure === 'bad-metadata') target.metadata = 'invalid base64!';
        if (failure === 'bad-state') (target as any).agentState = 'invalid base64!';
        const unrelated = await sessionRecord('other-session');
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: failure === 'missing' ? [unrelated] : [target, unrelated] }) });
        await engine.fetchSessions();
        if (failure === 'network') {
            delete mocks.state.sessions['new-session'];
            fetchMock.mockRejectedValue(new Error('offline'));
        }
        vi.useFakeTimers();
        const sending = engine.sendMessage('new-session', 'do not lose me');
        await vi.advanceTimersByTimeAsync(13_000);
        await expect(sending).resolves.toBe(false);
        expect(mocks.request).not.toHaveBeenCalled();
        expect(engine.pendingOutbox.size).toBe(0);
        expect(mocks.alert).toHaveBeenCalledWith('common.error', expect.stringContaining('has not finished syncing'));
        expect(mocks.state.sessions['other-session']).toBeDefined();
    });

    it('retries a transient refresh failure before accepting the first message', async () => {
        const target = await sessionRecord('new-session');
        fetchMock.mockRejectedValueOnce(new Error('temporary disconnect'))
            .mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });

        await expect(engine.sendMessage('new-session', 'retry me', { awaitDelivery: true })).resolves.toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(mocks.request).toHaveBeenCalledOnce();
        expect(mocks.alert).not.toHaveBeenCalled();
    });

    it('aborts timed-out refreshes and ignores their late snapshots without consuming a one-turn speed pick', async () => {
        const target = await sessionRecord('new-session', false, { path: '/test', host: 'test', flavor: 'codex' });
        const onAccepted = vi.fn();
        const requests: { signal: AbortSignal; finish: (response: unknown) => void }[] = [];
        fetchMock.mockImplementation((url, options) => new Promise((resolve, reject) => {
            requests.push({ signal: options.signal, finish: resolve });
            // After three list refreshes the final by-ID lookup awaits fetch's abort rejection.
            if (url.endsWith('/v1/sessions/new-session')) {
                options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            }
        }));
        vi.useFakeTimers();
        const sending = engine.sendMessage('new-session', 'keep this draft', { speed: 'fast', onAccepted });
        await vi.advanceTimersByTimeAsync(13_000);
        expect(requests).toHaveLength(4);
        expect(requests[3].signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(8000);
        await expect(sending).resolves.toBe(false);
        expect(onAccepted).not.toHaveBeenCalled();
        expect(requests.every(request => request.signal.aborted)).toBe(true);
        expect(mocks.alert).toHaveBeenCalledOnce();
        expect(mocks.request).not.toHaveBeenCalled();

        for (const request of requests) {
            request.finish({ ok: true, json: async () => ({ sessions: [target] }) });
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.state.sessions['new-session']).toBeUndefined();
        expect(engine.encryption.getSessionEncryption('new-session')).toBeNull();
        expect(engine.pendingOutbox.size).toBe(0);
    });

    it('does not hydrate an old account snapshot after the account changes', async () => {
        const target = await sessionRecord('new-session');
        const nextAccount = await Encryption.create(new Uint8Array(32).fill(42));
        let finish!: (response: unknown) => void;
        fetchMock.mockReturnValue(new Promise(resolve => { finish = resolve; }));
        const fetching = engine.fetchSessions('new-session');
        engine.encryption = nextAccount;
        finish({ ok: true, json: async () => ({ sessions: [target] }) });
        await fetching;
        expect(mocks.state.sessions['new-session']).toBeUndefined();
        expect(nextAccount.getSessionEncryption('new-session')).toBeNull();
    });

    it.each(['cancel', 'delete', 'account-change', 'target-change'])('does not accept a message if %s happens during encryption', async (change) => {
        const target = await sessionRecord('new-session');
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        await engine.fetchSessions();
        let finish!: (encrypted: string) => void;
        const encrypt = vi.spyOn(engine.encryption.getSessionEncryption('new-session'), 'encryptRawRecord')
            .mockReturnValue(new Promise(resolve => { finish = resolve; }));
        const controller = new AbortController();
        const accepted = vi.fn();
        let currentTarget = true;
        const sending = engine.sendMessage('new-session', 'original target', { signal: controller.signal, isCurrent: () => currentTarget, onAccepted: accepted });
        await vi.waitFor(() => expect(encrypt).toHaveBeenCalledOnce());
        if (change === 'cancel') controller.abort();
        if (change === 'target-change') currentTarget = false;
        if (change === 'delete') delete mocks.state.sessions['new-session'];
        if (change === 'account-change') engine.encryption = await Encryption.create(new Uint8Array(32).fill(42));
        finish('encrypted-test-record');
        await expect(sending).resolves.toBe(false);
        expect(mocks.request).not.toHaveBeenCalled();
        expect(engine.pendingOutbox.size).toBe(0);
        expect(accepted).not.toHaveBeenCalled();
    });

    it('does not queue file events or text after Stop during attachment upload', async () => {
        const target = await sessionRecord('new-session');
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        await engine.fetchSessions();
        let finish!: (result: unknown) => void;
        const upload = vi.spyOn(engine, 'uploadAttachmentsForSession').mockReturnValue(new Promise(resolve => { finish = resolve; }));
        const controller = new AbortController();
        const sending = engine.sendMessage('new-session', 'with image', {
            signal: controller.signal,
            attachments: [{ id: 'image', uri: 'file:///test.jpg', name: 'test.jpg', size: 1, width: 1, height: 1 }],
        });
        await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
        controller.abort();
        finish({ uploaded: [{ ref: 'test-image', name: 'test.jpg', size: 1, width: 1, height: 1 }], failed: 0 });
        await expect(sending).resolves.toBe(false);
        expect(engine.pendingOutbox.size).toBe(0);
        expect(engine.enqueueMessages).not.toHaveBeenCalled();
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it('keeps the requested destination when the visible session changes, and commits before cancellation', async () => {
        const target = await sessionRecord('new-session');
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        await engine.fetchSessions();
        const controller = new AbortController();
        mocks.state.currentViewingSessionId = 'different-session';
        const onAccepted = vi.fn(() => {
            expect(engine.pendingOutbox.get('new-session')).toHaveLength(1);
            controller.abort(); // Acceptance is already irreversible.
        });
        await expect(engine.sendMessage('new-session', 'only here', {
            signal: controller.signal, onAccepted, awaitDelivery: true,
        })).resolves.toBe(true);
        expect(onAccepted).toHaveBeenCalledOnce();
        expect(mocks.request.mock.calls[0][0]).toBe('/v3/sessions/new-session/messages');
    });
});

describe('Claude session model routing', () => {
    const sessionId = 'deepseek-session';

    beforeEach(async () => {
        mocks.state.settings = {
            ...settingsDefaults,
            agentDefaultOverrides: { claude: { modelMode: 'claude-fable-5-1' } },
        };
        const target = await sessionRecord(sessionId, false, {
            path: '/test', host: 'test', flavor: 'claude',
            currentModelCode: 'ccs-claude-deepseek--deepseek-flash[1M]',
        });
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        await engine.fetchSessions();
        mocks.state.sessions[sessionId].modelMode = null;
    });

    async function sentContent(index = 0) {
        const batch = JSON.parse(mocks.request.mock.calls[index][1].body).messages;
        expect(batch).toHaveLength(1);
        return writer.getSessionEncryption(sessionId)!.decryptRaw(batch[0].content);
    }

    it.each([undefined, 'steer'] as const)('omits the model override when sending without a picker change (deliveryMode=%s)', async deliveryMode => {
        mocks.state.sessions[sessionId].thinking = deliveryMode === 'steer';
        await expect(engine.sendMessage(sessionId, 'Keep using DeepSeek', {
            deliveryMode, awaitDelivery: true,
        })).resolves.toBe(true);

        const content = await sentContent();
        expect(content).toMatchObject({
            role: 'user', content: { type: 'text', text: 'Keep using DeepSeek' },
            meta: { sentFrom: 'web', ...(deliveryMode ? { deliveryMode } : {}) },
        });
        expect(content.meta).not.toHaveProperty('model');
        expect(mocks.alert).not.toHaveBeenCalled();
    });

    it.each(['ccs-claude-kimi--kimi-k2.5', 'default'])('sends an explicit session model selection: %s', async modelMode => {
        mocks.state.sessions[sessionId].modelMode = modelMode;
        await expect(engine.sendMessage(sessionId, 'Use my selection', { awaitDelivery: true })).resolves.toBe(true);

        expect((await sentContent()).meta).toHaveProperty('model', modelMode === 'default' ? null : modelMode);
    });

    it.each(['claude-fable-5-1', 'default'])('seeds the first new-session message with the saved default: %s', async modelMode => {
        mocks.state.settings.agentDefaultOverrides.claude.modelMode = modelMode;
        await expect(engine.sendMessage(sessionId, 'Initial prompt', {
            source: 'new_session', awaitDelivery: true,
        })).resolves.toBe(true);

        expect((await sentContent()).meta).toHaveProperty('model', modelMode === 'default' ? null : modelMode);
    });

    it('keeps the actual launch selection for a new-session message over the saved default', async () => {
        mocks.state.sessions[sessionId].modelMode = 'ccs-claude-deepseek--deepseek-flash[1M]';
        await expect(engine.sendMessage(sessionId, 'Initial prompt', {
            source: 'new_session', awaitDelivery: true,
        })).resolves.toBe(true);

        expect((await sentContent()).meta.model).toBe('ccs-claude-deepseek--deepseek-flash[1M]');
    });

    it('does not inject a model after saved defaults change and the existing session refreshes', async () => {
        const defaults = ['claude-fable-5-1', 'ccs-claude-ali--qwen3.5-plus', 'default'];
        for (const [index, modelMode] of defaults.entries()) {
            mocks.state.settings.agentDefaultOverrides.claude.modelMode = modelMode;
            await engine.fetchSessions();
            await expect(engine.sendMessage(sessionId, 'Keep using DeepSeek', { awaitDelivery: true })).resolves.toBe(true);

            expect((await sentContent(index)).meta).not.toHaveProperty('model');
        }
        expect(mocks.request).toHaveBeenCalledTimes(defaults.length);
    });
});

describe('Happy Agent composer on send', () => {
    const mode = { providerId: 'claude', modelId: 'shared-model', effort: 'low', serviceTier: 'fast', permissionMode: 'read_only' };

    it('captures the full composer mode into message meta and spends the synced draft once accepted', async () => {
        const target = await sessionRecord('rig-session', false, {
            ...rigMetadataFixture, draft: { ...mode, text: 'ship it' }, draftUpdatedAt: 5, lastMode: null,
        });
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        await engine.fetchSessions();
        // The mirror the composer edits; a send of the same text spends it.
        Object.assign(mocks.state.sessions['rig-session'], { draft: 'ship it', serviceTier: 'fast', permissionMode: 'read_only', modelMode: 'claude:shared-model', effortLevel: 'low' });

        await expect(engine.sendMessage('rig-session', 'ship it', { awaitDelivery: true })).resolves.toBe(true);
        expect(mocks.clearDraft).toHaveBeenCalledExactlyOnceWith('rig-session');
        const batch = JSON.parse(mocks.request.mock.calls[0][1].body).messages;
        const record = await writer.getSessionEncryption('rig-session')!.decryptRaw(batch[0].content) as any;
        expect(record.meta).toMatchObject({ model: 'shared-model', modelProviderId: 'claude', effort: 'low', permissionMode: 'read_only', serviceTier: 'fast' });
    });

    it('does not spend a draft the user has kept editing, nor one a voice message never used', async () => {
        const target = await sessionRecord('rig-session', false, { ...rigMetadataFixture, draft: { ...mode, text: 'first' }, draftUpdatedAt: 5, lastMode: null });
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        await engine.fetchSessions();

        mocks.state.sessions['rig-session'].draft = 'first, then more';
        await expect(engine.sendMessage('rig-session', 'first', { awaitDelivery: true })).resolves.toBe(true);
        mocks.state.sessions['rig-session'].draft = null;
        await expect(engine.sendMessage('rig-session', 'spoken', { source: 'voice', awaitDelivery: true })).resolves.toBe(true);
        expect(mocks.clearDraft).not.toHaveBeenCalled();
    });

    it('keeps a picker edit made while the same text is being encrypted', async () => {
        const target = await sessionRecord('rig-session', false, { ...rigMetadataFixture, draft: { ...mode, text: 'send' }, draftUpdatedAt: 5, lastMode: null });
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessions: [target] }) });
        await engine.fetchSessions();
        Object.assign(mocks.state.sessions['rig-session'], { draft: 'send', draftUpdatedAt: 5 });
        const encryption = engine.encryption.getSessionEncryption('rig-session');
        const encrypt = encryption.encryptRawRecord.bind(encryption);
        let release!: () => void;
        let entered!: () => void;
        const waiting = new Promise<void>((resolve) => { release = resolve; });
        const encrypting = new Promise<void>((resolve) => { entered = resolve; });
        vi.spyOn(encryption, 'encryptRawRecord').mockImplementation(async (value: unknown) => {
            entered();
            await waiting;
            return encrypt(value);
        });
        const sending = engine.sendMessage('rig-session', 'send', { awaitDelivery: true });
        await encrypting;
        mocks.state.sessions['rig-session'] = {
            ...mocks.state.sessions['rig-session'], permissionMode: 'auto', draftUpdatedAt: 6,
        };
        release();
        await expect(sending).resolves.toBe(true);
        expect(mocks.clearDraft).not.toHaveBeenCalled();
    });

    it('accepts authoritative server active=false on fetchSessions even if local pre-fetch activeAt is slightly newer, while keeping live heartbeats received during the fetch', async () => {
        const live = await sessionRecord('presence-session');
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ sessions: [{ ...live, active: true, activeAt: 100 }] }) });
        await engine.fetchSessions();
        // Simulate an unflushed ephemeral heartbeat cached locally BEFORE the next refresh
        mocks.state.sessions['presence-session'] = {
            ...mocks.state.sessions['presence-session'],
            active: true,
            activeAt: 120,
            thinking: true,
        };

        // Server expired the session to active=false at DB timestamp 100 (< cached 120)
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ sessions: [{ ...live, active: false, activeAt: 100 }] }) });
        await engine.fetchSessions();
        expect(mocks.state.sessions['presence-session']).toMatchObject({
            active: false,
            activeAt: 100,
            thinking: false,
        });

        // Now verify a live heartbeat arriving DURING an in-flight fetch still wins
        let finish!: (response: unknown) => void;
        fetchMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        const refreshing = engine.fetchSessions();
        mocks.state.sessions['presence-session'] = {
            ...mocks.state.sessions['presence-session'],
            active: true,
            activeAt: 250,
            thinking: true,
        };
        finish({ ok: true, json: async () => ({ sessions: [{ ...live, active: false, activeAt: 100 }] }) });
        await refreshing;
        expect(mocks.state.sessions['presence-session']).toMatchObject({
            active: true,
            activeAt: 250,
            thinking: true,
        });
    });
});
