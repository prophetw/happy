/** Versioned local lifecycle boundary. The private on-disk protocol belongs to Happy. */
import {
    acquireHostedFileLock,
    assertSafeHostedPath,
    hostedAbsolutePathSchema,
    hostedOpenReadFlags,
    hostedOpenWriteAppendFlags,
    hostedProducerSessionExited,
    isHostedPrivateFileStat,
    isHostedProcessAlive,
    readHostedCachedSession,
    readHostedProcessIdentity,
    syncHostedDirectory,
} from './hostedPlatform';
import { type BigIntStats, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { type HostedDotConfig, parseHostedDotConfig, HostedAuthorityMetadata, HOSTED_STATE_MAX_BYTES, HOSTED_INSTRUCTION_FILE, HostedInstructionSettings, hash, HostedDotJournal, readPrivate, savePrivate, loadHostedState, hostedDotSettingsSchema, hostedDotRunner, hostedDotRuntimeHome } from './hostedDotState';
import { hostedHistoryEvent, readHostedStorage, saveHostedStorage, removeHostedStorage, hostedStorageBackend, prepareHostedStorage, migrateHostedStorage } from './hostedDotStorage';
import { withLockedHostedAdmission } from './hostedDotAdmission';
import { checkHostedAgyHome, hostedThreadHasDispatchedInput, isHostedDotRestart, isHostedDotUserStop } from './hostedDotState';
import { attachHostedSessionHttp, createHttpHostedRelayReader, HostedRelayReadError, reconcileHostedRelaySequence, type HostedRelayExternalAnchor } from './hostedRelayReconcile';
import { sanitizeSessionEnvironment } from '@/daemon/sessionEnvironment';
import { homedir } from 'node:os';
import { localProviderFile } from './hostedLocalProvider';

export const HOSTED_DOT_LIFECYCLE_VERSION = 1 as const;
export const HOSTED_DOT_REPORT_SUMMARIES = true;
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Binding = z.strictObject({ directory: hostedAbsolutePathSchema, dotId: z.string().uuid(), sessionId: z.string().min(1) });
export type HostedDotBinding = z.infer<typeof Binding>;
const Identity = HostedAuthorityMetadata.shape.producer;
const HeldRecovery = z.strictObject({ binding: Binding, owner: Identity, epoch: integer, revision: integer.positive(),
    operationId: z.string().min(1).max(160), journalSHA256: z.string().regex(/^[0-9a-f]{64}$/) });
const Clear = Binding.extend({
    requestId: z.string().min(1).max(200),
    epoch: integer.positive(),
    codexHome: hostedAbsolutePathSchema.optional(),
    claudeHome: hostedAbsolutePathSchema.optional(),
    agyHome: hostedAbsolutePathSchema.optional(),
}).refine(value => [value.codexHome, value.claudeHome, value.agyHome].filter(Boolean).length === 1, 'hosted_lifecycle_clear_home_invalid');
type ClearRequest = z.infer<typeof Clear>;
const settingsSchema = hostedDotSettingsSchema;
const recoverable = new Set(['hosted_provider_unavailable', 'hosted_start_or_recovery_failed', 'hosted_mcp_refresh_failed', 'hosted_claude_initialization_timeout']);
const uncertain = new Set(['dispatching', 'accepted', 'unknown']);
const settledInputs = new Set(['completed', 'interrupted', 'rejected', 'failed']);
const backoff = [0, 30_000, 120_000, 600_000, 1_800_000];
function safePath(path: string) {
    assertSafeHostedPath(path, 'hosted_lifecycle_path_invalid', 'hosted_lifecycle_symlink');
}
function present(file: string) { safePath(file); return lstatSync(file, { throwIfNoEntry: false }) !== undefined; }
function read(file: string, maxBytes = HOSTED_STATE_MAX_BYTES): any {
    const privateFile = (s: BigIntStats, detached = false) => isHostedPrivateFileStat(s, { maxBytes, allowDetached: detached });
    const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
    const named = () => {
        safePath(file); const current = lstatSync(file, { bigint: true });
        if (!privateFile(current)) throw Error('hosted_lifecycle_file_invalid');
        return current;
    };
    for (let attempt = 0; ; attempt++) {
        safePath(file);
        const fd = openSync(file, hostedOpenReadFlags());
        try {
            const before = fstatSync(fd, { bigint: true });
            if (!privateFile(before, true)) throw Error('hosted_lifecycle_file_invalid');
            // Atomic publication may detach the old inode. Never consume its bytes;
            // only a different valid named inode permits one complete reopen.
            if (before.nlink === 0n) {
                if (sameInode(before, named()) || attempt !== 0) throw Error('hosted_lifecycle_file_changed');
                continue;
            }
            const bytes = Buffer.alloc(Number(before.size) + 1); let size = 0, n: number;
            while (size < bytes.length && (n = readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += n;
            const end = fstatSync(fd, { bigint: true });
            if (!privateFile(end, true) || !sameInode(before, end) || before.uid !== end.uid || before.mode !== end.mode
                || before.size !== end.size || before.mtimeNs !== end.mtimeNs || BigInt(size) !== before.size
                || before.ctimeNs !== end.ctimeNs && end.nlink !== 0n) throw Error('hosted_lifecycle_file_changed');
            const current = named();
            if (!sameInode(before, current)) {
                if (attempt !== 0) throw Error('hosted_lifecycle_file_changed');
                continue;
            }
            if (end.nlink !== 1n || before.ctimeNs !== end.ctimeNs || before.size !== current.size
                || before.mtimeNs !== current.mtimeNs || before.ctimeNs !== current.ctimeNs) throw Error('hosted_lifecycle_file_changed');
            return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
        } finally { closeSync(fd); }
    }
}
function syncDirectory(path: string) {
    syncHostedDirectory(path, 'hosted_lifecycle_path_invalid', 'hosted_lifecycle_symlink');
}
function write(file: string, value: unknown) {
    safePath(file);
    if (present(file) && (!lstatSync(file).isFile() || lstatSync(file).nlink !== 1)) throw Error('hosted_lifecycle_file_invalid');
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > HOSTED_STATE_MAX_BYTES) throw Error('hosted_lifecycle_file_invalid');
    savePrivate(file, value); syncDirectory(dirname(file));
}
// Called under runtime.lock or in a fresh, private model probe directory.
export function prepareHostedCodexAuth(home: string, source: string) {
    safePath(home);
    const target = join(home, 'auth.json');
    const login = read(source, 1024 * 1024);
    if (source === target) return;
    if (login?.auth_mode !== 'chatgpt' && !login?.tokens?.refresh_token) {
        if (!present(target)) write(target, login);
        return;
    }
    // Codex resolves auth.json for atomic updates, but takes auth.lock relative
    // to CODEX_HOME. This coordinates persistence, not the network requests.
    const sourceLock = join(dirname(source), 'auth.lock');
    const targetLock = join(home, 'auth.lock');
    if (sourceLock === targetLock) throw Error('hosted_auth_source_in_dot_home');
    safePath(sourceLock);
    function checkLock(file: string) {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0 || (process.getuid && stat.uid !== process.getuid())))
            throw Error('hosted_auth_lock_invalid');
    }
    checkLock(sourceLock);
    // Only these two leaf links are permitted, and only to the configured paths.
    function needsLink(file: string, destination: string) {
        if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
        if (readlinkSync(file) !== destination) throw Error('hosted_auth_link_mismatch');
        return false;
    }
    const linkAuth = needsLink(target, source), linkLock = needsLink(targetLock, sourceLock);
    if (!linkAuth && !linkLock) return;
    if (linkAuth && present(target)) {
        const old = read(target, 1024 * 1024);
        if (!old?.tokens?.account_id || old.tokens.account_id !== login.tokens?.account_id)
            throw Error('hosted_auth_account_mismatch');
    }
    function install(file: string, destination: string) {
        const tmp = file + '.' + randomUUID();
        symlinkSync(destination, tmp, 'file');
        try { renameSync(tmp, file); } finally { rmSync(tmp, { force: true }); }
    }
    if (linkLock) {
        checkLock(targetLock);
        install(targetLock, sourceLock);
    }
    if (linkAuth) install(target, source);
    syncDirectory(home);
}
// Under runtime.lock, replace only the managed key copy or the two known
// official-login links. Never follow a link when writing a provider key.
export function prepareLocalCodexAuth(home: string, apiKey?: string) {
    safePath(home);
    const target = join(home, 'auth.json');
    const official = join(homedir(), '.codex', 'auth.json');
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
        if (readlinkSync(target) !== official) throw Error('hosted_auth_link_mismatch');
        if (apiKey) {
            const lock = join(home, 'auth.lock');
            if (readlinkSync(lock) !== join(dirname(official), 'auth.lock')) throw Error('hosted_auth_link_mismatch');
            rmSync(target);
            rmSync(lock);
        }
    } else if (stat) {
        const old = read(target, 1024 * 1024);
        if (old.auth_mode === 'apikey' && !old.tokens) {
            if (apiKey && old.OPENAI_API_KEY === apiKey) return;
            if (!apiKey) rmSync(target);
        } else if (apiKey) throw Error('hosted_auth_account_mismatch');
    }
    if (apiKey) write(target, { auth_mode: 'apikey', OPENAI_API_KEY: apiKey });
    else if (present(official)) prepareHostedCodexAuth(home, official);
}
function lock(file: string, wait = 1000) {
    return acquireHostedFileLock(file, wait, 'hosted_lifecycle_lock_busy', 'hosted_lifecycle_lock_invalid', {
        errorPathInvalid: 'hosted_lifecycle_path_invalid',
        errorSymlink: 'hosted_lifecycle_symlink',
    });
}
function identity(pid: number, options?: { fresh?: boolean }) {
    return readHostedProcessIdentity(pid, 'hosted_lifecycle_platform_unsupported', options);
}
function alive(owner: z.infer<typeof Identity> | null, options?: { fresh?: boolean }) { return isHostedProcessAlive(owner, options); }
function producerSessionExited(owner: z.infer<typeof Identity> | null) {
    return hostedProducerSessionExited(owner);
}
function controlFor(b: HostedDotBinding) {
    const file = join(b.directory, 'control.json');
    return present(file) ? z.strictObject({ id: z.string(), action: z.enum(['stop', 'delete']) }).parse(read(file)) : undefined;
}
function binding(raw: HostedDotBinding) { const b = Binding.parse(raw); safePath(b.directory); return b; }
function configFor(b: HostedDotBinding) {
    const file = join(b.directory, 'config.json');
    if (!present(file)) return null;
    const config = parseHostedDotConfig(read(file));
    if (config.directory !== b.directory || config.dotId !== b.dotId || config.sessionId !== b.sessionId) throw Error('hosted_lifecycle_binding_changed');
    return config;
}
const journalGroups = { full: undefined, status: ['inputs', 'controls'], receipts: ['inputs'], epoch: [] } as const;
function journalFor(b: HostedDotBinding, config: HostedDotConfig | null, view: keyof typeof journalGroups = 'status') {
    const file = join(b.directory, 'state.json');
    const stored = readHostedStorage(file, journalGroups[view]);
    if (!stored) return null;
    if (!config) throw Error('hosted_lifecycle_binding_missing');
    const state = HostedDotJournal.parse(stored);
    if (view === 'status') state.inputs = stored.inputs; // preserve absent consumer fields; validation above is still mandatory
    if (state.binding !== hash(config)) {
        const { effort, ...legacy } = config;
        if (state.binding !== hash(legacy)) throw Error('hosted_lifecycle_binding_changed');
        state.binding = hash(config);
    }
    if (state.epoch < floor(b.directory)) throw Error('hosted_epoch_stale');
    return state;
}
function floor(dir: string) { const file = join(dir, 'reset-epoch.json'); return present(file) ? z.strictObject({ epoch: integer }).parse(read(file)).epoch : 0; }
export function statusHostedDot(raw: HostedDotBinding) {
    const b = binding(raw), config = configFor(b), state = journalFor(b, config), file = join(b.directory, 'owner.json');
    const owner = present(file) ? Identity.parse(read(file)) : state?.authority?.producer ?? null;
    const running = alive(owner);
    if (state?.authority && hash(state.authority.producer) !== hash(owner) && alive(state.authority.producer, { fresh: true })) throw Error('hosted_lifecycle_owner_changed');
    if (running && !config) throw Error('hosted_lifecycle_binding_missing');
    // A new owner cannot inherit its predecessor's running authority.
    const staleProducer = running && state?.authority && hash(state.authority.producer) !== hash(owner);
    const control = controlFor(b);
    const userStop = control && isHostedDotUserStop(control)
        ? (!running && producerSessionExited(owner) ? 'stopped' as const : 'stopping' as const) : undefined;
    return { version: 1 as const, dotId: b.dotId, sessionId: b.sessionId, running, owner,
        ...(userStop ? { userStop } : {}),
        status: staleProducer || running && !state ? 'starting' as const : state?.status ?? 'not_started' as const,
        threadId: state?.threadId ?? null, epoch: state?.epoch ?? floor(b.directory), error: state?.error ?? null,
        clearPending: present(join(b.directory, 'lifecycle-clear.json')),
        controls: state?.controls ?? [], pendingInputs: state?.inputs.filter(row => ['queued', ...uncertain].includes(row.status)).length ?? 0 };
}
/** A persisted queued row prevents republication. Native acceptance alone
 * supplies the delivery timestamp. Return no input text or runner metadata. */
export function createHostedDotEventReceiptReader(raw: HostedDotBinding) {
    const b = binding(raw), config = configFor(b);
    // One validated projection per synchronous view. Never retain it between RPCs.
    const state = config && journalFor(b, config, 'receipts');
    return (request: { epoch: number; eventId: string }) => {
        const { epoch, eventId } = z.object({ epoch: integer, eventId: z.string().regex(/^task-[a-f0-9]{64}$/) }).parse(request);
        if (!config || state && epoch > state.epoch) return;
        const live = state?.epoch === epoch && state.inputs.find(input =>
            input.epoch === epoch && input.origin === 'task-result' && input.id === eventId);
        const row = live || (present(join(b.directory, 'state-history.sqlite')) && hostedHistoryEvent(b.directory, epoch, eventId));
        if (!row) return;
        return { status: row.status, ...(row.acceptedAt ? { acceptedAt: row.acceptedAt } : {}) };
    };
}

export function readHostedDotEventReceipt({ directory, dotId, sessionId, ...key }: HostedDotBinding & { epoch: number; eventId: string }) {
    return createHostedDotEventReceiptReader({ directory, dotId, sessionId })(key);
}

/** An archived event proves exact identity and prior native acceptance.
 * Return metadata only, even when the original context has been cleared. */
export function readHostedDotEventEvidence(raw: HostedDotBinding & { epoch: number; eventId: string }) {
    const b = binding({ directory: raw.directory, dotId: raw.dotId, sessionId: raw.sessionId });
    const { epoch, eventId } = z.object({ epoch: integer, eventId: z.string().regex(/^task-[a-f0-9]{64}$/) }).parse(raw);
    if (!configFor(b) || !present(join(b.directory, 'state-history.sqlite'))) return;
    const receipt = hostedHistoryEvent(b.directory, epoch, eventId);
    return receipt?.acceptedAt;
}

/** Old producers never advertise settings reload. Tie the capability to the live owner. */
export function supportsHostedDotInstruction(raw: HostedDotBinding): boolean {
    const b = binding(raw), status = statusHostedDot(b);
    if (!status.running || status.clearPending || !['ready', 'running'].includes(status.status)) return false;
    const journal = journalFor(b, configFor(b));
    return journal?.instructionSettings === true && hash(journal.authority?.producer ?? null) === hash(status.owner);
}
/** For configuration switches. Caller holds the shared launch lock until commit. */
export function assertHostedDotStopped(raw: HostedDotBinding) {
    const b = binding(raw);
    const ownerFile = join(b.directory, 'owner.json');
    if (present(ownerFile) && alive(Identity.parse(read(ownerFile)), { fresh: true })) throw Error('dot_runtime_stop_hosted_first');
    const status = statusHostedDot(b);
    if (status.running) throw Error('dot_runtime_stop_hosted_first');
    if (status.userStop === 'stopping') throw Error('hosted_lifecycle_stop_unconfirmed');
    if (status.clearPending) throw Error('dot_runtime_clear_pending');
    const release = lock(join(b.directory, 'runtime.lock'), 0); release();
}
function unfenced(b: HostedDotBinding) {
    if (present(join(b.directory, 'lifecycle-clear.json'))) throw Error('hosted_lifecycle_clear_pending');
    const control = join(b.directory, 'control.json');
    if (present(control) && read(control).action === 'delete') throw Error('hosted_lifecycle_deleted');
}
function beginRecovery(b: HostedDotBinding, state: NonNullable<ReturnType<typeof readHostedStorage>>) {
    const file = join(b.directory, 'recovery.json');
    const prior = present(file) ? z.strictObject({ attempts: integer.positive(), lastAttemptAt: integer }).parse(read(file)) : { attempts: 0, lastAttemptAt: 0 };
    if (prior.attempts && Date.now() - prior.lastAttemptAt < backoff[Math.min(prior.attempts, backoff.length - 1)]) return { recovered: false, reason: 'backoff' };
    // Account the attempt first. A crash may delay recovery, never erase backoff.
    write(file, { attempts: prior.attempts + 1, lastAttemptAt: Date.now() });
    saveHostedStorage(join(b.directory, 'state.json'), { ...state, status: 'starting', error: null });
    return { recovered: true };
}
function recoverLocked(b: HostedDotBinding) {
    unfenced(b);
    const status = statusHostedDot(b);
    if (status.userStop) return { recovered: false, reason: 'user_stopped' };
    if (status.running) return { recovered: false, reason: 'running' };
    const release = lock(join(b.directory, 'runtime.lock'), 0);
    try {
        const config = configFor(b), state = journalFor(b, config, 'full');
        if (!state || state.status !== 'blocked' || state.bootstrap?.stage === 'injecting'
            || state.inputs.some(row => uncertain.has(row.status))) return { recovered: false, reason: 'not_safe' };
        if (recoverable.has(state.error ?? '')) return beginRecovery(b, state);
        // Old native Windows packages advertised no levels for custom models.
        // Retry only the initial, pre-thread failure after the Worker fixed its catalog.
        if (process.platform === 'win32' && state.error === 'hosted_model_effort_unsupported'
            && !state.threadId && !state.creating && !state.inputs.length && !state.outputs.length
            && config && 'codexHome' in config && config.effort === 'none') {
            const catalog = join(dirname(config.happyHome), 'codex', 'models.json');
            if (config.providerConfig.model_catalog_json === catalog && present(catalog)) {
                const models = read(catalog).models;
                if (Array.isArray(models) && models.some(m => m?.slug === config.model
                    && m.default_reasoning_level === 'none' && m.supported_reasoning_levels?.[0]?.effort === 'none')) {
                    return beginRecovery(b, state);
                }
            }
        }
        // Allow one bounded startup reconciliation for a pre-existing sequence
        // regression block that has not already been evaluated and refused.
        if (state.error === 'hosted_relay_sequence_regressed' && !state.creating
            && !(state.relayReconciliation?.status === 'blocked' && state.relayReconciliation.localAfterSeq === state.afterSeq)) {
            return beginRecovery(b, readHostedStorage(join(b.directory, 'state.json'))!);
        }
        // AGY reads global instructions before loading the native session. After a reboot
        // Relay may still be starting. Only reopen an existing, fully settled session.
        if (state.error === 'hosted_global_instructions_unavailable' && hostedDotRunner(config) === 'agy'
            && state.threadId && !state.creating && state.inputs.every(row => settledInputs.has(row.status))
            && state.outputs.every(row => row.sent)) {
            return beginRecovery(b, readHostedStorage(join(b.directory, 'state.json'))!);
        }
        return { recovered: false, reason: 'not_safe' };
    } finally { release(); }
}

const ReconcileRelayRequest = Binding.extend({
    externalAnchors: z.array(z.strictObject({ seq: integer.positive(), id: z.string().min(1).max(256) })).max(512).optional(),
});

/** Shared fail-closed Relay sequence reconciliation for stopped Dots (used by manual recovery and restart). */
export async function reconcileHostedDotRelaySequence(raw: HostedDotBinding & { externalAnchors?: readonly HostedRelayExternalAnchor[] }) {
    const req = ReconcileRelayRequest.parse(raw);
    const b = binding({ directory: req.directory, dotId: req.dotId, sessionId: req.sessionId });
    const journalPath = join(b.directory, 'state.json');

    let config: HostedDotConfig;
    let storedSnapshot: NonNullable<ReturnType<typeof readHostedStorage>>;
    let stateSnapshot: ReturnType<typeof HostedDotJournal.parse>;
    let beforeDigest: string;
    {
        const releaseLaunch = lock(join(b.directory, 'launch.lock'), 500);
        try {
            unfenced(b);
            const status = statusHostedDot(b);
            if (status.running || status.userStop === 'stopping') throw Error('hosted_lifecycle_stop_unconfirmed');
            const releaseRuntime = lock(join(b.directory, 'runtime.lock'), 0);
            try {
                const loadedConfig = configFor(b);
                const stored = readHostedStorage(journalPath);
                const parsedState = journalFor(b, loadedConfig, 'full');
                if (!loadedConfig || !stored || !parsedState) throw Error('hosted_lifecycle_journal_missing');
                if (parsedState.status !== 'blocked' || parsedState.error !== 'hosted_relay_sequence_regressed') {
                    return { outcome: 'not_needed' as const, afterSeq: parsedState.afterSeq, status: parsedState.status };
                }
                config = loadedConfig;
                storedSnapshot = structuredClone(stored);
                stateSnapshot = HostedDotJournal.parse(storedSnapshot);
                beforeDigest = hash(stored);
            } finally { releaseRuntime(); }
        } finally { releaseLaunch(); }
    }

    const credentials = readPrivate(realpathSync(join(config.happyHome, 'access.key')));
    const cached = readHostedCachedSession(config.happyHome, config.sessionId, readPrivate);
    if (!cached || cached.encryptionVariant !== 'dataKey') throw Error('hosted_session_key_missing');
    const key = Buffer.from(cached.encryptionKey, 'base64');
    if (key.length !== 32 || typeof credentials.token !== 'string') throw Error('hosted_credentials_invalid');
    if (credentials.serverUrl && credentials.serverUrl.replace(/\/$/, '') !== config.serverUrl.replace(/\/$/, '')) {
        throw Error('hosted_relay_binding_changed');
    }

    let attached: { id: string; seq: number };
    try {
        attached = await attachHostedSessionHttp({
            serverUrl: config.serverUrl,
            token: credentials.token,
            sessionId: config.sessionId,
            dotId: config.dotId,
            encryptionKey: key,
            encryptionVariant: 'dataKey',
        });
    } catch (error) {
        if (error instanceof HostedRelayReadError && error.kind === 'transient') {
            return { outcome: 'transient_lag' as const, reason: error.message, relaySeq: 0 };
        }
        throw error;
    }

    const relayReader = createHttpHostedRelayReader({
        serverUrl: config.serverUrl,
        token: credentials.token,
        sessionId: config.sessionId,
        encryptionKey: key,
        encryptionVariant: 'dataKey',
    });
    const result = await reconcileHostedRelaySequence({
        state: stateSnapshot,
        dir: b.directory,
        config,
        attachedSeq: attached.seq,
        relay: relayReader,
        externalAnchors: req.externalAnchors,
    });
    if (result.outcome === 'transient_lag') {
        return { outcome: 'transient_lag' as const, reason: result.reason, relaySeq: result.relaySeq };
    }

    const releaseControl = lock(join(b.directory, 'control.lock'), 500);
    try {
        const releaseLaunch = lock(join(b.directory, 'launch.lock'), 500);
        try {
            unfenced(b);
            const status = statusHostedDot(b);
            if (status.running || status.userStop === 'stopping') throw Error('hosted_lifecycle_stop_unconfirmed');
            const releaseRuntime = lock(join(b.directory, 'runtime.lock'), 0);
            try {
                const current = readHostedStorage(journalPath);
                if (!current || hash(current) !== beforeDigest) throw Error('hosted_lifecycle_file_changed');
                if (result.outcome === 'blocked') {
                    saveHostedStorage(journalPath, {
                        ...current,
                        relayReconciliation: stateSnapshot.relayReconciliation,
                    });
                    return {
                        outcome: 'blocked' as const,
                        reason: result.reason,
                        localAfterSeq: result.localAfterSeq,
                        relaySeq: result.relaySeq,
                    };
                }
                const nextStored = {
                    ...current,
                    afterSeq: stateSnapshot.afterSeq,
                    ...(stateSnapshot.relayAnchor ? { relayAnchor: stateSnapshot.relayAnchor } : {}),
                    ...(stateSnapshot.relayReconciliation ? { relayReconciliation: stateSnapshot.relayReconciliation } : {}),
                    outputs: stateSnapshot.outputs,
                    status: 'stopped' as const,
                    error: null,
                };
                saveHostedStorage(journalPath, nextStored);
                const recoveryFile = join(b.directory, 'recovery.json');
                if (present(recoveryFile)) rmSync(recoveryFile);
                return result.outcome === 'reconciled'
                    ? {
                        outcome: 'reconciled' as const,
                        afterSeq: result.afterSeq,
                        previousAfterSeq: result.previousAfterSeq,
                        relaySeq: result.relaySeq,
                        requeuedOutputs: result.requeuedOutputs,
                        dedupedOutputs: result.dedupedOutputs,
                    }
                    : { outcome: 'ok' as const, afterSeq: result.afterSeq };
            } finally { releaseRuntime(); }
        } finally { releaseLaunch(); }
    } finally { releaseControl(); }
}
/** Explicit local maintenance of a stopped producer. The caller supplies the digest
 * of its complete cold journal. A fresh producer must still acknowledge the pause. */
export function recoverHeldHostedDot(raw: z.infer<typeof HeldRecovery>) {
    const proof = HeldRecovery.parse(raw), b = binding(proof.binding);
    const refuse = { recovered: false, reason: 'not_safe' };
    const releaseLaunch = lock(join(b.directory, 'launch.lock'));
    try {
        unfenced(b);
        return withLockedHostedAdmission({ ...b, epoch: proof.epoch }, ({ desired, status }) => {
            if (desired?.operation.action !== 'pause' || desired.operation.id !== proof.operationId || desired.revision !== proof.revision
                || status?.phase !== 'stopped' || status.revision !== proof.revision || status.operationId !== proof.operationId
                || hash(status.owner) !== hash(proof.owner) || alive(proof.owner, { fresh: true })) return refuse;
            const releaseRuntime = lock(join(b.directory, 'runtime.lock'), 0);
            try {
                const ownerFile = join(b.directory, 'owner.json'), controlFile = join(b.directory, 'control.json');
                if (!present(ownerFile) || hash(Identity.parse(read(ownerFile))) !== hash(proof.owner)) return refuse;
                const config = configFor(b), stored = readHostedStorage(join(b.directory, 'state.json'));
                if (!config || !stored || hash(stored) !== proof.journalSHA256) return refuse;
                const state = HostedDotJournal.parse(stored);
                if (!state.authority || hash(state.authority.producer) !== hash(proof.owner) || state.binding !== hash(config)
                    || state.epoch !== proof.epoch || state.epoch < floor(b.directory) || !state.threadId || state.creating
                    || state.status !== 'blocked' || state.error !== 'hosted_admission_file_invalid' || state.bootstrap?.stage === 'injecting') return refuse;
                if (state.inputs.some(i => !i.id || !settledInputs.has(i.status)) || state.outputs.some(o => !o.sent || !o.localId)
                    || new Set(state.inputs.map(i => i.id)).size !== state.inputs.length
                    || new Set(state.outputs.map(o => o.localId)).size !== state.outputs.length) return refuse;
                if (present(controlFile)) {
                    const control = read(controlFile);
                    if (control.action !== 'stop' || isHostedDotUserStop(control) || !state.controls.includes(control.id)) return refuse;
                }
                // Preserve historical fields and receipts that a schema projection could omit.
                return beginRecovery(b, stored);
            } finally { releaseRuntime(); }
        });
    } finally { releaseLaunch(); }
}
export function recoverHostedDot(raw: HostedDotBinding) {
    const b = binding(raw); mkdirSync(b.directory, { recursive: true, mode: 0o700 });
    const release = lock(join(b.directory, 'launch.lock')); try { return recoverLocked(b); } finally { release(); }
}
export function startHostedDot(raw: { config: HostedDotConfig; entrypoint: string; settings?: z.infer<typeof settingsSchema>; authFile?: string }) {
    const desired = parseHostedDotConfig(raw.config), b = binding({ directory: desired.directory, dotId: desired.dotId, sessionId: desired.sessionId });
    if ('agyHome' in desired && raw.authFile !== undefined) throw Error('hosted_agy_authfile_forbidden');
    safePath(raw.entrypoint); if (!lstatSync(raw.entrypoint).isFile()) throw Error('hosted_lifecycle_entrypoint_invalid');
    mkdirSync(b.directory, { recursive: true, mode: 0o700 });
    const release = lock(join(b.directory, 'launch.lock'));
    try {
        unfenced(b);
        const old = configFor(b);
        if (old && hash(old) !== hash({ ...desired, instruction: old.instruction })) throw Error('hosted_lifecycle_configuration_changed');
        // The launch config remains the journal's immutable identity. The scanner
        // projects the ledger's latest instruction separately, as it does model settings.
        const config = old ?? desired;
        const status = statusHostedDot(b);
        if (status.userStop) return status;
        const control = controlFor(b);
        const pending = control && !status.controls.includes(control.id);
        if (pending && !isHostedDotRestart(control)) throw Error('hosted_lifecycle_control_pending');
        if (status.status === 'blocked' && !recoverLocked(b).recovered) throw Error('hosted_lifecycle_recovery_blocked');
        const instructionFile = join(b.directory, HOSTED_INSTRUCTION_FILE);
        if (present(instructionFile) || config.instruction !== desired.instruction) {
            const settings = HostedInstructionSettings.parse({ dotId: b.dotId, sessionId: b.sessionId, instruction: desired.instruction });
            if (!present(instructionFile) || hash(read(instructionFile, 16_000)) !== hash(settings)) write(instructionFile, settings);
        }
        if (raw.settings) {
            const settingsFile = join(b.directory, 'settings.json');
            const nextSettings = settingsSchema.parse(raw.settings);
            if (!present(settingsFile) || hash(read(settingsFile, 16_000)) !== hash(nextSettings)) write(settingsFile, nextSettings);
        }
        if (status.running) {
            const recovery = join(b.directory, 'recovery.json');
            if (status.status !== 'blocked' && present(recovery)) rmSync(recovery);
            return status;
        }
        if (journalFor(b, configFor(b))?.bootstrap?.stage === 'injecting') throw Error('hosted_bootstrap_unconfirmed');
        const runtimeRelease = lock(join(b.directory, 'runtime.lock'), 0);
        try {
            const runtimeHome = hostedDotRuntimeHome(config);
            safePath(runtimeHome); mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });
            if ('agyHome' in config) checkHostedAgyHome(runtimeHome, config.dotId, config.directory, true);
            if (raw.authFile && !localProviderFile(config)) {
                if (hostedDotRunner(config) === 'claude') {
                    const authTarget = join(runtimeHome, '.credentials.json');
                    if (!present(authTarget)) write(authTarget, read(raw.authFile, 1024 * 1024));
                } else prepareHostedCodexAuth(runtimeHome, raw.authFile);
            }
            write(join(b.directory, 'settings.json'), settingsSchema.parse(raw.settings ?? { model: config.model, effort: config.effort }));
            prepareHostedStorage(b.directory);
            write(join(b.directory, 'config.json'), config);
            const journal = join(b.directory, 'state.json');
            const stored = pending ? readHostedStorage(journal) : null;
            if (pending || !journalFor(b, config)) {
                // A producer may exit before it can acknowledge the restart.
                // Preserve its native thread and input journal under the lock.
                const state = stored ?? loadHostedState(journal, config);
                if (pending) state.controls = [...(state.controls ?? []), control.id];
                saveHostedStorage(journal, state);
            }
        } finally { runtimeRelease(); }
        const logPath = join(b.directory, 'runtime.log'); safePath(logPath);
        const log = openSync(logPath, hostedOpenWriteAppendFlags(), 0o600);
        if (!fstatSync(log).isFile() || fstatSync(log).nlink !== 1) { closeSync(log); throw Error('hosted_lifecycle_log_invalid'); }
        let child;
        const env = sanitizeSessionEnvironment(process.env);
        if (localProviderFile(config)) {
            delete env.OPENAI_API_KEY;
            delete env.OPENAI_BASE_URL;
        }
        try { child = spawn(process.execPath, [raw.entrypoint, join(b.directory, 'config.json')], { detached: true, stdio: ['ignore', log, log], env: { ...env, HAPPY_HOME_DIR: config.happyHome } }); }
        finally { closeSync(log); }
        child.on('error', () => { try { write(join(b.directory, 'launch-error.json'), { error: 'hosted_lifecycle_launch_failed' }); } catch {} }); child.unref();
        const owner = child.pid ? identity(child.pid, { fresh: true }) : null;
        if (!owner) throw Error('hosted_lifecycle_launch_unconfirmed');
        write(join(b.directory, 'owner.json'), owner);
        return statusHostedDot(b);
    } finally { release(); }
}
/** Queue one graceful stop and report progress using the existing control receipt. */
export function restartHostedDot(raw: HostedDotBinding & { requestId: string }) {
    const b = binding({ directory: raw.directory, dotId: raw.dotId, sessionId: raw.sessionId });
    const id = 'restart-' + z.uuid().parse(raw.requestId).toLowerCase();
    const release = lock(join(b.directory, 'control.lock'), 500);
    try {
        const releaseLaunch = lock(join(b.directory, 'launch.lock'), 500);
        try {
            unfenced(b);
            const status = statusHostedDot(b), file = join(b.directory, 'control.json');
            if (status.status === 'blocked') throw Error('hosted_restart_runtime_blocked');
            const ready = status.running && ['ready', 'running'].includes(status.status);
            if (status.controls.includes(id)) {
                if (status.userStop) throw Error('hosted_lifecycle_request_conflict');
                return ready ? 'ready' as const : 'restarting' as const;
            }
            const current = controlFor(b);
            if (current?.id === id) return status.status === 'running' ? 'waiting' as const : 'restarting' as const;
            if (status.userStop) {
                if (status.userStop !== 'stopped') throw Error('hosted_lifecycle_stop_unconfirmed');
                const releaseRuntime = lock(join(b.directory, 'runtime.lock'), 0);
                try {
                    const state = readHostedStorage(join(b.directory, 'state.json'));
                    if (state && current && !status.controls.includes(current.id))
                        saveHostedStorage(join(b.directory, 'state.json'), { ...state, controls: [...status.controls, current.id] });
                    write(file, { id, action: 'stop' });
                    return 'restarting' as const;
                } finally { releaseRuntime(); }
            }
            if (current && !status.controls.includes(current.id)) throw Error('hosted_lifecycle_control_pending');
            if (!status.running && status.status === 'stopped') {
                const state = journalFor(b, configFor(b));
                if (!state?.threadId || !hostedThreadHasDispatchedInput(state)) throw Error('hosted_restart_thread_unavailable');
                write(file, { id, action: 'stop' });
                return 'restarting' as const;
            }
            if (!ready || !status.owner) throw Error('hosted_restart_runtime_unavailable');
            const state = journalFor(b, configFor(b));
            if (!state?.idleRestart || !state.authority || hash(state.authority.producer) !== hash(status.owner))
                throw Error('hosted_restart_unsupported');
            if (!state.threadId || !hostedThreadHasDispatchedInput(state)) throw Error('hosted_restart_thread_unavailable');
            write(file, { id, action: 'stop' });
            return status.status === 'running' ? 'waiting' as const : 'restarting' as const;
        } finally { releaseLaunch(); }
    } finally { release(); }
}

/** Keep the user's stop in the existing control file until an explicit restart. */
export function requestHostedDotStop(raw: HostedDotBinding & { requestId: string }) {
    const b = binding({ directory: raw.directory, dotId: raw.dotId, sessionId: raw.sessionId });
    const id = 'user-stop-' + z.uuid().parse(raw.requestId).toLowerCase();
    mkdirSync(b.directory, { recursive: true, mode: 0o700 });
    const release = lock(join(b.directory, 'control.lock'), 500);
    try {
        const releaseLaunch = lock(join(b.directory, 'launch.lock'), 500);
        try {
            unfenced(b);
            const status = statusHostedDot(b), current = controlFor(b);
            if (current?.id === id) return status.userStop!;
            if (status.controls.includes(id)) throw Error('hosted_lifecycle_request_conflict');
            if (status.userStop === 'stopped') return status.userStop;
            if (status.userStop || current && !status.controls.includes(current.id)) throw Error('hosted_lifecycle_control_pending');
            if (status.status === 'not_started') throw Error('hosted_stop_runtime_unavailable');
            write(join(b.directory, 'control.json'), { id, action: 'stop' });
            return status.running || !producerSessionExited(status.owner) ? 'stopping' as const : 'stopped' as const;
        } finally { releaseLaunch(); }
    } finally { release(); }
}

export async function stopHostedDot(raw: HostedDotBinding & { requestId: string; action?: 'stop' | 'delete'; timeoutMs?: number }) {
    const b = binding({ directory: raw.directory, dotId: raw.dotId, sessionId: raw.sessionId });
    let requestId = z.string().min(1).max(200).parse(raw.requestId);
    const action = z.enum(['stop', 'delete']).parse(raw.action ?? 'stop');
    const timeoutMs = z.number().int().min(1).max(60_000).parse(raw.timeoutMs ?? 15000);
    mkdirSync(b.directory, { recursive: true, mode: 0o700 });
    const release = lock(join(b.directory, 'control.lock'));
    try {
        const releaseLaunch = lock(join(b.directory, 'launch.lock'));
        try {
            const status = statusHostedDot(b), file = join(b.directory, 'control.json');
            if (status.userStop && action === 'stop') requestId = controlFor(b)!.id;
            if (status.userStop === 'stopping' && action === 'delete') throw Error('hosted_lifecycle_stop_unconfirmed');
            if (present(file)) {
                const prior = z.strictObject({ id: z.string(), action: z.enum(['stop', 'delete']) }).parse(read(file));
                if (prior.id === requestId && prior.action !== action) throw Error('hosted_lifecycle_request_conflict');
                if (prior.id !== requestId && !status.controls.includes(prior.id) && status.userStop !== 'stopped') throw Error('hosted_lifecycle_control_pending');
            }
            if (!status.running && status.userStop !== 'stopping') {
                const runtimeRelease = lock(join(b.directory, 'runtime.lock'), 0);
                try {
                    if (status.userStop === 'stopped' && action === 'stop') return;
                    const state = journalFor(b, configFor(b), 'full');
                    if (!state && action === 'stop' && !status.userStop) {
                        // No producer ever needs to consume a stop for an absent journal.
                        // Only this exact request (checked above) may remove its pending stop.
                        if (present(file)) { rmSync(file); syncDirectory(b.directory); }
                        return;
                    }
                    write(file, { id: requestId, action });
                    if (state && !state.controls.includes(requestId)) {
                        const stored = readHostedStorage(join(b.directory, 'state.json'))!;
                        stored.controls = [...(stored.controls ?? []), requestId];
                        saveHostedStorage(join(b.directory, 'state.json'), stored);
                    }
                    return;
                } finally { runtimeRelease(); }
            }
            write(file, { id: requestId, action });
        } finally { releaseLaunch(); }
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const status = statusHostedDot(b);
            if (!status.running && status.userStop !== 'stopping') {
                // A producer may exit before consuming the control (including an
                // already-stopped producer). Complete only this stop while both
                // launch and runtime are fenced; do not manufacture input/turn
                // outcomes or clear a blocked journal to make restart succeed.
                const releaseLaunch = lock(join(b.directory, 'launch.lock'));
                try {
                    const quiescent = lock(join(b.directory, 'runtime.lock'), 0);
                    try {
                        if (!statusHostedDot(b).running) {
                            const file = join(b.directory, 'control.json');
                            const control = z.strictObject({ id: z.string(), action: z.enum(['stop', 'delete']) }).parse(read(file));
                            if (control.id !== requestId || control.action !== action) throw Error('hosted_lifecycle_request_conflict');
                            if (action === 'stop' && !isHostedDotUserStop(control)) {
                                const state = journalFor(b, configFor(b));
                                if (state && !state.controls.includes(requestId)) {
                                    const stored = readHostedStorage(join(b.directory, 'state.json'))!;
                                    stored.controls = [...(stored.controls ?? []), requestId];
                                    saveHostedStorage(join(b.directory, 'state.json'), stored);
                                } else if (!state) {
                                    // Before first launch there is no journal in
                                    // which to acknowledge a stop. No producer can
                                    // run under these locks; remove only this stop.
                                    rmSync(file); syncDirectory(b.directory);
                                }
                            }
                            // Delete remains a durable fence, never restartable.
                            return;
                        }
                    } finally { quiescent(); }
                } finally { releaseLaunch(); }
            }
            if (Date.now() >= deadline) throw Error('hosted_lifecycle_stop_unconfirmed');
            await new Promise(done => setTimeout(done, 50));
        }
    } finally { release(); }
}
function clearTargetHome(c: ClearRequest) { return c.agyHome ?? c.claudeHome ?? c.codexHome!; }
function clearRequest(raw: ClearRequest) {
    const c = Clear.parse(raw);
    binding({ directory: c.directory, dotId: c.dotId, sessionId: c.sessionId });
    safePath(clearTargetHome(c));
    if (c.agyHome) checkHostedAgyHome(c.agyHome, c.dotId, c.directory);
    return c;
}
function assertMatchingClearHome(config: HostedDotConfig | null, c: ClearRequest) {
    if (!config) return;
    const expectedRunner = hostedDotRunner(config);
    if (expectedRunner !== (c.agyHome ? 'agy' : c.claudeHome ? 'claude' : 'codex') || hostedDotRuntimeHome(config) !== clearTargetHome(c)) {
        throw Error('hosted_lifecycle_home_changed');
    }
}
function matching(file: string, c: ClearRequest) { if (hash(Clear.parse(read(file))) !== hash(c)) throw Error('hosted_lifecycle_request_conflict'); }
export async function prepareHostedDotClear(raw: ClearRequest) {
    const c = clearRequest(raw), b = { directory: c.directory, dotId: c.dotId, sessionId: c.sessionId };
    mkdirSync(c.directory, { recursive: true, mode: 0o700 });
    const release = lock(join(c.directory, 'launch.lock'));
    try {
        const file = join(c.directory, 'lifecycle-clear.json'), receipt = join(c.directory, 'lifecycle-clear-receipt.json');
        if (present(receipt) && read(receipt).requestId === c.requestId) { matching(receipt, c); return; }
        if (present(file)) matching(file, c);
        else {
            const config = configFor(b), status = statusHostedDot(b);
            if (status.userStop) throw Error('hosted_lifecycle_user_stopped');
            assertMatchingClearHome(config, c);
            if (c.epoch !== status.epoch + 1) throw Error('hosted_lifecycle_epoch_changed');
            write(file, c);
        }
    } finally { release(); }
    // The persistent fence survives failed stop/Relay rotation and prevents restart.
    if (statusHostedDot(b).running) await stopHostedDot({ ...b, requestId: c.requestId, action: 'stop' });
    const quiescent = lock(join(c.directory, 'runtime.lock'), 0); quiescent();
}
/** Completes only local clearing. Caller must first finish its external session rotation. */
export function clearHostedDot(raw: ClearRequest) {
    const c = clearRequest(raw), release = lock(join(c.directory, 'launch.lock'));
    try {
        const receipt = join(c.directory, 'lifecycle-clear-receipt.json'), intent = join(c.directory, 'lifecycle-clear.json');
        if (present(receipt) && read(receipt).requestId === c.requestId) { matching(receipt, c); if (present(intent)) { matching(intent, c); rmSync(intent); } return; }
        if (!present(intent)) throw Error('hosted_lifecycle_clear_not_prepared'); matching(intent, c);
        const b = { directory: c.directory, dotId: c.dotId, sessionId: c.sessionId }, config = configFor(b);
        assertMatchingClearHome(config, c);
        const ownerFile = join(c.directory, 'owner.json');
        if (present(ownerFile) && alive(Identity.parse(read(ownerFile)), { fresh: true })) throw Error('hosted_lifecycle_stop_unconfirmed');
        const releaseRuntime = lock(join(c.directory, 'runtime.lock'), 0);
        try {
            if (floor(c.directory) > c.epoch) throw Error('hosted_lifecycle_epoch_changed');
            write(join(c.directory, 'reset-epoch.json'), { epoch: c.epoch });
            removeHostedStorage(c.directory);
            for (const name of ['config.json', HOSTED_INSTRUCTION_FILE, 'control.json', 'task-gateway.json', 'events', 'attachments', 'recovery.json', 'bootstrap.json', 'owner.json', 'admission-intent.json', 'admission-status.json']) {
                const path = join(c.directory, name); safePath(path); rmSync(path, { recursive: true, force: true });
            }
            const home = clearTargetHome(c);
            const cleanNames = c.agyHome ? ['hosted-profile'] : c.claudeHome
                ? ['projects', 'sessions', 'session-env', 'file-history', 'tasks', 'plans', 'shell-snapshots', 'todos', 'debug']
                : ['sessions', 'archived_sessions'];
            for (const name of cleanNames) { const path = join(home, name); safePath(path); rmSync(path, { recursive: true, force: true }); }
            if (present(home)) syncDirectory(home);
            write(receipt, c); rmSync(intent); syncDirectory(c.directory);
        } finally { releaseRuntime(); }
    } finally { release(); }
}

/** Read-only storage boundary, available even when the producer is offline. */
export function readHostedDotJournal(raw: HostedDotBinding) {
    const b = binding(raw), state = journalFor(b, configFor(b));
    if (!state) throw Error('hosted_lifecycle_journal_missing');
    // Consumer projections must preserve absent epoch/delivery rather than grant defaults.
    return { version: 1 as const, dotId: b.dotId, sessionId: b.sessionId, epoch: state.epoch, status: state.status, inputs: state.inputs };
}
export function readHostedDotEpoch(raw: HostedDotBinding) {
    const b = binding(raw), state = journalFor(b, configFor(b), 'epoch');
    if (!state) throw Error('hosted_lifecycle_journal_missing');
    return { version: 1 as const, dotId: b.dotId, sessionId: b.sessionId, epoch: state.epoch };
}

/** Cold import also resumes a verified, interrupted publication. */
export function migrateHostedDotJournal(raw: HostedDotBinding) {
    const b = binding(raw), launch = lock(join(b.directory, 'launch.lock'));
    try {
        unfenced(b);
        const owner = join(b.directory, 'owner.json');
        if (present(owner) && alive(Identity.parse(read(owner)), { fresh: true })) throw Error('dot_runtime_stop_hosted_first');
        const runtime = lock(join(b.directory, 'runtime.lock'), 0);
        try {
            const config = configFor(b);
            if (!config) throw Error('hosted_lifecycle_binding_missing');
            const { effort, ...legacy } = config, bindings = [hash(config), hash(legacy)];
            return migrateHostedStorage(b.directory, rawState => {
                const state = HostedDotJournal.parse(rawState);
                if (!bindings.includes(state.binding) || state.epoch < floor(b.directory))
                    throw Error('hosted_lifecycle_binding_changed');
                if (state.authority && alive(state.authority.producer, { fresh: true })) throw Error('dot_runtime_stop_hosted_first');
                if (state.creating || state.bootstrap?.stage === 'injecting' || state.inputs.some(row => uncertain.has(row.status)))
                    throw Error('hosted_storage_input_unconfirmed');
            });
        } finally { runtime(); }
    } finally { launch(); }
}
export { hostedStorageBackend };
