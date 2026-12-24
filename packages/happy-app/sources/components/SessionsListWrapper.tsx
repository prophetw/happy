import * as React from 'react';
import { Pressable, Text, View, ActivityIndicator, NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { sync } from '@/sync/sync';
import { SessionsList } from './SessionsList';
import { EmptyMainScreen } from './EmptyMainScreen';
import { ProjectHomeList } from './ProjectHomeList';
import { useDormantSessionsCount, useVisibleSessionListViewData } from '@/hooks/useVisibleSessionListViewData';
import { SessionReadError } from './SessionReadError';
import { storage, useAllMachines, useSetting, useSettingMutable } from '@/sync/storage';
import { collectMachineChoices } from '@/sync/machineChoices';
import { LinkComputerChecklist } from './onboarding/LinkComputer';
import { resolveHomeEmptyState } from './onboarding/firstRunOnboarding';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
    },
    loadingContainerWrapper: {
        flex: 1,
        flexBasis: 0,
        flexGrow: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    loadingContainer: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingBottom: 32,
    },
    emptyStateContainer: {
        flex: 1,
        flexBasis: 0,
        flexGrow: 1,
        flexDirection: 'column',
        backgroundColor: theme.colors.groupped.background,
    },
    emptyStateContentContainer: {
        flex: 1,
        flexBasis: 0,
        flexGrow: 1,
    },
}));

export const SessionsListWrapper = React.memo(({
    topContentInset = 0,
    scrollIndicatorTopInset = 0,
    bottomContentInset = 128,
    onScroll,
}: {
    topContentInset?: number;
    scrollIndicatorTopInset?: number;
    bottomContentInset?: number;
    onScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
}) => {
    const { theme } = useUnistyles();
    const sessionListViewData = useVisibleSessionListViewData();
    const dormantCount = useDormantSessionsCount();
    const hasArchivedSessions = dormantCount > 0;
    const machines = useAllMachines({ includeOffline: true });
    const machineChoices = React.useMemo(() => collectMachineChoices(machines), [machines]);
    const onlineMachineCount = machineChoices.filter((machine) => machine.online).length;
    const [, setHideArchivedSessions] = useSettingMutable('hideInactiveSessions');
    // The activity-sorted chat list is the default; the project hierarchy —
    // project, then checkout, with chats as tabs — is the other layout.
    const groupByProject = useSetting('sessionListGrouping') === 'project';
    const styles = stylesheet;

    const directory = storage(state => state.machineDirectory);
    const readError = storage(state => state.sessionsReadError);
    // Never fall through to EmptyMainScreen's installation instructions during discovery.
    if (!sessionListViewData?.length && !machines.length && (directory !== 'ready' || hasArchivedSessions)) {
        const loading = directory === 'loading' && !readError;
        return <View style={[styles.loadingContainer, { paddingHorizontal: 24, paddingTop: topContentInset }]}>
            {loading && <ActivityIndicator color={theme.colors.textSecondary} />}
            <Text accessibilityLiveRegion="polite" style={{ textAlign: 'center', color: theme.colors.textSecondary }}>
                {loading ? '正在同步电脑和会话…' : directory === 'unauthorized' ? '无法验证登录状态，请检查服务器和账号。'
                    : directory === 'ready' ? '当前没有可用的电脑。' : '暂时无法同步电脑和会话，请检查网络连接。'}
            </Text>
            {!loading && <Pressable accessibilityRole="button" style={{ padding: 14 }}
                onPress={() => { void sync.refreshMachines(); void sync.refreshSessions(); }}>
                <Text style={{ color: theme.colors.textLink }}>重新同步</Text>
            </Pressable>}
            {hasArchivedSessions && <Pressable accessibilityRole="button" style={{ padding: 14 }} onPress={() => setHideArchivedSessions(false)}>
                <Text style={{ color: theme.colors.textLink }}>显示休眠会话</Text>
            </Pressable>}
        </View>;
    }
    if (readError && !sessionListViewData?.length) {
        return <View style={styles.loadingContainer}><SessionReadError /></View>;
    }
    if (sessionListViewData === null) {
        return (
            <View style={styles.container}>
                <View style={[styles.loadingContainerWrapper, { paddingTop: topContentInset }]}>
                    <View style={styles.loadingContainer}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                </View>
            </View>
        );
    }

    const emptyState = resolveHomeEmptyState({
        visibleSessionCount: sessionListViewData.length,
        hasArchivedSessions,
        machineCount: machineChoices.length,
        onlineMachineCount,
    });

    // Every linked computer is offline and there is nothing to list: the
    // checklist that got the first computer linked, now about getting it
    // running again. On phones the no-machine case never reaches here (the
    // home route shows the first-run screen); web and desktop keep their own.
    if (emptyState === 'offline') {
        return (
            <View style={styles.container}>
                <View style={styles.emptyStateContainer}>
                    <View style={[styles.emptyStateContentContainer, { paddingTop: topContentInset, paddingBottom: bottomContentInset }]}>
                        <LinkComputerChecklist
                            dormantCount={dormantCount}
                            onShowArchived={hasArchivedSessions ? () => setHideArchivedSessions(false) : undefined}
                        />
                    </View>
                </View>
            </View>
        );
    }

    if (emptyState === 'link' || emptyState === 'no-sessions') {
        return (
            <View style={styles.container}>
                <View style={styles.emptyStateContainer}>
                    <View style={[styles.emptyStateContentContainer, { paddingTop: topContentInset, paddingBottom: bottomContentInset }]}>
                        <EmptyMainScreen
                            hasArchivedSessions={hasArchivedSessions}
                            dormantCount={dormantCount}
                            onShowArchived={() => setHideArchivedSessions(false)}
                        />
                    </View>
                </View>
            </View>
        );
    }

    if (groupByProject) {
        return (
            <View style={styles.container}>
                <ProjectHomeList
                    topContentInset={topContentInset}
                    scrollIndicatorTopInset={scrollIndicatorTopInset}
                    bottomContentInset={bottomContentInset}
                    onScroll={onScroll}
                />
            </View>
        );
    }

    return (
        <View style={styles.container}>
            <SessionsList
                topContentInset={topContentInset}
                scrollIndicatorTopInset={scrollIndicatorTopInset}
                bottomContentInset={bottomContentInset}
                onScroll={onScroll}
            />
        </View>
    );
});
