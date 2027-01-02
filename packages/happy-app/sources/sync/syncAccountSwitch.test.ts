import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBase64 } from '@/encryption/base64';

const mocks = vi.hoisted(() => {
    (globalThis as any).expo = { EventEmitter: class {} };
    (globalThis as any).__DEV__ = false;
    return {
    state: {} as Record<string, any>,
    dismissTo: vi.fn(),
    push: vi.fn(),
    authGetToken: vi.fn(),
    login: vi.fn(),
    isDotSetupWeb: true,
    apiSocketInit: vi.fn(),
    apiSocketDisconnect: vi.fn(),
    apiSocketOnMessage: vi.fn(),
    apiSocketOnStatusChange: vi.fn(),
    apiSocketOnReconnected: vi.fn(),
    startRelayMigrations: vi.fn(),
    stopRelayMigrations: vi.fn(),
    dotDraftsStart: vi.fn(),
    dotDraftsStop: vi.fn(),
    };
});

vi.mock('react-native', () => ({
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    KeyboardAvoidingView: 'KeyboardAvoidingView',
    Platform: { OS: 'web', select: (v: any) => v.web ?? v.default },
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    Text: 'Text',
    TextInput: 'TextInput',
    View: 'View',
}));
vi.mock('expo-constants', () => ({ default: { expoConfig: { version: '1.0.0' } } }));
vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
vi.mock('expo-device', () => ({ isDevice: false }));
vi.mock('expo-notifications', () => ({}));
vi.mock('expo-crypto', () => ({
    randomUUID: () => 'uuid-switch-1',
    getRandomBytes: (n: number) => new Uint8Array(n).fill(5),
}));
vi.mock('expo-router', () => ({
    useLocalSearchParams: () => ({}),
    useRouter: () => ({ dismissTo: mocks.dismissTo, push: mocks.push }),
}));
vi.mock('react-native-unistyles', () => {
    const theme = {
        colors: {
            surface: '#fff',
            surfaceHigh: '#fafafa',
            text: '#111',
            textSecondary: '#666',
            divider: '#ddd',
            groupped: { background: '#f5f5f5' },
            input: { background: '#fff', text: '#111', placeholder: '#666' },
        },
    };
    return {
        StyleSheet: { create: (factory: any) => factory(theme), hairlineWidth: 1 },
        useUnistyles: () => ({ theme }),
    };
});
vi.mock('@/components/RoundButton', () => ({
    RoundButton: (props: any) => React.createElement('RoundButton', props),
}));
vi.mock('@/components/layout', () => ({ layout: { maxWidth: 600 } }));
vi.mock('@/constants/Typography', () => ({ Typography: { default: () => ({}) } }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/text', () => ({ t: (k: string) => k }));
vi.mock('@/auth/AuthContext', () => ({
    useAuth: () => ({
        isAuthenticated: true,
        credentials: { token: 'old-tok', secret: encodeBase64(new Uint8Array(32).fill(1), 'base64url') },
        login: mocks.login,
    }),
}));
vi.mock('@/auth/authGetToken', () => ({
    authGetToken: (...args: any[]) => mocks.authGetToken(...args),
}));
vi.mock('@/sync/serverConfig', () => ({
    getServerUrl: () => 'https://127.0.0.1:42443/home-relay',
    getVerifiedRelayIdentity: () => null,
    isDotSetupWeb: () => mocks.isDotSetupWeb,
    isLocalClientWeb: () => false,
    openLocalClientSetup: vi.fn(),
}));
vi.mock('@/sync/apiSocket', () => ({
    apiSocket: {
        initialize: mocks.apiSocketInit,
        disconnect: mocks.apiSocketDisconnect,
        onMessage: mocks.apiSocketOnMessage,
        onStatusChange: mocks.apiSocketOnStatusChange,
        onReconnected: mocks.apiSocketOnReconnected,
        sendAppState: vi.fn(),
        recovered: false,
    },
    getCurrentAppState: () => 'active',
    getHappyClientId: () => 'web/1.0.0',
}));
vi.mock('@/sync/relayMigrations', () => ({
    startRelayMigrations: mocks.startRelayMigrations,
    stopRelayMigrations: mocks.stopRelayMigrations,
}));
vi.mock('@/sync/relayIdentity', () => ({
    captureCurrentRelayIdentity: vi.fn(async () => undefined),
}));
vi.mock('@/sync/dotDrafts', () => ({
    dotDrafts: { start: mocks.dotDraftsStart, stop: mocks.dotDraftsStop, refresh: vi.fn() },
}));
vi.mock('@/sync/encryption/encryption', () => ({
    Encryption: {
        create: async (secret: Uint8Array) => ({
            anonID: `anon-${secret[0]}`,
            providerAccountKey: `pak-${secret[0]}`,
            encryptRaw: async (v: unknown) => JSON.stringify(v),
            decryptRaw: async (s: string) => JSON.parse(s),
        }),
    },
}));
vi.mock('@/sync/persistence', () => ({
    loadSettings: () => ({ settings: {}, version: 0 }),
    loadLocalSettings: () => ({}),
    loadPurchases: () => ({ entitlements: {} }),
    loadProfile: () => ({ id: '', timestamp: 0, firstName: null, lastName: null, avatar: null, github: null, connectedServices: [] }),
    loadPendingSettings: () => ({}),
    savePendingSettings: vi.fn(),
    loadDotDraft: () => null,
    saveDotDraft: vi.fn(),
    loadSessionAttention: () => ({ records: {}, unread: [] }),
    saveSessionAttention: vi.fn(),
    loadSessionDrafts: () => ({}),
    saveSessionDrafts: vi.fn(),
    loadSessionLastMessageSentAt: () => ({}),
    saveSessionLastMessageSentAt: vi.fn(),
    loadRigComposerDraft: () => null,
    saveRigComposerDraft: vi.fn(),
    saveLocalSettings: vi.fn(),
    saveSettings: vi.fn(),
    savePurchases: vi.fn(),
    saveProfile: vi.fn(),
}));
vi.mock('@/track', () => ({
    initializeTracking: vi.fn(),
    tracking: null,
    trackGitHubConnected: vi.fn(),
    trackMessageSent: vi.fn(),
    trackPaywallCancelled: vi.fn(),
    trackPaywallError: vi.fn(),
    trackPaywallPresented: vi.fn(),
    trackPaywallPurchased: vi.fn(),
    trackPaywallRestored: vi.fn(),
}));
vi.mock('@/realtime/hooks/voiceHooks', () => ({
    voiceHooks: { onSessionFocus: vi.fn(), onSessionOffline: vi.fn(), onSessionOnline: vi.fn() },
}));
vi.mock('@/sync/revenueCat', () => ({ RevenueCat: {}, LogLevel: {}, PaywallResult: {} }));
vi.mock('@/sync/pushRegistration', () => ({ syncCurrentPushToken: vi.fn() }));
vi.mock('@/sync/apiAttachments', () => ({ requestAttachmentUpload: vi.fn(), uploadEncryptedBlob: vi.fn() }));
vi.mock('@/sync/apiArtifacts', () => ({ fetchArtifact: vi.fn(), fetchArtifacts: vi.fn(), createArtifact: vi.fn(), updateArtifact: vi.fn() }));
vi.mock('@/sync/apiFriends', () => ({ getFriendsList: vi.fn(), getUserProfile: vi.fn() }));
vi.mock('@/sync/apiFeed', () => ({ fetchFeed: vi.fn() }));
vi.mock('@/sync/rigComposer', () => ({ rigComposerClear: vi.fn() }));
vi.mock('@/sync/webTabTitle', () => ({ notifyUnreadMessage: vi.fn() }));
vi.mock('expo-file-system', () => ({}));
vi.mock('expo-file-system/legacy', () => ({}));
vi.mock('@/utils/platform', () => ({ isRunningOnMac: () => false }));
vi.mock('@/sync/storage', () => ({
    storage: {
        setState: (patch: Record<string, unknown>) => { mocks.state = { ...mocks.state, ...patch }; },
        getState: () => ({ ...mocks.state, setSocketStatus: vi.fn() }),
    },
}));
vi.mock('@/sync/ops', () => ({
    machineSetIdleSleepMinutes: vi.fn(),
    sessionSetAgentModes: vi.fn(),
    sessionUpdateLastMeaningfulMessageAt: vi.fn(),
}));

import { isSyncInitializedForDifferentAccount, sync, syncCreate } from './sync';
import { storage } from './storage';
import RestoreScreen from '@/app/(app)/restore/manual';

function makeToken(sub: string) {
    const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ sub })).toString('base64url');
    return `${header}.${payload}.sig`;
}

const SECRET_A = encodeBase64(new Uint8Array(32).fill(11), 'base64url');
const SECRET_B = encodeBase64(new Uint8Array(32).fill(22), 'base64url');
const TOKEN_A = makeToken('acct-a');
const TOKEN_B = makeToken('acct-b');

function findByTestID(renderer: any, testID: string) {
    return renderer.root.findAll((node: any) => node.props?.testID === testID)[0];
}

describe('Web syncCreate account switching & /restore/manual flow', () => {
    beforeEach(() => {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
        mocks.state = {};
        mocks.dismissTo.mockReset();
        mocks.push.mockReset();
        mocks.authGetToken.mockReset();
        mocks.login.mockReset();
        mocks.apiSocketInit.mockReset();
        mocks.apiSocketDisconnect.mockReset();
        mocks.apiSocketOnMessage.mockReset();
        mocks.apiSocketOnStatusChange.mockReset();
        mocks.apiSocketOnReconnected.mockReset();
        mocks.startRelayMigrations.mockReset();
        mocks.stopRelayMigrations.mockReset();
        mocks.dotDraftsStart.mockReset();
        mocks.dotDraftsStop.mockReset();
        mocks.isDotSetupWeb = true;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('switches syncCreate cleanly from Account B to Account A without throwing reopen error or leaking previous store/listeners', async () => {
        const createSpy = vi.spyOn(sync, 'create').mockImplementation(async (creds, enc) => {
            (sync as any).credentials = creds;
            (sync as any).encryption = enc;
            (sync as any).subscribeToUpdates();
        });

        await syncCreate({ token: TOKEN_B, secret: SECRET_B });
        expect(isSyncInitializedForDifferentAccount({ token: TOKEN_B, secret: SECRET_B })).toBe(false);
        expect(isSyncInitializedForDifferentAccount({ token: TOKEN_A, secret: SECRET_A })).toBe(true);

        // Seed stale Account B data in Zustand store to prove reset wipes it before Account A initializes.
        storage.setState({ sessions: { 'old-sess-b': { id: 'old-sess-b' } as any }, machines: { 'old-mach-b': { id: 'old-mach-b' } as any } });

        await expect(syncCreate({ token: TOKEN_A, secret: SECRET_A })).resolves.toBeUndefined();

        expect(mocks.stopRelayMigrations).toHaveBeenCalledWith(true);
        expect(mocks.dotDraftsStop).toHaveBeenCalled();
        expect(mocks.apiSocketDisconnect).toHaveBeenCalled();
        expect(storage.getState().sessions).toEqual({});
        expect(storage.getState().machines).toEqual({});
        expect(sync.getCredentials()).toEqual({ token: TOKEN_A, secret: SECRET_A });
        // Listener registration must NOT duplicate across account switches.
        expect(mocks.apiSocketOnStatusChange).toHaveBeenCalledTimes(2); // 1 in syncInit + 1 in subscribeToUpdates (both guarded once!)
        expect(mocks.apiSocketOnReconnected).toHaveBeenCalledTimes(1);
        createSpy.mockRestore();
    });

    it('navigates directly back to /dot-setup on valid account switch in /restore/manual without showing a false error, while real errors still display accurately', async () => {
        mocks.authGetToken.mockResolvedValueOnce(TOKEN_A);
        mocks.login.mockResolvedValueOnce(undefined);

        let renderer: any;
        await act(async () => {
            renderer = create(React.createElement(RestoreScreen));
        });

        await act(async () => {
            findByTestID(renderer, 'restore-manual-key-input').props.onChangeText(SECRET_A);
        });
        await act(async () => {
            await findByTestID(renderer, 'restore-manual-submit-btn').props.action();
        });

        expect(mocks.login).toHaveBeenCalledWith(TOKEN_A, SECRET_A);
        expect(mocks.dismissTo).toHaveBeenCalledWith('/dot-setup');
        expect(findByTestID(renderer, 'restore-manual-error')).toBeUndefined();

        // Real error #1: invalid secret key format still displays format error and never calls login!
        mocks.login.mockReset();
        mocks.dismissTo.mockReset();
        await act(async () => {
            findByTestID(renderer, 'restore-manual-key-input').props.onChangeText('not-a-valid-32-byte-key');
        });
        await act(async () => {
            await findByTestID(renderer, 'restore-manual-submit-btn').props.action();
        });
        expect(mocks.login).not.toHaveBeenCalled();
        expect(mocks.dismissTo).not.toHaveBeenCalled();
        expect(findByTestID(renderer, 'restore-manual-error')).toBeDefined();
        expect(JSON.stringify(renderer.toJSON())).toContain('恢复密钥格式无效');

        // Real error #2: Relay 403 allowlist rejection still displays allowlist error and never calls login!
        mocks.authGetToken.mockRejectedValueOnce({ response: { status: 403, data: { error: 'Account is not allowed on this relay' } } });
        await act(async () => {
            findByTestID(renderer, 'restore-manual-key-input').props.onChangeText(SECRET_B);
        });
        await act(async () => {
            await findByTestID(renderer, 'restore-manual-submit-btn').props.action();
        });
        expect(mocks.login).not.toHaveBeenCalled();
        expect(mocks.dismissTo).not.toHaveBeenCalled();
        expect(findByTestID(renderer, 'restore-manual-error')).toBeDefined();
        expect(JSON.stringify(renderer.toJSON())).toContain('白名单');

        await act(async () => renderer.unmount());
    });
});
