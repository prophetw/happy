import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    credentials: [] as Array<{ token: string; secret: string }>,
    setCredentialsOk: true,
    url: 'https://old.test', events: [] as string[],
    authenticate: vi.fn(), cleanup: vi.fn(), reload: vi.fn(), onSameRelay: vi.fn(),
    connect: vi.fn(), disconnect: vi.fn(), machineRPC: vi.fn(), prepareEndpoint: vi.fn(),
    handoffCommit: vi.fn(), handoffAbort: vi.fn(),
    queue: vi.fn(), undo: vi.fn(), start: vi.fn(),
    applySameRelaySwitch: vi.fn(),
    clearRelayPersistence: vi.fn(),
    probeRelayEndpoint: vi.fn(),
    resolveCurrentRelayIdentity: vi.fn(),
    encryption: {
        getMachineDataKey: () => new Uint8Array(32).fill(1),
        getSessionDataKey: () => new Uint8Array(32).fill(2),
    },
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'switch-1' }));
vi.mock('@/auth/tokenStorage', () => ({ TokenStorage: {
    setCredentials: async (credentials: { token: string; secret: string }) => {
        mocks.events.push('credentials');
        mocks.credentials.push(credentials);
        return mocks.setCredentialsOk;
    },
} }));
vi.mock('@/auth/authGetToken', () => ({ authGetToken: mocks.authenticate }));
vi.mock('./serverConfig', () => ({
    getServerUrl: () => mocks.url,
    getDefaultServerUrl: () => 'https://default.test',
    setServerUrl: (url: string | null) => { mocks.url = url ?? 'https://default.test'; },
}));
vi.mock('./sync', () => ({ sync: { encryption: mocks.encryption, applySameRelaySwitch: mocks.applySameRelaySwitch } }));
vi.mock('./relayMigrations', () => ({ queueRelayMigrations: mocks.queue, startRelayMigrations: mocks.start }));
vi.mock('./storage', () => ({ storage: { getState: () => ({
    machines: { online: { id: 'online', active: true }, offline: { id: 'offline', active: false } },
    sessions: { running: { id: 'running', active: true }, history: { id: 'history', active: false } },
}) } }));
vi.mock('./apiSocket', () => ({
    getHappyClientId: () => 'web/test',
    apiSocket: {
        machineRPC: mocks.machineRPC,
        connect: mocks.connect,
        disconnect: mocks.disconnect,
        prepareEndpoint: mocks.prepareEndpoint,
    },
}));
vi.mock('./persistence', () => ({
    loadRegisteredPushToken: () => 'push-token',
    clearRelayPersistence: mocks.clearRelayPersistence,
}));
vi.mock('./apiPush', () => ({ unregisterPushTokenOnce: mocks.cleanup }));
vi.mock('./relayIdentity', async () => {
    class RelayIdentityError extends Error {
        constructor(message: string) { super(message); this.name = 'RelayIdentityError'; }
    }
    return {
        RelayIdentityError,
        probeRelayEndpoint: mocks.probeRelayEndpoint,
        resolveCurrentRelayIdentity: mocks.resolveCurrentRelayIdentity,
        isSameVerifiedRelay: (a: any, b: any) => Boolean(a && b && a.relayId === b.relayId && a.publicKey === b.publicKey && a.accountId === b.accountId),
    };
});
vi.mock('socket.io-client', () => ({ io: () => {
    const handlers = new Map<string, () => void>();
    return { once: (event: string, handler: () => void) => handlers.set(event, handler), connect: () => handlers.get('connect')?.(), disconnect: () => {} };
} }));
import { switchServer } from './switchServer';

const oldCredentials = { token: 'old-token', secret: '__________________________________________8' };
const identityA = { relayId: 'relay-aaa-1111', publicKey: 'pubkey-aaa', accountId: 'acct-1' };
const identityB = { relayId: 'relay-bbb-2222', publicKey: 'pubkey-bbb', accountId: 'acct-1' };

describe('App server switching', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.url = 'https://old.test';
        mocks.setCredentialsOk = true;
        mocks.credentials.length = mocks.events.length = 0;
        mocks.authenticate.mockResolvedValue('new-token');
        mocks.cleanup.mockResolvedValue(undefined);
        mocks.reload.mockImplementation(async () => { mocks.events.push('reload'); });
        mocks.onSameRelay.mockImplementation(() => { mocks.events.push('same-relay-auth'); });
        mocks.applySameRelaySwitch.mockImplementation(() => { mocks.events.push('sync-same-relay'); });
        mocks.handoffCommit.mockImplementation(() => { mocks.events.push('socket-commit'); });
        mocks.handoffAbort.mockImplementation(() => { mocks.events.push('socket-abort'); });
        mocks.prepareEndpoint.mockResolvedValue({ commit: mocks.handoffCommit, abort: mocks.handoffAbort });
        mocks.queue.mockImplementation(async () => { mocks.events.push('queue'); return mocks.undo; });
        mocks.machineRPC.mockRejectedValue(new Error('The computer did not respond'));
        // Default: distinct relays (cross-relay path)
        mocks.probeRelayEndpoint.mockResolvedValue({ liveSwitch: 1, identity: identityB });
        mocks.resolveCurrentRelayIdentity.mockResolvedValue(identityA);
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ sessions: [] }) })));
    });

    it('switches smoothly without migrations, reload, push cleanup, or cache clear when both URLs verify as the same Relay', async () => {
        mocks.probeRelayEndpoint.mockResolvedValue({ liveSwitch: 1, identity: identityA });
        mocks.resolveCurrentRelayIdentity.mockResolvedValue(identityA);

        const result = await switchServer('https://alias.test/home-relay/', oldCredentials, {
            reload: mocks.reload,
            onSameRelaySwitch: mocks.onSameRelay,
        });

        expect(result).toEqual({ mode: 'same-relay' });
        expect(mocks.url).toBe('https://alias.test/home-relay');
        expect(mocks.prepareEndpoint).toHaveBeenCalledWith({ endpoint: 'https://alias.test/home-relay', token: 'new-token' });
        expect(mocks.events).toEqual(['credentials', 'sync-same-relay', 'same-relay-auth', 'socket-commit']);
        expect(mocks.queue).not.toHaveBeenCalled();
        expect(mocks.cleanup).not.toHaveBeenCalled();
        expect(mocks.clearRelayPersistence).not.toHaveBeenCalled();
        expect(mocks.reload).not.toHaveBeenCalled();
        expect(mocks.disconnect).not.toHaveBeenCalled();
    });

    it('aborts same-Relay switch without changing persisted URL or socket when target HTTP read fails', async () => {
        mocks.probeRelayEndpoint.mockResolvedValue({ liveSwitch: 1, identity: identityA });
        mocks.resolveCurrentRelayIdentity.mockResolvedValue(identityA);
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503 })));

        await expect(switchServer('https://alias.test/home-relay', oldCredentials, {
            reload: mocks.reload,
            onSameRelaySwitch: mocks.onSameRelay,
        })).rejects.toThrow('HTTP 503');

        expect(mocks.url).toBe('https://old.test');
        expect(mocks.credentials).toEqual([]);
        expect(mocks.prepareEndpoint).not.toHaveBeenCalled();
        expect(mocks.queue).not.toHaveBeenCalled();
    });

    it('rolls back credentials and aborts prepared socket if same-Relay persistence fails', async () => {
        mocks.probeRelayEndpoint.mockResolvedValue({ liveSwitch: 1, identity: identityA });
        mocks.resolveCurrentRelayIdentity.mockResolvedValue(identityA);
        mocks.setCredentialsOk = false;

        await expect(switchServer('https://alias.test/home-relay', oldCredentials, {
            reload: mocks.reload,
            onSameRelaySwitch: mocks.onSameRelay,
        })).rejects.toThrow('Could not save the new server login.');

        expect(mocks.handoffAbort).toHaveBeenCalledOnce();
        expect(mocks.handoffCommit).not.toHaveBeenCalled();
        expect(mocks.url).toBe('https://old.test');
        expect(mocks.applySameRelaySwitch).not.toHaveBeenCalled();
    });

    it('hard-fails and never migrates or switches when target identity proof verification fails', async () => {
        mocks.probeRelayEndpoint.mockRejectedValue(new Error('Target server identity signature verification failed.'));

        await expect(switchServer('https://spoof.test/home-relay', oldCredentials, mocks.reload))
            .rejects.toThrow('Target server identity signature verification failed.');

        expect(mocks.url).toBe('https://old.test');
        expect(mocks.credentials).toEqual([]);
        expect(mocks.queue).not.toHaveBeenCalled();
        expect(mocks.reload).not.toHaveBeenCalled();
    });

    it('falls back to cross-relay flow for legacy servers without instance identity instead of misclassifying as same Relay', async () => {
        mocks.probeRelayEndpoint.mockResolvedValue({ liveSwitch: 1, identity: null });
        mocks.resolveCurrentRelayIdentity.mockResolvedValue(identityA);

        const result = await switchServer('https://legacy.test/home-relay', oldCredentials, mocks.reload);
        expect(result).toEqual({ mode: 'cross-relay' });
        expect(mocks.queue).toHaveBeenCalledOnce();
        expect(mocks.reload).toHaveBeenCalledOnce();
    });

    it('rejects concurrent overlapping switches cleanly', async () => {
        let releaseAuth!: (token: string) => void;
        mocks.authenticate.mockReturnValueOnce(new Promise<string>(resolve => { releaseAuth = resolve; }));

        const first = switchServer('https://new-1.test', oldCredentials, mocks.reload);
        await expect(switchServer('https://new-2.test', oldCredentials, mocks.reload))
            .rejects.toThrow('A server switch is already in progress.');

        releaseAuth('new-token');
        await expect(first).resolves.toEqual({ mode: 'cross-relay' });
    });

    it('switches the app when a computer cannot respond, without requiring old sessions to be ended', async () => {
        await expect(switchServer('https://new.test', oldCredentials, mocks.reload)).resolves.toEqual({ mode: 'cross-relay' });
        expect(mocks.url).toBe('https://new.test');
        expect(mocks.reload).toHaveBeenCalledWith({ token: 'new-token', secret: oldCredentials.secret });
        expect(mocks.machineRPC).not.toHaveBeenCalled();
        expect(mocks.queue).toHaveBeenCalledOnce();
    });

    it('persists active-device migration work before saving the new login, preserving account and per-device keys', async () => {
        await switchServer('https://new.test/relay/', oldCredentials, mocks.reload);
        expect(mocks.authenticate).toHaveBeenCalledWith(new Uint8Array(32).fill(255), 'https://new.test/relay');
        expect(mocks.queue).toHaveBeenCalledWith({
            id: 'switch-1',
            source: { serverUrl: 'https://old.test', token: 'old-token' },
            target: { serverUrl: 'https://new.test/relay', token: 'new-token' },
            encryption: mocks.encryption,
            participants: [
                { kind: 'machine', entityId: 'online', name: 'online', dataKey: Buffer.alloc(32, 1).toString('base64') },
                { kind: 'session', entityId: 'running', name: 'running', dataKey: Buffer.alloc(32, 2).toString('base64') },
            ],
        });
        expect(mocks.events).toEqual(['queue', 'credentials', 'reload']);
        expect(mocks.url).toBe('https://new.test/relay');
    });

    it('does not wait for an unavailable old relay to clear its push registration', async () => {
        mocks.cleanup.mockReturnValue(new Promise(() => {}));
        await switchServer('https://new.test', oldCredentials, mocks.reload);
        expect(mocks.reload).toHaveBeenCalledOnce();
        expect(mocks.url).toBe('https://new.test');
    });

    it('restores the original login, address and pending work if reload fails', async () => {
        mocks.reload.mockRejectedValue(new Error('reload failed'));
        await expect(switchServer('https://new.test', oldCredentials, mocks.reload)).rejects.toThrow('reload failed');
        expect(mocks.url).toBe('https://old.test');
        expect(mocks.credentials.at(-1)).toEqual(oldCredentials);
        expect(mocks.undo).toHaveBeenCalledOnce();
        expect(mocks.start).toHaveBeenCalledWith(mocks.encryption, 'https://old.test');
        expect(mocks.connect).toHaveBeenCalledOnce();
    });

    it('keeps the old login if migration work cannot be saved', async () => {
        mocks.queue.mockRejectedValue(new Error('Storage unavailable'));
        await expect(switchServer('https://new.test', oldCredentials, mocks.reload)).rejects.toThrow('Storage unavailable');
        expect(mocks.credentials).toEqual([]);
        expect(mocks.reload).not.toHaveBeenCalled();
        expect(mocks.url).toBe('https://old.test');
    });

    it('does not queue devices or save a new login if target authentication fails', async () => {
        mocks.authenticate.mockRejectedValue(new Error('HTTP 403'));
        await expect(switchServer('https://new.test', oldCredentials, mocks.reload)).rejects.toThrow('HTTP 403');
        expect(mocks.queue).not.toHaveBeenCalled();
        expect(mocks.credentials).toEqual([]);
        expect(mocks.url).toBe('https://old.test');
    });

    it('restores the default server through the same automatic migration flow when relays differ', async () => {
        await switchServer(null, oldCredentials, mocks.reload);
        expect(mocks.queue.mock.calls[0][0].target.serverUrl).toBe('https://default.test');
        expect(mocks.url).toBe('https://default.test');
    });
});
