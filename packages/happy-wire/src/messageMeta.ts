import * as z from 'zod';

const dispatchOverrideIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const dispatchOverrideOptionSchema = z.string().regex(/^[A-Za-z0-9_.:\[\]-]{1,128}$/);
const dispatchOverrideModelSchema = z.string().regex(/^[A-Za-z0-9_.:\[\]() -]{1,256}$/);

/** Authenticated single-turn dispatch override chosen near the Dot composer. */
export const DotDispatchOverrideSchema = z.object({
  machineID: dispatchOverrideIdSchema.optional(),
  directory: z.string().min(2).max(4096).optional(),
  agent: dispatchOverrideOptionSchema.optional(),
  model: dispatchOverrideModelSchema.optional(),
  effort: dispatchOverrideOptionSchema.optional(),
  speed: z.enum(['standard', 'fast']).optional(),
  workspace: z.enum(['keep', 'reclaim', 'deliver']).optional(),
}).strict();
export type DotDispatchOverride = z.infer<typeof DotDispatchOverrideSchema>;

export const MessageMetaSchema = z.object({
  sentFrom: z.string().optional(),
  /** The local-action reminder explicitly answered by this user message. */
  humanInterventionId: z.string().min(1).optional(),
  /** Source Dot work-item identity when continuing an interrupted task from its execution session. */
  dotTaskId: z.string().min(1).max(128).optional(),
  dotSendRequestId: z.string().min(1).max(128).optional(),
  /** Single-turn Dot dispatch override (applies to this message only, never mutates defaults). */
  dispatchOverride: DotDispatchOverrideSchema.optional(),
  /** The sending client expects an agent acceptance or rejection receipt. */
  expectsAcceptance: z.boolean().optional(),
  /** The sending client observed an existing turn blocking this message. */
  queuedWhileBusy: z.boolean().optional(),
  // Native clients may publish their own mode codes (for example Rig's
  // auto/workspace_write/read_only/full_access), so this stays open-ended.
  permissionMode: z.string().optional(),
  model: z.string().nullable().optional(),
  /** When true, `model` overrides only this turn and restores the session's active model afterward. */
  modelOneShot: z.boolean().optional(),
  speed: z.enum(['standard', 'fast']).optional(),
  modelProviderId: z.string().optional(),
  fallbackModel: z.string().nullable().optional(),
  customSystemPrompt: z.string().nullable().optional(),
  appendSystemPrompt: z.string().nullable().optional(),
  allowedTools: z.array(z.string()).nullable().optional(),
  disallowedTools: z.array(z.string()).nullable().optional(),
  effort: z.string().nullable().optional(),
  displayText: z.string().optional(),
});
export type MessageMeta = z.infer<typeof MessageMetaSchema>;
