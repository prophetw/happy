import { relayTransportUrl } from '@/relay/localTransport';
import { spawn } from 'node:child_process';
import { isRetiredAgySession } from '@/agyStream/engine';
import { unsupportedAgyPermission } from '@/agyStream/permissionModes';
import fs from 'fs/promises';
import { recoverTaskOwner, stopBinding } from './automationHandoff';
import { releaseUnusedFirstSession } from './unusedFirstSession';
import { cleanupAutomationDaemon } from './automationShutdown';
import { createAutomationControl, observeOwnedProcess, observePersistedProcess, observeSavedProcessExit } from './automationControl';
import { existingAutomationAuth, bundleReplacementAction, acquireAutomationDaemonLock, clearOwnedAutomationState, releaseOwnedAutomationLock, verifyManagedStartupMachine } from './automationBootstrap';
import { startDaemonAutomation, type DaemonAutomationOptions } from './automationWorker';
import {
  ApiError,
  Win32LaunchBindingsStore,
  formatWin32Cgroup,
  isWin32HostOrTest,
  isWin32ProcessTreeExitedSync,
  managedWorkspaceCacheEnvironment,
  queryWin32ProcessSnapshotSync,
  readHostProcess,
  sameHostPath,
  win32BindingsDirectory,
  withManagedWorkspaceLaunch,
  type TaskResumeContext,
} from 'happy-agent/automation';
import os from 'os';
import * as tmp from 'tmp';
import axios from 'axios';
import { isDeepStrictEqual } from 'node:util';
import { randomBytes } from 'node:crypto';

import { ApiClient } from '@/api/api';
import { requireAutomationRelayUrl, verifyAutomationWorkerOwner } from '@/api/automationIdentity';
import type { ApiMachineClient, ManualSleepSessionResult } from '@/api/apiMachine';
import { TrackedSession, SessionEncryptionData, type CodexSessionSleepRequest, type CodexSessionSleepDecision } from './types';
import { MachineMetadata, DaemonState, Metadata } from '@/api/types';
import { spawnAgents, type SpawnSessionOptions, type SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import { logger } from '@/ui/logger';
import { authAndSetupMachineIfNeeded } from '@/ui/auth';
import { configuration } from '@/configuration';
import { startCaffeinate, stopCaffeinate } from '@/utils/caffeinate';
import packageJson from '../../package.json';
import { getEnvironmentInfo } from '@/ui/doctor';
import { spawnHappyCLI } from '@/utils/spawnHappyCLI';
import { writeDaemonState, DaemonLocallyPersistedState, readDaemonState, acquireDaemonLock, releaseDaemonLock, readCreateRegistration, readPersistedSessions, readPersistedSession, readPersistedSessionProcess, archivePersistedSessionProcesses, readCredentialsWithRelay, readSettings, persistSession, markSessionStopped, persistCodexSleepSession } from '@/persistence';
import type { PersistedCodexSleep, PersistedSession } from '@/persistence';

import { cleanupDaemonState, isDaemonRunningCurrentlyInstalledHappyVersion, stopDaemon } from './controlClient';
import { startDaemonControlServer } from './controlServer';
import { constants, statSync } from 'fs';
import { join } from 'path';
import { projectPath } from '@/projectPath';
import { getTmuxUtilities, isTmuxAvailable, parseTmuxSessionIdentifier, formatTmuxSessionIdentifier } from '@/utils/tmux';
import { expandEnvironmentVariables } from '@/utils/expandEnvVars';
import { detectCLIAvailability } from '@/utils/detectCLI';
import { buildResumeLaunch } from '@/resume/handleResumeCommand';
import { detectResumeSupport } from '@/resume/localHappyAgentAuth';
import { encodeBase64, decodeBase64, decrypt, encrypt } from '@/api/encryption';
import type { ResumeSessionOptions } from '@/api/apiMachine';
import {
  buildSessionChildEnvironment,
  sanitizeSessionEnvironment,
  wrapTmuxCommandWithSessionEnvironmentSanitizer,
} from './sessionEnvironment';
import { startHappyTerminalDaemon } from './happyTerminalBoot';
import { appendDaemonSpawnModeArgs, resolveClaudeResumeEffort, shouldForwardDaemonPermissionMode, spawnWebhookTimeoutMs } from './spawnModeArgs';
import { automationDefaultAgent, buildAutomationCatalog } from './automationOptions';
import { createDotDispatchModelsReader } from './dotDispatchModels';
import { createModelProvidersRpcHandler } from './modelProvidersHandler';
import {
  applyDynamicProviderRuntimeEnv,
  readDynamicProviderCatalogOverrides,
  readProviderRuntimeEnvFile,
  resolveProviderRuntimeEnvPath,
  resolveProviderStateDir,
} from './providerRuntimeEnv';
import { hasPersistedProcessConflict, isPersistedSessionStopped, isPidAlive, machineBootTimeMs } from './sessionLiveness';
import { AUTOMATION_CREATE_ENV, AUTOMATION_CREATE_PROOF_FD, NO_SESSION_REQUEST, type AutomationCreateBinding, type AutomationCreateCode, type AutomationCreateLaunch } from './automationCreate';
import { taskBackendExited, taskRunnerStartTicks } from '@/codex/taskSleepProcesses';
import { defaultIdleSleepMinutes, readIdleSleepMinutesSync } from './sessionSleepPolicy';
import { matchesSleepOwner, sessionSleepOwner, nativeSleepSessionId, readCodexSleepPage, readOrdinarySleepProcess, readPreviousCodexTaskProcess, readyTaskSleep, sameSessionKey } from './codexSleep';

// Keep the on-disk codexSleep shape and the local hibernate endpoint from
// the original protocol. Scoped checkpoints derive their executor from metadata.
type SleepingSession = PersistedSession & { codexSleep: PersistedCodexSleep };
const CODEX_SLEEP_POLL_MS = 5_000;
const CODEX_SLEEP_POLL_BATCH = 5;

/** Shell-escape a string for safe interpolation into tmux commands. */
function shellescape(s: string): string {
    return "'" + s.replace(/'/g, "'\\''") + "'";
}

// Prepare initial metadata
// Suffix host with `-dev` for the HAPPY_VARIANT=dev variant so the dev daemon
// is visually distinct from the stable one in the machine list (they otherwise
// share the same hostname and look identical).
const hostSuffix = process.env.HAPPY_VARIANT === 'dev' ? '-dev' : '';
export const initialMachineMetadata: MachineMetadata = {
  host: os.hostname() + hostSuffix,
  platform: os.platform(),
  happyCliVersion: packageJson.version,
  homeDir: os.homedir(),
  happyHomeDir: configuration.happyHomeDir,
  happyLibDir: projectPath(),
  cliAvailability: detectCLIAvailability(),
  resumeSupport: { ...detectResumeSupport(), rpcAvailable: true },
};

export async function startDaemon(options: { automation?: DaemonAutomationOptions; existingOnly?: boolean; closeAutomationCredentials?: () => Promise<void> } = {}): Promise<void> {
  let managedReplacementExitCode = 0;

  // We don't have cleanup function at the time of server construction
  // Control flow is:
  // 1. Create promise that will resolve when shutdown is requested
  // 2. Setup signal handlers to resolve this promise with the source of the shutdown
  // 3. Once our setup is complete - if all goes well - we await this promise
  // 4. When it resolves we can cleanup and exit
  //
  // In case the setup malfunctions - our signal handlers will not properly
  // shut down. We will force exit the process with code 1.
  let shutdownRequested = false;
  const startupAbort = new AbortController();
  let requestShutdown: (source: 'happy-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string) => void;
  let resolvesWhenShutdownRequested = new Promise<({ source: 'happy-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string })>((resolve) => {
    requestShutdown = (source, errorMessage) => {
      if (shutdownRequested) return;
      shutdownRequested = true;
      startupAbort.abort();
      logger.debug(`[DAEMON RUN] Requesting shutdown (source: ${source}, errorMessage: ${errorMessage})`);

      // Fallback - in case startup malfunctions - we will force exit the process with code 1
      setTimeout(async () => {
        logger.debug('[DAEMON RUN] Startup malfunctioned, forcing exit with code 1');

        // Give time for logs to be flushed
        await new Promise(resolve => setTimeout(resolve, 100))

        process.exit(1);
      }, options.existingOnly ? 25_000 : 1_000);

      // Start graceful shutdown
      resolve({ source, errorMessage });
    };
  });

  // Setup signal handlers
  process.on('SIGINT', () => {
    logger.debug('[DAEMON RUN] Received SIGINT');
    requestShutdown('os-signal');
  });

  process.on('SIGTERM', () => {
    logger.debug('[DAEMON RUN] Received SIGTERM');
    requestShutdown('os-signal');
  });

  process.on('uncaughtException', (error) => {
    logger.debug('[DAEMON RUN] FATAL: Uncaught exception', error);
    logger.debug(`[DAEMON RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('unhandledRejection', (reason, promise) => {
    logger.debug('[DAEMON RUN] FATAL: Unhandled promise rejection', reason);
    logger.debug(`[DAEMON RUN] Rejected promise:`, promise);
    const error = reason instanceof Error ? reason : new Error(`Unhandled promise rejection: ${reason}`);
    logger.debug(`[DAEMON RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('exit', (code) => {
    logger.debug(`[DAEMON RUN] Process exiting with code: ${code}`);
  });

  process.on('beforeExit', (code) => {
    logger.debug(`[DAEMON RUN] Process about to exit with code: ${code}`);
  });

  logger.debug('[DAEMON RUN] Starting daemon process...');
  logger.debugLargeJson('[DAEMON RUN] Environment', getEnvironmentInfo());

  // Check if already running
  // Check if running daemon version matches current CLI version
  if (!options.existingOnly) {
    const runningDaemonVersionMatches = await isDaemonRunningCurrentlyInstalledHappyVersion();
    if (!runningDaemonVersionMatches) {
      // TODO: This hand-rolled self-restart path is awkward to reason about and awkward to test.
      // We should probably migrate this daemon to native system service management
      // (launchd/systemd, similar to OpenClaw's model), so startup/start-at-login and upgrades
      // are owned by the OS instead of by the daemon trying to replace itself in-process.
      logger.debug('[DAEMON RUN] Daemon version mismatch detected, restarting daemon with current CLI version');
      await stopDaemon();
    } else {
      logger.debug('[DAEMON RUN] Daemon version matches, keeping existing daemon');
      console.log('Daemon already running with matching version');
      process.exit(0);
    }
  }

  // Acquire exclusive lock (proves daemon is running)
  const daemonLockHandle = options.existingOnly ? await acquireAutomationDaemonLock(configuration.daemonLockFile, configuration.daemonStateFile) : await acquireDaemonLock(5, 200);
  if (!daemonLockHandle) {
    logger.warn('[DAEMON RUN] Failed to acquire daemon lock; daemon startup did not complete');
    process.exit(1);
  }

  // At this point we should be safe to startup the daemon:
  // 1. Not have a stale daemon state
  // 2. Should not have another daemon process running

  try {
    // Happy Agent is a machine-level service shared by the mobile app and
    // Happy Terminal. Start it concurrently and keep this daemon boot path
    // independent from its install/download/network state.
    if (!options.existingOnly) startHappyTerminalDaemon();

    // Start caffeinate
    const caffeinateStarted = startCaffeinate();
    if (caffeinateStarted) {
      logger.debug('[DAEMON RUN] Sleep prevention enabled');
    }

    // Ensure auth and machine registration BEFORE anything else
    const stored = options.existingOnly ? await readCredentialsWithRelay() : null;
    const { credentials, machineId } = options.existingOnly
      ? await existingAutomationAuth(options.automation?.registration.machineID, { credentials: async () => stored?.credentials ?? null, settings: readSettings })
      : await authAndSetupMachineIfNeeded();
    if (stored) {
      const bound = stored.serverUrl !== undefined;
      const relayUrl = requireAutomationRelayUrl(bound ? stored.serverUrl : process.env.HAPPY_SERVER_URL ?? configuration.serverUrl);
      configuration.setRelayServerUrl(relayUrl, bound);
    }
    logger.debug('[DAEMON RUN] Auth and machine setup complete');

    // Never pass session lineage or reconnect state from the daemon's parent to a new child.
    const ambientEnvironment = sanitizeSessionEnvironment(process.env);
    // Setup state - key by PID
    const pidToTrackedSession = new Map<number, TrackedSession>();
    const bootTimeMs = machineBootTimeMs(os.uptime(), Date.now());
    const stoppingPids = new Set<number>();
    const win32StoppedPids = new Set<number>();
    const win32StoppedSessionIds = new Set<string>();
    const registeringPids = new Set<number>();
    const sleepingSessions = new Map<string, SleepingSession>();
    const sleepPollIds = new Set<string>();
    const sleepHandoffsNeedingSync = new Set<string>();
    const sleepScanSeqs = new Map<string, number>();
    const sleepRelayUrl = configuration.serverUrl;
    const pollingSleep = new Set<string>();
    const automationUserID = options.automation?.registration.userID;
    const win32LaunchBindings = isWin32HostOrTest()
      ? new Win32LaunchBindingsStore(win32BindingsDirectory(configuration.happyHomeDir))
      : undefined;
    let manualSleepWorkspaceID: Awaited<ReturnType<typeof startDaemonAutomation>>['manualSleepWorkspaceID'] | undefined;
    let confirmTaskIdle: Awaited<ReturnType<typeof startDaemonAutomation>>['confirmTaskIdle'] | undefined;
    let authorizeTaskManualWake: Awaited<ReturnType<typeof startDaemonAutomation>>['authorizeTaskManualWake'] | undefined;
    let requestWakeCheck: (id: string) => void = () => {};
    let updateSleepMetadata: ApiMachineClient['updateSessionMetadata'] | undefined;

    const rememberSleepingSession = (id: string, session: PersistedSession) => {
      const sleep = session.codexSleep;
      if (sleep) {
        sleepingSessions.set(id, { ...session, codexSleep: sleep });
        if (sleep.phase === 'confirmed' || (sleep.task && !session.metadata.sleep && !options.automation)) {
          sleepPollIds.delete(id);
          sleepScanSeqs.delete(id);
        } else {
          sleepPollIds.add(id);
        }
      } else {
        sleepingSessions.delete(id);
        sleepPollIds.delete(id);
        sleepScanSeqs.delete(id);
      }
    };
    const saveSleepingSession = (id: string, session: PersistedSession) => {
      persistCodexSleepSession(id, session);
      rememberSleepingSession(id, session);
      sleepHandoffsNeedingSync.delete(id);
    };

    // Retain session data after process exits so resume can still find it.
    // Pre-populate from disk so sessions survive daemon restarts.
    const sessionIdToFinishedSession = new Map<string, TrackedSession>();
    archivePersistedSessionProcesses();
    const persisted = readPersistedSessions({ strict: true });
    for (const [id, s] of Object.entries(persisted)) {
      if (s.codexSleep) rememberSleepingSession(id, s);
      sessionIdToFinishedSession.set(id, {
        startedBy: 'persisted',
        happySessionId: id,
        happySessionMetadataFromLocalWebhook: s.metadata,
        encryption: {
          encryptionKey: decodeBase64(s.encryptionKey),
          encryptionVariant: s.encryptionVariant,
          seq: s.seq,
          metadataVersion: s.metadataVersion,
          agentStateVersion: s.agentStateVersion,
        },
        pid: 0,
      });
    }
    if (Object.keys(persisted).length > 0) {
      logger.debug(`[DAEMON RUN] Loaded ${Object.keys(persisted).length} persisted sessions from disk`);
    }

    const api = await ApiClient.create(credentials);
    // Reconcile before accepting local webhooks or remote resumes: a new owner
    // must not race an old owner's deactivation. Keep metadata and keys intact
    // so the inactive session can still be resumed.
    const reconcileStoppedSessions = async () => {
      const stoppedSessionIds = Object.entries(persisted)
        .filter(([, session]) => !session.codexSleep
          && session.metadata?.machineId === machineId
          && session.metadata?.lifecycleState !== 'archived'
          && session.metadata?.lifecycleState !== 'archiveRequested'
          && isPersistedSessionStopped(session, bootTimeMs))
        .map(([id]) => id);
      for (let offset = 0; offset < stoppedSessionIds.length; offset += 5) {
        const results = await Promise.all(stoppedSessionIds.slice(offset, offset + 5).map(async (id) => {
          const deactivated = await api.deactivateSession(id);
          if (!deactivated) {
            logger.warn(`[DAEMON RUN] Could not deactivate stopped session ${id}; falling back to server heartbeat timeout`);
          }
          return deactivated;
        }));
        // Bound offline startup to one batch of HTTP timeouts. Relay handles remaining sessions.
        if (results.some(result => !result)) break;
      }
    };
    await reconcileStoppedSessions();

    // Session spawning awaiter system
    const pidToAwaiter = new Map<number, (session: TrackedSession) => void>();
    const pidToSpawnFailure = new Map<number, (message: string) => void>();
    const automationCreateByPid = new Map<number, AutomationCreateBinding>();
    let automationControl: ReturnType<typeof createAutomationControl> | undefined;

    // Helper functions
    const getCurrentChildren = () => Array.from(pidToTrackedSession.values());

    // Handle webhook from happy session reporting itself
    const onHappySessionWebhook = (sessionId: string, sessionMetadata: Metadata, encryption?: SessionEncryptionData, automationCreate?: AutomationCreateBinding, wakeAfterSeq?: number): void | boolean | Promise<boolean> => {
      logger.debugLargeJson(`[DAEMON RUN] Session reported`, sessionMetadata);

      const pid = sessionMetadata.hostPid;
      if (!pid) {
        logger.debug(`[DAEMON RUN] Session webhook missing hostPid for sessionId: ${sessionId}`);
        return automationCreate ? false : undefined;
      }

      logger.debug(`[DAEMON RUN] Session webhook: ${sessionId}, PID: ${pid}, started by: ${sessionMetadata.startedBy || 'unknown'}, hasEncryption: ${!!encryption}`);
      logger.debug(`[DAEMON RUN] Current tracked sessions before webhook: ${Array.from(pidToTrackedSession.keys()).join(', ')}`);

      const existingSession = pidToTrackedSession.get(pid);
      const expectedCreate = automationCreateByPid.get(pid);
      const sleeping = sleepingSessions.get(sessionId);
      if (sleeping || wakeAfterSeq !== undefined) {
        const sleep = sleeping?.codexSleep;
        if (!sleeping || !sleep || !encryption || automationCreate || expectedCreate
          || (sleep.phase !== 'dispatching' && sleep.phase !== 'confirmed') || sleep.dispatchPid !== pid
          || !sleep.dispatchStartedAt || sleep.dispatchStartedAt < bootTimeMs
          || (wakeAfterSeq === undefined ? sleep.phase !== 'confirmed' : sleep.afterSeq !== wakeAfterSeq)
          || !matchesSleepOwner(sessionMetadata, sleeping.metadata, machineId, pid, sleep.threadId, sleep.task?.workspaceID)
          || encryption.encryptionVariant !== sleeping.encryptionVariant
          || !sameSessionKey(decodeBase64(sleeping.encryptionKey), encryption.encryptionKey)) return false;
      }
      if (expectedCreate && (!automationCreate || expectedCreate.requestID !== automationCreate.requestID
          || expectedCreate.launchID !== automationCreate.launchID)) return false;
      if (automationCreate && (!encryption || sessionMetadata.machineId !== machineId
          || !automationControl?.matchesCreate(automationCreate, pid, sessionId))) return false;
      // A reconnect child is reserved for one identity before it reports in.
      // Reject mismatches before persisting any metadata or key material.
      if (existingSession?.startedBy === 'daemon' && existingSession.happySessionId && existingSession.happySessionId !== sessionId) {
        logger.debug(`[DAEMON RUN] Ignoring webhook for unexpected session ${sessionId} from reconnect PID ${pid}`);
        return automationCreate ? false : undefined;
      }

      if (existingSession?.handoff) {
        // A duplicate webhook must not replace a handed-off launch timestamp or its authority.
        return existingSession.handoff.valid() && existingSession.happySessionId === sessionId
          && sessionMetadata.machineId === machineId && sameHostPath(sessionMetadata.path, existingSession.handoff.identity.cwd)
          && !!encryption && !!existingSession.encryption && sameSessionKey(encryption.encryptionKey, existingSession.encryption.encryptionKey);
      }

      const register = (): void | boolean => {
        // Persist encryption data to disk so it survives daemon restarts
        if (encryption) {
          const record: PersistedSession = {
            encryptionKey: encodeBase64(encryption.encryptionKey),
            encryptionVariant: encryption.encryptionVariant,
            seq: encryption.seq,
            metadataVersion: encryption.metadataVersion,
            agentStateVersion: encryption.agentStateVersion,
            metadata: sessionMetadata,
            savedAt: Date.now(),
            lastAliveAt: Date.now(),
            ...(existingSession?.sleepGeneration && { sleepGeneration: existingSession.sleepGeneration }),
            ...(sleeping?.codexSleep.dispatchGeneration && { sleepGeneration: sleeping.codexSleep.dispatchGeneration }),
          };
          if (options.automation && existingSession?.childProcess?.pid === pid && existingSession.taskWorkspaceID
              && existingSession.startedBy === 'daemon' && sessionMetadata.machineId === machineId) {
            const identity = readHostProcess(pid, sessionMetadata.path);
            if (identity?.processGroup === pid && sameHostPath(identity.cwd, sessionMetadata.path)) {
              record.taskOwner = { workerID: options.automation.registration.id, workspaceID: existingSession.taskWorkspaceID, identity };
            }
          }
          if (automationCreate && options.automation) {
            const receipt = automationControl?.registrationFor(automationCreate, pid, sessionId, sessionMetadata.path,
              existingSession?.taskWorkspaceID ?? sessionMetadata.happyTask?.taskId);
            if (!receipt) return false;
            record.automationRegistration = { workerID: options.automation.registration.id, receipt };
          }
          if (sleeping) {
            try {
              if (wakeAfterSeq === undefined) {
                saveSleepingSession(sessionId, record);
              } else if (sleeping.codexSleep.phase !== 'confirmed') {
                saveSleepingSession(sessionId, { ...record, codexSleep: { ...sleeping.codexSleep, phase: 'confirmed' } });
              }
            }
            catch {
              logger.warn(`[DAEMON RUN] Could not commit resumed Codex owner for session ${sessionId}`);
              return false;
            }
          } else {
            persistSession(sessionId, record);
          }
        }
        if (automationCreate && automationControl?.confirmCreate(automationCreate, sessionId)?.state !== 'confirmed') return false;

        // Check if we already have this PID (daemon-spawned)
        if (existingSession && existingSession.startedBy === 'daemon') {
          // Update daemon-spawned session with reported data
          existingSession.happySessionId = sessionId;
          existingSession.happySessionMetadataFromLocalWebhook = sessionMetadata;
          existingSession.encryption = encryption ?? existingSession.encryption;
          registeringPids.delete(pid);
          logger.debug(`[DAEMON RUN] Updated daemon-spawned session ${sessionId} with metadata`);

          // Resolve any awaiter for this PID
          const awaiter = pidToAwaiter.get(pid);
          if (awaiter) {
            pidToAwaiter.delete(pid);
            awaiter(existingSession);
            logger.debug(`[DAEMON RUN] Resolved session awaiter for PID ${pid}`);
          }
        } else if (!existingSession) {
          // New session started externally
          const trackedSession: TrackedSession = {
            startedBy: sleeping ? 'daemon' : 'happy directly - likely by user from terminal',
            happySessionId: sessionId,
            happySessionMetadataFromLocalWebhook: sessionMetadata,
            encryption,
            pid
          };
          pidToTrackedSession.set(pid, trackedSession);
          logger.debug(`[DAEMON RUN] Registered externally-started session ${sessionId}`);
        }
        return automationCreate || sleeping ? true : undefined;
      };

      if (!sleeping || !encryption) return register();
      return (async () => {
        try {
          const sleep = sleeping.codexSleep;
          const page = await readCodexSleepPage(sleep.relayUrl, credentials.token, sessionId, sleep.afterSeq, 1, encryption);
          if (shutdownRequested || configuration.serverUrl !== sleep.relayUrl || pidToTrackedSession.get(pid) !== existingSession
            || stoppingPids.has(pid) || !isPidAlive(pid)) return false;
          const latest = sleepingSessions.get(sessionId)?.codexSleep;
          if (!latest || latest.dispatchPid !== pid || latest.dispatchStartedAt !== sleep.dispatchStartedAt
            || (latest.phase !== 'dispatching' && latest.phase !== 'confirmed') || page.kind !== 'page' || page.blocked || page.sleepState.seq < sleep.afterSeq
            || page.sleepState.archiveVersion !== sleep.archiveVersion || page.sleepState.archiveVersion >= sleep.afterSeq
            || !matchesSleepOwner(page.metadata, sleeping.metadata, machineId, pid, sleep.threadId, sleep.task?.workspaceID)
            || page.metadata.lifecycleState !== 'running') return false;
          if (wakeAfterSeq !== undefined && latest.phase === 'confirmed' && existingSession && !registeringPids.has(pid)) return true;
          return register() === true;
        } catch {
          return false;
        }
      })();
    };

    // Spawn a new session (sessionId reserved for future --resume functionality)
    const spawnSession = async (options: SpawnSessionOptions, automationCreate?: AutomationCreateLaunch): Promise<SpawnSessionResult> => {
      let admitted = false;
      try {
        return await withManagedWorkspaceLaunch(options.directory, () => {
          if (shutdownRequested) throw Error('DAEMON_STOPPING');
          admitted = true;
          return spawnWorkspaceSession(options, automationCreate);
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!admitted) automationCreate?.report('SPAWN_NOT_STARTED', message);
        return { type: 'error', errorMessage: message };
      }
    };
    const spawnWorkspaceSession = async (options: SpawnSessionOptions, automationCreate?: AutomationCreateLaunch): Promise<SpawnSessionResult> => {
      logger.debugLargeJson('[DAEMON RUN] Spawning session', options);

      const { directory, sessionId, machineId, approvedNewDirectoryCreation = true } = options;
      const agent = options.agent ?? 'claude';
      if (!spawnAgents.includes(agent)) {
        return { type: 'error', errorMessage: `Unsupported agent type: '${agent}'. Please update your CLI to the latest version.` };
      }
      if (agent === 'codebuddy') {
        if (options.token) {
          return { type: 'error', errorMessage: 'CodeBuddy uses the CLI login on the selected machine. Run codebuddy and use /login there.' };
        }
      }
      let directoryCreated = false;

      try {
        await fs.access(directory);
        logger.debug(`[DAEMON RUN] Directory exists: ${directory}`);
      } catch (error) {
        logger.debug(`[DAEMON RUN] Directory doesn't exist, creating: ${directory}`);

        // Check if directory creation is approved
        if (!approvedNewDirectoryCreation) {
          logger.debug(`[DAEMON RUN] Directory creation not approved for: ${directory}`);
          return {
            type: 'requestToApproveDirectoryCreation',
            directory
          };
        }

        try {
          await fs.mkdir(directory, { recursive: true });
          logger.debug(`[DAEMON RUN] Successfully created directory: ${directory}`);
          directoryCreated = true;
        } catch (mkdirError: any) {
          let errorMessage = `Unable to create directory at '${directory}'. `;

          // Provide more helpful error messages based on the error code
          if (mkdirError.code === 'EACCES') {
            errorMessage += `Permission denied. You don't have write access to create a folder at this location. Try using a different path or check your permissions.`;
          } else if (mkdirError.code === 'ENOTDIR') {
            errorMessage += `A file already exists at this path or in the parent path. Cannot create a directory here. Please choose a different location.`;
          } else if (mkdirError.code === 'ENOSPC') {
            errorMessage += `No space left on device. Your disk is full. Please free up some space and try again.`;
          } else if (mkdirError.code === 'EROFS') {
            errorMessage += `The file system is read-only. Cannot create directories here. Please choose a writable location.`;
          } else {
            errorMessage += `System error: ${mkdirError.message || mkdirError}. Please verify the path is valid and you have the necessary permissions.`;
          }

          logger.debug(`[DAEMON RUN] Directory creation failed: ${errorMessage}`);
          return {
            type: 'error',
            errorMessage
          };
        }
      }

      try {

        // Build environment variables for session spawning
        // Authentication tokens are resolved here

        // Resolve authentication token if provided
        const authEnv: Record<string, string> = {};
        if (options.token) {
          if (options.agent === 'codex') {

            // Create a temporary directory for Codex
            const codexHomeDir = tmp.dirSync();

            // Write the token to the temporary directory
            await fs.writeFile(join(codexHomeDir.name, 'auth.json'), options.token);

            // Set the environment variable for Codex
            authEnv.CODEX_HOME = codexHomeDir.name;
          } else { // Assuming claude
            authEnv.CLAUDE_CODE_OAUTH_TOKEN = options.token;
          }
        }

        const taskEnvironment = options.environmentVariables ?? {};
        let extraEnv: Record<string, string> = {
          ...authEnv,
          ...sanitizeSessionEnvironment(taskEnvironment),
          ...managedWorkspaceCacheEnvironment(directory, taskEnvironment.HAPPY_TASK_ID, taskEnvironment.TMPDIR),
          ...(taskEnvironment.HAPPY_TASK_RESTRICTION ? { HAPPY_TASK_RESTRICTION: taskEnvironment.HAPPY_TASK_RESTRICTION } : {}),
          ...(automationCreate && !options.token && taskEnvironment.HAPPY_CODEX_TASK_SLEEP === '1'
            ? agent === 'codex' ? { HAPPY_CODEX_TASK_SLEEP: '1' } : { HAPPY_TASK_IDLE_SLEEP: '1' } : {}),
          ...(taskEnvironment.HAPPY_TASK_ID ? { HAPPY_TASK_ID: taskEnvironment.HAPPY_TASK_ID } : {}),
          ...(taskEnvironment.HAPPY_TASK_ROOT ? { HAPPY_TASK_ROOT: taskEnvironment.HAPPY_TASK_ROOT } : {}),
          ...(taskEnvironment.HAPPY_TASK_TITLE ? { HAPPY_TASK_TITLE: taskEnvironment.HAPPY_TASK_TITLE } : {}),
        };
        if (options.parentSessionId) {
          extraEnv.HAPPY_FORKED_FROM_SESSION_ID = options.parentSessionId;
        }
        if (options.forkedFromMessageId) {
          extraEnv.HAPPY_FORKED_FROM_MESSAGE_ID = options.forkedFromMessageId;
        }
        if (options.isSideChat) {
          extraEnv.HAPPY_SIDE_CHAT = '1';
        }
        // For fork: spawned Happy CLI needs to know which Claude JSONL to
        // backfill into the fresh Happy session row. Without this, the
        // SDK reads the JSONL silently as context but never re-emits the
        // historical messages, so the app shows an empty chat.
        if (options.resumeClaudeSessionId) {
          extraEnv.HAPPY_FORK_CLAUDE_SESSION_ID = options.resumeClaudeSessionId;
        }
        if (options.resumeCodexThreadId) {
          extraEnv.HAPPY_FORK_CODEX_THREAD_ID = options.resumeCodexThreadId;
        }
        logger.debug(`[DAEMON RUN] Environment variable keys (before expansion) (${Object.keys(extraEnv).length}): ${Object.keys(extraEnv).join(', ')}`);

        // Apply latest private provider runtime env per harness so newly saved
        // provider credentials take effect on new sessions without interrupting
        // already-running sessions.
        // A managed child must never load the personal provider profile, including during startup.
        const dynamicProviderEnv = taskEnvironment.HAPPY_TASK_RESTRICTION?.startsWith('enterprise:')
          ? { env: { PATH: ambientEnvironment.PATH, HOME: configuration.happyHomeDir, HAPPY_HOME_DIR: configuration.happyHomeDir,
              HAPPY_SERVER_URL: configuration.serverUrl, LANG: ambientEnvironment.LANG }, unsetKeys: [] }
          : applyDynamicProviderRuntimeEnv(agent, ambientEnvironment,
              readProviderRuntimeEnvFile(resolveProviderRuntimeEnvPath(configuration.happyHomeDir)));
        const sessionAmbientEnvironment = dynamicProviderEnv.env;

        // Expand ${VAR} references from the sanitized daemon environment.
        // This ensures variable substitution works in both tmux and non-tmux modes
        // Example: ANTHROPIC_AUTH_TOKEN="${Z_AI_AUTH_TOKEN}" → ANTHROPIC_AUTH_TOKEN="sk-real-key"
        extraEnv = expandEnvironmentVariables(extraEnv, sessionAmbientEnvironment);
        logger.debug(`[DAEMON RUN] After variable expansion: ${Object.keys(extraEnv).join(', ')}`);

        // Fail fast if any passed-through environment variable still contains an
        // unresolved ${VAR} reference after expansion.
        const unresolvedEnvEntries = Object.entries(extraEnv).flatMap(([key, value]) => {
          if (typeof value !== 'string' || !value.includes('${')) {
            return [];
          }

          const unresolvedMatch = value.match(/\$\{([^}]+)\}/);
          if (!unresolvedMatch) {
            return [];
          }

          const expression = unresolvedMatch[1];
          const defaultSeparatorIndex = expression.indexOf(':-');
          const missingVar = defaultSeparatorIndex === -1
            ? expression
            : expression.slice(0, defaultSeparatorIndex);

          return [`${key} references \${${missingVar}} which is not defined`];
        });

        if (unresolvedEnvEntries.length > 0) {
          const errorMessage = `Session environment is invalid - environment variables not found in daemon: ${unresolvedEnvEntries.join('; ')}. ` +
            `Ensure these variables are set in the daemon's environment before starting sessions.`;
          logger.warn(`[DAEMON RUN] ${errorMessage}`);
          return {
            type: 'error',
            errorMessage
          };
        }

        // Check if tmux is available and should be used
        const tmuxAvailable = await isTmuxAvailable();
        let useTmux = tmuxAvailable;

        // Get tmux session name from environment variables (now set by profile system)
        // Empty string means "use current/most recent session" (tmux default behavior)
        let tmuxSessionName: string | undefined = extraEnv.TMUX_SESSION_NAME;

        // If tmux is not available or session name is explicitly undefined, fall back to regular spawning
        // Note: Empty string is valid (means use current/most recent tmux session)
        if (!tmuxAvailable || tmuxSessionName === undefined) {
          useTmux = false;
          if (tmuxSessionName !== undefined) {
            logger.debug(`[DAEMON RUN] tmux session name specified but tmux not available, falling back to regular spawning`);
          }
        }

        if (useTmux && tmuxSessionName !== undefined) {
          // Try to spawn in tmux session
          const sessionDesc = tmuxSessionName || 'current/most recent session';
          logger.debug(`[DAEMON RUN] Attempting to spawn session in tmux: ${sessionDesc}`);

          const tmux = getTmuxUtilities(tmuxSessionName);

          // Construct command for the CLI
          const cliPath = join(projectPath(), 'dist', 'index.mjs');
          const resumeId = agent === 'claude'
            ? options.resumeClaudeSessionId
            : (agent === 'codex' ? options.resumeCodexThreadId : undefined);
          const resumeFragment = resumeId
            ? ` --resume ${shellescape(resumeId)}`
            : '';
          const launchArgs = [
            agent,
            '--happy-starting-mode', 'remote',
            '--started-by', 'daemon',
          ];
          appendDaemonSpawnModeArgs(launchArgs, options, agent);
          const modeFragment = launchArgs.map(shellescape).join(' ');
          const fullCommand = `node --no-warnings --no-deprecation ${shellescape(cliPath)} ${modeFragment}${resumeFragment}`;
          const baseTmuxCommand = wrapTmuxCommandWithSessionEnvironmentSanitizer(fullCommand, extraEnv);
          const providerUnsetKeys = dynamicProviderEnv.unsetKeys.filter((key) => extraEnv[key] === undefined);
          const sanitizedTmuxCommand = providerUnsetKeys.length > 0
            ? `unset ${providerUnsetKeys.join(' ')}; ${baseTmuxCommand}`
            : baseTmuxCommand;

          // Spawn in tmux with environment variables.
          // IMPORTANT: Pass the complete safe environment (ambient + extraEnv) because:
          // 1. tmux sessions need daemon's expanded auth variables (e.g., ANTHROPIC_AUTH_TOKEN)
          // 2. regular spawning uses the same clean environment
          // 3. tmux needs explicit -e values, and the command unsets omitted
          //    session variables that could otherwise survive in its server environment
          const windowName = `happy-${Date.now()}-${agent}`;
          const tmuxEnv: Record<string, string> = {};

          // Add all safe daemon environment variables (filtering out undefined)
          for (const [key, value] of Object.entries(buildSessionChildEnvironment(sessionAmbientEnvironment, extraEnv))) {
            if (value !== undefined) {
              tmuxEnv[key] = value;
            }
          }

          const tmuxResult = await tmux.spawnInTmux([sanitizedTmuxCommand], {
            sessionName: tmuxSessionName,
            windowName: windowName,
            cwd: directory
          }, tmuxEnv);  // Pass complete environment for tmux session

          if (tmuxResult.success) {
            logger.debug(`[DAEMON RUN] Successfully spawned in tmux session: ${tmuxResult.sessionId}, PID: ${tmuxResult.pid}`);

            // Validate we got a PID from tmux
            if (!tmuxResult.pid) {
              throw new Error('Tmux window created but no PID returned');
            }

            // Create a tracked session for tmux windows - now we have the real PID!
            const trackedSession: TrackedSession = {
              startedBy: 'daemon',
              pid: tmuxResult.pid, // Real PID from tmux -P flag
              tmuxSessionId: tmuxResult.sessionId,
              directoryCreated,
              message: directoryCreated
                ? `The path '${directory}' did not exist. We created a new folder and spawned a new session in tmux session '${tmuxSessionName}'. Use 'tmux attach -t ${tmuxSessionName}' to view the session.`
                : `Spawned new session in tmux session '${tmuxSessionName}'. Use 'tmux attach -t ${tmuxSessionName}' to view the session.`
            };

            // Add to tracking map so webhook can find it later
            pidToTrackedSession.set(tmuxResult.pid, trackedSession);

            // Wait for webhook to populate session with happySessionId (exact same as regular flow)
            logger.debug(`[DAEMON RUN] Waiting for session webhook for PID ${tmuxResult.pid} (tmux)`);

            return new Promise((resolve) => {
              const startupTimeoutMs = spawnWebhookTimeoutMs(agent, Boolean(options.resumeCodexThreadId));
              const timeout = setTimeout(() => {
                pidToAwaiter.delete(tmuxResult.pid!);
                pidToSpawnFailure.delete(tmuxResult.pid!);
                logger.debug(`[DAEMON RUN] Session webhook timeout for PID ${tmuxResult.pid} (tmux)`);
                resolve({
                  type: 'error',
                  errorMessage: `Session webhook timeout for PID ${tmuxResult.pid} (tmux)`
                });
              }, startupTimeoutMs);

              pidToSpawnFailure.set(tmuxResult.pid!, (errorMessage) => {
                clearTimeout(timeout);
                pidToAwaiter.delete(tmuxResult.pid!);
                pidToSpawnFailure.delete(tmuxResult.pid!);
                resolve({ type: 'error', errorMessage });
              });

              // Register awaiter for tmux session (exact same as regular flow)
              pidToAwaiter.set(tmuxResult.pid!, (completedSession) => {
                clearTimeout(timeout);
                pidToSpawnFailure.delete(tmuxResult.pid!);
                logger.debug(`[DAEMON RUN] Session ${completedSession.happySessionId} fully spawned with webhook (tmux)`);
                resolve({
                  type: 'success',
                  sessionId: completedSession.happySessionId!
                });
              });
            });
          } else {
            logger.debug(`[DAEMON RUN] Failed to spawn in tmux: ${tmuxResult.error}, falling back to regular spawning`);
            useTmux = false;
          }
        }

        // Regular process spawning (fallback or if tmux not available)
        if (!useTmux) {
          logger.debug(`[DAEMON RUN] Using regular process spawning`);

          const args = [
            agent,
            '--happy-starting-mode', 'remote',
            '--started-by', 'daemon'
          ];
          appendDaemonSpawnModeArgs(args, options, agent);

          // Resume ids attach the new Happy session to a pre-existing provider
          // conversation created by the fork / duplicate RPC.
          if (options.resumeClaudeSessionId && agent === 'claude') {
            args.push('--resume', options.resumeClaudeSessionId);
          }
          if (options.resumeCodexThreadId && agent === 'codex') {
            args.push('--resume', options.resumeCodexThreadId);
          }

          // TODO: In future, sessionId could be used with --resume to continue existing sessions
          // For now, we ignore it - each spawn creates a new session
          return spawnTrackedHappyProcess({
            args,
            cwd: directory,
            env: buildSessionChildEnvironment(sessionAmbientEnvironment, {
              ...extraEnv,
              ...(!automationCreate && (options.token || Object.keys(extraEnv).some(key => key !== 'TMUX_SESSION_NAME'))
                && { HAPPY_SESSION_SLEEP_CUSTOM_LAUNCH: '1' }),
            }),
            automationCreate,
            directoryCreated,
            message: directoryCreated ? `The path '${directory}' did not exist. We created a new folder and spawned a new session there.` : undefined,
          });
        }

        // This should never be reached, but TypeScript requires a return statement
        return {
          type: 'error',
          errorMessage: 'Unexpected error in session spawning'
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.debug('[DAEMON RUN] Failed to spawn session:', error);
        return {
          type: 'error',
          errorMessage: `Failed to spawn session: ${errorMessage}`
        };
      }
    };

    const spawnTrackedHappyProcess = ({
      args,
      cwd,
      env,
      directoryCreated = false,
      message,
      reconnect,
      automationCreate,
      codexWake,
    }: {
      args: string[];
      cwd: string;
      env: NodeJS.ProcessEnv;
      directoryCreated?: boolean;
      message?: string;
      reconnect?: Pick<TrackedSession, 'happySessionId' | 'happySessionMetadataFromLocalWebhook' | 'encryption'>;
      automationCreate?: AutomationCreateLaunch;
      codexWake?: { session: SleepingSession; previous: SleepingSession };
    }): Promise<SpawnSessionResult> => {
      const report = (code: AutomationCreateCode) => {
        try { automationCreate?.report(code); }
        catch { logger.warn(`[DAEMON RUN] Could not persist automation create evidence: ${code}`); }
      };
      const sleepGeneration = (process.platform === 'linux' || isWin32HostOrTest()) && !automationCreate && !env.HAPPY_TASK_ID
        && !env.HAPPY_SESSION_SLEEP_CUSTOM_LAUNCH && ['claude', 'codex', 'codebuddy', 'agy'].includes(args[0])
        ? codexWake?.session.codexSleep.dispatchGeneration ?? randomBytes(16).toString('hex') : undefined;
      if (shutdownRequested) {
        report('SPAWN_NOT_STARTED');
        return Promise.resolve({ type: 'error', errorMessage: 'DAEMON_STOPPING' });
      }
      const happyProcess = spawnHappyCLI(args, {
        cwd,
        detached: true,
        stdio: automationCreate ? ['ignore', 'ignore', 'ignore', 'pipe'] : 'ignore',
        env: {
          ...env,
          ...(automationCreate && { [AUTOMATION_CREATE_ENV]: `${automationCreate.binding.requestID}:${automationCreate.binding.launchID}` }),
          ...(sleepGeneration && { HAPPY_SESSION_SLEEP_GENERATION: sleepGeneration }),
        },
      });

      // A failed spawn can emit error even when no PID was assigned.
      happyProcess.on('error', (error) => {
        logger.debug('[DAEMON RUN] Child process error:', error);
        if (happyProcess.pid && !isPidAlive(happyProcess.pid)) onChildExited(happyProcess.pid);
      });

      if (!happyProcess.pid) {
        logger.debug('[DAEMON RUN] Failed to spawn process - no PID returned');
        report('SPAWN_NOT_STARTED');
        if (codexWake && reconnect?.happySessionId) saveSleepingSession(reconnect.happySessionId, codexWake.previous);
        return Promise.resolve({
          type: 'error',
          errorMessage: 'Failed to spawn Happy process - no PID returned'
        });
      }

      logger.debug(`[DAEMON RUN] Spawned process with PID ${happyProcess.pid}`);

      const trackedSession: TrackedSession = {
        startedBy: 'daemon',
        pid: happyProcess.pid,
        childProcess: happyProcess,
        directoryCreated,
        message,
        sleepGeneration,
        ...(env.HAPPY_TASK_ID ? { taskWorkspaceID: env.HAPPY_TASK_ID } : {}),
        ...reconnect,
      };

      pidToTrackedSession.set(happyProcess.pid, trackedSession);
      if (win32LaunchBindings) {
        try {
          const snap = queryWin32ProcessSnapshotSync({ targetPids: [happyProcess.pid], includeAllProcesses: false });
          const proc = snap?.processes.get(happyProcess.pid);
          if (snap && proc && proc.ownerSid === snap.currentOwnerSid && proc.executablePath) {
            const flavor = ['codex', 'claude', 'agy', 'codebuddy'].includes(args[0])
              ? (args[0] as 'codex' | 'claude' | 'agy' | 'codebuddy')
              : undefined;
            win32LaunchBindings.record({
              version: 1,
              pid: happyProcess.pid,
              startTicks: proc.creationTicks,
              bootID: snap.bootID,
              ownerSid: proc.ownerSid,
              executablePath: proc.executablePath,
              cgroup: formatWin32Cgroup(proc.ownerSid, proc.logonSessionId, proc.executablePath),
              cwd,
              machineId,
              ...(options.automation?.registration.id ? { workerID: options.automation.registration.id } : {}),
              ...(env.HAPPY_TASK_ID && /^[a-f0-9]{64}$/.test(env.HAPPY_TASK_ID) ? { workspaceID: env.HAPPY_TASK_ID } : {}),
              ...(sleepGeneration ? { sleepGeneration } : {}),
              ...(flavor ? { flavor } : {}),
              ...(env.HAPPY_CODEX_TASK_SLEEP === '1' || env.HAPPY_TASK_IDLE_SLEEP === '1' ? { taskSleep: true } : {}),
              ...(env.HAPPY_TASK_RESTRICTION ? { restricted: true } : {}),
              ...(automationCreate ? { automationCreate: automationCreate.binding } : {}),
              recordedAt: Date.now(),
            });
          }
        } catch {
          logger.warn(`[DAEMON RUN] Could not record Windows launch binding for PID ${happyProcess.pid}`);
        }
      }
      if (automationCreate) {
        automationCreateByPid.set(happyProcess.pid, automationCreate.binding);
        // Bind the callback to the actual OS spawn even if the daemon restarts.
        try { automationCreate.bindPid(happyProcess.pid); }
        catch { logger.warn('[DAEMON RUN] Could not persist automation create child PID'); }
      }
      if (reconnect) registeringPids.add(happyProcess.pid);
      if (reconnect?.happySessionId && reconnect.encryption && reconnect.happySessionMetadataFromLocalWebhook) {
        // A daemon restart before the webhook must still see this detached
        // child as a possible owner. Use the existing persisted record format.
        const record: PersistedSession = {
          ...reconnect.encryption,
          encryptionKey: encodeBase64(reconnect.encryption.encryptionKey),
          metadata: { ...reconnect.happySessionMetadataFromLocalWebhook, hostPid: happyProcess.pid },
          savedAt: Date.now(),
          lastAliveAt: Date.now(),
          ...(sleepGeneration && { sleepGeneration }),
        };
        if (codexWake) {
          const { happySessionId } = reconnect;
          try {
            saveSleepingSession(happySessionId, {
              ...record, codexSleep: { ...codexWake.session.codexSleep, dispatchPid: happyProcess.pid },
            });
          } catch {
            logger.warn(`[DAEMON RUN] Could not commit resumed Codex PID for session ${happySessionId}`);
          }
        } else {
          persistSession(reconnect.happySessionId, record);
        }
      }

      happyProcess.on('exit', (code, signal) => {
        logger.debug(`[DAEMON RUN] Child PID ${happyProcess.pid} exited with code ${code}, signal ${signal}`);
        if (happyProcess.pid && !automationCreate) {
          onChildExited(happyProcess.pid);
        }
      });
      if (automationCreate) {
        let proof = '';
        const proofStream = happyProcess.stdio?.[AUTOMATION_CREATE_PROOF_FD];
        proofStream?.on('data', (chunk: Buffer) => {
          proof = proof.length + chunk.length <= NO_SESSION_REQUEST.length ? proof + chunk.toString('utf8') : '\0';
        });
        proofStream?.on('error', () => { proof = '\0'; });
        // close follows exit and the proof pipe has drained. A missed webhook
        // alone cannot exclude a Relay session create, even after OS exit.
        happyProcess.on('close', (code, signal) => {
          const noRequest = typeof code === 'number' && signal === null && proof === NO_SESSION_REQUEST;
          report(noRequest ? 'SPAWN_EXITED_BEFORE_SESSION_REQUEST' : 'SPAWN_EXITED_UNVERIFIED');
          if (pidToTrackedSession.get(trackedSession.pid) === trackedSession) onChildExited(trackedSession.pid);
        });
      }

      logger.debug(`[DAEMON RUN] Waiting for session webhook for PID ${happyProcess.pid}`);

      return new Promise((resolve) => {
        const startupTimeoutMs = spawnWebhookTimeoutMs(args[0], args.includes('--resume'));
        const timeout = setTimeout(() => {
          pidToAwaiter.delete(happyProcess.pid!);
          pidToSpawnFailure.delete(happyProcess.pid!);
          logger.debug(`[DAEMON RUN] Session webhook timeout for PID ${happyProcess.pid}`);
          report('SPAWN_REGISTRATION_PENDING');
          resolve({
            type: 'error',
            errorMessage: `Session webhook timeout for PID ${happyProcess.pid}`
          });
        }, startupTimeoutMs);

        pidToSpawnFailure.set(happyProcess.pid!, (errorMessage) => {
          clearTimeout(timeout);
          pidToAwaiter.delete(happyProcess.pid!);
          pidToSpawnFailure.delete(happyProcess.pid!);
          resolve({ type: 'error', errorMessage });
        });

        pidToAwaiter.set(happyProcess.pid!, (completedSession) => {
          clearTimeout(timeout);
          pidToSpawnFailure.delete(happyProcess.pid!);
          logger.debug(`[DAEMON RUN] Session ${completedSession.happySessionId} fully spawned with webhook`);
          resolve({
            type: 'success',
            sessionId: completedSession.happySessionId!
          });
        });
      });
    };

    const findTrackedSessionById = (happySessionId: string): TrackedSession | undefined => {
      for (const session of pidToTrackedSession.values()) {
        if (session.happySessionId === happySessionId) return session;
      }
      return sessionIdToFinishedSession.get(happySessionId);
    };

    const fetchServerSessionMetadata = async (sessionId: string, encryptionKey: Uint8Array, encryptionVariant: 'legacy' | 'dataKey'): Promise<Metadata | null> => {
      try {
        const response = await axios.get(`${relayTransportUrl(configuration.serverUrl, credentials.token)}/v1/sessions`, {
          headers: { Authorization: `Bearer ${credentials.token}` },
          timeout: 10_000,
        });
        const sessions = (response.data as { sessions: { id: string; metadata: string }[] }).sessions;
        const matched = sessions.find(s => s.id === sessionId);
        if (!matched) return null;
        const decrypted = decrypt(encryptionKey, encryptionVariant, decodeBase64(matched.metadata));
        return decrypted as Metadata | null;
      } catch (error) {
        logger.debug(`[DAEMON RUN] Failed to fetch session metadata from server: ${error instanceof Error ? error.message : error}`);
        return null;
      }
    };

    // PR #1715's single-flight guard: independent sessions still start in parallel.
    const resumesInFlight = new Map<string, Promise<SpawnSessionResult>>();
    const cancelledResumes = new Set<string>();
    type AutomationResume = TaskResumeContext & { metadata: Metadata };
    type SleepPage = Extract<Awaited<ReturnType<typeof readCodexSleepPage>>, { kind: 'page' }>;
    type ResumeContext = { task?: AutomationResume; wakeup?: { session: SleepingSession; page: SleepPage } };
    const resumeSession = (happySessionId: string, options?: ResumeSessionOptions, context?: ResumeContext): Promise<SpawnSessionResult> => {
      const inFlight = resumesInFlight.get(happySessionId);
      if (inFlight) return inFlight;
      const attempt = resumeSessionAttempt(happySessionId, options, context).finally(() => {
        resumesInFlight.delete(happySessionId);
        cancelledResumes.delete(happySessionId);
      });
      resumesInFlight.set(happySessionId, attempt);
      return attempt;
    };

    const resumeConflict = (happySessionId: string): SpawnSessionResult | undefined => {
      for (const [pid, session] of pidToTrackedSession) {
        if (session.happySessionId !== happySessionId) continue;
        if (!isPidAlive(pid)) {
          onChildExited(pid);
          continue;
        }
        if (session.handoff && !session.handoff.valid()) {
          return { type: 'error', errorMessage: 'The original task runner can no longer be verified.' };
        }
        if (stoppingPids.has(pid)) {
          return { type: 'error', errorMessage: `Session ${happySessionId} is still stopping. Try again after its process exits.` };
        }
        if (registeringPids.has(pid)) {
          return { type: 'error', errorMessage: `Session ${happySessionId} is still starting. Wait for it to connect before trying again.` };
        }
        return { type: 'success', sessionId: happySessionId };
      }
      // Detached owners can outlive a daemon restart. A saved PID may have been
      // reused, so neither adopt nor signal it. Refuse a duplicate until exit or
      // a local registration establishes ownership in this daemon.
      if (!sleepingSessions.has(happySessionId) && hasPersistedProcessConflict(readPersistedSession(happySessionId, { strict: true }), bootTimeMs)) {
        return { type: 'error', errorMessage: `Session ${happySessionId} may still have a running process from a previous daemon. Its ownership cannot be verified. Wait for that process to exit before retrying. If the session is still active, archive it from the session view.` };
      }
      return undefined;
    };

    const recordedOwnerStopped = (session: SleepingSession, dispatch = false): boolean => {
      const sleep = session.codexSleep;
      const pid = dispatch ? sleep.dispatchPid : sleep.ownerPid;
      const savedAt = dispatch ? sleep.dispatchStartedAt : sleep.ownerSavedAt;
      if (typeof savedAt !== 'number' || !Number.isFinite(savedAt) || savedAt <= 0) return false;
      if (savedAt < bootTimeMs) return true;
      if (!Number.isSafeInteger(pid) || !pid || pid <= 0) return false;
      if (process.platform === 'win32' || isWin32HostOrTest()) {
        return isWin32ProcessTreeExitedSync([pid], {
          ownerPid: dispatch ? undefined : pid,
          ownerStartTicks: dispatch ? undefined : sleep.ownerStartTicks,
        });
      }
      return observePersistedProcess({
        savedAt, metadata: { ...session.metadata, hostPid: pid },
      }, machineId, bootTimeMs) === 'stopped';
    };

    const confirmSleepingOwnerExit = async (id: string, session: SleepingSession): Promise<SleepingSession | undefined> => {
      if (session.codexSleep.phase === 'ready' || session.codexSleep.phase === 'confirmed') return session;
      const sleep = session.codexSleep;
      const dispatching = sleep.phase === 'dispatching';
      const generation = dispatching ? sleep.dispatchGeneration : sleep.ownerGeneration;
      const pid = dispatching ? sleep.dispatchPid : sleep.ownerPid;
      const since = dispatching ? sleep.dispatchStartedAt : sleep.ownerSavedAt;
      if (generation && since && since >= bootTimeMs) {
        if (!await taskBackendExited(pid ? [pid] : [], { generation, ownerStartTicks: sleep.ownerStartTicks })) return;
      } else if (!recordedOwnerStopped(session, dispatching)) return;
      if (sleep.task && sleep.ownerStartTicks !== undefined && sleep.ownerSavedAt >= bootTimeMs
          && !await taskBackendExited(pid ? [sleep.ownerPid, pid] : sleep.ownerPid, {
            workspaceID: sleep.task.workspaceID, ownerStartTicks: sleep.ownerStartTicks,
          })) return;
      if (sleepingSessions.get(id) !== session || shutdownRequested) return;
      const metadata = session.metadata.sleep && !session.metadata.sleep.sleepingAt
        ? { ...session.metadata, sleep: { ...session.metadata.sleep, sleepingAt: Date.now() } } : session.metadata;
      saveSleepingSession(id, { ...session, metadata, codexSleep: { ...sleep, phase: 'ready' } });
      return sleepingSessions.get(id);
    };

    const sleepEncryption = (session: PersistedSession): SessionEncryptionData => ({
      encryptionKey: decodeBase64(session.encryptionKey),
      encryptionVariant: session.encryptionVariant,
      seq: session.seq,
      metadataVersion: session.metadataVersion,
      agentStateVersion: session.agentStateVersion,
    });

    const onCodexSessionSleep = async ({ sessionId, pid, threadId, afterSeq, proof, trigger, resume }: CodexSessionSleepRequest): Promise<CodexSessionSleepDecision> => {
      const rejected = { status: 'rejected', reason: 'Session could not be handed off to this daemon.' } as const;
      const tracked = pidToTrackedSession.get(pid);
      const userID = automationUserID;
      const declinePrevious = (reason: string) => {
        logger.debug('[DAEMON RUN] Previous Codex task sleep handoff declined', { sessionId, pid, reason });
        return { ...rejected, reason };
      };
      if (shutdownRequested || configuration.serverUrl !== sleepRelayUrl
        || registeringPids.has(pid) || stoppingPids.has(pid)
        || !Number.isSafeInteger(afterSeq) || afterSeq <= 0 || !threadId || !isPidAlive(pid)) return rejected;

      // A previous daemon's task runner may still be consuming this session.
      // Resolve it only for this checkpoint, without registering or signalling it.
      let previous: PersistedSession | undefined;
      let previousProcess: ReturnType<typeof readPreviousCodexTaskProcess>;
      const currentRegistration = readPersistedSession(sessionId);
      const generation = tracked?.sleepGeneration ?? currentRegistration?.sleepGeneration;
      let ordinaryProcess: ReturnType<typeof readOrdinarySleepProcess>;
      const requestKey = decodeBase64(proof);
      const previousLaunchMatches = (saved: PersistedSession) => {
        const launch = readPersistedSessionProcess(sessionId);
        return !findTrackedSessionById(sessionId)?.pid && launch?.metadata.machineId === machineId
          && launch.metadata.hostPid === pid && launch.savedAt === saved.savedAt && launch.savedAt >= bootTimeMs;
      };
      if (!tracked) {
        if (trigger !== 'idle' || (process.platform !== 'linux' && !isWin32HostOrTest())) return rejected;
        try {
          previous = readPersistedSession(sessionId, { strict: true });
          if (!previous || !sameSessionKey(decodeBase64(previous.encryptionKey), requestKey)) return rejected;
          if (!['codex', 'claude', 'agy', 'codebuddy'].includes(previous.metadata.flavor ?? '') || !previousLaunchMatches(previous)) {
            return declinePrevious('previous-runner-registration');
          }
          if (!generation) {
            if (!confirmTaskIdle || !userID) return rejected;
            previousProcess = readPreviousCodexTaskProcess(pid, previous.metadata.path, previous.metadata.flavor, win32LaunchBindings);
            if (!previousProcess) return declinePrevious('previous-runner-identity');
          }
        } catch {
          return declinePrevious('previous-runner-registration-read');
        }
      }

      const local = tracked?.happySessionMetadataFromLocalWebhook ?? previous?.metadata;
      const encryption = tracked?.encryption ?? (previous && sleepEncryption(previous));
      const workspaceID = tracked?.taskWorkspaceID ?? previousProcess?.workspaceID;
      if ((tracked && (tracked.startedBy !== 'daemon' || tracked.tmuxSessionId || tracked.happySessionId !== sessionId))
        || (!workspaceID && automationCreateByPid.has(pid))
        || (workspaceID && (trigger !== 'idle' || !confirmTaskIdle || !userID || (process.platform !== 'linux' && !isWin32HostOrTest())))
        || !encryption || !sessionSleepOwner(local, machineId, pid, workspaceID)
        || (!workspaceID && local.flavor !== 'codex' && (!generation || trigger !== 'idle'))
        || (resume && (!generation || workspaceID))
        || (nativeSleepSessionId(local) && nativeSleepSessionId(local) !== threadId)
        || !sameSessionKey(encryption.encryptionKey, requestKey)) {
        return previous ? declinePrevious('previous-runner-session-binding') : rejected;
      }
      if (generation && !workspaceID) {
        ordinaryProcess = readOrdinarySleepProcess(pid, local.path, generation, win32LaunchBindings);
        if (!ordinaryProcess) return rejected;
      }
      let ownerStartTicks = ordinaryProcess ? Number(ordinaryProcess.startTicks)
        : previousProcess ? Number(previousProcess.identity.startTicks) : undefined;
      if (ownerStartTicks !== undefined && (!Number.isSafeInteger(ownerStartTicks) || ownerStartTicks <= 0)) {
        return declinePrevious('previous-runner-identity');
      }
      const sameHandoff = (sleep: PersistedCodexSleep | undefined) =>
        sleep?.phase === 'sleeping' && sleep.threadId === threadId && sleep.ownerPid === pid
        && sleep.afterSeq === afterSeq && sleep.trigger === trigger && sleep.task?.workspaceID === workspaceID
        && (!workspaceID || sleep.task?.userID === userID)
        && sleep.ownerGeneration === generation && (!previous || sleep.ownerStartTicks === ownerStartTicks);
      const existingSession = sleepingSessions.get(sessionId);
      const existing = existingSession?.codexSleep;
      if (sameHandoff(existing)) {
        if (sleepHandoffsNeedingSync.has(sessionId)) saveSleepingSession(sessionId, existingSession!);
        return { status: 'accepted' };
      }
      if ((existing && (existing.phase !== 'confirmed' || existing.dispatchPid !== pid || afterSeq <= existing.afterSeq))
        || resumesInFlight.has(sessionId)) return rejected;
      let page: Awaited<ReturnType<typeof readCodexSleepPage>>;
      let idleTask;
      let directoryIdentity: string | undefined;
      try {
        if (ordinaryProcess) {
          const directory = await fs.stat(local.path, { bigint: true });
          directoryIdentity = `${directory.dev}:${directory.ino}`;
        }
        if (workspaceID) {
          if (tracked?.handoff) {
            if (!tracked.handoff.valid()) return rejected;
            ownerStartTicks = Number(tracked.handoff.identity.startTicks);
          } else if (tracked && (local.flavor === 'codex' || local.flavor === 'agy' || isWin32HostOrTest())) {
            if (tracked.childProcess?.exitCode !== null || tracked.childProcess.signalCode !== null) return rejected;
            ownerStartTicks = await taskRunnerStartTicks(pid);
            if (ownerStartTicks === undefined) return rejected;
          }
          idleTask = await confirmTaskIdle!(sessionId, workspaceID, pid, afterSeq, previousProcess?.identity ?? tracked?.handoff?.identity);
          if (!idleTask) return previous ? declinePrevious('previous-runner-task-not-idle-or-authorized') : rejected;
        }
        page = await readCodexSleepPage(sleepRelayUrl, credentials.token, sessionId, afterSeq - 1, 1, encryption);
        if (tracked?.handoff && !tracked.handoff.valid()) return rejected;
        if (tracked && !tracked.handoff && !ordinaryProcess && ownerStartTicks !== undefined && await taskRunnerStartTicks(pid) !== ownerStartTicks) return rejected;
        if (ordinaryProcess && !isDeepStrictEqual(readOrdinarySleepProcess(pid, local.path, generation, win32LaunchBindings), ordinaryProcess)) return rejected;
        if (previous && (!previousLaunchMatches(previous)
          || (previousProcess && !isDeepStrictEqual(readPreviousCodexTaskProcess(pid, local.path, local.flavor, win32LaunchBindings), previousProcess)))) {
          return declinePrevious('previous-runner-identity-changed');
        }
        if (idleTask && !idleTask.stillIdle()) return previous ? declinePrevious('previous-runner-task-changed') : rejected;
      } catch (error) {
        if (!previous) return rejected;
        return declinePrevious(error instanceof ApiError && error.code === 'TASK_SLEEP_PREVIOUS_RUNNER_PROOF'
          ? 'previous-runner-proof' : 'previous-runner-verification');
      }
      if (shutdownRequested || configuration.serverUrl !== sleepRelayUrl || pidToTrackedSession.get(pid) !== tracked
        || (tracked?.childProcess && ownerStartTicks !== undefined && (tracked.childProcess.exitCode !== null || tracked.childProcess.signalCode !== null))
        || stoppingPids.has(pid) || registeringPids.has(pid) || !isPidAlive(pid) || resumesInFlight.has(sessionId)) return rejected;
      const concurrent = sleepingSessions.get(sessionId)?.codexSleep;
      if (concurrent !== existing) {
        if (sleepHandoffsNeedingSync.has(sessionId)) throw new Error('Codex sleep handoff publication is unconfirmed.');
        return sameHandoff(concurrent) ? { status: 'accepted' } : rejected;
      }
      if (page.kind !== 'page' || page.blocked || page.scanSeq !== afterSeq
        // A manual handoff names the /sleep row itself. The trusted idle owner
        // instead names the ordinary input whose native turn it finished.
        || !(trigger === 'idle' ? page.hasUserInput : trigger === undefined && page.sleepCommand)
        || page.sleepState.seq < afterSeq || page.sleepState.archiveVersion >= afterSeq
        || (idleTask?.manualThrough !== undefined && page.sleepState.seq !== idleTask.manualThrough)
        || !matchesSleepOwner(page.metadata, local, machineId, pid, threadId, workspaceID)
        || page.metadata.lifecycleState !== 'sleeping') return previous ? declinePrevious('previous-runner-relay-checkpoint') : rejected;
      const current = readPersistedSession(sessionId);
      if (previous && !isDeepStrictEqual(previous, current)) return declinePrevious('previous-runner-registration-changed');
      const ownerSavedAt = current?.metadata?.hostPid === pid ? current.savedAt : Date.now();
      const record: SleepingSession = {
        encryptionKey: encodeBase64(encryption.encryptionKey), encryptionVariant: encryption.encryptionVariant,
        seq: page.sleepState.seq, metadataVersion: page.sleepState.metadataVersion, agentStateVersion: page.sleepState.agentStateVersion,
        metadata: page.metadata, savedAt: ownerSavedAt, lastAliveAt: Date.now(),
        ...(generation && { sleepGeneration: generation }),
        codexSleep: {
          threadId, afterSeq, relayUrl: sleepRelayUrl, archiveVersion: page.sleepState.archiveVersion,
          ownerPid: pid, ownerSavedAt, trigger, phase: 'sleeping',
          ...(ownerStartTicks !== undefined ? { ownerStartTicks } : {}),
          ...(ordinaryProcess && { ownerGeneration: generation, directoryIdentity, ...(resume && { resume }) }),
          ...(workspaceID && idleTask && userID ? { task: { workspaceID, grantID: idleTask.grantID, userID } } : {}),
        },
      };
      try {
        saveSleepingSession(sessionId, record);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'CODEX_SLEEP_NOT_PUBLISHED') return rejected;
        if (code === 'CODEX_SLEEP_PUBLISHED_UNCONFIRMED') {
          // The renamed file is visible. Keep the handoff in memory too, while
          // requiring a successful durable write before ACK or wake.
          rememberSleepingSession(sessionId, record);
          sleepHandoffsNeedingSync.add(sessionId);
        }
        throw error;
      }
      return { status: 'accepted' };
    };

    const usableSleepPage = (id: string, session: SleepingSession, page: Awaited<ReturnType<typeof readCodexSleepPage>>): page is SleepPage => {
      if (sleepingSessions.get(id) !== session || shutdownRequested || configuration.serverUrl !== session.codexSleep.relayUrl) return false;
      if (page.kind === 'deleted' || (page.kind === 'page' && (page.sleepState.archiveVersion !== session.codexSleep.archiveVersion
        || page.metadata.lifecycleState === 'archived' || page.metadata.lifecycleState === 'archiveRequested'))) {
        if (!session.codexSleep.task) saveSleepingSession(id, { ...session, codexSleep: undefined });
        return false;
      }
      if (page.kind !== 'page') return false;
      const sleep = session.codexSleep;
      return !page.blocked && page.sleepState.seq >= sleep.afterSeq && page.sleepState.archiveVersion < sleep.afterSeq
        && (matchesSleepOwner(page.metadata, session.metadata, machineId, sleep.ownerPid, sleep.threadId, sleep.task?.workspaceID)
          || (sleep.dispatchPid !== undefined
            && matchesSleepOwner(page.metadata, session.metadata, machineId, sleep.dispatchPid, sleep.threadId, sleep.task?.workspaceID)))
        && (page.metadata.lifecycleState === 'sleeping'
          || ((sleep.dispatchPid !== undefined || sleep.task !== undefined) && page.metadata.lifecycleState === 'running'));
    };

    const resumeSessionAttempt = async (happySessionId: string, options?: ResumeSessionOptions, { task, wakeup }: ResumeContext = {}): Promise<SpawnSessionResult> => {
      try {
        const pendingSleep = sleepingSessions.get(happySessionId);
        if (wakeup && pendingSleep !== wakeup.session) return { type: 'error', errorMessage: 'The sleep handoff changed.' };
        const parkedTask = pendingSleep?.codexSleep.task;
        if (parkedTask && !task && !wakeup && authorizeTaskManualWake) {
          const authorized = await authorizeTaskManualWake(happySessionId, parkedTask, pendingSleep.codexSleep.afterSeq, { allowExplicitWake: true });
          if (!authorized) {
            return { type: 'error', errorMessage: 'The parked task could not be authorized to wake.' };
          }
          return await authorized.run(() => resumeSessionAttempt(happySessionId, options, {
            task: { ...authorized.task, metadata: authorized.task.metadata as Metadata },
          }));
        }
        if (parkedTask && (!task || task.workspace?.id !== parkedTask.workspaceID || task.grantID !== parkedTask.grantID
          || automationUserID !== parkedTask.userID || task.options?.agent !== pendingSleep.metadata.flavor)) {
          return { type: 'error', errorMessage: 'The parked task requires its original automation grant and executor.' };
        }
        let sleeping = pendingSleep && await confirmSleepingOwnerExit(happySessionId, pendingSleep);
        if (pendingSleep && !sleeping) {
          return { type: 'error', errorMessage: 'This session may still have a running owner.' };
        }
        const conflict = resumeConflict(happySessionId);
        if (conflict) return conflict;
        if (sleeping?.codexSleep.phase === 'confirmed' && parkedTask && recordedOwnerStopped(sleeping, true)) {
          const { codexSleep: sleep } = sleeping;
          // A wake may have been acknowledged immediately before the dispatcher
          // died. Retry only when Relay proves no input reached that owner.
          let cursor = sleep.afterSeq;
          const deadline = AbortSignal.timeout(8000);
          while (!deadline.aborted) {
            const page = await readCodexSleepPage(sleep.relayUrl, credentials.token, happySessionId, cursor, 500, sleepEncryption(sleeping));
            if (!usableSleepPage(happySessionId, sleeping, page) || !page.onlyOutputs) break;
            if (!page.hasMore) {
              const ready: SleepingSession = { ...sleeping, codexSleep: { ...sleep, phase: 'ready',
                ownerPid: page.metadata.hostPid!, ownerSavedAt: sleep.dispatchStartedAt!,
              } };
              saveSleepingSession(happySessionId, ready);
              sleeping = ready;
              break;
            }
            if (page.scanSeq <= cursor) break;
            cursor = page.scanSeq;
          }
        }
        if (sleeping?.codexSleep.phase === 'confirmed') {
          return { type: 'error', errorMessage: 'The previous wake may have processed your queued message. Check the conversation and stop the session to clear the pending handoff before resuming.' };
        }
        const tracked = findTrackedSessionById(happySessionId);
        // The daemon only remembers sessions it saw during this lifetime, so a
        // session started before it (or before its last restart) is unknown
        // here. That is not a reason to refuse: the client can supply the
        // session's own key and metadata, which is everything the child needs
        // to reattach. Tracked state wins when present because it is live.
        const fallback = options?.fallback;
        let encryption = (sleeping && sleepEncryption(sleeping)) ?? tracked?.encryption ?? (fallback
          ? {
            encryptionKey: decodeBase64(fallback.encryptionKey),
            encryptionVariant: fallback.encryptionVariant,
            seq: fallback.seq,
            metadataVersion: fallback.metadataVersion,
            agentStateVersion: fallback.agentStateVersion,
          }
          : undefined);
        if (!encryption) {
          const why = options?.fallbackReason
            ? `client reason: ${options.fallbackReason}`
            : 'the client did not report why (a client too old to send one)';
          return { type: 'error', errorMessage: `Session ${happySessionId} is not tracked by this daemon and no session key came with the request (${why}). Legacy sessions (no per-session data key) can only be resumed while tracked.` };
        }

        let metadata = sleeping?.metadata ?? tracked?.happySessionMetadataFromLocalWebhook ?? (fallback?.metadata as Metadata | undefined);
        if (!metadata) {
          return { type: 'error', errorMessage: `Session ${happySessionId} has no metadata. Cannot resume.` };
        }
        const isTaskExecution = (meta?: Metadata) => !!(meta?.automationTask || meta?.happyTask || meta?.happyTaskRestriction);
        if (!task && !sleeping && fallback && isTaskExecution(fallback.metadata as Metadata)
          && fallback.metadataVersion > encryption.metadataVersion
          && fallback.metadata.machineId === metadata.machineId && fallback.metadata.path === metadata.path
          && fallback.metadata.flavor === metadata.flavor) {
          const latest = await fetchServerSessionMetadata(happySessionId, encryption.encryptionKey, encryption.encryptionVariant);
          if (latest?.machineId === metadata.machineId && latest?.path === metadata.path && latest?.flavor === metadata.flavor) {
            metadata = latest;
          }
        }
        const fallbackSleep = (fallback?.metadata as Metadata | undefined)?.sleep;
        const manualSleepWake = !sleeping && !task && Boolean(
          metadata.sleep?.manual
          || fallbackSleep?.manual
          || options?.manualSleep
          || manuallySleptSessions.has(happySessionId),
        );
        if (!sleeping && !manualSleepWake && (metadata.lifecycleState === 'sleeping' || fallback?.metadata.lifecycleState === 'sleeping')) {
          return { type: 'error', errorMessage: 'The sleep checkpoint is unavailable on this daemon. New messages are still saved on Relay.' };
        }
        let manualWakeAfterSeq: number | undefined;
        if (manualSleepWake) {
          const latestPage = await readCodexSleepPage(configuration.serverUrl, credentials.token, happySessionId, 0, 1, encryption).catch(() => undefined);
          if (latestPage?.kind === 'page') {
            manualWakeAfterSeq = Math.max(encryption.seq, latestPage.sleepState.seq);
            encryption = {
              ...encryption,
              seq: latestPage.sleepState.seq,
              metadataVersion: latestPage.sleepState.metadataVersion,
              agentStateVersion: latestPage.sleepState.agentStateVersion,
            };
            if (latestPage.metadata.machineId === metadata.machineId
              && sameHostPath(latestPage.metadata.path, metadata.path)
              && latestPage.metadata.flavor === metadata.flavor) {
              metadata = { ...metadata, ...latestPage.metadata };
              if (tracked) {
                tracked.happySessionMetadataFromLocalWebhook = metadata;
              }
            }
          } else {
            manualWakeAfterSeq = encryption.seq;
          }
          if (!metadata.sleep?.manual && fallbackSleep?.manual) {
            metadata = { ...metadata, sleep: fallbackSleep };
          }
          if (options?.nativeContinuity === 'fresh-context' && metadata.sleep?.nativeContinuity !== 'fresh-context') {
            metadata = {
              ...metadata,
              sleep: metadata.sleep
                ? { ...metadata.sleep, manual: true, nativeContinuity: 'fresh-context' }
                : { applicable: false, reason: 'disabled', manual: true, nativeContinuity: 'fresh-context' },
            };
          }
        }

        let explicitWake = false;
        if (sleeping) {
          if (configuration.serverUrl !== sleepRelayUrl || sleeping.codexSleep.relayUrl !== sleepRelayUrl) {
            return { type: 'error', errorMessage: 'The sleep handoff belongs to another Relay.' };
          }
          const page = wakeup?.page ?? await readCodexSleepPage(sleepRelayUrl, credentials.token, happySessionId, sleeping.codexSleep.afterSeq, 1, encryption);
          if (!usableSleepPage(happySessionId, sleeping, page)) {
            return { type: 'error', errorMessage: 'The sleep handoff could not be verified on Relay.' };
          }
          explicitWake = !wakeup && !page.hasUserInput;
          metadata = page.metadata;
          encryption = { ...encryption, seq: page.sleepState.seq, metadataVersion: page.sleepState.metadataVersion, agentStateVersion: page.sleepState.agentStateVersion };
        }

        if (task) {
          // The worker scopes the current decrypted Relay row. The persisted
          // launch record must identify the same machine, directory and provider.
          if (metadata.machineId !== machineId || task.metadata.machineId !== machineId
              || !sameHostPath(metadata.path, task.directory) || !sameHostPath(task.metadata.path, task.directory)
              || (metadata.flavor && task.metadata.flavor && metadata.flavor !== task.metadata.flavor)) {
            throw new Error('Automation session binding changed before resume.');
          }
          if (parkedTask && (nativeSleepSessionId(metadata) !== nativeSleepSessionId(task.metadata)
              || (metadata.flavor === 'agy' && (isRetiredAgySession(metadata) || isRetiredAgySession(task.metadata)))
              || metadata.happyTaskRestriction !== task.workspace?.restriction
              || (metadata.happyTaskRestriction && task.options?.permissionMode !== 'read-only'))) {
            throw new Error('The parked native session or restriction changed.');
          }
          if (!parkedTask) metadata = { ...metadata, ...task.metadata };
        }

        // A new enterprise assignment must obtain a fresh, bound Control launch.
        if (metadata.happyTaskRestriction === 'enterprise') throw new Error('ENTERPRISE_RESUME_DENIED');
        // Persisted startup metadata may lack the provider ID even though the
        // client has it. Fill only that gap; keep the tracked path and live IDs.
        const flavor = metadata.flavor ?? 'claude';
        if (flavor === 'agy') {
          if (isRetiredAgySession(metadata)) throw new Error('This AGY session predates ACP. Start a new AGY session.');
          const permissionError = unsupportedAgyPermission(options?.permissionMode);
          if (permissionError) throw new Error(permissionError);
        }
        if (fallback && (fallback.metadata.flavor ?? 'claude') === flavor) {
          if (flavor === 'claude' && !metadata.claudeSessionId && fallback.metadata.claudeSessionId) {
            metadata = { ...metadata, claudeSessionId: fallback.metadata.claudeSessionId };
          } else if (flavor === 'codex' && !metadata.codexThreadId && fallback.metadata.codexThreadId) {
            metadata = { ...metadata, codexThreadId: fallback.metadata.codexThreadId };
          } else if (flavor === 'codebuddy' && !metadata.codebuddySessionId && fallback.metadata.codebuddySessionId) {
            metadata = { ...metadata, codebuddySessionId: fallback.metadata.codebuddySessionId };
          }
        }

        // The agent session ID lands in metadata only once the agent reports it
        // (for Claude, the SessionStart hook), so the webhook snapshot taken at
        // spawn never has it — and neither does a client row that was ingested
        // before the update reached it. Either source can therefore be missing
        // the one field resume cannot do without, so the refresh is driven by
        // the field being absent, not by which side supplied the metadata.
        // The fetch is best effort: it reads the server's 150 most recent
        // sessions, and an older session simply keeps what the client sent.
        const needsFetch = (!metadata.claudeSessionId && (!metadata.flavor || metadata.flavor === 'claude'))
          || (!metadata.codexThreadId && metadata.flavor === 'codex')
          || (!nativeSleepSessionId(metadata) && metadata.flavor === 'agy')
          || (!metadata.codebuddySessionId && metadata.flavor === 'codebuddy');
        const refreshAgyPermission = flavor === 'agy' && !sleeping && !task;
        const refreshCodeBuddy = flavor === 'codebuddy' && !sleeping && !task;
        if (needsFetch || refreshAgyPermission || refreshCodeBuddy) {
          logger.debug(`[DAEMON RUN] Refreshing provider metadata for session ${happySessionId}`);
          // Ordinary ACP resume needs the latest mode, which may have changed
          // since startup. Read the specific session, including older rows
          // outside the legacy /v1/sessions listing.
          const page = refreshAgyPermission || refreshCodeBuddy
            ? await readCodexSleepPage(configuration.serverUrl, credentials.token, happySessionId, 0, 1, encryption).catch(() => undefined)
            : undefined;
          const serverMetadata = page?.kind === 'page' ? page.metadata : page?.kind === 'deleted' ? null
            : await fetchServerSessionMetadata(happySessionId, encryption.encryptionKey, encryption.encryptionVariant);
          if (flavor === 'agy' && (refreshAgyPermission || serverMetadata)
            && (!serverMetadata || serverMetadata.machineId !== metadata.machineId
            || serverMetadata.path !== metadata.path || serverMetadata.flavor !== 'agy'
            || isRetiredAgySession(serverMetadata)
            || (metadata.agyAcpSessionId && serverMetadata.agyAcpSessionId !== metadata.agyAcpSessionId))) {
            throw new Error('The saved AGY ACP session and permissions could not be confirmed on Relay.');
          }
          if (refreshCodeBuddy && (serverMetadata?.machineId !== metadata.machineId
            || serverMetadata?.path !== metadata.path || serverMetadata?.flavor !== 'codebuddy'
            || (metadata.codebuddySessionId && serverMetadata.codebuddySessionId !== metadata.codebuddySessionId))) {
            if (metadata.codebuddyConfirmedEffort || fallback?.metadata.codebuddyConfirmedEffort) {
              throw new Error('The latest CodeBuddy model and reasoning level could not be confirmed on Relay.');
            }
          } else if (serverMetadata) {
            metadata = serverMetadata;
            if (refreshCodeBuddy && page?.kind === 'page') {
              const { seq, metadataVersion, agentStateVersion } = page.sleepState;
              encryption = { ...encryption, seq, metadataVersion, agentStateVersion };
            }
            if (tracked && !task) {
              tracked.happySessionMetadataFromLocalWebhook = serverMetadata;
            }
          }
        }

        const codeBuddyModelOverride = flavor === 'codebuddy' && !task && options?.model !== 'default' ? options?.model : undefined;
        const codeBuddySelection = flavor === 'codebuddy'
          && (!codeBuddyModelOverride || metadata.codebuddyConfirmedEffort?.model === codeBuddyModelOverride)
          ? metadata.codebuddyConfirmedEffort : undefined;
        const hasNativeResumeId = Boolean(
          flavor === 'claude' ? metadata.claudeSessionId
            : flavor === 'codex' ? metadata.codexThreadId
            : flavor === 'agy' ? metadata.agyAcpSessionId
            : flavor === 'codebuddy' ? metadata.codebuddySessionId
            : false,
        );
        const allowFreshContextWake = manualSleepWake;
        let freshContextWake = allowFreshContextWake && (
          !hasNativeResumeId || metadata.sleep?.nativeContinuity === 'fresh-context'
        );
        const buildLaunchForWake = (useFreshContext: boolean) => {
          const effectiveMetadata: Metadata = useFreshContext
            ? {
                ...metadata,
                sleep: metadata.sleep
                  ? { ...metadata.sleep, nativeContinuity: 'fresh-context' }
                  : { applicable: false, reason: 'disabled', manual: true, nativeContinuity: 'fresh-context' },
              }
            : metadata;
          const nextLaunch = buildResumeLaunch(
            { id: happySessionId, active: true, metadata: codeBuddySelection === metadata.codebuddyConfirmedEffort
              ? effectiveMetadata : { ...effectiveMetadata, codebuddyConfirmedEffort: undefined } },
            { startedBy: 'daemon', claudeStartingMode: 'remote', allowFreshContext: useFreshContext },
          );
          const resumeAgyAcp = flavor === 'agy';

          if (task) {
            if (metadata.machineId !== machineId || !sameHostPath(nextLaunch.cwd, task.directory) || !nextLaunch.args.includes('--resume')
                || (task.options && nextLaunch.args[0] !== task.options.agent)) {
              throw new Error('Automation resume requires the original directory and native agent session.');
            }
            appendDaemonSpawnModeArgs(nextLaunch.args, { directory: nextLaunch.cwd, modelMode: codeBuddySelection ? undefined : task.options?.model,
              permissionMode: resumeAgyAcp ? undefined : task.options?.permissionMode,
              effortLevel: flavor === 'codebuddy' ? undefined
                : flavor === 'claude' ? resolveClaudeResumeEffort(metadata, task.options?.effort)
                : task.options?.effort }, nextLaunch.args[0]);
          } else if (flavor === 'codebuddy') {
            const resume = sleeping?.codexSleep.resume;
            appendDaemonSpawnModeArgs(nextLaunch.args, { directory: nextLaunch.cwd,
              modelMode: codeBuddySelection ? undefined : codeBuddyModelOverride ?? resume?.model,
              permissionMode: options?.permissionMode ?? resume?.permissionMode }, flavor);
          } else if (sleeping?.codexSleep.resume) {
            appendDaemonSpawnModeArgs(nextLaunch.args, { directory: nextLaunch.cwd, modelMode: sleeping.codexSleep.resume.model,
              permissionMode: resumeAgyAcp ? undefined : sleeping.codexSleep.resume.permissionMode, effortLevel: sleeping.codexSleep.resume.effort }, nextLaunch.args[0]);
            if (nextLaunch.args[0] === 'claude' && sleeping.codexSleep.resume.permissionMode === 'default') {
              nextLaunch.args.push('--permission-mode', 'default');
            }
          } else {
            if (options?.model) {
              nextLaunch.args.push('--model', options.model);
            } else if (isTaskExecution(metadata)) {
              appendDaemonSpawnModeArgs(nextLaunch.args, { directory: nextLaunch.cwd, modelMode: metadata.currentModelCode,
                effortLevel: flavor === 'claude' ? resolveClaudeResumeEffort(metadata) : metadata.currentThoughtLevelCode }, nextLaunch.args[0]);
            }
            if (!resumeAgyAcp && shouldForwardDaemonPermissionMode(metadata.flavor ?? 'claude', options?.permissionMode)) {
              nextLaunch.args.push('--permission-mode', options.permissionMode);
            }
          }
          return nextLaunch;
        };
        const launch = buildLaunchForWake(freshContextWake);

        if (sleeping && !(await fs.stat(launch.cwd)).isDirectory()) throw new Error('The saved session path is not a directory.');
        await fs.access(launch.cwd, sleeping ? constants.R_OK | constants.X_OK : undefined);

        return await withManagedWorkspaceLaunch(launch.cwd, async () => {
          if (sleeping?.codexSleep.directoryIdentity) {
            const directory = await fs.stat(launch.cwd, { bigint: true });
            if (`${directory.dev}:${directory.ino}` !== sleeping.codexSleep.directoryIdentity) {
              return { type: 'error', errorMessage: 'The saved session directory has changed.' };
            }
            const sandbox = (await readSettings())?.sandboxConfig;
            if (!isDeepStrictEqual(sandbox?.enabled ? sandbox : null, metadata.sandbox ?? null)) {
              return { type: 'error', errorMessage: 'The saved session sandbox settings have changed.' };
            }
          }
          if (sleeping && parkedTask && metadata.flavor === 'codex') {
            const { ownerPid, ownerSavedAt, ownerStartTicks, dispatchPid } = sleeping.codexSleep;
            if (ownerStartTicks !== undefined && ownerSavedAt >= bootTimeMs
                && !await taskBackendExited(dispatchPid ? [ownerPid, dispatchPid] : ownerPid, {
                  workspaceID: parkedTask.workspaceID, ownerStartTicks,
                })) {
              return { type: 'error', errorMessage: 'The previous Codex task backend may still be running.' };
            }
          }
          if (sleeping && metadata.flavor !== 'codex' && !sleeping.codexSleep.ownerGeneration) {
            const { ownerPid, ownerSavedAt, ownerStartTicks, dispatchPid } = sleeping.codexSleep;
            const taskGuard = parkedTask && ownerStartTicks !== undefined && ownerSavedAt >= bootTimeMs
              ? { workspaceID: parkedTask.workspaceID, ownerStartTicks } : undefined;
            if (!await taskBackendExited(dispatchPid ? [ownerPid, dispatchPid] : ownerPid, taskGuard)) {
              return { type: 'error', errorMessage: 'The previous task backend may still be running.' };
            }
          }
          await task?.beforeLaunch(!!parkedTask, codeBuddySelection);
          if (cancelledResumes.has(happySessionId)) {
            return { type: 'error', errorMessage: `Resume of session ${happySessionId} was cancelled by a stop request.` };
          }
          if (shutdownRequested || sleepingSessions.get(happySessionId) !== sleeping || (sleeping && configuration.serverUrl !== sleepRelayUrl)) {
            return { type: 'error', errorMessage: `Resume of session ${happySessionId} was cancelled.` };
          }
          const lateConflict = resumeConflict(happySessionId);
          if (lateConflict) return lateConflict;
          const workspace = task?.workspace;
          const restriction = workspace?.restriction ?? metadata.happyTaskRestriction;
          // Restore only the idle probe. Handoff still requires the live grant and receipt.
          const manualTaskSleep = !task && !sleeping && !restriction && (isTaskExecution(metadata) || metadata.sleep?.reason === 'managed-task')
            ? manualSleepWorkspaceID?.(happySessionId, launch.cwd, flavor, metadata.happyTask?.taskId) : undefined;
          const taskID = workspace?.id ?? manualTaskSleep ?? metadata.happyTask?.taskId;
          let codexWake: Parameters<typeof spawnTrackedHappyProcess>[0]['codexWake'];
          if (sleeping) {
            // Reserve before spawn. A daemon crash before recording the PID leaves
            // an uncertain launch, which the automatic wake path must never repeat.
            const dispatch: SleepingSession = { ...sleeping, codexSleep: {
              ...sleeping.codexSleep, phase: 'dispatching', dispatchStartedAt: Date.now(), dispatchPid: undefined,
              ...(sleeping.codexSleep.ownerGeneration && { dispatchGeneration: randomBytes(16).toString('hex') }),
              ...(parkedTask && metadata.hostPid === sleeping.codexSleep.dispatchPid
                ? { ownerPid: metadata.hostPid!, ownerSavedAt: sleeping.codexSleep.dispatchStartedAt! } : {}),
            } };
            saveSleepingSession(happySessionId, dispatch);
            codexWake = { session: dispatch, previous: sleeping };
          }
          const spawnWithLaunch = (selectedLaunch: ReturnType<typeof buildLaunchForWake>, useFreshContext: boolean) =>
            spawnTrackedHappyProcess({
              args: selectedLaunch.args,
              cwd: selectedLaunch.cwd,
              reconnect: { happySessionId, happySessionMetadataFromLocalWebhook: metadata, encryption },
              codexWake,
              env: buildSessionChildEnvironment(ambientEnvironment, {
                HAPPY_RECONNECT_SESSION_ID: happySessionId,
                HAPPY_RECONNECT_ENCRYPTION_KEY: encodeBase64(encryption.encryptionKey),
                HAPPY_RECONNECT_ENCRYPTION_VARIANT: encryption.encryptionVariant,
                HAPPY_RECONNECT_SEQ: String(encryption.seq),
                HAPPY_RECONNECT_METADATA_VERSION: String(encryption.metadataVersion),
                HAPPY_RECONNECT_AGENT_STATE_VERSION: String(encryption.agentStateVersion),
                ...(codexWake && { [metadata.flavor === 'codex' ? 'HAPPY_CODEX_WAKE_AFTER_SEQ' : 'HAPPY_TASK_WAKE_AFTER_SEQ']:
                  String(codexWake.session.codexSleep.afterSeq) }),
                ...(codexWake && explicitWake && { HAPPY_WAKE_EXPLICIT: '1' }),
                ...(useFreshContext && { HAPPY_WAKE_FRESH_CONTEXT: '1' }),
                ...(sleeping?.metadata.sleep && { HAPPY_SESSION_SLEEP_PREVIOUS: JSON.stringify(sleeping.metadata.sleep) }),
                ...((parkedTask || manualTaskSleep || (workspace?.idleSleep && (!restriction || (metadata.flavor === 'codex' && task?.options?.permissionMode === 'read-only'))))
                  && { [metadata.flavor === 'codex' ? 'HAPPY_CODEX_TASK_SLEEP' : 'HAPPY_TASK_IDLE_SLEEP']: '1' }),
                ...(task && !codexWake && { HAPPY_RECONNECT_AFTER_SEQ: String(task.afterSeq) }),
                ...(!task && !codexWake && manualWakeAfterSeq !== undefined && { HAPPY_RECONNECT_AFTER_SEQ: String(manualWakeAfterSeq) }),
                ...((task || isTaskExecution(metadata)) && { HAPPY_AUTOMATION_EXECUTION: '1' }),
                ...(metadata.flavor === 'agy' && metadata.dotSteerVersion === 1 && { HAPPY_AGY_DOT_STEER_VERSION: '1' }),
                ...(workspace && { TMPDIR: workspace.temporaryDirectory, TMP: workspace.temporaryDirectory, TEMP: workspace.temporaryDirectory,
                  HAPPY_TASK_PORT: String(workspace.port), ...managedWorkspaceCacheEnvironment(selectedLaunch.cwd, workspace.id, workspace.temporaryDirectory) }),
                ...(taskID && { HAPPY_TASK_ID: taskID }),
                ...(restriction && { HAPPY_TASK_RESTRICTION: restriction }),
                ...(metadata.happyTask && {
                  HAPPY_TASK_ROOT: metadata.happyTask.origin.path,
                  HAPPY_TASK_TITLE: metadata.happyTask.displayTitle,
                }),
              }),
            });

          const firstAttempt = await spawnWithLaunch(launch, freshContextWake);
          if (firstAttempt.type === 'error' && allowFreshContextWake && !freshContextWake && !cancelledResumes.has(happySessionId)) {
            logger.debug(`[DAEMON RUN] Native resume failed for manual-sleep session ${happySessionId}, retrying with fresh native context: ${firstAttempt.errorMessage}`);
            freshContextWake = true;
            const freshLaunch = buildLaunchForWake(true);
            const secondAttempt = await spawnWithLaunch(freshLaunch, true);
            if (secondAttempt.type === 'success') manuallySleptSessions.delete(happySessionId);
            return secondAttempt;
          }
          if (firstAttempt.type === 'success') manuallySleptSessions.delete(happySessionId);
          return firstAttempt;
        });
      } catch (error) {
        if (task && error instanceof ApiError) throw error;
        const errorMessage = error instanceof Error ? error.message : (error && typeof error === 'object' ? JSON.stringify(error) : String(error));
        logger.debug(`[DAEMON RUN] Failed to resume session: ${errorMessage}`, error instanceof Error ? error.stack : undefined);
        return {
          type: 'error',
          errorMessage: `Failed to resume session: ${errorMessage}`,
        };
      }
    };

    const checkSleepingSession = async (id: string) => {
      const pending = sleepingSessions.get(id);
      if (shutdownRequested || !pending || pending.codexSleep.phase === 'confirmed'
        || (pending.codexSleep.task && !pending.metadata.sleep && !authorizeTaskManualWake)
        || pending.codexSleep.relayUrl !== sleepRelayUrl || configuration.serverUrl !== sleepRelayUrl
        || resumesInFlight.has(id) || pollingSleep.has(id)) return;
      const { phase, dispatchStartedAt } = pending.codexSleep;
      if (phase === 'dispatching' && dispatchStartedAt
        && Date.now() - dispatchStartedAt < spawnWebhookTimeoutMs(pending.metadata.flavor ?? 'codex', true)) return;
      pollingSleep.add(id);
      try {
        const session = await confirmSleepingOwnerExit(id, pending);
        if (!session || resumeConflict(id)) return;
        let scanSeq = Math.max(sleepScanSeqs.get(id) ?? 0, session.codexSleep.afterSeq);
        const encryption = sleepEncryption(session);
        let page = await readCodexSleepPage(sleepRelayUrl, credentials.token, id, scanSeq, 50, encryption);
        if (!usableSleepPage(id, session, page)) return;
        const sleptAt = session.metadata.sleep?.sleepingAt;
        if (sleptAt && page.metadata.lifecycleState === 'sleeping' && page.metadata.sleep?.sleepingAt !== sleptAt) {
          const metadata = { ...page.metadata, sleep: { ...session.metadata.sleep, ...page.metadata.sleep, sleepingAt: sleptAt } };
          const key = sleepEncryption(session);
          const published = await updateSleepMetadata?.(sleepRelayUrl, id,
            encodeBase64(encrypt(key.encryptionKey, key.encryptionVariant, metadata)), page.sleepState.metadataVersion);
          if (session.codexSleep.task && !authorizeTaskManualWake && published) sleepPollIds.delete(id);
        } else if (session.codexSleep.task && !authorizeTaskManualWake) {
          sleepPollIds.delete(id);
        }
        // One wake hint may follow thousands of outputs. Advance only the
        // polling cursor. The new runner must still replay from the input fence.
        const deadline = AbortSignal.timeout(8000);
        while (!page.hasUserInput && page.hasMore && page.scanSeq > scanSeq) {
          scanSeq = page.scanSeq;
          sleepScanSeqs.set(id, scanSeq);
          if (deadline.aborted || resumesInFlight.has(id)) return;
          page = await readCodexSleepPage(sleepRelayUrl, credentials.token, id, scanSeq, 500, encryption);
          if (!usableSleepPage(id, session, page)) return;
        }
        if (session.codexSleep.task) {
          if (!authorizeTaskManualWake) return;
          if (page.hasUserInput && page.manualUserInput) {
            const authorized = await authorizeTaskManualWake(id, session.codexSleep.task, session.codexSleep.afterSeq);
            if (!authorized) {
              logger.debug(`[DAEMON RUN] Managed task manual wake declined for session ${id}`);
              return;
            }
            const result = await authorized.run(() => resumeSession(id, undefined, { task: { ...authorized.task, metadata: page.metadata }, wakeup: { session, page } }));
            if (result.type === 'error') logger.debug(`[DAEMON RUN] Managed task manual wake could not resume session ${id}: ${result.errorMessage}`);
          } else if (!page.hasUserInput && page.scanSeq > scanSeq) {
            sleepScanSeqs.set(id, page.scanSeq);
          }
          return;
        }
        if (page.hasUserInput) {
          const result = await resumeSession(id, undefined, { wakeup: { session, page } });
          if (result.type === 'error') logger.debug(`[DAEMON RUN] Codex wake could not resume session ${id}: ${result.errorMessage}`);
        } else if (page.scanSeq > scanSeq) {
          // Scanning can skip past non-user rows, but the runner must start at
          // the original checkpoint to receive attachments preceding the text.
          sleepScanSeqs.set(id, page.scanSeq);
        }
      } catch {
        logger.debug(`[DAEMON RUN] Could not check Codex wake for session ${id}`);
      } finally {
        pollingSleep.delete(id);
      }
    };

    let sleepPollCursor = sleepPollIds.values();
    const pollSleepingSessions = () => {
      const count = Math.min(sleepPollIds.size, CODEX_SLEEP_POLL_BATCH);
      for (let index = 0; index < count; index++) {
        let next = sleepPollCursor.next();
        if (next.done) {
          sleepPollCursor = sleepPollIds.values();
          next = sleepPollCursor.next();
        }
        if (!next.done) void checkSleepingSession(next.value);
      }
    };
    requestWakeCheck = id => { void checkSleepingSession(id); };

    // Stop a session by sessionId or PID fallback
    const stopSession = (sessionId: string): boolean => {
      logger.debug(`[DAEMON RUN] Attempting to stop session ${sessionId}`);
      const cancellingResume = resumesInFlight.has(sessionId);
      if (cancellingResume) cancelledResumes.add(sessionId);
      const sleeping = sleepingSessions.get(sessionId);
      let stoppedSleep = false;
      if (sleeping?.codexSleep.task) {
        // A stop/cancel request must not erase the workspace and grant fences.
        stoppedSleep = true;
      } else if (sleeping && sleeping.codexSleep.phase !== 'dispatching') {
        try {
          saveSleepingSession(sessionId, { ...sleeping, codexSleep: undefined });
          stoppedSleep = true;
        } catch {
          logger.warn(`[DAEMON RUN] Could not cancel Codex sleep for session ${sessionId}`);
        }
      }

      // Try to find by sessionId first
      for (const [pid, session] of pidToTrackedSession.entries()) {
        if (session.happySessionId === sessionId ||
          (sessionId.startsWith('PID-') && pid === parseInt(sessionId.replace('PID-', '')))) {

          if (session.handoff) {
            // Never fall through to the unowned PID fallback on an identity change.
            if (!session.handoff.stop()) return false;
            stoppingPids.add(pid);
            return true;
          }
          if (!isPidAlive(pid)) {
            onChildExited(pid);
            return true;
          }
          if (session.taskWorkspaceID && session.childProcess && session.happySessionId) {
            const owner = readPersistedSession(session.happySessionId)?.taskOwner;
            if (owner && !isDeepStrictEqual(owner.identity, readHostProcess(pid, owner.identity.cwd))) return false;
          }
          stoppingPids.add(pid);
          pidToSpawnFailure.get(pid)?.(`Session ${sessionId} was stopped before connecting.`);

          if (session.startedBy === 'daemon' && session.childProcess) {
            // Signal the whole process group, not just the Happy CLI parent.
            // The harness runs its own backend as a grandchild — Codex spawns
            // `codex app-server` (codexAppServerClient.ts:647) and only kills it
            // from its own disconnect path, which a bare SIGTERM to the parent
            // never reaches. Killing the parent alone therefore left the agent
            // running, reparented and invisible. The daemon spawns with
            // `detached: true` (see spawnSession above), which makes the parent
            // a group leader, so the negative pid covers every descendant.
            let signalled = false;
            if (process.platform !== 'win32') {
              try {
                process.kill(-pid, 'SIGTERM');
                signalled = true;
                logger.debug(`[DAEMON RUN] Sent SIGTERM to process group of session ${sessionId}`);
              } catch (error) {
                logger.debug(`[DAEMON RUN] Group kill failed for session ${sessionId}, falling back:`, error);
              }
            }
            // Windows has no process groups to signal; use taskkill /T /F so
            // grandchildren (e.g. codex.exe / claude.exe) are stopped with the parent.
            if (!signalled && process.platform === 'win32') {
              try {
                const tk = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
                const targetSessionId = session.happySessionId || sessionId;
                tk.once('close', (code) => {
                  if ((code === 0 || code === 128) && !isPidAlive(pid)) {
                    win32StoppedPids.add(pid);
                    if (targetSessionId) win32StoppedSessionIds.add(targetSessionId);
                    if (pidToTrackedSession.has(pid)) onChildExited(pid);
                  }
                });
                tk.once('error', () => {
                  try { session.childProcess?.kill('SIGTERM'); } catch {}
                });
                signalled = true;
                logger.debug(`[DAEMON RUN] Sent Windows taskkill /T /F to session ${sessionId} (PID ${pid})`);
              } catch (error) {
                logger.debug(`[DAEMON RUN] Windows taskkill spawn failed for session ${sessionId}, falling back:`, error);
              }
            }
            if (!signalled) {
              try {
                if (!session.childProcess.kill('SIGTERM')) {
                  stoppingPids.delete(pid);
                  return false;
                }
                logger.debug(`[DAEMON RUN] Sent SIGTERM to daemon-spawned session ${sessionId}`);
              } catch (error) {
                logger.debug(`[DAEMON RUN] Failed to kill session ${sessionId}:`, error);
                stoppingPids.delete(pid);
                return false;
              }
            }
          } else {
            // For externally started sessions, try to kill by PID
            try {
              process.kill(pid, 'SIGTERM');
              logger.debug(`[DAEMON RUN] Sent SIGTERM to external session PID ${pid}`);
            } catch (error) {
              logger.debug(`[DAEMON RUN] Failed to kill external session PID ${pid}:`, error);
            }
          }

          // SIGTERM requests exit; it does not prove it. Keep ownership until
          // the exit event or a liveness check confirms the process is gone.
          if (!isPidAlive(pid)) onChildExited(pid);
          return true;
        }
      }

      logger.debug(`[DAEMON RUN] Session ${sessionId} not found`);
      return cancellingResume || stoppedSleep;
    };

    const manualSleepsInFlight = new Map<string, Promise<ManualSleepSessionResult>>();
    const manuallySleptSessions = new Set<string>();
    const waitForPidExitBounded = async (
      pid: number,
      timeoutMs: number,
      onEscalate?: () => void,
      escalateAfterMs = 3_500,
    ): Promise<boolean> => {
      const started = Date.now();
      let escalated = false;
      while (Date.now() - started < timeoutMs) {
        if (!isPidAlive(pid)) return true;
        if (onEscalate && !escalated && Date.now() - started >= escalateAfterMs) {
          escalated = true;
          onEscalate();
        }
        await new Promise<void>(resolve => setTimeout(resolve, 100));
      }
      return !isPidAlive(pid);
    };

    const manualSleepSession = (sessionId: string): Promise<ManualSleepSessionResult> => {
      const existing = manualSleepsInFlight.get(sessionId);
      if (existing) return existing;
      const run = (async (): Promise<ManualSleepSessionResult> => {
        logger.debug(`[DAEMON RUN] Manual sleep resource release requested for session ${sessionId}`);
        manuallySleptSessions.add(sessionId);
        if (resumesInFlight.has(sessionId)) cancelledResumes.add(sessionId);
        const sleeping = sleepingSessions.get(sessionId);
        if (sleeping && !sleeping.codexSleep.task && sleeping.codexSleep.phase !== 'dispatching') {
          try {
            saveSleepingSession(sessionId, { ...sleeping, codexSleep: undefined });
          } catch {
            logger.warn(`[DAEMON RUN] Could not clear non-task sleep record for session ${sessionId}`);
          }
        }

        const tracked = findTrackedSessionById(sessionId);
        if (tracked) {
          const pid = tracked.pid;
          if (!isPidAlive(pid)) {
            onChildExited(pid);
            return {
              success: true,
              releaseState: 'released',
              alreadyExited: true,
              pid,
              message: 'Session process has already exited.',
            };
          }
          if (tracked.handoff && !tracked.handoff.valid()) {
            return {
              success: false,
              releaseState: 'failed',
              pid,
              errorCode: 'identity-mismatch',
              message: '无法核验目标进程身份，未停止进程。',
            };
          }
          if (tracked.taskWorkspaceID && tracked.childProcess && tracked.happySessionId) {
            const owner = readPersistedSession(tracked.happySessionId)?.taskOwner;
            if (owner && !isDeepStrictEqual(owner.identity, readHostProcess(pid, owner.identity.cwd))) {
              return {
                success: false,
                releaseState: 'failed',
                pid,
                errorCode: 'identity-mismatch',
                message: '无法核验目标进程身份，未停止进程。',
              };
            }
          }
          const signalled = stopSession(sessionId);
          if (!signalled && isPidAlive(pid)) {
            return {
              success: false,
              releaseState: 'failed',
              pid,
              errorCode: 'stop-failed',
              message: '未能向目标会话进程发送停止信号。',
            };
          }
          const exited = await waitForPidExitBounded(pid, 5_000, () => {
            if (process.platform === 'win32') return;
            if (pidToTrackedSession.get(pid) !== tracked) return;
            if (tracked.startedBy === 'daemon' && tracked.childProcess && !tracked.handoff
              && tracked.childProcess.exitCode === null && tracked.childProcess.signalCode === null) {
              try {
                process.kill(-pid, 'SIGKILL');
                logger.debug(`[DAEMON RUN] Escalated manual sleep stop to SIGKILL for session ${sessionId} (PID ${pid})`);
              } catch { /* process may have just exited */ }
            }
          });
          if (exited) {
            if (pidToTrackedSession.has(pid)) onChildExited(pid);
            return {
              success: true,
              releaseState: 'released',
              pid,
              message: 'Session process stopped and resources released.',
            };
          }
          return {
            success: true,
            releaseState: 'releasing',
            pid,
            message: '已发送停止信号，目标进程仍在退出中，可稍后核对或重试释放。',
          };
        }

        // Not tracked by this daemon instance: check persisted process record safely.
        const saved = readPersistedSessionProcess(sessionId);
        if (!saved || saved.metadata.machineId !== machineId
          || observePersistedProcess(saved, machineId, bootTimeMs) === 'stopped') {
          return {
            success: true,
            releaseState: 'released',
            alreadyExited: true,
            message: 'Session process is not running.',
          };
        }

        const pid = saved.metadata.hostPid;
        const fullSaved = readPersistedSession(sessionId);
        if (!pid || !Number.isSafeInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
          return {
            success: true,
            releaseState: 'released',
            alreadyExited: true,
            message: 'Session process has already exited.',
          };
        }

        const savedPath = fullSaved?.metadata.path;
        const savedFlavor = fullSaved?.metadata.flavor;
        const verifiedTask = savedPath
          ? readPreviousCodexTaskProcess(pid, savedPath, savedFlavor, win32LaunchBindings)
          : undefined;
        const verifiedOrdinary = !verifiedTask && savedPath && fullSaved?.sleepGeneration
          ? readOrdinarySleepProcess(pid, savedPath, fullSaved.sleepGeneration, win32LaunchBindings)
          : undefined;
        if (!verifiedTask && !verifiedOrdinary) {
          return {
            success: false,
            releaseState: 'failed',
            pid,
            errorCode: 'unowned-process',
            message: '无法核验旧守护进程遗留进程的归属，未停止进程。',
          };
        }

        if (process.platform === 'win32') {
          try {
            spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          } catch {
            return {
              success: false,
              releaseState: 'failed',
              pid,
              errorCode: 'stop-failed',
              message: '未能停止已核验的旧会话进程。',
            };
          }
        } else {
          try {
            process.kill(-pid, 'SIGTERM');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
              return {
                success: false,
                releaseState: 'failed',
                pid,
                errorCode: 'stop-failed',
                message: '未能停止已核验的旧会话进程。',
              };
            }
          }
        }

        const exited = await waitForPidExitBounded(pid, 5_000, () => {
          if (process.platform === 'win32' || !savedPath) return;
          const stillVerified = verifiedTask
            ? isDeepStrictEqual(readPreviousCodexTaskProcess(pid, savedPath, savedFlavor, win32LaunchBindings), verifiedTask)
            : isDeepStrictEqual(readOrdinarySleepProcess(pid, savedPath, fullSaved?.sleepGeneration, win32LaunchBindings), verifiedOrdinary);
          if (stillVerified) {
            try { process.kill(-pid, 'SIGKILL'); } catch { /* exited */ }
          }
        });
        return exited
          ? { success: true, releaseState: 'released', pid, message: 'Verified previous session process stopped.' }
          : { success: true, releaseState: 'releasing', pid, message: '已发送停止信号，目标进程仍在退出中，可稍后核对或重试释放。' };
      })().finally(() => {
        manualSleepsInFlight.delete(sessionId);
      });
      manualSleepsInFlight.set(sessionId, run);
      return run;
    };

    // Handle child process exit — preserve session data for resume
    const onChildExited = (pid: number) => {
      pidToSpawnFailure.get(pid)?.(`Session process ${pid} exited before connecting.`);
      stoppingPids.delete(pid);
      registeringPids.delete(pid);
      automationCreateByPid.delete(pid);
      const session = pidToTrackedSession.get(pid);
      if (session?.happySessionId && session.encryption) {
        sessionIdToFinishedSession.set(session.happySessionId, session);
        // Expiry is measured from here on, so a session used for months stays
        // resumable for the full retention window after it stops.
        markSessionStopped(session.happySessionId);
        logger.debug(`[DAEMON RUN] Process PID ${pid} exited, preserved session ${session.happySessionId} for resume`);
      } else {
        logger.debug(`[DAEMON RUN] Removing exited process PID ${pid} from tracking`);
      }
      pidToTrackedSession.delete(pid);
      if (session?.happySessionId) requestWakeCheck(session.happySessionId);
    };

    let connectionReady = () => false;
    let machineVerified = false;
    let taskQueue: import('happy-agent/automation').TaskQueue | undefined;
    const unusedReleases = new Set<string>();
    // Start control server
    const { port: controlPort, stop: stopControlServer } = await startDaemonControlServer({
      isMachineVerified: options.existingOnly ? () => machineVerified : undefined,
      getChildren: getCurrentChildren,
      stopSession,
      spawnSession,
      requestShutdown: () => requestShutdown('happy-cli'),
      onHappySessionWebhook,
      onCodexSessionSleep,
      onReleaseUnusedSession: async input => {
        const id = input.sessionId;
        if (!options.automation || !taskQueue || !machineVerified || unusedReleases.has(id))
          return { releaseState: 'skipped', reason: 'unavailable' };
        unusedReleases.add(id);
        try {
          return await releaseUnusedFirstSession(input, {
            api: apiMachine, token: credentials.token, serverUrl: sleepRelayUrl, machineId, bootTimeMs,
            workerID: options.automation.registration.id, queue: taskQueue, release: manualSleepSession,
            deactivate: id => api.deactivateSession(id),
            owner: () => {
              const matches = getCurrentChildren().filter(s => s.happySessionId === id);
              return matches.length === 1 ? matches[0] : undefined;
            },
            busy: pid => shutdownRequested || configuration.serverUrl !== sleepRelayUrl || !connectionReady()
              || registeringPids.has(pid) || stoppingPids.has(pid) || sleepingSessions.has(id)
              || resumesInFlight.has(id) || manualSleepsInFlight.has(id),
          });
        } catch {
          logger.debug('[DAEMON RUN] Unused first assignment could not be verified', { sessionId: id });
          return { releaseState: 'skipped', reason: 'verification_failed' };
        } finally { unusedReleases.delete(id); }
      },
      onHappySessionStartupFailed: (pid, errorMessage) => {
        logger.debug(`[DAEMON RUN] Session startup failed for PID ${pid}: ${errorMessage}`);
        pidToSpawnFailure.get(pid)?.(errorMessage);
      },
      getConnectionStatus: () => ({
        machineId,
        cliVersion: configuration.currentCliVersion,
        serverUrl: new URL(configuration.serverUrl).toString().replace(/\/+$/, ''),
        connected: connectionReady(),
        ...(options.existingOnly && options.automation && { fencesQueueOnShutdown: true }),
      }),
    });

    // Write initial daemon state (no lock needed for state file)
    const fileState: DaemonLocallyPersistedState = {
      pid: process.pid,
      httpPort: controlPort,
      startTime: new Date().toLocaleString(),
      startedWithCliVersion: packageJson.version,
      daemonLogPath: logger.logFilePath
    };
    writeDaemonState(fileState);
    logger.debug('[DAEMON RUN] Daemon state written');

    // Capture the bundled CLI's mtime at startup so the heartbeat can detect
    // when npm replaces `dist/index.mjs` on disk (= the user ran `npm i -g happy`).
    // We previously compared disk `package.json.version` to our bundled version,
    // but that produced infinite restart loops (#1107) when the manifest version
    // diverged from the bundled version (e.g. `happy-coder@0.13.1` deprecation
    // stub bumped package.json without rebuilding dist). File mtime is a more
    // reliable signal: it only changes when the bundle is actually replaced.
    const bundlePath = join(projectPath(), 'dist', 'index.mjs');
    let initialBundleMtimeMs = 0;
    try {
      initialBundleMtimeMs = statSync(bundlePath).mtimeMs;
    } catch {
      // dist/index.mjs not present (e.g. dev mode via tsx) — skip upgrade detection.
      logger.debug(`[DAEMON RUN] Bundle at ${bundlePath} not found; self-restart on upgrade disabled`);
    }

    // Prepare initial daemon state
    const initialDaemonState: DaemonState = {
      status: 'offline',
      pid: process.pid,
      httpPort: controlPort,
      startedAt: Date.now(),
      idleSleepMinutes: readIdleSleepMinutesSync() ?? defaultIdleSleepMinutes,
    };

    const beforeRelayConnect = <T>(verify: () => Promise<T>) => options.existingOnly ? verifyManagedStartupMachine(verify, {
      statePath: configuration.daemonStateFile, lockPath: configuration.daemonLockFile, handle: daemonLockHandle,
      stopControl: stopControlServer, closeCredentials: options.closeAutomationCredentials, stopCaffeinate,
      report: (phase, outcome) => logger.debug(`[DAEMON RUN] Managed startup cleanup ${phase}: ${outcome}`),
    }) : verify();
    const machine = options.existingOnly
      ? await beforeRelayConnect(() => api.getExistingAutomationMachine(machineId, startupAbort.signal))
      : await api.getOrCreateMachine({ machineId, metadata: initialMachineMetadata, daemonState: initialDaemonState });
    if (options.existingOnly) machine.daemonState = initialDaemonState;
    logger.debug(`[DAEMON RUN] Machine registered: ${machine.id}`);

    // Create realtime machine session
    const apiMachine = api.machineSyncClient(machine, automationUserID ? ({ serverUrl, token }) =>
      verifyAutomationWorkerOwner(serverUrl, token, automationUserID) : undefined, options.automation?.codexDefaultModel);
    updateSleepMetadata = apiMachine.updateSessionMetadata.bind(apiMachine);
    connectionReady = () => apiMachine.isReady();

    const observeAutomationSession = (sessionID: string) => {
      const parked = sleepingSessions.get(sessionID);
      if (parked?.codexSleep.task) {
        const phase = parked.codexSleep.phase;
        if (resumesInFlight.has(sessionID) && phase !== 'confirmed') return 'unknown';
        if (phase === 'ready') return 'stopped';
        if (phase !== 'confirmed') return recordedOwnerStopped(parked, phase === 'dispatching') ? 'stopped' : 'stopping';
        if (recordedOwnerStopped(parked, true)) return 'stopped';
      }
      const tracked = findTrackedSessionById(sessionID);
      if (!tracked || tracked.startedBy === 'persisted' || tracked.handoff && !tracked.handoff.valid()) {
        const saved = readPersistedSessionProcess(sessionID);
        if (tracked?.handoff && (!saved || stopBinding(saved, sessionID).target !== tracked.handoff.registration.target)) return 'unknown';
        if (process.platform === 'win32' && win32StoppedSessionIds.has(sessionID) && (!saved || !isPidAlive(saved.metadata.hostPid))) {
          return 'stopped';
        }
        return observePersistedProcess(saved, machineId, bootTimeMs);
      }
      if (registeringPids.has(tracked.pid)) return 'unknown';
      return observeOwnedProcess({
        pid: tracked.pid,
        owned: tracked.startedBy === 'daemon' && !!(tracked.childProcess || tracked.handoff),
        stopping: stoppingPids.has(tracked.pid),
        win32TreeStopped: win32StoppedPids.has(tracked.pid),
      });
    };

    // Read this machine's dispatch policy with the daemon's own credentials.
    // ttlMs=0 ensures saving a default permission (e.g. switching back to Workspace)
    // takes effect on the very next dispatch while still falling back on transient errors.
    const dispatchModels = options.automation
        ? createDotDispatchModelsReader({ machineId, serverUrl: () => relayTransportUrl(configuration.serverUrl, credentials.token), token: () => credentials.token, ttlMs: 0 })
        : undefined;
    // Set RPC handlers
    const localAutomationControl = createAutomationControl({
        directory: join(configuration.happyHomeDir, 'automation-receipts', machineId),
        registration: options.automation ? (id, previous, workspaceID) =>
          readCreateRegistration(options.automation!.registration.id, machineId, id, previous, workspaceID) : undefined,
        // Forward the resolved automation launch options to the child CLI.
        spawn: (directory, launch, environmentVariables, automationCreate) => spawnSession({ directory, environmentVariables, agent: launch.agent as SpawnSessionOptions['agent'],
          approvedNewDirectoryCreation: false, permissionMode: launch.permissionMode,
          modelMode: launch.model, effortLevel: launch.effort || undefined }, automationCreate),
        options: async requireFresh => {
            const dispatchPolicy = await dispatchModels?.get(requireFresh);
            // A successful empty KV read returns a policy. Until the first verified read,
            // no freshly installed executor can fall through an unknown account restriction.
            const discovered = options.automation ? await apiMachine.getAutomationMetadata() : undefined;
            const entries = dispatchModels && !dispatchPolicy ? [] : buildAutomationCatalog(
                options.automation ? discovered : apiMachine.machineMetadata,
                options.automation?.codexDefaultModel,
                readDynamicProviderCatalogOverrides(resolveProviderRuntimeEnvPath(configuration.happyHomeDir)),
            );
            const catalog = entries.map(entry => ({
                agent: entry.agent, models: entry.models.map(m => m.key), permissionModes: entry.permissionModes.map(m => m.key),
                efforts: entry.efforts, defaultModel: entry.defaultModel, defaultPermissionMode: entry.defaultPermissionMode,
                defaultEffort: entry.defaultEffort,
                ...(entry.modelEfforts ? { modelEfforts: entry.modelEfforts } : {}),
                ...(entry.fastModels ? { fastModels: entry.fastModels } : {}),
                ...(entry.modelLabels ? { modelLabels: entry.modelLabels } : {}),
                ...(entry.currentModel ? { currentModel: entry.currentModel } : {}),
                ...(entry.codebuddy ? { codebuddy: entry.codebuddy } : {}),
            }));
            return { defaultAgent: automationDefaultAgent(entries), catalog, unavailable: discovered?.unavailable, policy: options.automation?.registration.launchOptions,
                ...(dispatchPolicy ? { dispatchModels: dispatchPolicy } : {}) };
        },
        stop: stopSession,
        stopBinding: sessionID => {
          const current = findTrackedSessionById(sessionID);
          if (current?.handoff?.valid()) return current.handoff.registration;
          if (current?.pid && pidToTrackedSession.has(current.pid) && !current.childProcess && !current.handoff) return;
          const saved = readPersistedSessionProcess(sessionID);
          if (!saved || saved.metadata.machineId !== machineId || current?.pid && current.pid !== saved.metadata.hostPid) return;
          return stopBinding(saved, sessionID);
        },
        observe: observeAutomationSession,
      });
    automationControl = localAutomationControl;
    const providerStateDir = resolveProviderStateDir(configuration.happyHomeDir)!;
    const modelProvidersHandler = createModelProvidersRpcHandler({
      stateDir: providerStateDir,
      codexDefaultModel: options.automation?.codexDefaultModel,
      getRunningSessionCount: () => getCurrentChildren().length,
      onProvidersUpdated: () => apiMachine.invalidateCatalogProbes(),
    });
    const machineHandlers = {
      automationControl: (input: unknown) => localAutomationControl(input),
      modelProviders: (input: unknown) => modelProvidersHandler(input),
      spawnSession,
      resumeSession,
      wakeSleepingCodex: requestWakeCheck,
      manualSleepSession,
      stopSession,
      requestShutdown: () => requestShutdown('happy-app')
    };
    apiMachine.setRPCHandlers(machineHandlers);

    const automation = options.automation;
    const automationWorker = automation ? await beforeRelayConnect(() => startDaemonAutomation(automation, {
      machine, happyHomeDir: configuration.happyHomeDir,
      get serverUrl() { return configuration.serverUrl; },
      get token() { return credentials.token; },
      sessions: () => {
        const current = getCurrentChildren();
        const trackedIDs = new Set(current.map(session => session.happySessionId));
        return [...current, ...[...sessionIdToFinishedSession.values()].filter(session => !trackedIDs.has(session.happySessionId))];
      },
      resumeSession: async (session, context) => {
        const result = await resumeSession(session.id, undefined, { task: { ...context, metadata: session.metadata as Metadata } });
        if (result.type === 'error' && sleepingSessions.get(session.id)?.codexSleep.task) {
          logger.debug('[DAEMON RUN] Scoped wake failed:', result.errorMessage);
          throw new Error('The parked task could not be woken safely.');
        }
        return result.type === 'success' ? result.sessionId : undefined;
      },
      taskSleepState: (sessionID, metadata) => {
        const session = sleepingSessions.get(sessionID);
        if (!session?.codexSleep.task) return;
        if (!metadata || shutdownRequested || configuration.serverUrl !== sleepRelayUrl
          || resumesInFlight.has(sessionID) || sleepHandoffsNeedingSync.has(sessionID)) return 'pending';
        for (const child of pidToTrackedSession.values()) if (child.happySessionId === sessionID) return 'pending';
        return readyTaskSleep(session, metadata as Metadata, machineId, sleepRelayUrl) ?? 'pending';
      },
      localSessionStopped: sessionID => {
        // A live PID can only prevent a "stopped" shortcut. Never use it as
        // proof of ownership. Adoption/dispatch still validate the handoff.
        if (process.platform === 'win32') {
          const candidate = findTrackedSessionById(sessionID);
          if (candidate?.handoff && isPidAlive(candidate.pid)) return false;
        }
        const state = observeAutomationSession(sessionID);
        if (state !== 'unknown') return state === 'stopped';
        const tracked = findTrackedSessionById(sessionID);
        if (!tracked || resumesInFlight.has(sessionID) || isPidAlive(tracked.pid)) return false;
        return observeSavedProcessExit(readPersistedSession(sessionID), machineId, bootTimeMs) === 'stopped';
      },
      control: localAutomationControl,
      restoreSessions: worker => {
        taskQueue = worker.queue;
        // The machine/worker owner has been checked, the daemon lock is held and polling has not started.
        const workspaces = worker.queue.transaction(s => {
          const foreign = new Set(s.tasks.filter(t => t.workerID !== automation.registration.id).map(t => t.sessionID));
          return s.workspaces.filter(w => w.sessionID && !w.retirement && !foreign.has(w.sessionID));
        }, true);
        for (const workspace of workspaces) {
          const id = workspace.sessionID!, session = persisted[id], tracked = sessionIdToFinishedSession.get(id);
          const pid = session?.metadata?.hostPid;
          if (!session || !tracked || !pid || pidToTrackedSession.has(pid) || !isPidAlive(pid)) continue;
          const handoff = recoverTaskOwner({
            sessionID: id, session, machineID: machineId, workerID: automation.registration.id, workspace,
            latest: () => readPersistedSessionProcess(id),
            confirmLegacy: (binding, ownerPID) => localAutomationControl.confirmedLaunch(binding, ownerPID, id)
              && worker.processProofs.verify({ id, metadata: session.metadata }, true),
            win32Bindings: win32LaunchBindings,
          });
          if (!handoff) continue;
          pidToTrackedSession.set(pid, { ...tracked, pid, startedBy: 'daemon', taskWorkspaceID: workspace.id, handoff });
        }
      },
      ...(dispatchModels ? { dispatchModels: dispatchModels.get } : {}),
      reconcileStoppedSessions,
      startupSignal: options.existingOnly ? startupAbort.signal : undefined,
    })) : null;
    manualSleepWorkspaceID = automationWorker?.manualSleepWorkspaceID;
    confirmTaskIdle = automationWorker?.confirmTaskIdle;
    authorizeTaskManualWake = automationWorker?.authorizeTaskManualWake;
    if (automationWorker) apiMachine.setWorkspaceKeepHandler(automationWorker.keepPendingCreate);
    machineVerified = true;
    apiMachine.connect();
    pollSleepingSessions();
    const codexSleepPoll = setInterval(pollSleepingSessions, CODEX_SLEEP_POLL_MS);
    codexSleepPoll.unref();

    // Every 60 seconds:
    // 1. Prune stale sessions
    // 2. Check if daemon needs update
    // 3. If outdated, restart with latest version
    // 4. Write heartbeat
    const heartbeatIntervalMs = parseInt(process.env.HAPPY_DAEMON_HEARTBEAT_INTERVAL || '60000');
    let heartbeatRunning = false
    const restartOnStaleVersionAndHeartbeat = setInterval(async () => {
      if (heartbeatRunning || (options.existingOnly && shutdownRequested)) {
        return;
      }
      heartbeatRunning = true;

      if (process.env.DEBUG) {
        logger.debug(`[DAEMON RUN] Health check started at ${new Date().toLocaleString()}`);
      }

      // Prune stale sessions
      for (const [pid, _] of pidToTrackedSession.entries()) {
        if (!isPidAlive(pid)) {
          // Process is dead, remove from tracking
          logger.debug(`[DAEMON RUN] Removing stale session with PID ${pid} (process no longer exists)`);
          onChildExited(pid);
        }
      }

      // Check if daemon needs update by detecting whether `dist/index.mjs` was
      // replaced on disk since the daemon started (npm install rewrites the file).
      // Skip if we never captured an initial mtime (dev mode).
      let bundleReplaced = false;
      if (initialBundleMtimeMs > 0) {
        try {
          const currentMtimeMs = statSync(bundlePath).mtimeMs;
          bundleReplaced = currentMtimeMs !== initialBundleMtimeMs;
        } catch {
          // File temporarily missing (e.g. mid-install) — retry on next heartbeat.
        }
      }
      if (bundleReplaced && bundleReplacementAction(options.existingOnly ?? false) === 'supervisor') {
        clearInterval(restartOnStaleVersionAndHeartbeat);
        managedReplacementExitCode = 75;
        requestShutdown('os-signal'); // supervisor must restart with the same explicit automation configuration
        return;
      }
      if (bundleReplaced) {
        // TODO: We probably do not want to keep this in-process self-restart logic long-term.
        // A native service manager would make startup and upgrades much simpler: the CLI would
        // ask the OS to start the latest daemon instead of hand-rolling respawn/kill behavior here.
        logger.debug('[DAEMON RUN] Daemon bundle replaced on disk, handing off to new daemon');

        clearInterval(restartOnStaleVersionAndHeartbeat);
        clearInterval(codexSleepPoll);
        shutdownRequested = true;

        // Release ownership BEFORE spawning the new daemon. Otherwise the spawned
        // `happy daemon start` reads our still-present daemon.state.json, sees
        // isDaemonRunningCurrentlyInstalledHappyVersion() === true, and exits —
        // leaving nothing running once we also exit.
        apiMachine.shutdown();
        await stopControlServer();
        await cleanupDaemonState();
        await releaseDaemonLock(daemonLockHandle);
        await stopCaffeinate();

        try {
          spawnHappyCLI(['daemon', 'start'], {
            detached: true,
            stdio: 'ignore',
            env: ambientEnvironment,
          });
        } catch (error) {
          logger.debug('[DAEMON RUN] Failed to spawn new daemon, this is quite likely to happen during integration tests as we are cleaning out dist/ directory', error);
        }

        process.exit(0);
      }

      // Before wrecklessly overriting the daemon state file, we should check if we are the ones who own it
      // Race condition is possible, but thats okay for the time being :D
      const daemonState = await readDaemonState();
      if (daemonState && daemonState.pid !== process.pid) {
        logger.debug('[DAEMON RUN] Somehow a different daemon was started without killing us. We should kill ourselves.')
        requestShutdown('exception', 'A different daemon was started without killing us. We should kill ourselves.')
        if (options.existingOnly) return;
      }

      // Heartbeat
      if (options.existingOnly && shutdownRequested) { heartbeatRunning = false; return; }
      try {
        const updatedState: DaemonLocallyPersistedState = {
          pid: process.pid,
          httpPort: controlPort,
          startTime: fileState.startTime,
          startedWithCliVersion: packageJson.version,
          lastHeartbeat: new Date().toLocaleString(),
          daemonLogPath: fileState.daemonLogPath
        };
        writeDaemonState(updatedState);
        if (process.env.DEBUG) {
          logger.debug(`[DAEMON RUN] Health check completed at ${updatedState.lastHeartbeat}`);
        }
      } catch (error) {
        logger.debug('[DAEMON RUN] Failed to write heartbeat', error);
      }

      heartbeatRunning = false;
    }, heartbeatIntervalMs); // Every 60 seconds in production

    // Setup signal handlers
    const cleanupAndShutdown = async (source: 'happy-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string) => {
      logger.debug(`[DAEMON RUN] Starting proper cleanup (source: ${source}, errorMessage: ${errorMessage})...`);
      clearInterval(codexSleepPoll);

      if (options.existingOnly) {
        clearInterval(restartOnStaleVersionAndHeartbeat);
        const result = await cleanupAutomationDaemon({
          stopWorker: async () => { await automationWorker?.stop(); },
          closeCredentials: options.closeAutomationCredentials,
          announce: () => apiMachine.updateDaemonState(state => ({ ...state, status: 'shutting-down', shutdownRequestedAt: Date.now(), shutdownSource: source })),
          disconnect: () => apiMachine.shutdown(), stopControl: stopControlServer,
          clearState: () => clearOwnedAutomationState(configuration.daemonStateFile, configuration.daemonLockFile, daemonLockHandle),
          releaseLock: () => releaseOwnedAutomationLock(configuration.daemonStateFile, configuration.daemonLockFile, daemonLockHandle),
          stopCaffeinate,
        }, (phase, outcome) => logger.debug(`[DAEMON RUN] Managed shutdown ${phase}: ${outcome}`));
        process.exit(result.localOwnershipReleased && source !== 'exception' ? managedReplacementExitCode : 1);
      }

      await automationWorker?.stop();

      // Clear health check interval
      if (restartOnStaleVersionAndHeartbeat) {
        clearInterval(restartOnStaleVersionAndHeartbeat);
        logger.debug('[DAEMON RUN] Health check interval cleared');
      }

      // Update daemon state before shutting down
      await apiMachine.updateDaemonState((state: DaemonState | null) => ({
        ...state,
        status: 'shutting-down',
        shutdownRequestedAt: Date.now(),
        shutdownSource: source
      }));

      // Give time for metadata update to send
      await new Promise(resolve => setTimeout(resolve, 100));

      apiMachine.shutdown();
      await stopControlServer();
      await cleanupDaemonState();
      await stopCaffeinate();
      await releaseDaemonLock(daemonLockHandle);

      logger.debug('[DAEMON RUN] Cleanup completed, exiting process');
      process.exit(managedReplacementExitCode);
    };

    logger.debug('[DAEMON RUN] Daemon started successfully, waiting for shutdown request');

    // Wait for shutdown request
    const shutdownRequest = await resolvesWhenShutdownRequested;
    await cleanupAndShutdown(shutdownRequest.source, shutdownRequest.errorMessage);
  } catch (error) {
    logger.debug('[DAEMON RUN][FATAL] Failed somewhere unexpectedly - exiting with code 1', error);
    process.exit(1);
  }
}
