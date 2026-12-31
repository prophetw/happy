import * as React from 'react';
import { Text, View, type TextStyle } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { dispatchMessage } from '@/sync/dispatchMessage';
import { readDispatch, readDispatchPage, type DotWorkReportRequest, type DispatchRound } from '@/sync/dotsWorkspaceRead';

type Props = {
    workspace: string; binding: DotWorkReportRequest; execution?: string | null;
    selection: string; instructions: React.ReactNode; current: () => boolean; back: () => void;
    action: (label: string, press: () => void, disabled?: boolean, compact?: boolean) => React.ReactNode;
    body: TextStyle; muted: TextStyle; heading: TextStyle; surface: string;
};
const kind = { initial: '首派', supplement: '补充', continue: '续办' };
const state: Record<string, string> = { sent: '已发送', delivered: '已投递', queued: '已入队', failed: '投递失败', pending: '等待确认' };
const controls = { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' } as const;

export function DotDispatchDetail(props: Props) {
    const { action, body, muted, heading, workspace, binding, execution, selection, instructions, current } = props;
    const [query, request] = React.useState<{ id?: string }>({});
    const [round, setRound] = React.useState<DispatchRound | null>();
    const [message, setMessage] = React.useState<Awaited<ReturnType<typeof dispatchMessage>> | null>();
    const [view, setView] = React.useState<'summary' | 'raw' | 'message'>('summary');
    const [raw, setRaw] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    const [expanded, expand] = React.useState(false);
    const card = { backgroundColor: props.surface, borderRadius: 12, gap: 6, padding: 12 };
    React.useEffect(() => {
        let live = true;
        const valid = () => live && current();
        setRound(undefined); setMessage(undefined); setRaw(''); setError(''); expand(false);
        readDispatch(workspace, binding, randomUUID(), query.id).then(data => {
            if (!valid()) return;
            setRound(data);
            if (execution && data?.sessionId === execution && data.notes.length) {
                dispatchMessage(workspace, binding.taskId, execution, data, valid)
                    .then(value => { if (valid()) setMessage(value); }, () => { if (valid()) setMessage(null); });
            }
        }, () => { if (valid()) setError('暂时无法核对派发回执'); });
        return () => { live = false; };
    }, [query, execution]);
    const back = () => { setView('summary'); setError(''); };
    const nextPage = async () => {
        if (!round || busy || !current()) return;
        setBusy(true); setError('');
        try {
            const page = await readDispatchPage(workspace, binding, randomUUID(), round, raw.length);
            if (current()) setRaw(raw + page);
        } catch { if (current()) setError('原文读取失败，请重试'); }
        finally { setBusy(false); }
    };
    const locate = async () => {
        if (!round || busy || !current() || !execution) return;
        setBusy(true); setError('');
        try {
            const value = message || await dispatchMessage(workspace, binding.taskId, execution, round, current);
            if (current()) { setMessage(value); setView('message'); }
        } catch { if (current()) setError('无法定位本轮消息，可能已清理或缺少匹配回执。'); }
        finally { setBusy(false); }
    };
    const feedback = !!error && <Text accessibilityLiveRegion="polite" style={muted}>{error}</Text>;
    if (round && view !== 'summary') return <>
        <View style={controls}>{action('返回派发详情', back, busy, true)}
            <Text style={muted}>{kind[round.kind]} · {view === 'raw' ? '宿主组装原文' : '执行会话消息 #' + message?.seq}</Text>
        </View>
        <Text style={muted}>{view === 'raw' ? '发送请求中保存的正文，不含传输元数据。' : '执行会话中的用户消息，可能包含执行端附加要求。模型内部系统提示不可见。'}</Text>
        <Text selectable testID="dispatch-text" style={body}>{view === 'raw' ? raw : message?.text}</Text>
        {feedback}
        {view === 'raw' && raw.length < round.total && action(busy ? '读取中…' : '继续读取原文', nextPage, busy)}
        {action('返回本轮', back, busy)}
    </>;
    return <View testID="dispatch-detail" style={{ gap: 14 }}>
        <View style={controls}>{action('返回工作详情', props.back, false, true)}
            <Text accessibilityRole="header" style={heading}>派发详情</Text>
        </View>
        {round === null ? <Text style={body}>未记录派发正文，轮次和接收情况未知。</Text>
            : !round ? !error && <Text style={muted}>正在核对派发回执…</Text> : <>
            <View style={controls}>
                {round.previous && action('上一轮', () => request({ id: round.previous }), busy, true)}
                <Text style={heading}>{kind[round.kind]} · {round.index + 1}/{round.count}</Text>
                {round.next && action('下一轮', () => request({ id: round.next }), busy, true)}
                <Text style={muted}>{state[round.state] ?? '投递未知'}</Text>
            </View>
            <View style={card}>
                <Text style={[body, { fontWeight: '600' }]}>宿主派发 · {round.total ? round.total + ' 字符' : '原文未知'}</Text>
                <Text style={muted}>{new Date(round.at).toLocaleString()}</Text>
                <Text style={muted}>{round.instructionChars ? '任务指令 ' + round.instructionChars + ' 字符'
                    + (round.total > round.instructionChars ? ' · 含宿主附加内容' : '') :
                    round.primary ? '任务指令与附加内容的边界未知' : '本轮' + kind[round.kind] + '内容'}</Text>
                {!!round.preview && <Text selectable numberOfLines={2} style={body}>{round.preview}
                    {(round.instructionChars ?? round.total) > round.preview.length ? '…' : ''}</Text>}
                {round.preference && <Text style={muted}>宿主附加 · 已确认的项目工程偏好</Text>}
                {round.criteriaRevision !== undefined && <Text style={muted}>宿主验收 · v{round.criteriaRevision}</Text>}
                {(!!round.model || !!round.speed) && <Text style={muted}>本轮请求 · {[round.model, round.speed].filter(Boolean).join(' / ')}</Text>}
                {round.notes.map(note => {
                    const call = message?.reads.get(note.id);
                    const revision = call?.revision ?? note.revision;
                    const status = [call?.called && '已调用 dot_plan_read',
                        (revision || call?.success) && ('读取成功' + (revision ? ' · revision ' + revision : ' · 版本未知')),
                        call?.revision && note.revision && note.revision !== call.revision && '宿主最近成功 · revision ' + note.revision,
                        (call?.failed || note.failed) && '读取失败',
                        call?.called && !call.success && !call.failed && !note.failed && !revision && '结果无法确认'].filter(Boolean).join(' · ');
                    return <View key={note.id} style={{ gap: 2 }}>
                        <Text selectable style={muted}>全局随记 · {note.id}</Text>
                        <Text style={body}>{status || '仅有引用证据 · 是否读取无法确认'}</Text>
                    </View>;
                })}
            </View>
            <View style={controls}>
                {!!round.total && action('查看派发原文', () => { setView('raw'); if (!raw) void nextPage(); }, busy)}
                {execution && execution === round.sessionId && action('定位会话消息', locate, busy)}
            </View>
            {(!execution || execution !== round.sessionId) && <Text style={muted}>缺少独立消息定位依据，无法定位本轮会话消息。</Text>}
            {round.primary && (instructions || <Text style={muted}>账号与本 Dot 执行要求未记录，版本未知。</Text>)}
        </>}
        {feedback}
        <View style={controls}>
            {action(expanded ? '收起选模依据' : '查看选模依据', () => expand(!expanded), false, true)}
            {action('刷新回执', () => request({ id: round?.id ?? query.id }), busy, true)}
        </View>
        {expanded && <Text selectable style={muted}>{selection}</Text>}
        <Text style={muted}>选模依据仅说明 Dot 和宿主如何选择执行器。未记录的决策信息未知。</Text>
    </View>;
}
