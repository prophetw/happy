import * as React from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { noteTags } from '@/sync/dotPlans';
import type { DotTodoScope } from '@/sync/dotTodos';

export function TagChip({ name, label, onPress, active, suffix = '' }: {
    name: string; label?: string; onPress?: () => void; active?: boolean; suffix?: string;
}) {
    const { theme: { colors } } = useUnistyles();
    const text = <Text numberOfLines={1} style={{ color: active ? colors.textLink : colors.text, fontSize: 13,
        paddingHorizontal: 10, lineHeight: 30, borderRadius: 12, overflow: 'hidden',
        backgroundColor: active ? colors.surfaceSelected : colors.surfaceHigh }}>#{name}{suffix}</Text>;
    return onPress ? <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
        style={{ maxWidth: '100%' }}>{text}</Pressable> : text;
}

export function NoteTags({ scope, tags = [], onChange }: {
    scope: DotTodoScope; tags?: string[]; onChange: (tags: string[]) => void;
}) {
    const { theme: { colors } } = useUnistyles();
    const [names, setNames] = React.useState<string[]>([]);
    const [input, setInput] = React.useState('');
    const [failed, setFailed] = React.useState(false);
    React.useEffect(() => {
        let current = true;
        setNames([]);
        setFailed(false);
        noteTags(scope).then(values => { if (current) setNames(values); }, () => { if (current) setFailed(true); });
        return () => { current = false; };
    }, [scope]);
    const name = input.trim().normalize('NFC').replace(/^[#＃\s]+/u, '');
    const key = name.toLowerCase();
    const has = (value: string) => tags.some(tag => tag.toLowerCase() === value.toLowerCase());
    const add = (value: string) => {
        if (!value || tags.length >= 32) return;
        if (!has(value)) onChange([...tags, names.find(tag => tag.toLowerCase() === value.toLowerCase()) ?? value]);
        setInput('');
    };
    const suggestions = names.filter(t => !has(t) && t.toLowerCase().includes(key)).slice(0, 6);
    return <View style={{ gap: 6 }}>
        {!!tags.length && <ScrollView horizontal keyboardShouldPersistTaps="handled" style={{ flexGrow: 0 }}
            contentContainerStyle={{ gap: 6 }}>
            {tags.map(tag => <TagChip key={tag} name={tag} suffix=" ×" label={'移除标签 ' + tag}
                onPress={() => onChange(tags.filter(t => t !== tag))} />)}
        </ScrollView>}
        {tags.length >= 32 ? <Text style={{ color: colors.textSecondary }}>最多 32 个标签</Text> :
            <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                <TextInput accessibilityLabel="随记标签" placeholder="添加标签，按回车确认" maxLength={48}
                    style={{ flex: 1, color: colors.text, minHeight: 36, paddingHorizontal: 8, borderRadius: 8, backgroundColor: colors.surfaceHigh }}
                    placeholderTextColor={colors.textSecondary} autoCapitalize="none" autoCorrect={false} value={input}
                    onChangeText={setInput} onSubmitEditing={() => add(name)} blurOnSubmit={false} />
                <Pressable accessibilityRole="button" accessibilityLabel="添加标签" disabled={!name}
                    onPress={() => add(name)} hitSlop={6}>
                    <Text style={{ color: name ? colors.textLink : colors.textSecondary }}>添加</Text>
                </Pressable>
            </View>}
        {failed && <Text style={{ color: colors.textSecondary }}>标签联想暂不可用</Text>}
        {!!key && !!suggestions.length && tags.length < 32 && <ScrollView horizontal keyboardShouldPersistTaps="handled"
            style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 6 }}>
            {suggestions.map(t => <TagChip key={t} name={t} label={'使用标签 ' + t} onPress={() => add(t)} />)}
        </ScrollView>}
    </View>;
}
