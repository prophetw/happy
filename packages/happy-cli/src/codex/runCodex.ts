import { createRestrictedTaskClient, startInspectionServer } from './restrictedTask';
import { taskRunnerProcessesIdle, type ProcessProbe } from './taskSleepProcesses';
import { clearedBlock, processSleepBlock, sleepObservationAfter, type SleepObservation, idleSleepDelay, isOrdinarySleepSession, nextSleepRetryDelayMs, ordinarySleepGeneration, previousSleepSummary, sessionSleepPolicy } from '@/daemon/sessionSleepPolicy';
import type { SessionSleep } from '@slopus/happy-wire';
import { CodexSessionTextStream } from './utils/sessionTextStream';
import { render } from "ink";
import React from "react";
import { ApiClient } from '@/api/api';
import { CodexAppServerClient } from './codexAppServerClient';
import { createCodexDotSteerHandler } from './dotSteer';
import { readCodexModelCatalog } from './discoverModels';
import type { ReasoningEffort } from './codexAppServerTypes';
import { CodexPermissionHandler } from './utils/permissionHandler';
import { ReasoningProcessor } from './utils/reasoningProcessor';
import { DiffProcessor } from './utils/diffProcessor';
import { randomUUID } from 'node:crypto';
import { createEnvelope } from '@slopus/happy-wire';
import { acknowledgeWorkspaceIdleClose, isWin32HostOrTest, readWorkspaceIdleClose, sameHostPath } from 'happy-agent/automation';
import { lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import { logger } from '@/ui/logger';
import { Credentials, readSettings } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { configuration } from '@/configuration';
import packageJson from '../../package.json';
import { MessageQueue2, type PendingAttachment } from '@/utils/MessageQueue2';
import { projectPath } from '@/projectPath';
import { dirname, join } from 'node:path';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { MessageBuffer } from "@/ui/ink/messageBuffer";
import { CodexDisplay } from "@/ui/ink/CodexDisplay";
import { trimIdent } from "@/utils/trimIdent";
import { notifyDaemonSessionStarted, notifyDaemonSessionStartupFailed, requestCodexSessionSleep } from '@/daemon/controlClient';
import { readAutomationCreateBinding } from '@/daemon/automationCreate';
import { encodeBase64, decodeBase64 } from '@/api/encryption';
import type { Metadata, Session as ApiSession, UserMessage } from '@/api/types';
import { registerKillSessionHandler } from "@/claude/registerKillSessionHandler";
import {
    activateManualWakePresence,
    applyManualSleepMetadata,
    applyManualWakeMetadata,
    FRESH_CONTEXT_WAKE_NOTICE,
    registerSleepSessionHandler,
    sleepBlockMessage,
    sleepPolicyReasonMessage,
    type SleepSessionResponse,
} from '@/daemon/registerSleepSessionHandler';
import { connectionState } from '@/utils/serverConnectionErrors';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import type { PermissionMode } from '@/api/types';
import type { ApiSessionClient } from '@/api/apiSession';
import { resolveCodexExecutionPolicy, shouldAutoApproveCodexApproval } from './executionPolicy';
import {
    mapCodexMcpMessageToSessionEnvelopes,
    mapCodexProcessorMessageToSessionEnvelopes,
} from './utils/sessionProtocolMapper';
import { resumeExistingThread } from './resumeExistingThread';
import { CodexTokenSpeedTracker } from '@/utils/tokenSpeed';
import { emitReadyIfIdle } from './emitReadyIfIdle';
import { getCodexTurnOutcome, type CodexTurnOutcome } from './codexTurnOutcome';
import { isCodexClearText } from './codexClearCommand';
import { deliverCodexUserInput } from './codexUserInput';
import { CodexCommunicationHandler } from './utils/communicationHandler';
import { downloadCodexFileEventAttachment } from './utils/attachmentEvents';
import { prepareCodexImageInputItems } from './utils/imageInput';
import { createSerialAsyncHandler } from './utils/serialAsyncHandler';
import { buildCodexThreadBackfillEnvelopes } from './utils/threadImageBackfill';
import {
    buildCodexTurnPrompt,
    hashCodexEnhancedMode,
    type CodexEnhancedMode,
} from './codexPrompt';
import { discoverCodexSkillCommands } from './codexSkills';
import { CodexRemoteModeState } from './remoteModeState';
import {
    codexGoalActionCapabilities,
    mapCodexGoalEventToAgentGoalStatus,
    parseCodexGoalActionParams,
    parseCodexGoalCommand,
    type CodexGoalCommand,
} from './codexGoalStatus';

/**
 * Extracts a human-readable error from a codex task_complete/turn_aborted event.
 * Returns null if the event represents a successful/clean completion.
 */
function describeCodexFailure(msg: any): string | null {
    const hasFailure = msg?.status === 'failed' || (msg?.error !== undefined && msg?.error !== null);
    if (!hasFailure) return null;
    const err = msg.error;
    if (typeof err === 'string' && err.length > 0) return err;
    if (err && typeof err === 'object' && typeof err.message === 'string' && err.message.length > 0) {
        return err.message;
    }
    return 'Unknown error';
}

function hasCodexSubagentReference(message: Record<string, unknown>): boolean {
    for (const key of ['subagent', 'parent_call_id', 'parentCallId', 'agent_thread_id', 'agentThreadId']) {
        const value = message[key];
        if (typeof value === 'string' && value.length > 0) {
            return true;
        }
    }
    return false;
}

const SLEEP_COMMAND_NAME = 'sleep';
const SLEEP_COMMAND = `/${SLEEP_COMMAND_NAME}`;
const IDLE_SLEEP_RECHECK_MS = 5_000;

function isArchived(metadata: Metadata): boolean {
    return metadata.lifecycleState === 'archived' || metadata.lifecycleState === 'archiveRequested';
}

const DEFAULT_CODEX_MODEL = 'gpt-6.1-sol';
const DEFAULT_CODEX_EFFORT: ReasoningEffort = 'medium';
// Codex's app-server protocol requires a concrete approval policy and sandbox
// on every turn, so unlike Claude there is no "send nothing" here. This is the
// closest honest equivalent: `auto` is Codex's own shipped default preset
// (on-request approvals inside the workspace sandbox), so leaving the picker on
// Default lands where plain `codex` would. It used to be 'yolo', which quietly
// gave full access to anyone who never touched the picker.
const DEFAULT_CODEX_PERMISSION_MODE: PermissionMode = 'auto';

/**
 * Main entry point for the codex command with ink UI
 */
export async function runCodex(opts: {
    credentials: Credentials;
    startedBy?: 'daemon' | 'terminal';
    noSandbox?: boolean;
    resumeThreadId?: string;
    permissionMode?: PermissionMode;
    model?: string;
    effort?: ReasoningEffort;
}): Promise<void> {
    // Early check: ensure Codex CLI is installed before proceeding
    try {
        execSync('codex --version', { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
    } catch {
        console.error('\n\x1b[1m\x1b[33mCodex CLI is not installed\x1b[0m\n');
        console.error('Please install Codex CLI using one of these methods:\n');
        console.error('\x1b[1mOption 1 - npm (recommended):\x1b[0m');
        console.error('  \x1b[36mnpm install -g @openai/codex\x1b[0m\n');
        console.error('\x1b[1mOption 2 - Homebrew (macOS):\x1b[0m');
        console.error('  \x1b[36mbrew install --cask codex\x1b[0m\n');
        console.error('Alternatively, use Claude Code:');
        console.error('  \x1b[36mhappy claude\x1b[0m\n');
        process.exit(1);
    }

    type EnhancedMode = CodexEnhancedMode;

    //
    // Define session
    //

    const sessionTag = randomUUID();

    // Set backend for offline warnings (before any API calls)
    connectionState.setBackend('Codex');

    const api = await ApiClient.create(opts.credentials);

    // Log startup options
    logger.debug(`[codex] Starting with options: startedBy=${opts.startedBy || 'terminal'}`);

    //
    // Machine
    //

    const settings = await readSettings();
    let machineId = settings?.machineId;
    const rawRestriction = process.env.HAPPY_TASK_RESTRICTION;
    if (rawRestriction !== undefined && rawRestriction !== 'text' && rawRestriction !== 'inspect')
        throw Error('INVALID_TASK_RESTRICTION');
    const restriction = rawRestriction;
    const sandboxConfig = restriction || opts.noSandbox ? undefined : settings?.sandboxConfig;
    if (!machineId) {
        console.error(`[START] No machine ID found in settings, which is unexpected since authAndSetupMachineIfNeeded should have created it. Please report this issue on https://github.com/slopus/happy-cli/issues`);
        process.exit(1);
    }
    logger.debug(`Using machineId: ${machineId}`);
    await api.getOrCreateMachine({
        machineId,
        metadata: initialMachineMetadata
    });

    //
    // Create session
    //

    const initialPermissionMode = restriction ? 'read-only' : opts.permissionMode ?? DEFAULT_CODEX_PERMISSION_MODE;
    const launchMode = {
        permissionMode: initialPermissionMode,
        model: opts.model ?? (opts.resumeThreadId ? undefined : DEFAULT_CODEX_MODEL),
        effort: opts.effort ?? (opts.resumeThreadId ? undefined : DEFAULT_CODEX_EFFORT),
    };
    // Lineage from the daemon's spawn RPC (set by app-side fork / duplicate).
    const forkedFromSessionId = process.env.HAPPY_FORKED_FROM_SESSION_ID;
    const forkedFromMessageId = process.env.HAPPY_FORKED_FROM_MESSAGE_ID;
    const isSideChat = process.env.HAPPY_SIDE_CHAT === '1';

    const { state, metadata } = createSessionMetadata({
        flavor: 'codex',
        machineId,
        startedBy: opts.startedBy,
        sandbox: sandboxConfig,
        dangerouslySkipPermissions: initialPermissionMode === 'yolo' || initialPermissionMode === 'bypassPermissions',
        ...(forkedFromSessionId ? { parentSessionId: forkedFromSessionId } : {}),
        ...(forkedFromMessageId ? { forkedFromMessageId } : {}),
        ...(isSideChat ? { isSideChat: true } : {}),
    });
    if (restriction) metadata.happyTaskRestriction = restriction;
    metadata.currentOperatingModeCode = initialPermissionMode;
    const backgroundRunner = opts.startedBy === 'daemon' && !process.stdin.isTTY && !process.stdout.isTTY
        && !forkedFromSessionId && !forkedFromMessageId && !isSideChat && !process.env.HAPPY_FORK_CODEX_THREAD_ID;
    const sleepSupported = backgroundRunner
        && isOrdinarySleepSession(metadata)
        && !process.env.HAPPY_TASK_ID && !process.env.HAPPY_TASK_ROOT && !process.env.HAPPY_TASK_TITLE
        && !readAutomationCreateBinding() && process.env.HAPPY_SESSION_SLEEP_CUSTOM_LAUNCH !== '1';
    const launchWorkspace = opts.startedBy === 'daemon' ? process.env.HAPPY_TASK_ID : undefined;
    const autoCloseWorkspace = launchWorkspace && /^[a-f0-9]{64}$/.test(launchWorkspace)
        && sameHostPath(process.cwd(), join(dirname(dirname(process.cwd())), 'worktrees', launchWorkspace)) ? launchWorkspace : undefined;
    const taskSleepSupported = backgroundRunner && process.env.HAPPY_CODEX_TASK_SLEEP === '1'
        && !!launchWorkspace && /^[a-f0-9]{64}$/.test(launchWorkspace)
        && (process.platform === 'linux' || isWin32HostOrTest());
    const sleepPolicy = sessionSleepPolicy(metadata, {
        managed: taskSleepSupported, nativeSupported: true, idleMs: idleSleepDelay(process.env.HAPPY_CODEX_IDLE_SLEEP_MS, true),
    });
    metadata.sleep = sleepPolicy;
    const idleSleepMs = sleepSupported || taskSleepSupported ? sleepPolicy.idleMs ?? 0 : 0;
    const generation = sleepSupported ? ordinarySleepGeneration() : undefined;
    const sleepProcessScope = taskSleepSupported ? launchWorkspace : generation && { generation };

    const skillCommands = restriction ? [] : await discoverCodexSkillCommands();
    metadata.dotSteerVersion = 1;
    metadata.codexCapabilities = { steering: true, asyncUserInput: !restriction };
    if (skillCommands.length > 0) {
        metadata.skills = skillCommands;
        metadata.slashCommands = Array.from(new Set([...(metadata.slashCommands ?? []), ...skillCommands]));
    }
    if (sleepSupported) metadata.slashCommands = [...new Set([...(metadata.slashCommands ?? []), SLEEP_COMMAND_NAME])];

    // Check for session reconnection env vars (set by daemon for resume-in-place)
    const reconnectSessionId = process.env.HAPPY_RECONNECT_SESSION_ID;
    const reconnectKeyBase64 = process.env.HAPPY_RECONNECT_ENCRYPTION_KEY;
    const reconnectVariant = process.env.HAPPY_RECONNECT_ENCRYPTION_VARIANT as 'legacy' | 'dataKey' | undefined;
    const reconnectSeq = process.env.HAPPY_RECONNECT_SEQ;
    const reconnectMetadataVersion = process.env.HAPPY_RECONNECT_METADATA_VERSION;
    const reconnectAgentStateVersion = process.env.HAPPY_RECONNECT_AGENT_STATE_VERSION;
    const reconnecting = reconnectSessionId && reconnectKeyBase64 && reconnectVariant;
    if (restriction === 'text' && !reconnecting)
        throw Error('TEXT_MODE_RETIRED_USE_AUTHORIZED_ORDINARY_DISPATCH');
    const rawWakeAfterSeq = process.env.HAPPY_CODEX_WAKE_AFTER_SEQ;
    delete process.env.HAPPY_CODEX_WAKE_AFTER_SEQ;
    const explicitWake = process.env.HAPPY_WAKE_EXPLICIT === '1';
    delete process.env.HAPPY_WAKE_EXPLICIT;
    const freshContextWake = process.env.HAPPY_WAKE_FRESH_CONTEXT === '1';
    delete process.env.HAPPY_WAKE_FRESH_CONTEXT;
    const wakeAfterSeq = rawWakeAfterSeq === undefined ? undefined : Number(rawWakeAfterSeq);
    const previousSleep = wakeAfterSeq === undefined ? undefined : previousSleepSummary();
    if (wakeAfterSeq !== undefined && ((!sleepSupported && !taskSleepSupported) || !reconnecting || !opts.resumeThreadId
        || !/^[1-9][0-9]*$/.test(rawWakeAfterSeq ?? '') || !Number.isSafeInteger(wakeAfterSeq))) {
        throw new Error('Invalid Codex wake checkpoint');
    }

    let response: ApiSession | null;
    if (reconnecting) {
        logger.debug(`[START] Reconnecting to existing session ${reconnectSessionId}`);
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
        if (metadata.automationTask) {
            metadata.currentModelCode = launchMode.model;
            metadata.currentThoughtLevelCode = launchMode.effort;
        } else {
            metadata.modelMode = launchMode.model;
            metadata.effortLevel = launchMode.effort;
        }
        response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });
    }

    // Handle server unreachable case - create offline stub with hot reconnection
    let session: ApiSessionClient;
    // Permission handler declared here so it can be updated in onSessionSwap callback
    // (assigned later at line ~385 after client setup)
    let permissionHandler: CodexPermissionHandler;
    let communicationHandler: CodexCommunicationHandler | undefined;
    let client!: CodexAppServerClient;
    let reasoningProcessor!: ReasoningProcessor;
    let abortInProgress: Promise<void> | null = null;
    const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
        api,
        sessionTag,
        metadata,
        state,
        // On reconnect the version came from the daemon, but this metadata was
        // built locally. Force a version mismatch so the first write rebases
        // onto the Relay snapshot even if the daemon had its latest version.
        response: reconnecting && response ? { ...response, metadataVersion: -1 } : response,
        sessionOptions: {
            // Dedicated worktrees use receipts for cooperative closeout, not ordinary sleep.
            ...(sleepSupported || taskSleepSupported || autoCloseWorkspace ? { requireOutboxReceipts: true } : {}),
            ...(wakeAfterSeq === undefined ? {} : { initialReceivedSeq: wakeAfterSeq, deferMessageReception: true }),
        },
        onSessionSwap: (newSession) => {
            session = newSession;
            // Update permission handler with new session to avoid stale reference
            if (permissionHandler) {
                permissionHandler.updateSession(newSession);
            }
            communicationHandler?.updateSession(newSession);
        }
    });
    session = initialSession;

    const runningMetadata = (current: Metadata): Metadata => {
        const slashCommands = new Set(current.slashCommands ?? []);
        if (sleepSupported && isOrdinarySleepSession(current)) slashCommands.add(SLEEP_COMMAND_NAME);
        else slashCommands.delete(SLEEP_COMMAND_NAME);
        const woken = applyManualWakeMetadata({
            ...current,
            hostPid: metadata.hostPid,
            dotSteerVersion: 1,
            lifecycleState: 'running',
            lifecycleStateSince: Date.now(),
            archivedBy: undefined,
            ...(slashCommands.size || current.slashCommands ? { slashCommands: [...slashCommands] } : {}),
        }, { freshContext: freshContextWake });
        if (freshContextWake) {
            delete woken.codexThreadId;
        }
        return woken;
    };

    if (reconnecting) {
        if (wakeAfterSeq === undefined) {
            session.suppressNextArchiveSignal();
            // Manual reconnect retains its existing behavior of skipping old rows.
            session.skipExistingMessages();
            void Promise.resolve(session.updateMetadata(runningMetadata)).then(() => activateManualWakePresence(session));
            if (freshContextWake) {
                session.sendSessionEvent({ type: 'message', message: FRESH_CONTEXT_WAKE_NOTICE });
            }
        }
    }

    const reportSessionStarted = async (readyMetadata = metadata, bindWake = wakeAfterSeq !== undefined): Promise<boolean> => {
        if (!response) return false;
        try {
            logger.debug(`[START] Reporting session ${response.id} to daemon`);
            const encryption = {
                encryptionKey: encodeBase64(response.encryptionKey),
                encryptionVariant: response.encryptionVariant,
                seq: response.seq,
                metadataVersion: response.metadataVersion,
                agentStateVersion: response.agentStateVersion,
            };
            const result = bindWake
                ? await notifyDaemonSessionStarted(response.id, readyMetadata, encryption, wakeAfterSeq)
                : await notifyDaemonSessionStarted(response.id, readyMetadata, encryption);
            if (bindWake && (result?.status !== 'ok' || result.wakeAfterSeq !== wakeAfterSeq)) {
                throw new Error('Daemon did not acknowledge the Codex wake checkpoint');
            }
            if (result.error) {
                logger.debug(`[START] Failed to report to daemon (may not be running):`, result.error);
            } else {
                logger.debug(`[START] Reported session ${response.id} to daemon`);
            }
            return result?.status === 'ok';
        } catch (error) {
            if (bindWake) throw error;
            logger.debug('[START] Failed to report to daemon (may not be running):', error);
            return false;
        }
    };
    // Resumes become ready only after Codex has accepted the native thread.
    if (!opts.resumeThreadId) await reportSessionStarted();

    const messageQueue = new MessageQueue2<EnhancedMode>(hashCodexEnhancedMode);

    type CompletedInputs = { threadId: string; afterSeq?: number; failedThrough: number; successfulTurnSeq: number };
    type TurnInput = { checkpoint: CompletedInputs; originalSeq?: number; afterSeq?: number; started?: boolean; outcome?: 'completed' | 'failed' };
    let completedInputs: CompletedInputs | undefined;
    let activeTurnInput: TurnInput | undefined;
    let idleSleepInputUnconfirmed = false;
    const rememberSettledInput = (turn: TurnInput) => {
        if (turn.afterSeq === undefined) return;
        if (turn.outcome === 'completed') {
            turn.checkpoint.afterSeq = Math.max(turn.checkpoint.afterSeq ?? 0, turn.afterSeq);
        } else if (turn.outcome === 'failed') {
            turn.checkpoint.failedThrough = Math.max(turn.checkpoint.failedThrough, turn.afterSeq);
        }
    };
    let idleSleep: {
        phase: 'confirm' | 'sleep';
        signal: AbortSignal;
        timer: ReturnType<typeof setTimeout>;
    } | undefined;
    type IdleSleepProbe = {
        ready: AbortController;
        result?: SleepPreparation;
    };
    let idleSleepProbe: IdleSleepProbe | undefined;
    let idleSleepBaseline: number | undefined;
    let idleSleepRetryAttempt = 0;
    const resetIdleSleepBaseline = () => {
        idleSleepBaseline = undefined;
        idleSleepRetryAttempt = 0;
    };
    const cancelIdleSleep = () => {
        if (idleSleep) clearTimeout(idleSleep.timer);
        idleSleep = undefined;
        idleSleepProbe?.ready.abort();
        idleSleepProbe = undefined;
    };
    const scheduleIdleSleep = (phase: 'confirm' | 'sleep', delay: number) => {
        cancelIdleSleep();
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), delay);
        timer.unref();
        idleSleep = { phase, signal: deadline.signal, timer };
    };
    let sleepObservation: SleepObservation = { block: 'awaiting-completed-turn' };
    const observeSleep = (change: SleepObservation) => {
        if (!sleepPolicy.applicable) return;
        const next = sleepObservationAfter(sleepObservation, change);
        if (Object.keys(next).every(key => next[key as keyof SleepObservation] === sleepObservation[key as keyof SleepObservation])) return;
        sleepObservation = next;
        void session.updateMetadata(current => current.hostPid === process.pid && current.lifecycleState === 'running'
            ? { ...current, sleep: { ...sleepPolicy, ...current.sleep, ...next } } : current, true)
            .catch(error => logger.debug('[Codex] Could not publish idle state:', error));
    };

    session.onFileEvent((fileEvent) => {
        if (restriction) return;
        const ev = fileEvent.content.data.ev;
        logger.debug('[Codex] File event received', {
            size: ev.size,
            hasMimeType: Boolean(ev.mimeType),
        });
        session.trackAttachmentDownload(downloadCodexFileEventAttachment(session, fileEvent));
    });

    // Track current overrides to apply per message
    // Use shared PermissionMode type from api/types for cross-agent compatibility
    const remoteModeState = new CodexRemoteModeState(launchMode);
    let currentAppendSystemPrompt: string | undefined = undefined;

    const resetCurrentModeDefaults = () => {
        // Reset permission mode and prompts to what the session was launched
        // with. Note this is NOT
        // a safety guarantee by itself — for plain `happy codex` the launch
        // mode IS yolo; the post-abort grace window is protected by the
        // approval handler only trusting explicitly-picked modes.
        // Model and effort deliberately remain sticky when the next message
        // has no saved pick to send.
        remoteModeState.resetAfterAbort();
        currentAppendSystemPrompt = undefined;
        logger.debug('[Codex] Reset current mode defaults after abort');
    };

    let inputHandlersPending = 0;
    let inputHandlingFailed = false;
    const handleQueuedInput = async (message: UserMessage) => {
        if (message.content.text.trim() === SLEEP_COMMAND) {
            messageQueue.pushIsolated(SLEEP_COMMAND, {
                permissionMode: remoteModeState.currentPermissionMode,
            }, undefined, message.seq);
            return;
        }

        const attachmentsForThisMessage = restriction ? [] : await session.drainAttachmentsForUserMessage();

        const modeResolution = remoteModeState.resolve(restriction ? { ...message.meta, permissionMode: undefined } : message.meta);
        if (modeResolution.permission.kind === 'updated') {
            logger.debug(`[Codex] Permission mode updated from user message to: ${modeResolution.permissionMode}`);
            if (!restriction) {
                const effectiveMode = modeResolution.permissionMode;
                session.updateMetadata((currentMetadata) => (
                    currentMetadata.currentOperatingModeCode === effectiveMode
                        && currentMetadata.dangerouslySkipPermissions === (effectiveMode === 'yolo' || effectiveMode === 'bypassPermissions')
                        ? currentMetadata
                        : {
                            ...currentMetadata,
                            currentOperatingModeCode: effectiveMode,
                            dangerouslySkipPermissions: effectiveMode === 'yolo' || effectiveMode === 'bypassPermissions',
                        }
                ));
            }
        } else if (modeResolution.permission.kind === 'ignored') {
            logger.debug(`[Codex] Ignoring invalid permission mode from user message: ${String(modeResolution.permission.incoming)}`);
        } else {
            logger.debug(`[Codex] User message received with no permission mode override, using current: ${modeResolution.permissionMode}`);
        }
        if (modeResolution.modelResolution.kind === 'updated') {
            logger.debug(`[Codex] Model updated from user message: ${modeResolution.model || 'reset to default'}`);
        } else {
            logger.debug(`[Codex] User message received with no model override, using current: ${modeResolution.model || 'default'}`);
        }
        if (modeResolution.effortResolution.kind === 'updated') {
            logger.debug(modeResolution.effort
                ? `[Codex] Effort updated from user message: ${modeResolution.effort}`
                : '[Codex] Effort reset to default');
        } else if (modeResolution.effortResolution.kind === 'ignored') {
            logger.debug(`[Codex] Ignoring invalid effort from user message: ${String(modeResolution.effortResolution.incoming)}`);
        } else {
            logger.debug(`[Codex] User message received with no effort override, using current: ${modeResolution.effort ?? 'default'}`);
        }

        let messageAppendSystemPrompt = currentAppendSystemPrompt;
        if (message.meta?.hasOwnProperty('appendSystemPrompt')) {
            messageAppendSystemPrompt = message.meta.appendSystemPrompt || undefined;
            currentAppendSystemPrompt = messageAppendSystemPrompt;
            logger.debug(`[Codex] Append system prompt updated from user message: ${messageAppendSystemPrompt ? 'set' : 'reset to none'}`);
        } else {
            logger.debug(`[Codex] User message received with no append system prompt override, using current: ${currentAppendSystemPrompt ? 'set' : 'none'}`);
        }

        const enhancedMode: EnhancedMode = {
            permissionMode: restriction ? 'read-only' : modeResolution.permissionMode,
            model: modeResolution.model,
            appendSystemPrompt: messageAppendSystemPrompt,
            effort: modeResolution.effort,
        };
        const enqueueResult = await deliverCodexUserInput({
            text: message.content.text,
            mode: enhancedMode,
            queue: messageQueue,
            attachments: attachmentsForThisMessage,
            seq: message.seq,
            immediately: message.meta?.deliveryMode === 'steer' || communicationHandler?.hasBlockingRequests() === true,
            trySteer: (text, attachments) => trySteer(text, attachments, message.seq),
        });
        if (enqueueResult === 'clear') {
            logger.debug('[Codex] /clear command pushed to isolated queue');
        }
    };
    const handleUserMessage = createSerialAsyncHandler<UserMessage>(async message => {
        try {
            await handleQueuedInput(message);
        } finally {
            inputHandlersPending--;
        }
    }, (error) => {
        inputHandlingFailed = true;
        logger.warn('[Codex] Failed to handle user message', {
            errorName: error instanceof Error ? error.name : typeof error,
        });
        session.sendSessionEvent({ type: 'message', message: 'Could not confirm delivery of your message to Codex. Please check the conversation before sending it again.' });
    });
    let receivedInput = 0;
    let receivedSequence: number | undefined;
    session.onUserMessage(message => {
        cancelIdleSleep();
        resetIdleSleepBaseline();
        observeSleep({ idleSince: undefined, dueAt: undefined, block: 'pending-input' });
        receivedInput++;
        receivedSequence = message.seq;
        inputHandlersPending++;
        handleUserMessage(message);
    });
    let thinking = false;
    let turnOutcome: CodexTurnOutcome | null = null;
    let currentTurnId: string | null = null;
    let tokenSpeedTracker = new CodexTokenSpeedTracker();
    const codexTextStream = new CodexSessionTextStream();
    let codexStartedSubagents = new Set<string>();
    let codexActiveSubagents = new Set<string>();
    let codexProviderSubagentToSessionSubagent = new Map<string, string>();
    let codexSubagentTitles = new Map<string, string>();
    let codexCollabReceiverThreadIdsByCall = new Map<string, string[]>();
    let codexCollabToolByCall = new Map<string, string>();
    let codexCallTurnIds = new Map<string, string>();
    let codexCompletedTurnIds = new Set<string>();
    let activeTurnPermissionMode: PermissionMode | undefined = undefined;
    let wakeReady = wakeAfterSeq === undefined;
    let sleepHandoff = false;
    const keepAlive = () => {
        if (wakeReady && !sleepHandoff) session.keepAlive(thinking, 'remote');
    };
    keepAlive();
    const keepAliveInterval = setInterval(keepAlive, 2000);

    const sendReady = () => {
        session.sendSessionEvent({ type: 'ready' });
    };
    const notifyTurnOutcome = () => {
        if (!turnOutcome || turnOutcome.status === 'cancelled') return;
        try {
            api.push().sendSessionNotification({
                kind: turnOutcome.status === 'failed' ? 'failed' : 'done',
                metadata: session.getMetadata(),
                data: {
                    sessionId: session.sessionId,
                    type: turnOutcome.status === 'failed' ? 'error' : 'ready',
                    provider: 'codex',
                    ...(turnOutcome.errorCode ? { errorCode: turnOutcome.errorCode } : {}),
                }
            });
        } catch (pushError) {
            logger.debug('[Codex] Failed to send ready push', pushError);
        }
    };

    // Debug helper: log active handles/requests if DEBUG is enabled
    function logActiveHandles(tag: string) {
        if (!process.env.DEBUG) return;
        const anyProc: any = process as any;
        const handles = typeof anyProc._getActiveHandles === 'function' ? anyProc._getActiveHandles() : [];
        const requests = typeof anyProc._getActiveRequests === 'function' ? anyProc._getActiveRequests() : [];
        logger.debug(`[codex][handles] ${tag}: handles=${handles.length} requests=${requests.length}`);
        try {
            const kinds = handles.map((h: any) => (h && h.constructor ? h.constructor.name : typeof h));
            logger.debug(`[codex][handles] kinds=${JSON.stringify(kinds)}`);
        } catch { }
    }

    //
    // Abort handling
    // IMPORTANT: There are two different operations:
    // 1. Abort (handleAbort): Stops the current inference/task but keeps the session alive
    //    - Used by the 'abort' RPC from mobile app
    //    - Similar to Claude Code's abort behavior
    //    - Allows continuing with new prompts after aborting
    // 2. Kill (handleKillSession): Terminates the entire process
    //    - Used by the 'killSession' RPC
    //    - Completely exits the CLI process
    //

    // AbortController is used ONLY to wake messageQueue.waitForMessages when idle.
    // Turn cancellation uses client.interruptTurn() — no AbortController hack needed.
    let abortController = new AbortController();
    let shouldExit = false;
    let killRequested = false;
    let idleClose: { close: NonNullable<ReturnType<typeof readWorkspaceIdleClose>>; threadID: string } | undefined;
    let completedThreadId: string | null = null;

    /**
     * Handles aborting the current task/inference without exiting the process.
     * This is the equivalent of Claude Code's abort - it stops what's currently
     * happening but keeps the session alive for new prompts.
     */
    async function handleAbort() {
        if (sleepHandoff || !wakeReady) return;
        if (abortInProgress) {
            await abortInProgress;
            return;
        }

        logger.debug('[Codex] Abort requested - stopping current task');
        abortInProgress = (async () => {
            try {
                // Resolve any pending permission requests as 'abort' first.
                if (permissionHandler) {
                    permissionHandler.abortAll();
                }
                communicationHandler?.cancelAll();

                // Request interruption, then force-restart Codex app-server if
                // it doesn't settle quickly (long-running shell commands).
                if (client) {
                    const abortResult = await client.abortTurnWithFallback({
                        gracePeriodMs: 3000,
                        forceRestartOnTimeout: true,
                    });
                    if (abortResult.forcedRestart) {
                        logger.warn('[Codex] Forced app-server restart after interrupt timeout');
                        session.sendSessionEvent({
                            type: 'message',
                            message: abortResult.resumedThread
                                ? 'Force-stopped active task after interrupt timeout. Codex backend was restarted and the previous thread was resumed.'
                                : 'Force-stopped active task after interrupt timeout. Codex backend was restarted, but the previous thread could not be resumed.',
                        });
                    }
                }

                if (reasoningProcessor) {
                    reasoningProcessor.abort();
                }
                logger.debug('[Codex] Abort completed - session remains active');
            } catch (error) {
                logger.debug('[Codex] Error during abort:', error);
            } finally {
                resetCurrentModeDefaults();
                // Wake up message queue wait if idle
                abortController.abort();
                abortController = new AbortController();
            }
        })();

        await abortInProgress;
        abortInProgress = null;
    }

    /**
     * Handles session termination and process exit.
     * This is called when the session needs to be completely killed (not just aborted).
     * Abort stops the current inference but keeps the session alive.
     * Kill terminates the entire process.
     */
    const handleKillSession = async () => {
        if (sleepHandoff) return;
        killRequested = true;
        logger.debug('[Codex] Kill session requested - terminating process');
        await handleAbort();
        logger.debug('[Codex] Abort completed, proceeding with termination');

        try {
            // Update lifecycle state to archived before closing
            if (session) {
                const sleepingExit = session.getMetadata()?.lifecycleState === 'sleeping';
                if (!sleepingExit) {
                    session.updateMetadata((currentMetadata) => (
                        currentMetadata.lifecycleState === 'sleeping'
                            ? currentMetadata
                            : {
                                ...currentMetadata,
                                lifecycleState: 'archived',
                                lifecycleStateSince: Date.now(),
                                archivedBy: 'cli',
                                archiveReason: 'User terminated'
                            }
                    ));
                }

                // Send session death message
                session.sendSessionDeath(sleepingExit);
                await session.flush();
                await session.close();
            }

            // Force close Codex transport (best-effort) so we don't leave stray processes
            try {
                await client.disconnect();
            } catch (e) {
                logger.debug('[Codex] Error disconnecting Codex during termination', e);
            }

            // Stop Happy MCP server
            happyServer?.stop();

            logger.debug('[Codex] Session termination complete, exiting');
            process.exit(0);
        } catch (error) {
            logger.debug('[Codex] Error during session termination:', error);
            process.exit(1);
        }
    };

    // Register abort handler
    session.rpcHandlerManager.registerHandler('abort', handleAbort);

    registerKillSessionHandler(session.rpcHandlerManager, handleKillSession);

    //
    // Initialize Ink UI
    //

    const messageBuffer = new MessageBuffer();
    const hasTTY = process.stdout.isTTY && process.stdin.isTTY;
    let inkInstance: any = null;

    if (hasTTY) {
        console.clear();
        inkInstance = render(React.createElement(CodexDisplay, {
            messageBuffer,
            logPath: process.env.DEBUG ? logger.getLogPath() : undefined,
            onExit: async () => {
                // Exit the agent
                logger.debug('[codex]: Exiting agent via Ctrl-C');
                shouldExit = true;
                await handleAbort();
            }
        }), {
            exitOnCtrlC: false,
            patchConsole: false
        });
    }

    if (hasTTY) {
        process.stdin.resume();
        if (process.stdin.isTTY) {
            process.stdin.setRawMode(true);
        }
        process.stdin.setEncoding("utf8");
    }

    //
    // Start Context 
    //

    client = restriction
        ? createRestrictedTaskClient(taskSleepSupported)
        : new CodexAppServerClient(sandboxConfig, { excludeResumeTurns: wakeAfterSeq !== undefined, taskSleep: taskSleepSupported });
    session.rpcHandlerManager.registerHandler('dot-steer', createCodexDotSteerHandler(() => session, client, () => {
        if (!wakeReady || sleepHandoff || shouldExit || killRequested || abortInProgress || turnOutcome) return;
        return { originalSeq: activeTurnInput?.originalSeq, turnID: currentTurnId };
    }));
    async function trySteer(text: string, attachments?: PendingAttachment[], seq?: number): Promise<boolean> {
        if (!client.turnId) return false;
        const images = await prepareCodexImageInputItems(attachments, { sessionId: session.sessionId });
        const turn = activeTurnInput;
        const steered = await client.steerTurn(text, images.inputItems);
        if (steered && turn && seq !== undefined) {
            turn.afterSeq = Math.max(turn.afterSeq ?? 0, seq);
            // The native turn can complete before the steer response arrives.
            rememberSettledInput(turn);
        }
        return steered;
    }
    communicationHandler = new CodexCommunicationHandler(session, async text => {
        await deliverCodexUserInput({
            text,
            mode: {
                permissionMode: remoteModeState.currentPermissionMode,
                model: remoteModeState.currentModel,
                effort: remoteModeState.currentEffort,
                appendSystemPrompt: currentAppendSystemPrompt,
            },
            queue: messageQueue, immediately: true, trySteer,
        });
    }, api.push());
    if (!restriction) client.setUserInputHandler(
        (id, params) => {
            if (params.threadId === client.threadId) {
                tokenSpeedTracker.observe({ type: 'request_user_input' });
            }
            return communicationHandler!.requestNative(id, params);
        },
        id => communicationHandler?.resolveNative(id),
    );

    permissionHandler = new CodexPermissionHandler(session);
    // Drop any permission requests left in agent state from a previous CLI
    // process that died while a tool prompt was open — see the matching
    // call in claudeRemoteLauncher for the full rationale.
    permissionHandler.reset('Previous CLI process exited before responding');
    reasoningProcessor = new ReasoningProcessor((message) => {
        const mapped = mapCodexProcessorMessageToSessionEnvelopes(message, {
            currentTurnId,
            callTurnIds: codexCallTurnIds,
            completedTurnIds: codexCompletedTurnIds,
        });
        currentTurnId = mapped.currentTurnId;
        for (const envelope of mapped.envelopes) {
            session.sendSessionProtocolMessage(envelope);
        }
    });
    const diffProcessor = new DiffProcessor((message) => {
        const mapped = mapCodexProcessorMessageToSessionEnvelopes(message, {
            currentTurnId,
            callTurnIds: codexCallTurnIds,
            completedTurnIds: codexCompletedTurnIds,
        });
        currentTurnId = mapped.currentTurnId;
        for (const envelope of mapped.envelopes) {
            session.sendSessionProtocolMessage(envelope);
        }
    });
    let goalRevision = 0;
    const updateCodexGoalState = (message: Record<string, unknown>) => {
        const capabilities = codexGoalActionCapabilities(client.supportsGoalActions());
        const goalStatus = mapCodexGoalEventToAgentGoalStatus(
            message,
            client.threadId,
            capabilities ? { capabilities } : undefined,
        );
        if (!goalStatus) {
            return;
        }
        goalRevision++;
        session.updateAgentState((currentState) => ({
            ...currentState,
            agentGoalStatus: goalStatus,
        }));
    };
    let pendingGoalActions = 0;
    const handleCodexGoalCommand = async (
        command: CodexGoalCommand,
        threadId: string,
    ): Promise<boolean> => {
        pendingGoalActions++;
        goalRevision++;
        try {
            if (command.type === 'clear') {
                const result = await client.clearGoal({ threadId });
                if (result.cleared !== false) {
                    updateCodexGoalState({
                        type: 'thread_goal_cleared',
                        threadId,
                    });
                }
                messageBuffer.addMessage('Goal cleared', 'status');
                return true;
            }

            const result = await client.setGoal({
                threadId,
                objective: command.objective,
            });
            updateCodexGoalState({
                type: 'thread_goal_updated',
                threadId,
                goal: result.goal,
            });
            messageBuffer.addMessage('Goal updated', 'status');
            return true;
        } catch (error) {
            logger.debug('[Codex] Goal command API failed; falling back to normal turn:', error);
            return false;
        } finally {
            pendingGoalActions--;
        }
    };
    session.rpcHandlerManager.registerHandler('goal-action', async (params: Record<string, unknown>) => {
        if (restriction) throw Error('TASK_GOAL_DISABLED');
        if (sleepHandoff || !wakeReady) throw new Error('Codex session handoff is in progress');
        const command = parseCodexGoalActionParams(params);
        if (!command) {
            throw new Error('Unsupported Codex goal action');
        }

        const threadId = client.threadId;
        if (!threadId) {
            throw new Error('No active Codex thread');
        }

        const handled = await handleCodexGoalCommand(command, threadId);
        if (!handled) {
            throw new Error('Codex goal actions are not supported by this runtime');
        }

        return { ok: true };
    });

    // Approval handler: routes server → client approval requests to our permission handler
    client.setApprovalHandler(async (params) => {
        // Approval RPCs can arrive before a tool notification or final usage.
        // Invalidate an unfinished sample before any user wait can enter it.
        if (!params.threadId || params.threadId === client.threadId) {
            tokenSpeedTracker.observe({ type: 'exec_approval_request' });
        }
        const toolName = params.type === 'exec'
            ? 'CodexBash'
            : params.type === 'patch'
                ? 'CodexPatch'
                : (params.toolName ?? 'McpTool');
        const input = params.type === 'exec'
            ? { command: params.command, cwd: params.cwd }
            : params.type === 'patch'
                ? { changes: params.fileChanges }
                : (params.input ?? {});
        const activePermissionMode = activeTurnPermissionMode ?? remoteModeState.currentPermissionMode;
        // Check the latest session mode too: a turn pinned under an untrusted
        // policy keeps prompting after the user flips to yolo mid-turn
        // otherwise. Only when the mode was EXPLICITLY picked by the user —
        // the abort-reset restores the launch default (yolo for plain codex),
        // and a straggler approval from the dying turn (the ~3s abort grace
        // window, when the pinned turn mode is still set) must not be waved
        // through by that reset value.
        const latestPermissionMode = remoteModeState.currentPermissionModeExplicitlySet
            ? remoteModeState.currentPermissionMode
            : undefined;

        if (shouldAutoApproveCodexApproval(activePermissionMode, client.sandboxEnabled)
            || (latestPermissionMode !== undefined && shouldAutoApproveCodexApproval(latestPermissionMode, client.sandboxEnabled))) {
            logger.debug(`[Codex] Auto-approving ${params.type} approval in ${activePermissionMode} mode (latest: ${latestPermissionMode ?? 'n/a'})`);
            return 'approved';
        }

        try {
            const result = await permissionHandler.handleToolCall(params.callId, toolName, input);
            logger.debug('[Codex] Permission result:', result.decision);
            return result.decision;
        } catch (error) {
            logger.debug('[Codex] Error handling permission:', error);
            return 'denied';
        }
    });

    // Event handler: same EventMsg types as the legacy MCP server — no changes needed
    client.setEventHandler((msg) => {
        if (msg.type === 'token_speed_output_delta') {
            tokenSpeedTracker.observe(msg);
            return;
        }
        logger.debug(`[Codex] Event: ${JSON.stringify(msg)}`);
        const isSubagentScopedEvent = hasCodexSubagentReference(msg as Record<string, unknown>);
        if (msg.type === 'agent_message' && msg.delivery === 'async' && Array.isArray(msg.questions)) {
            const threadId = typeof msg.thread_id === 'string' ? msg.thread_id : client.threadId;
            const turnId = typeof msg.turn_id === 'string' ? msg.turn_id : client.turnId;
            // A child thread's async answers must not be injected into its
            // parent. Native child requests have their own JSON-RPC reply path.
            if (threadId && threadId === client.threadId && turnId && typeof msg.item_id === 'string') {
                communicationHandler?.addAsync({
                    threadId, turnId, itemId: msg.item_id,
                    questions: msg.questions.filter((question): question is { title: string; options?: string[] | null } => (
                        !!question && typeof question.title === 'string'
                        && (question.options == null || (Array.isArray(question.options) && question.options.every((option: unknown) => typeof option === 'string')))
                    )),
                });
            }
        }
        // Add messages to the ink UI buffer based on message type
        if (msg.type === 'agent_message') {
            messageBuffer.addMessage((msg as any).message, 'assistant');
        } else if (msg.type === 'agent_reasoning_delta') {
            // Skip reasoning deltas in the UI to reduce noise
        } else if (msg.type === 'agent_reasoning' && !isSubagentScopedEvent) {
            messageBuffer.addMessage(`[Thinking] ${(msg as any).text.substring(0, 100)}...`, 'system');
        } else if (msg.type === 'exec_command_begin') {
            messageBuffer.addMessage(`Executing: ${(msg as any).command}`, 'tool');
        } else if (msg.type === 'exec_command_end') {
            const output = (msg as any).output || (msg as any).error || 'Command completed';
            const truncatedOutput = output.substring(0, 200);
            messageBuffer.addMessage(
                `Result: ${truncatedOutput}${output.length > 200 ? '...' : ''}`,
                'result'
            );
        } else if (msg.type === 'task_started') {
            messageBuffer.addMessage('Starting task...', 'status');
        } else if (msg.type === 'task_complete') {
            // Ready is emitted from the main loop's idle check so pushes only fire once
            // after the queue is actually drained.
            const failure = describeCodexFailure(msg);
            if (failure) {
                messageBuffer.addMessage(`Task failed: ${failure}`, 'status');
                session.sendSessionEvent({ type: 'message', message: `Codex error: ${failure}` });
            } else {
                messageBuffer.addMessage('Task completed', 'status');
            }
        } else if (msg.type === 'turn_aborted') {
            const failure = describeCodexFailure(msg);
            if (failure) {
                messageBuffer.addMessage(`Turn aborted: ${failure}`, 'status');
                session.sendSessionEvent({ type: 'message', message: `Codex error: ${failure}` });
            } else {
                messageBuffer.addMessage('Turn aborted', 'status');
            }
        }

        if (msg.type === 'task_started') {
            turnOutcome = null;
            if (activeTurnInput) activeTurnInput.started = true;
            if (!thinking) {
                logger.debug('thinking started');
                thinking = true;
                session.keepAlive(thinking, 'remote');
            }
        }
        if (msg.type === 'task_complete' || msg.type === 'turn_aborted') {
            turnOutcome = getCodexTurnOutcome(msg);
            if (thinking) {
                logger.debug('thinking completed');
                thinking = false;
                session.keepAlive(thinking, 'remote');
            }
            // Reset diff processor on task end or abort
            diffProcessor.reset();
        }
        if (msg.type === 'agent_reasoning_section_break' && !isSubagentScopedEvent) {
            reasoningProcessor.handleSectionBreak();
        }
        if (msg.type === 'agent_reasoning_delta' && !isSubagentScopedEvent) {
            reasoningProcessor.processDelta((msg as any).delta);
        }
        if (msg.type === 'agent_reasoning' && !isSubagentScopedEvent) {
            reasoningProcessor.complete((msg as any).text);
        }
        if (msg.type === 'patch_apply_begin') {
            const { changes } = msg as any;
            const changeCount = Object.keys(changes).length;
            const filesMsg = changeCount === 1 ? '1 file' : `${changeCount} files`;
            messageBuffer.addMessage(`Modifying ${filesMsg}...`, 'tool');
        }
        if (msg.type === 'patch_apply_end') {
            const { stdout, stderr, success } = msg as any;
            if (success) {
                const message = stdout || 'Files modified successfully';
                messageBuffer.addMessage(message.substring(0, 200), 'result');
            } else {
                const errorMsg = stderr || 'Failed to modify files';
                messageBuffer.addMessage(`Error: ${errorMsg.substring(0, 200)}`, 'result');
            }
        }
        if (msg.type === 'turn_diff') {
            if ((msg as any).unified_diff) {
                diffProcessor.processDiff((msg as any).unified_diff);
            }
        }
        if (msg.type === 'thread_goal_updated' || msg.type === 'thread_goal_cleared') {
            updateCodexGoalState(msg);
        }

        // Convert events into the unified session-protocol envelope stream.
        // Reasoning deltas are handled by ReasoningProcessor to avoid duplicate text output.
        // Subagent-scoped reasoning bypasses the processor, so only forward the
        // FINAL agent_reasoning for subagents — the mapper renders deltas and
        // the final text identically, and forwarding both would emit one
        // thinking bubble per fragment plus a duplicate full-text bubble.
        const isReasoningEvent = msg.type === 'agent_reasoning_delta'
            || msg.type === 'agent_reasoning'
            || msg.type === 'agent_reasoning_section_break';
        const isForwardableSubagentReasoning = isSubagentScopedEvent && msg.type === 'agent_reasoning';
        if (isReasoningEvent && !isSubagentScopedEvent) tokenSpeedTracker.observe(msg);
        if (msg.type !== 'turn_diff' && (!isReasoningEvent || isForwardableSubagentReasoning)) {
            const mapped = mapCodexMcpMessageToSessionEnvelopes(msg, {
                currentTurnId,
                textStream: isSubagentScopedEvent ? undefined : codexTextStream,
                tokenSpeedTracker: isSubagentScopedEvent ? undefined : tokenSpeedTracker,
                startedSubagents: codexStartedSubagents,
                activeSubagents: codexActiveSubagents,
                providerSubagentToSessionSubagent: codexProviderSubagentToSessionSubagent,
                subagentTitles: codexSubagentTitles,
                collabReceiverThreadIdsByCall: codexCollabReceiverThreadIdsByCall,
                collabToolByCall: codexCollabToolByCall,
                callTurnIds: codexCallTurnIds,
                completedTurnIds: codexCompletedTurnIds,
            });
            currentTurnId = mapped.currentTurnId;
            codexStartedSubagents = mapped.startedSubagents;
            codexActiveSubagents = mapped.activeSubagents;
            codexProviderSubagentToSessionSubagent = mapped.providerSubagentToSessionSubagent;
            codexSubagentTitles = mapped.subagentTitles;
            codexCollabReceiverThreadIdsByCall = mapped.collabReceiverThreadIdsByCall;
            codexCollabToolByCall = mapped.collabToolByCall;
            codexCallTurnIds = mapped.callTurnIds;
            codexCompletedTurnIds = mapped.completedTurnIds;
            for (const envelope of mapped.envelopes) {
                session.sendSessionProtocolMessage(envelope);
            }
        }
    });

    // Start Happy MCP server (HTTP) and prepare STDIO bridge config for Codex
    const happyServer = restriction === 'inspect' ? await startInspectionServer() : restriction ? undefined : await startHappyServer(session);
    // Launch the bridge via `node <path>` (rather than relying on the .mjs shebang)
    // so it works on Windows, where Windows can't execute shebang scripts directly.
    // codex would otherwise fail to start the MCP server, the change_title tool would
    // not be visible to the model, and the model would improvise with shell echoes.
    const bridgeEntrypoint = join(projectPath(), 'bin', 'happy-mcp.mjs');
    const mcpServers: Record<string, unknown> = restriction
        ? (happyServer ? { task_source: { url: happyServer.url } } : {})
        : { happy: {
            command: process.execPath,
            args: ['--no-warnings', '--no-deprecation', bridgeEntrypoint, '--url', happyServer!.url]
        }
    };
    const taskSleepEligible = (current: Metadata) => taskSleepSupported
        && current.happyTaskRestriction === restriction && (!current.happyTask || current.happyTask.taskId === launchWorkspace)
        && !current.parentSessionId && !current.forkedFromMessageId && !current.isSideChat
        && (!sandboxConfig?.enabled || client.sandboxEnabled);
    const sleepEligible = (current: Metadata, trigger?: 'idle') => !isArchived(current)
        && (sleepSupported && isOrdinarySleepSession(current) || trigger === 'idle' && taskSleepEligible(current));
    const isIdleAt = (afterSeq: number) => !shouldExit && !killRequested && !thinking && !client.turnId
        && !happyServer?.busy?.() && !abortInProgress && pendingGoalActions === 0 && !inputHandlingFailed
        && receivedSequence === afterSeq && inputHandlersPending === 0 && messageQueue.size() === 0
        && !session.hasPendingAttachments() && !communicationHandler?.hasPendingQuestions()
        && !permissionHandler.hasPendingRequests() && codexActiveSubagents.size === 0;

    const completedInputCheckpoint = () => {
        const checkpoint = completedInputs;
        return !idleSleepInputUnconfirmed && checkpoint && checkpoint.threadId === client.threadId
            && checkpoint.failedThrough <= checkpoint.successfulTurnSeq ? checkpoint : undefined;
    };
    const markSleepIneligible = () => {
        if (!sleepPolicy.applicable) return;
        sleepObservation = {};
        void session.updateMetadata(current => current.hostPid === process.pid && current.lifecycleState === 'running'
            && current.sleep?.applicable
            ? { ...current, sleep: { applicable: false, reason: 'managed-policy' } } : current, true)
            .catch(error => logger.debug('[Codex] Could not publish ineligible idle state:', error));
    };
    const markAwaitingTurnIfIdle = () => {
        if (shouldExit || killRequested || inputHandlingFailed || !sleepPolicy.applicable) return;
        if (inputHandlersPending === 0 && messageQueue.size() === 0 && !session.hasPendingAttachments()
            && !permissionHandler.hasPendingRequests() && !communicationHandler?.hasPendingQuestions()) {
            observeSleep({ idleSince: undefined, dueAt: undefined, block: 'awaiting-completed-turn' });
        }
    };
    const armIdleSleep = () => {
        const current = session.getMetadata();
        const checkpoint = completedInputCheckpoint();
        if (idleSleepMs === 0 || shouldExit || killRequested || inputHandlingFailed || !response || !current) return;
        if (!sleepEligible(current, 'idle')) {
            if (!isArchived(current)) markSleepIneligible();
            return;
        }
        if (!checkpoint) {
            markAwaitingTurnIfIdle();
            return;
        }
        const afterSeq = checkpoint.afterSeq;
        if (afterSeq !== undefined && isIdleAt(afterSeq) && session.hasConfirmedOutbox()) {
            const idleSince = Date.now();
            idleSleepBaseline = idleSince;
            idleSleepRetryAttempt = 0;
            observeSleep({ idleSince, dueAt: idleSince + idleSleepMs, block: undefined });
            scheduleIdleSleep('sleep', idleSleepMs);
        } else if ((afterSeq !== undefined && afterSeq === receivedSequence) || inputHandlersPending > 0) {
            resetIdleSleepBaseline();
            observeSleep({ idleSince: undefined, dueAt: undefined, retryAt: Date.now() + IDLE_SLEEP_RECHECK_MS,
                block: permissionHandler.hasPendingRequests() ? 'pending-approval'
                    : inputHandlersPending || session.hasPendingAttachments() ? 'pending-input'
                    : !isIdleAt(afterSeq ?? -1) ? 'native-work' : 'unconfirmed-output' });
            // Receipts and any outstanding steer can settle after the native turn.
            scheduleIdleSleep('confirm', IDLE_SLEEP_RECHECK_MS);
        }
    };

    let wakeCompletionPending = wakeAfterSeq !== undefined;
    const confirmWakeCompletion = async () => {
        const afterSeq = completedInputCheckpoint()?.afterSeq;
        if (!wakeCompletionPending || wakeAfterSeq === undefined || afterSeq === undefined || afterSeq <= wakeAfterSeq
            || client.threadId !== opts.resumeThreadId || !isIdleAt(afterSeq)) return;
        try {
            if (!await session.confirmSleepCheckpoint(afterSeq) || !isIdleAt(afterSeq)) return;
            const current = session.getMetadata();
            if (current?.lifecycleState === 'running' && current.hostPid === process.pid
                && current.codexThreadId === opts.resumeThreadId) {
                wakeCompletionPending = !await reportSessionStarted(current, false);
            }
        } catch (error) {
            logger.debug('[Codex] Post-wake completion could not be confirmed:', error);
        }
    };

    type SleepResult = 'running' | 'retry-transient' | 'retry-backoff' | 'exit';
    type SleepPreparation = Exclude<SleepResult, 'exit'> | (() => Promise<SleepResult>);
    type SleepAttemptReport = {
        block?: SessionSleep['block'];
        processBlock?: SessionSleep['processBlock'];
        message?: string;
        status?: 'accepted' | 'rejected' | 'unknown';
    };
    const manualSleepExitController = new AbortController();
    const prepareSleep = async (
        afterSeq?: number,
        trigger?: 'idle',
        cancelled = () => false,
        options?: { manualRpc?: boolean; report?: SleepAttemptReport },
    ): Promise<SleepPreparation> => {
        const manualRpc = Boolean(options?.manualRpc);
        const report = options?.report;
        const showStatus = (message: string) => {
            if (report && !report.message) report.message = message;
            if (trigger === 'idle' || manualRpc) {
                logger.debug(`[Codex] ${manualRpc ? 'Manual' : 'Idle'} sleep: ${message}`);
                return;
            }
            messageBuffer.addMessage(message, 'status');
            session.sendSessionEvent({ type: 'message', message });
        };

        const threadId = client.threadId;
        const currentMetadata = session.getMetadata();
        if (!response || !currentMetadata || !sleepEligible(currentMetadata, trigger)) {
            showStatus('Sleep is available in ordinary background Codex sessions started by the Happy daemon.');
            return 'running';
        }
        if (afterSeq === undefined || !Number.isSafeInteger(afterSeq) || afterSeq <= 0
            || !threadId || completedThreadId !== threadId) {
            if (report) report.block = 'awaiting-completed-turn';
            showStatus('Complete a Codex turn in this runner before putting the session to sleep.');
            return 'running';
        }

        const observedInput = receivedInput;
        const observedGoalRevision = goalRevision;
        const transportPID = client.transportPID;
        const isIdle = () => isIdleAt(afterSeq) && receivedInput === observedInput
            && client.threadId === threadId && goalRevision === observedGoalRevision
            && (!sleepProcessScope || client.transportPID === transportPID);
        const verifyCheckpoint = async () => {
            try {
                return await (trigger === 'idle' && !manualRpc
                    ? session.confirmSleepCheckpoint(afterSeq, { waitForReceipts: false })
                    : session.confirmSleepCheckpoint(afterSeq));
            } catch (error) {
                if (trigger !== 'idle' && !manualRpc) throw error;
                logger.debug('[Codex] Idle sleep checkpoint has not been confirmed', {
                    errorName: error instanceof Error ? error.name : typeof error,
                });
                return false;
            }
        };
        try {
            if (cancelled() || !isIdle()) {
                if (report) {
                    report.block = permissionHandler.hasPendingRequests() || communicationHandler?.hasPendingQuestions()
                        ? 'pending-approval'
                        : thinking || client.turnId || happyServer?.busy?.() || abortInProgress || pendingGoalActions > 0 || codexActiveSubagents.size > 0
                            ? 'native-work'
                            : 'pending-input';
                }
                showStatus('Codex still has pending input or active work. Try /sleep again when it is idle.');
                return 'running';
            }
            let nativeActive = false;
            let processProbe: ProcessProbe | undefined;
            const nativeThread = await client.readSleepReadyThread(threadId, sleepProcessScope ? async () => {
                if (cancelled() || !isIdle() || !transportPID) return { idle: false, reason: 'transport-or-input-changed' };
                const processes = await taskRunnerProcessesIdle(transportPID, sleepProcessScope, bridgeEntrypoint, happyServer?.url);
                processProbe = processes;
                if (!processes.idle) {
                    logger.debug('[Codex] Task sleep process check declined', { reason: processes.reason, pid: processes.pid });
                }
                return processes;
            } : undefined, () => { nativeActive = true; });
            if (trigger === 'idle' && (cancelled() || !isIdle())) {
                if (report) report.block = 'pending-input';
                return 'running';
            }
            if ((trigger === 'idle' || manualRpc) && nativeActive) {
                idleSleepBaseline = undefined;
                if (report) report.block = 'native-work';
                observeSleep({ probedAt: Date.now(), block: 'native-work', idleSince: undefined, dueAt: undefined });
                return 'retry-transient';
            }
            const failure = processProbe && !processProbe.idle ? processSleepBlock(processProbe) : undefined;
            observeSleep({ probedAt: Date.now(), processBlock: failure?.processBlock,
                block: nativeThread?.path ? undefined : failure?.block ?? 'native-session-unavailable' });
            if (!nativeThread?.path) {
                if (report) {
                    report.block = failure?.block ?? 'native-session-unavailable';
                    report.processBlock = failure?.processBlock;
                }
                if (trigger === 'idle' && isIdle()) {
                    if (failure?.transient) {
                        showStatus('Could not verify backend processes for idle sleep. Will retry shortly.');
                        return 'retry-transient';
                    }
                    showStatus('Codex still has active work or its thread cannot be resumed.');
                    return 'retry-backoff';
                }
                showStatus('Codex still has active work or its thread cannot be resumed.');
                return 'running';
            }
            // If actual native work was seen, confirm a fresh idle period before parking.
            if (trigger === 'idle' && !manualRpc && idleSleepBaseline === undefined) return 'running';
            const history = await open(nativeThread.path, 'r');
            try {
                const stat = await history.stat();
                if (!stat.isFile() || stat.size === 0) throw new Error('Codex thread history is missing');
                if (process.platform === 'win32') {
                    // Windows FlushFileBuffers returns EPERM on read-only handles; verify the
                    // persisted JSONL ends on a complete newline record instead.
                    const tail = Buffer.alloc(1);
                    const { bytesRead } = await history.read(tail, 0, 1, stat.size - 1);
                    if (bytesRead !== 1 || tail[0] !== 10) throw new Error('Codex thread history is incomplete');
                } else {
                    await history.sync();
                }
            } finally {
                await history.close();
            }
            if (cancelled() || !isIdle() || !await verifyCheckpoint() || cancelled() || !isIdle()) {
                showStatus('Could not confirm that Codex is idle and its outputs are saved. The session is still running.');
                if ((trigger === 'idle' || manualRpc) && !cancelled() && isIdle()) {
                    if (!session.hasConfirmedOutbox()) {
                        if (report) report.block = 'unconfirmed-output';
                        observeSleep({ block: 'unconfirmed-output' });
                        return 'retry-transient';
                    }
                    if (report) report.block = 'relay-checkpoint';
                    observeSleep({ block: 'relay-checkpoint' });
                    return 'retry-backoff';
                }
                if (report) report.block = 'pending-input';
                return 'running';
            }
        } catch (error) {
            logger.debug('[Codex] Sleep checkpoint could not be verified:', error);
            showStatus('Could not verify a safe sleep checkpoint. The session is still running.');
            if ((trigger === 'idle' || manualRpc) && !cancelled() && isIdle()) {
                if (report) report.block = 'process-check-unavailable';
                observeSleep({ probedAt: Date.now(), block: 'process-check-unavailable' });
                return 'retry-backoff';
            }
            return 'running';
        }

        // The queue loop owns metadata and the handoff. A timed probe can finish
        // its reads in the background while the loop handles newer input.
        return async () => {
            if (!isIdle()) {
                if (report) report.block = 'pending-input';
                showStatus('Codex received new activity. The session is still running.');
                return 'running';
            }
            sleepHandoff = true;
            session.pauseMessageReception();
            const cancelHandoff = (message: string, result: SleepResult = 'running', block?: SessionSleep['block']): SleepResult => {
                if (report) {
                    if (block) report.block = block;
                    report.message = message;
                }
                const preserveIdle = result === 'retry-backoff' || result === 'retry-transient';
                const preservedIdleSince = preserveIdle ? idleSleepBaseline : undefined;
                if (block && sleepPolicy.applicable) {
                    sleepObservation = sleepObservationAfter(sleepObservation, { idleSince: preservedIdleSince, dueAt: undefined, block });
                }
                void session.updateMetadata(current => isArchived(current) ? current : {
                    ...runningMetadata(current),
                    ...(block && sleepPolicy.applicable && current.sleep
                        ? { sleep: { ...sleepPolicy, ...current.sleep, ...sleepObservation } }
                        : {}),
                });
                session.resumeMessageReception();
                sleepHandoff = false;
                showStatus(message);
                return result;
            };
            try {
                await session.updateMetadata(current => {
                    if (!sleepEligible(current, trigger)) throw new Error('Session is ineligible for sleep');
                    return { ...current, lifecycleState: 'sleeping', lifecycleStateSince: Date.now(),
                        ...(current.sleep && { sleep: { ...current.sleep, sleepingAt: undefined, ...clearedBlock } }) };
                }, true);
                if (trigger === 'idle' && isIdle() && !await verifyCheckpoint()) {
                    return session.hasConfirmedOutbox()
                        ? cancelHandoff('Could not confirm that Codex is still idle.', 'retry-backoff', 'relay-checkpoint')
                        : cancelHandoff('Waiting for output receipts.', 'retry-transient', 'unconfirmed-output');
                }
                if (trigger === 'idle' && isIdle() && !session.hasConfirmedOutbox()) {
                    return cancelHandoff('Waiting for output receipts.', 'retry-transient', 'unconfirmed-output');
                }
                if (session.getMetadata()?.lifecycleState !== 'sleeping' || !isIdle() || !session.hasConfirmedOutbox()) {
                    return cancelHandoff('Codex received new activity. The session is still running.', 'running', 'pending-input');
                }
            } catch {
                // No daemon handoff was requested, even if Relay accepted the metadata update.
                return cancelHandoff(
                    'Could not save the sleep state to Relay. The session is still running.',
                    (trigger === 'idle' || manualRpc) && isIdle() ? 'retry-backoff' : 'running',
                    (trigger === 'idle' || manualRpc) && isIdle() ? 'relay-checkpoint' : undefined,
                );
            }

            const result = await requestCodexSessionSleep({
                sessionId: session.sessionId,
                pid: process.pid,
                threadId,
                afterSeq,
                proof: encodeBase64(response.encryptionKey),
                ...(trigger ? { trigger } : {}),
                ...(generation && { resume: { permissionMode: remoteModeState.currentPermissionMode,
                    model: remoteModeState.currentModel, effort: remoteModeState.currentEffort } }),
            }).catch(() => ({ status: 'unknown' as const, reason: 'The daemon response was unavailable' }));
            if (report) report.status = result.status;
            const reason = result.reason ? ` (${result.reason})` : '';
            if (result.status === 'rejected') {
                return cancelHandoff(
                    `The Happy daemon declined the sleep request${reason}. The session is still running.`,
                    (trigger === 'idle' || manualRpc) && isIdle() ? 'retry-backoff' : 'running',
                    'handoff-declined',
                );
            }
            // Only a definite rejection allows this runner to consume after the checkpoint.
            if (result.status !== 'accepted') {
                showStatus(`Could not confirm the daemon sleep handoff${reason}. New messages remain saved on Relay.`);
            }
            return 'exit';
        };
    };

    registerSleepSessionHandler(session.rpcHandlerManager, async (params): Promise<SleepSessionResponse> => {
        if (params?.force) {
            const wasActive = Boolean(
                thinking || client.turnId || happyServer?.busy?.() || abortInProgress
                || pendingGoalActions > 0 || codexActiveSubagents.size > 0
                || permissionHandler.hasPendingRequests() || communicationHandler?.hasPendingQuestions(),
            );
            const interrupted = wasActive || params.interrupted === true;
            cancelIdleSleep();
            sleepHandoff = true;
            shouldExit = true;
            session.pauseMessageReception();
            if (wasActive) {
                await handleAbort();
            }
            const hasNativeId = Boolean(client.threadId || session.getMetadata()?.codexThreadId);
            try {
                await session.updateMetadata(current => applyManualSleepMetadata(current, {
                    policy: sleepPolicy,
                    interrupted,
                    nativeContinuity: current.sleep?.nativeContinuity ?? (hasNativeId ? 'native' : 'fresh-context'),
                }), true);
            } catch (error) {
                logger.debug('[Codex] Failed to stamp forced manual sleep metadata:', error);
            }
            setImmediate(() => manualSleepExitController.abort());
            return {
                success: true,
                status: 'sleeping',
                pid: process.pid,
                forced: true,
                interrupted,
                message: 'Session is entering manual sleep.',
            };
        }
        if (sleepHandoff) {
            return {
                success: true,
                status: 'already-sleeping',
                pid: process.pid,
                message: 'Session is already entering sleep.',
            };
        }
        const currentMetadata = session.getMetadata();
        if (!response || !currentMetadata || !sleepEligible(currentMetadata, 'idle')) {
            return {
                success: false,
                reason: sleepPolicy.reason,
                message: sleepPolicyReasonMessage(sleepPolicy.reason),
            };
        }
        if (permissionHandler.hasPendingRequests() || communicationHandler?.hasPendingQuestions()) {
            return {
                success: false,
                block: 'pending-approval',
                message: sleepBlockMessage('pending-approval'),
            };
        }
        if (thinking || client.turnId || happyServer?.busy?.() || abortInProgress || pendingGoalActions > 0 || codexActiveSubagents.size > 0) {
            return {
                success: false,
                block: 'native-work',
                message: sleepBlockMessage('native-work'),
            };
        }
        if (inputHandlersPending > 0 || messageQueue.size() > 0 || session.hasPendingAttachments()) {
            return {
                success: false,
                block: 'pending-input',
                message: sleepBlockMessage('pending-input'),
            };
        }
        const checkpoint = completedInputCheckpoint();
        const afterSeq = checkpoint?.afterSeq;
        if (afterSeq === undefined || !client.threadId || completedThreadId !== client.threadId) {
            return {
                success: false,
                block: 'awaiting-completed-turn',
                message: sleepBlockMessage('awaiting-completed-turn'),
            };
        }
        if (!isIdleAt(afterSeq)) {
            return {
                success: false,
                block: 'pending-input',
                message: sleepBlockMessage('pending-input'),
            };
        }
        cancelIdleSleep();
        const report: SleepAttemptReport = {};
        const prepared = await prepareSleep(afterSeq, 'idle', () => shouldExit || killRequested, {
            manualRpc: true,
            report,
        });
        if (typeof prepared !== 'function') {
            const block = report.block;
            return {
                success: false,
                ...(block ? { block } : {}),
                ...(report.processBlock ? { processBlock: report.processBlock } : {}),
                message: block ? sleepBlockMessage(block, report.processBlock) : (report.message || 'Could not put session to sleep.'),
            };
        }
        const outcome = await prepared();
        if (outcome === 'exit') {
            shouldExit = true;
            setImmediate(() => manualSleepExitController.abort());
            if (report.status === 'accepted') {
                return {
                    success: true,
                    status: 'sleeping',
                    afterSeq,
                    pid: process.pid,
                    message: 'Session is now sleeping.',
                };
            }
            return {
                success: false,
                block: 'handoff-declined',
                message: report.message || 'Could not confirm daemon sleep handoff; please verify session status.',
            };
        }
        const block = report.block;
        return {
            success: false,
            ...(block ? { block } : {}),
            ...(report.processBlock ? { processBlock: report.processBlock } : {}),
            message: block ? sleepBlockMessage(block, report.processBlock) : (report.message || 'Could not put session to sleep.'),
        };
    });

    let first = true;
    let appendSystemPromptInjected = false;
    let resumeReady = false;
    let threadMode: { model: string; effort?: string } | undefined;
    const publishExecution = (model?: string, effort?: string) => {
        const current = session.getMetadata();
        if (!(metadata.automationTask || current?.automationTask || current?.happyTask)
            || current?.currentModelCode === model && current?.currentThoughtLevelCode === effort) return;
        session.updateMetadata(meta => ({ ...meta, automationTask: true, currentModelCode: model, currentThoughtLevelCode: effort }));
    };

    try {
        logger.debug('[codex]: client.connect begin');
        await client.connect();
        logger.debug('[codex]: client.connect done');
        // Catalog failure must not stop a session. The daemon also publishes
        // its catalog for pre-spawn pickers and sessions created by older CLIs.
        const publishModelCatalog = () => {
            void readCodexModelCatalog(client).then(catalog => {
                session.updateMetadata(meta => ({ ...meta, models: catalog.options }));
            }).catch(error => logger.debug('[codex] Model catalog unavailable:', error));
        };
        if (wakeAfterSeq === undefined) publishModelCatalog();

        if (opts.resumeThreadId) {
            if (taskSleepSupported && sandboxConfig?.enabled && !client.sandboxEnabled) {
                throw new Error('The original Happy sandbox did not initialize.');
            }
            const resumed = await resumeExistingThread({
                client,
                session,
                messageBuffer,
                threadId: opts.resumeThreadId,
                cwd: process.cwd(),
                mcpServers,
                // Side chats start empty — keep the resume notice out of the UI.
                announce: !isSideChat && wakeAfterSeq === undefined,
                publishMetadata: wakeAfterSeq === undefined,
                restricted: !!restriction,
                ...(wakeAfterSeq !== undefined && (taskSleepSupported || previousSleep?.reason === 'background-session') && !restriction ? {
                    launchPolicy: { ...resolveCodexExecutionPolicy(initialPermissionMode, client.sandboxEnabled), model: launchMode.model },
                } : {}),
            });
            threadMode = resumed;
            publishExecution(resumed.model, resumed.effort);
            if (wakeAfterSeq !== undefined) {
                await session.updateMetadata(current => {
                    if (!current || isArchived(current)) throw new Error('Codex session was archived while waking');
                    return { ...runningMetadata(current), codexThreadId: resumed.threadId,
                        sleep: { ...previousSleep, ...sleepPolicy, ...clearedBlock, wokeAt: Date.now(), idleSince: undefined, dueAt: undefined, block: explicitWake ? undefined : 'pending-input' } };
                }, true);
            }
            // Wake ownership must be acknowledged before this process consumes input.
            await reportSessionStarted({ ...metadata, codexThreadId: resumed.threadId });
            if (wakeAfterSeq !== undefined) {
                await session.activateWakePresence(wakeAfterSeq);
                const current = session.getMetadata();
                if (current?.lifecycleState !== 'running' || current.codexThreadId !== resumed.threadId
                    || current.hostPid !== process.pid) {
                    throw new Error('Codex session ownership changed while waking');
                }
                wakeReady = true;
                keepAlive();
                if (explicitWake && receivedInput === 0 && await session.confirmSleepCheckpoint(wakeAfterSeq, { waitForReceipts: false })) {
                    const cleared = await reportSessionStarted(current, false);
                    if (cleared) {
                        wakeCompletionPending = false;
                        completedThreadId = resumed.threadId;
                        receivedSequence = Math.max(receivedSequence ?? 0, wakeAfterSeq);
                        completedInputs = {
                            afterSeq: wakeAfterSeq,
                            successfulTurnSeq: wakeAfterSeq,
                            failedThrough: 0,
                            threadId: resumed.threadId,
                        };
                        armIdleSleep();
                    }
                }
                session.resumeMessageReception();
                publishModelCatalog();
            }
            resumeReady = true;
            first = false;
            appendSystemPromptInjected = true;
        }

        const forkCodexThreadId = process.env.HAPPY_FORK_CODEX_THREAD_ID;
        if (!reconnectSessionId && forkCodexThreadId) {
            // Side chats inherit the forked thread's context inside the model
            // (thread/fork copies it), but we deliberately do NOT replay the
            // pre-fork history into the UI: a side chat starts empty from the
            // moment it was opened, so the user only sees the aside they began.
            if (!isSideChat) {
                try {
                    const { thread } = await client.readThread({
                        threadId: forkCodexThreadId,
                        includeTurns: true,
                    });
                    const envelopes = await buildCodexThreadBackfillEnvelopes({
                        thread,
                        uploadLocalImage: (attachment, imageOpts) => (
                            session.uploadLocalImageAttachmentEnvelope(attachment, imageOpts)
                        ),
                    });
                    for (const envelope of envelopes) {
                        session.sendSessionProtocolMessage(envelope);
                    }
                    logger.debug(`[CODEX FORK BACKFILL] Replayed ${envelopes.length} historical envelopes from thread ${forkCodexThreadId}`);
                } catch (error) {
                    logger.debug(`[CODEX FORK BACKFILL] Failed to read thread ${forkCodexThreadId}:`, error);
                }
            }
            session.updateMetadata((currentMetadata) => ({
                ...currentMetadata,
                codexThreadId: forkCodexThreadId,
            }));
        }

        type Batch = Awaited<ReturnType<typeof messageQueue.waitForMessagesAndGetAsString>>;
        let pending: Batch = null;

        while (!shouldExit) {
            logActiveHandles('loop-top');
            if (idleSleepProbe?.result) {
                const { result: prepared } = idleSleepProbe;
                const observedInput = receivedInput;
                cancelIdleSleep();
                const result = typeof prepared === 'function' ? await prepared() : prepared;
                if (result === 'exit') break;
                if (!shouldExit && receivedInput === observedInput) {
                    if (result === 'retry-transient' || result === 'retry-backoff') {
                        const retryMs = nextSleepRetryDelayMs(idleSleepRetryAttempt, idleSleepMs, result === 'retry-transient');
                        idleSleepRetryAttempt += 1;
                        const retryAt = Date.now() + retryMs;
                        observeSleep({ idleSince: idleSleepBaseline, dueAt: idleSleepBaseline === undefined ? undefined : retryAt, retryAt });
                        scheduleIdleSleep('sleep', retryMs);
                    } else {
                        resetIdleSleepBaseline();
                        scheduleIdleSleep('confirm', IDLE_SLEEP_RECHECK_MS);
                    }
                }
            }
            const scheduled = idleSleep;
            if (scheduled?.signal.aborted) {
                cancelIdleSleep();
                const afterSeq = completedInputCheckpoint()?.afterSeq;
                const pendingWorkspaceClose = Boolean(
                    autoCloseWorkspace && afterSeq !== undefined
                    && readWorkspaceIdleClose(process.cwd(), autoCloseWorkspace, session.sessionId, afterSeq),
                );
                if (scheduled.phase === 'sleep' && afterSeq !== undefined && isIdleAt(afterSeq) && !pendingWorkspaceClose) {
                    // A late receipt is a handoff fence, not another user turn. Keep
                    // the acknowledged baseline and re-run all checks when it settles.
                    if (!session.hasConfirmedOutbox()) {
                        const now = Date.now();
                        observeSleep({ block: 'unconfirmed-output', probedAt: now, idleSince: idleSleepBaseline,
                            retryAt: now + IDLE_SLEEP_RECHECK_MS, dueAt: now + IDLE_SLEEP_RECHECK_MS });
                        scheduleIdleSleep('sleep', IDLE_SLEEP_RECHECK_MS);
                        continue;
                    }
                    const probe: IdleSleepProbe = { ready: new AbortController() };
                    idleSleepProbe = probe;
                    void prepareSleep(afterSeq, 'idle', () => idleSleepProbe !== probe).then(result => {
                        probe.result = result;
                        probe.ready.abort();
                    }, error => {
                        logger.debug('[Codex] Idle sleep probe failed:', error);
                        probe.result = 'running';
                        probe.ready.abort();
                    });
                } else if (!pendingWorkspaceClose) {
                    armIdleSleep();
                }
            }
            if (shouldExit) break;
            let message: Batch = pending;
            pending = null;
            if (!message) {
                const checkpoint = completedInputCheckpoint();
                const sequence = checkpoint?.afterSeq;
                const canClose = () => !!autoCloseWorkspace && sequence !== undefined
                    && checkpoint?.successfulTurnSeq === sequence && isIdleAt(sequence);
                if (canClose()) {
                    try {
                        const close = readWorkspaceIdleClose(process.cwd(),autoCloseWorkspace,session.sessionId,receivedSequence);
                        if (close && client.threadId) {
                            const {thread} = await client.readThread({threadId:client.threadId,includeTurns:true});
                            const last = thread.turns?.at(-1);
                            const history = thread.path && realpathSync(thread.path);
                            const directory = process.cwd();
                            if (last?.status==='completed' && last.id===close.request.turnID && session.hasConfirmedOutbox() && history
                                && history!==directory && !history.startsWith(directory+'/') && lstatSync(history).isFile()
                                && lstatSync(history).size>0 && canClose() && await session.confirmNoLaterUserInput(close.request.sequence)
                                && canClose() && close.request.expiresAt>Date.now()) {
                                idleClose={close,threadID:thread.id};
                                break; // Exit through normal runner cleanup without interrupting a turn.
                            }
                        }
                    } catch { /* No verified close or history means keep the session. */ }
                }
                // Capture the current signal to distinguish idle-abort from queue close
                const sleepSignal = idleSleep?.signal ?? idleSleepProbe?.ready.signal;
                const idleSignals = [
                    ...(canClose() ? [AbortSignal.timeout(5000)] : []),
                    ...(sleepSignal ? [sleepSignal] : []),
                    manualSleepExitController.signal,
                ];
                const idleSignal = idleSignals.length > 1 ? AbortSignal.any(idleSignals) : idleSignals[0];
                const waitSignal = idleSignal ? AbortSignal.any([abortController.signal, idleSignal]) : abortController.signal;
                const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
                if (!batch) {
                    // If wait was aborted (e.g., remote abort with no active inference), ignore and continue
                    if (waitSignal.aborted && !shouldExit) {
                        logger.debug('[codex]: Wait aborted while idle; ignoring and continuing');
                        continue;
                    }
                    logger.debug(`[codex]: batch=${!!batch}, shouldExit=${shouldExit}`);
                    break;
                }
                message = batch;
            }

            // Defensive check for TS narrowing
            if (!message) {
                break;
            }
            cancelIdleSleep();
            resetIdleSleepBaseline();

            if (message.isolate && message.message === SLEEP_COMMAND) {
                const prepared = await prepareSleep(message.seq);
                if (typeof prepared === 'function' && await prepared() === 'exit') break;
                markAwaitingTurnIfIdle();
                continue;
            }

            if (isCodexClearText(message.message)) {
                communicationHandler?.cancelAll();
                logger.debug('[Codex] Handling /clear command - resetting Codex thread state');
                client.clearThreadState();
                threadMode = undefined;
                completedThreadId = null;
                completedInputs = undefined;
                idleSleepInputUnconfirmed = false;
                currentTurnId = null;
                codexTextStream.clear();
                tokenSpeedTracker = new CodexTokenSpeedTracker();
                codexStartedSubagents = new Set<string>();
                codexActiveSubagents = new Set<string>();
                codexProviderSubagentToSessionSubagent = new Map<string, string>();
                codexSubagentTitles = new Map<string, string>();
                codexCollabReceiverThreadIdsByCall = new Map<string, string[]>();
                codexCollabToolByCall = new Map<string, string>();
                codexCallTurnIds = new Map<string, string>();
                codexCompletedTurnIds = new Set<string>();
                permissionHandler.reset();
                reasoningProcessor.abort();
                diffProcessor.reset();
                appendSystemPromptInjected = false;
                thinking = false;
                session.keepAlive(thinking, 'remote');
                messageBuffer.addMessage('Context was reset', 'status');
                session.sendSessionEvent({ type: 'message', message: 'Context was reset' });
                session.updateMetadata((currentMetadata) => {
                    const nextMetadata = { ...currentMetadata };
                    delete nextMetadata.codexThreadId;
                    return nextMetadata;
                });
                emitReadyIfIdle({
                    pending,
                    queueSize: () => messageQueue.size(),
                    shouldExit,
                    hasPendingQuestions: communicationHandler?.hasPendingQuestions(),
                    sendReady,
                });
                markAwaitingTurnIfIdle();
                continue;
            }

            // Display user messages in the UI
            if (message.message.trim().length > 0) {
                messageBuffer.addMessage(message.message, 'user');
            }

            turnOutcome = null;
            try {
                // Map permission mode to approval policy and sandbox.
                // With app-server, these are per-turn — no restart needed on mode change.
                const sandboxManagedByHappy = client.sandboxEnabled;
                const executionPolicy = resolveCodexExecutionPolicy(
                    message.mode.permissionMode,
                    sandboxManagedByHappy,
                );
                activeTurnPermissionMode = message.mode.permissionMode;

                // Start thread on first turn (thread persists across mode changes)
                let activeThreadId = client.threadId;
                if (!client.hasActiveThread() || !activeThreadId) {
                    const startedThread = await client.startThread({
                        model: message.mode.model,
                        cwd: process.cwd(),
                        approvalPolicy: executionPolicy.approvalPolicy,
                        sandbox: executionPolicy.sandbox,
                        mcpServers,
                    });
                    activeThreadId = startedThread.threadId;
                    threadMode = startedThread;
                    session.updateMetadata((currentMetadata) => ({
                        ...currentMetadata,
                        codexThreadId: startedThread.threadId,
                    }));
                }

                const goalCommand = restriction ? undefined : parseCodexGoalCommand(message.message);
                if (goalCommand && await handleCodexGoalCommand(goalCommand, activeThreadId)) {
                    continue;
                }
                if (completedInputs?.threadId !== activeThreadId) {
                    completedInputs = { threadId: activeThreadId, failedThrough: 0, successfulTurnSeq: 0 };
                }
                const checkpoint = completedInputs;

                const includeAppendSystemPrompt = Boolean(
                    message.mode.appendSystemPrompt && !appendSystemPromptInjected,
                );
                const imageInputs = await prepareCodexImageInputItems(message.attachments, {
                    sessionId: session.sessionId,
                });
                if ((message.attachments?.length ?? 0) > 0) {
                    logger.debug('[Codex] Prepared image inputs for turn', {
                        inputCount: imageInputs.inputItems.length,
                        skippedCount: imageInputs.skipped,
                    });
                }
                const hasUserText = message.message.trim().length > 0;
                if ((message.attachments?.length ?? 0) > 0 && imageInputs.inputItems.length === 0 && !hasUserText) {
                    rememberSettledInput({ checkpoint, afterSeq: message.seq, outcome: 'failed' });
                    session.sendSessionEvent({
                        type: 'message',
                        message: 'No supported images were available to send to Codex.',
                    });
                    continue;
                }
                const turnPrompt = buildCodexTurnPrompt({
                    message: message.message,
                    mode: message.mode,
                    includeAppendSystemPrompt,
                    includeTitleInstruction: first && !restriction,
                });

                const input: TurnInput = { checkpoint, originalSeq: message.seq, afterSeq: message.seq };
                activeTurnInput = input;
                const result = await client.sendTurnAndWait(turnPrompt, {
                    model: message.mode.model,
                    approvalPolicy: executionPolicy.approvalPolicy,
                    sandbox: executionPolicy.sandbox,
                    effort: message.mode.effort,
                    extraInputItems: imageInputs.inputItems,
                    onAcceptedTurnId: () => publishExecution(message.mode.model ?? threadMode?.model, message.mode.effort ?? threadMode?.effort),
                });
                const nativeOutcome = turnOutcome as CodexTurnOutcome | null;
                if (nativeOutcome || input.started) {
                    input.outcome = !result.aborted && nativeOutcome?.status === 'completed' ? 'completed' : 'failed';
                    if (input.outcome === 'completed' && message.seq !== undefined) {
                        checkpoint.successfulTurnSeq = Math.max(checkpoint.successfulTurnSeq, message.seq);
                    }
                    rememberSettledInput(input);
                } else {
                    idleSleepInputUnconfirmed = true;
                }
                first = false;
                if (includeAppendSystemPrompt) {
                    appendSystemPromptInjected = true;
                }

                if (result.aborted) {
                    turnOutcome ??= { status: 'cancelled' };
                    // Turn was aborted (user abort or permission cancel).
                    // UI handling already done by the event handler (turn_aborted).
                    logger.debug('[Codex] Turn aborted');
                }
            } catch (error) {
                // Only actual errors reach here (process crash, connection failure, etc.)
                if (activeTurnInput && (activeTurnInput.started || turnOutcome)) {
                    activeTurnInput.outcome = 'failed';
                    rememberSettledInput(activeTurnInput);
                } else if (message.seq !== undefined || activeTurnInput) {
                    idleSleepInputUnconfirmed = true;
                }
                logger.warn('Error in codex session:', error);
                const errorMessage = error instanceof Error ? error.message : String(error);
                messageBuffer.addMessage(`Codex error: ${errorMessage}`, 'status');
                session.sendSessionEvent({ type: 'message', message: `Codex error: ${errorMessage}` });
                turnOutcome = { status: 'failed', errorCode: 'executionError' };
                if (currentTurnId) {
                    session.sendSessionProtocolMessage(createEnvelope('agent', { t: 'turn-end', ...turnOutcome }, { turn: currentTurnId }));
                    currentTurnId = null;
                    codexTextStream.clear();
                }
            } finally {
                activeTurnInput = undefined;
                // Reset permission handler, reasoning processor, and diff processor
                permissionHandler.reset();
                reasoningProcessor.abort();  // Use abort to properly finish any in-progress tool calls
                diffProcessor.reset();
                activeTurnPermissionMode = undefined;
                thinking = false;
                session.keepAlive(thinking, 'remote');
                // The push endpoint derives its sequence from persisted messages.
                // Persist the outcome before recording its attention event.
                if (turnOutcome && !shouldExit) await session.flush();
                const completed = (turnOutcome as CodexTurnOutcome | null)?.status === 'completed';
                if (completed) completedThreadId = client.threadId;
                emitReadyIfIdle({
                    pending,
                    queueSize: () => messageQueue.size(),
                    shouldExit,
                    hasPendingQuestions: communicationHandler?.hasPendingQuestions(),
                    sendReady,
                    notify: notifyTurnOutcome,
                });
                if (completed) {
                    armIdleSleep();
                    await confirmWakeCompletion();
                } else {
                    markAwaitingTurnIfIdle();
                }
                logActiveHandles('after-turn');
            }
        }

    } catch (error) {
        if (opts.resumeThreadId && !resumeReady) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            logger.debug('[codex]: Resume startup failed', { threadId: opts.resumeThreadId, errorMessage });
            session.sendSessionEvent({ type: 'message', message: errorMessage });
            if (opts.startedBy === 'daemon') {
                try {
                    const result = await notifyDaemonSessionStartupFailed(process.pid, errorMessage);
                    if (result?.error) logger.debug('[codex]: Failed to report resume startup error to daemon', result.error);
                } catch (reportError) {
                    logger.debug('[codex]: Failed to report resume startup error to daemon', reportError);
                }
            }
        }
        throw error;
    } finally {
        cancelIdleSleep();
        communicationHandler?.cancelAll();
        // Clean up resources when main loop exits
        logger.debug('[codex]: Final cleanup start');
        logActiveHandles('cleanup-start');

        // Cancel offline reconnection if still running
        if (reconnectionHandle) {
            logger.debug('[codex]: Cancelling offline reconnection');
            reconnectionHandle.cancel();
        }

        let sessionClosed = false;
        try {
            logger.debug('[codex]: sendSessionDeath');
            if (wakeReady) session.sendSessionDeath(sleepHandoff);
            logger.debug('[codex]: flush begin');
            await session.flush();
            logger.debug('[codex]: flush done');
            logger.debug('[codex]: session.close begin');
            await session.close();
            sessionClosed = true;
            logger.debug('[codex]: session.close done');
        } catch (e) {
            logger.debug('[codex]: Error while closing session', e);
        }
        logger.debug('[codex]: client.disconnect begin');
        await client.disconnect();
        if (idleClose && sessionClosed && receivedSequence===idleClose.close.request.sequence
            && inputHandlersPending===0 && messageQueue.size()===0) {
            try {
                if (await session.confirmNoLaterUserInput(idleClose.close.request.sequence))
                    acknowledgeWorkspaceIdleClose(idleClose.close,idleClose.threadID);
            }
            catch { /* Absence of the durable acknowledgment prevents automatic removal. */ }
        }
        logger.debug('[codex]: client.disconnect done');
        // Stop Happy MCP server
        logger.debug('[codex]: happyServer.stop');
        happyServer?.stop();

        // Clean up ink UI
        if (process.stdin.isTTY) {
            logger.debug('[codex]: setRawMode(false)');
            try { process.stdin.setRawMode(false); } catch { }
        }
        // Stop reading from stdin so the process can exit
        if (hasTTY) {
            logger.debug('[codex]: stdin.pause()');
            try { process.stdin.pause(); } catch { }
        }
        // Clear periodic keep-alive to avoid keeping event loop alive
        logger.debug('[codex]: clearInterval(keepAlive)');
        clearInterval(keepAliveInterval);
        if (inkInstance) {
            logger.debug('[codex]: inkInstance.unmount()');
            inkInstance.unmount();
        }
        messageBuffer.clear();

        logActiveHandles('cleanup-end');
        logger.debug('[codex]: Final cleanup completed');
    }
}
