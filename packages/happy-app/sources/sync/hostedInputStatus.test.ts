import { describe, expect, it, vi } from 'vitest';

vi.mock('@/text', () => ({
    t: (key: string, params?: Record<string, unknown>) => {
        if (!params) return key;
        return `${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(',')})`;
    },
}));

import {
    formatHostedDuration,
    getHostedInputMessageStatus,
    getHostedRetryBanner,
    getHostedRetryReasonText,
    type HostedInputStatus,
} from './hostedInputStatus';

describe('hostedInputStatus helpers', () => {
    it('formats durations rounded up to seconds and minutes', () => {
        expect(formatHostedDuration(204)).toBe('message.hostedDurationSeconds(seconds=1)');
        expect(formatHostedDuration(15_000)).toBe('message.hostedDurationSeconds(seconds=15)');
        expect(formatHostedDuration(120_000)).toBe('message.hostedDurationMinutes(minutes=2)');
        expect(formatHostedDuration(264_999)).toBe('message.hostedDurationMinutesSeconds(minutes=4,seconds=25)');
    });

    it('maps retry reason variants to distinct localization keys', () => {
        const base: HostedInputStatus = { queued: [], started: ['1'], busy: true, retrying: true, rateLimited: false };
        expect(getHostedRetryReasonText(base)).toBe('message.hostedRetrying');
        expect(getHostedRetryReasonText({ ...base, rateLimited: true })).toBe('message.hostedRetryingRateLimit');
        expect(getHostedRetryReasonText({ ...base, retry: { reason: 'rate_limit' } })).toBe('message.hostedRetryingRateLimit');
        expect(getHostedRetryReasonText({ ...base, retry: { reason: 'capacity' } })).toBe('message.hostedRetryingCapacity');
        expect(getHostedRetryReasonText({ ...base, retry: { reason: 'http_fallback' } })).toBe('message.hostedRetryingHttpFallback');
        expect(getHostedRetryReasonText({ ...base, retry: { reason: 'connection' } })).toBe('message.hostedRetrying');
    });

    it('marks retrying started and queued messages as alerts with attempt and countdown details', () => {
        const now = 1_700_000_000_000;
        const input: HostedInputStatus = {
            started: ['m1'],
            queued: ['m2'],
            busy: true,
            retrying: true,
            rateLimited: true,
            retry: { reason: 'rate_limit', attempt: 2, maxAttempts: 5, delayMs: 45_000, retryAt: now + 45_000 },
        };

        expect(getHostedInputMessageStatus(input, 'm1', true, now)).toEqual({
            text: 'message.hostedRetryingRateLimit · message.hostedRetryAttempt(attempt=2,max=5) · message.hostedRetryIn(duration=message.hostedDurationSeconds(seconds=45))',
            alert: true,
            retryAt: now + 45_000,
        });
        expect(getHostedInputMessageStatus(input, 'm2', true, now)).toEqual({
            text: 'message.hostedWaitingForTurn · message.hostedRetryingRateLimit · message.hostedRetryAttempt(attempt=2,max=5) · message.hostedRetryIn(duration=message.hostedDurationSeconds(seconds=45))',
            alert: true,
            retryAt: now + 45_000,
        });
        expect(getHostedInputMessageStatus({ ...input, retrying: false, rateLimited: false, retry: null }, 'm1', true, now)).toEqual({
            text: 'message.hostedStarted',
            alert: false,
        });
        expect(getHostedInputMessageStatus({ ...input, retrying: false, rateLimited: false, retry: null }, 'm2', true, now)).toEqual({
            text: 'message.hostedWaitingForTurn',
            alert: false,
        });
        expect(getHostedInputMessageStatus(input, 'm1', false, now)).toBeUndefined();
    });

    it('keeps backward compatibility with older CLI snapshots lacking detailed retry payload', () => {
        const legacy: HostedInputStatus = {
            started: ['m1'],
            queued: ['m2'],
            busy: true,
            retrying: true,
            rateLimited: false,
        };
        expect(getHostedInputMessageStatus(legacy, 'm1', true)).toEqual({
            text: 'message.hostedRetrying',
            alert: true,
        });
        expect(getHostedInputMessageStatus(legacy, 'm2', true)).toEqual({
            text: 'message.hostedWaitingForRetry',
            alert: true,
        });
    });

    it('builds banner content with countdown, queued count, and capacity model-switch hint', () => {
        const now = 1_700_000_000_000;
        const capacity: HostedInputStatus = {
            started: ['m1'],
            queued: ['m2', 'm3'],
            busy: true,
            retrying: true,
            rateLimited: false,
            retry: { reason: 'capacity', attempt: 1, maxAttempts: 5, retryAt: now + 185_000 },
        };
        const banner = getHostedRetryBanner(capacity, true, now)!;
        expect(banner.title).toBe('message.hostedRetryingCapacity · message.hostedRetryAttempt(attempt=1,max=5)');
        expect(banner.detail).toContain('message.hostedRetryBannerDetail(duration=message.hostedDurationMinutesSeconds(minutes=3,seconds=5)');
        expect(banner.detail).toContain('message.hostedRetryBannerQueued(count=2)');
        expect(banner.detail).toContain('message.hostedRetryCapacityHint');
        expect(banner.retryAt).toBe(now + 185_000);

        expect(getHostedRetryBanner({
            started: ['m1'], queued: [], busy: true, retrying: true, rateLimited: false,
        }, true, now)).toEqual({
            title: 'message.hostedRetrying',
            detail: 'message.hostedRetryBannerDetailNow',
        });

        expect(getHostedRetryBanner(capacity, false, now)).toBeUndefined();
        expect(getHostedRetryBanner({ ...capacity, retrying: false, rateLimited: false, retry: null }, true, now)).toBeUndefined();
    });
});
