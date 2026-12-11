import * as React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { Modal } from '@/modal';
import { clearTodoIntent, listDotTodos, loadTodoIntent, readDotTodo, saveTodoIntent, todoPath, todoWriteRefusal, writeDotTodo,
    type DotTodo, type DotTodoFields, type DotTodoIntent, type DotTodoList, type DotTodoScope, type DotTodoStatus } from '@/sync/dotTodos';

const labels = { pending: '待做', completed: '已完成', archived: '归档' } as const;
const fields = [
    { key: 'title', label: '标题', max: 200 },
    { key: 'description', label: '说明', max: 2000, multiline: true },
    { key: 'research', label: '调研要点', max: 1500, multiline: true },
    { key: 'nextStep', label: '下一步', max: 1000, multiline: true },
    { key: 'sessionPath', label: '原会话链接', max: 209, placeholder: '/session/…' },
    { key: 'workPath', label: '工作项会话链接', max: 209, placeholder: '/session/…' },
] as const;

export function DotTodoPanel({ scope, openSource, continueTodo }: {
    scope: DotTodoScope; openSource: (id: string) => void; continueTodo: (item: DotTodo) => void;
}) {
    const { theme: { colors } } = useUnistyles();
    const [status, setStatus] = React.useState<DotTodoStatus>();
    const [query, setQuery] = React.useState('');
    const [search, setSearch] = React.useState('');
    const [list, setList] = React.useState<DotTodoList>();
    const [item, setItem] = React.useState<DotTodo>();
    const [draft, setDraft] = React.useState<DotTodoFields>();
    const [intent, setIntent] = React.useState<DotTodoIntent | null>();
    const [error, setError] = React.useState('');
    const [loading, setLoading] = React.useState(false);
    const [writing, setWriting] = React.useState(false);
    const [refresh, setRefresh] = React.useState(0);
    const mounted = React.useRef(false);
    const writeLock = React.useRef(false);
    const view = React.useRef(0);

    React.useEffect(() => {
        mounted.current = true;
        void loadTodoIntent(scope).then(value => {
            if (mounted.current) setIntent(value);
        }).catch(() => {
            if (mounted.current) setError('上次待办操作的本地回执无法读取，请重新打开待办。');
        });
        return () => { mounted.current = false; };
    }, [scope]);

    React.useEffect(() => {
        const generation = ++view.current;
        setList(undefined);
        setLoading(true);
        void listDotTodos(scope, search, status).then(value => {
            if (view.current === generation) setList(value);
        }).catch(() => {
            if (view.current === generation) setError('暂时无法读取待办，请刷新重试。');
        }).finally(() => { if (view.current === generation) setLoading(false); });
        return () => { view.current++; };
    }, [scope, search, status, refresh]);

    const reload = () => { setError(''); setRefresh(value => value + 1); };
    const more = async () => {
        if (list?.nextOffset == null || loading) return;
        const generation = view.current;
        setLoading(true);
        setError('');
        try {
            const next = await listDotTodos(scope, search, status, list.nextOffset);
            if (generation !== view.current) return;
            const rows = new Map([...list.items, ...next.items].map(row => [row.id, row]));
            setList({ ...next, items: [...rows.values()] });
        } catch {
            if (generation === view.current) setError('暂时无法加载更多待办，请重试。');
        } finally { if (generation === view.current) setLoading(false); }
    };
    const open = async (id: string) => {
        const generation = ++view.current;
        setLoading(true);
        setError('');
        try {
            const result = await readDotTodo(scope, id);
            if (generation === view.current) setItem(result);
        } catch {
            if (generation === view.current) setError('暂时无法读取这条待办，请刷新核对。');
        } finally { if (generation === view.current) setLoading(false); }
    };
    const back = () => {
        ++view.current;
        setItem(undefined);
        setDraft(undefined);
        reload();
    };
    const send = async (value: DotTodoIntent, retry = false) => {
        if (writeLock.current) return;
        writeLock.current = true;
        setWriting(true);
        setError('');
        try {
            if (!retry) {
                try { await saveTodoIntent(scope, value); }
                catch {
                    if (mounted.current) setError('无法在本机保存待重试的请求，请重新保存。');
                    return;
                }
                if (!mounted.current) return;
                setIntent(value);
            }
            const applied = await writeDotTodo(scope, value);
            await clearTodoIntent(scope, value);
            if (!mounted.current) return;
            setIntent(null);
            setDraft(undefined);
            if (applied.operation === 'delete') back();
            else {
                reload();
                // Stay on the list after creation, and re-read existing detail after edits.
                if (applied.operation === 'update' && item?.id === applied.id) {
                    try {
                        const latest = await readDotTodo(scope, applied.id);
                        if (mounted.current) setItem(latest);
                    } catch {
                        if (mounted.current) {
                            back();
                            setError('已保存，暂时无法读取更新后的待办。');
                        }
                    }
                }
            }
        } catch (failure) {
            if (!mounted.current) return;
            const refusal = todoWriteRefusal(failure);
            if (refusal) {
                await clearTodoIntent(scope, value).catch(() => {});
                if (!mounted.current) return;
                setIntent(null);
            }
            setError(refusal ?? '尚未收到写入回执。请重试上次操作，宿主会核对原请求。');
        } finally {
            writeLock.current = false;
            if (mounted.current) setWriting(false);
        }
    };
    const submit = () => {
        if (!draft) return;
        const { title, description, sessionPath, workPath } = draft;
        if (!title.trim() || !description.trim()) {
            setError('请填写标题和说明。');
            return;
        }
        if ([sessionPath, workPath].some(path => path?.trim() && !todoPath.safeParse(path.trim()).success)) {
            setError('会话链接应使用 /session/… 相对路径。');
            return;
        }
        const values = { ...draft, sessionPath: sessionPath?.trim() || null, workPath: workPath?.trim() || null };
        void send({ requestId: randomUUID(), command: item
            ? { operation: 'update', id: item.id, revision: item.revision, changes: values }
            : { operation: 'create', ...values } });
    };
    const changeStatus = (item: DotTodo, status: DotTodoStatus) => void send({ requestId: randomUUID(), command: {
        operation: 'update', id: item.id, revision: item.revision, changes: { status },
    } });
    const remove = async (item: DotTodo) => {
        if (!await Modal.confirm('删除待办？', item.title, { confirmText: '删除', destructive: true }) || !mounted.current || writeLock.current) return;
        void send({ requestId: randomUUID(), command: { operation: 'delete', id: item.id, revision: item.revision } });
    };

    const blocked = writing || intent !== null;
    const body = { color: colors.text, fontSize: 14, lineHeight: 22 };
    const secondary = { ...body, color: colors.textSecondary };
    const input = { ...body, minHeight: 44, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8,
        borderWidth: 1, borderColor: colors.divider, backgroundColor: colors.surface };
    const actions = { flexDirection: 'row' as const, flexWrap: 'wrap' as const, gap: 6 };
    const button = (label: string, action: () => void, disabled = false, selected = false) =>
        <Pressable key={label} accessibilityRole="button" accessibilityState={{ selected, disabled }} disabled={disabled} onPress={action}
            style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8,
                backgroundColor: selected ? colors.surfaceSelected : colors.surfaceHigh, opacity: disabled ? 0.55 : 1 }}>
            <Text style={body}>{label}</Text>
        </Pressable>;
    return <View style={{ gap: 10 }} testID="dot-todo-panel">
        {!!error && <Text accessibilityRole="alert" style={[body, { color: colors.box.error.text }]}>{error}</Text>}
        {intent && <View style={{ gap: 6 }}>
            <Text accessibilityLiveRegion="polite" style={secondary}>{writing ? '正在核对写入回执…' : '有一项待办操作需要核对。'}</Text>
            {button('重试上次操作', () => void send(intent, true), writing)}
        </View>}
        {draft ? <>
            {fields.map(field => <View key={field.key} style={{ gap: 4 }}>
                <Text style={secondary}>{field.label}</Text>
                <TextInput accessibilityLabel={field.label} value={draft[field.key] ?? ''} editable={!blocked}
                    multiline={'multiline' in field} maxLength={field.max} autoCapitalize={'placeholder' in field ? 'none' : 'sentences'}
                    placeholder={'placeholder' in field ? field.placeholder : undefined} placeholderTextColor={colors.textSecondary}
                    onChangeText={value => setDraft(existing => existing && { ...existing, [field.key]: value })}
                    style={[input, 'multiline' in field && { minHeight: 80, textAlignVertical: 'top' }]} />
            </View>)}
            <View style={actions}>
                {button('保存待办', submit, blocked)}
                {button('取消编辑', () => { setDraft(undefined); setError(''); }, writing)}
            </View>
        </> : item ? <>
            {button('返回待办列表', back, writing)}
            <Text accessibilityRole="header" style={[body, { fontSize: 17, fontWeight: '600' }]}>{item.title}</Text>
            <Text style={secondary}>{labels[item.status]}</Text>
            <Text selectable style={body}>{item.description}</Text>
            {item.research ? <View><Text style={secondary}>调研要点</Text><Text selectable style={body}>{item.research}</Text></View> : null}
            {item.nextStep ? <View><Text style={secondary}>下一步</Text><Text selectable style={body}>{item.nextStep}</Text></View> : null}
            <View style={actions}>
                {item.sessionPath && button('打开原会话', () => openSource(item.sessionPath!.slice('/session/'.length)))}
                {item.workPath && button('打开工作项会话', () => openSource(item.workPath!.slice('/session/'.length)))}
                {button('继续做这条', () => continueTodo(item))}
            </View>
            <View style={actions}>
                {button('编辑待办', () => { setDraft({ title: item.title, description: item.description, research: item.research ?? '',
                    nextStep: item.nextStep ?? '', sessionPath: item.sessionPath, workPath: item.workPath }); setError(''); }, blocked)}
                {item.status !== 'pending' && button('移回待做', () => changeStatus(item, 'pending'), blocked)}
                {item.status !== 'completed' && button('标记完成', () => changeStatus(item, 'completed'), blocked)}
                {item.status !== 'archived' && button('归档待办', () => changeStatus(item, 'archived'), blocked)}
                {button('删除待办', () => void remove(item), blocked)}
            </View>
        </> : <>
            <View style={actions}>
                {button('新建待办', () => { setDraft({ title: '', description: '' }); setError(''); }, blocked)}
                {button('刷新待办', reload, loading)}
            </View>
            <TextInput accessibilityLabel="搜索待办" placeholder="搜索待办" placeholderTextColor={colors.textSecondary}
                value={query} onChangeText={setQuery} maxLength={200} returnKeyType="search" onSubmitEditing={() => {
                    setError(''); setSearch(query.trim());
                }} style={input} />
            <View style={actions}>
                {button('搜索', () => { setError(''); setSearch(query.trim()); })}
                {button('全部', () => { setError(''); setStatus(undefined); }, false, !status)}
                {Object.entries(labels).map(([value, label]) => button(label, () => {
                    setError(''); setStatus(value as DotTodoStatus);
                }, false, status === value))}
            </View>
            {!loading && list?.items.length === 0 && <Text style={secondary}>{search || status ? '没有符合条件的待办。' : '这个 Dot 还没有待办。'}</Text>}
            {list?.items.map(row => <Pressable key={row.id} accessibilityRole="button" accessibilityLabel={'查看待办：' + row.title}
                disabled={loading} onPress={() => void open(row.id)}
                style={{ padding: 10, minHeight: 44, borderRadius: 8, backgroundColor: colors.surfaceHigh }}>
                <Text style={body}>{row.title}</Text>
                <Text style={secondary}>{labels[row.status]}</Text>
            </Pressable>)}
            {list?.nextOffset != null && button('加载更多待办', () => void more(), loading)}
        </>}
        {loading && <Text accessibilityLiveRegion="polite" style={secondary}>正在读取待办…</Text>}
    </View>;
}
