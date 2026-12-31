import * as React from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';

export type AgentModelVisibilityItem = {
    key: string;
    label: string;
};

const styles = StyleSheet.create({
    container: {
        borderWidth: 1,
        borderRadius: 10,
        overflow: 'hidden',
    },
    header: {
        minHeight: 44,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
    headerTitle: {
        fontSize: 15,
        lineHeight: 20,
        fontWeight: '600',
    },
    counts: {
        flex: 1,
        minWidth: 0,
        textAlign: 'right',
        fontSize: 13,
        lineHeight: 18,
    },
    list: {
        borderTopWidth: StyleSheet.hairlineWidth,
    },
    row: {
        minHeight: 44,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
    checkbox: {
        width: 24,
        height: 24,
        borderRadius: 7,
        borderWidth: 2,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
    },
    label: {
        flex: 1,
        minWidth: 0,
        fontSize: 15,
        lineHeight: 20,
    },
    labelSelected: {
        fontWeight: '600',
    },
    divider: {
        height: StyleSheet.hairlineWidth,
        marginLeft: 46,
    },
    empty: {
        minHeight: 44,
        justifyContent: 'center',
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
});

export function AgentModelVisibility({
    items,
    hidden,
    disabled = false,
    expanded,
    onExpandedChange,
    onVisibilityChange,
}: {
    items: readonly AgentModelVisibilityItem[];
    hidden: ReadonlySet<string>;
    disabled?: boolean;
    expanded: boolean;
    onExpandedChange: (expanded: boolean) => void;
    onVisibilityChange: (item: AgentModelVisibilityItem, visible: boolean) => void;
}) {
    const { theme } = useUnistyles();
    const { colors } = theme;
    const hiddenCount = items.reduce((count, item) => count + (hidden.has(item.key) ? 1 : 0), 0);
    const visibleCount = items.length - hiddenCount;
    return (
        <View style={[styles.container, { borderColor: colors.divider, backgroundColor: colors.surface }]}>
            <Pressable
                testID="agent-model-visibility-toggle"
                accessibilityRole="button"
                accessibilityLabel={`模型可见性，可见 ${visibleCount} 个，已隐藏 ${hiddenCount} 个`}
                accessibilityHint={expanded ? '收起模型列表' : '展开模型列表'}
                accessibilityState={{ expanded, disabled }}
                aria-expanded={expanded}
                disabled={disabled}
                onPress={() => onExpandedChange(!expanded)}
                style={({ pressed }) => [
                    styles.header,
                    pressed && { backgroundColor: colors.surfacePressedOverlay },
                ]}
            >
                <Text style={[styles.headerTitle, { color: colors.text }]}>模型可见性</Text>
                <Text
                    style={[styles.counts, { color: colors.textSecondary }]}
                    numberOfLines={1}
                >
                    可见 {visibleCount} · 已隐藏 {hiddenCount}
                </Text>
                <Ionicons
                    name={expanded ? 'chevron-up' : 'chevron-down'}
                    size={18}
                    color={colors.textSecondary}
                />
            </Pressable>
            {expanded && (
                <View
                    testID="agent-model-visibility-list"
                    style={[styles.list, { borderTopColor: colors.divider }]}
                >
                    {items.length === 0 ? (
                        <View style={styles.empty}>
                            <Text style={[styles.label, { color: colors.textSecondary }]}>暂无可设置的模型</Text>
                        </View>
                    ) : items.map((item, index) => {
                        const visible = !hidden.has(item.key);
                        const label = item.label === item.key ? item.label : `${item.label}（${item.key}）`;
                        return (
                            <React.Fragment key={item.key}>
                                {index > 0 && <View style={[styles.divider, { backgroundColor: colors.divider }]} />}
                                <Pressable
                                    testID={`agent-model-visibility-${item.key}`}
                                    accessibilityRole="checkbox"
                                    accessibilityLabel={label}
                                    accessibilityState={{ checked: visible, disabled }}
                                    aria-checked={visible}
                                    disabled={disabled}
                                    onPress={() => onVisibilityChange(item, !visible)}
                                    {...(Platform.OS === 'web' ? {
                                        onKeyDown: (event: { key?: string; preventDefault?: () => void }) => {
                                            if (event.key !== ' ' && event.key !== 'Spacebar') return;
                                            event.preventDefault?.();
                                            if (!disabled) onVisibilityChange(item, !visible);
                                        },
                                    } : {})}
                                    style={({ pressed }) => [
                                        styles.row,
                                        pressed && { backgroundColor: colors.surfacePressedOverlay },
                                    ]}
                                >
                                    <View
                                        style={[
                                            styles.checkbox,
                                            visible
                                                ? { backgroundColor: colors.radio.active, borderColor: colors.radio.active }
                                                : { backgroundColor: 'transparent', borderColor: colors.textSecondary },
                                        ]}
                                    >
                                        {visible && <Ionicons name="checkmark" size={16} color="#FFFFFF" />}
                                    </View>
                                    <Text
                                        numberOfLines={2}
                                        style={[styles.label, { color: colors.text }, visible && styles.labelSelected]}
                                    >
                                        {item.label}
                                    </Text>
                                </Pressable>
                            </React.Fragment>
                        );
                    })}
                </View>
            )}
        </View>
    );
}
