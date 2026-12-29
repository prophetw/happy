import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    const sessions: Record<string, any> = {};
    return {
        listeners,
        sessions,
        auth: { credentials: { token: 't', secret: 's' }, isAuthenticated: true },
        discover: vi.fn(),
        syncCredentials: { token: 't', secret: 's' },
        notify() { for (const listener of listeners) listener(); },
        reset() {
            for (const key of Object.keys(sessions)) delete sessions[key];
            listeners.clear();
            mocks.auth = { credentials: { token: 't', secret: 's' }, isAuthenticated: true };
            mocks.syncCredentials = { token: 't', secret: 's' };
            mocks.discover.mockReset();
        },
    };
});

vi.mock('@/components/dots/DotOutputImages', () => ({ RecentOutputs: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => mocks.auth }));
vi.mock('react-native', async () => {
    const module = await import('react');
    const host = (name: string) => (props: any) => module.createElement(name, props, props.children);
    return { ...Object.fromEntries(['View', 'Text', 'Pressable', 'ActivityIndicator', 'ScrollView'].map(name => [name, host(name)])),
        StyleSheet: { create: (value: unknown) => value } };
});
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ theme: { colors: {
    text: '#000', textSecondary: '#666', textLink: '#00c', surface: '#fff', surfaceHigh: '#eee', divider: '#ccc',
} } }) }));
vi.mock('@react-navigation/native', async () => {
    const module = await import('react');
    return {
        useFocusEffect: (callback: () => void) => module.useEffect(callback, [callback]),
        useIsFocused: () => true,
    };
});
vi.mock('expo-router', () => ({
    useLocalSearchParams: () => ({}),
    useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => 'https://relay.example' }));
vi.mock('@/sync/ops', () => ({
    sessionArchiveDotsWorkspace: vi.fn(), sessionDeleteDotsWorkspace: vi.fn(), sessionRestoreDotsWorkspace: vi.fn(),
}));
vi.mock('@/sync/storage', () => ({
    storage: {
        getState: () => ({ sessions: mocks.sessions }),
        subscribe: (listener: () => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
    },
    useSession: (id: string) => mocks.sessions[id],
}));
vi.mock('@/sync/sync', () => ({
    sync: {
        getCredentials: () => mocks.syncCredentials,
        refreshDotsSessions: vi.fn(async () => {}),
        ensureSessionReady: vi.fn(async () => {}),
    },
}));
vi.mock('@/components/dots/DotsWorkspaceHome', async () => {
    const module = await import('react');
    return { DotsWorkspacePanel: (props: any) => module.createElement('MockWorkspacePanel', props) };
});
vi.mock('@/sync/testloopDotsEntry', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/sync/testloopDotsEntry')>();
    return { ...actual, discoverDotsWorkspaces: (...args: any[]) => mocks.discover(...args) };
});

import { sync } from '@/sync/sync';
import { DotsEntryView } from './DotsEntryView';

const workspaceSession = {
    id: 'manager-1',
    active: false,
    metadataVersion: 2,
    updatedAt: 10,
    metadata: { summary: { text: '本地 Dot · MiniNeo · ws' }, testloopDots: {
        schemaVersion: 1, kind: 'workspace', workspaceId: '11111111-1111-4111-8111-111111111111',
    } },
};
const choice = { sessionId: 'manager-1', workspaceId: '11111111-1111-4111-8111-111111111111',
    title: '本地 Dot · MiniNeo · ws', dotNames: [], dotCount: 0, archived: false };

const textOf = (node: any): string => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (!node) return '';
    if (Array.isArray(node)) return node.map(textOf).join('\n');
    return textOf(node.children);
};

beforeAll(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const original = console.error;
    vi.spyOn(console, 'error').mockImplementation((message?: unknown, ...args: unknown[]) => {
        if (typeof message === 'string' && message.startsWith('react-test-renderer is deprecated')) return;
        original(message, ...args);
    });
});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => mocks.reset());

it('waits for a newly synced local workspace and does not push API Key setup when none is known', async () => {
    let available = false;
    mocks.discover.mockImplementation(async (deps: any) => {
        if (!available) return { canceled: false, workspaces: [], unresolved: 0 };
        const session = mocks.sessions['manager-1'];
        return { canceled: false, workspaces: [choice], unresolved: 0, session };
    });
    let renderer: any;
    await act(async () => { renderer = create(React.createElement(DotsEntryView)); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    const emptyText = textOf(renderer.toJSON());
    expect(emptyText).toContain('当前账号尚未找到 Dots 工作台');
    expect(emptyText).not.toContain('配置大模型供应商 / API Key');
    expect(emptyText).toContain('不必额外配置 API Key');
    const callsAfterEmpty = mocks.discover.mock.calls.length;

    // The local host creates/synchronizes its workspace session after the page opened.
    available = true;
    mocks.sessions['manager-1'] = workspaceSession;
    await act(async () => {
        mocks.notify();
        await new Promise(resolve => setTimeout(resolve, 220));
    });
    expect(mocks.discover.mock.calls.length).toBeGreaterThan(callsAfterEmpty);
    expect(renderer.toJSON()?.type).toBe('MockWorkspacePanel');
});

it('keeps recent outputs available when ongoing activity updates a multi-workspace directory', async () => {
    const choices = [choice, { ...choice, sessionId: 'manager-2', workspaceId: '22222222-2222-4222-8222-222222222222' }];
    mocks.sessions['manager-1'] = workspaceSession;
    vi.mocked(sync.refreshDotsSessions).mockClear();
    let finish!: () => void;
    mocks.discover.mockImplementation(async (deps: any) => {
        await deps.refreshSessions();
        if (mocks.discover.mock.calls.length > 1) await new Promise<void>(resolve => { finish = resolve; });
        return { canceled: false, workspaces: choices, unresolved: 0 };
    });
    let renderer: any;
    await act(async () => { renderer = create(React.createElement(DotsEntryView)); });
    expect(textOf(renderer.toJSON())).toContain('最近产出');
    const update = async (metadataVersion: number) => {
        mocks.sessions['manager-1'] = { ...workspaceSession, updatedAt: 100, metadataVersion };
        await act(async () => { mocks.notify(); });
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
    };
    await update(2);
    expect(mocks.discover).toHaveBeenCalledTimes(1);
    await update(3);
    expect(mocks.discover).toHaveBeenCalledTimes(2);
    expect(sync.refreshDotsSessions).toHaveBeenCalledTimes(1);
    expect(textOf(renderer.toJSON())).toContain('最近产出');
    await act(async () => { finish(); });
    await act(async () => { renderer.unmount(); });
});
