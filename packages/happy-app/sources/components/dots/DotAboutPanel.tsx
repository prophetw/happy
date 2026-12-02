import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import type { TestloopDot } from '@/sync/testloopDots';
import { DotAvatar } from './DotAvatar';
import { dotPanelColors } from './dotPanelColors';

const executorNames: Record<string, string> = {
    codex: 'Codex',
    claude: 'Claude Code',
    codebuddy: 'CodeBuddy',
    agy: 'Antigravity',
};

export function DotAboutPanel({ dot, onEdit }: { dot: TestloopDot; onEdit?: () => void }) {
    const { theme } = useUnistyles();
    const { colors } = theme;
    const [expanded, setExpanded] = React.useState(false);
    const instruction = dot.instruction ?? '';
    const preview = Array.from(instruction.split('\n').slice(0, 6).join('\n')).slice(0, 136).join('');
    const canExpand = preview !== instruction;
    const dispatch = dot.dispatchDefaults;
    const heading = { color: colors.text, fontSize: 17, fontWeight: '600' as const };
    const muted = { color: dotPanelColors(theme).secondary, fontSize: 13, lineHeight: 21 };
    const control = { minHeight: 44, alignSelf: 'flex-start' as const, justifyContent: 'center' as const };

    return <View testID="dot-about-panel" style={{ gap: 18, paddingHorizontal: 8, paddingTop: 9, paddingBottom: 22 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingBottom: 17, borderBottomWidth: 1, borderBottomColor: colors.divider }}>
            <DotAvatar name={dot.name} />
            <Text accessibilityRole="header" style={{ flex: 1, minWidth: 0, color: colors.text, fontSize: 23,
                lineHeight: 30, fontWeight: '600' }}>{dot.name}</Text>
        </View>
        <View style={{ gap: 6 }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Text accessibilityRole="header" style={heading}>职责</Text>
                {onEdit && <Pressable accessibilityRole="button" accessibilityLabel="编辑职责" onPress={onEdit}
                    style={[control, { backgroundColor: colors.surfaceHigh, borderRadius: 8, paddingHorizontal: 12 }]}>
                    <Text style={{ color: colors.text, fontSize: 13 }}>编辑职责</Text>
                </Pressable>}
            </View>
            {instruction.trim() ? <>
                <Text testID="dot-about-instruction" selectable style={{ color: colors.text, fontSize: 15, lineHeight: 25 }}>
                    {expanded || !canExpand ? instruction : `${preview.trimEnd()}…`}
                </Text>
                {canExpand && <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
                    accessibilityLabel={expanded ? '收起职责' : '展开完整职责'} onPress={() => setExpanded(value => !value)} style={control}>
                    <Text style={{ color: colors.text, fontSize: 13, textDecorationLine: 'underline' }}>{expanded ? '收起职责' : '展开完整职责'}</Text>
                </Pressable>}
            </> : <Text style={muted}>尚未设置职责。</Text>}
        </View>
        <View style={{ gap: 9, paddingTop: 16, borderTopWidth: 1, borderTopColor: colors.divider }}>
            <Text accessibilityRole="header" style={heading}>派活默认值</Text>
            {dispatch ? <>
                <View style={{ gap: 2 }}>
                    <Text style={muted}>已配置的执行器</Text>
                    <Text style={{ color: colors.text, fontSize: 14, lineHeight: 22 }}>
                        {Object.hasOwn(executorNames, dispatch.agent) ? executorNames[dispatch.agent] : dispatch.agent}
                    </Text>
                </View>
                <View style={{ gap: 2 }}>
                    <Text style={muted}>模型</Text>
                    <Text style={{ color: colors.text, fontSize: 14, lineHeight: 22 }}>{dispatch.model ?? '使用执行器默认模型'}</Text>
                </View>
            </> : <Text style={muted}>未单独配置，派活时使用执行端默认值。</Text>}
        </View>
    </View>;
}
