import type { SessionSleep, SessionSleepBlock } from '@slopus/happy-wire';
import { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import { logger } from '@/ui/logger';

export interface SleepSessionResponse {
    success: boolean;
    status?: 'sleeping' | 'already-sleeping';
    afterSeq?: number;
    pid?: number;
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
 * Concurrent or repeated requests share the in-flight attempt instead of racing
 * or interrupting active work.
 */
export function registerSleepSessionHandler(
    rpcHandlerManager: RpcHandlerManager,
    sleepThisHappy: () => Promise<SleepSessionResponse>,
) {
    let inFlight: Promise<SleepSessionResponse> | null = null;
    rpcHandlerManager.registerHandler<Record<string, never>, SleepSessionResponse>('sleepSession', async () => {
        logger.debug('Sleep session RPC request received');
        if (inFlight) {
            return await inFlight;
        }
        let resultPromise: Promise<SleepSessionResponse>;
        try {
            resultPromise = Promise.resolve(sleepThisHappy());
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
                if (inFlight === run) {
                    inFlight = null;
                }
            });
        inFlight = run;
        return await run;
    });
}
