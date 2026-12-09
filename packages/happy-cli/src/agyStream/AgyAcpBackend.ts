import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ContentBlock, PromptResponse, SessionConfigOption } from '@agentclientprotocol/sdk';

import { AcpBackend, type AcpPermissionHandler } from '@/agent/acp/AcpBackend';
import { extractConfigOptionsFromPayload, flattenConfigSelectOptions, type AcpSessionConfigSnapshot } from '@/agent/acp/sessionConfigMetadata';
import type { AgentMessageHandler } from '@/agent/core/AgentBackend';
import { DefaultTransport } from '@/agent/transport';
import type { PermissionMode } from '@/api/types';
import { sanitizeSessionEnvironment } from '@/daemon/sessionEnvironment';
import type { PendingAttachment } from '@/utils/MessageQueue2';
import { hasSavedAgyConversation } from './AgyBackend';
import { resolveAgyBin } from './constants';
import { detectSupportedImageType } from './imageInput';
import { bypassesAgyApprovals, nativeAgyPermissionMode } from './permissionModes';
import { AgyTurnCancelledError } from './types';

class AgyAcpTransport extends DefaultTransport {
  turnEndOnPromptResponse(): boolean { return true; }
}

export class AgyAcpUnconfirmedError extends Error {
  constructor(cause?: unknown) {
    super('AGY lost confirmation of the ACP turn. The input was not retried.', { cause });
  }
}

const cancelGraceMs = 3000;
const bypassFlag = '--dangerously-skip-permissions';
// Only versions with an integrated approval and resume acceptance run are
// eligible for automatic routing. Explicit ACP still probes the subcommand.
export async function supportsDefaultAgyAcp(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await promisify(execFile)(resolveAgyBin(), ['--version'], {
      cwd, env: sanitizeSessionEnvironment(), timeout: 5000, maxBuffer: 64 * 1024,
    });
    return stdout.trim() === '1.5.27';
  } catch {
    return false;
  }
}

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
};

export class AgyAcpBackend {
  private backend?: AcpBackend;
  private processBypassesApprovals = false;
  private active?: Promise<PromptResponse>;
  private unconfirmed = false;
  private id?: string;
  private configOptions: SessionConfigOption[] = [];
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
  get config(): AcpSessionConfigSnapshot { return { configOptions: this.configOptions }; }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  setModelSelection(model?: string, effort?: string | null): void {
    this.model = model && model !== 'default' ? model : undefined;
    this.effort = effort;
  }

  private async select(category: 'mode' | 'model' | 'thought_level', requested: string): Promise<void> {
    const selector = this.configOptions.find(option => option.type === 'select'
      && (option.category === category || (!option.category && option.id === category)));
    const normalized = requested.toLowerCase();
    const choices = selector?.type === 'select' ? flattenConfigSelectOptions(selector.options) : [];
    const matches = (value: string) => choices.find(option =>
      option.code.toLowerCase() === value || option.value.toLowerCase() === value);
    const alias = category === 'thought_level' && (normalized === 'xhigh' ? 'extra' : normalized === 'extra' ? 'xhigh' : undefined);
    const selection = matches(normalized) ?? (alias ? matches(alias) : undefined);
    if (!selection || selector?.type !== 'select') throw new Error(`AGY ACP does not offer ${category} "${requested}".`);
    if (selector.currentValue === selection.code) return;
    const accepted = await withDeadline(
      this.backend!.setSessionConfigOption(selector.id, selection.code, true), 10_000,
      `AGY did not confirm the ACP ${category} change.`,
    );
    if (!accepted) throw new Error(`AGY did not accept ACP ${category} "${requested}".`);
  }

  async startSession(): Promise<void> {
    if (this.unconfirmed) throw new AgyAcpUnconfirmedError();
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
      const { stdout, stderr } = await promisify(execFile)(command, ['acp', '--help'], {
        cwd: this.options.cwd, env, timeout: 5000, maxBuffer: 64 * 1024,
      });
      const help = stdout + '\n' + stderr;
      if (!/^Usage:\s+agy acp\b/m.test(help)) {
        throw new Error('The installed AGY CLI does not advertise the ACP subcommand.');
      }
      if (bypass && !/^\s+--dangerously-skip-permissions\b/m.test(help)) {
        throw new Error(`The installed AGY ACP does not advertise ${bypassFlag}.`);
      }
      const args = ['acp', '--disable-telemetry'];
      if (bypass) args.push(bypassFlag);
      const backend = new AcpBackend({
        agentName: 'Antigravity',
        command,
        args,
        cwd: this.options.cwd,
        spawnEnv: env,
        resumeSessionId: this.id,
        startupAttempts: 1,
        strictPermissions: true,
        transportHandler: new AgyAcpTransport('Antigravity'),
        permissionHandler: {
          handleToolCall: async (id, name, input) => {
            const result = await this.options.permissionHandler.handleToolCall(id, name, input);
            // Approval scoped to a Happy turn must never persist a native permission rule.
            return result.decision === 'approved_for_session' ? { decision: 'approved' } : result;
          },
        },
      });
      this.backend = backend;
      this.processBypassesApprovals = bypass;
      backend.onMessage(message => {
        if (message.type === 'event' && message.name === 'config_options_update') {
          this.configOptions = extractConfigOptionsFromPayload(message.payload) ?? this.configOptions;
        }
        for (const listener of this.listeners) listener(message);
      });
      try {
        const started = await backend.startSession();
        this.id = started.providerSessionId;
        const effort = this.configOptions.find(option => option.type === 'select'
          && (option.id === 'thought_level' || option.category === 'thought_level'));
        this.defaultEffort = effort?.type === 'select' ? effort.currentValue : undefined;
      } catch (error) {
        await this.dispose();
        throw error;
      }
    }
    await this.select('mode', mode);
    // Existing Happy catalogs can advertise a combined Gemini model and effort.
    const variant = this.model?.match(/^(.+?)(?: \((low|medium|high|xhigh|extra|max)\)|-(low|medium|high|xhigh|extra|max))$/i);
    const requestedEffort = variant?.[2] ?? variant?.[3] ?? this.effort;
    if (this.model) await this.select('model', variant?.[1] ?? this.model);
    const effort = requestedEffort === null ? this.defaultEffort : requestedEffort;
    if (effort) await this.select('thought_level', effort);
    this.appliedPermissionMode = permissionMode;
  }

  async sendTurn(text: string, attachments: readonly PendingAttachment[], markDelivered: () => void): Promise<void> {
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
    const active = backend.sendPromptContent(prompt);
    this.active = active;
    let result: PromptResponse;
    try {
      result = await active;
    } catch (error) {
      this.unconfirmed = true;
      throw new AgyAcpUnconfirmedError(error);
    } finally {
      this.active = undefined;
    }
    if (this.unconfirmed) throw new AgyAcpUnconfirmedError();
    if (result.stopReason === 'cancelled') throw new AgyTurnCancelledError();
    if (result.usage) {
      const usage = result.usage;
      for (const listener of this.listeners) listener({
        type: 'token-count', input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
        total_tokens: usage.totalTokens, cache_read_tokens: usage.cachedReadTokens,
      });
    }
    if (result.stopReason !== 'end_turn') throw new Error(`AGY ACP ended with ${result.stopReason}.`);
  }

  async cancel(): Promise<void> {
    const active = this.active;
    if (!active || !this.backend || !this.id) return;
    try {
      await withDeadline(Promise.all([this.backend.cancel(this.id), active]), cancelGraceMs, 'AGY ACP did not confirm cancellation.');
    } catch (error) {
      this.unconfirmed = true;
      await this.dispose();
      throw new AgyAcpUnconfirmedError(error);
    }
  }

  idleProcessPID(): number | undefined { return this.unconfirmed ? undefined : this.backend?.idleProcessPID(); }
  hasPendingTools(): boolean { return this.idleProcessPID() === undefined; }

  async hasSavedConversation(id: string): Promise<boolean> {
    return this.id === id && await hasSavedAgyConversation(this.options.cwd, id);
  }

  async reset(): Promise<void> {
    await this.dispose();
    this.id = undefined;
    this.configOptions = [];
  }

  async dispose(sleeping = false): Promise<void> {
    const backend = this.backend;
    this.backend = undefined;
    this.appliedPermissionMode = undefined;
    await backend?.dispose(sleeping);
  }
}
