import * as React from 'react';
import { Platform, Text, View, Pressable } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter, type Href } from 'expo-router';
import { useHeaderHeight } from '@/utils/responsive';
import { VoiceAssistantStatusBar } from './VoiceAssistantStatusBar';
import { useRealtimeStatus, useLocalSetting, useSettingMutable, storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { MainView } from './MainView';
import { StyleSheet } from 'react-native-unistyles';
import { t } from '@/text';
import { Ionicons } from '@expo/vector-icons';
import { Typography } from '@/constants/Typography';
import { ShortcutHintBadge, useShortcutHints } from './ShortcutHints';
import { useDormantSessionsCount } from '@/hooks/useVisibleSessionListViewData';
import { isLocalClientWeb, isLocalDotWeb, openLocalClientSetup } from '@/sync/serverConfig';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        borderStyle: 'solid',
        backgroundColor: theme.colors.groupped.background,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    topControls: {
        flexDirection: 'row',
        alignItems: 'center',
        marginHorizontal: 16,
        marginTop: 8,
        marginBottom: 4,
        gap: 8,
    },
    newSessionButton: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 10,
        paddingHorizontal: 14,
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
        gap: 8,
    },
    newSessionButtonPressed: {
        backgroundColor: theme.colors.surfacePressed,
    },
    archiveButton: {
        width: 40,
        height: 40,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    archiveButtonActive: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    shortcutTargetActive: {
        backgroundColor: theme.colors.surfacePressed,
    },
    newSessionText: {
        fontSize: 14,
        fontWeight: '500',
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    settingsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingVertical: 14,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        gap: 10,
    },
    settingsText: {
        fontSize: 14,
        fontWeight: '500',
        color: theme.colors.text,
        ...Typography.default(),
    },
    shortcutBadgeInline: {
        marginLeft: 'auto',
    },
}));

export const SidebarView = React.memo(() => {
    const styles = stylesheet;
    const safeArea = useSafeAreaInsets();
    const router = useRouter();
    const headerHeight = useHeaderHeight();
    const realtimeStatus = useRealtimeStatus();
    const simple = useLocalSetting('menuMode') === 'simple';
    const dormantCount = useDormantSessionsCount();
    const hasDormantSessions = dormantCount > 0;
    const [hideDormantSessions, setHideDormantSessions] = useSettingMutable('hideInactiveSessions');
    const { visible: shortcutHintsVisible } = useShortcutHints();

    const handleNewSession = React.useCallback(() => {
        router.navigate('/new');
    }, [router]);
    const handleDormantVisibility = React.useCallback(() => {
        const nextHidden = !hideDormantSessions;
        setHideDormantSessions(nextHidden);
        if (!nextHidden) {
            const state = storage.getState();
            if (!state.dormantDirectoryLoaded && state.dormantDirectoryHasMore) {
                void sync.loadDormantSessionsPage();
            }
        }
    }, [hideDormantSessions, setHideDormantSessions]);
    return (
        <View style={[styles.container, { paddingTop: safeArea.top + headerHeight }]}>
            <View style={styles.topControls}>
                <Pressable
                    onPress={handleNewSession}
                    style={({ pressed }) => [
                        styles.newSessionButton,
                        shortcutHintsVisible && styles.shortcutTargetActive,
                        pressed && styles.newSessionButtonPressed,
                    ]}
                >
                    <Ionicons name="create-outline" size={16} color={stylesheet.newSessionText.color} />
                    <Text style={styles.newSessionText}>{t('sidebar.newSession')}</Text>
                    <ShortcutHintBadge shortcutKey="N" style={styles.shortcutBadgeInline} />
                </Pressable>
                {hasDormantSessions && (
                    <Pressable
                        onPress={handleDormantVisibility}
                        accessibilityLabel={hideDormantSessions
                            ? t('sidebar.showSleeping', { count: dormantCount })
                            : t('sidebar.hideSleeping')}
                        accessibilityRole="button"
                        accessibilityState={{ selected: !hideDormantSessions }}
                        style={({ pressed }) => [
                            styles.archiveButton,
                            !hideDormantSessions && styles.archiveButtonActive,
                            pressed && styles.newSessionButtonPressed,
                        ]}
                    >
                        <Ionicons
                            name={hideDormantSessions ? 'moon-outline' : 'moon'}
                            size={18}
                            color={stylesheet.newSessionText.color}
                        />
                    </Pressable>
                )}
            </View>

            {realtimeStatus !== 'disconnected' && (
                <VoiceAssistantStatusBar variant="sidebar" />
            )}

            {/* Sessions list */}
            <MainView variant="sidebar" />

            {/* Settings at bottom */}
            <Pressable
                accessibilityRole="button"
                accessibilityLabel="Dots 工作台"
                testID="sidebar-dots-entry"
                onPress={() => router.push('/dots')}
                style={styles.settingsRow}
            >
                <Ionicons name="grid-outline" size={18} color={stylesheet.settingsText.color} />
                <Text style={styles.settingsText}>Dots 工作台</Text>
            </Pressable>
            {Platform.OS === 'web' && isLocalClientWeb() && (
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={isLocalDotWeb() ? '本地 Dot 与 Worker' : '本机 Worker 控制台'}
                    testID="sidebar-local-setup-entry"
                    onPress={() => isLocalDotWeb() ? window.location.assign('/local-dot') : openLocalClientSetup()}
                    style={styles.settingsRow}
                >
                    <Ionicons name="construct-outline" size={18} color={stylesheet.settingsText.color} />
                    <Text style={styles.settingsText}>{isLocalDotWeb() ? '本地 Dot 与 Worker' : '本机 Worker 控制台'}</Text>
                </Pressable>
            )}
            {!simple && Platform.OS === 'web' && (
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="下载与访问"
                    testID="sidebar-connect-mobile-entry"
                    onPress={() => router.push('/connect-mobile' as Href)}
                    style={styles.settingsRow}
                >
                    <Ionicons name="download-outline" size={18} color={stylesheet.settingsText.color} />
                    <Text style={styles.settingsText}>下载与访问</Text>
                </Pressable>
            )}
            <Pressable
                onPress={() => router.push('/settings')}
                style={[
                    styles.settingsRow,
                    shortcutHintsVisible && styles.shortcutTargetActive,
                ]}
            >
                <Ionicons name="settings-outline" size={18} color={stylesheet.settingsText.color} />
                <Text style={styles.settingsText}>{t('settings.title')}</Text>
                <ShortcutHintBadge shortcutKey="," style={styles.shortcutBadgeInline} />
            </Pressable>
        </View>
    );
});
