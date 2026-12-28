import { stripLeadingTaskNotificationWrappers } from './controlMessages';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Accepts finite positive epoch timestamps only; ignores NaN, Infinity, zero and negatives. */
export function normalizeActivityTimestamp(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Monotonically takes the newest valid timestamp across out-of-order updates. */
export function mergeActivityTimestamp(...values: unknown[]): number | undefined {
    let best: number | undefined;
    for (const value of values) {
        const ts = normalizeActivityTimestamp(value);
        if (ts !== undefined && (best === undefined || ts > best)) {
            best = ts;
        }
    }
    return best;
}

/**
 * Shared activity clock used for both session-list display and ordering.
 * Cross-device server-verified timestamps (`publishedAt`, `observedAt`) win
 * monotonically over device-local send guesses (`localSentAt`) and `createdAt`.
 */
export function resolveSessionActivityAt(input: {
    publishedAt?: unknown;
    observedAt?: unknown;
    localSentAt?: unknown;
    createdAt: number;
}): number {
    const authoritative = mergeActivityTimestamp(input.publishedAt, input.observedAt);
    if (authoritative !== undefined) {
        return authoritative;
    }
    return normalizeActivityTimestamp(input.localSentAt) ?? input.createdAt;
}

function hasVisibleText(text: unknown): boolean {
    if (typeof text !== 'string') return false;
    return stripLeadingTaskNotificationWrappers(text).trim().length > 0;
}

/**
 * Determines whether a decrypted Happy message record represents user-visible
 * chat activity that should advance `lastMeaningfulMessageAt`.
 *
 * Excludes tool calls/results, thinking/reasoning, turn lifecycle events,
 * receipts, file-only attachment frames, heartbeats, sidechain traffic, and
 * service/error notices.
 */
export function isMeaningfulSessionMessage(raw: unknown): boolean {
    if (!isRecord(raw)) return false;

    if (raw.role === 'user') {
        if (!isRecord(raw.content) || raw.content.type !== 'text') return false;
        return hasVisibleText(raw.content.text);
    }

    if (raw.role === 'session') {
        const content = raw.content;
        const envelope = isRecord(content) && content.type === 'session' && isRecord(content.data)
            ? content.data
            : null;
        if (!envelope || !isRecord(envelope.ev)) return false;
        if (envelope.subagent !== undefined && envelope.subagent !== null) return false;
        if (envelope.ev.t !== 'text') return false;
        if (envelope.ev.thinking === true) return false;
        return hasVisibleText(envelope.ev.text);
    }

    if (raw.role === 'agent') {
        const content = raw.content;
        if (!isRecord(content)) return false;

        if (content.type === 'output') {
            const data = content.data;
            if (!isRecord(data) || data.isMeta === true || data.isCompactSummary === true || data.isSidechain === true) {
                return false;
            }
            if (data.type === 'assistant') {
                const message = isRecord(data.message) ? data.message : null;
                if (!message || !Array.isArray(message.content)) return false;
                return message.content.some(block => isRecord(block) && block.type === 'text' && hasVisibleText(block.text));
            }
            if (data.type === 'user') {
                const message = isRecord(data.message) ? data.message : null;
                return !!message && hasVisibleText(message.content);
            }
            if (data.type === 'result') {
                return hasVisibleText(data.result);
            }
            return false;
        }

        if (content.type === 'codex' || content.type === 'acp') {
            const data = content.data;
            if (!isRecord(data) || data.type !== 'message') return false;
            return hasVisibleText(data.message);
        }
    }

    return false;
}
