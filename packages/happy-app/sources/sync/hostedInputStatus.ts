import type { AgentState } from '@/sync/storageTypes';
import { t } from '@/text';

export type HostedInputStatus = NonNullable<AgentState['hostedInputStatus']>;

export type HostedInputMessageStatus = {
    text: string;
    alert: boolean;
    retryAt?: number;
};

export type HostedRetryBannerContent = {
    title: string;
    detail: string;
    retryAt?: number;
};

/** Format remaining backoff duration in whole rounded-up seconds/minutes. */
export function formatHostedDuration(ms: number): string {
    const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes > 0 && seconds > 0) return t('message.hostedDurationMinutesSeconds', { minutes, seconds });
    if (minutes > 0) return t('message.hostedDurationMinutes', { minutes });
    return t('message.hostedDurationSeconds', { seconds });
}

/** Return the localized retry/reconnecting label for an active hosted turn. */
export function getHostedRetryReasonText(input: HostedInputStatus): string {
    const reason = input.retry?.reason;
    if (reason === 'rate_limit' || (!reason && input.rateLimited)) {
        return t('message.hostedRetryingRateLimit');
    }
    if (reason === 'capacity') {
        return t('message.hostedRetryingCapacity');
    }
    if (reason === 'http_fallback') {
        return t('message.hostedRetryingHttpFallback');
    }
    return t('message.hostedRetrying');
}

function formatAttemptText(retry: HostedInputStatus['retry']): string | undefined {
    if (!retry?.attempt) return undefined;
    return retry.maxAttempts
        ? t('message.hostedRetryAttempt', { attempt: retry.attempt, max: retry.maxAttempts })
        : t('message.hostedRetryAttemptCount', { attempt: retry.attempt });
}

function formatHostedRetrySuffix(input: HostedInputStatus, now: number): string {
    const parts: string[] = [];
    const attemptText = formatAttemptText(input.retry);
    if (attemptText) parts.push(attemptText);
    const retryAt = input.retry?.retryAt;
    if (typeof retryAt === 'number' && retryAt > now) {
        parts.push(t('message.hostedRetryIn', { duration: formatHostedDuration(retryAt - now) }));
    }
    return parts.join(' · ');
}

/** Compute per-message hosted delivery/retry status and whether it requires a red alert. */
export function getHostedInputMessageStatus(
    input: HostedInputStatus | null | undefined,
    serverId: string | undefined,
    sessionActive: boolean,
    now = Date.now(),
): HostedInputMessageStatus | undefined {
    if (!input || !serverId) return undefined;
    const retryAt = input.retry?.retryAt;
    if (input.started.includes(serverId)) {
        if (!sessionActive) return undefined;
        if (input.retrying) {
            const reasonText = getHostedRetryReasonText(input);
            const suffix = formatHostedRetrySuffix(input, now);
            return {
                text: suffix ? `${reasonText} · ${suffix}` : reasonText,
                alert: true,
                ...(retryAt !== undefined ? { retryAt } : {}),
            };
        }
        return { text: t('message.hostedStarted'), alert: false };
    }
    if (input.queued.includes(serverId)) {
        if (input.retrying && sessionActive) {
            if (input.retry) {
                const reasonText = getHostedRetryReasonText(input);
                const suffix = formatHostedRetrySuffix(input, now);
                return {
                    text: suffix
                        ? `${t('message.hostedWaitingForTurn')} · ${reasonText} · ${suffix}`
                        : `${t('message.hostedWaitingForTurn')} · ${reasonText}`,
                    alert: true,
                    ...(retryAt !== undefined ? { retryAt } : {}),
                };
            }
            return { text: t('message.hostedWaitingForRetry'), alert: true };
        }
        if (input.busy && sessionActive) {
            return { text: t('message.hostedWaitingForTurn'), alert: false };
        }
        if (input.rateLimited) {
            return {
                text: t('message.hostedRateLimited'),
                alert: true,
                ...(retryAt !== undefined ? { retryAt } : {}),
            };
        }
        return { text: t('message.hostedDelivered'), alert: false };
    }
    return undefined;
}

/** Compute prominent composer-adjacent retry banner copy when the active turn is retrying. */
export function getHostedRetryBanner(
    input: HostedInputStatus | null | undefined,
    sessionActive: boolean,
    now = Date.now(),
): HostedRetryBannerContent | undefined {
    if (!sessionActive || !input || (!input.retrying && !input.rateLimited)) {
        return undefined;
    }
    const reasonText = getHostedRetryReasonText(input);
    const attemptText = formatAttemptText(input.retry);
    const title = attemptText ? `${reasonText} · ${attemptText}` : reasonText;
    const retryAt = input.retry?.retryAt;
    const detailParts: string[] = [];
    if (typeof retryAt === 'number' && retryAt > now) {
        const time = new Date(retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        detailParts.push(t('message.hostedRetryBannerDetail', {
            duration: formatHostedDuration(retryAt - now),
            time,
        }));
    } else {
        detailParts.push(t('message.hostedRetryBannerDetailNow'));
    }
    if (input.queued.length > 0 && input.busy) {
        detailParts.push(t('message.hostedRetryBannerQueued', { count: input.queued.length }));
    }
    if (input.retry?.reason === 'capacity') {
        detailParts.push(t('message.hostedRetryCapacityHint'));
    }
    return {
        title,
        detail: detailParts.join(' · '),
        ...(retryAt !== undefined ? { retryAt } : {}),
    };
}
