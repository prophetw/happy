import type { Session } from './storageTypes';
import type { SessionListViewItem, SessionRowData } from './storage';
import { readTestloopDotsMetadata } from './testloopDots';

/** Dots are hosted conversations, independent of development machines. */
export function testloopDotsKind(session: Pick<Session, 'metadata'>): 'workspace' | 'dot' | null {
    return readTestloopDotsMetadata(session.metadata)?.kind ?? null;
}

function isExplicitlyArchivedDot(session: Pick<Session, 'metadata'>): boolean {
    const state = session.metadata?.lifecycleState;
    return state === 'archived' || state === 'archiveRequested';
}

export function buildTestloopDotsListItem(
    sessions: readonly Session[],
    toRow: (session: Session) => SessionRowData,
): Extract<SessionListViewItem, { type: 'dots' }> | null {
    // Keep the header for a provisioned account even before its first Dot.
    // A management binding never becomes a chat row, even in shortcut order.
    const rows: SessionRowData[] = [];
    let hasWorkspace = false;
    for (const session of sessions) {
        if (isExplicitlyArchivedDot(session)) continue;
        const kind = testloopDotsKind(session);
        if (kind === 'workspace') hasWorkspace = true;
        if (kind === 'dot') rows.push(toRow(session));
    }
    if (!rows.length && !hasWorkspace) return null;
    rows.sort((left, right) => right.lastActivityAt - left.lastActivityAt || left.id.localeCompare(right.id));
    return { type: 'dots', sessions: rows };
}
