import { noteReference, visibleReferences, type ReferenceDraft } from './noteReference';
import type { TestloopDot } from '@/sync/testloopDots';
import { useDotGlobalInstructions, useDotWorkerInstructions } from '@/sync/dotGlobalInstructions';
import * as Clipboard from 'expo-clipboard';
import * as React from 'react';
import { AppState, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { Modal as GlobalModal } from '@/modal';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { listDotPlans, noteDisplayTitle, readDotPlan, writeDotPlan, type DotPlan, type DotPlanRow, type PlanList, type NoteScope } from '@/sync/dotPlans';
import { pendingNoteSave, sendNoteSave, type NoteSave } from '@/sync/dotPlanSave';
import type { DotTodoScope } from '@/sync/dotTodos';
import { NoteTags, TagChip } from './NoteTags';
import { DotDocumentInput } from './DotDocumentInput';
import { clipLabels, type ClipSource } from '@/sync/dotClip';
import { dotPanelColors } from './dotPanelColors';

type Draft = {
    title: string;
    body: string;
    requestId: string;
    tags?: string[];
    savedTags?: string[];
    savedTitle: string;
    savedBody: string;
};

const sameTags = (a?: string[], b?: string[]) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
const isDirty = (draft: Draft) => draft.title.trim() !== draft.savedTitle || draft.body !== draft.savedBody
    || !sameTags(draft.tags, draft.savedTags);

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

function CopyNoteId({ id }: { id: string }) {
    const [label, setLabel] = React.useState('复制 ID');
    const { theme } = useUnistyles();
    React.useEffect(() => {
        if (label === '复制 ID') return;
        const timer = setTimeout(() => setLabel('复制 ID'), 2500);
        return () => clearTimeout(timer);
    }, [label]);
    const copy = async () => {
        try { setLabel(await Clipboard.setStringAsync(id) ? 'ID 已复制' : '复制失败'); }
        catch { setLabel('复制失败'); }
    };
    return <Pressable accessibilityRole="button" accessibilityLabel="复制随记 ID" hitSlop={6} onPress={copy}>
        <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.textLink, paddingVertical: 8 }}>{label}</Text>
    </Pressable>;
}

const AUTO_SAVE_MS = 900;

const stamp = (date: string) => new Date(date).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

export function DotPlanPanel({ scope, dotName, visible, refreshKey = 0, onSource, onQuoteToChat, account, dots, partial,
    canEditDuty, canEditWorker, onReference }: {
    account?: { server: string; token: string };
    dots?: readonly TestloopDot[];
    partial?: boolean;
    canEditDuty?: boolean;
    canEditWorker?: boolean;
    onReference?: (draft: ReferenceDraft) => void;
    scope: DotTodoScope;
    dotName: string;
    visible: boolean;
    refreshKey?: number;
    onSource?: (source: ClipSource) => void;
    onQuoteToChat?: (text: string) => void;
}) {
    const { theme } = useUnistyles();
    const { colors } = theme, ink = dotPanelColors(theme);
    const [list, setList] = React.useState<PlanList>();
    const [filter, setFilter] = React.useState<NoteScope | 'all'>('dot');
    const [createScope, setCreateScope] = React.useState<NoteScope>('dot');
    const [confirmMove, setConfirmMove] = React.useState(false);
    const [query, setQuery] = React.useState('');
    const [tag, setTag] = React.useState('');
    const [more, setMore] = React.useState(false);
    const [activeQuery, setActiveQuery] = React.useState('');
    const [item, setItem] = React.useState<DotPlan>();
    const [draft, setDraft] = React.useState<Draft>();
    const [saveState, setSaveState] = React.useState<SaveState>('idle');
    const [savedAt, setSavedAt] = React.useState<string>('');
    const [error, setError] = React.useState('');
    const [busy, setBusy] = React.useState(false);

    const paged = React.useRef(false);
    paged.current = (list?.items.length ?? 0) > 30;
    const generation = React.useRef(0);
    const itemRef = React.useRef<DotPlan | undefined>(item);
    const draftRef = React.useRef<Draft | undefined>(draft);
    const pending = React.useRef<NoteSave | null>(null);
    const savingRef = React.useRef(false);
    const conflictRef = React.useRef(false);
    const mountedRef = React.useRef(true);
    itemRef.current = item;
    draftRef.current = draft;

    React.useEffect(() => {
        mountedRef.current = true;
        let cancelled = false;
        void pendingNoteSave(scope).then(write => {
            if (cancelled || !write || draftRef.current || itemRef.current) return;
            pending.current = write;
            setCreateScope(write.target);
            if (write.source) setItem({ ...write.source, title: write.title, body: write.body, tags: write.tags, updatedAt: '' });
            setDraft({ title: write.title, body: write.body, tags: write.tags, savedTitle: '', savedBody: '', requestId: write.requestId });
            setSaveState('error');
            setError('上次保存结果未确认，请重试原操作。');
        }).catch(() => { if (!cancelled) setError('暂时无法恢复上次未确认的保存。'); });
        return () => { cancelled = true; mountedRef.current = false; };
    }, [scope]);

    const noteScope = item ? item.scope ?? 'dot' : createScope;
    const global = noteScope === 'global';
    const destination = global ? 'dot' : 'global';
    const showing = !!(item || draft);

    const refresh = React.useCallback(async (offset = 0, search = activeQuery) => {
        const current = ++generation.current;
        try {
            const page = await listDotPlans(scope, offset, search, filter, tag);
            if (current !== generation.current) return;
            setList(old => offset && old ? {
                ...page,
                items: [...old.items, ...page.items.filter(row => !old.items.some(i => i.id === row.id))],
            } : page);
            setError('');
        } catch {
            if (current === generation.current) setError('暂时无法读取随记，请刷新重试。');
        }
    }, [scope, activeQuery, filter, tag]);

    React.useEffect(() => {
        const timer = setTimeout(() => {
            if (activeQuery === query.trim()) return;
            generation.current++;
            setList(undefined);
            setActiveQuery(query.trim());
        }, 250);
        return () => clearTimeout(timer);
    }, [query, activeQuery]);

    React.useEffect(() => {
        if (!visible || showing) return;
        void refresh(0, activeQuery);
        const timer = setInterval(() => {
            if (AppState.currentState === 'active' && !paged.current) void refresh(0, activeQuery);
        }, 30000);
        return () => { clearInterval(timer); generation.current++; };
    }, [visible, showing, refresh, activeQuery, refreshKey]);

    // A shared note can be moved away while its read-only detail is open.
    React.useEffect(() => {
        if (!visible || !item || draft || confirmMove || pending.current) return;
        let cancelled = false;
        const timer = setInterval(async () => {
            if (AppState.currentState !== 'active' || savingRef.current) return;
            try {
                const latest = await readDotPlan(scope, item.id);
                if (!cancelled && latest.revision > item.revision) setItem(latest);
            } catch (error) {
                if (!cancelled && error instanceof Error && error.message === 'dot_plan_not_found') {
                    setItem(undefined);
                    setList(undefined);
                }
            }
        }, 30000);
        return () => { cancelled = true; clearInterval(timer); };
    }, [scope, visible, item, draft, confirmMove]);

    const persistDraft = React.useCallback(async (options?: { requireContent?: boolean; moveTo?: NoteScope }): Promise<boolean> => {
        if (savingRef.current) return false;
        const currentDraft = draftRef.current;
        const currentItem = itemRef.current;
        const content = currentDraft ?? currentItem;
        if (!content) return false;
        const title = content.title.trim(), body = content.body;
        if (!title && !body.trim() && !pending.current) {
            if (options?.requireContent) setError('请先写点内容或标题。');
            return false;
        }
        const target = options?.moveTo ?? (currentItem ? currentItem.scope ?? 'dot' : createScope);
        if (!pending.current && currentItem && !options?.moveTo && title === currentItem.title && body === currentItem.body && sameTags(content.tags, currentItem.tags)) {
            setSaveState('saved');
            return true;
        }
        // A timeout can follow a committed write. Resolve that exact request before saving later edits.
        const write = pending.current ?? {
            requestId: currentDraft?.requestId ?? randomUUID(), title, body, tags: content.tags, target,
            source: currentItem && { id: currentItem.id, revision: currentItem.revision, scope: currentItem.scope ?? 'dot' },
        };
        savingRef.current = true;
        setSaveState('saving');
        setError('');
        try {
            const saved = await sendNoteSave(scope, write);
            pending.current = null;
            if (!mountedRef.current) return true;
            const updatedItem: DotPlan = {
                id: saved.id, revision: saved.revision, scope: write.target, source: currentItem?.source,
                title: write.title, body: write.body, tags: write.tags, updatedAt: new Date().toISOString(),
            };
            itemRef.current = updatedItem;
            setItem(updatedItem);
            setConfirmMove(false);
            if (write.target !== (currentItem?.scope ?? 'dot')) {
                setFilter(old => old === 'all' ? old : write.target);
                setList(undefined);
            }
            conflictRef.current = false;
            setSavedAt(stamp(updatedItem.updatedAt));
            const latest = draftRef.current;
            const clean = !latest || (latest.title.trim() === write.title && latest.body === write.body && sameTags(latest.tags, write.tags));
            setSaveState(clean ? 'saved' : 'dirty');
            if (latest) setDraft(prev => prev && {
                ...prev, savedTags: write.tags, savedTitle: write.title, savedBody: write.body, requestId: randomUUID(),
            });
            return clean;
        } catch (e) {
            if (!mountedRef.current) return false;
            const message = e instanceof Error ? e.message : '';
            const conflict = ['dot_plan_revision_conflict', 'dot_plan_not_found', 'assistant_dot_binding_changed',
                'assistant_dots_workspace_not_authorized', 'dot_plan_other_save_pending'].includes(message);
            conflictRef.current = conflict;
            pending.current = conflict || message === 'dot_plan_invalid_request' ? null : write;
            setSaveState('error');
            setError(conflict
                ? '另一端已修改或移走这条随记。请先复制未保存的内容，再关闭并刷新。'
                : pending.current ? '保存结果未确认，请重试原操作。' : '保存失败，请检查内容后重试。');
            return false;
        } finally {
            savingRef.current = false;
        }
    }, [scope, createScope]);

    // Debounced auto-save whenever the draft changes and isn't in conflict.
    React.useEffect(() => {
        if (!draft || conflictRef.current || pending.current || confirmMove) return;
        const dirty = isDirty(draft);
        const hasContent = draft.title.trim().length > 0 || draft.body.trim().length > 0;
        if (!dirty || !hasContent) return;
        setSaveState(prev => prev === 'saving' ? prev : 'dirty');
        const timer = setTimeout(() => {
            void persistDraft();
        }, AUTO_SAVE_MS);
        return () => clearTimeout(timer);
    }, [draft, persistDraft, confirmMove]);

    const open = async (id: string) => {
        setBusy(true);
        setError('');
        try {
            const loaded = await readDotPlan(scope, id);
            setConfirmMove(false);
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
        setCreateScope(filter === 'global' ? 'global' : 'dot');
        setConfirmMove(false);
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
            tags: item.tags, savedTags: item.tags,
            requestId: randomUUID(),
        });
    };

    const close = async () => {
        if (busy || savingRef.current) return;
        if (pending.current) return;
        setConfirmMove(false);
        if (draft) {
            const dirty = isDirty(draft);
            const hasContent = draft.title.trim().length > 0 || draft.body.trim().length > 0;
            if (dirty && conflictRef.current && !await GlobalModal.confirm(
                '放弃未保存的修改？', '请先复制要保留的内容。', { confirmText: '放弃修改', destructive: true },
            )) return;
            if (dirty && hasContent && !conflictRef.current) {
                const ok = await persistDraft();
                if (!ok) return;
            }
            setDraft(undefined);
            return;
        }
        setItem(undefined);
        setError('');
    };

    const removeNote = async (target: DotPlan) => {
        if (busy || savingRef.current) return;
        const confirmed = await GlobalModal.confirm(
            target.scope === 'global' ? '从所有 Dot 删除这条随记？' : '删除这条随记？',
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

    const [choosing, setChoosing] = React.useState(false);
    const [copied, setCopied] = React.useState('');
    const quoteNote = async (source: DotPlanRow) => {
        try {
            setBusy(true);
            const full = await readDotPlan(scope, source.id);
            setItem(full);
            setChoosing(true);
        } catch { setError('这条随记不可用，可能已删除、迁出或无权访问。'); }
        finally { setBusy(false); }
    };
    React.useEffect(() => { if (!item) setChoosing(false); setCopied(''); }, [item?.id, item?.scope]);
    const useNote = async (target: ReferenceDraft['target'] | 'chat') => {
        if (!item) return;
        setBusy(true);
        try {
            const latest = await readDotPlan(scope, item.id);
            if (latest.scope !== item.scope) throw Error();
            if (target !== 'chat' && target !== 'duty' && latest.scope !== 'global') throw Error();
            const token = noteReference(latest);
            if (target === 'chat') onQuoteToChat?.(token);
            else onReference?.({ target, token });
            setItem(undefined);
        } catch { setError('随记已删除、迁出或无权访问，请刷新后重试。'); }
        finally { setBusy(false); }
    };
    const copyReference = async () => {
        if (!item) return;
        try { setCopied(await Clipboard.setStringAsync(noteReference(item)) ? '已复制引用' : '复制失败'); }
        catch { setCopied('复制失败'); }
    };

    const selectTag = (next: string) => {
        generation.current++;
        setList(undefined);
        setTag(tag.toLowerCase() === next.toLowerCase() ? '' : next);
    };
    const counts = list?.tagCounts ?? [];
    const selectedCount = counts.find(t => t.name.toLowerCase() === tag.toLowerCase())?.count ?? 0;
    const selectFilter = (next: typeof filter) => {
        if (next === filter) return;
        generation.current++;
        setList(undefined);
        setFilter(next);
    };

    const scopeLabel = pending.current
        ? '待确认 · ' + (pending.current.target === 'global' ? '全局' : dotName)
        : confirmMove
            ? global ? '全局 → 仅「' + dotName + '」可见，其他 Dot 将无法查看。'
                : '「' + dotName + '」→ 全局，同账号所有 Dot 可查看和编辑。'
            : global ? '全局 · 同账号所有 Dot 共享' : '本 Dot · ' + dotName;
    const row = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8 };
    const muted = { color: ink.secondary, fontSize: 13, lineHeight: 20 };
    const title = { color: colors.text, fontSize: 20, lineHeight: 28, fontWeight: '600' as const };
    const button = (label: string, onPress: () => void, name = label, primary = false, compact = false, scopeButton = false) =>
        <Pressable accessibilityRole="button" accessibilityLabel={name} disabled={busy || savingRef.current} onPress={onPress}
            aria-selected={scopeButton ? primary : undefined} accessibilityState={scopeButton ? { selected: primary } : undefined}
            style={{
                minHeight: compact ? 32 : 40,
                justifyContent: 'center',
                paddingHorizontal: compact ? 10 : 14,
                borderRadius: 10,
                backgroundColor: primary ? colors.surfaceSelected : colors.surfaceHigh,
                opacity: busy || savingRef.current ? 0.5 : 1,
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
            {button(filter === 'global' ? '＋ 记全局' : '＋ 记一条', startCreate, filter === 'global' ? '新建全局随记' : '新建随记', true, true)}
        </View>
        <View style={row}>
            {button('本 Dot', () => selectFilter('dot'), '本 Dot 随记', filter === 'dot', true, true)}
            {button('全局', () => selectFilter('global'), '全局随记', filter === 'global', true, true)}
            {button('全部', () => selectFilter('all'), '全部随记', filter === 'all', true, true)}
        </View>
        <View style={[row, { gap: 6 }]}>
            <TextInput
                testID="dot-note-search"
                accessibilityLabel="搜索随记"
                placeholder="搜索标题、正文、链接或标签"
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
            {query.length > 0 && button('清除', () => { setQuery(''); }, '清除随记搜索', false, true)}
        </View>
        {(!!counts.length || !!tag) && <View style={[row, { flexWrap: 'wrap', gap: 6 }]}>
            {!!tag && <TagChip name={tag} suffix={' · ' + selectedCount + ' ×'} label="清除标签筛选"
                active onPress={() => selectTag('')} />}
            {counts.slice(0, more ? counts.length : 5).map(({ name, count }) => name.toLowerCase() !== tag.toLowerCase() &&
                <TagChip key={name} name={name} suffix={' · ' + count}
                    label={'筛选标签 ' + name + ' ' + count} onPress={() => selectTag(name)} />)}
            {counts.length > 5 && button(more ? '收起标签' : '更多标签', () => setMore(!more), undefined, false, true)}
        </View>}
        {!showing && feedback}
        {!list && !error && <Text style={muted}>正在读取随记…</Text>}
        {list?.items.length === 0 && (
            <Text style={muted}>
                {activeQuery || tag
                    ? '没有匹配的随记。'
                    : filter === 'dot' ? '本 Dot 暂无随记。' : filter === 'global' ? '暂无全局随记。'
                    : '这里可以自由记想法、草稿和链接，无需填标题或分类。也可以在对话消息下点击「存随记」或让 Dot 帮忙记下。'}
            </Text>
        )}
        <Text style={muted}>引用随记后会按需读取最新内容，修改后无需重新引用。</Text>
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
                {!!note.tags?.length && <View style={[row, { flexWrap: 'wrap', gap: 6 }]}>
                    {note.tags.map(name => <TagChip key={name} name={name} label={'按标签筛选 ' + name}
                        onPress={() => selectTag(name)} />)}
                </View>}
                <View style={[row, { justifyContent: 'space-between', marginTop: 2 }]}>
                    <Text style={[muted, { fontSize: 12 }]}>
                        <Text style={{ color: note.scope === 'global' ? colors.textLink : colors.text, fontWeight: '600' }}>
                            {note.scope === 'global' ? '全局' : '本 Dot'}
                        </Text> · {stamp(note.updatedAt)}
                    </Text>
                    {note.source && onSource && button('查看原文', () => onSource(note.source!), '查看原文', false, true)}
                    {onQuoteToChat && button('引用随记', () => void quoteNote(note), '引用随记：' + headline, true, true)}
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
                                {pending.current ? button('重试', () => void persistDraft(), '重试原操作', true, true) : draft ? (
                                    <>
                                        {onQuoteToChat && (draft.title.trim() || draft.body.trim()) && button('引用随记', async () => {
                                            if (await persistDraft({ requireContent: true }) && itemRef.current) {
                                                setDraft(undefined);
                                                setChoosing(true);
                                            }
                                        }, '保存并引用随记', false, true)}
                                        {button('保存', () => void persistDraft({ requireContent: true }), '保存随记', true, true)}
                                        {button('完成', () => void close(), '完成编辑随记', false, true)}
                                    </>
                                ) : item && (
                                    <>
                                        {onQuoteToChat && button('引用随记', () => setChoosing(!choosing), '引用随记', true, true)}
                                        {button('编辑', startEdit, '编辑随记', true, true)}
                                        {button(global ? '全局删除' : '删除', () => void removeNote(item), '删除随记', false, true)}
                                        {button('关闭', () => void close(), '关闭随记', false, true)}
                                    </>
                                )}
                            </View>
                            <View style={[row, { flexWrap: 'wrap' }]}>
                                <Text style={[muted, { flex: 1 }]}>
                                    {scopeLabel}
                                </Text>
                                {item && <CopyNoteId key={item.id} id={item.id} />}
                                {!pending.current && (confirmMove ? <>
                                    {button('取消', () => setConfirmMove(false), '取消移动', false, true)}
                                    {button('确认移动', () => void persistDraft({ moveTo: destination, requireContent: true }), '确认移动', true, true)}
                                </> : button(global ? '转为本 Dot' : '转为全局', () => {
                                    if (savingRef.current) return;
                                    if (item) setConfirmMove(true);
                                    else setCreateScope(destination);
                                }, undefined, false, true))}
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
                                <NoteTags scope={scope} tags={draft.tags}
                                    onChange={tags => setDraft(prev => prev && { ...prev, tags, requestId: randomUUID() })} />
                                <DotDocumentInput
                                    testID="dot-note-body-input"
                                    accessibilityLabel="随记正文"
                                    placeholder="自由记想法、草稿或链接，支持 Markdown（不自动派活）"
                                    value={draft.body}
                                    editable={!busy}
                                    maxLength={40000}
                                    onChangeText={body => setDraft(prev => prev && { ...prev, body, requestId: randomUUID() })}
                                />
                            </> : item && <ScrollView contentContainerStyle={{ gap: 12, paddingBottom: 20 }}>
                                {choosing && <View style={{ gap: 8 }}>
                                    <Text style={muted}>按需读取最新内容，修改后无需重新引用。添加到指令后，请核对草稿再保存。</Text>
                                    <View style={[row, { flexWrap: 'wrap' }]}>
                                        {button('插入当前对话', () => void useNote('chat'), undefined, true)}
                                        {global && button('添加到全局偏好', () => void useNote('global'))}
                                        {canEditDuty && button('添加到本 Dot 职责', () => void useNote('duty'))}
                                        {global && button('添加到通用执行要求', () => void useNote('account'))}
                                        {global && canEditWorker && button('添加到本 Dot 执行要求', () => void useNote('worker'))}
                                        {button('复制引用文本', () => void copyReference())}
                                    </View>
                                    {!global && <Text style={muted}>私有随记仅限本 Dot 的职责和对话，不发送给执行器。</Text>}
                                    {!!copied && <Text accessibilityLiveRegion="polite" style={muted}>{copied}</Text>}
                                </View>}
                                {account && <InstructionUses id={item.id} account={account} partial={partial}
                                    dots={dots?.filter(dot => global || dot.id === scope.dotId) ?? []} />}
                                {item.title.trim().length > 0 && (
                                    <Text selectable accessibilityRole="header" style={title}>{item.title}</Text>
                                )}
                                <Text style={[muted, { fontSize: 12 }]}>{stamp(item.updatedAt)} 更新 · 仅记录，不自动派活</Text>
                                {!!item.tags?.length && <View style={[row, { flexWrap: 'wrap' }]}>
                                    {item.tags.map(name => <TagChip key={name} name={name} />)}
                                </View>}
                                {item.source && <View style={{ gap: 6, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.divider, backgroundColor: colors.surfaceHigh }}>
                                    {onSource && button(
                                        clipLabels[item.source.kind] + ' · ' + stamp(item.source.at) + (item.source.archiveHint ? ' · 原文见离线备份' : ' · 查看原文'),
                                        () => { setItem(undefined); onSource(item.source!); },
                                        item.source.archiveHint ? '原文见离线备份' : '查看原文',
                                    )}
                                    {!!item.source.archiveHint && (
                                        <Text selectable style={[muted, { fontSize: 12 }]}>
                                            原文见离线备份 · {item.source.archiveHint}（原始标识 {item.source.sessionId}/{item.source.id}）
                                        </Text>
                                    )}
                                    {!!item.source.excerpt && (
                                        <Text selectable style={[muted, { fontSize: 13 }]}>原文摘录：{item.source.excerpt}</Text>
                                    )}
                                    {!!item.source.attachments?.length && (
                                        <View style={{ gap: 4 }}>
                                            <Text style={[muted, { fontSize: 12 }]}>关联附件引用：</Text>
                                            {item.source.attachments.map(att => (
                                                <Text key={att.ref} selectable style={[muted, { fontSize: 12 }]}>
                                                    • {att.name ? `${att.name} (${att.ref})` : att.ref}
                                                </Text>
                                            ))}
                                        </View>
                                    )}
                                </View>}
                                <MarkdownView markdown={item.body || item.title} preserveWhitespace />
                            </ScrollView>}
                        </View>
                    </KeyboardAvoidingView>
                </SafeAreaView>
            </SafeAreaProvider>
        </Modal>}
    </View>;
}

function InstructionUses({ id, account, dots, partial }: {
    id: string; account: { server: string; token: string }; dots: readonly TestloopDot[]; partial?: boolean;
}) {
    const { theme: { colors } } = useUnistyles();
    const global = useDotGlobalInstructions(account.server, account.token).value;
    const worker = useDotWorkerInstructions(account.server, account.token).value;
    const instructions: [string, string | undefined][] = [['全局偏好', global?.text], ['通用执行要求', worker?.text]];
    for (const dot of dots) instructions.push([dot.name + ' · 职责', dot.instruction], [dot.name + ' · 执行要求', dot.workerInstruction]);
    const labels = visibleReferences(id, instructions);
    return <Text style={{ color: colors.textSecondary, fontSize: 13 }}>
        可见指令引用 · {labels.join('、') || '暂未发现'}{(partial || !global || !worker) && '（部分指令未加载）'}
    </Text>;
}
