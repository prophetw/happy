import * as React from 'react';
import { BackHandler, FlatList, Keyboard, KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useUnistyles } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { useRouter } from 'expo-router';
import { readDotsWorkspace, type DotWorkGroupPage } from '@/sync/dotsWorkspaceRead';
import { readTestloopDotsMetadata, type TestloopDotsMetadata } from '@/sync/testloopDots';
import { storage, useSessionMessages } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { searchMessages } from './dotSearchResults';

type Binding = Extract<TestloopDotsMetadata, { kind: 'dot' }>;
type Task = { id: string; title: string };
type Group = 'current' | 'attention' | 'history';
type Cursor = { group: Group; page?: DotWorkGroupPage };
type Props = {
    sessionId: string;
    metadata: Binding;
    active: boolean;
    isCurrent: () => boolean;
    onClose: () => void;
    onTask: (task: Task) => void;
    children?: React.ReactNode;
};

// Use the host's two title/ID filters. History only has a snapshot cursor, so
// filter its bounded pages locally. Leave the Work tab's query and cursor intact.
async function searchWork(sessionId: string, binding: Binding, query: string, cursors: Cursor[], current: () => boolean) {
    const tasks: Task[] = [];
    const more: Cursor[] = [];
    for (const { group, page } of cursors) {
        const { workspaceId, workspaceSessionId, dotId } = binding;
        if (!current()) throw new Error('dot_search_cancelled');
        const result = await readDotsWorkspace(workspaceSessionId, {
            action: 'inspect', schemaVersion: 1, requestId: randomUUID(), workspaceId, dotId,
            workView: group === 'history' ? { history: page ?? { offset: 0 } } : { filter: { section: group, query, page } },
        });
        const detail = result.workbench?.detail;
        const view = detail?.workView;
        if (!result.dots.some(dot => dot.id === dotId && dot.sessionId === sessionId)
            || detail?.dotId !== dotId || !view
            || (group === 'history' ? !view.history : view.filter?.section !== group || view.filter.query !== query)) {
            throw new Error('dot_search_binding_changed');
        }
        const cursor = group === 'history' ? view.history : view.filter?.page;
        if (page && (page.key !== cursor?.key || page.offset !== cursor.offset)) throw new Error('dot_search_page_changed');
        if (cursor?.nextOffset != null) more.push({ group, page: { key: cursor.key, offset: cursor.nextOffset } });
        for (const { id, title } of detail.tasks) {
            if (title.toLowerCase().includes(query) || id.toLowerCase().includes(query)) tasks.push({ id, title });
        }
    }
    return { tasks, more };
}

export function DotSearch({ sessionId, metadata, active, isCurrent, onClose, onTask, children }: Props) {
    const { theme: { colors } } = useUnistyles();
    const router = useRouter();
    const insets = useSafeAreaInsets();
    const [input, setInput] = React.useState('');
    const [submitted, setSubmitted] = React.useState('');
    const [work, setWork] = React.useState<{ tasks: Task[]; more: Cursor[] }>({ tasks: [], more: [] });
    const [busy, setBusy] = React.useState(false);
    const [failed, setFailed] = React.useState(false);
    const [historyFailed, setHistoryFailed] = React.useState(false);
    const generation = React.useRef(0);
    const query = input.trim().toLowerCase();
    const { messages, isLoaded, hasMoreOlder, isLoadingOlder } = useSessionMessages(sessionId);
    const readError = storage(s => s.messageReadErrors.has(sessionId));
    const hits = React.useMemo(() => searchMessages(messages, query), [messages, query]);
    const current = () => {
        const sessions = storage.getState().sessions;
        const dot = readTestloopDotsMetadata(sessions[sessionId]?.metadata);
        return isCurrent() && dot?.kind === 'dot' && dot.dotId === metadata.dotId
            && dot.workspaceId === metadata.workspaceId && dot.workspaceSessionId === metadata.workspaceSessionId;
    };
    React.useEffect(() => {
        if (!active) return;
        const subscription = Platform.OS === 'android' ? BackHandler.addEventListener('hardwareBackPress', () => {
            onClose();
            return true;
        }) : undefined;
        return () => subscription?.remove();
    }, [active, onClose]);
    React.useEffect(() => () => { generation.current++; }, []);

    const run = async (append = false) => {
        if (!query || !current() || busy) return;
        Keyboard.dismiss();
        const version = ++generation.current;
        setSubmitted(query);
        setBusy(true);
        setFailed(false);
        if (!append) setWork({ tasks: [], more: [] });
        try {
            const next = await searchWork(sessionId, metadata, query, append ? work.more : [
                { group: 'current' }, { group: 'attention' }, { group: 'history' },
            ], () => {
                const workspace = readTestloopDotsMetadata(storage.getState().sessions[metadata.workspaceSessionId]?.metadata);
                return version === generation.current && current() && workspace?.kind === 'workspace'
                    && workspace.workspaceId === metadata.workspaceId;
            });
            if (version === generation.current && current()) {
                const tasks = new Map((append ? work.tasks : []).map(t => [t.id, t]));
                for (const task of next.tasks) tasks.set(task.id, task);
                setWork({ tasks: [...tasks.values()], more: next.more });
            }
        } catch {
            if (version === generation.current) setFailed(true);
        } finally {
            if (version === generation.current) setBusy(false);
        }
    };
    const older = async () => {
        if (!current()) return;
        Keyboard.dismiss();
        setHistoryFailed(false);
        try { await sync.loadOlderMessages(sessionId); }
        catch { setHistoryFailed(true); }
    };
    const link = (label: string, action: () => void) => <Pressable accessibilityRole="button" onPress={action}
        style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 8 }}>
        <Text style={{ color: colors.textLink, fontSize: 15 }}>{label}</Text>
    </Pressable>;
    const hint = (text: string) => <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary, padding: 10 }}>{text}</Text>;
    const rows = React.useMemo(() => [
        ...work.tasks.map(task => ({ kind: '工作项', id: task.id, text: task.title, open: () => onTask(task) })),
        ...hits.map(hit => ({ ...hit, open: () => router.push({
            pathname: '/session/[id]/message/[messageId]', params: { id: sessionId, messageId: hit.id },
        }) })),
    ], [work.tasks, hits, onTask, router, sessionId]);
    return <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={{ flex: 1, paddingHorizontal: 12, backgroundColor: colors.surface }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 8 }}>
            <TextInput autoFocus autoCapitalize="none" autoCorrect={false} returnKeyType="search" maxLength={200}
                placeholder="搜索本 Dot" placeholderTextColor={colors.textSecondary} accessibilityLabel="搜索本 Dot"
                value={input} onChangeText={value => {
                    generation.current++;
                    setInput(value); setSubmitted(''); setFailed(false); setBusy(false); setWork({ tasks: [], more: [] });
                }} onSubmitEditing={() => void run()}
                style={{ flex: 1, minWidth: 0, height: 44, paddingHorizontal: 12, borderRadius: 12, fontSize: 16,
                    color: colors.text, backgroundColor: colors.surfaceHigh }} />
            {query && !busy ? link('搜索', () => void run()) : null}
            {link('取消', onClose)}
        </View>
        <FlatList keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" data={rows}
            contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
            keyExtractor={item => item.kind + item.id}
            renderItem={({ item }) => <Pressable accessibilityRole="button" onPress={() => {
                if (current()) { Keyboard.dismiss(); item.open(); }
            }} style={{ padding: 12, borderBottomWidth: 1, borderBottomColor: colors.divider, gap: 5 }}>
                <Text style={{ color: colors.textSecondary, fontSize: 13 }}>{item.kind}</Text>
                <Text numberOfLines={3} style={{ color: colors.text, fontSize: 16, lineHeight: 23 }}>{item.text}</Text>
            </Pressable>}
            ListFooterComponent={!query ? <>{hint('输入关键词查找对话，按搜索同时查找工作标题或编号。')}{children}</> : <>
                {!submitted && hint('按搜索同时查找工作项')}
                {busy && hint('正在查找工作项…')}
                {failed && link('工作项读取失败或列表已更新，重新搜索', () => void run())}
                {!busy && !failed && !!work.more.length && link('继续搜索更多工作项', () => void run(true))}
                {readError ? link('对话同步失败，点此重试', () => sync.onSessionVisible(sessionId))
                    : !isLoaded || isLoadingOlder ? hint('正在读取对话…')
                    : hasMoreOlder && link(historyFailed ? '历史读取失败，重试' : '继续搜索更早的对话', () => void older())}
                {!rows.length && !busy && isLoaded && !failed && !readError && hint(hasMoreOlder || work.more.length
                    ? '已读取的记录中没有匹配项' : submitted ? '没有匹配的对话或工作项' : '已读取的对话中没有匹配项')}
            </>} />
    </KeyboardAvoidingView>;
}
