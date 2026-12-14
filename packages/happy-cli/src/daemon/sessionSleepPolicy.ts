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
