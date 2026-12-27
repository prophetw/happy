import * as React from 'react';
import { AppState, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { listDotPlans, readDotPlan, writeDotPlan, type DotPlan, type PlanList } from '@/sync/dotPlans';
import type { DotTodoScope } from '@/sync/dotTodos';
import { dotPanelColors } from './dotPanelColors';

type Draft = { title: string; body: string; requestId: string };
const stamp = (date: string) => new Date(date).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

export function DotPlanPanel({ scope, visible }: { scope: DotTodoScope; visible: boolean }) {
    const { theme } = useUnistyles();
    const { colors } = theme, ink = dotPanelColors(theme);
    const [list, setList] = React.useState<PlanList>();
    const [item, setItem] = React.useState<DotPlan>();
    const [draft, setDraft] = React.useState<Draft>();
    const [error, setError] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const generation = React.useRef(0);
    const paged = (list?.items.length ?? 0) > 30;
    const showing = !!(item || draft);
    const refresh = React.useCallback(async (offset = 0) => {
        const current = ++generation.current;
        try {
            const page = await listDotPlans(scope, offset);
            if (current !== generation.current) return;
            setList(old => offset && old ? { ...page, items: [...old.items,
                ...page.items.filter(row => !old.items.some(i => i.id === row.id))] } : page);
            setError('');
        } catch {
            if (current === generation.current) setError('暂时无法读取，请刷新重试。');
        }
    }, [scope]);
    React.useEffect(() => {
        if (!visible || showing || paged) return;
        void refresh();
        const timer = setInterval(() => {
            if (AppState.currentState === 'active') void refresh();
        }, 30000);
        return () => { clearInterval(timer); generation.current++; };
    }, [visible, showing, refresh, paged]);

    const open = async (id: string) => {
        setBusy(true);
        setError('');
        try { setItem(await readDotPlan(scope, id)); }
        catch { setError('暂时无法打开，请刷新重试。'); }
        finally { setBusy(false); }
    };
    const edit = () => {
        setError('');
        setDraft({ title: item?.title ?? '', body: item?.body ?? '', requestId: randomUUID() });
    };
    const close = () => {
        if (busy) return;
        if (draft) setDraft(undefined);
        else { setItem(undefined); if (paged) void refresh(); }
        setError('');
    };
    const save = async () => {
        if (!draft || busy) return;
        const changes = { title: draft.title.trim(), body: draft.body };
        if (!changes.title) { setError('请填写标题。'); return; }
        setBusy(true);
        try {
            const saved = await writeDotPlan(scope, draft.requestId, item
                ? { operation: 'update', id: item.id, revision: item.revision, changes }
                : { operation: 'create', ...changes });
            setItem({ ...changes, ...saved, updatedAt: new Date().toISOString() });
            setDraft(undefined);
            setError('');
        } catch (e) {
            setError(e instanceof Error && e.message === 'dot_plan_revision_conflict'
                ? '另一端已修改，草稿仍在。请复制修改的内容，关闭后重新打开最新记录。'
                : '保存未确认，草稿仍在，请重试。');
        } finally { setBusy(false); }
    };

    const row = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8 };
    const muted = { color: ink.secondary, fontSize: 13, lineHeight: 21 };
    const title = { color: colors.text, fontSize: 21, lineHeight: 30, fontWeight: '600' as const };
    const button = (label: string, onPress: () => void, name = label, primary = false) =>
        <Pressable accessibilityRole="button" accessibilityLabel={name} disabled={busy} onPress={onPress}
            style={{ minHeight: 42, justifyContent: 'center', paddingHorizontal: 14, borderRadius: 10,
                backgroundColor: primary ? colors.surfaceSelected : colors.surfaceHigh, opacity: busy ? 0.5 : 1 }}>
            <Text style={{ color: primary ? colors.textLink : colors.text, fontWeight: '600', fontSize: 14 }}>{label}</Text>
        </Pressable>;
    const feedback = error ? <Text accessibilityRole="alert" selectable style={{ ...muted, color: ink.failure }}>{error}</Text> : null;
    return <View testID="dot-plan-panel" style={{ gap: 12 }}>
        <View style={row}>
            <Text style={[title, { flex: 1, fontSize: 18 }]}>方案</Text>
            {button('刷新', () => void refresh(), '刷新方案')}
            {button('＋ 新建', edit, '新建方案', true)}
        </View>
        {!showing && feedback}
        {!list && !error && <Text style={muted}>正在读取方案…</Text>}
        {list?.items.length === 0 && <Text style={muted}>这里可以记录想法和决定。也可以在对话里说“把刚才的讨论整理成方案”。</Text>}
        {list?.items.map(plan => <Pressable key={plan.id} accessibilityRole="button" accessibilityLabel={'查看方案：' + plan.title}
            disabled={busy} onPress={() => void open(plan.id)}
            style={{ padding: 14, gap: 6, backgroundColor: colors.surface, borderRadius: 12, borderWidth: 1, borderColor: colors.divider }}>
            <Text numberOfLines={3} style={[title, { fontSize: 16, lineHeight: 24 }]}>{plan.title}</Text>
            <Text style={muted}>{stamp(plan.updatedAt)} 更新</Text>
        </Pressable>)}
        {list?.nextOffset != null && button('更多方案', () => void refresh(list.nextOffset!))}
        {showing && <Modal transparent visible animationType="fade" onRequestClose={close}>
            <SafeAreaProvider>
                <SafeAreaView style={{ flex: 1, backgroundColor: '#00000066' }}>
                    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                        style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                        <View testID="dot-plan-document" style={{ width: '100%', maxWidth: 760, height: '94%', maxHeight: 900,
                            backgroundColor: colors.surface, padding: 18, gap: 14, borderRadius: 16 }}>
                            <View style={row}>
                                <Text style={[muted, { flex: 1 }]}>{draft ? item ? '编辑方案' : '新建方案' : '方案'}</Text>
                                {button(draft ? '取消' : '关闭', close)}
                                {draft ? button('保存', () => void save(), '保存方案', true) : button('编辑', edit, '编辑方案', true)}
                            </View>
                            {feedback}
                            {draft ? <>
                                <TextInput style={[title, { paddingVertical: 10, borderBottomWidth: 1, borderColor: colors.divider }]}
                                    accessibilityLabel="方案标题" placeholder="标题" placeholderTextColor={ink.secondary} maxLength={160}
                                    editable={!busy} value={draft.title} onChangeText={v => setDraft({ ...draft, title: v, requestId: randomUUID() })} />
                                <TextInput accessibilityLabel="方案正文" placeholder="记录讨论、结论或想法，支持 Markdown"
                                    placeholderTextColor={ink.secondary} value={draft.body} editable={!busy} multiline scrollEnabled maxLength={40000}
                                    onChangeText={body => setDraft({ ...draft, body, requestId: randomUUID() })}
                                    style={{ flex: 1, minHeight: 0, textAlignVertical: 'top', color: colors.text, fontSize: 16, lineHeight: 27 }} />
                            </> : item && <ScrollView contentContainerStyle={{ gap: 14, paddingBottom: 20 }}>
                                <Text selectable accessibilityRole="header" style={title}>{item.title}</Text>
                                <MarkdownView markdown={item.body} />
                            </ScrollView>}
                        </View>
                    </KeyboardAvoidingView>
                </SafeAreaView>
            </SafeAreaProvider>
        </Modal>}
    </View>;
}
