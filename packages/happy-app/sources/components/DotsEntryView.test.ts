import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    const sessions: Record<string, any> = {};
    return {
        params: {} as { workspace?: string; manage?: string },
        listeners,
        sessions,
        auth: { credentials: { token: 't', secret: 's' }, isAuthenticated: true },
        discover: vi.fn(),
        syncCredentials: { token: 't', secret: 's' },
        notify() { for (const listener of listeners) listener(); },
        reset() {
            for (const key of Object.keys(sessions)) delete sessions[key];
            listeners.clear();
            mocks.params = {};
            mocks.auth = { credentials: { token: 't', secret: 's' }, isAuthenticated: true };
            mocks.syncCredentials = { token: 't', secret: 's' };
            mocks.discover.mockReset();
        },
    };
});

vi.mock('@/components/dots/DotFilesPanel', () => ({ DotFilesModal: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => mocks.auth }));
vi.mock('react-native', async () => {
    const module = await import('react');
    const host = (name: string) => (props: any) => module.createElement(name, props, props.children);
    return { ...Object.fromEntries(['View', 'Text', 'Pressable', 'ActivityIndicator', 'ScrollView'].map(name => [name, host(name)])),
        Platform: { OS: 'ios' }, StyleSheet: { create: (value: unknown) => value } };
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
    useLocalSearchParams: () => mocks.params,
    useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => 'https://relay.example' }));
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
        findDotsEntry: vi.fn(async () => {}),
        inspectSessionById: vi.fn(async () => 'ready'),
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

import { DotsEntryView } from './DotsEntryView';
import DotsEntryScreen from '@/app/(app)/dots';
import { MOBILE_GLASS_HEADER_HEIGHT } from './navigation/headerMetrics';
import { sync } from '@/sync/sync';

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
    expect(emptyText).toContain('工作台暂未连接助理宿主');
    expect(emptyText).not.toContain('配置大模型供应商 / API Key');
    expect(emptyText).toContain('无需创建工作台');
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

it.each([undefined, 'manager-2'])('opens one verified panel for legacy manage links (%s)', async workspace => {
    const other = { ...choice, sessionId: 'manager-2', workspaceId: '22222222-2222-4222-8222-222222222222', dotCount: 1 };
    mocks.params = { manage: '1', workspace };
    mocks.sessions['manager-1'] = workspaceSession;
    mocks.sessions['manager-2'] = { ...workspaceSession, id: other.sessionId, metadata: { testloopDots: {
        schemaVersion: 1, kind: 'workspace', workspaceId: other.workspaceId,
    } } };
    mocks.discover.mockResolvedValue({ canceled: false, workspaces: [choice, other], unresolved: 0 });
    let renderer: any;
    await act(async () => { renderer = create(React.createElement(DotsEntryView)); });
    const panel = renderer.root.findByType('MockWorkspacePanel');
    expect(panel.props.session.id).toBe(workspace ?? choice.sessionId);
    expect(panel.props.additional).toEqual(workspace ? [] : [other]);
    expect(textOf(renderer.toJSON())).not.toMatch(/清理|选择|删除/);
    await act(async () => { renderer.unmount(); });
});

it('opens the iOS route from a ready binding without loading the directory', async () => {
    const actual = await vi.importActual<typeof import('@/sync/testloopDotsEntry')>('@/sync/testloopDotsEntry');
    mocks.discover.mockImplementation(actual.discoverDotsWorkspaces);
    mocks.sessions['manager-1'] = workspaceSession;
    let renderer: any;
    await act(async () => { renderer = create(React.createElement(DotsEntryScreen)); });
    expect(sync.findDotsEntry).not.toHaveBeenCalled();
    expect(sync.inspectSessionById).toHaveBeenCalledWith('manager-1', expect.any(AbortSignal));
    const panel = renderer.root.findByType('MockWorkspacePanel');
    expect(panel.props.session).toBe(workspaceSession);
    expect(panel.props.topInset).toBe(MOBILE_GLASS_HEADER_HEIGHT);
    await act(async () => renderer.unmount());
});

it('lets first sync win a stalled lookup and ignores its late failure', async () => {
    let reject!: (error: Error) => void;
    mocks.discover.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
        .mockResolvedValueOnce({ canceled: false, workspaces: [choice], unresolved: 0 });
    let renderer: any;
    await act(async () => { renderer = create(React.createElement(DotsEntryView)); });
    expect(textOf(renderer.toJSON())).toContain('正在打开工作台');
    expect(textOf(renderer.toJSON())).not.toMatch(/重试查找|检查账号和服务器/);
    mocks.sessions['manager-1'] = workspaceSession;
    await act(async () => { mocks.notify(); });
    expect(mocks.discover.mock.calls[0][0].signal.aborted).toBe(true);
    await act(async () => reject(new Error('dots_entry_timeout')));
    expect(renderer.toJSON()?.type).toBe('MockWorkspacePanel');
    await act(async () => renderer.unmount());
});

it('ends a lookup canceled by account mismatch and lets a retry recover', async () => {
    mocks.discover.mockImplementationOnce(async () => {
        mocks.syncCredentials.token = 'other';
        return { canceled: true };
    }).mockResolvedValueOnce({ canceled: false, workspaces: [choice], unresolved: 0 });
    mocks.sessions['manager-1'] = workspaceSession;
    let renderer: any;
    await act(async () => { renderer = create(React.createElement(DotsEntryView)); });
    expect(textOf(renderer.toJSON())).toContain('账号或服务器尚未同步');
    expect(textOf(renderer.toJSON())).not.toContain('正在打开工作台');
    mocks.syncCredentials.token = 't';
    await act(async () => renderer.root.findByProps({ testID: 'dots-entry-retry' }).props.onPress());
    expect(renderer.toJSON()?.type).toBe('MockWorkspacePanel');
    await act(async () => renderer.unmount());
});
