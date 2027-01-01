import * as React from 'react';
import { CodexSpeedPicker, type CodexSpeed } from './CodexSpeedPicker';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { requestDotSupplement, requestDotWorkAction } from '@/sync/dotsWorkspaceCommand';
import { Modal } from '@/modal';
import { readDotExecutionWork, resolveExecutionWork } from '@/sync/dotsWorkspaceRead';
import { readTestloopDotsMetadata, type TestloopDotWork, type TestloopDotsMetadata } from '@/sync/testloopDots';
import { storage } from '@/sync/storage';
import { useAuth } from '@/auth/AuthContext';
import { useComposerModes } from '@/hooks/useComposerModes';
import { getServerUrl } from '@/sync/serverConfig';
import { sync } from '@/sync/sync';

type Receipt = NonNullable<TestloopDotWork['lastSupplement']>;
type Dot = Extract<TestloopDotsMetadata, { kind: 'dot' }>;
type ExecutionInput = {
    composer: React.RefObject<{ getMessage(): string; clearMessage(): void } | null>;
    send: React.RefObject<(() => void) | null>;
    hasImages: boolean;
};
type Delivery = 'immediate' | 'queue' | 'continue' | 'confirm';
type Work = Omit<Pick<TestloopDotWork, 'id' | 'title' | 'status' | 'reason' | 'turnID' | 'sendRequestID' | 'executionSessionId'
    | 'cancelPending' | 'dismissedAt' | 'confirmableTurn' | 'lastSupplement' | 'failureKind' | 'canContinueInSession' | 'dispatchOptions' | 'queueReason' | 'review'
    | 'mandateStatus' | 'retryable' | 'retryAt' | 'failureActions' | 'autoContinueEnabled' | 'autoContinueNextAt'>, 'queueReason'>
    & { queueReason?: string | null };
const interrupted = (task: Work) => Boolean(task.turnID) && (
    task.status === 'awaiting_user' && (
        task.reason === 'hosted_task_turn_interrupted'
        || task.reason === 'hosted_task_continuation_unverified'
        || task.reason === 'verification_required_awaiting_user'
        || task.reason === 'input_required'
        || task.reason === 'usage_limit_exceeded'
        || task.reason === 'rate_limited'
        || task.reason === 'network_error'
        || task.reason === 'model_error'
        || task.reason === 'process_interrupted'
        || task.canContinueInSession === true
    )
    || task.status === 'failed' && (task.canContinueInSession === true || Boolean(task.confirmableTurn))
);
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
    continuation_unverified: '无法核实这轮来自独立手动输入，请核对原会话。',
    continuation_wake_unavailable: '原执行会话暂时无法恢复，请检查执行机连接、权限和可用资源后重试',
    continuation_already_requested: '已有续办请求，请刷新工作项核对原回执，勿重复发送',
    continuation_model_denied: '所选模型或速度未获当前执行器授权，请核对模型和 Fast 支持后继续',
    steer_conflict: '请求与原记录不一致',
    assistant_dots_invalid_command: '此宿主尚不支持补充或参数无效',
    hosted_task_supplement_target_changed: '原任务已结束、取消或切换轮次',
    hosted_task_supplement_pending: '上一条补充尚待确认，本次未发送；请先核对上一条补充回执后再继续追加',
    hosted_task_review_pending: '同一执行会话还有排队补充等待人工核对，请先在工作详情确认、取消或继续该待办，避免重复派发',
    hosted_task_not_continuable: '原执行会话无法确认可继续，请核对原会话或显式新建会话接续',
    hosted_task_auto_continue_not_recoverable: '缺少可信恢复时间或失败不可自动恢复（如模型错误、确定性失败），只能手动继续',
    hosted_task_auto_continue_unavailable: '当前工作项状态不支持开启自动继续',
    hosted_task_request_not_owned: '工作项归属已变化',
    assistant_dots_workspace_not_authorized: '工作台授权已变化',
};
function formatRetryTime(iso: string) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso;
    const parts = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(new Date(ms));
    const pick = (type: string) => parts.find(part => part.type === type)?.value ?? '';
    return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}:${pick('second')} UTC+8`;
}
function formatCountdown(ms: number) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const hours = Math.floor(total / 3600), minutes = Math.floor((total % 3600) / 60), seconds = total % 60;
    return (hours ? `${hours} 小时 ` : '') + (minutes ? `${minutes} 分 ` : '') + `${seconds} 秒`;
}

export function canSupplement(task: Work) {
    if (task.mandateStatus && task.mandateStatus !== 'active') return false;
    if (task.reason?.startsWith('manual_turn_') || task.reason === 'hosted_task_continuation_unverified' && !interrupted(task)) return false;
    return Boolean(task.executionSessionId && task.sendRequestID && !task.cancelPending && !task.dismissedAt
        && (['running', 'awaiting_user', 'preparing', 'observing', 'queued', 'waiting-resource'].includes(task.status)
            || task.status === 'failed' && (task.canContinueInSession === true || Boolean(task.confirmableTurn))));
}

function receiptText(receipt: Receipt, resume: boolean) {
    if (receipt.delivery === 'turn-only' && receipt.status === 'pending')
        return '补充仅发往原轮次，尚未确认送达，不会另行排队。请核对原回执，勿重发。';
    if (receipt.reason === 'continuation_confirmed') return '已确认关联，正在核对原任务结果';
    if (receipt.reason === 'continuation_submitted') return '续办已提交，正在核对新轮次';
    if (resume && receipt.status === 'pending') return '尚未确认续办是否送达。请等执行机恢复连接后核对回执，勿重复发送。';
    if (resume && receipt.status === 'failed') {
        if (receipt.delivery === 'immediate' || receipt.delivery === 'queue') return '上次补充未送达，仍可继续原任务';
        if (receipt.reason === 'steer_target_changed' || receipt.reason === 'hosted_task_supplement_target_changed')
            return '未能确认原任务与执行轮次的关联。请刷新工作项，核对执行会话中是否已有后续轮次。';
        if (receipt.reason === 'continuation_unverified') return '原会话有无法确认归属的记录，请打开执行会话核对后再继续。';
        if (receipt.reason === 'worker_not_reached' || receipt.reason === 'WORKER_UNAVAILABLE') return '执行机尚未接收续办请求，请在恢复连接后重试。';
        return '续办未送达 · ' + (reasons[receipt.reason ?? ''] ?? '请刷新工作项并检查执行机连接与授权');
    }
    const label = { delivered: '已送达当前轮次', queued: '已排队，本轮结束后处理', pending: '上一条补充待确认，请核对原请求回执后再继续追加，勿重发', failed: '补充失败' }[receipt.status];
    return receipt.reason && receipt.reason !== 'requested_queue' ? label + ' · ' + (reasons[receipt.reason] ?? receipt.reason) : label;
}

/** Both entry points use the task's original send ID. A receipt check never carries text. */
export function DotWorkSupplement({ dotSessionId, dot, task, current, input, refresh }: {
    dotSessionId: string; dot: Pick<Dot, 'workspaceId'|'workspaceSessionId'|'dotId'>; task: Work; current: () => boolean; input?: ExecutionInput; refresh?: () => void;
}) {
    const { theme: { colors } } = useUnistyles();
    const [draft, setDraft] = React.useState('');
    const [local, setLocal] = React.useState<Receipt>();
    const [pendingNotice, setPendingNotice] = React.useState<string>();
    const [busy, setBusy] = React.useState(false);
    const lock = React.useRef(false);
    const sentText = React.useRef<string | undefined>(undefined);
    const mounted = React.useRef(true);
    React.useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);
    React.useEffect(() => {
        if (task.lastSupplement?.status && task.lastSupplement.status !== 'pending') setPendingNotice(undefined);
    }, [task.lastSupplement?.requestID, task.lastSupplement?.status]);
    const last = task.lastSupplement && (
        !local
        || task.lastSupplement.requestID === local.requestID && local.status === 'pending'
        || task.lastSupplement.requestID !== local.requestID && task.lastSupplement.status === 'pending'
    ) ? task.lastSupplement : local ?? task.lastSupplement;
    const receipt = last?.turnID && task.turnID && last.turnID !== task.turnID ? undefined : last;
    const pending = receipt?.status === 'pending';
    const resume = interrupted(task);
    const submitted = !!receipt && receipt.turnID === task.turnID && receipt.status === 'delivered'
        && (receipt.reason === 'continuation_submitted' || receipt.reason === 'continuation_confirmed');
    const enabled = canSupplement(task) && !submitted;
    const [inputTooLong, setInputTooLong] = React.useState(false);
    const [ignoreError, setIgnoreError] = React.useState(false);
    const [speed, setSpeed] = React.useState<CodexSpeed>();
    const [selectedModel, setSelectedModel] = React.useState<string>('');
    const [autoError, setAutoError] = React.useState<string>('');
    const [clock, setClock] = React.useState(() => Date.now());
    const retryMs = task.retryAt ? Date.parse(task.retryAt) : Number.NaN;
    const retryFuture = Number.isFinite(retryMs) && retryMs > clock;
    React.useEffect(() => {
        if (!task.retryAt || !Number.isFinite(retryMs) || retryMs <= Date.now()) return;
        const timer = setInterval(() => setClock(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [task.retryAt, retryMs]);
    const executionSession = storage.getState().sessions[task.executionSessionId ?? dotSessionId];
    const { availableModels, modelMode } = useComposerModes(executionSession, { established: true, dotExecution: true });
    const ignoreTurn = async () => {
        const candidate = task.confirmableTurn;
        if (!candidate || !current() || lock.current) return;
        lock.current = true;
        setBusy(true);
        setIgnoreError(false);
        try {
            await requestDotWorkAction(dot.workspaceSessionId, dot.workspaceId, {
                operation: 'ignore-manual-turn', dotId: dot.dotId, dotSessionId, taskId: task.id, turnID: candidate.turnID,
            });
            if (mounted.current && current()) refresh?.();
        } catch {
            if (mounted.current && current()) setIgnoreError(true);
        } finally {
            lock.current = false;
            if (mounted.current) setBusy(false);
        }
    };
    const submit = async (delivery?: Delivery) => {
        const candidate = task.confirmableTurn;
        if (delivery === 'confirm' && (!resume || !candidate)) return;
        const draftText = input ? input.composer.current?.getMessage() ?? '' : draft;
        const text = delivery === 'confirm' ? '确认关联手动轮次' : delivery === 'continue' && !draftText.trim() ? '请按原要求继续处理。' : draftText;
        if (input && delivery) setInputTooLong(text.length > 100000);
        if (!current() || lock.current || !task.sendRequestID || (delivery
            ? !enabled || pending || !text.trim() || text.length > 100000 || delivery !== 'confirm' && input?.hasImages
            : !pending)) return;
        if (delivery) sentText.current = delivery === 'confirm' ? undefined : draftText;
        const requestID = delivery ? randomUUID() : receipt!.requestID;
        const turnID = delivery ? task.turnID : receipt!.turnID;
        lock.current = true;
        if (delivery === 'confirm') {
            const detailLine = candidate!.state === 'running'
                ? '确认进行中的轮次 ' + candidate!.turnID + ' 属于「' + task.title + '」后，将持续跟踪其进度并回传结果。不会重新执行。'
                : '确认轮次 ' + candidate!.turnID + ' 属于「' + task.title + '」后，结果会回传给原 Dot。不会重新执行。';
            const ok = await Modal.confirm('关联并继续跟踪？', detailLine,
                { confirmText: '关联并继续跟踪', cancelText: '返回' });
            if (!ok || !mounted.current || !current()) { lock.current = false; return; }
        }
        setBusy(true);
        setPendingNotice(undefined);
        const result = await requestDotSupplement(dot.workspaceSessionId, {
            workspaceId: dot.workspaceId, dotId: dot.dotId, dotSessionId, taskId: task.id, sendRequestID: task.sendRequestID,
            requestID, ...(turnID ? { turnID } : {}), ...(delivery === 'confirm'
                ? { operation: 'supplement', delivery, text, executionSessionId: task.executionSessionId!, confirmTurnID: candidate!.turnID, confirmSeq: candidate!.seq }
                : delivery === 'continue' ? { operation: 'supplement', delivery, text, executionSessionId: task.executionSessionId!,
                    ...(speed ? { speed } : {}), ...(selectedModel ? { model: selectedModel } : {}) }
                : delivery ? { operation: 'supplement', delivery, text } : { operation: 'supplement-receipt' }),
        }).catch((): Receipt => ({ requestID, turnID, status: 'pending' }));
        if (mounted.current && current()) {
            if (delivery && result.status === 'failed' && result.reason === 'hosted_task_supplement_pending') {
                // Pre-registration refusal: clear any stale local receipt so refreshed task.lastSupplement
                // surfaces the registered prior pending supplement, and never look up the rejected requestID.
                sentText.current = undefined;
                setLocal(undefined);
                setPendingNotice(reasons.hosted_task_supplement_pending);
                refresh?.();
            } else {
                setLocal({ ...result, delivery: delivery ?? receipt?.delivery });
                if (result.status === 'delivered' || result.status === 'queued') {
                    if (delivery) {
                        if (input?.composer.current?.getMessage() === sentText.current) input?.composer.current?.clearMessage();
                        setDraft(previous => previous === sentText.current ? '' : previous);
                        if (resume) { setSpeed(undefined); refresh?.(); }
                    } else {
                        refresh?.();
                    }
                }
            }
        }
        lock.current = false;
        if (mounted.current) setBusy(false);
    };
    const canAutoContinue = resume && !pending && task.retryable === true && Boolean(task.retryAt)
        && ['quota_exceeded', 'rate_limited', 'network_error'].includes(task.failureKind ?? '');
    const toggleAutoContinue = async () => {
        if (!canAutoContinue || lock.current || busy || !current()) return;
        lock.current = true; setBusy(true); setAutoError('');
        try {
            await requestDotWorkAction(dot.workspaceSessionId, dot.workspaceId, {
                operation: 'auto-continue', dotId: dot.dotId, dotSessionId, taskId: task.id, enabled: !task.autoContinueEnabled,
            });
            if (mounted.current && current()) refresh?.();
        } catch (error) {
            if (mounted.current && current())
                setAutoError(reasons[error instanceof Error ? error.message : ''] ?? '自动继续状态更新失败，请刷新后重试');
        } finally {
            lock.current = false;
            if (mounted.current) setBusy(false);
        }
    };
    React.useImperativeHandle(input?.send, () => () => void submit(resume ? 'continue' : 'immediate'));
    if (!enabled && !receipt && !input) return null;
    const button = (title: string, delivery?: Delivery) => {
        const disabled = busy || Boolean(delivery && (pending || delivery !== 'confirm'
            && (input ? input.hasImages : !resume && !draft.trim() || draft.length > 100000)));
        const primary = delivery === 'immediate' || delivery === (task.confirmableTurn ? 'confirm' : 'continue');
        return <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={disabled} onPress={() => void submit(delivery)}
            style={{ minHeight: 40, justifyContent: 'center', paddingHorizontal: 10, borderRadius: 8,
                opacity: disabled ? 0.55 : 1, backgroundColor: primary ? colors.text : colors.surface }}>
            <Text style={{ color: primary ? colors.surface : colors.text, fontSize: 14 }}>{title}</Text>
        </Pressable>;
    };
    const muted = { color: colors.textSecondary, fontSize: 13, lineHeight: 19 };
    return <View testID="dot-work-supplement" style={{ padding: 10, gap: 8, borderRadius: 12, backgroundColor: colors.surfaceHigh }}>
        {enabled && <>
            {input ? <Text numberOfLines={2} style={muted}>{resume ? '发送将继续原任务' : '发送将立即补充到'}「{task.title}」</Text> : <>
                <Text style={{ fontSize: 15, color: colors.text, fontWeight: '600' }}>
                    {!resume ? '补充到原任务'
                        : task.failureKind === 'verification_required' || task.reason === 'verification_required_awaiting_user'
                            ? '需要本人验证后继续'
                            : task.failureKind === 'partial_interrupted' || task.reason === 'partial_success'
                                ? '原轮次部分完成（已保留失败历史）'
                                : task.failureKind === 'stopped_without_result'
                                    ? '原执行中断，未返回终态'
                                    : task.failureKind === 'quota_exceeded' || task.reason === 'usage_limit_exceeded'
                                        ? '模型额度耗尽 · 继续执行'
                                        : task.failureKind === 'rate_limited'
                                            ? '执行器临时限流 · 继续执行'
                                            : task.failureKind === 'network_error'
                                                ? '网络中断 · 继续执行'
                                                : task.failureKind === 'model_error'
                                                    ? '模型错误 · 可换模型继续执行'
                                                    : '原轮次执行失败 · 继续执行'}
                </Text>
                <TextInput accessibilityLabel={resume ? '续办说明' : '补充内容'} multiline value={draft} onChangeText={setDraft} editable={!busy && !pending}
                    placeholder={resume ? '可填写续办说明，留空按原要求继续' : '例如，必须兼容旧客户端'} placeholderTextColor={colors.textSecondary}
                    style={{ padding: 10, minHeight: 66, maxHeight: 160, fontSize: 15, borderRadius: 8,
                        textAlignVertical: 'top', color: colors.text, backgroundColor: colors.surface }} />
            </>}
            <Text style={muted}>{input?.hasImages ? '仅支持文字，请移除附件。'
                : inputTooLong || draft.length > 100000 ? '最多 100000 字。'
                : resume ? task.confirmableTurn
                    ? '检测到后续手动轮次 ' + task.confirmableTurn.turnID + (task.confirmableTurn.state === 'running' ? '（进行中）' : '') + '，归属尚不确定；可确认关联并继续跟踪，或忽略该轮次。'
                    : task.failureKind === 'verification_required' || task.reason === 'verification_required_awaiting_user'
                        ? '请先本人完成验证，再点击「验证后继续」沿用原会话继续。'
                        : '失败原因：' + (task.reason || task.queueReason || '执行器返回错误') + '。沿用原会话和权限，原失败历史会保留，结果回传给原 Dot。'
                : '补充入队后，前序任务结束且资源可用时会自动继续。若排队期间有人在原会话手动续办，请按提示核对，避免重复执行。'}</Text>
            {resume && task.retryAt && <Text testID="dot-recovery-time" style={muted}>
                可信恢复时间：{formatRetryTime(task.retryAt)}
                {retryFuture ? `（约剩 ${formatCountdown(retryMs - clock)}${task.failureKind === 'rate_limited' ? '，可直接点击「继续执行」立即重试' : ''}）` : '（已到达，可直接继续）'}
                {!task.retryable ? ' · 该失败不可自动重试，仅支持手动继续' : ''}
            </Text>}
            {task.review && <Text accessibilityLiveRegion="polite" style={{ ...muted, color: colors.textDestructive }}>
                有排队补充等待核对（{task.review.state ?? '人工轮次已结束'}），请先在工作详情选择确认已人工完成、取消未派发任务或继续执行，避免与续办重复派发。
            </Text>}
            {Boolean(task.queueReason?.startsWith('manual_turn_')) && <Text style={{ ...muted, color: colors.textDestructive }}>
                同一执行会话的人工轮次归属待核对，请先在工作详情确认或忽略后再继续执行。
            </Text>}
            {resume && availableModels.length > 0 && <View style={{ gap: 6 }}>
                <Text style={muted} testID="dot-continue-model-hint">本次续办模型（仅作用于本次，不改默认值）：</Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                    <Pressable accessibilityRole="button" accessibilityLabel="续办模型 跟随默认" disabled={busy}
                        onPress={() => { setSpeed(undefined); setSelectedModel(''); }} style={{ minHeight: 32, paddingHorizontal: 10, justifyContent: 'center', borderRadius: 8,
                            backgroundColor: selectedModel === '' ? colors.text : colors.surface }}>
                        <Text style={{ fontSize: 12, color: selectedModel === '' ? colors.surface : colors.text }}>跟随默认</Text>
                    </Pressable>
                    {availableModels.filter(m => !m.disabled).slice(0, 12).map(model => (
                        <Pressable key={model.key} accessibilityRole="button" accessibilityLabel={'续办模型 ' + (model.name || model.key)}
                            disabled={busy} onPress={() => { setSpeed(undefined); setSelectedModel(model.key === selectedModel ? '' : model.key); }}
                            style={{ minHeight: 32, paddingHorizontal: 10, justifyContent: 'center', borderRadius: 8,
                                backgroundColor: selectedModel === model.key ? colors.text : colors.surface }}>
                            <Text style={{ fontSize: 12, color: selectedModel === model.key ? colors.surface : colors.text }}>{model.name || model.key}</Text>
                        </Pressable>
                    ))}
                </View>
            </View>}
        </>}
        {resume && <CodexSpeedPicker title="本次续办速度" disabled={busy || pending} value={speed} onChange={setSpeed}
            supported={!!executionSession?.metadata?.codexCapabilities?.turnSpeed && !!executionSession.metadata.models?.some(row =>
                row.code === (selectedModel || executionSession.metadata?.currentModelCode || modelMode?.key) && row.serviceTiers?.includes('priority'))} />}
        {resume && task.autoContinueEnabled && <Text testID="dot-auto-continue-enabled" style={muted}>
            已开启：到达可信恢复时间后将自动发送一次「继续执行」（仅本任务，重启保留，可随时取消）。
        </Text>}
        {Boolean(autoError) && <Text accessibilityLiveRegion="polite" style={{ ...muted, color: colors.textDestructive }}>{autoError}</Text>}
        {!busy && Boolean(pendingNotice) && <Text accessibilityLiveRegion="polite" style={{ ...muted, color: colors.textDestructive }}>{pendingNotice}</Text>}
        {busy ? <Text accessibilityLiveRegion="polite" style={muted}>{pending ? '正在核对回执…' : resume ? '正在核对原任务…' : '正在提交补充…'}</Text>
            : ignoreError ? <Text accessibilityLiveRegion="polite" style={{ ...muted, color: colors.textDestructive }}>忽略失败，请刷新后重试。</Text>
            : receipt && <Text accessibilityLiveRegion="polite" selectable style={{ ...muted, color: receipt.status === 'failed' ? colors.textDestructive : colors.text }}>
                {receiptText(receipt, resume)}
            </Text>}
        {(pending || enabled) && <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {pending ? button(resume ? '核对续办回执' : '核对补充回执') : resume ? <>
                {task.confirmableTurn && button('关联并继续跟踪', 'confirm')}
                {task.confirmableTurn && <Pressable accessibilityRole="button" accessibilityLabel="忽略" disabled={busy} onPress={() => void ignoreTurn()}
                    style={{ minHeight: 40, justifyContent: 'center', paddingHorizontal: 10, borderRadius: 8,
                        opacity: busy ? 0.55 : 1, backgroundColor: colors.surface }}>
                    <Text style={{ color: colors.textSecondary, fontSize: 14 }}>忽略</Text>
                </Pressable>}
                {button(task.failureKind === 'verification_required' || task.reason === 'verification_required_awaiting_user' ? '验证后继续' : '继续执行', 'continue')}
                {canAutoContinue && <Pressable accessibilityRole="button" testID="dot-auto-continue-toggle" disabled={busy} onPress={() => void toggleAutoContinue()}
                    style={{ minHeight: 40, justifyContent: 'center', paddingHorizontal: 10, borderRadius: 8,
                        opacity: busy ? 0.55 : 1, backgroundColor: colors.surface }}>
                    <Text style={{ color: colors.text, fontSize: 14 }}>{task.autoContinueEnabled ? '取消恢复后自动继续'
                        : task.failureKind === 'rate_limited' ? '限流恢复后自动继续' : '额度恢复后自动继续'}</Text>
                </Pressable>}
            </> : <>
                {!input && button('立即补充', 'immediate')}
                {button('排队补充', 'queue')}
            </>}
        </View>}
    </View>;
}

/** Resolve the execution against the account's encrypted workspace, even without route parameters. */
export function DotExecutionSupplement({ dotSessionId, taskId, sendRequestID, turnID, sessionId, active, input,
    thinking, stopEpoch = 0, cancelled, ordinary, onMode }: {
    dotSessionId?: string; taskId?: string; sendRequestID?: string; turnID?: string; sessionId: string; active: boolean;
    input: ExecutionInput; thinking?: boolean; stopEpoch?: number; cancelled?: boolean; ordinary?: boolean;
    onMode?: (mode?: 'continue' | 'supplement' | 'checking') => void;
}) {
    const { theme } = useUnistyles();
    const { credentials } = useAuth();
    const server = getServerUrl();
    const [work, setWork] = React.useState<Awaited<ReturnType<typeof resolveExecutionWork>>['work']>();
    const [reload, refresh] = React.useReducer(n => n + 1, 0);
    const [failed, setFailed] = React.useState(false);
    const settledStop = React.useRef(0);
    React.useLayoutEffect(() => {
        if (stopEpoch !== settledStop.current || cancelled) setWork(undefined);
    }, [stopEpoch, cancelled]);
    const validated = React.useRef<string | undefined>(undefined);
    const identity = JSON.stringify([server, credentials?.token, sessionId, dotSessionId, taskId, sendRequestID, turnID]);
    const modeCallback = React.useRef(onMode);
    modeCallback.current = onMode;
    const current = () => Boolean(active && credentials?.token && sync.getCredentials()?.token === credentials.token
        && sync.getCredentials()?.secret === credentials.secret && server === getServerUrl());
    React.useEffect(() => {
        if (!active) return;
        let valid = true;
        let timer: ReturnType<typeof setTimeout>;
        let attempts = 0;
        // A work card names its authoritative Dot. For unscoped session links
        // only live managers can answer the encrypted workspace RPC.
        const workspaces = () => {
            const sessions = storage.getState().sessions;
            if (dotSessionId) {
                const binding = readTestloopDotsMetadata(sessions[dotSessionId]?.metadata);
                if (binding?.kind !== 'dot') return [];
                const manager = readTestloopDotsMetadata(sessions[binding.workspaceSessionId]?.metadata);
                if (manager && (manager.kind !== 'workspace' || manager.workspaceId !== binding.workspaceId))
                    throw new Error('dots_execution_binding_changed');
                return [{ id: binding.workspaceSessionId, workspaceId: binding.workspaceId }];
            }
            return Object.values(sessions).flatMap(session => {
                const meta = readTestloopDotsMetadata(session.metadata);
                if (meta?.kind !== 'workspace' || session.active === false
                    || ['archived', 'archiving', 'archiveRequested'].includes(session.metadata?.lifecycleState ?? '')) return [];
                return [{ id: session.id, workspaceId: meta.workspaceId }];
            });
        };
        const load = async () => {
            try {
                let targets = workspaces();
                if (!targets.length) {
                    await sync.refreshDotsSessions();
                    targets = workspaces();
                }
                if (!valid || !current()) return;
                if (!targets.length && (dotSessionId || taskId || sendRequestID || Object.values(storage.getState().sessions)
                    .some(s => readTestloopDotsMetadata(s.metadata)?.kind === 'workspace')))
                    throw new Error('dots_execution_unconfirmed');
                const { local, work: selected } = await resolveExecutionWork(targets.map(ws =>
                    readDotExecutionWork(ws.id, ws.workspaceId, sessionId, randomUUID(), taskId, sendRequestID)), dotSessionId);
                if (!valid || !current()) return;
                if (local) {
                    settledStop.current = stopEpoch;
                    setWork(null);
                    setFailed(false);
                    return;
                }
                if (selected && turnID && validated.current !== identity && turnID !== selected.turnID) {
                    setFailed(true);
                    setWork(null);
                    return;
                }
                // During launch the Worker may already have a turn while the host
                // still reports no running work. Stop must not switch to a plain send.
                const stopping = stopEpoch !== settledStop.current || cancelled;
                const transitioning = stopping && (!selected || selected.status === 'running');
                if (transitioning || !selected && thinking) {
                    if (attempts++ < 12) {
                        setWork(undefined);
                        timer = setTimeout(load, 1500);
                        return;
                    }
                    if (transitioning) { setFailed(true); setWork(null); return; }
                }
                settledStop.current = stopEpoch;
                if (selected) validated.current = identity;
                setWork(selected);
                setFailed(false);
                // Stop and the first subsequent turn can race the collector. Poll only across that transition.
                if (selected && !thinking && attempts++ < 12 && (selected.status === 'running'
                    || interrupted(selected) && (!selected.confirmableTurn || selected.lastSupplement?.status === 'delivered'))) timer = setTimeout(load, 2400);
            } catch {
                if (valid) { setFailed(true); setWork(null); }
            }
        };
        void load();
        return () => { valid = false; clearTimeout(timer); };
    }, [active, identity, thinking, stopEpoch, cancelled, reload, credentials?.token, credentials?.secret, server]);
    const mode = work ? interrupted(work) ? 'continue' : 'supplement'
        : failed || work === undefined ? 'checking' : undefined;
    React.useLayoutEffect(() => { modeCallback.current?.(mode); }, [mode]);
    if (ordinary) return null;
    if (!work) return failed ? <Pressable accessibilityRole="button" onPress={refresh} style={{ padding: 8 }}>
        <Text style={{ color: theme.colors.textSecondary }}>原任务核对失败，点按重查</Text>
    </Pressable> : work === undefined ? <Text style={{ color: theme.colors.textSecondary }}>正在核对原任务…</Text> : null;
    return <DotWorkSupplement key={JSON.stringify([work.taskId, work.sendRequestID, work.turnID, mode])}
        dotSessionId={work.dotSessionId} dot={work} task={work} current={current} input={input} refresh={refresh} />;
}
