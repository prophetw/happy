import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import type { Metadata } from '@/sync/storageTypes';
import type { DotDispatchOverride } from '@slopus/happy-wire';

export type CodexSpeed = NonNullable<DotDispatchOverride['speed']>;

export function speedLabel(speed?: CodexSpeed) {
    return speed === 'fast' ? '⚡ Fast' : speed === 'standard' ? '标准' : undefined;
}

export function speedReceiptLabel(receipt: NonNullable<Metadata['codexSpeed']>) {
    const confirmation = receipt.confirmed ? `确认 ${receipt.confirmed}` : '未确认';
    return `上轮选择 ${receipt.requested === 'fast' ? 'Fast' : '标准'} · 已发 ${receipt.sent} · 服务端${confirmation}`;
}

export function CodexSpeedPicker({ title, value, supported, disabled, onChange, inherit, compact }: {
    title: string;
    value?: CodexSpeed;
    supported: boolean;
    disabled?: boolean;
    onChange: (speed: CodexSpeed | undefined) => void;
    inherit?: CodexSpeed;
    compact?: boolean;
}) {
    const { theme: { colors } } = useUnistyles();
    const unavailable = !supported && (value ?? inherit) === 'fast';
    if (!supported && !unavailable) return null;
    const selected = value ?? (inherit ? undefined : 'standard');
    const choices: (CodexSpeed | undefined)[] = inherit ? [undefined, 'standard', 'fast'] : ['standard', 'fast'];
    return <View style={{ gap: 5, paddingVertical: 4 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <Text style={{ color: colors.textSecondary, fontSize: 13, marginRight: 4 }}>{title}</Text>
            {choices.map(key => {
                const label = speedLabel(key) ?? `沿用 · ${speedLabel(inherit)}`;
                const active = selected === key;
                const locked = disabled || (!supported && (key ?? inherit) === 'fast');
                return <Pressable key={key ?? 'inherit'} accessibilityRole="radio" accessibilityLabel={title + ' ' + label}
                    aria-checked={active} accessibilityState={{ checked: active, disabled: locked }} disabled={locked} onPress={() => onChange(key)}
                    style={{ backgroundColor: active ? colors.text : colors.surface, borderWidth: 1,
                        borderColor: active ? colors.text : colors.divider, opacity: locked ? 0.5 : 1,
                        paddingHorizontal: 12, minHeight: compact ? 30 : 36, borderRadius: 10, justifyContent: 'center' }}>
                    <Text style={{ color: active ? colors.surface : colors.text, fontSize: 13, fontWeight: active ? '600' : '400' }}>{label}</Text>
                </Pressable>;
            })}
            {compact && <Text style={{ color: colors.textSecondary, fontSize: 11 }}>Fast 可能多耗额度</Text>}
        </View>
        {unavailable ? <Text accessibilityRole="alert" style={{ color: colors.textDestructive, fontSize: 12 }}>
            当前模型或执行端未确认支持 Fast，请选择标准速度或更换模型。
        </Text> : !compact && <Text style={{ color: colors.textSecondary, fontSize: 12 }}>
            Fast 可能增加额度消耗，实际可用性取决于账号。
        </Text>}
    </View>;
}
