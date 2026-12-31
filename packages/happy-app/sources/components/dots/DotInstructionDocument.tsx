import type { DotTodoScope } from '@/sync/dotTodos';
import { NoteChips, NotePicker } from './NoteReferences';
import { insertReference, referencePattern, references } from './noteReference';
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
    saving?: boolean;
    checkReceipt?: () => void;
    rebase?: () => void;
};

export function DotInstructionDocument({ title, scope, saved, edit, onEdit, onClose, editLabel, blocked, noteScope, privateAllowed, notice, onCancel }: {
    noteScope?: DotTodoScope;
    privateAllowed?: boolean;
    notice?: string;
    onCancel?: () => void;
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
    const [picking, setPicking] = React.useState(false);
    const caret = React.useRef<{ start: number; end: number } | undefined>(undefined);
    const captureWebCaret = (target: unknown) => {
        const node = target as { selectionStart?: number; selectionEnd?: number };
        if (Platform.OS === 'web' && typeof node?.selectionStart === 'number')
            caret.current = { start: node.selectionStart, end: node.selectionEnd ?? node.selectionStart };
    };
    const [selection, setSelection] = React.useState<{ start: number; end: number }>();
    const editing = !!edit;
    React.useEffect(() => {
        if (editing) return;
        caret.current = undefined;
        setSelection(undefined);
        setMode('write');
        setConfirm(false);
        setPicking(false);
    }, [editing]);
    const invalid = !privateAllowed && edit && references(edit.text).some(ref => ref.scope === 'dot');
    const cancel = () => {
        setConfirm(false);
        setPicking(false);
        setMode('write');
        if (edit && onCancel) onCancel();
        else onClose();
    };
    const dirty = !!edit && edit.text !== edit.original;
    const pending = !!edit?.checkReceipt || !!edit?.saving;
    const close = React.useCallback(() => {
        if (pending) return;
        if (picking) { setPicking(false); return; }
        if (dirty) setConfirm(true);
        else cancel();
    }, [dirty, pending, picking, onClose, onCancel, !!edit]);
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
                                : action('保存', edit.onSave, '保存' + edit.label, edit.blocked || !!invalid || picking || confirm || pending, true)
                                : onEdit ? action('编辑', onEdit, editLabel, blocked) : <View style={{ width: 44 }} />}
                        </View>
                        <Text style={muted}>{scope}</Text>
                        {!!notice && <Text accessibilityLiveRegion="polite" style={muted}>{notice}</Text>}
                        {edit && !picking && <View style={[row, { flexWrap: 'wrap' }]}>
                            {action('编辑', () => setMode('write'), '编辑原文', false, mode === 'write')}
                            {action('预览', () => setMode('preview'), 'Markdown 预览', false, mode === 'preview')}
                            {action('引用随记', () => setPicking(true), '引用随记', pending || confirm)}
                            {edit.rebase && action('已保存', () => setMode('saved'), '查看冲突原文', false, mode === 'saved')}
                            <Text style={[muted, { flex: 1, minWidth: 78, textAlign: 'right' }]}>{edit.text.length} / {edit.limit}</Text>
                        </View>}
                        {edit?.error && <Text accessibilityRole="alert" style={[muted, { color: ink.failure }]}>{edit.error}</Text>}
                        {pending && <Text style={muted}>正在等待宿主确认保存。</Text>}
                        {edit?.rebase && action('保留草稿并以当前正文为基准', () => { edit.rebase?.(); setMode('write'); })}
                        {confirm && <View style={[row, { flexWrap: 'wrap', backgroundColor: colors.surfaceHigh, padding: 6 }]}>
                            <Text accessibilityRole="alert" style={{ color: ink.attention }}>更改尚未保存</Text>
                            {action('继续编辑', () => setConfirm(false))}
                            {action('放弃修改', cancel)}
                        </View>}
                        {!picking && <NoteChips text={mode === 'saved' ? saved : edit?.text ?? saved}
                            scope={noteScope} privateAllowed={privateAllowed} change={edit && !pending && !confirm && mode !== 'saved'
                                ? (value, at) => { edit.onChange(value); setSelection({ start: at, end: at }); setMode('write'); } : undefined} />}
                        {picking && edit && <NotePicker scope={noteScope} privateAllowed={!!privateAllowed}
                            close={() => setPicking(false)} pick={token => {
                                const next = insertReference(edit.text, token, caret.current);
                                edit.onChange(next.text);
                                caret.current = next.selection;
                                setSelection(next.selection);
                                setPicking(false);
                                setMode('write');
                            }} />}
                        <View style={{ display: picking ? 'none' : 'flex', flex: 1, minHeight: 0, borderTopWidth: 1, borderColor: colors.divider, paddingTop: 10 }}>
                            {edit && <View style={{ flex: 1, display: mode === 'write' ? 'flex' : 'none' }}>
                                <DotDocumentInput autoFocus testID={edit.testID} accessibilityLabel={title} value={edit.text}
                                    onBlur={event => captureWebCaret(event.target)}
                                    selection={selection} onSelectionChange={event => {
                                        caret.current = event.nativeEvent.selection;
                                        if (selection) setSelection(undefined);
                                    }}
                                    placeholder="支持 Markdown" editable={!pending && !confirm} onChangeText={edit.onChange} />
                            </View>}
                            <ScrollView testID="dot-instruction-markdown" style={{ display: !edit || mode !== 'write' ? 'flex' : 'none' }}
                                contentContainerStyle={{ paddingBottom: 24 }}>
                                {(!edit || mode !== 'write') && (markdown.trim()
                                    ? <MarkdownView markdown={markdown.replace(referencePattern, '〔随记〕')} />
                                    : <Text style={muted}>暂无内容</Text>)}
                            </ScrollView>
                        </View>
                    </View>
                </SafeAreaView>
            </KeyboardAvoidingView>
        </SafeAreaProvider>
    </Modal>;
}
