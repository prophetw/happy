import type { Theme } from '@/theme';

export type ContextStatus = {
    percent: number;
    usedTokens: number;
    windowTokens: number;
    color: string;
    /** True when the reported occupancy is larger than the model's window. */
    overWindow: boolean;
};

export function formatTokenCount(tokens: number): string {
    if (tokens < 1000) {
        return `${Math.max(0, Math.round(tokens))}`;
    }
    if (tokens < 999500) {
        return `${Math.round(tokens / 1000)}k`;
    }
    const millions = tokens / 1000000;
    return `${millions >= 10 ? Math.round(millions) : Math.round(millions * 10) / 10}M`;
}

/**
 * Context occupancy for the composer gauge.
 *
 * `contextSize` must already be a current-context measurement, not cumulative
 * billing. Until a window is known there is no honest denominator, so nothing
 * is shown rather than dividing by a guess. Over-window values stay over 100%
 * and keep the critical warning instead of being clipped to the denominator.
 */
export function getContextStatus(
    contextSize: number,
    alwaysShow: boolean,
    theme: Pick<Theme, 'colors'>,
    contextWindow: number | undefined,
): ContextStatus | null {
    if (!Number.isFinite(contextSize) || contextSize < 0) {
        return null;
    }
    if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
        return null;
    }
    const percentageUsed = (contextSize / contextWindow) * 100;
    const percentageRemaining = 100 - percentageUsed;

    let color: string;
    if (percentageRemaining <= 5) {
        color = theme.colors.warningCritical;
    } else if (percentageRemaining <= 10) {
        color = theme.colors.warning;
    } else if (alwaysShow) {
        color = theme.colors.textSecondary;
    } else {
        return null;
    }

    return {
        percent: Math.round(percentageUsed),
        usedTokens: contextSize,
        windowTokens: contextWindow,
        color,
        overWindow: percentageUsed > 100,
    };
}
