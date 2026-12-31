import * as React from 'react';
import { SessionListViewItem, storage, useSessionListViewData, useSetting } from '@/sync/storage';
import { filterProjectGroupSessions } from '@/sync/projectGroups';

function isRowDormant(session: { dormant?: boolean; archived: boolean }): boolean {
    return Boolean(session.dormant ?? session.archived);
}

/**
 * Counts unique dormant (sleeping + historical archived) sessions in the raw
 * session list view data. Always deduplicated by session ID.
 */
export function countDormantSessions(data: readonly SessionListViewItem[] | null): number {
    if (!data) return 0;
    const seen = new Set<string>();
    for (const item of data) {
        if (item.type === 'dots' || item.type === 'bots') {
            for (const session of item.sessions) {
                if (isRowDormant(session)) seen.add(session.id);
            }
            continue;
        }
        if (item.type === 'project') {
            for (const workspace of item.project.workspaces) {
                for (const session of workspace.sessions) {
                    if (isRowDormant(session)) seen.add(session.id);
                }
            }
            continue;
        }
        if (item.type === 'session' && isRowDormant(item.session)) {
            seen.add(item.session.id);
        }
    }
    return seen.size;
}

/**
 * Applies the persistent dormant-visibility preference (`hideInactiveSessions`)
 * to the session list.
 *
 * When hidden (default), both sleeping sessions and historical archived
 * sessions are filtered out, including projects or branches that only contain
 * dormant sessions. When revealed, every dormant session expands back into its
 * original project and branch in one click.
 */
export function filterVisibleSessionListViewData(
    data: SessionListViewItem[] | null,
    hideDormantSessions: boolean,
): SessionListViewItem[] | null {
    if (!data) {
        return data;
    }

    const visibleProjects = new Map<number, SessionListViewItem>();
    const visibleProjectSources = new Set<'rig' | 'happy'>();
    data.forEach((item, index) => {
        if (item.type !== 'project') return;
        const project = hideDormantSessions
            ? filterProjectGroupSessions(item.project, (session) => !isRowDormant(session))
            : item.project;
        if (project) {
            visibleProjects.set(index, { ...item, project });
            visibleProjectSources.add(item.source);
        }
    });

    const result: SessionListViewItem[] = [];
    data.forEach((item, index) => {
        if (item.type === 'projects-header') {
            if (visibleProjectSources.has(item.source)) result.push(item);
            return;
        }
        if (item.type === 'project') {
            const project = visibleProjects.get(index);
            if (project) result.push(project);
            return;
        }
        if (item.type === 'dots' || item.type === 'bots') {
            const sessions = hideDormantSessions
                ? item.sessions.filter((session) => !isRowDormant(session))
                : item.sessions;
            if (sessions.length > 0 || (item.type === 'dots' && !item.sessions.length)) result.push({ ...item, sessions });
            return;
        }
        if (item.type === 'active-sessions') result.push(item);
    });

    let pendingHeader: SessionListViewItem | null = null;
    for (const item of data) {
        if (item.type === 'header') {
            pendingHeader = item;
            continue;
        }
        if (item.type !== 'session') continue;
        if (hideDormantSessions && isRowDormant(item.session)) continue;
        if (pendingHeader) {
            result.push(pendingHeader);
            pendingHeader = null;
        }
        result.push(item);
    }

    return result;
}

export function useVisibleSessionListViewData(): SessionListViewItem[] | null {
    const data = useSessionListViewData();
    const hideDormantSessions = useSetting('hideInactiveSessions');

    const hasMore = storage(state => state.dormantDirectoryHasMore);
    return React.useMemo(() => {
        const visible = filterVisibleSessionListViewData(data, hideDormantSessions);
        // The recent page can miss every Dot. Keep discovery reachable without
        // scanning the full directory on startup or claiming there are zero Dots.
        if (hasMore && visible && !visible.some(item => item.type === 'dots')) {
            visible.unshift({ type: 'dots', sessions: [], unresolved: true });
        }
        return visible;
    }, [data, hideDormantSessions, hasMore]);
}

/**
 * Deduplicated count of all sleeping and historical archived sessions.
 */
export function useDormantSessionsCount(): number {
    const data = useSessionListViewData();
    return React.useMemo(() => countDormantSessions(data), [data]);
}

/**
 * Whether the dormant-visibility control can change anything.
 */
export function useHasArchivedSessions(): boolean {
    return useDormantSessionsCount() > 0;
}
