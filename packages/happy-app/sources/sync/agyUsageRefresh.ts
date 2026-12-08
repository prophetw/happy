/**
 * On-demand AGY quota refresh.
 *
 * The composer's quota popup opens instantly from the last cached
 * `agentState.usageLimits`. For AGY that cache only changes at session start
 * and after a turn, so opening the popup asks the running CLI to re-read the
 * account's quota through `agy usage --json`. The query is read-only: it does
 * not start a model turn, send a chat message, or queue work behind a busy
 * turn. The CLI merges same-account in-flight queries and honors its own
 * rate-limit window, and reports the outcome so the popup can distinguish a
 * fresh value from a cached one.
 */

import { apiSocket } from './apiSocket';

export type AgyUsageRefreshState = 'ok' | 'failed' | 'rate_limited' | 'unsupported' | 'offline';

export type AgyUsageRefreshResult = {
    state: AgyUsageRefreshState;
    /** Epoch ms of the last successful query, or null when there is no record. */
    queriedAt: number | null;
    /** Epoch ms when the refresh started on the client. */
    attemptedAt: number;
    /** Epoch ms when a rate-limited query may be retried. */
    retryAt: number | null;
};

type RefreshReply = {
    state?: unknown;
    queriedAt?: unknown;
    attemptedAt?: unknown;
    retryAt?: unknown;
    error?: unknown;
};

const RPC_METHOD = 'agy-usage-refresh';

// One request per session; repeated opens while a refresh is running share it
// rather than stacking CLI queries behind each other.
const inFlight = new Map<string, Promise<AgyUsageRefreshResult>>();

function numberOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeState(value: unknown): AgyUsageRefreshState {
    return value === 'ok' || value === 'failed' || value === 'rate_limited' || value === 'unsupported'
        ? value
        : 'failed';
}

function failureFromMessage(message: string, attemptedAt: number): AgyUsageRefreshResult {
    const state: AgyUsageRefreshState = /RPC method not available|Method not found/i.test(message)
        ? 'unsupported'
        : /not connected|did not respond/i.test(message)
            ? 'offline'
            : 'failed';
    return { state, queriedAt: null, attemptedAt, retryAt: null };
}

function normalizeReply(reply: RefreshReply, attemptedAt: number): AgyUsageRefreshResult {
    return {
        state: normalizeState(reply.state),
        queriedAt: numberOrNull(reply.queriedAt),
        attemptedAt: numberOrNull(reply.attemptedAt) ?? attemptedAt,
        retryAt: numberOrNull(reply.retryAt),
    };
}

export function refreshAgyUsageLimits(sessionId: string): Promise<AgyUsageRefreshResult> {
    const existing = inFlight.get(sessionId);
    if (existing) {
        return existing;
    }

    const attemptedAt = Date.now();
    const request = apiSocket.sessionRPC<RefreshReply, {}>(sessionId, RPC_METHOD, {})
        .then((reply) => {
            // An unregistered runner throws before reaching here. A registered
            // manager with no handler answers a successful RPC with
            // `{ error: 'Method not found' }`; both mean this CLI build cannot
            // refresh quota on demand.
            if (reply && typeof reply === 'object'
                && typeof reply.error === 'string' && reply.state === undefined) {
                return failureFromMessage(reply.error, attemptedAt);
            }
            return normalizeReply(reply ?? {}, attemptedAt);
        })
        .catch((error: unknown) => failureFromMessage(
            error instanceof Error ? error.message : String(error),
            attemptedAt,
        ))
        .finally(() => {
            inFlight.delete(sessionId);
        });

    inFlight.set(sessionId, request);
    return request;
}