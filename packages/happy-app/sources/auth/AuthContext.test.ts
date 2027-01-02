import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    events: [] as string[],
    removed: true,
    saved: true,
    unregister: vi.fn(),
    disconnect: vi.fn(),
    reload: vi.fn(),
    stopMigrations: vi.fn(),
    dotDraftsStop: vi.fn(),
    syncCreate: vi.fn(),
    isDifferentAccount: vi.fn(() => false),
}));
vi.mock('react-native', () => ({ Platform: { OS: 'web' }, DevSettings: { reload: vi.fn() } }));
vi.mock('expo-updates', () => ({ reloadAsync: vi.fn() }));
vi.mock('@/track', () => ({ trackLogout: vi.fn() }));
vi.mock('@/sync/dotDrafts', () => ({ dotDrafts: { stop: () => { mocks.events.push('stop-drafts'); mocks.dotDraftsStop(); } } }));
vi.mock('@/sync/sync', () => ({
    syncCreate: (...args: any[]) => { mocks.events.push('sync-create'); return mocks.syncCreate(...args); },
    isSyncInitializedForDifferentAccount: () => mocks.isDifferentAccount(),
}));
vi.mock('@/sync/relayMigrations', () => ({ stopRelayMigrations: mocks.stopMigrations }));
vi.mock('@/sync/apiSocket', () => ({ apiSocket: { disconnect: mocks.disconnect } }));
vi.mock('@/sync/persistence', () => ({
    loadRegisteredPushToken: () => 'old-push-token',
    clearPersistence: () => mocks.events.push('clear-persistence'),
}));
vi.mock('@/sync/apiPush', () => ({ unregisterPushToken: mocks.unregister }));
vi.mock('./tokenStorage', () => ({ TokenStorage: {
    setCredentials: vi.fn(async () => { mocks.events.push('set-credentials'); return mocks.saved; }),
    removeCredentials: async () => { mocks.events.push('remove-credentials'); return mocks.removed; },
} }));

import { AuthProvider, useAuth } from './AuthContext';

let auth: ReturnType<typeof useAuth>;
let renderer: ReturnType<typeof create>;
const credentials = { token: 'old-token', secret: 'old-secret' };
function CaptureAuth() { auth = useAuth(); return null; }

beforeEach(async () => {
    mocks.events.length = 0;
    mocks.removed = true;
    mocks.saved = true;
    mocks.stopMigrations.mockReset().mockImplementation(() => { mocks.events.push('stop-migrations'); });
    mocks.dotDraftsStop.mockReset();
    mocks.syncCreate.mockReset().mockResolvedValue(undefined);
    mocks.isDifferentAccount.mockReset().mockReturnValue(false);
    mocks.unregister.mockReset().mockImplementation(async () => { mocks.events.push('unregister-old-server'); });
    mocks.disconnect.mockReset().mockImplementation(() => { mocks.events.push('disconnect'); });
    mocks.reload.mockReset().mockImplementation(() => { mocks.events.push('reload'); });
    vi.stubGlobal('window', { location: { reload: mocks.reload } });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await act(async () => {
        renderer = create(React.createElement(AuthProvider, { initialCredentials: credentials, children: React.createElement(CaptureAuth) }));
    });
});
afterEach(async () => { await act(async () => renderer.unmount()); vi.unstubAllGlobals(); });

describe('server changes during logout', () => {
    it('cleans up against the old server before changing configuration and reloading', async () => {
        await act(async () => auth.logout({ beforeReload: () => { mocks.events.push('change-server'); } }));
        expect(mocks.unregister).toHaveBeenCalledWith(credentials, 'old-push-token');
        expect(mocks.events).toEqual([
            'stop-migrations', 'unregister-old-server', 'stop-drafts', 'clear-persistence', 'remove-credentials',
            'disconnect', 'change-server', 'reload',
        ]);
        expect(auth.credentials).toBeNull();
        expect(auth.isAuthenticated).toBe(false);
        expect(mocks.stopMigrations).toHaveBeenCalledWith(true);
    });

    it('keeps ordinary logout behavior when no server change is requested', async () => {
        await act(async () => auth.logout());
        expect(mocks.events).toEqual(['stop-migrations', 'unregister-old-server', 'stop-drafts', 'clear-persistence', 'remove-credentials', 'reload']);
        expect(mocks.disconnect).not.toHaveBeenCalled();
    });

    it('does not switch servers when stored credentials cannot be cleared', async () => {
        mocks.removed = false;
        const change = vi.fn();
        await act(async () => {
            await expect(auth.logout({ beforeReload: change })).rejects.toThrow('Failed to clear authentication tokens');
        });
        expect(change).not.toHaveBeenCalled();
        expect(mocks.reload).not.toHaveBeenCalled();
    });
});

describe('in-session account switching via login()', () => {
    it('tears down old account persistence BEFORE saving new credentials and re-initializing sync without requiring manual reopen', async () => {
        await act(async () => auth.login('new-token', 'new-secret'));
        expect(mocks.events).toEqual([
            'stop-migrations',
            'stop-drafts',
            'disconnect',
            'clear-persistence',
            'set-credentials',
            'sync-create',
        ]);
        expect(auth.credentials).toEqual({ token: 'new-token', secret: 'new-secret' });
        expect(auth.isAuthenticated).toBe(true);
        expect(mocks.reload).not.toHaveBeenCalled();
    });

    it('does not clear persistence when re-logging into the exact same account', async () => {
        await act(async () => auth.login(credentials.token, credentials.secret));
        expect(mocks.events).toEqual(['set-credentials', 'sync-create']);
        expect(auth.credentials).toEqual(credentials);
    });

    it('propagates real storage or sync failures instead of falsely reporting login success', async () => {
        mocks.saved = false;
        await act(async () => {
            await expect(auth.login('new-token', 'new-secret')).rejects.toThrow('Failed to save credentials');
        });
        expect(auth.credentials).toEqual(credentials);
    });
});
