/**
 * Agy stream-json parser and protocol types
 *
 * agy CLI supports `--output-format stream-json`, which outputs newline-delimited JSON
 * (NDJSON) events during headless execution:
 *   - `init`: announces the conversation ID, tools, permission mode, and cwd.
 *   - `step_update`: stream events for responses, tool calls, tool results, thinking, and usage.
 *   - `result`: turn status ('SUCCESS' | 'ERROR' | 'CANCELED') with cumulative conversation duration and usage.
 *
 * This module provides a streaming NDJSON chunk parser that turns raw stdout bytes into
 * structured Happy AgentMessage events.
 */

import { createId } from '@paralleldrive/cuid2';
import type { AgentMessage } from '@/agent/core/AgentBackend';

export interface AgyInitEvent {
  event: 'init';
  conversation_id: string;
  init?: {
    cwd?: string;
    tools?: string[];
    permission_mode?: string;
    model?: string;
    [key: string]: unknown;
  };
}

export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface AgyStepUpdate {
  conversation_id?: string;
  step_index: number;
  state: 'ACTIVE' | 'DONE' | 'ERROR' | string;
  step_type:
    | 'user_input'
    | 'system_message'
    | 'checkpoint'
    | 'agent_response'
    | 'tool'
    | 'subagent'
    | 'reasoning'
    | 'process'
    | string;
  tool_name?: string;
  tool_info?: {
    name?: string;
    parameters?: Record<string, unknown>;
    output?: unknown;
    [key: string]: unknown;
  };
  text_delta?: string;
  duration_seconds?: number;
  usage?: AgyUsage;
  [key: string]: unknown;
}

export interface AgyStepUpdateEvent {
  event: 'step_update';
  step_update: AgyStepUpdate;
}

export interface AgyResult {
  conversation_id?: string;
  status: 'SUCCESS' | 'ERROR' | 'CANCELED' | string;
  finished_reason?: string;
  response?: string;
  error?: string;
  duration_seconds?: number;
  num_turns?: number;
  usage?: AgyUsage;
  [key: string]: unknown;
}

export interface AgyResultEvent {
  event: 'result';
  result: AgyResult;
}

export type AgyStreamEvent =
  | AgyInitEvent
  | AgyStepUpdateEvent
  | AgyResultEvent
  | { event: string; [key: string]: unknown };

export interface StreamJsonParserOptions {
  conversationId?: () => string | null;
  onInit?: (event: AgyInitEvent) => void;
  onStepUpdate?: (event: AgyStepUpdateEvent, timingOnly?: boolean) => void;
  onResult?: (event: AgyResultEvent) => void;
  onMessage?: (message: AgentMessage) => void;
  onRawLine?: (line: string) => void;
  log?: (msg: string) => void;
}

export class StreamJsonParser {
  private buffer = '';
  private readonly activeToolCalls = new Map<number, { callId: string; toolName: string; turn: number }>();
  private readonly finishedTools = new Map<number, number>();
  private turn = 0;
  private inputIndex?: number;

  constructor(private readonly options: StreamJsonParserOptions = {}) {}

  get hasPendingTools(): boolean {
    return this.activeToolCalls.size > 0;
  }

  get pendingToolStepIndices(): number[] {
    return Array.from(this.activeToolCalls.keys());
  }

  get pendingCallId(): string | undefined {
    return this.activeToolCalls.values().next().value?.callId;
  }

  beginTurn(): void {
    this.turn++;
    this.inputIndex = undefined;
  }

  /** Clear orphaned tool entries from earlier turns once a newer turn settles cleanly. */
  clearPriorTurnTools(): void {
    for (const [index, entry] of this.activeToolCalls) {
      if (entry.turn < this.turn) {
        this.activeToolCalls.delete(index);
      }
    }
  }

  /**
   * Release pending tool markers that native conversation records have confirmed
   * are no longer running (e.g. after AGY 1.6.x omits late post-result step_update
   * frames). Never emits a fabricated tool-result so the original partial/error
   * outcome stays intact.
   */
  releaseConfirmedEndedTools(stepIndices: Iterable<number>): number {
    let released = 0;
    for (const index of stepIndices) {
      const entry = this.activeToolCalls.get(index);
      if (!entry) continue;
      this.activeToolCalls.delete(index);
      this.finishedTools.set(index, entry.turn);
      released++;
    }
    return released;
  }

  // This ends UI tracking only. Never count transport loss as a native result.
  abandonTools(emit: (message: AgentMessage) => void): void {
    for (const { callId, toolName } of this.activeToolCalls.values()) {
      emit({ type: 'tool-result', callId, toolName, isError: true,
        result: 'AGY 跟踪已中断，工具结果未确认。请先核对外部执行状态。' });
    }
    this.activeToolCalls.clear();
  }

  feed(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    // The last element is either an incomplete line or an empty string after a trailing newline.
    this.buffer = lines.pop() ?? '';

    for (const line of lines) {
      this.parseLine(line);
    }
  }

  flush(): void {
    if (this.buffer.trim().length > 0) {
      const line = this.buffer;
      this.buffer = '';
      this.parseLine(line);
    }
  }

  private parseLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    this.options.onRawLine?.(trimmed);

    let parsed: any;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Non-JSON line from agy (e.g. debug log or banner before JSON begins)
      this.options.log?.(`non-json stdout (${trimmed.length} characters)`);
      return;
    }

    if (!parsed || typeof parsed !== 'object' || typeof parsed.event !== 'string') {
      return;
    }

    const event = parsed as AgyStreamEvent;

    switch (event.event) {
      case 'init': {
        const initEv = event as AgyInitEvent;
        this.options.onInit?.(initEv);
        break;
      }
      case 'step_update': {
        const stepEv = event as AgyStepUpdateEvent;
        const step = stepEv.step_update;
        const conversation = this.options.conversationId?.();
        if (!step || (conversation && step.conversation_id && step.conversation_id !== conversation)) break;
        if (step.step_type === 'user_input') this.inputIndex = step.step_index;
        if (step.step_type === 'tool') {
          const index = step.step_index;
          const active = this.activeToolCalls.get(index);
          if (!Number.isSafeInteger(index)) break;
          const owner = this.finishedTools.get(index);
          if (owner !== undefined || (active && step.state === 'ACTIVE')) {
            // Timing must still exclude repeated activity on the same native step.
            if ((owner ?? active?.turn) === this.turn) this.options.onStepUpdate?.(stepEv, true);
            break;
          }
          if (!active && this.inputIndex !== undefined && index < this.inputIndex) break;
          if (active && active.turn !== this.turn) {
            this.handleTool(step);
            break;
          }
        }
        this.options.onStepUpdate?.(stepEv);
        this.handleStepUpdate(step);
        break;
      }
      case 'result': {
        const resultEv = event as AgyResultEvent;
        this.options.onResult?.(resultEv);
        this.handleResult(resultEv.result);
        break;
      }
      default: {
        this.options.log?.(`unknown stream-json event: ${event.event}`);
        break;
      }
    }
  }

  private handleStepUpdate(step: AgyStepUpdate): void {
    if (!step) return;

    if (step.usage) {
      this.options.onMessage?.({
        type: 'token-count',
        ...step.usage,
        agy_usage_scope: 'step',
        agy_step_index: step.step_index,
        agy_step_type: step.step_type,
        agy_step_state: step.state,
        ...(step.duration_seconds !== undefined ? { duration_seconds: step.duration_seconds } : {}),
      });
    }

    const stepType = step.step_type;

    if (stepType === 'agent_response') {
      if (step.text_delta) {
        this.options.onMessage?.({
          type: 'model-output',
          textDelta: step.text_delta,
        });
      }
    } else if (stepType === 'reasoning' || stepType === 'process') {
      if (step.text_delta) {
        this.options.onMessage?.({
          type: 'event',
          name: 'thinking',
          payload: {
            text: step.text_delta,
            streaming: true,
          },
        });
      }
    } else if (stepType === 'tool') {
      this.handleTool(step);
    }
  }

  private handleTool(step: AgyStepUpdate): void {
    const index = step.step_index;
    const terminal = ['DONE', 'ERROR', 'CANCELED', 'CANCELLED', 'FAILED'].includes(step.state);
    if (!terminal && step.state !== 'ACTIVE') return;
    const info = step.tool_info;
    let call = this.activeToolCalls.get(index);
    if (!call) {
      // Step indices are local to an AGY conversation. Never reuse one as a wire ID.
      call = { callId: createId(), toolName: step.tool_name || info?.name || 'tool', turn: this.turn };
      this.activeToolCalls.set(index, call);
      this.options.onMessage?.({ type: 'tool-call', callId: call.callId, toolName: call.toolName,
        args: info?.parameters || {}, ...(terminal ? { alreadyFinished: true } : {}) });
    }
    if (!terminal) return;
    this.activeToolCalls.delete(index);
    this.finishedTools.set(index, call.turn);
    // AGY 1.5.30 reports run_command as DONE even for nonzero exit codes.
    // Read only its header, never search the command's own output.
    const header = typeof info?.output === 'string' && /^Command exited with code (-?\d+)\.(?:\r?\n|$)/.exec(info.output);
    const code = info?.exit_code ?? info?.exitCode ?? (header ? Number(header[1]) : undefined);
    const failed = step.state !== 'DONE' || !!info?.error ||
      (call.toolName === 'run_command' && typeof code === 'number' && code !== 0);
    this.options.onMessage?.({ type: 'tool-result', callId: call.callId, toolName: call.toolName,
      result: info?.output ?? (failed ? 'AGY 工具失败或已取消。' : ''), ...(failed ? { isError: true } : {}) });
  }

  private handleResult(result: AgyResult): void {
    if (!result) return;

    if (result.usage) {
      this.options.onMessage?.({
        type: 'token-count',
        ...result.usage,
        agy_usage_scope: 'session',
        ...(result.duration_seconds !== undefined ? { duration_seconds: result.duration_seconds } : {}),
      });
    }

    // Note: an ERROR result is surfaced through onResult -> turn rejection ->
    // AgyBackend.sendPrompt catch, which emits the single user-visible error
    // status. Emitting another one here would duplicate the chat message.
  }
}
