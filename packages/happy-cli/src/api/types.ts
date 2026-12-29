import { z } from 'zod'
import { codeBuddyOptionsDetailsSchema } from 'happy-agent/automation'
import { DotWorkReferenceSchema, DotConfirmationActionSchema, DotDispatchOverrideSchema, type Update, type UpdateMachineBody } from '@slopus/happy-wire';
import { UsageSchema } from '@/claude/types'
import type { SandboxConfig } from '@/persistence'
import type { HumanIntervention, HumanInterventionReply } from '@slopus/happy-wire';

export {
  SessionMessageContentSchema,
  SessionMessageSchema,
  UpdateBodySchema,
  UpdateMachineBodySchema,
  UpdateSchema,
  UpdateSessionBodySchema,
} from '@slopus/happy-wire';
export type {
  SessionMessage,
  SessionMessageContent,
  Update,
  UpdateBody,
  UpdateMachineBody,
  UpdateSessionBody,
} from '@slopus/happy-wire';

/**
 * Permission mode type - includes both Claude and Codex modes
 * The wire schema (MessageMetaSchema.permissionMode) deliberately accepts any
 * string; each harness narrows to this union itself and ignores the rest.
 *
 * Shared: auto — the harness reviews each call itself
 * Claude modes: default, acceptEdits, bypassPermissions, plan
 * Codex modes: read-only, safe-yolo, yolo
 *
 * `auto` is the one mode both harnesses implement natively: Claude ships it
 * in the Agent SDK's own PermissionMode union, and Codex spells it as the
 * `on-request` approval policy inside the workspace sandbox.
 *
 * When calling Claude SDK, Codex modes are mapped at the SDK boundary:
 * - yolo → bypassPermissions
 * - safe-yolo → default
 * - read-only → default
 */
export type PermissionMode = 'auto' | 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'read-only' | 'safe-yolo' | 'yolo'

/**
 * Usage data type from Claude
 */
export type Usage = z.infer<typeof UsageSchema>

/**
 * Socket events from server to client
 */
export interface ServerToClientEvents {
  update: (data: Update) => void
  'rpc-request': (data: { method: string, params: string }, callback: (response: string) => void) => void
  'rpc-registered': (data: { method: string }) => void
  'rpc-unregistered': (data: { method: string }) => void
  'rpc-error': (data: { type: string, error: string }) => void
  ephemeral: (data: { type: 'activity', id: string, active: boolean, activeAt: number, thinking: boolean }) => void
  auth: (data: { success: boolean, user: string }) => void
  error: (data: { message: string }) => void
}


/**
 * Socket events from client to server
 */
export interface ClientToServerEvents {
  message: (data: { sid: string, message: any }) => void
  'session-alive': (data: {
    sid: string;
    time: number;
    thinking: boolean;
    mode?: 'local' | 'remote';
    turnStartedAt?: number;
    attentionVisibility?: 'normal' | 'persistent' | 'hidden';
  }) => void
  'session-end': (data: { sid: string; time: number; sleepMetadataVersion?: number }) => void,
  'session-wake': (data: { sid: string; afterSeq: number; metadataVersion: number }, cb: (answer: { active: boolean }) => void) => void,
  'update-metadata': (data: { sid: string, expectedVersion: number, metadata: string }, cb: (answer: {
    result: 'error'
  } | {
    result: 'version-mismatch'
    version: number,
    metadata: string
  } | {
    result: 'success',
    version: number,
    metadata: string
  }) => void) => void,
  'update-state': (data: { sid: string, expectedVersion: number, agentState: string | null }, cb: (answer: {
    result: 'error'
  } | {
    result: 'version-mismatch'
    version: number,
    agentState: string | null
  } | {
    result: 'success',
    version: number,
    agentState: string | null
  }) => void) => void,
  'ping': (callback: () => void) => void
  'rpc-register': (data: { method: string }) => void
  'rpc-unregister': (data: { method: string }) => void
  'rpc-call': (data: { method: string, params: string }, callback: (response: {
    ok: boolean
    result?: string
    error?: string
  }) => void) => void
  'usage-report': (data: {
    key: string
    sessionId: string
    tokens: {
      total: number
      [key: string]: number
    }
    cost: {
      total: number
      [key: string]: number
    }
  }) => void
}

/**
 * Session information
 */
export type Session = {
  id: string,
  seq: number,
  encryptionKey: Uint8Array;
  encryptionVariant: 'legacy' | 'dataKey';
  metadata: Metadata,
  metadataVersion: number,
  agentState: AgentState | null,
  agentStateVersion: number,
}

/**
 * Machine metadata - static information (rarely changes)
 */
const codeBuddyOptionSchema = z.object({ code: z.string(), value: z.string(), description: z.string().nullish() });

export const MachineMetadataSchema = z.object({
  workspaceOwnerVersion: z.literal(1).optional(),
  host: z.string(),
  platform: z.string(),
  happyCliVersion: z.string(),
  homeDir: z.string(),
  happyHomeDir: z.string(),
  happyLibDir: z.string(),
  cliAvailability: z.object({
    claude: z.boolean(),
    codex: z.boolean(),
    gemini: z.boolean(),
    openclaw: z.boolean(),
    // Optional so metadata written by a CLI predating agy detection still
    // matches this shape. detectCLIAvailability always reports it.
    agy: z.boolean().optional(),
    // Optional for the same backward-compat reason as agy.
    dsh: z.boolean().optional(),
    codebuddy: z.boolean().optional(),
    detectedAt: z.number(),
  }).optional(),
  resumeSupport: z.object({
    rpcAvailable: z.boolean(),
    requiresSameMachine: z.boolean(),
    requiresHappyAgentAuth: z.boolean(),
    happyAgentAuthenticated: z.boolean(),
    detectedAt: z.number(),
  }).optional(),
  // Model settings of the host's Claude Code; refreshed at each keepalive.
  claudeModels: z.object({
    options: z.array(z.object({
      code: z.string(),
      value: z.string(),
      description: z.string().nullable().optional(),
    })),
    currentCode: z.string().nullable().optional(),
    detectedAt: z.number(),
  }).optional(),
  // Installed Codex's catalog, refreshed periodically without starting a thread.
  codexModels: z.object({
    dispatchDefaultModel: z.string().optional(),
    options: z.array(z.object({
      code: z.string(),
      value: z.string(),
      description: z.string().nullable().optional(),
      serviceTiers: z.array(z.string()).optional(),
      thinkingLevels: z.array(z.string()),
      defaultThinkingLevel: z.string(),
    })),
    currentCode: z.string().nullable(),
    detectedAt: z.number(),
  }).optional(),
  // The installed Agy CLI's live directory, shared by app pickers and automation REST.
  agyModels: z.object({
    options: z.array(z.object({ code: z.string(), value: z.string(), description: z.string().nullable().optional() })),
    currentCode: z.string().nullable().optional(),
    detectedAt: z.number(),
  }).optional(),
  // dsh's opaque provider routes, probed once per daemon lifetime over ACP.
  dshModels: z.object({
    options: z.array(z.object({
      code: z.string(),
      value: z.string(),
      description: z.string().nullable().optional(),
    })),
    currentCode: z.string().nullable().optional(),
    detectedAt: z.number(),
  }).optional(),
  codebuddyOptions: z.object({
    models: z.array(codeBuddyOptionSchema),
    currentModelCode: z.string().nullable(),
    permissionModes: z.array(codeBuddyOptionSchema),
    details: codeBuddyOptionsDetailsSchema.optional(),
  }).optional(),
})

export type MachineMetadata = z.infer<typeof MachineMetadataSchema>

/**
 * Daemon state - dynamic runtime information (frequently updated)
 */
export const DaemonStateSchema = z.object({
  status: z.union([
    z.enum(['running', 'shutting-down']),
    z.string() // Forward compatibility
  ]),
  pid: z.number().optional(),
  httpPort: z.number().optional(),
  startedAt: z.number().optional(),
  shutdownRequestedAt: z.number().optional(),
  shutdownSource:
    z.union([
      z.enum(['mobile-app', 'cli', 'os-signal', 'unknown']),
      z.string() // Forward compatibility
    ]).optional(),
  idleSleepMinutes: z.number().int().min(0).max(1440).optional(),
})

export type DaemonState = z.infer<typeof DaemonStateSchema>

export type Machine = {
  id: string,
  encryptionKey: Uint8Array;
  encryptionVariant: 'legacy' | 'dataKey';
  metadata: MachineMetadata,
  metadataVersion: number,
  daemonState: DaemonState | null,
  daemonStateVersion: number,
}

/**
 * Message metadata schema
 */
export const MessageMetaSchema = z.object({
  sentFrom: z.string().optional(), // Source identifier
  humanInterventionId: z.string().min(1).optional(),
  dotTaskId: z.string().min(1).max(128).optional(),
  dotSendRequestId: z.string().min(1).max(128).optional(),
  dispatchOverride: DotDispatchOverrideSchema.optional(),
  workReference: DotWorkReferenceSchema.optional(), dotConfirmationAction: DotConfirmationActionSchema.optional(),
  displayText: z.string().optional(),
  forwarded: z.boolean().optional(),
  forwardedFrom: z.unknown().optional(),
  forwardedMessageId: z.string().optional(),
  source: z.string().optional(),
  deliveryMode: z.enum(['queue', 'steer']).optional(),
  // Any string is accepted so a newer app can name a mode this CLI does not
  // know yet without the whole message failing safeParse and being dropped.
  // Each harness validates the value itself and falls back with a warning.
  permissionMode: z.string().optional(), // Permission mode for this message
  model: z.string().nullable().optional(), // Model name for this message (null = reset)
  modelOneShot: z.boolean().optional(), // One-turn model override (restores prior model afterward)
  speed: z.enum(['standard', 'fast']).optional(),
  fallbackModel: z.string().nullable().optional(), // Fallback model for this message (null = reset)
  customSystemPrompt: z.string().nullable().optional(), // Custom system prompt for this message (null = reset)
  appendSystemPrompt: z.string().nullable().optional(), // Append to system prompt for this message (null = reset)
  allowedTools: z.array(z.string()).nullable().optional(), // Allowed tools for this message (null = reset)
  disallowedTools: z.array(z.string()).nullable().optional(), // Disallowed tools for this message (null = reset)
  effort: z.string().nullable().optional() // Effort level for this message (null = reset). happy-app sends this key; without it Zod strips the value before runClaude reads it.
})

export type MessageMeta = z.infer<typeof MessageMetaSchema>

/**
 * API response types
 */
export const CreateSessionResponseSchema = z.object({
  session: z.object({
    id: z.string(),
    tag: z.string(),
    seq: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    metadata: z.string(),
    metadataVersion: z.number(),
    agentState: z.string().nullable(),
    agentStateVersion: z.number()
  })
})

export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>

export const UserMessageSchema = z.object({
  role: z.literal('user'),
  content: z.object({
    type: z.literal('text'),
    text: z.string()
  }),
  localKey: z.string().optional(), // Mobile messages include this
  meta: MessageMetaSchema.optional(),
  /** Server log sequence, attached by the CLI receive path for resume checkpoints. */
  seq: z.number().int().nonnegative().optional()
})

export type UserMessage = z.infer<typeof UserMessageSchema>

/**
 * File event message — sent by the app as a session envelope before the text message.
 * Contains a ref pointing to the encrypted blob on the server.
 */
export const FileEventMessageSchema = z.object({
  role: z.literal('session'),
  content: z.object({
    type: z.literal('session'),
    data: z.object({
      id: z.string(),
      time: z.number(),
      role: z.literal('user'),
      ev: z.object({
        t: z.literal('file'),
        ref: z.string(),
        name: z.string(),
        size: z.number(),
        mimeType: z.string().optional(),
        image: z.object({
          width: z.number(),
          height: z.number(),
          // Optional — native iOS picker has no Canvas to compute thumbhash.
          // App-side schema relaxed this in the same commit; keeping CLI in
          // sync so the file event isn't silently rejected by Zod and the
          // attachment never reaches Claude.
          thumbhash: z.string().optional(),
        }).optional(),
      }),
    }),
  }),
})

export type FileEventMessage = z.infer<typeof FileEventMessageSchema>

export const AgentMessageSchema = z.object({
  role: z.literal('agent'),
  content: z.object({
    type: z.literal('output'),
    data: z.any()
  }),
  meta: MessageMetaSchema.optional()
})

export type AgentMessage = z.infer<typeof AgentMessageSchema>

export const MessageContentSchema = z.union([UserMessageSchema, AgentMessageSchema])

export type MessageContent = z.infer<typeof MessageContentSchema>

export type Metadata = {
  /** Encrypted, receipt-bearing Dot RPC with a strict active-turn target. */
  dotSteerVersion?: 1,
  codexCapabilities?: { steering: boolean; asyncUserInput: boolean; turnSpeed?: boolean },
  /** Saved choices read by the session composer. */
  hostedDotAgent?: 'agy',
  codexSpeed?: { turnId: string; requested: 'standard' | 'fast'; sent: 'priority' | 'default'; confirmed?: string },
  hostedDotSettings?: { speed?: 'standard' | 'fast'; agent?: 'codex' | 'claude'; model: string; effort: string },
  hostedDotThreadId?: string,
  modelMode?: string | null,
  effortLevel?: string | null,
  claudeCapabilities?: { steering: boolean },
  /**
   * ACP session config option value (normalized for UI metadata consumers).
   */
  // `code` = protocol value ID, `value` = human label
  models?: Array<{ code: string; value: string; description?: string | null; serviceTiers?: string[]; thinkingLevels?: string[]; defaultThinkingLevel?: string; resolvedCode?: string }>,
  currentModelCode?: string,
  operatingModes?: Array<{ code: string; value: string; description?: string | null }>,
  currentOperatingModeCode?: string,
  thoughtLevels?: Array<{ code: string; value: string; description?: string | null }>,
  currentThoughtLevelCode?: string,
  /** A model-specific selection verified before a CodeBuddy prompt can run. */
  codebuddyConfirmedEffort?: { model: string; effort: string },
  path: string,
  host: string,
  version?: string,
  name?: string,
  os?: string,
  summary?: {
    text: string,
    updatedAt: number
  },
  /** Server-verified timestamp of the newest visible chat message for cross-device list display/sorting. */
  lastMeaningfulMessageAt?: number,
  /** Trusted Happy Control task display and origin metadata. */
  happyTaskRestriction?: 'text' | 'inspect',
  automationTask?: true,
  happyTask?: {
    schemaVersion: 1,
    taskId: string,
    origin: { path: string },
    displayTitle: string
  },
  machineId?: string,
  gitBranch?: string,
  claudeSessionId?: string, // Claude Code session ID
  codexThreadId?: string, // Codex app-server thread ID
  agyConversationId?: string, // Antigravity stream-json conversation ID
  agyAcpSessionId?: string,
  agyAcpPermissionMode?: PermissionMode,
  agyEngine?: 'acp' | 'stream-json' | 'sdk',
  codebuddySessionId?: string, // CodeBuddy ACP session ID when the agent supports loading it
  tools?: string[],
  slashCommands?: string[],
  mcpServers?: Array<{ name: string; status: string }>,
  skills?: string[],
  homeDir: string,
  happyHomeDir: string,
  happyLibDir: string,
  happyToolsDir: string,
  startedFromDaemon?: boolean,
  hostPid?: number,
  startedBy?: 'daemon' | 'terminal',
  // Lifecycle state management
  lifecycleState?: 'running' | 'archiveRequested' | 'archived' | string,
  lifecycleStateSince?: number,
  sleep?: import('@slopus/happy-wire').SessionSleep,
  archivedBy?: string,
  archiveReason?: string,
  flavor?: string
  sandbox?: SandboxConfig | null
  dangerouslySkipPermissions?: boolean | null
  /** Lineage for sessions created via the fork / duplicate flow. */
  parentSessionId?: string
  forkedFromMessageId?: string
  /**
   * Marks a session as a hidden "side chat" forked from `parentSessionId`.
   * Side chats never appear in the top-level session list; they render only
   * inside the parent session's sidebar panel.
   */
  isSideChat?: boolean
};

export type UsageLimitWindowStatus = 'allowed' | 'allowed_warning' | 'rejected'

export type UsageLimitWindow = {
  /** Stable machine key, e.g. 'five_hour' / 'seven_day'. */
  id: string,
  label?: string,
  status?: UsageLimitWindowStatus,
  /** Percent of the window used, 0-100. */
  utilization?: number | null,
  /** Epoch milliseconds when the window resets. */
  resetsAt?: number | null,
}

export type UsageLimitsRefresh = {
  /** Outcome of the most recent on-demand query. */
  state: 'ok' | 'failed' | 'rate_limited' | 'unsupported',
  /** Epoch milliseconds of the most recent successful native query. */
  lastSuccessAt?: number | null,
  /** Epoch milliseconds when the most recent attempt started. */
  attemptedAt?: number | null,
  /** Epoch milliseconds when a rate-limited query may be retried. */
  retryAt?: number | null,
}

export type UsageLimits = {
  capturedAt: number,
  windows: UsageLimitWindow[],
  /**
   * Optional provenance for quota that can be queried on demand. Agents that
   * only report limits passively leave this unset.
   */
  refresh?: UsageLimitsRefresh,
}

export type AgentGoalStatus = {
  source: 'claude' | 'codex',
  observedAt: number,
  sourceSessionId?: string,
  sourceRevision?: string | number,
} & (
  | {
      status: 'unavailable',
      reason?: 'unsupported' | 'not_loaded' | 'stale' | 'malformed' | 'error' | 'unknown',
    }
  | {
      status: 'inactive',
      reason?: 'none' | 'cleared' | 'completed' | 'unknown',
    }
  | {
      status: 'active',
      sourceSessionId: string,
      text: string,
      capabilities?: {
        clear?: boolean,
        stop?: boolean,
        edit?: boolean,
      },
      progress?: {
        currentStep?: number,
        totalSteps?: number,
        steps?: Array<{
          text: string,
          status: 'pending' | 'in_progress' | 'completed',
        }>,
      },
    }
);

export type HostedModelRetryReason = 'rate_limit' | 'capacity' | 'connection' | 'http_fallback';

export type HostedRetryInfo = {
  reason: HostedModelRetryReason;
  attempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  retryAt?: number;
};

export type AgentState = {
  hostedInputStatus?: {
    queued: string[];
    started: string[];
    busy: boolean;
    retrying: boolean;
    rateLimited: boolean;
    retry?: HostedRetryInfo | null;
  } | null;
  humanIntervention?: HumanIntervention | null;
  completedHumanIntervention?: HumanInterventionReply | null;
  communications?: Record<string, AgentCommunication>
  completedCommunications?: Record<string, AgentCommunication & {
    completedAt: number;
    status: 'answered' | 'cancelled';
    answers?: Record<string, AgentQuestionAnswer>;
  }>
  controlledByUser?: boolean | null | undefined
  /**
   * Ephemeral plan rate-limit windows reported by the agent backend.
   * Apps must tolerate window ids they don't recognize.
   */
  usageLimits?: UsageLimits
  requests?: {
    [id: string]: {
      tool: string,
      arguments: any,
      createdAt: number,
      // Raw provider tool-use id when the request id is scoped (e.g. claude
      // subagent ids are `agentID:toolUseID`); the app joins the permission
      // card to its tool call through this.
      toolUseId?: string
    }
  }
  completedRequests?: {
    [id: string]: {
      tool: string,
      arguments: any,
      createdAt: number,
      completedAt: number,
      status: 'canceled' | 'denied' | 'approved',
      reason?: string,
      mode?: PermissionMode,
      decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
      // Historical field name from the RPC payload; the app reads
      // `allowedTools`. Both are written until every app build folds the
      // old key.
      allowTools?: string[],
      allowedTools?: string[],
      toolUseId?: string
    }
  }
  agentGoalStatus?: AgentGoalStatus
}

export type AgentQuestionAnswer = { options: string[]; custom?: string | null; source?: string; evidence?: string };
export type AgentCommunication = {
  kind: 'form';
  dotAnswerVersion?: 1;
  answeredBy?: 'dot' | 'user';
  answerRequestID?: string;
  answerState?: 'confirming' | 'expired' | 'failed';
  expiresAt?: number;
  createdAt: number;
  toolUseId: string;
  isBlocking: boolean;
  turnId?: string;
  form: { questions: Array<{
    id: string;
    header: string;
    question: string;
    options: Array<{ label: string; description?: string }>;
    allowCustom: boolean;
    isSecret?: boolean;
  }> };
};
