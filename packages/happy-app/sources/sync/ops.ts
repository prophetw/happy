/**
 * Session operations for remote procedure calls
 * Provides strictly typed functions for all session-related RPC operations
 */

import { apiSocket } from './apiSocket';
import type { NewSessionAgentType } from './persistence';
import { normalizeSpawnSessionResult } from './spawnSessionResult';
import type { SpawnSessionResult } from './spawnSessionResult';
import { sync } from './sync';
import { storage } from './storage';
import type { AgentQuestionAnswer, MachineMetadata, SessionAgentModesPatch } from './storageTypes';
import { markAgentModePushPending, clearAgentModePushPending, type AgentModeField } from './agentModesPending';
import {
    isRigMetadata,
    isRigMetadataV1,
    rigCanAbort,
    rigCanReadFiles,
    rigCanSearchFiles,
    rigCanUseShell,
    rigCanWriteFiles,
    rigHasRpcMethod,
} from './rig';
import { rigComposerSetMode } from './rigComposer';
import type { HappyAgentSpawnTarget } from './happyAgentSpawn';
import { encodeBase64 } from '@/encryption/base64';
import { readTestloopDotsMetadata } from './testloopDots';
import { isSleepingSession } from './sessionArchive';
import { normalizeActivityTimestamp } from '@slopus/happy-wire';

export type { SessionAgentModesPatch };

// Strict type definitions for all operations

// Permission operation types
interface SessionPermissionRequest {
    id: string;
    approved: boolean;
    reason?: string;
    mode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';
    allowTools?: string[];
    updatedInput?: Record<string, unknown>;
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort';
}

/**
 * Reply to an agent-to-user communication. Separate from the permission channel
 * on purpose: nothing here approves or denies an action, it carries information
 * the agent asked for. `kind` mirrors the request so the agent can route the
 * reply once other kinds of communication exist.
 */
interface SessionCommunicationReply {
    id: string;
    kind: string;
    status: 'answered' | 'cancelled';
    answers?: Record<string, AgentQuestionAnswer>;
}

// Mode change operation types
interface SessionModeChangeRequest {
    to: 'remote' | 'local';
}

interface SessionGoalActionRequest {
    action: 'clear' | 'stop' | 'edit';
    objective?: string;
}

// Bash operation types
interface SessionBashRequest {
    command: string;
    cwd?: string;
    timeout?: number;
}

interface SessionBashResponse {
    success: boolean;
    stdout: string;
    stderr: string;
    exitCode: number;
    error?: string;
}

// Read file operation types
interface SessionReadFileRequest {
    path: string;
}

interface SessionReadFileResponse {
    success: boolean;
    content?: string; // base64 encoded
    error?: string;
}

// Write file operation types
interface SessionWriteFileRequest {
    path: string;
    content: string; // base64 encoded
    expectedHash?: string | null;
}

interface SessionWriteFileResponse {
    success: boolean;
    hash?: string;
    error?: string;
}

// List directory operation types
interface SessionListDirectoryRequest {
    path: string;
}

interface DirectoryEntry {
    name: string;
    type: 'file' | 'directory' | 'other';
    size?: number;
    modified?: number;
}

interface SessionListDirectoryResponse {
    success: boolean;
    entries?: DirectoryEntry[];
    error?: string;
}

// Directory tree operation types
interface SessionGetDirectoryTreeRequest {
    path: string;
    maxDepth: number;
}

interface TreeNode {
    name: string;
    path: string;
    type: 'file' | 'directory';
    size?: number;
    modified?: number;
    children?: TreeNode[];
}

interface SessionGetDirectoryTreeResponse {
    success: boolean;
    tree?: TreeNode;
    error?: string;
}

// Ripgrep operation types
interface SessionRipgrepRequest {
    args: string[];
    cwd?: string;
}

interface SessionRipgrepResponse {
    success: boolean;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    error?: string;
}

// Kill session operation types
interface SessionKillRequest {
    // No parameters needed
}

interface SessionKillResponse {
    success: boolean;
    message: string;
}

// Response types for spawn session
export type { SpawnSessionResult };
export { normalizeSpawnSessionResult };

// Options for spawning a session
export interface SpawnSessionOptions {
    machineId: string;
    directory: string;
    approvedNewDirectoryCreation?: boolean;
    token?: string;
    agent?: NewSessionAgentType;
    permissionMode?: string;
    modelMode?: string;
    effortLevel?: string;
    /** Stable idempotency key required by Rig's machine RPC. */
    clientRequestId?: string;
    /** Rig-native provider/model selection. */
    providerId?: string;
    modelId?: string;
    effort?: string;
    /** Catalog destination for Happy Agent's native project/workspace spawn. */
    happyAgentTarget?: HappyAgentSpawnTarget;
    /**
     * If set, the daemon spawns the agent with `--resume <id>` so the new
     * Happy session attaches to a pre-existing on-disk Claude conversation
     * file. Used by the session fork / duplicate flow.
     */
    resumeClaudeSessionId?: string;
    /**
     * If set, the daemon spawns Codex with `--resume <id>` so the new Happy
     * session attaches to an app-server thread created by fork / duplicate.
     */
    resumeCodexThreadId?: string;
    /** Happy session id this fork was branched from (lineage). */
    parentSessionId?: string;
    /** Happy message id used as the rewind point (only set for "duplicate"). */
    forkedFromMessageId?: string;
    /** Marks the spawned session as a hidden side chat of `parentSessionId`. */
    isSideChat?: boolean;
}

// Options for forking a Claude session on a machine
export interface ClaudeForkSessionOptions {
    machineId: string;
    /** Working directory of the source session — used to derive the Claude project dir. */
    directory: string;
    /** Source Claude session UUID (Session.metadata.claudeSessionId on the parent). */
    claudeSessionId: string;
}

export type ClaudeForkSessionResult =
    | { type: 'success'; newClaudeSessionId: string }
    | { type: 'error'; errorMessage: string };

export interface ClaudeRewindPoint {
    uuid: string;
    text: string;
    timestamp: number;
}

export type ClaudeListRewindPointsResult =
    | { type: 'success'; points: ClaudeRewindPoint[] }
    | { type: 'error'; errorMessage: string };

export interface CodexForkThreadOptions {
    machineId: string;
    /** Working directory of the source session, passed to Codex thread/fork. */
    directory: string;
    /** Source Codex app-server thread id (Session.metadata.codexThreadId). */
    codexThreadId: string;
}

export type CodexForkThreadResult =
    | { type: 'success'; newCodexThreadId: string }
    | { type: 'error'; errorMessage: string };

export interface CodexRewindPoint {
    itemId: string;
    text: string;
    timestamp: number;
}

export type CodexListRewindPointsResult =
    | { type: 'success'; points: CodexRewindPoint[] }
    | { type: 'error'; errorMessage: string };

export interface ResumeSessionOptions {
    machineId: string;
    sessionId: string;
}

// Exported session operation functions

export async function machineSetIdleSleepMinutes(
    machineId: string,
    minutes: number,
): Promise<{ success: boolean; idleSleepMinutes?: number; error?: string }> {
    try {
        const result = await apiSocket.machineRPC<{ success: boolean; idleSleepMinutes: number }, { minutes: number }>(
            machineId,
            'set-idle-sleep-minutes',
            { minutes },
        );
        return { success: Boolean(result?.success), idleSleepMinutes: result?.idleSleepMinutes };
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Failed to update idle sleep setting',
        };
    }
}

/**
 * Spawn a new remote session on a specific machine
 */
export async function machineSpawnNewSession(options: SpawnSessionOptions): Promise<SpawnSessionResult> {

    const { machineId, directory, approvedNewDirectoryCreation = false, token, agent, permissionMode, modelMode, effortLevel, clientRequestId, providerId, modelId, effort, happyAgentTarget, resumeClaudeSessionId, resumeCodexThreadId, parentSessionId, forkedFromMessageId, isSideChat } = options;

    try {
        if (agent === 'rig' && !clientRequestId) {
            throw new Error('Rig session creation requires a client request ID');
        }
        if (happyAgentTarget && agent !== 'rig') {
            throw new Error('Happy Agent catalog targets require the Happy Agent harness');
        }
        type DirectorySpawnRequest = {
            type: 'spawn-in-directory'
            directory: string
            approvedNewDirectoryCreation?: boolean,
            token?: string,
            agent?: NewSessionAgentType,
            permissionMode?: string,
            modelMode?: string,
            effortLevel?: string,
            clientRequestId?: string,
            providerId?: string,
            modelId?: string,
            effort?: string,
            resumeClaudeSessionId?: string,
            resumeCodexThreadId?: string,
            parentSessionId?: string,
            forkedFromMessageId?: string,
            isSideChat?: boolean,
        };
        type HappyAgentSpawnRequest = {
            type: 'happy-agent-spawn';
            clientRequestId: string;
            target: HappyAgentSpawnTarget;
            agentConfiguration: {
                type: 'happy-agent';
                permissionMode?: string;
                providerId?: string;
                modelId?: string;
                effort?: string;
            };
        };
        type SpawnRequest = DirectorySpawnRequest | HappyAgentSpawnRequest;
        const request: SpawnRequest = agent === 'rig' && happyAgentTarget
            ? {
                type: 'happy-agent-spawn',
                clientRequestId: clientRequestId!,
                target: happyAgentTarget,
                agentConfiguration: {
                    type: 'happy-agent',
                    ...(permissionMode ? { permissionMode } : {}),
                    ...(providerId ? { providerId } : {}),
                    ...(modelId ? { modelId } : {}),
                    ...((effort ?? effortLevel) ? { effort: effort ?? effortLevel } : {}),
                },
            }
            : agent === 'rig'
            ? {
                type: 'spawn-in-directory',
                agent: 'rig',
                directory,
                approvedNewDirectoryCreation,
                ...(clientRequestId ? { clientRequestId } : {}),
                ...(permissionMode ? { permissionMode } : {}),
                ...(providerId ? { providerId } : {}),
                ...(modelId ? { modelId } : {}),
                ...((effort ?? effortLevel) ? { effort: effort ?? effortLevel } : {}),
            }
            : { type: 'spawn-in-directory', directory, approvedNewDirectoryCreation, token, agent, permissionMode, modelMode, effortLevel, resumeClaudeSessionId, resumeCodexThreadId, parentSessionId, forkedFromMessageId, isSideChat };
        const result = await apiSocket.machineRPC<SpawnSessionResult, SpawnRequest>(
            machineId,
            'spawn-happy-session',
            request,
        );
        return normalizeSpawnSessionResult(result);
    } catch (error) {
        // Handle RPC errors
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to spawn session'
        };
    }
}

/**
 * Copy the source session's Claude JSONL on the daemon machine and return
 * the new Claude session UUID. Caller then spawns a fresh Happy session
 * with `resumeClaudeSessionId` set to that UUID to attach a new Happy
 * session row to the copied conversation.
 */
export async function claudeForkSession(options: ClaudeForkSessionOptions): Promise<ClaudeForkSessionResult> {
    const { machineId, directory, claudeSessionId } = options;
    try {
        const result = await apiSocket.machineRPC<ClaudeForkSessionResult, {
            directory: string;
            claudeSessionId: string;
        }>(
            machineId,
            'claude-fork-session',
            { directory, claudeSessionId },
        );
        return result;
    } catch (error) {
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to fork session',
        };
    }
}

/**
 * Read the on-disk Claude JSONL on the daemon machine and return user-text
 * messages with their underlying claudeUuid + timestamp. Disk is the
 * source of truth for the rewind picker — server-side envelopes miss
 * claudeUuid for any user message that travelled via the legacy
 * `sentFrom: 'web'` path.
 */
export async function claudeListRewindPoints(
    options: ClaudeForkSessionOptions,
): Promise<ClaudeListRewindPointsResult> {
    const { machineId, directory, claudeSessionId } = options;
    try {
        const result = await apiSocket.machineRPC<ClaudeListRewindPointsResult, {
            directory: string;
            claudeSessionId: string;
        }>(
            machineId,
            'claude-list-rewind-points',
            { directory, claudeSessionId },
        );
        return result;
    } catch (error) {
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to list rewind points',
        };
    }
}

export type NativeSession = {
    /** Native Claude session UUID or Codex thread ID. */
    sessionId: string;
    /** Working directory the conversation belongs to (from JSONL rows). */
    cwd: string;
    gitBranch: string | null;
    firstUserMessage: string | null;
    summary: string | null;
    /** Last activity in milliseconds. */
    timestamp: number;
};

export type NativeClaudeSession = NativeSession;
export type NativeCodexSession = NativeSession;

export type ClaudeListNativeSessionsResult =
    | { type: 'success'; sessions: NativeClaudeSession[] }
    | { type: 'error'; errorMessage: string };

export type CodexListNativeSessionsResult =
    | { type: 'success'; sessions: NativeCodexSession[] }
    | { type: 'error'; errorMessage: string };

/**
 * List the machine's native Claude conversations straight from the on-disk
 * JSONL files — including ones that never went through Happy. Omit
 * `directory` to list every project on the machine; pass one to scope the
 * listing like Claude Code's own /resume does.
 */
export async function claudeListNativeSessions(
    options: { machineId: string; directory?: string },
): Promise<ClaudeListNativeSessionsResult> {
    const { machineId, directory } = options;
    try {
        const result = await apiSocket.machineRPC<ClaudeListNativeSessionsResult, { directory?: string }>(
            machineId,
            'claude-list-native-sessions',
            { directory },
        );
        return result;
    } catch (error) {
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to list native sessions',
        };
    }
}

/**
 * Spawn a fresh Happy session that mounts a native Claude conversation:
 * `directory` must be the conversation's own cwd and `claudeSessionId` the
 * UUID of its JSONL. The daemon replays the JSONL history into the new
 * Happy session and starts claude with `--resume`, so the full
 * conversation is visible and continuable from the app.
 */
export async function resumeNativeClaudeSession(options: {
    machineId: string;
    directory: string;
    claudeSessionId: string;
}): Promise<SpawnSessionResult> {
    const { machineId, directory, claudeSessionId } = options;

    const spawnResult = await machineSpawnNewSession({
        machineId,
        directory,
        agent: 'claude',
        approvedNewDirectoryCreation: false,
        resumeClaudeSessionId: claudeSessionId,
    });

    if (spawnResult.type === 'success') {
        try {
            await sync.refreshSessions();
        } catch {
            // Refresh is best-effort; broadcast sync will still hydrate.
        }
    }

    return spawnResult;
}

export async function codexListNativeSessions(
    options: { machineId: string; directory?: string },
): Promise<CodexListNativeSessionsResult> {
    try {
        const result = await apiSocket.machineRPC<CodexListNativeSessionsResult | { error: string }, { directory?: string }>(
            options.machineId,
            'codex-list-native-sessions',
            { directory: options.directory },
        );
        return 'error' in result ? { type: 'error', errorMessage: result.error } : result;
    } catch (error) {
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to list native Codex sessions',
        };
    }
}

/** Attach a fresh Happy session to the stored Codex thread and backfill its history. */
export async function resumeNativeCodexSession(options: {
    machineId: string;
    directory: string;
    codexThreadId: string;
}): Promise<SpawnSessionResult> {
    const spawnResult = await machineSpawnNewSession({
        machineId: options.machineId,
        directory: options.directory,
        agent: 'codex',
        approvedNewDirectoryCreation: false,
        resumeCodexThreadId: options.codexThreadId,
    });

    if (spawnResult.type === 'success') {
        try {
            await sync.refreshSessions();
        } catch {
            // Refresh is best-effort; broadcast sync will still hydrate.
        }
    }

    return spawnResult;
}

/**
 * Same as claudeForkSession, but truncates the copied JSONL right after the
 * line with `cutAfterUuid` (keeping the chosen message as the last entry,
 * dropping every line after — including the agent's response). Use this
 * for "rewind to message N and try again" flows. Daemon hard-fails if the
 * UUID isn't present in the source — never silently produces a
 * non-truncated copy.
 */
export async function claudeDuplicateSession(
    options: ClaudeForkSessionOptions & { cutAfterUuid: string },
): Promise<ClaudeForkSessionResult> {
    const { machineId, directory, claudeSessionId, cutAfterUuid } = options;
    try {
        const result = await apiSocket.machineRPC<ClaudeForkSessionResult, {
            directory: string;
            claudeSessionId: string;
            cutAfterUuid: string;
        }>(
            machineId,
            'claude-duplicate-session',
            { directory, claudeSessionId, cutAfterUuid },
        );
        return result;
    } catch (error) {
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to duplicate session',
        };
    }
}

export async function codexForkThread(options: CodexForkThreadOptions): Promise<CodexForkThreadResult> {
    const { machineId, directory, codexThreadId } = options;
    try {
        const result = await apiSocket.machineRPC<CodexForkThreadResult, {
            directory: string;
            codexThreadId: string;
        }>(
            machineId,
            'codex-fork-thread',
            { directory, codexThreadId },
        );
        return result;
    } catch (error) {
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to fork Codex thread',
        };
    }
}

export async function codexDuplicateThread(
    options: CodexForkThreadOptions & { cutAfterItemId: string },
): Promise<CodexForkThreadResult> {
    const { machineId, directory, codexThreadId, cutAfterItemId } = options;
    try {
        const result = await apiSocket.machineRPC<CodexForkThreadResult, {
            directory: string;
            codexThreadId: string;
            cutAfterItemId: string;
        }>(
            machineId,
            'codex-duplicate-thread',
            { directory, codexThreadId, cutAfterItemId },
        );
        return result;
    } catch (error) {
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to duplicate Codex thread',
        };
    }
}

export async function codexListRewindPoints(
    options: CodexForkThreadOptions,
): Promise<CodexListRewindPointsResult> {
    const { machineId, directory, codexThreadId } = options;
    try {
        const result = await apiSocket.machineRPC<CodexListRewindPointsResult, {
            directory: string;
            codexThreadId: string;
        }>(
            machineId,
            'codex-list-rewind-points',
            { directory, codexThreadId },
        );
        return result;
    } catch (error) {
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to list Codex rewind points',
        };
    }
}

/**
 * Everything the daemon needs to revive a session it has no memory of. The
 * daemon cannot build this itself: reconnecting requires the per-session data
 * key, and ~/.happy/access.key only holds the account *public* key, so a
 * session the daemon did not create is undecryptable to it. The client is the
 * only party holding the account secret, so it ships the key and the already
 * decrypted metadata over the machine RPC — which is end-to-end encrypted with
 * the machine key (apiSocket.machineRPC), the same key the daemon already has.
 */
type ResumeFallbackPayload = {
    metadata: unknown;
    metadataVersion: number;
    agentStateVersion: number;
    seq: number;
    encryptionKey: string;
    encryptionVariant: 'dataKey';
};

/**
 * `fallback: undefined` disappears in JSON, so a client that cannot build one
 * is indistinguishable on the wire from a client too old to know about it.
 * The reason is always sent: the daemon puts it in the error message, which is
 * the only place a user can see why an untracked session refused to resume.
 */
function buildResumeFallback(sessionId: string, machineId: string): { fallback?: ResumeFallbackPayload; reason: string } {
    const session = storage.getState().sessions[sessionId];
    if (!session || !session.metadata) {
        return { reason: 'client-has-no-session-row' };
    }
    // Only the session's owning machine may receive its data key.
    if (session.metadata.machineId !== machineId) {
        return { reason: 'client-session-machine-mismatch' };
    }
    // Legacy sessions encrypt with the account master secret; that never
    // leaves this device, so they stay resumable only while tracked.
    const dataKey = sync.encryption.getSessionDataKey(sessionId);
    if (!dataKey) {
        return { reason: 'client-has-no-data-key' };
    }
    return {
        reason: 'ok',
        fallback: {
            metadata: session.metadata,
            metadataVersion: session.metadataVersion,
            agentStateVersion: session.agentStateVersion,
            seq: session.seq,
            encryptionKey: encodeBase64(dataKey),
            encryptionVariant: 'dataKey',
        },
    };
}

export async function machineResumeSession(options: ResumeSessionOptions & { model?: string; permissionMode?: string }): Promise<SpawnSessionResult> {
    const { machineId, sessionId, model, permissionMode } = options;

    try {
        const { fallback, reason } = buildResumeFallback(sessionId, machineId);
        const sessionSleep = storage.getState().sessions[sessionId]?.metadata?.sleep;
        const manualSleep = sessionSleep?.manual === true ? true : undefined;
        const nativeContinuity = sessionSleep?.nativeContinuity;
        const result = await apiSocket.machineRPC<SpawnSessionResult | { error: string }, {
            sessionId: string;
            model?: string;
            permissionMode?: string;
            fallback?: unknown;
            fallbackReason?: string;
            manualSleep?: boolean;
            nativeContinuity?: 'native' | 'fresh-context';
        }>(
            machineId,
            'resume-happy-session',
            { sessionId, model, permissionMode, fallback, fallbackReason: reason, manualSleep, nativeContinuity },
        );
        if ('error' in result) {
            return { type: 'error', errorMessage: result.error };
        }
        return result;
    } catch (error) {
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to resume session',
        };
    }
}

/**
 * Permanently remove a machine from the server. Sessions spawned by the
 * machine are preserved; only the Machine row and its AccessKeys are deleted.
 */
export async function machineDelete(machineId: string): Promise<{ success: boolean; message?: string }> {
    try {
        const response = await apiSocket.request(`/v1/machines/${machineId}`, {
            method: 'DELETE'
        });
        if (response.ok) {
            return { success: true };
        }
        const error = await response.text();
        return { success: false, message: error || 'Failed to delete machine' };
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Ask the daemon that started a session to stop it, by SIGTERM to the process
 * it is tracking.
 *
 * This is the only stop that reaches a session which has only just been
 * spawned. `sessionKill` talks to the session's own RPC handler, which does not
 * exist until that process is up and has registered it, and it needs the
 * session's encryption key, which arrives with the sessions list — so for the
 * first seconds of a session's life it fails on both counts. The daemon's
 * socket, by contrast, is the one we just spawned through.
 */
export async function machineStopSession(
    machineId: string,
    sessionId: string,
): Promise<{ success: boolean; message?: string }> {
    try {
        const result = await apiSocket.machineRPC<{ message: string }, { sessionId: string }>(
            machineId,
            'stop-session',
            { sessionId },
        );
        return { success: true, message: result?.message };
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : 'Failed to stop session',
        };
    }
}

/**
 * Stop the daemon on a specific machine
 */
export async function machineStopDaemon(machineId: string): Promise<{ message: string }> {
    const result = await apiSocket.machineRPC<{ message: string }, {}>(
        machineId,
        'stop-daemon',
        {}
    );
    return result;
}

/**
 * Execute a bash command on a specific machine
 */
export async function machineBash(
    machineId: string,
    command: string,
    cwd: string
): Promise<{
    success: boolean;
    stdout: string;
    stderr: string;
    exitCode: number;
}> {
    try {
        const result = await apiSocket.machineRPC<{
            success: boolean;
            stdout: string;
            stderr: string;
            exitCode: number;
        }, {
            command: string;
            cwd: string;
        }>(
            machineId,
            'bash',
            { command, cwd }
        );
        return result;
    } catch (error) {
        return {
            success: false,
            stdout: '',
            stderr: error instanceof Error ? error.message : 'Unknown error',
            exitCode: -1
        };
    }
}

/** Browse the selected computer before a session has been created. */
export async function machineListDirectory(machineId: string, path: string): Promise<SessionListDirectoryResponse> {
    try {
        return await apiSocket.machineRPC<SessionListDirectoryResponse, SessionListDirectoryRequest>(
            machineId,
            'listDirectory',
            { path },
        );
    } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Failed to list directory' };
    }
}

/**
 * Update machine metadata with optimistic concurrency control and automatic retry
 */
export async function machineUpdateMetadata(
    machineId: string,
    metadata: MachineMetadata,
    expectedVersion: number,
    maxRetries: number = 3
): Promise<{ version: number; metadata: string }> {
    let currentVersion = expectedVersion;
    let currentMetadata = { ...metadata };
    let retryCount = 0;

    const machineEncryption = sync.encryption.getMachineEncryption(machineId);
    if (!machineEncryption) {
        throw new Error(`Machine encryption not found for ${machineId}`);
    }

    while (retryCount < maxRetries) {
        const encryptedMetadata = await machineEncryption.encryptRaw(currentMetadata);

        const result = await apiSocket.emitWithAck<{
            result: 'success' | 'version-mismatch' | 'error';
            version?: number;
            metadata?: string;
            message?: string;
        }>('machine-update-metadata', {
            machineId,
            metadata: encryptedMetadata,
            expectedVersion: currentVersion
        });

        if (result.result === 'success') {
            return {
                version: result.version!,
                metadata: result.metadata!
            };
        } else if (result.result === 'version-mismatch') {
            // Get the latest version and metadata from the response
            currentVersion = result.version!;
            const latestMetadata = await machineEncryption.decryptRaw(result.metadata!) as MachineMetadata;

            // Merge our changes with the latest metadata
            // Preserve the displayName we're trying to set, but use latest values for other fields
            currentMetadata = {
                ...latestMetadata,
                displayName: metadata.displayName // Keep our intended displayName change
            };

            retryCount++;

            // If we've exhausted retries, throw error
            if (retryCount >= maxRetries) {
                throw new Error(`Failed to update after ${maxRetries} retries due to version conflicts`);
            }

            // Otherwise, loop will retry with updated version and merged metadata
        } else {
            throw new Error(result.message || 'Failed to update machine metadata');
        }
    }

    throw new Error('Unexpected error in machineUpdateMetadata');
}

/**
 * Persist per-session mode picks into synced session metadata with optimistic
 * concurrency and automatic retry. On version conflict the latest metadata is
 * taken from the server via the schema-free raw decrypt, so fields this app
 * version doesn't know about survive the read-modify-write.
 */
async function sessionUpdateAgentModesMetadata(
    sessionId: string,
    patch: SessionAgentModesPatch,
    maxRetries: number = 3
): Promise<void> {
    const encryption = sync.encryption.getSessionEncryption(sessionId);
    const session = storage.getState().sessions[sessionId];
    if (!encryption || !session?.metadata) {
        throw new Error(`Session ${sessionId} is not ready for metadata updates`);
    }

    // Defensive copy: retries drop fields from the patch (see below)
    let pendingPatch: SessionAgentModesPatch = { ...patch };
    let currentVersion = session.metadataVersion;
    let currentMetadata: Record<string, unknown> = { ...session.metadata, ...pendingPatch };

    for (let attempt = 0; attempt < maxRetries; attempt++) {
        const encrypted = await encryption.encryptRaw(currentMetadata);
        const result = await apiSocket.emitWithAck<{
            result: 'success' | 'version-mismatch' | 'error';
            version?: number;
            metadata?: string;
        }>('update-metadata', {
            sid: sessionId,
            metadata: encrypted,
            expectedVersion: currentVersion
        });

        if (result.result === 'success') {
            return;
        }
        if (result.result === 'version-mismatch') {
            currentVersion = result.version!;
            const latest = await encryption.decryptRaw(result.metadata!);
            if (!latest) {
                throw new Error('Failed to decrypt latest session metadata');
            }
            // A newer local action (another pick, an abort clearing modes) may
            // have changed the mirror since this push started — that action
            // owns the field now, and blindly replaying the original patch
            // would resurrect a pick the user already cleared.
            const liveSession = storage.getState().sessions[sessionId];
            for (const field of Object.keys(pendingPatch) as (keyof SessionAgentModesPatch)[]) {
                if ((liveSession?.[field] ?? null) !== (pendingPatch[field] ?? null)) {
                    delete pendingPatch[field];
                }
            }
            if (Object.keys(pendingPatch).length === 0) {
                return;
            }
            currentMetadata = { ...latest, ...pendingPatch };
            continue;
        }
        throw new Error('Failed to update session metadata');
    }

    throw new Error(`Failed to update session metadata after ${maxRetries} retries due to version conflicts`);
}

/** Versioned encrypted read-modify-write for session metadata. */
async function sessionUpdateMetadata(
    sessionId: string,
    apply: (metadata: Record<string, unknown>) => Record<string, unknown>,
    maxRetries: number = 3,
    options?: { skipIfUnchanged?: boolean },
): Promise<void> {
    const encryption = sync.encryption.getSessionEncryption(sessionId);
    const session = storage.getState().sessions[sessionId];
    if (!encryption || !session?.metadata) {
        throw new Error(`Session ${sessionId} is not ready for metadata updates`);
    }

    let currentVersion = session.metadataVersion;
    const baseMetadata = options?.skipIfUnchanged
        ? session.metadata as unknown as Record<string, unknown>
        : { ...session.metadata };
    let currentMetadata = apply(baseMetadata);
    if (options?.skipIfUnchanged && currentMetadata === baseMetadata) {
        return;
    }
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        const encrypted = await encryption.encryptRaw(currentMetadata);
        const result = await apiSocket.emitWithAck<{
            result: 'success' | 'version-mismatch' | 'error';
            version?: number;
            metadata?: string;
        }>('update-metadata', {
            sid: sessionId,
            metadata: encrypted,
            expectedVersion: currentVersion
        });
        if (result.result === 'success') {
            return;
        }
        if (result.result !== 'version-mismatch') {
            throw new Error('Failed to update session metadata');
        }
        currentVersion = result.version!;
        const latest = await encryption.decryptRaw(result.metadata!);
        if (!latest) {
            throw new Error('Failed to decrypt latest session metadata');
        }
        currentMetadata = apply(latest);
        if (options?.skipIfUnchanged && currentMetadata === latest) {
            return;
        }
    }

    throw new Error(`Failed to update session metadata after ${maxRetries} retries due to version conflicts`);
}

const pendingMeaningfulMessageWrites = new Map<string, number>();

/** Monotonically publishes a server-verified meaningful chat timestamp across devices. */
export async function sessionUpdateLastMeaningfulMessageAt(
    sessionId: string,
    timestamp: number,
    maxRetries: number = 3,
): Promise<void> {
    const next = normalizeActivityTimestamp(timestamp);
    if (next === undefined) return;
    const session = storage.getState().sessions[sessionId];
    const current = normalizeActivityTimestamp(session?.metadata?.lastMeaningfulMessageAt) ?? 0;
    const inFlight = pendingMeaningfulMessageWrites.get(sessionId) ?? 0;
    if (next <= current || next <= inFlight) return;
    pendingMeaningfulMessageWrites.set(sessionId, next);
    try {
        await sessionUpdateMetadata(sessionId, metadata => {
            const latest = normalizeActivityTimestamp(metadata.lastMeaningfulMessageAt) ?? 0;
            const target = Math.max(next, pendingMeaningfulMessageWrites.get(sessionId) ?? 0);
            if (target <= latest) return metadata;
            return { ...metadata, lastMeaningfulMessageAt: target };
        }, maxRetries, { skipIfUnchanged: true });
    } finally {
        if (pendingMeaningfulMessageWrites.get(sessionId) === next) {
            pendingMeaningfulMessageWrites.delete(sessionId);
        }
    }
}

/**
 * Keep a Dot's session title and header duty in step with a rename the host
 * already accepted. The host ledger remains the source of truth; this mirror
 * only prevents the sidebar and Dot header from keeping stale text.
 */
export async function sessionUpdateDotIdentity(
    sessionId: string,
    name: string | undefined,
    instruction: string,
    maxRetries: number = 3
): Promise<void> {
    await sessionUpdateMetadata(sessionId, metadata => {
        const summary = metadata.summary && typeof metadata.summary === 'object' && !Array.isArray(metadata.summary)
            ? metadata.summary as Record<string, unknown> : {};
        const binding = metadata.testloopDots && typeof metadata.testloopDots === 'object' && !Array.isArray(metadata.testloopDots)
            ? metadata.testloopDots as Record<string, unknown> : {};
        return {
            ...metadata,
            ...(name === undefined ? {} : { summary: { ...summary, text: name, updatedAt: Date.now() } }),
            testloopDots: { ...binding, instruction },
        };
    }, maxRetries);
}

/**
 * Mirror a host-accepted Dot deletion without killing or physically deleting
 * its Happy conversation. Both the server active flag and the lifecycle
 * predicate are required; either missing half is safe to retry.
 */
export async function sessionArchiveTestloopDot(
    sessionId: string,
    dotId: string,
    maxRetries: number = 3,
): Promise<void> {
    const session = storage.getState().sessions[sessionId];
    const binding = readTestloopDotsMetadata(session?.metadata);
    if (binding?.kind !== 'dot' || binding.dotId !== dotId) {
        throw new Error('Dot session binding changed before archive');
    }
    if (session?.active === false && session.metadata?.lifecycleState === 'archived') return;

    if (session?.active !== false) {
        const result = await sessionArchive(sessionId);
        if (!result.success) throw new Error(result.message || 'Failed to archive Dot session');
    }
    await sessionUpdateMetadata(sessionId, metadata => {
        const latestBinding = readTestloopDotsMetadata(metadata);
        if (latestBinding?.kind !== 'dot' || latestBinding.dotId !== dotId) {
            throw new Error('Dot session binding changed during archive');
        }
        const lifecycleStateSince = metadata.lifecycleState === 'archived' && typeof metadata.lifecycleStateSince === 'number'
            ? metadata.lifecycleStateSince : Date.now();
        return { ...metadata, lifecycleState: 'archived', lifecycleStateSince };
    }, maxRetries);
}

function collectBoundDotWorkspaceSessions(workspaceSessionId: string, workspaceId: string) {
    const sessions = storage.getState().sessions;
    const ws = sessions[workspaceSessionId];
    const wsBinding = readTestloopDotsMetadata(ws?.metadata);
    if (!ws || wsBinding?.kind !== 'workspace' || wsBinding.workspaceId !== workspaceId) {
        throw new Error('工作台绑定已变化，请刷新后再操作。');
    }
    const dotSessions = Object.values(sessions).filter((item) => {
        const meta = readTestloopDotsMetadata(item.metadata);
        return meta?.kind === 'dot' && meta.workspaceId === workspaceId && meta.workspaceSessionId === workspaceSessionId;
    });
    return { ws, dotSessions };
}

/** Archive a historical Dots workspace and its linked Dot sessions (keeps cloud history, reversible across re-login). */
export async function sessionArchiveDotsWorkspace(
    workspaceSessionId: string,
    workspaceId: string,
): Promise<{ archivedCount: number }> {
    const { ws, dotSessions } = collectBoundDotWorkspaceSessions(workspaceSessionId, workspaceId);
    const targets = [...dotSessions, ws];
    let archivedCount = 0;
    for (const target of targets) {
        if (target.active) {
            const res = await sessionArchive(target.id);
            if (!res.success) throw new Error(res.message || '归档失败');
        }
        await sessionUpdateMetadata(target.id, metadata => {
            const binding = readTestloopDotsMetadata(metadata);
            if (!binding || binding.workspaceId !== workspaceId) {
                throw new Error('工作台绑定已变化');
            }
            const lifecycleStateSince = metadata.lifecycleState === 'archived' && typeof metadata.lifecycleStateSince === 'number'
                ? metadata.lifecycleStateSince : Date.now();
            return { ...metadata, lifecycleState: 'archived', lifecycleStateSince };
        });
        archivedCount++;
    }
    return { archivedCount };
}

/** Restore a previously archived Dots workspace and its linked Dot sessions back into the active sidebar list. */
export async function sessionRestoreDotsWorkspace(
    workspaceSessionId: string,
    workspaceId: string,
): Promise<{ restoredCount: number }> {
    const { ws, dotSessions } = collectBoundDotWorkspaceSessions(workspaceSessionId, workspaceId);
    const targets = [ws, ...dotSessions];
    let restoredCount = 0;
    for (const target of targets) {
        await sessionUpdateMetadata(target.id, metadata => {
            const binding = readTestloopDotsMetadata(metadata);
            if (!binding || binding.workspaceId !== workspaceId) {
                throw new Error('工作台绑定已变化');
            }
            if (metadata.lifecycleState !== 'archived' && metadata.lifecycleState !== 'archiveRequested') return metadata;
            const next = { ...metadata };
            delete next.lifecycleState;
            delete next.lifecycleStateSince;
            return next;
        });
        restoredCount++;
    }
    return { restoredCount };
}

/**
 * Permanently delete an offline historical Dots workspace and its linked Dot sessions from the server.
 * Refuses active workspaces. Caller must present explicit confirmation describing irreversible impact.
 */
export async function sessionDeleteDotsWorkspace(
    workspaceSessionId: string,
    workspaceId: string,
): Promise<{ deletedCount: number }> {
    const { ws, dotSessions } = collectBoundDotWorkspaceSessions(workspaceSessionId, workspaceId);
    if (ws.active || dotSessions.some(item => item.active)) {
        throw new Error('该工作台或关联助理当前处于活跃状态，已拒绝永久删除。请先停止对应设备或仅使用归档。');
    }
    const targets = [...dotSessions, ws];
    let deletedCount = 0;
    for (const target of targets) {
        const res = await apiSocket.request(`/v1/sessions/${target.id}`, { method: 'DELETE' });
        if (!res.ok && res.status !== 404) {
            const text = await res.text().catch(() => '');
            throw new Error(text || `删除失败（HTTP ${res.status}）`);
        }
        storage.getState().deleteSession(target.id);
        deletedCount++;
    }
    return { deletedCount };
}

/**
 * Apply a per-session model / effort pick: updates local state immediately for
 * a snappy UI and pushes the pick into synced session metadata so other
 * devices receive it through the update-session broadcast. Never throws — a
 * failed push leaves the optimistic local value, and the next inbound
 * metadata update reconciles the UI.
 */
export function sessionSetAgentModes(sessionId: string, patch: SessionAgentModesPatch): void {
    const state = storage.getState();
    const session = state.sessions[sessionId];

    // Happy Agent sessions carry their pickers inside the synced composer
    // draft, so the pick is written there as part of the whole draft.
    if (isRigMetadataV1(session?.metadata)) {
        rigComposerSetMode(sessionId, patch);
        return;
    }

    // Only touch fields that actually change — clearing modes on a session
    // with no picks (e.g. every abort) must not cost a metadata round-trip.
    // A pick counts as changed when it differs from the local mirror OR from
    // synced metadata: a local-only value (e.g. the EnterPlanMode auto-switch
    // writes the mirror without metadata) must still be pushed when the user
    // picks it explicitly, or other devices never see it.
    const isChanged = (value: string | null, field: keyof SessionAgentModesPatch): boolean => {
        const mirror = session?.[field] ?? null;
        const metaRaw = session?.metadata?.[field];
        const meta = metaRaw === undefined ? null : (metaRaw ?? null);
        return value !== mirror || value !== meta;
    };
    const changed: SessionAgentModesPatch = {};
    if (patch.permissionMode !== undefined && isChanged(patch.permissionMode, 'permissionMode')) {
        changed.permissionMode = patch.permissionMode;
    }
    if (patch.modelMode !== undefined && isChanged(patch.modelMode, 'modelMode')) {
        changed.modelMode = patch.modelMode;
    }
    if (patch.effortLevel !== undefined && isChanged(patch.effortLevel, 'effortLevel')) {
        changed.effortLevel = patch.effortLevel;
    }
    if (Object.keys(changed).length === 0) {
        return;
    }

    state.updateSessionAgentModes(sessionId, changed);

    // While the push is in flight, inbound updates still carry the OLD
    // metadata; mark the fields pending so applySessions keeps the fresher
    // local mirror instead of bouncing the pick back.
    const changedFields = Object.keys(changed) as AgentModeField[];
    markAgentModePushPending(sessionId, changedFields);
    sessionUpdateAgentModesMetadata(sessionId, changed)
        .catch((error) => {
            console.error(`Failed to sync agent modes for session ${sessionId}`, error);
        })
        .finally(() => {
            clearAgentModePushPending(sessionId, changedFields);
        });
}

/**
 * Abort the current session operation
 */
export async function sessionAbort(sessionId: string): Promise<void> {
    const metadata = storage.getState().sessions[sessionId]?.metadata;
    if (!rigCanAbort(metadata)) {
        throw new Error('Abort is not available for this session');
    }
    // A hosted stop can be acknowledged before the final envelopes arrive.
    // Capture the turn now so a slow acknowledgement cannot stop its successor.
    const state = metadata?.testloopDots?.kind === 'dot' ? storage.getState().sessionMessages[sessionId]?.reducerState : undefined;
    const turn = state?.runningToolMessageIds.size ? state.latestTurn?.turn : undefined;
    const reply = await apiSocket.sessionRPC<{ success?: boolean }, { reason?: string }>(sessionId, 'abort', isRigMetadata(metadata) ? {} : {
        reason: `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.`
    });
    if (reply?.success && turn && state?.latestTurn?.turn === turn && state.runningToolMessageIds.size
        && storage.getState().sessionMessages[sessionId]?.reducerState === state) {
        storage.getState().applyMessages(sessionId, [{
            id: 'local-abort:' + turn, turn, createdAt: Date.now(), localId: null, isSidechain: false,
            role: 'event', content: { type: 'ready', status: 'cancelled' },
        }]);
    }
}

/**
 * Puts a picture already uploaded to the session's attachment store onto the
 * bot behind a Happy Agent session. The agent downloads it by ref the way it
 * downloads a picture attached to a message, so nothing else travels here.
 */
export async function sessionSetAvatar(
    sessionId: string,
    picture: { ref: string; size: number; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' },
): Promise<void> {
    const response = await apiSocket.sessionRPC<{ success?: boolean; error?: string }, typeof picture>(
        sessionId,
        'setAvatar',
        picture,
    );
    if (response?.success !== true) {
        throw new Error(response?.error ?? 'The picture could not be set.');
    }
}

/**
 * Allow a permission request
 */
export async function sessionAllow(sessionId: string, id: string, mode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan', allowedTools?: string[], decision?: 'approved' | 'approved_for_session', updatedInput?: Record<string, unknown>): Promise<void> {
    const request: SessionPermissionRequest = { id, approved: true, mode, allowTools: allowedTools, decision, updatedInput };
    await apiSocket.sessionRPC(sessionId, 'permission', request);
}

/**
 * Answer a question the agent asked. The reply carries back the same `kind` the
 * agent published, so the agent can route it without guessing.
 */
export async function sessionAnswerQuestion(
    sessionId: string,
    id: string,
    answers: Record<string, AgentQuestionAnswer>,
    kind: string = 'form',
): Promise<void> {
    const reply: SessionCommunicationReply = { id, kind, status: 'answered', answers };
    await apiSocket.sessionRPC(sessionId, 'communication', reply);
}

/**
 * Dismiss a communication without answering it.
 */
export async function sessionCancelCommunication(
    sessionId: string,
    id: string,
    kind: string = 'form',
): Promise<void> {
    const reply: SessionCommunicationReply = { id, kind, status: 'cancelled' };
    await apiSocket.sessionRPC(sessionId, 'communication', reply);
}

/**
 * Deny a permission request
 */
export async function sessionDeny(sessionId: string, id: string, mode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan', allowedTools?: string[], decision?: 'denied' | 'abort'): Promise<void> {
    const request: SessionPermissionRequest = { id, approved: false, mode, allowTools: allowedTools, decision };
    await apiSocket.sessionRPC(sessionId, 'permission', request);
}

/**
 * Request mode change for a session
 */
export async function sessionSwitch(sessionId: string, to: 'remote' | 'local'): Promise<boolean> {
    const request: SessionModeChangeRequest = { to };
    const response = await apiSocket.sessionRPC<boolean, SessionModeChangeRequest>(
        sessionId,
        'switch',
        request,
    );
    return response;
}

/**
 * Request an agent-owned goal action.
 */
export async function sessionGoalAction(
    sessionId: string,
    action: SessionGoalActionRequest['action'],
    objective?: string,
): Promise<void> {
    await apiSocket.sessionRPC(sessionId, 'goal-action', {
        action,
        ...(objective !== undefined ? { objective } : {}),
    } satisfies SessionGoalActionRequest);
}

/**
 * Execute a bash command in the session
 */
export async function sessionBash(sessionId: string, request: SessionBashRequest): Promise<SessionBashResponse> {
    try {
        const metadata = storage.getState().sessions[sessionId]?.metadata;
        if (!rigCanUseShell(metadata)) {
            throw new Error('Shell access is not available for this session');
        }
        const response = await apiSocket.sessionRPC<SessionBashResponse, SessionBashRequest>(
            sessionId,
            'bash',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            stdout: '',
            stderr: error instanceof Error ? error.message : 'Unknown error',
            exitCode: -1,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Read a file from the session
 */
export async function sessionReadFile(sessionId: string, path: string): Promise<SessionReadFileResponse> {
    try {
        const metadata = storage.getState().sessions[sessionId]?.metadata;
        if (!rigCanReadFiles(metadata)) {
            throw new Error('File reading is not available for this session');
        }
        const request: SessionReadFileRequest = { path };
        const response = await apiSocket.sessionRPC<SessionReadFileResponse, SessionReadFileRequest>(
            sessionId,
            'readFile',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Write a file to the session
 */
export async function sessionWriteFile(
    sessionId: string,
    path: string,
    content: string,
    expectedHash?: string | null
): Promise<SessionWriteFileResponse> {
    try {
        const metadata = storage.getState().sessions[sessionId]?.metadata;
        if (!rigCanWriteFiles(metadata)) {
            throw new Error('File writing is not available for this session');
        }
        const request: SessionWriteFileRequest = { path, content, expectedHash };
        const response = await apiSocket.sessionRPC<SessionWriteFileResponse, SessionWriteFileRequest>(
            sessionId,
            'writeFile',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * List directory contents in the session
 */
export async function sessionListDirectory(sessionId: string, path: string): Promise<SessionListDirectoryResponse> {
    try {
        const metadata = storage.getState().sessions[sessionId]?.metadata;
        if (isRigMetadata(metadata) && !rigHasRpcMethod(metadata, 'listDirectory')) {
            throw new Error('Directory listing is not advertised by this Rig session');
        }
        const request: SessionListDirectoryRequest = { path };
        const response = await apiSocket.sessionRPC<SessionListDirectoryResponse, SessionListDirectoryRequest>(
            sessionId,
            'listDirectory',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Get directory tree from the session
 */
export async function sessionGetDirectoryTree(
    sessionId: string,
    path: string,
    maxDepth: number
): Promise<SessionGetDirectoryTreeResponse> {
    try {
        const metadata = storage.getState().sessions[sessionId]?.metadata;
        if (isRigMetadata(metadata) && !rigHasRpcMethod(metadata, 'getDirectoryTree')) {
            throw new Error('Directory tree is not advertised by this Rig session');
        }
        const request: SessionGetDirectoryTreeRequest = { path, maxDepth };
        const response = await apiSocket.sessionRPC<SessionGetDirectoryTreeResponse, SessionGetDirectoryTreeRequest>(
            sessionId,
            'getDirectoryTree',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Run ripgrep in the session
 */
export async function sessionRipgrep(
    sessionId: string,
    args: string[],
    cwd?: string
): Promise<SessionRipgrepResponse> {
    try {
        const metadata = storage.getState().sessions[sessionId]?.metadata;
        if (!rigCanSearchFiles(metadata)) {
            throw new Error('File search is not available for this session');
        }
        const request: SessionRipgrepRequest = { args, cwd };
        const response = await apiSocket.sessionRPC<SessionRipgrepResponse, SessionRipgrepRequest>(
            sessionId,
            'ripgrep',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

export interface SessionSleepResponse {
    success: boolean;
    status?: 'sleeping' | 'already-sleeping';
    afterSeq?: number;
    pid?: number;
    forced?: boolean;
    interrupted?: boolean;
    block?: string;
    reason?: string;
    processBlock?: {
        reason: string;
        process?: { pid: number; name: string };
    };
    message?: string;
}

export interface SessionSleepOptions {
    force?: boolean;
    interrupted?: boolean;
    timeoutMs?: number;
}

export interface MachineManualSleepResult {
    success: boolean;
    releaseState: 'released' | 'releasing' | 'failed';
    alreadyExited?: boolean;
    pid?: number;
    errorCode?: string;
    message?: string;
}

function withRpcTimeout<T>(promise: Promise<T>, timeoutMs: number | undefined, timeoutValue: T): Promise<T> {
    if (!timeoutMs || timeoutMs <= 0) return promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
        promise.finally(() => {
            if (timer !== undefined) clearTimeout(timer);
        }),
        new Promise<T>((resolve) => {
            timer = setTimeout(() => resolve(timeoutValue), timeoutMs);
        }),
    ]);
}

/**
 * Safely hibernate an idle session through its runner's real sleep handoff,
 * or cooperatively request confirmed manual sleep when `options.force` is true.
 */
export async function sessionSleep(
    sessionId: string,
    options?: SessionSleepOptions,
): Promise<SessionSleepResponse> {
    try {
        const payload: { force?: boolean; interrupted?: boolean } = options?.force
            ? { force: true, ...(options.interrupted ? { interrupted: true } : {}) }
            : {};
        const rpc = apiSocket.sessionRPC<SessionSleepResponse, { force?: boolean; interrupted?: boolean }>(
            sessionId,
            'sleepSession',
            payload,
        );
        const response = await withRpcTimeout<SessionSleepResponse | null>(
            rpc,
            options?.timeoutMs,
            {
                success: false,
                reason: 'unknown',
                message: '等待会话响应超时。',
            },
        );
        if (!response || typeof response.success !== 'boolean') {
            return {
                success: false,
                reason: 'unknown',
                message: '未收到有效的休眠回执，请稍后重试。',
            };
        }
        return response;
    } catch (error) {
        const raw = error instanceof Error ? error.message : 'Unknown error';
        const unsupported = /method not found|not registered|unsupported|no handler/i.test(raw);
        return {
            success: false,
            reason: unsupported ? 'unsupported' : 'unknown',
            message: unsupported
                ? '当前会话运行的 CLI 版本尚不支持手动休眠，请升级或重启会话后再试。'
                : raw,
        };
    }
}

/**
 * Ask the host daemon to boundedly stop and verify exit of a verified session
 * process for confirmed manual sleep. Falls back to `stop-session` on older
 * daemons that do not expose `manual-sleep-session`.
 */
export async function machineManualSleepSession(
    machineId: string,
    sessionId: string,
    timeoutMs: number = 10_000,
): Promise<MachineManualSleepResult> {
    try {
        const rpc = apiSocket.machineRPC<MachineManualSleepResult, { sessionId: string }>(
            machineId,
            'manual-sleep-session',
            { sessionId },
        );
        const response = await withRpcTimeout<MachineManualSleepResult>(
            rpc,
            timeoutMs,
            {
                success: true,
                releaseState: 'releasing',
                errorCode: 'timeout',
                message: '等待宿主机确认进程退出超时，可稍后重试释放。',
            },
        );
        if (!response || typeof response.releaseState !== 'string') {
            return {
                success: false,
                releaseState: 'failed',
                errorCode: 'invalid-response',
                message: '宿主机未返回有效的释放回执。',
            };
        }
        return response;
    } catch (error) {
        const raw = error instanceof Error ? error.message : 'Unknown error';
        if (/method not found|not registered|unsupported|no handler/i.test(raw)) {
            const stopped = await machineStopSession(machineId, sessionId);
            if (stopped.success) {
                return {
                    success: true,
                    releaseState: 'released',
                    message: stopped.message || 'Session stopped.',
                };
            }
            if (/not found/i.test(stopped.message ?? '')) {
                return {
                    success: true,
                    releaseState: 'released',
                    alreadyExited: true,
                    message: 'Session process is not running.',
                };
            }
            return {
                success: false,
                releaseState: 'failed',
                errorCode: 'stop-failed',
                message: stopped.message || '未能停止目标会话进程。',
            };
        }
        return {
            success: false,
            releaseState: 'failed',
            errorCode: 'rpc-error',
            message: raw,
        };
    }
}

/**
 * Persist manual sleep intent and release progress in encrypted Relay session
 * metadata before or after bounded host resource release.
 */
export async function sessionUpdateManualSleepMetadata(
    sessionId: string,
    patch: {
        sleepingAt?: number;
        releaseState: 'released' | 'releasing' | 'pending-offline' | 'failed';
        nativeContinuity?: 'native' | 'fresh-context';
        interrupted?: boolean;
        releaseError?: string;
    },
): Promise<void> {
    const now = patch.sleepingAt ?? Date.now();
    await sessionUpdateMetadata(sessionId, current => {
        const existingSleep = (current.sleep && typeof current.sleep === 'object' && !Array.isArray(current.sleep))
            ? current.sleep as Record<string, unknown>
            : { applicable: false, reason: 'disabled' };
        const sanitizedError = typeof patch.releaseError === 'string'
            ? patch.releaseError.replace(/[\r\n]+/g, ' ').trim().slice(0, 180) || undefined
            : undefined;
        return {
            ...current,
            lifecycleState: 'sleeping',
            lifecycleStateSince: current.lifecycleState === 'sleeping' && typeof current.lifecycleStateSince === 'number'
                ? current.lifecycleStateSince
                : now,
            sleep: {
                ...existingSleep,
                manual: true,
                sleepingAt: typeof existingSleep.sleepingAt === 'number' ? existingSleep.sleepingAt : now,
                releaseState: patch.releaseState,
                nativeContinuity: patch.nativeContinuity ?? existingSleep.nativeContinuity,
                interrupted: patch.interrupted !== undefined ? (patch.interrupted || undefined) : existingSleep.interrupted,
                releaseError: sanitizedError,
                block: undefined,
                blockedSince: undefined,
                processBlock: undefined,
                retryAt: undefined,
                idleSince: undefined,
                dueAt: undefined,
            },
        };
    });
}

/**
 * Mark a session inactive (`active: false`) on Relay without incrementing
 * `archiveVersion` or mutating its `sleeping` lifecycle metadata.
 */
export async function sessionDeactivateOnly(
    sessionId: string,
): Promise<{ success: boolean; message?: string }> {
    try {
        const response = await apiSocket.request(`/v1/sessions/${sessionId}/archive`, {
            method: 'POST',
            headers: { 'x-happy-deactivate-only': '1' },
        });
        if (!response.ok) {
            return { success: false, message: `Server error: ${response.status}` };
        }
        return { success: true };
    } catch (error) {
        return { success: false, message: error instanceof Error ? error.message : 'Unknown error' };
    }
}

/**
 * Kill the session process immediately
 */
export async function sessionKill(sessionId: string): Promise<SessionKillResponse> {
    try {
        const response = await apiSocket.sessionRPC<SessionKillResponse, {}>(
            sessionId,
            'killSession',
            {}
        );
        return response;
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Archive a session by deactivating it on the server.
 * Use this when the CLI process is already dead and sessionKill can't reach it.
 */
export async function sessionArchive(
    sessionId: string,
    options?: { wasSleeping?: boolean },
): Promise<{ success: boolean; message?: string }> {
    const metadata = storage.getState().sessions[sessionId]?.metadata;
    if (metadata?.bot) {
        return { success: false, message: 'Connect to the bot’s machine to archive it.' };
    }
    try {
        const response = await apiSocket.request(`/v1/sessions/${sessionId}/archive`, {
            method: 'POST'
        });
        if (!response.ok) {
            return { success: false, message: `Server error: ${response.status}` };
        }
        if (options?.wasSleeping || isSleepingSession(metadata)) {
            await sessionUpdateMetadata(sessionId, current => ({
                ...current,
                lifecycleState: 'archived',
                lifecycleStateSince: current.lifecycleState === 'archived' && typeof current.lifecycleStateSince === 'number'
                    ? current.lifecycleStateSince : Date.now(),
            }));
        }
        return { success: true };
    } catch (error) {
        return { success: false, message: error instanceof Error ? error.message : 'Unknown error' };
    }
}

/**
 * Permanently delete a session from the server
 * This will remove the session and all its associated data (messages, usage reports, access keys)
 * The session should be inactive/archived before deletion
 */
export async function sessionDelete(sessionId: string): Promise<{ success: boolean; message?: string }> {
    const metadata = storage.getState().sessions[sessionId]?.metadata;
    if (readTestloopDotsMetadata(metadata)) {
        return { success: false, message: 'Manage this Dot or workspace from Dots. Its Happy session and history must be preserved.' };
    }
    if (metadata?.bot) {
        return { success: false, message: 'A bot keeps one continuous conversation. Archive the bot instead.' };
    }
    try {
        const response = await apiSocket.request(`/v1/sessions/${sessionId}`, {
            method: 'DELETE'
        });
        
        if (response.ok) {
            const result = await response.json();
            return { success: true };
        } else {
            const error = await response.text();
            return {
                success: false,
                message: error || 'Failed to delete session'
            };
        }
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

type ClaudeForkSource = {
    kind?: 'claude';
    sessionId: string;
    machineId: string;
    directory: string;
    claudeSessionId: string;
};

type CodexForkSource = {
    kind: 'codex';
    sessionId: string;
    machineId: string;
    directory: string;
    codexThreadId: string;
};

// Forking source description used by forkAndSpawn.
export type ForkSource = ClaudeForkSource | CodexForkSource;

type ForkOptions = {
    cutAfterUuid?: string;
    cutAfterItemId?: string;
    forkedFromMessageId?: string;
    /** Marks the forked child as a hidden side chat (kept out of the session list). */
    isSideChat?: boolean;
};

/**
 * Two-step orchestrator for the session fork / duplicate flow:
 *   1. Ask the daemon to copy (and optionally truncate) the source Claude
 *      JSONL — returns a fresh Claude session UUID.
 *   2. Spawn a new Happy session on the same machine with
 *      `resumeClaudeSessionId` set to that UUID so `claude --resume` picks
 *      up the copied conversation.
 *
 * Lineage (parentSessionId, forkedFromMessageId) rides through the spawn
 * RPC into env vars, then into the new Happy session's metadata at start
 * — so the parent link survives without any server-side schema change.
 */
export async function forkAndSpawn(
    source: ForkSource,
    opts: ForkOptions = {},
): Promise<SpawnSessionResult> {
    if (source.kind === 'codex') {
        const forkResult = opts.cutAfterItemId
            ? await codexDuplicateThread({
                machineId: source.machineId,
                directory: source.directory,
                codexThreadId: source.codexThreadId,
                cutAfterItemId: opts.cutAfterItemId,
            })
            : await codexForkThread({
                machineId: source.machineId,
                directory: source.directory,
                codexThreadId: source.codexThreadId,
            });

        if (forkResult.type !== 'success') {
            return { type: 'error', errorMessage: forkResult.errorMessage };
        }

        const spawnResult = await machineSpawnNewSession({
            machineId: source.machineId,
            directory: source.directory,
            agent: 'codex',
            approvedNewDirectoryCreation: false,
            resumeCodexThreadId: forkResult.newCodexThreadId,
            parentSessionId: source.sessionId,
            forkedFromMessageId: opts.forkedFromMessageId,
            isSideChat: opts.isSideChat,
        });

        if (spawnResult.type === 'success') {
            try {
                await sync.refreshSessions();
            } catch {
                // Refresh is best-effort; broadcast sync will still hydrate.
            }
        }

        return spawnResult;
    }

    const forkResult = opts.cutAfterUuid
        ? await claudeDuplicateSession({
            machineId: source.machineId,
            directory: source.directory,
            claudeSessionId: source.claudeSessionId,
            cutAfterUuid: opts.cutAfterUuid,
        })
        : await claudeForkSession({
            machineId: source.machineId,
            directory: source.directory,
            claudeSessionId: source.claudeSessionId,
        });

    if (forkResult.type !== 'success') {
        return { type: 'error', errorMessage: forkResult.errorMessage };
    }

    const spawnResult = await machineSpawnNewSession({
        machineId: source.machineId,
        directory: source.directory,
        agent: 'claude',
        approvedNewDirectoryCreation: false,
        resumeClaudeSessionId: forkResult.newClaudeSessionId,
        parentSessionId: source.sessionId,
        forkedFromMessageId: opts.forkedFromMessageId,
        isSideChat: opts.isSideChat,
    });

    // Pull the newly-created session row into local sync state before we
    // hand control back to the caller — otherwise router.replace into the
    // new session id races the broadcast and the app screams
    // "Session X not found" until the next sync tick lands.
    if (spawnResult.type === 'success') {
        try {
            await sync.refreshSessions();
        } catch {
            // Refresh is best-effort; the broadcast will still hydrate the
            // session shortly even if this fetch flaked.
        }
    }

    return spawnResult;
}

/**
 * Create a "side chat" for a session: a forked child that inherits the
 * parent's full context but is provably isolated (writes only to its own
 * transcript, never back into the parent) and is flagged `isSideChat` so it
 * stays out of the top-level session list. Rendered only inside the parent's
 * sidebar panel. Reuses the fork/spawn machinery; the only difference from a
 * normal fork is the `isSideChat` marker.
 */
export async function spawnSideChat(source: ForkSource): Promise<SpawnSessionResult> {
    return forkAndSpawn(source, { isSideChat: true });
}

// Export types for external use
export type {
    SessionBashRequest,
    SessionBashResponse,
    SessionReadFileResponse,
    SessionWriteFileResponse,
    SessionListDirectoryResponse,
    DirectoryEntry,
    SessionGetDirectoryTreeResponse,
    TreeNode,
    SessionRipgrepResponse,
    SessionKillResponse
};
