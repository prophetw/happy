import { create } from 'zustand';
import type { SessionSleep, SessionSleepBlock, SessionSleepReleaseState } from '@slopus/happy-wire';
import type { Machine, Session } from './storageTypes';
import type { SessionSleepResponse } from './ops';
import {
    hasAutoSleepFailure,
    isArchivedWithLiveResource,
    isSessionDormant,
    isSleepingSession,
    SLEEP_BUSY_BLOCKS,
} from './sessionArchive';
import { isRigMetadata } from './rig';
import { readTestloopDotsMetadata } from './testloopDots';
import { isMachineOnline } from '@/utils/machineUtils';
import { getCurrentLanguage, t } from '@/text';

export interface SessionSleepErrorState {
    message: string;
    block?: string;
    at: number;
}

interface SessionSleepOperationStore {
    inFlight: Record<string, 'sleeping' | 'waking'>;
    lastError: Record<string, SessionSleepErrorState>;
    setInFlight: (sessionId: string, op: 'sleeping' | 'waking' | null) => void;
    setError: (sessionId: string, error: SessionSleepErrorState | null) => void;
    clearSession: (sessionId: string) => void;
}

export const sessionSleepOperationStore = create<SessionSleepOperationStore>()((set) => ({
    inFlight: {},
    lastError: {},
    setInFlight: (sessionId, op) => set((state) => {
        if (op === null) {
            if (!(sessionId in state.inFlight)) return state;
            const next = { ...state.inFlight };
            delete next[sessionId];
            return { inFlight: next };
        }
        return { inFlight: { ...state.inFlight, [sessionId]: op } };
    }),
    setError: (sessionId, error) => set((state) => {
        if (error === null) {
            if (!(sessionId in state.lastError)) return state;
            const next = { ...state.lastError };
            delete next[sessionId];
            return { lastError: next };
        }
        return { lastError: { ...state.lastError, [sessionId]: error } };
    }),
    clearSession: (sessionId) => set((state) => {
        const hasFlight = sessionId in state.inFlight;
        const hasErr = sessionId in state.lastError;
        if (!hasFlight && !hasErr) return state;
        const inFlight = hasFlight ? { ...state.inFlight } : state.inFlight;
        const lastError = hasErr ? { ...state.lastError } : state.lastError;
        if (hasFlight) delete inFlight[sessionId];
        if (hasErr) delete lastError[sessionId];
        return { inFlight, lastError };
    }),
}));

export function useSessionSleepOperation(sessionId: string) {
    const inFlight = sessionSleepOperationStore((state) => state.inFlight[sessionId] ?? null);
    const lastError = sessionSleepOperationStore((state) => state.lastError[sessionId] ?? null);
    return { inFlight, lastError };
}

function isZh(): boolean {
    const language = getCurrentLanguage();
    return language === 'zh-Hans' || language === 'zh-Hant';
}

export function formatSleepBlockReason(
    block: SessionSleepBlock | string | undefined,
    processBlock?: SessionSleep['processBlock'],
): string {
    const zh = isZh();
    if (processBlock) {
        switch (processBlock.reason) {
            case 'runner-group':
                return zh ? '会话进程组中仍有后台进程在运行' : 'Another process is still running in the session group';
            case 'detached-task-process':
                return zh ? '仍有关联后台进程在运行' : 'A detached background process is still running';
            case 'helper-active':
                return zh ? '辅助进程仍有活动子进程' : 'A session helper still has active child processes';
            default:
                return zh ? '进程状态未能核实，可点击重新休眠' : 'Process state could not be verified; retry sleep';
        }
    }
    switch (block) {
        case 'awaiting-completed-turn':
            return zh ? '尚未完成首轮对话，完成后可休眠' : 'Complete a turn before hibernating';
        case 'pending-input':
            return zh ? '有排队或待处理的输入，完成后可休眠' : 'Pending or queued input must finish first';
        case 'pending-approval':
            return zh ? '有待处理的审批或提问，处理后可休眠' : 'Waiting for approval or user answer';
        case 'native-work':
            return zh ? '任务执行中，完成后可休眠' : 'Task is currently running; wait until completion';
        case 'unconfirmed-output':
            return zh ? '输出回执待确认，可重试休眠' : 'Output receipt unconfirmed; retry sleep';
        case 'relay-checkpoint':
            return zh ? 'Relay 检查点未确认，可重试休眠' : 'Relay checkpoint unconfirmed; retry sleep';
        case 'native-session-unavailable':
            return zh ? '原生会话检查点暂不可用，可重试休眠' : 'Native checkpoint unavailable; retry sleep';
        case 'background-process':
            return zh ? '后台进程仍在运行，结束后可重试休眠' : 'Background process still running; retry once finished';
        case 'process-check-unavailable':
            return zh ? '进程探测失败，可点击重新休眠' : 'Process check failed; retry sleep';
        case 'handoff-declined':
            return zh ? '宿主机拒绝交接，可点击重新休眠' : 'Host daemon declined sleep handoff; retry sleep';
        default:
            return zh ? '自动或手动休眠未能完成，可点击重新休眠' : 'Sleep did not complete; retry sleep';
    }
}

export function formatSleepPolicyReason(reason: SessionSleep['reason'] | string | undefined): string {
    const zh = isZh();
    switch (reason) {
        case 'terminal':
            return zh ? '交互终端会话不支持安全休眠' : 'Interactive terminal sessions cannot safely hibernate';
        case 'derived-session':
            return zh ? '分叉会话或旁聊不支持休眠' : 'Forked or side-chat sessions cannot hibernate';
        case 'unsupported-executor':
            return zh ? '此模式尚未支持安全休眠与原会话唤醒' : 'This mode does not support safe hibernation yet';
        case 'unsupported-host':
            return zh ? '当前宿主机不支持进程核验，无法安全休眠' : 'Host process checks are unavailable on this machine';
        case 'custom-launch':
            return zh ? '自定义启动环境的会话不支持休眠' : 'Custom-launch sessions cannot hibernate';
        case 'managed-policy':
            return zh ? '当前启动方式不在安全休眠策略范围内' : 'Launch mode is outside the safe hibernation policy';
        default:
            return zh ? '当前会话不支持安全休眠' : 'This session is not eligible for safe hibernation';
    }
}

export type ManualSleepRiskKind =
    | 'running'
    | 'pending-approval'
    | 'pending-input'
    | 'no-checkpoint'
    | 'machine-offline'
    | 'background-process'
    | 'handoff-declined'
    | 'other';

export interface ManualSleepRisk {
    kinds: ManualSleepRiskKind[];
    confirmMessage: string;
    interrupted: boolean;
    noNativeCheckpoint: boolean;
    machineOffline: boolean;
    destructive: boolean;
}

export function hasNativeResumeCheckpoint(metadata: Session['metadata'] | undefined): boolean {
    if (!metadata) return false;
    return Boolean(
        metadata.claudeSessionId
        || metadata.codexThreadId
        || metadata.agyConversationId
        || metadata.agyAcpSessionId
        || metadata.codebuddySessionId,
    );
}

export function formatSleepReleaseState(
    releaseState: SessionSleepReleaseState | undefined,
    zh: boolean = isZh(),
): string | undefined {
    switch (releaseState) {
        case 'released':
            return zh ? '执行进程已释放' : 'Execution process released';
        case 'releasing':
            return zh ? '正在等待进程退出确认' : 'Waiting for process exit confirmation';
        case 'pending-offline':
            return zh ? '宿主机离线，待恢复在线后释放残留进程' : 'Host offline; pending release when back online';
        case 'failed':
            return zh ? '进程释放未确认，可在详情页重试释放' : 'Process release unconfirmed; retry in details';
        default:
            return undefined;
    }
}

export function buildManualSleepConfirmMessage(kinds: readonly ManualSleepRiskKind[]): string {
    const zh = isZh();
    const parts: string[] = [];
    const has = (k: ManualSleepRiskKind) => kinds.includes(k);
    if (has('running')) {
        parts.push(zh
            ? '当前任务正在执行，确认休眠将中断当前执行并释放进程，唤醒后不会自动重放旧请求。'
            : 'A task is running. Confirming sleep will interrupt it and stop the process without replaying it on wake.');
    }
    if (has('pending-approval')) {
        parts.push(zh
            ? '当前有待确认的审批或提问，确认休眠将中断等待并释放进程。'
            : 'There is a pending approval or question. Confirming sleep will interrupt it and stop the process.');
    }
    if (has('pending-input')) {
        parts.push(zh
            ? '当前有排队或待处理消息，确认休眠会释放进程并暂停执行（不会丢弃排队请求，直到手动唤醒）。'
            : 'There is queued input. Confirming sleep pauses execution without dropping queued requests until you wake the session.');
    }
    if (has('no-checkpoint')) {
        parts.push(zh
            ? '当前缺少可用的原生检查点，确认休眠会直接释放进程；唤醒后保留原会话历史与工作目录，但将开启新的原生上下文继续对话。'
            : 'No native checkpoint is available. Waking will preserve Happy history and directory but start a fresh native context.');
    }
    if (has('machine-offline')) {
        parts.push(zh
            ? '宿主机当前离线，确认休眠会先移入已休眠列表，待宿主机恢复在线后再释放残留进程或重试。'
            : 'The host machine is offline. Confirming moves the session to sleeping now and defers process release until it reconnects.');
    }
    if (has('background-process')) {
        parts.push(zh
            ? '检测到该会话仍有后台进程，确认休眠将直接停止该会话进程并移入已休眠列表。'
            : 'Background processes are still running in this session. Confirming will stop the session process group and move it to sleeping.');
    }
    if (has('handoff-declined')) {
        parts.push(zh
            ? '当前存在未结工作项或排队任务，确认休眠将直接释放进程并移入已休眠列表（保留排队请求，不自动拉起）。'
            : 'There are pending work items or queued tasks. Confirming will release the process and park the session without dropping queued tasks.');
    }
    if (parts.length === 0) {
        parts.push(zh
            ? '当前未能通过安全休眠前置校验，确认休眠将直接释放该会话进程并移入已休眠列表，保留历史与工作目录；唤醒时如无法续接原生线程将开启新上下文。'
            : 'Standard idle sleep checks did not pass. Confirming will release the session process and move it to sleeping while preserving history and directory.');
    }
    return parts.slice(0, 2).join('\n');
}

export function assessClientManualSleepRisk(params: {
    session: Session;
    machine: Machine | null | undefined;
    sessionState: string;
}): ManualSleepRisk | null {
    const { session, machine, sessionState } = params;
    const kinds: ManualSleepRiskKind[] = [];
    const sleepMeta = session.metadata?.sleep;

    const hasPendingApproval = sessionState === 'permission_required'
        || sessionState === 'input_required'
        || Object.keys(session.agentState?.requests ?? {}).length > 0
        || sleepMeta?.block === 'pending-approval';
    const isRunning = session.thinking
        || sessionState === 'thinking'
        || sleepMeta?.block === 'native-work';
    const hasPendingInput = sleepMeta?.block === 'pending-input';
    const machineOffline = Boolean(machine && !isMachineOnline(machine));
    const unsupportedNative = Boolean(sleepMeta && !sleepMeta.applicable && sleepMeta.reason !== 'disabled');
    const missingCheckpoint = !hasNativeResumeCheckpoint(session.metadata)
        || sleepMeta?.block === 'awaiting-completed-turn'
        || unsupportedNative;

    if (isRunning) kinds.push('running');
    if (hasPendingApproval) kinds.push('pending-approval');
    if (hasPendingInput) kinds.push('pending-input');
    if (missingCheckpoint) kinds.push('no-checkpoint');
    if (machineOffline) kinds.push('machine-offline');

    if (kinds.length === 0) return null;
    return {
        kinds,
        confirmMessage: buildManualSleepConfirmMessage(kinds),
        interrupted: isRunning || hasPendingApproval,
        noNativeCheckpoint: missingCheckpoint,
        machineOffline,
        destructive: isRunning || hasPendingApproval,
    };
}

export function assessRuntimeManualSleepRisk(
    session: Session,
    receipt: SessionSleepResponse,
    machineOffline = false,
): ManualSleepRisk {
    const kinds: ManualSleepRiskKind[] = [];
    const block = receipt.block;
    if (block === 'native-work') kinds.push('running');
    else if (block === 'pending-approval') kinds.push('pending-approval');
    else if (block === 'pending-input') kinds.push('pending-input');
    else if (
        block === 'native-session-unavailable'
        || block === 'awaiting-completed-turn'
        || receipt.reason === 'unsupported-executor'
        || receipt.reason === 'unsupported'
        || !hasNativeResumeCheckpoint(session.metadata)
    ) {
        kinds.push('no-checkpoint');
    } else if (block === 'background-process' || block === 'process-check-unavailable') {
        kinds.push('background-process');
    } else if (block === 'handoff-declined') {
        kinds.push('handoff-declined');
    } else {
        kinds.push('other');
    }
    if (machineOffline) kinds.push('machine-offline');

    const interrupted = kinds.includes('running') || kinds.includes('pending-approval');
    const noNativeCheckpoint = kinds.includes('no-checkpoint') || !hasNativeResumeCheckpoint(session.metadata);
    return {
        kinds,
        confirmMessage: buildManualSleepConfirmMessage(kinds),
        interrupted,
        noNativeCheckpoint,
        machineOffline,
        destructive: interrupted,
    };
}

export type ResolvedSessionSleepAction =
    | { kind: 'none' }
    | {
        kind: 'wake';
        id: 'wake';
        label: string;
        icon: 'sunny-outline';
        disabled: boolean;
        inFlight: boolean;
        reason?: string;
        isLegacyArchived: boolean;
        needsReleaseRetry?: boolean;
        willStartFreshContext?: boolean;
    }
    | {
        kind: 'sleep';
        id: 'sleep';
        label: string;
        icon: 'moon-outline' | 'refresh-outline';
        disabled: boolean;
        inFlight: boolean;
        isRetry: boolean;
        reason?: string;
        risk?: ManualSleepRisk | null;
        hasLiveArchivedResource?: boolean;
    };

export function resolveSessionSleepAction(params: {
    session: Session;
    machine: Machine | null | undefined;
    sessionState: string;
    isConnected: boolean;
    inFlight: 'sleeping' | 'waking' | null;
    lastError: SessionSleepErrorState | null;
    canWake: boolean;
    wakeUnavailableReason?: string;
    willStartFreshContext?: boolean;
}): ResolvedSessionSleepAction {
    const {
        session,
        machine,
        sessionState,
        inFlight,
        lastError,
        canWake,
        wakeUnavailableReason,
        willStartFreshContext,
    } = params;
    const zh = isZh();

    if (readTestloopDotsMetadata(session.metadata)) {
        return { kind: 'none' };
    }

    const dormant = isSessionDormant(session);
    if (dormant) {
        const waking = inFlight === 'waking';
        const sleeping = isSleepingSession(session.metadata);
        const releaseState = session.metadata?.sleep?.releaseState;
        const needsReleaseRetry = Boolean(
            sleeping
            && releaseState
            && releaseState !== 'released',
        );
        const freshContext = Boolean(
            willStartFreshContext
            || session.metadata?.sleep?.nativeContinuity === 'fresh-context'
            || !hasNativeResumeCheckpoint(session.metadata),
        );
        const releaseNote = needsReleaseRetry ? formatSleepReleaseState(releaseState, zh) : undefined;
        const wakeReason = waking
            ? (zh ? '正在原工作目录唤醒会话…' : 'Waking session in its original directory…')
            : !canWake
                ? (wakeUnavailableReason || t('sessionInfo.resumeSessionMachineOffline'))
                : releaseNote
                    ?? (freshContext
                        ? (zh ? '无原生检查点：唤醒将在原会话内开启新上下文继续对话' : 'No native checkpoint: wake starts a fresh native context in this session')
                        : undefined);
        return {
            kind: 'wake',
            id: 'wake',
            label: waking ? t('session.wakingAction') : t('session.wakeAction'),
            icon: 'sunny-outline',
            disabled: waking || !canWake,
            inFlight: waking,
            reason: wakeReason,
            isLegacyArchived: !sleeping,
            needsReleaseRetry,
            willStartFreshContext: freshContext,
        };
    }

    // Live session (or legacy archived session that still holds live resources).
    const hasLiveArchivedResource = isArchivedWithLiveResource(session);
    if (inFlight === 'sleeping') {
        return {
            kind: 'sleep',
            id: 'sleep',
            label: t('session.sleepingAction'),
            icon: 'moon-outline',
            disabled: true,
            inFlight: true,
            isRetry: false,
            reason: zh ? '正在休眠并释放执行资源…' : 'Sleeping and releasing resources…',
            hasLiveArchivedResource,
        };
    }

    if (isRigMetadata(session.metadata) || session.metadata?.bot) {
        return {
            kind: 'sleep',
            id: 'sleep',
            label: t('session.sleepAction'),
            icon: 'moon-outline',
            disabled: true,
            inFlight: false,
            isRetry: false,
            reason: zh ? '此类托管会话由对应服务管理生命周期，不支持手动休眠' : 'Managed lifecycle sessions cannot be hibernated manually',
            hasLiveArchivedResource,
        };
    }

    const sleepMeta = session.metadata?.sleep;
    const risk = assessClientManualSleepRisk({ session, machine, sessionState });
    const autoFailed = hasAutoSleepFailure(session.metadata);
    const busyBlock = sleepMeta?.block && SLEEP_BUSY_BLOCKS.has(sleepMeta.block);
    const isRetry = Boolean(lastError || (autoFailed && !busyBlock));
    const reason = lastError?.message
        ?? (risk?.kinds.includes('running')
            ? (zh ? '执行中 · 点击后确认即可中断并休眠' : 'Running · confirm to interrupt and sleep')
            : risk?.kinds.includes('pending-approval')
                ? (zh ? '待确认 · 点击后确认即可中断并休眠' : 'Pending approval · confirm to interrupt and sleep')
                : risk?.kinds.includes('pending-input')
                    ? (zh ? '有排队输入 · 点击后确认即可休眠' : 'Queued input · confirm to sleep')
                    : risk?.kinds.includes('machine-offline')
                        ? (zh ? '宿主机离线 · 点击后确认可先休眠' : 'Host offline · confirm to park session')
                        : risk?.kinds.includes('no-checkpoint')
                            ? (zh ? '无原生检查点 · 点击后确认即可休眠' : 'No native checkpoint · confirm to sleep')
                            : autoFailed
                                ? formatSleepBlockReason(sleepMeta?.block, sleepMeta?.processBlock)
                                : hasLiveArchivedResource
                                    ? (zh ? '历史归档会话仍占用执行资源，可手动休眠释放' : 'Archived session still holds active resources; sleep to release')
                                    : undefined);

    return {
        kind: 'sleep',
        id: 'sleep',
        label: isRetry ? t('session.retrySleepAction') : t('session.sleepAction'),
        icon: isRetry ? 'refresh-outline' : 'moon-outline',
        disabled: false,
        inFlight: false,
        isRetry,
        reason,
        risk,
        hasLiveArchivedResource,
    };
}
