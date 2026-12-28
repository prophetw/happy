import * as React from 'react';
import { AppState, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { Modal as GlobalModal } from '@/modal';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { listDotPlans, noteDisplayTitle, readDotPlan, writeDotPlan, type DotPlan, type DotPlanRow, type PlanList } from '@/sync/dotPlans';
import type { DotTodoScope } from '@/sync/dotTodos';
import { dotPanelColors } from './dotPanelColors';

type Draft = {
    title: string;
    body: string;
    requestId: string;
    savedTitle: string;
    savedBody: string;
};

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

const AUTO_SAVE_MS = 900;

const stamp = (date: string) => new Date(date).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

function formatQuoteForChat(title: string, body: string, id?: string): string {
    const label = noteDisplayTitle(title, body);
    const trimmed = body.trim();
    const limit = 2000;
    const excerpt = trimmed.length > limit ? `${trimmed.slice(0, limit)}\n…（完整内容见随记 ${id ?? ''}）` : trimmed;
    return excerpt
        ? `【引用随记】${label}\n${excerpt}\n\n`
        : `【引用随记】${label}\n\n`;
}

export function DotPlanPanel({ scope, visible, refreshKey = 0, onQuoteToChat }: {
    scope: DotTodoScope;
    visible: boolean;
    refreshKey?: number;
    onQuoteToChat?: (text: string) => void;
}) {
    const { theme } = useUnistyles();
    const { colors } = theme, ink = dotPanelColors(theme);
    const [list, setList] = React.useState<PlanList>();
    const [query, setQuery] = React.useState('');
    const [activeQuery, setActiveQuery] = React.useState('');
    const [item, setItem] = React.useState<DotPlan>();
    const [draft, setDraft] = React.useState<Draft>();
    const [saveState, setSaveState] = React.useState<SaveState>('idle');
    const [savedAt, setSavedAt] = React.useState<string>('');
    const [error, setError] = React.useState('');
    const [busy, setBusy] = React.useState(false);

    const generation = React.useRef(0);
    const itemRef = React.useRef<DotPlan | undefined>(item);
    const draftRef = React.useRef<Draft | undefined>(draft);
    const savingRef = React.useRef(false);
    const conflictRef = React.useRef(false);
    const mountedRef = React.useRef(true);
    itemRef.current = item;
    draftRef.current = draft;

    React.useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    const paged = (list?.items.length ?? 0) > 30;
    const showing = !!(item || draft);

    const refresh = React.useCallback(async (offset = 0, search = activeQuery) => {
        const current = ++generation.current;
        try {
            const page = await listDotPlans(scope, offset, search);
            if (current !== generation.current) return;
            setList(old => offset && old ? {
                ...page,
                items: [...old.items, ...page.items.filter(row => !old.items.some(i => i.id === row.id))],
            } : page);
            setError('');
        } catch {
            if (current === generation.current) setError('暂时无法读取随记，请刷新重试。');
        }
    }, [scope, activeQuery]);

    React.useEffect(() => {
        const timer = setTimeout(() => {
            setActiveQuery(query.trim());
        }, 250);
        return () => clearTimeout(timer);
    }, [query]);

    React.useEffect(() => {
        if (!visible || showing || paged) return;
        void refresh(0, activeQuery);
        const timer = setInterval(() => {
            if (AppState.currentState === 'active') void refresh(0, activeQuery);
        }, 30000);
        return () => { clearInterval(timer); generation.current++; };
    }, [visible, showing, refresh, paged, activeQuery, refreshKey]);

    const persistDraft = React.useCallback(async (options?: { requireContent?: boolean }): Promise<boolean> => {
        const currentDraft = draftRef.current;
        if (!currentDraft || savingRef.current) return false;
        const nextTitle = currentDraft.title.trim();
        const nextBody = currentDraft.body;
        const hasContent = nextTitle.length > 0 || nextBody.trim().length > 0;
        if (!hasContent) {
            if (options?.requireContent) setError('请先写点内容或标题。');
            return false;
        }
        const currentItem = itemRef.current;
        const unchanged = currentItem
            && nextTitle === currentDraft.savedTitle
            && nextBody === currentDraft.savedBody;
        if (unchanged) {
            setSaveState('saved');
            return true;
        }
        savingRef.current = true;
        setSaveState('saving');
        setError('');
        try {
            const saved = await writeDotPlan(scope, currentDraft.requestId, currentItem
                ? { operation: 'update', id: currentItem.id, revision: currentItem.revision, changes: { title: nextTitle, body: nextBody } }
                : { operation: 'create', title: nextTitle, body: nextBody });
            if (!mountedRef.current) return true;
            const nowIso = new Date().toISOString();
            const updatedItem: DotPlan = {
                id: saved.id,
                revision: saved.revision,
                title: nextTitle,
                body: nextBody,
                updatedAt: nowIso,
            };
            itemRef.current = updatedItem;
            setItem(updatedItem);
            conflictRef.current = false;
            setSavedAt(stamp(nowIso));
            // Only mark clean if user didn't keep typing while save was in flight.
            setDraft(latest => {
                if (!latest) return latest;
                const stillSame = latest.title.trim() === nextTitle && latest.body === nextBody;
                if (stillSame) {
                    setSaveState('saved');
                    return { ...latest, savedTitle: nextTitle, savedBody: nextBody, requestId: randomUUID() };
                }
                setSaveState('dirty');
                return { ...latest, savedTitle: nextTitle, savedBody: nextBody, requestId: randomUUID() };
            });
            return true;
        } catch (e) {
            if (!mountedRef.current) return false;
            const isConflict = e instanceof Error && e.message === 'dot_plan_revision_conflict';
            if (isConflict) conflictRef.current = true;
            setSaveState('error');
            setError(isConflict
                ? '另一端已修改，草稿仍在。请复制内容，关闭后重新打开最新记录。'
                : '自动保存未确认，草稿仍在，可点保存重试。');
            return false;
        } finally {
            savingRef.current = false;
        }
    }, [scope]);

    // Debounced auto-save whenever the draft changes and isn't in conflict.
    React.useEffect(() => {
        if (!draft || conflictRef.current) return;
        const dirty = draft.title.trim() !== draft.savedTitle || draft.body !== draft.savedBody;
        const hasContent = draft.title.trim().length > 0 || draft.body.trim().length > 0;
        if (!dirty || !hasContent) return;
        setSaveState(prev => prev === 'saving' ? prev : 'dirty');
        const timer = setTimeout(() => {
            void persistDraft();
        }, AUTO_SAVE_MS);
        return () => clearTimeout(timer);
    }, [draft, persistDraft]);

    const open = async (id: string) => {
        setBusy(true);
        setError('');
        try {
            const loaded = await readDotPlan(scope, id);
            setItem(loaded);
            setDraft(undefined);
            setSaveState('idle');
            conflictRef.current = false;
        } catch {
            setError('暂时无法打开这条随记，请刷新重试。');
        } finally {
            setBusy(false);
        }
    };

    const startCreate = () => {
        setError('');
        setItem(undefined);
        conflictRef.current = false;
        setSaveState('idle');
        setSavedAt('');
        setDraft({ title: '', body: '', savedTitle: '', savedBody: '', requestId: randomUUID() });
    };

    const startEdit = () => {
        if (!item) return;
        setError('');
        conflictRef.current = false;
        setSaveState('idle');
        setSavedAt(stamp(item.updatedAt));
        setDraft({
            title: item.title,
            body: item.body,
            savedTitle: item.title.trim(),
            savedBody: item.body,
            requestId: randomUUID(),
        });
    };

    const close = async () => {
        if (busy || savingRef.current) return;
        if (draft) {
            const dirty = draft.title.trim() !== draft.savedTitle || draft.body !== draft.savedBody;
            const hasContent = draft.title.trim().length > 0 || draft.body.trim().length > 0;
            if (dirty && hasContent && !conflictRef.current) {
                const ok = await persistDraft();
                if (!ok) return;
            }
            setDraft(undefined);
            if (!itemRef.current) {
                void refresh(0, activeQuery);
            }
            return;
        }
        setItem(undefined);
        setError('');
        void refresh(0, activeQuery);
    };

    const removeNote = async (target: DotPlan) => {
        if (busy || savingRef.current) return;
        const confirmed = await GlobalModal.confirm(
            '删除这条随记？',
            noteDisplayTitle(target.title, target.body),
            { confirmText: '删除', destructive: true },
        );
        if (!confirmed || !mountedRef.current) return;
        setBusy(true);
        setError('');
        try {
            await writeDotPlan(scope, randomUUID(), { operation: 'delete', id: target.id, revision: target.revision });
            if (!mountedRef.current) return;
            setDraft(undefined);
            setItem(undefined);
            void refresh(0, activeQuery);
        } catch {
            if (mountedRef.current) setError('删除未确认，请刷新后重试。');
        } finally {
            if (mountedRef.current) setBusy(false);
        }
    };

    const quoteNote = async (source: DotPlanRow | DotPlan) => {
        if (!onQuoteToChat) return;
        if ('body' in source) {
            onQuoteToChat(formatQuoteForChat(source.title, source.body, source.id));
            setDraft(undefined);
            setItem(undefined);
            return;
        }
        setBusy(true);
        try {
            const full = await readDotPlan(scope, source.id);
            onQuoteToChat(formatQuoteForChat(full.title, full.body, full.id));
        } catch {
            onQuoteToChat(formatQuoteForChat(source.title, source.preview ?? '', source.id));
        } finally {
            setBusy(false);
        }
    };

    const row = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8 };
    const muted = { color: ink.secondary, fontSize: 13, lineHeight: 20 };
    const title = { color: colors.text, fontSize: 20, lineHeight: 28, fontWeight: '600' as const };
    const button = (label: string, onPress: () => void, name = label, primary = false, compact = false) =>
        <Pressable accessibilityRole="button" accessibilityLabel={name} disabled={busy} onPress={onPress}
            style={{
                minHeight: compact ? 32 : 40,
                justifyContent: 'center',
                paddingHorizontal: compact ? 10 : 14,
                borderRadius: 10,
                backgroundColor: primary ? colors.surfaceSelected : colors.surfaceHigh,
                opacity: busy ? 0.5 : 1,
            }}>
            <Text style={{ color: primary ? colors.textLink : colors.text, fontWeight: '600', fontSize: compact ? 12 : 14 }}>{label}</Text>
        </Pressable>;
    const feedback = error ? <Text accessibilityRole="alert" selectable style={{ ...muted, color: ink.failure }}>{error}</Text> : null;
    const statusText = saveState === 'saving'
        ? '保存中…'
        : saveState === 'dirty'
            ? '未保存，即将自动保存…'
            : saveState === 'saved'
                ? (savedAt ? `已自动保存 · ${savedAt}` : '已自动保存')
                : saveState === 'error'
                    ? '保存失败'
                    : (item ? '已保存' : '自动保存开启');

    return <View testID="dot-plan-panel" style={{ gap: 10 }}>
        <View style={row}>
            <Text style={[title, { flex: 1, fontSize: 18 }]}>随记</Text>
            {button('刷新', () => void refresh(0, activeQuery), '刷新随记', false, true)}
            {button('＋ 记一条', startCreate, '新建随记', true, true)}
        </View>
        <Text style={muted}>自由记想法、草稿和链接，不自动派活；长期规则和偏好请放「记忆」。</Text>
        <View style={[row, { gap: 6 }]}>
            <TextInput
                testID="dot-note-search"
                accessibilityLabel="搜索随记"
                placeholder="搜索随记（标题、正文或链接）"
                placeholderTextColor={ink.secondary}
                value={query}
                onChangeText={setQuery}
                maxLength={160}
                returnKeyType="search"
                style={{
                    flex: 1,
                    minHeight: 38,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: colors.divider,
                    backgroundColor: colors.surface,
                    color: colors.text,
                    fontSize: 14,
                }}
            />
            {query.length > 0 && button('清除', () => { setQuery(''); setActiveQuery(''); }, '清除随记搜索', false, true)}
        </View>
        {!showing && feedback}
        {!list && !error && <Text style={muted}>正在读取随记…</Text>}
        {list?.items.length === 0 && (
            <Text style={muted}>
                {activeQuery
                    ? '没有匹配的随记。'
                    : '这里可以自由记想法、草稿和链接，无需填标题或分类。也可以在对话消息下点击「存随记」或让 Dot 帮忙记下。'}
            </Text>
        )}
        {list?.items.map(note => {
            const headline = noteDisplayTitle(note.title, note.preview);
            const snippet = note.preview && note.preview.trim() !== headline.replace(/…$/, '').trim() ? note.preview : '';
            return <View key={note.id}
                style={{ padding: 12, gap: 6, backgroundColor: colors.surface, borderRadius: 12, borderWidth: 1, borderColor: colors.divider }}>
                <Pressable accessibilityRole="button" accessibilityLabel={'查看随记：' + headline}
                    disabled={busy} onPress={() => void open(note.id)} style={{ gap: 4 }}>
                    <Text numberOfLines={2} style={[title, { fontSize: 15, lineHeight: 22 }]}>{headline}</Text>
                    {!!snippet && <Text numberOfLines={2} style={muted}>{snippet}</Text>}
                </Pressable>
                <View style={[row, { justifyContent: 'space-between', marginTop: 2 }]}>
                    <Text style={[muted, { fontSize: 12 }]}>{stamp(note.updatedAt)} 更新</Text>
                    {onQuoteToChat && button('引用到对话', () => void quoteNote(note), '引用随记到对话：' + headline, false, true)}
                </View>
            </View>;
        })}
        {list?.nextOffset != null && button('更多随记', () => void refresh(list.nextOffset!, activeQuery))}
        <Text style={[muted, { fontSize: 12, marginTop: 4 }]}>
            原「方案」记录已兼容保留。旧待办数据未删除，可在对话中让 Dot「查看旧待办」找回或转存到随记。
        </Text>
        {showing && <Modal transparent visible animationType="fade" onRequestClose={() => void close()}>
            <SafeAreaProvider>
                <SafeAreaView style={{ flex: 1, backgroundColor: '#00000066' }}>
                    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                        style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 12 }}>
                        <View testID="dot-plan-document" style={{ width: '100%', maxWidth: 760, height: '92%', maxHeight: 880,
                            backgroundColor: colors.surface, padding: 16, gap: 12, borderRadius: 16 }}>
                            <View style={[row, { flexWrap: 'wrap' }]}>
                                <Text style={[muted, { flex: 1 }]} accessibilityLiveRegion="polite">
                                    {draft ? `${item ? '编辑随记' : '新建随记'} · ${statusText}` : '随记'}
                                </Text>
                                {draft ? (
                                    <>
                                        {onQuoteToChat && (draft.title.trim() || draft.body.trim()) && button('引用到对话', async () => {
                                            const ok = await persistDraft();
                                            if (ok && itemRef.current) {
                                                onQuoteToChat(formatQuoteForChat(itemRef.current.title, itemRef.current.body, itemRef.current.id));
                                                setDraft(undefined);
                                                setItem(undefined);
                                            }
                                        }, '保存并引用到对话', false, true)}
                                        {button('保存', () => void persistDraft({ requireContent: true }), '保存随记', true, true)}
                                        {button('完成', () => void close(), '完成编辑随记', false, true)}
                                    </>
                                ) : item && (
                                    <>
                                        {onQuoteToChat && button('引用到对话', () => void quoteNote(item), '引用随记到对话', false, true)}
                                        {button('编辑', startEdit, '编辑随记', true, true)}
                                        {button('删除', () => void removeNote(item), '删除随记', false, true)}
                                        {button('关闭', () => void close(), '关闭随记', false, true)}
                                    </>
                                )}
                            </View>
                            {feedback}
                            {draft ? <>
                                <TextInput
                                    testID="dot-note-title-input"
                                    style={[title, { paddingVertical: 8, borderBottomWidth: 1, borderColor: colors.divider, fontSize: 18 }]}
                                    accessibilityLabel="随记标题（选填）"
                                    placeholder="标题（选填）"
                                    placeholderTextColor={ink.secondary}
                                    maxLength={160}
                                    editable={!busy}
                                    value={draft.title}
                                    onChangeText={v => setDraft(prev => prev && { ...prev, title: v, requestId: randomUUID() })}
                                />
                                <TextInput
                                    testID="dot-note-body-input"
                                    accessibilityLabel="随记正文"
                                    placeholder="自由记想法、草稿或链接，支持 Markdown（不自动派活）"
                                    placeholderTextColor={ink.secondary}
                                    value={draft.body}
                                    editable={!busy}
                                    multiline
                                    scrollEnabled
                                    maxLength={40000}
                                    onChangeText={body => setDraft(prev => prev && { ...prev, body, requestId: randomUUID() })}
                                    style={{ flex: 1, minHeight: 0, textAlignVertical: 'top', color: colors.text, fontSize: 15, lineHeight: 25 }}
                                />
                            </> : item && <ScrollView contentContainerStyle={{ gap: 12, paddingBottom: 20 }}>
                                {item.title.trim().length > 0 && (
                                    <Text selectable accessibilityRole="header" style={title}>{item.title}</Text>
                                )}
                                <Text style={[muted, { fontSize: 12 }]}>{stamp(item.updatedAt)} 更新 · 仅记录，不自动派活</Text>
                                <MarkdownView markdown={item.body || item.title} />
                            </ScrollView>}
                        </View>
                    </KeyboardAvoidingView>
                </SafeAreaView>
            </SafeAreaProvider>
        </Modal>}
    </View>;
}
