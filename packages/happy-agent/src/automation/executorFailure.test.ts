import { expect, it } from 'vitest';
import { classifyExecutorServiceError, projectMessage, readTurnResult } from './sessionRead';

const quotaText = 'Error: {"code":-32003,"message":"Quota exceeded: 429 too many requests (01a2a6de/01a2a6ad)"}';
const serviceRow = (text: string, turnID = 'turn-1') => ({
    id: 'ev-1', seq: 11,
    content: { role: 'session', content: { role: 'agent', turn: turnID, ev: { t: 'service', text } } },
});

it('normalizes only structured executor service envelopes into failure codes', () => {
    expect(classifyExecutorServiceError(quotaText)).toMatchObject({ errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true });
    expect(classifyExecutorServiceError('Error: {"code":-32001,"message":"429 Too Many Requests"}')).toMatchObject(
        { errorCode: 'rateLimited', failureKind: 'rate_limit', retryable: true });
    expect(classifyExecutorServiceError('Error: {"code":-32000,"message":"fetch failed: ECONNRESET"}')).toMatchObject(
        { errorCode: 'networkError', failureKind: 'network', retryable: true });
    expect(classifyExecutorServiceError('Error: {"code":-32000,"message":"process exited with SIGKILL"}')).toMatchObject(
        { errorCode: 'processInterrupted', failureKind: 'process_interrupted', retryable: true });
    expect(classifyExecutorServiceError('Error: {"code":-32602,"message":"unknown model foo"}')).toMatchObject(
        { errorCode: 'modelError', failureKind: 'model_error', retryable: false });
    expect(classifyExecutorServiceError('429 too many requests, quota exceeded, please retry')).toBeUndefined();
    expect(classifyExecutorServiceError('Error: {"code":-32000,"message":"429 too many requests"}')).toMatchObject(
        { errorCode: 'rateLimited', failureKind: 'rate_limit' });
});

it('projects service-channel executor errors with structured diagnostics and never marks prose as serviceError', () => {
    expect(projectMessage(serviceRow(quotaText), true)).toMatchObject({
        kind: 'text', turnID: 'turn-1', serviceError: true, errorCode: 'usageLimitExceeded', failureKind: 'quota',
    });
    expect(projectMessage(serviceRow('Error: {"code":-32001,"message":"429 Too Many Requests"}'), true)).toMatchObject({
        kind: 'text', serviceError: true, errorCode: 'rateLimited', failureKind: 'rate_limit',
    });
    // Ordinary assistant prose (even mentioning quota/429) stays plain text.
    expect(projectMessage({
        id: 'ev-2', seq: 12,
        content: { role: 'session', content: { role: 'agent', turn: 'turn-1', ev: { t: 'text', text: quotaText } } },
    }, true)).not.toHaveProperty('errorCode');
    // Service errors are hidden unless explicitly requested.
    expect(projectMessage(serviceRow(quotaText), false)).toMatchObject({ kind: 'omitted' });
});


it('parses trustworthy reset times (UTC offset, relative duration, Retry-After) without guessing timezones', () => {
    const { parseResetTime, parseRetryAfter } = require('@slopus/happy-wire');
    const now = Date.parse('2026-12-25T05:00:00Z');
    expect(parseResetTime('将在 2026-12-25 14:34:05 UTC+8 重置', now)).toBe('2026-12-25T06:34:05.000Z');
    expect(parseResetTime('Resets in 21h34m15s.', now)).toBe('2026-12-26T02:34:15.000Z');
    expect(parseResetTime('将在 10分27秒后恢复', now)).toBe('2026-12-25T05:10:27.000Z');
    expect(parseRetryAfter(30, now)).toBe('2026-12-25T05:00:30.000Z');
    // No explicit timezone means no trusted reset timestamp.
    expect(parseResetTime('将在 2026-12-25 14:34:05 重置', now)).toBeUndefined();
});

it('distinguishes quota evidence from transient 429 and overload', () => {
    const now = Date.parse('2026-12-25T05:00:00Z');
    expect(classifyExecutorServiceError('Error: {"code":-32003,"message":"Quota exceeded: 429 too many requests","data":{"statusCode":429,"retry_policy":{"retry_after":30},"actions":["SWITCH_MODEL","RETRY"]}}', now))
        .toMatchObject({ errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true, retryAt: '2026-12-25T05:00:30.000Z',
            actions: ['switch_model', 'retry'] });
    expect(classifyExecutorServiceError('Error: {"code":-32001,"message":"429 Too Many Requests"}', now))
        .toMatchObject({ errorCode: 'rateLimited', failureKind: 'rate_limit', retryable: true });
    expect(classifyExecutorServiceError('Error: {"code":-32001,"message":"server overloaded (529)"}', now))
        .toMatchObject({ errorCode: 'rateLimited', failureKind: 'rate_limit' });
    expect(classifyExecutorServiceError('用户说 429 quota exceeded', now)).toBeUndefined();
    expect(classifyExecutorServiceError('您的使用量已超出频率限制，将在 2026-12-25 14:34:05 UTC+8 重置', now))
        .toMatchObject({ errorCode: 'usageLimitExceeded', failureKind: 'quota', retryAt: '2026-12-25T06:34:05.000Z' });
    expect(classifyExecutorServiceError('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 21h34m15s.', now))
        .toMatchObject({ errorCode: 'usageLimitExceeded', failureKind: 'quota', retryAt: '2026-12-26T02:34:15.000Z' });
});


it('normalizes real Codex, Claude Code and AGY provider failure formats into one structured shape', () => {
    const { classifyAgyFailure, classifyClaudeResult, classifyCodexErrorInfo, parseRetryAfter } = require('@slopus/happy-wire');
    const now = Date.parse('2026-12-25T05:00:00Z');
    expect(classifyCodexErrorInfo('usageLimitExceeded', now, 'quota reset at 2026-12-25T06:34:05Z')).toMatchObject({
        errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z' });
    expect(classifyCodexErrorInfo({ serverOverloaded: {} }, now)).toMatchObject({ errorCode: 'rateLimited', failureKind: 'rate_limit', retryable: true });
    expect(classifyCodexErrorInfo({ streamDisconnected: { httpStatusCode: 502 } }, now)).toMatchObject({ errorCode: 'networkError', failureKind: 'network' });
    expect(classifyCodexErrorInfo('contextWindowExceeded', now)).toMatchObject({ errorCode: 'modelError', failureKind: 'model_error', retryable: false });

    expect(classifyClaudeResult({ is_error: true, subtype: 'error_during_execution', assistantError: 'billing_error', result: 'balance is too low' }, now))
        .toMatchObject({ errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true });
    expect(classifyClaudeResult({ is_error: true, subtype: 'error_during_execution', apiErrorStatus: 429,
        rate_limit_info: { status: 'rejected', resetsAt: Math.floor((now + 60_000) / 1000) } }, now))
        .toMatchObject({ errorCode: 'rateLimited', failureKind: 'rate_limit', retryable: true, retryAt: '2026-12-25T05:01:00.000Z' });
    expect(classifyClaudeResult({ is_error: true, subtype: 'error_during_execution', assistantError: 'network_error' }, now))
        .toMatchObject({ errorCode: 'networkError', failureKind: 'network' });
    expect(classifyClaudeResult({ is_error: true, subtype: 'error_during_execution', result: 'unknown model claude-x' }, now))
        .toMatchObject({ errorCode: 'modelError', failureKind: 'model_error', retryable: false });
    // Authentication failures are not recoverable quota failures.
    expect(classifyClaudeResult({ is_error: true, assistantError: 'authentication_failed' }, now)).toBeUndefined();

    expect(classifyAgyFailure('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 21h34m15s.', now))
        .toMatchObject({ errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true, retryAt: '2026-12-26T02:34:15.000Z' });
    expect(classifyAgyFailure('429 Too Many Requests: temporary rate limit', now))
        .toMatchObject({ errorCode: 'rateLimited', failureKind: 'rate_limit', retryable: true });
    expect(parseRetryAfter('Wed, 25 Dec 2026 06:00:00 GMT', now)).toBe('2026-12-25T06:00:00.000Z');
});

it('preserves service errors when includeSchedulingEvidence=true and in compact readTurnResult alongside partial output', async () => {
    // Scheduling projection must NOT swallow service errors into turn-activity, while keeping ordinary service notes as turn-activity.
    expect(projectMessage(serviceRow(quotaText), true, undefined, true, true)).toMatchObject({
        kind: 'text', turnID: 'turn-1', serviceError: true, errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true,
    });
    expect(projectMessage(serviceRow('⚠ Individual quota reached. Resets in 1h.'), true, undefined, true, true)).toMatchObject({
        kind: 'text', turnID: 'turn-1', serviceError: true, errorCode: 'usageLimitExceeded', failureKind: 'quota',
    });
    expect(projectMessage(serviceRow('Model switched to gpt-5'), true, undefined, true, true)).toMatchObject({
        kind: 'turn-activity', turnID: 'turn-1',
    });

    // Compact readTurnResult preserves both partial output emitted before quota and structured serviceError metadata.
    const rows = [
        { id: 'm-14', seq: 14, localId: null, content: { role: 'session', content: { role: 'agent', turn: 'turn-1', ev: { t: 'turn-end', status: 'failed' } } } },
        { id: 'm-13', seq: 13, localId: null, content: { role: 'session', content: { role: 'agent', turn: 'turn-1', ev: { t: 'service', text: quotaText } } } },
        { id: 'm-12', seq: 12, localId: null, content: { role: 'session', content: { role: 'agent', turn: 'turn-1', ev: { t: 'text', text: 'Partial progress: edited module A' } } } },
        { id: 'm-11', seq: 11, localId: null, content: { role: 'session', content: { role: 'agent', turn: 'turn-1', ev: { t: 'turn-start' } } } },
    ];
    const compact = await readTurnResult(async () => ({ messages: rows, hasMore: false }), 'turn-1', true);
    expect(compact.ready).toBe(true);
    expect(compact.outcome).toBe('failed');
    expect(compact.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'text', text: 'Partial progress: edited module A' }),
        expect.objectContaining({ kind: 'text', serviceError: true, errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true }),
    ]));
    expect(compact.messages.find(m => m.kind === 'text' && m.text.includes('Partial progress'))).not.toHaveProperty('serviceError');
});
