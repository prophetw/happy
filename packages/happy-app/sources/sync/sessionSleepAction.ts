import { create } from 'zustand';
import type { SessionSleep, SessionSleepBlock } from '@slopus/happy-wire';
import type { Machine, Session } from './storageTypes';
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
}): ResolvedSessionSleepAction {
    const {
        session,
        machine,
        sessionState,
        inFlight,
        lastError,
        canWake,
        wakeUnavailableReason,
    } = params;
    const zh = isZh();

    if (readTestloopDotsMetadata(session.metadata)) {
        return { kind: 'none' };
    }

    const dormant = isSessionDormant(session);
    if (dormant) {
        const waking = inFlight === 'waking';
        const sleeping = isSleepingSession(session.metadata);
        return {
            kind: 'wake',
            id: 'wake',
            label: waking ? t('session.wakingAction') : t('session.wakeAction'),
            icon: 'sunny-outline',
            disabled: waking || !canWake,
            inFlight: waking,
            reason: waking
                ? (zh ? '正在原工作目录唤醒会话…' : 'Waking session in its original directory…')
                : (!canWake ? (wakeUnavailableReason || t('sessionInfo.resumeSessionMachineOffline')) : undefined),
            isLegacyArchived: !sleeping,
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
            reason: zh ? '正在核验空闲状态并安全释放执行资源…' : 'Verifying idle state and releasing resources…',
            hasLiveArchivedResource,
        };
    }

    const hasPendingApproval = sessionState === 'permission_required'
        || sessionState === 'input_required'
        || Object.keys(session.agentState?.requests ?? {}).length > 0
        || session.metadata?.sleep?.block === 'pending-approval';
    if (hasPendingApproval) {
        return {
            kind: 'sleep',
            id: 'sleep',
            label: t('session.sleepAction'),
            icon: 'moon-outline',
            disabled: true,
            inFlight: false,
            isRetry: false,
            reason: formatSleepBlockReason('pending-approval'),
            hasLiveArchivedResource,
        };
    }

    const isRunning = session.thinking
        || sessionState === 'thinking'
        || session.metadata?.sleep?.block === 'native-work';
    if (isRunning) {
        return {
            kind: 'sleep',
            id: 'sleep',
            label: t('session.sleepAction'),
            icon: 'moon-outline',
            disabled: true,
            inFlight: false,
            isRetry: false,
            reason: formatSleepBlockReason('native-work'),
            hasLiveArchivedResource,
        };
    }

    if (session.metadata?.sleep?.block === 'pending-input') {
        return {
            kind: 'sleep',
            id: 'sleep',
            label: t('session.sleepAction'),
            icon: 'moon-outline',
            disabled: true,
            inFlight: false,
            isRetry: false,
            reason: formatSleepBlockReason('pending-input'),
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
    if (sleepMeta && !sleepMeta.applicable && sleepMeta.reason !== 'disabled') {
        return {
            kind: 'sleep',
            id: 'sleep',
            label: t('session.sleepAction'),
            icon: 'moon-outline',
            disabled: true,
            inFlight: false,
            isRetry: false,
            reason: formatSleepPolicyReason(sleepMeta.reason),
            hasLiveArchivedResource,
        };
    }

    if (sleepMeta?.block === 'awaiting-completed-turn') {
        return {
            kind: 'sleep',
            id: 'sleep',
            label: t('session.sleepAction'),
            icon: 'moon-outline',
            disabled: true,
            inFlight: false,
            isRetry: false,
            reason: formatSleepBlockReason('awaiting-completed-turn'),
            hasLiveArchivedResource,
        };
    }

    if (machine && !isMachineOnline(machine)) {
        return {
            kind: 'sleep',
            id: 'sleep',
            label: lastError || hasAutoSleepFailure(session.metadata) ? t('session.retrySleepAction') : t('session.sleepAction'),
            icon: lastError || hasAutoSleepFailure(session.metadata) ? 'refresh-outline' : 'moon-outline',
            disabled: true,
            inFlight: false,
            isRetry: Boolean(lastError || hasAutoSleepFailure(session.metadata)),
            reason: zh ? '宿主机离线，无法核验进程并安全休眠' : 'Machine is offline; cannot verify and hibernate safely',
            hasLiveArchivedResource,
        };
    }

    const autoFailed = hasAutoSleepFailure(session.metadata);
    const busyBlock = sleepMeta?.block && SLEEP_BUSY_BLOCKS.has(sleepMeta.block);
    const isRetry = Boolean(lastError || (autoFailed && !busyBlock));
    const reason = lastError?.message
        ?? (autoFailed ? formatSleepBlockReason(sleepMeta?.block, sleepMeta?.processBlock) : undefined)
        ?? (hasLiveArchivedResource
            ? (zh ? '历史归档会话仍占用执行资源，空闲时可安全休眠释放' : 'Archived session still holds active resources; hibernate when idle')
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
        hasLiveArchivedResource,
    };
}
