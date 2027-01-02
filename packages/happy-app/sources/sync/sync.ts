import Constants from 'expo-constants';
import * as Device from 'expo-device';
import { apiSocket, getCurrentAppState, getHappyClientId } from '@/sync/apiSocket';
import { notifyUnreadMessage } from '@/sync/webTabTitle';
import { AuthCredentials } from '@/auth/tokenStorage';
import { Encryption } from '@/sync/encryption/encryption';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { storage } from './storage';
import { MachinePresence, mergeMachineSnapshot } from './machinePresence';
// Circular at module level (ops.ts imports sync) but safe: both sides only
// touch each other's exports at runtime, never during module initialization.
import { machineSetIdleSleepMinutes, sessionSetAgentModes, sessionUpdateLastMeaningfulMessageAt } from './ops';
import { isMachineOnline } from '@/utils/machineUtils';
import { rigComposerClear } from './rigComposer';
import { getImageAttachmentSendPlan, isAttachmentAllowedByPolicy } from './attachmentSupport';
import {
    errorMessageFromUnknown,
    formatAttachmentDiagnosticForLog,
    getAttachmentDiagnostic,
} from './attachmentDiagnostics';
import { ApiEphemeralUpdateSchema, ApiMessage, ApiUpdateContainerSchema } from './apiTypes';
import type { ApiEphemeralActivityUpdate } from './apiTypes';
import { Session, Machine } from './storageTypes';
import { InvalidateSync } from '@/utils/sync';
import { kvBulkGet, kvMutate } from './apiKv';
import { SESSION_ATTENTION_PREFIX, RelaySessionAttentionSchema, decodeAttentionItem, encodeAttentionValue, type SessionAttentionRecords } from './sessionAttention';
import { dotDrafts } from './dotDrafts';
import { loadDotDraft, saveDotDraft, loadSessionAttention, saveSessionAttention, loadSettings, loadProfile, loadPurchases } from './persistence';
import { delay } from '@/utils/time';
import { ActivityUpdateAccumulator } from './reducer/activityUpdateAccumulator';
import { randomUUID, getRandomBytes } from 'expo-crypto';
import { deriveKey } from '@/encryption/deriveKey';
import { DOT_FILE_LIMIT, dotFileMachines } from '@/utils/dotFile';
import { dotFileRecipients } from './dotHostRead';
import * as Notifications from 'expo-notifications';
import { syncCurrentPushToken } from './pushRegistration';
import { Platform, AppState, type AppStateStatus } from 'react-native';
import { isRunningOnMac } from '@/utils/platform';
import { NormalizedMessage, normalizeRawMessage, RawRecord } from './typesRaw';
import type { DotConfirmationAction, DotDispatchOverride } from '@slopus/happy-wire';
import { applySettings, Settings, settingsDefaults, settingsParse, settingsToSyncPayload, SUPPORTED_SCHEMA_VERSION } from './settings';
import { Profile, profileParse } from './profile';
import { loadPendingSettings, savePendingSettings } from './persistence';
import {
    initializeTracking,
    trackGitHubConnected,
    trackMessageSent,
    tracking,
    trackPaywallCancelled,
    trackPaywallError,
    trackPaywallPresented,
    trackPaywallPurchased,
    trackPaywallRestored,
} from '@/track';
import type { MessageSentSource } from '@/track';
import { parseToken } from '@/utils/parseToken';
import { RevenueCat, LogLevel, PaywallResult } from './revenueCat';
import { getServerUrl, getVerifiedRelayIdentity } from './serverConfig';
import { normalizeServerUrl } from '@slopus/happy-wire/serverUrl';
import { config } from '@/config';
import { log } from '@/log';
import { gitStatusSync } from './gitStatusSync';
import { AsyncLock } from '@/utils/lock';
import { voiceHooks } from '@/realtime/hooks/voiceHooks';
import { compareMessagesDesc, Message } from './typesMessage';
import { createReducer, reducer } from './reducer/reducer';
import { EncryptionCache } from './encryption/encryptionCache';
import { systemPrompt } from './prompt/systemPrompt';
import { fetchArtifact, fetchArtifacts, createArtifact, updateArtifact } from './apiArtifacts';
import { DecryptedArtifact, Artifact, ArtifactCreateRequest, ArtifactUpdateRequest } from './artifactTypes';
import { ArtifactEncryption } from './encryption/artifactEncryption';
import { getFriendsList, getUserProfile } from './apiFriends';
import { fetchFeed } from './apiFeed';
import { FeedItem } from './feedTypes';
import { UserProfile } from './friendTypes';
import { resolveControlHandoffDirection } from './controlHandoff';
import { resolveMessageDeliveryMeta, resolveMessageModeMeta, UnsupportedPermissionModeError } from './messageMeta';
import type { AttachmentPreview, UploadedAttachment } from './attachmentTypes';
import { downloadEncryptedAttachment, requestAttachmentUpload, uploadEncryptedBlob } from './apiAttachments';
import { decryptBlob, encryptBlob } from '@/encryption/blob';
import { encryptBox } from '@/encryption/libsodium';
import { dotFileOwnerContextBytes } from '@slopus/happy-wire';
import { sha256Bytes } from './dotKvCrypto';
import { readFileBytes } from '@/utils/readFileBytes';
import { Modal } from '@/modal';
import { t } from '@/text';
import { isRigMetadataV1, rigCanUseAttachments, usesControlledSessionUi } from './rig';
import { fetchProjects as fetchProjectRecords } from './apiProjects';
import { decryptProjectRecord, loadProjectAvatar, type DecryptedProjectRecord } from './projects';
import type { Project, ProjectAvatar } from './projectTypes';
import { readWithDeadline, retrySessionRead } from './sessionRead';
import { SessionMessagePreloader } from './sessionMessagePreloader';
import { messagePlanMode } from './messagePlanMode';
import { loadSessionAvatar } from './sessionAvatars';
import { SessionAvatarHydrator } from './SessionAvatarHydrator';
import { sessionAvatarDescriptorSchema, sessionAvatarRevisionSchema, sameSessionAvatar } from './sessionAvatarTypes';
import { releaseSpawnedSession } from './spawnRequestId';
import { fetchSessionById, fetchSessionDirectory, fetchSessionDirectoryPage, SessionDirectoryHttpError, type SessionHydrationRecord } from './sessionDirectory';
import { readTestloopDotsMetadata } from './testloopDots';
import { testloopDotsKind } from './testloopDotsList';
import { isSleepingSession } from './sessionArchive';
import { isMeaningfulSessionMessage, mergeActivityTimestamp, normalizeActivityTimestamp, SESSION_MESSAGE_BATCH_BYTES, SESSION_MESSAGE_HTTP_BODY_LIMIT, SESSION_MESSAGE_POST_MAX_COUNT } from '@slopus/happy-wire';

type V3GetSessionMessagesResponse = {
    messages: ApiMessage[];
    hasMore: boolean;
};

// Sentinel used as `before_seq` for the very first backward fetch of a
// session. It must exceed any real `seq` value the server can produce.
// `seq` is stored as Postgres int4 on the server, so the maximum is
// 2_147_483_647. We use that exact upper bound to keep the request safely
// within int4 while still being effectively "infinite" for any session.
const SEQ_BACKWARD_INITIAL_SENTINEL = 2_147_483_647;

type V3PostSessionMessagesResponse = {
    messages: Array<{
        id: string;
        seq: number;
        localId: string | null;
        createdAt: number;
        updatedAt: number;
    }>;
};

type OutboxMessage = {
    kind: 'user' | 'attachment' | 'notice';
    localId: string;
    content: string;
    meaningful?: boolean;
    settleRelay?: (sent: boolean) => void;
};

// Ciphertext and the IDs generated by the outbox are ASCII.
const MESSAGE_BATCH_WRAPPER_BYTES = '{"messages":[]}'.length;
function messageRequestRowBytes(message: OutboxMessage): number {
    return JSON.stringify({ localId: message.localId, content: '' }).length + message.content.length;
}

type SendMessageOptions = {
    deliveryMode?: 'queue' | 'steer';
    displayText?: string;
    source?: MessageSentSource;
    dotExecution?: boolean;
    dispatchOverride?: DotDispatchOverride;
    speed?: DotDispatchOverride['speed'];
    oncePermission?: string;
    workReference?: import('@slopus/happy-wire').DotWorkReference;
    dotConfirmationAction?: DotConfirmationAction;
    confirmationSeq?: number;
    /** Optional image attachments to send before the text message. */
    attachments?: AttachmentPreview[];
    /** Already-uploaded attachments to emit as file events without re-uploading. */
    uploadedAttachments?: UploadedAttachment[];
    /** Wait until the outbox reaches the server before resolving. */
    awaitDelivery?: boolean;
    /** Cancel before outbox acceptance; queued messages are not recalled. */
    signal?: AbortSignal;
    /** Synchronous commit notification, before a caller can cancel its UI flow. */
    onAccepted?: () => void;
    /** Re-check the composer's destination after asynchronous preparation. */
    isCurrent?: () => boolean;
};

function sameBytes(a: Uint8Array | null | undefined, b: Uint8Array | null): boolean {
    if (a === undefined) return false;
    if (a === null || b === null) return a === b;
    if (a.length !== b.length) return false;
    for (let index = 0; index < b.length; index += 1) {
        if (a[index] !== b[index]) return false;
    }
    return true;
}

function avatarDescriptorKey(descriptor: NonNullable<DecryptedProjectRecord['avatar']>): string {
    return `${descriptor.ref}:${descriptor.version}`;
}

export type DispatchHistory = {
    messages: Message[];
    older: boolean;
    newer: boolean;
    load: (direction: 'older' | 'newer', signal: AbortSignal) => Promise<void>;
};

class Sync {
    /** Also used for missed offline deletion events after authoritative Dot rotation. */
    forgetDeletedDotSession(sessionId: string): void {
            this.sessionAvatars.cancel(sessionId);

            // Remove session from storage
            storage.getState().deleteSession(sessionId);

            // Remove encryption keys from memory
            this.encryption.removeSessionEncryption(sessionId);

            // Clear any cached git status
            gitStatusSync.clearForSession(sessionId);
            this.messagePreloader.cancel(sessionId);
            this.historyReads.get(sessionId)?.abort();
            this.historyPrefetchSessions.delete(sessionId);
            this.olderMessagesPrefetchAttempts.delete(sessionId);
            this.preloadedPlanModes.delete(sessionId);
            this.messagesSync.get(sessionId)?.stop();
            this.messagesSync.delete(sessionId);
            this.streamActivity.delete(sessionId);
            this.streamMessages.delete(sessionId);
            this.sendSync.delete(sessionId);
            this.sendAbortControllers.get(sessionId)?.abort();
            for (const message of this.pendingOutbox.get(sessionId) ?? []) message.settleRelay?.(false);
            this.pendingOutbox.delete(sessionId);
            this.sessionLastSeq.delete(sessionId);
            this.sessionOldestSeq.delete(sessionId);
            this.sessionMessageLocks.delete(sessionId);
            this.sessionMessageQueue.delete(sessionId);
            this.sessionQueueProcessing.delete(sessionId);
            this.projectsSync.invalidate();

    }

    private static readonly BACKGROUND_SEND_TIMEOUT_MS = 30_000;
    encryption!: Encryption;
    serverID!: string;
    anonID!: string;
    private credentials!: AuthCredentials;
    public encryptionCache = new EncryptionCache();
    private sessionsSync: InvalidateSync;
    private attentionSync: InvalidateSync;
    private attentionReadSync: InvalidateSync;
    private mobileAttentionSync: InvalidateSync;
    private attentionUnsubscribe?: () => void;
    private attentionScope = '';
    private attentionHydratedIds = new Set<string>();
    private attentionFlushTimer?: ReturnType<typeof setTimeout>;
    private projectsSync: InvalidateSync;
    private historyReads = new Map<string, AbortController>();
    private messagesSync = new Map<string, InvalidateSync>();
    private messagePreloader = new SessionMessagePreloader((sessionId, signal) => this.preloadLatestPage(sessionId, signal));
    private historyPrefetchSessions = new Set<string>();
    private olderMessagesPrefetching = new Set<string>();
    private olderMessagesPrefetchAttempts = new Map<string, number>();
    private preloadedPlanModes = new Map<string, Session['permissionMode']>();
    private sendSync = new Map<string, InvalidateSync>();
    private sendAbortControllers = new Map<string, AbortController>();
    private sessionLastSeq = new Map<string, number>();
    // Lowest seq value we have already fetched and applied for a session.
    // Used as the cursor for backward pagination when the user scrolls up to
    // load older history. Set after the initial latest-page fetch and
    // advanced downward by loadOlderMessages.
    private sessionOldestSeq = new Map<string, number>();
    private pendingOutbox = new Map<string, OutboxMessage[]>();
    private sessionMessageQueue = new Map<string, NormalizedMessage[]>();
    private sessionQueueProcessing = new Set<string>();
    private sessionMessageLocks = new Map<string, AsyncLock>();
    private sessionDataKeys = new Map<string, Uint8Array>(); // Store session data encryption keys internally
    private machineDataKeys = new Map<string, Uint8Array>(); // Store machine data encryption keys internally
    private artifactDataKeys = new Map<string, Uint8Array>(); // Store artifact data encryption keys internally
    // Project data keys are account secrets and remain private to Sync. They
    // are intentionally never copied into Zustand or row/display data.
    private projectDataKeys = new Map<string, Uint8Array | null>();
    private readonly sessionAvatars = new SessionAvatarHydrator({
        read: (id) => storage.getState().sessions[id],
        load: async (id, descriptor, signal) => this.credentials
            ? await loadSessionAvatar(this.credentials, this.encryption, id, descriptor, signal)
            : null,
        publish: (id, avatar) => {
            const session = storage.getState().sessions[id];
            if (session) storage.getState().applySessions([{ ...session, avatar }]);
        },
    });
    private projectAvatarCache = new Map<string, ProjectAvatar>();
    private projectAvatarInFlight = new Map<string, Promise<ProjectAvatar | null>>();
    private projectAvatarDescriptors = new Map<string, string>();
    private projectAvatarGenerations = new Map<string, number>();
    private settingsSync: InvalidateSync;
    private profileSync: InvalidateSync;
    private purchasesSync: InvalidateSync;
    private machinesSync: InvalidateSync;
    private machineRead = 0;
    private presence = new MachinePresence(
        id => storage.getState().machines[id],
        machine => storage.getState().applyMachines([machine]),
        async id => (await apiSocket.machineRPC<{ online: boolean }, {}>(id, 'machine-presence', {}))?.online === true,
        () => this.machinesSync.invalidate(),
    );
    private pushTokenSync: InvalidateSync;
    private nativeUpdateSync: InvalidateSync;
    private artifactsSync: InvalidateSync;
    private friendsSync: InvalidateSync;
    private friendRequestsSync: InvalidateSync;
    private feedSync: InvalidateSync;
    private activityAccumulator: ActivityUpdateAccumulator;
    private pendingSettings: Partial<Settings> = loadPendingSettings();
    private appState: AppStateStatus = AppState.currentState;
    private backgroundSendTimeout: ReturnType<typeof setTimeout> | null = null;
    private backgroundSendNotificationId: string | null = null;
    private backgroundSendStartedAt: number | null = null;
    private updatesSubscribed = false;
    revenueCatInitialized = false;

    // Generic locking mechanism
    private recalculationLockCount = 0;
    private lastRecalculationTime = 0;

    constructor() {
        // Only a successful directory read can establish an empty account.
        // Machine discovery runs independently and must not delay the list.
        this.sessionsSync = new InvalidateSync(async () => {
            const scope = this.credentials;
            const endpoint = getServerUrl();
            const current = () => !!scope && this.credentials === scope && endpoint === getServerUrl();
            if (storage.getState().sessionsReadError) storage.setState({ sessionsReadError: false });
            const ok = await retrySessionRead(() => readWithDeadline(signal => this.fetchSessions(undefined, signal), undefined, 20000), current);
            if (!current()) return;
            if (!ok) storage.setState({ sessionsReadError: true });
            else if (!storage.getState().isDataReady) storage.getState().applyReady();
        });
        this.attentionSync = new InvalidateSync(this.fetchSessionAttention);
        this.attentionReadSync = new InvalidateSync(this.flushAttentionReads);
        this.mobileAttentionSync = new InvalidateSync(this.fetchMobileSessionAttention);
        this.projectsSync = new InvalidateSync(this.fetchProjects);
        this.settingsSync = new InvalidateSync(this.syncSettings);
        this.profileSync = new InvalidateSync(this.fetchProfile);
        this.purchasesSync = new InvalidateSync(this.syncPurchases);
        this.machinesSync = new InvalidateSync(this.fetchMachines);
        this.nativeUpdateSync = new InvalidateSync(this.fetchNativeUpdate);
        this.artifactsSync = new InvalidateSync(this.fetchArtifactsList);
        this.friendsSync = new InvalidateSync(this.fetchFriends);
        this.friendRequestsSync = new InvalidateSync(this.fetchFriendRequests);
        this.feedSync = new InvalidateSync(this.fetchFeed);

        const registerPushToken = async () => {
            await this.registerPushToken();
        }
        this.pushTokenSync = new InvalidateSync(registerPushToken);
        this.activityAccumulator = new ActivityUpdateAccumulator(this.flushActivityUpdates.bind(this), 2000);

        // Listen for app state changes to refresh purchases
        AppState.addEventListener('change', (nextAppState) => {
            this.appState = nextAppState;
            if (nextAppState === 'active') dotDrafts.refresh();
            else dotDrafts.flush();
            this.flushStreamActivity();
            this.flushStreamMessages();
            storage.setState({ appIsActive: getCurrentAppState() === 'active' });
            if (nextAppState === 'active') {
                this.attentionSync.invalidate();
                this.refreshMobileSessionAttention();
            }

            // Notify server of focus state for push notification routing.
            // Mobile: AppState.currentState reflects fg/bg directly.
            // Web/desktop: visibilitychange/focus listeners below drive this same path
            // by updating this.appState too — re-derive via getCurrentAppState() so
            // the wire value matches what the server uses for suppression.
            apiSocket.sendAppState(getCurrentAppState());

            if (nextAppState === 'active') {
                const shouldFailAfterResume = this.backgroundSendStartedAt !== null
                    && this.hasPendingOutboxMessages()
                    && (Date.now() - this.backgroundSendStartedAt) >= Sync.BACKGROUND_SEND_TIMEOUT_MS;
                void this.cancelBackgroundSendTimeoutNotification();
                this.clearBackgroundSendWatchdog();
                if (shouldFailAfterResume) {
                    void this.notifyMessageSendFailed();
                    this.failPendingOutboxMessages('Message failed to send in background after 30s. Please retry.');
                }
                log.log('📱 App became active');
                this.purchasesSync.invalidate();
                this.profileSync.invalidate();
                this.machinesSync.invalidate();
                this.pushTokenSync.invalidate();
                this.sessionsSync.invalidate();
                this.nativeUpdateSync.invalidate();
                log.log('📱 App became active: Invalidating artifacts sync');
                this.artifactsSync.invalidate();
                this.friendsSync.invalidate();
                this.friendRequestsSync.invalidate();
                this.feedSync.invalidate();

                // Refresh the open chat's message log on resume. While the app is
                // backgrounded the data socket is suspended/dropped, so any messages
                // the agent produced while away arrive with no live `update` to apply
                // them. The invalidations above only refresh the session LIST, not the
                // viewing session's messages — without this the visible chat stays
                // stale until the user leaves and re-enters it (it only re-fetches on a
                // fresh SessionView mount). getMessagesSync does a bounded forward sync;
                // reconnect can request another pass if the network is still down.
                const resumeViewingSessionId = storage.getState().currentViewingSessionId;
                if (resumeViewingSessionId) {
                    this.historyReads.get(resumeViewingSessionId)?.abort();
                    this.onSessionVisible(resumeViewingSessionId, true);
                }
            } else {
                log.log(`📱 App state changed to: ${nextAppState}`);
                this.maybeStartBackgroundSendWatchdog();
            }
        });

        // Web/desktop: AppState alone doesn't capture tab focus/visibility.
        // Notify server when the tab becomes hidden, regains visibility,
        // or window focus changes — so push routing can suppress only when
        // the user is actually looking at this client.
        if (Platform.OS === 'web' && typeof document !== 'undefined') {
            const broadcast = (event: Event) => {
                if (event.type === 'focus' || (event.type === 'visibilitychange' && document.visibilityState === 'visible')) {
                    this.machinesSync.invalidate();
                }
                const state = storage.getState();
                const active = getCurrentAppState() === 'active';
                if (active && !state.appIsActive) dotDrafts.refresh();
                if (!active) dotDrafts.flush();
                storage.setState({ appIsActive: active });
                apiSocket.sendAppState(getCurrentAppState());
                // A window can regain focus without AppState changing.
                if (active && !state.appIsActive) {
                    if (state.sessionsReadError || event.type === 'visibilitychange') this.sessionsSync.invalidate();
                    if (state.currentViewingSessionId) this.getMessagesSync(state.currentViewingSessionId).invalidate();
                }
            };
            document.addEventListener('visibilitychange', broadcast);
            window.addEventListener('focus', broadcast);
            window.addEventListener('blur', broadcast);
        }
    }

    private fetchSessionAttention = async () => {
        const credentials = this.credentials;
        const scope = this.attentionScope;
        if (!credentials || !scope) return;
        const ids = Object.keys(storage.getState().sessions);
        for (let offset = 0; offset < ids.length; offset += 100) {
            const chunk = ids.slice(offset, offset + 100);
            const result = await kvBulkGet(credentials, chunk.map(id => SESSION_ATTENTION_PREFIX + id));
            if (this.credentials !== credentials || this.attentionScope !== scope) return;
            for (const id of chunk) this.attentionHydratedIds.add(id);
            const records = Object.fromEntries(result.values.map(decodeAttentionItem).filter(item => item !== null));
            if (Object.keys(records).length) storage.getState().applySessionAttention(records);
        }
    };

    private scheduleAttentionFlush() {
        const pending = Object.values(storage.getState().sessionAttention)
            .filter(record => record.pendingRead || record.pendingEvent || record.pendingProjection);
        if (!pending.length) return;
        // Server-side update-state / session-alive / push-event emit kv-batch-update right
        // alongside session updates. Brief coalescing lets authoritative server KV updates
        // land first and avoids racing POST /v1/kv with stale versions (HTTP 409).
        const hasServerOwnedPending = pending.some(record => record.pendingProjection || record.pendingEvent);
        const delayMs = hasServerOwnedPending ? 300 : 50;
        if (this.attentionFlushTimer) clearTimeout(this.attentionFlushTimer);
        this.attentionFlushTimer = setTimeout(() => {
            this.attentionFlushTimer = undefined;
            this.attentionReadSync.invalidate();
        }, delayMs);
    }

    private refreshMobileSessionAttention() {
        if (Platform.OS === 'ios' && storage.getState().appIsActive) this.mobileAttentionSync.invalidate();
    }

    private fetchMobileSessionAttention = async () => {
        const credentials = this.credentials;
        const endpoint = getServerUrl();
        if (!credentials || !this.attentionScope) return;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10_000);
        try {
            const response = await apiSocket.request('/v1/session-attention', { signal: controller.signal });
            if (response.status !== 404 && !response.ok) throw new Error(`Failed to load session reminders (${response.status})`);
            const items = response.status === 404 ? null : RelaySessionAttentionSchema.parse(await response.json()).items;
            if (this.credentials !== credentials || getServerUrl() !== endpoint) return;
            storage.setState({ relaySessionAttention: items });
        } finally {
            clearTimeout(timeout);
        }
    };

    private flushAttentionReads = async () => {
        const credentials = this.credentials;
        const scope = this.attentionScope;
        if (!credentials || !scope) return;
        const initialPending = Object.entries(storage.getState().sessionAttention)
            .filter(([, record]) => record.pendingRead || record.pendingEvent || record.pendingProjection);
        if (!initialPending.length) return;

        // Hydrate any unhydrated or unknown-version (-1) session attention keys before
        // mutating so fresh page loads never send stale version=-1 writes (HTTP 409).
        const toHydrate = initialPending
            .filter(([id, record]) => !this.attentionHydratedIds.has(id) || record.version < 0)
            .map(([id]) => id);
        for (let offset = 0; offset < toHydrate.length; offset += 100) {
            const chunk = toHydrate.slice(offset, offset + 100);
            const fetched = await kvBulkGet(credentials, chunk.map(id => SESSION_ATTENTION_PREFIX + id));
            if (this.credentials !== credentials || this.attentionScope !== scope) return;
            for (const id of chunk) this.attentionHydratedIds.add(id);
            const records = Object.fromEntries(fetched.values.map(decodeAttentionItem).filter(item => item !== null));
            if (Object.keys(records).length) storage.getState().applySessionAttention(records);
        }

        const pending = Object.entries(storage.getState().sessionAttention)
            .filter(([, record]) => record.pendingRead || record.pendingEvent || record.pendingProjection);
        for (let offset = 0; offset < pending.length; offset += 100) {
            const batch = pending.slice(offset, offset + 100);
            const result = await kvMutate(credentials, batch.map(([id, record]) => ({ key: SESSION_ATTENTION_PREFIX + id, value: encodeAttentionValue(record), version: record.version })));
            if (this.credentials !== credentials || this.attentionScope !== scope) return;
            if (result.success) {
                const records: SessionAttentionRecords = {};
                for (const item of result.results) {
                    const id = item.key.slice(SESSION_ATTENTION_PREFIX.length);
                    const sent = batch.find(([key]) => key === id)?.[1];
                    if (sent) records[id] = { ...sent, version: item.version, pendingRead: false, pendingEvent: false, pendingProjection: false };
                }
                storage.getState().applySessionAttention(records);
                this.refreshMobileSessionAttention();
            } else {
                const records = Object.fromEntries(result.errors.filter(item => item.value !== null).map(item => decodeAttentionItem({ ...item, value: item.value! })).filter(item => item !== null));
                for (const error of result.errors.filter(item => item.value === null)) {
                    const id = error.key.slice(SESSION_ATTENTION_PREFIX.length);
                    const sent = batch.find(([key]) => key === id)?.[1];
                    if (sent) records[id] = { ...sent, version: error.version, pendingRead: false, pendingEvent: sent.pendingEvent, pendingProjection: sent.pendingProjection, read: true };
                }
                storage.getState().applySessionAttention(records);
            }
        }
    };

    private publishSessionResult = async (sessionId: string, kind: 'done' | 'failed', seq: number, at: number, errorCode?: string) => {
        const state = storage.getState();
        const previous = state.sessionAttention[sessionId];
        if (previous?.seq !== undefined && previous.seq > seq) return;
        if (previous?.seq === seq && (previous.kind === kind || previous.kind === 'failed')) return;
        state.applySessionAttention({ [sessionId]: {
            kind, eventId: `${kind}:${seq}`, seq, at,
            read: state.appIsActive && state.currentViewingSessionId === sessionId,
            version: previous?.version ?? -1, pendingEvent: true,
            ...(errorCode ? { errorCode } : {}),
        } });
    };

    async create(credentials: AuthCredentials, encryption: Encryption) {
        this.sessionAvatars.clear();
        this.credentials = credentials;
        this.encryption = encryption;
        this.anonID = encryption.anonID;
        this.serverID = parseToken(credentials.token);
        await this.#init();

        // Await settings sync to have fresh settings
        await this.settingsSync.awaitQueue();

        // Await profile sync to have fresh profile
        await this.profileSync.awaitQueue();

        // Await purchases sync to have fresh purchases
        await this.purchasesSync.awaitQueue();
    }

    async restore(credentials: AuthCredentials, encryption: Encryption) {
        this.sessionAvatars.clear();
        // NOTE: No awaiting anything here, we're restoring from a disk (ie app restarted)
        // Purchases sync is invalidated in #init() and will complete asynchronously
        this.credentials = credentials;
        this.encryption = encryption;
        this.anonID = encryption.anonID;
        this.serverID = parseToken(credentials.token);
        await this.#init();
    }

    /**
     * Update live sync credentials and attention cache scope after switching to
     * another verified access URL of the exact same Relay instance.
     */
    applySameRelaySwitch(credentials: AuthCredentials, nextServerUrl: string) {
        this.credentials = credentials;
        this.serverID = parseToken(credentials.token);
        const nextScope = `${normalizeServerUrl(nextServerUrl)}|${this.serverID}`;
        if (nextScope !== this.attentionScope) {
            const state = storage.getState();
            saveSessionAttention(nextScope, state.sessionAttention, state.unreadSessionIds);
            this.attentionScope = nextScope;
        }
    }

    /**
     * Tear down all per-account in-memory sync state, keys, timers, subscriptions,
     * and store projections so a verified account switch can initialize cleanly
     * in the same runtime without leaking any previous account's data.
     */
    resetForAccountSwitch() {
        this.attentionUnsubscribe?.();
        this.attentionUnsubscribe = undefined;
        if (this.attentionFlushTimer) {
            clearTimeout(this.attentionFlushTimer);
            this.attentionFlushTimer = undefined;
        }
        if (this.activityTimer) {
            clearTimeout(this.activityTimer);
            this.activityTimer = undefined;
        }
        if (this.backgroundSendTimeout) {
            clearTimeout(this.backgroundSendTimeout);
            this.backgroundSendTimeout = null;
        }
        this.backgroundSendNotificationId = null;
        this.backgroundSendStartedAt = null;
        this.attentionHydratedIds.clear();
        this.attentionScope = '';
        this.streamActivity.clear();
        this.presence.reset();
        this.sessionAvatars.clear();
        this.projectAvatarCache.clear();
        this.projectAvatarInFlight.clear();
        this.projectAvatarDescriptors.clear();
        this.projectAvatarGenerations.clear();
        for (const controller of this.historyReads.values()) controller.abort();
        this.historyReads.clear();
        for (const controller of this.sendAbortControllers.values()) controller.abort();
        this.sendAbortControllers.clear();
        this.messagesSync.clear();
        this.sendSync.clear();
        this.historyPrefetchSessions.clear();
        this.olderMessagesPrefetching.clear();
        this.olderMessagesPrefetchAttempts.clear();
        this.preloadedPlanModes.clear();
        this.sessionLastSeq.clear();
        this.sessionOldestSeq.clear();
        this.pendingOutbox.clear();
        this.sessionMessageQueue.clear();
        this.sessionQueueProcessing.clear();
        this.sessionMessageLocks.clear();
        this.sessionDataKeys.clear();
        this.machineDataKeys.clear();
        this.artifactDataKeys.clear();
        this.projectDataKeys.clear();
        this.pendingSettings = {};
        this.revenueCatInitialized = false;
        this.machineRead++;
        dotDrafts.stop();
        apiSocket.disconnect();
        const { settings, version } = loadSettings();
        storage.setState({
            settings,
            settingsVersion: version,
            purchases: loadPurchases(),
            profile: loadProfile(),
            sessions: {},
            machines: {},
            projects: {},
            artifacts: {},
            friends: {},
            users: {},
            feedItems: [],
            feedHead: null,
            feedTail: null,
            feedHasMore: false,
            feedLoaded: false,
            friendsLoaded: false,
            sessionsData: null,
            sessionListViewData: null,
            sessionMessages: {},
            pathGitStatus: {},
            pathGitStatusFiles: {},
            pathProjectFiles: {},
            sessionFileCache: {},
            isDataReady: false,
            sessionsReadError: false,
            machineDirectory: 'loading',
            messageReadErrors: new Set<string>(),
            unreadSessionIds: new Set<string>(),
            sessionAttention: {},
            relaySessionAttention: undefined,
            currentViewingSessionId: null,
            archivingSessionIds: new Set<string>(),
            dormantDirectoryLoading: false,
            dormantDirectoryLoaded: false,
            dormantDirectoryHasMore: false,
            dormantDirectoryCursor: null,
        });
    }

    async #init() {

        this.attentionUnsubscribe?.();
        if (this.attentionFlushTimer) {
            clearTimeout(this.attentionFlushTimer);
            this.attentionFlushTimer = undefined;
        }
        this.attentionHydratedIds.clear();
        this.attentionScope = `${getServerUrl()}|${this.serverID}`;
        const account = this.encryption;
        // The generic KV backoff replays requests forever. Drafts always restart
        // with a read, including after a lost mutation response.
        const once = <T>(run: () => Promise<T>) => run();
        dotDrafts.start({
            current: () => this.encryption === account && this.attentionScope === `${getServerUrl()}|${this.serverID}`,
            load: (key, id) => loadDotDraft(this.attentionScope, key, id),
            save: (key, draft) => saveDotDraft(this.attentionScope, key, draft),
            read: keys => kvBulkGet(this.credentials, keys, once),
            write: change => kvMutate(this.credentials, [change], once),
            encrypt: value => account.encryptRaw(value),
            decrypt: value => account.decryptRaw(value),
        });
        const cachedAttention = loadSessionAttention(this.attentionScope);
        storage.setState({ sessionAttention: cachedAttention.records, relaySessionAttention: undefined,
            unreadSessionIds: new Set(cachedAttention.unread), appIsActive: getCurrentAppState() === 'active' });
        this.attentionUnsubscribe = storage.subscribe((state, previous) => {
            if (state.sessionAttention !== previous.sessionAttention || state.unreadSessionIds !== previous.unreadSessionIds) {
                saveSessionAttention(this.attentionScope, state.sessionAttention, state.unreadSessionIds);
                if (Object.values(state.sessionAttention).some(record => record.pendingRead || record.pendingEvent || record.pendingProjection)) this.scheduleAttentionFlush();
            }
            if (state.currentViewingSessionId !== previous.currentViewingSessionId
                || state.settings.alwaysPushToPhone !== previous.settings.alwaysPushToPhone || state.appIsActive !== previous.appIsActive) {
                apiSocket.sendAppState(getCurrentAppState());
                if (state.appIsActive && state.currentViewingSessionId) state.markSessionRead(state.currentViewingSessionId);
            }
        });

        // Subscribe to updates
        this.subscribeToUpdates();

        // Sync initial PostHog opt-out state with stored settings
        if (tracking) {
            const currentSettings = storage.getState().settings;
            if (currentSettings.analyticsOptOut) {
                tracking.optOut();
            } else {
                tracking.optIn();
            }
        }

        // Invalidate sync
        log.log('🔄 #init: Invalidating all syncs');
        this.sessionsSync.invalidate();
        this.attentionSync.invalidate();
        this.scheduleAttentionFlush();
        this.refreshMobileSessionAttention();
        this.settingsSync.invalidate();
        this.profileSync.invalidate();
        this.purchasesSync.invalidate();
        this.machinesSync.invalidate();
        this.pushTokenSync.invalidate();
        this.nativeUpdateSync.invalidate();
        this.friendsSync.invalidate();
        this.friendRequestsSync.invalidate();
        this.artifactsSync.invalidate();
        this.feedSync.invalidate();
        log.log('🔄 #init: All syncs invalidated, including artifacts');
    }


    onSessionVisible = (sessionId: string, recovering = false) => {
        releaseSpawnedSession(sessionId);
        this.historyPrefetchSessions.add(sessionId);
        const messages = this.getMessagesSync(sessionId);
        if (recovering) messages.invalidate();
        else messages.invalidateIfIdle();
        gitStatusSync.getSync(sessionId).invalidate();
        // Also cover focus arriving while the speculative first page is still
        // being decrypted. Revalidate first so a newer ExitPlanMode can cancel
        // the deferred transition before activation consumes it once.
        void messages.awaitQueue().then(() => this.activatePreloadedPlanMode(sessionId));

        this.notifyVoiceSessionFocus(sessionId);
    }

    private notifyVoiceSessionFocus = (sessionId: string) => {
        const session = storage.getState().sessions[sessionId];
        if (session) {
            voiceHooks.onSessionFocus(sessionId, session.metadata || undefined);
        }
    }

    private onSessionDataUpdated = (sessionId: string, needsHistory = true) => {
        if (needsHistory) this.getMessagesSync(sessionId).invalidate();
        // Background messages must not start Git polling for every open machine.
        if (storage.getState().currentViewingSessionId === sessionId) {
            gitStatusSync.getSync(sessionId).invalidate();
        }
        // Preserve existing voice-follow behavior for actual server events.
        // Unlike a user visit, these must not opt a session into full history.
        this.notifyVoiceSessionFocus(sessionId);
    }

    // Only coalesce the list projection. Keep lifecycle transitions synchronous
    // for unread detection and merge timestamps into the *current* session.
    private streamActivity = new Map<string, { updatedAt: number; seq: number; meaningfulMessageAt?: number }>();
    private activityTimer?: ReturnType<typeof setTimeout>;
    private flushStreamActivity = () => {
        clearTimeout(this.activityTimer);
        this.activityTimer = undefined;
        const sessions = storage.getState().sessions;
        const updates: Session[] = [];
        for (const [id, patch] of this.streamActivity) {
            const session = sessions[id];
            if (!session) continue;
            const nextMeaningful = mergeActivityTimestamp(session.observedMeaningfulMessageAt, patch.meaningfulMessageAt);
            const meaningfulChanged = nextMeaningful !== undefined && nextMeaningful !== session.observedMeaningfulMessageAt;
            if (patch.updatedAt > session.updatedAt || patch.seq > session.seq || meaningfulChanged) {
                updates.push({
                    ...session,
                    updatedAt: Math.max(session.updatedAt, patch.updatedAt),
                    seq: Math.max(session.seq, patch.seq),
                    ...(nextMeaningful !== undefined ? { observedMeaningfulMessageAt: nextMeaningful } : {}),
                });
            }
        }
        this.streamActivity.clear();
        if (updates.length) this.applySessions(updates);
    };

    // Preserve every sequence number, including receipts. A single reducer
    // commit per batch also prevents a forward read racing the live cursor.
    private streamMessages = new Map<string, Map<number, NormalizedMessage>>();
    private streamTimer?: ReturnType<typeof setTimeout>;
    private queueStreamMessage(id: string, seq: number, message: NormalizedMessage) {
        let queue = this.streamMessages.get(id);
        if (!queue) this.streamMessages.set(id, queue = new Map());
        queue.set(seq, message);
        this.streamTimer ??= setTimeout(this.flushStreamMessages, 40);
    }

    private flushStreamMessages = () => {
        clearTimeout(this.streamTimer);
        this.streamTimer = undefined;
        for (const [id, queue] of this.streamMessages) {
            const lock = this.getSessionMessageLock(id);
            void lock.inLock(async () => {
                if (this.sessionMessageLocks.get(id) !== lock || !storage.getState().sessions[id]) return;
                const from = this.sessionLastSeq.get(id);
                let cursor = from;
                const batch: NormalizedMessage[] = [];
                for (const [seq, message] of [...queue].sort(([a], [b]) => a - b)) {
                    if (cursor !== undefined && seq <= cursor) continue;
                    if (cursor === undefined || seq !== cursor + 1) {
                        this.onSessionDataUpdated(id);
                        break; // The authoritative forward read includes the tail.
                    }
                    batch.push(message);
                    cursor = seq;
                }
                if (from === undefined) return;
                for (let i = 0; i < batch.length; i += 32) {
                    if (i) await new Promise(resolve => setTimeout(resolve, 0));
                    if (this.sessionMessageLocks.get(id) !== lock) return;
                    const slice = batch.slice(i, i + 32);
                    this.applyMessages(id, slice);
                    this.sessionLastSeq.set(id, from + i + slice.length);
                }
                if (batch.length) this.onSessionDataUpdated(id, false);
            }).catch(() => {
                if (this.sessionMessageLocks.get(id) === lock) this.getMessagesSync(id).invalidate();
            });
        }
        this.streamMessages.clear();
    };

    preloadSession = (sessionId: string) => {
        this.messagePreloader.preload(sessionId);
    }

    private activatePreloadedPlanMode = (sessionId: string) => {
        if (!this.preloadedPlanModes.has(sessionId)) return;
        const previousMode = this.preloadedPlanModes.get(sessionId);
        this.preloadedPlanModes.delete(sessionId);
        const session = storage.getState().sessions[sessionId];
        // Do not replay history over a mode chosen since the preload.
        if (session && session.permissionMode === previousMode) {
            sessionSetAgentModes(sessionId, { permissionMode: 'plan' });
        }
    }

    private preloadLatestPage = async (sessionId: string, signal: AbortSignal): Promise<boolean> => {
        const lock = this.getSessionMessageLock(sessionId);
        return lock.inLock(async () => {
            // Recheck inside the shared lock: normal sync or a previous touch
            // may have already populated the cache while this request waited.
            const encryption = this.encryption?.getSessionEncryption(sessionId);
            if (signal.aborted || !encryption || !storage.getState().sessions[sessionId]
                || this.sessionLastSeq.has(sessionId)) {
                return false;
            }
            await this.fetchInitialLatestPage(sessionId, encryption, signal);
            storage.getState().applyMessagesLoaded(sessionId);
            return true;
        });
    }

    private getMessagesSync(sessionId: string): InvalidateSync {
        let sync = this.messagesSync.get(sessionId);
        if (!sync) {
            sync = new InvalidateSync(async () => {
                const current = () => this.messagesSync.get(sessionId) === sync && !!storage.getState().sessions[sessionId];
                if (!current()) return;
                this.setReadError(sessionId, false);
                const ok = await retrySessionRead(() => this.fetchMessages(sessionId), current);
                if (current()) this.setReadError(sessionId, !ok);
            });
            this.messagesSync.set(sessionId, sync);
        }
        return sync;
    }

    private setReadError(sessionId: string, failed: boolean) {
        const errors = storage.getState().messageReadErrors;
        if (!!errors?.has(sessionId) === failed) return;
        const next = new Set(errors);
        if (failed) next.add(sessionId);
        else next.delete(sessionId);
        storage.setState({ messageReadErrors: next });
    }

    private getSendSync(sessionId: string): InvalidateSync {
        let sync = this.sendSync.get(sessionId);
        if (!sync) {
            sync = new InvalidateSync(() => this.flushOutbox(sessionId));
            this.sendSync.set(sessionId, sync);
        }
        return sync;
    }

    private enqueueMessages(sessionId: string, messages: NormalizedMessage[]) {
        if (messages.length === 0) {
            return;
        }

        let queue = this.sessionMessageQueue.get(sessionId);
        if (!queue) {
            queue = [];
            this.sessionMessageQueue.set(sessionId, queue);
        }
        queue.push(...messages);

        this.scheduleQueuedMessagesProcessing(sessionId);
    }

    private getSessionMessageLock(sessionId: string): AsyncLock {
        let lock = this.sessionMessageLocks.get(sessionId);
        if (!lock) {
            lock = new AsyncLock();
            this.sessionMessageLocks.set(sessionId, lock);
        }
        return lock;
    }

    private scheduleQueuedMessagesProcessing(sessionId: string) {
        if (this.sessionQueueProcessing.has(sessionId)) {
            return;
        }

        this.sessionQueueProcessing.add(sessionId);
        const lock = this.getSessionMessageLock(sessionId);
        void lock.inLock(() => {
            while (true) {
                const pending = this.sessionMessageQueue.get(sessionId);
                if (!pending || pending.length === 0) {
                    break;
                }
                const batch = pending.splice(0, pending.length);
                this.applyMessages(sessionId, batch);
            }
        }).finally(() => {
            this.sessionQueueProcessing.delete(sessionId);
            const pending = this.sessionMessageQueue.get(sessionId);
            if (pending && pending.length > 0) {
                this.scheduleQueuedMessagesProcessing(sessionId);
            }
        });
    }

    private hasPendingOutboxMessages() {
        if (this.sendAbortControllers.size > 0) {
            return true;
        }
        for (const messages of this.pendingOutbox.values()) {
            if (messages.length > 0) {
                return true;
            }
        }
        return false;
    }

    private maybeStartBackgroundSendWatchdog() {
        if (Platform.OS === 'web' || this.appState === 'active') {
            return;
        }
        if (!this.hasPendingOutboxMessages() || this.backgroundSendTimeout) {
            return;
        }

        log.log('📨 Pending messages detected in background. Starting 30s send watchdog.');
        this.backgroundSendStartedAt = Date.now();
        this.backgroundSendTimeout = setTimeout(() => {
            this.backgroundSendTimeout = null;
            void this.handleBackgroundSendTimeout();
        }, Sync.BACKGROUND_SEND_TIMEOUT_MS);
        void this.scheduleBackgroundSendTimeoutNotification();
    }

    private clearBackgroundSendWatchdog() {
        if (this.backgroundSendTimeout) {
            clearTimeout(this.backgroundSendTimeout);
            this.backgroundSendTimeout = null;
        }
        this.backgroundSendStartedAt = null;
    }

    private async scheduleBackgroundSendTimeoutNotification() {
        if (Platform.OS === 'web' || this.backgroundSendNotificationId) {
            return;
        }
        try {
            this.backgroundSendNotificationId = await Notifications.scheduleNotificationAsync({
                content: {
                    title: 'Message not sent',
                    body: 'A message is still sending in the background. It will fail in 30 seconds if not delivered.',
                    sound: true
                },
                trigger: {
                    type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
                    seconds: Math.ceil(Sync.BACKGROUND_SEND_TIMEOUT_MS / 1000)
                }
            });
        } catch (error) {
            log.log(`Failed to schedule background send timeout notification: ${error}`);
        }
    }

    private async cancelBackgroundSendTimeoutNotification() {
        if (!this.backgroundSendNotificationId) {
            return;
        }
        try {
            await Notifications.cancelScheduledNotificationAsync(this.backgroundSendNotificationId);
        } catch (error) {
            log.log(`Failed to cancel background send timeout notification: ${error}`);
        } finally {
            this.backgroundSendNotificationId = null;
        }
    }

    private async notifyMessageSendFailed() {
        if (Platform.OS === 'web') {
            return;
        }
        try {
            await Notifications.scheduleNotificationAsync({
                content: {
                    title: 'Message failed',
                    body: 'A message failed to send while the app was in background. Open Happy and retry.',
                    sound: true
                },
                trigger: null
            });
        } catch (error) {
            log.log(`Failed to schedule message failure notification: ${error}`);
        }
    }

    private failPendingOutboxMessages(reasonText: string) {
        for (const controller of this.sendAbortControllers.values()) {
            controller.abort();
        }
        this.sendAbortControllers.clear();

        const now = Date.now();
        const sessionIds: string[] = [];
        for (const [sessionId, pending] of this.pendingOutbox) {
            if (pending.length === 0) {
                continue;
            }
            for (const message of pending) message.settleRelay?.(false);
            pending.length = 0;
            this.pendingOutbox.delete(sessionId);
            sessionIds.push(sessionId);
        }

        for (const sessionId of sessionIds) {
            this.enqueueMessages(sessionId, [{
                id: randomUUID(),
                localId: null,
                createdAt: now,
                role: 'event',
                isSidechain: false,
                content: {
                    type: 'message',
                    message: reasonText
                }
            }]);
        }
    }

    private async handleBackgroundSendTimeout() {
        if (!this.hasPendingOutboxMessages()) {
            await this.cancelBackgroundSendTimeoutNotification();
            this.backgroundSendStartedAt = null;
            return;
        }

        await this.cancelBackgroundSendTimeoutNotification();
        await this.notifyMessageSendFailed();
        this.failPendingOutboxMessages('Message failed to send in background after 30s. Please retry.');
        this.backgroundSendStartedAt = null;
    }

    /**
     * Upload image attachments for a session: read bytes → encrypt → upload to server.
     * Returns UploadedAttachment records to embed as file events before the text message.
     * Failures are logged and skipped rather than aborting the whole message send.
     */
    private async uploadAttachmentsForSession(
        sessionId: string,
        attachments: AttachmentPreview[],
    ): Promise<{ uploaded: UploadedAttachment[]; failed: number }> {
        if (!this.credentials) return { uploaded: [], failed: attachments.length };

        const blobKey = this.encryption.getSessionBlobKey(sessionId);
        if (!blobKey) {
            console.error(`[attachments] No blob key for session ${sessionId}`);
            return { uploaded: [], failed: attachments.length };
        }

        const uploaded: UploadedAttachment[] = [];
        let failed = 0;

        for (const attachment of attachments) {
            try {
                const bytes = await readFileBytes(attachment.uri);
                const encrypted = encryptBlob(bytes, blobKey);

                const upload = await requestAttachmentUpload(
                    this.credentials,
                    sessionId,
                    attachment.name,
                    encrypted.length,
                );

                await uploadEncryptedBlob(upload, encrypted, this.credentials);
                const { ref } = upload;

                uploaded.push({
                    ref,
                    name: attachment.name,
                    size: attachment.size,
                    mimeType: attachment.mimeType,
                    width: attachment.width,
                    height: attachment.height,
                    thumbhash: attachment.thumbhash,
                });
            } catch (err) {
                const diagnostic = getAttachmentDiagnostic(err);
                if (diagnostic) {
                    console.error('[attachments] Failed to upload image attachment:', formatAttachmentDiagnosticForLog(diagnostic, {
                        platform: Platform.OS,
                        client: getHappyClientId(),
                    }));
                } else {
                    const message = errorMessageFromUnknown(err);
                    console.error('[attachments] Failed to upload image attachment:', {
                        leg: 'blob-upload',
                        message,
                        platform: Platform.OS,
                        client: getHappyClientId(),
                    });
                }
                failed++;
                // Skip this attachment; do not abort the whole message send.
            }
        }

        return { uploaded, failed };
    }

    /**
     * Puts one in-memory blob in a session's attachment store, encrypted with the
     * session's blob key, and returns the ref the agent can download it by. This is
     * the message-attachment path without the file read: a bot face painted on the
     * phone travels the same way as a picture attached to a message.
     */
    async uploadSessionBlob(sessionId: string, name: string, bytes: Uint8Array): Promise<{ ref: string; size: number }> {
        if (!this.credentials) throw new Error('Not signed in.');
        const blobKey = this.encryption.getSessionBlobKey(sessionId);
        if (!blobKey) throw new Error(`No blob key for session ${sessionId}`);
        const encrypted = encryptBlob(bytes, blobKey);
        const upload = await requestAttachmentUpload(this.credentials, sessionId, name, encrypted.length);
        await uploadEncryptedBlob(upload, encrypted, this.credentials);
        return { ref: upload.ref, size: bytes.length };
    }

    async uploadSessionAttachment(
        sessionId: string,
        attachment: { name: string; size: number; mimeType: string; uri?: string; file?: File; width?: number; height?: number; thumbhash?: string },
        options?: { onProgress?: (progress: number) => void },
    ): Promise<UploadedAttachment> {
        if (!this.credentials) throw new Error('Not signed in.');
        await this.ensureSessionReady(sessionId);
        const blobKey = this.encryption.getSessionBlobKey(sessionId);
        if (!blobKey) throw new Error(`No blob key for session ${sessionId}`);
        const bytes = attachment.file && typeof attachment.file.arrayBuffer === 'function'
            ? new Uint8Array(await attachment.file.arrayBuffer())
            : attachment.uri
                ? await readFileBytes(attachment.uri)
                : (() => { throw new Error('Missing attachment source'); })();
        const encrypted = encryptBlob(bytes, blobKey);
        const upload = await requestAttachmentUpload(this.credentials, sessionId, attachment.name, encrypted.length);
        await uploadEncryptedBlob(upload, encrypted, this.credentials, { onProgress: options?.onProgress });
        return {
            ref: upload.ref,
            name: attachment.name,
            size: bytes.length,
            mimeType: attachment.mimeType || 'application/octet-stream',
            width: attachment.width ?? 0,
            height: attachment.height ?? 0,
            ...(attachment.thumbhash ? { thumbhash: attachment.thumbhash } : {}),
        };
    }

    /** A dispatched worker has its machine key, never the Dot's chat key. */
    async uploadDotFile(
        sessionId: string,
        file: File | { uri: string; size: number },
        name: string,
        options?: { onProgress?: (progress: number) => void },
    ): Promise<string> {
        const credentials = this.credentials;
        const server = getServerUrl();
        const dot = readTestloopDotsMetadata(storage.getState().sessions[sessionId]?.metadata);
        if (!credentials || dot?.kind !== 'dot' || file.size > DOT_FILE_LIMIT) throw new Error('Invalid Dot file');
        const check = () => {
            const current = readTestloopDotsMetadata(storage.getState().sessions[sessionId]?.metadata);
            if (this.credentials !== credentials || getServerUrl() !== server || current?.kind !== 'dot'
                || current.dotId !== dot.dotId || current.workspaceId !== dot.workspaceId) throw new Error('Dot changed');
        };
        // Encrypt for the account owner (independent decryption without machines)
        // AND for the machines currently enabled for this Dot (0..32).
        await this.ensureSessionReady(dot.workspaceSessionId);
        check();
        const recipients = await dotFileRecipients(dot.workspaceSessionId, dot.dotId);
        check();
        const keys = dotFileMachines(recipients, dot.dotId, { allowEmpty: true }).map(id => {
            const key = this.encryption.getMachineDataKey(id);
            if (!key) throw new Error('Missing Dot machine key');
            return key;
        });
        const filename = new TextEncoder().encode(name);
        const bytes = 'arrayBuffer' in file && typeof file.arrayBuffer === 'function'
            ? new Uint8Array(await file.arrayBuffer())
            : await readFileBytes((file as { uri: string }).uri);
        if (bytes.length !== file.size || filename.length > 400) throw new Error('File changed');
        // v2 envelope: [2, machineCount (0..32), 72-byte machine secretboxes..., 136-byte owner box, secretbox(name length, name, bytes)]
        const plain = new Uint8Array(2 + filename.length + bytes.length);
        new DataView(plain.buffer).setUint16(0, filename.length);
        plain.set(filename, 2);
        plain.set(bytes, 2 + filename.length);
        const key = getRandomBytes(32);
        const payload = encryptBlob(plain, key);
        const ownerSlotBytes = 136;
        const blob = new Uint8Array(2 + keys.length * 72 + ownerSlotBytes + payload.length);
        check();
        const upload = await requestAttachmentUpload(credentials, sessionId, 'file.enc', blob.length);
        const id = upload.ref.split('/').pop()?.replace(/\.enc$/, '');
        if (upload.method !== 'PUT' || !id || !/^[a-f0-9-]{36}$/.test(id)
            || upload.ref !== `sessions/${sessionId}/attachments/${id}.enc`) throw new Error('Invalid Dot upload');
        blob.set([2, keys.length]);
        for (const [index, machineKey] of keys.entries()) {
            const wrappingKey = await deriveKey(machineKey, 'Happy Dot File', [dot.workspaceId, dot.dotId, sessionId, id]);
            blob.set(encryptBlob(key, wrappingKey), 2 + index * 72);
        }
        const ownerContext = await sha256Bytes(dotFileOwnerContextBytes(dot.workspaceId, dot.dotId, sessionId, id));
        const ownerPlain = new Uint8Array(64);
        ownerPlain.set(key, 0);
        ownerPlain.set(ownerContext, 32);
        const ownerSlot = encryptBox(ownerPlain, this.encryption.contentDataKey);
        if (ownerSlot.length !== ownerSlotBytes) throw new Error('Invalid Dot owner slot');
        blob.set(ownerSlot, 2 + keys.length * 72);
        blob.set(payload, 2 + keys.length * 72 + ownerSlotBytes);
        check();
        await uploadEncryptedBlob(
            { ...upload, uploadUrl: `${server}/v1/${upload.ref}` },
            blob,
            credentials,
            { onProgress: options?.onProgress },
        );
        check();
        return `happy-file:${sessionId}/${id}`;
    }

    /** Download and decrypt a Dot attachment (`happy-file:<session>/<uuid>`) via owner slot (v2) or machine keys (v1/v2). */
    async downloadDotFile(
        sessionId: string,
        ref: string,
    ): Promise<{ name: string; bytes: Uint8Array }> {
        const match = /^happy-file:([A-Za-z0-9_-]{1,200})\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(ref.trim());
        if (!match) throw new Error('Invalid Dot file reference');
        const [, sourceSessionId, fileId] = match;
        const credentials = this.credentials;
        const dot = readTestloopDotsMetadata(storage.getState().sessions[sessionId]?.metadata);
        if (!credentials || dot?.kind !== 'dot') throw new Error('Invalid Dot session');
        const storageRef = `sessions/${sourceSessionId}/attachments/${fileId}.enc`;
        const blob = await downloadEncryptedAttachment(credentials, sourceSessionId, storageRef);
        const version = blob[0];
        const count = blob[1];
        const ownerSlotBytes = version === 2 ? 136 : 0;
        if ((version !== 1 && version !== 2) || (version === 1 && !count) || count > 32
            || blob.length < 2 + 72 * count + ownerSlotBytes + 43) {
            throw new Error('Invalid Dot file envelope');
        }
        const payloadOffset = 2 + count * 72 + ownerSlotBytes;
        let plain: Uint8Array | null = null;
        if (version === 2) {
            const ownerSlot = blob.slice(2 + count * 72, payloadOffset);
            const opened = this.encryption.decryptOwnerBox(ownerSlot);
            if (opened && opened.length === 64) {
                const expected = await sha256Bytes(dotFileOwnerContextBytes(dot.workspaceId, dot.dotId, sourceSessionId, fileId));
                let diff = 0;
                for (let i = 0; i < 32; i++) diff |= opened[32 + i]! ^ expected[i]!;
                if (diff === 0) {
                    plain = decryptBlob(blob.slice(payloadOffset), opened.slice(0, 32));
                }
            }
        }
        const tryDecryptWithKnownMachines = async (): Promise<Uint8Array | null> => {
            if (!count) return null;
            const machineIds = Object.keys(storage.getState().machines);
            for (const machineId of machineIds) {
                const machineKey = this.encryption.getMachineDataKey(machineId);
                if (!machineKey) continue;
                const wrappingKey = await deriveKey(machineKey, 'Happy Dot File', [dot.workspaceId, dot.dotId, sourceSessionId, fileId]);
                for (let i = 0; i < count; i++) {
                    const slot = blob.slice(2 + i * 72, 2 + (i + 1) * 72);
                    const fileKey = decryptBlob(slot, wrappingKey);
                    if (fileKey && fileKey.length === 32) {
                        return decryptBlob(blob.slice(payloadOffset), fileKey);
                    }
                }
            }
            return null;
        };
        if (!plain) plain = await tryDecryptWithKnownMachines();
        if (!plain && count > 0) {
            await this.fetchMachines();
            plain = await tryDecryptWithKnownMachines();
        }
        if (!plain || plain.length < 3) throw new Error('Dot file decryption failed');
        const nameLength = plain[0] * 256 + plain[1];
        if (!nameLength || nameLength > 400 || nameLength + 2 > plain.length) {
            throw new Error('Invalid Dot file name');
        }
        const name = new TextDecoder('utf-8', { fatal: true }).decode(plain.subarray(2, 2 + nameLength));
        if (/[\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) throw new Error('Invalid Dot file name');
        return { name, bytes: plain.slice(2 + nameLength) };
    }

    /** A visible row alone is not enough to place a message safely. */
    async ensureSessionReady(sessionId: string): Promise<void> {
        const isReady = () => !!(storage.getState().sessions[sessionId]?.metadata
            && this.encryption.getSessionEncryption(sessionId)
            && this.encryption.getSessionBlobKey(sessionId));
        for (let attempt = 0; !isReady() && attempt < 3; attempt++) {
            if (attempt > 0) await delay(300 * attempt);
            // A first send must not wait for unrelated records or the shared
            // account sync's retry queue. Hydrate only its own row and keys.
            const controller = new AbortController();
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    this.fetchSessions(sessionId, controller.signal),
                    new Promise<void>(resolve => {
                        timeout = setTimeout(() => {
                            controller.abort();
                            resolve();
                        }, 4000);
                    }),
                ]);
            } catch (error) {
                console.warn(`Failed to refresh session ${sessionId} before sending:`, error);
            } finally {
                clearTimeout(timeout);
                controller.abort();
            }
        }
        if (!isReady()) {
            // Sessions outside the recent top-150 v1 list still hydrate by ID.
            await this.inspectSessionById(sessionId);
        }
        if (!isReady()) {
            throw new Error('The message was not sent: this session has not finished syncing. Please try again.');
        }
    }

    /**
     * Authoritatively inspect and hydrate a single session by ID within the
     * current account scope, even when it falls outside the recent top-150 list.
     * Never treats list misses, ambiguous 404s, or transient failures as missing.
     */
    public inspectSessionById = async (
        sessionId: string,
        signal?: AbortSignal,
    ): Promise<'ready' | 'missing' | 'unauthorized' | 'unloaded' | 'network_error'> => {
        const isReady = () => !!(storage.getState().sessions[sessionId]?.metadata
            && this.encryption?.getSessionEncryption(sessionId)
            && this.encryption?.getSessionBlobKey(sessionId));
        if (isReady()) return 'ready';
        if (!this.credentials || !this.encryption) return 'unauthorized';
        if (signal?.aborted) return 'network_error';

        const encryption = this.encryption;
        const token = this.credentials.token;
        const serverUrl = getServerUrl();
        const isCurrent = () => !signal?.aborted && this.encryption === encryption
            && this.credentials?.token === token && getServerUrl() === serverUrl;
        const headers = {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-Happy-Client': getHappyClientId(),
        };

        const controller = new AbortController();
        const onAbort = () => controller.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        let pageTimer: ReturnType<typeof setTimeout> | undefined;
        const armTimer = (ms: number) => {
            clearTimeout(pageTimer);
            pageTimer = setTimeout(() => controller.abort(), ms);
        };
        const overallTimer = setTimeout(() => controller.abort(), 60_000);

        const hydrateSingle = async (record: SessionHydrationRecord): Promise<'ready' | 'unloaded' | 'network_error'> => {
            try {
                await this.fetchSessions(sessionId, controller.signal, async () => [record]);
            } catch {
                return isCurrent() ? 'unloaded' : 'network_error';
            }
            if (!isCurrent()) return 'network_error';
            return isReady() ? 'ready' : 'unloaded';
        };

        try {
            armTimer(8000);
            const lookup = await fetchSessionById({ serverUrl, headers, sessionId, signal: controller.signal, isCurrent });
            if (!isCurrent()) return 'network_error';
            if (lookup.status === 'found') return await hydrateSingle(lookup.session);
            if (lookup.status === 'missing') return 'missing';
            if (lookup.status === 'unauthorized') return 'unauthorized';
            if (lookup.status === 'network_error') return 'network_error';

            // Older relays return an ambiguous 404 for GET /v1/sessions/:id.
            // Fall back to the authoritative paginated v2 directory for this account,
            // stopping early as soon as the target session appears.
            let matched: SessionHydrationRecord | undefined;
            armTimer(12_000);
            try {
                await fetchSessionDirectory({
                    serverUrl,
                    headers,
                    signal: controller.signal,
                    isCurrent,
                    onPage: pageSessions => {
                        armTimer(12_000);
                        matched = pageSessions.find(row => row.id === sessionId);
                        return matched !== undefined;
                    },
                });
            } catch (error) {
                if (error instanceof SessionDirectoryHttpError && (error.status === 401 || error.status === 403)) {
                    return 'unauthorized';
                }
                return 'network_error';
            }
            if (!isCurrent()) return 'network_error';
            if (!matched) return 'missing';
            return await hydrateSingle(matched);
        } finally {
            clearTimeout(pageTimer);
            clearTimeout(overallTimer);
            signal?.removeEventListener('abort', onAbort);
            controller.abort();
        }
    }

    /** True means accepted into the outbox, not necessarily delivered to the agent. */
    async sendMessage(sessionId: string, text: string, options?: SendMessageOptions): Promise<boolean> {
        const accountEncryption = this.encryption;
        const canSend = () => !options?.signal?.aborted && this.encryption === accountEncryption
            && (options?.isCurrent?.() ?? true);
        if (!canSend()) return false;
        try {
            await this.ensureSessionReady(sessionId);
        } catch (error) {
            if (!canSend()) return false;
            Modal.alert(t('common.error'), error instanceof Error ? error.message : 'Failed to sync session');
            return false;
        }
        if (!canSend()) return false;
        const encryption = this.encryption.getSessionEncryption(sessionId)!;
        const session = storage.getState().sessions[sessionId];
        const isDot = readTestloopDotsMetadata(session.metadata)?.kind === 'dot';

        let modeMeta: ReturnType<typeof resolveMessageModeMeta>;
        try {
            modeMeta = resolveMessageModeMeta(session, storage.getState().settings, {
                isNewSession: options?.source === 'new_session',
                dotExecution: options?.dotExecution,
            });
        } catch (error) {
            if (error instanceof UnsupportedPermissionModeError) {
                // Refuse loudly instead of substituting a mode: swapping in a
                // default would silently change what the agent may do.
                Modal.alert(t('common.error'), error.message);
                return false;
            }
            throw error;
        }
        if (isDot && options?.oncePermission) modeMeta.permissionMode = options.oncePermission;
        const { displayText, source = 'chat', attachments, awaitDelivery = false } = options ?? {};

        const flavor = session.metadata?.flavor;
        const rigAttachmentPolicy = isRigMetadataV1(session.metadata)
            ? session.metadata?.capabilities?.attachments
            : null;
        const attachmentPlan = getImageAttachmentSendPlan({
            flavor,
            text,
            attachmentCount: attachments?.length ?? 0,
            supportsAttachments: isRigMetadataV1(session.metadata)
                ? rigCanUseAttachments(session.metadata)
                : undefined,
        });
        const effectiveAttachments = attachmentPlan.shouldUseAttachments
            ? (rigAttachmentPolicy
                ? attachments?.filter((attachment) => isAttachmentAllowedByPolicy(attachment, rigAttachmentPolicy))
                : attachments)
            : undefined;
        const rejectedByRigPolicy = isRigMetadataV1(session.metadata)
            && (attachments?.length ?? 0) > (effectiveAttachments?.length ?? 0);

        if (attachmentPlan.shouldShowUnsupportedAlert || rejectedByRigPolicy) {
            Modal.alert(
                t('imageUpload.notSupportedTitle'),
                t('imageUpload.notSupportedMessage'),
                [{ text: t('common.ok'), style: 'cancel' }],
            );
            if (!attachmentPlan.shouldSendText || (!text.trim() && (effectiveAttachments?.length ?? 0) === 0)) {
                return false;
            }
        }

        // Stage all records first. Cancellation/encryption failure must not
        // leave file events in the outbox for a retry to send twice.
        const stagedAttachments: { pending: OutboxMessage; normalized: NormalizedMessage | null }[] = [];
        const allUploaded: UploadedAttachment[] = [...(options?.uploadedAttachments ?? [])];
        if (effectiveAttachments && effectiveAttachments.length > 0) {
            const { uploaded, failed } = await this.uploadAttachmentsForSession(sessionId, effectiveAttachments);

            if (failed > 0) {
                Modal.alert(
                    t('imageUpload.uploadFailedTitle'),
                    t('imageUpload.uploadFailedMessage', { count: failed }),
                    [{ text: t('common.ok'), style: 'cancel' }],
                );
            }

            allUploaded.push(...uploaded);
        }

        if (allUploaded.length > 0) {
            for (const att of allUploaded) {
                const fileRecord: RawRecord = {
                    role: 'session',
                    content: {
                        type: 'session',
                        data: {
                            id: randomUUID(),
                            time: Date.now(),
                            role: 'user',
                            ev: {
                                t: 'file',
                                ref: att.ref,
                                name: att.name,
                                size: att.size,
                                ...(att.mimeType ? { mimeType: att.mimeType } : {}),
                                // Include image metadata when we have dimensions; thumbhash is
                                // optional. The native iOS picker can't generate a thumbhash
                                // without Canvas, so requiring it here would reduce the chat
                                // bubble to a compact filename row instead of an inline picture.
                                // FileView only needs w/h to size the inline render — placeholder
                                // is absent, but the real image is decrypted on mount.
                                ...(att.width > 0 && att.height > 0
                                    ? {
                                        image: {
                                            width: att.width,
                                            height: att.height,
                                            ...(att.thumbhash ? { thumbhash: att.thumbhash } : {}),
                                        },
                                    }
                                    : {}),
                            },
                        },
                    },
                };
                const encryptedFileRecord = await encryption.encryptRawRecord(fileRecord);
                const fileLocalId = randomUUID();
                const fileNormalized = normalizeRawMessage(fileLocalId, fileLocalId, Date.now(), fileRecord);
                stagedAttachments.push({
                    pending: { kind: 'attachment', localId: fileLocalId, content: encryptedFileRecord },
                    normalized: fileNormalized,
                });
            }
        }

        // Relay deduplicates by session and localId, including after remount or a lost acknowledgement.
        const localId = isDot && options?.source === 'option' && options.confirmationSeq
            ? 'dot-confirm-' + options.confirmationSeq : randomUUID();

        // Determine sentFrom based on platform
        let sentFrom: string;
        if (Platform.OS === 'web') {
            sentFrom = 'web';
        } else if (Platform.OS === 'android') {
            sentFrom = 'android';
        } else if (Platform.OS === 'ios') {
            // Check if running on Mac (Catalyst or Designed for iPad on Mac)
            if (isRunningOnMac()) {
                sentFrom = 'mac';
            } else {
                sentFrom = 'ios';
            }
        } else {
            sentFrom = 'web'; // fallback
        }

        // Capture after attachment uploads: the previous turn may have finished
        // while uploading. Persist this so echoes and remounts keep the same UI.
        const sendingSession = storage.getState().sessions[sessionId];
        if (!canSend() || !sendingSession) return false;
        const hasPendingUserMessage = this.pendingOutbox.get(sessionId)?.some(message => message.kind === 'user') === true
            || storage.getState().sessionMessages[sessionId]?.messages.some(
                message => message.kind === 'user-text' && message.pending === true,
            ) === true;

        // Create user message content with metadata
        const content: RawRecord = {
            role: 'user',
            content: {
                type: 'text',
                text
            },
            meta: {
                sentFrom,
                ...(options?.deliveryMode ? { deliveryMode: options.deliveryMode } : {}),
                ...(!isDot && options?.speed ? { speed: options.speed } : {}),
                ...(isDot && options?.workReference ? { workReference: options.workReference } : {}),
                ...(isDot && options?.dispatchOverride ? { dispatchOverride: options.dispatchOverride } : {}),
                ...(isDot && options?.dotConfirmationAction ? { dotConfirmationAction: options.dotConfirmationAction } : {}),
                ...resolveMessageDeliveryMeta(sendingSession, source === 'new_session', hasPendingUserMessage),
                appendSystemPrompt: systemPrompt,
                ...(modeMeta.permissionMode !== undefined ? { permissionMode: modeMeta.permissionMode } : {}),
                ...(modeMeta.model !== undefined ? { model: modeMeta.model } : {}),
                ...(modeMeta.modelProviderId !== undefined ? { modelProviderId: modeMeta.modelProviderId } : {}),
                ...(modeMeta.effort !== undefined ? { effort: modeMeta.effort } : {}),
                ...(modeMeta.serviceTier !== undefined ? { serviceTier: modeMeta.serviceTier } : {}),
                ...(displayText && { displayText }) // Add displayText if provided
            }
        };
        let encryptedRawRecord: string;
        try {
            encryptedRawRecord = await encryption.encryptRawRecord(content);
        } catch (error) {
            if (!isDot) throw error;
            if (canSend()) Modal.alert(t('common.error'), '无法加密这条消息。请缩短正文后重试。');
            return false;
        }

        // No await between this check and acceptance. A navigation, account
        // change, deletion, or Stop must never redirect or replay this send.
        if (!canSend()
            || !storage.getState().sessions[sessionId]
            || this.encryption.getSessionEncryption(sessionId) !== encryption) return false;

        for (const attachment of stagedAttachments) {
            if (attachment.normalized) this.enqueueMessages(sessionId, [attachment.normalized]);
        }

        // Add to messages - normalize the raw record
        const createdAt = Date.now();
        const normalizedMessage = isDot ? null : normalizeRawMessage(localId, localId, createdAt, content);
        if (normalizedMessage) {
            this.enqueueMessages(sessionId, [normalizedMessage]);
        }

        let pending = this.pendingOutbox.get(sessionId);
        if (!pending) {
            pending = [];
            this.pendingOutbox.set(sessionId, pending);
        }
        const outgoing: OutboxMessage = {
            kind: 'user',
            localId,
            content: encryptedRawRecord,
            meaningful: isMeaningfulSessionMessage(content),
        };
        // Keep the original Dot draft until Relay acknowledges the complete
        // message. A 413 can then leave the draft available and store only a notice.
        const relayReceipt = isDot ? new Promise<boolean>(resolve => { outgoing.settleRelay = resolve; }) : undefined;
        pending.push(...stagedAttachments.map(attachment => attachment.pending), outgoing);
        releaseSpawnedSession(sessionId);
        // The synced Happy Agent draft is spent once its text is accepted. The
        // mode was captured above, before the clear. Text typed since (a newer
        // local edit) stays; the composer clears itself only when unchanged.
        const latestSession = storage.getState().sessions[sessionId];
        if (isRigMetadataV1(latestSession?.metadata) && source !== 'voice'
            && latestSession.draftUpdatedAt === session.draftUpdatedAt
            && (!latestSession.draft || latestSession.draft === text)) {
            rigComposerClear(sessionId);
        }
        if (!relayReceipt) options?.onAccepted?.();
        const machineId = session.metadata?.machineId;
        trackMessageSent(source, session.metadata, modeMeta,
            machineId ? storage.getState().machines[machineId]?.metadata?.platform : null);

        // Stamp local activity time for non-Dot sessions while Relay ACK is in flight.
        // Hosted Dots use server-verified message timestamps only, so failed/offline sends
        // never fabricate a cross-device bump.
        if (!isDot) {
            storage.getState().markSessionMessageSent(sessionId);
        }

        if (relayReceipt) {
            this.getSendSync(sessionId).invalidate();
            this.maybeStartBackgroundSendWatchdog();
            const sent = await relayReceipt;
            if (sent && canSend()) options?.onAccepted?.();
            return sent;
        }
        if (awaitDelivery) {
            await this.getSendSync(sessionId).invalidateAndAwait();
        } else {
            this.getSendSync(sessionId).invalidate();
        }
        this.maybeStartBackgroundSendWatchdog();
        return true;
    }

    private idleSleepPushInFlight = new Map<string, number>();

    private syncIdleSleepToMachines = (minutes: number, candidates?: Machine[], onlyIfDifferent = false) => {
        if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) return;
        const list = candidates ?? Object.values(storage.getState().machines);
        for (const machine of list) {
            if (!isMachineOnline(machine)) continue;
            const current = machine.daemonState?.idleSleepMinutes;
            if (onlyIfDifferent && (typeof current !== 'number' || current === minutes)) continue;
            if (this.idleSleepPushInFlight.get(machine.id) === minutes) continue;
            this.idleSleepPushInFlight.set(machine.id, minutes);
            void machineSetIdleSleepMinutes(machine.id, minutes).finally(() => {
                if (this.idleSleepPushInFlight.get(machine.id) === minutes) {
                    this.idleSleepPushInFlight.delete(machine.id);
                }
            });
        }
    }

    /** Server sent us settings — merge any pending local changes on top, then apply as one update. */
    private applyServerSettings = (serverSettings: Settings, version: number) => {
        const merged = Object.keys(this.pendingSettings).length > 0
            ? applySettings(serverSettings, this.pendingSettings)
            : serverSettings;
        storage.getState().applySettings(merged, version);
        this.syncIdleSleepToMachines(merged.sessionIdleSleepMinutes, undefined, true);
    }

    applySettings = (delta: Partial<Settings>) => {
        storage.getState().applySettingsLocal(delta);

        // Save pending settings
        this.pendingSettings = { ...this.pendingSettings, ...delta };
        savePendingSettings(this.pendingSettings);

        if (typeof delta.sessionIdleSleepMinutes === 'number') {
            this.syncIdleSleepToMachines(delta.sessionIdleSleepMinutes);
        }

        // Sync PostHog opt-out state if it was changed
        if (tracking && 'analyticsOptOut' in delta) {
            const currentSettings = storage.getState().settings;
            if (currentSettings.analyticsOptOut) {
                tracking.optOut();
            } else {
                tracking.optIn();
            }
        }

        // Invalidate settings sync
        this.settingsSync.invalidate();
    }

    refreshPurchases = () => {
        this.purchasesSync.invalidate();
    }

    refreshProfile = async () => {
        await this.profileSync.invalidateAndAwait();
    }

    purchaseProduct = async (productId: string): Promise<{ success: boolean; error?: string }> => {
        try {
            // Check if RevenueCat is initialized
            if (!this.revenueCatInitialized) {
                return { success: false, error: 'RevenueCat not initialized' };
            }

            // Fetch the product
            const products = await RevenueCat.getProducts([productId]);
            if (products.length === 0) {
                return { success: false, error: `Product '${productId}' not found` };
            }

            // Purchase the product
            const product = products[0];
            const { customerInfo } = await RevenueCat.purchaseStoreProduct(product);

            // Update local purchases data
            storage.getState().applyPurchases(customerInfo);

            return { success: true };
        } catch (error: any) {
            // Check if user cancelled
            if (error.userCancelled) {
                return { success: false, error: 'Purchase cancelled' };
            }

            // Return the error message
            return { success: false, error: error.message || 'Purchase failed' };
        }
    }

    getOfferings = async (): Promise<{ success: boolean; offerings?: any; error?: string }> => {
        try {
            // Check if RevenueCat is initialized
            if (!this.revenueCatInitialized) {
                return { success: false, error: 'RevenueCat not initialized' };
            }

            // Fetch offerings
            const offerings = await RevenueCat.getOfferings();

            // Return the offerings data
            return {
                success: true,
                offerings: {
                    current: offerings.current,
                    all: offerings.all
                }
            };
        } catch (error: any) {
            return { success: false, error: error.message || 'Failed to fetch offerings' };
        }
    }

    presentPaywall = async (flow?: string): Promise<{ success: boolean; purchased?: boolean; error?: string }> => {
        try {
            // Check if RevenueCat is initialized
            if (!this.revenueCatInitialized) {
                const error = 'RevenueCat not initialized';
                trackPaywallError(error, flow);
                return { success: false, error };
            }

            // Track paywall presentation
            trackPaywallPresented(flow);

            // Present the paywall (with flow custom variable if specified)
            const result = await RevenueCat.presentPaywall(
                flow ? { customVariables: { flow } } : undefined
            );

            // Handle the result
            switch (result) {
                case PaywallResult.PURCHASED:
                    trackPaywallPurchased(flow);
                    // Refresh customer info after purchase
                    await this.syncPurchases();
                    return { success: true, purchased: true };
                case PaywallResult.RESTORED:
                    trackPaywallRestored(flow);
                    // Refresh customer info after restore
                    await this.syncPurchases();
                    return { success: true, purchased: true };
                case PaywallResult.CANCELLED:
                    trackPaywallCancelled(flow);
                    return { success: true, purchased: false };
                case PaywallResult.NOT_PRESENTED:
                    trackPaywallError('Paywall not presented', flow);
                    return { success: false, error: 'Paywall not available on this platform' };
                case PaywallResult.ERROR:
                default:
                    const errorMsg = 'Failed to present paywall';
                    trackPaywallError(errorMsg, flow);
                    return { success: false, error: errorMsg };
            }
        } catch (error: any) {
            const errorMessage = error.message || 'Failed to present paywall';
            trackPaywallError(errorMessage, flow);
            return { success: false, error: errorMessage };
        }
    }

    async assumeUsers(userIds: string[]): Promise<void> {
        if (!this.credentials || userIds.length === 0) return;
        
        const state = storage.getState();
        // Filter out users we already have in cache (including null for 404s)
        const missingIds = userIds.filter(id => !(id in state.users));
        
        if (missingIds.length === 0) return;
        
        log.log(`👤 Fetching ${missingIds.length} missing users...`);
        
        // Fetch missing users in parallel
        const results = await Promise.all(
            missingIds.map(async (id) => {
                try {
                    const profile = await getUserProfile(this.credentials!, id);
                    return { id, profile };  // profile is null if 404
                } catch (error) {
                    console.error(`Failed to fetch user ${id}:`, error);
                    return { id, profile: null };  // Treat errors as 404
                }
            })
        );
        
        // Convert to Record<string, UserProfile | null>
        const usersMap: Record<string, UserProfile | null> = {};
        results.forEach(({ id, profile }) => {
            usersMap[id] = profile;
        });
        
        storage.getState().applyUsers(usersMap);
        log.log(`👤 Applied ${results.length} users to cache (${results.filter(r => r.profile).length} found, ${results.filter(r => !r.profile).length} not found)`);
    }

    //
    // Private
    //

    private clearProjectAvatarCache(projectId: string): void {
        const prefix = `${projectId}:`;
        for (const key of this.projectAvatarCache.keys()) {
            if (key.startsWith(prefix)) this.projectAvatarCache.delete(key);
        }
        for (const key of this.projectAvatarInFlight.keys()) {
            if (key.startsWith(prefix)) this.projectAvatarInFlight.delete(key);
        }
        this.projectAvatarGenerations.set(
            projectId,
            (this.projectAvatarGenerations.get(projectId) ?? 0) + 1,
        );
    }

    private hydrateProjectAvatar = async (record: DecryptedProjectRecord): Promise<void> => {
        const descriptor = record.avatar;
        if (!descriptor || !this.credentials) return;

        const projectId = record.project.id;
        const cacheKey = `${projectId}:${avatarDescriptorKey(descriptor)}`;
        const generation = this.projectAvatarGenerations.get(projectId) ?? 0;
        const cached = this.projectAvatarCache.get(cacheKey);
        if (cached) {
            storage.getState().applyProjectAvatar(projectId, cached);
            return;
        }

        const existing = this.projectAvatarInFlight.get(cacheKey);
        if (existing) {
            await existing;
            return;
        }

        let blobKey: Uint8Array;
        try {
            blobKey = await this.encryption.getProjectBlobKey(record.dataKey);
        } catch {
            return;
        }
        const request = loadProjectAvatar(
            this.credentials,
            projectId,
            descriptor,
            blobKey,
        );
        this.projectAvatarInFlight.set(cacheKey, request);

        try {
            const avatar = await request;
            // A project/avatar event can arrive while the object URL is being
            // downloaded. Do not let an old ciphertext win that race.
            const currentKey = this.projectDataKeys.get(projectId);
            const currentGeneration = this.projectAvatarGenerations.get(projectId) ?? 0;
            if (!avatar || currentGeneration !== generation || !sameBytes(currentKey, record.dataKey)) {
                return;
            }

            this.projectAvatarCache.set(cacheKey, avatar);
            storage.getState().applyProjectAvatar(projectId, avatar);
        } finally {
            if (this.projectAvatarInFlight.get(cacheKey) === request) {
                this.projectAvatarInFlight.delete(cacheKey);
            }
        }
    };

    private fetchProjects = async (): Promise<void> => {
        if (!this.credentials) return;

        const projectIds = [...new Set(Object.values(storage.getState().sessions)
            .map((session) => session.projectId)
            .filter((projectId): projectId is string => typeof projectId === 'string' && projectId.length > 0))];
        const records = await fetchProjectRecords(this.credentials, projectIds);
        const decryptedRecords = (await Promise.all(records.map(async (record) => {
            try {
                return await decryptProjectRecord(record, this.encryption);
            } catch (error) {
                console.error(`Failed to decrypt project ${record.id}:`, error);
                return null;
            }
        }))).filter((record): record is DecryptedProjectRecord => record !== null);

        const currentIds = new Set(decryptedRecords.map((record) => record.project.id));
        for (const projectId of this.projectDataKeys.keys()) {
            if (currentIds.has(projectId)) continue;
            this.projectDataKeys.delete(projectId);
            this.projectAvatarDescriptors.delete(projectId);
            this.clearProjectAvatarCache(projectId);
        }

        const expectedAvatarCacheKeys = new Set<string>();
        for (const record of decryptedRecords) {
            const projectId = record.project.id;
            const nextDescriptor = record.avatar ? avatarDescriptorKey(record.avatar) : null;
            const previousDescriptor = this.projectAvatarDescriptors.get(projectId) ?? null;
            if (previousDescriptor !== nextDescriptor) {
                this.clearProjectAvatarCache(projectId);
            }
            if (nextDescriptor) {
                this.projectAvatarDescriptors.set(projectId, nextDescriptor);
                expectedAvatarCacheKeys.add(`${projectId}:${nextDescriptor}`);
            } else {
                this.projectAvatarDescriptors.delete(projectId);
            }

            const previousKey = this.projectDataKeys.get(projectId);
            if (this.projectDataKeys.has(projectId) && !sameBytes(previousKey, record.dataKey)) {
                this.clearProjectAvatarCache(projectId);
            }
            this.projectDataKeys.set(projectId, record.dataKey);
        }

        // The referenced project snapshot is authoritative. Discard entries
        // for removed/changed descriptors before starting new downloads.
        for (const cacheKey of this.projectAvatarCache.keys()) {
            if (!expectedAvatarCacheKeys.has(cacheKey)) this.projectAvatarCache.delete(cacheKey);
        }

        storage.getState().applyProjects(decryptedRecords.map((record) => record.project), true);

        // Artwork is deliberately hydrated after the encrypted catalog is
        // visible. A failed avatar download leaves the project name usable and
        // the Avatar component falls back to its brutalist identity.
        await Promise.all(decryptedRecords.map((record) => this.hydrateProjectAvatar(record)));
    };

    private fetchSessions = async (sessionId?: string, signal?: AbortSignal, loadDirectory?: (
        serverUrl: string, headers: Record<string, string>, signal: AbortSignal | undefined, isCurrent: () => boolean,
    ) => Promise<SessionHydrationRecord[]>) => {
        if (!this.credentials) return;
        const encryption = this.encryption;
        const token = this.credentials.token;
        const API_ENDPOINT = getServerUrl();
        const avatarsBeforeFetch = storage.getState().sessions;
        const activeAtBeforeFetch: Record<string, number> = {};
        for (const [id, session] of Object.entries(avatarsBeforeFetch)) {
            activeAtBeforeFetch[id] = session.activeAt;
        }
        const isCurrent = () => !signal?.aborted && this.encryption === encryption
            && this.credentials?.token === token && getServerUrl() === API_ENDPOINT;
        const scopeCurrent = () => {
            if (isCurrent()) return true;
            if (loadDirectory) throw new Error('Dots directory request canceled or account changed');
            return false;
        };
        const headers = {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-Happy-Client': getHappyClientId(),
        };
        let sessions: SessionHydrationRecord[];
        if (loadDirectory) {
            sessions = await loadDirectory(API_ENDPOINT, headers, signal, isCurrent);
        } else {
            sessions = await readWithDeadline(async requestSignal => {
                const response = await fetch(`${API_ENDPOINT}/v1/sessions`, { signal: requestSignal, headers });
                if (!response.ok) throw new Error(`Failed to fetch sessions: ${response.status}`);
                const data = await response.json();
                if (!Array.isArray(data.sessions)) throw new Error('Invalid sessions response');
                return data.sessions as SessionHydrationRecord[];
            }, signal);
        }
        if (!scopeCurrent()) return;
        // Reuse the existing list endpoint, but a send only needs its target.
        // Filtering before any crypto keeps old sessions out of its budget.
        const sessionsToHydrate = sessionId === undefined
            ? sessions
            : sessions.filter(session => session.id === sessionId);

        // Initialize all session encryptions first
        const sessionKeys = new Map<string, Uint8Array | null>();
        for (const session of sessionsToHydrate) {
            if (!scopeCurrent()) return;
            if (session.dataEncryptionKey) {
                let decrypted = await encryption.decryptEncryptionKey(session.dataEncryptionKey);
                if (!decrypted) {
                    console.error(`Failed to decrypt data encryption key for session ${session.id}`);
                    continue;
                }
                sessionKeys.set(session.id, decrypted);
            } else {
                sessionKeys.set(session.id, null);
            }
        }
        if (!scopeCurrent()) return;
        await encryption.initializeSessions(sessionKeys);
        if (!scopeCurrent()) return;

        // Decrypt sessions
        let decryptedSessions: (Omit<Session, 'presence'> & { presence?: "online" | number })[] = [];
        for (const session of sessionsToHydrate) {
            if (!scopeCurrent()) return;
            // Get session encryption (should always exist after initialization)
            const sessionEncryption = encryption.getSessionEncryption(session.id);
            if (!sessionEncryption) {
                console.error(`Session encryption not found for ${session.id} - this should never happen`);
                continue;
            }

            // Decrypt metadata using session-specific encryption
            let metadata: Session['metadata'];
            let agentState: Session['agentState'];
            try {
                metadata = await sessionEncryption.decryptMetadata(session.metadataVersion, session.metadata);
                agentState = await sessionEncryption.decryptAgentState(session.agentStateVersion, session.agentState);
            } catch {
                // One malformed record must not prevent every valid session
                // (including a just-created one) from becoming visible.
                console.error(`Failed to decrypt session ${session.id}`);
                continue;
            }

            // Put it all together. Thinking placeholders are overwritten just
            // before applySessions below.
            const processedSession = {
                ...session,
                avatarDescriptor: sessionAvatarDescriptorSchema.safeParse(session.avatar).data ?? null,
                avatarRevision: sessionAvatarRevisionSchema.safeParse(session.avatarVersion).data,
                avatar: null,
                thinking: false,
                thinkingAt: 0,
                metadata,
                agentState
            };
            decryptedSessions.push(processedSession);
        }

        // Timed-out requests and old accounts must not publish a late snapshot.
        if (!scopeCurrent()) return;

        // Thinking state exists only in activity ephemerals — the server
        // session record has no such field, so preserve whatever we already
        // know. Hardcoding false wipes the live state of every running session
        // on any full refetch (notably the one `new-session` triggers), which
        // both freezes the pulsing dot and trips the "agent just finished"
        // unread detector in applySessions. Two deliberate details:
        // - Resolved here, synchronously with the apply, rather than inside
        //   the decrypt loop above: the loop awaits per session, so a snapshot
        //   taken there can be overtaken by an activity ephemeral clearing
        //   thinking in the meantime.
        // - Gated on `active`: a dead session can never send the clearing
        //   ephemeral, so a preserved `true` would otherwise be immortal.
        const current = storage.getState().sessions;
        if (sessionsToHydrate.length && !decryptedSessions.length && !loadDirectory) {
            throw new Error('Session directory decryption failed');
        }
        this.applySessions(decryptedSessions.filter(s => !avatarsBeforeFetch[s.id] || current[s.id]).map(s => {
            // Only keep a local heartbeat over the freshly fetched server snapshot if local
            // activity actually advanced AFTER this fetch started. Otherwise, an authoritative
            // server `active: false` (e.g. after timeout or disconnect grace) must win even if
            // the DB `lastActiveAt` predates the last unflushed ephemeral heartbeat.
            const keepLocalActivity = Boolean(
                current[s.id]
                && current[s.id].activeAt > s.activeAt
                && current[s.id].activeAt > (activeAtBeforeFetch[s.id] ?? 0),
            );
            const effectiveActive = keepLocalActivity ? current[s.id].active : s.active;
            return {
            ...s,
            ...(current[s.id]?.updatedAt > s.updatedAt ? {
                updatedAt: current[s.id].updatedAt, seq: current[s.id].seq,
            } : {}),
            ...(keepLocalActivity ? {
                activeAt: current[s.id].activeAt, active: current[s.id].active,
            } : {}),
            ...(current[s.id]?.agentStateVersion > s.agentStateVersion ? {
                agentState: current[s.id].agentState, agentStateVersion: current[s.id].agentStateVersion,
            } : {}),
            // A live replacement or removal received during this fetch wins over its snapshot.
            ...((current[s.id]?.avatarRevision !== undefined && s.avatarRevision !== undefined
                ? current[s.id].avatarRevision! > s.avatarRevision
                : current[s.id]?.avatarUpdateSeq !== avatarsBeforeFetch[s.id]?.avatarUpdateSeq)
                ? { avatarDescriptor: current[s.id]?.avatarDescriptor, avatar: current[s.id]?.avatar, avatarRevision: current[s.id]?.avatarRevision }
                : { avatar: sameSessionAvatar(s.avatarDescriptor, current[s.id]?.avatarDescriptor) ? current[s.id]?.avatar ?? null : null }),
            avatarUpdateSeq: current[s.id]?.avatarUpdateSeq,
            thinking: effectiveActive ? (current[s.id]?.thinking ?? false) : false,
            thinkingAt: effectiveActive ? (current[s.id]?.thinkingAt ?? 0) : 0,
            lastTurnStatus: current[s.id]?.lastTurnStatus,
            lastTurnErrorCode: current[s.id]?.lastTurnErrorCode,
            lastTurnSeq: current[s.id]?.lastTurnSeq,
            };
        }));
        if (!loadDirectory && sessionId === undefined && !storage.getState().dormantDirectoryLoaded && sessions.length >= 150) {
            storage.getState().setDormantDirectoryState({ dormantDirectoryHasMore: true });
        }
        for (const session of decryptedSessions) {
            const dot = readTestloopDotsMetadata(session.metadata);
            if (dot?.kind === 'dot') dotDrafts.get(dot.dotId, session.id);
        }
        this.projectsSync.invalidate();
        log.log(`📥 fetchSessions completed - processed ${decryptedSessions.length} sessions`);
        this.attentionSync.invalidate();
        // Machine-readable for scripts/perf-e2e.mjs, which deep-links through
        // the most recent real sessions and reads [perf] timings off Metro.
        const recent = [...decryptedSessions]
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, 12)
            .map((s) => s.id);
        console.log(`[perf] recent-sessions ${recent.join(',')}`);
    }

    public refreshMachines = async () => {
        return this.fetchMachines();
    }

    public refreshSessions = async () => {
        return this.sessionsSync.invalidateAndAwait();
    }

    /**
     * Read-only paginated fetch of older dormant/archived sessions via /v2/sessions.
     * Merges by session ID without waking any sessions.
     */
    public loadDormantSessionsPage = async (options?: { reset?: boolean; signal?: AbortSignal }): Promise<{ hasMore: boolean }> => {
        if (!this.credentials) return { hasMore: false };
        const state = storage.getState();
        if (state.dormantDirectoryLoading) {
            return { hasMore: state.dormantDirectoryHasMore };
        }
        const cursor = options?.reset ? null : state.dormantDirectoryCursor;
        state.setDormantDirectoryState({ dormantDirectoryLoading: true });
        try {
            let pageResult: { hasNext: boolean; nextCursor: string | null } = { hasNext: false, nextCursor: null };
            await this.fetchSessions(undefined, options?.signal, async (serverUrl, headers, requestSignal, isCurrent) => {
                const page = await fetchSessionDirectoryPage({
                    serverUrl,
                    headers,
                    cursor,
                    signal: requestSignal,
                    isCurrent,
                });
                pageResult = { hasNext: page.hasNext, nextCursor: page.nextCursor };
                return page.sessions;
            });
            storage.getState().setDormantDirectoryState({
                dormantDirectoryLoading: false,
                dormantDirectoryLoaded: true,
                dormantDirectoryHasMore: pageResult.hasNext,
                dormantDirectoryCursor: pageResult.nextCursor,
            });
            return { hasMore: pageResult.hasNext };
        } catch (error) {
            storage.getState().setDormantDirectoryState({ dormantDirectoryLoading: false });
            log.log(`⚠️ loadDormantSessionsPage failed: ${error instanceof Error ? error.message : String(error)}`);
            return { hasMore: storage.getState().dormantDirectoryHasMore };
        }
    }

    /** Only the entry needs incremental discovery. Do not advance the dormant list's UI cursor. */
    public findDotsEntry = async (hasBinding: () => boolean, signal?: AbortSignal) => {
        if (!this.credentials) throw new Error('Not signed in.');
        const { encryption, credentials } = this;
        const server = getServerUrl();
        const seen = new Set<string>();
        let cursor: string | null = null;
        let incomplete = false;
        do {
            const ids: string[] = [];
            await readWithDeadline(child => this.fetchSessions(undefined, child, async (serverUrl, headers, requestSignal, isCurrent) => {
                const page = await fetchSessionDirectoryPage({ serverUrl, headers, cursor, signal: requestSignal, isCurrent });
                if (page.hasNext && (!page.sessions.length || page.nextCursor !== `cursor_v1_${page.sessions.at(-1)!.id}`)) {
                    throw new Error('Dots directory cursor did not advance');
                }
                cursor = page.nextCursor;
                for (const row of page.sessions) {
                    if (seen.has(row.id)) throw new Error('Dots directory cursor did not advance');
                    seen.add(row.id);
                    ids.push(row.id);
                }
                return page.sessions;
            }), signal, 12000);
            if (signal?.aborted || this.encryption !== encryption || this.credentials !== credentials || getServerUrl() !== server) {
                throw new Error('Dots directory request canceled or account changed');
            }
            if (hasBinding()) return;
            const sessions = storage.getState().sessions;
            incomplete ||= ids.some(id => !sessions[id]?.metadata);
        } while (cursor);
        if (incomplete) throw new Error('Dots directory decryption incomplete');
    };

    /** Dots discovery supplements the recent v1 list without changing ordinary account sync. */
    public refreshDotsSessions = async (signal?: AbortSignal): Promise<void> => {
        if (!this.credentials) throw new Error('Not signed in.');
        if (signal?.aborted) throw new Error('Dots directory request canceled');
        const controller = new AbortController();
        let rejectAbort!: (reason: Error) => void;
        const interrupted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
        const cancel = (message: string) => { controller.abort(); rejectAbort(new Error(message)); };
        const onAbort = () => cancel('Dots directory request canceled');
        signal?.addEventListener('abort', onAbort, { once: true });
        let inactivityTimeout: ReturnType<typeof setTimeout> | undefined;
        const armInactivityTimeout = () => {
            clearTimeout(inactivityTimeout);
            inactivityTimeout = setTimeout(() => cancel('Timed out fetching Dots directory'), 12000);
        };
        armInactivityTimeout();
        const overallTimeout = setTimeout(() => cancel('Timed out fetching Dots directory'), 60000);
        try {
            await Promise.race([
                this.fetchSessions(undefined, controller.signal, (serverUrl, headers, requestSignal, isCurrent) =>
                    fetchSessionDirectory({
                        serverUrl, headers, signal: requestSignal, isCurrent,
                        onPage: () => { armInactivityTimeout(); },
                    })),
                interrupted,
            ]);
        } finally {
            clearTimeout(inactivityTimeout); clearTimeout(overallTimeout);
            signal?.removeEventListener('abort', onAbort); controller.abort();
        }
    }

    public getCredentials() {
        return this.credentials;
    }

    // Artifact methods
    public fetchArtifactsList = async (): Promise<void> => {
        log.log('📦 fetchArtifactsList: Starting artifact sync');
        if (!this.credentials) {
            log.log('📦 fetchArtifactsList: No credentials, skipping');
            return;
        }

        try {
            log.log('📦 fetchArtifactsList: Fetching artifacts from server');
            const artifacts = await fetchArtifacts(this.credentials);
            log.log(`📦 fetchArtifactsList: Received ${artifacts.length} artifacts from server`);
            const decryptedArtifacts: DecryptedArtifact[] = [];

            for (const artifact of artifacts) {
                try {
                    // Decrypt the data encryption key
                    const decryptedKey = await this.encryption.decryptEncryptionKey(artifact.dataEncryptionKey);
                    if (!decryptedKey) {
                        console.error(`Failed to decrypt key for artifact ${artifact.id}`);
                        continue;
                    }

                    // Store the decrypted key in memory
                    this.artifactDataKeys.set(artifact.id, decryptedKey);

                    // Create artifact encryption instance
                    const artifactEncryption = new ArtifactEncryption(decryptedKey);

                    // Decrypt header
                    const header = await artifactEncryption.decryptHeader(artifact.header);
                    
                    decryptedArtifacts.push({
                        id: artifact.id,
                        title: header?.title || null,
                        sessions: header?.sessions,  // Include sessions from header
                        draft: header?.draft,        // Include draft flag from header
                        body: undefined, // Body not loaded in list
                        headerVersion: artifact.headerVersion,
                        bodyVersion: artifact.bodyVersion,
                        seq: artifact.seq,
                        createdAt: artifact.createdAt,
                        updatedAt: artifact.updatedAt,
                        isDecrypted: !!header,
                    });
                } catch (err) {
                    console.error(`Failed to decrypt artifact ${artifact.id}:`, err);
                    // Add with decryption failed flag
                    decryptedArtifacts.push({
                        id: artifact.id,
                        title: null,
                        body: undefined,
                        headerVersion: artifact.headerVersion,
                        seq: artifact.seq,
                        createdAt: artifact.createdAt,
                        updatedAt: artifact.updatedAt,
                        isDecrypted: false,
                    });
                }
            }

            log.log(`📦 fetchArtifactsList: Successfully decrypted ${decryptedArtifacts.length} artifacts`);
            storage.getState().applyArtifacts(decryptedArtifacts);
            log.log('📦 fetchArtifactsList: Artifacts applied to storage');
        } catch (error) {
            log.log(`📦 fetchArtifactsList: Error fetching artifacts: ${error}`);
            console.error('Failed to fetch artifacts:', error);
            throw error;
        }
    }

    public async fetchArtifactWithBody(artifactId: string): Promise<DecryptedArtifact | null> {
        if (!this.credentials) return null;

        try {
            const artifact = await fetchArtifact(this.credentials, artifactId);

            // Decrypt the data encryption key
            const decryptedKey = await this.encryption.decryptEncryptionKey(artifact.dataEncryptionKey);
            if (!decryptedKey) {
                console.error(`Failed to decrypt key for artifact ${artifactId}`);
                return null;
            }

            // Store the decrypted key in memory
            this.artifactDataKeys.set(artifact.id, decryptedKey);

            // Create artifact encryption instance
            const artifactEncryption = new ArtifactEncryption(decryptedKey);

            // Decrypt header and body
            const header = await artifactEncryption.decryptHeader(artifact.header);
            const body = artifact.body ? await artifactEncryption.decryptBody(artifact.body) : null;

            return {
                id: artifact.id,
                title: header?.title || null,
                sessions: header?.sessions,  // Include sessions from header
                draft: header?.draft,        // Include draft flag from header
                body: body?.body || null,
                headerVersion: artifact.headerVersion,
                bodyVersion: artifact.bodyVersion,
                seq: artifact.seq,
                createdAt: artifact.createdAt,
                updatedAt: artifact.updatedAt,
                isDecrypted: !!header,
            };
        } catch (error) {
            console.error(`Failed to fetch artifact ${artifactId}:`, error);
            return null;
        }
    }

    public async createArtifact(
        title: string | null, 
        body: string | null,
        sessions?: string[],
        draft?: boolean
    ): Promise<string> {
        if (!this.credentials) {
            throw new Error('Not authenticated');
        }

        try {
            // Generate unique artifact ID
            const artifactId = this.encryption.generateId();

            // Generate data encryption key
            const dataEncryptionKey = ArtifactEncryption.generateDataEncryptionKey();
            
            // Store the decrypted key in memory
            this.artifactDataKeys.set(artifactId, dataEncryptionKey);
            
            // Encrypt the data encryption key with user's key
            const encryptedKey = await this.encryption.encryptEncryptionKey(dataEncryptionKey);
            
            // Create artifact encryption instance
            const artifactEncryption = new ArtifactEncryption(dataEncryptionKey);
            
            // Encrypt header and body
            const encryptedHeader = await artifactEncryption.encryptHeader({ title, sessions, draft });
            const encryptedBody = await artifactEncryption.encryptBody({ body });
            
            // Create the request
            const request: ArtifactCreateRequest = {
                id: artifactId,
                header: encryptedHeader,
                body: encryptedBody,
                dataEncryptionKey: encodeBase64(encryptedKey, 'base64'),
            };
            
            // Send to server
            const artifact = await createArtifact(this.credentials, request);
            
            // Add to local storage
            const decryptedArtifact: DecryptedArtifact = {
                id: artifact.id,
                title,
                sessions,
                draft,
                body,
                headerVersion: artifact.headerVersion,
                bodyVersion: artifact.bodyVersion,
                seq: artifact.seq,
                createdAt: artifact.createdAt,
                updatedAt: artifact.updatedAt,
                isDecrypted: true,
            };
            
            storage.getState().addArtifact(decryptedArtifact);
            
            return artifactId;
        } catch (error) {
            console.error('Failed to create artifact:', error);
            throw error;
        }
    }

    public async updateArtifact(
        artifactId: string, 
        title: string | null, 
        body: string | null,
        sessions?: string[],
        draft?: boolean
    ): Promise<void> {
        if (!this.credentials) {
            throw new Error('Not authenticated');
        }

        try {
            // Get current artifact to get versions and encryption key
            const currentArtifact = storage.getState().artifacts[artifactId];
            if (!currentArtifact) {
                throw new Error('Artifact not found');
            }

            // Get the data encryption key from memory or fetch it
            let dataEncryptionKey = this.artifactDataKeys.get(artifactId);
            
            // Fetch full artifact if we don't have version info or encryption key
            let headerVersion = currentArtifact.headerVersion;
            let bodyVersion = currentArtifact.bodyVersion;
            
            if (headerVersion === undefined || bodyVersion === undefined || !dataEncryptionKey) {
                const fullArtifact = await fetchArtifact(this.credentials, artifactId);
                headerVersion = fullArtifact.headerVersion;
                bodyVersion = fullArtifact.bodyVersion;
                
                // Decrypt and store the data encryption key if we don't have it
                if (!dataEncryptionKey) {
                    const decryptedKey = await this.encryption.decryptEncryptionKey(fullArtifact.dataEncryptionKey);
                    if (!decryptedKey) {
                        throw new Error('Failed to decrypt encryption key');
                    }
                    this.artifactDataKeys.set(artifactId, decryptedKey);
                    dataEncryptionKey = decryptedKey;
                }
            }

            // Create artifact encryption instance
            const artifactEncryption = new ArtifactEncryption(dataEncryptionKey);

            // Prepare update request
            const updateRequest: ArtifactUpdateRequest = {};
            
            // Check if header needs updating (title, sessions, or draft changed)
            if (title !== currentArtifact.title || 
                JSON.stringify(sessions) !== JSON.stringify(currentArtifact.sessions) ||
                draft !== currentArtifact.draft) {
                const encryptedHeader = await artifactEncryption.encryptHeader({ 
                    title, 
                    sessions, 
                    draft 
                });
                updateRequest.header = encryptedHeader;
                updateRequest.expectedHeaderVersion = headerVersion;
            }

            // Only update body if it changed
            if (body !== currentArtifact.body) {
                const encryptedBody = await artifactEncryption.encryptBody({ body });
                updateRequest.body = encryptedBody;
                updateRequest.expectedBodyVersion = bodyVersion;
            }

            // Skip if no changes
            if (Object.keys(updateRequest).length === 0) {
                return;
            }

            // Send update to server
            const response = await updateArtifact(this.credentials, artifactId, updateRequest);
            
            if (!response.success) {
                // Handle version mismatch
                if (response.error === 'version-mismatch') {
                    throw new Error('Artifact was modified by another client. Please refresh and try again.');
                }
                throw new Error('Failed to update artifact');
            }

            // Update local storage
            const updatedArtifact: DecryptedArtifact = {
                ...currentArtifact,
                title,
                sessions,
                draft,
                body,
                headerVersion: response.headerVersion !== undefined ? response.headerVersion : headerVersion,
                bodyVersion: response.bodyVersion !== undefined ? response.bodyVersion : bodyVersion,
                updatedAt: Date.now(),
            };
            
            storage.getState().updateArtifact(updatedArtifact);
        } catch (error) {
            console.error('Failed to update artifact:', error);
            throw error;
        }
    }

    private fetchMachines = async () => {
        if (!this.credentials) return;

        const read = ++this.machineRead;
        const credentials = this.credentials;
        const endpoint = getServerUrl();
        const current = () => read === this.machineRead && credentials === this.credentials && endpoint === getServerUrl();
        if (storage.getState().machineDirectory !== 'ready') storage.setState({ machineDirectory: 'loading' });
        try {
            await readWithDeadline(signal => this.readMachines(endpoint, credentials, () => current() && !signal.aborted, signal));
            if (current()) storage.setState({ machineDirectory: 'ready' });
        } catch (error) {
            if (!current()) return;
            const unauthorized = error instanceof SessionDirectoryHttpError && (error.status === 401 || error.status === 403);
            storage.setState({ machineDirectory: unauthorized ? 'unauthorized' : 'error' });
            log.log('Machine directory unavailable: ' + String(error));
        }
    };

    private async readMachines(API_ENDPOINT: string, credentials: AuthCredentials, current: () => boolean, signal: AbortSignal) {
        const initial = storage.getState().machines;
        const encryption = this.encryption;
        const response = await fetch(`${API_ENDPOINT}/v1/machines`, {
            cache: 'no-store', signal,
            headers: {
                'Authorization': `Bearer ${credentials.token}`,
                'Content-Type': 'application/json',
                'X-Happy-Client': getHappyClientId(),
            }
        });

        if (!response.ok) throw new SessionDirectoryHttpError('Machine directory unavailable', response.status);
        const data = await response.json();
        if (!Array.isArray(data) || data.some(m => !m || typeof m.id !== 'string' || !m.id)) {
            throw new Error('Invalid machine directory');
        }
        if (!current()) return;
        const machines = data as Array<{
            id: string;
            metadata: string;
            metadataVersion: number;
            daemonState?: string | null;
            daemonStateVersion?: number;
            dataEncryptionKey?: string | null; // Add support for per-machine encryption keys
            seq: number;
            active: boolean;
            activeAt: number;  // Changed from lastActiveAt
            createdAt: number;
            updatedAt: number;
        }>;

        // First, collect and decrypt encryption keys for all machines.
        //
        // Resilience: a single machine whose data key cannot be decrypted
        // (legacy/foreign key format, contentKeyPair mismatch, malformed
        // base64) must NOT abort the whole sync. Previously a throw here
        // rejected fetchMachines entirely — backoff() only console.warn's and
        // retries forever, so applyMachines was never reached and EVERY
        // machine silently vanished from the store (empty /new, no
        // console.error). On failure we fall back to a null key: the machine
        // still gets a (legacy) encryptor and stays visible/selectable, just
        // with undecryptable metadata.
        const machineKeysMap = new Map<string, Uint8Array | null>();
        for (const machine of machines) {
            if (machine.dataEncryptionKey) {
                let decryptedKey: Uint8Array | null = null;
                try {
                    decryptedKey = await encryption.decryptEncryptionKey(machine.dataEncryptionKey);
                } catch (error) {
                    console.error(`Failed to decrypt data encryption key for machine ${machine.id}:`, error);
                }
                if (decryptedKey) {
                    machineKeysMap.set(machine.id, decryptedKey);
                    if (!current()) return;
                    this.machineDataKeys.set(machine.id, decryptedKey);
                } else {
                    console.error(`Failed to decrypt data encryption key for machine ${machine.id} - keeping machine with undecryptable metadata`);
                    machineKeysMap.set(machine.id, null);
                }
            } else {
                machineKeysMap.set(machine.id, null);
            }
        }

        if (!current()) return;
        // Initialize machine encryptions. Guard so an init failure cannot
        // reject the whole sync and wipe the machine list.
        try {
            await encryption.initializeMachines(machineKeysMap);
        } catch (error) {
            console.error('Failed to initialize machine encryptions:', error);
        }

        // Process all machines first, then update state once. Every machine is
        // pushed exactly once — decryption failures degrade to null metadata
        // instead of dropping the machine, so a machine never disappears from
        // the picker just because its metadata could not be read.
        const decryptedMachines: Machine[] = [];

        for (const machine of machines) {
            if (!current()) return;
            try {
                const machineEncryption = encryption.getMachineEncryption(machine.id);

                // Use machine-specific encryption (which handles fallback internally)
                const metadata = machineEncryption && machine.metadata
                    ? await machineEncryption.decryptMetadata(machine.metadataVersion, machine.metadata)
                    : null;

                const daemonState = machineEncryption && machine.daemonState
                    ? await machineEncryption.decryptDaemonState(machine.daemonStateVersion || 0, machine.daemonState)
                    : null;

                decryptedMachines.push({
                    id: machine.id,
                    seq: machine.seq,
                    createdAt: machine.createdAt,
                    updatedAt: machine.updatedAt,
                    active: machine.active,
                    activeAt: machine.activeAt,
                    metadata,
                    metadataVersion: machine.metadataVersion,
                    daemonState,
                    daemonStateVersion: machine.daemonStateVersion || 0
                });
            } catch (error) {
                console.error(`Failed to decrypt machine ${machine.id}:`, error);
                // Still add the machine with null metadata so it stays visible.
                decryptedMachines.push({
                    id: machine.id,
                    seq: machine.seq,
                    createdAt: machine.createdAt,
                    updatedAt: machine.updatedAt,
                    active: machine.active,
                    activeAt: machine.activeAt,
                    metadata: null,
                    metadataVersion: machine.metadataVersion,
                    daemonState: null,
                    daemonStateVersion: 0
                });
            }
        }

        // Replace entire machine state with fetched machines — but never wipe
        // a populated store with an empty result. An empty list here almost
        // always means a transient fetch/decrypt problem, not "user has no
        // machines"; destroying good state would blank /new until restart.
        if (!current()) return;
        const existingMachines = storage.getState().machines;
        const existingMachineCount = Object.keys(existingMachines).length;
        if (decryptedMachines.length === 0 && existingMachineCount > 0) {
            log.log(`🖥️ fetchMachines: empty result, keeping ${existingMachineCount} existing machine(s)`);
            return;
        }
        const mergedMachines = decryptedMachines
            .filter(m => !initial[m.id] || existingMachines[m.id])
            .map(fetched => mergeMachineSnapshot(fetched, existingMachines[fetched.id]));
        // A machine linked or deleted during decryption must not be undone by this GET.
        const ids = new Set(mergedMachines.map(m => m.id));
        for (const current of Object.values(existingMachines)) {
            if (!initial[current.id] && !ids.has(current.id)) mergedMachines.push(current);
        }
        storage.getState().applyMachines(mergedMachines, true);
        if (Platform.OS === 'web') {
            for (const fetched of decryptedMachines) {
                const current = storage.getState().machines[fetched.id];
                if (!current) continue;
                if (current.reconnecting || (!current.active && fetched.active)) {
                    this.presence.check(current.id);
                } else if (!fetched.active && current.active && initial[current.id] === existingMachines[current.id]) {
                    // A timeout can be persisted at the previous heartbeat timestamp.
                    this.presence.activity(current.id, false, current.activeAt);
                }
            }
        }
        if (storage.getState().settingsVersion !== null) {
            this.syncIdleSleepToMachines(storage.getState().settings.sessionIdleSleepMinutes, mergedMachines, true);
        }
        log.log(`🖥️ fetchMachines completed - processed ${decryptedMachines.length} machines`);
    }

    private fetchFriends = async () => {
        if (!this.credentials) return;
        
        try {
            log.log('👥 Fetching friends list...');
            const friendsList = await getFriendsList(this.credentials);
            storage.getState().applyFriends(friendsList);
            log.log(`👥 fetchFriends completed - processed ${friendsList.length} friends`);
        } catch (error) {
            console.error('Failed to fetch friends:', error);
            // Silently handle error - UI will show appropriate state
        }
    }

    private fetchFriendRequests = async () => {
        // Friend requests are now included in the friends list with status='pending'
        // This method is kept for backward compatibility but does nothing
        log.log('👥 fetchFriendRequests called - now handled by fetchFriends');
    }

    private fetchFeed = async () => {
        if (!this.credentials) return;

        try {
            log.log('📰 Fetching feed...');
            const state = storage.getState();
            const existingItems = state.feedItems;
            const head = state.feedHead;
            
            // Load feed items - if we have a head, load newer items
            let allItems: FeedItem[] = [];
            let hasMore = true;
            let cursor = head ? { after: head } : undefined;
            let loadedCount = 0;
            const maxItems = 500;
            
            // Keep loading until we reach known items or hit max limit
            while (hasMore && loadedCount < maxItems) {
                const response = await fetchFeed(this.credentials, {
                    limit: 100,
                    ...cursor
                });
                
                // Check if we reached known items
                const foundKnown = response.items.some(item => 
                    existingItems.some(existing => existing.id === item.id)
                );
                
                allItems.push(...response.items);
                loadedCount += response.items.length;
                hasMore = response.hasMore && !foundKnown;
                
                // Update cursor for next page
                if (response.items.length > 0) {
                    const lastItem = response.items[response.items.length - 1];
                    cursor = { after: lastItem.cursor };
                }
            }
            
            // If this is initial load (no head), also load older items
            if (!head && allItems.length < 100) {
                const response = await fetchFeed(this.credentials, {
                    limit: 100
                });
                allItems.push(...response.items);
            }
            
            // Collect user IDs from friend-related feed items
            const userIds = new Set<string>();
            allItems.forEach(item => {
                if (item.body && (item.body.kind === 'friend_request' || item.body.kind === 'friend_accepted')) {
                    userIds.add(item.body.uid);
                }
            });
            
            // Fetch missing users
            if (userIds.size > 0) {
                await this.assumeUsers(Array.from(userIds));
            }
            
            // Filter out items where user is not found (404)
            const users = storage.getState().users;
            const compatibleItems = allItems.filter(item => {
                // Keep text items
                if (item.body.kind === 'text') return true;
                
                // For friend-related items, check if user exists and is not null (404)
                if (item.body.kind === 'friend_request' || item.body.kind === 'friend_accepted') {
                    const userProfile = users[item.body.uid];
                    // Keep item only if user exists and is not null
                    return userProfile !== null && userProfile !== undefined;
                }
                
                return true;
            });
            
            // Apply only compatible items to storage
            storage.getState().applyFeedItems(compatibleItems);
            log.log(`📰 fetchFeed completed - loaded ${compatibleItems.length} compatible items (${allItems.length - compatibleItems.length} filtered)`);
        } catch (error) {
            console.error('Failed to fetch feed:', error);
        }
    }

    private syncSettings = async () => {
        if (!this.credentials) return;

        const API_ENDPOINT = getServerUrl();
        const maxRetries = 3;
        let retryCount = 0;

        // Apply pending settings
        if (Object.keys(this.pendingSettings).length > 0) {

            while (retryCount < maxRetries) {
                // Snapshot what we're about to send so we can detect concurrent changes
                const sentPending = { ...this.pendingSettings };
                let version = storage.getState().settingsVersion;
                let settings = applySettings(storage.getState().settings, this.pendingSettings);
                const response = await fetch(`${API_ENDPOINT}/v1/account/settings`, {
                    method: 'POST',
                    body: JSON.stringify({
                        settings: await this.encryption.encryptRaw(settingsToSyncPayload(settings)),
                        expectedVersion: version ?? 0
                    }),
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json',
                        'X-Happy-Client': getHappyClientId(),
                    }
                });
                const data = await response.json() as {
                    success: false,
                    error: string,
                    currentVersion: number,
                    currentSettings: string | null
                } | {
                    success: true
                };
                if (data.success) {
                    // Only clear keys we actually sent — preserve any settings
                    // added by applySettings() calls during the POST roundtrip
                    const newPending: Partial<Settings> = {};
                    for (const key of Object.keys(this.pendingSettings) as (keyof Settings)[]) {
                        if (!(key in sentPending) || this.pendingSettings[key] !== sentPending[key]) {
                            (newPending as any)[key] = this.pendingSettings[key];
                        }
                    }
                    this.pendingSettings = newPending;
                    savePendingSettings(this.pendingSettings);
                    break;
                }
                if (data.error === 'version-mismatch') {
                    // Parse server settings
                    const serverSettings = data.currentSettings
                        ? settingsParse(await this.encryption.decryptRaw(data.currentSettings))
                        : { ...settingsDefaults };

                    // Merge: server base + our pending changes (our changes win)
                    const mergedSettings = applySettings(serverSettings, this.pendingSettings);

                    // Update local storage with merged result at server's version
                    this.applyServerSettings(mergedSettings, data.currentVersion);

                    // Sync tracking state with merged settings
                    if (tracking) {
                        mergedSettings.analyticsOptOut ? tracking.optOut() : tracking.optIn();
                    }

                    // Log and retry
                    console.log('settings version-mismatch, retrying', {
                        serverVersion: data.currentVersion,
                        retry: retryCount + 1,
                        pendingKeys: Object.keys(this.pendingSettings)
                    });
                    retryCount++;
                    continue;
                } else {
                    throw new Error(`Failed to sync settings: ${data.error}`);
                }
            }
        }

        // If exhausted retries, throw to trigger outer backoff delay
        if (retryCount >= maxRetries) {
            throw new Error(`Settings sync failed after ${maxRetries} retries due to version conflicts`);
        }

        // Run request
        const response = await fetch(`${API_ENDPOINT}/v1/account/settings`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json',
                'X-Happy-Client': getHappyClientId(),
            }
        });
        if (!response.ok) {
            throw new Error(`Failed to fetch settings: ${response.status}`);
        }
        const data = await response.json() as {
            settings: string | null,
            settingsVersion: number
        };

        // Parse response
        let parsedSettings: Settings;
        if (data.settings) {
            parsedSettings = settingsParse(await this.encryption.decryptRaw(data.settings));
        } else {
            parsedSettings = { ...settingsDefaults };
        }

        // Log
        console.log('settings', JSON.stringify({
            settings: parsedSettings,
            version: data.settingsVersion
        }));

        // Apply settings to storage, re-layering any pending local changes on top
        this.applyServerSettings(parsedSettings, data.settingsVersion);

        // Sync PostHog opt-out state with settings
        if (tracking) {
            if (parsedSettings.analyticsOptOut) {
                tracking.optOut();
            } else {
                tracking.optIn();
            }
        }
    }

    private fetchProfile = async () => {
        if (!this.credentials) return;

        const API_ENDPOINT = getServerUrl();
        const response = await fetch(`${API_ENDPOINT}/v1/account/profile`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json',
                'X-Happy-Client': getHappyClientId(),
            }
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch profile: ${response.status}`);
        }

        const data = await response.json();
        const parsedProfile = profileParse(data);

        // Log profile data for debugging
        console.log('profile', JSON.stringify({
            id: parsedProfile.id,
            timestamp: parsedProfile.timestamp,
            firstName: parsedProfile.firstName,
            lastName: parsedProfile.lastName,
            hasAvatar: !!parsedProfile.avatar,
            hasGitHub: !!parsedProfile.github
        }));

        // Apply profile to storage
        storage.getState().applyProfile(parsedProfile);
    }

    private fetchNativeUpdate = async () => {
        try {
            // Skip in development
            if ((Platform.OS !== 'android' && Platform.OS !== 'ios') || !Constants.expoConfig?.version) {
                return;
            }
            if (Platform.OS === 'ios' && !Constants.expoConfig?.ios?.bundleIdentifier) {
                return;
            }
            if (Platform.OS === 'android' && !Constants.expoConfig?.android?.package) {
                return;
            }

            const serverUrl = getServerUrl();

            // Get platform and app identifiers
            const platform = Platform.OS;
            const version = Constants.expoConfig?.version!;
            const appId = (Platform.OS === 'ios' ? Constants.expoConfig?.ios?.bundleIdentifier! : Constants.expoConfig?.android?.package!);

            const response = await fetch(`${serverUrl}/v1/version`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Happy-Client': getHappyClientId(),
                },
                body: JSON.stringify({
                    platform,
                    version,
                    app_id: appId,
                }),
            });

            if (!response.ok) {
                console.log(`[fetchNativeUpdate] Request failed: ${response.status}`);
                return;
            }

            const data = await response.json();
            console.log('[fetchNativeUpdate] Data:', data);

            // Apply update status to storage
            if (data.update_required && data.update_url) {
                storage.getState().applyNativeUpdateStatus({
                    available: true,
                    updateUrl: data.update_url
                });
            } else {
                storage.getState().applyNativeUpdateStatus({
                    available: false
                });
            }
        } catch (error) {
            console.log('[fetchNativeUpdate] Error:', error);
            storage.getState().applyNativeUpdateStatus(null);
        }
    }

    private syncPurchases = async () => {
        try {
            // Initialize RevenueCat if not already done
            if (!this.revenueCatInitialized) {
                // Get the appropriate API key based on platform
                let apiKey: string | undefined;

                if (Platform.OS === 'ios') {
                    apiKey = config.revenueCatAppleKey;
                } else if (Platform.OS === 'android') {
                    apiKey = config.revenueCatGoogleKey;
                } else if (Platform.OS === 'web') {
                    apiKey = config.revenueCatStripeKey;
                }

                if (!apiKey) {
                    console.log(`RevenueCat: No API key found for platform ${Platform.OS}`);
                    return;
                }

                // Configure RevenueCat
                if (__DEV__) {
                    RevenueCat.setLogLevel(LogLevel.DEBUG);
                }

                // Initialize with the public ID as user ID
                RevenueCat.configure({
                    apiKey,
                    appUserID: this.serverID, // In server this is a CUID, which we can assume is globaly unique even between servers
                    useAmazon: false,
                });

                this.revenueCatInitialized = true;
                console.log('RevenueCat initialized successfully');
            }

            // Sync purchases. Skip on iOS simulator: syncPurchases posts the App
            // Store receipt, and a missing receipt triggers SKReceiptRefreshRequest,
            // which opens the Apple Account sign-in sheet on every app foreground.
            if (!(Platform.OS === 'ios' && !Device.isDevice)) {
                await RevenueCat.syncPurchases();
            }

            // Fetch customer info
            const customerInfo = await RevenueCat.getCustomerInfo();

            // Apply to storage (storage handles the transformation)
            storage.getState().applyPurchases(customerInfo);

        } catch (error) {
            // console.log, not console.error: purchases are optional and a
            // failure here must not raise the dev error overlay.
            console.log('Failed to sync purchases:', error);
        }
    }

    private flushOutbox = async (sessionId: string) => {
        const pending = this.pendingOutbox.get(sessionId);
        if (!pending || pending.length === 0) {
            if (!this.hasPendingOutboxMessages()) {
                this.clearBackgroundSendWatchdog();
                await this.cancelBackgroundSendTimeoutNotification();
                this.backgroundSendStartedAt = null;
            }
            return;
        }

        const controller = new AbortController();
        this.sendAbortControllers.set(sessionId, controller);
        try {
            const accountEncryption = this.encryption;
            const serverUrl = getServerUrl();
            const { waitForRelaySessionMigration } = await import('./relayMigrations');
            await waitForRelaySessionMigration(sessionId, controller.signal);
            const assertCurrent = () => {
                if (controller.signal.aborted || this.encryption !== accountEncryption || getServerUrl() !== serverUrl) {
                    throw new Error('Server changed before the message could be sent');
                }
            };
            while (pending.length) {
                assertCurrent();
                const batch: OutboxMessage[] = [];
                let bytes = MESSAGE_BATCH_WRAPPER_BYTES;
                for (const message of pending) {
                    const additionalBytes = messageRequestRowBytes(message) + (batch.length ? 1 : 0);
                    if (batch.length && (batch.length >= SESSION_MESSAGE_POST_MAX_COUNT || bytes + additionalBytes > SESSION_MESSAGE_BATCH_BYTES)) break;
                    batch.push(message);
                    bytes += additionalBytes;
                }

                let response: Response | undefined;
                let limitBytes: number | undefined;
                for (;;) {
                    if (batch.length === 1 && batch[0].settleRelay
                        && MESSAGE_BATCH_WRAPPER_BYTES + messageRequestRowBytes(batch[0]) > SESSION_MESSAGE_HTTP_BODY_LIMIT) {
                        limitBytes = SESSION_MESSAGE_HTTP_BODY_LIMIT;
                        break;
                    }
                    response = await apiSocket.request(`/v3/sessions/${sessionId}/messages`, {
                        method: 'POST',
                        body: JSON.stringify({ messages: batch.map(({ localId, content }) => ({ localId, content })) }),
                        headers: { 'Content-Type': 'application/json' },
                        signal: controller.signal,
                    });
                    assertCurrent();
                    if (response.status !== 413 || batch.length === 1) break;
                    // A proxy can have its own request-body limit. Retry only
                    // smaller batches of whole, idempotent records.
                    batch.length = Math.ceil(batch.length / 2);
                }

                const first = batch[0];
                if ((limitBytes !== undefined || response?.status === 413) && first.kind === 'user' && first.settleRelay) {
                    const localId = `relay-rejected:${first.localId}`;
                    const time = Date.now();
                    const record: RawRecord = {
                        role: 'session',
                        content: { type: 'session', data: { id: localId, time, role: 'user',
                            ev: { t: 'relay-message-too-large', limitBytes } } },
                    };
                    const encryption = accountEncryption.getSessionEncryption(sessionId);
                    if (!encryption) throw new Error('Session encryption is unavailable');
                    const content = await encryption.encryptRawRecord(record);
                    assertCurrent();
                    const settleRejected = first.settleRelay;
                    pending.splice(0, 1, { kind: 'notice', localId, content, settleRelay: () => settleRejected(false) });
                    const normalized = normalizeRawMessage(localId, localId, time, record);
                    if (normalized) this.enqueueMessages(sessionId, [normalized]);
                    continue;
                }
                if (!response?.ok) {
                    throw new Error(`Failed to send messages for ${sessionId}: ${response?.status}`);
                }

                const data = await response.json() as V3PostSessionMessagesResponse;
                assertCurrent();
                const messages = Array.isArray(data.messages) ? data.messages : [];
                const acknowledged = new Set(messages.map(message => message.localId));
                if (batch.some(message => message.settleRelay && !acknowledged.has(message.localId))) {
                    throw new Error('Relay did not acknowledge the complete Dot message');
                }
                pending.splice(0, batch.length);
                for (const message of batch) message.settleRelay?.(true);
                if (!messages.length) continue;
                const meaningfulLocalIds = new Set(
                    batch.filter((message) => message.kind === 'user' && message.meaningful).map((message) => message.localId),
                );
                let maxMeaningfulCreatedAt: number | undefined;
                for (const message of messages) {
                    if (message.localId && meaningfulLocalIds.has(message.localId)) {
                        maxMeaningfulCreatedAt = mergeActivityTimestamp(maxMeaningfulCreatedAt, message.createdAt);
                    }
                }
                if (maxMeaningfulCreatedAt !== undefined) {
                    const currentSession = storage.getState().sessions[sessionId];
                    if (currentSession) {
                        const nextObserved = mergeActivityTimestamp(currentSession.observedMeaningfulMessageAt, maxMeaningfulCreatedAt);
                        if (nextObserved !== undefined && nextObserved !== currentSession.observedMeaningfulMessageAt) {
                            this.applySessions([{ ...currentSession, observedMeaningfulMessageAt: nextObserved }]);
                        }
                        if (testloopDotsKind(currentSession) === 'dot') {
                            void sessionUpdateLastMeaningfulMessageAt(sessionId, maxMeaningfulCreatedAt).catch(error => {
                                log.log(`Failed to persist lastMeaningfulMessageAt for ${sessionId}: ${String(error)}`);
                            });
                        }
                    }
                }
                // Join our local rows even if the socket echo is delayed or lost.
                const userLocalIds = new Set(batch.filter((message) => message.kind === 'user').map((message) => message.localId));
                const serverIdPairs = messages.flatMap((message) =>
                    message.localId && userLocalIds.has(message.localId) ? [{ serverId: message.id, localId: message.localId }] : []);
                if (serverIdPairs.length > 0) {
                    const state = storage.getState();
                    state.applyUserMessageServerIds(sessionId, serverIdPairs);
                    const metadata = state.sessions[sessionId]?.metadata;
                    if (metadata?.machineId && isSleepingSession(metadata)) {
                        // The message is already durable. A disconnected sender or daemon
                        // can lose this hint; the daemon also checks its saved checkpoints.
                        void apiSocket.machineRPC(metadata.machineId, 'wake-sleeping-codex', { sessionId })
                            .catch(error => log.log(`Sleeping session wake hint unavailable: ${error}`));
                    }
                }

                // An acknowledgement proves only that our messages were stored.
                // Receipts or other participants' messages can precede them but
                // remain unread. Only stream consumption may advance the cursor.
                this.getMessagesSync(sessionId).invalidate();
            }
        } catch (error) {
            this.maybeStartBackgroundSendWatchdog();
            throw error;
        } finally {
            if (this.sendAbortControllers.get(sessionId) === controller) this.sendAbortControllers.delete(sessionId);
        }

        if (pending.length === 0 && this.pendingOutbox.get(sessionId) === pending) {
            this.pendingOutbox.delete(sessionId);
        }
        if (!this.hasPendingOutboxMessages()) {
            this.clearBackgroundSendWatchdog();
            await this.cancelBackgroundSendTimeoutNotification();
            this.backgroundSendStartedAt = null;
        } else if (this.appState !== 'active') {
            this.maybeStartBackgroundSendWatchdog();
        }
    }

    private fetchMessages = async (sessionId: string) => {
        // Take ownership before waiting. A touch on a different row must not
        // abort the first page once ordinary sync needs it. No duplicate GET
        // or second decryption when touch-up overlaps the speculative request.
        const preload = this.messagePreloader.take(sessionId);
        if (preload && await preload) {
            void this.prefetchOlderMessagesInBackground(sessionId);
            return;
        }
        // Deletion during a handed-off preload is not a transient fetch error.
        if (!storage.getState().sessions[sessionId]) return;
        log.log(`💬 fetchMessages starting for session ${sessionId} - acquiring lock`);
        const lock = this.getSessionMessageLock(sessionId);
        await lock.inLock(async () => {
            if (!storage.getState().sessions[sessionId]) return;
            const encryption = this.encryption.getSessionEncryption(sessionId);
            if (!encryption) {
                log.log(`💬 fetchMessages: Session encryption not ready for ${sessionId}, will retry`);
                throw new Error(`Session encryption not ready for ${sessionId}`);
            }

            const knownLastSeq = this.sessionLastSeq.get(sessionId);
            const isInitialLoad = knownLastSeq === undefined;
            if (isInitialLoad) {
                // Initial load. Pull only the most recent page so the user can
                // start chatting immediately. Older history streams in lazily
                // through loadOlderMessages() when the user scrolls up — and
                // also through a background prefetch kicked off below, so the
                // history fills in even when the user doesn't scroll.
                //
                // Previously this method walked forward from seq=0 until every
                // page had been fetched and decrypted, which blocked the chat
                // from displaying anything for sessions with thousands of
                // messages. The user's reported pain point was "opening a long
                // session feels frozen" — this is the fix.
                await this.fetchInitialLatestPage(sessionId, encryption);
            } else {
                // Forward incremental sync. Used after reconnect, invalidate,
                // or any subsequent visit. Only pulls messages newer than what
                // we already have, so it's bounded and fast in normal use.
                await this.fetchForwardSince(sessionId, encryption, knownLastSeq);
            }

            storage.getState().applyMessagesLoaded(sessionId);
            log.log(`💬 fetchMessages completed for session ${sessionId}`);

            // A preloaded first page may already be cached. History starts
            // after an actual visit, regardless of who fetched that first page.
            void this.prefetchOlderMessagesInBackground(sessionId);
        });
    }

    private prefetchOlderMessagesInBackground = async (sessionId: string) => {
        if (!this.historyPrefetchSessions.has(sessionId) || this.olderMessagesPrefetching.has(sessionId)) return;
        this.olderMessagesPrefetching.add(sessionId);
        try {
            await this.fetchOlderMessagesInBackground(sessionId);
        } finally {
            this.olderMessagesPrefetching.delete(sessionId);
        }
    }

    private fetchOlderMessagesInBackground = async (sessionId: string) => {
        const SLEEP_BETWEEN_PAGES_MS = 250;
        // Budget background work across visits/reconnects, not just this run.
        // Scroll-back can still load older pages on demand without this cap.
        const MAX_PREFETCH_ATTEMPTS = 5;
        // While loadOlderMessages handles the actual work, this loop is what
        // keeps it going without user input. We keep stepping until either:
        //   - we hit the prefetch attempt budget (see above), or
        //   - the server says there is no more older history, or
        //   - the session's messages are no longer present in the store, or
        //   - we hit seq = 1 (the very first message), or
        //   - the encryption key is gone.
        // The loop yields between pages to keep the UI thread responsive
        // and to spread out server load.
        while ((this.olderMessagesPrefetchAttempts.get(sessionId) ?? 0) < MAX_PREFETCH_ATTEMPTS) {
            const sessionMessages = storage.getState().sessionMessages[sessionId];
            if (!sessionMessages || !sessionMessages.hasMoreOlder) {
                return;
            }
            if (!this.encryption.getSessionEncryption(sessionId)) {
                return;
            }
            const oldestSeq = this.sessionOldestSeq.get(sessionId);
            if (oldestSeq === undefined || oldestSeq <= 1) {
                return;
            }

            try {
                // Reserve attempts even on failure so repeated invalidations
                // cannot restart unlimited speculative work.
                this.olderMessagesPrefetchAttempts.set(sessionId, (this.olderMessagesPrefetchAttempts.get(sessionId) ?? 0) + 1);
                await this.loadOlderMessages(sessionId);
            } catch (error) {
                log.log(`💬 prefetchOlderMessagesInBackground: error for ${sessionId}, stopping: ${String(error)}`);
                return;
            }

            await new Promise((resolve) => setTimeout(resolve, SLEEP_BETWEEN_PAGES_MS));
        }
    }

    // All pages for a session run inside its message lock, including a
    // speculative request after take(). Cancellation therefore frees that lock
    // even if fetch never settles and the speculative owner is already gone.
    private readHistoryPage = async (sessionId: string, cursor: string, parent?: AbortSignal) => {
        const controller = new AbortController();
        this.historyReads.set(sessionId, controller);
        const cancel = () => controller.abort();
        if (parent?.aborted) cancel();
        parent?.addEventListener('abort', cancel);
        try {
            return await readWithDeadline(async signal => {
                const response = await apiSocket.request(`/v3/sessions/${sessionId}/messages?${cursor}&limit=100`, { signal });
                if (!response.ok) throw new Error(`History unavailable: ${response.status}`);
                const page = await response.json() as V3GetSessionMessagesResponse;
                if (!Array.isArray(page.messages)) throw new Error('Invalid history page');
                return page;
            }, controller.signal, parent ? 3500 : 8000);
        } finally {
            parent?.removeEventListener('abort', cancel);
            if (this.historyReads.get(sessionId) === controller) this.historyReads.delete(sessionId);
        }
    }

    private fetchInitialLatestPage = async (
        sessionId: string,
        encryption: ReturnType<Encryption['getSessionEncryption']> & {},
        preloadSignal?: AbortSignal,
    ) => {
        const data = await this.readHistoryPage(sessionId, `before_seq=${SEQ_BACKWARD_INITIAL_SENTINEL}`, preloadSignal);
        const messages = data.messages;

        await this.applyFetchedMessages(sessionId, encryption, messages, preloadSignal);

        // Anchor both ends so future incremental forward sync resumes from
        // maxSeq, and loadOlderMessages can page backward from minSeq.
        let maxSeq = 0;
        let minSeq = Number.POSITIVE_INFINITY;
        for (const message of messages) {
            if (message.seq > maxSeq) maxSeq = message.seq;
            if (message.seq < minSeq) minSeq = message.seq;
        }
        this.sessionLastSeq.set(sessionId, maxSeq);
        if (messages.length > 0) {
            this.sessionOldestSeq.set(sessionId, minSeq);
        }
        // Even a valid page can contain only non-rendering protocol records.
        storage.getState().applyMessagesLoaded(sessionId);
        storage.getState().applyOlderMessagesPagination(sessionId, {
            hasMore: !!data.hasMore && messages.length > 0
        });
    }

    private fetchForwardSince = async (
        sessionId: string,
        encryption: ReturnType<Encryption['getSessionEncryption']> & {},
        fromSeq: number
    ) => {
        let afterSeq = fromSeq;
        while (true) {
            const data = await this.readHistoryPage(sessionId, `after_seq=${afterSeq}`);
            const messages = data.messages;

            await this.applyFetchedMessages(sessionId, encryption, messages);

            let maxSeq = afterSeq;
            for (const message of messages) {
                if (message.seq > maxSeq) maxSeq = message.seq;
            }
            this.sessionLastSeq.set(sessionId, maxSeq);

            if (!data.hasMore) break;
            if (maxSeq === afterSeq) {
                throw new Error('Forward history cursor did not advance');
            }
            afterSeq = maxSeq;
        }
    }

    private applyFetchedMessages = async (
        sessionId: string,
        encryption: ReturnType<Encryption['getSessionEncryption']> & {},
        messages: ApiMessage[],
        preloadSignal?: AbortSignal,
    ) => {
        const assertCurrent = () => {
            if (preloadSignal?.aborted || !storage.getState().sessions[sessionId]
                || this.encryption.getSessionEncryption(sessionId) !== encryption) {
                throw new Error('Session history cancelled');
            }
        };
        assertCurrent();
        if (messages.length === 0) return;
        const orderedMessages = [...messages].sort((a, b) => a.seq - b.seq);
        const normalizedMessages: NormalizedMessage[] = [];
        let latestMeaningfulAt: number | undefined;
        let sliceStarted = Date.now();
        for (let i = 0; i < orderedMessages.length; i += 24) {
            if (i && Date.now() - sliceStarted >= 6) {
                await new Promise(resolve => setTimeout(resolve, 0));
                sliceStarted = Date.now();
            }
            assertCurrent();
            const chunk = orderedMessages.slice(i, i + 24);
            const decrypted = await readWithDeadline(() => encryption.decryptMessages(chunk), preloadSignal, preloadSignal ? 3500 : 8000);
            assertCurrent();
            for (let j = 0; j < chunk.length; j++) {
                const row = decrypted[j];
                // Do not advance either cursor past a failed encrypted row.
                // Successfully decrypted protocol-only records may render nothing.
                if (!row || row.content == null) throw new Error('History decryption failed');
                if (isMeaningfulSessionMessage(row.content)) {
                    const messageCreatedAt = normalizeActivityTimestamp(chunk[j].createdAt)
                        ?? normalizeActivityTimestamp(row.createdAt);
                    latestMeaningfulAt = mergeActivityTimestamp(latestMeaningfulAt, messageCreatedAt);
                }
                const normalized = normalizeRawMessage(row.id, row.localId, row.createdAt, row.content, row.seq ?? undefined);
                if (normalized) normalizedMessages.push(normalized);
            }
        }
        const source = preloadSignal && storage.getState().currentViewingSessionId !== sessionId ? 'preload' : 'sync';
        if (latestMeaningfulAt !== undefined) {
            const currentSession = storage.getState().sessions[sessionId];
            if (currentSession) {
                const nextObserved = mergeActivityTimestamp(currentSession.observedMeaningfulMessageAt, latestMeaningfulAt);
                if (nextObserved !== undefined && nextObserved !== currentSession.observedMeaningfulMessageAt) {
                    this.applySessions([{ ...currentSession, observedMeaningfulMessageAt: nextObserved }]);
                }
                if (testloopDotsKind(currentSession) === 'dot' && source !== 'preload') {
                    void sessionUpdateLastMeaningfulMessageAt(sessionId, latestMeaningfulAt).catch(error => {
                        log.log(`Failed to persist lastMeaningfulMessageAt for ${sessionId}: ${String(error)}`);
                    });
                }
            }
        }
        if (normalizedMessages.length > 0) {
            // Once the destination has focus this is an ordinary first page,
            // including voice updates if the call began before it arrived.
            this.applyMessages(sessionId, normalizedMessages, source);
        }
    }

    /**
     * Fetch one page of older messages for a session and prepend them to the
     * store. Called from the chat UI when the user scrolls past the top of
     * the currently loaded history. No-op when we have already fetched the
     * earliest message, when no initial fetch has happened yet, or when an
     * older-fetch is already in flight for this session.
     * Resolves true only when the cursor moved back: callers that page
     * automatically continue on true and rest on false.
     */
    loadOlderMessages = async (sessionId: string): Promise<boolean> => {
        const oldestSeq = this.sessionOldestSeq.get(sessionId);
        if (oldestSeq === undefined || oldestSeq <= 1) {
            return false;
        }
        const sessionMessages = storage.getState().sessionMessages[sessionId];
        if (!sessionMessages || sessionMessages.isLoadingOlder || !sessionMessages.hasMoreOlder) {
            return false;
        }

        storage.getState().applyOlderMessagesLoading(sessionId, true);
        const lock = this.getSessionMessageLock(sessionId);
        try {
            return await lock.inLock(async () => {
                const encryption = this.encryption.getSessionEncryption(sessionId);
                if (!encryption) {
                    // Thrown, as fetchMessages does: a silent no-op leaves
                    // hasMoreOlder set with nothing changed, and automatic
                    // paging would ask again at once.
                    log.log(`💬 loadOlderMessages: encryption not ready for ${sessionId}`);
                    throw new Error(`Session encryption not ready for ${sessionId}`);
                }
                // Re-read the cursor inside the lock. A concurrent
                // socket-pushed update or reload could have changed it.
                const beforeSeq = this.sessionOldestSeq.get(sessionId);
                if (beforeSeq === undefined || beforeSeq <= 1) {
                    return false;
                }
                const data = await this.readHistoryPage(sessionId, `before_seq=${beforeSeq}`);
                const messages = data.messages;

                await this.applyFetchedMessages(sessionId, encryption, messages);

                let minSeq = beforeSeq;
                for (const message of messages) {
                    if (message.seq < minSeq) minSeq = message.seq;
                }
                // A page that does not move the cursor back would be refetched
                // forever; treat it as the end of history.
                const advanced = minSeq < beforeSeq;
                if (advanced) {
                    this.sessionOldestSeq.set(sessionId, minSeq);
                }
                storage.getState().applyOlderMessagesPagination(sessionId, {
                    hasMore: !!data.hasMore && advanced
                });
                return advanced;
            });
        } finally {
            storage.getState().applyOlderMessagesLoading(sessionId, false);
        }
    }

    // Dispatch positions belong to the Dot, not the execution session. A discontinuous
    // history window must never move the live cursors or replay old events into the store.
    locateDispatchMessage = async (sessionId: string, messageId: string, inputSeq: number, parent: AbortSignal,
        progress: (stage: 'reading' | 'decrypting') => void): Promise<{ history?: DispatchHistory } | null> => {
        const matches = (m: Message) => m.kind === 'user-text' && m.serverId === messageId
            && (m.seq === undefined || m.seq === inputSeq);
        if (storage.getState().sessionMessages[sessionId]?.messages.some(matches)) return {};
        const key = this.encryption.getSessionEncryption(sessionId);
        if (!key) throw new Error('Session encryption unavailable');

        // One reducer per visit, as in the live store. Adjacent pages can update
        // existing rows (deltas, receipts, tool results) without changing row keys.
        const state = createReducer();
        const byId = new Map<string, Message>();
        let first = inputSeq, last = inputSeq;
        const history: DispatchHistory = {
            messages: [], older: false, newer: false,
            load: async (direction, signal) => {
                if (history[direction]) await readWithDeadline(child => read(direction, child), signal);
            },
        };
        const read = async (direction: 'initial' | 'older' | 'newer', signal: AbortSignal) => {
            const check = () => {
                if (signal.aborted || key !== this.encryption.getSessionEncryption(sessionId)
                    || !storage.getState().sessions[sessionId]) throw new Error('Session changed');
            };
            const fetchPage = async (cursor: string) => {
                check();
                const response = await apiSocket.request(`/v3/sessions/${sessionId}/messages?${cursor}&limit=41`, { signal });
                if (!response.ok) throw new Error(`History unavailable: ${response.status}`);
                const page = await response.json() as V3GetSessionMessagesResponse;
                check();
                if (!Array.isArray(page.messages)) throw new Error('Invalid history page');
                return page;
            };
            const initial = direction === 'initial';
            const before = direction === 'older';
            let page = await fetchPage(before ? `before_seq=${first}` : `after_seq=${initial ? Math.max(0, inputSeq - 21) : last}`);
            if (initial) {
                // Ciphertext byte caps can truncate even the first 20 records.
                if (page.hasMore && page.messages[page.messages.length - 1]?.seq < inputSeq) page = await fetchPage(`after_seq=${inputSeq - 1}`);
                if (!page.messages.some(m => m.seq === inputSeq && m.id === messageId)) return;
                progress('decrypting');
            }
            // Raw sequence bounds include protocol-only records that never render.
            const records = page.messages.filter(m => initial || (before ? m.seq < first : m.seq > last))
                .sort((a, b) => a.seq - b.seq);
            if (!records.length) {
                if (!initial) history[direction] = false;
                return;
            }
            const rows = await key.decryptMessages(records);
            check();
            const normalized: NormalizedMessage[] = [];
            for (let i = 0; i < records.length; i++) {
                const row = rows[i];
                if (!row?.content) throw new Error('Message decryption failed');
                const message = normalizeRawMessage(row.id, row.localId, row.createdAt, row.content, row.seq ?? undefined);
                if (message) normalized.push(message);
            }
            const { messages } = reducer(state, normalized, null, { trackHostedInputStatus: true });
            for (const message of messages) byId.set(message.id, message);
            if (messages.length) history.messages = Array.from(byId.values()).sort(compareMessagesDesc);
            if (initial || before) {
                first = records[0].seq;
                history.older = first > 1 && (initial || page.hasMore);
            }
            if (!before) {
                last = records[records.length - 1].seq;
                history.newer = page.hasMore;
            }
        };
        progress('reading');
        await readWithDeadline(signal => read('initial', signal), parent);
        return history.messages.some(matches) ? { history } : null;
    };

    /** Resolve a deep-linked message without forcing full history on ordinary chat visits. */
    ensureSessionMessage = async (sessionId: string, messageId: string): Promise<boolean> => {
        for (let page = 0; page < 10000; page++) {
            const session = storage.getState().sessionMessages[sessionId];
            if (session?.messagesMap[messageId]
                || session?.messages.some(message => message.kind === 'tool-call' ? message.realID === messageId
                : (message.kind === 'agent-text' || message.kind === 'user-text') && message.serverId === messageId)) return true;
            if (!session?.isLoaded || !session.hasMoreOlder) return false;
            if (session.isLoadingOlder) {
                await this.getSessionMessageLock(sessionId).inLock(async () => {});
                continue;
            }
            if (!await this.loadOlderMessages(sessionId)) return false;
        }
        return false;
    }

    private registerPushToken = async () => {
        log.log('registerPushToken');
        try {
            const result = await syncCurrentPushToken(this.credentials);
            log.log('Push token sync result: ' + JSON.stringify({
                registered: result.registered,
                hasToken: !!result.token,
                permission: result.permission.status,
            }));
            if (!result.permission.granted) {
                console.log('Failed to get push token for push notification!');
            }
        } catch (error) {
            log.log('Failed to register push token: ' + JSON.stringify(error));
        }
    }

    private subscribeToUpdates = () => {
        if (this.updatesSubscribed) return;
        this.updatesSubscribed = true;
        // Subscribe to message updates
        apiSocket.onMessage('update', this.handleUpdate.bind(this));
        apiSocket.onMessage('ephemeral', this.handleEphemeralUpdate.bind(this));

        // The first socket handshake also emits onReconnected. Do not abort a
        // healthy cold-start GET, or a fresh GET started after a network switch.
        let interrupted: AbortController | undefined;
        apiSocket.onStatusChange(status => {
            if (status === 'connected' && apiSocket.recovered) {
                dotDrafts.refresh();
                this.machinesSync.invalidate();
                const state = storage.getState();
                if (!state.isDataReady || state.sessionsReadError) this.sessionsSync.invalidate();
            }
            if (status !== 'disconnected') return;
            this.machineRead++;
            if (storage.getState().machineDirectory !== 'unauthorized') storage.setState({ machineDirectory: 'error' });
            this.presence.reset();
            const id = storage.getState().currentViewingSessionId;
            interrupted = id ? this.historyReads.get(id) : undefined;
        });
        apiSocket.onReconnected(() => {
            dotDrafts.refresh();
            this.attentionHydratedIds.clear();
            this.attentionSync.invalidate();
            this.scheduleAttentionFlush();
            this.refreshMobileSessionAttention();
            log.log('🔌 Socket reconnected');
            if (this.credentials && this.serverID) {
                const endpoint = getServerUrl();
                if (!getVerifiedRelayIdentity(endpoint, this.serverID)) {
                    const token = this.credentials.token;
                    void import('./relayIdentity')
                        .then(({ captureCurrentRelayIdentity }) => captureCurrentRelayIdentity(endpoint, token))
                        .catch(() => {});
                }
            }

            // Send current focus state on reconnect so the server's
            // suppression rules pick up where we left off (handshake.auth.appState
            // covers the very first connect; this covers reconnects).
            apiSocket.sendAppState(getCurrentAppState());

            this.sessionsSync.invalidate();
            this.machineRead++;
            this.presence.reset();
            this.machinesSync.invalidate();
            log.log('🔌 Socket reconnected: Invalidating artifacts sync');
            this.artifactsSync.invalidate();
            this.friendsSync.invalidate();
            this.friendRequestsSync.invalidate();
            this.feedSync.invalidate();
            // Refresh the open chat's message log. The socket dropped (foreground
            // network blip, server restart, or returning from background), so any
            // messages produced during the gap were missed — there was no live
            // `update` to apply them, and `connect` fired with recovered=false so
            // socket.io did not replay them. sessionsSync above only refreshes the
            // session list/metadata, not the viewing session's messages. (This used
            // to rely on SessionView calling onSessionVisible "when realtimeStatus
            // changes", but realtimeStatus tracks the voice session, not this data
            // socket — see useSocketStatus vs useRealtimeStatus — so that trigger
            // never fired on reconnect.)
            const reconnectViewingSessionId = storage.getState().currentViewingSessionId;
            if (reconnectViewingSessionId) {
                if (interrupted && this.historyReads.get(reconnectViewingSessionId) === interrupted) interrupted.abort();
                this.onSessionVisible(reconnectViewingSessionId, true);
            }
            interrupted = undefined;
            for (const sync of this.sendSync.values()) {
                sync.invalidate();
            }
        });
    }

    private handleUpdate = async (update: unknown) => {
        const validatedUpdate = ApiUpdateContainerSchema.safeParse(update);
        if (!validatedUpdate.success) {
            console.log('❌ Sync: Invalid update received:', validatedUpdate.error);
            console.error('❌ Sync: Invalid update data:', update);
            return;
        }
        const updateData = validatedUpdate.data;
        console.log(`🔄 Sync: Validated update type: ${updateData.body.t}`);

        if (updateData.body.t === 'kv-batch-update') {
            for (const change of updateData.body.changes) dotDrafts.changed(change.key);
            const records = Object.fromEntries(updateData.body.changes.filter(item => item.value !== null)
                .map(item => decodeAttentionItem({ ...item, value: item.value! })).filter(item => item !== null));
            for (const id of Object.keys(records)) this.attentionHydratedIds?.add(id);
            if (Object.keys(records).length) storage.getState().applySessionAttention(records);
            if (updateData.body.changes.some(item => item.key.startsWith(SESSION_ATTENTION_PREFIX))) this.refreshMobileSessionAttention();
        } else if (updateData.body.t === 'new-message') {

            // Get encryption — may not be ready if sessions are still syncing
            let encryption = this.encryption.getSessionEncryption(updateData.body.sid);
            if (!encryption) {
                await this.sessionsSync.awaitQueue();
                encryption = this.encryption.getSessionEncryption(updateData.body.sid);
                if (!encryption) {
                    console.error(`Session ${updateData.body.sid} not found after sync`);
                    this.sessionsSync.invalidate();
                    return;
                }
            }

            // Decrypt message
            let lastMessage: NormalizedMessage | null = null;
            if (updateData.body.message) {
                const decrypted = await encryption.decryptMessage(updateData.body.message).catch(() => null);
                if (this.encryption.getSessionEncryption(updateData.body.sid) !== encryption) return;
                if (decrypted?.content != null) {
                    lastMessage = normalizeRawMessage(decrypted.id, decrypted.localId, decrypted.createdAt, decrypted.content, updateData.body.message.seq);

                    // Check for task lifecycle events to update thinking state
                    // This ensures UI updates even if volatile activity updates are lost
                    const rawContent = decrypted.content as {
                        role?: string;
                        content?: {
                            type?: string;
                            data?: {
                                type?: string;
                                status?: string;
                                error?: unknown;
                                ev?: { t?: string; status?: string; errorCode?: string };
                            }
                        }
                    } | null;
                    const contentType = rawContent?.content?.type;
                    const dataType = rawContent?.content?.data?.type;
                    const sessionEventType = rawContent?.content?.data?.ev?.t;
                    
                    // Debug logging to trace lifecycle events
                    if (dataType === 'task_complete' || dataType === 'turn_aborted' || dataType === 'task_started' || sessionEventType === 'turn-start' || sessionEventType === 'turn-end') {
                        console.log(`🔄 [Sync] Lifecycle event detected: contentType=${contentType}, dataType=${dataType}, sessionEventType=${sessionEventType}`);
                    }
                    
                    const isTaskComplete = 
                        ((contentType === 'acp' || contentType === 'codex') && 
                            (dataType === 'task_complete' || dataType === 'turn_aborted')) ||
                        (contentType === 'session' && sessionEventType === 'turn-end');
                    
                    const isTaskStarted = 
                        ((contentType === 'acp' || contentType === 'codex') && dataType === 'task_started') ||
                        (contentType === 'session' && sessionEventType === 'turn-start');
                    
                    if (isTaskComplete || isTaskStarted) {
                        console.log(`🔄 [Sync] Updating thinking state: isTaskComplete=${isTaskComplete}, isTaskStarted=${isTaskStarted}`);
                    }

                    // Update session
                    const session = storage.getState().sessions[updateData.body.sid];
                    const meaningfulMessageAt = isMeaningfulSessionMessage(decrypted.content)
                        ? (normalizeActivityTimestamp(updateData.body.message.createdAt)
                            ?? normalizeActivityTimestamp(decrypted.createdAt))
                        : undefined;
                    if (session && !isTaskComplete && !isTaskStarted) {
                        const prior = this.streamActivity.get(session.id);
                        this.streamActivity.set(session.id, {
                            updatedAt: Math.max(prior?.updatedAt ?? 0, updateData.createdAt),
                            seq: Math.max(prior?.seq ?? 0, updateData.seq),
                            meaningfulMessageAt: mergeActivityTimestamp(prior?.meaningfulMessageAt, meaningfulMessageAt),
                        });
                        this.activityTimer ??= setTimeout(this.flushStreamActivity, 180);
                    } else if (session && updateData.body.message.seq > (session.lastTurnSeq ?? -1)) {
                        const turnStatus = rawContent?.content?.data?.ev?.status ?? rawContent?.content?.data?.status;
                        const failed = turnStatus === 'failed' || (rawContent?.content?.data?.error != null);
                        const partial = turnStatus === 'partial';
                        const errorCode = rawContent?.content?.data?.ev?.errorCode;
                        this.applySessions([{
                            ...session,
                            updatedAt: Math.max(session.updatedAt, updateData.createdAt),
                            seq: Math.max(session.seq, updateData.seq),
                            // Update thinking state based on task lifecycle events
                            ...(isTaskComplete ? { thinking: false, lastTurnSeq: updateData.body.message.seq,
                                lastTurnStatus: failed ? 'failed' as const : partial ? 'partial' as const : dataType === 'turn_aborted' || ['cancelled', 'canceled', 'interrupted', 'aborted'].includes(turnStatus ?? '')
                                    ? 'cancelled' as const : 'completed' as const,
                                lastTurnErrorCode: failed || partial ? errorCode : undefined } : {}),
                            ...(isTaskStarted ? { thinking: true, lastTurnSeq: updateData.body.message.seq, lastTurnStatus: undefined, lastTurnErrorCode: undefined } : {})
                        }])
                        if (isTaskComplete && (failed || partial || turnStatus === 'completed')) {
                            void this.publishSessionResult(session.id, failed || partial ? 'failed' : 'done', updateData.body.message.seq, decrypted.createdAt, errorCode)
                                .catch(error => console.error('Failed to sync session result', error));
                        }
                    } else if (!session) {
                        // Fetch sessions again if we don't have this session
                        this.sessionsSync.invalidate();
                    }

                    if (session && lastMessage) {
                        this.queueStreamMessage(session.id, updateData.body.message.seq, lastMessage);
                        if (lastMessage.role === 'agent' && lastMessage.content[0]?.type === 'tool-result'
                            && storage.getState().isMutableToolCall(session.id, lastMessage.content[0].tool_use_id)) {
                            gitStatusSync.invalidate(session.id);
                        }
                        return;
                    }
                }
            }

            // A socket update refreshes data; it is not a user opening a chat.
            this.onSessionDataUpdated(updateData.body.sid);

        } else if (updateData.body.t === 'new-session') {
            log.log('🆕 New session update received');
            this.sessionsSync.invalidate();
        } else if (updateData.body.t === 'delete-session') {
            log.log('🗑️ Delete session update received');
            const sessionId = updateData.body.sid;
            this.forgetDeletedDotSession(sessionId);
            this.refreshMobileSessionAttention();

            log.log(`🗑️ Session ${sessionId} deleted from local storage`);
        } else if (updateData.body.t === 'update-session') {
            // Session + encryption may not be initialized yet if sessions are
            // still syncing on startup. Mirror the new-message path: await the
            // sessions sync queue and re-check before giving up — dropping here
            // silently loses the metadata update that carries the chat title
            // (#1251: every chat stuck on "New chat" after the lazy-load change).
            let session = storage.getState().sessions[updateData.body.id];
            let sessionEncryption = this.encryption.getSessionEncryption(updateData.body.id);
            if (!session || !sessionEncryption) {
                await this.sessionsSync.awaitQueue();
                session = storage.getState().sessions[updateData.body.id];
                sessionEncryption = this.encryption.getSessionEncryption(updateData.body.id);
            }
            if (session) {
                if (!sessionEncryption) {
                    console.error(`Session encryption not found for ${updateData.body.id} after sync`);
                    this.sessionsSync.invalidate();
                    return;
                }

                const agentState = updateData.body.agentState && sessionEncryption
                    ? await sessionEncryption.decryptAgentState(updateData.body.agentState.version, updateData.body.agentState.value)
                    : session.agentState;
                const metadata = updateData.body.metadata && sessionEncryption
                    ? await sessionEncryption.decryptMetadata(updateData.body.metadata.version, updateData.body.metadata.value)
                    : session.metadata;

                const nextProjectId = updateData.body.projectId !== undefined
                    ? updateData.body.projectId
                    : session.projectId;
                const latestAvatar = storage.getState().sessions[session.id] ?? session;
                const incomingAvatarRevision = updateData.body.avatarVersion ?? updateData.body.avatar?.version;
                const avatarChanged = updateData.body.avatar !== undefined && (incomingAvatarRevision !== undefined && latestAvatar.avatarRevision !== undefined
                    ? incomingAvatarRevision > latestAvatar.avatarRevision
                    : updateData.seq > (latestAvatar.avatarUpdateSeq ?? -1));
                if (updateData.body.avatar !== undefined && !avatarChanged && !updateData.body.metadata && !updateData.body.agentState && updateData.body.projectId === undefined) return;
                const nextAvatarDescriptor = avatarChanged ? updateData.body.avatar : latestAvatar.avatarDescriptor;
                this.applySessions([{
                    ...session,
                    avatarDescriptor: nextAvatarDescriptor,
                    avatar: sameSessionAvatar(nextAvatarDescriptor, latestAvatar.avatarDescriptor) ? latestAvatar.avatar : null,
                    avatarUpdateSeq: avatarChanged ? updateData.seq : latestAvatar.avatarUpdateSeq,
                    avatarRevision: avatarChanged ? incomingAvatarRevision : latestAvatar.avatarRevision,
                    agentState,
                    agentStateVersion: updateData.body.agentState
                        ? updateData.body.agentState.version
                        : session.agentStateVersion,
                    metadata,
                    metadataVersion: updateData.body.metadata
                        ? updateData.body.metadata.version
                        : session.metadataVersion,
                    projectId: nextProjectId,
                    updatedAt: updateData.createdAt,
                    seq: updateData.seq
                }]);
                if (nextProjectId !== session.projectId) this.projectsSync.invalidate();

                // Invalidate git status when agent state changes (files may have been modified)
                if (updateData.body.agentState) {
                    gitStatusSync.invalidate(updateData.body.id);

                    // Check for new permission requests and notify voice assistant
                    if (agentState?.requests && Object.keys(agentState.requests).length > 0) {
                        const requestIds = Object.keys(agentState.requests);
                        const firstRequest = agentState.requests[requestIds[0]];
                        const toolName = firstRequest?.tool;
                        voiceHooks.onPermissionRequested(updateData.body.id, requestIds[0], toolName, firstRequest?.arguments);
                    }

                    // Re-fetch messages on control handoff so the newly active
                    // side catches up on messages exchanged while it was passive.
                    const wasControlledByUser = session.agentState?.controlledByUser;
                    const isNowControlledByUser = agentState?.controlledByUser;
                    const handoffDirection = usesControlledSessionUi(metadata)
                        ? resolveControlHandoffDirection(wasControlledByUser, isNowControlledByUser)
                        : null;
                    if (handoffDirection) {
                        const target = handoffDirection === 'desktop-to-mobile' ? 'mobile' : 'desktop';
                        log.log(`🔄 Control returned to ${target} for session ${updateData.body.id}, re-fetching messages`);
                        this.onSessionDataUpdated(updateData.body.id);
                    }
                }
            }
        } else if (
            updateData.body.t === 'new-project'
            || updateData.body.t === 'update-project'
            || updateData.body.t === 'delete-project'
        ) {
            log.log(`📁 ${updateData.body.t} update received`);
            // Project events only invalidate; the catalog endpoint is canonical.
            this.projectsSync.invalidate();
            if (updateData.body.t === 'delete-project') {
                // Deletion also nulls the server-side session link.
                this.sessionsSync.invalidate();
            }
        } else if (updateData.body.t === 'update-account') {
            const accountUpdate = updateData.body;
            const currentProfile = storage.getState().profile;
            const hadGitHub = !!currentProfile.github?.login;

            // Build updated profile with new data
            const updatedProfile: Profile = {
                ...currentProfile,
                firstName: accountUpdate.firstName !== undefined ? accountUpdate.firstName : currentProfile.firstName,
                lastName: accountUpdate.lastName !== undefined ? accountUpdate.lastName : currentProfile.lastName,
                avatar: accountUpdate.avatar !== undefined ? accountUpdate.avatar : currentProfile.avatar,
                github: accountUpdate.github !== undefined ? accountUpdate.github : currentProfile.github,
                timestamp: updateData.createdAt // Update timestamp to latest
            };

            // Apply the updated profile to storage
            storage.getState().applyProfile(updatedProfile);

            if (!hadGitHub && updatedProfile.github?.login) {
                trackGitHubConnected();
            }

            // Handle settings updates (new for profile sync)
            if (accountUpdate.settings?.value) {
                try {
                    const decryptedSettings = await this.encryption.decryptRaw(accountUpdate.settings.value);
                    const parsedSettings = settingsParse(decryptedSettings);

                    // Version compatibility check
                    const settingsSchemaVersion = parsedSettings.schemaVersion ?? 1;
                    if (settingsSchemaVersion > SUPPORTED_SCHEMA_VERSION) {
                        console.warn(
                            `⚠️ Received settings schema v${settingsSchemaVersion}, ` +
                            `we support v${SUPPORTED_SCHEMA_VERSION}. Update app for full functionality.`
                        );
                    }

                    this.applyServerSettings(parsedSettings, accountUpdate.settings.version);
                    log.log(`📋 Settings synced from server (schema v${settingsSchemaVersion}, version ${accountUpdate.settings.version})`);
                } catch (error) {
                    console.error('❌ Failed to process settings update:', error);
                    // Don't crash on settings sync errors, just log
                }
            }
        } else if (updateData.body.t === 'new-machine') {
            const machineUpdate = updateData.body;
            const machineId = machineUpdate.machineId;

            // Brand-new machines (cold onboarding) are delivered via 'new-machine'
            // before any fetchMachines has seen them, so their per-machine
            // encryption isn't initialized yet. The update carries the data
            // encryption key — register it here (mirroring fetchMachines) or every
            // later decrypt for this machine fails and it never lands in storage,
            // leaving the new-session screen unable to start a session until an app
            // restart / socket reconnect triggers a full machine refetch.
            const machineKeysMap = new Map<string, Uint8Array | null>();
            if (machineUpdate.dataEncryptionKey) {
                const decryptedKey = await this.encryption.decryptEncryptionKey(machineUpdate.dataEncryptionKey);
                if (decryptedKey) {
                    machineKeysMap.set(machineId, decryptedKey);
                    this.machineDataKeys.set(machineId, decryptedKey);
                } else {
                    console.error(`Failed to decrypt data encryption key for new machine ${machineId}`);
                    machineKeysMap.set(machineId, null);
                }
            } else {
                machineKeysMap.set(machineId, null);
            }
            await this.encryption.initializeMachines(machineKeysMap);

            const machineEncryption = this.encryption.getMachineEncryption(machineId);
            if (!machineEncryption) {
                console.error(`Machine encryption not found for ${machineId} after init - cannot apply new-machine`);
                return;
            }

            // Preserve an existing createdAt if we somehow already know this machine.
            const existing = storage.getState().machines[machineId];
            const newMachine: Machine = {
                id: machineId,
                seq: machineUpdate.seq,
                createdAt: existing?.createdAt ?? machineUpdate.createdAt,
                updatedAt: machineUpdate.updatedAt,
                active: machineUpdate.active,
                activeAt: machineUpdate.activeAt,
                metadata: null,
                metadataVersion: machineUpdate.metadataVersion,
                daemonState: null,
                daemonStateVersion: machineUpdate.daemonStateVersion
            };

            // Decrypt best-effort; still apply the machine on failure so it stays
            // visible/usable (matches fetchMachines' fallback behavior).
            try {
                newMachine.metadata = machineUpdate.metadata
                    ? await machineEncryption.decryptMetadata(machineUpdate.metadataVersion, machineUpdate.metadata)
                    : null;
                newMachine.daemonState = machineUpdate.daemonState
                    ? await machineEncryption.decryptDaemonState(machineUpdate.daemonStateVersion, machineUpdate.daemonState)
                    : null;
            } catch (error) {
                console.error(`Failed to decrypt new machine ${machineId}:`, error);
            }

            storage.getState().applyMachines([mergeMachineSnapshot(newMachine, storage.getState().machines[machineId])]);
        } else if (updateData.body.t === 'update-machine') {
            const machineUpdate = updateData.body;
            const machineId = machineUpdate.machineId;  // Changed from .id to .machineId
            const machine = storage.getState().machines[machineId];

            const incomingActiveAt = machineUpdate.activeAt ?? machine?.activeAt ?? updateData.createdAt;
            const keepCurrentActivity = Boolean(machine && incomingActiveAt < machine.activeAt);
            // Create or update machine with all required fields
            const updatedMachine: Machine = {
                id: machineId,
                seq: updateData.seq,
                createdAt: machine?.createdAt ?? updateData.createdAt,
                updatedAt: updateData.createdAt,
                active: keepCurrentActivity ? machine!.active : (machineUpdate.active ?? machine?.active ?? true),
                activeAt: keepCurrentActivity ? machine!.activeAt : incomingActiveAt,
                metadata: machine?.metadata ?? null,
                metadataVersion: machine?.metadataVersion ?? 0,
                daemonState: machine?.daemonState ?? null,
                daemonStateVersion: machine?.daemonStateVersion ?? 0
            };

            // Get machine-specific encryption (might not exist if machine wasn't initialized)
            const machineEncryption = this.encryption.getMachineEncryption(machineId);
            if (!machineEncryption) {
                console.error(`Machine encryption not found for ${machineId} - cannot decrypt updates`);
                return;
            }

            // If metadata is provided, decrypt and update it
            const metadataUpdate = machineUpdate.metadata;
            if (metadataUpdate) {
                try {
                    const metadata = await machineEncryption.decryptMetadata(metadataUpdate.version, metadataUpdate.value);
                    updatedMachine.metadata = metadata;
                    updatedMachine.metadataVersion = metadataUpdate.version;
                } catch (error) {
                    console.error(`Failed to decrypt machine metadata for ${machineId}:`, error);
                }
            }

            // If daemonState is provided, decrypt and update it
            const daemonStateUpdate = machineUpdate.daemonState;
            if (daemonStateUpdate) {
                try {
                    const daemonState = await machineEncryption.decryptDaemonState(daemonStateUpdate.version, daemonStateUpdate.value);
                    updatedMachine.daemonState = daemonState;
                    updatedMachine.daemonStateVersion = daemonStateUpdate.version;
                } catch (error) {
                    console.error(`Failed to decrypt machine daemonState for ${machineId}:`, error);
                }
            }

            // Update storage using applyMachines which rebuilds sessionListViewData
            storage.getState().applyMachines([mergeMachineSnapshot(updatedMachine, storage.getState().machines[machineId])]);
        } else if (updateData.body.t === 'delete-machine') {
            const machineId = updateData.body.machineId;
            this.presence.cancel(machineId);
            log.log(`🗑️ Delete machine update received for ${machineId}`);
            if (!storage.getState().machines[machineId]) {
                log.log(`Machine ${machineId} not in storage, skipping delete`);
            } else {
                storage.getState().deleteMachine(machineId);
                this.encryption.removeMachineEncryption(machineId);
                this.machineDataKeys.delete(machineId);
            }
        } else if (updateData.body.t === 'relationship-updated') {
            log.log('👥 Received relationship-updated update');
            const relationshipUpdate = updateData.body;
            
            // Apply the relationship update to storage
            storage.getState().applyRelationshipUpdate({
                fromUserId: relationshipUpdate.fromUserId,
                toUserId: relationshipUpdate.toUserId,
                status: relationshipUpdate.status,
                action: relationshipUpdate.action,
                fromUser: relationshipUpdate.fromUser,
                toUser: relationshipUpdate.toUser,
                timestamp: relationshipUpdate.timestamp
            });
            
            // Invalidate friends data to refresh with latest changes
            this.friendsSync.invalidate();
            this.friendRequestsSync.invalidate();
            this.feedSync.invalidate();
        } else if (updateData.body.t === 'new-artifact') {
            log.log('📦 Received new-artifact update');
            const artifactUpdate = updateData.body;
            const artifactId = artifactUpdate.artifactId;
            
            try {
                // Decrypt the data encryption key
                const decryptedKey = await this.encryption.decryptEncryptionKey(artifactUpdate.dataEncryptionKey);
                if (!decryptedKey) {
                    console.error(`Failed to decrypt key for new artifact ${artifactId}`);
                    return;
                }
                
                // Store the decrypted key in memory
                this.artifactDataKeys.set(artifactId, decryptedKey);
                
                // Create artifact encryption instance
                const artifactEncryption = new ArtifactEncryption(decryptedKey);
                
                // Decrypt header
                const header = await artifactEncryption.decryptHeader(artifactUpdate.header);
                
                // Decrypt body if provided
                let decryptedBody: string | null | undefined = undefined;
                if (artifactUpdate.body && artifactUpdate.bodyVersion !== undefined) {
                    const body = await artifactEncryption.decryptBody(artifactUpdate.body);
                    decryptedBody = body?.body || null;
                }
                
                // Add to storage
                const decryptedArtifact: DecryptedArtifact = {
                    id: artifactId,
                    title: header?.title || null,
                    body: decryptedBody,
                    headerVersion: artifactUpdate.headerVersion,
                    bodyVersion: artifactUpdate.bodyVersion,
                    seq: artifactUpdate.seq,
                    createdAt: artifactUpdate.createdAt,
                    updatedAt: artifactUpdate.updatedAt,
                    isDecrypted: !!header,
                };
                
                storage.getState().addArtifact(decryptedArtifact);
                log.log(`📦 Added new artifact ${artifactId} to storage`);
            } catch (error) {
                console.error(`Failed to process new artifact ${artifactId}:`, error);
            }
        } else if (updateData.body.t === 'update-artifact') {
            log.log('📦 Received update-artifact update');
            const artifactUpdate = updateData.body;
            const artifactId = artifactUpdate.artifactId;
            
            // Get existing artifact
            const existingArtifact = storage.getState().artifacts[artifactId];
            if (!existingArtifact) {
                console.error(`Artifact ${artifactId} not found in storage`);
                // Fetch all artifacts to sync
                this.artifactsSync.invalidate();
                return;
            }
            
            try {
                // Get the data encryption key from memory
                let dataEncryptionKey = this.artifactDataKeys.get(artifactId);
                if (!dataEncryptionKey) {
                    console.error(`Encryption key not found for artifact ${artifactId}, fetching artifacts`);
                    this.artifactsSync.invalidate();
                    return;
                }
                
                // Create artifact encryption instance
                const artifactEncryption = new ArtifactEncryption(dataEncryptionKey);
                
                // Update artifact with new data  
                const updatedArtifact: DecryptedArtifact = {
                    ...existingArtifact,
                    seq: updateData.seq,
                    updatedAt: updateData.createdAt,
                };
                
                // Decrypt and update header if provided
                if (artifactUpdate.header) {
                    const header = await artifactEncryption.decryptHeader(artifactUpdate.header.value);
                    updatedArtifact.title = header?.title || null;
                    updatedArtifact.sessions = header?.sessions;
                    updatedArtifact.draft = header?.draft;
                    updatedArtifact.headerVersion = artifactUpdate.header.version;
                }
                
                // Decrypt and update body if provided
                if (artifactUpdate.body) {
                    const body = await artifactEncryption.decryptBody(artifactUpdate.body.value);
                    updatedArtifact.body = body?.body || null;
                    updatedArtifact.bodyVersion = artifactUpdate.body.version;
                }
                
                storage.getState().updateArtifact(updatedArtifact);
                log.log(`📦 Updated artifact ${artifactId} in storage`);
            } catch (error) {
                console.error(`Failed to process artifact update ${artifactId}:`, error);
            }
        } else if (updateData.body.t === 'delete-artifact') {
            log.log('📦 Received delete-artifact update');
            const artifactUpdate = updateData.body;
            const artifactId = artifactUpdate.artifactId;
            
            // Remove from storage
            storage.getState().deleteArtifact(artifactId);
            
            // Remove encryption key from memory
            this.artifactDataKeys.delete(artifactId);
        } else if (updateData.body.t === 'new-feed-post') {
            log.log('📰 Received new-feed-post update');
            const feedUpdate = updateData.body;
            
            // Convert to FeedItem with counter from cursor
            const feedItem: FeedItem = {
                id: feedUpdate.id,
                body: feedUpdate.body,
                cursor: feedUpdate.cursor,
                createdAt: feedUpdate.createdAt,
                repeatKey: feedUpdate.repeatKey,
                counter: parseInt(feedUpdate.cursor.substring(2), 10)
            };
            
            // Check if we need to fetch user for friend-related items
            if (feedItem.body && (feedItem.body.kind === 'friend_request' || feedItem.body.kind === 'friend_accepted')) {
                await this.assumeUsers([feedItem.body.uid]);
                
                // Check if user fetch failed (404) - don't store item if user not found
                const users = storage.getState().users;
                const userProfile = users[feedItem.body.uid];
                if (userProfile === null || userProfile === undefined) {
                    // User was not found or 404, don't store this item
                    log.log(`📰 Skipping feed item ${feedItem.id} - user ${feedItem.body.uid} not found`);
                    return;
                }
            }
            
            // Apply to storage (will handle repeatKey replacement)
            storage.getState().applyFeedItems([feedItem]);
        }
    }

    private flushActivityUpdates = (updates: Map<string, ApiEphemeralActivityUpdate>) => {
        // log.log(`🔄 Flushing activity updates for ${updates.size} sessions - acquiring lock`);


        const sessions: Session[] = [];
        let activeChanged = false;

        for (const [sessionId, update] of updates) {
            const session = storage.getState().sessions[sessionId];
            if (session) {
                activeChanged ||= session.active !== update.active;
                sessions.push({
                    ...session,
                    active: update.active,
                    activeAt: update.activeAt,
                    thinking: update.thinking ?? false,
                    thinkingAt: update.activeAt // Always use activeAt for consistency
                });
            }
        }

        if (sessions.length > 0) {
            // console.log('flushing activity updates ' + sessions.length);
            this.applySessions(sessions);
            if (activeChanged) this.refreshMobileSessionAttention();
            // log.log(`🔄 Activity updates flushed - updated ${sessions.length} sessions`);
        }
    }

    private handleEphemeralUpdate = (update: unknown) => {
        const validatedUpdate = ApiEphemeralUpdateSchema.safeParse(update);
        if (!validatedUpdate.success) {
            console.log('Invalid ephemeral update received:', validatedUpdate.error);
            console.error('Invalid ephemeral update received:', update);
            return;
        } else {
            // console.log('Ephemeral update received:', update);
        }
        const updateData = validatedUpdate.data;

        // Process activity updates through smart debounce accumulator
        if (updateData.type === 'activity') {
            // console.log('adding activity update ' + updateData.id);
            this.activityAccumulator.addUpdate(updateData);
        }

        // Handle machine activity updates
        if (updateData.type === 'machine-activity') {
            if (Platform.OS === 'web') {
                this.presence.activity(updateData.id, updateData.active, updateData.activeAt);
                return;
            }
            // Update machine's active status and lastActiveAt; ignore stale out-of-order events.
            // Equal timestamps are accepted so timeout.ts (active=false at lastActiveAt) still applies.
            const machine = storage.getState().machines[updateData.id];
            if (machine && updateData.activeAt >= machine.activeAt) {
                const updatedMachine: Machine = {
                    ...machine,
                    active: updateData.active,
                    activeAt: updateData.activeAt
                };
                storage.getState().applyMachines([updatedMachine]);
            }
        }

        // Session-level lifecycle event (Claude finished, needs permission, asks question).
        // This is the same signal that triggers the mobile push — bump browser-tab
        // unread counter on these only, ignore the noisy per-message stream.
        if (updateData.type === 'session-event') {
            notifyUnreadMessage();
        }

        // daemon-status ephemeral updates are deprecated, machine status is handled via machine-activity
    }

    //
    // Apply store
    //

    private applyMessages = (sessionId: string, messages: NormalizedMessage[], source: 'sync' | 'preload' = 'sync') => {
        const planMode = messagePlanMode(messages);
        if (planMode !== null) this.preloadedPlanModes.delete(sessionId);
        const applyStarted = Date.now();
        const result = storage.getState().applyMessages(sessionId, messages, source);
        const applyElapsed = Date.now() - applyStarted;
        if (applyElapsed > 8) {
            const total = storage.getState().sessionMessages[sessionId]?.messages.length ?? 0;
            console.log(`[perf] applyMessages ${sessionId} ${applyElapsed}ms batch=${messages.length} total=${total}`);
        }
        // History preparation is cache hydration, not a new agent event. It
        // must not send voice prompts or change the agent's operating mode.
        if (source === 'preload') {
            if (result.enteredPlanMode) {
                this.preloadedPlanModes.set(sessionId, storage.getState().sessions[sessionId]?.permissionMode);
            }
            return;
        }
        // Settle-only changes re-render an existing row; announcing one to
        // voice would repeat "User sent message" when its receipt arrives.
        const settledOnly = new Set(result.settledMessageIds);
        let m: Message[] = [];
        for (let messageId of result.changed) {
            if (settledOnly.has(messageId)) {
                continue;
            }
            const message = storage.getState().sessionMessages[sessionId].messagesMap[messageId];
            if (message) {
                m.push(message);
            }
        }
        if (m.length > 0) {
            voiceHooks.onMessages(sessionId, m);
        }
        if (result.hasReadyEvent) {
            voiceHooks.onReady(sessionId);
        }
        if (result.enteredPlanMode) {
            // The EnterPlanMode auto-switch only wrote the local mirror; push
            // it into synced metadata so other devices see plan mode and the
            // next inbound metadata update doesn't revert it (#1492)
            sessionSetAgentModes(sessionId, { permissionMode: 'plan' });
        }
    }

    private applySessions = (sessions: (Omit<Session, "presence"> & {
        presence?: "online" | number;
    })[]) => {
        const active = storage.getState().getActiveSessions();
        storage.getState().applySessions(sessions);
        for (const session of sessions) this.sessionAvatars.refresh(session.id);
        const newActive = storage.getState().getActiveSessions();
        this.applySessionDiff(active, newActive);
    }

    private applySessionDiff = (active: Session[], newActive: Session[]) => {
        let wasActive = new Set(active.map(s => s.id));
        let isActive = new Set(newActive.map(s => s.id));
        for (let s of active) {
            if (!isActive.has(s.id)) {
                voiceHooks.onSessionOffline(s.id, s.metadata ?? undefined);
            }
        }
        for (let s of newActive) {
            if (!wasActive.has(s.id)) {
                voiceHooks.onSessionOnline(s.id, s.metadata ?? undefined);
            }
        }
    }

}

// Global singleton instance
export const sync = new Sync();

//
// Init sequence
//

let isInitialized = false;
let socketStatusSubscribed = false;

export function isSyncInitializedForDifferentAccount(credentials: AuthCredentials): boolean {
    if (!isInitialized) return false;
    const existing = sync.getCredentials();
    return existing?.token !== credentials.token || existing?.secret !== credentials.secret;
}

export async function syncCreate(credentials: AuthCredentials) {
    if (isInitialized) {
        const existing = sync.getCredentials();
        if (existing?.token !== credentials.token || existing.secret !== credentials.secret) {
            const { stopRelayMigrations } = await import('./relayMigrations');
            stopRelayMigrations(true);
            sync.resetForAccountSwitch();
            isInitialized = false;
        } else {
            return;
        }
    }
    isInitialized = true;
    try {
        await syncInit(credentials, false);
    } catch (error) {
        isInitialized = false;
        throw error;
    }
}

export async function syncRestore(credentials: AuthCredentials) {
    if (isInitialized) {
        console.warn('Sync already initialized: ignoring');
        return;
    }
    isInitialized = true;
    try {
        await syncInit(credentials, true);
    } catch (error) {
        isInitialized = false;
        throw error;
    }
}

async function syncInit(credentials: AuthCredentials, restore: boolean) {

    // Initialize sync engine
    const secretKey = decodeBase64(credentials.secret, 'base64url');
    if (secretKey.length !== 32) {
        throw new Error(`Invalid secret key length: ${secretKey.length}, expected 32`);
    }
    const encryption = await Encryption.create(secretKey);

    // Initialize tracking
    initializeTracking(encryption.anonID, encryption.providerAccountKey);

    // Initialize socket connection
    const API_ENDPOINT = getServerUrl();
    apiSocket.initialize({ endpoint: API_ENDPOINT, token: credentials.token }, encryption);
    const { startRelayMigrations } = await import('./relayMigrations');
    startRelayMigrations(encryption, API_ENDPOINT);
    void import('./relayIdentity')
        .then(({ captureCurrentRelayIdentity }) => captureCurrentRelayIdentity(API_ENDPOINT, credentials.token))
        .catch(() => {});

    // Wire socket status to storage (register once across account switches)
    if (!socketStatusSubscribed) {
        socketStatusSubscribed = true;
        apiSocket.onStatusChange((status) => {
            storage.getState().setSocketStatus(status);
        });
    }

    // Initialize sessions engine
    if (restore) {
        await sync.restore(credentials, encryption);
    } else {
        await sync.create(credentials, encryption);
    }
}
