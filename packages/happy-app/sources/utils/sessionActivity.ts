import type { Session } from '@/sync/storageTypes';
import { resolveSessionActivityAt } from '@slopus/happy-wire';

/**
 * The timestamp the session list both displays and sorts on.
 *
 * Prefers the newest server-verified meaningful chat message timestamp
 * (`metadata.lastMeaningfulMessageAt` and in-memory `observedMeaningfulMessageAt`),
 * so every device agrees without regressing on stale snapshots. Falls back to
 * `lastMessageSentAt` (legacy local-only send stamp) and finally to creation.
 *
 * Kept apart from sessionUtils, which reaches for React and the translation
 * table; this is plain arithmetic over stored fields.
 */
export function getSessionActivityAt(session: Session): number {
    return resolveSessionActivityAt({
        publishedAt: session.metadata?.lastMeaningfulMessageAt,
        observedAt: session.observedMeaningfulMessageAt,
        localSentAt: session.lastMessageSentAt,
        createdAt: session.createdAt,
    });
}
