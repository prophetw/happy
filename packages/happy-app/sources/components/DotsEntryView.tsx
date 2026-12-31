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
import { discoverDotsWorkspaces, matchesDotsWorkspace, type DotsWorkspaceChoice } from '@/sync/testloopDotsEntry';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';

type EntryState = { scope: object } & (
    { phase: 'loading' | 'empty' | 'error' } |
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
    const scope = React.useMemo(() => ({}), [token, secret, server, auth.isAuthenticated]);
    const navigation = React.useMemo(createTestloopDotsNavigationGuard, []);
    const inFlight = React.useRef<AbortController | null>(null);
    const [state, setState] = React.useState<EntryState | null>(null);
    const subscribeDots = React.useCallback((listener: () => void) => storage.subscribe(listener), []);
    const dotsSignature = React.useSyncExternalStore(subscribeDots, () => {
        if (state?.scope === scope && state.phase === 'workspace') return '';
        const parts: string[] = [];
        for (const session of Object.values(storage.getState().sessions)) {
            const binding = readTestloopDotsMetadata(session.metadata);
            if (!binding) continue;
            parts.push([session.id, binding.kind, binding.workspaceId, session.metadataVersion].join(':'));
        }
        parts.sort();
        return parts.join('|');
    }, () => '');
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
        if (!sameAccount()) {
            setState({ scope, phase: 'error' }); return;
        }
        try {
            const result = await discoverDotsWorkspaces({
                refreshSessions: signal => sync.refreshDotsSessions(signal),
                readSessions: () => Object.values(storage.getState().sessions),
                ensureSessionReady: id => sync.ensureSessionReady(id),
                readSession: id => storage.getState().sessions[id],
                isCurrent: current, signal: controller.signal,
            });
            if (result.canceled || !current()) return;
            // Honor a verified old link without redirecting it to another host.
            const choice = requestedWorkspace
                ? result.workspaces.find(item => item.sessionId === requestedWorkspace)
                : result.workspaces.find(item => !item.archived);
            if (!choice) {
                setState({ scope, phase: result.unresolved || requestedWorkspace ? 'error' : 'empty' });
                return;
            }
            setState({ scope, phase: 'workspace', choice, additional: result.workspaces.filter(item =>
                item.sessionId !== choice.sessionId && !item.archived && item.dotCount > 0) });
        } catch {
            if (current()) setState({ scope, phase: 'error' });
        }
    }, [navigation, sameAccount, scope, requestedWorkspace]);

    useFocusEffect(React.useCallback(() => {
        navigation.update('dots-entry', true);
        void refresh();
        return () => { navigation.invalidate(); inFlight.current?.abort(); };
    }, [navigation, refresh]));

    // An initially empty directory may sync its first binding after this screen opens.
    const lastDotsSignature = React.useRef(dotsSignature);
    React.useEffect(() => {
        const previous = lastDotsSignature.current;
        lastDotsSignature.current = dotsSignature;
        if (dotsSignature === previous) return;
        const currentView = state?.scope === scope ? state : null;
        if (!currentView || currentView.phase === 'loading' || currentView.phase === 'workspace') return;
        const timer = setTimeout(() => { void refresh(); }, 150);
        return () => clearTimeout(timer);
    }, [dotsSignature, state, scope, refresh]);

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
                {error ? '暂时无法读取工作台，请检查网络后重试' : '工作台暂未连接助理宿主'}
            </Text>
            <Text style={{ color: theme.colors.textSecondary, lineHeight: 22 }}>
                {error
                    ? '请确认当前账号和服务器，也可以重试查找。'
                    : '宿主连接后将自动显示助理和工作进展，无需创建工作台。'}
            </Text>
        </View>}
        <Pressable accessibilityRole="button" accessibilityLabel="重试查找工作台" testID="dots-entry-retry"
            onPress={() => void refresh()} style={{ alignItems: 'center', padding: 14, borderRadius: 10,
                backgroundColor: '#4f46e5', minHeight: 44 }}>
            <Text style={{ color: '#fff', fontWeight: '600' }}>重试查找</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="检查账号和服务器" onPress={() => router.push('/server')}
            style={{ alignItems: 'center', padding: 12, minHeight: 44 }}><Text style={{ color: theme.colors.textSecondary }}>检查账号和服务器</Text></Pressable>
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
