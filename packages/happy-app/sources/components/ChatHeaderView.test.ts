import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveSessionHeaderTitle } from '@/utils/sessionHeaderTitle';

const state = vi.hoisted(() => ({
    platform: 'ios',
    tablet: false,
}));

vi.mock('react-native', async () => {
    const ReactModule = await import('react');
    const host = (name: string) => (props: any) => ReactModule.createElement(name, props, props.children);
    return {
        Platform: {
            get OS() { return state.platform; },
            select: (values: any) => values[state.platform] ?? values.default,
        },
        View: host('View'),
        Text: host('Text'),
        Pressable: host('Pressable'),
        Animated: {
            Value: class { constructor(public value: number) {} },
            timing: () => ({ start: (cb?: (result: { finished: boolean }) => void) => cb?.({ finished: true }) }),
            View: host('AnimatedView'),
        },
    };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }) }));
vi.mock('@/utils/platform', () => ({ isRunningOnMac: () => false }));
vi.mock('@/utils/responsive', () => ({ useHeaderHeight: () => 52, useIsTablet: () => state.tablet }));
vi.mock('@/components/layout', () => ({ layout: { maxWidth: 800, headerMaxWidth: 800 } }));
vi.mock('react-native-unistyles', () => {
    const theme = {
        dark: true,
        colors: {
            text: '#ffffff',
            textSecondary: '#a0a0a0',
            surface: '#000000',
            surfaceHigh: '#18181b',
            divider: '#27272a',
            gitAddedText: '#34C759',
            gitRemovedText: '#FF3B30',
            header: { tint: '#ffffff', background: '#09090b' },
            glass: { border: '#27272a', backgroundStrong: '#18181b', shadow: '#000000' },
        },
    };
    return {
        useUnistyles: () => ({ theme }),
        StyleSheet: {
            create: (factory: any) => (typeof factory === 'function' ? factory(theme) : factory),
            hairlineWidth: 1,
        },
    };
});
vi.mock('@expo/vector-icons', async () => {
    const ReactModule = await import('react');
    const Icon = (props: any) => ReactModule.createElement('Icon', props);
    return { Ionicons: Icon };
});
vi.mock('@/components/MobileGlass', async () => {
    const ReactModule = await import('react');
    return {
        MobileGlassSurface: (props: any) => ReactModule.createElement('Glass', props, props.children),
    };
});
vi.mock('@/components/BubblePressable', async () => {
    const ReactModule = await import('react');
    return {
        BubblePressable: (props: any) => ReactModule.createElement('BubblePressable', props, props.children),
    };
});
vi.mock('@/components/navigation/MobileHeaderScrim', () => ({
    MobileHeaderScrim: () => null,
    MOBILE_STRONG_HEADER_SCRIM_RESTING_OPACITY: 0,
    MOBILE_STRONG_HEADER_SCRIM_UNDERLAP_OPACITY: 1,
}));

import { ChatHeaderView } from './ChatHeaderView';

const renderers: ReturnType<typeof create>[] = [];
const originalConsoleError = console.error;
beforeAll(() => {
    vi.stubGlobal('__DEV__', false);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(console, 'error').mockImplementation((message?: unknown, ...args: unknown[]) => {
        if (typeof message === 'string' && message.startsWith('react-test-renderer is deprecated')) return;
        originalConsoleError(message, ...args);
    });
});
afterEach(() => {
    act(() => renderers.splice(0).forEach((renderer) => renderer.unmount()));
    state.platform = 'ios';
    state.tablet = false;
});
afterAll(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function render(element: React.ReactElement) {
    let renderer: ReturnType<typeof create>;
    act(() => { renderer = create(element); });
    renderers.push(renderer!);
    return renderer!;
}

function texts(renderer: ReturnType<typeof create>): string[] {
    return renderer.root.findAllByType('Text').map((node: any) => node.children.join(''));
}

function flattenStyle(style: any): Record<string, unknown> {
    return Array.isArray(style) ? Object.assign({}, ...style.map(flattenStyle)) : style || {};
}

function textByTestId(renderer: ReturnType<typeof create>, testID: string) {
    return renderer.root.findAllByType('Text').find((node: any) => node.props.testID === testID);
}

describe('ChatHeaderView segmented execution title', () => {
    it.each(['ios', 'android', 'web'])('renders machine · project · branch and preserves tab count & navigation on %s', (platform) => {
        state.platform = platform;
        const onTitlePress = vi.fn();
        const onBackPress = vi.fn();
        const resolved = resolveSessionHeaderTitle({
            metadata: { path: '/home/dev/code/testLoop', host: 'DESKTOP', machineId: 'm1' },
            machine: { id: 'm1', metadata: { displayName: '4090Wsl2', host: 'DESKTOP' } },
            gitStatus: { branch: 'main' },
        });
        const renderer = render(React.createElement(ChatHeaderView, {
            title: resolved.text,
            titleSegments: resolved.parts,
            subtitle: '2 个标签页',
            onTitlePress,
            onBackPress,
            rightSlot: React.createElement('View', { testID: 'avatar-slot' }),
        }));

        expect(texts(renderer)).toEqual(['4090Wsl2', ' · ', 'testLoop', ' · ', 'main', '2 个标签页']);
        expect(textByTestId(renderer, 'chat-header-title-machine').children).toEqual(['4090Wsl2']);
        expect(textByTestId(renderer, 'chat-header-title-project').children).toEqual(['testLoop']);
        expect(textByTestId(renderer, 'chat-header-title-branch').children).toEqual(['main']);

        if (platform === 'ios') {
            const overlay = renderer.root.findAllByType('View').find((node: any) => {
                const style = flattenStyle(node.props.style);
                return style.position === 'absolute' && typeof style.left === 'number' && style.left > 0;
            });
            expect(overlay).toBeDefined();
            // Clears 16pt horizontal padding + 44pt side control + 8pt gap.
            expect(flattenStyle(overlay.props.style).left).toBe(68);
            expect(flattenStyle(overlay.props.style).right).toBe(68);

            act(() => overlay.props.onLayout({ nativeEvent: { layout: { width: 239 } } }));
            const projectStyle = flattenStyle(textByTestId(renderer, 'chat-header-title-project').props.style);
            const machineStyle = flattenStyle(textByTestId(renderer, 'chat-header-title-machine').props.style);
            const branchStyle = flattenStyle(textByTestId(renderer, 'chat-header-title-branch').props.style);
            expect(projectStyle.flexShrink).toBe(0);
            expect(machineStyle.flexShrink).toBe(1);
            expect(branchStyle.flexShrink).toBe(1);
            expect(Number(projectStyle.maxWidth)).toBeGreaterThan(Number(machineStyle.maxWidth));
            expect(Number(projectStyle.maxWidth)).toBeGreaterThan(Number(branchStyle.maxWidth));

            act(() => renderer.root.findByType('BubblePressable').props.onPress());
            expect(onTitlePress).toHaveBeenCalledTimes(1);
            act(() => renderer.root.findAllByType('Pressable')[0].props.onPress());
            expect(onBackPress).toHaveBeenCalledTimes(1);
        }
    });

    it('updates cleanly on tab switches, branch updates, and late machine/git metadata arrival', () => {
        const initial = resolveSessionHeaderTitle({
            metadata: { path: '/home/dev/code/testLoop', host: 'DESKTOP-RAW', machineId: 'm1' },
            machine: null,
            gitStatus: null,
        });
        const renderer = render(React.createElement(ChatHeaderView, {
            title: initial.text,
            titleSegments: initial.parts,
            subtitle: '2 个标签页',
        }));
        expect(texts(renderer)).toEqual(['DESKTOP-RAW', ' · ', 'testLoop', '2 个标签页']);

        const hydrated = resolveSessionHeaderTitle({
            metadata: { path: '/home/dev/code/testLoop', host: 'DESKTOP-RAW', machineId: 'm1' },
            machine: { id: 'm1', metadata: { displayName: '4090Wsl2', host: 'DESKTOP-RAW' } },
            gitStatus: { branch: 'main' },
        });
        act(() => renderer.update(React.createElement(ChatHeaderView, {
            title: hydrated.text,
            titleSegments: hydrated.parts,
            subtitle: '2 个标签页',
        })));
        expect(texts(renderer)).toEqual(['4090Wsl2', ' · ', 'testLoop', ' · ', 'main', '2 个标签页']);

        const switched = resolveSessionHeaderTitle({
            metadata: { path: '/Users/dev/code/happy', host: 'mini-host', machineId: 'm2' },
            machine: { id: 'm2', metadata: { displayName: 'MiniNeo', host: 'mini-host' } },
            gitStatus: { branch: 'main' },
        });
        act(() => renderer.update(React.createElement(ChatHeaderView, {
            title: switched.text,
            titleSegments: switched.parts,
            subtitle: '1 个标签页',
        })));
        expect(texts(renderer)).toEqual(['MiniNeo', ' · ', 'happy', ' · ', 'main', '1 个标签页']);
    });

    it('keeps non-segmented plain title rendering for Dot chats and non-execution headers', () => {
        const renderer = render(React.createElement(ChatHeaderView, {
            title: 'Dot 自研',
        }));
        expect(texts(renderer)).toEqual(['Dot 自研']);
        expect(textByTestId(renderer, 'chat-header-title-project')).toBeUndefined();
    });
});

it.each(['ios', 'android', 'web'])('gives phone Dot search one control with a centred title on %s', platform => {
    state.platform = platform;
    const onDotSearch = vi.fn();
    const view = render(React.createElement(ChatHeaderView, { title: '很长的助理名称', onDotSearch, onBackPress: vi.fn() }));
    const control = view.root.findAllByType('Pressable').find((node: any) => node.props.testID === 'dot-search-open');
    expect(control.props.accessibilityLabel).toBe('搜索本 Dot');
    expect(control.findAllByType('Glass')).toHaveLength(1);
    const size = flattenStyle(control.props.style({ pressed: false }));
    expect(size.width).toBeGreaterThanOrEqual(44);
    expect(size.height).toBeGreaterThanOrEqual(44);
    expect(flattenStyle(textByTestId(view, 'chat-header-title').props.style).textAlign).toBe('center');
    act(() => control.props.onPress());
    expect(onDotSearch).toHaveBeenCalledOnce();
});
