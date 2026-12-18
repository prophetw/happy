import type { Session } from './storageTypes';
import { isRigMetadata } from './rig';
import { testloopDotsKind } from './testloopDotsList';

const SLEEP_FLAVORS = new Set(['claude', 'codex', 'codebuddy', 'agy']);

export const SLEEP_FAILURE_BLOCKS = new Set([
    'background-process',
    'process-check-unavailable',
    'relay-checkpoint',
    'native-session-unavailable',
    'handoff-declined',
]);

export const SLEEP_BUSY_BLOCKS = new Set([
    'pending-input',
    'pending-approval',
    'native-work',
]);

export function isSleepingSession(metadata: Session['metadata'] | undefined): boolean {
    return metadata?.lifecycleState === 'sleeping'
        && (SLEEP_FLAVORS.has(metadata.flavor ?? '') || metadata.sleep?.manual === true);
}

/**
 * Legacy archived metadata whose runner is still reporting active presence.
 * Must not be falsely reported as released or batch-migrated; it may only
 * release resources through safe hibernation checks.
 */
export function isArchivedWithLiveResource(session: Session): boolean {
    return Boolean(
        session.active
        && !isSleepingSession(session.metadata)
        && (session.metadata?.lifecycleState === 'archived'
            || session.metadata?.lifecycleState === 'archiveRequested'),
    );
}

/**
 * Historical archived or disconnected non-sleeping session whose resources are
 * no longer running. Shares the unified dormant list and wake/resume entry
 * with sleeping sessions while preserving original session ID and history.
 */
export function isLegacyArchivedSession(session: Session): boolean {
    if (isSleepingSession(session.metadata)) return false;
    if (isArchivedWithLiveResource(session)) return false;
    return session.metadata?.lifecycleState === 'archived'
        || session.metadata?.lifecycleState === 'archiveRequested'
        || (!isRigMetadata(session.metadata) && !testloopDotsKind(session) && !session.active);
}

/**
 * Unified dormant classification: both truly sleeping sessions and historical
 * archived (resource-released) sessions are hidden by default behind the
 * bottom "Show sleeping (N)" toggle and expand back into their original
 * project and branch when revealed.
 */
export function isSessionDormant(
    session: Session,
    archiving?: ReadonlySet<string>,
): boolean {
    if (archiving?.has(session.id)) return true;
    if (isSleepingSession(session.metadata)) return true;
    return isLegacyArchivedSession(session);
}

/**
 * Backwards-compatible alias for `isSessionDormant`.
 */
export function isSessionArchived(
    session: Session,
    archiving: ReadonlySet<string>,
): boolean {
    return isSessionDormant(session, archiving);
}

export function hasAutoSleepFailure(metadata: Session['metadata'] | undefined): boolean {
    const block = metadata?.sleep?.block;
    return Boolean(block && SLEEP_FAILURE_BLOCKS.has(block));
}
