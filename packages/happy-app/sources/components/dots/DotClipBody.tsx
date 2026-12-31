import * as React from 'react';
import { Modal, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useUnistyles } from 'react-native-unistyles';
import { LongPressCopyable } from '../LongPressCopyable';
import { sliceMarkdownSelection } from '../markdown/markdownSelection';
import { clipActions, sessionClipActions, type ClipMenu, type ClipSource } from '@/sync/dotClip';

export const DotClipContext = React.createContext<ClipMenu | null>(null);

export function DotClipBody({ children, text, id, sessionId, kind, at }: {
    children: React.ReactNode; text: string; id?: string; sessionId: string; kind: ClipSource['kind']; at: number;
}) {
    const menu = React.useContext(DotClipContext);
    const [open, setOpen] = React.useState(false);
    const [selection, setSelection] = React.useState('');
    const { theme: { colors } } = useUnistyles();
    const pending = React.useRef<(() => void) | undefined>(undefined);
    if (!menu || !id || !text || !Number.isFinite(at)) return <>{children}</>;
    const source = { kind, id, sessionId, at: new Date(at).toISOString() };
    if (Platform.OS === 'web') return <div data-dot-clip={JSON.stringify(source)} style={{ minWidth: 0 }}>{children}</div>;
    if (Platform.OS !== 'ios') return <>{children}</>;
    return <>
        <LongPressCopyable text={text} onSelect={() => { setSelection(''); setOpen(true); }}>{children}</LongPressCopyable>
        {(open || pending.current) && <Modal visible={open} presentationStyle="pageSheet" onRequestClose={() => setOpen(false)}
            onDismiss={() => { const next = pending.current; pending.current = undefined; next?.(); }}>
            <SafeAreaProvider><SafeAreaView style={{ backgroundColor: colors.surface, flex: 1, padding: 16 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text style={{ color: colors.textSecondary }}>长按选文，拖动手柄调整范围</Text>
                    <Pressable onPress={() => setOpen(false)} hitSlop={10}><Text style={{ color: colors.textLink }}>关闭</Text></Pressable>
                </View>
                <TextInput multiline editable={false} scrollEnabled value={text} accessibilityLabel="选择消息片段"
                    style={{ flex: 1, fontSize: 17, lineHeight: 26, marginVertical: 20, color: colors.text }}
                    onSelectionChange={({ nativeEvent: { selection: { start, end } } }) => setSelection(sliceMarkdownSelection(text, start, end))} />
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center' }}>
                    {(menu.ordinary ? sessionClipActions : clipActions).map(label => <Pressable key={label} accessibilityRole="button"
                        disabled={label !== '复制' && !selection.trim()} style={{ padding: 12 }}
                        onPress={() => {
                            if (pending.current) return;
                            pending.current = () => menu.act(label, source, selection || text);
                            setOpen(false);
                        }}>
                        <Text style={{ color: selection.trim() || label === '复制' ? colors.textLink : colors.textSecondary }}>
                            {label === '复制' && !selection ? '复制全文' : label}
                        </Text>
                    </Pressable>)}
                </View>
            </SafeAreaView></SafeAreaProvider>
        </Modal>}
    </>;
}
