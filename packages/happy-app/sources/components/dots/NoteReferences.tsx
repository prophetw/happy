import * as React from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { listDotPlans, noteDisplayTitle, readDotPlan, type DotPlan, type DotPlanRow } from '@/sync/dotPlans';
import type { DotTodoScope } from '@/sync/dotTodos';
import { noteReference, references } from './noteReference';

export const ChatNoteScope = React.createContext<DotTodoScope | null>(null);

const unavailable = '随记不可用，可能已删除、迁出或无权访问';
const title = (row: DotPlanRow) => noteDisplayTitle(row.title, row.preview);
const scopeName = (row: DotPlanRow) => row.scope === 'global' ? '全局' : '本 Dot';

export async function noteSuggestions(scope: DotTodoScope, query: string) {
    const page = await listDotPlans(scope, 0, query.slice(1, 161));
    return page.items.slice(0, 6).map(note => ({
        key: 'note-' + note.id, text: noteReference(note),
        component: () => <NoteSuggestion note={note} />,
    }));
}
function NoteSuggestion({ note }: { note: DotPlanRow }) {
    const { theme: { colors } } = useUnistyles();
    return <Text numberOfLines={1} style={{ color: colors.text, paddingHorizontal: 12 }}>随记 · {scopeName(note)} · {title(note)}</Text>;
}

export function NotePicker({ scope, privateAllowed, pick, close }: {
    scope?: DotTodoScope; privateAllowed: boolean; pick: (token: string) => void; close: () => void;
}) {
    const { theme: { colors } } = useUnistyles();
    const [query, setQuery] = React.useState('');
    const [page, setPage] = React.useState<Awaited<ReturnType<typeof listDotPlans>>>();
    const [offset, setOffset] = React.useState(0);
    const [error, setError] = React.useState('');
    React.useEffect(() => {
        if (!scope) return;
        let current = true;
        setError('');
        const timer = setTimeout(async () => {
            try {
                const result = await listDotPlans(scope, offset, query, privateAllowed ? 'all' : 'global');
                if (current) setPage(previous => ({ ...result, items: [...(offset ? previous?.items ?? [] : []),
                    ...result.items.filter(row => privateAllowed || row.scope === 'global')] }));
            } catch { if (current) setError('无法读取随记，请检查连接后重试。'); }
        }, 180);
        return () => { current = false; clearTimeout(timer); };
    }, [query, scope, privateAllowed, offset]);
    return <View style={{ flex: 1, gap: 8 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <TextInput autoFocus accessibilityLabel="搜索随记" maxLength={160} value={query} placeholder="搜索标题、正文或标签"
                placeholderTextColor={colors.textSecondary} onChangeText={value => { setPage(undefined); setOffset(0); setQuery(value); }}
                style={{ flex: 1, minHeight: 44, padding: 8, borderRadius: 10, backgroundColor: colors.surfaceHigh, color: colors.text }} />
            <Pressable accessibilityRole="button" onPress={close} style={{ padding: 12 }}><Text style={{ color: colors.textLink }}>返回编辑</Text></Pressable>
        </View>
        <Text style={{ color: colors.textSecondary }}>{privateAllowed ? '本 Dot 和全局随记' : '仅可引用全局随记'} · 按需读取最新内容，修改后无需重新引用。</Text>
        <ScrollView keyboardShouldPersistTaps="handled">
            {page?.items.map(note => <Pressable key={note.id} accessibilityRole="button" accessibilityLabel={'选择随记：' + title(note)}
                onPress={() => pick(noteReference(note))} style={{ paddingVertical: 13, borderBottomWidth: 1, borderColor: colors.divider }}>
                <NoteSuggestion note={note} />
                {!!note.preview && note.preview !== title(note) && <Text numberOfLines={1}
                    style={{ color: colors.textSecondary, paddingHorizontal: 12, marginTop: 4, fontSize: 13 }}>{note.preview}</Text>}
            </Pressable>)}
            {page?.nextOffset != null && <Pressable accessibilityRole="button" onPress={() => setOffset(page.nextOffset!)}>
                <Text style={{ color: colors.textLink, padding: 12 }}>更多随记</Text></Pressable>}
            <Text style={{ color: colors.textSecondary }}>{!scope ? '没有可用的 Dot 连接。' : error || (!page ? '读取中…' : !page.items.length ? '没有匹配的随记。' : '')}</Text>
        </ScrollView>
    </View>;
}

function NoteChip({ scope, input, remove, preview, allowed }: {
    scope?: DotTodoScope; input: ReturnType<typeof references>[number]; allowed: boolean;
    remove?: () => void; preview: (note: DotPlan) => void;
}) {
    const { theme: { colors } } = useUnistyles();
    const [label, setLabel] = React.useState('读取随记…');
    const [failed, setFailed] = React.useState(false);
    const { id, scope: expected } = input;
    const load = React.useCallback(async (current: () => boolean, show?: (note: DotPlan) => void) => {
        try {
            if (!scope || !allowed) throw Error();
            const note = await readDotPlan(scope, id);
            if ((note.scope ?? 'dot') !== expected) throw Error();
            if (current()) { setFailed(false); setLabel(noteDisplayTitle(note.title, note.body)); show?.(note); }
        } catch { if (current()) { setFailed(true); setLabel(allowed ? unavailable : '仅可引用全局随记'); } }
    }, [scope, id, expected, allowed]);
    const active = React.useRef(false);
    React.useEffect(() => {
        active.current = true;
        let current = true;
        void load(() => current);
        return () => { current = false; active.current = false; };
    }, [load]);
    return <View style={{ flexDirection: 'row', alignItems: 'center', maxWidth: '100%', backgroundColor: colors.surfaceHigh, borderRadius: 12 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={'预览随记：' + label} onPress={() => void load(() => active.current, preview)}
            style={{ padding: 9, flexShrink: 1 }}>
            <Text numberOfLines={2} style={{ color: failed ? colors.textDestructive : colors.textLink }}>{label}</Text>
        </Pressable>
        {remove && <Pressable accessibilityRole="button" accessibilityLabel={'移除随记：' + label} onPress={remove} style={{ padding: 10 }}>
            <Text style={{ color: colors.text }}>×</Text></Pressable>}
    </View>;
}

export function NoteChips({ scope, text, change, privateAllowed = false }: {
    scope?: DotTodoScope; text: string; change?: (value: string, caret: number) => void; privateAllowed?: boolean;
}) {
    const { theme: { colors } } = useUnistyles();
    const [preview, setPreview] = React.useState<DotPlan>();
    const refs = references(text);
    React.useEffect(() => { setPreview(undefined); }, [text, scope]);
    if (!refs.length) return null;
    return <View style={{ gap: 4, flexShrink: 1 }}>
        <ScrollView horizontal keyboardShouldPersistTaps="handled" style={{ maxHeight: 54 }} contentContainerStyle={{ gap: 6 }}>
            {refs.map((ref, i) => <NoteChip key={ref.token + i} input={ref} scope={scope} preview={setPreview}
                allowed={privateAllowed || ref.scope === 'global'} remove={change && (() => {
                    const start = ref.index;
                    change(text.slice(0, start) + text.slice(start + ref.token.length), start);
                })} />)}
        </ScrollView>
        {preview && <View style={{ maxHeight: 180, padding: 8, backgroundColor: colors.surfaceHigh }}>
            <Pressable accessibilityRole="button" accessibilityLabel="关闭随记预览" onPress={() => setPreview(undefined)}>
                <Text style={{ color: colors.textLink, padding: 6 }} numberOfLines={1}>收起 · {noteDisplayTitle(preview.title, preview.body)}</Text>
            </Pressable>
            <ScrollView nestedScrollEnabled><MarkdownView markdown={preview.body || preview.title} /></ScrollView>
        </View>}
    </View>;
}
