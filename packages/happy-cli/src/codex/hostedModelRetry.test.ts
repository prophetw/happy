import { describe, expect, it } from 'vitest';
import { readHostedModelTrace } from './hostedModelRetry';

const wrap = (record: Record<string, unknown>, turnId = 'turn-1') => JSON.stringify({
    spans: [
        { name: 'run_sampling_request', turn_id: turnId },
        { name: 'handle_response_stream_error', request: 'Sampling' },
    ],
    ...record,
});

describe('readHostedModelTrace', () => {
    it('parses codex_core::responses_retry WARN lines for WebSocket 429, capacity, and stream disconnects', () => {
        expect(readHostedModelTrace(wrap({
            level: 'WARN',
            target: 'codex_core::responses_retry',
            fields: {
                message: 'stream disconnected - retrying sampling request (1/5 in 264.999250276s)...',
                turn_id: 'turn-1',
                retries: 1,
                max_retries: 5,
                sampling_error: 'exceeded retry limit, last status: 429 Too Many Requests',
            },
        }))).toEqual({
            kind: 'retry_info',
            turnId: 'turn-1',
            reason: 'rate_limit',
            attempt: 1,
            maxAttempts: 5,
            delayMs: 264999,
        });

        expect(readHostedModelTrace(wrap({
            level: 'WARN',
            target: 'codex_core::responses_retry',
            fields: {
                message: 'stream disconnected - retrying sampling request (1/5 in 364.994487587s)...',
                retries: 1,
                max_retries: 5,
                sampling_error: 'Selected model is at capacity. Please try a different model.',
            },
        }))).toEqual({
            kind: 'retry_info',
            turnId: 'turn-1',
            reason: 'capacity',
            attempt: 1,
            maxAttempts: 5,
            delayMs: 364994,
        });

        expect(readHostedModelTrace(wrap({
            level: 'WARN',
            target: 'codex_core::responses_retry',
            fields: {
                message: 'stream disconnected - retrying sampling request (1/5 in 204ms)...',
                retries: 1,
                max_retries: 5,
                sampling_error: 'stream disconnected before completion: IO error: peer closed connection',
            },
        }))).toEqual({
            kind: 'retry_info',
            turnId: 'turn-1',
            reason: 'connection',
            attempt: 1,
            maxAttempts: 5,
            delayMs: 204,
        });
    });

    it('parses codex_otel.trace_safe backoff, fallback, failures, and ready signals', () => {
        expect(readHostedModelTrace(wrap({
            target: 'codex_otel.trace_safe',
            fields: { 'event.name': 'codex.retry', 'retry.delay_ms': 36000, 'retry.attempt': 2 },
        }))).toEqual({ kind: 'backoff', turnId: 'turn-1', delayMs: 36000, attempt: 2 });

        expect(readHostedModelTrace(wrap({
            target: 'codex_core::client',
            fields: { message: 'falling back to HTTP' },
        }))).toEqual({ kind: 'fallback', turnId: 'turn-1' });

        expect(readHostedModelTrace(JSON.stringify({
            target: 'codex_core::responses_retry',
            span: { name: 'handle_response_stream_error' },
            spans: [{ name: 'run_sampling_request', turn_id: 'turn-1' }],
            fields: { message: 'close' },
        }))).toEqual({ kind: 'ready', turnId: 'turn-1' });

        expect(readHostedModelTrace(wrap({
            target: 'codex_otel.trace_safe',
            fields: { 'event.name': 'codex.api_request', endpoint: '/responses', 'http.response.status_code': 429 },
        }))).toEqual({ kind: 'failure', turnId: 'turn-1', status: 429 });

        expect(readHostedModelTrace(wrap({
            target: 'codex_otel.trace_safe',
            fields: { 'event.name': 'codex.api_request', endpoint: '/responses', 'http.response.status_code': 200 },
        }))).toEqual({ kind: 'ready', turnId: 'turn-1' });

        expect(readHostedModelTrace(wrap({
            target: 'codex_otel.trace_safe',
            fields: { 'event.name': 'codex.websocket_request', success: 'true' },
        }))).toEqual({ kind: 'ready', turnId: 'turn-1' });
    });

    it('ignores non-JSON lines, lines without turn_id, and unrelated targets', () => {
        expect(readHostedModelTrace('plain stderr log')).toBeUndefined();
        expect(readHostedModelTrace(JSON.stringify({
            target: 'codex_core::responses_retry',
            spans: [{ name: 'handle_response_stream_error' }],
            fields: { message: 'stream disconnected - retrying sampling request (1/5 in 5s)...', retries: 1 },
        }))).toBeUndefined();
        expect(readHostedModelTrace(wrap({
            target: 'codex_core::responses_retry',
            fields: { message: 'unrelated debug line' },
        }))).toBeUndefined();
    });
});
