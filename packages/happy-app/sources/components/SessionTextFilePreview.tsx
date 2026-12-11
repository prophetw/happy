import * as React from 'react';
import { ActivityIndicator, FlatList, Platform, ScrollView, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { loadSessionFilePreview } from '@/sync/sessionFilePreview';

const lineHeight = 24;
const messages = {
    missing: '找不到文件',
    denied: '没有权限预览此文件',
    unavailable: '文件预览不可用，请检查会话或执行机是否在线',
    expired: '预览链接已失效，请返回会话重新打开',
};

export function SessionTextFilePreview({ sessionId, previewId }: { sessionId: string; previewId: string }) {
    const { theme } = useUnistyles();
    const [result, setResult] = React.useState<Awaited<ReturnType<typeof loadSessionFilePreview>>>();
    React.useEffect(() => {
        let active = true;
        loadSessionFilePreview(sessionId, previewId).then(
            value => { if (active) setResult(value); },
            () => { if (active) setResult({ ok: false, status: 'unavailable' }); },
        );
        return () => { active = false; };
    }, [sessionId, previewId]);
    const [width, setWidth] = React.useState(0);
    const lines = React.useMemo(() => result?.ok ? result.text.split(/\r\n|\r|\n/) : [], [result]);
    const contentWidth = React.useMemo(() => Math.max(width, 90 + 14 * lines.reduce(
        (longest, line) => Math.max(longest, line.length + 3 * (line.match(/\t/g)?.length ?? 0)), 0)), [width, lines]);

    if (!result) return <ActivityIndicator style={{ flex: 1 }} />;
    if (!result.ok) return <Text accessibilityLiveRegion="polite" style={{ padding: 16, color: theme.colors.text }}>{messages[result.status]}</Text>;
    const target = result.line !== null && result.line > 0 && result.line <= lines.length ? result.line : null;
    return <View onLayout={event => setWidth(event.nativeEvent.layout.width)} style={{ flex: 1, backgroundColor: theme.colors.surface }}>
        <Text style={{ padding: 12, color: theme.colors.textSecondary, ...Typography.mono() }}>
            {result.name}{target !== null ? ` · 第 ${target} 行` : ''}
        </Text>
        {result.line !== null && target === null && <Text accessibilityLiveRegion="polite" style={{ paddingHorizontal: 12, color: theme.colors.text }}>
            {`第 ${result.line} 行超出文件范围（共 ${lines.length} 行）`}
        </Text>}
        <ScrollView horizontal style={{ flex: 1 }} contentContainerStyle={{ width: contentWidth }}>
            <FlatList
                style={{ flex: 1 }}
                data={lines}
                keyExtractor={(_, index) => String(index)}
                initialScrollIndex={target === null ? undefined : Math.max(0, target - 4)}
                getItemLayout={(_, index) => ({ index, length: lineHeight, offset: lineHeight * index })}
                renderItem={({ item, index }) => (
                    <View testID={index + 1 === target ? 'file-preview-target-line' : undefined}
                        style={{ height: lineHeight, flexDirection: 'row', paddingHorizontal: 12,
                            backgroundColor: index + 1 === target ? theme.colors.surfaceHigh : undefined }}>
                        <Text style={{ minWidth: 58, lineHeight, color: theme.colors.textSecondary, ...Typography.mono() }}>{index + 1}</Text>
                        <Text selectable numberOfLines={1} style={{ lineHeight, fontSize: 14, color: theme.colors.text, ...Typography.mono(),
                            ...(Platform.OS === 'web' ? { whiteSpace: 'pre', tabSize: 4 } as const : undefined) }}>{item}</Text>
                    </View>
                )}
            />
        </ScrollView>
    </View>;
}
