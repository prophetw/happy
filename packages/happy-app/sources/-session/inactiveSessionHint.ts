import type { Session } from '@/sync/storageTypes';
import { t } from '@/text';

export interface InactiveSessionHintInput {
    sleeping: boolean;
    sleepMeta?: Session['metadata'] extends { sleep?: infer S } | null | undefined ? S : undefined;
    willStartFreshContext?: boolean;
    canResume: boolean;
    resumeUnavailableReason?: string;
    hasResumeCommandBlock: boolean;
}

export interface ResolvedInactiveSessionHint {
    hintMessage: string;
    showWakeButton: boolean;
    showTerminalResume: boolean;
}

/**
 * Keep the inactive/sleeping banner copy strictly aligned with the actions actually
 * rendered below it: never instruct the user to click "Wake session" when no wake
 * button is available (e.g., after an external Worker disconnects or unbinds).
 */
export function resolveInactiveSessionHint(input: InactiveSessionHintInput): ResolvedInactiveSessionHint {
    const showWakeButton = input.canResume;
    const showTerminalResume = !input.canResume && !input.sleeping && input.hasResumeCommandBlock;
    const reason = (input.resumeUnavailableReason ?? '').trim();

    if (!input.sleeping) {
        if (input.canResume) {
            return {
                hintMessage: t('session.inactiveArchived'),
                showWakeButton,
                showTerminalResume,
            };
        }
        return {
            hintMessage: reason || t('session.inactiveOffline'),
            showWakeButton,
            showTerminalResume,
        };
    }

    const sleepMeta = input.sleepMeta;
    const notes: string[] = [];
    if (sleepMeta?.releaseState === 'pending-offline') {
        notes.push('会话已手动休眠（宿主机离线，待恢复在线后释放残留进程）。');
    } else if (sleepMeta?.releaseState === 'releasing') {
        notes.push('会话已手动休眠，正在等待目标进程退出确认。');
    } else if (sleepMeta?.releaseState === 'failed') {
        notes.push('会话已手动休眠，但进程释放未确认，可在会话详情页重试释放。');
    } else if (sleepMeta?.interrupted) {
        notes.push('会话已手动休眠（上次执行已中断，唤醒后不会自动重放旧请求）。');
    }
    if (input.willStartFreshContext || sleepMeta?.nativeContinuity === 'fresh-context') {
        notes.push('无原生检查点：唤醒后将在原会话与原目录内开启新的原生上下文继续对话，原有聊天历史完整保留。');
    }

    if (input.canResume) {
        return {
            hintMessage: notes.length > 0 ? notes.join(' ') : t('session.codexSleeping'),
            showWakeButton,
            showTerminalResume,
        };
    }

    if (notes.length > 0) {
        if (reason && sleepMeta?.releaseState !== 'pending-offline') {
            notes.push(reason);
        }
        return {
            hintMessage: notes.join(' '),
            showWakeButton,
            showTerminalResume,
        };
    }

    return {
        hintMessage: reason ? `${t('session.sleepingOffline')} ${reason}` : t('session.sleepingOffline'),
        showWakeButton,
        showTerminalResume,
    };
}
