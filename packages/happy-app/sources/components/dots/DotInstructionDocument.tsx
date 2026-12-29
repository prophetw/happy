import * as React from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { usePreventRemove } from '@react-navigation/native';
import { useUnistyles } from 'react-native-unistyles';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { DotDocumentInput } from './DotDocumentInput';
import { dotPanelColors } from './dotPanelColors';

type Edit = {
    testID: string;
    label: string;
    text: string;
    original: string;
    limit: number;
    error?: string;
    blocked: boolean;
    onChange: (value: string) => void;
    onSave: () => void;
    checkReceipt?: () => void;
    rebase?: () => void;
};

export function DotInstructionDocument({ title, scope, saved, edit, onEdit, onClose, editLabel, blocked }: {
    title: string;
    scope: string;
    saved: string;
    edit?: Edit;
    onEdit?: () => void;
    onClose: () => void;
    editLabel: string;
    blocked?: boolean;
}) {
    const { theme } = useUnistyles();
    const { colors } = theme;
    const ink = dotPanelColors(theme);
    const { width, height } = useWindowDimensions();
    const full = width < 720 || height < 540;
    const [mode, setMode] = React.useState<'write' | 'preview' | 'saved'>('write');
    const [confirm, setConfirm] = React.useState(false);
    const dirty = !!edit && edit.text !== edit.original;
    const pending = !!edit?.checkReceipt;
    const close = React.useCallback(() => {
        if (pending) return;
        if (dirty) setConfirm(true);
        else onClose();
    }, [dirty, pending, onClose]);
    usePreventRemove(dirty || pending, close);
    React.useEffect(() => {
        if (Platform.OS !== 'web' || typeof window === 'undefined') return;
        const leave = (event: BeforeUnloadEvent) => {
            if (!dirty && !pending) return;
            event.preventDefault();
            event.returnValue = true;
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            close();
        };
        window.addEventListener('beforeunload', leave);
        window.addEventListener('keydown', escape, true);
        return () => {
            window.removeEventListener('beforeunload', leave);
            window.removeEventListener('keydown', escape, true);
        };
    }, [dirty, pending, close]);

    const action = (label: string, press: () => void, name = label, disabled = false, selected = false) =>
        <Pressable accessibilityRole="button" accessibilityLabel={name} onPress={press} disabled={disabled}
            accessibilityState={{ disabled, selected }} style={{ minHeight: 42, minWidth: 44, paddingHorizontal: 8,
                alignItems: 'center', justifyContent: 'center', opacity: disabled ? 0.45 : 1,
                borderRadius: 9, backgroundColor: selected ? colors.surfaceSelected : undefined }}>
            <Text style={{ fontWeight: '600', color: colors.textLink, fontSize: 14 }}>{label}</Text>
        </Pressable>;
    const row = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 4 };
    const muted = { color: ink.secondary, fontSize: 13, lineHeight: 20 };
    const markdown = edit && mode === 'preview' ? edit.text : saved;
    return <Modal visible transparent animationType="fade" onRequestClose={close}>
        <SafeAreaProvider>
            <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                style={{ flex: 1, backgroundColor: full ? colors.surface : '#00000066' }}>
                <SafeAreaView style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                    <View accessibilityViewIsModal testID="dot-instruction-document"
                        style={{ width: '100%', height: full ? '100%' : '90%', maxHeight: full ? undefined : 900,
                            maxWidth: full ? undefined : 820, padding: full ? 12 : 24, gap: 8,
                            backgroundColor: colors.surface, borderRadius: full ? 0 : 18 }}>
                        <View style={row}>
                            {action(edit ? '取消' : '关闭', close, edit ? '取消' : '关闭全文', pending)}
                            <Text accessibilityRole="header" numberOfLines={1} style={{ flex: 1, textAlign: 'center',
                                fontSize: 17, color: colors.text, fontWeight: '600' }}>{title}</Text>
                            {edit ? edit.checkReceipt ? action('核对', edit.checkReceipt, '核对保存结果')
                                : action('保存', edit.onSave, '保存' + edit.label, edit.blocked || confirm, true)
                                : onEdit ? action('编辑', onEdit, editLabel, blocked) : <View style={{ width: 44 }} />}
                        </View>
                        <Text style={muted}>{scope}</Text>
                        {edit && <View style={row}>
                            {action('编辑', () => setMode('write'), '编辑原文', false, mode === 'write')}
                            {action('预览', () => setMode('preview'), 'Markdown 预览', false, mode === 'preview')}
                            {edit.rebase && action('已保存', () => setMode('saved'), '查看冲突原文', false, mode === 'saved')}
                            <Text style={[muted, { flex: 1, textAlign: 'right' }]}>{edit.text.length} / {edit.limit}</Text>
                        </View>}
                        {edit?.error && <Text accessibilityRole="alert" style={[muted, { color: ink.failure }]}>{edit.error}</Text>}
                        {pending && <Text style={muted}>正在等待宿主确认保存。</Text>}
                        {edit?.rebase && action('保留草稿并以当前正文为基准', () => { edit.rebase?.(); setMode('write'); })}
                        {confirm && <View style={[row, { flexWrap: 'wrap', backgroundColor: colors.surfaceHigh, padding: 6 }]}>
                            <Text accessibilityRole="alert" style={{ color: ink.attention }}>更改尚未保存</Text>
                            {action('继续编辑', () => setConfirm(false))}
                            {action('放弃修改', onClose)}
                        </View>}
                        <View style={{ flex: 1, minHeight: 0, borderTopWidth: 1, borderColor: colors.divider, paddingTop: 10 }}>
                            {edit && mode === 'write' ?
                                <DotDocumentInput autoFocus testID={edit.testID} accessibilityLabel={title} value={edit.text}
                                    placeholder="支持 Markdown" editable={!pending && !confirm} onChangeText={edit.onChange} />
                                : <ScrollView key={mode} testID="dot-instruction-markdown" contentContainerStyle={{ paddingBottom: 24 }}>
                                    {markdown.trim() ? <MarkdownView markdown={markdown} /> : <Text style={muted}>暂无内容</Text>}
                                </ScrollView>}
                        </View>
                    </View>
                </SafeAreaView>
            </KeyboardAvoidingView>
        </SafeAreaProvider>
    </Modal>;
}
