import * as React from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useIsFocused } from '@react-navigation/native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { sessionArchiveDotsWorkspace, sessionDeleteDotsWorkspace, sessionRestoreDotsWorkspace } from '@/sync/ops';
import { storage, useSession } from '@/sync/storage';
import { DotsWorkspacePanel } from '@/components/dots/DotsWorkspaceHome';
import { sync } from '@/sync/sync';
import { getServerUrl, isLocalDotWeb } from '@/sync/serverConfig';
import { createTestloopDotsNavigationGuard } from '@/sync/testloopDotsNavigation';
import { discoverDotsWorkspaces, matchesDotsWorkspace, type DotsWorkspaceChoice } from '@/sync/testloopDotsEntry';
import { local, preferredProfile, type Local } from '@/sync/windowsDot';

type NavigationOperation = NonNullable<ReturnType<ReturnType<typeof createTestloopDotsNavigationGuard>['begin']>>;
type EntryState = { scope: object; phase: 'loading' | 'opening' | 'choices' | 'workspace' | 'empty' | 'error';
    workspaces: DotsWorkspaceChoice[]; unresolved: number };

export function DotsEntryView({ topContentInset = 0 }: { topContentInset?: number }) {
    const { theme } = useUnistyles();
    const router = useRouter();
    const { workspace: requestedWorkspace, manage } = useLocalSearchParams<{ workspace?: string; manage?: string }>();
    const auth = useAuth();
    const token = auth.credentials?.token;
    const secret = auth.credentials?.secret;
    const server = getServerUrl();
    const localDotWeb = React.useMemo(() => isLocalDotWeb(), []);
    const [localStatus, setLocalStatus] = React.useState<Local | null>(null);
    const [manageMode, setManageMode] = React.useState(manage === '1');
    const [selectedIds, setSelectedIds] = React.useState<string[]>([]);
    const [pendingAction, setPendingAction] = React.useState<{ kind: 'archive' | 'delete'; items: DotsWorkspaceChoice[] } | null>(null);
    const [actionBusy, setActionBusy] = React.useState(false);
    const [actionMsg, setActionMsg] = React.useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
    // An opaque, view-local epoch prevents the previous account's choices from rendering after a switch.
    const scope = React.useMemo(() => ({}), [token, secret, server, auth.isAuthenticated]);
    const navigation = React.useMemo(createTestloopDotsNavigationGuard, []);
    const inFlight = React.useRef<AbortController | null>(null);
    const [state, setState] = React.useState<EntryState | null>(null);
    const sameAccount = React.useCallback(() => !!token && auth.isAuthenticated
        && sync.getCredentials()?.token === token && sync.getCredentials()?.secret === secret
        && getServerUrl() === server, [token, secret, server, auth.isAuthenticated]);

    const openWorkspace = React.useCallback(async (choice: DotsWorkspaceChoice, operation: NavigationOperation,
        controller: AbortController) => {
        const current = () => operation.isCurrent() && !controller.signal.aborted && sameAccount();
        await operation.afterReady(async () => {
            if (current()) await sync.ensureSessionReady(choice.sessionId);
        }, () => {
            if (!current()) return;
            if (!matchesDotsWorkspace(choice, storage.getState().sessions[choice.sessionId]))
                throw new Error('dots_entry_binding_changed');
            setState({ scope, phase: 'workspace', workspaces: [choice], unresolved: 0 });
        });
    }, [scope, sameAccount]);

    const refresh = React.useCallback(async () => {
        const operation = navigation.begin();
        if (!operation) return;
        inFlight.current?.abort();
        const controller = new AbortController(); inFlight.current = controller;
        const current = () => operation.isCurrent() && !controller.signal.aborted && sameAccount();
        setState({ scope, phase: 'loading', workspaces: [], unresolved: 0 });
        if (!sameAccount()) {
            setState({ scope, phase: 'error', workspaces: [], unresolved: 0 }); return;
        }
        try {
            const [result, localData] = await Promise.all([
                discoverDotsWorkspaces({
                    refreshSessions: signal => sync.refreshDotsSessions(signal),
                    readSessions: () => Object.values(storage.getState().sessions),
                    ensureSessionReady: id => sync.ensureSessionReady(id),
                    readSession: id => storage.getState().sessions[id],
                    isCurrent: current, signal: controller.signal,
                }),
                localDotWeb ? local('status').catch(() => null) : Promise.resolve(null),
            ]);
            if (result.canceled || !current()) return;
            if (localDotWeb) setLocalStatus(localData as Local | null);
            const requested = result.workspaces.find(choice => choice.sessionId === requestedWorkspace);
            const shouldAutoOpen = manage !== '1' && !manageMode && (requested || (result.workspaces.length === 1 && result.unresolved === 0 && !result.workspaces[0].archived));
            if (shouldAutoOpen) {
                setState({ scope, phase: 'opening', workspaces: result.workspaces, unresolved: 0 });
                await openWorkspace(requested ?? result.workspaces[0], operation, controller);
            } else {
                setState({ scope, phase: result.workspaces.length ? 'choices' : result.unresolved ? 'error' : 'empty',
                    workspaces: result.workspaces, unresolved: result.unresolved });
            }
        } catch {
            if (current()) setState({ scope, phase: 'error', workspaces: [], unresolved: 0 });
        }
    }, [navigation, sameAccount, scope, openWorkspace, requestedWorkspace, localDotWeb]);

    useFocusEffect(React.useCallback(() => {
        navigation.update('dots-entry', true);
        void refresh();
        return () => { navigation.invalidate(); inFlight.current?.abort(); };
    }, [navigation, refresh]));

    const choose = async (choice: DotsWorkspaceChoice) => {
        const operation = navigation.begin();
        if (!operation || !sameAccount()) return;
        inFlight.current?.abort();
        const controller = new AbortController(); inFlight.current = controller;
        setState({ scope, phase: 'opening', workspaces: [choice], unresolved: 0 });
        try { await openWorkspace(choice, operation, controller); }
        catch {
            if (operation.isCurrent() && sameAccount() && !controller.signal.aborted)
                setState({ scope, phase: 'error', workspaces: [], unresolved: 0 });
        }
    };

    const view = state?.scope === scope ? state : null;
    if (view?.phase === 'workspace') return <WorkspaceEntry key={`${view.workspaces[0].workspaceId}:${view.workspaces[0].sessionId}`}
        choice={view.workspaces[0]} topContentInset={topContentInset} onRetry={() => void refresh()} />;
    const busy = !view || view.phase === 'loading' || view.phase === 'opening';
    const error = view?.phase === 'error';
    const localWorker = localStatus?.worker.status;
    const localModelReady = Boolean(localWorker && (localWorker.executors.codex.executable || preferredProfile(localWorker)));
    const localComputerReady = Boolean(localWorker?.paired && localWorker.enrollment?.state === 'approved' && localWorker.workerProcess?.running);
    const localNextStepTitle = !localModelReady
        ? '登录 Codex 并连接模型'
        : !localComputerReady
            ? '启用这台电脑并创建首个 Dot'
            : '创建首个 Dot 并开始使用';
    const currentLocalWorkspaceId = localStatus?.localHost?.workspaceId ?? null;
    const isWorkspaceCurrent = (c: DotsWorkspaceChoice) => Boolean(currentLocalWorkspaceId && c.workspaceId === currentLocalWorkspaceId);
    const isWorkspaceCleanable = (c: DotsWorkspaceChoice) => !isWorkspaceCurrent(c) && !c.active;
    const toggleSelected = (sessionId: string) => {
        setSelectedIds(prev => prev.includes(sessionId) ? prev.filter(id => id !== sessionId) : [...prev, sessionId]);
    };
    const selectAllOfflineHistorical = (list: DotsWorkspaceChoice[]) => {
        setSelectedIds(list.filter(c => isWorkspaceCleanable(c)).map(c => c.sessionId));
    };
    const runWorkspaceCleanup = async (kind: 'archive' | 'delete' | 'restore', items: DotsWorkspaceChoice[]) => {
        if (actionBusy || !items.length) return;
        setActionBusy(true);
        setActionMsg(null);
        setPendingAction(null);
        let okCount = 0;
        const failed: string[] = [];
        for (const item of items) {
            try {
                if (kind === 'archive') await sessionArchiveDotsWorkspace(item.sessionId, item.workspaceId);
                else if (kind === 'restore') await sessionRestoreDotsWorkspace(item.sessionId, item.workspaceId);
                else await sessionDeleteDotsWorkspace(item.sessionId, item.workspaceId);
                okCount++;
            } catch (err) {
                failed.push(`${item.title}（${err instanceof Error ? err.message : '操作失败'}）`);
            }
        }
        setSelectedIds([]);
        const label = kind === 'archive' ? '归档（保留云端历史）' : kind === 'restore' ? '恢复显示' : '永久删除';
        setActionMsg({
            kind: failed.length ? 'error' : 'ok',
            text: failed.length
                ? `${label}完成 ${okCount} 个，失败 ${failed.length} 个：${failed.join('；')}`
                : `已${label} ${okCount} 个工作台。${kind === 'archive' ? '刷新或重新登录后将保持隐藏，可随时在本页恢复。' : ''}`,
        });
        setActionBusy(false);
        await refresh();
    };
    const formatTime = (ts?: number) => ts && Number.isFinite(ts) ? new Date(ts).toLocaleString() : '时间未知';
    const selectedChoices = (view?.workspaces ?? []).filter(c => selectedIds.includes(c.sessionId) && isWorkspaceCleanable(c));
    return <ScrollView testID="dots-entry-view" style={{ flex: 1, backgroundColor: theme.colors.surface }}
        contentContainerStyle={{ paddingHorizontal: 24, paddingTop: 32 + topContentInset, paddingBottom: 48,
            width: '100%', maxWidth: 760, alignSelf: 'center', gap: 18 }}>
        {busy ? <View style={{ alignItems: 'center', paddingVertical: 36, gap: 16 }}>
            <ActivityIndicator color="#4f46e5" />
            <Text style={{ color: theme.colors.text, fontSize: 16 }}>{view?.phase === 'opening'
                ? '正在打开 Dots 工作台…' : '正在查找 Dots 工作台…'}</Text>
        </View> : view.phase === 'choices' ? <>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                <Text accessibilityRole="header" style={{ color: theme.colors.text, fontSize: 22, fontWeight: '600' }}>
                    {manageMode ? '管理 Dots 工作台' : '选择 Dots 工作台'}
                </Text>
                <Pressable accessibilityRole="button" testID="dots-toggle-manage-btn"
                    onPress={() => { setManageMode(v => !v); setSelectedIds([]); setPendingAction(null); }}
                    style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.divider }}>
                    <Text style={{ color: theme.colors.textLink, fontWeight: '600', fontSize: 13 }}>
                        {manageMode ? '完成管理' : '清理历史工作台'}
                    </Text>
                </Pressable>
            </View>
            {manageMode && (
                <View style={{ padding: 14, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.divider, backgroundColor: theme.colors.surfaceHigh, gap: 8 }}>
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 20 }}>
                        不会自动按主机名或离线状态删除。请核对来源、工作台 ID 与关联助理后再操作：
                        {'\n'}• 归档（移出列表）：隐藏工作台和关联助理，保留云端历史，重登后保持隐藏，可随时恢复。
                        {'\n'}• 永久删除：从服务器永久删除该离线工作台及关联 Dot 会话和消息，不可恢复。当前本机或活跃工作台不可删除。
                    </Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                        <Pressable accessibilityRole="button" testID="dots-select-offline-btn" disabled={actionBusy}
                            onPress={() => selectAllOfflineHistorical(view.workspaces)}
                            style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.divider }}>
                            <Text style={{ color: theme.colors.text, fontSize: 13 }}>勾选离线历史工作台</Text>
                        </Pressable>
                        {selectedChoices.length > 0 && (
                            <>
                                <Pressable accessibilityRole="button" testID="dots-batch-archive-btn" disabled={actionBusy}
                                    onPress={() => setPendingAction({ kind: 'archive', items: selectedChoices })}
                                    style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: '#2358bd' }}>
                                    <Text style={{ color: '#fff', fontSize: 13, fontWeight: '600' }}>批量归档（{selectedChoices.length}）</Text>
                                </Pressable>
                                <Pressable accessibilityRole="button" testID="dots-batch-delete-btn" disabled={actionBusy}
                                    onPress={() => setPendingAction({ kind: 'delete', items: selectedChoices })}
                                    style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: '#dc2626' }}>
                                    <Text style={{ color: '#fff', fontSize: 13, fontWeight: '600' }}>批量永久删除（{selectedChoices.length}）</Text>
                                </Pressable>
                                <Pressable accessibilityRole="button" onPress={() => setSelectedIds([])}
                                    style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.divider }}>
                                    <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>清空选择</Text>
                                </Pressable>
                            </>
                        )}
                    </View>
                </View>
            )}
            {!!actionMsg && (
                <Text accessibilityRole="alert" style={{ color: actionMsg.kind === 'error' ? '#dc2626' : '#166534', fontSize: 14, lineHeight: 20 }}>
                    {actionMsg.text}
                </Text>
            )}
            {pendingAction && (
                <View testID={`dots-confirm-${pendingAction.kind}`} style={{ padding: 16, borderRadius: 12, borderWidth: 1,
                    borderColor: pendingAction.kind === 'delete' ? '#dc2626' : '#2358bd', backgroundColor: theme.colors.surfaceHigh, gap: 8 }}>
                    <Text style={{ color: pendingAction.kind === 'delete' ? '#dc2626' : theme.colors.text, fontSize: 16, fontWeight: '700' }}>
                        {pendingAction.kind === 'delete'
                            ? `确认永久删除以下 ${pendingAction.items.length} 个工作台？此操作不可恢复`
                            : `确认归档并移出以下 ${pendingAction.items.length} 个工作台？`}
                    </Text>
                    {pendingAction.items.map(item => (
                        <Text key={item.sessionId} style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                            • {item.title}（ID {item.workspaceId.slice(0, 8)} · 来源 {item.host || '未知主机'} · 关联助理 {item.dotCount ?? item.dotNames.length} 个{item.dotNames.length ? `：${item.dotNames.join('、')}` : ''}）
                        </Text>
                    ))}
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                        {pendingAction.kind === 'delete'
                            ? `将同时从服务器永久删除共 ${pendingAction.items.reduce((sum, i) => sum + (i.dotCount ?? i.dotNames.length), 0)} 个关联助理对话及历史消息，仅影响当前账号。`
                            : '不会删除云端历史消息；归档后在默认列表中隐藏（重登同步生效），随时可在本页恢复显示。'}
                    </Text>
                    <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                        <Pressable accessibilityRole="button" testID="dots-confirm-submit-btn" disabled={actionBusy}
                            onPress={() => void runWorkspaceCleanup(pendingAction.kind, pendingAction.items)}
                            style={{ paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: pendingAction.kind === 'delete' ? '#dc2626' : '#2358bd' }}>
                            <Text style={{ color: '#fff', fontWeight: '600' }}>
                                {actionBusy ? '处理中…' : pendingAction.kind === 'delete' ? '确认永久删除' : '确认归档'}
                            </Text>
                        </Pressable>
                        <Pressable accessibilityRole="button" disabled={actionBusy} onPress={() => setPendingAction(null)}
                            style={{ paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, borderWidth: 1, borderColor: theme.colors.divider }}>
                            <Text style={{ color: theme.colors.text }}>取消</Text>
                        </Pressable>
                    </View>
                </View>
            )}
            {!!view.unresolved && <Text accessibilityRole="alert" style={{ color: theme.colors.textSecondary }}>部分工作台暂时无法读取，可以重试查找。</Text>}
            {view.workspaces.map(choice => {
                const isCurrentLocal = isWorkspaceCurrent(choice);
                const cleanable = isWorkspaceCleanable(choice);
                const selected = selectedIds.includes(choice.sessionId);
                const badge = isCurrentLocal ? '本机当前' : choice.active ? '活跃' : choice.archived ? '已归档' : '离线历史';
                const dotTotal = choice.dotCount ?? choice.dotNames.length;
                return (
                    <View key={choice.sessionId} style={{ padding: 18, borderWidth: 1, borderColor: selected ? '#2358bd' : theme.colors.divider, borderRadius: 14, gap: 8 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
                            <Pressable accessibilityRole="button"
                                accessibilityLabel={manageMode && cleanable ? `选择 ${choice.title}` : `打开 ${choice.title}`}
                                testID={`dots-workspace-choice-${choice.sessionId}`}
                                onPress={() => manageMode && cleanable ? toggleSelected(choice.sessionId) : void choose(choice)}
                                style={{ flex: 1, gap: 4 }}>
                                <Text style={{ color: theme.colors.text, fontSize: 17, fontWeight: '600' }}>
                                    {manageMode && cleanable ? (selected ? '☑ ' : '☐ ') : ''}{choice.title}
                                </Text>
                                <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                                    ID {choice.workspaceId.slice(0, 8)} · 来源 {choice.host || '未知主机'}{choice.path ? ` · ${choice.path}` : ''} · 最近活动 {formatTime(choice.lastActivityAt)}
                                </Text>
                                <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                                    关联助理 {dotTotal} 个{choice.dotNames.length ? `（${choice.dotNames.join('、')}）` : ''}
                                </Text>
                            </Pressable>
                            <View style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999,
                                backgroundColor: isCurrentLocal || choice.active ? '#166534' : choice.archived ? theme.colors.surfaceHigh : '#b45309' }}>
                                <Text style={{ fontSize: 11, fontWeight: '600', color: choice.archived ? theme.colors.textSecondary : '#fff' }}>{badge}</Text>
                            </View>
                        </View>
                        {manageMode ? (
                            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                <Pressable accessibilityRole="button" onPress={() => void choose(choice)}
                                    style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.divider }}>
                                    <Text style={{ color: theme.colors.text, fontSize: 13 }}>打开</Text>
                                </Pressable>
                                {choice.archived ? (
                                    <Pressable accessibilityRole="button" testID={`dots-restore-${choice.sessionId}`} disabled={actionBusy}
                                        onPress={() => void runWorkspaceCleanup('restore', [choice])}
                                        style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.divider }}>
                                        <Text style={{ color: theme.colors.textLink, fontSize: 13 }}>恢复显示</Text>
                                    </Pressable>
                                ) : cleanable ? (
                                    <Pressable accessibilityRole="button" testID={`dots-archive-${choice.sessionId}`} disabled={actionBusy}
                                        onPress={() => setPendingAction({ kind: 'archive', items: [choice] })}
                                        style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.divider }}>
                                        <Text style={{ color: theme.colors.text, fontSize: 13 }}>归档（保留历史）</Text>
                                    </Pressable>
                                ) : null}
                                {cleanable && (
                                    <Pressable accessibilityRole="button" testID={`dots-delete-${choice.sessionId}`} disabled={actionBusy}
                                        onPress={() => setPendingAction({ kind: 'delete', items: [choice] })}
                                        style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: '#dc2626' }}>
                                        <Text style={{ color: '#dc2626', fontSize: 13 }}>永久删除</Text>
                                    </Pressable>
                                )}
                                {!cleanable && (
                                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12, alignSelf: 'center' }}>
                                        {isCurrentLocal ? '当前本机工作台受保护' : '活跃工作台受保护，避免误删'}
                                    </Text>
                                )}
                            </View>
                        ) : (
                            <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>{choice.archived ? '已归档 · 查看现有工作台' : '打开工作台 →'}</Text>
                        )}
                    </View>
                );
            })}
        </> : <View style={{ paddingVertical: 20, gap: 14 }}>
            <Text accessibilityRole={error ? 'alert' : 'header'} style={{ color: theme.colors.text, fontSize: 21, fontWeight: '600' }}>
                {error
                    ? '暂时无法读取工作台，请检查网络后重试'
                    : localDotWeb
                        ? (!localModelReady ? '尚未连接模型，完成后即可创建首个 Dot' : '尚未创建本地 Dots 工作台')
                        : '当前账号尚未找到 Dots 工作台'}
            </Text>
            <Text style={{ color: theme.colors.textSecondary, lineHeight: 22 }}>
                {error
                    ? '请确认当前账号和服务器，也可以重试查找。'
                    : localDotWeb
                        ? (!localModelReady
                            ? '请先登录内置 Codex（推荐）或配置 API Key 供应商，再一键启用本机并创建你的首个 Dot。'
                            : '点击下方按钮完成本机启用并创建首个 Dot，已有步骤不会重复。')
                        : '如果还没有配置可用模型或本机执行器，可先前往配置模型供应商，或确认当前账号与服务器后重试查找。'}
            </Text>
            {!error && localDotWeb && (
                <View style={{ gap: 10, marginTop: 4 }}>
                    <Pressable
                        accessibilityRole="button"
                        testID="dots-entry-local-setup-primary"
                        onPress={() => window.location.assign('/local-dot')}
                        style={{ alignItems: 'center', padding: 15, borderRadius: 12, backgroundColor: '#2358bd', minHeight: 46 }}
                    >
                        <Text style={{ color: '#fff', fontSize: 16, fontWeight: '600' }}>{localNextStepTitle}</Text>
                    </Pressable>
                    <Pressable
                        accessibilityRole="button"
                        testID="dots-entry-providers-btn"
                        onPress={() => router.push('/settings/providers')}
                        style={{ alignItems: 'center', padding: 13, borderRadius: 10, borderWidth: 1, borderColor: theme.colors.divider, minHeight: 44 }}
                    >
                        <Text style={{ color: theme.colors.text, fontWeight: '600' }}>配置大模型供应商 / API Key</Text>
                    </Pressable>
                </View>
            )}
            {!error && !localDotWeb && (
                <Pressable
                    accessibilityRole="button"
                    testID="dots-entry-providers-btn"
                    onPress={() => router.push('/settings/providers')}
                    style={{ alignItems: 'center', padding: 14, borderRadius: 10, borderWidth: 1, borderColor: theme.colors.divider, minHeight: 44 }}
                >
                    <Text style={{ color: theme.colors.text, fontWeight: '600' }}>配置大模型供应商 / API Key</Text>
                </Pressable>
            )}
        </View>}
        <Pressable accessibilityRole="button" accessibilityLabel="重试查找工作台" testID="dots-entry-retry"
            onPress={() => void refresh()} style={{ alignItems: 'center', padding: 14, borderRadius: 10,
                backgroundColor: (!error && localDotWeb) ? theme.colors.surfaceHigh : '#4f46e5',
                borderWidth: (!error && localDotWeb) ? 1 : 0, borderColor: theme.colors.divider, minHeight: 44 }}>
            <Text style={{ color: (!error && localDotWeb) ? theme.colors.text : '#fff', fontWeight: '600' }}>重试查找</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="检查账号和服务器" onPress={() => router.push('/server')}
            style={{ alignItems: 'center', padding: 12, minHeight: 44 }}><Text style={{ color: theme.colors.textSecondary }}>检查账号和服务器</Text></Pressable>
    </ScrollView>;
}

function WorkspaceEntry({ choice, topContentInset, onRetry }: { choice: DotsWorkspaceChoice; topContentInset: number; onRetry: () => void }) {
    const session = useSession(choice.sessionId);
    const active = useIsFocused();
    const { theme } = useUnistyles();
    if (!session || !matchesDotsWorkspace(choice, session)) return <View style={{ padding: 24, gap: 16 }}>
        <Text accessibilityRole="alert" style={{ color: theme.colors.text }}>工作台绑定已变化，请重新读取。</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="重新读取工作台" onPress={onRetry}><Text style={{ color: theme.colors.text }}>重新读取</Text></Pressable>
    </View>;
    return <DotsWorkspacePanel session={session} workspaceId={choice.workspaceId} active={active} topInset={topContentInset} />;
}
