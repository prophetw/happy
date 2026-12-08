export type ContextUsageLevel = 'normal' | 'warning' | 'critical';

export function resolveStatusBarGitBranch(
    gitStatusBranch: string | null | undefined,
    metadataGitBranch: string | null | undefined,
): string | null {
    const gitBranch = gitStatusBranch?.trim();
    if (gitBranch) {
        return gitBranch;
    }

    const metadataBranch = metadataGitBranch?.trim();
    return metadataBranch || null;
}

export function clampContextSize(value: number | null | undefined, maxValue: number): number {
    if (!Number.isFinite(value) || !Number.isFinite(maxValue) || maxValue <= 0) {
        return 0;
    }

    return Math.min(Math.max(0, value ?? 0), maxValue);
}

export function getContextUsagePercentage(value: number | null | undefined, maxValue: number): number {
    if (!Number.isFinite(maxValue) || maxValue <= 0) {
        return 0;
    }

    return (clampContextSize(value, maxValue) / maxValue) * 100;
}

export function getContextUsageLevel(value: number | null | undefined, maxValue: number): ContextUsageLevel {
    const percentage = getContextUsagePercentage(value, maxValue);
    if (percentage >= 95) {
        return 'critical';
    }
    if (percentage >= 90) {
        return 'warning';
    }
    return 'normal';
}

// --- Plan rate-limit windows (agentState.usageLimits) ---

export type UsageLimitWindowLike = {
    id: string;
    label?: string;
    status?: string;
    utilization?: number | null;
    resetsAt?: number | null;
};

export type UsageLimitRefreshLike = {
    /** Open string: a newer CLI may report a state this build does not know. */
    state?: string;
    lastSuccessAt?: number | null;
    attemptedAt?: number | null;
    retryAt?: number | null;
};

export type UsageLimitsLike = {
    capturedAt: number;
    windows: UsageLimitWindowLike[];
    refresh?: UsageLimitRefreshLike | null;
} | null | undefined;

/** Local outcome of the popup-triggered refresh, not yet in agent state. */
export type UsageLimitRefreshLocal =
    | { phase: 'checking'; startedAt: number }
    | {
        phase: 'result';
        state: string;
        queriedAt: number | null;
        attemptedAt: number;
        retryAt: number | null;
    }
    | { phase: 'skipped'; reason: 'offline' | 'sleeping'; startedAt: number };

export type UsageLimitRefreshDisplay =
    | { kind: 'checking'; lastSuccessAt: number | null; capturedAt: number }
    | { kind: 'queried'; at: number }
    | { kind: 'updated'; at: number }
    | { kind: 'failed'; lastSuccessAt: number | null; capturedAt: number }
    | { kind: 'rate_limited'; retryAt: number | null; lastSuccessAt: number | null; capturedAt: number }
    | { kind: 'unsupported'; lastSuccessAt: number | null; capturedAt: number }
    | { kind: 'skipped'; reason: 'offline' | 'sleeping'; lastSuccessAt: number | null; capturedAt: number };

export type UsageLimitStatus = 'allowed' | 'allowed_warning' | 'rejected';

const CHIP_WINDOW_LABELS: Record<string, string> = {
    five_hour: '5h',
    seven_day: '7d',
};

/**
 * Trust the CLI-provided status when it's a value we know; otherwise fall
 * back to utilization thresholds so an unknown status string from a newer
 * CLI degrades instead of breaking the color mapping.
 */
export function getUsageLimitStatus(window: UsageLimitWindowLike): UsageLimitStatus {
    if (window.status === 'allowed' || window.status === 'allowed_warning' || window.status === 'rejected') {
        return window.status;
    }
    const u = window.utilization;
    if (typeof u === 'number' && Number.isFinite(u)) {
        if (u >= 100) return 'rejected';
        if (u >= 90) return 'allowed_warning';
    }
    return 'allowed';
}

export type UsageLimitChip = {
    id: string;
    shortLabel: string;
    utilization: number;
    status: UsageLimitStatus;
};

/**
 * Chips normally show only the well-known windows (5h/7d) with a numeric
 * utilization. If none exist, surface one critical unknown/unbound window so
 * a rejected or warning state can never disappear entirely. When `collapsed`
 * (narrow bar), only the window closest to its limit survives.
 */
export function getUsageLimitChips(limits: UsageLimitsLike, collapsed: boolean): UsageLimitChip[] {
    if (!limits || !Array.isArray(limits.windows)) {
        return [];
    }
    const chips: UsageLimitChip[] = [];
    for (const id of Object.keys(CHIP_WINDOW_LABELS)) {
        const window = limits.windows.find(w => w.id === id);
        if (!window) continue;
        const u = window.utilization;
        if (typeof u !== 'number' || !Number.isFinite(u)) continue;
        chips.push({
            id,
            shortLabel: CHIP_WINDOW_LABELS[id],
            utilization: Math.round(Math.min(100, Math.max(0, u))),
            status: getUsageLimitStatus(window),
        });
    }
    if (chips.length === 0) {
        const fallbackCandidates = limits.windows
            .map(window => ({ window, status: getUsageLimitStatus(window) }));
        const fallback = fallbackCandidates.find(({ status }) => status === 'rejected')
            ?? fallbackCandidates.find(({ status }) => status === 'allowed_warning');
        if (fallback) {
            const u = fallback.window.utilization;
            const utilization = typeof u === 'number' && Number.isFinite(u)
                ? Math.round(Math.min(100, Math.max(0, u)))
                : fallback.status === 'rejected' ? 100 : 90;
            chips.push({
                id: fallback.window.id,
                shortLabel: fallback.window.label?.trim()
                    || (fallback.window.id === 'plan' ? 'Plan' : fallback.window.id.replace(/_/g, ' ')),
                utilization,
                status: fallback.status,
            });
        }
    }
    if (collapsed && chips.length > 1) {
        return [chips.reduce((a, b) => (b.utilization > a.utilization ? b : a))];
    }
    return chips;
}

export type UsageLimitRow = {
    id: string;
    label: string;
    utilization: number | null;
    resetsAt: number | null;
    status: UsageLimitStatus;
};

/** All windows for the detail popover, well-known ids first. */
export function getUsageLimitRows(limits: UsageLimitsLike): UsageLimitRow[] {
    if (!limits || !Array.isArray(limits.windows)) {
        return [];
    }
    const known = Object.keys(CHIP_WINDOW_LABELS);
    const sorted = [...limits.windows].sort((a, b) => {
        const ai = known.indexOf(a.id);
        const bi = known.indexOf(b.id);
        return (ai < 0 ? known.length : ai) - (bi < 0 ? known.length : bi);
    });
    return sorted.map(w => ({
        id: w.id,
        label: w.label ?? w.id.replace(/_/g, ' '),
        utilization: typeof w.utilization === 'number' && Number.isFinite(w.utilization)
            ? Math.round(Math.min(100, Math.max(0, w.utilization)))
            : null,
        resetsAt: typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt : null,
        status: getUsageLimitStatus(w),
    }));
}

/**
 * `utilization` is always "percent used" — the wire format and the color
 * thresholds both depend on that, so the remaining view is a display-time
 * flip only.
 */
export function getUsageLimitDisplayPercentage(utilization: number, showRemaining: boolean): number {
    return showRemaining ? 100 - utilization : utilization;
}

/** Short reset moment: a clock time within a day, a date beyond that. */
export function formatUsageLimitResetTime(ms: number): string {
    const d = new Date(ms);
    if (ms - Date.now() < 22 * 3600_000) {
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** Compact age like "3m" / "2h" for the "as of" footer. */
export function formatUsageLimitAge(capturedAt: number, now: number): string {
    const deltaMin = Math.max(0, Math.floor((now - capturedAt) / 60000));
    if (deltaMin < 1) return '<1m';
    if (deltaMin < 60) return `${deltaMin}m`;
    const hours = Math.round(deltaMin / 60);
    if (hours < 48) return `${hours}h`;
    return `${Math.round(hours / 24)}d`;
}

function displayFromRefreshLike(
    refresh: UsageLimitRefreshLike,
    capturedAt: number,
): UsageLimitRefreshDisplay | null {
    switch (refresh.state) {
        case 'ok': {
            const at = typeof refresh.lastSuccessAt === 'number' && Number.isFinite(refresh.lastSuccessAt)
                ? refresh.lastSuccessAt
                : refresh.attemptedAt;
            return typeof at === 'number' && Number.isFinite(at)
                ? { kind: 'queried', at }
                : { kind: 'updated', at: capturedAt };
        }
        case 'failed':
            return { kind: 'failed', lastSuccessAt: numberOrNull(refresh.lastSuccessAt), capturedAt };
        case 'rate_limited':
            return {
                kind: 'rate_limited',
                retryAt: numberOrNull(refresh.retryAt),
                lastSuccessAt: numberOrNull(refresh.lastSuccessAt),
                capturedAt,
            };
        case 'unsupported':
            return { kind: 'unsupported', lastSuccessAt: numberOrNull(refresh.lastSuccessAt), capturedAt };
        default:
            return null;
    }
}

function numberOrNull(value: number | null | undefined): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Picks which quota provenance the popup should print.
 *
 * A refresh that completed after the last agent-state snapshot wins; otherwise
 * the state refreshed by the CLI wins, so a superseded local result never
 * replaces newer data. Without any query provenance the value keeps its own
 * capture time and is labelled "updated", never "queried".
 */
export function getUsageLimitRefreshDisplay(
    limits: UsageLimitsLike,
    local: UsageLimitRefreshLocal | null | undefined,
): UsageLimitRefreshDisplay | null {
    if (!limits) {
        return null;
    }
    const capturedAt = limits.capturedAt;
    if (local?.phase === 'checking') {
        return {
            kind: 'checking',
            lastSuccessAt: numberOrNull(limits.refresh?.lastSuccessAt),
            capturedAt,
        };
    }

    const live = limits.refresh;
    const liveAttemptedAt = typeof live?.attemptedAt === 'number' && Number.isFinite(live.attemptedAt)
        ? live.attemptedAt
        : -1;
    const localAttemptedAt = local?.phase === 'result'
        ? local.attemptedAt
        : local?.phase === 'skipped' ? local.startedAt : -1;
    const localWins = localAttemptedAt >= liveAttemptedAt;

    if (local?.phase === 'skipped' && localWins) {
        return {
            kind: 'skipped',
            reason: local.reason,
            lastSuccessAt: numberOrNull(live?.lastSuccessAt),
            capturedAt,
        };
    }

    if (local?.phase === 'result' && localWins) {
        switch (local.state) {
            case 'ok':
                return { kind: 'queried', at: local.queriedAt ?? local.attemptedAt };
            case 'offline':
                return {
                    kind: 'skipped',
                    reason: 'offline',
                    lastSuccessAt: numberOrNull(live?.lastSuccessAt),
                    capturedAt,
                };
            case 'rate_limited':
                return {
                    kind: 'rate_limited',
                    retryAt: local.retryAt,
                    lastSuccessAt: numberOrNull(live?.lastSuccessAt),
                    capturedAt,
                };
            case 'unsupported':
                return {
                    kind: 'unsupported',
                    lastSuccessAt: numberOrNull(live?.lastSuccessAt),
                    capturedAt,
                };
            default:
                return {
                    kind: 'failed',
                    lastSuccessAt: numberOrNull(live?.lastSuccessAt),
                    capturedAt,
                };
        }
    }

    if (live) {
        const liveDisplay = displayFromRefreshLike(live, capturedAt);
        if (liveDisplay) {
            return liveDisplay;
        }
    }

    return { kind: 'updated', at: capturedAt };
}
