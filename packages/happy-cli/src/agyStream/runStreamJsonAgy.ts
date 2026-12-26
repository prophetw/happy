import { redact } from 'happy-agent/automation';
import { ensureSessionDeliveryCursor, readSessionDeliveryCursor } from '@/claude/sessionDeliveryCursor';
/**
 * Agy Session Runner
 *
 * Entry point for agy (Antigravity CLI) agent sessions, following the runOpenClaw.ts
 * pattern. The daemon spawns this as:
 *   `node dist/index.mjs agy --happy-starting-mode remote --started-by daemon`
 *
 * agy is executed with `--output-format stream-json`, and this runner drives an AgyBackend
 * that maps its structured events (text deltas, tool calls, tool results, thinking) into
 * Happy's ACP Session envelopes and mobile/web UI.
 *
 * Happy session lifecycle is fully decoupled from the agy subprocess: the Happy session
 * stays alive across turns, and dynamically binds to the agy conversation ID.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import React from 'react';
import { render, type Instance as InkInstance } from 'ink';
import { backendIdleSleep, createTaskIdleSleep, taskWakeAfterSeq } from '@/daemon/taskIdleSleep';
import { releaseOwnProcessTree, snapshotOwnedDescendants, taskBackendIdle } from '@/codex/taskSleepProcesses';
import { AgyBackend } from './AgyBackend';
import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import { AcpSessionManager } from '@/agent/acp/AcpSessionManager';
import { classifyAgyFailure, createEnvelope, executorFailureWire, type SessionEnvelope } from '@slopus/happy-wire';
import { logger } from '@/ui/logger';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { Credentials, readSettings } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { decodeBase64, encodeBase64 } from '@/api/encryption';
import { createDotSteerHandler } from '@/api/dotSteer';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import {
  activateManualWakePresence,
  applyManualSleepMetadata,
  applyManualWakeMetadata,
  FRESH_CONTEXT_WAKE_NOTICE,
  registerSleepSessionHandler,
  sleepPolicyReasonMessage,
} from '@/daemon/registerSleepSessionHandler';
import { connectionState } from '@/utils/serverConnectionErrors';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { AgyDisplay } from '@/ui/ink/AgyDisplay';
import type { AgentMessage } from '@/agent/core';
import type { Session as ApiSession, PermissionMode } from '@/api/types';
import type { SessionNotificationKind } from '@/api/pushNotifications';
import { normalizeRemotePermissionMode } from '@/claude/utils/permissionMode';
import { createAgyBackend, shouldUseSdkEngine } from './createAgyBackend';
import { AgyAcpBackend } from './AgyAcpBackend';
import { agyStreamJsonPermissionError, bypassesAgyApprovals, unsupportedAgyPermission } from './permissionModes';
import { mergeAcpSessionConfigIntoMetadata } from '@/agent/acp/sessionConfigMetadata';
import { DEFAULT_AGY_MODEL, defaultAgyStreamModel } from './constants';
import { discoverAgyModels, resolveAgyModelSelection } from './discoverModels';
import { extractSessionTitle } from './title';
import {
  readAgyConversationTitle,
  scheduleAgyTitleSync,
} from './conversationSummary';
import { parseSpecialCommand } from '@/parsers/specialCommands';
import { fetchAgyUsage, formatAgyUsageMarkdown, formatAgyUsageTerminal } from './usage';
import {
  discoverAgySkillsFilesystem,
  fetchAgySkills,
  formatAgySkillsMarkdown,
  formatAgySkillsTerminal,
  getAgySkillCommandNames,
} from './skills';
import { downloadAgyFileEventAttachment } from './attachmentEvents';
import { detectSupportedImageType, formatAgyPromptWithAttachments, prepareAgyImageAttachments } from './imageInput';
import { formatSessionFilePrompt, prepareSessionFileAttachments, splitImageAndFileAttachments } from '@/utils/fileAttachment';
import { AgyPermissionHandler } from './permissionHandler';
import { AgyTurnCancelledError, AgyTurnError, AgyTurnUnconfirmedError } from './types';
import { AgyTokenSpeedTracker } from './tokenSpeed';
import { AgyTurnProgress } from './turnProgress';
import { speedSampleUsage } from '@/utils/tokenSpeed';
import { AgyQuotaStore, type AgyStatusLineQuota } from './statusLine';
import {
  buildAgyUsageEnvelope,
  buildUsageEnvelopeFromContextWindow,
  buildAgyUsageLimits,
  buildAgyUsageLimitsRefresh,
} from './usageBridge';
import type { UsageLimitsRefresh } from '@/api/types';

export interface RunStreamJsonAgyOptions {
  credentials: Credentials;
  startedBy?: 'daemon' | 'terminal';
  verbose?: boolean;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  dangerouslySkipPermissions?: boolean;
  resumeConversationId?: string;
  /** Raw --engine value from the CLI; interpreted by the runAgy dispatcher. */
  engine?: string;
  /** Pins the backend factory: 'cli' forces the stream-json engine, 'sdk' the Python bridge. */
  forceEngine?: 'sdk' | 'cli' | 'acp';
}

export function wslCommandGuidance(prompt: string, release = os.release()): string {
  if (!/microsoft|wsl/i.test(release) || !prompt.trim() || prompt.trimStart().startsWith('/')) return prompt;
  return prompt + '\n\n<environment_hint>WSL command PTYs may leave Windows programs waiting for a cursor reply. '
    + 'For noninteractive PowerShell commands that explicitly need no stdin, use powershell.exe -NoProfile -NonInteractive '
    + '-Command \'...\' </dev/null and propagate $LASTEXITCODE for native commands. Preserve input for pipes, scripts '
    + 'reading stdin and interactive tools. If a command stalls, verify its outcome before repeating side effects.</environment_hint>';
}

export async function runStreamJsonAgy(opts: RunStreamJsonAgyOptions): Promise<void> {
  const verbose = opts.verbose === true;
  const sessionTag = randomUUID();
  connectionState.setBackend('agy');

  const log = (msg: string) => {
    logger.debug(`[agy] ${msg}`);
    if (verbose) {
      console.log(`[agy] ${msg}`);
    }
  };

  const api = await ApiClient.create(opts.credentials);
  const settings = await readSettings();
  if (!settings?.machineId) {
    throw new Error('No machine ID found in settings');
  }

  await api.getOrCreateMachine({
    machineId: settings.machineId,
    metadata: initialMachineMetadata,
  });

  const initialPermissionMode: PermissionMode =
    opts.permissionMode ?? (opts.dangerouslySkipPermissions ? 'bypassPermissions' : 'default');
  const acp = opts.forceEngine === 'acp';
  const native = acp || !shouldUseSdkEngine({ cwd: process.cwd(), permissionMode: initialPermissionMode,
    forceEngine: opts.forceEngine === 'sdk' ? 'sdk' : opts.forceEngine === 'cli' ? 'cli' : undefined });
  const discoveredModels = acp ? [] : await discoverAgyModels({ log });
  const catalogDefault = native ? defaultAgyStreamModel(discoveredModels) : DEFAULT_AGY_MODEL;
  const initialModel = resolveAgyModelSelection(opts.model, opts.effort, discoveredModels) ?? catalogDefault ?? DEFAULT_AGY_MODEL;

  const initialConversationId = opts.resumeConversationId;

  const { state, metadata } = createSessionMetadata({
    flavor: 'agy',
    machineId: settings.machineId,
    startedBy: opts.startedBy,
    dangerouslySkipPermissions: bypassesAgyApprovals(initialPermissionMode),
  });
  metadata.agyEngine = acp ? 'acp' : native ? 'stream-json' : 'sdk';
  metadata.models = discoveredModels.map((m) => ({
    code: m.code,
    value: m.value,
    description: m.description ?? null,
  }));
  const reportedEffort = (model: string) => /\((low|medium|high|xhigh|extra|max)\)$/i.exec(model)?.[1].toLowerCase();
  if (!acp) {
    metadata.currentModelCode = initialModel;
    metadata.currentThoughtLevelCode = reportedEffort(initialModel);
  }

  const initialSkills = await discoverAgySkillsFilesystem({ cwd: process.cwd() });
  const initialSkillCommands = getAgySkillCommandNames(initialSkills);
  metadata.slashCommands = Array.from(
    new Set(['usage', 'clear', 'compact', 'skills', ...initialSkillCommands]),
  );
  if (initialSkillCommands.length > 0) {
    metadata.skills = initialSkillCommands;
  }

  if (initialConversationId) {
    if (acp) metadata.agyAcpSessionId = initialConversationId;
    else metadata.agyConversationId = initialConversationId;
    const initialDbTitle = readAgyConversationTitle(initialConversationId, { log });
    if (initialDbTitle) {
      metadata.summary = {
        text: initialDbTitle,
        updatedAt: Date.now(),
      };
      log(`Restored session title from agy DB: "${initialDbTitle}"`);
    }
  }

  // Check for session reconnection env vars (set by daemon for resume-in-place)
  const reconnectSessionId = process.env.HAPPY_RECONNECT_SESSION_ID;
  const reconnectKeyBase64 = process.env.HAPPY_RECONNECT_ENCRYPTION_KEY;
  const reconnectVariant = process.env.HAPPY_RECONNECT_ENCRYPTION_VARIANT as 'legacy' | 'dataKey' | undefined;
  const reconnectSeq = process.env.HAPPY_RECONNECT_SEQ;
  const reconnectMetadataVersion = process.env.HAPPY_RECONNECT_METADATA_VERSION;
  const reconnectAgentStateVersion = process.env.HAPPY_RECONNECT_AGENT_STATE_VERSION;

  const freshContextWake = process.env.HAPPY_WAKE_FRESH_CONTEXT === '1';
  delete process.env.HAPPY_WAKE_FRESH_CONTEXT;
  const { policy: sleepPolicy, scope: sleepScope } = backendIdleSleep(metadata, !settings.sandboxConfig?.enabled, native);
  metadata.sleep = sleepPolicy;
  const wakeAfterSeq = taskWakeAfterSeq(sleepScope, reconnectSessionId, initialConversationId);
  const reconnecting = reconnectSessionId && reconnectKeyBase64 && reconnectVariant;
  if (wakeAfterSeq !== undefined && !reconnecting) throw new Error('AGY task wake is missing the saved session key.');
  let response: ApiSession | null;
  if (reconnecting) {
    logger.debug(`[START] Reconnecting to existing agy session ${reconnectSessionId}`);
    response = {
      id: reconnectSessionId,
      seq: parseInt(reconnectSeq || '0', 10),
      encryptionKey: decodeBase64(reconnectKeyBase64),
      encryptionVariant: reconnectVariant,
      metadata,
      metadataVersion: parseInt(reconnectMetadataVersion || '0', 10),
      agentState: state,
      agentStateVersion: parseInt(reconnectAgentStateVersion || '0', 10),
    };
  } else {
    response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });
  }
  if (response) {
    log(`Happy Session ID: ${response.id}`);
  }

  const deliveredSeq = native && response
    ? reconnecting ? readSessionDeliveryCursor(response.id) : ensureSessionDeliveryCursor(response.id)
    : null;
  const receiveAfter = wakeAfterSeq === undefined ? deliveredSeq : Math.max(wakeAfterSeq, deliveredSeq ?? 0);

  let session: ApiSessionClient;
  let permissionHandler: AgyPermissionHandler;
  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state,
    response: reconnecting && response && wakeAfterSeq === undefined ? { ...response, metadataVersion: -1 } : response,
    sessionOptions: {
      ...(sleepScope && { requireOutboxReceipts: true }),
      ...(receiveAfter !== null && { initialReceivedSeq: receiveAfter }),
      ...(wakeAfterSeq !== undefined && { deferMessageReception: true }),
    },
    onSessionSwap: (newSession) => {
      session = newSession;
      if (permissionHandler) {
        permissionHandler.updateSession(newSession);
      }
    },
  });
  session = initialSession;
  if (reconnecting) {
    session.suppressNextArchiveSignal();
    // Legacy sessions have no delivery receipt. Reuse the established legacy
    // policy, which honors a queued resume's explicit pre-launch cursor.
    if (native && deliveredSeq === null && wakeAfterSeq === undefined) session.skipExistingMessages();
  }
  if (reconnecting && wakeAfterSeq === undefined) {
    await Promise.resolve(session.updateMetadata(current => {
      const woken = applyManualWakeMetadata({
        ...current,
        hostPid: metadata.hostPid,
        lifecycleState: 'running',
        lifecycleStateSince: Date.now(),
        archivedBy: undefined,
        ...(metadata.automationTask && { automationTask: true }),
        ...(!acp && { currentModelCode: initialModel, currentThoughtLevelCode: reportedEffort(initialModel) }),
      }, { freshContext: freshContextWake });
      if (freshContextWake) {
        delete woken.agyConversationId;
        delete woken.agyAcpSessionId;
      }
      return woken;
    })).then(() => activateManualWakePresence(session));
  }

  const notifySession = (kind: SessionNotificationKind, data: Record<string, unknown>) => {
    try {
      api.push().sendSessionNotification({
        kind,
        metadata: session.getMetadata(),
        data: { ...data, sessionId: session.sessionId, provider: 'agy' },
      });
    } catch (error) {
      logger.debug('[agy] Failed to send session notification:', error);
    }
  };

  permissionHandler = new AgyPermissionHandler(session, (requestId, tool) => {
    notifySession('permission', { requestId, tool, type: 'permission_request' });
  });
  permissionHandler.reset('Previous CLI process exited before responding');
  permissionHandler.setPermissionMode(initialPermissionMode);

  const reportSessionStarted = async () => {
    if (!response || wakeAfterSeq !== undefined) return;
    try {
      const registered = await notifyDaemonSessionStarted(response.id, metadata, {
        encryptionKey: encodeBase64(response.encryptionKey),
        encryptionVariant: response.encryptionVariant,
        seq: response.seq,
        metadataVersion: response.metadataVersion,
        agentStateVersion: response.agentStateVersion,
      });
      if (acp && opts.startedBy === 'daemon' && registered?.status !== 'ok') {
        throw new Error('The daemon did not acknowledge the AGY ACP session.');
      }
    } catch (error) {
      if (acp && opts.startedBy === 'daemon') throw error;
      logger.debug('[agy] Failed to report session to daemon:', error);
    }
  };

  type AgyTurnMode = { permissionMode?: PermissionMode; model?: string; effort?: string | null; modelOneShot?: boolean };
  const sessionManager = new AcpSessionManager(native ? { streamOutput: acp, nativeToolIds: acp || 'stream-json' } : undefined);
  const messageQueue = new MessageQueue2<AgyTurnMode>((mode) => JSON.stringify(mode));
  let shouldExit = false;
  let abortController = new AbortController();
  let thinking = false;
  let abortCount = 0;
  let sentCommandGuidance = false;
  const tokenSpeed = new AgyTokenSpeedTracker();
  let progress: AgyTurnProgress | undefined;

  let displayedModel = initialModel;
  let reportedModel = initialModel;
  let permissionMode = initialPermissionMode;
  function turnPermissionError(requested: PermissionMode | undefined): string | undefined {
    return unsupportedAgyPermission(requested) ?? (
      native && !acp && requested && requested !== initialPermissionMode && !bypassesAgyApprovals(requested)
        ? agyStreamJsonPermissionError
        : undefined
    );
  }
  // Last model/effort selection received from the app (message meta). Unlike the
  // per-message mode below, these persist across turns so an effort-only update
  // re-combines with the current model, mirroring the legacy engine's contract.
  let selectedModel = opts.model;
  let selectedEffort: string | null | undefined = opts.effort;

  const acpBackend = acp ? new AgyAcpBackend({
    cwd: process.cwd(), conversationId: initialConversationId, permissionMode: initialPermissionMode,
    permissionHandler, model: opts.model, effort: opts.effort,
  }) : undefined;
  const backend = acpBackend ?? createAgyBackend({
    cwd: process.cwd(),
    permissionMode: initialPermissionMode,
    model: initialModel,
    models: discoveredModels,
    conversationId: initialConversationId,
    requireOriginalConversation: native,
    forceEngine: native ? 'cli' : 'sdk',
    onStepUpdate: step => tokenSpeed.observeStep(step),
    log,
    onConversationId: (cid) => {
      if (metadata.agyConversationId !== cid) {
        metadata.agyConversationId = cid;
        session.updateMetadata((currentMetadata) => ({
          ...currentMetadata,
          agyConversationId: cid,
        }));
        log(`Persisted agy conversation ID to session metadata: ${cid}`);
      }
      const existingDbTitle = readAgyConversationTitle(cid, { log });
      if (existingDbTitle && existingDbTitle !== metadata.summary?.text) {
        metadata.summary = {
          text: existingDbTitle,
          updatedAt: Date.now(),
        };
        session.updateMetadata((currentMetadata) => ({
          ...currentMetadata,
          summary: metadata.summary,
        }));
        log(`Synced model-generated session title from agy DB: "${existingDbTitle}"`);
      }
    },
  });

  // Historical ACP sessions did not opt in. A wake must preserve the original
  // binding as well as re-checking the new native process's capabilities.
  const steerEligible = metadata.automationTask && (reconnecting
    ? process.env.HAPPY_AGY_DOT_STEER_VERSION === '1' : !initialConversationId);
  let steerRegistered = false;
  const publishAcpConfig = async () => {
    if (!acpBackend) return;
    const dotSteerVersion = steerEligible && acpBackend.supportsSteering ? 1 as const : undefined;
    if (dotSteerVersion && !steerRegistered) {
      session.rpcHandlerManager.registerHandler('dot-steer', createDotSteerHandler({
        get sessionId() { return session.sessionId; },
        hasInput: (seq, id) => session.hasInput(seq, id),
      }, input => acpBackend.steer(input)));
      steerRegistered = true;
    }
    const id = acpBackend.getConversationId() ?? undefined;
    const config = acpBackend.config;
    const patch = {
      ...mergeAcpSessionConfigIntoMetadata({}, config),
      dangerouslySkipPermissions: bypassesAgyApprovals(permissionMode),
      dotSteerVersion,
    };
    if (config.configOptions && !patch.thoughtLevels) patch.thoughtLevels = [];
    const modelName = patch.models?.find(model => model.code === patch.currentModelCode)?.value;
    displayedModel = modelName ?? patch.currentModelCode ?? displayedModel;
    const prior = session.getMetadata();
    const unchanged = prior?.agyAcpSessionId === id && prior?.agyAcpPermissionMode === permissionMode
      && prior?.dotSteerVersion === dotSteerVersion
      && prior?.dangerouslySkipPermissions === patch.dangerouslySkipPermissions
      && prior?.currentModelCode === patch.currentModelCode
      && prior?.currentThoughtLevelCode === patch.currentThoughtLevelCode
      && prior?.currentOperatingModeCode === patch.currentOperatingModeCode
      && JSON.stringify(prior?.models) === JSON.stringify(patch.models)
      && JSON.stringify(prior?.operatingModes) === JSON.stringify(patch.operatingModes)
      && JSON.stringify(prior?.thoughtLevels) === JSON.stringify(patch.thoughtLevels);
    Object.assign(metadata, patch, { agyAcpSessionId: id, agyAcpPermissionMode: permissionMode });
    if (unchanged) return;
    await session.updateMetadata(current => ({
      ...mergeAcpSessionConfigIntoMetadata(current, config), ...patch,
      agyEngine: 'acp', agyAcpSessionId: id, agyAcpPermissionMode: permissionMode,
    }), true);
  };

  const nativeBackend = acpBackend ?? (backend instanceof AgyBackend ? backend : undefined);
  if (wakeAfterSeq !== undefined && !nativeBackend) {
    await session.close();
    throw new Error('AGY task wake requires the original native AGY engine.');
  }
  const taskSleep = sleepScope && response && nativeBackend
    ? createTaskIdleSleep(session, response, wakeAfterSeq, {
      policy: sleepPolicy,
      ordinary: typeof sleepScope !== 'string',
      resume: () => ({ permissionMode: acpBackend ? metadata.agyAcpPermissionMode : permissionMode, model: acpBackend ? session.getMetadata()?.currentModelCode : displayedModel,
        ...(acpBackend ? { effort: session.getMetadata()?.currentThoughtLevelCode } : {}),
      }),
    }) : undefined;

  // Terminal UI (only with a real TTY; the daemon runs headless).
  const messageBuffer = new MessageBuffer();
  const hasTTY = Boolean(process.stdout.isTTY && process.stdin.isTTY);
  let inkInstance: InkInstance | null = null;

  const sendEnvelopes = (envelopes: SessionEnvelope[]) => {
    for (const envelope of envelopes) {
      session.sendSessionProtocolMessage(envelope);
    }
  };

  let lastContextUsage: SessionEnvelope['usage'];
  let hasAcpContextUsage = false;
  const sendUsageEnvelope = (envelope: SessionEnvelope | null) => {
    if (!envelope) return;
    lastContextUsage = envelope.usage;
    const rate = tokenSpeed.tokensPerSecond;
    const sample = tokenSpeed.sample;
    sendEnvelopes([envelope.usage
      ? {
          ...envelope,
          usage: {
            ...envelope.usage,
            ...tokenSpeed.generationUsage,
            ...(rate !== undefined ? {
              output_tokens_per_second: rate,
              output_tokens_per_second_scope: 'model_request',
              ...speedSampleUsage(sample),
            } : {}),
          },
        }
      : envelope]);
  };

  const onBackendMessage = (msg: AgentMessage) => {
    progress?.observe(msg);
    if (verbose) {
      log(`Backend message: ${msg.type}`);
    }

    if (msg.type === 'event' && msg.name === 'agy-notice' && backend instanceof AgyBackend) {
      const { text, callId } = msg.payload as { text: string; callId?: string };
      sendEnvelopes(sessionManager.service(text, callId));
      return;
    }
    if (msg.type === 'event' && msg.name === 'agy_context_usage') {
      const { used, size } = msg.payload as { used: number; size: number };
      hasAcpContextUsage = true;
      sendUsageEnvelope(createEnvelope('agent', { t: 'service', text: '' }, {
        usage: { input_tokens: used, output_tokens: 0, context_window: size },
      }));
    } else if (msg.type === 'token-count') {
      tokenSpeed.update(msg);
      if (msg.agy_usage_scope === 'acp_turn' && hasAcpContextUsage) return;
      const usageEnv = buildAgyUsageEnvelope(msg as Record<string, unknown>, displayedModel, lastContextUsage);
      sendUsageEnvelope(usageEnv);
    } else if (msg.type === 'model-output' && msg.textDelta) {
      messageBuffer.addMessage(msg.textDelta, 'assistant');
    } else if (msg.type === 'tool-call') {
      messageBuffer.addMessage(`🔧 ${msg.toolName}`, 'status');
      if (!acpBackend && !msg.alreadyFinished) permissionHandler.handleToolCall(msg.callId, msg.toolName, msg.args).catch((err) => {
        logger.debug('[agy] Tool permission rejected or aborted:', err);
      });
    } else if (msg.type === 'tool-result') {
      permissionHandler.completeToolCall(msg.callId, msg.toolName, (msg as any).result);
    } else if (msg.type === 'permission-request') {
      tokenSpeed.interrupt();
      const payload = (msg as any).payload || {};
      session.sendAgentMessage('agy', {
        type: 'permission-request',
        permissionId: msg.id,
        toolName: payload.toolName || (msg as any).reason || 'unknown',
        description: (msg as any).reason || payload.toolName || '',
        options: payload,
      });
    } else if (msg.type === 'status') {
      const nextThinking = msg.status === 'running';
      if (thinking !== nextThinking) {
        thinking = nextThinking;
        session.keepAlive(thinking, 'remote');
      }
      if (msg.status === 'error' && msg.detail) {
        messageBuffer.addMessage(`Error: ${msg.detail}`, 'status');
      }
    }

    // The turn owner publishes one redacted failure notice alongside its outcome.
    if (msg.type !== 'status' || msg.status !== 'error') sendEnvelopes(sessionManager.mapMessage(msg));
  };

  backend.onMessage(onBackendMessage);

  // The most recent on-demand/native quota query outcome. Cached windows keep
  // their own capture time; this only describes how fresh the query is, so a
  // failed refresh never makes old values look newly queried.
  let lastUsageRefresh: UsageLimitsRefresh | undefined;
  // Lets the popup RPC await the state write it would otherwise duplicate.
  let pendingUsageStateSync: Promise<void> | undefined;
  let pendingUsageStateRefresh: UsageLimitsRefresh | undefined;

  const syncUsageState = (quota?: AgyStatusLineQuota | null): Promise<void> | undefined => {
    if (taskSleep?.closing) return undefined;
    const store = AgyQuotaStore.getInstance();
    const effectiveQuota = quota ?? store.getQuota();
    if (!hasAcpContextUsage && effectiveQuota?.contextWindow) {
      const activeConversationId = (acpBackend ? metadata.agyAcpSessionId : metadata.agyConversationId);
      const usageEnv = buildUsageEnvelopeFromContextWindow(
        effectiveQuota.contextWindow,
        displayedModel,
        activeConversationId,
      );
      // Statusline snapshots update context counts without clearing the last
      // speed measured for this conversation.
      sendUsageEnvelope(usageEnv);
    }
    const limits = buildAgyUsageLimits(effectiveQuota, displayedModel, Date.now(), lastUsageRefresh);
    if (limits && limits.windows.length > 0) {
      pendingUsageStateSync = session.updateAgentState((current) => ({
        ...current,
        usageLimits: limits,
      }));
      pendingUsageStateRefresh = lastUsageRefresh;
      return pendingUsageStateSync;
    }
    return undefined;
  };

  const quotaStore = AgyQuotaStore.getInstance();
  quotaStore.loadFromFile();
  syncUsageState();

  // The statusLine file is only agy's cached snapshot: agy can keep the same
  // quota values for hours while the file mtime keeps refreshing, and it is
  // shared by every agy session on the machine. Ask the native command for
  // the account's live quota at startup and after every turn; the statusLine
  // channel still supplies context and acts as the fallback when the command
  // is unavailable or rate-limited. AgyQuotaStore keeps native windows from
  // being overwritten by a stale file until the account changes.
  const refreshUsage = async (): Promise<UsageLimitsRefresh> => {
    const attemptedAt = Date.now();
    let usageStatus: Awaited<ReturnType<typeof fetchAgyUsage>>;
    try {
      usageStatus = await fetchAgyUsage({ log });
    } catch {
      lastUsageRefresh = {
        state: 'failed',
        lastSuccessAt: lastUsageRefresh?.lastSuccessAt ?? null,
        attemptedAt,
        retryAt: null,
      };
      void syncUsageState();
      return lastUsageRefresh;
    }
    lastUsageRefresh = buildAgyUsageLimitsRefresh(usageStatus, attemptedAt);
    if (usageStatus.source === 'agy-cli' && !usageStatus.error) {
      quotaStore.updateFromUsageStatus(usageStatus);
    } else {
      // A failed refresh keeps the cached windows but still publishes why the
      // displayed values were not refreshed.
      void syncUsageState();
    }
    return lastUsageRefresh;
  };

  const unsubscribeQuota = quotaStore.subscribe((quota) => {
    syncUsageState(quota);
  });
  // Subscribe before the first native refresh so its result always reaches
  // agentState even if the command answers unusually quickly.
  void refreshUsage();

  const watchedPaths: string[] = [];
  const candidateStatusFiles = [
    path.join(os.homedir(), '.gemini/antigravity-cli/statusline-state.json'),
    path.join(os.homedir(), '.config/gemini/statusline-state.json'),
    path.join(os.homedir(), '.happy/agy-statusline.json'),
  ];
  for (const p of candidateStatusFiles) {
    if (fs.existsSync(p)) {
      watchedPaths.push(p);
      try {
        fs.watchFile(p, { interval: 2000 }, () => {
          quotaStore.loadFromFile(p);
        });
      } catch {
        // ignore watch errors
      }
    }
  }

  if (hasTTY) {
    const DisplayComponent = () =>
      React.createElement(AgyDisplay, {
        messageBuffer,
        logPath: process.env.DEBUG ? logger.getLogPath() : undefined,
        currentModel: displayedModel,
        onExit: async () => {
          logger.debug('[agy] Exiting agent via Ctrl-C');
          shouldExit = true;
          await handleAbort();
        },
      });

    inkInstance = render(React.createElement(DisplayComponent), {
      exitOnCtrlC: false,
      patchConsole: false,
    });
    messageBuffer.addMessage(`[MODEL:${displayedModel}]`, 'system');

    process.stdin.resume();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.setEncoding('utf8');
  }

  session.onFileEvent((fileEvent) => {
    const ev = fileEvent.content.data?.ev;
    if (ev) {
      log(`File event received: ${ev.name} (${ev.size} bytes, ref: ${ev.ref})`);
      session.trackAttachmentDownload(downloadAgyFileEventAttachment(session, fileEvent));
    }
  });

  session.onUserMessage(async (message) => {
    taskSleep?.received(message.seq);
    const attachmentsForThisMessage = await session.drainAttachmentsForUserMessage();
    const hasText = Boolean(message.content.text && message.content.text.trim().length > 0);
    const hasAttachments = Boolean(attachmentsForThisMessage && attachmentsForThisMessage.length > 0);
    if (!hasText && !hasAttachments) {
      taskSleep?.settledWithoutCheckpoint(message.seq);
      return;
    }

    const promptText = message.content.text ?? '';
    const specialCommand = hasText ? parseSpecialCommand(promptText) : null;
    // Read-only commands never start a model turn. Their message meta is not a
    // model or permission choice for this session: a client that still attaches
    // the account default to /usage would otherwise re-model — and restart — a
    // session that was launched with another model.
    const readOnlyCommand = specialCommand?.type === 'clear'
      || specialCommand?.type === 'usage' || specialCommand?.type === 'skills';
    const requestedPermissionMode = normalizeRemotePermissionMode(message.meta?.permissionMode);
    const permissionError = turnPermissionError(requestedPermissionMode);
    let turnModelSelection = selectedModel;
    const isOneShotModel = !readOnlyCommand && !permissionError && message.meta?.modelOneShot === true && Boolean(message.meta?.model);
    if (!readOnlyCommand && !permissionError) {
      if (message.meta?.model) {
        turnModelSelection = message.meta.model;
        if (!isOneShotModel) {
          selectedModel = message.meta.model;
        }
      }
      if (message.meta && 'effort' in message.meta) {
        // null means reset: normalizeAgyEffort falls back to the default effort.
        selectedEffort = message.meta.effort;
      }
    }

    const mode: AgyTurnMode = {
      permissionMode: requestedPermissionMode,
      model: acpBackend ? turnModelSelection : resolveAgyModelSelection(turnModelSelection, selectedEffort, discoveredModels),
      ...(acpBackend ? { effort: selectedEffort } : {}),
      ...(isOneShotModel ? { modelOneShot: true } : {}),
    };

    if (hasText) {
      if (specialCommand?.type === 'clear') {
        log('Detected /clear command');
        messageQueue.pushIsolateAndClear(promptText, mode, attachmentsForThisMessage, message.seq);
        return;
      }
      if (specialCommand?.type === 'usage') {
        log('Detected /usage command');
        messageQueue.pushIsolated(promptText, mode, attachmentsForThisMessage, message.seq);
        return;
      }
      if (specialCommand?.type === 'skills') {
        log('Detected /skills command');
        messageQueue.pushIsolated(promptText, mode, attachmentsForThisMessage, message.seq);
        return;
      }

      messageBuffer.addMessage(promptText, 'user');
    }

    if (hasAttachments) {
      messageBuffer.addMessage(`📎 [${attachmentsForThisMessage.length} image attachment(s)]`, 'user');
    }

    messageQueue.push(promptText, mode, attachmentsForThisMessage, taskSleep || nativeBackend || permissionError ? message.seq : undefined);
  });
  session.keepAlive(thinking, 'remote');

  const keepAliveInterval = setInterval(() => {
    session.keepAlive(thinking, 'remote');
    progress?.check();
  }, 2000);

  async function handleAbort() {
    log('Abort requested');
    // Mark cancellation before awaiting the backend: it may resolve the turn
    // while cancel() itself is still settling (notably the SDK bridge).
    abortCount += 1;
    progress = undefined;
    tokenSpeed.interrupt();
    permissionHandler.abortAll();
    try {
      if (acpBackend) await acpBackend.cancel();
      else await backend.cancel(sessionTag);
    } catch (error) {
      logger.debug('[agy] Abort failed:', error);
    }
    thinking = false;
    session.keepAlive(false, 'remote');
    abortController.abort();
    abortController = new AbortController();
  }

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  // The app asks for this when the quota popup opens. It reuses the same
  // supported read-only `agy usage --json` query as /usage: no model turn, no
  // chat message, and same-account in-flight queries and rate limits are
  // merged inside fetchAgyUsage. Publish the finished state before replying so
  // the client never labels the old windows as fresh.
  session.rpcHandlerManager.registerHandler('agy-usage-refresh', async () => {
    const refresh = await refreshUsage();
    // The successful path already published through the quota-store listener;
    // await that exact write instead of issuing a second, identical one.
    if (pendingUsageStateSync && pendingUsageStateRefresh === refresh) {
      await pendingUsageStateSync;
    } else {
      await syncUsageState();
    }
    return refresh;
  });
  registerKillSessionHandler(session.rpcHandlerManager, async () => {
    shouldExit = true;
    messageQueue.close();
    await handleAbort();
  });
  let manualForceSleep = false;
  registerSleepSessionHandler(session.rpcHandlerManager, async (params) => {
    if (params?.force) {
      const wasActive = thinking || Boolean(nativeBackend?.hasPendingTools()) || Object.keys(session.getAgentState()?.requests ?? {}).length > 0;
      const interrupted = wasActive || params.interrupted === true;
      manualForceSleep = true;
      shouldExit = true;
      session.pauseMessageReception();
      messageQueue.close();
      if (interrupted) {
        await handleAbort();
      }
      const hasNativeId = Boolean(acpBackend ? metadata.agyAcpSessionId : (metadata.agyConversationId || backend.getConversationId()));
      try {
        await session.updateMetadata(current => applyManualSleepMetadata(current, {
          policy: sleepPolicy,
          interrupted,
          nativeContinuity: current.sleep?.nativeContinuity ?? (hasNativeId ? 'native' : 'fresh-context'),
        }), true);
      } catch (error) {
        logger.debug('[agy] Failed to stamp forced manual sleep metadata:', error);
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
    if (!taskSleep || !sleepScope || !nativeBackend) {
      return {
        success: false,
        reason: sleepPolicy.reason,
        message: sleepPolicyReasonMessage(sleepPolicy.reason),
      };
    }
    return await taskSleep.requestManualSleep(() => {
      if (thinking || nativeBackend.isBusy() || (params?.unused && nativeBackend.hasPendingTools())) return 'native-work';
      if (messageQueue.size() > 0 || session.hasPendingAttachments()) return 'pending-input';
      return undefined;
    }, params);
  });

  let cancelActiveTitleSync: (() => void) | null = null;

  try {
    await backend.startSession();
    if (acpBackend) await publishAcpConfig();
    await reportSessionStarted();
    if (taskSleep && wakeAfterSeq !== undefined) {
      if (!acpBackend) await session.updateMetadata(current => ({
        ...current, automationTask: true, currentModelCode: initialModel,
        currentThoughtLevelCode: reportedEffort(initialModel),
      }));
      await taskSleep.wake(initialConversationId!);
    }
    log('Backend ready');
    if (reconnecting && freshContextWake) {
      session.sendSessionEvent({ type: 'message', message: FRESH_CONTEXT_WAKE_NOTICE });
    }
    session.sendSessionEvent({ type: 'ready' });

    while (!shouldExit) {
      const signal = abortController.signal;
      if (taskSleep && sleepScope && nativeBackend && await taskSleep.trySleep(
        () => !shouldExit && !signal.aborted && !thinking && messageQueue.size() === 0
          && !nativeBackend.isBusy(),
        async id => {
          const pid = nativeBackend.idleProcessPID();
          const noChildIdle = pid === undefined && nativeBackend.isIdleWithoutChild();
          if (pid === undefined && !noChildIdle) return false;
          if (!await nativeBackend.hasSavedConversation(id)) return false;
          const processes = await taskBackendIdle(sleepScope, pid ?? null);
          if (!processes.idle) {
            logger.debug('[Task sleep] Process check declined', { reason: processes.reason, pid: processes.pid });
            return processes;
          }
          if (nativeBackend.hasPendingTools()) {
            if (nativeBackend instanceof AgyBackend) {
              await nativeBackend.reconcilePendingTools();
            }
            if (nativeBackend.hasPendingTools()) {
              logger.debug('[Task sleep] Pending native tool check declined');
              return 'native-work';
            }
          }
          return true;
        },
      )) break;
      const waitSignal = taskSleep?.waitSignal(signal) ?? signal;
      const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
      if (!batch) {
        if (shouldExit) break;
        if (waitSignal.aborted) continue;
        break;
      }
      const abortCountAtTurnStart = abortCount;

      const specialCommand = parseSpecialCommand(batch.message);
      // A local read-only command answers without the backend. Applying a mode
      // from its envelope would restart the persistent agy process for a turn
      // that never runs, so only real turns may change the running selection.
      const readOnlyCommand = specialCommand.type === 'clear'
        || specialCommand.type === 'usage' || specialCommand.type === 'skills';
      const permissionError = !readOnlyCommand && turnPermissionError(batch.mode.permissionMode);
      if (permissionError) {
        session.markUserMessageDelivered(batch.seq);
        sendEnvelopes(sessionManager.startTurn());
        sendEnvelopes([createEnvelope('agent', { t: 'service', text: permissionError })]);
        sendEnvelopes(sessionManager.endTurn('failed'));
        taskSleep?.completed(batch.seq, backend.getConversationId());
        session.sendSessionEvent({ type: 'ready' });
        continue;
      }
      if (!readOnlyCommand) {
        if (batch.mode.permissionMode) {
          permissionMode = batch.mode.permissionMode;
          backend.setPermissionMode(permissionMode);
          permissionHandler.setPermissionMode(permissionMode);
        }
        if (acpBackend) {
          acpBackend.setModelSelection(batch.mode.model, batch.mode.effort);
        } else if ('setModel' in backend && batch.mode.model && batch.mode.model !== displayedModel) {
          displayedModel = batch.mode.model;
          backend.setModel(displayedModel);
          syncUsageState();
          if (hasTTY) {
            messageBuffer.addMessage(`[MODEL:${displayedModel}]`, 'system');
          }
        }
      }

      if (nativeBackend && readOnlyCommand) {
        session.markUserMessageDelivered(batch.seq);
      }
      if (specialCommand.type === 'clear') {
        log('Handling /clear command - resetting agy session');
        sentCommandGuidance = false;
        cancelActiveTitleSync?.();
        cancelActiveTitleSync = null;
        await backend.reset();
        tokenSpeed.reset();
        lastContextUsage = undefined;
        hasAcpContextUsage = false;
        permissionHandler.reset();
        delete metadata.agyConversationId;
        delete metadata.agyAcpSessionId;
        delete metadata.agyAcpPermissionMode;
        delete metadata.summary;
        session.updateMetadata((currentMetadata) => {
          const nextMetadata = { ...currentMetadata };
          delete nextMetadata.agyConversationId;
          delete nextMetadata.agyAcpSessionId;
          delete nextMetadata.agyAcpPermissionMode;
          delete nextMetadata.summary;
          return nextMetadata;
        });
        messageBuffer.addMessage('Context was reset', 'status');
        session.sendSessionEvent({ type: 'message', message: 'Context was reset' });
        thinking = false;
        session.keepAlive(false, 'remote');
        session.sendSessionEvent({ type: 'ready' });
        taskSleep?.resetToAwaitingTurn();
        continue;
      }

      if (specialCommand.type === 'usage') {
        log('Handling /usage command - fetching agy quota and usage');
        thinking = true;
        session.keepAlive(true, 'remote');
        try {
          const usageStatus = await fetchAgyUsage({ log });
          // Keep the composer's quota in step with the report the user is
          // reading; otherwise /usage would show live values while the chip
          // and its popup kept a stale statusLine snapshot.
          if (usageStatus.source === 'agy-cli' && !usageStatus.error) {
            quotaStore.updateFromUsageStatus(usageStatus);
          }
          const markdownReport = formatAgyUsageMarkdown(usageStatus);

          if (hasTTY) {
            const terminalReport = formatAgyUsageTerminal(usageStatus);
            messageBuffer.addMessage(terminalReport, 'system');
          }

          sendEnvelopes(sessionManager.startTurn());
          sendEnvelopes(
            sessionManager.mapMessage({
              type: 'model-output',
              textDelta: markdownReport,
            }),
          );
          sendEnvelopes(sessionManager.endTurn('completed'));
          if (abortCountAtTurnStart === abortCount) taskSleep?.completed(batch.seq, backend.getConversationId());
        } catch (error) {
          const errText = `⚠️ Failed to fetch usage: ${error instanceof Error ? error.message : String(error)}`;
          log(errText);
          if (hasTTY) {
            messageBuffer.addMessage(errText, 'status');
          }
          sendEnvelopes(sessionManager.startTurn());
          sendEnvelopes(
            sessionManager.mapMessage({
              type: 'model-output',
              textDelta: errText,
            }),
          );
          sendEnvelopes(sessionManager.endTurn('failed'));
          const usageFailConvId = (acpBackend ? metadata.agyAcpSessionId : metadata.agyConversationId) || backend.getConversationId();
          if (usageFailConvId) taskSleep?.completed(batch.seq, usageFailConvId);
          else taskSleep?.settledWithoutCheckpoint(batch.seq);
        } finally {
          thinking = false;
          session.keepAlive(false, 'remote');
          session.sendSessionEvent({ type: 'ready' });
        }
        continue;
      }

      if (specialCommand.type === 'skills') {
        log('Handling /skills command - fetching available skills via agy');
        thinking = true;
        session.keepAlive(true, 'remote');
        try {
          const skillsResult = await fetchAgySkills({ cwd: process.cwd(), log });
          const markdownReport = formatAgySkillsMarkdown(skillsResult);

          if (hasTTY) {
            const terminalReport = formatAgySkillsTerminal(skillsResult);
            messageBuffer.addMessage(terminalReport, 'system');
          }

          // Update session metadata with newly discovered skills if any
          const skillCommands = getAgySkillCommandNames(skillsResult.skills);
          if (skillCommands.length > 0) {
            metadata.skills = skillCommands;
            metadata.slashCommands = Array.from(
              new Set([...(metadata.slashCommands ?? ['usage', 'clear', 'compact', 'skills']), ...skillCommands]),
            );
            session.updateMetadata((currentMetadata) => ({
              ...currentMetadata,
              skills: metadata.skills,
              slashCommands: metadata.slashCommands,
            }));
          }

          sendEnvelopes(sessionManager.startTurn());
          sendEnvelopes(
            sessionManager.mapMessage({
              type: 'model-output',
              textDelta: markdownReport,
            }),
          );
          sendEnvelopes(sessionManager.endTurn('completed'));
          if (abortCountAtTurnStart === abortCount) taskSleep?.completed(batch.seq, backend.getConversationId());
        } catch (error) {
          const errText = `⚠️ Failed to fetch skills: ${error instanceof Error ? error.message : String(error)}`;
          log(errText);
          if (hasTTY) {
            messageBuffer.addMessage(errText, 'status');
          }
          sendEnvelopes(sessionManager.startTurn());
          sendEnvelopes(
            sessionManager.mapMessage({
              type: 'model-output',
              textDelta: errText,
            }),
          );
          sendEnvelopes(sessionManager.endTurn('failed'));
          const usageFailConvId = (acpBackend ? metadata.agyAcpSessionId : metadata.agyConversationId) || backend.getConversationId();
          if (usageFailConvId) taskSleep?.completed(batch.seq, usageFailConvId);
          else taskSleep?.settledWithoutCheckpoint(batch.seq);
        } finally {
          thinking = false;
          session.keepAlive(false, 'remote');
          session.sendSessionEvent({ type: 'ready' });
        }
        continue;
      }

      let promptToSend = batch.message;
      const { images: agyImages, files: agyFiles } = splitImageAndFileAttachments(
        batch.attachments,
        (data) => detectSupportedImageType(data) !== null,
      );
      if (agyFiles.length > 0) {
        const { savedFiles: savedDocs } = await prepareSessionFileAttachments(agyFiles, {
          sessionId: session.sessionId,
        });
        if (savedDocs.length > 0) {
          promptToSend = formatSessionFilePrompt(promptToSend, savedDocs);
          log(`Prepared ${savedDocs.length} file attachment(s) for agy prompt`);
        }
      }
      if (!acpBackend && agyImages.length > 0) {
        const { savedFiles } = await prepareAgyImageAttachments(agyImages, {
          sessionId: session.sessionId,
        });
        if (savedFiles.length > 0) {
          promptToSend = formatAgyPromptWithAttachments(promptToSend, savedFiles);
          log(`Prepared ${savedFiles.length} image attachment(s) for agy prompt`);
        }
      }

      log(`Incoming prompt length: ${promptToSend.length}`);
      if (!metadata.summary) {
        const titleSource = batch.message.trim() || (batch.attachments?.[0]?.name ? `Image: ${batch.attachments[0].name}` : 'Image session');
        const title = extractSessionTitle(titleSource);
        metadata.summary = {
          text: title,
          updatedAt: Date.now(),
        };
        session.updateMetadata((currentMetadata) => ({
          ...currentMetadata,
          summary: metadata.summary,
        }));
        log(`Generated session title: "${title}"`);
      }

      if (abortCountAtTurnStart !== abortCount) continue;
      const start = sessionManager.startTurn();
      const turnID = start[0]?.turn;
      sendEnvelopes(start);
      tokenSpeed.startTurn();
      if (backend instanceof AgyBackend || acpBackend && steerEligible) {
        progress = new AgyTurnProgress(text => sendEnvelopes(sessionManager.service(text)));
      }
      try {
        if (acpBackend) {
          const previousModel = session.getMetadata()?.currentModelCode;
          await acpBackend.startSession();
          await publishAcpConfig();
          if (session.getMetadata()?.currentModelCode !== previousModel) {
            lastContextUsage = undefined;
            hasAcpContextUsage = false;
          }
        } else if (displayedModel !== reportedModel) {
          await backend.startSession();
          reportedModel = displayedModel;
          session.updateMetadata(current => ({
            ...current,
            currentModelCode: reportedModel,
            currentThoughtLevelCode: reportedEffort(reportedModel),
          }));
        }
        if (abortCountAtTurnStart === abortCount) {
          const deliverInput = () => {
            if (abortCountAtTurnStart !== abortCount) throw new AgyTurnCancelledError();
            session.markUserMessageDelivered(batch.seq);
          };
          if (acpBackend) {
            const target = steerEligible && batch.seq !== undefined && turnID ? { seq: batch.seq, turnID } : undefined;
            await acpBackend.sendTurn(promptToSend, agyImages, deliverInput, target);
          } else if (backend instanceof AgyBackend) {
            const input = sentCommandGuidance ? promptToSend : wslCommandGuidance(promptToSend);
            await backend.sendPrompt(process.cwd(), input, () => {
              deliverInput();
              if (input !== promptToSend) sentCommandGuidance = true;
            });
          } else if ('sendPrompt' in backend) {
            await backend.sendPrompt(process.cwd(), promptToSend);
          }
          if (acpBackend) await publishAcpConfig();
        }
        if (abortCountAtTurnStart === abortCount) {
          sendEnvelopes(sessionManager.endTurn('completed'));
          notifySession('done', { type: 'ready' });

          const activeConversationId = (acpBackend ? metadata.agyAcpSessionId : metadata.agyConversationId) || backend.getConversationId();
          taskSleep?.completed(batch.seq, activeConversationId);
          if (activeConversationId) {
            cancelActiveTitleSync?.();
            cancelActiveTitleSync = scheduleAgyTitleSync({
              conversationId: activeConversationId,
              session,
              getCurrentTitle: () => metadata.summary?.text,
              onTitleUpdated: (newTitle) => {
                metadata.summary = {
                  text: newTitle,
                  updatedAt: Date.now(),
                };
              },
              log,
            });
          }
        } else {
          sendEnvelopes(sessionManager.endTurn('cancelled'));
          const cancelledConvId = (acpBackend ? metadata.agyAcpSessionId : metadata.agyConversationId) || backend.getConversationId();
          if (cancelledConvId) taskSleep?.completed(batch.seq, cancelledConvId);
          else taskSleep?.settledWithoutCheckpoint(batch.seq);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        log(`Turn ended: ${msg}`);
        const unconfirmed = error instanceof AgyTurnUnconfirmedError;
        if (unconfirmed) shouldExit = true;
        const cancelled = !unconfirmed && (abortCountAtTurnStart !== abortCount || error instanceof AgyTurnCancelledError);
        const failure = error instanceof AgyTurnError ? error : undefined;
        const classified = cancelled ? undefined : classifyAgyFailure(msg, Date.now(), failure?.errorCode);
        if (failure?.errorCode === 'agyModelBusy') session.markUserMessageDelivered(batch.seq);
        if (!cancelled) {
          sendEnvelopes(sessionManager.mapMessage({ type: 'status', status: 'error', detail: redact(msg) }));
        }
        sendEnvelopes(sessionManager.endTurn(cancelled ? 'cancelled' : failure?.status ?? 'failed',
          cancelled ? undefined : (classified?.errorCode ?? failure?.errorCode), classified));
        const endedConvId = (acpBackend ? metadata.agyAcpSessionId : metadata.agyConversationId) || backend.getConversationId();
        if (!unconfirmed && endedConvId) taskSleep?.completed(batch.seq, endedConvId);
        else taskSleep?.settledWithoutCheckpoint(batch.seq);
      } finally {
        progress = undefined;
        tokenSpeed.finishTurn();
        if (lastContextUsage && (tokenSpeed.tokensPerSecond !== undefined || Object.keys(tokenSpeed.generationUsage).length > 0)) {
          sendUsageEnvelope(createEnvelope('agent', { t: 'service', text: '' }, { usage: lastContextUsage }));
        }
        if (batch.mode.modelOneShot) {
          const restored = acpBackend ? selectedModel : resolveAgyModelSelection(selectedModel, selectedEffort, discoveredModels);
          if (acpBackend) {
            acpBackend.setModelSelection(restored, selectedEffort);
          } else if ('setModel' in backend && restored && restored !== displayedModel) {
            displayedModel = restored;
            backend.setModel(displayedModel);
          }
          if (restored && reportedModel !== restored) {
            reportedModel = restored;
            session.updateMetadata(current => ({
              ...current,
              currentModelCode: reportedModel,
              currentThoughtLevelCode: reportedEffort(reportedModel),
            }));
          }
        }
      }
      quotaStore.loadFromFile();
      syncUsageState();
      void refreshUsage();
      thinking = false;
      session.keepAlive(false, 'remote');
      session.sendSessionEvent({ type: 'ready' });
    }
  } finally {
    cancelActiveTitleSync?.();
    clearInterval(keepAliveInterval);
    reconnectionHandle?.cancel();

    for (const p of watchedPaths) {
      try {
        fs.unwatchFile(p);
      } catch {
        // ignore
      }
    }
    unsubscribeQuota();

    taskSleep?.dispose();
    taskSleep?.cancelManual();
    backend.offMessage(onBackendMessage);
    // Only the idle native child is disposable. A new job can appear
    // during checkpoint confirmation, even after an empty probe.
    const idlePID = taskSleep?.closing ? nativeBackend?.idleProcessPID() : undefined;
    const preSleepProcesses = idlePID && sleepScope
      ? (await snapshotOwnedDescendants(process.pid, sleepScope).catch(() => [])).filter(entry => entry.pid === idlePID)
      : [];
    const release = async () => {
      if (sleepScope && preSleepProcesses.length) await releaseOwnProcessTree(preSleepProcesses, process.pid, undefined, sleepScope);
    };
    let disposalFailure: unknown;
    try {
      if (!taskSleep?.closing || !nativeBackend) await backend.dispose();
      else if (nativeBackend instanceof AgyBackend) await nativeBackend.dispose(true, release);
      else {
        await nativeBackend.dispose(true);
        await release();
      }
    } catch (error) { disposalFailure = error; }
    inkInstance?.unmount();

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
      logger.debug('[agy] Session close failed:', error);
    }
    if (disposalFailure) throw disposalFailure;
  }
}
