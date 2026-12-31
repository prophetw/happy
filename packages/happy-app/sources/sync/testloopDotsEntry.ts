import { readTestloopDotsMetadata } from './testloopDots';

type EntrySession = { id: string; metadata: unknown; createdAt?: number; updatedAt?: number; active?: boolean };
export type DotsWorkspaceChoice = {
    sessionId: string;
    workspaceId: string;
    archived: boolean;
    active: boolean;
    dotCount: number;
};
type Reference = Pick<DotsWorkspaceChoice, 'sessionId' | 'workspaceId' | 'dotCount'> & { anyDotActive: boolean };
export type DotsWorkspaceDiscovery = { canceled: boolean; workspaces: DotsWorkspaceChoice[]; unresolved: number };
export type DotsWorkspaceDiscoveryDependencies = {
    refreshSessions: (signal?: AbortSignal) => Promise<void>;
    readSessions: () => readonly EntrySession[];
    ensureSessionReady: (sessionId: string) => Promise<void>;
    readSession: (sessionId: string) => EntrySession | null | undefined;
    isCurrent: () => boolean;
    signal?: AbortSignal;
};

function explicitlyArchived(session: EntrySession) {
    const metadata = session.metadata;
    const lifecycle = metadata && typeof metadata === 'object' && 'lifecycleState' in metadata ? metadata.lifecycleState : null;
    return lifecycle === 'archived' || lifecycle === 'archiving' || lifecycle === 'archiveRequested';
}

/** Reads the raw account session collection, independent of display groups and archive filters. */
function workspaceReferences(sessions: readonly EntrySession[]) {
    const refs = new Map<string, Reference>();
    for (const session of sessions) {
        const binding = readTestloopDotsMetadata(session.metadata);
        if (!binding) continue;
        const sessionId = binding.kind === 'workspace' ? session.id : binding.workspaceSessionId;
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) continue;
        const key = `${binding.workspaceId}:${sessionId}`;
        const ref = refs.get(key) ?? { workspaceId: binding.workspaceId, sessionId, dotCount: 0, anyDotActive: false };
        if (binding.kind === 'dot' && !explicitlyArchived(session)) {
            ref.dotCount++;
            if (session.active) ref.anyDotActive = true;
        }
        refs.set(key, ref);
    }
    return [...refs.values()];
}

export function matchesDotsWorkspace(choice: Pick<DotsWorkspaceChoice, 'sessionId' | 'workspaceId'>,
    session: EntrySession | null | undefined) {
    const binding = readTestloopDotsMetadata(session?.metadata);
    return !!session && session.id === choice.sessionId && binding?.kind === 'workspace'
        && binding.workspaceId === choice.workspaceId;
}

async function discover(deps: DotsWorkspaceDiscoveryDependencies): Promise<DotsWorkspaceDiscovery> {
    const canceled = (): DotsWorkspaceDiscovery => ({ canceled: true, workspaces: [], unresolved: 0 });
    if (!deps.isCurrent()) return canceled();
    await deps.refreshSessions();
    if (!deps.isCurrent()) return canceled();
    const refs = workspaceReferences(deps.readSessions());
    const workspaces = new Map<string, DotsWorkspaceChoice>();
    let unresolved = 0;
    for (const ref of refs) {
        if (!deps.isCurrent()) return canceled();
        try { await deps.ensureSessionReady(ref.sessionId); }
        catch {
            if (!deps.isCurrent()) return canceled();
            unresolved++; continue;
        }
        if (!deps.isCurrent()) return canceled();
        const session = deps.readSession(ref.sessionId);
        if (!matchesDotsWorkspace(ref, session)) { unresolved++; continue; }
        workspaces.set(ref.sessionId, {
            workspaceId: ref.workspaceId,
            sessionId: ref.sessionId,
            dotCount: ref.dotCount,
            archived: explicitlyArchived(session!),
            active: Boolean(session!.active || ref.anyDotActive),
        });
    }
    // Prefer populated live bindings over stale/test-only ones. Neither titles
    // nor recent activity timestamps can change the destination.
    const choices = [...workspaces.values()].sort((a, b) => Number(a.archived) - Number(b.archived)
        || Number(b.dotCount > 0) - Number(a.dotCount > 0)
        || Number(b.active) - Number(a.active) || b.dotCount - a.dotCount
        || a.sessionId.localeCompare(b.sessionId));
    return { canceled: false, workspaces: choices, unresolved };
}

/** Sync may retry indefinitely; bound this view's wait and fence off late account results. */
export async function discoverDotsWorkspaces(deps: DotsWorkspaceDiscoveryDependencies,
    timeoutMs = 15000): Promise<DotsWorkspaceDiscovery> {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (deps.signal?.aborted) controller.abort();
    else deps.signal?.addEventListener('abort', abort, { once: true });
    const current = () => !finished && !controller.signal.aborted && deps.isCurrent();
    try {
        return await Promise.race([
            discover({ ...deps, refreshSessions: () => deps.refreshSessions(controller.signal), isCurrent: current }),
            new Promise<never>((_, reject) => { timer = setTimeout(() => {
                reject(new Error('dots_entry_timeout')); controller.abort();
            }, timeoutMs); }),
        ]);
    } finally {
        finished = true; clearTimeout(timer); controller.abort();
        deps.signal?.removeEventListener('abort', abort);
    }
}
