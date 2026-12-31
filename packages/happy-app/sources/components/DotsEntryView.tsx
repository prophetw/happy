import * as React from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, View } from 'react-native';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { storage, useSession } from '@/sync/storage';
import { DotsWorkspacePanel } from '@/components/dots/DotsWorkspaceHome';
import { sync } from '@/sync/sync';
import { getServerUrl } from '@/sync/serverConfig';
import { createTestloopDotsNavigationGuard } from '@/sync/testloopDotsNavigation';
import { discoverDotsWorkspaces, hasDotsEntryBinding, matchesDotsWorkspace, type DotsWorkspaceChoice } from '@/sync/testloopDotsEntry';

type EntryState = { scope: object } & (
    { phase: 'loading' | 'empty' } |
    { phase: 'error'; message: string } |
    { phase: 'workspace'; choice: DotsWorkspaceChoice; additional: DotsWorkspaceChoice[] }
);

export function DotsEntryView({ topContentInset = 0 }: { topContentInset?: number }) {
    const { theme } = useUnistyles();
    const router = useRouter();
    const { workspace: requestedWorkspace } = useLocalSearchParams<{ workspace?: string }>();
    const auth = useAuth();
    const token = auth.credentials?.token;
    const secret = auth.credentials?.secret;
    const server = getServerUrl();
    // A previous account's binding must never render after a switch.
    const scope = React.useMemo(() => ({}), [token, secret, server, auth.isAuthenticated, requestedWorkspace]);
    const navigation = React.useMemo(createTestloopDotsNavigationGuard, []);
    const inFlight = React.useRef<AbortController | null>(null);
    const [state, setState] = React.useState<EntryState | null>(null);
    const subscribeDots = React.useCallback((listener: () => void) => storage.subscribe(listener), []);
    const hasBinding = React.useCallback(() => hasDotsEntryBinding(Object.values(storage.getState().sessions)), []);
    const bound = React.useSyncExternalStore(subscribeDots,
        () => state?.phase === 'workspace' || hasBinding(), () => false);
    const sameAccount = React.useCallback(() => !!token && auth.isAuthenticated
        && sync.getCredentials()?.token === token && sync.getCredentials()?.secret === secret
        && getServerUrl() === server, [token, secret, server, auth.isAuthenticated]);

    const refresh = React.useCallback(async () => {
        const operation = navigation.begin();
        if (!operation) return;
        inFlight.current?.abort();
        const controller = new AbortController(); inFlight.current = controller;
        const current = () => operation.isCurrent() && !controller.signal.aborted && sameAccount();
        setState({ scope, phase: 'loading' });
        const fail = (message: string) => {
            if (operation.isCurrent() && !controller.signal.aborted) setState({ scope, phase: 'error', message });
        };
        const accountError = '账号或服务器尚未同步，请稍后重试';
        if (!sameAccount()) return fail(accountError);
        try {
            const result = await discoverDotsWorkspaces({
                entry: { requestedWorkspace },
                refreshSessions: signal => sync.findDotsEntry(hasBinding, signal),
                readSessions: () => Object.values(storage.getState().sessions),
                ensureSessionReady: async (id, signal) => {
                    const status = await sync.inspectSessionById(id, signal);
                    if (status !== 'ready') throw new Error(status);
                },
                readSession: id => storage.getState().sessions[id],
                isCurrent: current, signal: controller.signal,
            }, 60000);
            if (result.canceled || !current()) return fail(accountError);
            // Honor a verified old link without redirecting it to another host.
            const choice = requestedWorkspace
                ? result.workspaces.find(item => item.sessionId === requestedWorkspace)
                : result.workspaces.find(item => !item.archived);
            if (!choice) {
                if (result.unresolved || requestedWorkspace) return fail('无法读取原工作台绑定，请检查连接后重试');
                setState({ scope, phase: 'empty' });
                return;
            }
            setState({ scope, phase: 'workspace', choice, additional: result.workspaces.filter(item =>
                item.sessionId !== choice.sessionId && !item.archived && item.dotCount > 0) });
        } catch (error) {
            if (!sameAccount()) return fail(accountError);
            if (error instanceof Error && /timed out|timeout/.test(error.message)) return fail('查找工作台超时，请检查网络后重试');
            fail('暂时无法读取工作台，请检查网络后重试');
        }
    }, [navigation, sameAccount, scope, requestedWorkspace, hasBinding]);

    useFocusEffect(React.useCallback(() => {
        navigation.update('dots-entry', true);
        void refresh();
        return () => { navigation.invalidate(); inFlight.current?.abort(); };
    }, [navigation, refresh]));

    // A cold start can receive the first binding from normal sync while an older
    // directory page is still in flight. Only the transition to bound can restart it.
    const wasBound = React.useRef(bound);
    React.useEffect(() => {
        const arrived = bound && !wasBound.current;
        wasBound.current = bound;
        if (arrived && !requestedWorkspace && state?.scope === scope && state.phase !== 'workspace') void refresh();
    }, [bound, requestedWorkspace, state, scope, refresh]);

    const view = state?.scope === scope ? state : null;
    if (view?.phase === 'workspace') return <WorkspaceEntry key={view.choice.sessionId}
        choice={view.choice} additional={view.additional} topContentInset={topContentInset} onRetry={() => void refresh()} />;
    const busy = !view || view.phase === 'loading';
    const error = view?.phase === 'error';
    return <ScrollView testID="dots-entry-view" style={{ flex: 1, backgroundColor: theme.colors.surface }}
        contentContainerStyle={{ paddingHorizontal: 24, paddingTop: 32 + topContentInset, paddingBottom: 48,
            width: '100%', maxWidth: 760, alignSelf: 'center', gap: 18 }}>
        {busy ? <View style={{ alignItems: 'center', paddingVertical: 36, gap: 16 }}>
            <ActivityIndicator color={theme.colors.textLink} />
            <Text style={{ color: theme.colors.text, fontSize: 16 }}>正在打开工作台…</Text>
        </View> : <View style={{ paddingVertical: 20, gap: 14 }}>
            <Text accessibilityRole={error ? 'alert' : 'header'} testID="dots-entry-empty-title" style={{ color: theme.colors.text, fontSize: 21, fontWeight: '600' }}>
                {error ? view.message : '工作台暂未连接助理宿主'}
            </Text>
            <Text style={{ color: theme.colors.textSecondary, lineHeight: 22 }}>
                {error
                    ? '请确认当前账号和服务器，也可以重试查找。'
                    : '宿主连接后将自动显示助理和工作进展，无需创建工作台。'}
            </Text>
        </View>}
        {!busy && <>
            <Pressable accessibilityRole="button" accessibilityLabel="重试查找工作台" testID="dots-entry-retry"
                onPress={() => void refresh()} style={{ alignItems: 'center', padding: 14, borderRadius: 10,
                    backgroundColor: '#4f46e5', minHeight: 44 }}>
                <Text style={{ color: '#fff', fontWeight: '600' }}>重试查找</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="检查账号和服务器" onPress={() => router.push('/server')}
                style={{ alignItems: 'center', padding: 12, minHeight: 44 }}><Text style={{ color: theme.colors.textSecondary }}>检查账号和服务器</Text></Pressable>
        </>}
    </ScrollView>;
}

function WorkspaceEntry({ choice, additional, topContentInset, onRetry }: { choice: DotsWorkspaceChoice; additional: DotsWorkspaceChoice[]; topContentInset: number; onRetry: () => void }) {
    const session = useSession(choice.sessionId);
    const active = useIsFocused();
    const { theme } = useUnistyles();
    if (!session || !matchesDotsWorkspace(choice, session)) return <View style={{ padding: 24, gap: 16 }}>
        <Text accessibilityRole="alert" style={{ color: theme.colors.text }}>工作台绑定已变化，请重新读取。</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="重新读取工作台" onPress={onRetry}><Text style={{ color: theme.colors.text }}>重新读取</Text></Pressable>
    </View>;
    return <DotsWorkspacePanel session={session} workspaceId={choice.workspaceId} additional={additional} active={active} topInset={topContentInset} />;
}
