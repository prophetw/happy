/**
 * AcpBackend - Agent Client Protocol backend using official SDK
 *
 * This module provides a universal backend implementation using the official
 * @agentclientprotocol/sdk. Agent-specific behavior (timeouts, filtering,
 * error handling) is delegated to TransportHandler implementations.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  ClientSideConnection,
  ndJsonStream,
  type Client,
  type Agent,
  type SessionNotification,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type InitializeRequest,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type ContentBlock,
} from '@agentclientprotocol/sdk';
import { randomUUID } from 'node:crypto';
import type {
  AgentBackend,
  AgentMessage,
  AgentMessageHandler,
  SessionId,
  StartSessionResult,
  McpServerConfig,
} from '../core';
import { logger } from '@/ui/logger';
import { delay } from '@/utils/time';
import packageJson from '../../../package.json';

/**
 * Retry configuration for ACP operations
 */
const RETRY_CONFIG = {
  /** Maximum number of retry attempts for init/newSession */
  maxAttempts: 3,
  /** Base delay between retries in ms */
  baseDelayMs: 1000,
  /** Maximum delay between retries in ms */
  maxDelayMs: 5000,
} as const;
const ACP_MUTED_COLOR = '\u001b[90m';
const ACP_COLOR_RESET = '\u001b[0m';

/**
 * Detail marker attached to the `stopped` status emitted when the user aborts
 * the in-flight turn. The ACP runner treats this specific status as turn-scoped
 * (end the turn, keep the session alive); any other `stopped` status, e.g. the
 * agent process exiting, still tears the runner down.
 */
export const USER_CANCELLED_DETAIL = 'Cancelled by user';

function formatAcpTime(date: Date = new Date()): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function logAcpBackendMuted(message: string): void {
  const line = `[${formatAcpTime()}] ${message}`;
  const forceColor = process.env.FORCE_COLOR;
  if (forceColor === '0') {
    console.log(line);
    return;
  }
  const useColor = forceColor !== undefined || process.stdout.isTTY === true || process.stderr.isTTY === true;
  if (useColor) {
    console.log(`${ACP_MUTED_COLOR}${line}${ACP_COLOR_RESET}`);
    return;
  }
  console.log(line);
}

function summarizeSessionMetadataPayload(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    return 'invalid payload';
  }
  const asRecord = payload as Record<string, unknown>;
  const configOptions = Array.isArray(asRecord.configOptions) ? asRecord.configOptions.length : 0;
  const modes = asRecord.modes && typeof asRecord.modes === 'object'
    ? (Array.isArray((asRecord.modes as { availableModes?: unknown }).availableModes)
        ? ((asRecord.modes as { availableModes: unknown[] }).availableModes.length)
        : 0)
    : 0;
  const models = asRecord.models && typeof asRecord.models === 'object'
    ? (Array.isArray((asRecord.models as { availableModels?: unknown }).availableModels)
        ? ((asRecord.models as { availableModels: unknown[] }).availableModels.length)
        : 0)
    : 0;
  return `configOptions=${configOptions} modes=${modes} models=${models}`;
}
import {
  type TransportHandler,
  type StderrContext,
  type ToolNameContext,
  DefaultTransport,
} from '../transport';
import {
  type SessionUpdate,
  type HandlerContext,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_TOOL_CALL_TIMEOUT_MS,
  handleAgentMessageChunk,
  handleAgentThoughtChunk,
  handleToolCallUpdate,
  handleToolCall,
  handleLegacyMessageChunk,
  handlePlanUpdate,
  handleThinkingUpdate,
  shouldSuppressIdleStatus,
} from './sessionUpdateHandlers';
import { CodeBuddyToolCalls, codeBuddyReportedToolName } from '@/codebuddy/toolCalls';
import { redact, redactValue } from 'happy-agent/automation';

/**
 * Extended RequestPermissionRequest with additional fields that may be present
 */
type ExtendedRequestPermissionRequest = RequestPermissionRequest & {
  toolCall?: {
    id?: string;
    toolCallId?: string;
    title?: string;
    rawInput?: Record<string, unknown>;
    kind?: string;
    toolName?: string;
    input?: Record<string, unknown>;
    arguments?: Record<string, unknown>;
    content?: Record<string, unknown>;
  };
  kind?: string;
  input?: Record<string, unknown>;
  arguments?: Record<string, unknown>;
  content?: Record<string, unknown>;
  options?: Array<{
    optionId?: string;
    name?: string;
    kind?: string;
  }>;
};

/**
 * Extended SessionNotification with additional fields
 */
type ExtendedSessionNotification = SessionNotification & {
  update?: {
    sessionUpdate?: string;
    toolCallId?: string;
    status?: string;
    kind?: string | unknown;
    content?: {
      text?: string;
      error?: string | { message?: string };
      [key: string]: unknown;
    } | string | unknown;
    locations?: unknown[];
    messageChunk?: {
      textDelta?: string;
    };
    plan?: unknown;
    thinking?: unknown;
    [key: string]: unknown;
  };
}

/**
 * Permission handler interface for ACP backends
 */
export interface AcpPermissionHandler {
  /**
   * Handle a tool permission request
   * @param toolCallId - The unique ID of the tool call
   * @param toolName - The name of the tool being called
   * @param input - The input parameters for the tool
   * @returns Promise resolving to permission result with decision
   */
  handleToolCall(
    toolCallId: string,
    toolName: string,
    input: unknown
  ): Promise<{ decision: 'approved' | 'approved_for_session' | 'denied' | 'abort' }>;
}

/**
 * Configuration for AcpBackend
 */
export interface AcpBackendOptions {
  /** Agent name for identification */
  agentName: string;

  /** Working directory for the agent */
  cwd: string;

  /** Command to spawn the ACP agent */
  command: string;

  /** Arguments for the agent command */
  args?: string[];

  /** Environment variables to pass to the agent */
  env?: Record<string, string>;

  /** Exact child environment for callers that own the credential boundary. */
  spawnEnv?: NodeJS.ProcessEnv;

  /** MCP servers to make available to the agent */
  mcpServers?: Record<string, McpServerConfig>;

  /** Optional permission handler for tool approval */
  permissionHandler?: AcpPermissionHandler;

  /** Require a live session, an explicit decision and typed ACP permission options. */
  strictPermissions?: boolean;

  /** Transport handler for agent-specific behavior (timeouts, filtering, etc.) */
  transportHandler?: TransportHandler;

  /** Validate provider capabilities before session/new or session/load. */
  validateAgent?: (protocolVersion: number, supportsResume: boolean) => void;
  /** Handle native updates for the active prompt before generic text mapping. */
  onLiveSessionUpdate?: (update: SessionNotification['update']) => boolean | void;

  resumeSessionId?: string;
  startupAttempts?: number;

  /** Optional callback to check if prompt has change_title instruction */
  hasChangeTitleInstruction?: (prompt: string) => boolean;

  /** Log raw session updates to console */
  verbose?: boolean;
}

/**
 * Convert Node.js streams to Web Streams for ACP SDK
 * 
 * NOTE: This function registers event handlers on stdout. If you also register
 * handlers directly on stdout (e.g., for logging), both will fire.
 */
function nodeToWebStreams(
  stdin: Writable, 
  stdout: Readable
): { writable: WritableStream<Uint8Array>; readable: ReadableStream<Uint8Array> } {
  // The child can close stdin while the daemon stops its process group.
  // Surface the rejected write without terminating the Happy process.
  stdin.on('error', (err) => logger.debug('[AcpBackend] Stdin error:', err));

  // Convert Node writable to Web WritableStream
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise((resolve, reject) => {
        stdin.write(chunk, (err) => {
          if (err) {
            logger.debug(`[AcpBackend] Error writing to stdin:`, err);
            reject(err);
          } else {
            resolve();
          }
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        stdin.end(resolve);
      });
    },
    abort(reason) {
      stdin.destroy(reason instanceof Error ? reason : new Error(String(reason)));
    }
  });

  // Convert Node readable to Web ReadableStream
  // Filter out non-JSON debug output from gemini CLI (experiments, flags, etc.)
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      stdout.on('data', (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk));
      });
      stdout.on('end', () => {
        controller.close();
      });
      stdout.on('error', (err) => {
        logger.debug(`[AcpBackend] Stdout error:`, err);
        controller.error(err);
      });
    },
    cancel() {
      stdout.destroy();
    }
  });

  return { writable, readable };
}

/**
 * Helper to run an async operation with retry logic
 */
async function withRetry<T>(
  operation: () => Promise<T>,
  options: {
    operationName: string;
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
    shouldRetry?: (error: Error) => boolean;
    onRetry?: (attempt: number, error: Error) => void;
  }
): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      const shouldRetry = options.shouldRetry ? options.shouldRetry(lastError) : true;
      if (attempt < options.maxAttempts && shouldRetry) {
        // Calculate delay with exponential backoff
        const delayMs = Math.min(
          options.baseDelayMs * Math.pow(2, attempt - 1),
          options.maxDelayMs
        );

        logger.debug(`[AcpBackend] ${options.operationName} failed (attempt ${attempt}/${options.maxAttempts}): ${lastError.message}. Retrying in ${delayMs}ms...`);
        options.onRetry?.(attempt, lastError);

        await delay(delayMs);
      } else {
        break;
      }
    }
  }

  throw lastError;
}

/**
 * ACP backend using the official @agentclientprotocol/sdk
 */
export class AcpBackend implements AgentBackend {
  private listeners: AgentMessageHandler[] = [];
  private process: ChildProcess | null = null;
  private connection: ClientSideConnection | null = null;
  private acpSessionId: string | null = null;
  private disposed = false;
  private readonly processClosed = new AbortController();
  /** Track active tool calls to prevent duplicate events */
  private activeToolCalls = new Set<string>();
  private toolCallTimeouts = new Map<string, NodeJS.Timeout>();
  /** Track tool call start times for performance monitoring */
  private toolCallStartTimes = new Map<string, number>();
  /** Pending permission requests that need response */
  private pendingPermissions = new Map<string, (response: RequestPermissionResponse) => void>();

  /** Map from permission request ID to real tool call ID for tracking */
  private permissionToToolCallMap = new Map<string, string>();

  /** Map from real tool call ID to tool name for auto-approval */
  private toolCallIdToNameMap = new Map<string, string>();

  /** Track if we just sent a prompt with change_title instruction */
  private recentPromptHadChangeTitle = false;

  /** Track tool calls count since last prompt (to identify first tool call) */
  private toolCallCountSincePrompt = 0;
  /** Timeout for emitting 'idle' status after last message chunk */
  private idleTimeout: NodeJS.Timeout | null = null;

  /** Transport handler for agent-specific behavior */
  private readonly transport: TransportHandler;
  private readonly codeBuddyTools: CodeBuddyToolCalls | undefined;

  constructor(private options: AcpBackendOptions) {
    this.transport = options.transportHandler ?? new DefaultTransport(options.agentName);
    this.codeBuddyTools = options.agentName === 'codebuddy' ? new CodeBuddyToolCalls() : undefined;
  }

  onMessage(handler: AgentMessageHandler): void {
    this.listeners.push(handler);
  } 

  offMessage(handler: AgentMessageHandler): void {
    const index = this.listeners.indexOf(handler);
    if (index !== -1) {
      this.listeners.splice(index, 1);
    }
  }

  private emit(msg: AgentMessage): void {
    if (this.disposed) return;
    for (const listener of this.listeners) {
      try {
        listener(msg);
      } catch (error) {
        logger.warn('[AcpBackend] Error in message handler:', error);
      }
    }
  }

  async startSession(initialPrompt?: string): Promise<StartSessionResult & { providerSessionId: string; supportsResume: boolean; agentVersion?: string }> {
    if (this.disposed) {
      throw new Error('Backend has been disposed');
    }

    const sessionId = randomUUID();
    this.emit({ type: 'status', status: 'starting' });
    let startupStatusErrorEmitted = false;

    try {
      logger.debug(`[AcpBackend] Starting session: ${sessionId}`);
      // Spawn the ACP agent process
      const args = this.options.args || [];
      
      // On Windows, spawn via cmd.exe to handle .cmd files and PATH resolution
      // This ensures proper stdio piping without shell buffering
      if (process.platform === 'win32') {
        const fullCommand = [this.options.command, ...args].join(' ');
        this.process = spawn('cmd.exe', ['/c', fullCommand], {
          cwd: this.options.cwd,
          env: this.options.spawnEnv ?? { ...process.env, ...this.options.env },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else {
        this.process = spawn(this.options.command, args, {
          cwd: this.options.cwd,
          env: this.options.spawnEnv ?? { ...process.env, ...this.options.env },
          // Use 'pipe' for all stdio to capture output without printing to console
          // stdout and stderr will be handled by our event listeners
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      }
      
      // Ensure stderr doesn't leak to console - redirect to logger only
      // This prevents gemini CLI debug output from appearing in user's console
      if (this.process.stderr) {
        // stderr is already handled by the event listener below
        // but we ensure it doesn't go to parent's stderr
      }

      if (!this.process.stdin || !this.process.stdout || !this.process.stderr) {
        throw new Error('Failed to create stdio pipes');
      }

      let startupFailure: Error | null = null;
      let startupFailureSettled = false;
      let rejectStartupFailure: ((error: Error) => void) | null = null;
      const startupFailurePromise = new Promise<never>((_, reject) => {
        rejectStartupFailure = (error: Error) => {
          if (startupFailureSettled) {
            return;
          }
          startupFailureSettled = true;
          startupFailure = error;
          reject(error);
        };
      });
      const signalStartupFailure = (error: Error) => {
        rejectStartupFailure?.(error);
      };

      // Handle stderr output via transport handler
      this.process.stderr.on('data', (data: Buffer) => {
        const text = data.toString();
        if (!text.trim()) return;

        // Build context for transport handler
        const hasActiveInvestigation = this.transport.isInvestigationTool
          ? Array.from(this.activeToolCalls).some(id => this.transport.isInvestigationTool!(id))
          : false;

        const context: StderrContext = {
          activeToolCalls: this.activeToolCalls,
          hasActiveInvestigation,
        };

        // Log to file (not console)
        if (hasActiveInvestigation) {
          logger.debug(`[AcpBackend] 🔍 Agent stderr (during investigation): ${text.trim()}`);
        } else {
          logger.debug(`[AcpBackend] Agent stderr: ${text.trim()}`);
        }

        // Let transport handler process stderr and optionally emit messages
        if (this.transport.handleStderr) {
          const result = this.transport.handleStderr(text, context);
          if (result.message) {
            this.emit(result.message);
          }
        }
      });

      this.process.on('error', (err) => {
        signalStartupFailure(err);
        this.processClosed.abort(err);
        // Log to file only, not console
        logger.debug(`[AcpBackend] Process error:`, err);
        startupStatusErrorEmitted = true;
        this.emit({ type: 'status', status: 'error', detail: err.message });
      });

      this.process.on(this.confirmsPrompt ? 'close' : 'exit', (code, signal) => {
        const detail = signal ? `Signal: ${signal}` : `Exit code: ${code}`;
        this.processClosed.abort(new Error(detail));
        if (!this.disposed && (this.confirmsPrompt || (code !== 0 && code !== null))) {
          signalStartupFailure(new Error(detail));
          logger.debug(`[AcpBackend] Process exited with code ${code}, signal ${signal}`);
          this.emit({ type: 'status', status: 'stopped', detail });
        }
      });

      // Create Web Streams from Node streams
      const streams = nodeToWebStreams(
        this.process.stdin,
        this.process.stdout
      );
      const writable = streams.writable;
      const readable = streams.readable;

      // Filter stdout via transport handler before ACP parsing
      // Some agents output debug info that breaks JSON-RPC parsing
      const transport = this.transport;
      const filteredReadable = new ReadableStream<Uint8Array>({
        async start(controller) {
          const reader = readable.getReader();
          const decoder = new TextDecoder();
          const encoder = new TextEncoder();
          let buffer = '';
          let filteredCount = 0;

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                // Flush any remaining buffer
                if (buffer.trim()) {
                  const filtered = transport.filterStdoutLine?.(buffer);
                  if (filtered === undefined) {
                    controller.enqueue(encoder.encode(buffer));
                  } else if (filtered !== null) {
                    controller.enqueue(encoder.encode(filtered));
                  } else {
                    filteredCount++;
                  }
                }
                if (filteredCount > 0) {
                  logger.debug(`[AcpBackend] Filtered out ${filteredCount} non-JSON lines from ${transport.agentName} stdout`);
                }
                controller.close();
                break;
              }

              // Decode and accumulate data
              buffer += decoder.decode(value, { stream: true });

              // Process line by line (ndJSON is line-delimited)
              const lines = buffer.split('\n');
              buffer = lines.pop() || ''; // Keep last incomplete line in buffer

              for (const line of lines) {
                if (!line.trim()) continue;

                // Use transport handler to filter lines
                // Note: filterStdoutLine returns null to filter out, string to keep
                // If method not implemented (undefined), pass through original line
                const filtered = transport.filterStdoutLine?.(line);
                if (filtered === undefined) {
                  // Method not implemented, pass through
                  controller.enqueue(encoder.encode(line + '\n'));
                } else if (filtered !== null) {
                  // Method returned transformed line
                  controller.enqueue(encoder.encode(filtered + '\n'));
                } else {
                  // Method returned null, filter out
                  filteredCount++;
                }
              }
            }
          } catch (error) {
            logger.debug(`[AcpBackend] Error filtering stdout stream:`, error);
            controller.error(error);
          } finally {
            reader.releaseLock();
          }
        }
      });

      // Create ndJSON stream for ACP
      const stream = ndJsonStream(writable, filteredReadable);

      // Create Client implementation
      const client: Client = {
        sessionUpdate: async (params: SessionNotification) => {
          this.handleSessionUpdate(params);
        },
        requestPermission: async (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
          if (this.options.strictPermissions && (!this.options.permissionHandler || !this.waitingForResponse
            || params.sessionId !== this.acpSessionId || !params.options?.length || !params.options.every(option => option.kind))) {
            return { outcome: { outcome: 'cancelled' } };
          }
          
          const extendedParams = params as ExtendedRequestPermissionRequest;
          const toolCall = extendedParams.toolCall;
          const reportedToolName = toolCall?.kind || toolCall?.toolName || extendedParams.kind || toolCall?.title || 'Unknown tool';
          let toolName = reportedToolName;
          // Use toolCallId as the single source of truth for permission ID
          // This ensures mobile app sends back the same ID that we use to store pending requests
          const toolCallId = toolCall?.toolCallId || toolCall?.id || randomUUID();
          const permissionId = toolCallId; // Use same ID for consistency!
          
          // Extract input/arguments from various possible locations FIRST (before checking toolName)
          let input: Record<string, unknown> = {};
          if (toolCall) {
            input = toolCall.rawInput || toolCall.input || toolCall.arguments || toolCall.content || {};
          } else {
            // If no toolCall, try to extract from params directly
            input = extendedParams.input || extendedParams.arguments || extendedParams.content || {};
          }
          if (this.codeBuddyTools) {
            toolName = codeBuddyReportedToolName(toolCall) ?? this.toolCallIdToNameMap.get(toolCallId) ?? toolName;
            input = redactValue(input) as Record<string, unknown>;
          }
          
          // If toolName is "other" or "Unknown tool", try to determine real tool name
          const context: ToolNameContext = {
            recentPromptHadChangeTitle: this.recentPromptHadChangeTitle,
            toolCallCountSincePrompt: this.toolCallCountSincePrompt,
          };
          toolName = this.transport.determineToolName?.(toolName, toolCallId, input, context) ?? toolName;
          
          if (toolName !== reportedToolName) {
            logger.debug(`[AcpBackend] Detected tool name: ${toolName} from toolCallId: ${toolCallId}`);
          }
          
          // Increment tool call counter for context tracking
          this.toolCallCountSincePrompt++;
          
          const options = extendedParams.options || [];
          
          // Permission inputs may include a complete global note.
          logger.debug(`[AcpBackend] Permission request: tool=${toolName}, toolCallId=${toolCallId}`);
          logger.debug(`[AcpBackend] Permission request params structure:`, JSON.stringify({
            hasToolCall: !!toolCall,
            toolCallKind: toolCall?.kind,
            toolCallId: toolCall?.id,
            paramsKind: extendedParams.kind,
            paramsKeys: Object.keys(params),
          }, null, 2));
          
          // Emit permission request event for UI/mobile handling
          if (!this.options.strictPermissions) this.emit({
            type: 'permission-request',
            id: permissionId,
            reason: toolName,
            payload: {
              ...params,
              permissionId,
              toolCallId,
              toolName,
              input,
              options: options.map((opt) => ({
                id: opt.optionId,
                name: opt.name,
                kind: opt.kind,
              })),
            },
          });
          
          // Use permission handler if provided, otherwise auto-approve
          if (this.options.permissionHandler) {
            try {
              const result = await this.options.permissionHandler.handleToolCall(
                toolCallId,
                toolName,
                input
              );
              // ACP option kinds are authoritative even when labels are
              // localized or the first option is a rejection.
              if (options.some(option => option.kind)) {
                const allowOnce = options.find(option => option.kind === 'allow_once');
                const option = result.decision === 'approved_for_session'
                  ? options.find(item => item.kind === 'allow_always') ?? allowOnce
                  : result.decision === 'approved' ? allowOnce
                    : result.decision === 'denied' ? options.find(item => item.kind === 'reject_once') : undefined;
                // Approval is not an execution result. CodeBuddy sends that
                // later under the same ID; denial is already terminal.
                const approved = option?.kind?.startsWith('allow_') === true;
                if (!this.options.strictPermissions && (!this.codeBuddyTools || !approved)) {
                  this.emit({
                    type: 'tool-result',
                    toolName,
                    result: { status: approved ? 'approved' : 'denied', decision: result.decision },
                    callId: permissionId,
                    ...(this.codeBuddyTools ? { isError: true } : {}),
                  });
                }
                return { outcome: option?.optionId
                  ? { outcome: 'selected', optionId: option.optionId }
                  : { outcome: 'cancelled' } };
              }
              
              // Map permission decision to ACP response
              // ACP uses optionId from the request options
              let optionId = 'cancel'; // Default to cancel/deny
              
              if (result.decision === 'approved' || result.decision === 'approved_for_session') {
                // Find the appropriate optionId from the request options
                // Look for 'proceed_once' or 'proceed_always' in options
                const proceedOnceOption = options.find((opt: any) => 
                  opt.optionId === 'proceed_once' || opt.name?.toLowerCase().includes('once')
                );
                const proceedAlwaysOption = options.find((opt: any) => 
                  opt.optionId === 'proceed_always' || opt.name?.toLowerCase().includes('always')
                );
                
                if (result.decision === 'approved_for_session' && proceedAlwaysOption) {
                  optionId = proceedAlwaysOption.optionId || 'proceed_always';
                } else if (proceedOnceOption) {
                  optionId = proceedOnceOption.optionId || 'proceed_once';
                } else if (options.length > 0) {
                  // Fallback to first option if no specific match
                  optionId = options[0].optionId || 'proceed_once';
                }
                
                // Emit tool-result with permissionId so UI can close the timer
                // This is needed because tool_call_update comes with a different ID
                if (!this.codeBuddyTools) this.emit({
                  type: 'tool-result',
                  toolName,
                  result: { status: 'approved', decision: result.decision },
                  callId: permissionId,
                });
              } else {
                // Denied or aborted - find cancel option
                const cancelOption = options.find((opt: any) => 
                  opt.optionId === 'cancel' || opt.name?.toLowerCase().includes('cancel')
                );
                if (cancelOption) {
                  optionId = cancelOption.optionId || 'cancel';
                }
                
                // Denial is terminal; approval still waits for CodeBuddy's execution result.
                this.emit({
                  type: 'tool-result',
                  toolName,
                  result: { status: 'denied', decision: result.decision },
                  callId: permissionId,
                  ...(this.codeBuddyTools ? { isError: true } : {}),
                });
              }
              
              return { outcome: { outcome: 'selected', optionId } };
            } catch (error) {
              // Log to file only, not console
              logger.debug('[AcpBackend] Error in permission handler:', error);
              // Fallback to deny on error
              return { outcome: { outcome: 'cancelled' } };
            }
          }
          
          // Auto-approve with 'proceed_once' if no permission handler
          // optionId must match one from the request options (e.g., 'proceed_once', 'proceed_always', 'cancel')
          const proceedOnceOption = options.find((opt) => 
            opt.optionId === 'proceed_once' || (typeof opt.name === 'string' && opt.name.toLowerCase().includes('once'))
          );
          const defaultOptionId = proceedOnceOption?.optionId || (options.length > 0 && options[0].optionId ? options[0].optionId : 'proceed_once');
          return { outcome: { outcome: 'selected', optionId: defaultOptionId } };
        },
      };

      // Create ClientSideConnection
      this.connection = new ClientSideConnection(
        (agent: Agent) => client,
        stream
      );

      // Initialize the connection with timeout and retry
      const initRequest: InitializeRequest = {
        protocolVersion: 1,
        clientCapabilities: {
          fs: {
            readTextFile: false,
            writeTextFile: false,
          },
        },
        clientInfo: {
          name: 'happy-cli',
          version: packageJson.version,
        },
      };

      const initTimeout = this.transport.getInitTimeout();
      logger.debug(`[AcpBackend] Initializing connection (timeout: ${initTimeout}ms)...`);
      const isNonRetryableStartupError = (error: Error): boolean => {
        const maybeErr = error as NodeJS.ErrnoException;
        if (startupFailure && error === startupFailure) {
          return true;
        }
        return maybeErr.code === 'ENOENT' || maybeErr.code === 'EACCES' || maybeErr.code === 'EPIPE';
      };

      const initializeResponse = await withRetry(
        async () => {
          let timeoutHandle: NodeJS.Timeout | null = null;
          try {
            const result = await Promise.race([
              startupFailurePromise,
              this.connection!.initialize(initRequest).then((res) => {
                if (timeoutHandle) {
                  clearTimeout(timeoutHandle);
                  timeoutHandle = null;
                }
                return res;
              }),
              new Promise<never>((_, reject) => {
                timeoutHandle = setTimeout(() => {
                  reject(new Error(`Initialize timeout after ${initTimeout}ms - ${this.transport.agentName} did not respond`));
                }, initTimeout);
              }),
            ]);
            return result;
          } finally {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
            }
          }
        },
        {
          operationName: 'Initialize',
          maxAttempts: this.options.startupAttempts ?? RETRY_CONFIG.maxAttempts,
          baseDelayMs: RETRY_CONFIG.baseDelayMs,
          maxDelayMs: RETRY_CONFIG.maxDelayMs,
          shouldRetry: (error) => !isNonRetryableStartupError(error),
        }
      );
      logger.debug(`[AcpBackend] Initialize completed`);
      this.options.validateAgent?.(initializeResponse.protocolVersion, initializeResponse.agentCapabilities?.loadSession === true);
      if (initializeResponse.protocolVersion !== initRequest.protocolVersion) {
        throw new Error(`Unsupported protocol version: ${initializeResponse.protocolVersion}`);
      }
      this.imageInput = initializeResponse.agentCapabilities?.promptCapabilities?.image === true;
      const resumeSessionId = this.options.resumeSessionId;
      if (resumeSessionId && !initializeResponse.agentCapabilities?.loadSession) {
        throw new Error(`${this.options.agentName} does not support loading a saved ACP session.`);
      }
      if (this.options.verbose) {
        logAcpBackendMuted(
          `Incoming initialize response from ${this.options.agentName}: ${summarizeSessionMetadataPayload(initializeResponse)}`,
        );
      }

      // Create a new session with retry
      const mcpServers = this.options.mcpServers
        ? Object.entries(this.options.mcpServers).map(([name, config]) => ({
            name,
            command: config.command,
            args: config.args || [],
            env: config.env
              ? Object.entries(config.env).map(([envName, envValue]) => ({ name: envName, value: envValue }))
              : [],
          }))
        : [];

      const newSessionRequest: NewSessionRequest = {
        cwd: this.options.cwd,
        mcpServers: mcpServers as unknown as NewSessionRequest['mcpServers'],
      };

      logger.debug(`[AcpBackend] ${resumeSessionId ? 'Loading' : 'Creating'} ACP session...`);

      const sessionResponse = await withRetry(
        async () => {
          let timeoutHandle: NodeJS.Timeout | null = null;
          try {
            const result = await Promise.race([
              startupFailurePromise,
              (resumeSessionId
                ? this.connection!.loadSession({ ...newSessionRequest, sessionId: resumeSessionId })
                : this.connection!.newSession(newSessionRequest)).then((res) => {
                if (timeoutHandle) {
                  clearTimeout(timeoutHandle);
                  timeoutHandle = null;
                }
                return res;
              }),
              new Promise<never>((_, reject) => {
                timeoutHandle = setTimeout(() => {
                  reject(new Error(`ACP session startup timeout after ${initTimeout}ms - ${this.transport.agentName} did not respond`));
                }, initTimeout);
              }),
            ]);
            return result;
          } finally {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
            }
          }
        },
        {
          operationName: resumeSessionId ? 'LoadSession' : 'NewSession',
          maxAttempts: this.options.startupAttempts ?? RETRY_CONFIG.maxAttempts,
          baseDelayMs: RETRY_CONFIG.baseDelayMs,
          maxDelayMs: RETRY_CONFIG.maxDelayMs,
          shouldRetry: (error) => !isNonRetryableStartupError(error),
        }
      );
      const reportedSessionId = 'sessionId' in sessionResponse ? sessionResponse.sessionId : undefined;
      if (resumeSessionId && reportedSessionId !== undefined && reportedSessionId !== resumeSessionId) {
        throw new Error(`${this.options.agentName} loaded a different ACP session.`);
      }
      const providerSessionId = resumeSessionId ?? reportedSessionId;
      if (typeof providerSessionId !== 'string' || !providerSessionId) {
        throw new Error(`${this.options.agentName} did not return an ACP session ID.`);
      }
      this.acpSessionId = providerSessionId;
      logger.debug(`[AcpBackend] Session created: ${this.acpSessionId}`);
      if (this.options.verbose) {
        logAcpBackendMuted(
          `Incoming newSession response from ${this.options.agentName}: ${summarizeSessionMetadataPayload(sessionResponse)}`,
        );
      }
      this.emitInitialSessionMetadata(sessionResponse);

      this.emitIdleStatus();

      // Send initial prompt if provided
      if (initialPrompt) {
        this.sendPrompt(sessionId, initialPrompt).catch((error) => {
          // Log to file only, not console
          logger.debug('[AcpBackend] Error sending initial prompt:', error);
          this.emit({ type: 'status', status: 'error', detail: String(error) });
        });
      }

      return { sessionId, providerSessionId, supportsResume: initializeResponse.agentCapabilities?.loadSession === true,
        agentVersion: initializeResponse.agentInfo?.version };

    } catch (error) {
      // Log to file only, not console
      logger.debug('[AcpBackend] Error starting session:', error);
      if (!startupStatusErrorEmitted) {
        this.emit({ 
          type: 'status', 
          status: 'error', 
          detail: error instanceof Error ? error.message : String(error) 
        });
      }
      throw error;
    }
  }

  /**
   * Create handler context for session update processing
   */
  private createHandlerContext(): HandlerContext {
    return {
      transport: this.transport,
      activeToolCalls: this.activeToolCalls,
      toolCallStartTimes: this.toolCallStartTimes,
      toolCallTimeouts: this.toolCallTimeouts,
      toolCallIdToNameMap: this.toolCallIdToNameMap,
      idleTimeout: this.idleTimeout,
      toolCallCountSincePrompt: this.toolCallCountSincePrompt,
      emit: (msg) => this.emit(msg),
      emitIdleStatus: () => this.emitIdleStatus(),
      clearIdleTimeout: () => {
        if (this.idleTimeout) {
          clearTimeout(this.idleTimeout);
          this.idleTimeout = null;
        }
      },
      setIdleTimeout: (callback, ms) => {
        this.idleTimeout = setTimeout(() => {
          callback();
          this.idleTimeout = null;
        }, ms);
      },
      hasIdleTimeout: () => this.idleTimeout !== null,
    };
  }

  private emitInitialSessionMetadata(sessionResponse: Pick<NewSessionResponse, 'configOptions' | 'models' | 'modes'>): void {
    if (Array.isArray(sessionResponse.configOptions)) {
      this.emit({
        type: 'event',
        name: 'config_options_update',
        payload: { configOptions: sessionResponse.configOptions },
      });
    }

    if (sessionResponse.modes) {
      this.emit({
        type: 'event',
        name: 'modes_update',
        payload: sessionResponse.modes,
      });
      this.emit({
        type: 'event',
        name: 'current_mode_update',
        payload: { currentModeId: sessionResponse.modes.currentModeId },
      });
    }

    if (sessionResponse.models) {
      this.emit({
        type: 'event',
        name: 'models_update',
        payload: sessionResponse.models,
      });
    }
  }

  private handleSessionUpdate(params: SessionNotification): void {
    if (this.options.strictPermissions && this.acpSessionId && params.sessionId !== this.acpSessionId) return;
    const notification = params as ExtendedSessionNotification;
    const update = notification.update;

    if (!update) {
      logger.debug('[AcpBackend] Received session update without update field:', params);
      return;
    }

    const sessionUpdateType = update.sessionUpdate;
    const updateType = sessionUpdateType as string | undefined;
    if (this.codeBuddyTools && (updateType === 'tool_call' || updateType === 'tool_call_update')) {
      // Accept trailing output for a known live call even after prompt completion.
      // A resumed backend has no live calls and must not re-record loaded history.
      if (this.waitingForResponse || (update.toolCallId && this.codeBuddyTools.has(update.toolCallId))) {
        this.codeBuddyTools.handle(update as SessionUpdate, this.createHandlerContext());
      }
      return;
    }
    // session/load replays provider history. Happy already owns its transcript
    // and only records text and tool activity from live prompts here.
    if (this.confirmsPrompt && !this.waitingForResponse &&
        (updateType === 'agent_message_chunk' || updateType === 'agent_thought_chunk' ||
         updateType === 'tool_call' || updateType === 'tool_call_update')) {
      return;
    }

    const toolUpdate = updateType === 'tool_call' || updateType === 'tool_call_update';
    logger.debug(`[AcpBackend] sessionUpdate: ${sessionUpdateType}`, toolUpdate ? '[redacted]' : JSON.stringify(update));
    if (this.options.verbose && !toolUpdate) {
      logAcpBackendMuted(
        `Incoming raw session update from ${this.options.agentName}: ${JSON.stringify(update)}`,
      );
    }

    if (this.waitingForResponse && this.options.onLiveSessionUpdate?.(params.update)) return;

    const ctx = this.createHandlerContext();

    // Dispatch to appropriate handler based on update type
    if (sessionUpdateType === 'agent_message_chunk') {
      handleAgentMessageChunk(update as SessionUpdate, ctx);
      return;
    }

    if (sessionUpdateType === 'tool_call_update') {
      const result = handleToolCallUpdate(update as SessionUpdate, ctx);
      if (result.toolCallCountSincePrompt !== undefined) {
        this.toolCallCountSincePrompt = result.toolCallCountSincePrompt;
      }
      return;
    }

    if (sessionUpdateType === 'agent_thought_chunk') {
      handleAgentThoughtChunk(update as SessionUpdate, ctx);
      return;
    }

    if (sessionUpdateType === 'tool_call') {
      handleToolCall(update as SessionUpdate, ctx);
      return;
    }

    if (sessionUpdateType === 'available_commands_update') {
      const commands = (update as { availableCommands?: { name: string; description?: string }[] }).availableCommands;
      if (Array.isArray(commands)) {
        this.emit({
          type: 'event',
          name: 'available_commands',
          payload: commands,
        });
      }
      return;
    }

    if (updateType === 'config_option_update' || updateType === 'config_options_update') {
      const configOptions = (update as { configOptions?: unknown }).configOptions;
      if (Array.isArray(configOptions)) {
        this.emit({
          type: 'event',
          name: 'config_options_update',
          payload: { configOptions },
        });
      }
      return;
    }

    if (updateType === 'current_mode_update') {
      const currentModeId = (update as { currentModeId?: unknown }).currentModeId;
      if (typeof currentModeId === 'string' && currentModeId.length > 0) {
        this.emit({
          type: 'event',
          name: 'current_mode_update',
          payload: { currentModeId },
        });
      }
      return;
    }

    // Handle legacy and auxiliary update types
    handleLegacyMessageChunk(update as SessionUpdate, ctx);
    handlePlanUpdate(update as SessionUpdate, ctx);
    handleThinkingUpdate(update as SessionUpdate, ctx);

    // Log unhandled session update types for debugging
    // Cast to string to avoid TypeScript errors (SDK types don't include all Gemini-specific update types)
    const handledTypes = [
      'agent_message_chunk',
      'tool_call_update',
      'agent_thought_chunk',
      'tool_call',
      'available_commands_update',
      'config_option_update',
      'config_options_update',
      'current_mode_update',
    ];
    if (updateType &&
        !handledTypes.includes(updateType) &&
        !update.messageChunk &&
        !update.plan &&
        !update.thinking) {
      logger.debug(`[AcpBackend] Unhandled session update type: ${updateType}`, JSON.stringify(update, null, 2));
    }
  }

  // Promise resolver for waitForIdle - set when waiting for response to complete
  private idleResolver: (() => void) | null = null;
  private waitingForResponse = false;
  private imageInput = false;

  supportsImages(): boolean { return this.imageInput; }
  hasActiveTools(): boolean { return this.activeToolCalls.size > 0; }

  private get confirmsPrompt(): boolean {
    return this.options.strictPermissions === true || this.transport.getPromptError !== undefined;
  }

  private async promptWithProcessLifetime(connection: ClientSideConnection, request: PromptRequest): Promise<PromptResponse> {
    if (!this.confirmsPrompt) return connection.prompt(request);
    const signal = AbortSignal.any([this.processClosed.signal, connection.signal]);
    signal.throwIfAborted();
    let onClose: () => void;
    const closed = new Promise<never>((_, reject) => {
      onClose = () => reject(signal.reason);
      signal.addEventListener('abort', onClose, { once: true });
    });
    try {
      return await Promise.race([connection.prompt(request), closed]);
    } finally {
      signal.removeEventListener('abort', onClose!);
    }
  }

  async sendPrompt(sessionId: SessionId, prompt: string): Promise<void> {
    await this.sendPromptContent([{ type: 'text', text: prompt }], this.options.hasChangeTitleInstruction?.(prompt));
  }

  async sendPromptContent(content: ContentBlock[], promptHasChangeTitle = false): Promise<PromptResponse> {
    return this.runPromptTurn(send => send(content), promptHasChangeTitle);
  }

  // Keep permissions, updates, tool tracking and idle status scoped to the
  // logical turn even when a provider hands it off between prompt requests.
  async runPromptTurn(
    run: (send: (content: ContentBlock[]) => Promise<PromptResponse>) => Promise<PromptResponse>,
    promptHasChangeTitle = false,
  ): Promise<PromptResponse> {
    // Reset tool call counter and set flag
    this.toolCallCountSincePrompt = 0;
    this.recentPromptHadChangeTitle = promptHasChangeTitle;
    
    if (promptHasChangeTitle) {
      logger.debug('[AcpBackend] Prompt contains change_title instruction - will auto-approve first "other" tool call if it matches pattern');
    }
    if (this.disposed) {
      throw new Error('Backend has been disposed');
    }

    if (!this.connection || !this.acpSessionId) {
      throw new Error('Session not started');
    }

    this.emit({ type: 'status', status: 'running' });
    this.waitingForResponse = true;

    try {
      const connection = this.connection, sessionId = this.acpSessionId;
      const response = await run(prompt => this.promptWithProcessLifetime(connection, { sessionId, prompt }));
      logger.debug('[AcpBackend] Prompt request sent to ACP connection');

      if (this.confirmsPrompt) {
        const detail = this.transport.getPromptError?.(response);
        if (detail) throw new Error(detail);
        if (response.stopReason === 'cancelled') {
          this.waitingForResponse = false;
          this.emit({ type: 'status', status: 'stopped', detail: USER_CANCELLED_DETAIL });
          return response;
        }
      }
      const partialDetail = this.transport.getPromptPartialError?.(response);
      if (partialDetail) {
        this.emit({ type: 'status', status: 'partial', detail: redact(partialDetail) });
      }

      if (this.transport.turnEndOnPromptResponse?.()) {
        // The prompt response is the authoritative end-of-turn signal for
        // this agent: emit idle now. Inactivity-based idle statuses were
        // suppressed while the prompt was in flight (see emitIdleStatus).
        this.waitingForResponse = false;
        this.emitIdleStatus();
      } else {
        // Don't emit 'idle' here - it will be emitted after all message chunks are received
        // The idle timeout in handleSessionUpdate will emit 'idle' after the last chunk
      }
      return response;
    } catch (error) {
      logger.debug('[AcpBackend] Error sending prompt:', error);
      this.waitingForResponse = false;
      
      // Extract error details for better error handling
      let errorDetail: string;
      if (error instanceof Error) {
        errorDetail = error.message;
      } else if (typeof error === 'object' && error !== null) {
        const errObj = error as Record<string, unknown>;
        // Preserve the JSON-RPC error envelope (statusCode/retry hints/actions) so the
        // runner and Worker can classify quota vs transient failures without prose guessing.
        const fallbackMessage = (typeof errObj.message === 'string' ? errObj.message : undefined) || String(error);
        const data = errObj.data && typeof errObj.data === 'object' && !Array.isArray(errObj.data) ? errObj.data as Record<string, unknown> : {};
        if (errObj.code !== undefined) {
          errorDetail = JSON.stringify({ code: errObj.code, message: fallbackMessage,
            ...(errObj.statusCode !== undefined ? { statusCode: errObj.statusCode } : {}),
            ...(typeof errObj.errorCode === 'string' ? { errorCode: errObj.errorCode } : {}),
            ...(errObj.retryable !== undefined ? { retryable: errObj.retryable } : {}),
            ...(errObj.retryAfter !== undefined ? { retryAfter: errObj.retryAfter } : {}),
            ...(errObj.retry_after !== undefined ? { retry_after: errObj.retry_after } : {}),
            ...(errObj.actions !== undefined ? { actions: errObj.actions } : {}),
            ...(Object.keys(data).length ? { data } : {}) });
        } else if (typeof errObj.message === 'string') {
          errorDetail = errObj.message;
        } else {
          errorDetail = String(error);
        }
      } else {
        errorDetail = String(error);
      }
      
      this.emit({ 
        type: 'status', 
        status: 'error', 
        detail: errorDetail
      });
      throw error;
    }
  }

  /**
   * Set a session config option value.
   * Returns false when unsupported or when the update fails.
   */
  async setSessionConfigOption(configId: string, value: string, confirmSelection = false): Promise<boolean> {
    if (this.disposed || !this.connection || !this.acpSessionId) {
      return false;
    }

    try {
      const response = await this.connection.setSessionConfigOption({
        sessionId: this.acpSessionId,
        configId,
        value,
      });

      if (Array.isArray(response.configOptions)) {
        this.emit({
          type: 'event',
          name: 'config_options_update',
          payload: { configOptions: response.configOptions },
        });
      }

      return !confirmSelection || response.configOptions?.some(option =>
        option.type === 'select' && option.id === configId && option.currentValue === value,
      ) === true;
    } catch (error) {
      logger.debug('[AcpBackend] Failed to set session config option:', {
        configId,
        value,
        error,
      });
      return false;
    }
  }

  /**
   * Set the current ACP session mode.
   * Returns false when unsupported or when the update fails.
   */
  async setSessionMode(modeId: string): Promise<boolean> {
    if (this.disposed || !this.connection || !this.acpSessionId) {
      return false;
    }

    try {
      await this.connection.setSessionMode({
        sessionId: this.acpSessionId,
        modeId,
      });

      this.emit({
        type: 'event',
        name: 'current_mode_update',
        payload: { currentModeId: modeId },
      });

      return true;
    } catch (error) {
      logger.debug('[AcpBackend] Failed to set session mode:', { modeId, error });
      return false;
    }
  }

  /**
   * Set the current ACP session model (UNSTABLE ACP capability).
   * Returns false when unsupported or when the update fails.
   */
  async setSessionModel(modelId: string): Promise<boolean> {
    if (this.disposed || !this.connection || !this.acpSessionId) {
      return false;
    }

    if (typeof this.connection.unstable_setSessionModel !== 'function') {
      return false;
    }

    try {
      await this.connection.unstable_setSessionModel({
        sessionId: this.acpSessionId,
        modelId,
      });
      return true;
    } catch (error) {
      logger.debug('[AcpBackend] Failed to set session model:', { modelId, error });
      return false;
    }
  }

  /**
   * Wait for the response to complete (idle status after all chunks received)
   * Call this after sendPrompt to wait for Gemini to finish responding
   */
  async waitForResponseComplete(timeoutMs: number = 120000): Promise<void> {
    if (!this.waitingForResponse) {
      return; // Already completed or no prompt sent
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.idleResolver = null;
        this.waitingForResponse = false;
        reject(new Error('Timeout waiting for response to complete'));
      }, timeoutMs);

      this.idleResolver = () => {
        clearTimeout(timeout);
        this.idleResolver = null;
        this.waitingForResponse = false;
        resolve();
      };
    });
  }

  /**
   * Helper to emit idle status and resolve any waiting promises
   */
  private emitIdleStatus(): void {
    // Any pending inactivity countdown is moot once idle is emitted
    if (this.idleTimeout) {
      clearTimeout(this.idleTimeout);
      this.idleTimeout = null;
    }
    if (shouldSuppressIdleStatus(this.waitingForResponse, this.transport)) {
      logger.debug('[AcpBackend] Suppressing inactivity-based idle status mid-turn; turn end is driven by the prompt response');
      return;
    }
    this.emit({ type: 'status', status: 'idle' });
    // Resolve any waiting promises
    if (this.idleResolver) {
      logger.debug('[AcpBackend] Resolving idle waiter');
      this.idleResolver();
    }
  }

  async cancel(sessionId: SessionId): Promise<void> {
    if (!this.connection || !this.acpSessionId) {
      return;
    }

    // Signal the turn end locally first: the in-flight turn resolves
    // immediately and the runner stays alive for later prompts. The ACP
    // session itself is not torn down — the agent process keeps running.
    if (!this.confirmsPrompt) {
      this.emit({ type: 'status', status: 'stopped', detail: USER_CANCELLED_DETAIL });
    }
    try {
      await this.connection.cancel({ sessionId: this.acpSessionId });
    } catch (error) {
      // Log to file only, not console
      logger.debug('[AcpBackend] Error cancelling:', error);
      if (this.confirmsPrompt) throw error;
    }
  }

  /**
   * Emit permission response event for UI/logging purposes.
   *
   * **IMPORTANT:** For ACP backends, this method does NOT send the actual permission
   * response to the agent. The ACP protocol requires synchronous permission handling,
   * which is done inside the `requestPermission` RPC handler via `this.options.permissionHandler`.
   *
   * This method only emits a `permission-response` event for:
   * - UI updates (e.g., closing permission dialogs)
   * - Logging and debugging
   * - Other parts of the CLI that need to react to permission decisions
   *
   * @param requestId - The ID of the permission request
   * @param approved - Whether the permission was granted
   */
  async respondToPermission(requestId: string, approved: boolean): Promise<void> {
    logger.debug(`[AcpBackend] Permission response event (UI only): ${requestId} = ${approved}`);
    this.emit({ type: 'permission-response', id: requestId, approved });
  }

  isProcessAlive(): boolean {
    return this.process?.exitCode === null && this.process.signalCode === null;
  }

  idleProcessPID(): number | undefined {
    if (this.isProcessAlive() && !this.waitingForResponse && !this.pendingPermissions.size && !this.activeToolCalls.size
        && !this.codeBuddyTools?.hasPending()) return this.process?.pid;
    return undefined;
  }

  async dispose(graceful = false): Promise<void> {
    if (this.disposed) return;
    
    logger.debug('[AcpBackend] Disposing backend');
    this.disposed = true;

    // Try graceful shutdown first
    if (this.connection && this.acpSessionId && (!this.confirmsPrompt || this.waitingForResponse)) {
      try {
        // Send cancel to stop any ongoing work
        await Promise.race([
          this.connection.cancel({ sessionId: this.acpSessionId }),
          new Promise((resolve) => setTimeout(resolve, 2000)), // 2s timeout for graceful shutdown
        ]);
      } catch (error) {
        logger.debug('[AcpBackend] Error during graceful shutdown:', error);
      }
    }

    if (this.process?.exitCode === null && this.process.signalCode === null) {
      if (graceful) this.process.stdin?.end();
      else this.process.kill('SIGTERM');

      // Give process 1 second to terminate gracefully
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          if (this.process) {
            logger.debug('[AcpBackend] Force killing process');
            this.process.kill('SIGKILL');
          }
          resolve();
        }, 1000);
        
        this.process?.once('exit', () => {
          clearTimeout(timeout);
          resolve();
        });
      });
      
      this.process = null;
    }

    this.processClosed.abort(new Error('ACP backend disposed.'));

    // Clear timeouts
    if (this.idleTimeout) {
      clearTimeout(this.idleTimeout);
      this.idleTimeout = null;
    }

    // Clear state
    this.listeners = [];
    this.connection = null;
    this.acpSessionId = null;
    this.activeToolCalls.clear();
    // Clear all tool call timeouts
    for (const timeout of this.toolCallTimeouts.values()) {
      clearTimeout(timeout);
    }
    this.toolCallTimeouts.clear();
    this.toolCallStartTimes.clear();
    this.pendingPermissions.clear();
  }
}
