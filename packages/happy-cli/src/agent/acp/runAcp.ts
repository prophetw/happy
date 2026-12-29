import { startImageDelivery } from '@/commands/deliver';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import type { Session as ApiSession } from '@/api/types';
import type { AgentMessage } from '@/agent/core';
import { AcpBackend, USER_CANCELLED_DETAIL, type AcpPermissionHandler } from './AcpBackend';
import { DefaultTransport, type TransportHandler } from '@/agent/transport';
import { AcpSessionManager } from './AcpSessionManager';
import { classifyExecutorServiceError, defaultCodeBuddyEffort, type ExecutorFailure, type SessionEnvelope } from '@slopus/happy-wire';
import { logger } from '@/ui/logger';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';
import { Credentials, readSettings } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { backendIdleSleep, createTaskIdleSleep, taskWakeAfterSeq } from '@/daemon/taskIdleSleep';
import { releaseOwnProcessTree, snapshotOwnedDescendants, taskBackendIdle } from '@/codex/taskSleepProcesses';
import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { decodeBase64, encodeBase64 } from '@/api/encryption';
import { ensureSessionDeliveryCursor, readSessionDeliveryCursor } from '@/claude/sessionDeliveryCursor';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import {
  activateManualWakePresence,
  applyManualSleepMetadata,
  applyManualWakeMetadata,
  FRESH_CONTEXT_WAKE_NOTICE,
  registerSleepSessionHandler,
  sleepPolicyReasonMessage,
} from '@/daemon/registerSleepSessionHandler';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { projectPath } from '@/projectPath';
import { BasePermissionHandler, type PermissionResult } from '@/utils/BasePermissionHandler';
import { connectionState } from '@/utils/serverConnectionErrors';
import { wrapHappySystem } from '@/utils/happySystemBlock';
import {
  codeBuddyNativeEfforts,
  extractConfigOptionsFromPayload,
  extractCurrentModeIdFromPayload,
  extractModeStateFromPayload,
  extractModelStateFromPayload,
  mergeAcpSessionConfigIntoMetadata,
} from './sessionConfigMetadata';
import type { SessionConfigOption, SessionModeState, SessionModelState } from '@agentclientprotocol/sdk';

const TURN_TIMEOUT_MS = 5 * 60 * 1000;
const CANCEL_CONFIRMATION_TIMEOUT_MS = 10_000;

/**
 * Instruction for the agent to title the session itself, the way Claude Code
 * does: the model reads the conversation and calls the `change_title` tool
 * exposed by Happy's injected MCP server (dsh's model-facing name for it is
 * `mcp__happy__change_title`; the naming may differ per agent, so the
 * instruction describes the tool rather than hard-coding one spelling).
 * Codex and Gemini append the same instruction to their first prompt.
 */
const CHANGE_TITLE_INSTRUCTION = [
  'Based on this conversation, call the change_title tool from the happy MCP server',
  'to set a short chat session title that represents the current task.',
  'If the chat idea changes dramatically, call this tool again to update the title.',
].join(' ');

/**
 * Rejection marker for turns ended by the user's stop action. The runner
 * reports the turn as cancelled (without an error message) and keeps waiting
 * for the next user message.
 */
class TurnCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TurnCancelledError';
  }
}
/** Classify a trusted ACP/SDK turn error. Prefer structured JSON-RPC fields; never
 * infer provider failure state from ordinary assistant prose. */
function classifyAcpTurnError(detail: string | undefined, error: unknown): ExecutorFailure | undefined {
  const candidates: string[] = [];
  if (typeof detail === 'string' && detail.trim()) {
    candidates.push(detail);
    // Unwrap wrappers like "<agent> backend error: Error: {...}" only for a strict JSON payload.
    const jsonStart = detail.indexOf('{');
    if (jsonStart > 0 && detail.trim().endsWith('}')) candidates.push(detail.slice(jsonStart));
  }
  if (error && typeof error === 'object') {
    const obj = error as Record<string, unknown>;
    if (typeof obj.message === 'string' && obj.message.trim()) candidates.push(obj.message);
    if (obj.code !== undefined) {
      try {
        candidates.push(JSON.stringify({ code: obj.code,
          message: typeof obj.message === 'string' ? obj.message : 'executor error',
          ...(obj.data !== undefined ? { data: obj.data } : {}) }));
      } catch { /* ignore non-serializable payloads */ }
    }
  }
  for (const candidate of candidates) {
    const classified = classifyExecutorServiceError(candidate);
    if (classified) return classified;
  }
  return undefined;
}
const ACP_EVENT_PREVIEW_CHARS = 240;
const ACP_RAW_PREVIEW_CHARS = 2000;
const ACP_COLOR_RESET = '\u001b[0m';
const ACP_LOG_COLORS = {
  muted: '\u001b[90m',
  error: '\u001b[31m',
  incoming: '\u001b[32m',
  outgoing: '\u001b[34m',
  tool: '\u001b[38;5;208m',
} as const;

type AcpLogKind = keyof typeof ACP_LOG_COLORS;
type AcpFormattedLog = {
  kind: AcpLogKind;
  text: string;
};

function shouldUseColoredAcpLogs(): boolean {
  if (process.env.FORCE_COLOR === '0') {
    return false;
  }
  if (process.env.FORCE_COLOR !== undefined) {
    return true;
  }
  return process.stdout.isTTY === true || process.stderr.isTTY === true;
}

function formatAcpTime(date: Date = new Date()): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function colorizeAcpLine(kind: AcpLogKind, line: string): string {
  if (!shouldUseColoredAcpLogs()) {
    return line;
  }
  return `${ACP_LOG_COLORS[kind]}${line}${ACP_COLOR_RESET}`;
}

function logAcp(kind: AcpLogKind, message: string): void {
  const line = `[${formatAcpTime()}] ${message}`;
  console.log(colorizeAcpLine(kind, line));
}

function toSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncateForConsole(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}...`;
}

function formatUnknownForConsole(value: unknown, limit: number): string {
  let serialized = '';
  if (typeof value === 'string') {
    serialized = value;
  } else {
    try {
      serialized = JSON.stringify(value);
    } catch {
      serialized = String(value);
    }
  }
  return truncateForConsole(toSingleLine(serialized), limit);
}

function formatTextForConsole(text: string): string {
  return JSON.stringify(truncateForConsole(toSingleLine(text), ACP_EVENT_PREVIEW_CHARS));
}

function formatOptionalDetail(text: string | null | undefined, limit = ACP_EVENT_PREVIEW_CHARS): string {
  if (!text) {
    return '';
  }
  return ` - ${truncateForConsole(toSingleLine(text), limit)}`;
}

function extractThinkingText(payload: unknown): string {
  if (typeof payload === 'string') {
    return payload;
  }
  if (payload && typeof payload === 'object' && typeof (payload as { text?: unknown }).text === 'string') {
    return (payload as { text: string }).text;
  }
  return '';
}

function formatAcpMessageForFrontend(agentName: string, msg: AgentMessage, detailed: boolean): AcpFormattedLog | null {
  switch (msg.type) {
    case 'status':
      return null;
    case 'model-output': {
      const text = msg.textDelta ?? msg.fullText ?? '';
      return {
        kind: 'outgoing',
        text: `Outgoing message: ${formatTextForConsole(text)}`,
      };
    }
    case 'tool-call':
      return {
        kind: 'tool',
        text: `Tool: ${msg.toolName} started (callId=${msg.callId})`,
      };
    case 'tool-result':
      return {
        kind: 'tool',
        text: `Tool: ${msg.toolName} completed (callId=${msg.callId})`,
      };
    case 'permission-request':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing permission request from ${agentName}: id=${msg.id} reason=${msg.reason}`,
      };
    case 'permission-response':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing permission response from ${agentName}: id=${msg.id} approved=${msg.approved}`,
      };
    case 'fs-edit':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing fs edit from ${agentName}: description=${formatTextForConsole(msg.description)}`,
      };
    case 'terminal-output':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing terminal output from ${agentName}: text=${formatTextForConsole(msg.data)}`,
      };
    case 'event': {
      if (msg.name === 'thinking') {
        const thinkingText = extractThinkingText(msg.payload);
        return {
          kind: 'muted',
          text: `Thinking: ${formatTextForConsole(thinkingText)}`,
        };
      }
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing event from ${agentName}: name=${msg.name} payload=${formatUnknownForConsole(msg.payload, ACP_EVENT_PREVIEW_CHARS)}`,
      };
    }
    case 'token-count':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing token count from ${agentName}: data=${formatUnknownForConsole(msg, ACP_EVENT_PREVIEW_CHARS)}`,
      };
    case 'exec-approval-request':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing exec approval request from ${agentName}: callId=${msg.call_id}`,
      };
    case 'patch-apply-begin':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing patch apply begin from ${agentName}: callId=${msg.call_id} autoApproved=${msg.auto_approved === true}`,
      };
    case 'patch-apply-end':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing patch apply end from ${agentName}: callId=${msg.call_id} success=${msg.success}`,
      };
    default:
      return null;
  }
}

function formatEnvelopeForServerLog(agentName: string, envelope: SessionEnvelope): AcpFormattedLog {
  if (envelope.ev.t === 'text') {
    const thinkingPrefix = envelope.ev.thinking ? 'thinking' : 'text';
    return {
      kind: 'incoming',
      text: `Incoming ${thinkingPrefix} prompt for ${agentName}: ${formatUnknownForConsole(envelope.ev.text, ACP_EVENT_PREVIEW_CHARS)}`,
    };
  }
  if (envelope.ev.t === 'tool-call-start') {
    return {
      kind: 'tool',
      text: `Tool start sent to server from ${agentName}: tool=${envelope.ev.name} callId=${envelope.ev.call} args=${formatUnknownForConsole(envelope.ev.args, ACP_EVENT_PREVIEW_CHARS)}`,
    };
  }
  if (envelope.ev.t === 'tool-call-end') {
    return {
      kind: 'tool',
      text: `Tool end sent to server from ${agentName}: callId=${envelope.ev.call}`,
    };
  }
  if (envelope.ev.t === 'turn-start') {
    return {
      kind: 'incoming',
      text: `Incoming turn start for ${agentName}`,
    };
  }
  if (envelope.ev.t === 'turn-end') {
    return {
      kind: 'incoming',
      text: `Incoming turn end for ${agentName}: status=${envelope.ev.status}`,
    };
  }
  return {
    kind: 'incoming',
    text: `Incoming ${envelope.ev.t} for ${agentName}: ${formatUnknownForConsole(envelope.ev, ACP_EVENT_PREVIEW_CHARS)}`,
  };
}

type AcpSwitchMode = {
  permissionMode?: string;
  model?: string | null;
  effort?: string | null;
  modelOneShot?: boolean;
};

type AcpSelectableOption = {
  code: string;
  value: string;
};

type AcpConfigSelector = {
  configId: string;
  currentCode: string;
  options: AcpSelectableOption[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function isSelectValue(value: unknown): value is { value: string; name: string } {
  return isRecord(value) && typeof value.value === 'string' && typeof value.name === 'string';
}

function isSelectGroup(value: unknown): value is { options: unknown[] } {
  return isRecord(value) && Array.isArray(value.options);
}

function flattenSelectOptions(options: unknown): AcpSelectableOption[] {
  if (!Array.isArray(options)) {
    return [];
  }

  const flattened: AcpSelectableOption[] = [];

  for (const entry of options) {
    if (isSelectValue(entry)) {
      flattened.push({ code: entry.value, value: entry.name });
      continue;
    }
    if (isSelectGroup(entry)) {
      for (const grouped of entry.options) {
        if (!isSelectValue(grouped)) {
          continue;
        }
        flattened.push({ code: grouped.value, value: grouped.name });
      }
    }
  }

  return flattened;
}

function extractConfigSelector(
  configOptions: SessionConfigOption[],
  category: 'mode' | 'model' | 'thought_level',
): AcpConfigSelector | null {
  const optionMatchesCategory = (option: SessionConfigOption): boolean => {
    if (option.category) return option.category === category;
    // Some ACP providers omit category; fallback to id/name heuristics.
    const id = normalizeComparable(option.id);
    const name = normalizeComparable(option.name);
    if (category === 'model') {
      return id.includes('model') || name.includes('model');
    }
    if (category === 'thought_level') {
      return id.includes('reasoning') || id.includes('effort') || id.includes('thought')
        || name.includes('reasoning') || name.includes('effort') || name.includes('thought');
    }
    return id.includes('permission') || name.includes('permission')
      || (id.includes('mode') && !id.includes('model')) || (name.includes('mode') && !name.includes('model'));
  };

  for (const option of configOptions) {
    if (option.type !== 'select' || !optionMatchesCategory(option)) {
      continue;
    }
    return {
      configId: option.id,
      currentCode: option.currentValue,
      options: flattenSelectOptions(option.options),
    };
  }
  return null;
}

function normalizeComparable(value: string): string {
  return value.trim().toLowerCase();
}

function resolveRequestedCode(options: AcpSelectableOption[], requested: string): string | null {
  for (const option of options) {
    if (option.code === requested || option.value === requested) {
      return option.code;
    }
  }

  const normalizedRequested = normalizeComparable(requested);
  for (const option of options) {
    if (normalizeComparable(option.code) === normalizedRequested || normalizeComparable(option.value) === normalizedRequested) {
      return option.code;
    }
  }

  return null;
}

function resolveRequestedLegacyModeCode(modes: SessionModeState, requested: string): string | null {
  for (const mode of modes.availableModes) {
    if (mode.id === requested || mode.name === requested) {
      return mode.id;
    }
  }

  const normalizedRequested = normalizeComparable(requested);
  for (const mode of modes.availableModes) {
    if (normalizeComparable(mode.id) === normalizedRequested || normalizeComparable(mode.name) === normalizedRequested) {
      return mode.id;
    }
  }

  return null;
}

function resolveRequestedLegacyModelCode(models: SessionModelState, requested: string): string | null {
  for (const model of models.availableModels) {
    if (model.modelId === requested || model.name === requested) {
      return model.modelId;
    }
  }

  const normalizedRequested = normalizeComparable(requested);
  for (const model of models.availableModels) {
    if (normalizeComparable(model.modelId) === normalizedRequested || normalizeComparable(model.name) === normalizedRequested) {
      return model.modelId;
    }
  }

  return null;
}

class GenericAcpPermissionHandler extends BasePermissionHandler implements AcpPermissionHandler {
  private readonly logPrefix: string;
  /**
   * Local auto-approval for permission modes like dsh's "allow all" that must
   * not round-trip through the app on every tool call. dsh's ACP profile has
   * no mode selector, so the mode the app sends can only be applied here.
   */
  private autoApprove = false;

  constructor(session: ApiSessionClient, agentName: string) {
    super(session);
    this.logPrefix = `[${agentName}]`;
  }

  protected getLogPrefix(): string {
    return this.logPrefix;
  }

  setAutoApprove(autoApprove: boolean): void {
    this.autoApprove = autoApprove;
  }

  async handleToolCall(toolCallId: string, toolName: string, input: unknown): Promise<PermissionResult> {
    if (this.autoApprove) {
      logger.debug(`${this.logPrefix} Auto-approving tool (permission mode): ${toolName} (${toolCallId})`);
      return { decision: 'approved' };
    }
    // Renaming a chat is housekeeping the agent was told to do (the
    // change-title instruction rides the first prompt), so it is approved
    // locally rather than surfacing a permission prompt mid-answer. The
    // agent-facing tool name is agent-specific (dsh: mcp__happy__change_title,
    // others: happy__change_title / change_title), so any of the spellings
    // counts — same set as the agy engine's auto-approve list.
    if (isChangeTitleTool(toolName)) {
      logger.debug(`${this.logPrefix} Auto-approving title change: ${toolName} (${toolCallId})`);
      return { decision: 'approved' };
    }
    return new Promise<PermissionResult>((resolve, reject) => {
      this.pendingRequests.set(toolCallId, {
        resolve,
        reject,
        toolName,
        input,
      });
      this.addPendingRequestToState(toolCallId, toolName, input);
      logger.debug(`${this.logPrefix} Permission request sent for tool: ${toolName} (${toolCallId})`);
    });
  }
}

/** The change_title tool as various agents spell it. */
const CHANGE_TITLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'change_title',
  'happy__change_title',
  'mcp__happy__change_title',
]);

function isChangeTitleTool(toolName: string): boolean {
  return CHANGE_TITLE_TOOL_NAMES.has(toolName)
    || toolName.toLowerCase().includes('change_title');
}

type PendingTurn = {
  resolve: () => void;
  reject: (err: Error) => void;
  // null when the agent ends turns on the prompt response: no hard timeout.
  timeout: NodeJS.Timeout | null;
};

function resolveSessionFlavor(agentName: string): 'gemini' | 'opencode' | 'dsh' | 'codebuddy' | 'acp' {
  if (agentName === 'gemini') {
    return 'gemini';
  }
  if (agentName === 'opencode') {
    return 'opencode';
  }
  if (agentName === 'dsh' || agentName === 'codebuddy') {
    return agentName;
  }
  return 'acp';
}

export async function runAcp(opts: {
  credentials: Credentials;
  agentName: string;
  command: string;
  args: string[];
  startedBy?: 'daemon' | 'terminal';
  verbose?: boolean;
  transportHandler?: TransportHandler;
  resumeSessionId?: string;
  initialModel?: string;
  initialEffort?: string;
  initialPermissionMode?: string;
}): Promise<void> {
  const verbose = opts.verbose === true;
  const isCodeBuddy = opts.agentName === 'codebuddy';
  const sessionTag = randomUUID();
  connectionState.setBackend(opts.agentName);

  const api = await ApiClient.create(opts.credentials);
  const settings = await readSettings();
  if (!settings?.machineId) {
    throw new Error('No machine ID found in settings');
  }

  await api.getOrCreateMachine({
    machineId: settings.machineId,
    metadata: initialMachineMetadata,
  });

  const { state, metadata } = createSessionMetadata({
    flavor: resolveSessionFlavor(opts.agentName),
    machineId: settings.machineId,
    startedBy: opts.startedBy,
    sandbox: settings.sandboxConfig,
  });
  const reconnectId = isCodeBuddy ? process.env.HAPPY_RECONNECT_SESSION_ID : undefined;
  const freshContextWake = process.env.HAPPY_WAKE_FRESH_CONTEXT === '1';
  delete process.env.HAPPY_WAKE_FRESH_CONTEXT;
  const { policy: sleepPolicy, scope: sleepWorkspace } = backendIdleSleep(metadata, isCodeBuddy, isCodeBuddy);
  metadata.sleep = sleepPolicy;
  const wakeAfterSeq = isCodeBuddy ? taskWakeAfterSeq(sleepWorkspace, reconnectId, opts.resumeSessionId) : undefined;
  if (wakeAfterSeq !== undefined) metadata.codebuddySessionId = opts.resumeSessionId;
  let response: ApiSession | null;
  if (reconnectId) {
    const key = process.env.HAPPY_RECONNECT_ENCRYPTION_KEY;
    const variant = process.env.HAPPY_RECONNECT_ENCRYPTION_VARIANT;
    if (!key || (variant !== 'legacy' && variant !== 'dataKey') || (!opts.resumeSessionId && !freshContextWake)) {
      throw new Error('CodeBuddy resume is missing the saved session information.');
    }
    response = {
      id: reconnectId,
      seq: Number(process.env.HAPPY_RECONNECT_SEQ ?? 0),
      encryptionKey: decodeBase64(key),
      encryptionVariant: variant,
      metadata,
      metadataVersion: Number(process.env.HAPPY_RECONNECT_METADATA_VERSION ?? 0),
      agentState: state,
      agentStateVersion: Number(process.env.HAPPY_RECONNECT_AGENT_STATE_VERSION ?? 0),
    };
  } else {
    response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });
    if (isCodeBuddy && !response) throw new Error('Happy could not connect to the relay to start CodeBuddy.');
  }
  if (response) {
    logAcp('muted', `Happy Session ID: ${response.id}`);
  }

  let session: ApiSessionClient;
  let permissionHandler: GenericAcpPermissionHandler;
  const { session: initialSession, reconnectionHandle } = isCodeBuddy && response
    ? {
      session: api.sessionSyncClient(response, {
        initialReceivedSeq: wakeAfterSeq ?? (reconnectId ? readSessionDeliveryCursor(reconnectId) ?? response.seq : ensureSessionDeliveryCursor(response.id)),
        ...(sleepWorkspace ? { requireOutboxReceipts: true } : {}),
        ...(wakeAfterSeq !== undefined ? { deferMessageReception: true } : {}),
      }),
      reconnectionHandle: null,
    }
    : setupOfflineReconnection({
      api,
      sessionTag,
      metadata,
      state,
      response,
      onSessionSwap: (newSession) => {
        session = newSession;
        if (permissionHandler) {
          permissionHandler.updateSession(newSession);
        }
      },
    });
  session = initialSession;
  startImageDelivery(() => session);
  const taskSleep = sleepWorkspace && response ? createTaskIdleSleep(session, response, wakeAfterSeq, {
    policy: sleepPolicy,
    ordinary: typeof sleepWorkspace !== 'string',
    resume: () => ({
      permissionMode: currentPermissionMode,
      model: selectedCodeBuddyModel(),
      effort: session.getMetadata()?.codebuddyConfirmedEffort?.effort,
    }),
  }) : undefined;
  if (reconnectId) session.suppressNextArchiveSignal();

  const reportSessionStarted = async (ready: ApiSession, readyMetadata = metadata) => {
    try {
      await notifyDaemonSessionStarted(ready.id, readyMetadata, {
        encryptionKey: encodeBase64(ready.encryptionKey),
        encryptionVariant: ready.encryptionVariant,
        seq: ready.seq,
        metadataVersion: ready.metadataVersion,
        agentStateVersion: ready.agentStateVersion,
      });
    } catch (error) {
      logger.debug('[acp] Failed to report session to daemon:', error);
    }
  };
  if (response && !isCodeBuddy) {
    await reportSessionStarted(response);
  }

  permissionHandler = new GenericAcpPermissionHandler(session, opts.agentName);
  // Drop any permission requests left in agent state from a previous CLI
  // process that died while a tool prompt was open — see the matching
  // call in claudeRemoteLauncher for the full rationale.
  permissionHandler.reset('Previous CLI process exited before responding');
  const sessionManager = new AcpSessionManager({ streamOutput: isCodeBuddy, nativeToolIds: isCodeBuddy });
  const messageQueue = new MessageQueue2<AcpSwitchMode>((mode) => hashObject(mode));
  let currentPermissionMode = opts.initialPermissionMode;
  let currentModel: string | null | undefined = opts.initialModel;
  let currentEffort: string | null | undefined;
  let modeSelector: AcpConfigSelector | null = null;
  let modelSelector: AcpConfigSelector | null = null;
  let thoughtLevelSelector: AcpConfigSelector | null = null;
  let legacyModes: SessionModeState | null = null;
  let legacyModels: SessionModelState | null = null;
  let sawSlashCommands = false;
  let sawModes = false;
  let sawModels = false;
  // The change-title instruction rides only the first prompt, so the agent
  // names the session once and is never nagged about it again.
  let changeTitleInstructionSent = !!opts.resumeSessionId;

  const happyServer = await startHappyServer(session);
  const bridgeEntrypoint = join(projectPath(), 'dist', 'codex', 'happyMcpStdioBridge.mjs');
  const mcpServers = {
    happy: sleepWorkspace ? {
      command: process.execPath,
      args: ['--no-warnings', '--no-deprecation', bridgeEntrypoint, '--url', happyServer.url],
    } : {
      command: join(projectPath(), 'bin', 'happy-mcp.mjs'),
      args: ['--url', happyServer.url],
    },
  };

  const transport = opts.transportHandler ?? new DefaultTransport(opts.agentName);
  const backend = new AcpBackend({
    agentName: opts.agentName,
    cwd: process.cwd(),
    command: opts.command,
    args: opts.args,
    mcpServers,
    permissionHandler,
    transportHandler: transport,
    verbose,
    resumeSessionId: opts.resumeSessionId,
    startupAttempts: isCodeBuddy ? 1 : undefined,
  });

  let thinking = false;
  let acpSessionId: string | null = null;
  let shouldExit = false;
  let abortController = new AbortController();
  let pendingTurn: PendingTurn | null = null;
  let errorReportedForCurrentTurn = false;
  let lastErrorDetail: string | undefined;
  let partialTurn = false;
  let partialFailureDetail: string | undefined;

  const clearPendingTurn = (error?: Error) => {
    if (!pendingTurn) {
      return;
    }
    if (pendingTurn.timeout) {
      clearTimeout(pendingTurn.timeout);
    }
    const current = pendingTurn;
    pendingTurn = null;
    if (error) {
      current.reject(error);
      return;
    }
    current.resolve();
  };

  const waitForTurnEnd = () => new Promise<void>((resolve, reject) => {
    // Agents that end turns on the prompt response (dsh) can legitimately run
    // many minutes over the old hard cap on a real task — the response is the
    // authoritative end signal, so a timeout here only fires false positives.
    const timeout = transport.turnEndOnPromptResponse?.()
      ? null
      : setTimeout(() => {
          pendingTurn = null;
          reject(new Error(`Timed out waiting for ${opts.agentName} to finish the turn`));
        }, TURN_TIMEOUT_MS);
    pendingTurn = { resolve, reject, timeout };
  });

  const stopRunnerFromBackendStatus = (status: 'error' | 'stopped', detail?: string) => {
    const reason = detail
      ? `${opts.agentName} backend ${status}: ${detail}`
      : `${opts.agentName} backend ${status}`;
    logger.debug(`[${opts.agentName}] ${reason}; stopping ACP runner`);
    shouldExit = true;
    messageQueue.close();
    clearPendingTurn(new Error(reason));
  };

  const sendEnvelopes = (envelopes: SessionEnvelope[]) => {
    for (const envelope of envelopes) {
      if (verbose) {
        const formatted = formatEnvelopeForServerLog(opts.agentName, envelope);
        logAcp('muted', formatted.text);
      }
      if (isCodeBuddy) {
        // The reducer joins tool updates to their start record in arrival order.
        session.sendSessionProtocolMessage(envelope, true);
      } else {
        session.sendSessionProtocolMessage(envelope);
      }
      if (verbose) {
        logAcp('muted', `Incoming raw envelope for ${opts.agentName}: ${formatUnknownForConsole(envelope, ACP_RAW_PREVIEW_CHARS)}`);
      }
    }
  };

  const switchPermissionModeIfRequested = async (requestedMode: string): Promise<boolean> => {
    if (!requestedMode) {
      return false;
    }

    if (modeSelector) {
      const resolved = resolveRequestedCode(modeSelector.options, requestedMode);
      if (!resolved) {
        logger.debug(`[${opts.agentName}] Ignoring unknown ACP permission mode request: ${requestedMode}`);
        return false;
      }
      if (resolved === modeSelector.currentCode) {
        return true;
      }
      const switched = await backend.setSessionConfigOption(modeSelector.configId, resolved, isCodeBuddy);
      if (switched) {
        modeSelector.currentCode = resolved;
        return true;
      }
      if (isCodeBuddy) return false;
    }

    if (!legacyModes) {
      return isCodeBuddy && !modeSelector && requestedMode === 'default';
    }

    const resolvedLegacyMode = resolveRequestedLegacyModeCode(legacyModes, requestedMode);
    if (!resolvedLegacyMode) {
      logger.debug(`[${opts.agentName}] Ignoring unknown ACP legacy mode request: ${requestedMode}`);
      return false;
    }
    if (resolvedLegacyMode === legacyModes.currentModeId) {
      return true;
    }

    const switched = await backend.setSessionMode(resolvedLegacyMode);
    if (switched) {
      legacyModes = {
        ...legacyModes,
        currentModeId: resolvedLegacyMode,
      };
    }
    return switched;
  };

  const switchModelIfRequested = async (requestedModel: string): Promise<boolean> => {
    if (!requestedModel) {
      return false;
    }

    if (modelSelector) {
      const resolved = resolveRequestedCode(modelSelector.options, requestedModel);
      if (!resolved) {
        logger.debug(`[${opts.agentName}] Ignoring unknown ACP model request: ${requestedModel}`);
        return false;
      }
      if (resolved === modelSelector.currentCode) {
        return true;
      }
      const switched = await backend.setSessionConfigOption(modelSelector.configId, resolved, isCodeBuddy);
      if (switched) {
        modelSelector.currentCode = resolved;
        return true;
      }
      if (isCodeBuddy) return false;
    }

    if (!legacyModels) {
      return false;
    }

    const resolvedLegacyModel = resolveRequestedLegacyModelCode(legacyModels, requestedModel);
    if (!resolvedLegacyModel) {
      logger.debug(`[${opts.agentName}] Ignoring unknown ACP legacy model request: ${requestedModel}`);
      return false;
    }
    if (resolvedLegacyModel === legacyModels.currentModelId) {
      return true;
    }

    const switched = await backend.setSessionModel(resolvedLegacyModel);
    if (switched) {
      legacyModels = {
        ...legacyModels,
        currentModelId: resolvedLegacyModel,
      };
      if (isCodeBuddy) {
        session.updateMetadata((currentMetadata) => ({
          ...currentMetadata,
          currentModelCode: resolvedLegacyModel,
          // This legacy RPC does not return the new model's reasoning configuration.
          currentThoughtLevelCode: undefined,
        }));
      }
    }
    return switched;
  };

  const switchThoughtLevelIfRequested = async (requestedEffort: string | null): Promise<boolean> => {
    if (!thoughtLevelSelector) {
      return false;
    }

    // null means "reset to default"; ACP providers that support a provider
    // default expose it as an option (dsh uses the empty-string value).
    const requested = requestedEffort ?? '';
    const resolved = resolveRequestedCode(thoughtLevelSelector.options, requested);
    if (resolved === null) {
      if (requested !== '') {
        logger.debug(`[${opts.agentName}] Ignoring unknown ACP thought level request: ${requestedEffort}`);
      }
      return false;
    }
    if (resolved === thoughtLevelSelector.currentCode) {
      return true;
    }

    const switched = await backend.setSessionConfigOption(thoughtLevelSelector.configId, resolved, isCodeBuddy);
    if (switched) {
      thoughtLevelSelector.currentCode = resolved;
    }
    return switched;
  };

  const selectedCodeBuddyModel = () => modelSelector?.currentCode ?? legacyModels?.currentModelId;
  const codeBuddyEfforts = () => codeBuddyNativeEfforts(legacyModels?.availableModels
    .find(model => model.modelId === selectedCodeBuddyModel())?._meta);

  const selectedCodeBuddyEffort = () => thoughtLevelSelector?.currentCode;

  const applyCodeBuddyEffort = async (requested?: string) => {
    const model = selectedCodeBuddyModel();
    const efforts = codeBuddyEfforts();
    const effort = requested ?? defaultCodeBuddyEffort(efforts);
    if (effort === undefined) return;
    if (!model || !efforts?.includes(effort) || !thoughtLevelSelector?.options.some(option => option.code === effort)
      || !await backend.setSessionConfigOption(thoughtLevelSelector.configId, effort, true)
      || selectedCodeBuddyModel() !== model) {
      throw new Error(`CodeBuddy reasoning level "${effort}" could not be confirmed for model "${model ?? 'unknown'}".`);
    }
    await session.updateMetadata(current => ({ ...current, codebuddyConfirmedEffort: { model, effort } }));
  };

  const onBackendMessage = (msg: AgentMessage) => {
    if (verbose) {
      logAcp('muted', `Outgoing raw backend message from ${opts.agentName}: ${formatUnknownForConsole(msg, ACP_RAW_PREVIEW_CHARS)}`);
    }

    if (msg.type === 'event' && msg.name === 'available_commands') {
      const commands = msg.payload as { name: string; description?: string }[];
      const commandNames = commands.map((c) => c.name);
      sawSlashCommands = commands.length > 0;
      if (verbose) {
        logAcp('muted', `Outgoing slash commands from ${opts.agentName} (${commands.length}):`);
        for (const command of commands) {
          logAcp('muted', `  /${command.name}${formatOptionalDetail(command.description, 160)}`);
        }
      }
      session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        slashCommands: commandNames,
      }));
    }

    if (msg.type === 'event' && msg.name === 'config_options_update') {
      const configOptions = extractConfigOptionsFromPayload(msg.payload);
      if (configOptions) {
        if (verbose) {
          logAcp('muted', `Outgoing config options from ${opts.agentName} (${configOptions.length}):`);
          for (const option of configOptions) {
            if (option.type === 'select') {
              const optionValues = flattenSelectOptions(option.options);
              logAcp('muted', `  config=${option.id} category=${option.category ?? 'unknown'} current=${option.currentValue} options=${optionValues.length}`);
            } else {
              logAcp('muted', `  config=${option.id} type=${option.type} category=${option.category ?? 'unknown'}`);
            }
          }
        }

        modeSelector = extractConfigSelector(configOptions, 'mode');
        modelSelector = extractConfigSelector(configOptions, 'model');
        thoughtLevelSelector = extractConfigSelector(configOptions, 'thought_level');
        if (verbose) {
          if (modeSelector) {
            sawModes = true;
            logAcp('muted', `Outgoing mode options from ${opts.agentName} (${modeSelector.options.length}), current=${modeSelector.currentCode}:`);
            for (const option of modeSelector.options) {
              logAcp('muted', `  mode=${option.code} label=${option.value}`);
            }
          } else {
            logAcp('muted', `Outgoing mode options from ${opts.agentName}: not reported in config options`);
          }
          if (modelSelector) {
            sawModels = true;
            logAcp('muted', `Outgoing model options from ${opts.agentName} (${modelSelector.options.length}), current=${modelSelector.currentCode}:`);
            for (const option of modelSelector.options) {
              logAcp('muted', `  model=${option.code} label=${option.value}`);
            }
          } else {
            logAcp('muted', `Outgoing model options from ${opts.agentName}: not reported in config options`);
          }
        }
        session.updateMetadata((currentMetadata) =>
          mergeAcpSessionConfigIntoMetadata(currentMetadata, { configOptions }),
        );
      }
    }

    if (msg.type === 'event' && msg.name === 'modes_update') {
      const modes = extractModeStateFromPayload(msg.payload);
      if (modes) {
        legacyModes = modes;
        sawModes = true;
        if (verbose) {
          logAcp('muted', `Outgoing modes from ${opts.agentName} (${modes.availableModes.length}), current=${modes.currentModeId}:`);
          for (const mode of modes.availableModes) {
            logAcp('muted', `  mode=${mode.id} name=${mode.name}${formatOptionalDetail(mode.description, 160)}`);
          }
        }
        session.updateMetadata((currentMetadata) =>
          mergeAcpSessionConfigIntoMetadata(currentMetadata, { modes }),
        );
      }
    }

    if (msg.type === 'event' && msg.name === 'models_update') {
      const models = extractModelStateFromPayload(msg.payload);
      if (models) {
        legacyModels = models;
        sawModels = true;
        if (verbose) {
          logAcp('muted', `Outgoing models from ${opts.agentName} (${models.availableModels.length}), current=${models.currentModelId}:`);
          for (const model of models.availableModels) {
            logAcp('muted', `  model=${model.modelId} name=${model.name}`);
          }
        }
        session.updateMetadata((currentMetadata) =>
          mergeAcpSessionConfigIntoMetadata(currentMetadata, { models }),
        );
      }
    }

    if (msg.type === 'event' && msg.name === 'current_mode_update') {
      const currentModeId = extractCurrentModeIdFromPayload(msg.payload);
      if (currentModeId) {
        if (modeSelector) {
          modeSelector = {
            ...modeSelector,
            currentCode: currentModeId,
          };
        }
        if (legacyModes) {
          legacyModes = {
            ...legacyModes,
            currentModeId,
          };
        }
        session.updateMetadata((currentMetadata) =>
          mergeAcpSessionConfigIntoMetadata(currentMetadata, { currentModeId }),
        );
      }
    }

    if (msg.type === 'status') {
      if (msg.status === 'partial') { partialTurn = true; if (typeof msg.detail === 'string' && msg.detail.trim()) partialFailureDetail = msg.detail; }
      const suffix = msg.detail ? `: ${msg.detail}` : '';
      const statusLine = `Status: ${msg.status}${suffix}`;
      logAcp('muted', statusLine);
      const nextThinking = msg.status === 'running';
      if (thinking !== nextThinking) {
        thinking = nextThinking;
        session.keepAlive(thinking, 'remote');
      }
      if (msg.status === 'idle') {
        clearPendingTurn();
      }
      if (msg.status === 'stopped') {
        if (msg.detail === USER_CANCELLED_DETAIL) {
          // User hit stop: end only the current turn. The ACP session and the
          // runner stay alive so the conversation can continue.
          clearPendingTurn(new TurnCancelledError(`${opts.agentName} cancelled by user`));
        } else {
          stopRunnerFromBackendStatus(msg.status, msg.detail);
        }
      } else if (msg.status === 'error') {
        if (typeof msg.detail === 'string' && msg.detail.trim()) lastErrorDetail = msg.detail;
        if (!acpSessionId) {
          // Startup failure (e.g. the agent binary failed to spawn) leaves no
          // usable ACP session, so the runner cannot continue.
          stopRunnerFromBackendStatus(msg.status, msg.detail);
        } else {
          // Turn-scoped failure: reject the in-flight turn so the loop reports
          // it, but keep the session alive — the backend process is still up
          // and later turns may succeed.
          const reason = msg.detail
            ? `${opts.agentName} backend error: ${msg.detail}`
            : `${opts.agentName} backend error`;
          clearPendingTurn(new Error(reason));
        }
      }
    }

    const frontendMessage = formatAcpMessageForFrontend(opts.agentName, msg, verbose);
    if (frontendMessage) {
      logAcp(frontendMessage.kind, frontendMessage.text);
    }

    const envelopes = sessionManager.mapMessage(msg);
    sendEnvelopes(envelopes);
    if (msg.type === 'status' && msg.status === 'error' && envelopes.length === 0) {
      session.sendSessionEvent({
        type: 'message',
        message: `${opts.agentName} error: ${msg.detail?.trim() || 'The agent stopped because of an unknown error.'}`,
      });
    }
    if (msg.type === 'status' && msg.status === 'error') {
      errorReportedForCurrentTurn = true;
    }
  };

  backend.onMessage(onBackendMessage);

  session.onUserMessage((message) => {
    taskSleep?.received(message.seq);
    if (!message.content.text) {
      taskSleep?.settledWithoutCheckpoint(message.seq);
      return;
    }

    if (typeof message.meta?.permissionMode === 'string') {
      currentPermissionMode = message.meta.permissionMode;
      // dsh has no ACP mode selector; its "allow all" mode is enforced by
      // locally auto-approving permission requests instead of switching modes.
      if (!isCodeBuddy) permissionHandler.setAutoApprove(currentPermissionMode === 'bypassPermissions');
      logger.debug(`[${opts.agentName}] Requested ACP permission mode: ${currentPermissionMode}`);
    }

    let messageModel = currentModel;
    const isOneShotModel = Boolean(message.meta?.modelOneShot === true && message.meta?.model);
    if (message.meta && Object.prototype.hasOwnProperty.call(message.meta, 'model')) {
      messageModel = message.meta.model ?? null;
      if (!isOneShotModel) {
        currentModel = messageModel;
      }
      logger.debug(`[${opts.agentName}] Requested ACP model${isOneShotModel ? ' (one-shot)' : ''}: ${messageModel ?? 'null'}`);
    }

    if (message.meta && Object.prototype.hasOwnProperty.call(message.meta, 'effort')) {
      currentEffort = message.meta.effort ?? null;
      logger.debug(`[${opts.agentName}] Requested ACP thought level: ${currentEffort ?? 'default'}`);
    }

    messageQueue.push(message.content.text, {
      permissionMode: currentPermissionMode,
      model: messageModel,
      effort: isCodeBuddy ? message.meta?.effort : currentEffort,
      ...(isOneShotModel ? { modelOneShot: true } : {}),
    }, undefined, isCodeBuddy ? message.seq : undefined);
  });
  session.keepAlive(thinking, 'remote');

  const keepAliveInterval = setInterval(() => {
    session.keepAlive(thinking, 'remote');
  }, 2000);

  async function handleAbort() {
    try {
      if (acpSessionId && (!isCodeBuddy || thinking)) {
        await backend.cancel(acpSessionId);
        if (isCodeBuddy && pendingTurn && !pendingTurn.timeout) {
          pendingTurn.timeout = setTimeout(() => {
            clearPendingTurn(new Error('CodeBuddy did not confirm cancellation. Closing the CLI process.'));
            stopCodeBuddy();
          }, CANCEL_CONFIRMATION_TIMEOUT_MS);
        }
      }
      permissionHandler.reset();
      abortController.abort();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Abort failed:`, error);
      if (isCodeBuddy) throw error;
    } finally {
      abortController = new AbortController();
    }
  }

  let shutdownBackend: Promise<void> | undefined;
  const stopCodeBuddy = () => {
    shouldExit = true;
    messageQueue.close();
    clearPendingTurn(new Error('Session terminated'));
    permissionHandler.reset();
    shutdownBackend ??= backend.dispose();
  };
  if (isCodeBuddy) {
    process.once('SIGTERM', stopCodeBuddy);
    process.once('SIGINT', stopCodeBuddy);
  }

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  registerKillSessionHandler(session.rpcHandlerManager, async () => {
    if (isCodeBuddy) return stopCodeBuddy();
    shouldExit = true;
    messageQueue.close();
    clearPendingTurn(new Error('Session terminated'));
    await handleAbort();
  });
  let manualForceSleep = false;
  registerSleepSessionHandler(session.rpcHandlerManager, async (params) => {
    if (params?.force) {
      const wasActive = Boolean(
        thinking || pendingTurn || happyServer.busy?.()
        || Object.keys(session.getAgentState()?.requests ?? {}).length > 0,
      );
      const interrupted = wasActive || params.interrupted === true;
      manualForceSleep = true;
      shouldExit = true;
      session.pauseMessageReception();
      messageQueue.close();
      clearPendingTurn(new Error('Session entering manual sleep'));
      if (wasActive) {
        await handleAbort();
      }
      const hasNativeId = Boolean(session.getMetadata()?.codebuddySessionId || opts.resumeSessionId);
      try {
        await session.updateMetadata(current => applyManualSleepMetadata(current, {
          policy: sleepPolicy,
          interrupted,
          nativeContinuity: current.sleep?.nativeContinuity ?? (hasNativeId ? 'native' : 'fresh-context'),
        }), true);
      } catch (error) {
        logger.debug(`[${opts.agentName}] Failed to stamp forced manual sleep metadata:`, error);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      return {
        success: true,
        status: 'sleeping',
        pid: process.pid,
        forced: true,
        interrupted,
        message: 'Session is entering manual sleep.',
      };
    }
    if (!taskSleep || !sleepWorkspace) {
      return {
        success: false,
        reason: sleepPolicy.reason,
        message: sleepPolicyReasonMessage(sleepPolicy.reason),
      };
    }
    return await taskSleep.requestManualSleep(() => {
      if (thinking || pendingTurn || happyServer.busy?.()) return 'native-work';
      if (messageQueue.size() > 0 || session.hasPendingAttachments()) return 'pending-input';
      return undefined;
    }, params);
  });

  try {
    if (wakeAfterSeq !== undefined && !await confirmCodeBuddyTranscript(opts.resumeSessionId!)) {
      throw new Error('Saved CodeBuddy transcript is unavailable.');
    }
    const started = await backend.startSession();
    acpSessionId = started.sessionId;
    if (isCodeBuddy && response && !shouldExit) {
      if (opts.initialPermissionMode && !(await switchPermissionModeIfRequested(opts.initialPermissionMode))) {
        throw new Error(`CodeBuddy did not accept permission mode "${opts.initialPermissionMode}".`);
      }
      if (opts.initialModel && !(await switchModelIfRequested(opts.initialModel))) {
        throw new Error(`CodeBuddy did not accept model "${opts.initialModel}".`);
      }
      if (opts.initialEffort !== undefined || opts.initialModel || !opts.resumeSessionId) {
        await applyCodeBuddyEffort(opts.initialEffort);
      }
      if (taskSleep && wakeAfterSeq !== undefined) {
        if (started.providerSessionId !== opts.resumeSessionId) throw new Error('CodeBuddy loaded a different native session.');
        await taskSleep.wake(started.providerSessionId!);
      } else {
        await session.updateMetadata(current => {
          const woken = applyManualWakeMetadata({
            ...current,
            hostPid: metadata.hostPid,
            version: metadata.version,
            lifecycleState: 'running',
            lifecycleStateSince: Date.now(),
            codebuddySessionId: started.supportsResume ? started.providerSessionId : undefined,
            archivedBy: undefined,
            archiveReason: undefined,
          }, { freshContext: freshContextWake });
          return woken;
        });
        await activateManualWakePresence(session);
        await reportSessionStarted(response, session.getMetadata() ?? metadata);
        if (reconnectId && freshContextWake) {
          session.sendSessionEvent({ type: 'message', message: FRESH_CONTEXT_WAKE_NOTICE });
        }
      }
    }
    if (verbose) {
      if (!sawSlashCommands) {
        logAcp('muted', `Outgoing slash commands from ${opts.agentName}: not reported yet`);
      }
      if (!sawModes) {
        logAcp('muted', `Outgoing modes from ${opts.agentName}: not reported yet`);
      }
      if (!sawModels) {
        logAcp('muted', `Outgoing models from ${opts.agentName}: not reported yet`);
      }
    }

    while (!shouldExit) {
      const signal = abortController.signal;
      if (taskSleep && sleepWorkspace && await taskSleep.trySleep(
        () => !shouldExit && !signal.aborted && !happyServer.busy?.() && !thinking && !pendingTurn && messageQueue.size() === 0,
        async id => {
          const pid = backend.idleProcessPID();
          if (!pid) return false;
          const processes = await taskBackendIdle(sleepWorkspace, pid, { entrypoint: bridgeEntrypoint, url: happyServer.url });
          if (!processes.idle) {
            logger.debug('[Task sleep] Process check declined', { reason: processes.reason, pid: processes.pid });
            return processes;
          }
          return await confirmCodeBuddyTranscript(id);
        },
      )) break;
      const waitSignal = taskSleep?.waitSignal(signal) ?? signal;
      const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
      if (!batch) {
        if (shouldExit) {
          break;
        }
        if (waitSignal.aborted) {
          continue;
        }
        break;
      }

      if (!acpSessionId) {
        throw new Error('ACP session is not started');
      }

      logAcp('incoming', `Incoming prompt: ${formatUnknownForConsole(batch.message, ACP_EVENT_PREVIEW_CHARS)}`);
      errorReportedForCurrentTurn = false;
      lastErrorDetail = undefined;

      // Auto-title, same policy as Claude/Codex/Gemini: the model itself
      // summarizes the conversation and calls the change_title MCP tool,
      // which lands in metadata.summary through the Happy MCP server. The
      // instruction is appended once (first prompt only) inside
      // happy-system markers so transcript reconstruction can strip it back
      // out; the user's own message text is what the app displays.
      const promptToSend = changeTitleInstructionSent
        ? batch.message
        : `${batch.message}\n\n${wrapHappySystem(CHANGE_TITLE_INSTRUCTION)}`;
      changeTitleInstructionSent = true;

      sendEnvelopes(sessionManager.startTurn());
      partialTurn = false;
      partialFailureDetail = undefined;
      if (isCodeBuddy) session.markUserMessageDelivered(batch.seq);
      const turnEnded = waitForTurnEnd();
      // The turn can be rejected (user cancel, backend error) while sendPrompt
      // is still awaiting the agent's response; without an immediate handler
      // that rejection is unhandled across RPC round-trips and crashes the
      // process. The later `await turnEnded` still re-throws it.
      turnEnded.catch(() => {});
      const restoreModelAfterTurn = batch.mode.modelOneShot
        ? ((isCodeBuddy ? selectedCodeBuddyModel() : currentModel ?? undefined) ?? undefined)
        : undefined;
      try {
        if (typeof batch.mode.permissionMode === 'string' && batch.mode.permissionMode.length > 0) {
          const switched = await switchPermissionModeIfRequested(batch.mode.permissionMode);
          if (isCodeBuddy && !switched) {
            throw new Error(`CodeBuddy did not accept permission mode "${batch.mode.permissionMode}".`);
          }
        }
        const priorCodeBuddyModel = isCodeBuddy ? selectedCodeBuddyModel() : undefined;
        if (typeof batch.mode.model === 'string' && batch.mode.model.length > 0) {
          const switched = await switchModelIfRequested(batch.mode.model);
          if (isCodeBuddy && !switched) {
            throw new Error(`CodeBuddy did not accept model "${batch.mode.model}".`);
          }
        }
        if (isCodeBuddy) {
          if (batch.mode.effort !== undefined || selectedCodeBuddyModel() !== priorCodeBuddyModel) {
            if (!batch.mode.effort) await session.updateMetadata(current => ({ ...current, codebuddyConfirmedEffort: undefined }));
            await applyCodeBuddyEffort(batch.mode.effort ?? undefined);
          }
          const confirmed = session.getMetadata()?.codebuddyConfirmedEffort;
          if (confirmed && (confirmed.model !== selectedCodeBuddyModel()
            || confirmed.effort !== selectedCodeBuddyEffort() || !codeBuddyEfforts()?.includes(confirmed.effort))) {
            throw new Error(`CodeBuddy reasoning level "${confirmed.effort}" is no longer available for the active model. Select a supported level and resend.`);
          }
        } else if (Object.prototype.hasOwnProperty.call(batch.mode, 'effort')) {
          await switchThoughtLevelIfRequested(batch.mode.effort ?? null);
        }
        if (isCodeBuddy) {
          if (signal.aborted) throw new TurnCancelledError('CodeBuddy cancelled by user');
          await Promise.all([backend.sendPrompt(acpSessionId, promptToSend), turnEnded]);
        } else {
          await backend.sendPrompt(acpSessionId, promptToSend);
          await turnEnded;
        }
        const partialFailure = partialTurn && partialFailureDetail
          ? classifyAcpTurnError(partialFailureDetail, undefined) : undefined;
        sendEnvelopes(sessionManager.endTurn(partialTurn ? 'partial' : 'completed',
          partialFailure?.errorCode ?? (partialTurn ? 'partialSuccess' : undefined), partialFailure));
        session.sendSessionEvent({ type: 'ready' });
        const settledCodeBuddyId = session.getMetadata()?.codebuddySessionId;
        if (settledCodeBuddyId) taskSleep?.completed(batch.seq, settledCodeBuddyId);
        else taskSleep?.settledWithoutCheckpoint(batch.seq);
        if (verbose) {
          logAcp('muted', `Outgoing prompt completion from ${opts.agentName}`);
        }
      } catch (error) {
        if (error instanceof TurnCancelledError) {
          sendEnvelopes(sessionManager.endTurn('cancelled'));
          session.sendSessionEvent({ type: 'ready' });
          clearPendingTurn(error);
          await turnEnded.catch(() => {});
          const cancelledId = session.getMetadata()?.codebuddySessionId;
          if (cancelledId) taskSleep?.completed(batch.seq, cancelledId);
          else taskSleep?.settledWithoutCheckpoint(batch.seq);
          continue;
        }
        const detail = error instanceof Error ? error.message : String(error);
        const failure = classifyAcpTurnError(lastErrorDetail ?? partialFailureDetail ?? detail, error);
        if (!errorReportedForCurrentTurn) {
          session.sendSessionEvent({
            type: 'message',
            message: `${opts.agentName} error: ${detail}`,
          });
          errorReportedForCurrentTurn = true;
        }
        sendEnvelopes(sessionManager.endTurn(partialTurn ? 'partial' : 'failed',
          failure?.errorCode ?? (partialTurn ? 'partialSuccess' : undefined), failure));
        session.sendSessionEvent({ type: 'ready' });
        const failedId = session.getMetadata()?.codebuddySessionId;
        if (failedId) taskSleep?.completed(batch.seq, failedId);
        else taskSleep?.settledWithoutCheckpoint(batch.seq);
        logAcp('error', `Prompt error from ${opts.agentName}: ${detail}`);
        clearPendingTurn(error instanceof Error ? error : new Error(String(error)));
        await turnEnded.catch(() => {});
        continue;
      } finally {
        if (restoreModelAfterTurn && !shouldExit) {
          const activeModel = isCodeBuddy ? selectedCodeBuddyModel() : undefined;
          if (!activeModel || activeModel !== restoreModelAfterTurn) {
            await switchModelIfRequested(restoreModelAfterTurn).catch(err => {
              logger.debug(`[${opts.agentName}] Failed to restore one-shot model to ${restoreModelAfterTurn}:`, err);
            });
          }
        }
      }
    }
  } finally {
    if (isCodeBuddy) {
      process.removeListener('SIGTERM', stopCodeBuddy);
      process.removeListener('SIGINT', stopCodeBuddy);
    }
    clearInterval(keepAliveInterval);
    reconnectionHandle?.cancel();
    clearPendingTurn(new Error('ACP runner shutting down'));

    try {
      permissionHandler.reset();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Failed to reset permission handler:`, error);
    }

    taskSleep?.dispose();
    taskSleep?.cancelManual();
    backend.offMessage?.(onBackendMessage);
    const preSleepProcesses = taskSleep?.closing ? await snapshotOwnedDescendants() : [];
    await (shutdownBackend ?? backend.dispose());
    if (taskSleep?.closing) await releaseOwnProcessTree(preSleepProcesses);

    try {
      happyServer.stop();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Failed to stop Happy MCP server:`, error);
    }

    try {
      const sleepingExit = Boolean(taskSleep?.closing || manualForceSleep || session.getMetadata()?.lifecycleState === 'sleeping');
      if (!sleepingExit && taskSleep?.wakeConfirmed !== false) session.updateMetadata((currentMetadata) => (
        currentMetadata.lifecycleState === 'sleeping'
          ? currentMetadata
          : {
            ...currentMetadata,
            lifecycleState: 'archived',
            lifecycleStateSince: Date.now(),
            archivedBy: 'cli',
            archiveReason: 'Session ended',
          }
      ));
      session.sendSessionDeath(sleepingExit);
      await session.flush();
      await session.close();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Session close failed:`, error);
    }
  }
}

/** CodeBuddy stores completed ACP conversations under the CLI's config home. */
async function confirmCodeBuddyTranscript(id: string): Promise<boolean> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,127}$/.test(id)) return false;
  const projects = join(process.env.CODEBUDDY_CONFIG_DIR?.trim() || join(homedir(), '.codebuddy'), 'projects');
  for (const project of await readdir(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    try {
      const file = await open(join(projects, project.name, id + '.jsonl'), 'r');
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size === 0) return false;
        await file.sync();
        return true;
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return false;
}
