import * as React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { requestDotSupplement } from '@/sync/dotsWorkspaceCommand';
import { readDotsWorkspace } from '@/sync/dotsWorkspaceRead';
import { readTestloopDotsMetadata, type TestloopDotWork, type TestloopDotsMetadata } from '@/sync/testloopDots';
import { useSession } from '@/sync/storage';
import { useAuth } from '@/auth/AuthContext';
import { getServerUrl } from '@/sync/serverConfig';
import { sync } from '@/sync/sync';

type Receipt = NonNullable<TestloopDotWork['lastSupplement']>;
type Dot = Extract<TestloopDotsMetadata, { kind: 'dot' }>;
type ExecutionInput = {
    composer: React.RefObject<{ getMessage(): string; clearMessage(): void } | null>;
    send: React.RefObject<(() => void) | null>;
    hasImages: boolean;
};
const reasons: Record<string, string> = {
    CONTROL_STEER_UPGRADE_REQUIRED: '此网关版本不支持安全补充，请升级后再试',
    WORKER_STEER_UPGRADE_REQUIRED: '此 Worker 版本不支持安全补充，请升级后再试',
    INVALID_REQUEST: '执行端不支持该请求或参数无效',
    SCOPE_DENIED: '当前连接未授权此操作',
    GRANT_REVOKED: '连接授权已撤销',
    GRANT_EXPIRED: '连接授权已到期',
    worker_not_reached: 'Worker 尚未接收这条补充',
    assistant_dot_binding_changed: 'Dot 或对话已切换',
    steer_turn_unavailable: '无法确认活动轮次',
    steer_unsupported: '当前执行器、版本或运行模式不支持即时补充',
    steer_unconfirmed: '尚未取得执行器回执',
    steer_target_changed: '原轮次已结束或更换',
    steer_rejected: '执行器拒绝了这条补充',
    steer_conflict: '请求与原记录不一致',
    assistant_dots_invalid_command: '此宿主尚不支持补充或参数无效',
    hosted_task_supplement_target_changed: '原任务已结束、取消或切换轮次',
    hosted_task_supplement_pending: '上一条补充待确认，请刷新原工作项后核对回执',
    hosted_task_request_not_owned: '工作项归属已变化',
    assistant_dots_workspace_not_authorized: '工作台授权已变化',
};

export function canSupplement(task: TestloopDotWork) {
    return Boolean(task.executionSessionId && task.sendRequestID && !task.cancelPending && !task.dismissedAt
        && ['running', 'awaiting_user', 'preparing', 'observing', 'queued', 'waiting-resource'].includes(task.status));
}

function receiptText(receipt: Receipt) {
    const label = { delivered: '已送达当前轮次', queued: '已排队，本轮结束后处理', pending: '待确认，请核对原请求，勿重发', failed: '补充失败' }[receipt.status];
    return receipt.reason && receipt.reason !== 'requested_queue' ? label + ' · ' + (reasons[receipt.reason] ?? receipt.reason) : label;
}

/** Both entry points use the task's original send ID. A receipt check never carries text. */
export function DotWorkSupplement({ dotSessionId, dot, task, current, input }: {
    dotSessionId: string; dot: Dot; task: TestloopDotWork; current: () => boolean; input?: ExecutionInput;
}) {
    const { theme: { colors } } = useUnistyles();
    const [draft, setDraft] = React.useState('');
    const [local, setLocal] = React.useState<Receipt>();
    const [busy, setBusy] = React.useState(false);
    const lock = React.useRef(false);
    const sentText = React.useRef<string | undefined>(undefined);
    const mounted = React.useRef(true);
    React.useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);
    const receipt = local ?? task.lastSupplement;
    const pending = receipt?.status === 'pending';
    const enabled = canSupplement(task);
    const [inputTooLong, setInputTooLong] = React.useState(false);
    const submit = async (delivery?: 'immediate' | 'queue') => {
        const text = input ? input.composer.current?.getMessage() ?? '' : draft;
        if (input && delivery) setInputTooLong(text.length > 100000);
        if (!current() || lock.current || !task.sendRequestID || (delivery
            ? !enabled || pending || !text.trim() || text.length > 100000 || input?.hasImages
            : !pending)) return;
        if (delivery) sentText.current = text;
        const requestID = delivery ? randomUUID() : receipt!.requestID;
        const turnID = delivery ? task.turnID : receipt!.turnID;
        lock.current = true;
        setBusy(true);
        const result = await requestDotSupplement(dot.workspaceSessionId, {
            workspaceId: dot.workspaceId, dotId: dot.dotId, dotSessionId, taskId: task.id, sendRequestID: task.sendRequestID,
            requestID, ...(turnID ? { turnID } : {}), ...(delivery ? { operation: 'supplement', delivery, text } : { operation: 'supplement-receipt' }),
        }).catch((): Receipt => ({ requestID, turnID, status: 'pending' }));
        if (mounted.current && current()) {
            setLocal(result);
            if (result.status === 'delivered' || result.status === 'queued') {
                if (input?.composer.current?.getMessage() === sentText.current) input?.composer.current?.clearMessage();
                setDraft(previous => previous === sentText.current ? '' : previous);
            }
        }
        lock.current = false;
        if (mounted.current) setBusy(false);
    };
    React.useImperativeHandle(input?.send, () => () => void submit('immediate'));
    if (!enabled && !receipt && !input) return null;
    const button = (title: string, delivery?: 'immediate' | 'queue') => {
        const disabled = busy || Boolean(delivery && (pending || (input ? input.hasImages : !draft.trim() || draft.length > 100000)));
        return <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={disabled} onPress={() => void submit(delivery)}
            style={{ minHeight: 40, justifyContent: 'center', paddingHorizontal: 10, borderRadius: 8,
                opacity: disabled ? 0.55 : 1, backgroundColor: delivery === 'immediate' ? colors.text : colors.surface }}>
            <Text style={{ color: delivery === 'immediate' ? colors.surface : colors.text, fontSize: 14 }}>{title}</Text>
        </Pressable>;
    };
    const muted = { color: colors.textSecondary, fontSize: 13, lineHeight: 19 };
    return <View testID="dot-work-supplement" style={{ padding: 10, gap: 8, borderRadius: 12, backgroundColor: colors.surfaceHigh }}>
        {enabled && <>
            {input ? <Text numberOfLines={2} style={muted}>发送将立即补充到「{task.title}」</Text> : <>
                <Text style={{ fontSize: 15, color: colors.text, fontWeight: '600' }}>补充到原任务</Text>
                <TextInput accessibilityLabel="补充内容" multiline value={draft} onChangeText={setDraft} editable={!busy && !pending}
                    placeholder="例如，必须兼容旧客户端" placeholderTextColor={colors.textSecondary}
                    style={{ padding: 10, minHeight: 66, maxHeight: 160, fontSize: 15, borderRadius: 8,
                        textAlignVertical: 'top', color: colors.text, backgroundColor: colors.surface }} />
            </>}
            <Text style={muted}>{input?.hasImages ? '补充仅支持文字，请移除附件。'
                : inputTooLong || draft.length > 100000 ? '补充内容最多 100000 字。' : '不支持即时补充时将排队，等本轮结束后处理。'}</Text>
        </>}
        {busy ? <Text accessibilityLiveRegion="polite" style={muted}>{pending ? '正在核对回执…' : '正在提交补充…'}</Text>
            : receipt && <Text accessibilityLiveRegion="polite" selectable style={{ ...muted, color: receipt.status === 'failed' ? colors.textDestructive : colors.text }}>
                {receiptText(receipt)}
            </Text>}
        {(pending || enabled) && <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {pending ? button('核对补充回执') : <>
                {!input && button('立即补充', 'immediate')}
                {button('排队补充', 'queue')}
            </>}
        </View>}
    </View>;
}

/** Resolve the URL's work item against the opened execution session before enabling either send button. */
export function DotExecutionSupplement({ dotSessionId, taskId, sendRequestID, turnID, sessionId, active, input }: {
    dotSessionId: string; taskId: string; sendRequestID: string; turnID?: string; sessionId: string; active: boolean; input: ExecutionInput;
}) {
    const { theme } = useUnistyles();
    const { credentials } = useAuth();
    const server = getServerUrl();
    const dot = readTestloopDotsMetadata(useSession(dotSessionId)?.metadata);
    const [task, setTask] = React.useState<TestloopDotWork | null>();
    const workspaceSessionId = dot?.kind === 'dot' ? dot.workspaceSessionId : undefined;
    const [reload, refresh] = React.useReducer(n => n + 1, 0);
    const dotId = dot?.kind === 'dot' ? dot.dotId : undefined;
    const workspaceId = dot?.workspaceId;
    const current = () => Boolean(active && credentials?.token && sync.getCredentials()?.token === credentials.token
        && sync.getCredentials()?.secret === credentials.secret && server === getServerUrl());
    React.useEffect(() => {
        if (!workspaceSessionId || !workspaceId || !dotId || !active) return;
        let valid = true;
        setTask(undefined);
        void readDotsWorkspace(workspaceSessionId, { schemaVersion: 1, workspaceId, requestId: randomUUID(), action: 'inspect',
            dotId, workView: { taskId } }).then(snapshot => {
            const work = snapshot.workbench?.detail?.selectedTask;
            const bound = work && work.id === taskId && work.sendRequestID === sendRequestID && work.executionSessionId === sessionId
                && (!turnID || work.turnID === turnID) && snapshot.dots.some(item => item.id === dotId && item.sessionId === dotSessionId);
            if (valid) setTask(bound ? work : null);
        }, () => { if (valid) setTask(null); });
        return () => { valid = false; };
    }, [workspaceSessionId, workspaceId, dotId, dotSessionId, active, taskId, sendRequestID, sessionId, turnID, reload, credentials?.token, credentials?.secret, server]);
    if (!task || dot?.kind !== 'dot' || !canSupplement(task) && task.lastSupplement?.status !== 'pending') {
        return <Pressable accessibilityRole="button" onPress={refresh} style={{ padding: 10 }}>
            <Text style={{ color: theme.colors.textSecondary }}>{task === undefined && workspaceSessionId ? '正在核对原任务…'
                : '原任务不可补充，请返回工作项查看状态，或点按重查。'}</Text>
        </Pressable>;
    }
    return <DotWorkSupplement dotSessionId={dotSessionId} dot={dot} task={task} current={current} input={input} />;
}
