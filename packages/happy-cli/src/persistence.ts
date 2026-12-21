/**
 * Minimal persistence functions for happy CLI
 * 
 * Handles settings and private key storage in ~/.happy/ or local .happy/
 */

import { withDaemonOwnershipGuard } from './daemon/daemonOwnershipGuard';
import { FileHandle } from 'node:fs/promises'
import { readFile, writeFile, mkdir, open, unlink, rename, stat } from 'node:fs/promises'
import { existsSync, writeFileSync, readFileSync, unlinkSync, renameSync, linkSync, statSync, openSync, fstatSync, closeSync, fsyncSync } from 'node:fs'
import { constants } from 'node:fs'
import { dirname } from 'node:path'
import os from 'node:os'
import { configuration } from '@/configuration'
import * as z from 'zod';
import { encodeBase64, decodeBase64 } from '@/api/encryption';
import type { Metadata } from '@/api/types';
import { logger } from '@/ui/logger';
import type { Receipt } from './daemon/automationControl';
import { registeredCreate } from './daemon/automationHandoff';
import { SessionProcessArchive, PersistedSessionProcessSchema, type PersistedSessionProcess } from 'happy-agent/automation';

export const SandboxConfigSchema = z.object({
  enabled: z.boolean().default(false),
  workspaceRoot: z.string().optional(),
  sessionIsolation: z.enum(['strict', 'workspace', 'custom']).default('workspace'),
  customWritePaths: z.array(z.string()).default([]),
  denyReadPaths: z.array(z.string()).default(['~/.ssh', '~/.aws', '~/.gnupg']),
  extraWritePaths: z.array(z.string()).default(['/tmp']),
  denyWritePaths: z.array(z.string()).default(['.env']),
  networkMode: z.enum(['blocked', 'allowed', 'custom']).default('allowed'),
  allowedDomains: z.array(z.string()).default([]),
  deniedDomains: z.array(z.string()).default([]),
  allowLocalBinding: z.boolean().default(true),
});

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

// Settings schema version: Integer for overall Settings structure compatibility
// Incremented when Settings structure changes (e.g., adding profiles array was v1→v2)
// Used for migration logic in readSettings()
export const SUPPORTED_SCHEMA_VERSION = 2;

interface Settings {
  schemaVersion: number
  onboardingCompleted: boolean
  machineId?: string
  machineIdConfirmedByServer?: boolean
  daemonAutoStartWhenRunningHappy?: boolean
  chromeMode?: boolean
  sandboxConfig?: SandboxConfig
  serverUrl?: string
  webappUrl?: string
  /** Which agy backend engine sessions spawn with (see src/agy/engine.ts). */
  agyEngine?: 'legacy' | 'stream-json' | 'sdk' | 'acp'
  /** Idle auto-sleep delay in minutes (0 disables auto-sleep; undefined uses default 30 min). */
  idleSleepMinutes?: number
}

const defaultSettings: Settings = {
  schemaVersion: SUPPORTED_SCHEMA_VERSION,
  onboardingCompleted: false,
  sandboxConfig: undefined,
}

/**
 * Migrate settings from old schema versions to current
 * Always backwards compatible - preserves all data
 */
function migrateSettings(raw: any, fromVersion: number): any {
  let migrated = { ...raw };

  // Future migrations go here:
  // if (fromVersion < 3) { ... }

  return migrated;
}

/**
 * Daemon state persisted locally (different from API DaemonState)
 * This is written to disk by the daemon to track its local process state
 */
export interface DaemonLocallyPersistedState {
  pid: number;
  httpPort: number;
  startTime: string;
  startedWithCliVersion: string;
  lastHeartbeat?: string;
  daemonLogPath?: string;
}

export async function readSettings(): Promise<Settings> {
  if (!existsSync(configuration.settingsFile)) {
    return { ...defaultSettings }
  }

  try {
    // Read raw settings
    const content = await readFile(configuration.settingsFile, 'utf8')
    const raw = JSON.parse(content)

    // Check schema version (default to 1 if missing)
    const schemaVersion = raw.schemaVersion ?? 1;

    // Warn if schema version is newer than supported
    if (schemaVersion > SUPPORTED_SCHEMA_VERSION) {
      logger.warn(
        `⚠️ Settings schema v${schemaVersion} > supported v${SUPPORTED_SCHEMA_VERSION}. ` +
        'Update happy-cli for full functionality.'
      );
    }

    // Migrate if needed
    const migrated = migrateSettings(raw, schemaVersion);

    if (migrated.sandboxConfig !== undefined) {
      try {
        migrated.sandboxConfig = SandboxConfigSchema.parse(migrated.sandboxConfig);
      } catch (error: any) {
        logger.warn(`⚠️ Invalid sandbox config - skipping. Error: ${error.message}`);
        migrated.sandboxConfig = undefined;
      }
    }

    if (migrated.idleSleepMinutes !== undefined) {
      const value = migrated.idleSleepMinutes;
      migrated.idleSleepMinutes = typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1440
        ? value
        : undefined;
    }

    // Merge with defaults to ensure all required fields exist
    return { ...defaultSettings, ...migrated };
  } catch (error: any) {
    logger.warn(`Failed to read settings: ${error.message}`);
    // Return defaults on any error
    return { ...defaultSettings }
  }
}

export async function writeSettings(settings: Settings): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }

  // Ensure schema version is set before writing
  const settingsWithVersion = {
    ...settings,
    schemaVersion: settings.schemaVersion ?? SUPPORTED_SCHEMA_VERSION
  };

  await writeFile(configuration.settingsFile, JSON.stringify(settingsWithVersion, null, 2))
}

/**
 * Atomically update settings with multi-process safety via file locking
 * @param updater Function that takes current settings and returns updated settings
 * @returns The updated settings
 */
export async function updateSettings(
  updater: (current: Settings) => Settings | Promise<Settings>
): Promise<Settings> {
  // Timing constants
  const LOCK_RETRY_INTERVAL_MS = 100;  // How long to wait between lock attempts
  const MAX_LOCK_ATTEMPTS = 50;        // Maximum number of attempts (5 seconds total)
  const STALE_LOCK_TIMEOUT_MS = 10000; // Consider lock stale after 10 seconds

  const lockFile = configuration.settingsFile + '.lock';
  const tmpFile = configuration.settingsFile + '.tmp';
  let fileHandle;
  let attempts = 0;

  // Acquire exclusive lock with retries
  while (attempts < MAX_LOCK_ATTEMPTS) {
    try {
      // O_CREAT | O_EXCL | O_WRONLY = create exclusively, fail if exists
      fileHandle = await open(lockFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
      break;
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        // Lock file exists, wait and retry
        attempts++;
        await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_INTERVAL_MS));

        // Check for stale lock
        try {
          const stats = await stat(lockFile);
          if (Date.now() - stats.mtimeMs > STALE_LOCK_TIMEOUT_MS) {
            await unlink(lockFile).catch(() => { });
          }
        } catch { }
      } else {
        throw err;
      }
    }
  }

  if (!fileHandle) {
    throw new Error(`Failed to acquire settings lock after ${MAX_LOCK_ATTEMPTS * LOCK_RETRY_INTERVAL_MS / 1000} seconds`);
  }

  try {
    // Read current settings with defaults
    const current = await readSettings() || { ...defaultSettings };

    // Apply update
    const updated = await updater(current);

    // Ensure directory exists
    if (!existsSync(configuration.happyHomeDir)) {
      await mkdir(configuration.happyHomeDir, { recursive: true });
    }

    // Write atomically using rename
    await writeFile(tmpFile, JSON.stringify(updated, null, 2));
    await rename(tmpFile, configuration.settingsFile); // Atomic on POSIX

    return updated;
  } finally {
    // Release lock
    await fileHandle.close();
    await unlink(lockFile).catch(() => { }); // Remove lock file
  }
}

//
// Authentication
//

const credentialsSchema = z.object({
  token: z.string(),
  serverUrl: z.unknown().optional(),
  secret: z.string().base64().nullish(), // Legacy
  encryption: z.object({
    publicKey: z.string().base64(),
    machineKey: z.string().base64()
  }).nullish()
})

export type Credentials = {
  token: string,
  encryption: {
    type: 'legacy', secret: Uint8Array
  } | {
    type: 'dataKey', publicKey: Uint8Array, machineKey: Uint8Array
  }
}

/** Read the Relay binding and token from the same access.key snapshot. */
export async function readCredentialsWithRelay(): Promise<{ credentials: Credentials; serverUrl: unknown } | null> {
  if (!existsSync(configuration.privateKeyFile)) {
    return null
  }
  try {
    const { token, serverUrl, secret, encryption } = credentialsSchema.parse(JSON.parse(await readFile(configuration.privateKeyFile, 'utf8')));
    if (secret) {
      return {
        serverUrl,
        credentials: { token, encryption: { type: 'legacy', secret: new Uint8Array(Buffer.from(secret, 'base64')) } },
      };
    } else if (encryption) {
      return {
        serverUrl,
        credentials: {
          token,
          encryption: {
            type: 'dataKey',
            publicKey: new Uint8Array(Buffer.from(encryption.publicKey, 'base64')),
            machineKey: new Uint8Array(Buffer.from(encryption.machineKey, 'base64')),
          },
        },
      }
    }
  } catch {
    return null
  }
  return null
}

export async function readCredentials(): Promise<Credentials | null> {
  return (await readCredentialsWithRelay())?.credentials ?? null;
}

export async function writeCredentialsLegacy(credentials: { secret: Uint8Array, token: string }): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }
  await writeFile(configuration.privateKeyFile, JSON.stringify({
    secret: encodeBase64(credentials.secret),
    token: credentials.token,
    serverUrl: configuration.relayOverrideActive ? configuration.serverUrl : undefined
  }, null, 2));
}

export async function writeCredentialsDataKey(credentials: { publicKey: Uint8Array, machineKey: Uint8Array, token: string }): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }
  await writeFile(configuration.privateKeyFile, JSON.stringify({
    encryption: { publicKey: encodeBase64(credentials.publicKey), machineKey: encodeBase64(credentials.machineKey) },
    token: credentials.token,
    serverUrl: configuration.relayOverrideActive ? configuration.serverUrl : undefined
  }, null, 2));
}

export async function clearCredentials(): Promise<void> {
  if (configuration.relayOverrideActive) {
    await updateSettings(settings => ({ ...settings, serverUrl: configuration.serverUrl }));
  }
  if (existsSync(configuration.privateKeyFile)) {
    await unlink(configuration.privateKeyFile);
  }
}

export async function clearMachineId(): Promise<void> {
  await updateSettings(settings => ({
    ...settings,
    machineId: undefined
  }));
}

/**
 * Read daemon state from local file
 */
export async function readDaemonState(): Promise<DaemonLocallyPersistedState | null> {
  try {
    if (!existsSync(configuration.daemonStateFile)) {
      return null;
    }
    const content = await readFile(configuration.daemonStateFile, 'utf-8');
    return JSON.parse(content) as DaemonLocallyPersistedState;
  } catch (error) {
    // State corrupted somehow :(
    console.error(`[PERSISTENCE] Daemon state file corrupted: ${configuration.daemonStateFile}`, error);
    return null;
  }
}

/**
 * Write daemon state to local file (synchronously for atomic operation)
 */
export function writeDaemonState(state: DaemonLocallyPersistedState): void {
  writeFileSync(configuration.daemonStateFile, JSON.stringify(state, null, 2), 'utf-8');
}

/**
 * Clean up daemon state file and lock file
 */
export async function clearDaemonState(): Promise<void> {
  return withDaemonOwnershipGuard(configuration.daemonLockFile, false, clearOrdinaryDaemonState);
}
async function clearOrdinaryDaemonState(): Promise<void> {
  if (existsSync(configuration.daemonStateFile)) {
    await unlink(configuration.daemonStateFile);
  }
  // Also clean up lock file if it exists (for stale cleanup)
  if (existsSync(configuration.daemonLockFile)) {
    try {
      await unlink(configuration.daemonLockFile);
    } catch {
      // Lock file might be held by running daemon, ignore error
    }
  }
}

/**
 * Acquire an exclusive lock file for the daemon.
 * The lock file proves the daemon is running and prevents multiple instances.
 * Returns the file handle to hold for the daemon's lifetime, or null if locked.
 */
export async function acquireDaemonLock(
  maxAttempts: number = 5,
  delayIncrementMs: number = 200
): Promise<FileHandle | null> {
  return withDaemonOwnershipGuard(configuration.daemonLockFile, false, () => acquireOrdinaryDaemonLock(maxAttempts, delayIncrementMs));
}
async function acquireOrdinaryDaemonLock(maxAttempts: number, delayIncrementMs: number): Promise<FileHandle | null> {
  // Lock creation is atomic INCLUDING the PID payload: the PID is written to
  // a private temp file first and hard-linked into place (link fails with
  // EEXIST exactly like O_EXCL). A lock file therefore never exists in an
  // empty/partially-written state, so any lock without a live-PID payload is
  // unambiguously stale and can be reclaimed immediately.
  const tempPath = `${configuration.daemonLockFile}.${process.pid}.tmp`;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      writeFileSync(tempPath, String(process.pid));
      linkSync(tempPath, configuration.daemonLockFile);
      unlinkSync(tempPath);
      // Hold an open handle for the daemon's lifetime (released by releaseDaemonLock)
      return await open(configuration.daemonLockFile, constants.O_RDONLY);
    } catch (error: any) {
      try {
        unlinkSync(tempPath);
      } catch { }

      if (error.code === 'EEXIST') {
        // Lock file exists, check if its owner is still running
        let lockIsStale = false;
        try {
          const lockPid = readFileSync(configuration.daemonLockFile, 'utf-8').trim();
          const lockPidNumber = Number(lockPid);
          if (!lockPid || !Number.isSafeInteger(lockPidNumber) || lockPidNumber <= 0) {
            lockIsStale = true;
          } else {
            try {
              process.kill(lockPidNumber, 0); // Check if process exists
            } catch {
              lockIsStale = true;
            }
          }
        } catch {
          // Can't read the lock file — corrupted leftovers, reclaim
          lockIsStale = true;
        }

        if (lockIsStale) {
          try {
            unlinkSync(configuration.daemonLockFile);
            continue; // Retry acquisition
          } catch { }
        }
      }

      if (attempt === maxAttempts) {
        return null;
      }
      const delayMs = attempt * delayIncrementMs;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

/**
 * Release daemon lock by closing handle and deleting lock file
 */
export async function releaseDaemonLock(lockHandle: FileHandle): Promise<void> {
  try {
    await withDaemonOwnershipGuard(configuration.daemonLockFile, false, async () => {
      const held = await lockHandle.stat(), current = await stat(configuration.daemonLockFile);
      if (held.dev === current.dev && held.ino === current.ino) await unlink(configuration.daemonLockFile);
    });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  finally { await lockHandle.close(); }
}

// ─── Session persistence (survives daemon restarts) ───

const persistedCodexSleepSchema = z.object({
  threadId: z.string().min(1),
  afterSeq: z.number().int().positive(),
  relayUrl: z.string().min(1),
  archiveVersion: z.number().int().nonnegative(),
  ownerPid: z.number().int().positive(),
  ownerSavedAt: z.number().finite().positive(),
  ownerStartTicks: z.number().int().positive().optional(),
  ownerGeneration: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  dispatchGeneration: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  directoryIdentity: z.string().regex(/^\d+:\d+$/).optional(),
  resume: z.object({ permissionMode: z.string().optional(), model: z.string().optional(), effort: z.string().optional() }).strict().optional(),
  trigger: z.literal('idle').optional(),
  task: z.object({
    workspaceID: z.string().regex(/^[a-f0-9]{64}$/),
    grantID: z.string().min(1),
    userID: z.string().min(1),
  }).strict().optional(),
  phase: z.enum(['sleeping', 'ready', 'dispatching', 'confirmed']),
  dispatchStartedAt: z.number().finite().positive().optional(),
  dispatchPid: z.number().int().positive().optional(),
}).refine(sleep => sleep.archiveVersion < sleep.afterSeq
  && (sleep.phase !== 'dispatching' || sleep.dispatchStartedAt !== undefined)
  && (sleep.phase !== 'confirmed' || (sleep.dispatchStartedAt !== undefined && sleep.dispatchPid !== undefined)));

export type PersistedCodexSleep = z.infer<typeof persistedCodexSleepSchema>;

export type PersistedSession = {
  encryptionKey: string;
  encryptionVariant: 'legacy' | 'dataKey';
  seq: number;
  metadataVersion: number;
  agentStateVersion: number;
  metadata: Metadata;
  /** When this record was written. Used to reason about PID reuse across boots. */
  savedAt: number;
  /**
   * Last time the session's process was known to be running: stamped when it
   * reports in, and again when it exits. Absent on records written by older
   * versions, which fall back to `savedAt`.
   *
   * This is what expiry is measured from. `savedAt` cannot serve — it is only
   * ever written once, when the session starts, so measuring age from it
   * expires a session on its 14th birthday no matter how heavily it is used.
   */
  lastAliveAt?: number;
  /** Explicit owner handoff. Retained independently of the stopped-session cache. */
  codexSleep?: PersistedCodexSleep;
  sleepGeneration?: string;
  /** Accepted local registration, committed with the key before acknowledging a create. */
  automationRegistration?: { workerID: string; receipt: Receipt };
  /** Kernel identity captured by the daemon that spawned this specific task runner. */
  taskOwner?: { workerID: string; workspaceID: string; identity: import('happy-agent/automation').LinuxProcessIdentity };
};

type SessionsFile = {
  sessions: Record<string, PersistedSession>;
};

function processRecord(session: PersistedSession): PersistedSessionProcess | undefined {
  const metadata = session.metadata;
  const parsed = PersistedSessionProcessSchema.safeParse({ savedAt: session.savedAt, metadata: {
    machineId: metadata?.machineId, hostPid: metadata?.hostPid,
    startedBy: metadata?.startedBy, startedFromDaemon: metadata?.startedFromDaemon,
  } });
  return parsed.success ? parsed.data : undefined;
}

const SESSION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** Last time this session was known to be running (older records: when it started). */
function lastAliveAt(session: PersistedSession): number {
  return session.lastAliveAt ?? session.savedAt;
}

/**
 * Is the process that was running this session still up?
 *
 * A record written before the current boot cannot be trusted to answer this:
 * a reboot resets the PID space, so an unrelated process may now hold that PID.
 * Records from before the boot are therefore reported as not running — which is
 * true, since nothing survives a reboot.
 */
function isSessionProcessRunning(session: PersistedSession, bootTimeMs: number): boolean {
  const pid = session.metadata?.hostPid;
  if (!Number.isSafeInteger(pid) || pid! <= 0) return false;
  if (session.savedAt < bootTimeMs) return false;
  try {
    process.kill(pid!, 0);
    return true;
  } catch (error) {
    // Permission failures do not prove death. Keep the record so a resume
    // cannot lose its only warning about a possibly live detached owner.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function retainedSessions(data: SessionsFile): Record<string, PersistedSession> {
  const now = Date.now();
  const bootTimeMs = now - os.uptime() * 1000;
  const sessions: Record<string, PersistedSession> = {};
  for (const [id, session] of Object.entries(data.sessions)) {
    // Retain live credentials and explicit handoffs independently of cache age.
    if (session.codexSleep || isSessionProcessRunning(session, bootTimeMs) || now - lastAliveAt(session) < SESSION_MAX_AGE_MS) {
      sessions[id] = session;
    }
  }
  return sessions;
}

export function readPersistedSessions({ strict = false }: { strict?: boolean } = {}): Record<string, PersistedSession> {
  try {
    // Never expose objects belonging to the pinned index to callers.
    return structuredClone(retainedSessions(readSessionIndexIfPresent()));
  } catch (error) {
    if (strict) throw error;
    return {};
  }
}

// One parsed file generation, not a cache of process liveness or retention decisions.
let sessionIndex: { file: string; stamp: string; data: SessionsFile } | undefined;

function sessionsFileStamp(fd?: number): string {
  const info = fd === undefined ? statSync(configuration.sessionsFile, { bigint: true }) : fstatSync(fd, { bigint: true });
  if (!info.isFile()) throw new Error('SESSIONS_FILE_UNAVAILABLE');
  // Atomic renames change inode; ctime detects same-size rewrites with restored mtime.
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}:${info.uid}:${info.gid}:${info.nlink}`;
}

/** One pinned generation shared by key lookup and process reconciliation. */
function readSessionIndex(): SessionsFile {
  let fd: number | undefined;
  try {
    const file = configuration.sessionsFile;
    // Recheck read permission even on a cache hit and pin the generation being read.
    fd = openSync(file, 'r');
    const before = sessionsFileStamp(fd);
    if (!sessionIndex || sessionIndex.file !== file || sessionIndex.stamp !== before) {
      sessionIndex = undefined;
      const data = JSON.parse(readFileSync(fd, 'utf-8')) as SessionsFile;
      const after = sessionsFileStamp(fd);
      if (before !== after || after !== sessionsFileStamp() || !data?.sessions || typeof data.sessions !== 'object' || Array.isArray(data.sessions)
          || Object.values(data.sessions).some(value => value == null || typeof value !== 'object'
            || (Object.hasOwn(value, 'codexSleep') && !persistedCodexSleepSchema.safeParse(value.codexSleep).success))) {
        throw new Error('SESSIONS_FILE_UNAVAILABLE');
      }
      sessionIndex = { file, stamp: after, data };
    }
    return sessionIndex.data;
  } catch (error) {
    sessionIndex = undefined;
    if (fd !== undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('SESSIONS_FILE_UNAVAILABLE', { cause: error });
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readSessionIndexIfPresent(): SessionsFile {
  try {
    return readSessionIndex();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { sessions: {} };
    throw error;
  }
}

// Inspect the pinned generation in place, returning only the matching receipt.
export function readCreateRegistration(workerID: string, machineID: string, requestID: string, previous: Receipt | null, workspaceID?: string) {
  const receipt = registeredCreate(readSessionIndexIfPresent().sessions, workerID, machineID, requestID, previous, workspaceID);
  return receipt && structuredClone(receipt);
}

/** Targeted key lookup. The UI/reconnect retention policy is unchanged. */
export function readPersistedSession(sessionId: string, { strict = false }: { strict?: boolean } = {}): PersistedSession | undefined {
  try {
    const { sessions } = readSessionIndexIfPresent();
    if (!Object.hasOwn(sessions, sessionId)) return undefined;
    const session = sessions[sessionId];
    const now = Date.now(), bootTimeMs = now - os.uptime() * 1000;
    if (!session.codexSleep && !isSessionProcessRunning(session, bootTimeMs) && !(now - lastAliveAt(session) < SESSION_MAX_AGE_MS)) return undefined;
    // Do not let callers mutate the next reader's cached key or identity metadata.
    return structuredClone(session);
  } catch (error) {
    if (strict) throw error;
    return undefined;
  }
}

/** Local launch evidence only; callers must still probe PID AND process group on every use. */
export function readPersistedSessionProcess(sessionId: string): PersistedSessionProcess | undefined {
  try {
    const { sessions } = readSessionIndex();
    const archived = new SessionProcessArchive(configuration.sessionsFile + '.processes').read(sessionId);
    if (!Object.hasOwn(sessions, sessionId)) return archived;
    const current = processRecord(sessions[sessionId]);
    if (!current) return undefined;
    // A delayed old-version registry write cannot replace a newer launch binding.
    if (archived && archived.savedAt > current.savedAt) return archived;
    if (archived && archived.savedAt === current.savedAt && JSON.stringify(archived) !== JSON.stringify(current)) return undefined;
    return current;
  } catch { return undefined; }
}

/** Called before daemon startup filtering and before writes can prune old keys. */
export function archivePersistedSessionProcesses(): void {
  archiveSessionProcesses(readSessionIndexIfPresent());
}

function archiveSessionProcesses(snapshot: SessionsFile): void {
  const archive = new SessionProcessArchive(configuration.sessionsFile + '.processes');
  for (const [id, session] of Object.entries(snapshot.sessions)) {
    const record = processRecord(session);
    if (record) archive.record(id, record);
  }
}

/**
 * Record that a session's process has stopped, so its expiry is measured from
 * now rather than from whenever it started.
 */
export function markSessionStopped(sessionId: string): void {
  try {
    // The process has already exited, so expiry filtering could hide the very
    // record whose retention window needs to start now.
    if (!existsSync(configuration.sessionsFile)) return;
    const data: SessionsFile = JSON.parse(readFileSync(configuration.sessionsFile, 'utf-8'));
    const session = data.sessions?.[sessionId];
    if (!session) return;
    const now = Date.now();
    const metadata = !session.codexSleep && session.metadata?.lifecycleState === 'running'
      ? { ...session.metadata, lifecycleState: 'archived' as const, lifecycleStateSince: now }
      : session.metadata;
    persistSession(sessionId, { ...session, metadata, lastAliveAt: now });
  } catch (error) {
    logger.debug(`[PERSISTENCE] Failed to mark session ${sessionId} stopped:`, error);
  }
}

function writeSessionsFile(sessions: Record<string, PersistedSession>, durable: boolean, onPublished: () => void): void {
  const tmpFile = configuration.sessionsFile + '.tmp';
  const fd = openSync(tmpFile, 'w', 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ sessions }, null, 2), 'utf-8');
    if (durable) fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmpFile, configuration.sessionsFile);
  onPublished();
  sessionIndex = undefined;
  if (durable && process.platform !== 'win32') {
    const directory = openSync(dirname(configuration.sessionsFile), 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
}

function writeSession(sessionId: string, session: PersistedSession, durable = false, onPublished = () => {}): void {
  const snapshot = readSessionIndexIfPresent();
  archiveSessionProcesses(snapshot);
  const existing = durable ? { ...snapshot.sessions } : retainedSessions(snapshot);
  const record = processRecord(session);
  if (record) new SessionProcessArchive(configuration.sessionsFile + '.processes').record(sessionId, record);
  existing[sessionId] = session;
  // Replacing the registry also replaces every checkpoint in it. A write for
  // another session must give existing handoffs the same durability.
  writeSessionsFile(existing, durable || Object.values(existing).some(entry => entry.codexSleep !== undefined || entry.automationRegistration !== undefined), onPublished);
}

/** Handoff and dispatch require a committed record before the owner can advance. */
export function persistCodexSleepSession(sessionId: string, session: PersistedSession): void {
  let published = false;
  try {
    writeSession(sessionId, session, true, () => { published = true; });
  } catch (cause) {
    // The previous registry is untouched before rename. After rename, a
    // failed directory fsync leaves an outcome that cannot be acknowledged.
    throw Object.assign(new Error('Could not persist the Codex sleep handoff.', { cause }), {
      code: published ? 'CODEX_SLEEP_PUBLISHED_UNCONFIRMED' : 'CODEX_SLEEP_NOT_PUBLISHED',
    });
  }
}

export function persistSession(sessionId: string, session: PersistedSession): void {
  if (session.automationRegistration) return writeSession(sessionId, session);
  try {
    writeSession(sessionId, session);
  } catch (error) {
    logger.debug(`[PERSISTENCE] Failed to persist session ${sessionId}:`, error);
  }
}
