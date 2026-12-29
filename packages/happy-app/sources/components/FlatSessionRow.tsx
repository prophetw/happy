import React from 'react';
import { dotDrafts, draftPreview } from '@/sync/dotDrafts';
import { dotOpening } from '@/sync/testloopDotsNavigation';
import { ActivityIndicator, Platform, Pressable, View } from 'react-native';
import { Swipeable } from 'react-native-gesture-handler';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Avatar } from './Avatar';
import { StatusDot } from './StatusDot';
import { SessionStatusBadge } from './SessionStatusBadge';
import { SessionActionsAnchor, SessionActionsPopover } from './SessionActionsPopover';
import { SessionSelectedRail, sessionSelectedBackgroundColor } from './SessionSelectedRail';
import { SessionShortcutHintBadge } from './ShortcutHints';
import { useSessionPressHandlers } from '@/hooks/useNavigateToSession';
import { useSessionActionAlert, useSessionSleepSwipeAction } from '@/hooks/useSessionQuickActions';
import type { FlatSessionRowData } from '@/utils/flatSessionList';
import { formatSessionListTimestamp } from '@/utils/sessionListTimestamp';
import type { Theme } from '@/theme';
import { t } from '@/text';
import { RigGitLineChanges } from './RigGitLineChanges';
import { ShimmerText } from './ShimmerText';
import { resolveFlatSessionRowPresentation } from '@/utils/flatSessionRowPresentation';
import { getSessionAttentionStatus } from '@/utils/sessionListStatus';

// Roughly three quarters of the row, the proportion a chat list uses: the row
// is 10 + 61 + 10, so 60 leaves an even 10 either side of the avatar.
const noSubscription = () => () => {};
const AVATAR_SIZE = 60;
const ROW_PADDING_LEFT = 16;
const AVATAR_GAP = 12;
const TOP_RIGHT_DOT_SIZE = 20;
const TOP_RIGHT_SLOT_MIN_WIDTH = 56;
const UNREAD_DOT_CLEAR_GRACE_MS = 350;

/**
 * The single colour the flat list paints, rows and page alike, so nothing reads
 * as a card sitting on a backdrop: plain white in light, the page's own black in
 * dark. `surface` is deliberately not used — in dark it is a lifted graphite
 * meant to contrast against exactly the backdrop this variant removes.
 */
export function flatListBackgroundColor(theme: Theme): string {
    return theme.dark ? theme.colors.groupped.background : '#FFFFFF';
}

/**
 * One session in the flat home list: avatar, title, the project and worktree it
 * runs in, and its status. The row spans the full width on the page background
 * with a hairline under it, so the list reads as one continuous column rather
 * than a stack of project cards.
 */
export const FlatSessionRow = React.memo(({ row, selected, showBorder, archived }: {
    row: FlatSessionRowData;
    selected?: boolean;
    showBorder?: boolean;
    /** Retired work: the same row, faded back and drained of avatar colour. */
    archived?: boolean;
}) => {
    const { session, projectName, workspaceName } = row;
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const sessionPressHandlers = useSessionPressHandlers(session.id, !!session.testloopDotsKind);
    const draft = session.dotId ? dotDrafts.get(session.dotId, session.id) : undefined;
    const preview = React.useSyncExternalStore(draft?.subscribe ?? noSubscription,
        () => draft ? draftPreview(draft.text) : '', () => '');
    const opening = React.useSyncExternalStore(dotOpening.subscribe, () => dotOpening.target() === session.id, () => false);
    const swipeableRef = React.useRef<Swipeable | null>(null);
    const { sleepAction, busy: sleepBusy, onPress: handleSleepSwipeAction } = useSessionSleepSwipeAction(session.id);
    const swipeEnabled = Platform.OS !== 'web' && sleepAction.kind !== 'none';
    const [actionsAnchor, setActionsAnchor] = React.useState<SessionActionsAnchor | null>(null);

    const isDormant = Boolean(archived || (session.dormant ?? session.archived));
    const faded = isDormant || session.machineOffline;

    // SessionView clears the real unread state when the destination gains
    // focus. Keep only the row's visual badge around long enough for the
    // navigation transition to cover it, instead of briefly exposing the
    // timestamp underneath. Read semantics remain immediate.
    const [showUnreadDot, setShowUnreadDot] = React.useState(session.hasUnread);
    React.useEffect(() => {
        if (session.hasUnread) {
            setShowUnreadDot(true);
            return;
        }
        if (!showUnreadDot) return;

        const timeout = setTimeout(() => setShowUnreadDot(false), UNREAD_DOT_CLEAR_GRACE_MS);
        return () => clearTimeout(timeout);
    }, [session.hasUnread, showUnreadDot]);

    const presentation = resolveFlatSessionRowPresentation({
        state: session.state,
        hasUnread: showUnreadDot,
        faded,
    });
    const showStatusBadge = (Platform.OS === 'web' || Platform.OS === 'ios') && !faded && !!getSessionAttentionStatus(session.state, showUnreadDot, session.attentionKind);
    const topRightAccessibilityLabel = presentation.topRight.type === 'dot'
        ? session.state === 'input_required'
            ? t('status.inputRequired')
            : session.state === 'permission_required'
                ? t('status.permissionRequired')
                : t('status.unread')
        : undefined;

    // The same `lastActivityAt` the flat list sorts on, so the stamps run in
    // the order the rows do.
    const timestamp = React.useMemo(
        () => formatSessionListTimestamp(session.lastActivityAt),
        [session.lastActivityAt],
    );

    const handleSwipeAction = React.useCallback(() => {
        swipeableRef.current?.close();
        handleSleepSwipeAction();
    }, [handleSleepSwipeAction]);

    const handleContextMenu = React.useCallback((event: any) => {
        event.preventDefault?.();
        event.stopPropagation?.();
        setActionsAnchor({
            type: 'point',
            x: event.nativeEvent.clientX ?? event.nativeEvent.pageX ?? 0,
            y: event.nativeEvent.clientY ?? event.nativeEvent.pageY ?? 0,
        });
    }, []);

    const showActionAlert = useSessionActionAlert(session.id);
    const menuProps = Platform.OS === 'web' ? {
        onContextMenu: handleContextMenu,
    } as any : {
        onLongPress: showActionAlert,
    };

    const content = (
        <Pressable
            style={({ pressed }) => [styles.row, selected && styles.rowSelected, (pressed || opening) && { opacity: 0.6 }]}
            accessibilityState={{ busy: opening }}
            accessibilityRole={session.testloopDotsKind ? 'button' : undefined}
            accessibilityLabel={session.testloopDotsKind ? session.name : undefined}
            {...sessionPressHandlers}
            {...menuProps}
        >
            {selected && <SessionSelectedRail />}
            <View style={[styles.avatar, faded && styles.avatarFaded]}>
                <Avatar
                    bot={!!session.botId}
                    id={session.avatarId}
                    size={AVATAR_SIZE}
                    monochrome={faded}
                    flavor={session.flavor}
                    clientId={session.clientId}
                    imageUrl={session.avatarUri}
                    thumbhash={session.avatarThumbhash}
                    badgeLocation="sessionList"
                />
            </View>

            <View style={[styles.content, faded && styles.contentFaded]}>
                <View style={styles.titleRow}>
                    <View style={styles.titleContainer}>
                        {presentation.shimmerTitle ? (
                            <ShimmerText
                                text={session.name}
                                style={styles.title}
                                baseColor={theme.colors.textSecondary}
                                highlightColor={theme.colors.text}
                            />
                        ) : (
                            <Text
                                style={[
                                    styles.title,
                                    faded ? styles.titleDisconnected : styles.titleConnected,
                                ]}
                                numberOfLines={1}
                            >
                                {session.name}
                            </Text>
                        )}
                    </View>
                    {opening && <ActivityIndicator size="small" accessibilityLabel="正在打开" />}
                    {isDormant && (
                        <Ionicons
                            name="moon-outline"
                            size={14}
                            color={theme.colors.textSecondary}
                            style={{ marginLeft: 6, flexShrink: 0 }}
                        />
                    )}
                    <SessionShortcutHintBadge sessionId={session.id} style={styles.shortcutBadge} />
                    {showStatusBadge ? <SessionStatusBadge state={session.state} hasUnread={showUnreadDot} kind={session.attentionKind} /> : <View
                        style={styles.topRightStatus}
                        accessible={topRightAccessibilityLabel !== undefined}
                        accessibilityRole={topRightAccessibilityLabel ? 'text' : undefined}
                        accessibilityLabel={topRightAccessibilityLabel}
                    >
                        <Text
                            style={[
                                styles.timestamp,
                                presentation.topRight.type === 'dot' && styles.timestampHidden,
                            ]}
                            numberOfLines={1}
                            accessibilityElementsHidden={presentation.topRight.type === 'dot'}
                            importantForAccessibility={presentation.topRight.type === 'dot' ? 'no-hide-descendants' : 'auto'}
                        >
                            {timestamp}
                        </Text>
                        {presentation.topRight.type === 'dot' && (
                            <View style={styles.statusDotOverlay}>
                                <StatusDot
                                    color={presentation.topRight.color}
                                    size={TOP_RIGHT_DOT_SIZE}
                                />
                            </View>
                        )}
                    </View>}
                </View>

                <Text style={styles.project} numberOfLines={1}>
                    {preview ? '[草稿] ' + preview : projectName}
                </Text>

                <View style={styles.workspaceRow}>
                    <View style={styles.workspaceLocation}>
                        {workspaceName && (
                            <>
                                <Text style={styles.workspace} numberOfLines={1}>
                                    {workspaceName}
                                </Text>
                                <Ionicons
                                    name="git-branch-outline"
                                    size={13}
                                    color={theme.colors.textSecondary}
                                />
                            </>
                        )}
                    </View>
                    <View style={styles.workspaceMeta}>
                        {(session.hasDraft || !!preview) && (
                            <Ionicons
                                name="create-outline"
                                size={13}
                                color={theme.colors.textSecondary}
                            />
                        )}
                        {session.gitChangedFiles !== null && (
                            <RigGitLineChanges
                                changedFiles={session.gitChangedFiles}
                                countsExact={session.gitCountsExact}
                                deletions={session.gitDeletions ?? 0}
                                insertions={session.gitInsertions ?? 0}
                            />
                        )}
                    </View>
                </View>
            </View>

            {showBorder && <View style={styles.divider} />}
        </Pressable>
    );

    if (!swipeEnabled) {
        return (
            <>
                {content}
                <SessionActionsPopover
                    anchor={actionsAnchor}
                    onClose={() => setActionsAnchor(null)}
                    sessionId={session.id}
                    visible={!!actionsAnchor}
                />
            </>
        );
    }

    const swipeColor = sleepAction.kind === 'wake'
        ? '#007AFF'
        : sleepAction.kind === 'sleep' && sleepAction.disabled
            ? theme.colors.textSecondary
            : sleepAction.kind === 'sleep' && sleepAction.isRetry
                ? '#FF9500'
                : '#5856D6';
    const swipeIcon = sleepAction.icon;
    const swipeLabel = sleepAction.label;
    const renderRightActions = () => (
        <Pressable style={[styles.swipeAction, { backgroundColor: swipeColor }]} onPress={handleSwipeAction} disabled={sleepBusy}>
            <Ionicons name={swipeIcon} size={20} color="#FFFFFF" />
            <Text style={styles.swipeActionText} numberOfLines={2}>
                {swipeLabel}
            </Text>
        </Pressable>
    );

    return (
        <Swipeable
            ref={swipeableRef}
            renderRightActions={renderRightActions}
            overshootRight={false}
            enabled={!sleepBusy}
        >
            {content}
        </Swipeable>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    row: {
        flexDirection: 'row',
        // Centred, not top-aligned: the avatar sits in the middle of the three
        // text lines the way a chat list draws it, rather than hanging off the
        // title.
        alignItems: 'center',
        paddingLeft: ROW_PADDING_LEFT,
        paddingRight: 16,
        paddingVertical: 10,
        backgroundColor: flatListBackgroundColor(theme),
    },
    rowSelected: {
        backgroundColor: sessionSelectedBackgroundColor(theme),
    },
    avatar: {
        width: AVATAR_SIZE,
        height: AVATAR_SIZE,
        marginRight: AVATAR_GAP,
    },
    // Faded rows keep the exact geometry of live ones and differ only by being
    // pulled back, so the list stays one column rather than two designs.
    avatarFaded: {
        opacity: 0.5,
    },
    contentFaded: {
        opacity: 0.6,
    },
    content: {
        flex: 1,
        minWidth: 0,
    },
    titleRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    titleContainer: {
        flex: 1,
        minWidth: 0,
    },
    title: {
        fontSize: 17,
        lineHeight: 22,
        ...Typography.default('semiBold'),
    },
    titleConnected: {
        color: theme.colors.text,
    },
    titleDisconnected: {
        color: theme.colors.textSecondary,
    },
    shortcutBadge: {
        flexShrink: 0,
        marginLeft: 8,
    },
    // A fixed 56dp slot clipped "12:55 AM" in the native 216dpi capture
    // (only 75.6 backing pixels). Let the actual localized stamp size the
    // non-shrinking slot. Keep that same Text mounted while the dot is shown
    // so clearing unread status cannot resize the slot or jump the title.
    topRightStatus: {
        minWidth: TOP_RIGHT_SLOT_MIN_WIDTH,
        height: 22,
        flexShrink: 0,
        marginLeft: 8,
        alignItems: 'flex-end',
        justifyContent: 'center',
    },
    timestamp: {
        fontSize: 13,
        lineHeight: 22,
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
        textAlign: 'right',
        ...Typography.default('regular'),
    },
    timestampHidden: {
        opacity: 0,
    },
    statusDotOverlay: {
        // An intentional overlay: the timestamp owns width in normal flow;
        // the dot shares its right edge without reserving a second lane.
        position: 'absolute',
        top: 0,
        bottom: 0,
        right: 0,
        justifyContent: 'center',
    },
    project: {
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        ...Typography.default('regular'),
    },
    workspaceRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginTop: 1,
        minHeight: 18,
    },
    workspaceLocation: {
        flex: 1,
        minWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    workspace: {
        flexShrink: 1,
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.default('regular'),
    },
    workspaceMeta: {
        flexDirection: 'row',
        alignItems: 'center',
        flexShrink: 0,
        marginLeft: 'auto',
    },
    // Sits on the row itself rather than the text column, so centring the
    // avatar cannot drag it up off the row's bottom edge. Starts where the text
    // does and runs to the screen edge, the way a chat list separates rows
    // without cutting under the avatar.
    divider: {
        position: 'absolute',
        left: ROW_PADDING_LEFT + AVATAR_SIZE + AVATAR_GAP,
        right: 0,
        bottom: 0,
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
    },
    swipeAction: {
        width: 112,
        height: '100%',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.status.error,
    },
    swipeActionText: {
        marginTop: 4,
        fontSize: 12,
        color: '#FFFFFF',
        textAlign: 'center',
        ...Typography.default('semiBold'),
    },
}));
