import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRowData } from '@/sync/storage';
import type { FlatSessionRowData } from '@/utils/flatSessionList';

const mocks = vi.hoisted(() => ({
    sourceData: [] as any[],
    worktree: null as any,
}));

vi.mock('react-native', async () => {
    const module = await import('react');
    const host = (name: string) => (props: any) => module.createElement(name, props, props.children);
    const FlatList = ({ data, renderItem, ListHeaderComponent }: any) => module.createElement(
        'FlatList',
        null,
        ListHeaderComponent ? module.createElement(ListHeaderComponent) : null,
        (data ?? []).map((item: any, index: number) => module.createElement(
            module.Fragment,
            { key: item?.id ?? item?.type ?? index },
            renderItem({ item, index }),
        )),
    );
    return {
        ActivityIndicator: host('ActivityIndicator'),
        Dimensions: { get: () => ({ width: 390, height: 844 }) },
        FlatList,
        LayoutAnimation: { configureNext: vi.fn() },
        Platform: { OS: 'android', select: (values: any) => values.android ?? values.default },
        Pressable: host('Pressable'),
        ScrollView: host('ScrollView'),
        StyleSheet: { hairlineWidth: 1, create: (value: unknown) => value },
        UIManager: { setLayoutAnimationEnabledExperimental: vi.fn() },
        View: host('View'),
    };
});

vi.mock('react-native-gesture-handler', async () => {
    const module = await import('react');
    return { Swipeable: (props: any) => module.createElement('Swipeable', props, props.children) };
});

vi.mock('react-native-reanimated', async () => {
    const module = await import('react');
    return {
        default: { View: (props: any) => module.createElement('AnimatedView', props, props.children) },
        Easing: {
            bezier: () => () => 0,
            out: (fn: any) => fn,
            in: (fn: any) => fn,
            quad: (value: number) => value,
            cubic: (value: number) => value,
        },
        ReduceMotion: { System: 'system' },
        useAnimatedStyle: () => ({}),
        useSharedValue: (value: any) => ({ value }),
        withTiming: (value: any) => value,
    };
});

vi.mock('react-native-safe-area-context', () => ({
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock('react-native-unistyles', () => {
    const theme = {
        dark: false,
        colors: {
            text: '#000',
            textSecondary: '#666',
            divider: '#ccc',
            surface: '#fff',
            surfaceHigh: '#f5f5f5',
            surfacePressed: '#e5e5e5',
            surfaceRipple: '#e0e0e0',
            groupped: { background: '#f2f2f7', sectionTitle: '#666' },
            glass: { backgroundStrong: '#fff' },
            header: { tint: '#000' },
            shadow: { color: '#000', opacity: 0.1 },
            status: { error: '#FF453A', connected: '#34C759' },
            gitAddedText: '#187A33',
            gitRemovedText: '#B42318',
        },
    };
    return {
        useUnistyles: () => ({ theme }),
        StyleSheet: {
            hairlineWidth: 1,
            create: (value: any) => (typeof value === 'function' ? value(theme) : value),
        },
    };
});

vi.mock('@expo/vector-icons', async () => {
    const module = await import('react');
    return {
        Ionicons: (props: any) => module.createElement('Ionicons', props),
        MaterialCommunityIcons: (props: any) => module.createElement('MaterialCommunityIcons', props),
    };
});

vi.mock('expo-linear-gradient', async () => {
    const module = await import('react');
    return { LinearGradient: (props: any) => module.createElement('LinearGradient', props, props.children) };
});

vi.mock('expo-router', () => ({
    usePathname: () => '/',
    useRouter: () => ({ navigate: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

vi.mock('@/components/StyledText', async () => {
    const module = await import('react');
    return { Text: (props: any) => module.createElement('Text', props, props.children) };
});

vi.mock('./Avatar', async () => {
    const module = await import('react');
    return { Avatar: (props: any) => module.createElement('Avatar', props) };
});

vi.mock('./StatusDot', async () => {
    const module = await import('react');
    return { StatusDot: (props: any) => module.createElement('StatusDot', props) };
});

vi.mock('./SessionStatusBadge', async () => {
    const module = await import('react');
    return { SessionStatusBadge: (props: any) => module.createElement('SessionStatusBadge', props) };
});

vi.mock('./SessionActionsPopover', async () => {
    const module = await import('react');
    return { SessionActionsPopover: () => null };
});

vi.mock('./SessionSelectedRail', async () => {
    const module = await import('react');
    return {
        SessionSelectedRail: () => module.createElement('SessionSelectedRail'),
        sessionSelectedBackgroundColor: () => '#eee',
    };
});

vi.mock('./ShortcutHints', async () => {
    const module = await import('react');
    return { SessionShortcutHintBadge: () => null };
});

vi.mock('./RigGitLineChanges', async () => {
    const module = await import('react');
    return { RigGitLineChanges: () => null };
});

vi.mock('./ShimmerText', async () => {
    const module = await import('react');
    return { ShimmerText: (props: any) => module.createElement('ShimmerText', props) };
});

vi.mock('./DotsSessionsGroup', async () => {
    const module = await import('react');
    return { DotsSessionsGroup: () => null };
});

vi.mock('./HomeListHeader', async () => {
    const module = await import('react');
    return { HomeListHeader: () => null };
});

vi.mock('./ProjectGroup', async () => {
    const module = await import('react');
    return { ProjectGroup: () => null };
});

vi.mock('./ProviderIcon', async () => {
    const module = await import('react');
    return { ProviderIcon: () => null };
});

vi.mock('./MobileGlass', async () => {
    const module = await import('react');
    return { MobileGlassSurface: (props: any) => module.createElement('MobileGlassSurface', props, props.children) };
});

vi.mock('./layout', () => ({
    layout: { maxWidth: 800, headerMaxWidth: 800 },
}));
vi.mock('@/utils/worktree', () => ({
    isWorktreePath: () => false,
    getRepoPath: (path: string) => path,
    getWorktreeName: () => null,
}));
vi.mock('@/utils/newSessionCheckout', () => ({ newSessionLikeSession: vi.fn() }));
vi.mock('./haptics', () => ({ hapticsLight: vi.fn() }));
vi.mock('./homeDockFocus', () => ({ requestHomeDockFocus: () => false }));

vi.mock('@/hooks/useNavigateToSession', () => ({ useSessionPressHandlers: () => ({}) }));
vi.mock('@/hooks/useSessionQuickActions', () => ({
    useSessionActionAlert: () => vi.fn(),
    useSessionSleepSwipeAction: () => ({
        sleepAction: { kind: 'none', icon: 'moon-outline', label: 'Sleep', disabled: false, isRetry: false },
        busy: false,
        onPress: vi.fn(),
    }),
}));
vi.mock('@/hooks/useNewSessionDraft', () => ({ useNewSessionDraft: () => ({ setDraft: vi.fn() }) }));
vi.mock('@/hooks/useStartSessionFromDraft', () => ({ useStartSessionFromDraft: () => ({ startSession: vi.fn() }) }));
vi.mock('@/hooks/useVisibleSessionListViewData', () => ({
    useDormantSessionsCount: () => 0,
    useVisibleSessionListViewData: () => mocks.sourceData,
}));

vi.mock('@/sync/dotDrafts', () => ({ dotDrafts: { get: () => undefined }, draftPreview: () => '' }));
vi.mock('@/sync/testloopDotsNavigation', () => ({
    dotOpening: { subscribe: () => () => {}, target: () => null },
}));
vi.mock('@/sync/sessionSleepAction', () => ({ useSessionSleepOperation: () => ({ lastError: null }) }));
vi.mock('@/sync/sync', () => ({ sync: { loadDormantSessionsPage: vi.fn() } }));
vi.mock('@/sync/pendingChats', () => ({
    openPendingChat: vi.fn(),
    usePendingChat: () => null,
    usePendingChatsBeside: () => [],
}));
vi.mock('@/sync/pendingChatHandover', () => ({
    handOverPendingChat: vi.fn(),
    retirePendingChat: vi.fn(),
}));
vi.mock('@/sync/storage', () => {
    const store: any = (selector: (state: any) => any) => selector({
        dormantDirectoryLoading: false,
        dormantDirectoryHasMore: false,
        localSettings: { collapsedMachineIds: [] },
    });
    store.getState = () => ({
        dormantDirectoryLoaded: true,
        dormantDirectoryHasMore: false,
        localSettings: { collapsedMachineIds: [] },
        applyLocalSettings: vi.fn(),
    });
    return {
        storage: store,
        useAllMachines: () => [],
        useLocalSetting: () => [],
        useSessionGitStatus: () => null,
        useSessionListViewData: () => [],
        useSetting: (key: string) => (key === 'sessionListGrouping' ? 'project' : false),
        useSettingMutable: () => [true, vi.fn()],
    };
});

vi.mock('@/utils/sessionListTimestamp', () => ({ formatSessionListTimestamp: () => '12:00' }));
vi.mock('@/utils/responsive', () => ({ useIsTablet: () => false }));
vi.mock('@/utils/platform', () => ({ isRunningOnMac: () => false }));
vi.mock('@/utils/requestReview', () => ({ requestReview: vi.fn() }));
vi.mock('@/utils/worktreeTabs', () => ({
    neighbouringTabId: () => null,
    resolveWorktreeTabs: ({ tabs }: any) => ({ tabs, pending: [] }),
}));
vi.mock('@/utils/projectHomeList', async (importOriginal) => {
    const original = await importOriginal<typeof import('@/utils/projectHomeList')>();
    return {
        ...original,
        findProjectWorktree: () => mocks.worktree,
        locateProjectWorkspace: () => null,
    };
});
vi.mock('@/track', () => ({ trackSessionSwitched: vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));

import { FlatSessionRow } from './FlatSessionRow';
import { CompactSessionRow } from './ActiveSessionsGroupCompact';
import { ProjectHomeListView } from './ProjectHomeList';
import { SessionsList } from './SessionsList';
import { WorktreeTabStrip } from './WorktreeTabStrip';

function makeSession(patch: Partial<SessionRowData> = {}): SessionRowData {
    return {
        id: 's1',
        name: '测试会话',
        subtitle: '',
        avatarId: 'a1',
        flavor: 'claude',
        state: 'waiting',
        hasUnread: false,
        hasDraft: false,
        archived: false,
        dormant: false,
        machineOffline: false,
        lastActivityAt: 1000,
        createdAt: 1000,
        activeAt: 1000,
        gitChangedFiles: null,
        gitCountsExact: false,
        gitInsertions: 0,
        gitDeletions: 0,
        ...patch,
    } as SessionRowData;
}

function makeFlatRow(patch: Partial<SessionRowData> = {}): FlatSessionRowData {
    return {
        session: makeSession(patch),
        projectName: 'happy',
        workspaceName: 'main',
    };
}

let tree: ReturnType<typeof create> | undefined;

function render(element: React.ReactElement) {
    act(() => {
        tree = create(element);
    });
    return tree!;
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.sourceData = [];
    mocks.worktree = null;
    const original = console.error;
    vi.spyOn(console, 'error').mockImplementation((message: unknown, ...args: unknown[]) => {
        if (typeof message === 'string' && message.startsWith('react-test-renderer is deprecated')) return;
        original(message, ...args);
    });
});

afterEach(() => {
    if (tree) {
        act(() => tree!.unmount());
        tree = undefined;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Android session list status badges and unread dots', () => {
    it.each([
        { state: 'thinking' as const, hasUnread: false },
        { state: 'waiting' as const, hasUnread: true },
        { state: 'waiting' as const, hasUnread: true, attentionKind: 'failed' as const },
        { state: 'permission_required' as const, hasUnread: false },
        { state: 'input_required' as const, hasUnread: false },
    ])('FlatSessionRow renders SessionStatusBadge on Android for %j', (patch) => {
        render(React.createElement(FlatSessionRow, { row: makeFlatRow(patch) }));
        const badges = tree!.root.findAllByType('SessionStatusBadge');
        expect(badges).toHaveLength(1);
        expect(badges[0].props).toMatchObject({
            state: patch.state,
            hasUnread: patch.hasUnread,
            kind: patch.attentionKind,
        });
        expect(tree!.root.findAllByType('StatusDot')).toHaveLength(0);
    });

    it('FlatSessionRow uses a 10dp fallback dot instead of 20dp when no badge applies', () => {
        render(React.createElement(FlatSessionRow, {
            row: makeFlatRow({ state: 'waiting', hasUnread: true, attentionKind: 'intervention' }),
        }));
        expect(tree!.root.findAllByType('SessionStatusBadge')).toHaveLength(0);
        const dots = tree!.root.findAllByType('StatusDot');
        expect(dots).toHaveLength(1);
        expect(dots[0].props.size).toBe(10);
    });

    it('FlatSessionRow hides SessionStatusBadge when archived or machineOffline', () => {
        render(React.createElement(FlatSessionRow, {
            row: makeFlatRow({ state: 'thinking', machineOffline: true }),
        }));
        expect(tree!.root.findAllByType('SessionStatusBadge')).toHaveLength(0);
    });

    it.each([
        { state: 'thinking' as const, hasUnread: false },
        { state: 'waiting' as const, hasUnread: true },
        { state: 'permission_required' as const, hasUnread: false },
        { state: 'input_required' as const, hasUnread: false },
    ])('CompactSessionRow renders SessionStatusBadge on Android for %j', (patch) => {
        render(React.createElement(CompactSessionRow, { session: makeSession(patch) }));
        expect(tree!.root.findAllByType('SessionStatusBadge')).toHaveLength(1);
        expect(tree!.root.findAllByType('StatusDot')).toHaveLength(0);
    });

    it('CompactSessionRow skips SessionStatusBadge when offline', () => {
        render(React.createElement(CompactSessionRow, {
            session: makeSession({ state: 'thinking', machineOffline: true }),
        }));
        expect(tree!.root.findAllByType('SessionStatusBadge')).toHaveLength(0);
        expect(tree!.root.findAllByType('StatusDot')).toHaveLength(1);
    });

    it('SessionsList SessionItem renders SessionStatusBadge on Android', () => {
        mocks.sourceData = [{ type: 'session', session: makeSession({ state: 'thinking' }) }];
        render(React.createElement(SessionsList));
        expect(tree!.root.findAllByType('SessionStatusBadge')).toHaveLength(1);
    });

    it('ProjectHomeListView renders SessionStatusBadge and green unread dot on Android', () => {
        render(React.createElement(ProjectHomeListView, {
            rows: [
                { type: 'bot', session: makeSession({ id: 'b1', state: 'waiting', hasUnread: true }) },
                {
                    type: 'project',
                    project: {
                        id: 'p1',
                        name: 'happy',
                        path: '/home/dev/code/happy',
                        machineId: 'm1',
                        unread: true,
                        blocked: false,
                        working: false,
                        allDormant: false,
                        hasWorktrees: false,
                        expanded: false,
                        worktreeCount: 0,
                        gitChangedFiles: null,
                        gitCountsExact: false,
                        gitInsertions: 0,
                        gitDeletions: 0,
                        avatarSession: null,
                        defaultSession: null,
                        sessions: [],
                    },
                },
            ] as any,
            onToggle: vi.fn(),
        }));
        expect(tree!.root.findAllByType('SessionStatusBadge')).toHaveLength(1);
        const greenDots = tree!.root.findAllByType('View').filter((node: any) => (
            node.props.style?.backgroundColor === '#34C759'
        ));
        expect(greenDots).toHaveLength(1);
    });

    it('WorktreeTabStrip uses #34C759 for unread dot on Android', () => {
        mocks.worktree = {
            id: 'wt-1',
            tabs: [
                makeSession({ id: 's-selected', hasUnread: false }),
                makeSession({ id: 's-unread', hasUnread: true }),
            ],
        };
        render(React.createElement(WorktreeTabStrip, { sessionId: 's-selected' }));
        const greenDots = tree!.root.findAllByType('View').filter((node: any) => (
            node.props.style?.backgroundColor === '#34C759'
        ));
        expect(greenDots).toHaveLength(1);
    });
});
