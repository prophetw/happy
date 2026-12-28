import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('react-native', async () => {
    const module = await import('react');
    const host = (name: string) => (props: any) => module.createElement(name, props, props.children);
    return {
        Platform: { OS: 'web' },
        Text: host('Text'),
        View: host('View'),
        Pressable: host('Pressable'),
    };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('expo-router', () => ({ useRouter: () => ({ navigate: vi.fn(), push: vi.fn() }) }));
vi.mock('@/utils/responsive', () => ({ useHeaderHeight: () => 0 }));
vi.mock('./VoiceAssistantStatusBar', () => ({ VoiceAssistantStatusBar: () => null }));
vi.mock('@/sync/storage', () => ({
    useRealtimeStatus: () => 'disconnected',
    useLocalSetting: () => 'standard',
    useSettingMutable: () => [false, vi.fn()],
    storage: { getState: () => ({}) },
}));
vi.mock('@/sync/sync', () => ({ sync: { loadDormantSessionsPage: vi.fn() } }));
vi.mock('./MainView', async () => {
    const module = await import('react');
    return { MainView: (props: any) => module.createElement('MainView', props) };
});
vi.mock('react-native-unistyles', () => ({
    StyleSheet: {
        hairlineWidth: 1,
        create: (fn: any) => fn({
            colors: {
                groupped: { background: '#f5f5f5' },
                divider: '#ddd',
                surface: '#fff',
                surfacePressed: '#eee',
                surfaceSelected: '#e5e5e5',
                text: '#111',
            },
        }),
    },
}));
vi.mock('@/text', () => ({ t: (key: string) => key }));
vi.mock('@expo/vector-icons', async () => {
    const module = await import('react');
    return { Ionicons: (props: any) => module.createElement('Ionicons', props) };
});
vi.mock('@/constants/Typography', () => ({ Typography: { default: () => ({}) } }));
vi.mock('./ShortcutHints', () => ({ ShortcutHintBadge: () => null, useShortcutHints: () => ({ visible: false }) }));
vi.mock('@/hooks/useVisibleSessionListViewData', () => ({ useDormantSessionsCount: () => 0 }));
vi.mock('@/sync/serverConfig', () => ({ isLocalClientWeb: () => false, openLocalClientSetup: vi.fn() }));

import { SidebarView } from './SidebarView';

const previousAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = previousAct;
});

it('hides the bottom Dots workspace nav row while keeping download and settings rows', () => {
    let renderer: any;
    act(() => {
        renderer = create(React.createElement(SidebarView));
    });
    const text = JSON.stringify(renderer.toJSON());
    expect(text).not.toContain('sidebar-dots-entry');
    expect(text).not.toContain('Dots 工作台');
    expect(text).toContain('sidebar-connect-mobile-entry');
    expect(text).toContain('下载与访问');
    expect(text).toContain('settings.title');
    act(() => renderer.unmount());
});
