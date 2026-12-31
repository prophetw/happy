import { globalNoteRpc } from './globalNote';
import { relayTransportUrl } from '@/relay/localTransport';
import { readSessionFilePreview } from '@/modules/common/readSessionFilePreview';
import { logger } from '@/ui/logger'
import { EventEmitter } from 'node:events'
import { io, Socket } from 'socket.io-client'
import { getServerSocketEndpoint } from '@slopus/happy-wire/serverUrl'
import { AgentState, ClientToServerEvents, FileEventMessage, FileEventMessageSchema, Metadata, ServerToClientEvents, Session, Update, UserMessage, UserMessageSchema, Usage } from './types'
import { decodeBase64, decryptBlob, decrypt, encodeBase64, encrypt, encryptBlob } from './encryption';
import { backoff, delay } from '@/utils/time';
import { configuration } from '@/configuration';
import { RawJSONLines } from '@/claude/types';
import { randomUUID } from 'node:crypto';
import { AsyncLock } from '@/utils/lock';
import { deriveKey } from '@/utils/deriveKey';
import { RpcHandlerManager } from './rpc/RpcHandlerManager';
import { registerCommonHandlers } from '../modules/common/registerCommonHandlers';
import { calculateCost } from '@/utils/pricing';
import {
    releaseReconnectCapabilityMonitor,
    retainReconnectCapabilityMonitor,
    shouldReconnect,
} from '@/utils/lidState';
import { createEnvelope, isMeaningfulSessionMessage, mergeActivityTimestamp, type CreateEnvelopeOptions, type ExecutorFailure, type SessionEnvelope, type SessionTurnEndStatus } from '@slopus/happy-wire';
import {
    closeClaudeTurnWithStatus,
    ensureTurn as ensureClaudeTurn,
    mapClaudeLogMessageToSessionEnvelopes,
    type ClaudeSessionProtocolState,
} from '@/claude/utils/sessionProtocolMapper';
import { InvalidateSync } from '@/utils/sync';
import axios from 'axios';
import type { Credentials } from '@/persistence';
import { RelaySwitchController, type RelayTarget } from '@/relay/relaySwitch';
import { relayRequest, probeRelay, prepareRelayPersistence, waitRelaySocket, wrapRelayKey, withRelayLock, publishRelaySnapshot } from '@/relay/relayConnection';
import { recordSessionDeliveryCursor } from '@/claude/sessionDeliveryCursor';
import { pendingAttentionKind, sessionAttentionVisibility } from './sessionAttention';

/**
 * ACP (Agent Communication Protocol) message data types.
 * This is the unified format for all agent messages - CLI adapts each provider's format to ACP.
 */
export type ACPMessageData =
    // Core message types
    | { type: 'message'; message: string }
    | { type: 'reasoning'; message: string }
    | { type: 'thinking'; text: string }
    // Tool interactions
    | { type: 'tool-call'; callId: string; name: string; input: unknown; id: string }
    | { type: 'tool-result'; callId: string; output: unknown; id: string; isError?: boolean }
    // File operations
    | { type: 'file-edit'; description: string; filePath: string; diff?: string; oldContent?: string; newContent?: string; id: string }
    // Terminal/command output
    | { type: 'terminal-output'; data: string; callId: string }
    // Task lifecycle events
    | { type: 'task_started'; id: string }
    | { type: 'task_complete'; id: string }
    | { type: 'turn_aborted'; id: string }
    // Permissions
    | { type: 'permission-request'; permissionId: string; toolName: string; description: string; options?: unknown }
    // Usage/metrics
    | { type: 'token_count';[key: string]: unknown };

export type ACPProvider = 'gemini' | 'codex' | 'claude' | 'opencode';

type V3SessionMessage = {
    id: string;
    seq: number;
    content: { t: 'encrypted'; c: string };
    localId: string | null;
    createdAt: number;
    updatedAt: number;
};

type V3GetSessionMessagesResponse = {
    messages: V3SessionMessage[];
    hasMore: boolean;
};

type V3PostSessionMessagesResponse = {
    messages: Array<{
        id: string;
        seq: number;
        localId: string | null;
        createdAt: number;
        updatedAt: number;
    }>;
};

type AttachmentUploadResult = {
    ref: string;
    uploadUrl: string;
    method?: 'PUT' | 'POST';
    formFields?: Record<string, string>;
};

export type LocalImageAttachment = {
    data: Uint8Array;
    mimeType: string;
    name: string;
};

export type ReceivedSessionMessage = { id: string; seq: number; localId: string | null; createdAt?: number; body: unknown };
export type SessionClientOptions = {
    serverUrl?: string;
    commonHandlers?: boolean;
    /** Resume from the last input handled by the previous runner. */
    initialReceivedSeq?: number;
    /** A waking runner may not consume Relay input until its native thread is ready. */
    deferMessageReception?: boolean;
    /** Require a committed Relay message receipt for each ordinary outbox row. */
    requireOutboxReceipts?: boolean;
    /** Persist receipt and input together before the shared receive cursor advances. */
    receive?: { afterSeq: number; onMessage: (message: ReceivedSessionMessage) => void | Promise<void> };
    /** Called after Relay commits an outgoing message with its authoritative server timestamp. */
    onMessageCommitted?: (info: { localId: string; seq: number; createdAt: number }) => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function extensionForImageMime(mimeType: string): string {
    switch (mimeType.toLowerCase()) {
        case 'image/jpeg':
        case 'image/jpg':
            return 'jpg';
        case 'image/gif':
            return 'gif';
        case 'image/webp':
            return 'webp';
        case 'image/png':
        default:
            return 'png';
    }
}

function extractLocalTranscriptImageAttachments(body: RawJSONLines): LocalImageAttachment[] {
    if (body.type !== 'user' || body.isMeta || body.isSidechain) {
        return [];
    }

    const content = (body as { message?: { content?: unknown } }).message?.content;
    if (!Array.isArray(content)) {
        return [];
    }

    // Tool results are user-role messages from Claude's protocol, but they
    // represent agent tool lifecycle, not human multimodal input.
    if (content.some((block) => isRecord(block) && block.type === 'tool_result')) {
        return [];
    }

    const attachments: LocalImageAttachment[] = [];
    for (const block of content) {
        if (!isRecord(block) || block.type !== 'image') {
            continue;
        }
        const source = block.source;
        if (!isRecord(source) || source.type !== 'base64' || typeof source.data !== 'string') {
            continue;
        }

        const data = decodeBase64(source.data);
        if (data.length === 0) {
            continue;
        }

        const mimeType = typeof source.media_type === 'string' && source.media_type.startsWith('image/')
            ? source.media_type
            : 'image/png';
        const index = attachments.length + 1;
        attachments.push({
            data,
            mimeType,
            name: `claude-image-${index}.${extensionForImageMime(mimeType)}`,
        });
    }

    return attachments;
}

function escapeMultipartValue(value: string): string {
    return value.replaceAll('\r', '').replaceAll('\n', '').replaceAll('"', '%22');
}

function buildMultipartUploadBody(
    fields: Record<string, string> | undefined,
    data: Uint8Array,
): { body: Buffer; boundary: string } {
    const boundary = `----happy-cli-${randomUUID()}`;
    const chunks: Buffer[] = [];

    for (const [key, value] of Object.entries(fields ?? {})) {
        chunks.push(Buffer.from(
            `--${boundary}\r\n`
            + `Content-Disposition: form-data; name="${escapeMultipartValue(key)}"\r\n\r\n`
            + `${value}\r\n`,
            'utf8',
        ));
    }

    chunks.push(Buffer.from(
        `--${boundary}\r\n`
        + 'Content-Disposition: form-data; name="file"; filename="blob"\r\n'
        + 'Content-Type: application/octet-stream\r\n\r\n',
        'utf8',
    ));
    chunks.push(Buffer.from(data));
    chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));

    return {
        body: Buffer.concat(chunks),
        boundary,
    };
}

export class ApiSessionClient extends EventEmitter {
    private token: string;
    private serverUrl = configuration.serverUrl;
    private relayGeneration = 0;
    private relaySwitch: RelaySwitchController | null = null;
    readonly sessionId: string;
    private metadata: Metadata | null;
    private metadataVersion: number;
    private agentState: AgentState | null;
    private agentStateVersion: number;
    private attentionTurnStartedAt: number | undefined;
    private attentionVisibilitySent: ReturnType<typeof sessionAttentionVisibility> | undefined;
    private socket: Socket<ServerToClientEvents, ClientToServerEvents>;
    private pendingMessages: UserMessage[] = [];
    private pendingMessageCallback: ((message: UserMessage) => void) | null = null;
    private pendingFileEvents: FileEventMessage[] = [];
    private pendingFileEventCallback: ((data: FileEventMessage) => void) | null = null;
    private blobKey: Uint8Array | null = null;
    /**
     * In-flight attachment download promises that belong to the *current*
     * (not-yet-drained) batch. Each promise resolves to the decoded blob (or
     * null on failure), so per-message ownership is intrinsic — there is no
     * shared push-array between batches that a late download could leak into.
     */
    private pendingDownloads: Promise<{ data: Uint8Array; mimeType: string; name: string } | null>[] = [];
    readonly rpcHandlerManager: RpcHandlerManager;
    private agentStateLock = new AsyncLock();
    private metadataLock = new AsyncLock();
    private encryptionKey: Uint8Array;
    private encryptionVariant: 'legacy' | 'dataKey';
    private reconnectInterval: NodeJS.Timeout | null = null;
    private reconnectTimeout: NodeJS.Timeout | null = null;
    private closed = false;
    private ignoreArchiveSignal = false;
    private skipInitialMessages = false;
    private readonly taskResumeAfterSeq?: number;
    private messageReceptionPaused: boolean;
    private claudeSessionProtocolState: ClaudeSessionProtocolState = {
        currentTurnId: null,
        uuidToProviderSubagent: new Map<string, string>(),
        taskPromptToSubagents: new Map<string, string[]>(),
        providerSubagentToSessionSubagent: new Map<string, string>(),
        subagentTitles: new Map<string, string>(),
        bufferedSubagentMessages: new Map<string, RawJSONLines[]>(),
        hiddenParentToolCalls: new Set<string>(),
        startedSubagents: new Set<string>(),
        activeSubagents: new Set<string>(),
    };
    /**
     * How far this client has consumed the session's message log.
     *
     * A session has one seq counter and both sides draw from it, so this must
     * only ever move over messages actually routed. It used to also be advanced
     * by this client's own POST responses, which silently dropped inbound
     * messages: a prompt sent by the app at seq 1 was skipped whenever the CLI's
     * own startup event took seq 2 and its POST returned first, because the
     * cursor then sat at 2 and both the socket's contiguity check and the next
     * fetch's after_seq looked straight past seq 1.
     */
    private lastReceivedSeq = 0;
    private sleepOutputScan?: { inputSeq: number; through: number };
    private pendingOutbox: Array<{ content: string; localId: string; verify?: boolean; ordered?: boolean }> = [];
    private deliveryWaiters = new Map<string, Set<() => void>>();
    private readonly sendSync: InvalidateSync;
    private readonly receiveSync: InvalidateSync;
    private reconnectCapabilityHeld = false;

    constructor(token: string, session: Session, relayCredential?: Credentials, private readonly options: SessionClientOptions = {}) {
        super()
        this.serverUrl = options.serverUrl ?? configuration.serverUrl;
        const resumeAfter = process.env.HAPPY_RECONNECT_AFTER_SEQ;
        if (process.env.HAPPY_RECONNECT_SESSION_ID === session.id && resumeAfter !== undefined && /^\d+$/.test(resumeAfter) && Number.isSafeInteger(Number(resumeAfter))) {
            this.taskResumeAfterSeq = Number(resumeAfter);
        }
        this.lastReceivedSeq = options.receive?.afterSeq ?? (options.deferMessageReception
            ? options.initialReceivedSeq ?? 0
            : Math.max(options.initialReceivedSeq ?? 0, this.taskResumeAfterSeq ?? 0));
        this.messageReceptionPaused = options.deferMessageReception ?? false;
        this.token = token;
        this.sessionId = session.id;
        this.metadata = session.metadata;
        this.metadataVersion = session.metadataVersion;
        this.agentState = session.agentState;
        this.agentStateVersion = session.agentStateVersion;
        this.encryptionKey = session.encryptionKey;
        this.encryptionVariant = session.encryptionVariant;
        this.sendSync = new InvalidateSync(() => this.flushOutbox());
        this.receiveSync = new InvalidateSync(() => this.fetchMessages());

        // Initialize RPC handler manager
        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.sessionId,
            encryptionKey: this.encryptionKey,
            encryptionVariant: this.encryptionVariant,
            logger: (msg, data) => logger.debug(msg, data)
        });
        if (options.commonHandlers !== false) {
            const workingDirectory = this.metadata.path;
            registerCommonHandlers(this.rpcHandlerManager, workingDirectory);
            this.rpcHandlerManager.registerHandler('readFilePreview', input => readSessionFilePreview(workingDirectory, input));
        }

        this.socket = this.createSocket({ serverUrl: this.serverUrl, token });
        if (relayCredential) {
            this.relaySwitch = new RelaySwitchController(target => this.prepareRelaySwitch(target, relayCredential));
            this.rpcHandlerManager.registerHandler('relay-switch', input => this.relaySwitch!.handle(input));
        }

        //
        // Connect (after short delay to give a time to add handlers)
        //

        retainReconnectCapabilityMonitor();
        this.reconnectCapabilityHeld = true;
        this.socket.connect();
    }

    private createSocket(target: RelayTarget): Socket<ServerToClientEvents, ClientToServerEvents> {
        const endpoint = getServerSocketEndpoint(relayTransportUrl(target.serverUrl, target.token));
        const socket = io(endpoint.origin, {
            auth: {
                token: target.token,
                clientType: 'session-scoped' as const,
                sessionId: this.sessionId,
                happyClient: `cli-coding-session/${configuration.currentCliVersion}`
            },
            path: endpoint.path,
            reconnection: false,
            transports: ['websocket'],
            withCredentials: true,
            forceNew: true,
            autoConnect: false
        });

        //
        // Handlers
        //

        socket.on('connect', () => {
            if (this.closed) {
                socket.close();
                return;
            }
            logger.debug('Socket connected successfully');
            this.clearReconnectTimers();
            this.rpcHandlerManager.onSocketConnect(socket);
            this.receiveSync.invalidate();
        })

        // Set up global RPC request handler
        socket.on('rpc-request', async (data: { method: string, params: string }, callback: (response: string) => void) => {
            if (socket !== this.socket && data.method !== `${this.sessionId}:relay-switch`) {
                callback(encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, { error: 'This session moved to another relay' })));
                return;
            }
            callback(await this.rpcHandlerManager.handleRequest(data));
        })

        socket.on('disconnect', (reason) => {
            if (socket !== this.socket) return;
            logger.debug(`[API] Socket disconnected: ${reason}`);
            this.rpcHandlerManager.onSocketDisconnect();
            if (this.closed) return;
            this.startSmartReconnect();
        })

        socket.on('connect_error', (error) => {
            if (socket !== this.socket) return;
            logger.debug('[API] Socket connection error:', error);
            this.rpcHandlerManager.onSocketDisconnect();
            if (this.closed) return;
            this.startSmartReconnect();
        })

        // Server events
        socket.on('update', (data: Update) => {
            if (socket !== this.socket) return;
            try {
                logger.debugLargeJson('[SOCKET] [UPDATE] Received update:', data);

                if (!data.body) {
                    logger.debug('[SOCKET] [UPDATE] [ERROR] No body in update!');
                    return;
                }

                if (data.body.t === 'new-message') {
                    if (this.messageReceptionPaused) return;
                    // Durable consumers use the same serialized catch-up path on both
                    // live delivery and reconnect; never acknowledge before checkpoint.
                    if (this.options.receive) { this.receiveSync.invalidate(); return; }
                    const messageSeq = data.body.message?.seq;
                    if (typeof messageSeq !== 'number' || messageSeq !== this.lastReceivedSeq + 1 || data.body.message.content.t !== 'encrypted') {
                        this.receiveSync.invalidate();
                        return;
                    }
                    const body = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.message.content.c));
                    if (this.options.deferMessageReception && !isRecord(body)) {
                        this.receiveSync.invalidate();
                        return;
                    }
                    logger.debug('[SOCKET] [UPDATE] Decrypted message', {
                        role: typeof (body as { role?: unknown })?.role === 'string'
                            ? (body as { role: string }).role
                            : 'unknown',
                        contentType: typeof (body as { content?: { type?: unknown } })?.content?.type === 'string'
                            ? (body as { content: { type: string } }).content.type
                            : 'unknown',
                    });
                    this.routeIncomingMessage(body, messageSeq, data.body.message.id);
                    this.lastReceivedSeq = messageSeq;
                } else if (data.body.t === 'update-session') {
                    if (data.body.metadata && data.body.metadata.version > this.metadataVersion) {
                        this.metadata = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.metadata.value));
                        this.metadataVersion = data.body.metadata.version;
                        // Check if session was archived from web/mobile
                        const meta = this.metadata as any;
                        if (meta?.lifecycleState === 'archiveRequested' || meta?.lifecycleState === 'archived') {
                            if (this.ignoreArchiveSignal) {
                                logger.debug(`[SOCKET] Session archived (${meta.lifecycleState}) but suppressed for reconnect`);
                                this.ignoreArchiveSignal = false;
                            } else {
                                logger.debug(`[SOCKET] Session archived (${meta.lifecycleState}), exiting...`);
                                this.emit('archived');
                            }
                        }
                    }
                    if (data.body.agentState && data.body.agentState.version > this.agentStateVersion) {
                        this.agentState = data.body.agentState.value ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.agentState.value)) : null;
                        this.agentStateVersion = data.body.agentState.version;
                    }
                } else if (data.body.t === 'update-machine') {
                    // Session clients shouldn't receive machine updates - log warning
                    logger.debug(`[SOCKET] WARNING: Session client received unexpected machine update - ignoring`);
                } else {
                    // If not a user message, it might be a permission response or other message type
                    this.emit('message', data.body);
                }
            } catch (error) {
                if (this.options.deferMessageReception && data.body?.t === 'new-message') this.receiveSync.invalidate();
                logger.debug('[SOCKET] [UPDATE] [ERROR] Error handling update', { error });
            }
        });

        // DEATH
        socket.on('error', (error) => {
            logger.debug('[API] Socket error:', error);
        });

        return socket;
    }

    private async prepareRelaySwitch(target: RelayTarget, credential: Credentials) {
        if (this.closed) throw new Error('Session is closed');
        if (this.messageReceptionPaused) throw new Error('Session handoff is in progress');
        const persistence = prepareRelayPersistence(credential, target);
        const old = {
            socket: this.socket, serverUrl: this.serverUrl, token: this.token,
            metadataVersion: this.metadataVersion, agentStateVersion: this.agentStateVersion,
            lastReceivedSeq: this.lastReceivedSeq,
        };
        const register = () => relayRequest<{ seq: number; metadataVersion: number; agentStateVersion: number }>(
            target, 'PUT', `/v1/relay/sessions/${encodeURIComponent(this.sessionId)}`, {
                metadata: encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, this.metadata)),
                agentState: this.agentState ? encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, this.agentState)) : null,
                dataEncryptionKey: wrapRelayKey(this.encryptionKey, credential),
            },
        );
        await register();
        await probeRelay(target, { sessionId: this.sessionId });
        let candidate: Socket<ServerToClientEvents, ClientToServerEvents> | null = null;
        return {
            commit: () => withRelayLock(this.metadataLock, () => withRelayLock(this.agentStateLock, async () => {
                const snapshot = await register();
                if (this.closed || this.messageReceptionPaused) throw new Error('Session handoff is in progress');
                old.metadataVersion = this.metadataVersion;
                old.agentStateVersion = this.agentStateVersion;
                old.lastReceivedSeq = this.lastReceivedSeq;
                this.relayGeneration++;
                this.clearReconnectTimers();
                this.serverUrl = target.serverUrl;
                this.token = target.token;
                this.metadataVersion = snapshot.metadataVersion;
                this.agentStateVersion = snapshot.agentStateVersion;
                // Old transcripts stay on their relay. Do not replay old prompts
                // if this live process returns to a relay it used previously.
                this.lastReceivedSeq = snapshot.seq;
                this.skipInitialMessages = false;
                candidate = this.createSocket(target);
                this.socket = candidate;
                await waitRelaySocket(candidate, `${this.sessionId}:relay-switch`);
                persistence.activate();
                this.sendSync.invalidate();
            })),
            finish: () => persistence.finish(),
            rollback: async () => {
                if (!candidate) { await persistence.rollback(); return; }
                await withRelayLock(this.metadataLock, () => withRelayLock(this.agentStateLock, async () => {
                    if (this.socket !== old.socket) {
                        this.relayGeneration++;
                        this.clearReconnectTimers();
                        this.socket = old.socket;
                        this.serverUrl = old.serverUrl;
                        this.token = old.token;
                        this.metadataVersion = old.metadataVersion;
                        this.agentStateVersion = old.agentStateVersion;
                        this.lastReceivedSeq = old.lastReceivedSeq;
                        this.rpcHandlerManager.onSocketConnect(old.socket);
                    }
                    persistence.restore();
                    try {
                        // Preserve permissions created while another device was
                        // still committing, even when the whole move fails.
                        this.metadataVersion = await publishRelaySnapshot(old.socket, 'update-metadata', {
                            sid: this.sessionId, expectedVersion: this.metadataVersion,
                            metadata: encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, this.metadata)),
                        });
                        this.agentStateVersion = await publishRelaySnapshot(old.socket, 'update-state', {
                            sid: this.sessionId, expectedVersion: this.agentStateVersion,
                            agentState: this.agentState ? encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, this.agentState)) : null,
                        });
                    } finally {
                        this.receiveSync.invalidate();
                        this.sendSync.invalidate();
                        await persistence.rollback();
                    }
                }));
            },
            dispose: () => {
                const unused = this.socket === old.socket ? candidate : old.socket;
                unused?.removeAllListeners();
                unused?.disconnect();
            },
        };
    }

    async waitForConnection(): Promise<void> { await waitRelaySocket(this.socket); }

    onUserMessage(callback: (data: UserMessage) => void) {
        this.pendingMessageCallback = callback;
        while (this.pendingMessages.length > 0) {
            callback(this.pendingMessages.shift()!);
        }
    }

    onFileEvent(callback: (data: FileEventMessage) => void) {
        this.pendingFileEventCallback = callback;
        while (this.pendingFileEvents.length > 0) {
            callback(this.pendingFileEvents.shift()!);
        }
    }

    /**
     * Derive (and cache) the blob decryption key for this session.
     * Legacy sessions use deriveKey(masterSecret, 'Happy Blobs', ['master']).
     * DataKey sessions use deriveKey(dataKey, 'Happy Blobs', ['session']).
     */
    async getBlobKey(): Promise<Uint8Array> {
        if (!this.blobKey) {
            const path = this.encryptionVariant === 'dataKey' ? ['session'] : ['master'];
            this.blobKey = await deriveKey(this.encryptionKey, 'Happy Blobs', path);
        }
        return this.blobKey;
    }

    private async requestAttachmentUpload(filename: string, size: number): Promise<AttachmentUploadResult> {
        const response = await axios.post<AttachmentUploadResult>(
            `${relayTransportUrl(this.serverUrl, this.token)}/v1/sessions/${encodeURIComponent(this.sessionId)}/attachments/request-upload`,
            { filename, size },
            {
                headers: this.authHeaders(),
                timeout: 30000,
            },
        );

        const upload = response.data;
        if (
            !upload
            || typeof upload.ref !== 'string'
            || typeof upload.uploadUrl !== 'string'
            || (upload.method !== undefined && upload.method !== 'PUT' && upload.method !== 'POST')
        ) {
            throw new Error('request-upload returned an invalid response');
        }

        return {
            ...upload,
            method: upload.method ?? 'PUT',
        };
    }

    private async uploadEncryptedAttachmentBlob(upload: AttachmentUploadResult, encrypted: Uint8Array): Promise<void> {
        if (upload.method === 'POST') {
            const { body, boundary } = buildMultipartUploadBody(upload.formFields, encrypted);
            await axios.post(upload.uploadUrl, body, {
                headers: {
                    'Content-Type': `multipart/form-data; boundary=${boundary}`,
                },
                timeout: 60000,
                maxBodyLength: 10 * 1024 * 1024,
            });
            return;
        }

        const headers: Record<string, string> = {
            'Content-Type': 'application/octet-stream',
        };
        // Local Relay PUTs may advertise a different public gateway. As for
        // downloads, send credentials only to our bound transport.
        const server = relayTransportUrl(this.serverUrl, this.token);
        const advertised = new URL(upload.uploadUrl);
        const local = !advertised.search && upload.ref.startsWith(`sessions/${this.sessionId}/attachments/`)
            && /^[\w.-]+\.enc$/.test(upload.ref.split('/')[3]) && upload.ref.split('/').length === 4
            && advertised.pathname.endsWith('/v1/' + upload.ref);
        if (local) headers.Authorization = `Bearer ${this.token}`;
        await axios.put(local ? `${server}/v1/${upload.ref}` : upload.uploadUrl, Buffer.from(encrypted), {
            headers, maxRedirects: 0,
            timeout: 60000,
            maxBodyLength: 10 * 1024 * 1024,
        });
    }

    async uploadLocalImageAttachmentEnvelope(
        attachment: LocalImageAttachment,
        opts: Pick<CreateEnvelopeOptions, 'id' | 'time' | 'claudeUuid' | 'codexItemId'> = {},
    ): Promise<SessionEnvelope> {
        const blobKey = await this.getBlobKey();
        const encrypted = encryptBlob(attachment.data, blobKey);
        const upload = await this.requestAttachmentUpload(attachment.name, encrypted.length);
        await this.uploadEncryptedAttachmentBlob(upload, encrypted);

        return createEnvelope('user', {
            t: 'file',
            ref: upload.ref,
            name: attachment.name,
            size: attachment.data.length,
            mimeType: attachment.mimeType,
        }, opts);
    }

    /**
     * Download an encrypted attachment blob via the request-download flow:
     * POST /request-download → { downloadUrl } → GET downloadUrl. Local mode
     * downloadUrl points back at our server (Bearer required); S3 mode is a
     * presigned URL that does not accept extra headers.
     */
    async downloadAttachment(ref: string): Promise<Uint8Array> {
        const { token } = this;
        const serverUrl = relayTransportUrl(this.serverUrl, token);
        const requestUrl = `${serverUrl}/v1/sessions/${this.sessionId}/attachments/request-download`;
        const requestRes = await axios.post(
            requestUrl,
            { ref },
            {
                headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
                timeout: 30000,
            },
        );
        const downloadUrl = requestRes.data?.downloadUrl;
        if (typeof downloadUrl !== 'string') {
            throw new Error('request-download returned no downloadUrl');
        }

        const advertisedUrl = new URL(downloadUrl);
        const attachmentPath = new URL(`/v1/${ref}`, serverUrl).pathname;
        // The Relay can advertise a public origin while this session uses a
        // private one. Fetch its authenticated route through the active Relay.
        const isRelayAttachment = !advertisedUrl.search && advertisedUrl.pathname.endsWith(attachmentPath);
        const response = await axios.get(isRelayAttachment ? `${serverUrl}${attachmentPath}` : downloadUrl, {
            headers: isRelayAttachment ? { Authorization: `Bearer ${token}` } : {},
            responseType: 'arraybuffer',
            timeout: 60000,
            maxRedirects: 5,
            maxContentLength: 10 * 1024 * 1024,
        });
        return new Uint8Array(response.data);
    }

    /**
     * Download and decrypt an attachment blob.
     * Returns the decrypted binary data or null if decryption fails.
     */
    async downloadAndDecryptAttachment(ref: string): Promise<Uint8Array | null> {
        const encrypted = await this.downloadAttachment(ref);
        const key = await this.getBlobKey();
        const decrypted = decryptBlob(encrypted, key);
        return decrypted;
    }

    /**
     * Track an attachment download whose promise resolves to the decoded blob
     * (or null on failure). The download stays in the current batch until the
     * next drainAttachmentsForUserMessage call swaps the bucket out — file
     * events that arrive after the swap go into a fresh bucket bound to the
     * next user-text message.
     */
    trackAttachmentDownload(promise: Promise<{ data: Uint8Array; mimeType: string; name: string } | null>): void {
        this.pendingDownloads.push(promise);
    }

    /**
     * Atomically claim every download started before this call, wait for them
     * to resolve, and return the successful ones. The swap-then-await order
     * guarantees that a late-arriving file event cannot leak into this batch.
     */
    async drainAttachmentsForUserMessage(): Promise<Array<{ data: Uint8Array; mimeType: string; name: string }>> {
        const downloads = this.pendingDownloads;
        this.pendingDownloads = [];
        if (downloads.length === 0) return [];
        const results = await Promise.all(downloads);
        return results.filter((x): x is { data: Uint8Array; mimeType: string; name: string } => x !== null);
    }

    hasPendingAttachments(): boolean {
        return this.pendingFileEvents.length > 0 || this.pendingDownloads.length > 0;
    }

    private authHeaders() {
        return {
            'Authorization': `Bearer ${this.token}`,
            'Content-Type': 'application/json',
            'X-Happy-Client': `cli-coding-session/${configuration.currentCliVersion}`
        };
    }

    // The scheduler serializes ordinary automation prompts per session. Only
    // their actual Relay identities can authorize an active-turn supplement.
    private automationInput?: { seq: number; id: string; noteRoute?: unknown };

    async globalNote(command: object) {
        const input = this.automationInput;
        if (!input || !this.metadata?.automationTask) return { ok: false, error: 'note_route_unavailable' };
        if (!this.socket.connected) return { ok: false, error: 'note_host_unavailable' };
        return globalNoteRpc(input.noteRoute, this.sessionId, input.seq, input.id, command,
            request => this.socket.timeout(12000).emitWithAck('rpc-call', request));
    }
    // Dot sends can resume a new client without replaying the automation
    // prompt. These markers affect ordering only.
    private receivedDotInput = false;

    hasInput(seq: number, messageID: string): boolean {
        return this.automationInput?.seq === seq && this.automationInput.id === messageID;
    }

    private routeIncomingMessage(message: unknown, seq?: number, messageID?: string) {
        const userResult = UserMessageSchema.safeParse(message);
        if (userResult.success) {
            if (seq !== undefined && messageID) {
                const meta = userResult.data.meta;
                if (meta?.sentFrom === 'happy-automation') {
                    const noteRoute = isRecord(message) && isRecord(message.meta) ? message.meta.noteRoute : undefined;
                    this.automationInput = { seq, id: messageID, noteRoute };
                } else if (this.automationInput) {
                    this.automationInput.noteRoute = undefined;
                }
                if (meta?.dotSendRequestId || meta?.dotTaskId) this.receivedDotInput = true;
            }
            const userMessage = seq === undefined ? userResult.data : { ...userResult.data, seq };
            if (this.pendingMessageCallback) {
                this.pendingMessageCallback(userMessage);
            } else {
                this.pendingMessages.push(userMessage);
            }
            return;
        }

        // Check for file events (image attachments from app)
        const fileResult = FileEventMessageSchema.safeParse(message);
        if (fileResult.success) {
            const ev = fileResult.data.content.data.ev;
            logger.debug('[API] Received file event', {
                size: ev.size,
                hasMimeType: Boolean(ev.mimeType),
            });
            if (this.pendingFileEventCallback) {
                this.pendingFileEventCallback(fileResult.data);
            } else {
                this.pendingFileEvents.push(fileResult.data);
            }
            return;
        }

        this.emit('message', message);
    }

    /** One-shot bounded backward scan for the newest meaningful chat message's server timestamp. */
    async findLatestMeaningfulMessageAt(options?: { maxPages?: number; pageSize?: number }): Promise<number | null> {
        const maxPages = options?.maxPages ?? 5;
        const pageSize = options?.pageSize ?? 50;
        let beforeSeq = 2_147_483_647;
        for (let page = 0; page < maxPages; page++) {
            if (this.closed) return null;
            const generation = this.relayGeneration;
            const response = await axios.get<V3GetSessionMessagesResponse>(
                `${relayTransportUrl(this.serverUrl, this.token)}/v3/sessions/${encodeURIComponent(this.sessionId)}/messages`,
                {
                    params: { before_seq: beforeSeq, limit: pageSize },
                    headers: this.authHeaders(),
                    signal: AbortSignal.timeout(8000),
                    timeout: 8000,
                },
            );
            if (generation !== this.relayGeneration) return null;
            const rows = Array.isArray(response.data?.messages) ? response.data.messages : [];
            if (rows.length === 0) return null;
            let best: number | undefined;
            let minSeq = beforeSeq;
            for (const message of rows) {
                if (Number.isSafeInteger(message.seq) && message.seq < minSeq) {
                    minSeq = message.seq;
                }
                if (message.content?.t !== 'encrypted') continue;
                let body: unknown;
                try {
                    body = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(message.content.c));
                } catch {
                    continue;
                }
                if (isMeaningfulSessionMessage(body)) {
                    best = mergeActivityTimestamp(best, message.createdAt);
                }
            }
            if (best !== undefined) return best;
            if (!response.data.hasMore || minSeq <= 1 || minSeq >= beforeSeq) return null;
            beforeSeq = minSeq;
        }
        return null;
    }

    private async readMessagePage(afterSeq: number, signal?: AbortSignal, limit = 100) {
        return axios.get<V3GetSessionMessagesResponse>(
            `${relayTransportUrl(this.serverUrl, this.token)}/v3/sessions/${encodeURIComponent(this.sessionId)}/messages`,
            { params: { after_seq: afterSeq, limit }, headers: this.authHeaders(), signal, timeout: this.options.receive ? 10000 : 60000 },
        );
    }

    /** Read Relay directly so a delayed socket event cannot certify idle history. */
    async confirmNoLaterUserInput(inputSequence: number): Promise<boolean> {
        return this.verifyOutputPages({ through: inputSequence });
    }

    private async verifyOutputPages(cursor: { through: number }): Promise<boolean> {
        const generation = this.relayGeneration;
        const signal = AbortSignal.timeout(8000);
        // A full page is progress, not a failed handoff. Bound the probe by
        // its deadline and resume at the last verified page on a slow Relay.
        while (!signal.aborted && !this.closed) {
            let seq = cursor.through;
            const response = await this.readMessagePage(seq, signal, 500);
            const { messages, hasMore } = response.data;
            if (generation !== this.relayGeneration || !Array.isArray(messages) || typeof hasMore !== 'boolean') return false;
            for (const message of messages) {
                if (message.seq !== seq + 1 || message.content?.t !== 'encrypted') return false;
                const body = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(message.content.c));
                if (!isRecord(body) || (body.role !== 'agent' && body.role !== 'session')
                    || FileEventMessageSchema.safeParse(body).success) return false;
                seq = message.seq;
            }
            cursor.through = Math.max(cursor.through, seq);
            if (!hasMore) return true;
            if (!messages.length) return false;
        }
        return false;
    }

    private async fetchMessages() {
        if (this.messageReceptionPaused) return;
        const generation = this.relayGeneration;
        const wakingFromCheckpoint = this.options.deferMessageReception === true;
        const requireReadableRows = wakingFromCheckpoint || !!this.options.receive;
        // On reconnect, skip processing existing messages — just advance the cursor
        const skipRouting = this.skipInitialMessages;
        if (skipRouting) {
            this.skipInitialMessages = false;
            logger.debug('[API] Reconnect mode: skipping existing messages, advancing lastReceivedSeq');
        }

        let afterSeq = this.lastReceivedSeq;
        while (true) {
            const response = await this.readMessagePage(afterSeq);

            if (generation !== this.relayGeneration || this.messageReceptionPaused) return;
            if (wakingFromCheckpoint && (!Array.isArray(response.data.messages) || typeof response.data.hasMore !== 'boolean')) {
                throw new Error('session_message_page_invalid');
            }
            const messages = Array.isArray(response.data.messages) ? response.data.messages : [];
            let maxSeq = afterSeq;

            for (const message of messages) {
                if (message.seq > maxSeq) {
                    maxSeq = message.seq;
                }

                if (skipRouting || message.seq <= this.lastReceivedSeq) continue;

                if (wakingFromCheckpoint && message.seq !== this.lastReceivedSeq + 1) {
                    throw new Error('session_message_gap');
                }
                if (message.content?.t !== 'encrypted') {
                    if (requireReadableRows) throw new Error('session_message_invalid');
                    continue;
                }

                let body: unknown;
                try {
                    body = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(message.content.c));
                } catch (error) {
                    if (requireReadableRows) throw new Error('session_message_decryption_failed');
                    logger.debug('[API] Failed to decrypt fetched message', {
                        sessionId: this.sessionId,
                        seq: message.seq,
                        error
                    });
                    continue;
                }
                if (wakingFromCheckpoint && !isRecord(body)) throw new Error('session_message_decryption_failed');
                if (this.options.receive) await this.options.receive.onMessage({ id: message.id, seq: message.seq, localId: message.localId, createdAt: message.createdAt, body });
                else this.routeIncomingMessage(body, message.seq, message.id);
                this.lastReceivedSeq = Math.max(this.lastReceivedSeq, message.seq);
            }

            this.lastReceivedSeq = Math.max(this.lastReceivedSeq, maxSeq);
            const hasMore = !!response.data.hasMore;
            if (hasMore && maxSeq === afterSeq) {
                if (requireReadableRows) throw new Error('session_cursor_stalled');
                logger.debug('[API] fetchMessages pagination stalled, stopping to avoid infinite loop', {
                    sessionId: this.sessionId,
                    afterSeq
                });
                break;
            }
            afterSeq = maxSeq;
            if (!hasMore) {
                break;
            }
        }
    }

    private static readonly MAX_OUTBOX_BATCH_SIZE = 50;

    private async flushOutbox() {
        while (this.pendingOutbox.length > 0) {
            const generation = this.relayGeneration;
            // Relay assigns seq in POST order. A task's turn-end must never
            // overtake its turn-start or text, even after a lost receipt.
            const task = this.automationInput || this.receivedDotInput || this.metadata?.automationTask || this.metadata?.happyTask;
            const ordered = task ? this.pendingOutbox : this.pendingOutbox.filter(entry => entry.ordered);
            const batchSize = Math.min(this.pendingOutbox.length, ApiSessionClient.MAX_OUTBOX_BATCH_SIZE);
            // Manual chat keeps its existing latest-first/backfill policy.
            const batch = ordered.length ? ordered.slice(0, ApiSessionClient.MAX_OUTBOX_BATCH_SIZE) : this.pendingOutbox.slice(-batchSize);

            const response = await axios.post<V3PostSessionMessagesResponse>(
                `${relayTransportUrl(this.serverUrl, this.token)}/v3/sessions/${encodeURIComponent(this.sessionId)}/messages`,
                {
                    messages: batch.map(({ content, localId }) => ({ content, localId }))
                },
                {
                    headers: this.authHeaders(),
                    timeout: 60000
                }
            );

            // Deliberately does not touch the receive cursor. The seqs this
            // response reports are ours, and moving the cursor onto them steps
            // over anything the other side wrote in between — which is exactly
            // how a new session lost the first prompt. Our own messages come
            // back over the socket like everyone else's and move the cursor
            // then, once they have actually been seen.
            if (generation !== this.relayGeneration) continue;
            const responseMessages = Array.isArray(response?.data?.messages) ? response.data.messages : [];
            const receiptByLocalId = new Map<string, { seq: number; createdAt: number }>();
            for (const row of responseMessages) {
                if (typeof row?.localId === 'string' && row.localId && Number.isSafeInteger(row.seq) && row.seq > 0
                    && typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) && row.createdAt > 0) {
                    receiptByLocalId.set(row.localId, { seq: row.seq, createdAt: row.createdAt });
                }
            }
            const receipts = this.options.requireOutboxReceipts
                ? new Set(responseMessages
                    .filter(row => typeof row?.id === 'string' && row.id && Number.isSafeInteger(row.seq) && row.seq > 0)
                    .map(row => row.localId))
                : null;
            // Random local IDs are returned by the V3 endpoint after its transaction commits.
            const confirmed = new Set(batch.filter(entry => !entry.verify && (!receipts || receipts.has(entry.localId))));
            const candidates = batch.filter(entry => entry.verify).flatMap(entry => {
                const matches = response.data.messages?.filter(message => message.localId === entry.localId) ?? [];
                return matches.length === 1 && Number.isSafeInteger(matches[0].seq) && matches[0].seq > 0 ? [{ entry, seq: matches[0].seq }] : [];
            }).sort((a, b) => a.seq - b.seq);
            // One page commonly confirms the entire <=50-message batch. Bound
            // sparse/interleaved receipts too; unknown rows retain their IDs.
            for (let pages = 0; candidates.length && pages < 4; pages++) {
                const first = candidates.shift()!, page = await this.readMessagePage(first.seq - 1);
                if (generation !== this.relayGeneration) break;
                const rows = page.data.messages ?? [];
                const end = Math.max(first.seq, ...rows.map(row => Number.isSafeInteger(row.seq) ? row.seq : 0));
                const covered = [first, ...candidates.filter(item => item.seq <= end)];
                for (const item of covered) {
                    const stored = rows.filter(row => row.seq === item.seq && row.localId === item.entry.localId);
                    if (stored.length !== 1 || stored[0].content?.t !== 'encrypted') continue;
                    try {
                        if (JSON.stringify(decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(stored[0].content.c)))
                            === JSON.stringify(decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(item.entry.content)))) confirmed.add(item.entry);
                    } catch { /* Corrupt/mismatched readback remains unconfirmed, never sent. */ }
                }
                for (let n = candidates.length - 1; n >= 0; n--) if (candidates[n].seq <= end) candidates.splice(n, 1);
            }
            if (generation !== this.relayGeneration) continue;
            this.pendingOutbox = this.pendingOutbox.filter(entry => !confirmed.has(entry));
            for (const entry of confirmed) {
                const receipt = receiptByLocalId.get(entry.localId);
                if (receipt && this.options.onMessageCommitted) {
                    this.options.onMessageCommitted({ localId: entry.localId, seq: receipt.seq, createdAt: receipt.createdAt });
                }
                for (const delivered of this.deliveryWaiters.get(entry.localId) ?? []) delivered();
            }
            if (confirmed.size !== batch.length) throw new Error('session_output_unconfirmed');
        }
    }

    private enqueueMessage(content: unknown, invalidate: boolean = true, localId: string = randomUUID(), verify = false, ordered = false) {
        const existing = this.pendingOutbox.find(entry => entry.localId === localId);
        if (existing) {
            if (verify && JSON.stringify(decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(existing.content))) !== JSON.stringify(content)) {
                throw new Error('session_output_identity_conflict');
            }
            if (verify) existing.verify = true;
            if (ordered) existing.ordered = true;
            if (invalidate) this.sendSync.invalidate(); return;
        }
        const encrypted = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, content));
        this.pendingOutbox.push({
            content: encrypted,
            localId,
            ...(verify ? { verify: true } : {}),
            ...(ordered ? { ordered: true } : {}),
        });
        if (invalidate) {
            this.sendSync.invalidate();
        }
    }

    private enqueueSessionProtocolEnvelopes(envelopes: SessionEnvelope[], invalidate: boolean = true) {
        for (let i = 0; i < envelopes.length; i += 1) {
            this.enqueueSessionProtocolEnvelope(envelopes[i], invalidate && i === envelopes.length - 1);
        }
    }

    private applyClaudeSessionMessageSideEffects(body: RawJSONLines) {
        // Track usage from assistant messages
        if (body.type === 'assistant' && body.message?.usage) {
            try {
                this.sendUsageData(body.message.usage, body.message.model);
            } catch (error) {
                logger.debug('[SOCKET] Failed to send usage data:', error);
            }
        }

        // Update metadata with summary if this is a summary message
        if (body.type === 'summary' && 'summary' in body && 'leafUuid' in body) {
            this.updateMetadata((metadata) => ({
                ...metadata,
                summary: {
                    text: body.summary,
                    updatedAt: Date.now()
                }
            }));
        }
    }

    /**
     * Ensure the current Claude session protocol turn has emitted turn-start
     * before a delayed top-level tool_use runs so `happy deliver` sees `deliveryTurn`.
     */
    ensureClaudeTurnStarted() {
        const envelopes: SessionEnvelope[] = [];
        ensureClaudeTurn(this.claudeSessionProtocolState, envelopes);
        this.enqueueSessionProtocolEnvelopes(envelopes);
    }

    /**
     * Send message to session
     * @param body - Message body (can be MessageContent or raw content for agent messages)
     */
    sendClaudeSessionMessage(body: RawJSONLines) {
        const mapped = mapClaudeLogMessageToSessionEnvelopes(body, this.claudeSessionProtocolState);
        this.claudeSessionProtocolState.currentTurnId = mapped.currentTurnId;
        this.enqueueSessionProtocolEnvelopes(mapped.envelopes);
        this.applyClaudeSessionMessageSideEffects(body);
    }

    async sendClaudeSessionMessageFromLocalTranscript(body: RawJSONLines): Promise<void> {
        const attachments = extractLocalTranscriptImageAttachments(body);
        if (attachments.length === 0) {
            this.sendClaudeSessionMessage(body);
            return;
        }

        const closeMapped = closeClaudeTurnWithStatus(this.claudeSessionProtocolState, 'completed');
        this.claudeSessionProtocolState.currentTurnId = closeMapped.currentTurnId;
        this.enqueueSessionProtocolEnvelopes(closeMapped.envelopes, false);

        const claudeUuid = typeof (body as { uuid?: unknown }).uuid === 'string'
            ? (body as { uuid: string }).uuid
            : undefined;
        for (const attachment of attachments) {
            try {
                const envelope = await this.uploadLocalImageAttachmentEnvelope(attachment, { claudeUuid });
                this.enqueueSessionProtocolEnvelope(envelope, false);
            } catch (error) {
                logger.debug('[API] Failed to upload local Claude transcript image attachment', {
                    sessionId: this.sessionId,
                    name: attachment.name,
                    error,
                });
            }
        }

        const mapped = mapClaudeLogMessageToSessionEnvelopes(body, this.claudeSessionProtocolState);
        this.claudeSessionProtocolState.currentTurnId = mapped.currentTurnId;
        this.enqueueSessionProtocolEnvelopes(mapped.envelopes, mapped.envelopes.length > 0);
        if (mapped.envelopes.length === 0) {
            this.sendSync.invalidate();
        }
        this.applyClaudeSessionMessageSideEffects(body);
    }

    /** Publish the turn as soon as the SDK accepts the task, before its first output. */
    startClaudeAutomationTurn(seq: number | undefined) {
        if (seq === undefined || seq !== this.automationInput?.seq) return;
        const envelopes: SessionEnvelope[] = [];
        const turn = ensureClaudeTurn(this.claudeSessionProtocolState, envelopes);
        this.enqueueSessionProtocolEnvelopes(envelopes);
        return turn;
    }

    get claudeTurnID() { return this.claudeSessionProtocolState.currentTurnId; }

    closeClaudeSessionTurn(status: SessionTurnEndStatus = 'completed', failure?: ExecutorFailure) {
        const mapped = closeClaudeTurnWithStatus(this.claudeSessionProtocolState, status, failure);
        this.claudeSessionProtocolState.currentTurnId = mapped.currentTurnId;
        this.enqueueSessionProtocolEnvelopes(mapped.envelopes);
        return mapped.envelopes.find(envelope => envelope.ev.t === 'turn-end')?.turn;
    }

    sendCodexMessage(body: any) {
        let content = {
            role: 'agent',
            content: {
                type: 'codex',
                data: body  // This wraps the entire Claude message
            },
            meta: {
                sentFrom: 'cli'
            }
        };
        this.enqueueMessage(content);
    }

    deliveryTurn?: string;

    private enqueueSessionProtocolEnvelope(envelope: SessionEnvelope, invalidate: boolean = true, localId?: string, verify = false, ordered = false) {
        if (envelope.role === 'agent' && !envelope.subagent) {
            if (envelope.ev.t === 'turn-start') this.deliveryTurn = envelope.turn;
            if (envelope.ev.t === 'turn-end' && this.deliveryTurn === envelope.turn) this.deliveryTurn = undefined;
        }
        const content = {
            role: 'session',
            content: envelope,
            meta: {
                sentFrom: 'cli'
            }
        };

        this.enqueueMessage(content, invalidate, localId, verify, ordered);
    }

    sendSessionProtocolMessage(envelope: SessionEnvelope, ordered = false) {
        this.enqueueSessionProtocolEnvelope(envelope, true, undefined, false, ordered);
    }

    /** The ordinary outbox, with a caller-owned identity and confirmed encrypted readback. */
    async sendSessionProtocolMessageVerified(envelope: SessionEnvelope, localId: string): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let done!: () => void;
        const delivered = new Promise<void>(resolve => { done = resolve; });
        const waiters = this.deliveryWaiters.get(localId) ?? new Set<() => void>();
        waiters.add(done); this.deliveryWaiters.set(localId, waiters);
        try {
            this.enqueueSessionProtocolEnvelope(envelope, true, localId, true);
            await Promise.race([delivered, new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('session_output_unconfirmed')), 12000);
            })]);
        } finally {
            clearTimeout(timer); waiters.delete(done);
            if (!waiters.size) this.deliveryWaiters.delete(localId);
        }
    }

    /** Hosted-only bounded FIFO admission. Resolve only IDs with encrypted
     * POST receipt + matching readback; timeout returns the verified subset.
     * No caller may treat an omitted ID as acknowledged. */
    async sendSessionProtocolMessagesVerified(entries: ReadonlyArray<{ envelope: SessionEnvelope; localId: string }>): Promise<string[]> {
        if (!entries.length || entries.length > 50 || new Set(entries.map(entry => entry.localId)).size !== entries.length) throw new Error('session_output_batch_invalid');
        // Validate all identities before enqueuing any part of this call.
        for (const entry of entries) {
            const old = this.pendingOutbox.find(row => row.localId === entry.localId);
            const content = { role: 'session', content: entry.envelope, meta: { sentFrom: 'cli' } };
            if (old && JSON.stringify(decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(old.content))) !== JSON.stringify(content)) throw new Error('session_output_identity_conflict');
        }
        const verified = new Set<string>(), cleaners: Array<() => void> = [];
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            const deliveries = entries.map(entry => new Promise<void>(resolve => {
                const done = () => { verified.add(entry.localId); resolve(); };
                const waiters = this.deliveryWaiters.get(entry.localId) ?? new Set<() => void>();
                waiters.add(done); this.deliveryWaiters.set(entry.localId, waiters);
                cleaners.push(() => { waiters.delete(done); if (!waiters.size) this.deliveryWaiters.delete(entry.localId); });
            }));
            for (const entry of entries) this.enqueueSessionProtocolEnvelope(entry.envelope, false, entry.localId, true, true);
            this.sendSync.invalidate();
            await Promise.race([Promise.all(deliveries), new Promise<void>(resolve => { timeout = setTimeout(resolve, 12000); })]);
            return entries.filter(entry => verified.has(entry.localId)).map(entry => entry.localId);
        } finally { clearTimeout(timeout); for (const clean of cleaners) clean(); }
    }

    /**
     * Send a generic agent message to the session using ACP (Agent Communication Protocol) format.
     * Works for any agent type (Gemini, Codex, Claude, etc.) - CLI normalizes to unified ACP format.
     * 
     * @param provider - The agent provider sending the message (e.g., 'gemini', 'codex', 'claude')
     * @param body - The message payload (type: 'message' | 'reasoning' | 'tool-call' | 'tool-result')
     */
    sendAgentMessage(provider: 'gemini' | 'codex' | 'claude' | 'opencode' | 'openclaw' | 'agy', body: ACPMessageData) {
        let content = {
            role: 'agent',
            content: {
                type: 'acp',
                provider,
                data: body
            },
            meta: {
                sentFrom: 'cli'
            }
        };

        logger.debug(`[SOCKET] Sending ACP message from ${provider}:`, { type: body.type, hasMessage: 'message' in body });

        this.enqueueMessage(content);
    }

    getAgentState(): AgentState | null {
        return this.agentState;
    }

    sendSessionEvent(event: {
        type: 'switch', mode: 'local' | 'remote'
    } | {
        type: 'message', message: string
    } | {
        type: 'permission-mode-changed', mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan'
    } | {
        type: 'ready'
    }, id?: string) {
        let content = {
            role: 'agent',
            content: {
                id: id ?? randomUUID(),
                type: 'event',
                data: event
            }
        };
        this.enqueueMessage(content);
    }

    /**
     * Send a ping message to keep the connection alive
     */
    keepAlive(thinking: boolean, mode: 'local' | 'remote') {
        if (process.env.DEBUG) { // too verbose for production
            logger.debug(`[API] Sending keep alive message: ${thinking}`);
        }
        const time = Date.now();
        this.attentionTurnStartedAt = thinking ? this.attentionTurnStartedAt ?? time : undefined;
        this.socket.volatile.emit('session-alive', {
            sid: this.sessionId,
            time,
            thinking,
            mode,
            ...(this.attentionTurnStartedAt === undefined ? {} : { turnStartedAt: this.attentionTurnStartedAt,
                attentionVisibility: sessionAttentionVisibility(this.metadata) }),
        });
    }

    async activateWakePresence(afterSeq: number): Promise<void> {
        if (this.metadata?.lifecycleState !== 'running') throw new Error('Session is not eligible for wake presence');
        const result = await this.socket.timeout(10_000).emitWithAck('session-wake', {
            sid: this.sessionId,
            afterSeq,
            metadataVersion: this.metadataVersion,
        });
        if (result?.active !== true) throw new Error('Relay did not confirm Codex wake presence');
    }

    /**
     * Send session death message
     */
    sendSessionDeath(sleeping = false) {
        if (sleeping && this.metadata?.lifecycleState !== 'sleeping') return;
        this.socket.emit('session-end', {
            sid: this.sessionId,
            time: Date.now(),
            ...(sleeping ? { sleepMetadataVersion: this.metadataVersion } : {}),
        });
    }

    /**
     * Send usage data to the server
     */
    sendUsageData(usage: Usage, model?: string) {
        // Calculate total tokens
        const totalTokens = usage.input_tokens + usage.output_tokens + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);

        const costs = calculateCost(usage, model);

        // Transform Claude usage format to backend expected format
        const usageReport = {
            key: 'claude-session',
            sessionId: this.sessionId,
            tokens: {
                total: totalTokens,
                input: usage.input_tokens,
                output: usage.output_tokens,
                cache_creation: usage.cache_creation_input_tokens || 0,
                cache_read: usage.cache_read_input_tokens || 0
            },
            cost: {
                total: costs.total,
                input: costs.input,
                output: costs.output
            }
        }
        logger.debugLargeJson('[SOCKET] Sending usage data:', usageReport)
        this.socket.emit('usage-report', usageReport);
    }

    /**
     * Returns the latest session metadata known to the client.
     */
    getMetadata(): Metadata | null {
        return this.metadata;
    }

    /**
     * Update session metadata
     * @param handler - Handler function that returns the updated metadata
     */
    suppressNextArchiveSignal() {
        this.ignoreArchiveSignal = true;
    }

    markUserMessageDelivered(seq?: number) {
        if (seq !== undefined) recordSessionDeliveryCursor(this.sessionId, seq);
    }

    skipExistingMessages() {
        // A queued resume skips through a fixed pre-launch cursor. Its first
        // catch-up page can already contain the new request and must be routed.
        this.skipInitialMessages = this.taskResumeAfterSeq === undefined;
    }

    pauseMessageReception() {
        this.messageReceptionPaused = true;
    }

    resumeMessageReception() {
        this.messageReceptionPaused = false;
        this.receiveSync.invalidate();
    }

    hasConfirmedOutbox(): boolean {
        return Boolean(this.options.requireOutboxReceipts && !this.closed && this.relayGeneration === 0 && this.pendingOutbox.length === 0);
    }

    /** A timeout from the ordinary UI flush is not a delivery acknowledgment. */
    private async confirmSleepOutbox(waitForReceipts: boolean): Promise<boolean> {
        if (!this.options.requireOutboxReceipts || this.closed || !this.socket.connected || this.relayGeneration !== 0) return false;
        if (this.hasConfirmedOutbox()) return !this.hasPendingAttachments();
        if (!waitForReceipts) return false;
        const signal = AbortSignal.timeout(10_000);
        const sent = await Promise.race([
            this.sendSync.invalidateAndAwait().then(() => true),
            new Promise<boolean>(resolve => signal.addEventListener('abort', () => resolve(false), { once: true })),
        ]);
        return sent && this.hasConfirmedOutbox() && !this.hasPendingAttachments();
    }

    async confirmSleepCheckpoint(afterSeq: number, { waitForReceipts = true }: { waitForReceipts?: boolean } = {}): Promise<boolean> {
        if (!await this.confirmSleepOutbox(waitForReceipts)) return false;
        // Relay rows are append-only. Recheck the tail on every handoff and retain
        // only the contiguous, decrypted output prefix for this specific input.
        if (this.sleepOutputScan?.inputSeq !== afterSeq) this.sleepOutputScan = { inputSeq: afterSeq, through: afterSeq };
        return await this.verifyOutputPages(this.sleepOutputScan) && this.hasConfirmedOutbox() && !this.hasPendingAttachments();
    }

    private async synchronizeState(update: () => Promise<void>, requireAck = Boolean(this.options.receive)): Promise<void> {
        if (!requireAck) return backoff(update);
        // Confirmed handoffs must report a rejected or unknown update within a bounded time.
        for (let attempt = 0; attempt < 2; attempt++) {
            try { return await update(); } catch (error) { if (attempt === 1) throw error; }
        }
    }

    private stateAck(event: 'update-metadata' | 'update-state', payload: any, requireAck = Boolean(this.options.receive)) {
        return requireAck ? this.socket.timeout(10000).emitWithAck(event, payload) : this.socket.emitWithAck(event, payload);
    }

    updateMetadata(handler: (metadata: Metadata) => Metadata, requireAck = Boolean(this.options.receive), skipIfUnchanged = false) {
        const deadline = requireAck ? AbortSignal.timeout(22_000) : undefined;
        const update = this.metadataLock.inLock(async () => {
            await this.synchronizeState(async () => {
                if (deadline?.aborted) throw new Error('Session metadata acknowledgment timed out');
                const updated = handler(this.metadata!);
                if (skipIfUnchanged && updated === this.metadata) return;
                const generation = this.relayGeneration;
                const answer = await this.stateAck('update-metadata', { sid: this.sessionId, expectedVersion: this.metadataVersion, metadata: encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, updated)) }, requireAck);
                if (generation !== this.relayGeneration) throw new Error('Relay changed during update');
                if (answer.result === 'success') {
                    this.metadata = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.metadata));
                    this.metadataVersion = answer.version;
                } else if (answer.result === 'version-mismatch') {
                    if (answer.version > this.metadataVersion) {
                        this.metadataVersion = answer.version;
                        this.metadata = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.metadata));
                    }
                    throw new Error('Metadata version mismatch');
                } else if (requireAck) {
                    throw new Error('session_state_update_rejected');
                }
            }, requireAck);
        });
        if (!deadline) return update;
        return Promise.race([
            update,
            new Promise<never>((_, reject) => {
                deadline.addEventListener('abort', () => reject(new Error('Session metadata acknowledgment timed out')), { once: true });
            }),
        ]);
    }

    /**
     * Update session agent state
     * @param handler - Handler function that returns the updated agent state
     */
    updateAgentState(handler: (metadata: AgentState) => AgentState) {
        logger.debugLargeJson('Updating agent state', this.agentState);
        return this.agentStateLock.inLock(async () => {
            await this.synchronizeState(async () => {
                let updated = handler(this.agentState || {});
                const visibility = sessionAttentionVisibility(this.metadata);
                const kind = pendingAttentionKind(updated);
                const attention = visibility !== this.attentionVisibilitySent || kind !== pendingAttentionKind(this.agentState)
                    ? { kind, at: Date.now(), visibility } : undefined;
                const generation = this.relayGeneration;
                const answer = await this.stateAck('update-state', { sid: this.sessionId, expectedVersion: this.agentStateVersion,
                    agentState: updated ? encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, updated)) : null,
                    ...(attention ? { attention } : {}) });
                if (generation !== this.relayGeneration) throw new Error('Relay changed during update');
                if (answer.result === 'success') {
                    this.agentState = answer.agentState ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.agentState)) : null;
                    this.agentStateVersion = answer.version;
                    if (attention) this.attentionVisibilitySent = visibility;
                    logger.debug('Agent state updated', this.agentState);
                } else if (answer.result === 'version-mismatch') {
                    if (answer.version > this.agentStateVersion) {
                        this.agentStateVersion = answer.version;
                        this.agentState = answer.agentState ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.agentState)) : null;
                    }
                    throw new Error('Agent state version mismatch');
                } else if (answer.result === 'error') {
                    // console.error('Agent state update error', answer);
                    if (this.options.receive) throw new Error('session_state_update_rejected');
                    // Ordinary interactive clients preserve their existing behavior.
                }
            });
        });
    }

    /**
     * Wait for socket buffer to flush
     */
    async flush(): Promise<void> {
        await Promise.race([
            this.sendSync.invalidateAndAwait(),
            delay(10000)
        ]);
        if (!this.socket.connected) {
            return;
        }
        return new Promise((resolve) => {
            this.socket.emit('ping', () => {
                resolve();
            });
            setTimeout(() => {
                resolve();
            }, 10000);
        });
    }

    async close() {
        if (this.closed) return;
        this.closed = true;
        this.relaySwitch?.dispose();
        logger.debug('[API] socket.close() called');
        this.sendSync.stop();
        this.receiveSync.stop();
        this.clearReconnectTimers();
        this.socket.close();
        if (this.reconnectCapabilityHeld) {
            releaseReconnectCapabilityMonitor();
            this.reconnectCapabilityHeld = false;
        }
    }

    private startSmartReconnect() {
        if (this.closed || this.reconnectInterval) return;

        this.reconnectInterval = setInterval(() => {
            if (this.closed || this.socket.connected) {
                this.clearReconnectTimers();
                return;
            }
            if (!shouldReconnect()) {
                logger.debug('[API] Still not ready to reconnect');
                return;
            }
            logger.debug('[API] Attempting reconnect');
            this.socket.connect();
        }, 3000);

        if (shouldReconnect()) {
            logger.debug('[API] Network available — reconnecting in 1s');
            this.reconnectTimeout = setTimeout(() => {
                this.reconnectTimeout = null;
                if (!this.closed && !this.socket.connected && shouldReconnect()) this.socket.connect();
            }, 1000);
        }
    }

    private clearReconnectTimers() {
        if (this.reconnectInterval) {
            clearInterval(this.reconnectInterval);
            this.reconnectInterval = null;
        }
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
    }
}
