import * as React from 'react';
import { Pressable, View, StyleSheet } from 'react-native';
import { Text } from './StyledText';
import { usePathname, useRouter } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { FlatSessionRow } from './FlatSessionRow';
import { toFlatSessionRow } from '@/utils/flatSessionList';
import { useIsTablet } from '@/utils/responsive';
import type { SessionRowData } from '@/sync/storage';

/** A standing assistant is a direct conversation, with no machine presence implied. */
export const DotsSessionsGroup = React.memo(({ sessions }: { sessions: readonly SessionRowData[] }) => {
    const { theme } = useUnistyles();
    const pathname = usePathname();
    const router = useRouter();
    const isTablet = useIsTablet();
    const selected = isTablet && pathname.startsWith('/session/') ? pathname.split('/')[2] : undefined;
    const count = sessions.filter(session => session.testloopDotsKind === 'dot').length;
    const workspaceCount = sessions.filter(session => session.testloopDotsKind === 'workspace').length;
    const countLabel = workspaceCount > 1 ? `${count} 个助理 · ${workspaceCount} 个工作台` : `${count} 个助理`;
    const styles = React.useMemo(() => StyleSheet.create({
        group: { marginHorizontal: 8, marginTop: 8, marginBottom: 16, overflow: 'hidden', borderRadius: 14,
            borderWidth: 1, borderColor: theme.colors.divider, backgroundColor: theme.colors.surface },
        header: { paddingHorizontal: 14, paddingVertical: 14, flexDirection: 'row', alignItems: 'center', gap: 8 },
        title: { flex: 1, color: theme.colors.text, fontSize: 13, fontWeight: '600' },
        count: { color: theme.colors.textSecondary, fontSize: 12 },
        manage: { color: theme.colors.textLink, fontSize: 12, fontWeight: '600', paddingLeft: 4 },
    }), [theme]);
    return <View testID="testloop-dots-group" style={styles.group}>
        <View style={styles.header}>
            <Ionicons name="grid-outline" size={15} color={theme.colors.textSecondary} />
            <Text accessibilityRole="header" style={styles.title}>个人助理 / Dots</Text>
            <Text style={styles.count}>{countLabel}</Text>
            {workspaceCount > 0 && (
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="管理工作台"
                    testID="testloop-dots-manage-btn"
                    onPress={() => router.push('/dots?manage=1')}
                >
                    <Text style={styles.manage}>管理</Text>
                </Pressable>
            )}
        </View>
        {sessions.map((session, index) => <FlatSessionRow key={session.id} row={toFlatSessionRow(session)}
            selected={session.id === selected} showBorder={index !== sessions.length - 1} />)}
    </View>;
});
