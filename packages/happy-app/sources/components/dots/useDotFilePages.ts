import * as React from 'react';
import { AppState } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { listDotFiles } from '@/sync/dotFiles';
import { accountOutputPage, readDotsWorkspace, type OutputWorkspace, type RecentOutput } from '@/sync/dotsWorkspaceRead';
import { sync } from '@/sync/sync';
import { storage } from '@/sync/storage';
import { getServerUrl } from '@/sync/serverConfig';
import { discoverDotsWorkspaces } from '@/sync/testloopDotsEntry';
import type { FileDirectory, FileDot, FilePage } from './dotFileBrowser';

export async function readDotDirectory(known: OutputWorkspace[] | undefined, current: () => boolean): Promise<FileDirectory> {
    const encryption = sync.encryption, serverUrl = getServerUrl();
    const found = known ? undefined : await discoverDotsWorkspaces({
        refreshSessions: sync.refreshDotsSessions,
        readSessions: () => Object.values(storage.getState().sessions),
        ensureSessionReady: id => sync.ensureSessionReady(id),
        readSession: id => storage.getState().sessions[id],
        isCurrent: current,
    });
    const workspaces = known ?? found!.workspaces.filter(w => !w.archived);
    if (!current()) throw Error('account_changed');
    const snapshots = await Promise.allSettled(workspaces.map(async ({ sessionId, workspaceId }) => {
        const snapshot = await readDotsWorkspace(sessionId, { schemaVersion: 1, action: 'list', workspaceId, requestId: randomUUID() });
        return { truncated: snapshot.truncated, dots: snapshot.dots.map(dot => ({
            sessionId, workspaceId, encryption, serverUrl, dotId: dot.id, dotSessionId: dot.sessionId, name: dot.name,
        })) };
    }));
    return { workspaces, dots: snapshots.flatMap(p => p.status === 'fulfilled' ? p.value.dots : []),
        partial: !!found?.unresolved || snapshots.some(p => p.status === 'rejected' || p.value.truncated === true) };
}

type Data = { pages: FilePage[]; images: RecentOutput[]; next?: string; partial: boolean };

export function useDotFilePages(dot: FileDot | undefined, known: OutputWorkspace[] | undefined,
    visible: boolean, query: string, refreshKey: number, choices: (dots: FileDot[]) => void) {
    const [data, setData] = React.useState<Data>();
    const [loading, setLoading] = React.useState(true);
    const generation = React.useRef(0);
    const sources = React.useRef<FileDirectory | undefined>(undefined);
    const load = React.useCallback(async (previous?: Data, reloadDirectory = false) => {
        const id = ++generation.current, account = sync.encryption;
        const current = () => id === generation.current && sync.encryption === account;
        setLoading(true);
        try {
            const scope = dot ? { dots: [dot], workspaces: [dot], partial: false }
                : !reloadDirectory && sources.current ? sources.current : await readDotDirectory(known, current);
            if (!current()) return;
            if (!dot && scope !== sources.current) choices(scope.dots);
            sources.current = scope;
            let partial = scope.partial || !!previous?.partial;
            const pages: FilePage[] = [];
            // Each host accepts one Dot per file request. Bound concurrency even for a large directory.
            let index = 0;
            const worker = async () => {
                while (index < scope.dots.length && current()) {
                    const i = index++, source = scope.dots[i], old = previous?.pages[i];
                    if (old && old.list.nextOffset == null) { pages[i] = old; continue; }
                    try {
                        const list = await listDotFiles(source, query, old?.list.nextOffset ?? 0);
                        pages[i] = { dot: source, list: old ? { ...list, deliveries: old.list.deliveries,
                            items: [...old.list.items, ...list.items] } : list };
                    } catch {
                        partial = true;
                        pages[i] = old ?? { dot: source, list: { workspaceId: source.workspaceId, dotId: source.dotId,
                            requestId: '', items: [], deliveries: [], nextOffset: null } };
                    }
                }
            };
            const images = previous?.images ?? [];
            const output = async () => {
                if (!scope.workspaces.length || (previous && !previous.next)) return { images };
                try {
                    const page = await accountOutputPage(scope.workspaces, randomUUID(), dot?.dotId, previous?.next);
                    if (page.partial) partial = true;
                    const matching = page.items.filter(item => !dot || item.dotSessionId === dot.dotSessionId);
                    if (matching.length !== page.items.length) partial = true;
                    return { images: [...images, ...matching], next: page.next };
                } catch {
                    partial = true;
                    return { images, next: previous?.next };
                }
            };
            const [result] = await Promise.all([output(), ...Array.from({ length: Math.min(4, scope.dots.length) }, worker)]);
            if (current()) setData({ pages, ...result, partial });
        } catch {
            if (current()) setData({ pages: [], images: [], partial: true });
        } finally {
            if (current()) setLoading(false);
        }
    }, [dot, known, query, choices]);

    React.useEffect(() => {
        if (!visible) return;
        void load();
        return () => { generation.current++; };
    }, [visible, load, refreshKey]);
    React.useEffect(() => {
        if (!dot || !visible || loading || (data?.images.length ?? 0) > 24 || (data?.pages[0]?.list.items.length ?? 0) > 50) return;
        const timer = setInterval(() => { if (AppState.currentState === 'active') void load(); }, 30000);
        return () => clearInterval(timer);
    }, [dot, visible, loading, data, load]);
    return { data, loading, more: () => load(data), refresh: () => load(undefined, true) };
}
