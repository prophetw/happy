import { readDotDispatchModels, type DotDispatchModelsPolicy } from '@slopus/happy-wire';

/**
 * Effective Dot dispatch policy for this daemon, read from the Happy KV store.
 *
 * The value is owner-edited in the app and owned by the account behind the
 * daemon's own access token, so connections cannot read another account's
 * policy. Reads are short-lived and single-flight; a failed refresh keeps the
 * last known policy (a transient relay error must not silently re-expose a
 * model the owner hid). Missing records yield an empty policy. An unavailable
 * first read returns undefined so the daemon withholds its launch catalog.
 */
export type DotDispatchModelsReader = {
    /** Latest policy, refreshed when older than the TTL. Never throws. */
    get(requireFresh?: boolean): Promise<DotDispatchModelsPolicy | undefined>;
    /** Force a read; used by tests and explicit refreshes. */
    refresh(): Promise<void>;
};

type Snapshot = {
    serverUrl: string;
    token: string;
    policy?: DotDispatchModelsPolicy;
    checkedAt: number;
};

export function createDotDispatchModelsReader(deps: {
    machineId?: string;
    serverUrl: () => string;
    token: () => string;
    now?: () => number;
    ttlMs?: number;
    timeoutMs?: number;
}): DotDispatchModelsReader {
    // Bind the cache to the machine authenticated at startup, never a caller's requested target.
    const { machineId } = deps;
    const now = deps.now ?? Date.now, ttlMs = deps.ttlMs ?? 10_000, timeoutMs = deps.timeoutMs ?? 5_000;
    let snapshot: Snapshot | undefined;
    let inFlight: Promise<boolean> | undefined;
    const current = (serverUrl: string, token: string) => snapshot?.serverUrl === serverUrl && snapshot.token === token ? snapshot : undefined;
    const read = async () => {
        const serverUrl = deps.serverUrl().replace(/\/$/, ''), token = deps.token();
        let policy: DotDispatchModelsPolicy | undefined;
        try {
            const result = await readDotDispatchModels(serverUrl, token, AbortSignal.timeout(timeoutMs), machineId);
            policy = result.policy;
        } catch {
            // A cached selection remains useful for discovery, but cannot prove current approval.
        }
        const previous = current(serverUrl, token);
        snapshot = { serverUrl, token, policy: policy ?? previous?.policy, checkedAt: now() };
        return policy !== undefined;
    };
    return {
        async get(requireFresh = false) {
            const serverUrl = deps.serverUrl().replace(/\/$/, ''), token = deps.token();
            const fresh = current(serverUrl, token);
            if (!requireFresh && fresh && now() - fresh.checkedAt < ttlMs) return fresh.policy;
            // A launch after revocation cannot share a read started before that save.
            if (requireFresh && inFlight) await inFlight;
            if (!inFlight) inFlight = read().finally(() => { inFlight = undefined; });
            const verified = await inFlight;
            if (requireFresh && !verified) return undefined;
            return current(serverUrl, token)?.policy;
        },
        async refresh() {
            if (!inFlight) inFlight = read().finally(() => { inFlight = undefined; });
            await inFlight;
        },
    };
}
