import type { SessionSleep, SessionSleepBlock } from '@slopus/happy-wire';
import type { Metadata } from '@/api/types';
import { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import { logger } from '@/ui/logger';

export const FRESH_CONTEXT_WAKE_NOTICE =
    '会话已在原工作目录唤醒。未找到可续接的原生检查点，已开启新的原生上下文继续对话，原有聊天记录完整保留且不会重放旧请求。';

export function applyManualSleepMetadata(
    current: Metadata,
    opts?: {
        policy?: SessionSleep;
        interrupted?: boolean;
        nativeContinuity?: 'native' | 'fresh-context';
    },
): Metadata {
    const now = Date.now();
    const baseSleep: SessionSleep = current.sleep ?? opts?.policy ?? { applicable: false, reason: 'disabled' };
    return {
        ...current,
        lifecycleState: 'sleeping',
        lifecycleStateSince: now,
        sleep: {
            ...baseSleep,
            manual: true,
            sleepingAt: current.sleep?.sleepingAt ?? now,
            releaseState: 'released',
            releaseError: undefined,
            nativeContinuity: opts?.nativeContinuity ?? current.sleep?.nativeContinuity,
            interrupted: opts?.interrupted ? true : current.sleep?.interrupted,
            block: undefined,
            blockedSince: undefined,
            processBlock: undefined,
            retryAt: undefined,
            idleSince: undefined,
            dueAt: undefined,
        },
    };
}

export function applyManualWakeMetadata(
    current: Metadata,
    opts?: { freshContext?: boolean },
): Metadata {
    if (!current.sleep) return current;
    return {
        ...current,
        sleep: {
            ...current.sleep,
            manual: undefined,
            releaseState: undefined,
            releaseError: undefined,
            interrupted: undefined,
            nativeContinuity: opts?.freshContext ? 'fresh-context' : undefined,
            wokeAt: Date.now(),
            block: undefined,
            blockedSince: undefined,
            processBlock: undefined,
            retryAt: undefined,
            idleSince: undefined,
            dueAt: undefined,
        },
    };
}

/**
 * Lift Relay's wakeable stop fence immediately after a manually-slept session
 * reconnects and publishes `lifecycleState: 'running'`, so `session-alive`
 * heartbeats take effect without waiting for Relay's 60s STOPPED_TTL.
 */
export async function activateManualWakePresence(
    session: { activateWakePresence?: (afterSeq: number) => Promise<void> },
): Promise<void> {
    if (!process.env.HAPPY_RECONNECT_SESSION_ID) return;
    if (process.env.HAPPY_TASK_WAKE_AFTER_SEQ || process.env.HAPPY_CODEX_WAKE_AFTER_SEQ) return;
    if (typeof session.activateWakePresence !== 'function') return;
    const rawAfterSeq = process.env.HAPPY_RECONNECT_AFTER_SEQ;
    const parsedAfterSeq = rawAfterSeq && /^\d+$/.test(rawAfterSeq) ? Number(rawAfterSeq) : 0;
    try {
        await session.activateWakePresence(parsedAfterSeq);
    } catch (error) {
        logger.debug('[SLEEP] Optional manual wake presence activation skipped:', error);
    }
}

export interface SleepSessionRequest {
    force?: boolean;
    interrupted?: boolean;
    unused?: 'probe' | 'hold';
}

export interface SleepSessionResponse {
    success: boolean;
    unused?: boolean;
    status?: 'sleeping' | 'already-sleeping';
    afterSeq?: number;
    pid?: number;
    forced?: boolean;
    interrupted?: boolean;
    block?: SessionSleepBlock;
    reason?: SessionSleep['reason'] | 'busy' | 'unsupported' | 'unknown';
    processBlock?: SessionSleep['processBlock'];
    message: string;
}

export function sleepPolicyReasonMessage(reason: SessionSleep['reason']): string {
    switch (reason) {
        case 'terminal':
            return 'Interactive terminal sessions cannot safely hibernate.';
        case 'derived-session':
            return 'Forked or side-chat sessions cannot hibernate.';
        case 'unsupported-executor':
            return 'This session mode does not support safe native resume or hibernation.';
        case 'unsupported-host':
            return 'Host process verification is unavailable on this platform.';
        case 'custom-launch':
            return 'Sessions with custom launch environments cannot hibernate.';
        case 'managed-policy':
            return 'This session launch mode is outside the safe hibernation policy.';
        case 'disabled':
            return 'Automatic idle sleep is disabled for this session.';
        default:
            return 'This session is not eligible for safe hibernation.';
    }
}

export function sleepBlockMessage(
    block: SessionSleepBlock,
    processBlock?: SessionSleep['processBlock'],
): string {
    if (processBlock) {
        switch (processBlock.reason) {
            case 'runner-group':
                return 'Another background process is still active in the session process group.';
            case 'detached-task-process':
                return 'A detached background process from this session is still running.';
            case 'helper-active':
                return 'A session helper still has active child processes.';
            case 'transport-owner':
            case 'app-server-owner':
            case 'app-server-changed':
            case 'identity-changed':
            case 'transport-missing':
            case 'process-read':
            case 'process-limit':
            case 'unsupported':
            case 'unverified':
                return 'Could not verify backend process state for safe hibernation. Please retry.';
        }
    }
    switch (block) {
        case 'awaiting-completed-turn':
            return 'Complete at least one turn before putting this session to sleep.';
        case 'pending-input':
            return 'Session has queued or pending input. Wait until it finishes before sleeping.';
        case 'pending-approval':
            return 'Session is waiting for an approval or user answer.';
        case 'native-work':
            return 'Session is currently running a task. Wait until it completes before sleeping.';
        case 'unconfirmed-output':
            return 'Waiting for Relay to confirm saved output receipts. Please retry.';
        case 'relay-checkpoint':
            return 'Could not confirm the Relay sleep checkpoint. Please retry.';
        case 'native-session-unavailable':
            return 'Native thread or session checkpoint is unavailable for safe resume.';
        case 'background-process':
            return 'A background process is still running in this session.';
        case 'process-check-unavailable':
            return 'Process verification could not be completed. Please retry.';
        case 'handoff-declined':
            return 'The Happy daemon declined the sleep handoff. Please retry.';
    }
}

/**
 * Registers the session-scoped `sleepSession` RPC with single-flight coalescing.
 * Concurrent or repeated requests of the same mode share the in-flight attempt;
 * an explicit `force: true` manual sleep request coalesces separately so user
 * confirmation is never blocked behind an earlier safe-sleep probe.
 */
export function registerSleepSessionHandler(
    rpcHandlerManager: RpcHandlerManager,
    sleepThisHappy: (params?: SleepSessionRequest) => Promise<SleepSessionResponse>,
) {
    let safeInFlight: Promise<SleepSessionResponse> | null = null;
    let forceInFlight: Promise<SleepSessionResponse> | null = null;
    rpcHandlerManager.registerHandler<SleepSessionRequest | Record<string, never>, SleepSessionResponse>('sleepSession', async (rawParams) => {
        const unused = (rawParams as SleepSessionRequest | null)?.unused;
        if (unused === 'probe' || unused === 'hold') {
            if (forceInFlight || safeInFlight) return { success: false, reason: 'busy', message: 'Sleep in progress.' };
            return sleepThisHappy({ unused });
        }
        const params: SleepSessionRequest = rawParams && typeof rawParams === 'object'
            ? {
                force: (rawParams as SleepSessionRequest).force === true,
                interrupted: (rawParams as SleepSessionRequest).interrupted === true,
            }
            : {};
        const forced = params.force === true;
        logger.debug('Sleep session RPC request received', { forced });
        if (forced) {
            if (forceInFlight) {
                return await forceInFlight;
            }
        } else {
            if (forceInFlight) {
                return await forceInFlight;
            }
            if (safeInFlight) {
                return await safeInFlight;
            }
        }
        let resultPromise: Promise<SleepSessionResponse>;
        try {
            resultPromise = Promise.resolve(sleepThisHappy(params));
        } catch (error) {
            resultPromise = Promise.reject(error);
        }
        const run = resultPromise
            .catch((error): SleepSessionResponse => ({
                success: false,
                reason: 'unknown',
                message: error instanceof Error ? error.message : 'Failed to put session to sleep.',
            }))
            .finally(() => {
                if (forced) {
                    if (forceInFlight === run) {
                        forceInFlight = null;
                    }
                } else if (safeInFlight === run) {
                    safeInFlight = null;
                }
            });
        if (forced) {
            forceInFlight = run;
        } else {
            safeInFlight = run;
        }
        return await run;
    });
}
