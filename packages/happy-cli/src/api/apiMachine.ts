import { relayTransportUrl } from '@/relay/localTransport';
/**
 * WebSocket client for machine/daemon communication with Happy server
 * Similar to ApiSessionClient but for machine-scoped connections
 */

import { io, Socket } from 'socket.io-client';
import { getServerSocketEndpoint } from '@slopus/happy-wire/serverUrl';
import { MODEL_PROVIDERS_MACHINE_RPC, WORKSPACE_KEEP_CREATE_RPC, WORKSPACE_OWNER_MACHINE_RPC } from '@slopus/happy-wire';
import { createWorkspaceOwnerRpc } from './workspaceOwnerRpc';
import { z } from 'zod';
import { logger } from '@/ui/logger';
import { configuration } from '@/configuration';
import { AsyncLock } from '@/utils/lock';
import { updateSettings, type Credentials } from '@/persistence';
import { normalizeIdleSleepMinutes } from '@/daemon/sessionSleepPolicy';
import { RelaySwitchController, type RelayTarget } from '@/relay/relaySwitch';
import { relayRequest, probeRelay, prepareRelayPersistence, waitRelaySocket, wrapRelayKey, publishRelaySnapshot, withRelayLock } from '@/relay/relayConnection';
import { MachineMetadata, DaemonState, Machine, Update, UpdateMachineBody } from './types';
import { registerCommonHandlers, SpawnSessionOptions, SpawnSessionResult } from '../modules/common/registerCommonHandlers';
import { encodeBase64, decodeBase64, encrypt, decrypt } from './encryption';
import { backoff } from '@/utils/time';
import { RpcHandlerManager } from './rpc/RpcHandlerManager';
import { measureWorkerSync } from 'happy-agent/automation';
import { detectCLIAvailability, CLIAvailability, type DispatchExecutables } from '@/utils/detectCLI';
import { clearExecutorAuthCache, extractBinaryPathFromStatKey, isExecutorOfficiallyAuthenticated } from '@/utils/executorAuthProbe';
import { readDynamicProviderCatalogOverrides, resolveProviderRuntimeEnvPath } from '@/daemon/providerRuntimeEnv';
import { detectResumeSupport, type ResumeSupport } from '@/resume/localHappyAgentAuth';
import { discoverClaudeModels } from '@/claude/utils/discoverModels';
import { discoverCodexModels } from '@/codex/discoverModels';
import { discoverAgyModels } from '@/agyStream/discoverModels';
import {
    releaseReconnectCapabilityMonitor,
    retainReconnectCapabilityMonitor,
    shouldReconnect,
} from '@/utils/lidState';
import { getProjectPath } from '@/claude/utils/path';
import { listNativeClaudeSessions } from '@/claude/utils/claudeListNativeSessions';
import {
    forkSession as claudeForkSession,
    forkAndTruncateSession as claudeForkAndTruncateSession,
    listClaudeRewindPoints,
    ForkTruncateUuidNotFoundError,
    ForkSourceMissingError,
} from '@/claude/utils/claudeSessionFork';
import { CodexAppServerClient } from '@/codex/codexAppServerClient';
import { listNativeCodexSessions } from '@/codex/codexListNativeSessions';
import {
    CodexForkRewindPointNotFoundError,
    forkCodexThread,
    listCodexRewindPoints,
} from '@/codex/codexThreadFork';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ServerToDaemonEvents {
    update: (data: Update) => void;
    'rpc-request': (data: { method: string, params: string }, callback: (response: string) => void) => void;
    'rpc-registered': (data: { method: string }) => void;
    'rpc-unregistered': (data: { method: string }) => void;
    'rpc-error': (data: { type: string, error: string }) => void;
    auth: (data: { success: boolean, user: string }) => void;
    error: (data: { message: string }) => void;
}

interface DaemonToServerEvents {
    'update-metadata': (data: { sid: string; metadata: string; expectedVersion: number },
        callback: (response: { result: string }) => void) => void;
    'machine-alive': (data: {
        machineId: string;
        time: number;
    }) => void;

    'machine-update-metadata': (data: {
        machineId: string;
        metadata: string; // Encrypted MachineMetadata
        expectedVersion: number
    }, cb: (answer: {
        result: 'error'
    } | {
        result: 'version-mismatch'
        version: number,
        metadata: string
    } | {
        result: 'success',
        version: number,
        metadata: string
    }) => void) => void;

    'machine-update-state': (data: {
        machineId: string;
        daemonState: string; // Encrypted DaemonState
        expectedVersion: number
    }, cb: (answer: {
        result: 'error'
    } | {
        result: 'version-mismatch'
        version: number,
        daemonState: string
    } | {
        result: 'success',
        version: number,
        daemonState: string
    }) => void) => void;

    'rpc-register': (data: { method: string }) => void;
    'rpc-unregister': (data: { method: string }) => void;
    'rpc-call': (data: { method: string, params: any }, callback: (response: {
        ok: boolean
        result?: any
        error?: string
    }) => void) => void;
}

/**
 * Session state supplied by the client so the daemon can resume a session it
 * never tracked (started before this daemon, or on a daemon that has since
 * restarted). The daemon cannot reconstruct this on its own: reattaching needs
 * the per-session data key, and the daemon only holds the account public key.
 * The payload arrives over the machine-encrypted RPC channel.
 */
export const ResumeFallbackSchema = z.object({
    metadata: z.object({
        path: z.string().min(1),
        machineId: z.string().min(1),
        flavor: z.string().nullish(),
        claudeSessionId: z.string().optional(),
        codexThreadId: z.string().optional(),
        codebuddySessionId: z.string().optional(),
    }).passthrough(),
    metadataVersion: z.number().int().nonnegative(),
    agentStateVersion: z.number().int().nonnegative(),
    seq: z.number().int().nonnegative(),
    encryptionKey: z.string().base64().length(44)
        .refine(key => decodeBase64(key).length === 32),
    encryptionVariant: z.literal('dataKey'),
});

export type ResumeFallback = z.infer<typeof ResumeFallbackSchema>;

export type ResumeSessionOptions = {
    model?: string;
    permissionMode?: string;
    fallback?: ResumeFallback;
    fallbackReason?: string;
    manualSleep?: boolean;
    nativeContinuity?: 'native' | 'fresh-context';
};

export type ManualSleepSessionResult = {
    success: boolean;
    releaseState: 'released' | 'releasing' | 'failed';
    alreadyExited?: boolean;
    pid?: number;
    errorCode?: string;
    message: string;
};

type MachineRpcHandlers = {
    automationControl?: (input: unknown) => Promise<unknown>;
    modelProviders?: (input: unknown) => Promise<unknown>;
    wakeSleepingCodex?: (sessionId: string) => void;
    manualSleepSession?: (sessionId: string) => Promise<ManualSleepSessionResult>;
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
    resumeSession?: (sessionId: string, options?: ResumeSessionOptions) => Promise<SpawnSessionResult>;
    stopSession: (sessionId: string) => boolean;
    requestShutdown: () => void;
}

function requireNonEmptyString(value: unknown, name: string): string {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`${name} is required`);
    }
    return value;
}

async function withCodexAppServerClient<T>(handler: (client: CodexAppServerClient) => Promise<T>): Promise<T> {
    const client = new CodexAppServerClient();
    await client.connect();
    try {
        return await handler(client);
    } finally {
        await client.disconnect();
    }
}

type AutomationMetadata = MachineMetadata & {
    unavailable?: { agent: string; reason: 'not_installed' | 'authentication' | 'refresh' }[];
};

export class ApiMachineClient {
    async probeUnusedSession(serverUrl: string, id: string, key: Uint8Array, hold: boolean) {
        if (this.serverUrl !== serverUrl || !this.socket?.connected) return;
        const params = encodeBase64(encrypt(key, 'dataKey', { unused: hold ? 'hold' : 'probe' }));
        const reply = await this.socket.timeout(5_000).emitWithAck('rpc-call', { method: id + ':sleepSession', params });
        if (!reply.ok || typeof reply.result !== 'string' || this.serverUrl !== serverUrl) return;
        return decrypt(key, 'dataKey', decodeBase64(reply.result)) as import('@/daemon/registerSleepSessionHandler').SleepSessionResponse | null;
    }

    async updateSessionMetadata(serverUrl: string, sid: string, metadata: string, expectedVersion: number): Promise<boolean> {
        if (this.serverUrl !== serverUrl || !this.socket?.connected) return false;
        const result = await this.socket.timeout(5_000).emitWithAck('update-metadata', { sid, metadata, expectedVersion });
        return result?.result === 'success';
    }

    private serverUrl = configuration.serverUrl;
    private relayGeneration = 0;
    private metadataLock = new AsyncLock();
    private daemonStateLock = new AsyncLock();
    private relaySwitch: RelaySwitchController | null = null;
    private socket!: Socket<ServerToDaemonEvents, DaemonToServerEvents>;
    private keepAliveInterval: NodeJS.Timeout | null = null;
    private lastKnownCLIAvailability: CLIAvailability | null = null;
    private lastKnownResumeSupport: ResumeSupport | null = null;
    private lastProviderEnvKey = '';
    /**
     * dsh model catalog probe lifecycle: 'pending' means a probe should run at
     * the next keep-alive that sees dsh installed, 'in-flight' suppresses
     * concurrent probes, 'done' means this daemon already tried (success or
     * not) and will not retry until dsh availability drops and comes back.
     */
    private dshModelsProbe: 'pending' | 'in-flight' | 'done' = 'pending';
    // Relay metadata can be stale across restarts. Keep only this process's
    // successful probes for dispatch, independently of Relay publication.
    private readonly dispatchProbes = new Map<keyof DispatchExecutables, {
        binary?: string;
        next: number;
        startedAt: number;
        pending?: Promise<void>;
        catalog?: Partial<AutomationMetadata>;
    }>();
    private rpcHandlerManager: RpcHandlerManager;
    private workspaceOwnerVersion: 1 | undefined;
    private resumeSessionHandler: ((sessionId: string, options?: ResumeSessionOptions) => Promise<SpawnSessionResult>) | null = null;
    private reconnectInterval: NodeJS.Timeout | null = null;
    private reconnectTimeout: NodeJS.Timeout | null = null;
    private reconnectCapabilityHeld = false;
    private shutdownRequested = false;
    private discoveryGeneration = 0;

    constructor(
        private token: string,
        private machine: Machine,
        relayCredential?: Credentials,
        private readonly verifyRelayTarget?: (target: RelayTarget) => Promise<void>,
        private readonly codexDispatchDefault?: string,
    ) {
        // Initialize RPC handler manager
        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.machine.id,
            encryptionKey: this.machine.encryptionKey,
            encryptionVariant: this.machine.encryptionVariant,
            logger: (msg, data) => logger.debug(msg, data)
        });

        // null = unrestricted: the daemon serves the whole machine, and its
        // process.cwd() is an accident of where it was started, not a workspace.
        registerCommonHandlers(this.rpcHandlerManager, null);
        // The encrypted reply proves this machine is reachable even if the app missed machine-activity.
        this.rpcHandlerManager.registerHandler('machine-presence', async () => ({ online: true }));
        this.rpcHandlerManager.registerHandler('set-idle-sleep-minutes', async (params: any) => {
            const minutes = normalizeIdleSleepMinutes(params?.minutes);
            if (minutes === undefined) {
                throw new Error('idleSleepMinutes must be an integer between 0 and 1440');
            }
            await updateSettings(current => ({ ...current, idleSleepMinutes: minutes }));
            await this.updateDaemonState(state => ({
                ...(state ?? { status: 'running' }),
                idleSleepMinutes: minutes,
            })).catch(error => logger.debug('[API MACHINE] Failed to publish idleSleepMinutes in daemonState:', error));
            return { success: true, idleSleepMinutes: minutes };
        });
        if (relayCredential) {
            this.relaySwitch = new RelaySwitchController(target => this.prepareRelaySwitch(target, relayCredential));
            this.rpcHandlerManager.registerHandler('relay-switch', input => this.relaySwitch!.handle(input));
            const workspaceOwnerRpc = createWorkspaceOwnerRpc({
                url: process.env.HAPPY_WORKSPACE_OWNER_RPC_URL,
                origin: process.env.HAPPY_WORKSPACE_OWNER_RPC_ORIGIN,
            }, machine.id, () => this.token);
            if (workspaceOwnerRpc) {
                this.workspaceOwnerVersion = 1;
                this.rpcHandlerManager.registerHandler(WORKSPACE_OWNER_MACHINE_RPC, workspaceOwnerRpc);
            }
        }
    }

    setWorkspaceKeepHandler(handler:(input:unknown)=>Promise<unknown>) {
        this.rpcHandlerManager.registerHandler(WORKSPACE_KEEP_CREATE_RPC,handler);
    }

    setRPCHandlers({
        automationControl,
        modelProviders,
        wakeSleepingCodex,
        manualSleepSession,
        spawnSession,
        resumeSession,
        stopSession,
        requestShutdown
    }: MachineRpcHandlers) {
        if (automationControl) this.rpcHandlerManager.registerHandler('automation-control', automationControl);
        if (modelProviders) this.rpcHandlerManager.registerHandler(MODEL_PROVIDERS_MACHINE_RPC, modelProviders);
        if (wakeSleepingCodex) this.rpcHandlerManager.registerHandler('wake-sleeping-codex', params => {
            wakeSleepingCodex(requireNonEmptyString(params?.sessionId, 'sessionId'));
            return { received: true };
        });
        if (manualSleepSession) this.rpcHandlerManager.registerHandler('manual-sleep-session', async (params: any) => {
            const sessionId = requireNonEmptyString(params?.sessionId, 'sessionId');
            if (sessionId.length > 256) {
                throw new Error('sessionId is invalid');
            }
            return await manualSleepSession(sessionId);
        });
        this.resumeSessionHandler = resumeSession ?? null;

        // Register spawn session handler
        this.rpcHandlerManager.registerHandler('spawn-happy-session', async (params: any) => {
            const { directory, sessionId, machineId, approvedNewDirectoryCreation, agent, permissionMode, modelMode, effortLevel, environmentVariables, token, resumeClaudeSessionId, resumeCodexThreadId, parentSessionId, forkedFromMessageId, isSideChat } = params || {};
            logger.debug(`[API MACHINE] Spawning session with params: ${JSON.stringify(params)}`);

            if (!directory) {
                throw new Error('Directory is required');
            }

            const result = await spawnSession({ directory, sessionId, machineId, approvedNewDirectoryCreation, agent, permissionMode, modelMode, effortLevel, environmentVariables, token, resumeClaudeSessionId, resumeCodexThreadId, parentSessionId, forkedFromMessageId, isSideChat });

            switch (result.type) {
                case 'success':
                    logger.debug(`[API MACHINE] Spawned session ${result.sessionId}`);
                    return { type: 'success', sessionId: result.sessionId };

                case 'requestToApproveDirectoryCreation':
                    logger.debug(`[API MACHINE] Requesting directory creation approval for: ${result.directory}`);
                    return { type: 'requestToApproveDirectoryCreation', directory: result.directory };

                case 'error':
                    // Return the refusal in the typed shape the app reads.
                    // Throwing turns it into RpcHandlerManager's bare
                    // `{ error }` envelope, which the app surfaced as an
                    // unreadable-answer alert with the message lost.
                    return { type: 'error', errorMessage: result.errorMessage };
            }
        });

        this.syncResumeSessionRpcRegistration();

        // Register stop session handler
        this.rpcHandlerManager.registerHandler('stop-session', (params: any) => {
            const { sessionId } = params || {};

            if (!sessionId) {
                throw new Error('Session ID is required');
            }

            const success = stopSession(sessionId);
            if (!success) {
                throw new Error('Session not found or failed to stop');
            }

            logger.debug(`[API MACHINE] Stopped session ${sessionId}`);
            return { message: 'Session stopped' };
        });

        // Register Claude session fork handlers (used by app-side fork /
        // duplicate flows). These take the source session's working
        // directory and underlying Claude UUID, copy the on-disk JSONL
        // — optionally truncated at a chosen message — and return the new
        // Claude UUID. The caller then spawns a fresh Happy session with
        // `resumeClaudeSessionId` set so `claude --resume <newUuid>`
        // continues the conversation.
        this.rpcHandlerManager.registerHandler('claude-fork-session', async (params: any) => {
            const { directory, claudeSessionId } = params || {};
            if (typeof directory !== 'string' || directory.length === 0) {
                throw new Error('directory is required');
            }
            if (typeof claudeSessionId !== 'string' || !UUID_RE.test(claudeSessionId)) {
                throw new Error('claudeSessionId must be a valid UUID');
            }
            try {
                const newClaudeSessionId = await claudeForkSession(getProjectPath(directory), claudeSessionId);
                return { type: 'success', newClaudeSessionId };
            } catch (error) {
                if (error instanceof ForkSourceMissingError) {
                    throw new Error('Claude session file not found on this machine');
                }
                throw error;
            }
        });

        // List user-text rewind points directly from the on-disk JSONL.
        // The server-side session log misses claudeUuid for messages typed
        // live in the app (legacy `sentFrom: 'web'` path); disk is the
        // source of truth and carries the right uuids for every message.
        this.rpcHandlerManager.registerHandler('claude-list-rewind-points', async (params: any) => {
            const { directory, claudeSessionId } = params || {};
            if (typeof directory !== 'string' || directory.length === 0) {
                throw new Error('directory is required');
            }
            if (typeof claudeSessionId !== 'string' || !UUID_RE.test(claudeSessionId)) {
                throw new Error('claudeSessionId must be a valid UUID');
            }
            try {
                const points = await listClaudeRewindPoints(getProjectPath(directory), claudeSessionId);
                return { type: 'success', points };
            } catch (error) {
                if (error instanceof ForkSourceMissingError) {
                    throw new Error('Claude session file not found on this machine');
                }
                throw error;
            }
        });

        // Enumerate the machine's native Claude sessions straight from the
        // on-disk JSONL files — including conversations that never went
        // through Happy. The app renders the picker and spawns a fresh
        // Happy session with `resumeClaudeSessionId` for the chosen UUID.
        this.rpcHandlerManager.registerHandler('claude-list-native-sessions', async (params: any) => {
            const { directory } = params || {};
            if (directory !== undefined && (typeof directory !== 'string' || directory.length === 0)) {
                throw new Error('directory must be a non-empty string when provided');
            }
            const sessions = await listNativeClaudeSessions(directory);
            return { type: 'success', sessions };
        });

        this.rpcHandlerManager.registerHandler('claude-duplicate-session', async (params: any) => {
            const { directory, claudeSessionId, cutAfterUuid } = params || {};
            if (typeof directory !== 'string' || directory.length === 0) {
                throw new Error('directory is required');
            }
            if (typeof claudeSessionId !== 'string' || !UUID_RE.test(claudeSessionId)) {
                throw new Error('claudeSessionId must be a valid UUID');
            }
            if (typeof cutAfterUuid !== 'string' || !UUID_RE.test(cutAfterUuid)) {
                throw new Error('cutAfterUuid must be a valid UUID');
            }
            try {
                const newClaudeSessionId = await claudeForkAndTruncateSession(
                    getProjectPath(directory),
                    claudeSessionId,
                    cutAfterUuid,
                );
                return { type: 'success', newClaudeSessionId };
            } catch (error) {
                if (error instanceof ForkSourceMissingError) {
                    throw new Error('Claude session file not found on this machine');
                }
                if (error instanceof ForkTruncateUuidNotFoundError) {
                    throw new Error(
                        'The chosen rewind point is no longer present in the source session — try forking without truncation',
                    );
                }
                throw error;
            }
        });

        this.rpcHandlerManager.registerHandler('codex-list-native-sessions', async (params: any) => {
            const { directory } = params || {};
            if (directory !== undefined && (typeof directory !== 'string' || directory.trim().length === 0)) {
                throw new Error('directory must be a non-empty string when provided');
            }
            return withCodexAppServerClient(async (client) => ({
                type: 'success',
                sessions: await listNativeCodexSessions(client, directory),
            }));
        });

        this.rpcHandlerManager.registerHandler('codex-fork-thread', async (params: any) => {
            const directory = requireNonEmptyString(params?.directory, 'directory');
            const codexThreadId = requireNonEmptyString(params?.codexThreadId, 'codexThreadId');

            const result = await withCodexAppServerClient((client) => forkCodexThread(client, {
                threadId: codexThreadId,
                cwd: directory,
            }));
            return result;
        });

        this.rpcHandlerManager.registerHandler('codex-list-rewind-points', async (params: any) => {
            const codexThreadId = requireNonEmptyString(params?.codexThreadId, 'codexThreadId');

            return withCodexAppServerClient(async (client) => {
                const { thread } = await client.readThread({
                    threadId: codexThreadId,
                    includeTurns: true,
                });
                return {
                    type: 'success',
                    points: listCodexRewindPoints(thread),
                };
            });
        });

        this.rpcHandlerManager.registerHandler('codex-duplicate-thread', async (params: any) => {
            const directory = requireNonEmptyString(params?.directory, 'directory');
            const codexThreadId = requireNonEmptyString(params?.codexThreadId, 'codexThreadId');
            const cutAfterItemId = requireNonEmptyString(params?.cutAfterItemId, 'cutAfterItemId');

            try {
                return await withCodexAppServerClient((client) => forkCodexThread(client, {
                    threadId: codexThreadId,
                    cwd: directory,
                    cutAfterItemId,
                }));
            } catch (error) {
                if (error instanceof CodexForkRewindPointNotFoundError) {
                    throw new Error(
                        'The chosen rewind point is no longer present in the source Codex thread — try forking without truncation',
                    );
                }
                throw error;
            }
        });

        // Register stop daemon handler
        this.rpcHandlerManager.registerHandler('stop-daemon', () => {
            logger.debug('[API MACHINE] Received stop-daemon RPC request');

            // Trigger shutdown callback after a delay
            setTimeout(() => {
                logger.debug('[API MACHINE] Initiating daemon shutdown from RPC');
                requestShutdown();
            }, 100);

            return { message: 'Daemon stop request acknowledged, starting shutdown sequence...' };
        });
    }

    private syncResumeSessionRpcRegistration(): void {
        const method = 'resume-happy-session';

        if (this.resumeSessionHandler) {
            if (!this.rpcHandlerManager.hasHandler(method)) {
                this.rpcHandlerManager.registerHandler(method, async (params: any) => {
                    const { sessionId, model, permissionMode, fallback, fallbackReason, manualSleep, nativeContinuity } = params || {};

                    if (!sessionId || typeof sessionId !== 'string') {
                        throw new Error('Session ID is required');
                    }

                    const handler = this.resumeSessionHandler;
                    if (!handler) {
                        throw new Error('Resume session handler not available');
                    }

                    // Older clients send no fallback, and a malformed one is
                    // not worth failing the call over: the tracked-session path
                    // may still succeed.
                    const parsedFallback = fallback ? ResumeFallbackSchema.safeParse(fallback) : null;
                    const result = await handler(sessionId, {
                        model,
                        permissionMode,
                        fallback: parsedFallback?.success && parsedFallback.data.metadata.machineId === this.machine.id
                            ? parsedFallback.data : undefined,
                        // Free-form, client-supplied and only ever echoed back
                        // in an error message, so it is bounded, not trusted.
                        fallbackReason: typeof fallbackReason === 'string' ? fallbackReason.slice(0, 64) : undefined,
                        manualSleep: typeof manualSleep === 'boolean' ? manualSleep : undefined,
                        nativeContinuity: nativeContinuity === 'native' || nativeContinuity === 'fresh-context'
                            ? nativeContinuity : undefined,
                    });
                    switch (result.type) {
                        case 'success':
                            return { type: 'success', sessionId: result.sessionId };
                        case 'requestToApproveDirectoryCreation':
                            return result;
                        case 'error':
                            throw new Error(result.errorMessage);
                    }
                });
            }
            return;
        }

        if (this.rpcHandlerManager.hasHandler(method)) {
            this.rpcHandlerManager.unregisterHandler(method);
        }
    }

    /**
     * Update machine metadata
     * Currently unused, changes from the mobile client are more likely
     * for example to set a custom name.
     */
    async updateMachineMetadata(handler: (metadata: MachineMetadata | null) => MachineMetadata): Promise<void> {
        await this.metadataLock.inLock(() => backoff(async () => {
            const updated = handler(this.machine.metadata);

            const generation = this.relayGeneration;
            const answer = await this.socket.emitWithAck('machine-update-metadata', {
                machineId: this.machine.id,
                metadata: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, updated)),
                expectedVersion: this.machine.metadataVersion
            });

            if (generation !== this.relayGeneration) throw new Error('Relay changed during update');
            if (answer.result === 'success') {
                this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.metadata));
                this.machine.metadataVersion = answer.version;
                logger.debug('[API MACHINE] Metadata updated successfully');
            } else if (answer.result === 'version-mismatch') {
                if (answer.version > this.machine.metadataVersion) {
                    this.machine.metadataVersion = answer.version;
                    this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.metadata));
                }
                throw new Error('Metadata version mismatch'); // Triggers retry
            }
        }));
    }

    /**
     * Update daemon state (runtime info) - similar to session updateAgentState
     * Simplified without lock - relies on backoff for retry
     */
    async updateDaemonState(handler: (state: DaemonState | null) => DaemonState): Promise<void> {
        await this.daemonStateLock.inLock(() => backoff(async () => {
            const updated = handler(this.machine.daemonState);

            const generation = this.relayGeneration;
            const answer = await this.socket.emitWithAck('machine-update-state', {
                machineId: this.machine.id,
                daemonState: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, updated)),
                expectedVersion: this.machine.daemonStateVersion
            });

            if (generation !== this.relayGeneration) throw new Error('Relay changed during update');
            if (answer.result === 'success') {
                this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.daemonState));
                this.machine.daemonStateVersion = answer.version;
                logger.debug('[API MACHINE] Daemon state updated successfully');
            } else if (answer.result === 'version-mismatch') {
                if (answer.version > this.machine.daemonStateVersion) {
                    this.machine.daemonStateVersion = answer.version;
                    this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.daemonState));
                }
                throw new Error('Daemon state version mismatch'); // Triggers retry
            }
        }));
    }

    private registeredRpcMethods = new Set<string>();

    /** Latest decrypted metadata, including periodically refreshed model catalogs. */
    get machineMetadata(): MachineMetadata | null {
        return this.machine.metadata;
    }

    isReady(): boolean {
        return this.socket?.connected === true
            && this.registeredRpcMethods.has(`${this.machine.id}:spawn-happy-session`)
            && (!this.resumeSessionHandler || this.registeredRpcMethods.has(`${this.machine.id}:resume-happy-session`));
    }

    connect() {
        this.shutdownRequested = false;
        if (!this.reconnectCapabilityHeld) {
            retainReconnectCapabilityMonitor();
            this.reconnectCapabilityHeld = true;
        }

        this.socket = this.createSocket({ serverUrl: this.serverUrl, token: this.token });
        this.socket.connect();
    }

    private createSocket(target: RelayTarget): Socket<ServerToDaemonEvents, DaemonToServerEvents> {
        const endpoint = getServerSocketEndpoint(relayTransportUrl(target.serverUrl, target.token));
        const serverUrl = endpoint.origin.replace(/^http/, 'ws');
        logger.debug(`[API MACHINE] Connecting to ${serverUrl}`);

        const socket = io(serverUrl, {
            transports: ['websocket'],
            auth: {
                token: target.token,
                clientType: 'machine-scoped' as const,
                machineId: this.machine.id,
                happyClient: `cli-daemon/${configuration.currentCliVersion}`
            },
            path: endpoint.path,
            reconnection: false,
            autoConnect: false,
            forceNew: true,
        });

        socket.on('connect', () => {
            // Reprobe even when the executable path stayed stable across a disconnect.
            this.dispatchProbes.clear();
            this.registeredRpcMethods.clear();
            logger.debug('[API MACHINE] Connected to server');

            if (this.reconnectInterval) {
                clearInterval(this.reconnectInterval);
                this.reconnectInterval = null;
            }
            if (this.reconnectTimeout) {
                clearTimeout(this.reconnectTimeout);
                this.reconnectTimeout = null;
            }

            this.updateDaemonState((state) => ({
                ...state,
                status: 'running',
                pid: process.pid,
                httpPort: this.machine.daemonState?.httpPort,
                startedAt: Date.now()
            }));

            this.rpcHandlerManager.onSocketConnect(socket);
            if (this.machine.metadata && this.machine.metadata.workspaceOwnerVersion !== this.workspaceOwnerVersion) {
                void this.updateMachineMetadata(metadata => ({
                    ...(metadata ?? this.machine.metadata),
                    workspaceOwnerVersion: this.workspaceOwnerVersion,
                })).catch(() => logger.debug('[API MACHINE] Workspace Owner capability update failed'));
            }
            this.syncResumeSessionRpcRegistration();
            this.startKeepAlive();
        });

        socket.on('disconnect', (reason) => {
            if (socket !== this.socket) return;
            this.registeredRpcMethods.clear();
            logger.debug(`[API MACHINE] Disconnected from server — reason: ${reason}`);
            this.rpcHandlerManager.onSocketDisconnect();
            this.stopKeepAlive();
            if (!this.shutdownRequested) {
                this.startSmartReconnect();
            }
        });

        socket.on('rpc-registered', (data: { method?: unknown } | null) => {
            if (socket !== this.socket) return;
            if (typeof data?.method === 'string') this.registeredRpcMethods.add(data.method);
        });
        socket.on('rpc-unregistered', (data: { method?: unknown } | null) => {
            if (socket !== this.socket) return;
            if (typeof data?.method === 'string') this.registeredRpcMethods.delete(data.method);
        });

        // Single consolidated RPC handler
        socket.on('rpc-request', async (data: { method: string, params: string }, callback: (response: string) => void) => {
            if (socket !== this.socket && data.method !== `${this.machine.id}:relay-switch`) {
                callback(encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, { error: 'This machine moved to another relay' })));
                return;
            }
            logger.debugLargeJson(`[API MACHINE] Received RPC request:`, data);
            callback(await this.rpcHandlerManager.handleRequest(data));
        });

        // Handle update events from server
        socket.on('update', (data: Update) => {
            if (socket !== this.socket) return;
            // Machine clients should only care about machine updates
            if (data.body.t === 'update-machine' && (data.body as UpdateMachineBody).machineId === this.machine.id) {
                // Handle machine metadata or daemon state updates from other clients (e.g., mobile app)
                const update = data.body as UpdateMachineBody;

                if (update.metadata) {
                    logger.debug('[API MACHINE] Received external metadata update');
                    this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(update.metadata.value));
                    this.machine.metadataVersion = update.metadata.version;
                }

                if (update.daemonState) {
                    logger.debug('[API MACHINE] Received external daemon state update');
                    this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(update.daemonState.value));
                    this.machine.daemonStateVersion = update.daemonState.version;
                }
            } else {
                logger.debug(`[API MACHINE] Received unknown update type: ${(data.body as any).t}`);
            }
        });

        socket.on('connect_error', (error) => {
            if (socket !== this.socket) return;
            logger.debug(`[API MACHINE] Connection error: ${error.message}`);
            this.startSmartReconnect();
        });

        socket.io.on('error', (error: any) => {
            logger.debug('[API MACHINE] Socket error:', error);
        });
        return socket;
    }

    private async prepareRelaySwitch(target: RelayTarget, credential: Credentials) {
        await this.verifyRelayTarget?.(target);
        const persistence = prepareRelayPersistence(credential, target);
        const old = { socket: this.socket, token: this.token, serverUrl: this.serverUrl, machine: { ...this.machine } };
        const register = () => relayRequest<{ machine: { id: string; metadataVersion: number; daemonStateVersion: number } }>(
            target, 'POST', '/v1/machines', {
                id: this.machine.id,
                metadata: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, this.machine.metadata)),
                daemonState: this.machine.daemonState ? encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, this.machine.daemonState)) : undefined,
                dataEncryptionKey: wrapRelayKey(this.machine.encryptionKey, credential) ?? undefined,
            },
        );
        const response = await register();
        if (response.machine.id !== this.machine.id) throw new Error('Target relay returned a different machine');
        await probeRelay(target, { machineId: this.machine.id });
        let candidate: Socket<ServerToDaemonEvents, DaemonToServerEvents> | null = null;
        return {
            commit: async () => {
                old.machine = { ...this.machine };
                this.relayGeneration++;
                this.stopKeepAlive();
                if (this.reconnectInterval) clearInterval(this.reconnectInterval);
                if (this.reconnectTimeout) clearTimeout(this.reconnectTimeout);
                this.reconnectInterval = this.reconnectTimeout = null;
                this.serverUrl = target.serverUrl;
                this.token = target.token;
                this.machine.metadataVersion = response.machine.metadataVersion;
                this.machine.daemonStateVersion = response.machine.daemonStateVersion;
                candidate = this.createSocket(target);
                this.socket = candidate;
                await waitRelaySocket(candidate, `${this.machine.id}:relay-switch`);
                await withRelayLock(this.metadataLock, async () => {
                    this.machine.metadataVersion = await publishRelaySnapshot(candidate!, 'machine-update-metadata', {
                        machineId: this.machine.id, expectedVersion: this.machine.metadataVersion,
                        metadata: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, this.machine.metadata)),
                    });
                });
                persistence.activate();
            },
            finish: () => persistence.finish(),
            rollback: async () => {
                if (candidate && this.socket !== old.socket) {
                    this.relayGeneration++;
                    this.stopKeepAlive();
                    this.socket = old.socket;
                    this.serverUrl = old.serverUrl;
                    this.token = old.token;
                    this.machine.metadataVersion = old.machine.metadataVersion;
                    this.machine.daemonStateVersion = old.machine.daemonStateVersion;
                    this.rpcHandlerManager.onSocketConnect(old.socket);
                }
                persistence.restore();
                if (candidate) this.startKeepAlive();
                try {
                    if (candidate) await withRelayLock(this.metadataLock, () => withRelayLock(this.daemonStateLock, async () => {
                        this.machine.metadataVersion = await publishRelaySnapshot(old.socket, 'machine-update-metadata', {
                            machineId: this.machine.id, expectedVersion: this.machine.metadataVersion,
                            metadata: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, this.machine.metadata)),
                        });
                        this.machine.daemonStateVersion = await publishRelaySnapshot(old.socket, 'machine-update-state', {
                            machineId: this.machine.id, expectedVersion: this.machine.daemonStateVersion,
                            daemonState: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, this.machine.daemonState)),
                        });
                    }));
                } finally { await persistence.rollback(); }
            },
            dispose: () => {
                const unused = this.socket === old.socket ? candidate : old.socket;
                unused?.removeAllListeners();
                unused?.disconnect();
            },
        };
    }

    /** Invalidate cached executor auth and model catalog probes after a provider update. */
    invalidateCatalogProbes() {
        this.discoveryGeneration++;
        clearExecutorAuthCache();
        this.dispatchProbes.clear();
        this.lastKnownCLIAvailability = null;
        if (this.socket?.connected && !this.shutdownRequested) {
            this.sendKeepAlive();
        }
    }

    private isRealBinaryAuthenticated(agent: 'claude' | 'codex', binaryStatKey: string | undefined) {
        const binPath = extractBinaryPathFromStatKey(binaryStatKey);
        if (!binPath) return true; // Keep mocked / unit-test paths without real binaries unchanged.
        const runtimeEnvPath = resolveProviderRuntimeEnvPath(configuration.happyHomeDir);
        return isExecutorOfficiallyAuthenticated(agent, binPath, runtimeEnvPath);
    }

    private async discoverExecutors(scope: 'all' | 'dispatch', only?: 'codex' | 'claude') {
        const generation = this.discoveryGeneration;
        const binaries: DispatchExecutables = {};
        const raw = measureWorkerSync('discovery', () => scope === 'dispatch'
            ? detectCLIAvailability(binaries, scope, only) : detectCLIAvailability(binaries));
        const [claude, codex] = await Promise.all([
            only !== 'codex' && raw.claude && this.isRealBinaryAuthenticated('claude', binaries.claude),
            only !== 'claude' && raw.codex && this.isRealBinaryAuthenticated('codex', binaries.codex),
        ]);
        if (this.shutdownRequested || generation !== this.discoveryGeneration) return;
        return { binaries, raw, available: { ...raw, claude, codex } };
    }

    private sendKeepAlive() {
        const payload = {
            machineId: this.machine.id,
            time: Date.now()
        };
        if (process.env.DEBUG) {
            logger.debugLargeJson(`[API MACHINE] Emitting machine-alive`, payload);
        }
        this.socket.emit('machine-alive', payload);

        // Re-detect CLI availability and push metadata update if changed
        void this.refreshAvailability().catch(() => logger.debug('[API MACHINE] Availability refresh failed'));
    }

    private async refreshAvailability() {
        const discovery = await this.discoverExecutors('all');
        if (!discovery) return;
        const { binaries, available: newAvailability } = discovery;
        void this.refreshCatalogs(newAvailability, binaries);
        const prev = this.lastKnownCLIAvailability;
        const newResumeSupport = detectResumeSupport();
        const prevResume = this.lastKnownResumeSupport;
        // Every detected CLI has to be compared here. A key left out is never
        // republished after startup, so installing or removing that agent goes
        // unnoticed for the life of the daemon — and the app hides agents it is
        // not told about.
        const cliAvailabilityChanged = !prev
            || prev.claude !== newAvailability.claude
            || prev.codex !== newAvailability.codex
            || prev.gemini !== newAvailability.gemini
            || prev.openclaw !== newAvailability.openclaw
            || prev.agy !== newAvailability.agy
            || prev.dsh !== newAvailability.dsh
            || prev.codebuddy !== newAvailability.codebuddy;
        const resumeSupportChanged = !prevResume
            || prevResume.rpcAvailable !== newResumeSupport.rpcAvailable
            || prevResume.happyAgentAuthenticated !== newResumeSupport.happyAgentAuthenticated;
        // POST /v1/machines returns the stored encrypted metadata when the
        // machine already exists. After a CLI upgrade that can leave the app
        // looking at the version from the machine's first registration even
        // though this daemon is newer. Repair it through the normal versioned
        // metadata update so fields owned by the app (for example displayName)
        // are preserved.
        const cliVersionChanged = this.machine.metadata?.happyCliVersion !== configuration.currentCliVersion;

        if (cliAvailabilityChanged || resumeSupportChanged || cliVersionChanged) {
            this.lastKnownCLIAvailability = newAvailability;
            this.lastKnownResumeSupport = newResumeSupport;
            this.updateMachineMetadata((metadata) => ({
                ...(metadata || {} as any),
                happyCliVersion: configuration.currentCliVersion,
                cliAvailability: newAvailability,
                codebuddyOptions: newAvailability.codebuddy ? metadata?.codebuddyOptions : undefined,
                resumeSupport: { ...newResumeSupport, rpcAvailable: !!this.resumeSessionHandler },
            })).catch((err) => {
                logger.debug('[API MACHINE] Failed to update machine capabilities:', err);
            });
        }

        // dsh's model catalog cannot be hardcoded (opaque provider routes),
        // so the daemon probes it over a throwaway ACP session and publishes
        // the result for the app's pre-spawn pickers. One attempt per daemon
        // lifetime; a dsh reinstall (availability drop) re-arms the probe.
        if (newAvailability.dsh) {
            this.maybeProbeDshModels();
        } else {
            this.dshModelsProbe = 'pending';
        }
    }

    /** Used by both options and create. Recheck PATH even between heartbeats. */
    async getAutomationMetadata(only?: 'codex' | 'claude'): Promise<AutomationMetadata | null> {
        if (this.shutdownRequested || !this.machine.metadata) return null;
        const discovery = await this.discoverExecutors('dispatch', only);
        if (!discovery) return null;
        const { binaries, raw: rawAvailable, available } = discovery;
        const refresh = this.refreshCatalogs(available, binaries, only);
        // Routine refreshes stay bounded to 2s so slow probes never block other executors.
        // Cold first-time discovery (no cached catalog yet, e.g. `agy models` taking 3-5s on
        // daemon boot or post-error retry) gets up to 8s so valid agents aren't dropped as missing.
        const coldPending = [...this.dispatchProbes.entries()]
            .filter(([agent, probe]) => (!only || agent === only) && available[agent] && probe.binary === binaries[agent] && probe.pending && !probe.catalog)
            .map(([, probe]) => probe.pending!);
        // Options, create and the daemon's final authorization can hit the
        // same probe. Share its warm-up budget instead of paying it at each hop.
        const pending = [...this.dispatchProbes].filter(([agent, probe]) => (!only || agent === only) && probe.pending);
        const waitMs = coldPending.length ? 8_000 : Math.max(0, ...pending.map(([, probe]) =>
            2_000 - Math.max(0, Date.now() - probe.startedAt)));
        const waitTarget = coldPending.length ? Promise.all(coldPending) : refresh;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([waitTarget, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
        } finally {
            clearTimeout(timer);
        }
        if (this.shutdownRequested) return null;
        const ready = { ...available, claude: false, codex: false, agy: false, codebuddy: false };
        const metadata: AutomationMetadata = { ...this.machine.metadata, cliAvailability: ready,
            claudeModels: undefined, codexModels: undefined, agyModels: undefined, codebuddyOptions: undefined };
        for (const [agent, probe] of this.dispatchProbes) {
            if ((only && agent !== only) || !available[agent] || probe.binary !== binaries[agent] || !probe.catalog) continue;
            // Only bridge a routine refresh of the same executable. Bound the
            // grace period from when this refresh started, even if previous.next expired earlier.
            if (probe.pending && Date.now() > probe.startedAt + 40_000) continue;
            ready[agent] = true;
            Object.assign(metadata, probe.catalog);
        }
        metadata.unavailable = (['claude', 'codex', 'agy', 'codebuddy'] as const)
            .filter(agent => (!only || agent === only) && !ready[agent]).map(agent => ({ agent, reason: !rawAvailable[agent] ? 'not_installed'
                : !available[agent] ? 'authentication' : 'refresh' }));
        return metadata;
    }

    private async refreshCatalogs(available: CLIAvailability, binaries: DispatchExecutables, only?: 'codex' | 'claude') {
        const refresh = async (agent: keyof DispatchExecutables, read: () => Promise<Partial<AutomationMetadata> | undefined>) => {
            // A frozen launch does not depend on other logins. Leave their in-flight
            // probes and caches intact for concurrent full catalog requests.
            if (only && agent !== only) return;
            if (!available[agent]) {
                this.dispatchProbes.delete(agent);
                return;
            }
            const previous = this.dispatchProbes.get(agent);
            const binary = binaries[agent];
            if (previous && previous.binary === binary && (previous.pending || Date.now() < previous.next)) return previous.pending;
            // Replacing the record fences an in-flight probe if the CLI is
            // removed or replaced. A failed refresh never reuses old options.
            const probe: NonNullable<typeof previous> = { binary, next: previous?.next ?? 0, startedAt: Date.now(),
                catalog: previous?.binary === binary ? previous?.catalog : undefined };
            this.dispatchProbes.set(agent, probe);
            probe.pending = read().catch(error => {
                logger.debug(`[API MACHINE] Failed to discover ${agent} models:`, error);
                return undefined;
            }).then(catalog => {
                if (this.shutdownRequested || this.dispatchProbes.get(agent) !== probe) return;
                probe.catalog = catalog;
                probe.next = Date.now() + (agent === 'claude' ? 120_000 : catalog ? 300_000 : 60_000);
                probe.pending = undefined;
                // Ordinary app pickers retain their previous catalog on a
                // transient failure. CodeBuddy already clears failed ACP data.
                if (!this.socket || (!catalog && agent !== 'codebuddy')) return;
                const patch = catalog ?? { codebuddyOptions: undefined };
                const key = Object.keys(patch)[0] as keyof MachineMetadata;
                const compare = (value: unknown) => JSON.stringify(value, (k, v) => k === 'detectedAt' ? undefined : v);
                if (compare(this.machine.metadata?.[key]) === compare(patch[key])) return;
                void this.updateMachineMetadata(metadata => ({
                    ...(metadata ?? this.machine.metadata), ...patch,
                })).catch(error => logger.debug(`[API MACHINE] Failed to publish ${agent} models:`, error));
            });
            await probe.pending;
        };
        const providerOverrides = readDynamicProviderCatalogOverrides(resolveProviderRuntimeEnvPath(configuration.happyHomeDir));
        const providerEnvKey = JSON.stringify(providerOverrides ?? null);
        if (providerEnvKey !== this.lastProviderEnvKey) {
            this.lastProviderEnvKey = providerEnvKey;
            clearExecutorAuthCache();
            this.dispatchProbes.delete('codex');
            this.dispatchProbes.delete('claude');
        }
        await Promise.all([
            refresh('claude', async () => {
                const bound = providerOverrides?.claude;
                const catalog = await discoverClaudeModels();
                if (!catalog && !bound) return undefined;
                const baseOptions = catalog?.options ?? [];
                const mergedOptions = [...baseOptions];
                for (const modelCode of bound?.models ?? []) {
                    if (modelCode && modelCode !== 'default' && !mergedOptions.some(o => o.code === modelCode)) {
                        mergedOptions.unshift({ code: modelCode, value: modelCode, description: 'Configured provider model' });
                    }
                }
                const currentCode = bound?.defaultModel ?? catalog?.currentCode ?? null;
                return { claudeModels: { options: mergedOptions, currentCode, detectedAt: Date.now() } };
            }),
            refresh('codex', async () => {
                const bound = providerOverrides?.codex;
                if (bound?.models?.length) {
                    // BYOK Codex mode uses configured models directly; avoid spawning
                    // `codex app-server` / `codex --version` every 60s/300s in the background.
                    const options = bound.models
                        .filter(Boolean)
                        .map((modelCode) => {
                            const isDeepSeek = /^deepseek-/i.test(modelCode);
                            return {
                                code: modelCode,
                                value: modelCode,
                                description: 'Configured provider model',
                                thinkingLevels: isDeepSeek ? ['low', 'high', 'max'] : [],
                                defaultThinkingLevel: isDeepSeek ? 'high' : '',
                            };
                        });
                    if (!options.length) return undefined;
                    return { codexModels: {
                        options,
                        currentCode: bound.defaultModel ?? options[0].code,
                        ...(this.codexDispatchDefault ? { dispatchDefaultModel: this.codexDispatchDefault } : {}),
                        detectedAt: Date.now(),
                    } };
                }
                const catalog = await discoverCodexModels();
                const mergedOptions = [...catalog.options];
                if (!mergedOptions.length) return undefined;
                return { codexModels: {
                    options: mergedOptions,
                    currentCode: catalog.currentCode,
                    ...(this.codexDispatchDefault ? { dispatchDefaultModel: this.codexDispatchDefault } : {}),
                    detectedAt: Date.now(),
                } };
            }),
            refresh('agy', async () => {
                const models = await discoverAgyModels({
                    fallback: 'none',
                    log: msg => logger.debug(`[API MACHINE] ${msg}`),
                });
                if (!models.length) return undefined;
                const options = models.map(m => ({ code: m.slug ?? m.code, value: m.value, description: m.description ?? null }));
                return { agyModels: { options, currentCode: null, detectedAt: Date.now() } };
            }),
            refresh('codebuddy', async () => {
                const { discoverCodeBuddyOptions } = await import('@/codebuddy/runCodeBuddy');
                const codebuddyOptions = await discoverCodeBuddyOptions();
                return codebuddyOptions ? { codebuddyOptions } : undefined;
            }),
        ]);
    }

    /**
     * Probe the dsh model catalog once per daemon lifetime, when installed.
     * Fire-and-forget: the keep-alive that triggered it never waits on the
     * spawned dsh process, and a failed probe just leaves the app on its
     * ambient "Default model" fallback (the catalog re-probes on the next
     * daemon start or dsh availability flip).
     */
    private maybeProbeDshModels(): void {
        if (this.dshModelsProbe !== 'pending') {
            return;
        }
        this.dshModelsProbe = 'in-flight';
        logger.debug('[API MACHINE] Probing dsh model catalog');

        import('@/dsh/discoverModels')
            .then(async ({ discoverDshModels }) => {
                this.dshModelsProbe = 'done';
                const catalog = await discoverDshModels();
                if (!catalog) {
                    logger.debug('[API MACHINE] dsh model catalog unavailable');
                    return;
                }
                await this.updateMachineMetadata((metadata) => ({
                    ...(metadata || {} as any),
                    dshModels: {
                        options: catalog.options,
                        currentCode: catalog.currentCode,
                        detectedAt: Date.now(),
                    },
                }));
                logger.debug(`[API MACHINE] Published dsh model catalog (${catalog.options.length} models)`);
            })
            .catch((err) => {
                this.dshModelsProbe = 'done';
                logger.debug('[API MACHINE] dsh model catalog probe failed:', err);
            });
    }

    private startKeepAlive() {
        this.stopKeepAlive();
        this.sendKeepAlive();
        this.keepAliveInterval = setInterval(() => {
            this.sendKeepAlive();
        }, 20000);
        logger.debug('[API MACHINE] Keep-alive started (20s interval)');
    }

    private startSmartReconnect() {
        if (this.reconnectInterval) return;

        this.reconnectInterval = setInterval(() => {
            if (this.shutdownRequested || this.socket.connected) {
                clearInterval(this.reconnectInterval!);
                this.reconnectInterval = null;
                return;
            }
            if (!shouldReconnect()) {
                logger.debug('[API MACHINE] Still not ready to reconnect');
                return;
            }
            logger.debug('[API MACHINE] Attempting reconnect');
            this.socket.connect();
        }, 3000);

        if (shouldReconnect()) {
            logger.debug('[API MACHINE] Network available — reconnecting in 1s');
            this.reconnectTimeout = setTimeout(() => {
                this.reconnectTimeout = null;
                if (!this.shutdownRequested && !this.socket.connected && shouldReconnect()) {
                    this.socket.connect();
                }
            }, 1000);
        }
    }

    private stopKeepAlive() {
        this.discoveryGeneration++;
        if (this.keepAliveInterval) {
            clearInterval(this.keepAliveInterval);
            this.keepAliveInterval = null;
            logger.debug('[API MACHINE] Keep-alive stopped');
        }
    }

    shutdown() {
        logger.debug('[API MACHINE] Shutting down');
        this.relaySwitch?.dispose();
        this.shutdownRequested = true;
        if (this.reconnectCapabilityHeld) {
            releaseReconnectCapabilityMonitor();
            this.reconnectCapabilityHeld = false;
        }
        this.stopKeepAlive();
        if (this.reconnectInterval) {
            clearInterval(this.reconnectInterval);
            this.reconnectInterval = null;
        }
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        if (this.socket) {
            this.socket.close();
            logger.debug('[API MACHINE] Socket closed');
        }
    }
}
