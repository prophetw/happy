import * as React from 'react';
import { Modal, Platform, Pressable, ScrollView, Text, TextInput, View, KeyboardAvoidingView, AppState } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { listDotPlans, readDotPlan, writeDotPlan, planError, type DotPlan, type PlanList, type PlanDraft, type PlanCommand } from '@/sync/dotPlans';
import type { DotTodoScope } from '@/sync/dotTodos';
import { dotPanelColors } from './dotPanelColors';

const labels: Record<string, string> = {
    draft: '讨论稿', pending: '待推进', preparing: '准备中', queued: '排队中', running: '执行中', observing: '等待回传',
    blocked: '受阻', failed: '执行失败', canceled: '已取消', review: '待验收', rejected: '待修改', passed: '验收通过',
    done: '已完成', unavailable: '来源失效',
};
const stamp = (date: string) => new Date(date).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
const ready = (status: string) => ['pending', 'rejected', 'failed', 'canceled', 'unavailable'].includes(status);
const draftFor = (item?: DotPlan): PlanDraft => ({ title: item?.title ?? '', body: item?.body ?? '',
    steps: item?.steps.map(({ id, text, dependsOn }) => ({ id, text, ...(dependsOn ? { dependsOn } : {}) })) ?? [] });

export function DotPlanPanel({ scope, onDiscuss, onWork, onContinue, visible }: {
    scope: DotTodoScope; visible: boolean;
    onDiscuss: (messageId?: string) => void;
    onWork: (id: string, title: string) => void;
    onContinue: (text: string) => void;
}) {
    const { theme } = useUnistyles();
    const { colors } = theme, ink = dotPanelColors(theme);
    const [list, setList] = React.useState<PlanList>();
    const [query, setQuery] = React.useState('');
    const [archived, setArchived] = React.useState(false);
    const [item, setItem] = React.useState<DotPlan>();
    const [selected, setSelected] = React.useState<string>();
    const [draft, setDraft] = React.useState<PlanDraft>();
    const [conflict, setConflict] = React.useState<DotPlan>();
    const [preview, setPreview] = React.useState(false);
    const [history, setHistory] = React.useState(false);
    const [link, setLink] = React.useState<{ stepId: string; taskId: string }>();
    const [error, setError] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    const [retry, setRetry] = React.useState<{ id: string; command: PlanCommand }>();
    const generation = React.useRef(0), writing = React.useRef(false), reading = React.useRef(false);
    const refresh = React.useCallback(async (offset = 0, quiet = false) => {
        if (writing.current || quiet && reading.current) return;
        const request = ++generation.current;
        reading.current = true;
        if (!quiet) setBusy(true);
        try {
            if (selected) {
                const value = await readDotPlan(scope, selected);
                if (request === generation.current) setItem(value);
            } else {
                const value = await listDotPlans(scope, query.trim(), archived, offset);
                if (request === generation.current) setList(previous => offset && previous
                    ? { ...value, items: [...previous.items, ...value.items.filter(v => !previous.items.some(p => p.id === v.id))] } : value);
            }
            if (request === generation.current && !quiet) setError('');
        } catch (cause) {
            if (request === generation.current) setError(planError(cause));
        } finally {
            if (request === generation.current) { setBusy(false); reading.current = false; }
        }
    }, [scope, query, archived, selected]);
    const editing = Boolean(draft);
    React.useEffect(() => {
        if (!visible || editing || retry) return;
        const wait = setTimeout(() => void refresh(), !selected && query ? 250 : 0);
        return () => { clearTimeout(wait); generation.current++; reading.current = false; };
    }, [refresh, visible, editing, retry]);
    const watching = item?.steps.some(s => ['preparing','queued','running','observing','blocked'].includes(s.status));
    React.useEffect(() => {
        if (!visible || editing || retry || (!selected && (list?.items.length ?? 0) > 20)) return;
        const interval = setInterval(() => {
            if (AppState.currentState === 'active') void refresh(0, true);
        }, watching ? 6000 : 30000);
        return () => clearInterval(interval);
    }, [refresh, visible, editing, retry, selected, watching, list?.items.length]);

    const open = (id?: string) => {
        setSelected(id); setItem(undefined); setHistory(false); setLink(undefined); setPreview(false); setError('');
        if (!id) setList(undefined);
    };
    const write = async (command: PlanCommand, id = randomUUID()) => {
        if (writing.current) return;
        writing.current = true;
        generation.current++;
        setSaving(true); setBusy(false); setError('');
        try {
            const result = await writeDotPlan(scope, id, command);
            setRetry(undefined); setDraft(undefined); setLink(undefined); setPreview(false);
            if (command.operation === 'update' && command.changes.archived !== undefined) {
                setArchived(command.changes.archived); open();
            } else if (result.id !== selected) open(result.id);
            else if (!draft && !retry) {
                writing.current = false;
                await refresh();
            }
        } catch (cause) {
            setError(planError(cause));
            if (draft && item && cause instanceof Error && cause.message === 'dot_plan_revision_conflict') {
                try { setConflict(await readDotPlan(scope, item.id)); }
                catch (readError) { setError(planError(readError)); }
            }
            if (!(cause instanceof Error) || !/^(dot_plan_|assistant_)/.test(cause.message) || cause.message === 'dot_plan_invalid_response')
                setRetry({ id, command });
            else setRetry(undefined);
        } finally { writing.current = false; setSaving(false); }
    };
    const row = { flexDirection: 'row' as const, alignItems: 'center' as const, flexWrap: 'wrap' as const, gap: 6 };
    const text = { color: colors.text, fontSize: 15, lineHeight: 23 };
    const muted = { color: ink.secondary, fontSize: 13, lineHeight: 20 };
    const title = { color: colors.text, fontSize: 18, lineHeight: 26, fontWeight: '600' as const };
    const field = { ...text, borderWidth: 1, borderColor: colors.divider, borderRadius: 10, padding: 10, backgroundColor: colors.surface, minHeight: 44 };
    const rule = { borderTopWidth: 1, borderTopColor: colors.divider, paddingTop: 12 };
    const button = (label: string, onPress: () => void, primary = false, disabled = false, name = label) =>
        <Pressable accessibilityRole="button" accessibilityLabel={name} disabled={saving || disabled} onPress={onPress}
            style={{ minHeight: 40, justifyContent: 'center', paddingHorizontal: 11, borderRadius: 10,
                backgroundColor: primary ? colors.surfaceSelected : colors.surfaceHigh, opacity: saving || disabled ? 0.45 : 1 }}>
            <Text style={{ color: primary ? colors.textLink : colors.text, fontWeight: primary ? '600' : '400', fontSize: 14 }}>{label}</Text>
        </Pressable>;
    const feedback = error ? <View style={{ gap: 6 }}>
        <Text accessibilityRole="alert" selectable style={[muted, { color: ink.failure }]}>{error}</Text>
        {retry && button('用原请求重试', () => void write(retry.command, retry.id), true)}
    </View> : null;
    const progress = (plan: PlanList['items'][number]) => {
        const color = ['failed','rejected','blocked'].includes(plan.status) ? ink.failure : plan.status === 'review' ? ink.attention : ink.progress;
        return <View style={{ gap: 7 }}>
            <View style={row}>
                <Text style={[muted, { color, fontWeight: '600' }]}>{labels[plan.status]}</Text>
                <Text style={muted}>{plan.total ? plan.completed + ' / ' + plan.total + ' 步' : '暂无步骤'}</Text>
                <Text style={[muted, { marginLeft: 'auto' }]}>{stamp(plan.updatedAt)}</Text>
            </View>
            {plan.total > 0 && <View style={{ height: 5, backgroundColor: colors.divider, borderRadius: 4 }}>
                <View style={{ height: 5, width: (100 * plan.completed / plan.total) + '%' as `${number}%`, backgroundColor: ink.progress, borderRadius: 4 }} />
            </View>}
            {!!plan.current && <Text style={muted} numberOfLines={2}>当前 · {plan.current}</Text>}
        </View>;
    };
    const startEdit = () => { setConflict(undefined); setPreview(false); setDraft(draftFor(item)); setError(''); };
    const renderList = () => <View style={{ gap: 12 }}>
        <View style={row}>
            {button('进行中', () => { setArchived(false); setList(undefined); if (!archived) void refresh(); }, !archived)}
            {button('已归档', () => { setArchived(true); setList(undefined); if (archived) void refresh(); }, archived)}
            <View style={{ marginLeft: 'auto' }}>{button('＋ 新建', startEdit, true, !!retry, '新建方案')}</View>
        </View>
        <TextInput style={field} accessibilityLabel="搜索方案" value={query} onChangeText={setQuery} maxLength={200}
            placeholderTextColor={colors.textSecondary} placeholder="搜索标题、正文或步骤" returnKeyType="search" />
        {list?.items.map((plan, index) => <View key={plan.id} style={{ gap: 8 }}>
            {(index === 0 || list.items[index - 1].pinned !== plan.pinned) && <Text style={muted}>
                {plan.pinned ? '置顶' : archived ? '归档方案' : '最近更新'}</Text>}
            <Pressable accessibilityRole="button" accessibilityLabel={'查看方案：' + plan.title} onPress={() => open(plan.id)}
                style={{ borderWidth: 1, borderColor: colors.divider, padding: 14, gap: 9, borderRadius: 14, backgroundColor: colors.surface }}>
                <Text style={{ ...text, fontWeight: '600', fontSize: 16 }} numberOfLines={3}>{plan.title}</Text>
                {progress(plan)}
            </Pressable>
        </View>)}
        {busy && <Text style={muted}>正在读取方案…</Text>}
        {!busy && !error && list?.items.length === 0 && <Text style={muted}>
            {query ? '没有匹配的方案。' : archived ? '还没有归档方案。' : '把值得保留的讨论写成方案。也可以在对话里说“整理成方案，先保存不开发”。'}</Text>}
        {list?.nextOffset != null && button('更多方案', () => void refresh(list.nextOffset!), false, busy)}
        {button('刷新方案', () => void refresh(), false, busy)}
    </View>;
    const renderDetail = (plan: DotPlan) => {
        const target = { id: plan.id, revision: plan.revision };
        const change = (changes: { pinned?: boolean; archived?: boolean }) => void write({ ...target, operation: 'update', changes });
        const execute = (step: DotPlan['steps'][number]) => onContinue('请执行方案 ' + plan.id + ' 第 ' + plan.revision
            + ' 版的指定步骤 ' + step.id + '。先读取本 Dot 方案，仅执行第 ' + (plan.steps.indexOf(step) + 1) + ' 步，核对依赖和原有授权，派发时关联到该步骤。');
        const depends = (step: DotPlan['steps'][number]) => plan.steps.find(s => step.dependsOn === s.id);
        const canRun = (step: DotPlan['steps'][number]) => ready(step.status) && (!step.dependsOn || depends(step)?.done);
        const next = plan.steps.find(canRun);
        return <View style={{ gap: 12 }}>
            <View style={row}>
                {button('编辑', startEdit, true, !!retry, '编辑方案')}
                {button(plan.pinned ? '取消置顶' : '置顶', () => change({ pinned: !plan.pinned }), false, !!retry)}
                {button(plan.archived ? '恢复' : '归档', () => change({ archived: !plan.archived }), false, !!retry)}
                {button('展开阅读', () => setPreview(true))}
            </View>
            <Text selectable accessibilityRole="header" style={[title, { fontSize: 21, lineHeight: 29 }]}>{plan.title}</Text>
            {progress(plan)}
            {!plan.archived && !!next && <View style={row}>
                {button('继续推进', () => execute(next), true, !!retry)}
                {button('持续推进', () => onContinue('请按本 Dot 方案 ' + plan.id + ' 第 ' + plan.revision
                    + ' 版持续推进。先读方案，按原范围、步骤依赖和验收要求走持续授权，把工作项关联到对应步骤。超出范围或有阻塞先停下说明。'), false, !!retry)}
            </View>}
            {!plan.archived && !!next && <Text style={muted}>推进会先填入对话草稿，核对发送后才执行。</Text>}
            <View style={[rule, { gap: 8 }]}>
                <Text style={title}>步骤</Text>
                {plan.steps.length === 0 && <Text style={muted}>编辑方案可添加步骤。</Text>}
                {plan.steps.map((step, index) => {
                    const check = (done: boolean) => void write({ ...target, operation: 'check', stepId: step.id, done });
                    const canCheck = step.done || step.status === 'review' || step.status === 'pending' && canRun(step);
                    const prior = depends(step);
                    return <View key={step.id} style={{ backgroundColor: colors.surfaceHigh, borderRadius: 12, padding: 10, gap: 5 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
                            <Pressable accessibilityRole="checkbox" accessibilityLabel={'勾选步骤 ' + (index + 1)}
                                accessibilityState={{ checked: step.done, disabled: !canCheck }} disabled={!canCheck || saving || !!retry}
                                onPress={() => check(!step.done)} style={{ width: 36, minHeight: 40, paddingTop: 2 }}>
                                <View style={{ width: 21, height: 21, borderWidth: 1.5, borderRadius: 6, alignItems: 'center', justifyContent: 'center',
                                    borderColor: step.done ? ink.progress : canCheck ? ink.secondary : colors.divider }}>
                                    {step.done && <Text style={{ color: ink.progress }}>✓</Text>}
                                </View>
                            </Pressable>
                            <View style={{ flex: 1, gap: 3 }}>
                                <Text selectable style={text}>{index + 1}. {step.text}</Text>
                                <Text style={[muted, { color: step.done ? ink.progress : ['rejected','failed','blocked'].includes(step.status) ? ink.failure : ink.secondary }]}>
                                    {labels[step.status]}{prior ? ' · 依赖第 ' + (plan.steps.indexOf(prior) + 1) + ' 步' : ''}</Text>
                            </View>
                        </View>
                        {step.tasks.map((task, i) => <Pressable key={task.taskId} accessibilityRole="button" disabled={task.status === 'unavailable'}
                            onPress={() => onWork(task.taskId, step.text)} style={{ paddingVertical: 9 }}>
                            <Text style={[muted, { color: colors.textLink }]}>工作 {i + 1} · {labels[task.status]} · {task.taskId.slice(0, 8)} ›</Text>
                        </Pressable>)}
                        {!plan.archived && <View style={row}>
                            {canRun(step) && button('执行第 ' + (index + 1) + ' 步', () => execute(step), true, !!retry)}
                            {step.status === 'review' && button('验收通过', () => check(true), true, !!retry)}
                            {step.status === 'review' && button('退回修改', () => check(false), false, !!retry)}
                            {canRun(step) && button('关联工作', () => setLink({ stepId: step.id, taskId: '' }), false, !!retry, '关联工作 ' + (index + 1))}
                        </View>}
                        {link?.stepId === step.id && <View style={{ gap: 6 }}>
                            <TextInput style={field} value={link.taskId} onChangeText={taskId => setLink({ ...link, taskId })} accessibilityLabel="工作项 ID"
                                placeholder="本 Dot 工作项 ID" placeholderTextColor={colors.textSecondary} />
                            <View style={row}>
                                {button('确认关联', () => void write({ ...target, operation: 'link', stepId: step.id, taskId: link.taskId.trim() }), true, !!retry)}
                                {button('取消', () => setLink(undefined))}
                            </View>
                        </View>}
                    </View>;
                })}
            </View>
            {!!plan.body && <View style={rule}><MarkdownView markdown={plan.body} /></View>}
            <View style={[row, rule]}>
                {plan.source.sessionId === scope.dotSessionId ? button('相关讨论', () => onDiscuss(plan.source.messageId))
                    : <Text style={muted}>原讨论已清空，方案仍保留。</Text>}
                {button(history ? '收起历史' : '修改历史', () => setHistory(!history))}
                <Text style={muted}>第 {plan.revision} 版</Text>
            </View>
            {history && plan.history.map(entry => <Text key={entry.revision} selectable style={muted}>
                {stamp(entry.at)} · 第 {entry.revision} 版 · {entry.actor}　{entry.summary}</Text>)}
        </View>;
    };
    const editor = (value: PlanDraft) => {
        const changeSteps = (steps: PlanDraft['steps']) => setDraft({ ...value, steps });
        const move = (index: number, dest: number) => {
            const steps = [...value.steps];
            steps.splice(dest, 0, ...steps.splice(index, 1));
            changeSteps(steps);
        };
        const setStep = (index: number, changes: Partial<PlanDraft['steps'][number]>) =>
            changeSteps(value.steps.map((s, i) => i === index ? { ...s, ...changes } : s));
        return <>
            {conflict && item && <View style={{ gap: 10, backgroundColor: colors.surfaceHigh, padding: 12, borderRadius: 12 }}>
                <Text style={text}>已保存的第 {conflict.revision} 版 · {conflict.title}</Text>
                <Text style={muted} selectable>{conflict.body}</Text>
                {conflict.steps.map((s, i) => <Text style={muted} key={s.id} selectable>{i + 1}. {s.text}</Text>)}
                <Text style={muted}>核对后保留你改过的字段，其余采用新版。再次点保存才会写入。</Text>
                {button('核对后合并到草稿', () => {
                    const original = draftFor(item), latest = draftFor(conflict);
                    setDraft({
                        title: value.title === original.title ? latest.title : value.title,
                        body: value.body === original.body ? latest.body : value.body,
                        steps: JSON.stringify(value.steps) === JSON.stringify(original.steps) ? latest.steps : value.steps,
                    });
                    setItem(conflict); setConflict(undefined); setError('');
                }, true)}
            </View>}
            <TextInput accessibilityLabel="方案标题" value={value.title} maxLength={160} style={[field, { fontWeight: '600', fontSize: 18 }]}
                onChangeText={v => setDraft({ ...value, title: v })} placeholder="方案标题" placeholderTextColor={colors.textSecondary} />
            <Text style={muted}>正文 · Markdown</Text>
            {preview ? <MarkdownView markdown={value.body} /> :
                <TextInput accessibilityLabel="方案正文" multiline scrollEnabled maxLength={40000} value={value.body}
                    onChangeText={body => setDraft({ ...value, body })} style={[field, { height: 285, fontSize: 16, lineHeight: 26, textAlignVertical: 'top' }]}
                    placeholder="写下背景、目标、结论和决策理由…" placeholderTextColor={colors.textSecondary} />}
            <View style={[row, rule]}><Text style={[title, { flex: 1 }]}>步骤</Text>
                {button('添加步骤', () => changeSteps([...value.steps, { id: randomUUID(), text: '' }]), true, value.steps.length >= 60)}
            </View>
            {value.steps.map((step, i) => {
                const dependency = value.steps.findIndex(s => s.id === step.dependsOn);
                const invalid = !!step.dependsOn && (dependency < 0 || dependency >= i);
                return <View key={step.id} style={{ gap: 5 }}>
                    <TextInput accessibilityLabel={'步骤 ' + (i + 1)} maxLength={500} multiline value={step.text} style={field}
                        placeholder={'第 ' + (i + 1) + ' 步'} placeholderTextColor={colors.textSecondary} onChangeText={text => setStep(i, { text })} />
                    <View style={row}>
                        {button('↑', () => move(i, i - 1), false, !i, '上移步骤 ' + (i + 1))}
                        {button('↓', () => move(i, i + 1), false, i === value.steps.length - 1, '下移步骤 ' + (i + 1))}
                        {(!!i || !!step.dependsOn) && button(step.dependsOn ? invalid ? '解除依赖' : '依赖第 ' + (dependency + 1) + ' 步' : '依赖上步',
                            () => setStep(i, { dependsOn: step.dependsOn ? undefined : value.steps[i - 1].id }), !!step.dependsOn)}
                        {button('删除', () => changeSteps(value.steps.filter(s => s.id !== step.id)), false, false, '删除步骤 ' + (i + 1))}
                    </View>
                    {invalid && <Text style={{ ...muted, color: ink.failure }}>前置步骤已移除或排在后面，请调整后再保存。</Text>}
                </View>;
            })}
            {!!value.steps.length && button('＋ 在末尾添加', () => changeSteps([...value.steps, { id: randomUUID(), text: '' }]), false, value.steps.length >= 60)}
        </>;
    };
    const saveDraft = (value: PlanDraft) => {
        const data = { ...value, title: value.title.trim(), steps: value.steps.map(s => ({ ...s, text: s.text.trim() })) };
        if (!data.title || data.steps.some(s => !s.text)) { setError('请填写方案标题和每一步内容。'); return; }
        if (!item) return void write({ operation: 'create', ...data });
        const changes: Partial<PlanDraft> = {};
        if (data.title !== item.title) changes.title = data.title;
        if (data.body !== item.body) changes.body = data.body;
        if (JSON.stringify(data.steps) !== JSON.stringify(draftFor(item).steps)) changes.steps = data.steps;
        if (!Object.keys(changes).length) { setDraft(undefined); setPreview(false); return; }
        void write({ operation: 'update', id: item.id, revision: item.revision, changes });
    };
    const close = () => {
        if (saving) return;
        setDraft(undefined); setPreview(false); setConflict(undefined); if (!retry) setError('');
    };
    return <View testID="dot-plan-panel" style={{ gap: 12 }}>
        {!draft && feedback}
        {selected ? <>
            <View style={row}>
                {button('‹ 方案列表', () => open(), false, !!retry)}
                <View style={{ marginLeft: 'auto' }}>{button('刷新', () => void refresh(), false, busy || !!retry, '刷新方案')}</View>
            </View>
            {item ? renderDetail(item) : busy && <Text style={muted}>正在读取方案…</Text>}
        </> : renderList()}
        {(!!draft || preview) && <Modal transparent visible animationType="fade" onRequestClose={close}>
            <SafeAreaProvider>
                <SafeAreaView style={{ flex: 1, backgroundColor: '#00000066' }}>
                    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                        style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                        <View style={{ maxWidth: 800, width: '100%', maxHeight: '96%', minHeight: '72%', backgroundColor: colors.surface,
                            borderRadius: 16, padding: 16, gap: 12 }}>
                            <View style={row}>
                                <Text style={[title, { flex: 1 }]}>{draft ? item ? '编辑方案' : '新建方案' : '阅读方案'}</Text>
                                {draft && button(preview ? '写正文' : '预览', () => setPreview(!preview))}
                                {button(draft && !retry ? '取消' : '关闭', close)}
                                {draft && button('保存', () => saveDraft(draft), true, !!retry || !!conflict, '保存方案')}
                            </View>
                            {feedback}
                            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 12, paddingBottom: 20 }}>
                                {draft ? editor(draft) : item && <>
                                    <Text style={[title, { fontSize: 25, lineHeight: 34 }]} selectable>{item.title}</Text>
                                    <MarkdownView markdown={item.body} />
                                    <Text style={title}>步骤</Text>
                                    {item.steps.map((step, i) => <Text key={step.id} style={text} selectable>
                                        {i + 1}. {step.text} · {labels[step.status]}</Text>)}
                                </>}
                            </ScrollView>
                        </View>
                    </KeyboardAvoidingView>
                </SafeAreaView>
            </SafeAreaProvider>
        </Modal>}
    </View>;
}
