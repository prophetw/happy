import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ContentBlock, PromptResponse, SessionConfigOption, SessionUpdate } from '@agentclientprotocol/sdk';
import { redact } from 'happy-agent/automation';
import { agyDispatchVariant } from '@slopus/happy-wire';

import { AcpBackend, type AcpPermissionHandler } from '@/agent/acp/AcpBackend';
import { extractConfigOptionsFromPayload, flattenConfigSelectOptions, type AcpSessionConfigSnapshot } from '@/agent/acp/sessionConfigMetadata';
import type { AgentMessageHandler } from '@/agent/core/AgentBackend';
import { DefaultTransport } from '@/agent/transport';
import type { PermissionMode } from '@/api/types';
import type { DotSteerRequest, SteerOutcome } from '@/api/dotSteer';
import { sanitizeSessionEnvironment } from '@/daemon/sessionEnvironment';
import type { PendingAttachment } from '@/utils/MessageQueue2';
import { AgyCompatibilityError, requireAgyAcp, supportsAgyHandoff } from './engine';
import { resolveAgyBin } from './constants';
import { detectSupportedImageType } from './imageInput';
import { bypassesAgyApprovals, nativeAgyPermissionMode } from './permissionModes';
import { AgyTurnCancelledError, AgyTurnError, AgyTurnUnconfirmedError } from './types';
import { AgyPromptTurn, isAgyRpcError } from './AgyPromptTurn';

class AgyAcpTransport extends DefaultTransport {
  turnEndOnPromptResponse(): boolean { return true; }

  // The installed ACP schema strips AGY's messageId extension. Preserve it
  // through the standard _meta field so late text stays with its own stream.
  filterStdoutLine(line: string): string | null {
    const filtered = super.filterStdoutLine(line);
    if (!filtered?.includes('"messageId"')) return filtered;
    const frame = JSON.parse(filtered);
    const update = frame.params?.update;
    if (frame.method !== 'session/update' || update?.sessionUpdate !== 'agent_message_chunk'
      || typeof update.messageId !== 'string') return filtered;
    update._meta = { ...update._meta, 'happy/messageId': update.messageId };
    return JSON.stringify(frame);
  }
}

// AGY 1.5.27 sent this exact standalone chunk before end_turn. Keep the
// original frame boundary; matching flattened text could catch quoted errors.
const terminalWarning = '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n';

type LiveTurn = { output: boolean; warning?: string; prompts?: AgyPromptTurn };

const cancelGraceMs = 3000;
const bypassFlag = '--dangerously-skip-permissions';
function withDeadline<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
}

type Options = {
  cwd: string;
  conversationId?: string;
  permissionMode: PermissionMode;
  permissionHandler: AcpPermissionHandler;
  model?: string;
  effort?: string | null;
  deliverSocket?: string;
  happyMcp?: { command: string; args: string[] };
};

export class AgyAcpBackend {
  private backend?: AcpBackend;
  private processBypassesApprovals = false;
  private active?: Promise<PromptResponse>;
  private supportsHandoff = false;
  private unconfirmed = false;
  private liveTurn?: LiveTurn;
  private id?: string;
  private configOptions?: SessionConfigOption[];
  private listeners = new Set<AgentMessageHandler>();
  private model?: string;
  private effort?: string | null;
  private defaultEffort?: string;
  private permissionMode: PermissionMode;
  private appliedPermissionMode?: PermissionMode;

  constructor(private readonly options: Options) {
    this.id = options.conversationId;
    this.permissionMode = options.permissionMode;
    this.setModelSelection(options.model, options.effort);
  }

  onMessage(handler: AgentMessageHandler): void { this.listeners.add(handler); }
  offMessage(handler: AgentMessageHandler): void { this.listeners.delete(handler); }
  getConversationId(): string | null { return this.id ?? null; }
  get supportsSteering(): boolean { return this.supportsHandoff; }

  steer(input: DotSteerRequest): Promise<SteerOutcome> {
    return this.liveTurn?.prompts?.steer(input) ?? Promise.resolve('steer_target_changed');
  }
  get config(): AcpSessionConfigSnapshot {
    // AGY versions can use the category name as the option ID and omit the
    // category. Publish the same selectors we use to apply the configuration.
    return { configOptions: this.configOptions?.map(option => option.category ? option : { ...option, category: option.id }) };
  }

  private emit(message: Parameters<AgentMessageHandler>[0]): void {
    for (const listener of this.listeners) listener(message);
  }

  private handleTurnUpdate(update: SessionUpdate): boolean {
    const turn = this.liveTurn;
    if (!turn) return false;
    if (update.sessionUpdate === 'usage_update') {
      const { used, size } = update;
      if (Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(size) && size > 0) {
        this.emit({ type: 'event', name: 'agy_context_usage', payload: { used, size } });
      }
      return true;
    }
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
      const { text } = update.content;
      if (text === terminalWarning && !turn.warning) {
        turn.warning = text;
        return true;
      }
      if (!text.trim()) return Boolean(turn.warning);
      this.releaseWarning(turn);
      // The shared ACP mapper treats these chunks as thought, not visible output.
      if (!/^\*\*[^*]+\*\*\n/.test(text)) turn.output = true;
    } else if (update.sessionUpdate === 'tool_call') {
      turn.prompts?.observeToolStart();
      this.releaseWarning(turn);
    } else if (update.sessionUpdate === 'tool_call_update'
      || update.sessionUpdate === 'agent_thought_chunk') {
      this.releaseWarning(turn);
    }
    return false;
  }

  private releaseWarning(turn: LiveTurn): void {
    if (!turn.warning) return;
    this.emit({ type: 'model-output', textDelta: turn.warning });
    turn.warning = undefined;
    turn.output = true;
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  setModelSelection(model?: string, effort?: string | null): void {
    this.model = model && model !== 'default' ? model : undefined;
    this.effort = effort;
  }

  private selector(category: 'mode' | 'model' | 'thought_level') {
    return this.configOptions?.find(option => option.type === 'select'
      && (option.category === category || (!option.category && option.id === category)));
  }

  private async select(category: 'mode' | 'model' | 'thought_level', requested: string): Promise<void> {
    const selector = this.selector(category);
    const normalized = requested.toLowerCase();
    const choices = selector?.type === 'select' ? flattenConfigSelectOptions(selector.options) : [];
    const matches = (value: string) => choices.find(option =>
      option.code.toLowerCase() === value || option.value.toLowerCase() === value);
    const alias = category === 'thought_level' && (normalized === 'xhigh' ? 'extra' : normalized === 'extra' ? 'xhigh' : undefined);
    const selection = matches(normalized) ?? (alias ? matches(alias) : undefined);
    if (!selection || selector?.type !== 'select') {
      const code = category === 'mode' ? 'AGY_ACP_MODE_UNAVAILABLE'
        : category === 'model' ? 'AGY_ACP_MODEL_UNAVAILABLE' : 'AGY_ACP_EFFORT_UNAVAILABLE';
      throw new AgyCompatibilityError(code, `AGY ACP does not offer the requested ${category}.`);
    }
    if (selector.currentValue === selection.code) return;
    const accepted = await withDeadline(
      this.backend!.setSessionConfigOption(selector.id, selection.code, true), 10_000,
      `AGY did not confirm the ACP ${category} change.`,
    );
    if (!accepted) throw new Error(`AGY did not accept ACP ${category} "${requested}".`);
  }

  async startSession(): Promise<void> {
    if (this.unconfirmed) throw new AgyTurnUnconfirmedError();
    const permissionMode = this.permissionMode;
    const mode = nativeAgyPermissionMode(permissionMode);
    if (!mode || process.env.HAPPY_TASK_RESTRICTION) {
      throw new Error(`AGY ACP cannot enforce permission mode "${this.permissionMode}" for this launch.`);
    }
    const bypass = bypassesAgyApprovals(permissionMode);
    this.appliedPermissionMode = undefined;
    if (this.backend && !this.backend.isProcessAlive()) await this.dispose();
    if (this.backend && this.processBypassesApprovals !== bypass) {
      if (this.active || !this.backend.idleProcessPID()) {
        throw new Error('AGY ACP must finish the current tool calls before changing approval mode.');
      }
      // The bypass flag is process-wide. Load the same native session in a new
      // process before delivering a prompt under the changed permission mode.
      await this.dispose(true);
    }
    if (!this.backend) {
      const command = resolveAgyBin();
      const env = {
        ...sanitizeSessionEnvironment(),
        // Detached descendants must remain visible to the existing idle-sleep fence.
        HAPPY_TASK_ID: process.env.HAPPY_TASK_ID,
        HAPPY_TASK_ROOT: process.env.HAPPY_TASK_ROOT,
        HAPPY_TASK_TITLE: process.env.HAPPY_TASK_TITLE,
        HAPPY_SESSION_SLEEP_GENERATION: process.env.HAPPY_SESSION_SLEEP_GENERATION,
      };
      const spawnEnv = this.options.deliverSocket
        ? { ...env, HAPPY_DELIVER_SOCKET: this.options.deliverSocket }
        : env;
      const { stdout, stderr } = await promisify(execFile)(command, ['acp', '--help'], {
        cwd: this.options.cwd, env, timeout: 5000, maxBuffer: 64 * 1024,
      });
      const help = stdout + '\n' + stderr;
      if (!/^Usage:\s+agy acp\b/m.test(help)) {
        throw new AgyCompatibilityError('AGY_ACP_UNAVAILABLE', 'The installed AGY CLI does not advertise the ACP subcommand.');
      }
      if (bypass && !/^\s+--dangerously-skip-permissions\b/m.test(help)) {
        throw new AgyCompatibilityError('AGY_ACP_BYPASS_UNAVAILABLE', `The installed AGY ACP does not advertise ${bypassFlag}.`);
      }
      const args = ['acp', '--disable-telemetry'];
      if (bypass) args.push(bypassFlag);
      const backend = new AcpBackend({
        agentName: 'Antigravity',
        command,
        args,
        cwd: this.options.cwd,
        spawnEnv,
        resumeSessionId: this.id,
        mcpServers: this.options.happyMcp ? { happy: this.options.happyMcp } : undefined,
        startupAttempts: 1,
        strictPermissions: true,
        validateAgent: requireAgyAcp,
        onLiveSessionUpdate: update => this.handleTurnUpdate(update),
        transportHandler: new AgyAcpTransport('Antigravity'),
        permissionHandler: {
          handleToolCall: async (id, name, input) => {
            const result = await this.options.permissionHandler.handleToolCall(id, name, input);
            // Approval scoped to a Happy turn must never persist a native permission rule.
            return result.decision === 'approved_for_session' ? { decision: 'approved' } : result;
          },
        },
      });
      this.configOptions = undefined;
      this.backend = backend;
      this.processBypassesApprovals = bypass;
      backend.onMessage(message => {
        if (message.type === 'event' && message.name === 'config_options_update') {
          this.configOptions = extractConfigOptionsFromPayload(message.payload) ?? this.configOptions;
        }
        this.emit(message);
      });
      try {
        const started = await backend.startSession();
        this.supportsHandoff = supportsAgyHandoff(started.agentVersion) && started.supportsResume;
        this.id = started.providerSessionId;
        const effort = this.selector('thought_level');
        this.defaultEffort = effort?.type === 'select' ? effort.currentValue : undefined;
      } catch (error) {
        await this.dispose();
        throw error;
      }
    }
    await this.select('mode', mode);
    // Existing Happy catalogs can advertise a combined Gemini model and effort.
    const variant = this.model?.match(/^(.+?)(?: \((low|medium|high|xhigh|extra|max)\)|-(low|medium|high|xhigh|extra|max))$/i);
    const priorModel = this.selector('model');
    const previousModel = priorModel?.type === 'select' ? priorModel.currentValue : undefined;
    let requestedEffort = this.effort;
    let embeddedEffort: string | undefined;
    if (this.model) {
      const isExactModel = priorModel?.type === 'select' && flattenConfigSelectOptions(priorModel.options).some(
        option => [option.code, option.value].some(value => value.toLowerCase() === this.model!.toLowerCase()),
      );
      await this.select('model', isExactModel ? this.model : variant?.[1] ?? this.model);
      if (!isExactModel && variant) requestedEffort = variant[2] ?? variant[3];
      if (isExactModel) embeddedEffort = agyDispatchVariant(this.model).effort;
    }
    const effortSelector = this.selector('thought_level');
    const activeModel = this.selector('model');
    if (activeModel?.type === 'select' && activeModel.currentValue !== previousModel) {
      this.defaultEffort = effortSelector?.type === 'select' ? effortSelector.currentValue : undefined;
    }
    const effort = requestedEffort === null && effortSelector ? this.defaultEffort : requestedEffort;
    // A combined ACP model can already encode the only level and expose no separate selector.
    if (effort && (effortSelector || effort !== embeddedEffort)) await this.select('thought_level', effort);
    this.appliedPermissionMode = permissionMode;
  }

  async sendTurn(text: string, attachments: readonly PendingAttachment[], markDelivered: () => void,
    target?: { seq: number; turnID: string }): Promise<void> {
    const backend = this.backend;
    if (!backend || !this.id || this.active || this.unconfirmed
      || this.appliedPermissionMode !== this.permissionMode) {
      throw new Error('AGY ACP is not ready to accept an input.');
    }
    const prompt: ContentBlock[] = text.trim() ? [{ type: 'text', text }] : [];
    for (const attachment of attachments) {
      const type = detectSupportedImageType(attachment.data);
      if (!type || !backend.supportsImages()) throw new Error('AGY ACP cannot accept this image attachment.');
      prompt.push({ type: 'image', mimeType: type.mimeType, data: Buffer.from(attachment.data).toString('base64') });
    }
    if (!prompt.length) throw new Error('AGY ACP input is empty.');

    // The cursor is written immediately before native handoff. Never resubmit this input
    // after a transport failure, since the provider might already have executed a tool.
    markDelivered();
    const turn: LiveTurn = { output: false };
    this.liveTurn = turn;
    const active = target && this.supportsHandoff ? backend.runPromptTurn(send => {
      turn.prompts = new AgyPromptTurn(target, send, () => backend.hasActiveTools());
      return turn.prompts.start(prompt);
    }) : backend.sendPromptContent(prompt);
    this.active = active;
    let result: PromptResponse;
    try {
      result = await active;
    } catch (error) {
      // The installed ACP SDK rejects a matching JSON-RPC error response
      // with the plain error object. Transport and process errors are Error instances.
      if (!this.unconfirmed && isAgyRpcError(error)) {
        const data = 'data' in error && error.data && typeof error.data === 'object' && !Array.isArray(error.data)
          ? error.data as Record<string, unknown> : {};
        const envelope = JSON.stringify({ code: error.code, message: error.message,
          ...(typeof error.statusCode === 'number' ? { statusCode: error.statusCode } : {}),
          ...(Object.keys(data).length ? { data } : {}) });
        throw new AgyTurnError(redact(envelope), 'agyNativeError');
      }
      this.unconfirmed = true;
      throw new AgyTurnUnconfirmedError();
    } finally {
      this.active = undefined;
      this.liveTurn = undefined;
    }
    if (this.unconfirmed) throw new AgyTurnUnconfirmedError();
    if (result.stopReason === 'cancelled') throw new AgyTurnCancelledError();
    if (result.usage) {
      const usage = result.usage;
      this.emit({
        type: 'token-count', input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
        total_tokens: usage.totalTokens, cache_read_tokens: usage.cachedReadTokens,
        agy_usage_scope: 'acp_turn',
      });
    }
    if (result.stopReason === 'end_turn' && turn.warning) {
      throw new AgyTurnError(turn.warning.trim(), 'agyNativeNotFound', turn.output ? 'partial' : 'failed');
    }
    if (result.stopReason === 'max_tokens' || result.stopReason === 'max_turn_requests') {
      throw new AgyTurnError(`AGY ACP ended with ${result.stopReason}.`, 'agyNativeLimit', turn.output ? 'partial' : 'failed');
    }
    if (result.stopReason === 'refusal') throw new AgyTurnError('AGY ACP refused the input.', 'agyNativeRefusal');
    if (result.stopReason !== 'end_turn') {
      this.unconfirmed = true;
      throw new AgyTurnUnconfirmedError();
    }
  }

  async cancel(): Promise<void> {
    const active = this.active;
    if (!active || !this.backend || !this.id) return;
    this.liveTurn?.prompts?.close();
    try {
      await withDeadline(Promise.all([this.backend.cancel(this.id), active.catch(() => undefined)]), cancelGraceMs, 'AGY ACP did not confirm cancellation.');
    } catch {
      this.unconfirmed = true;
      await this.dispose();
      throw new AgyTurnUnconfirmedError();
    }
  }

  idleProcessPID(): number | undefined { return this.unconfirmed ? undefined : this.backend?.idleProcessPID(); }
  isIdleWithoutChild(): boolean { return !this.backend && !this.active && !this.unconfirmed; }
  isBusy(): boolean { return Boolean(this.active) || this.unconfirmed; }
  hasPendingTools(): boolean { return !this.isIdleWithoutChild() && this.idleProcessPID() === undefined; }

  async hasSavedConversation(id: string): Promise<boolean> {
    if (this.id !== id || !/^[a-f0-9-]{36}$/i.test(id)) return false;
    const { stdout } = await promisify(execFile)(resolveAgyBin(), ['conversations', 'list', '--limit', '0'], {
      cwd: this.options.cwd, env: sanitizeSessionEnvironment(), timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.split('\n').some(line => line.trim().split(/\s+/, 1)[0] === id);
  }

  async reset(): Promise<void> {
    await this.dispose();
    this.id = undefined;
    this.configOptions = undefined;
  }

  async dispose(sleeping = false): Promise<void> {
    const backend = this.backend;
    this.liveTurn?.prompts?.close();
    this.supportsHandoff = false;
    this.backend = undefined;
    this.appliedPermissionMode = undefined;
    await backend?.dispose(sleeping);
  }
}
