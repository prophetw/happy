import type { DotTodoScope } from '@/sync/dotTodos';
import { NotePicker } from './NoteReferences';
import { insertReference, references } from './noteReference';
import * as React from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, type TextStyle, View, useWindowDimensions } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { usePreventRemove } from '@react-navigation/native';
import { useUnistyles } from 'react-native-unistyles';
import { InstructionMarkdown, InstructionNotePreview, useInstructionNotes } from './InstructionNotes';
import { instructionText, type Range } from './instructionReferences';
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

export function DotInstructionDocument({ title, scope, version, saved, edit, onEdit, onClose, editLabel, blocked, noteScope, privateAllowed, notice, onCancel }: {
    noteScope?: DotTodoScope;
    privateAllowed?: boolean;
    notice?: string;
    onCancel?: () => void;
    title: string;
    scope: string;
    version?: number;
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
    const editing = !!edit;
    const markdown = edit && mode === 'preview' ? edit.text : saved;
    const notes = useInstructionNotes(edit && mode !== 'saved' ? edit.text : saved, noteScope, !!privateAllowed, editing ? mode : 'read');
    const source = edit?.text ?? '';
    const doc = instructionText(source, notes.title);
    const input = React.useRef<React.ComponentRef<typeof DotDocumentInput>>(null);
    const caret = React.useRef<Range | undefined>(undefined);
    const after = React.useRef<number | undefined>(undefined);
    const [selection, setSelection] = React.useState<Range>();
    // Apply a corrected range once. Keeping it controlled would overwrite
    // the next user selection on an unrelated render.
    React.useLayoutEffect(() => {
        if (selection) setSelection(undefined);
    }, [selection]);
    const remember = (range: Range) => { caret.current = doc.range(range); };
    const change = (value: string) => {
        if (!edit) return;
        const before = caret.current;
        const next = doc.change(value, before && { start: doc.display(before.start), end: doc.display(before.end) }, after.current);
        after.current = undefined;
        caret.current = next.selection;
        edit.onChange(next.text);
        if (instructionText(next.text, notes.title).text !== value) setSelection(next.selection);
    };
    // Restore the source position when a pending title changes length.
    const previous = React.useRef({ source, text: doc.text });
    React.useLayoutEffect(() => {
        if (previous.current.source === source && previous.current.text !== doc.text) setSelection(caret.current);
        previous.current = { source, text: doc.text };
    }, [source, doc.text]);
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
                        {!!notice && notice !== '已保存' && <Text accessibilityLiveRegion="polite" style={muted}>{notice}</Text>}
                        {edit && !picking && <View style={[row, { flexWrap: 'wrap' }]}>
                            {action('编辑', () => setMode('write'), '编辑原文', false, mode === 'write')}
                            {action('预览', () => setMode('preview'), 'Markdown 预览', false, mode === 'preview')}
                            {action('引用随记', () => setPicking(true), '引用随记', pending || confirm)}
                            {edit.rebase && action('已保存', () => setMode('saved'), '查看冲突原文', false, mode === 'saved')}
                            <Text style={[muted, { flex: 1, minWidth: 78, textAlign: 'right' }]}>{edit.text.length} / {edit.limit}</Text>
                        </View>}
                        {edit?.error && <Text accessibilityRole="alert" style={[muted, { color: ink.failure }]}>{edit.error}</Text>}
                        {invalid && <Text accessibilityRole="alert" style={{ color: ink.failure }}>仅可引用全局随记，请移除本 Dot 引用。</Text>}
                        {pending && <Text style={muted}>正在确认保存…</Text>}
                        {edit?.rebase && action('保留草稿并以当前正文为基准', () => { edit.rebase?.(); setMode('write'); })}
                        {confirm && <View style={[row, { flexWrap: 'wrap', backgroundColor: colors.surfaceHigh, padding: 6 }]}>
                            <Text accessibilityRole="alert" style={{ color: ink.attention }}>更改尚未保存</Text>
                            {action('继续编辑', () => setConfirm(false))}
                            {action('放弃修改', cancel)}
                        </View>}
                        {!picking && (!edit || mode !== 'write') && <InstructionNotePreview notes={notes} />}
                        {picking && edit && <NotePicker scope={noteScope} privateAllowed={!!privateAllowed}
                            close={() => setPicking(false)} pick={token => {
                                const next = insertReference(edit.text, token, caret.current);
                                edit.onChange(next.text);
                                caret.current = next.selection;
                                setSelection(next.selection);
                                setPicking(false);
                                setMode('write');
                                requestAnimationFrame(() => input.current?.focus());
                            }} />}
                        <View style={{ display: picking ? 'none' : 'flex', flex: 1, minHeight: 0, paddingTop: 6 }}>
                            {edit && <View style={{ flex: 1, display: mode === 'write' ? 'flex' : 'none' }}>
                                <DotDocumentInput autoFocus ref={input} testID={edit.testID} accessibilityLabel={title} value={doc.text}
                                    style={{ backgroundColor: colors.surfaceHigh, padding: 12, borderRadius: 10,
                                        ...(Platform.OS === 'web' ? { outlineWidth: 0, outlineStyle: 'none' } as unknown as TextStyle : {}) }}
                                    onBlur={event => {
                                        if (Platform.OS !== 'web') return;
                                        const node = event.target as unknown as HTMLTextAreaElement;
                                        remember({ start: node.selectionStart, end: node.selectionEnd });
                                    }}
                                    selection={selection && { start: doc.display(selection.start), end: doc.display(selection.end) }}
                                    onSelectionChange={event => remember(event.nativeEvent.selection)}
                                    onChange={event => {
                                        if (Platform.OS === 'web') after.current = (event.target as unknown as HTMLTextAreaElement).selectionStart;
                                    }}
                                    placeholder="支持 Markdown" editable={!pending && !confirm} onChangeText={change} />
                            </View>}
                            <ScrollView testID="dot-instruction-markdown" style={{ display: !edit || mode !== 'write' ? 'flex' : 'none' }}
                                contentContainerStyle={{ paddingBottom: 24 }}>
                                {(!edit || mode !== 'write') && (markdown.trim()
                                    ? <InstructionMarkdown text={markdown} notes={notes} />
                                    : <Text style={muted}>暂无内容</Text>)}
                            </ScrollView>
                        </View>
                        {!picking && version != null && version >= 0 && <Text accessibilityLiveRegion="polite"
                            style={{ color: colors.textSecondary, fontSize: 12, textAlign: 'right' }}>
                            {notice === '已保存' ? <Text>已保存</Text> : edit ? '留空保存可清空' : '当前版本'} · v{version}
                        </Text>}
                    </View>
                </SafeAreaView>
            </KeyboardAvoidingView>
        </SafeAreaProvider>
    </Modal>;
}
