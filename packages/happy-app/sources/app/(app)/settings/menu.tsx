import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { ItemList } from '@/components/ItemList';
import { layout } from '@/components/layout';
import { useLocalSettingMutable } from '@/sync/storage';

const options = [
    {
        mode: 'simple',
        title: '简洁版',
        icon: 'chatbubbles-outline',
        description: '用 Dot 聊天、查看工作状态、新建会话，管理账号和设备。',
    },
    {
        mode: 'developer',
        title: '开发版',
        icon: 'code-slash-outline',
        description: '另含项目工作区、模型与派活设置、活动记录和可用的日志及诊断入口。',
    },
] as const;

export default function MenuSettingsScreen() {
    const { theme: { colors } } = useUnistyles();
    const [mode, setMode] = useLocalSettingMutable('menuMode');

    return (
        <ItemList>
            <View style={{ maxWidth: layout.maxWidth, width: '100%', alignSelf: 'center', padding: 16, gap: 12 }}>
                <Text style={{ color: colors.textSecondary, fontSize: 14 }}>选择这台设备显示的菜单</Text>
                {options.map(option => {
                    const selected = mode === option.mode;
                    return (
                        <Pressable key={option.mode} testID={`menu-mode-${option.mode}`}
                            accessibilityRole="radio" aria-checked={selected} accessibilityState={{ checked: selected }}
                            onPress={() => { if (!selected) setMode(option.mode); }}
                            style={({ pressed }) => ({
                                flexDirection: 'row', alignItems: 'flex-start', padding: 16, gap: 12,
                                borderWidth: 1.5, borderRadius: 16, opacity: pressed ? 0.7 : 1,
                                backgroundColor: selected ? colors.textLink + '12' : colors.surface,
                                borderColor: selected ? colors.textLink : colors.divider,
                            })}>
                            <Ionicons name={option.icon} size={24} color={selected ? colors.textLink : colors.textSecondary} />
                            <View style={{ flex: 1, gap: 6 }}>
                                <Text style={{ color: colors.text, fontSize: 17, lineHeight: 24, fontWeight: '600' }}>{option.title}</Text>
                                <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 22 }}>{option.description}</Text>
                            </View>
                            <Ionicons name={selected ? 'checkmark-circle' : 'ellipse-outline'} size={24}
                                color={selected ? colors.textLink : colors.textSecondary} />
                        </Pressable>
                    );
                })}
                <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 21 }}>
                    切换立即生效，随时可改。权限、派活方式和调试开关保持不变。
                </Text>
            </View>
        </ItemList>
    );
}
