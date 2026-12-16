import { z } from 'zod';

export const sessionSleepReasonSchema = z.enum([
    'background-session', 'managed-task', 'terminal', 'derived-session', 'managed-policy',
    'unsupported-host', 'unsupported-executor', 'custom-launch', 'disabled',
]);

export const sessionSleepBlockSchema = z.enum([
    'awaiting-completed-turn', 'pending-input', 'pending-approval', 'native-work',
    'unconfirmed-output', 'relay-checkpoint', 'native-session-unavailable',
    'background-process', 'process-check-unavailable', 'handoff-declined',
]);

// Keep the coarse block stable for older readers. Never serialize argv, paths or raw process titles.
const processBlockSchema = z.object({
    reason: z.enum(['runner-group', 'detached-task-process', 'transport-owner', 'app-server-owner',
        'app-server-changed', 'transport-missing', 'process-read', 'process-limit', 'unsupported',
        'helper-active', 'identity-changed', 'unverified']),
    process: z.object({
        pid: z.number().int().positive().safe(),
        name: z.enum(['node', 'python', 'shell', 'codex', 'code-mode-host', 'other']),
    }).optional(),
});

/** Only sanitized, scoped telemetry is encrypted with the session. Wake credentials stay on the host. */
export const sessionSleepSchema = z.object({
    applicable: z.boolean(),
    reason: sessionSleepReasonSchema,
    idleMs: z.number().int().positive().optional(),
    idleSince: z.number().int().positive().optional(),
    dueAt: z.number().int().positive().optional(),
    probedAt: z.number().int().positive().optional(),
    block: sessionSleepBlockSchema.optional(),
    blockedSince: z.number().int().positive().optional().catch(undefined),
    retryAt: z.number().int().positive().optional().catch(undefined),
    processBlock: processBlockSchema.optional().catch(undefined),
    sleepingAt: z.number().int().positive().optional(),
    wokeAt: z.number().int().positive().optional(),
});

export type SessionSleep = z.infer<typeof sessionSleepSchema>;
export type SessionSleepBlock = z.infer<typeof sessionSleepBlockSchema>;

export const sessionSleepStatusSchema = z.union([
    sessionSleepSchema.extend({ phase: z.enum(['unknown', 'unavailable', 'inactive', 'monitoring', 'handoff', 'sleeping', 'awake']) }),
    z.object({ phase: z.literal('unknown') }),
]);

export function projectSessionSleep(metadata: { sleep?: unknown; lifecycleState?: unknown },
    observations: { active?: boolean; waitingForPermission?: boolean } = {}) {
    const parsed = sessionSleepSchema.safeParse(metadata.sleep);
    if (!parsed.success) return { phase: 'unknown' } as const;
    const sleep = parsed.data;
    const phase = metadata.lifecycleState === 'archived' || metadata.lifecycleState === 'archiveRequested' ? 'inactive'
        : !sleep.applicable ? 'unavailable'
        : metadata.lifecycleState === 'sleeping' ? sleep.sleepingAt ? 'sleeping' : 'handoff'
        : metadata.lifecycleState === 'running' ? observations.active === false ? 'inactive'
            : sleep.wokeAt ? 'awake' : 'monitoring' : 'unknown';
    if (phase !== 'awake' && phase !== 'monitoring') {
        return { ...sleep, phase, block: undefined, blockedSince: undefined, processBlock: undefined, retryAt: undefined } as const;
    }
    if (observations.waitingForPermission) {
        return { ...sleep, phase, block: 'pending-approval', blockedSince: undefined, processBlock: undefined, retryAt: undefined, idleSince: undefined, dueAt: undefined } as const;
    }
    return { ...sleep, phase } as const;
}
