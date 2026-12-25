import { z } from 'zod';

/**
 * Structured executor failure information for turn-end events and trusted
 * service-error channels. Keep this module dependency-free (apart from zod)
 * so CLI adapters, Worker/Control, and the app share one normalizer.
 *
 * Rules:
 * - Only classify trusted structured error sources (SDK error fields, JSON-RPC
 *   error envelopes, provider turn-end error codes). Never infer state from
 *   ordinary model prose or user text.
 * - `429` alone is a transient rate limit. Quota exhaustion requires explicit
 *   quota/usage-limit/balance evidence.
 * - Time values are only set when they can be parsed deterministically
 *   (explicit timezone, relative duration, or Retry-After).
 */

export const executorFailureKinds = ['quota', 'rate_limit', 'network', 'process_interrupted', 'model_error', 'input_required', 'deterministic'] as const;
export type ExecutorFailureKind = typeof executorFailureKinds[number];
export const executorFailureKindSchema = z.enum(executorFailureKinds);

export const executorFailureActions = ['retry', 'switch_model', 'wait_input', 'continue', 'manual'] as const;
export type ExecutorFailureAction = typeof executorFailureActions[number];
const actionSchema = z.enum(executorFailureActions);
const actionListSchema = z.array(actionSchema).max(8);

export type ExecutorFailure = {
    errorCode: string;
    failureKind: ExecutorFailureKind;
    retryable: boolean;
    retryAt?: string;
    actions?: ExecutorFailureAction[];
};

export const executorFailureFields = {
    failureKind: executorFailureKindSchema.optional(),
    retryable: z.boolean().optional(),
    retryAt: z.iso.datetime().optional(),
    failureActions: actionListSchema.optional(),
};
export const executorFailureFieldsSchema = z.object(executorFailureFields);

export const executorFailureCodes: Record<string, { failureKind: ExecutorFailureKind; errorCode: string }> = {
    usageLimitExceeded: { failureKind: 'quota', errorCode: 'usageLimitExceeded' },
    usage_limit_exceeded: { failureKind: 'quota', errorCode: 'usageLimitExceeded' },
    rateLimited: { failureKind: 'rate_limit', errorCode: 'rateLimited' },
    rate_limited: { failureKind: 'rate_limit', errorCode: 'rateLimited' },
    serverOverloaded: { failureKind: 'rate_limit', errorCode: 'rateLimited' },
    networkError: { failureKind: 'network', errorCode: 'networkError' },
    network_error: { failureKind: 'network', errorCode: 'networkError' },
    processInterrupted: { failureKind: 'process_interrupted', errorCode: 'processInterrupted' },
    process_interrupted: { failureKind: 'process_interrupted', errorCode: 'processInterrupted' },
    modelError: { failureKind: 'model_error', errorCode: 'modelError' },
    model_error: { failureKind: 'model_error', errorCode: 'modelError' },
    inputRequired: { failureKind: 'input_required', errorCode: 'inputRequired' },
    verificationRequired: { failureKind: 'input_required', errorCode: 'inputRequired' },
};

export function defaultFailureActions(kind: ExecutorFailureKind): ExecutorFailureAction[] {
    switch (kind) {
        case 'quota': return ['retry', 'switch_model'];
        case 'rate_limit': return ['retry'];
        case 'network': return ['retry'];
        case 'process_interrupted': return ['retry'];
        case 'model_error': return ['switch_model'];
        case 'input_required': return ['wait_input'];
        default: return [];
    }
}

export function isRetryableFailureKind(kind: ExecutorFailureKind): boolean {
    return kind === 'quota' || kind === 'rate_limit' || kind === 'network' || kind === 'process_interrupted';
}

/** Build a complete structured failure from a canonical provider error code. */
export function failureForCode(code: string | undefined, extra?: Partial<Omit<ExecutorFailure, 'errorCode'>>): ExecutorFailure | undefined {
    if (!code) return undefined;
    const known = executorFailureCodes[code];
    if (!known) return undefined;
    const failureKind = extra?.failureKind ?? known.failureKind;
    return {
        errorCode: known.errorCode,
        failureKind,
        retryable: extra?.retryable ?? isRetryableFailureKind(failureKind),
        ...(extra?.retryAt ? { retryAt: extra.retryAt } : {}),
        actions: extra?.actions ?? defaultFailureActions(failureKind),
    };
}

export function classifyFailureCode(code: string | undefined): ExecutorFailure | undefined {
    return failureForCode(code);
}

// ---- deterministic retry time parsing ----

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_FUTURE_MS = 365 * DAY;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

function normalizeIso(ms: number, nowMs: number): string | undefined {
    if (!Number.isFinite(ms) || ms <= 0) return undefined;
    if (ms - nowMs > MAX_FUTURE_MS) return undefined;
    return new Date(Math.round(ms)).toISOString();
}

function parseDurationMs(input: string): number | undefined {
    const pattern = /(\d+(?:\.\d+)?)\s*(days?|天|d|hours?|小时|hrs?|hr|h|minutes?|分钟|分|mins?|min|m|seconds?|秒|secs?|sec|s)(?![a-z])/gi;
    let total = 0;
    let matched = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(input)) !== null) {
        const value = Number(match[1]);
        if (!Number.isFinite(value) || value < 0) return undefined;
        const unit = match[2].toLowerCase();
        const factor = /^(d|day|days|天)$/.test(unit) ? DAY
            : /^(h|hr|hrs|hour|hours|小时)$/.test(unit) ? HOUR
            : /^(m|min|mins|minute|minutes|分钟|分)$/.test(unit) ? MINUTE
            : SECOND;
        total += value * factor;
        matched += match[0].length;
    }
    if (!matched) return undefined;
    return Math.round(total);
}

/** Parse an explicit Retry-After style value (seconds, HTTP-date, ISO or duration). */
export function parseRetryAfter(value: unknown, nowMs = Date.now()): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        // Heuristic: epoch milliseconds are much larger than epoch seconds.
        if (value > 1e11) return normalizeIso(value, nowMs);
        if (value > 1e8) return normalizeIso(value * 1000, nowMs);
        return normalizeIso(nowMs + value * 1000, nowMs);
    }
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    if (!text) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
        const seconds = Number(text);
        if (!Number.isFinite(seconds) || seconds < 0) return undefined;
        return normalizeIso(nowMs + seconds * 1000, nowMs);
    }
    if (ISO_PATTERN.test(text)) return normalizeIso(Date.parse(text), nowMs);
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed) && /[A-Za-z]{3}/.test(text)) {
        // HTTP-date / textual absolute time; only accept values that include a timezone/zone name.
        return normalizeIso(parsed, nowMs);
    }
    const duration = parseDurationMs(text);
    if (duration !== undefined) return normalizeIso(nowMs + duration, nowMs);
    return undefined;
}

/** Parse a reset/retry timestamp embedded in trusted provider error text. */
export function parseResetTime(text: string, nowMs = Date.now()): string | undefined {
    if (!text) return undefined;
    const trimmed = text.trim();
    // ISO 8601 with explicit zone.
    const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(trimmed);
    if (iso) {
        const parsed = normalizeIso(Date.parse(iso[1]), nowMs);
        if (parsed) return parsed;
    }
    // Absolute local time with explicit UTC offset, e.g. "2026-12-25 14:34:05 UTC+8".
    const absolute = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[Uu][Tt][Cc]\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?|([+-])(\d{2}):?(\d{2}))/;
    const abs = absolute.exec(trimmed);
    if (abs) {
        const [, y, mo, d, h, mi, s, zone, uSign, uH, uM, sSign, sH, sM] = abs;
        const offsetSign = zone === 'Z' ? 0 : (uSign ? (uSign === '+' ? 1 : -1) : (sSign === '+' ? 1 : -1));
        const offsetHours = zone === 'Z' ? 0 : Number(uH ?? sH ?? 0);
        const offsetMinutes = zone === 'Z' ? 0 : Number(uM ?? sM ?? 0);
        const localMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0));
        const utcMs = localMs - offsetSign * (offsetHours * HOUR + offsetMinutes * MINUTE);
        const parsed = normalizeIso(utcMs, nowMs);
        if (parsed) return parsed;
    }
    // Relative duration: "Resets in 21h34m15s", "resets in 10m 27s", "10分27秒后恢复".
    if (/(?:reset|retry|available|again|resets\s+in|恢复|重置|重试)/i.test(trimmed)) {
        const duration = parseDurationMs(trimmed);
        if (duration !== undefined) {
            const parsed = normalizeIso(nowMs + duration, nowMs);
            if (parsed) return parsed;
        }
    }
    // Explicit Retry-After header inside provider text.
    const retryAfter = /retry[-_ ]?after\s*[:=]\s*([0-9]+(?:\.[0-9]+)?|[^\s,;]+)/i.exec(trimmed);
    if (retryAfter) {
        const parsed = parseRetryAfter(retryAfter[1], nowMs);
        if (parsed) return parsed;
    }
    return undefined;
}

// ---- structured provider error classification ----

const quotaEvidence = /quota\s*(?:has\s+been\s+)?exceed|quota\s+exhausted|individual\s+quota\s+reached|usage\s+limit(?:\s+exceeded|\s+reached)?|insufficient\s+(?:balance|credit|quota|funds)|balance\s+is\s+too\s+low|billing_error|余额不足|额度(?:已)?(?:用尽|耗尽|不足|受限)|使用量已超出(?:频率)?限制|配额(?:已)?(?:用尽|耗尽|不足)|套餐[^\n]{0,8}(?:用完|耗尽|限制)/i;
const rateLimitEvidence = /too\s+many\s+requests|\b429\b|rate[ _-]?limit|resource[ _-]?exhausted|overloaded|server\s+busy|at\s+capacity|temporarily\s+unavailable|\b529\b|\b503\b/i;
const networkEvidence = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|socket\s+hang\s+up|fetch\s+failed|network\s+error|connection\s+(?:reset|refused|closed|timed\s+out)|tls\s+handshake/i;
const processEvidence = /process\s+(?:exited|terminated|killed)|SIGKILL|SIGTERM|spawn\s+\S+\s+failed|unexpected\s+exit|terminated\s+unexpectedly|aborted|interrupted/i;
const modelEvidence = /invalid\s+model|unknown\s+model|model\s+not\s+found|unsupported\s+model|no\s+such\s+model|model[^\n]{0,30}not\s+available|model[^\n]{0,30}unavailable|context[ _-]?window[^\n]{0,20}(?:exceeded|exhausted)/i;
const inputEvidence = /verification\s+required|requires?\s+(?:user\s+)?(?:input|approval|permission|confirmation)|waiting\s+for\s+(?:user\s+)?input|permission\s+required|approval\s+required/i;

function normalizeActions(raw: unknown): ExecutorFailureAction[] | undefined {
    const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
    const out: ExecutorFailureAction[] = [];
    for (const value of values) {
        if (typeof value !== 'string') continue;
        const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
        const mapped: ExecutorFailureAction | undefined =
            key === 'retry' || key === 'retry_now' ? 'retry'
            : key === 'switch_model' || key === 'switchmodel' ? 'switch_model'
            : key === 'wait_input' || key === 'wait' || key === 'input' ? 'wait_input'
            : key === 'continue' || key === 'resume' ? 'continue'
            : key === 'manual' || key === 'open' ? 'manual' : undefined;
        if (mapped && !out.includes(mapped)) out.push(mapped);
        if (out.length >= 8) break;
    }
    return out.length ? out : undefined;
}

/** Explicit reset timestamps only; Retry-After is a fallback (see retryAfterAt). */
function directResetAt(source: Record<string, unknown>, nowMs: number): string | undefined {
    for (const key of ['resetsAt', 'resets_at', 'resetAt', 'reset_at', 'retryAt', 'retry_at']) {
        const value = source[key];
        if (value === undefined) continue;
        const parsed = parseRetryAfter(value, nowMs) ?? (typeof value === 'string' ? parseResetTime(value, nowMs) : undefined);
        if (parsed) return parsed;
    }
    return undefined;
}
function retryAfterValue(source: Record<string, unknown>): unknown {
    for (const key of ['retryAfter', 'retry_after']) if (source[key] !== undefined) return source[key];
    const policy = source.retry_policy;
    if (policy && typeof policy === 'object' && !Array.isArray(policy)) return retryAfterValue(policy as Record<string, unknown>);
    return undefined;
}
function resolveRetryAt(payload: Record<string, unknown>, data: Record<string, unknown>, message: string, nowMs: number): string | undefined {
    return directResetAt(payload, nowMs) ?? directResetAt(data, nowMs) ?? parseResetTime(message, nowMs)
        ?? parseRetryAfter(retryAfterValue(payload) ?? retryAfterValue(data), nowMs);
}

function classifyEvidence(text: string, statusCode: number | undefined, explicitErrorCode: unknown, actions: unknown, retryAt: string | undefined): ExecutorFailure | undefined {
    const explicit = typeof explicitErrorCode === 'string' ? classifyFailureCode(explicitErrorCode) : undefined;
    if (explicit) return { ...explicit, ...(retryAt ? { retryAt } : {}), ...(normalizeActions(actions) ? { actions: normalizeActions(actions) } : {}) };
    if (quotaEvidence.test(text) || statusCode === 402 && /(?:payment|required|balance|credit|quota|limit|额度|余额)/i.test(text)) {
        return { errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true,
            ...(retryAt ? { retryAt } : {}), actions: normalizeActions(actions) ?? defaultFailureActions('quota') };
    }
    if (rateLimitEvidence.test(text) || statusCode === 429 || statusCode === 529) {
        return { errorCode: 'rateLimited', failureKind: 'rate_limit', retryable: true,
            ...(retryAt ? { retryAt } : {}), actions: normalizeActions(actions) ?? defaultFailureActions('rate_limit') };
    }
    if (networkEvidence.test(text)) {
        return { errorCode: 'networkError', failureKind: 'network', retryable: true,
            ...(retryAt ? { retryAt } : {}), actions: normalizeActions(actions) ?? defaultFailureActions('network') };
    }
    if (processEvidence.test(text)) {
        return { errorCode: 'processInterrupted', failureKind: 'process_interrupted', retryable: true,
            ...(retryAt ? { retryAt } : {}), actions: normalizeActions(actions) ?? defaultFailureActions('process_interrupted') };
    }
    if (modelEvidence.test(text)) {
        return { errorCode: 'modelError', failureKind: 'model_error', retryable: false,
            ...(retryAt ? { retryAt } : {}), actions: normalizeActions(actions) ?? defaultFailureActions('model_error') };
    }
    if (inputEvidence.test(text)) {
        return { errorCode: 'inputRequired', failureKind: 'input_required', retryable: false,
            ...(retryAt ? { retryAt } : {}), actions: normalizeActions(actions) ?? defaultFailureActions('input_required') };
    }
    return undefined;
}

function parseStructuredEnvelope(trimmed: string): Record<string, unknown> | undefined {
    // Match the executor's own synchronous error envelope, optionally prefixed by "Error:".
    const start = trimmed.indexOf('{');
    if (start < 0) return undefined;
    const prefix = trimmed.slice(0, start).trim();
    if (prefix && !/^Error:\s*$/i.test(prefix)) return undefined;
    if (trimmed.length - start > 4000) return undefined;
    try {
        const parsed = JSON.parse(trimmed.slice(start).trim());
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
        return parsed as Record<string, unknown>;
    } catch {
        return undefined;
    }
}

/**
 * Normalize a trusted service-channel error text (CodeBuddy/AGY JSON-RPC
 * envelope, AGY quota notice) into a structured failure. Returns undefined for
 * arbitrary prose or unrecognized text.
 */
export function classifyExecutorServiceError(text: string, nowMs = Date.now()): ExecutorFailure | undefined {
    if (typeof text !== 'string') return undefined;
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    const payload = parseStructuredEnvelope(trimmed);
    if (payload) {
        const data = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
            ? payload.data as Record<string, unknown> : {};
        const code = payload.code;
        const message = typeof payload.message === 'string' ? payload.message
            : typeof data.message === 'string' ? data.message : '';
        if ((typeof code !== 'number' && typeof code !== 'string') || !message) return undefined;
        const statusRaw = payload.statusCode ?? data.statusCode ?? payload.status ?? data.status;
        const statusCode = typeof statusRaw === 'number' ? statusRaw
            : typeof statusRaw === 'string' && /^\d+$/.test(statusRaw) ? Number(statusRaw) : undefined;
        const combined = `${String(code)} ${message} ${typeof payload.error === 'string' ? payload.error : ''}`;
        const retryAt = resolveRetryAt(payload, data, message, nowMs);
        const failure = classifyEvidence(combined, statusCode, payload.errorCode ?? data.errorCode,
            payload.actions ?? data.actions ?? payload.action ?? data.action, retryAt);
        return failure ? { ...failure, ...(failure.retryAt ?? retryAt ? { retryAt: failure.retryAt ?? retryAt } : {}) } : undefined;
    }
    // Non-JSON service messages: only an explicit trusted service prefix or
    // anchored provider quota notice. Ordinary prose is never guessed as quota.
    const providerNotice = /^(?:Error:|⚠)/.test(trimmed)
        || /^(?:Quota exceeded|Individual quota reached|Usage limit|Insufficient (?:balance|credit|quota)|余额不足|您的使用量已超出|额度已|配额已)/i.test(trimmed);
    if (!providerNotice) return undefined;
    const retryAt = parseResetTime(trimmed, nowMs);
    if (quotaEvidence.test(trimmed)) {
        return { errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true,
            ...(retryAt ? { retryAt } : {}), actions: defaultFailureActions('quota') };
    }
    if (rateLimitEvidence.test(trimmed) || networkEvidence.test(trimmed)
        || processEvidence.test(trimmed) || modelEvidence.test(trimmed) || inputEvidence.test(trimmed)) {
        return classifyEvidence(trimmed, undefined, undefined, undefined, retryAt);
    }
    return undefined;
}

/** Classify a Codex `codexErrorInfo` value (string or single-key object). */
export function classifyCodexErrorInfo(info: unknown, nowMs = Date.now(), message?: string): ExecutorFailure | undefined {
    const code = typeof info === 'string' ? info
        : info && typeof info === 'object' && !Array.isArray(info) ? Object.keys(info)[0] : undefined;
    if (!code) return undefined;
    const retryAt = parseResetTime(message ?? '', nowMs);
    if (/usageLimitExceeded|quota/i.test(code)) return { ...failureForCode('usageLimitExceeded')!, ...(retryAt ? { retryAt } : {}) };
    if (/serverOverloaded|rateLimit|tooManyRequests|internalServerError|responseTooManyFailedAttempts/i.test(code)) {
        return { errorCode: 'rateLimited', failureKind: 'rate_limit', retryable: true, ...(retryAt ? { retryAt } : {}), actions: ['retry'] };
    }
    if (/streamDisconnected|connection|network|transportError|timeout/i.test(code)) {
        return { errorCode: 'networkError', failureKind: 'network', retryable: true, ...(retryAt ? { retryAt } : {}), actions: ['retry'] };
    }
    if (/contextWindowExceeded|modelNotAvailable|unsupportedModel|modelCapabilities/i.test(code)) return failureForCode('modelError');
    if (/cancelled|interrupted|aborted/i.test(code)) return failureForCode('processInterrupted');
    return undefined;
}

/** Classify a Claude Code SDK result/error payload without scanning session history. */
export function classifyClaudeResult(result: {
    is_error?: boolean;
    subtype?: string;
    apiErrorStatus?: number;
    result?: string;
    errors?: readonly string[];
    rate_limit_info?: { status?: string; resetsAt?: number; resets_at?: number };
    assistantError?: string;
}, nowMs = Date.now()): ExecutorFailure | undefined {
    const errors = Array.isArray(result.errors) ? result.errors.filter((item): item is string => typeof item === 'string') : [];
    const text = [result.result ?? '', ...errors, result.assistantError ?? ''].join(' ').trim();
    const resetsAtRaw = result.rate_limit_info?.resetsAt ?? result.rate_limit_info?.resets_at;
    const retryAt = resetsAtRaw !== undefined ? parseRetryAfter(resetsAtRaw, nowMs) : parseResetTime(text, nowMs);
    const status = result.apiErrorStatus;
    if (result.assistantError === 'authentication_failed' || status === 401 || status === 403 && !quotaEvidence.test(text)) {
        return undefined; // authentication failures are not recoverable quota failures
    }
    if (result.assistantError === 'billing_error' || quotaEvidence.test(text)) {
        return { errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true,
            ...(retryAt ? { retryAt } : {}), actions: defaultFailureActions('quota') };
    }
    if (result.assistantError === 'rate_limit' || result.rate_limit_info?.status === 'rejected' || status === 429 || status === 529
        || rateLimitEvidence.test(text)) {
        return { errorCode: 'rateLimited', failureKind: 'rate_limit', retryable: true,
            ...(retryAt ? { retryAt } : {}), actions: defaultFailureActions('rate_limit') };
    }
    if (result.assistantError === 'overloaded' || status === 503 || status === 502 || status === 504) {
        return { errorCode: 'rateLimited', failureKind: 'rate_limit', retryable: true,
            ...(retryAt ? { retryAt } : {}), actions: defaultFailureActions('rate_limit') };
    }
    if (networkEvidence.test(text) || result.assistantError === 'network_error') {
        return { errorCode: 'networkError', failureKind: 'network', retryable: true,
            ...(retryAt ? { retryAt } : {}), actions: defaultFailureActions('network') };
    }
    if (modelEvidence.test(text)) {
        return { errorCode: 'modelError', failureKind: 'model_error', retryable: false,
            ...(retryAt ? { retryAt } : {}), actions: defaultFailureActions('model_error') };
    }
    return undefined;
}

/** Classify an AGY result/status error message (stream-json / ACP / hosted). */
export function classifyAgyFailure(text: string, nowMs = Date.now(), explicit?: unknown): ExecutorFailure | undefined {
    const explicitFailure = typeof explicit === 'string' ? classifyFailureCode(explicit) : undefined;
    if (explicitFailure) {
        const retryAt = parseResetTime(text, nowMs);
        return { ...explicitFailure, ...(retryAt ? { retryAt } : {}) };
    }
    const retryAt = parseResetTime(text, nowMs);
    if (quotaEvidence.test(text)) {
        return { errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true,
            ...(retryAt ? { retryAt } : {}), actions: defaultFailureActions('quota') };
    }
    return classifyExecutorServiceError(text, nowMs) ?? (rateLimitEvidence.test(text) ? {
        errorCode: 'rateLimited', failureKind: 'rate_limit', retryable: true,
        ...(retryAt ? { retryAt } : {}), actions: defaultFailureActions('rate_limit'),
    } : undefined);
}

export const executorFailureWireFields = executorFailureFields;
export type ExecutorFailureWireFields = z.infer<typeof executorFailureFieldsSchema>;

/** Spreadable wire fields for turn-end / service envelopes. */
export function executorFailureWire(failure: Partial<ExecutorFailure> | undefined) {
    if (!failure) return {};
    return {
        ...(failure.failureKind ? { failureKind: failure.failureKind } : {}),
        ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}),
        ...(failure.retryAt ? { retryAt: failure.retryAt } : {}),
        ...(failure.actions?.length ? { failureActions: failure.actions } : {}),
    };
}
