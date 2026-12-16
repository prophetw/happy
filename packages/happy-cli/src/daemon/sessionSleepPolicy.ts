import type { ProcessProbe } from '@/codex/taskSleepProcesses';
import { sessionSleepSchema, type SessionSleep } from '@slopus/happy-wire';
import { isWin32HostOrTest } from 'happy-agent/automation';
import type { Metadata } from '@/api/types';
import { sessionAttentionVisibility } from '@/api/sessionAttention';
import { readAutomationCreateBinding } from './automationCreate';

export const defaultIdleSleepMs = 30 * 60_000;
export const sleepGenerationPattern = /^[a-f0-9]{32}$/;
export const transientSleepRetryBackoffMs = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000] as const;
export const failureSleepRetryBackoffMs = [15_000, 30_000, 60_000, 120_000, 300_000] as const;

export function nextSleepRetryDelayMs(attempt: number, idleMs: number, transient: boolean): number {
    const schedule = transient ? transientSleepRetryBackoffMs : failureSleepRetryBackoffMs;
    const raw = schedule[Math.min(Math.max(0, attempt), schedule.length - 1)];
    return Math.min(raw, Math.max(idleMs, 5_000));
}

export function idleSleepDelay(raw: string | undefined, allowDisabled = false): number {
    if (raw === undefined || !/^[0-9]+$/.test(raw)) return defaultIdleSleepMs;
    const delay = Number(raw);
    return delay <= 0x7fff_ffff && (delay > 0 || allowDisabled) ? delay : defaultIdleSleepMs;
}

export function isOrdinarySleepSession(metadata: Metadata) {
    return !metadata.happyTask && !metadata.happyTaskRestriction && !metadata.isSideChat
        && !metadata.parentSessionId && !metadata.forkedFromMessageId
        && !('bot' in metadata && metadata.bot) && sessionAttentionVisibility(metadata) === 'normal';
}

export function sessionSleepPolicy(
    metadata: Metadata,
    { managed = false, nativeSupported, idleMs = idleSleepDelay(process.env.HAPPY_TASK_IDLE_SLEEP_MS) }:
    { managed?: boolean; nativeSupported: boolean; idleMs?: number },
): SessionSleep {
    const ineligible = (reason: SessionSleep['reason']): SessionSleep => ({ applicable: false, reason });
    if (metadata.startedBy !== 'daemon' || process.stdin.isTTY || process.stdout.isTTY) return ineligible('terminal');
    if (metadata.parentSessionId || metadata.forkedFromMessageId || metadata.isSideChat
        || process.env.HAPPY_FORK_CLAUDE_SESSION_ID || process.env.HAPPY_FORK_CODEX_THREAD_ID) return ineligible('derived-session');
    if (!nativeSupported) return ineligible('unsupported-executor');
    if (!managed && (!isOrdinarySleepSession(metadata) || process.env.HAPPY_TASK_ID || process.env.HAPPY_TASK_ROOT
        || process.env.HAPPY_TASK_TITLE || readAutomationCreateBinding())) return ineligible('managed-policy');
    if (process.env.HAPPY_SESSION_SLEEP_CUSTOM_LAUNCH === '1') return ineligible('custom-launch');
    if (process.platform !== 'linux' && !isWin32HostOrTest()) return ineligible('unsupported-host');
    if (idleMs === 0) return ineligible('disabled');
    return { applicable: true, reason: managed ? 'managed-task' : 'background-session', idleMs, block: 'awaiting-completed-turn' };
}

export function ordinarySleepGeneration(): string | undefined {
    const generation = process.env.HAPPY_SESSION_SLEEP_GENERATION;
    return generation && sleepGenerationPattern.test(generation) ? generation : undefined;
}

export function previousSleepSummary(): SessionSleep | undefined {
    const previous = process.env.HAPPY_SESSION_SLEEP_PREVIOUS;
    delete process.env.HAPPY_SESSION_SLEEP_PREVIOUS;
    if (!previous) return;
    try {
        return sessionSleepSchema.parse(JSON.parse(previous));
    } catch {
        return undefined;
    }
}

export type SleepObservation = Pick<SessionSleep, 'idleSince' | 'dueAt' | 'probedAt' | 'block' | 'processBlock' | 'blockedSince' | 'retryAt'>;
export const clearedBlock = { block: undefined, blockedSince: undefined, processBlock: undefined, retryAt: undefined };

export function sleepObservationAfter(previous: SleepObservation, change: SleepObservation): SleepObservation {
    const next = { ...previous, ...change };
    if (!next.block) return { ...next, ...clearedBlock };
    if (next.block !== 'background-process' && next.block !== 'process-check-unavailable') next.processBlock = undefined;
    else if (next.block !== previous.block) next.processBlock = change.processBlock;
    if (next.block !== previous.block || next.processBlock?.reason !== previous.processBlock?.reason
        || next.processBlock?.process?.pid !== previous.processBlock?.process?.pid || !previous.blockedSince) {
        next.blockedSince = Date.now();
        next.retryAt = change.retryAt;
    }
    return next;
}

export function processSleepBlock(probe: Extract<ProcessProbe, { idle: false }>) {
    const { reason } = probe;
    // A PID from an ownership/read failure may belong to somebody else.
    switch (reason) {
        case 'runner-group': case 'detached-task-process': case 'helper-active':
            return { block: 'background-process', processBlock: { reason, process: probe.process }, transient: false } as const;
        case 'transport-owner': case 'app-server-owner': case 'app-server-changed': case 'identity-changed':
        case 'transport-missing': case 'process-read': case 'process-limit': case 'unsupported':
            return { block: 'process-check-unavailable', processBlock: { reason }, transient: true } as const;
        default:
            return { block: 'process-check-unavailable', processBlock: { reason: 'unverified' }, transient: true } as const;
    }
}
