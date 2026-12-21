import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { decodeBase64, decrypt } from '../api/encryption';
import type { HostedDotConfig, HostedRelayAnchor, HostedState } from './hostedDotState';
import { hostedHistoryOutput } from './hostedDotStorage';

const UserMessageSchema = z.object({
    role: z.literal('user'),
    content: z.object({ type: z.literal('text'), text: z.string() }),
});
const FileEventMessageSchema = z.object({
    role: z.literal('session'),
    content: z.object({
        type: z.literal('session'),
        data: z.object({
            role: z.literal('user'),
            ev: z.object({ t: z.literal('file'), ref: z.string(), name: z.string(), size: z.number() }),
        }),
    }),
});
const MAX_RELAY_INT4_SEQ = 2_147_483_647;
const plainUserInput = z.object({ role: z.literal('user'), content: z.object({ type: z.literal('text') }) });
const pendingDispatchAnchorSchema = z.object({
    version: z.literal(1),
    epoch: z.number().int().nonnegative(),
    inputSeq: z.number().int().positive(),
    inputId: z.string().min(1).max(256),
});

export type HostedRelayExternalAnchor = { seq: number; id: string };

export type HostedRelayMessage = {
    id: string;
    seq: number;
    localId: string | null;
    body: unknown;
    createdAt?: number;
};

export type HostedRelayPage = {
    messages: HostedRelayMessage[];
    hasMore: boolean;
    sessionSeq?: number;
};

export type HostedRelayReader = {
    readMessages(params: { afterSeq?: number; beforeSeq?: number; limit: number }): Promise<HostedRelayPage>;
};

export class HostedRelayReadError extends Error {
    constructor(readonly kind: 'transient' | 'not_found' | 'auth_failed' | 'invalid_payload', message: string) {
        super(message);
    }
}

export type HostedRelayReconcileOutcome =
    | { outcome: 'ok'; afterSeq: number; anchor?: HostedRelayAnchor; changed: boolean }
    | {
        outcome: 'reconciled';
        afterSeq: number;
        anchor: HostedRelayAnchor;
        previousAfterSeq: number;
        relaySeq: number;
        requeuedOutputs: number;
        dedupedOutputs: number;
        changed: true;
    }
    | { outcome: 'transient_lag'; reason: string; relaySeq: number }
    | {
        outcome: 'blocked';
        reason: string;
        errorCode: 'hosted_relay_sequence_regressed';
        localAfterSeq: number;
        relaySeq: number;
    };

const v3ResponseSchema = z.object({
    messages: z.array(z.object({
        id: z.string().min(1).max(256),
        seq: z.number().int().positive(),
        content: z.object({ t: z.literal('encrypted'), c: z.string() }),
        localId: z.string().nullable(),
        createdAt: z.number().optional(),
    })),
    hasMore: z.boolean(),
    sleepState: z.object({ seq: z.number().int().nonnegative() }).optional(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function wait(ms: number) {
    return ms > 0 ? new Promise<void>(resolve => setTimeout(resolve, ms)) : Promise.resolve();
}

export async function attachHostedSessionHttp(opts: {
    serverUrl: string;
    token: string;
    sessionId: string;
    dotId: string;
    encryptionKey: Uint8Array;
    encryptionVariant: 'legacy' | 'dataKey';
    timeoutMs?: number;
}): Promise<{ id: string; seq: number }> {
    const base = opts.serverUrl.replace(/\/+$/, '');
    const endpoint = new URL(base);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || (endpoint.protocol !== 'https:'
        && !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)))) {
        throw new Error('hosted_relay_origin_invalid');
    }
    const timeoutMs = opts.timeoutMs ?? 10000;
    const headers = { Authorization: `Bearer ${opts.token}` };
    const fetchJson = async (url: string, init?: RequestInit): Promise<any> => {
        let response: Response;
        try {
            response = await fetch(url, { ...init, headers: { ...headers, ...(init?.headers ?? {}) }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        } catch (error) {
            throw new HostedRelayReadError('transient', error instanceof Error ? error.message : 'relay_attach_failed');
        }
        if (response.status === 401 || response.status === 403) throw new HostedRelayReadError('auth_failed', `relay_http_${response.status}`);
        if (response.status === 404 || response.status === 400) throw new HostedRelayReadError('not_found', `relay_http_${response.status}`);
        if (response.status >= 500 || response.status === 429 || !response.ok) throw new HostedRelayReadError('transient', `relay_http_${response.status}`);
        return response.json();
    };
    const listed = await fetchJson(`${base}/v1/sessions`);
    let current = Array.isArray(listed?.sessions) ? listed.sessions.find((s: any) => s?.id === opts.sessionId) : undefined;
    let cursor: string | undefined;
    const visited = new Set<string>();
    for (let page = 0; !current; page++) {
        if (page >= 100) throw new Error('session_attach_pagination_limit');
        const pageUrl = new URL(`${base}/v2/sessions`);
        pageUrl.searchParams.set('limit', '200');
        if (cursor) pageUrl.searchParams.set('cursor', cursor);
        const data = await fetchJson(pageUrl.toString());
        if (!Array.isArray(data?.sessions)) throw new Error('session_attach_pagination_invalid');
        current = data.sessions.find((s: any) => s?.id === opts.sessionId);
        if (current || !data.hasNext) break;
        if (typeof data.nextCursor !== 'string' || !data.nextCursor || visited.has(data.nextCursor)) {
            throw new Error('session_attach_pagination_invalid');
        }
        cursor = data.nextCursor;
        visited.add(data.nextCursor);
    }
    if (!current) throw new Error('session_attach_missing');
    const validateMetadata = (rawMetadata: unknown) => {
        if (typeof rawMetadata !== 'string') throw new Error('hosted_dot_metadata_missing');
        const metadata = decrypt(opts.encryptionKey, opts.encryptionVariant, decodeBase64(rawMetadata)) as {
            testloopDots?: { dotId?: string; workspaceId?: string; conversationId?: string };
        } | null;
        const dot = metadata?.testloopDots;
        if (dot?.dotId !== opts.dotId || typeof dot.workspaceId !== 'string') throw new Error('hosted_dot_metadata_missing');
        return dot;
    };
    const dot = validateMetadata(current.metadata);
    const tag = dot.conversationId
        ? `testloop-dot-clear:${opts.dotId}:${z.string().uuid().parse(dot.conversationId)}`
        : `testloop-dot:${dot.workspaceId}:${opts.dotId}`;
    const resumed = await fetchJson(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            tag,
            metadata: current.metadata,
            agentState: current.agentState,
            dataEncryptionKey: current.dataEncryptionKey,
        }),
    });
    const raw = resumed?.session;
    if (raw?.id !== opts.sessionId || raw.dataEncryptionKey !== current.dataEncryptionKey || !Number.isSafeInteger(raw.seq) || raw.seq < 0) {
        throw new Error('session_attach_identity_changed');
    }
    validateMetadata(raw.metadata);
    return { id: raw.id, seq: raw.seq };
}

export function createHttpHostedRelayReader(opts: {
    serverUrl: string;
    token: string;
    sessionId: string;
    encryptionKey: Uint8Array;
    encryptionVariant: 'legacy' | 'dataKey';
    timeoutMs?: number;
}): HostedRelayReader {
    const base = opts.serverUrl.replace(/\/+$/, '');
    const endpoint = new URL(base);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || (endpoint.protocol !== 'https:'
        && !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)))) {
        throw new Error('hosted_relay_origin_invalid');
    }
    const timeoutMs = opts.timeoutMs ?? 8000;
    return {
        async readMessages({ afterSeq, beforeSeq, limit }) {
            const url = new URL(`${base}/v3/sessions/${encodeURIComponent(opts.sessionId)}/messages`);
            if (afterSeq !== undefined) url.searchParams.set('after_seq', String(afterSeq));
            if (beforeSeq !== undefined) url.searchParams.set('before_seq', String(beforeSeq));
            url.searchParams.set('limit', String(limit));
            url.searchParams.set('include_sleep_state', 'true');
            let response: Response;
            try {
                response = await fetch(url.toString(), {
                    method: 'GET',
                    headers: { Authorization: `Bearer ${opts.token}` },
                    redirect: 'error',
                    signal: AbortSignal.timeout(timeoutMs),
                });
            } catch (error) {
                throw new HostedRelayReadError('transient', error instanceof Error ? error.message : 'relay_fetch_failed');
            }
            if (response.status === 401 || response.status === 403) {
                throw new HostedRelayReadError('auth_failed', `relay_http_${response.status}`);
            }
            if (response.status === 404 || response.status === 400) {
                throw new HostedRelayReadError('not_found', `relay_http_${response.status}`);
            }
            if (response.status >= 500 || response.status === 429) {
                throw new HostedRelayReadError('transient', `relay_http_${response.status}`);
            }
            if (!response.ok) {
                throw new HostedRelayReadError('transient', `relay_http_${response.status}`);
            }
            let parsed: z.infer<typeof v3ResponseSchema>;
            try {
                parsed = v3ResponseSchema.parse(await response.json());
            } catch (error) {
                throw new HostedRelayReadError('invalid_payload', error instanceof Error ? error.message : 'relay_payload_invalid');
            }
            const messages: HostedRelayMessage[] = [];
            for (const row of parsed.messages) {
                let body: unknown;
                try {
                    body = decrypt(opts.encryptionKey, opts.encryptionVariant, decodeBase64(row.content.c));
                } catch {
                    throw new HostedRelayReadError('invalid_payload', `relay_decrypt_failed:${row.seq}`);
                }
                messages.push({
                    id: row.id,
                    seq: row.seq,
                    localId: row.localId,
                    body,
                    ...(row.createdAt === undefined ? {} : { createdAt: row.createdAt }),
                });
            }
            return {
                messages,
                hasMore: parsed.hasMore,
                ...(parsed.sleepState ? { sessionSeq: parsed.sleepState.seq } : {}),
            };
        },
    };
}

export function readLocalPendingDispatchAnchors(dir: string, epoch: number): HostedRelayExternalAnchor[] {
    const file = join(dir, 'pending-dispatch.json');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return [];
    try {
        const parsed = pendingDispatchAnchorSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
        if (!parsed.success || parsed.data.epoch !== epoch) return [];
        return [{ seq: parsed.data.inputSeq, id: parsed.data.inputId }];
    } catch {
        return [];
    }
}

export function relayAnchorFromMessage(message: Pick<HostedRelayMessage, 'seq' | 'id' | 'localId'>): HostedRelayAnchor {
    return {
        seq: message.seq,
        id: message.id,
        ...(typeof message.localId === 'string' && message.localId ? { localId: message.localId } : {}),
    };
}

export function isHistoryDivergedReason(reason: string): boolean {
    return [
        'history_diverged',
        'unknown_hosted_output',
        'unknown_agent_output',
        'anchor_missing',
        'no_verifiable_anchor',
        'regressed_past_retired_inputs',
        'regressed_past_bootstrap',
        'pending_attachment_missing',
        'scan_limit_exceeded',
    ].includes(reason);
}

export function isUnresolvedInputReason(reason: string): boolean {
    return [
        'unresolved_local_inputs',
        'dispatch_anchor_mismatch',
        'thread_creating',
        'bootstrap_injecting',
    ].includes(reason);
}

/**
 * Shared fail-closed Relay sequence reconciliation used by startup, auto-recovery,
 * and manual recovery/restart. Distinguishes transient read lag from real regression,
 * detects caught-up sequence reuse, verifies history overlap anchors and pending
 * inputs/dispatches, and reconciles local outputs by original localId without losing
 * or duplicating messages.
 */
export async function reconcileHostedRelaySequence(params: {
    state: HostedState;
    dir: string;
    config: Pick<HostedDotConfig, 'bootstrap'>;
    attachedSeq: number;
    relay: HostedRelayReader;
    externalAnchors?: readonly HostedRelayExternalAnchor[];
    lagProbeAttempts?: number;
    lagProbeDelayMs?: number;
    maxScanPages?: number;
}): Promise<HostedRelayReconcileOutcome> {
    const { state, dir, config, attachedSeq, relay } = params;
    const lagProbeAttempts = params.lagProbeAttempts ?? 2;
    const lagProbeDelayMs = params.lagProbeDelayMs ?? 250;
    const maxScanPages = params.maxScanPages ?? 25;

    if (state.afterSeq === 0) {
        return { outcome: 'ok', afterSeq: 0, changed: false };
    }

    const outputsByLocalId = new Map(state.outputs.map(row => [row.localId, row]));
    const receiptSet = new Set(state.outputReceipts ?? []);
    const hasColdHistory = existsSync(join(dir, 'state-history.sqlite'));
    const isKnownLocalOutput = (localId: string | null): boolean => {
        if (!localId) return false;
        if (outputsByLocalId.has(localId) || receiptSet.has(localId)) return true;
        if (hasColdHistory) {
            try { return hostedHistoryOutput(dir, localId); }
            catch { return false; }
        }
        return false;
    };

    const userInputs = state.inputs
        .filter((row): row is HostedState['inputs'][number] & { seq: number } =>
            row.epoch === state.epoch && row.origin !== 'task-result' && typeof row.seq === 'number')
        .sort((a, b) => a.seq - b.seq);
    const lastUserInput = userInputs.at(-1);

    const block = (reason: string, relaySeq: number): HostedRelayReconcileOutcome => {
        state.relayReconciliation = {
            status: 'blocked',
            reason,
            localAfterSeq: state.afterSeq,
            relaySeq,
            checkedAt: Date.now(),
        };
        return {
            outcome: 'blocked',
            reason,
            errorCode: 'hosted_relay_sequence_regressed',
            localAfterSeq: state.afterSeq,
            relaySeq,
        };
    };

    const readAtSeq = async (seq: number): Promise<{ message?: HostedRelayMessage; sessionSeq?: number }> => {
        const page = await relay.readMessages({ afterSeq: seq - 1, limit: 1 });
        return {
            message: page.messages.find(row => row.seq === seq),
            sessionSeq: page.sessionSeq,
        };
    };

    const matchesStoredAnchor = (message: HostedRelayMessage, anchor: HostedRelayAnchor): boolean =>
        message.seq === anchor.seq
        && message.id === anchor.id
        && (!anchor.localId || message.localId === anchor.localId);

    const verifyUserInputOnRelay = async (
        row: { seq: number; id: string; text?: string; status?: string },
    ): Promise<{ ok: boolean; message?: HostedRelayMessage; sessionSeq?: number }> => {
        const { message, sessionSeq } = await readAtSeq(row.seq);
        if (!message || message.id !== row.id) return { ok: false, sessionSeq };
        if (row.text !== undefined && row.status !== 'rejected') {
            const parsed = UserMessageSchema.safeParse(message.body);
            if (!parsed.success || parsed.data.content.text !== row.text) return { ok: false, sessionSeq };
        }
        return { ok: true, message, sessionSeq };
    };

    // Step 1: Probe the message at state.afterSeq (detects both seq regression and caught-up seq reuse).
    let atCursor: HostedRelayMessage | undefined;
    let observedSessionSeq: number | undefined;
    try {
        const probe = await readAtSeq(state.afterSeq);
        atCursor = probe.message;
        observedSessionSeq = probe.sessionSeq;
    } catch (error) {
        if (error instanceof HostedRelayReadError && error.kind === 'transient') {
            return { outcome: 'transient_lag', reason: error.message, relaySeq: attachedSeq };
        }
        return block('relay_messages_unavailable', attachedSeq);
    }

    const effectiveSessionSeq = () => Math.max(attachedSeq, observedSessionSeq ?? 0);

    // Step 2: Distinguish healthy cursor, transient read lag, and real/caught-up regression.
    if (atCursor) {
        let cursorMatches = false;
        if (state.relayAnchor && state.relayAnchor.seq === state.afterSeq) {
            cursorMatches = matchesStoredAnchor(atCursor, state.relayAnchor);
        } else {
            // Legacy journal without relayAnchor: verify atCursor belongs to our history
            // and is not an unrecorded post-rollback user/hosted message.
            const matchesKnownOutput = isKnownLocalOutput(atCursor.localId);
            const matchesKnownInput = userInputs.some(row => row.seq === atCursor!.seq && row.id === atCursor!.id);
            const matchesPendingAttachment = state.pendingAttachments?.some(att => att.seq === atCursor!.seq) ?? false;
            const matchesBootstrap = config.bootstrap?.afterSeq === state.afterSeq;
            const isUserMsg = UserMessageSchema.safeParse(atCursor.body).success || plainUserInput.safeParse(atCursor.body).success;
            const isUnknownHostedOutput = typeof atCursor.localId === 'string'
                && atCursor.localId.startsWith(`hosted:${state.epoch}:`)
                && !matchesKnownOutput;
            const isUnrecordedUserMsg = isUserMsg && !matchesKnownInput && atCursor.seq > (state.retiredUserSeq ?? 0);
            if (!isUnrecordedUserMsg && !isUnknownHostedOutput
                && (matchesKnownOutput || matchesKnownInput || matchesPendingAttachment || matchesBootstrap)) {
                cursorMatches = true;
            } else if (!isUnrecordedUserMsg && !isUnknownHostedOutput && !isRecord(atCursor.body)) {
                cursorMatches = false;
            } else if (!isUnrecordedUserMsg && !isUnknownHostedOutput
                && !(isRecord(atCursor.body) && (atCursor.body.role === 'agent' || atCursor.body.role === 'session'))) {
                cursorMatches = true;
            }
            if (cursorMatches && lastUserInput && lastUserInput.seq < state.afterSeq) {
                try {
                    const checked = await verifyUserInputOnRelay(lastUserInput);
                    if (!checked.ok) cursorMatches = false;
                } catch (error) {
                    if (error instanceof HostedRelayReadError && error.kind === 'transient') {
                        return { outcome: 'transient_lag', reason: error.message, relaySeq: effectiveSessionSeq() };
                    }
                    return block('relay_messages_unavailable', effectiveSessionSeq());
                }
            }
        }

        if (cursorMatches) {
            if (effectiveSessionSeq() < state.afterSeq) {
                // Message log already contains our cursor, but Session.seq lagged behind.
                for (let attempt = 0; attempt < lagProbeAttempts && effectiveSessionSeq() < state.afterSeq; attempt++) {
                    await wait(lagProbeDelayMs);
                    try {
                        const recheck = await readAtSeq(state.afterSeq);
                        if (recheck.sessionSeq !== undefined) observedSessionSeq = recheck.sessionSeq;
                    } catch (error) {
                        if (error instanceof HostedRelayReadError && error.kind === 'transient') {
                            return { outcome: 'transient_lag', reason: error.message, relaySeq: effectiveSessionSeq() };
                        }
                        return block('relay_messages_unavailable', effectiveSessionSeq());
                    }
                }
                if (effectiveSessionSeq() < state.afterSeq) {
                    return { outcome: 'transient_lag', reason: 'relay_session_seq_lagging', relaySeq: effectiveSessionSeq() };
                }
            }
            const anchor = relayAnchorFromMessage(atCursor);
            const changed = !state.relayAnchor
                || state.relayAnchor.seq !== anchor.seq
                || state.relayAnchor.id !== anchor.id
                || state.relayAnchor.localId !== anchor.localId;
            state.relayAnchor = anchor;
            return { outcome: 'ok', afterSeq: state.afterSeq, anchor, changed };
        }
        // atCursor exists at state.afterSeq, but does NOT match our history -> caught-up regression!
    } else {
        // Message at state.afterSeq is missing. Re-probe to rule out transient read lag.
        for (let attempt = 0; attempt < lagProbeAttempts; attempt++) {
            await wait(lagProbeDelayMs);
            try {
                const recheck = await readAtSeq(state.afterSeq);
                if (recheck.sessionSeq !== undefined) observedSessionSeq = recheck.sessionSeq;
                if (recheck.message) {
                    const recovered = recheck.message;
                    const matches = state.relayAnchor && state.relayAnchor.seq === state.afterSeq
                        ? matchesStoredAnchor(recovered, state.relayAnchor)
                        : isKnownLocalOutput(recovered.localId)
                            || userInputs.some(row => row.seq === recovered.seq && row.id === recovered.id)
                            || (state.pendingAttachments?.some(att => att.seq === recovered.seq) ?? false)
                            || config.bootstrap?.afterSeq === state.afterSeq;
                    if (matches && effectiveSessionSeq() >= state.afterSeq) {
                        const anchor = relayAnchorFromMessage(recovered);
                        state.relayAnchor = anchor;
                        return { outcome: 'ok', afterSeq: state.afterSeq, anchor, changed: true };
                    }
                    if (!matches) break;
                }
            } catch (error) {
                if (error instanceof HostedRelayReadError && error.kind === 'transient') {
                    return { outcome: 'transient_lag', reason: error.message, relaySeq: effectiveSessionSeq() };
                }
                return block('relay_messages_unavailable', effectiveSessionSeq());
            }
        }
    }

    // Step 3: Confirmed real regression (or caught-up seq reuse). Run fail-closed reconciliation.
    let relayTailSeq = effectiveSessionSeq();
    try {
        const tail = await relay.readMessages({ beforeSeq: MAX_RELAY_INT4_SEQ, limit: 1 });
        relayTailSeq = Math.max(relayTailSeq, tail.sessionSeq ?? 0, tail.messages[0]?.seq ?? 0);
    } catch (error) {
        if (error instanceof HostedRelayReadError && error.kind === 'transient') {
            return { outcome: 'transient_lag', reason: error.message, relaySeq: relayTailSeq };
        }
        return block('relay_messages_unavailable', relayTailSeq);
    }

    if (state.creating) return block('thread_creating', relayTailSeq);
    if (state.bootstrap?.stage === 'injecting') return block('bootstrap_injecting', relayTailSeq);
    if (state.inputs.some(row => row.epoch === state.epoch && ['dispatching', 'accepted', 'unknown'].includes(row.status))) {
        return block('unresolved_local_inputs', relayTailSeq);
    }
    if (state.retiredUserSeq !== undefined && relayTailSeq < state.retiredUserSeq) {
        return block('regressed_past_retired_inputs', relayTailSeq);
    }
    if (config.bootstrap?.afterSeq !== undefined && relayTailSeq < config.bootstrap.afterSeq) {
        return block('regressed_past_bootstrap', relayTailSeq);
    }

    const localPendingDispatches = readLocalPendingDispatchAnchors(dir, state.epoch);
    const dispatchAnchors: HostedRelayExternalAnchor[] = [];
    const seenDispatch = new Set<string>();
    for (const item of [...localPendingDispatches, ...(params.externalAnchors ?? [])]) {
        const key = `${item.seq}:${item.id}`;
        if (!seenDispatch.has(key)) {
            seenDispatch.add(key);
            dispatchAnchors.push(item);
        }
    }

    if (userInputs.length === 0 && dispatchAnchors.length === 0) {
        return block('no_verifiable_anchor', relayTailSeq);
    }

    // Verify all dispatch anchors (operations, mandates, projects, pending-dispatch.json).
    const verifiedMessagesBySeq = new Map<number, HostedRelayMessage>();
    try {
        for (const anchor of dispatchAnchors) {
            const checked = await verifyUserInputOnRelay(anchor);
            if (!checked.ok || !checked.message) return block('dispatch_anchor_mismatch', relayTailSeq);
            verifiedMessagesBySeq.set(anchor.seq, checked.message);
        }

        // Verify all queued user inputs (any missing queued input means real input loss).
        for (const row of userInputs.filter(item => item.status === 'queued')) {
            const checked = await verifyUserInputOnRelay(row);
            if (!checked.ok || !checked.message) return block('unresolved_local_inputs', relayTailSeq);
            verifiedMessagesBySeq.set(row.seq, checked.message);
        }

        // Verify the latest up to 3 user inputs to prove identical session history.
        for (const row of userInputs.slice(-3)) {
            if (verifiedMessagesBySeq.has(row.seq)) {
                const existing = verifiedMessagesBySeq.get(row.seq)!;
                if (existing.id !== row.id) return block('history_diverged', relayTailSeq);
                if (row.status !== 'rejected') {
                    const parsed = UserMessageSchema.safeParse(existing.body);
                    if (!parsed.success || parsed.data.content.text !== row.text) return block('history_diverged', relayTailSeq);
                }
                continue;
            }
            const checked = await verifyUserInputOnRelay(row);
            if (!checked.ok || !checked.message) return block('history_diverged', relayTailSeq);
            verifiedMessagesBySeq.set(row.seq, checked.message);
        }

        // Verify pending attachments still exist at their original seq.
        for (const att of state.pendingAttachments ?? []) {
            const { message } = await readAtSeq(att.seq);
            if (!message || (att.id && message.id !== att.id && att.id !== String(att.seq))
                || !FileEventMessageSchema.safeParse(message.body).success) {
                return block('pending_attachment_missing', relayTailSeq);
            }
            verifiedMessagesBySeq.set(att.seq, message);
        }
    } catch (error) {
        if (error instanceof HostedRelayReadError && error.kind === 'transient') {
            return { outcome: 'transient_lag', reason: error.message, relaySeq: relayTailSeq };
        }
        return block('relay_messages_unavailable', relayTailSeq);
    }

    const anchorSeq = Math.max(
        lastUserInput?.seq ?? 0,
        ...dispatchAnchors.map(a => a.seq),
        state.retiredUserSeq ?? 0,
        config.bootstrap?.afterSeq ?? 0,
        ...(state.pendingAttachments?.map(a => a.seq) ?? []),
    );
    if (anchorSeq <= 0 || anchorSeq > state.afterSeq) {
        return block('history_diverged', relayTailSeq);
    }

    let anchorMessage = verifiedMessagesBySeq.get(anchorSeq);
    if (!anchorMessage) {
        try {
            anchorMessage = (await readAtSeq(anchorSeq)).message;
        } catch (error) {
            if (error instanceof HostedRelayReadError && error.kind === 'transient') {
                return { outcome: 'transient_lag', reason: error.message, relaySeq: relayTailSeq };
            }
            return block('relay_messages_unavailable', relayTailSeq);
        }
    }
    if (!anchorMessage) return block('anchor_missing', relayTailSeq);

    // Step 4: Scan forward from anchorSeq to find the exact contiguous overlap frontier
    // and ensure no unknown producer output or forked history exists.
    let overlapSeq = anchorSeq;
    let overlapAnchor: HostedRelayAnchor = relayAnchorFromMessage(anchorMessage);
    let divergedToNewMessages = false;
    const relayLocalIdsAfterAnchor = new Set<string>();
    const knownInputIds = new Set(userInputs.map(row => row.id));
    let scanCursor = anchorSeq;
    let scannedPages = 0;

    try {
        while (scannedPages < maxScanPages) {
            scannedPages++;
            const page = await relay.readMessages({ afterSeq: scanCursor, limit: 200 });
            if (page.sessionSeq !== undefined) relayTailSeq = Math.max(relayTailSeq, page.sessionSeq);
            let maxInPage = scanCursor;
            for (const message of page.messages) {
                if (message.seq <= maxInPage) return block('history_diverged', relayTailSeq);
                maxInPage = message.seq;
                if (message.localId) relayLocalIdsAfterAnchor.add(message.localId);

                const knownOutput = isKnownLocalOutput(message.localId);
                if (knownOutput) {
                    if (divergedToNewMessages) {
                        return block('history_diverged', relayTailSeq);
                    }
                    if (message.seq <= state.afterSeq) {
                        overlapSeq = message.seq;
                        overlapAnchor = relayAnchorFromMessage(message);
                    }
                    continue;
                }

                // First non-known-output message after anchorSeq: post-rollback messages start here.
                divergedToNewMessages = true;
                if (typeof message.localId === 'string' && message.localId.startsWith(`hosted:${state.epoch}:`)) {
                    return block('unknown_hosted_output', relayTailSeq);
                }
                if (knownInputIds.has(message.id)) {
                    return block('history_diverged', relayTailSeq);
                }
                const isUserOrFile = UserMessageSchema.safeParse(message.body).success
                    || plainUserInput.safeParse(message.body).success
                    || FileEventMessageSchema.safeParse(message.body).success;
                if (!isUserOrFile && isRecord(message.body) && (message.body.role === 'agent' || message.body.role === 'session')) {
                    return block('unknown_agent_output', relayTailSeq);
                }
            }

            if (!page.hasMore) break;
            if (maxInPage === scanCursor) return block('history_diverged', relayTailSeq);
            scanCursor = maxInPage;
            if (divergedToNewMessages && scanCursor >= state.afterSeq) {
                // We have already verified every sequence up through state.afterSeq.
                break;
            }
            if (scannedPages >= maxScanPages) {
                return block('scan_limit_exceeded', relayTailSeq);
            }
        }
    } catch (error) {
        if (error instanceof HostedRelayReadError && error.kind === 'transient') {
            return { outcome: 'transient_lag', reason: error.message, relaySeq: relayTailSeq };
        }
        return block('relay_messages_unavailable', relayTailSeq);
    }

    // Step 5: Reconcile local outputs by original localId (recover ACKed-but-missing outputs,
    // and deduplicate unsent rows that already landed on Relay).
    let cutIdx = -1;
    const beforeLocalIds = new Set<string>();
    if (state.outputs.length > 0) {
        if (overlapAnchor.localId) {
            cutIdx = state.outputs.findIndex(row => row.localId === overlapAnchor.localId);
        }
        if (cutIdx < 0) {
            for (let i = state.outputs.length - 1; i >= 0; i--) {
                if (relayLocalIdsAfterAnchor.has(state.outputs[i].localId)) {
                    cutIdx = i;
                    break;
                }
            }
        }
        if (cutIdx < 0 && overlapSeq === anchorSeq) {
            try {
                const beforePage = await relay.readMessages({ beforeSeq: anchorSeq, limit: 100 });
                for (const message of beforePage.messages) {
                    if (message.localId) beforeLocalIds.add(message.localId);
                }
            } catch (error) {
                if (error instanceof HostedRelayReadError && error.kind === 'transient') {
                    return { outcome: 'transient_lag', reason: error.message, relaySeq: relayTailSeq };
                }
                return block('relay_messages_unavailable', relayTailSeq);
            }
            for (let i = state.outputs.length - 1; i >= 0; i--) {
                if (beforeLocalIds.has(state.outputs[i].localId)) {
                    cutIdx = i;
                    break;
                }
            }
            if (cutIdx < 0 && lastUserInput?.turnId) {
                const firstOfLastTurn = state.outputs.findIndex(row =>
                    isRecord(row.envelope) && row.envelope.turn === lastUserInput.turnId);
                if (firstOfLastTurn >= 0) {
                    cutIdx = firstOfLastTurn - 1;
                }
            }
        }
    }

    let requeuedOutputs = 0;
    let dedupedOutputs = 0;
    for (let i = 0; i < state.outputs.length; i++) {
        const row = state.outputs[i];
        const onRelay = relayLocalIdsAfterAnchor.has(row.localId) || beforeLocalIds.has(row.localId);
        if (!row.sent && onRelay) {
            row.sent = true;
            dedupedOutputs++;
        } else if (row.sent && i > cutIdx && !onRelay) {
            row.sent = false;
            requeuedOutputs++;
        }
    }

    const previousAfterSeq = state.afterSeq;
    state.afterSeq = overlapSeq;
    state.relayAnchor = overlapAnchor;
    state.relayReconciliation = {
        status: 'reconciled',
        reason: 'overlap_verified',
        localAfterSeq: previousAfterSeq,
        relaySeq: relayTailSeq,
        reconciledAfterSeq: overlapSeq,
        requeuedOutputs,
        dedupedOutputs,
        checkedAt: Date.now(),
    };
    return {
        outcome: 'reconciled',
        afterSeq: overlapSeq,
        anchor: overlapAnchor,
        previousAfterSeq,
        relaySeq: relayTailSeq,
        requeuedOutputs,
        dedupedOutputs,
        changed: true,
    };
}
