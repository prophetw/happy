/**
 * Agy AgentBackend Implementation
 *
 * Drives the agy (Antigravity) CLI in persistent streaming mode via:
 *   `--input-format stream-json --output-format stream-json`
 *
 * A single long-lived agy child process is maintained throughout the Happy session lifecycle.
 * Prompts are dispatched across turns via stdio NDJSON using the native schema:
 *   `{"event":"user","message":{"content":"..."}}`
 *
 * Features:
 *   - Zero cold start on multi-turn conversations (Harness, keyring, and session stay hot).
 *   - Automatic startup retry on transient Google OAuth / network EOF errors.
 *   - Full Stream-JSON parsing (text deltas, thinking, tool calls, tool results, usage).
 *   - Auto-recovery: if the process unexpectedly exits between turns, it is cleanly respawned
 *     with `--conversation <id>` to preserve context.
 *   - Live model switching: `setModel()` restarts the persistent process (the model is a
 *     spawn-time `--model` flag), deferring the restart until the active turn finishes.
 */

import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { spawn as crossSpawn } from 'cross-spawn';
import type { PermissionMode } from '@/api/types';
import type {
  AgentBackend,
  AgentMessage,
  AgentMessageHandler,
  SessionId,
  StartSessionResult,
} from '@/agent/core/AgentBackend';
import { resolveAgyBin, AGY_PRINT_TIMEOUT } from './constants';
import { resolveAgyModelName, type DiscoveredModel } from './discoverModels';
import { StreamJsonParser, type AgyStepUpdate, type StreamJsonParserOptions } from './streamJson';
import { AgyIncompleteTurnError, AgyTurnCancelledError, AgyTurnError, AgyTurnUnconfirmedError } from './types';
import type { AgyPermissionHandler } from './permissionHandler';

export type SpawnFn = typeof spawn;

export interface AgyBackendOptions {
  /** Working directory the agy process runs in. */
  cwd: string;
  /** Initial permission mode. */
  permissionMode: PermissionMode;
  /** Optional permission handler. */
  permissionHandler?: AgyPermissionHandler;
  /** Initial model display name or slug. */
  model?: string;
  /** List of discovered models for resolving slugs to display names. */
  models?: DiscoveredModel[];
  /** Optional initial conversation ID to resume. */
  conversationId?: string | null;
  requireOriginalConversation?: boolean;
  /** Value for `--print-timeout`. Defaults to AGY_PRINT_TIMEOUT. */
  printTimeout?: string;
  /** Optional logger. */
  log?: (msg: string) => void;
  /** Injectable spawn (defaults to node's child_process.spawn). */
  spawnFn?: SpawnFn;
  /** Optional callback fired whenever a conversation ID is confirmed. */
  onConversationId?: (conversationId: string) => void;
  /** Observes original step frames before usage/text mapping, without queueing extra chat events. */
  onStepUpdate?: (step: AgyStepUpdate) => void;
  /** Maximum number of retries for transient startup errors (default 3). */
  maxRetries?: number;
}

const NON_RETRYABLE_AGY_ERROR_CODES = new Set([
  'agyNativeNotFound',
  'agyNativeRefusal',
  'agyNativeLimit',
  'agyToolsPending',
  'agyPrintTimeout',
  'agyTurnUnconfirmed',
  'hosted_model_usage_limit',
  'hosted_model_context_limit',
  'hosted_model_image_unsupported',
  'hosted_model_effort_unsupported',
  'hosted_claude_auth_failed',
  'hosted_claude_billing_error',
]);

const RETRYABLE_AGY_ERROR_CODES = new Set([
  'agyModelBusy',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ECONNREFUSED',
  'UNAVAILABLE',
  'DEADLINE_EXCEEDED',
]);

export type AgyRetryClassification = {
  retryable: boolean;
  source: 'error_code' | 'http_status' | 'cli_stderr_fallback' | 'default';
  reason: string;
};

type AgyErrorInput =
  | string
  | (Error & { errorCode?: string; code?: string | number; status?: number | string; statusCode?: number })
  | { errorCode?: string; code?: string | number; status?: number | string; statusCode?: number; message?: string };

/**
 * Classify AGY startup/transport failures. Prefer structured error types, errorCode,
 * transport errno, and HTTP status codes first; fall back to narrow external `agy` CLI
 * stderr matching only when upstream CLI emits plain-text startup errors without codes.
 */
export function classifyAgyRetryError(error: AgyErrorInput, stderrText = ''): AgyRetryClassification {
  if (error instanceof AgyTurnCancelledError) {
    return { retryable: false, source: 'error_code', reason: 'cancelled' };
  }
  if (error instanceof AgyTurnUnconfirmedError) {
    return { retryable: false, source: 'error_code', reason: 'agyTurnUnconfirmed' };
  }
  const errorObj = typeof error === 'string' ? undefined : error;
  const errorCode = typeof errorObj?.errorCode === 'string' ? errorObj.errorCode : undefined;
  if (errorCode) {
    if (NON_RETRYABLE_AGY_ERROR_CODES.has(errorCode)) {
      return { retryable: false, source: 'error_code', reason: errorCode };
    }
    if (RETRYABLE_AGY_ERROR_CODES.has(errorCode)) {
      return { retryable: true, source: 'error_code', reason: errorCode };
    }
  }
  const sysCode = typeof errorObj?.code === 'string' ? errorObj.code : undefined;
  if (sysCode) {
    if (RETRYABLE_AGY_ERROR_CODES.has(sysCode)) {
      return { retryable: true, source: 'error_code', reason: sysCode };
    }
    if (['ENOENT', 'EACCES', 'EPERM', 'EINVAL'].includes(sysCode)) {
      return { retryable: false, source: 'error_code', reason: sysCode };
    }
  }
  const httpStatus = typeof errorObj?.status === 'number'
    ? errorObj.status
    : typeof errorObj?.statusCode === 'number'
      ? errorObj.statusCode
      : typeof errorObj?.code === 'number' && errorObj.code >= 400 && errorObj.code <= 599
        ? errorObj.code
        : undefined;
  if (httpStatus !== undefined) {
    if ([400, 401, 403, 404, 422].includes(httpStatus)) {
      return { retryable: false, source: 'http_status', reason: `http_${httpStatus}` };
    }
    if ([429, 502, 503, 504].includes(httpStatus)) {
      return { retryable: true, source: 'http_status', reason: `http_${httpStatus}` };
    }
  }

  // External CLI stderr fallback (exit condition: remove once upstream `agy` CLI emits
  // structured JSON error codes for all startup/transport failures).
  const errorText = typeof error === 'string' ? error : (error?.message ?? '');
  const combined = `${errorText} ${stderrText}`.toLowerCase();
  // Individual subscription quota exhaustion is non-retryable and must not spin startup retries.
  if (combined.includes('individual quota reached') || combined.includes('not_found (code 404)')) {
    return { retryable: false, source: 'cli_stderr_fallback', reason: 'quota_or_not_found' };
  }
  const transientCliPatterns: ReadonlyArray<readonly [string, string]> = [
    ['eligibility check failed', 'eligibility_check_failed'],
    ['failed to get profile picture', 'profile_picture_fetch_failed'],
    [': eof', 'transport_eof'],
    ['tls handshake timeout', 'tls_handshake_timeout'],
    ['connection reset by peer', 'connection_reset'],
    ['i/o timeout', 'io_timeout'],
    ['currently overloaded', 'server_overloaded'],
    ['503 service unavailable', 'http_503'],
    ['rate limit', 'rate_limit'],
    ['resource_exhausted', 'resource_exhausted'],
  ];
  for (const [needle, reason] of transientCliPatterns) {
    if (combined.includes(needle)) {
      return { retryable: true, source: 'cli_stderr_fallback', reason };
    }
  }
  return { retryable: false, source: 'default', reason: 'unclassified' };
}

export function isRetryableAgyError(error: AgyErrorInput, stderrText = ''): boolean {
  return classifyAgyRetryError(error, stderrText).retryable;
}

export class AgyBackend implements AgentBackend {
  private readonly handlers = new Set<AgentMessageHandler>();
  private readonly conversationIdListeners = new Set<(id: string) => void>();
  private readonly cwd: string;
  private readonly printTimeout: string;
  private readonly log: (msg: string) => void;
  private readonly spawnFn: SpawnFn;
  private readonly maxRetries: number;
  private readonly requireOriginalConversation: boolean;
  private readonly onStepUpdate?: (step: AgyStepUpdate) => void;

  private permissionMode: PermissionMode;
  private permissionHandler?: AgyPermissionHandler;
  private model?: string;
  private models?: DiscoveredModel[];
  private conversationId: string | null = null;
  private requestCancellation?: () => void;
  private stopping?: Promise<void>;
  private cancellationUnconfirmed = false;
  private readonly recentToolErrors = new Set<string>();

  private child: ChildProcess | null = null;
  private readonly liveParsers = new Map<ChildProcess, StreamJsonParser>();
  private currentTurn: StreamJsonParserOptions | null = null;
  private activeTurnResolve: (() => void) | null = null;
  private activeTurnReject: ((err: Error) => void) | null = null;
  private activeTurnStderr = '';
  private isTurnRunning = false;
  private isStartingChild = false;
  private isDisposed = false;
  private pendingModelRestart = false;

  constructor(opts: AgyBackendOptions) {
    this.cwd = opts.cwd;
    this.permissionMode = opts.permissionMode;
    this.permissionHandler = opts.permissionHandler;
    this.models = opts.models;
    this.model = resolveAgyModelName(opts.model, this.models);
    this.conversationId = opts.conversationId ?? null;
    this.requireOriginalConversation = opts.requireOriginalConversation === true;
    this.printTimeout = opts.printTimeout ?? AGY_PRINT_TIMEOUT;
    this.log = opts.log ?? (() => {});
    this.spawnFn = opts.spawnFn ?? (process.platform === 'win32' ? (crossSpawn as unknown as SpawnFn) : spawn);
    this.maxRetries = opts.maxRetries ?? 3;
    this.onStepUpdate = opts.onStepUpdate;

    if (opts.onConversationId) {
      this.conversationIdListeners.add(opts.onConversationId);
    }
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
    this.permissionHandler?.setPermissionMode(mode);
  }

  setModel(model: string | undefined): void {
    const resolved = resolveAgyModelName(model, this.models);
    if (resolved === this.model) {
      return;
    }
    this.model = resolved;

    // The model is only applied as a spawn-time `--model` flag, so a live child
    // keeps running the old model until respawned. Restart the persistent process
    // to honor the change; the respawn passes `--conversation <id>` so context is
    // preserved. Never kill mid-turn or during startup — defer until turn finishes or child initializes.
    if (this.child && !this.child.killed) {
      if (this.isTurnRunning || this.isStartingChild || this.hasPendingTools()) {
        this.pendingModelRestart = true;
      } else {
        this.restartChildForModelChange();
      }
    }
  }

  private restartChildForModelChange(): void {
    if (!this.child) return;
    this.log(
      `Model changed to "${this.model ?? 'default'}" — restarting persistent agy process ` +
        `(conversation ${this.conversationId ?? 'none'} is preserved on respawn)`,
    );
    const oldChild = this.child;
    this.child = null;
    oldChild.kill('SIGTERM');
  }

  setDiscoveredModels(models: DiscoveredModel[]): void {
    this.models = models;
    if (this.model) {
      this.model = resolveAgyModelName(this.model, this.models);
    }
  }

  getModel(): string | undefined {
    return this.model;
  }

  getConversationId(): string | null {
    return this.conversationId;
  }

  setConversationId(id: string | null): void {
    if (id && id !== this.conversationId) {
      this.conversationId = id;
      this.recentToolErrors.clear();
      for (const listener of this.conversationIdListeners) {
        try {
          listener(id);
        } catch (err) {
          this.log(`Error in conversation ID listener: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } else if (id === null) {
      this.conversationId = null;
    }
  }

  reset(): void {
    this.log('Resetting agy backend: clearing conversation ID and child process');
    this.conversationId = null;
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
  }

  onConversationId(listener: (id: string) => void): () => void {
    this.conversationIdListeners.add(listener);
    if (this.conversationId) {
      try {
        listener(this.conversationId);
      } catch (err) {
        this.log(`Error in conversation ID listener: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return () => {
      this.conversationIdListeners.delete(listener);
    };
  }

  async startSession(): Promise<StartSessionResult> {
    await this.ensureChildRunning();
    return { sessionId: this.cwd };
  }

  async sendPrompt(_sessionId: SessionId, prompt: string, markDelivered?: () => void): Promise<void> {
    if (this.isDisposed) {
      throw new Error('AgyBackend is disposed');
    }

    if (this.isTurnRunning) throw new Error('AGY is already processing a turn.');
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt === '/skills') {
      const errText =
        '/skills is answered by the CLI itself and is unavailable with --input-format stream-json; run it as its own --print /skills invocation';
      this.emit({ type: 'status', status: 'error', detail: errText });
      throw new Error(errText);
    }

    this.emit({ type: 'status', status: 'running' });
    this.isTurnRunning = true;
    this.activeTurnStderr = '';

    let handedOff = false;
    try {
      await this.ensureChildRunning();
      if (this.stopping) {
        await this.stopping;
        if (this.cancellationUnconfirmed) throw new AgyTurnUnconfirmedError();
        throw new AgyTurnCancelledError();
      }
      const stdin = this.child?.stdin;
      if (this.child?.killed) throw new AgyTurnCancelledError();
      if (!stdin?.writable) throw new Error('AGY exited before receiving the input.');

      let response = '';
      let hasAnswer = false;
      let responseStep: number | undefined;
      let responseComplete = false;
      let currentToolFailed = false;
      const turnTools = new Set<string>();
      const turnPromise = new Promise<void>((resolve, reject) => {
        this.activeTurnResolve = resolve;
        this.activeTurnReject = reject;
      });

      this.currentTurn = {
        onStepUpdate: ({ step_update: step }, timingOnly) => {
          if (!step) return;
          this.onStepUpdate?.(step);
          if (timingOnly) return;
          if (step.step_type === 'agent_response') {
            if (responseStep !== step.step_index) response = '';
            responseStep = step.step_index;
            response += step.text_delta ?? '';
            hasAnswer ||= Boolean(step.text_delta?.trim());
            responseComplete = step.state === 'DONE';
          } else if (step.step_type === 'tool' || step.step_type === 'reasoning' || step.step_type === 'process') {
            responseComplete = false;
            const toolError = step.tool_info?.error;
            if (step.step_type === 'tool' && step.state === 'ERROR' && toolError
              && typeof toolError === 'object' && 'message' in toolError && typeof toolError.message === 'string') {
              this.recentToolErrors.add(toolError.message);
              if (this.recentToolErrors.size > 16) {
                const oldest = this.recentToolErrors.values().next().value;
                if (oldest !== undefined) this.recentToolErrors.delete(oldest);
              }
            }
          }
        },
        onInit: (event) => {
          if (event.conversation_id && this.requireOriginalConversation && this.conversationId
            && event.conversation_id !== this.conversationId) {
            this.activeTurnReject?.(new AgyTurnUnconfirmedError());
          } else if (event.conversation_id) {
            this.setConversationId(event.conversation_id);
          }
        },
        onResult: ({ result }) => {
          // A result may be repeated in the same read. Only the first can settle the prompt.
          if (!result || (this.requireOriginalConversation && this.conversationId && result.conversation_id && result.conversation_id !== this.conversationId)) {
            this.activeTurnReject?.(new AgyTurnUnconfirmedError());
          } else if (result.finished_reason === 'print_timeout') {
            this.activeTurnReject?.(new AgyIncompleteTurnError(true, turnTools.size));
          } else if (result.finished_reason === 'interrupted') {
            this.activeTurnReject?.(new AgyTurnCancelledError());
          } else if (result.status === 'CANCELED' || result.status === 'CANCELLED') {
            this.activeTurnReject?.(new AgyTurnCancelledError());
          } else if (result.status === 'SUCCESS' && result.finished_reason !== 'error') {
            this.activeTurnResolve?.();
          } else if (result.status === 'ERROR') {
            // Some versions repeat historical tool errors in result.status.
            // Match both the original tool failure and today's completed output.
            if (!currentToolFailed && result.finished_reason !== 'error' && result.error && this.recentToolErrors.has(result.error)
              && responseComplete && response.trim() && result.response?.trim() === response.trim()) {
              this.activeTurnResolve?.();
            } else {
              this.activeTurnReject?.(new AgyTurnError(result.error || 'AGY reported a failed turn.',
                'agyNativeError', hasAnswer ? 'partial' : 'failed'));
            }
          } else {
            this.activeTurnReject?.(new AgyTurnUnconfirmedError());
          }
          this.activeTurnResolve = null;
          this.activeTurnReject = null;
        },
        onMessage: msg => {
          if (msg.type === 'tool-call') turnTools.add(msg.callId);
          if (msg.type === 'tool-result' && turnTools.delete(msg.callId) && msg.isError) currentToolFailed = true;
          this.emit(msg);
        },
      };

      // Send prompt via stream-json user event
      const payload = {
        event: 'user',
        message: {
          content: prompt,
        },
      };

      this.log(`Dispatching user turn to persistent agy process (length: ${prompt.length})`);
      markDelivered?.();
      handedOff = true;
      if (this.child) this.liveParsers.get(this.child)?.beginTurn();
      const rejectWrite = this.activeTurnReject;
      try {
        stdin.write(JSON.stringify(payload) + '\n', error => {
          if (error) rejectWrite?.(error);
        });
      } catch (error) {
        this.activeTurnReject?.(new AgyTurnUnconfirmedError(error));
      }

      await turnPromise;
      // Allow terminal tool frames in the same read. A previous turn's late
      // completion must neither settle nor block this turn.
      if (turnTools.size) throw new AgyIncompleteTurnError(false, turnTools.size);
      // This turn finished cleanly; retire any orphaned tool-call markers left
      // over from an earlier partial turn so they cannot poison idle checks.
      if (this.child) this.liveParsers.get(this.child)?.clearPriorTurnTools();
      this.emit({ type: 'status', status: 'idle' });
    } catch (err) {
      const failure = handedOff && !(err instanceof AgyTurnError) && !(err instanceof AgyTurnCancelledError)
        ? new AgyTurnUnconfirmedError(err) : err;
      const errorMsg = failure instanceof Error ? failure.message : String(failure);
      this.emit({
        type: 'status',
        status: failure instanceof AgyTurnCancelledError ? 'stopped' : 'error',
        detail: errorMsg,
      });
      // A partial native response is not a broken transport. Keep listening for late results.
      if (handedOff && !(failure instanceof AgyTurnError && failure.status === 'partial') && this.child && !this.child.killed) {
        this.log('Turn failed — recycling child process to ensure clean state for next turn');
        this.child.kill('SIGTERM');
        this.child = null;
      }
      throw failure;
    } finally {
      this.isTurnRunning = false;
      this.activeTurnResolve = null;
      this.activeTurnReject = null;
      this.currentTurn = null;
      this.activeTurnStderr = '';
      if (this.pendingModelRestart && !this.hasPendingTools()) {
        this.pendingModelRestart = false;
        this.restartChildForModelChange();
      }
    }
  }

  private async ensureChildRunning(): Promise<void> {
    // A partial turn may have already returned when the user presses stop.
    // ChildProcess.killed only means delivery of the signal was requested.
    if (this.stopping) await this.stopping;
    if (this.cancellationUnconfirmed) throw new AgyTurnUnconfirmedError();
    if (this.child && (this.child.exitCode != null || this.child.signalCode != null)) this.child = null;
    if (this.child && !this.child.killed) {
      if (this.pendingModelRestart) {
        if (this.hasPendingTools()) {
          throw new AgyTurnError('上一轮工具仍未结束，暂时无法切换模型。本次输入未发送。', 'agyModelBusy');
        }
        this.pendingModelRestart = false;
        this.restartChildForModelChange();
      } else {
        return;
      }
    }

    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        this.isStartingChild = true;
        await this.spawnPersistentChild();
        this.isStartingChild = false;
        if (this.pendingModelRestart) {
          this.pendingModelRestart = false;
          this.restartChildForModelChange();
          continue;
        }
        return;
      } catch (err) {
        this.isStartingChild = false;
        lastError = err instanceof Error ? err : new Error(String(err));
        if (err instanceof AgyTurnCancelledError || err instanceof AgyTurnUnconfirmedError) throw err;
        const retryCheck = classifyAgyRetryError(lastError, this.activeTurnStderr);
        if (retryCheck.retryable && attempt < this.maxRetries && !this.isDisposed) {
          const delayMs = (attempt + 1) * 750;
          this.log(`Transient startup error (${retryCheck.source}:${retryCheck.reason}) on attempt ${attempt + 1}: ${lastError.message}. Retrying in ${delayMs}ms...`);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw lastError;
      }
    }

    if (lastError) {
      throw lastError;
    }
  }

  private spawnPersistentChild(): Promise<void> {
    return new Promise((resolve, reject) => {
      const args = [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        // This headless protocol executes tools independently of Happy's
        // tool notifications. Use ACP for native pre-execution approvals.
        '--dangerously-skip-permissions',
      ];

      if (this.model) {
        args.push('--model', this.model);
      }

      if (this.conversationId) {
        args.push('--conversation', this.conversationId);
      }

      if (this.printTimeout) {
        args.push('--print-timeout', this.printTimeout);
      }

      args.push('--add-dir', this.cwd);

      this.log(`Spawning persistent agy: ${resolveAgyBin()} ${args.join(' ')}`);

      const child = this.spawnFn(resolveAgyBin(), args, {
        cwd: this.cwd,
        env: process.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      this.child = child;
      // A tool can finish between prompts. Keep its state with the child that
      // reported it, including while a cancelled or replaced child is exiting.
      const parser = new StreamJsonParser({
        conversationId: () => this.conversationId,
        onInit: event => this.currentTurn?.onInit?.(event),
        onResult: event => this.currentTurn?.onResult?.(event),
        onStepUpdate: (event, timingOnly) => this.currentTurn?.onStepUpdate?.(event, timingOnly),
        onMessage: message => {
          if (this.currentTurn) this.currentTurn.onMessage?.(message);
          else if (message.type === 'tool-result') this.emit(message);
        },
        log: this.log,
      });
      this.liveParsers.set(child, parser);
      let finished = false;
      let cancelling = false;
      let confirmStop: (() => void) | undefined;
      let stoppingCall: string | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let initialized = false;
      let startupBuffer = '';
      const originalId = this.requireOriginalConversation ? this.conversationId : undefined;

      child.stdout?.setEncoding('utf8');
      const receive = (chunk: string) => {
        if (this.child !== child || cancelling || finished) return;
        if (!initialized) {
          // Check for initial init or result event
          startupBuffer += chunk;
          const lines = startupBuffer.split('\n');
          startupBuffer = lines.pop()!;
          for (const [index, line] of lines.entries()) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const data = JSON.parse(trimmed);
              if (data.event === 'init') {
                initialized = true;
                if (originalId && data.conversation_id !== originalId) {
                  child.stdin?.end();
                  reject(new Error('AGY failed to load the saved conversation.'));
                  return;
                }
                const nativeModel = data.init?.model;
                if (this.model && typeof nativeModel === 'string' && nativeModel.trim()
                  && resolveAgyModelName(nativeModel, this.models) !== this.model) {
                  child.stdin?.end();
                  reject(new Error(`AGY stream-json reported model "${nativeModel}" instead of "${this.model}".`));
                  return;
                }
                if (data.conversation_id) {
                  this.setConversationId(data.conversation_id);
                  this.log(`Persistent agy initialized with conversation ID: ${data.conversation_id}`);
                }
                resolve();
                const remainder = [...lines.slice(index + 1), startupBuffer].join('\n');
                if (remainder) parser.feed(remainder);
                startupBuffer = '';
                return;
              } else if (data.event === 'result' && data.result?.status === 'ERROR') {
                initialized = true;
                reject(new Error(data.result.error || 'Startup failed'));
                return;
              }
            } catch {
              // Ignore non-JSON line during startup handshake
            }
          }
          return;
        }
        parser.feed(chunk);
      };
      child.stdout?.on('data', receive);

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (this.child !== child || finished) return;
        const text = chunk.trimEnd();
        if (text) {
          this.log(`[agy stderr] ${chunk.length} characters`);
          this.activeTurnStderr = (this.activeTurnStderr + chunk).slice(-8192);
        }
      });

      // Node 'exit' can precede the last data. 'close' can be held open
      // indefinitely by descendants. Only the owning generation may settle.
      const finish = (reason: 'eof' | 'close' | 'drained' | 'cancel-timeout' | 'error', cause?: Error) => {
        if (finished) return;
        clearTimeout(deadline);
        this.liveParsers.delete(child);
        if (this.child === child) {
          if (!cancelling) {
            if (!initialized && startupBuffer) receive('\n');
            parser.flush();
          }
          this.child = null;
          this.requestCancellation = undefined;
          let failure: Error = cause ?? new Error(`AGY stream ended (${reason})`);
          if (reason === 'cancel-timeout') {
            this.cancellationUnconfirmed = true;
            failure = new AgyTurnUnconfirmedError(undefined,
              '已请求取消，未能确认 AGY 进程退出。外部命令可能仍在运行，请先核对状态。未重试。');
            if (stoppingCall) this.notice(failure.message, stoppingCall);
          } else if (cancelling) {
            failure = new AgyTurnCancelledError();
            if (this.activeTurnReject || stoppingCall) this.notice('已确认 AGY 主进程退出。外部命令的结果仍需核对。', stoppingCall);
          }
          if (!initialized) reject(failure);
          this.activeTurnReject?.(failure);
        }
        parser.abandonTools(message => this.emit(message));
        if (confirmStop) {
          this.stopping = undefined;
          confirmStop();
        }
        finished = true;
        if (reason === 'eof' || reason === 'cancel-timeout' || reason === 'error') {
          child.stdin?.end();
          child.unref?.();
        }
        if (reason !== 'close') {
          child.stdout?.destroy?.();
          child.stderr?.destroy?.();
          if (reason !== 'eof') child.stdin?.destroy?.();
        }
      };

      child.stdin?.on('error', error => {
        if (this.child === child && !cancelling) this.activeTurnReject?.(error);
      });
      child.on('error', error => {
        if (!cancelling) finish('error', error);
      });
      child.stdout?.on('error', error => {
        if (!cancelling) finish('error', error);
      });
      child.stderr?.on('error', () => this.log('AGY stderr stream error'));
      child.stdout?.once('end', () => {
        if (!cancelling) finish('eof');
      });
      child.once('exit', () => {
        if (finished) return;
        if (cancelling || this.child !== child) finish('drained');
        else deadline = setTimeout(() => finish('drained'), 500);
      });
      child.once('close', () => finish('close'));
      this.requestCancellation = () => {
        if (this.child !== child || finished || cancelling) return;
        if (initialized) parser.flush();
        cancelling = true;
        this.stopping = new Promise<void>(resolve => { confirmStop = resolve; });
        stoppingCall = this.activeTurnReject ? undefined : parser.pendingCallId;
        if (this.activeTurnReject || stoppingCall) this.notice('已请求取消，正在等待 AGY 主进程退出。', stoppingCall);
        clearTimeout(deadline);
        if (child.exitCode != null || child.signalCode != null) {
          finish('drained');
          return;
        }
        deadline = setTimeout(() => finish('cancel-timeout'), 5000);
        deadline.unref?.();
        child.kill('SIGTERM');
      };
    });
  }

  private notice(text: string, callId?: string): void {
    this.emit({ type: 'event', name: 'agy-notice', payload: { text, callId } });
  }

  async cancel(_sessionId?: SessionId): Promise<void> {
    this.requestCancellation?.();
  }

  onMessage(handler: AgentMessageHandler): void {
    this.handlers.add(handler);
  }

  offMessage(handler: AgentMessageHandler): void {
    this.handlers.delete(handler);
  }

  idleProcessPID(): number | undefined {
    if (!this.isStartingChild && !this.isTurnRunning && !this.pendingModelRestart && !this.child?.killed) return this.child?.pid;
    return undefined;
  }

  /**
   * True when the persistent AGY subprocess has already exited cleanly (for
   * example after an idle abort or EOF) while no turn, restart, or unconfirmed
   * cancellation is active. In this state the runner still holds the saved
   * conversation ID and can safely sleep once process-group checks pass.
   */
  isIdleWithoutChild(): boolean {
    return !this.child
      && !this.isStartingChild
      && !this.isTurnRunning
      && !this.pendingModelRestart
      && !this.stopping
      && !this.cancellationUnconfirmed
      && !this.hasPendingTools();
  }

  isBusy(): boolean {
    return this.isTurnRunning || this.isStartingChild || this.pendingModelRestart || Boolean(this.stopping);
  }

  hasPendingTools(): boolean {
    return Array.from(this.liveParsers.values()).some(parser => parser.hasPendingTools);
  }

  /**
   * Reconcile unclosed tool markers against AGY's native transcript when the
   * backend is idle. AGY 1.6.x omits post-result `step_update` terminal frames
   * for background tasks that finish after the turn `result` has returned,
   * which would otherwise leave `hasPendingTools()` stuck true forever.
   * Only releases markers confirmed ended by native records; never fabricates
   * a successful tool result.
   */
  async reconcilePendingTools(brainDir?: string): Promise<number> {
    if (this.isBusy() || !this.child || !this.conversationId) return 0;
    const child = this.child;
    const parser = this.liveParsers.get(child);
    const conversationId = this.conversationId;
    const pendingSteps = parser?.pendingToolStepIndices ?? [];
    if (!parser || pendingSteps.length === 0) return 0;

    const ended = await findConfirmedEndedAgySteps(conversationId, pendingSteps, brainDir);
    if (ended.length === 0) return 0;
    if (this.isBusy() || this.child !== child || this.conversationId !== conversationId) return 0;
    const released = parser.releaseConfirmedEndedTools(ended);
    if (released > 0) {
      this.log(`Released ${released} pending tool marker(s) confirmed ended in AGY transcript`);
    }
    return released;
  }

  async hasSavedConversation(id: string): Promise<boolean> {
    return id === this.conversationId && await hasSavedAgyConversation(this.cwd, id);
  }

  async dispose(sleeping = false, release?: () => Promise<void>): Promise<void> {
    this.isDisposed = true;
    try {
      const child = this.child;
      if (!sleeping || child?.exitCode !== null || child.signalCode !== null) {
        await this.cancel();
        return;
      }
      const exited = async (ms: number) => {
        if (child.exitCode === null && child.signalCode === null) {
          await once(child, 'exit', { signal: AbortSignal.timeout(ms) }).catch(() => {});
        }
        return child.exitCode !== null || child.signalCode !== null;
      };
      child.stdin?.end();
      if (await exited(5000)) return;
      // The runner owns the pre-disposal identity and rechecks it before each signal.
      if (release) await release();
      else child.kill('SIGTERM');
      if (!await exited(1000)) throw Error('agy_sleep_exit_unconfirmed');
    } finally {
      this.handlers.clear();
      this.conversationIdListeners.clear();
    }
  }

  private emit(msg: AgentMessage): void {
    for (const handler of this.handlers) {
      try {
        handler(msg);
      } catch (err) {
        this.log(`Error in message handler: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}


export async function hasSavedAgyConversation(cwd: string, id: string): Promise<boolean> {
  if (!/^[a-f0-9-]{36}$/i.test(id)) return false;
  const { stdout } = await promisify(execFile)(resolveAgyBin(), ['conversations', 'list', '--limit', '0'], {
    cwd, timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.split('\n').some(line => line.trim().split(/\s+/, 1)[0] === id);
}

const AGY_TERMINAL_TRANSCRIPT_STATUSES = new Set(['DONE', 'ERROR', 'CANCELED', 'CANCELLED', 'FAILED']);
const AGY_UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const AGY_TRANSCRIPT_MAX_LINES = 100_000;

/**
 * Inspect AGY's native `transcript.jsonl` to find pending tool step indices
 * that have definitively finished (either a terminal GENERIC step status or a
 * matching `SYSTEM_MESSAGE` completion notification for `<cid>/task-<step>`).
 * Returns `[]` conservatively if the file is missing, unreadable, or ambiguous.
 */
export async function findConfirmedEndedAgySteps(
  conversationId: string,
  stepIndices: readonly number[],
  brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
): Promise<number[]> {
  if (!AGY_UUID_PATTERN.test(conversationId) || stepIndices.length === 0) return [];
  const wanted = new Set(stepIndices.filter(index => Number.isSafeInteger(index) && index >= 0));
  if (wanted.size === 0) return [];

  const transcriptPath = path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const endedByStep = new Map<number, boolean>();
  const finishedByMessage = new Set<number>();
  const escapedCid = conversationId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const finishedPattern = new RegExp(
    `sender=${escapedCid}/task-(\\d+)(?=[\\s]|$)[^\\n]*\\bcontent=Task id "${escapedCid}/task-\\1" finished(?: with result:)?`,
  );

  let stream: ReturnType<typeof createReadStream> | undefined;
  try {
    stream = createReadStream(transcriptPath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let seenLines = 0;
    for await (const line of rl) {
      if (++seenLines > AGY_TRANSCRIPT_MAX_LINES) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry: { step_index?: unknown; type?: unknown; status?: unknown; content?: unknown };
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (entry.type === 'GENERIC' && typeof entry.step_index === 'number' && wanted.has(entry.step_index)) {
        const status = typeof entry.status === 'string' ? entry.status.toUpperCase() : '';
        endedByStep.set(entry.step_index, AGY_TERMINAL_TRANSCRIPT_STATUSES.has(status));
      } else if (entry.type === 'SYSTEM_MESSAGE' && typeof entry.content === 'string') {
        const match = finishedPattern.exec(entry.content);
        if (match) {
          const taskStep = Number(match[1] ?? match[2]);
          if (wanted.has(taskStep)) finishedByMessage.add(taskStep);
        }
      }
    }
  } catch {
    return [];
  } finally {
    stream?.destroy();
  }

  return Array.from(wanted).filter(step => finishedByMessage.has(step) || endedByStep.get(step) === true);
}
