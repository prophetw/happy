import { dotSetupZhHans } from '@/text/dotSetup';

export const DOT_SETUP_ERROR_CODES = [
    'IMPORT_ACCOUNT_MISMATCH',
    'INVALID_SETUP_CODE',
    'INVALID_ORIGIN',
    'INVALID_ACCOUNT',
    'INVALID_ACCOUNT_PROOF',
    'SECRET_NOT_ALLOWED',
    'INVALID_CHALLENGE',
    'CHALLENGE_EXPIRED',
    'LOCAL_ADMIN_ONLY',
    'INVALID_PUBLIC_ORIGIN',
    'INVALID_PROJECT_PATH',
    'PROJECT_UNAVAILABLE',
    'INVALID_MODEL_KEY',
    'MODEL_NOT_AVAILABLE',
    'MODEL_SERVICE_UNAVAILABLE',
    'RELAY_UNAVAILABLE',
    'RUNTIME_SETUP_FAILED',
    'SETUP_UNAVAILABLE',
] as const;

export type DotSetupErrorCode = (typeof DOT_SETUP_ERROR_CODES)[number];

export interface DotSetupErrorPayload {
    error?: unknown;
    errorCode?: unknown;
}

export interface ResolvedDotSetupError {
    code: DotSetupErrorCode | null;
    rawCode: string | null;
    message: string;
    isAccountMismatch: boolean;
}

const KNOWN_ERROR_CODE_SET = new Set<string>(DOT_SETUP_ERROR_CODES);

function normalizeCode(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

export function isKnownDotSetupErrorCode(value: unknown): value is DotSetupErrorCode {
    const normalized = normalizeCode(value);
    return normalized !== null && KNOWN_ERROR_CODE_SET.has(normalized);
}

/**
 * Prefer the more specific `errorCode` over the coarse `error` field when both are present
 * (e.g. legacy import status `{ error: 'RUNTIME_SETUP_FAILED', errorCode: 'IMPORT_ACCOUNT_MISMATCH' }`),
 * while still falling back to `error` if `errorCode` is absent or unrecognized.
 */
export function extractDotSetupErrorCode(payload: DotSetupErrorPayload | null | undefined): DotSetupErrorCode | null {
    if (!payload || typeof payload !== 'object') return null;
    const specific = normalizeCode(payload.errorCode);
    if (specific && KNOWN_ERROR_CODE_SET.has(specific)) {
        return specific as DotSetupErrorCode;
    }
    const coarse = normalizeCode(payload.error);
    if (coarse && KNOWN_ERROR_CODE_SET.has(coarse)) {
        return coarse as DotSetupErrorCode;
    }
    return null;
}

export type DotSetupErrorTranslator = (code: DotSetupErrorCode) => string;

function defaultTranslateError(code: DotSetupErrorCode): string {
    return dotSetupZhHans.errors[code];
}

export function resolveDotSetupConfigureError(
    payload: DotSetupErrorPayload | null | undefined,
    fallbackMessage: string = dotSetupZhHans.errors.fallback,
    translateError: DotSetupErrorTranslator = defaultTranslateError,
): ResolvedDotSetupError {
    const rawCode = normalizeCode(payload?.errorCode) ?? normalizeCode(payload?.error);
    const code = extractDotSetupErrorCode(payload);
    // Never map an unknown 401/403 response to INVALID_SETUP_CODE: only show the invalid setup code
    // prompt when the setup service explicitly returns INVALID_SETUP_CODE.
    const message = code ? translateError(code) : fallbackMessage;
    return {
        code,
        rawCode,
        message,
        isAccountMismatch: code === 'IMPORT_ACCOUNT_MISMATCH',
    };
}

export function resolveDotSetupStatusError(
    payload: DotSetupErrorPayload | null | undefined,
    fallbackMessage: string = dotSetupZhHans.errors.fallback,
    translateError: DotSetupErrorTranslator = defaultTranslateError,
): ResolvedDotSetupError | null {
    const rawCode = normalizeCode(payload?.errorCode) ?? normalizeCode(payload?.error);
    if (!rawCode) return null;
    const code = extractDotSetupErrorCode(payload);
    const message = code ? translateError(code) : fallbackMessage;
    return {
        code,
        rawCode,
        message,
        isAccountMismatch: code === 'IMPORT_ACCOUNT_MISMATCH',
    };
}
