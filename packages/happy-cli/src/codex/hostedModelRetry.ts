import type { HostedModelRetryReason } from '../api/types';
import { parseResetTime } from '@slopus/happy-wire';

export type { HostedModelRetryReason };

// Codex 0.172 emits the scheduled sleep after deciding whether to retry.
// The span scopes HTTP retries, WS stream errors, and the silent first WS retry
// to this native sampling request, even when no JSON-RPC error is delivered.
export const hostedRetryTraceFilter = [
    'codex_otel.trace_safe=trace',
    'codex_core::session::turn[run_sampling_request]=trace',
    'codex_core::responses_retry[handle_response_stream_error]=trace',
    'codex_core::client=warn',
].join(',');

export type HostedModelTrace = { turnId: string } & (
    { kind: 'backoff'; delayMs: number; attempt?: number }
    | { kind: 'retry_info'; reason: HostedModelRetryReason; attempt?: number; maxAttempts?: number; delayMs?: number }
    | { kind: 'fallback' | 'ready' }
    | { kind: 'failure'; status: number }
);

function positiveSafeInt(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function classifySamplingError(samplingError: string): HostedModelRetryReason {
    if (/quota|usage limit|insufficient.*(?:balance|credit)/i.test(samplingError)) return 'rate_limit';
    if (/\b429\b|too many requests|rate limit/i.test(samplingError)) return 'rate_limit';
    if (/at capacity|overloaded/i.test(samplingError)) return 'capacity';
    return 'connection';
}

function parseRetryDelayMs(message: unknown): number | undefined {
    if (typeof message !== 'string') return undefined;
    const match = /\bin\s+([0-9]+(?:\.[0-9]+)?)(ms|s)\b/.exec(message);
    if (match) {
        const value = Number(match[1]);
        if (!Number.isFinite(value) || value < 0) return undefined;
        return match[2] === 'ms' ? Math.round(value) : Math.round(value * 1000);
    }
    // Retry-After header or explicit reset time (UTC/relative duration).
    const retryAfter = /retry[-_ ]?after\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)/i.exec(message);
    if (retryAfter) {
        const seconds = Number(retryAfter[1]);
        if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    }
    const resetsAt = parseResetTime(message, Date.now());
    if (resetsAt) return Math.max(0, Date.parse(resetsAt) - Date.now());
    return undefined;
}

/** Parse bounded retry and recovery signals from Codex JSON stderr lines. */
export function readHostedModelTrace(line: string, worker = false): HostedModelTrace | undefined {
    if (line.length > 64 * 1024 || line[0] !== '{') return;
    try {
        const record = JSON.parse(line);
        const fields = record?.fields;
        if (!fields) return;
        const spans = Array.isArray(record.spans) ? record.spans : [];
        // With a narrow Worker log filter, 0.177.4 supplies the turn directly on sampling retries.
        const turnId = spans.find((span: any) => span?.name === 'run_sampling_request')?.turn_id
            ?? (worker && record.target === 'codex_core::responses_retry' && fields.request === 'Sampling'
                ? fields.turn_id : undefined);
        if (typeof turnId !== 'string' || !turnId) return;
        if (record.target === 'codex_core::client' && fields.message === 'falling back to HTTP'
            && spans.some((span: any) => span?.name === 'handle_response_stream_error')) {
            return { kind: 'fallback', turnId };
        }
        if (record.target === 'codex_core::responses_retry') {
            if (fields.message === 'close' && record.span?.name === 'handle_response_stream_error') {
                return { kind: 'ready', turnId };
            }
            if (typeof fields.sampling_error === 'string'
                || typeof fields.retries === 'number'
                || (typeof fields.message === 'string' && fields.message.includes('retrying sampling request'))) {
                const samplingError = typeof fields.sampling_error === 'string' ? fields.sampling_error : '';
                const attempt = positiveSafeInt(fields.retries);
                const maxAttempts = positiveSafeInt(fields.max_retries);
                const delayMs = typeof fields.delay === 'string' && /^\d+(?:\.\d+)?(?:ms|s)$/.test(fields.delay)
                    ? parseRetryDelayMs('in ' + fields.delay) : parseRetryDelayMs(fields.message);
                return {
                    kind: 'retry_info',
                    turnId,
                    reason: classifySamplingError(samplingError),
                    ...(attempt !== undefined ? { attempt } : {}),
                    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
                    ...(delayMs !== undefined ? { delayMs } : {}),
                };
            }
            return;
        }
        if (record.target !== 'codex_otel.trace_safe') return;
        switch (fields['event.name']) {
            case 'codex.retry': {
                const delayMs = fields['retry.delay_ms'];
                if (Number.isSafeInteger(delayMs) && delayMs >= 0) {
                    const attempt = positiveSafeInt(fields['retry.attempt']);
                    return {
                        kind: 'backoff',
                        turnId,
                        delayMs,
                        ...(attempt !== undefined ? { attempt } : {}),
                    };
                }
                break;
            }
            case 'codex.api_request':
            case 'codex.websocket_connect': {
                if (fields.endpoint !== '/responses') return;
                const status = fields['http.response.status_code'] ?? 0;
                if (status === 429 || fields['error.message'] !== undefined)
                    return { kind: 'failure', turnId, status };
                if (status >= 200 && status < 300) return { kind: 'ready', turnId };
                break;
            }
            case 'codex.websocket_request':
                if (fields.success === 'true') return { kind: 'ready', turnId };
                break;
        }
    } catch { /* Other stderr lines are not model signals. */ }
    return undefined;
}
