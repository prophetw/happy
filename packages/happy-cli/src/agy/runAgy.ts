/**
 * Agy Session Runner
 *
 * Entry point for agy (Antigravity CLI) agent sessions, following the runOpenClaw.ts
 * pattern. The daemon spawns this as:
 *   `node dist/index.mjs agy --happy-starting-mode remote --started-by daemon`
 *
 * agy is a plain-text streaming CLI (no ACP), so this drives an AgyBackend that
 * spawns `agy --print` per turn, and forwards its AgentMessage stream through the
 * same session pipeline used by the other backends.
 */

import { randomUUID } from 'node:crypto';
import React from 'react';
import { render, type Instance as InkInstance } from 'ink';
import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import { AcpSessionManager } from '@/agent/acp/AcpSessionManager';
import { createEnvelope, type SessionEnvelope } from '@slopus/happy-wire';
import { logger } from '@/ui/logger';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { Credentials, readSettings } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { sessionSleepPolicy } from '@/daemon/sessionSleepPolicy';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { encodeBase64 } from '@/api/encryption';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { applyManualSleepMetadata, registerSleepSessionHandler, sleepPolicyReasonMessage } from '@/daemon/registerSleepSessionHandler';
import { connectionState } from '@/utils/serverConnectionErrors';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { AgyDisplay } from '@/ui/ink/AgyDisplay';
import type { AgentMessage } from '@/agent/core';
import { normalizeRemotePermissionMode } from '@/claude/utils/permissionMode';
import { unsupportedAgyPermission } from '@/agyStream/permissionModes';
import { AgyBackend } from './AgyBackend';
import {
  DEFAULT_AGY_EFFORT,
  DEFAULT_AGY_MODEL,
  normalizeAgyEffort,
  resolveAgyModelName,
} from './constants';
import { downloadAgyFileEventAttachment } from '@/agyStream/attachmentEvents';
import { formatSessionFilePrompt, prepareSessionFileAttachments, splitImageAndFileAttachments } from '@/utils/fileAttachment';
import {
  detectSupportedImageType,
  formatAgyPromptWithAttachments,
  prepareAgyImageAttachments,
} from '@/agyStream/imageInput';

export interface RunAgyOptions {
  credentials: Credentials;
  startedBy?: 'daemon' | 'terminal';
  verbose?: boolean;
}

export async function runAgy(opts: RunAgyOptions): Promise<void> {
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

  const { state, metadata } = createSessionMetadata({
    flavor: 'agy',
    machineId: settings.machineId,
    startedBy: opts.startedBy,
  });
  metadata.sleep = sessionSleepPolicy(metadata, { nativeSupported: false });
  const response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });
  if (response) {
    log(`Happy Session ID: ${response.id}`);
  }

  let session: ApiSessionClient;
  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state,
    response,
    onSessionSwap: (newSession) => {
      session = newSession;
    },
  });
  session = initialSession;

  if (response) {
    try {
      await notifyDaemonSessionStarted(response.id, metadata, {
        encryptionKey: encodeBase64(response.encryptionKey),
        encryptionVariant: response.encryptionVariant,
        seq: response.seq,
        metadataVersion: response.metadataVersion,
        agentStateVersion: response.agentStateVersion,
      });
    } catch (error) {
      logger.debug('[agy] Failed to report session to daemon:', error);
    }
  }

  const sessionManager = new AcpSessionManager();
  const messageQueue = new MessageQueue2<Record<string, never>>(() => '');
  let shouldExit = false;
  let abortController = new AbortController();
  let thinking = false;
  let errorReportedForCurrentTurn = false;

  let selectedModel = DEFAULT_AGY_MODEL;
  let selectedEffort = DEFAULT_AGY_EFFORT;
  let displayedModel = resolveAgyModelName(selectedModel, selectedEffort);

  const backend = new AgyBackend({
    cwd: process.cwd(),
    permissionMode: 'default',
    model: selectedModel,
    effort: selectedEffort,
    log,
  });

  // Terminal UI (only with a real TTY; the daemon runs headless).
  const messageBuffer = new MessageBuffer();
  const hasTTY = Boolean(process.stdout.isTTY && process.stdin.isTTY);
  let inkInstance: InkInstance | null = null;

  const sendEnvelopes = (envelopes: SessionEnvelope[]) => {
    for (const envelope of envelopes) {
      session.sendSessionProtocolMessage(envelope);
    }
  };

  const onBackendMessage = (msg: AgentMessage) => {
    if (verbose) {
      log(`Backend message: ${JSON.stringify(msg).slice(0, 200)}`);
    }

    if (msg.type === 'model-output' && msg.textDelta) {
      messageBuffer.addMessage(msg.textDelta, 'assistant');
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

    const envelopes = sessionManager.mapMessage(msg);
    sendEnvelopes(envelopes);
    if (msg.type === 'status' && msg.status === 'error' && envelopes.length === 0) {
      session.sendSessionEvent({
        type: 'message',
        message: `Antigravity error: ${msg.detail?.trim() || 'The agent stopped because of an unknown error.'}`,
      });
    }
    if (msg.type === 'status' && msg.status === 'error') {
      errorReportedForCurrentTurn = true;
    }
  };

  backend.onMessage(onBackendMessage);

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
    const attachmentsForThisMessage = await session.drainAttachmentsForUserMessage();
    const hasText = Boolean(message.content.text && message.content.text.trim().length > 0);
    const hasAttachments = Boolean(attachmentsForThisMessage && attachmentsForThisMessage.length > 0);
    if (!hasText && !hasAttachments) return;

    const mode = normalizeRemotePermissionMode(message.meta?.permissionMode);
    const permissionError = unsupportedAgyPermission(mode);
    if (permissionError) {
      session.markUserMessageDelivered(message.seq);
      session.sendSessionProtocolMessage(createEnvelope('agent', { t: 'service', text: permissionError }));
      return;
    }
    if (mode) backend.setPermissionMode(mode);
    let selectionChanged = false;
    if (message.meta?.hasOwnProperty('model') && message.meta.model) {
      selectedModel = message.meta.model;
      backend.setModel(selectedModel);
      selectionChanged = true;
    }
    if (message.meta?.hasOwnProperty('effort')) {
      selectedEffort = normalizeAgyEffort(message.meta.effort);
      backend.setEffort(selectedEffort);
      selectionChanged = true;
    }
    if (selectionChanged) {
      displayedModel = resolveAgyModelName(selectedModel, selectedEffort);
      if (hasTTY) {
        messageBuffer.addMessage(`[MODEL:${displayedModel}]`, 'system');
      }
    }

    const promptText = message.content.text ?? '';
    if (hasText) {
      messageBuffer.addMessage(promptText, 'user');
    }
    if (hasAttachments) {
      messageBuffer.addMessage(`📎 [${attachmentsForThisMessage.length} image attachment(s)]`, 'user');
    }
    messageQueue.push(promptText, {}, attachmentsForThisMessage);
  });
  session.keepAlive(thinking, 'remote');

  const keepAliveInterval = setInterval(() => {
    session.keepAlive(thinking, 'remote');
  }, 2000);

  async function handleAbort() {
    log('Abort requested');
    try {
      await backend.cancel();
    } catch (error) {
      logger.debug('[agy] Abort failed:', error);
    }
    thinking = false;
    session.keepAlive(false, 'remote');
    abortController.abort();
    abortController = new AbortController();
  }

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  registerKillSessionHandler(session.rpcHandlerManager, async () => {
    shouldExit = true;
    messageQueue.close();
    await handleAbort();
  });
  let manualForceSleep = false;
  registerSleepSessionHandler(session.rpcHandlerManager, async (params) => {
    if (params?.force) {
      const interrupted = Boolean(thinking || params.interrupted === true);
      manualForceSleep = true;
      shouldExit = true;
      session.pauseMessageReception();
      messageQueue.close();
      if (thinking) await handleAbort();
      try {
        await session.updateMetadata(current => applyManualSleepMetadata(current, {
          policy: metadata.sleep,
          interrupted,
          nativeContinuity: 'fresh-context',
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
    return {
      success: false,
      reason: metadata.sleep?.reason ?? 'unsupported-executor',
      message: sleepPolicyReasonMessage(metadata.sleep?.reason ?? 'unsupported-executor'),
    };
  });

  try {
    await backend.startSession();
    log('Backend ready');

    while (!shouldExit) {
      const waitSignal = abortController.signal;
      const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
      if (!batch) {
        if (shouldExit) break;
        if (waitSignal.aborted) continue;
        break;
      }

      let promptToSend = batch.message;
      if (batch.attachments && batch.attachments.length > 0) {
        const { images, files } = splitImageAndFileAttachments(
          batch.attachments,
          (data) => detectSupportedImageType(data) !== null,
        );
        const { savedFiles: savedImages } = await prepareAgyImageAttachments(images, {
          sessionId: session.sessionId,
        });
        const { savedFiles: savedDocs } = await prepareSessionFileAttachments(files, {
          sessionId: session.sessionId,
        });
        if (savedImages.length > 0) {
          promptToSend = formatAgyPromptWithAttachments(promptToSend, savedImages);
          log(`Prepared ${savedImages.length} image attachment(s) for agy prompt`);
        }
        if (savedDocs.length > 0) {
          promptToSend = formatSessionFilePrompt(promptToSend, savedDocs);
          log(`Prepared ${savedDocs.length} file attachment(s) for agy prompt`);
        }
      }

      log(`Incoming prompt: ${promptToSend.slice(0, 200)}`);
      errorReportedForCurrentTurn = false;
      sendEnvelopes(sessionManager.startTurn());
      try {
        await backend.sendPrompt(process.cwd(), promptToSend);
        sendEnvelopes(sessionManager.endTurn('completed'));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!errorReportedForCurrentTurn) {
          session.sendSessionEvent({ type: 'message', message: `Antigravity error: ${msg}` });
          errorReportedForCurrentTurn = true;
        }
        log(`Turn ended: ${msg}`);
        sendEnvelopes(sessionManager.endTurn('failed'));
      }
      thinking = false;
      session.keepAlive(false, 'remote');
      session.sendSessionEvent({ type: 'ready' });
    }
  } finally {
    clearInterval(keepAliveInterval);
    reconnectionHandle?.cancel();

    backend.offMessage(onBackendMessage);
    await backend.dispose();
    inkInstance?.unmount();

    try {
      const sleepingExit = Boolean(manualForceSleep || session.getMetadata()?.lifecycleState === 'sleeping');
      if (!sleepingExit) {
        session.updateMetadata((currentMetadata) => (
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
      }
      session.sendSessionDeath(sleepingExit);
      await session.flush();
      await session.close();
    } catch (error) {
      logger.debug('[agy] Session close failed:', error);
    }
  }
}
