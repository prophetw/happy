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
export const DotsSessionsGroup = React.memo(({ sessions }: { sessions?: readonly SessionRowData[] }) => {
    const { theme } = useUnistyles();
    const pathname = usePathname();
    const isTablet = useIsTablet();
    const selected = isTablet && pathname.startsWith('/session/') ? pathname.split('/')[2] : undefined;
    const router = useRouter();
    const dots = sessions?.filter(session => session.testloopDotsKind === 'dot');
    const styles = React.useMemo(() => StyleSheet.create({
        group: { marginHorizontal: 8, marginTop: 8, marginBottom: 16, overflow: 'hidden', borderRadius: 14,
            borderWidth: 1, borderColor: theme.colors.divider, backgroundColor: theme.colors.surface },
        header: { paddingLeft: 14, paddingRight: 6, minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 8 },
        title: { flex: 1, color: theme.colors.text, fontSize: 13, fontWeight: '600' },
        entry: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 6, minHeight: 44, gap: 2 },
        link: { color: theme.colors.textLink, fontSize: 13, fontWeight: '500' },
        count: { color: theme.colors.textSecondary, fontSize: 12 },
    }), [theme]);
    return <View testID="testloop-dots-group" style={styles.group}>
        <View style={styles.header}>
            <Ionicons name="grid-outline" size={15} color={theme.colors.textSecondary} />
            <Text accessibilityRole="header" style={styles.title}>个人助理 / Dots</Text>
            {dots && <Text style={styles.count}>{`${dots.length} 个助理`}</Text>}
            <Pressable testID="dots-workspace-entry" accessibilityRole="button" accessibilityLabel="工作台"
                onPress={() => router.navigate('/dots')} style={({ pressed }) => [styles.entry, pressed && { opacity: 0.6 }]}>
                <Text style={styles.link}>工作台</Text>
                <Ionicons name="chevron-forward" size={14} color={theme.colors.textLink} />
            </Pressable>
        </View>
        {dots?.map((session, index) => <FlatSessionRow key={session.id} row={toFlatSessionRow(session)}
            selected={session.id === selected} showBorder={index !== dots.length - 1} />)}
    </View>;
});
