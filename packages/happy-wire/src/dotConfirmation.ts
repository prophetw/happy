import { z } from 'zod';

/**
 * Structured confirmation protocol (v1) for Hosted Dot mutations (MCP tool operations
 * and previewed memory changes). Replaces Chinese text/Markdown parsing while preserving
 * host-bound session, operation, version, expiry, and single-use anti-replay constraints.
 */
export const DotConfirmationKindSchema = z.enum(['mcp-tool', 'memory']);
export type DotConfirmationKind = z.infer<typeof DotConfirmationKindSchema>;

export const DotConfirmationCardSchema = z.object({
    version: z.literal(1),
    kind: DotConfirmationKindSchema,
    id: z.string().uuid(),
    dotId: z.string().uuid(),
    sessionId: z.string().min(1).max(200),
    action: z.enum(['tool-confirm', 'memory-confirm']),
    token: z.string().regex(/^[a-f0-9]{32,64}$/),
    expiresAt: z.string().datetime(),
    summary: z.object({
        title: z.string().min(1).max(300),
        detail: z.string().max(4000).optional(),
        scope: z.enum(['dot', 'user']).optional(),
        tool: z.string().max(200).optional(),
        argsPreview: z.string().max(4000).optional(),
    }),
});
export type DotConfirmationCard = z.infer<typeof DotConfirmationCardSchema>;

export const DotConfirmationActionSchema = z.object({
    version: z.literal(1),
    kind: DotConfirmationKindSchema,
    id: z.string().uuid(),
    action: z.literal('confirm'),
    token: z.string().regex(/^[a-f0-9]{32,64}$/),
    confirmationSeq: z.number().int().positive().optional(),
});
export type DotConfirmationAction = z.infer<typeof DotConfirmationActionSchema>;
