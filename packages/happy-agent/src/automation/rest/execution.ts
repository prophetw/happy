import { z } from 'zod';
export const objectID = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const checkoutDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const testEvidenceSchema = z.object({ command: z.string().min(1).max(300), exitCode: z.number().int() }).strict();
const candidate = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('commit'), commit: objectID, baseCommit: objectID.optional() }).strict(),
    z.object({ kind: z.literal('checkout'), requestID: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), digest: checkoutDigest }).strict(),
    z.object({ kind: z.literal('test'), commit: objectID, command: z.string().trim().min(1).max(300).regex(/^[^\x00-\x1f\x7f]+$/) }).strict(),
]);
const storedModes = z.enum(['legacy', 'worktree', 'integration', 'read-only', 'text', 'inspect']);
export const retiredTextError = 'TEXT_MODE_RETIRED_USE_AUTHORIZED_ORDINARY_DISPATCH';
export const storedExecutionSchema = z.object({ mode: storedModes.default('legacy'),
    resources: z.array(z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/)).max(32).default([]),
    handoff: z.literal(true).optional(), candidate: candidate.optional(),
    closeout: z.enum(['keep','reclaim','deliver']).optional(),
    retireAfterIntegration: z.literal(true).optional(),
    source: z.enum(['baseline', 'checkout']).optional(),
}).strict().refine(value => (!value.candidate || value.mode === 'read-only') && (!value.handoff || ['legacy', 'integration', 'worktree'].includes(value.mode))
    && (!value.closeout || value.mode === 'worktree' && !value.retireAfterIntegration)
    && (!value.retireAfterIntegration || value.mode === 'worktree')
    && (value.mode === 'inspect') === (value.source !== undefined)
    && (!restrictedExecution(value.mode) || value.resources.length === 0), 'invalid_execution_candidate');
export const executionSchema = storedExecutionSchema.safeExtend({
    mode: storedModes.exclude(['text'], { error: issue => issue.input === 'text' ? retiredTextError : undefined }).default('legacy'),
});
export type Execution = z.infer<typeof storedExecutionSchema>;
export type TestEvidence = z.infer<typeof testEvidenceSchema>;

export function restrictedExecution(mode: string | undefined): mode is 'text' | 'inspect' {
    return mode === 'text' || mode === 'inspect';
}

/** Candidate tests execute commands in a detached checkout and are not pure investigations. */
export function usesProjectWriteSlot(execution: Execution | undefined) {
    if (!execution) return true; // No verified workspace binding: stay conservative.
    return !restrictedExecution(execution.mode) && (execution.mode !== 'read-only' || execution.candidate?.kind === 'test');
}
