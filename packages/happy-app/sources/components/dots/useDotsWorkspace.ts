import * as React from 'react';
import { randomUUID } from 'expo-crypto';
import { useFocusEffect } from '@react-navigation/native';
import { useAuth } from '@/auth/AuthContext';
import { useSessionVisibility } from '@/hooks/useSessionVisibility';
import { storage, useAppIsActive, useRealtimeStatus, useSessionMessages, useSocketStatus } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { readWithDeadline } from '@/sync/sessionRead';
import { sessionArchiveTestloopDot, sessionUpdateDotIdentity } from '@/sync/ops';
import { readCompletedWork, readManualFollowups, readDotDispatchConfig, readDotDispatchOptions, readDotsWorkspace, readDotProjectOptions, resolveDotProject,
    type DotWorkGroupPage, type DotWorkViewQuery, type ReadDotDispatchConfig, type ReadDotDispatchOptions, type ReadDotProjectOptions, type ResolveDotProject } from '@/sync/dotsWorkspaceRead';
import { discardDotsWorkspaceCommand, isPreEnqueueDotsRejection, isTerminalDotsWorkspaceResult, loadAbandonedDotsCommandIds,
    loadDotsWorkspaceCommandStates, loadReconciledDotArchives, readDotsWorkspaceCommandReceipt, requestDotsWorkspaceCommand, requestDotWorkAction,
    saveDotsWorkspaceCommand, saveReconciledDotArchive, settleDotsWorkspaceCommand, subscribeDotsWorkspaceCommand,
    type DotsWorkspaceCommandState, type DotWorkAction, type ReconciledDotArchive } from '@/sync/dotsWorkspaceCommand';
import { getServerUrl } from '@/sync/serverConfig';
import { dotProjectError, dotsWorkspaceCommandTarget, formatDotCloneWarning, retiredDotSessionIds, projectTestloopDotsMessages, readTestloopDotsMetadata,
    isOlderDotsWorkspaceSnapshot, mergeDotsWorkspaceRead, mergeDotsWorkspaceReceipt, needsWorkRefresh, type TestloopDotsSnapshot, type TestloopDotWork, type DotsWorkspaceCommand } from '@/sync/testloopDots';

export type PendingReceiptStatus = 'pending' | 'queued' | 'processing' | 'unknown' | 'unconfirmed';
export type DotArchiveIssueReason = 'binding_mismatch' | 'unauthorized' | 'unloaded' | 'network_error' | 'archive_failed';
export type DotArchiveIssue = {
    dotId: string;
    sessionId: string;
    requestId: string;
    label: string;
    reason: DotArchiveIssueReason;
    message: string;
    canRetry: boolean;
    pending: boolean;
};
export type AbandonPendingResult =
    | { ok: true; outcome: 'abandoned' }
    | { ok: false; outcome: 'settled' | 'in_progress' | 'unconfirmed' | 'not_allowed'; message?: string };

type ReceiptCheck = {
    checking: boolean;
    status: PendingReceiptStatus;
    message: string;
    autoAttempts: number;
    exhausted: boolean;
    nextRetryAt: number | null;
};
type CommandFeedback = {
    target: string | undefined;
    error?: string;
    notice?: string;
    warnings?: string[];
    clonedDotId?: string;
};
type Deletion = { requestId: string; revision: number; id: string; sessionId: string };
const emptyJournal: DotsWorkspaceCommandState[] = [];
const emptyReconciledArchives: ReconciledDotArchive[] = [];
const emptyAbandonedIds = new Set<string>();
const workPollInterval = 5000;
const RECEIPT_BACKOFF_MS = [5_000, 10_000, 20_000, 30_000] as const;
const UNKNOWN_BACKOFF_MS = [5_000, 15_000] as const;

class ArchiveReconcileError extends Error {
    readonly reason: DotArchiveIssueReason | 'workspace_binding_changed';
    constructor(reason: DotArchiveIssueReason | 'workspace_binding_changed') {
        super(reason);
        this.reason = reason;
    }
}

function archiveIssueMessage(label: string, reason: DotArchiveIssueReason): string {
    switch (reason) {
        case 'unauthorized':
            return `已删除的 Dot「${label}」本地会话归档未能核实：当前账号无权访问该会话，历史记录未改动。`;
        case 'network_error':
            return `已删除的 Dot「${label}」本地会话归档未能完成：网络或服务暂不可用，历史记录仍保留，可重试本地归档。`;
        case 'unloaded':
            return `已删除的 Dot「${label}」本地会话尚未加载完成或无法解密，未能完成本地归档；历史记录仍保留，可重试本地归档。`;
        case 'binding_mismatch':
            return `已删除的 Dot「${label}」对应会话绑定与当前记录不一致，已停止自动归档以免误影响其他 Dot。`;
        case 'archive_failed':
            return `宿主已删除 Dot「${label}」，但本地会话归档尚未完成；历史记录仍保留，可单独重试本地归档。`;
    }
}

// Cache only bounded views, keyed by credentials, relay, workspace and detail.
const readResults = new Map<string, TestloopDotsSnapshot>();
// A workspace and an open Dot must share one durable receipt archive attempt.
const archiveAttempts = new Map<string, Promise<void>>();

/** Deletion receipts the latest projection confirms: the target is gone from the current list. */
function confirmedDeletionsOf(raw: ReturnType<typeof projectTestloopDotsMessages>): Deletion[] {
    const current = raw.snapshot;
    if (!current?.ok) return [];
    const byDot = new Map<string, Deletion>();
    for (const deletion of Object.values(raw.deletions)) {
        if (current.revision < deletion.revision
            || current.dots.some(dot => dot.id === deletion.id || dot.sessionId === deletion.sessionId)) continue;
        byDot.set(deletion.id, deletion);
    }
    return [...byDot.values()];
}

function mergeWorkGroupPage(snapshot: TestloopDotsSnapshot, previous: TestloopDotsSnapshot | undefined, keepExpanded: boolean) {
    const view = snapshot.workbench;
    const detail = view?.detail, work = detail?.workView, filter = work?.filter, page = filter?.page;
    if (!view || !detail || !work || !filter || !page) return snapshot;
    const prior = previous?.workbench?.detail, previousFilter = prior?.workView?.filter;
    const sameGroup = prior?.dotId === detail.dotId && previousFilter?.section === filter.section
        && previousFilter.query === filter.query && previousFilter.page?.key === page.key;
    let tasks = detail.tasks, nextOffset = page.nextOffset;
    if (page.offset > 0) {
        if (!sameGroup || prior.tasks.length !== page.offset) throw new Error('dots_work_group_offset_changed');
        tasks = [...prior.tasks, ...tasks];
    } else if (keepExpanded && sameGroup && prior.tasks.length > tasks.length) {
        tasks = [...tasks, ...prior.tasks.slice(tasks.length)];
        nextOffset = previousFilter.page!.nextOffset;
    }
    if (new Set(tasks.map(task => task.id)).size !== tasks.length || tasks.length > filter.total) {
        throw new Error('dots_work_group_rows_changed');
    }
    return { ...snapshot, workbench: { ...view, detail: { ...detail, tasks,
        workView: { ...work, filter: { ...filter, page: { key: page.key, offset: 0, nextOffset } } },
    } } };
}

function withSelection(snapshot: TestloopDotsSnapshot, selectedTask?: TestloopDotWork): TestloopDotsSnapshot {
    const view = snapshot.workbench, detail = view?.detail;
    if (!view || !detail) return snapshot;
    return { ...snapshot, workbench: { ...view, detail: { ...detail, selectedTask } } };
}

// The host previews two rows per group. Fill visible groups from its bounded first
// page without replacing the home view, selection or archive proofs.
async function fillWorkPreview(sessionId: string, snapshot: TestloopDotsSnapshot, prior?: TestloopDotsSnapshot) {
    const view = snapshot.workbench, detail = view?.detail, work = detail?.workView;
    if (!view || !detail || !work || work.history || work.filter) return snapshot;
    const previous = prior?.workbench;
    const extra = await Promise.all((['follow', 'current'] as const).map(async section => {
        const total = (section === 'follow' ? work.followTotal : work.currentTotal) ?? 0;
        const head = detail.tasks.filter(row => row.workSection === section);
        if (head.length >= total) return [];
        const cached = previous?.recordRevision != null && previous.recordRevision === view.recordRevision
            && previous.detail?.dotId === detail.dotId && !previous.detail.workView?.filter
            ? previous.detail.tasks.filter(row => row.workSection === section) : [];
        if (cached.length > head.length) return cached.slice(head.length);
        const page = await readDotsWorkspace(sessionId, { schemaVersion: 1, action: 'inspect', workspaceId: snapshot.workspaceId,
            dotId: detail.dotId, requestId: randomUUID(), workView: { filter: { section, query: '' } } });
        const group = page.workbench?.detail, filter = group?.workView?.filter;
        if (!group || filter?.section !== section || filter.query || filter.total !== total
            || isOlderDotsWorkspaceSnapshot(page, snapshot) || !head.every((row, i) => group.tasks[i]?.id === row.id)
            || group.tasks.some(row => row.workSection !== section)) return [];
        return group.tasks.slice(head.length, section === 'follow' ? 10 : 5);
    }));
    return { ...snapshot, workbench: { ...view, detail: { ...detail, tasks: [...detail.tasks, ...extra.flat()] } } };
}

/** The UI reads encrypted host receipts; sending a message is never a business success receipt. */
export function useDotsWorkspace(sessionId: string, workspaceId: string, active: boolean, detailDotId?: string, workVisible = false) {
    const auth = useAuth();
    const token = auth.credentials?.token, secret = auth.credentials?.secret, server = getServerUrl();
    const scope = React.useMemo(() => ({}), [token, secret, server, sessionId, workspaceId, detailDotId]);
    const [readyScope, setReadyScope] = React.useState<object | null>(null);
    const [reload, setReload] = React.useState(0);
    const { messages, isLoaded } = useSessionMessages(sessionId);
    const history = React.useMemo(() => projectTestloopDotsMessages(messages, workspaceId), [messages, workspaceId]);
    const readKey = JSON.stringify([server, token, secret, sessionId, workspaceId, detailDotId]);
    const encryption = sync.encryption;
    const commandScope = React.useMemo(() => encryption?.anonID ? { encryption, serverUrl: server, sessionId, workspaceId } : null,
        [encryption, server, sessionId, workspaceId]);
    const [journal, setJournal] = React.useState<{
        scope: typeof commandScope;
        states: DotsWorkspaceCommandState[];
        reconciledArchives: ReconciledDotArchive[];
        abandonedIds: Set<string>;
    } | null>(null);
    const states = journal && journal.scope === commandScope ? journal.states : emptyJournal;
    const reconciledArchives = journal && journal.scope === commandScope ? journal.reconciledArchives : emptyReconciledArchives;
    const abandonedIds = journal && journal.scope === commandScope ? journal.abandonedIds : emptyAbandonedIds;
    const journalRead = React.useRef(0);
    const [live, setLive] = React.useState<{ key: string; snapshot: TestloopDotsSnapshot } | null>(null);
    const workOffsets = React.useMemo(() => ({ activeOffset: 0, historyOffset: 0 }), [readKey]);
    const workRequest = React.useMemo<{ query: DotWorkViewQuery; snapshot?: TestloopDotsSnapshot; detailRevision?: number }>(() => ({ query: {} }), [readKey]);
    const raw = React.useMemo(() => {
        const read = mergeDotsWorkspaceRead(history, live?.key === readKey ? live.snapshot : readResults.get(readKey));
        return states.reduce((projection, { command, result }) => {
            if (!result) return projection;
            const receipt = result.snapshot ?? { schemaVersion: 1 as const, workspaceId, requestId: command.requestId,
                revision: projection.snapshot?.revision ?? 0, ok: false, error: result.error ?? undefined, dots: projection.snapshot?.dots ?? [] };
            return mergeDotsWorkspaceReceipt(projection, command, receipt);
        }, read);
    }, [history, live, readKey, states, workspaceId]);
    const [refreshing, setRefreshing] = React.useState(false);
    const [readError, setReadError] = React.useState<string | null>(null);
    const inFlightRead = React.useRef<{ epoch: number; promise: Promise<void> } | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [checks, setChecks] = React.useState<Record<string, ReceiptCheck>>({});
    const checksRef = React.useRef(checks);
    checksRef.current = checks;
    const [archiveIssuesByDot, setArchiveIssuesByDot] = React.useState<Record<string, Omit<DotArchiveIssue, 'pending'>>>({});
    const [archivePendingIds, setArchivePendingIds] = React.useState<string[]>([]);
    const generation = React.useRef(0), recovered = React.useRef(false), mounted = React.useRef(true);
    const receiptChecks = React.useMemo(() => new Map<string, Promise<void>>(), [scope]);
    // Feedback is for operations observed by this view. Historical receipts still update the directory.
    const observed = React.useMemo(() => new Set<string>(), [scope]);
    const mirroredUpdates = React.useMemo(() => new Set<string>(), [scope]);
    const attemptedArchivesInView = React.useMemo(() => new Set<string>(), [scope]);
    const latestProjection = React.useRef(raw);
    latestProjection.current = raw;
    const reconciledArchivesRef = React.useRef(reconciledArchives);
    reconciledArchivesRef.current = reconciledArchives;
    React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
    const sameAccount = React.useCallback(() => !!token && auth.isAuthenticated
        && sync.getCredentials()?.token === token && sync.getCredentials()?.secret === secret && getServerUrl() === server,
    [token, secret, server, auth.isAuthenticated]);
    const validBinding = React.useCallback(() => {
        const binding = readTestloopDotsMetadata(storage.getState().sessions[sessionId]?.metadata);
        return sameAccount() && binding?.kind === 'workspace' && binding.workspaceId === workspaceId;
    }, [sameAccount, sessionId, workspaceId]);

    const restoreJournal = React.useCallback(async () => {
        if (!commandScope) throw new Error('dots_command_encryption_unavailable');
        const version = ++journalRead.current;
        const [loadedStates, loadedArchives, loadedAbandoned] = await Promise.all([
            loadDotsWorkspaceCommandStates(commandScope),
            loadReconciledDotArchives(commandScope),
            loadAbandonedDotsCommandIds(commandScope),
        ]);
        if (version === journalRead.current && mounted.current && validBinding()) {
            setJournal({ scope: commandScope, states: loadedStates, reconciledArchives: loadedArchives, abandonedIds: loadedAbandoned });
        }
    }, [commandScope, validBinding]);
    React.useEffect(() => commandScope ? subscribeDotsWorkspaceCommand(commandScope, () => {
        void restoreJournal().catch(() => {
            if (mounted.current && validBinding()) setError('本机操作恢复记录无法读取，请检查设备存储后重试。');
        });
    }) : undefined, [commandScope, restoreJournal, validBinding]);

    useFocusEffect(React.useCallback(() => {
        const epoch = ++generation.current;
        recovered.current = false;
        inFlightRead.current = null; setRefreshing(false); setReadError(null);
        setReadyScope(null); setChecks({}); setError(null); setArchiveIssuesByDot({});
        if (!active) return;
        const controller = new AbortController();
        void readWithDeadline(async signal => {
            if (!sameAccount()) throw new Error('account_changed');
            await sync.ensureSessionReady(sessionId);
            if (signal.aborted || !validBinding()) throw new Error('workspace_binding_changed');
            await restoreJournal();
        }, controller.signal, 15000).then(() => {
            if (epoch !== generation.current || !mounted.current) return;
            if (!validBinding()) throw new Error('workspace_binding_changed');
            setReadyScope(scope);
        }).catch(reason => {
            if (epoch !== generation.current || !mounted.current) return;
            setError(reason instanceof Error && reason.message.includes('timed out')
                ? '加载工作台超时，请点击刷新重试。' : '暂时无法读取工作台，请检查连接后刷新。');
        });
        return () => { generation.current++; controller.abort(); };
    }, [scope, sessionId, active, sameAccount, validBinding, reload, restoreJournal]));

    const ready = readyScope === scope && validBinding();
    const loadDispatchOptions = React.useCallback<ReadDotDispatchOptions>(async (dotId, target) => {
        if (!ready || !active || !validBinding()) throw new Error('dots_dispatch_read_unconfirmed');
        const result = await readDotDispatchOptions(sessionId, workspaceId, randomUUID(), dotId, target);
        if (!validBinding()) throw new Error('dots_dispatch_read_unconfirmed');
        return result;
    }, [sessionId, workspaceId, active, ready, validBinding]);
    const loadDispatchConfig = React.useCallback<ReadDotDispatchConfig>(async (dotId, probeMachineID) => {
        if (!ready || !active || !validBinding()) throw new Error('dots_dispatch_config_unconfirmed');
        const result = await readDotDispatchConfig(sessionId, workspaceId, randomUUID(), dotId, probeMachineID);
        if (!validBinding()) throw new Error('dots_dispatch_config_unconfirmed');
        return result;
    }, [sessionId, workspaceId, active, ready, validBinding]);
    const loadProjectOptions = React.useCallback<ReadDotProjectOptions>(async dotId => {
        if (!ready || !active || !validBinding()) throw new Error('dot_project_scope_denied');
        const result = await readDotProjectOptions(sessionId, workspaceId, randomUUID(), dotId);
        if (!validBinding()) throw new Error('dot_project_scope_denied');
        return result;
    }, [sessionId, workspaceId, active, ready, validBinding]);
    const resolveProject = React.useCallback<ResolveDotProject>(async (dotId, machineID, directory) => {
        if (!ready || !active || !validBinding()) throw new Error('dot_project_scope_denied');
        const result = await resolveDotProject(sessionId, workspaceId, randomUUID(), dotId, machineID, directory);
        if (!validBinding()) throw new Error('dot_project_scope_denied');
        return result;
    }, [sessionId, workspaceId, active, ready, validBinding]);
    const realtime = useRealtimeStatus();
    const { status: socketStatus } = useSocketStatus();
    const foreground = useAppIsActive();
    const workVisibleRef = React.useRef(workVisible);
    workVisibleRef.current = workVisible;
    const readGeneration = React.useRef(0);
    useSessionVisibility(sessionId, active && ready, Boolean(detailDotId), realtime);
    const refreshDirectory = React.useCallback((options: { append?: DotWorkGroupPage; keepExpanded?: boolean; poll?: boolean; select?: boolean } = {}): Promise<void> => {
        if (!validBinding() || !active) return Promise.resolve();
        const epoch = generation.current;
        if (!options.select && inFlightRead.current?.epoch === epoch) return inFlightRead.current.promise;
        const version = ++readGeneration.current;
        const current = () => mounted.current && generation.current === epoch && version === readGeneration.current && validBinding();
        const query = workRequest.query;
        const prior = workRequest.snapshot ?? readResults.get(readKey);
        const workView = options.append && query.filter ? { ...query, filter: { ...query.filter, page: options.append } } : query;
        if (!options.poll) {
            setRefreshing(true);
            if (!prior) setReadError(null);
        }
        // A visible work item needs one inspect, not a scan of every archived session.
        const archiveSessionIds = options.poll || options.select ? [] : Object.values(storage.getState().sessions).flatMap(session => {
            const binding = readTestloopDotsMetadata(session.metadata);
            return binding?.kind === 'dot' && binding.workspaceId === workspaceId && binding.workspaceSessionId === sessionId
                && !(session.active === false && session.metadata?.lifecycleState === 'archived') ? [session.id] : [];
        });
        const batches = archiveSessionIds.length ? Array.from({ length: Math.ceil(archiveSessionIds.length / 50) },
            (_, index) => archiveSessionIds.slice(index * 50, index * 50 + 50)) : [[]];
        const promise = (async () => {
            const detail = prior?.workbench?.detail;
            const dot = prior?.dots.find(row => row.id === detailDotId);
            const row = detail?.tasks.find(item => item.id === query.taskId);
            if (options.select && query.taskId && prior?.workDetailRead && dot && detail?.dotId === dot.id
                && row?.inbox && !row.inbox.message && row.status === 'completed' && !row.continuation) {
                const reply = await readCompletedWork(sessionId, randomUUID(), {
                    workspaceId, dotId: dot.id, dotSessionId: dot.sessionId, taskId: query.taskId,
                });
                if (!current()) return;
                const projected = latestProjection.current.snapshot;
                if (reply?.task && reply.recordRevision >= (prior.workbench?.recordRevision ?? 0)
                    && (!projected?.ok || !isOlderDotsWorkspaceSnapshot(prior, projected))) {
                    // The list keeps its own revision. A detail read never certifies unrelated rows.
                    const snapshot = withSelection(prior, reply.task);
                    workRequest.detailRevision = reply.recordRevision;
                    workRequest.snapshot = snapshot;
                    setReadError(null);
                    setLive({ key: readKey, snapshot });
                    return;
                }
            }
            const deletions = new Map<string, Deletion>();
            for (const batch of batches) {
                const request = { schemaVersion: 1 as const, workspaceId, requestId: randomUUID(),
                    ...(detailDotId ? { action: 'inspect' as const, dotId: detailDotId } : { action: 'list' as const }),
                    ...(detailDotId ? { workView: prior?.workDetailRead && query.taskId ? { ...workView, deferFollowups: true as const } : workView } : {}),
                    ...(detailDotId && (workOffsets.activeOffset || workOffsets.historyOffset) ? { workPage: { ...workOffsets } } : {}),
                    ...(batch.length ? { archiveSessionIds: batch } : {}) };
                // Only repeat the read-only RPC, never a task/command or its write.
                const received = await readDotsWorkspace(sessionId, request).catch(error => {
                    if (query.taskId || !current() || !(error instanceof Error) || error.message !== 'dots_read_timeout') throw error;
                    return readDotsWorkspace(sessionId, { ...request, requestId: randomUUID() });
                });
                if (!current()) return;
                const latest = workRequest.snapshot ?? prior;
                const projected = latestProjection.current.snapshot;
                if ((received.workbench?.recordRevision ?? Infinity) < (workRequest.detailRevision ?? 0)
                    || (latest && isOlderDotsWorkspaceSnapshot(received, latest))
                    || (projected?.ok && isOlderDotsWorkspaceSnapshot(received, projected))) {
                    if (detailDotId) setReadError('收到较早的工作台快照，已保留上次读取的内容。');
                    continue;
                }
                for (const deletion of received.deletedDots ?? []) deletions.set(deletion.requestId, deletion);
                // Each network page is bounded to 50 proofs; the local view combines verified pages.
                let snapshot = mergeWorkGroupPage(
                    { ...received, ...(deletions.size ? { deletedDots: [...deletions.values()] } : {}) },
                    prior, Boolean(options.keepExpanded));
                // Publish the selected body even if either of the preview pages stalls.
                if (query.taskId && snapshot.workbench?.detail?.selectedTask) {
                    const selected = snapshot.workbench.detail.selectedTask;
                    const previous = latest?.workbench?.detail?.selectedTask;
                    if (previous?.id === selected.id && previous.turnID === selected.turnID
                        && previous.executionSessionId === selected.executionSessionId && previous.status === selected.status
                        && previous.manualFollowups?.length && !selected.manualFollowups?.length) {
                        snapshot = withSelection(snapshot, { ...selected, manualFollowups: previous.manualFollowups, statusLabel: previous.statusLabel });
                    }
                    workRequest.snapshot = snapshot;
                    setReadError(null);
                    setLive({ key: readKey, snapshot });
                }
                let previewError = false;
                if (workVisibleRef.current && batch === batches.at(-1)) {
                    const initial = snapshot;
                    try { snapshot = await fillWorkPreview(sessionId, snapshot, prior); }
                    catch { previewError = true; }
                    if (!current()) return;
                    if (query.taskId && workRequest.snapshot !== initial && workRequest.snapshot?.workbench?.detail?.selectedTask?.id === query.taskId)
                        snapshot = withSelection(snapshot, workRequest.snapshot.workbench.detail.selectedTask);
                }
                if (snapshot.workbench?.detail?.workPage) {
                    const { activeOffset, historyOffset } = snapshot.workbench.detail.workPage;
                    Object.assign(workOffsets, { activeOffset, historyOffset });
                }
                const history = snapshot.workbench?.detail?.workView?.history;
                if (history && workRequest.query === query) {
                    workRequest.query = { ...query, history: { offset: history.offset, key: history.key } };
                }
                if (!query.history && !query.filter && !query.taskId) {
                    readResults.delete(readKey); readResults.set(readKey, snapshot);
                    if (readResults.size > 16) readResults.delete(readResults.keys().next().value!);
                }
                workRequest.snapshot = snapshot;
                setReadError(previewError ? '部分工作项未加载，请刷新或查看全部。' : null);
                setLive({ key: readKey, snapshot });
            }
        })().catch(reason => {
            if (!current()) return;
            const message = reason instanceof Error && reason.message === 'dots_read_timeout'
                ? '暂时无法刷新工作台，宿主响应超时。' : '暂时无法刷新工作台，请检查连接与宿主版本。';
            setReadError(message + (prior ? '已保留上次读取的内容。' : '请点击刷新重试。'));
        }).finally(() => {
            if (current()) { inFlightRead.current = null; setRefreshing(false); }
        });
        inFlightRead.current = { epoch, promise };
        return promise;
    }, [sessionId, workspaceId, detailDotId, readKey, active, validBinding, workOffsets, workRequest]);

    const checkCommand = React.useCallback((command: DotsWorkspaceCommand, options?: { manual?: boolean; attempt?: number }): Promise<void> => {
        if (!commandScope || !validBinding()) return Promise.resolve();
        const { requestId } = command;
        const existing = receiptChecks.get(requestId);
        if (existing) return existing;
        const epoch = generation.current;
        const attemptNumber = options?.manual ? 0 : (options?.attempt ?? 0);
        const setCheck = (next: ReceiptCheck | null) => {
            if (!mounted.current || generation.current !== epoch || !validBinding()) return;
            setChecks(previous => {
                if (!next) {
                    if (!(requestId in previous)) return previous;
                    const copy = { ...previous }; delete copy[requestId]; return copy;
                }
                return { ...previous, [requestId]: next };
            });
        };
        const previousStatus = checksRef.current[requestId]?.status ?? 'pending';
        setCheck({
            checking: true,
            status: previousStatus,
            message: '正在核对原请求回执…',
            autoAttempts: attemptNumber,
            exhausted: false,
            nextRetryAt: null,
        });
        const attempt = (async () => {
            try {
                const result = await readDotsWorkspaceCommandReceipt(sessionId, workspaceId, command);
                if (!validBinding()) return;
                if (isTerminalDotsWorkspaceResult(result)) {
                    await settleDotsWorkspaceCommand(commandScope, command, result);
                    setCheck(null);
                    if (mounted.current && generation.current === epoch && validBinding()) void refreshDirectory();
                } else {
                    const status: PendingReceiptStatus = result.status === 'unknown' ? 'unknown'
                        : result.status === 'processing' ? 'processing' : 'queued';
                    const schedule = status === 'unknown' ? UNKNOWN_BACKOFF_MS : RECEIPT_BACKOFF_MS;
                    const exhausted = attemptNumber >= schedule.length;
                    const nextRetryAt = exhausted ? null : Date.now() + schedule[attemptNumber];
                    const message = status === 'unknown'
                        ? (exhausted
                            ? '宿主尚未找到原请求，已保留请求编号；自动核对已暂停，可手动核对回执或放弃等待。'
                            : '宿主尚未找到原请求，已保留请求编号。')
                        : (exhausted
                            ? '宿主已登记原请求，仍在处理中；自动核对已暂停，可手动核对回执。'
                            : '宿主已登记原请求，仍在处理中。');
                    setCheck({ checking: false, status, message, autoAttempts: attemptNumber, exhausted, nextRetryAt });
                }
            } catch {
                const exhausted = attemptNumber >= RECEIPT_BACKOFF_MS.length;
                const nextRetryAt = exhausted ? null : Date.now() + RECEIPT_BACKOFF_MS[attemptNumber];
                setCheck({
                    checking: false,
                    status: 'unconfirmed',
                    message: '暂时无法核对回执，已保留原请求。可检查连接与宿主版本后再核对。',
                    autoAttempts: attemptNumber,
                    exhausted,
                    nextRetryAt,
                });
            } finally {
                receiptChecks.delete(requestId);
            }
        })();
        receiptChecks.set(requestId, attempt);
        return attempt;
    }, [commandScope, validBinding, sessionId, workspaceId, receiptChecks, refreshDirectory]);

    const waiting = React.useMemo(() => states.filter(state => !state.result).map(state => state.command), [states]);
    const latestWaiting = React.useRef(waiting);
    latestWaiting.current = waiting;
    const checkPending = React.useCallback(async () => {
        await Promise.all(latestWaiting.current.map(command => checkCommand(command, { manual: true })));
    }, [checkCommand]);
    const checkReceipt = (requestId: string) => {
        const command = latestWaiting.current.find(item => item.requestId === requestId);
        return command ? checkCommand(command, { manual: true }) : Promise.resolve();
    };
    const abandonPending = React.useCallback(async (requestId: string): Promise<AbandonPendingResult> => {
        if (!commandScope || !validBinding()) return { ok: false, outcome: 'not_allowed' };
        const command = latestWaiting.current.find(item => item.requestId === requestId);
        const currentCheck = checksRef.current[requestId];
        if (!command || currentCheck?.status !== 'unknown' || currentCheck.checking) {
            return { ok: false, outcome: 'not_allowed' };
        }
        const inFlight = receiptChecks.get(requestId);
        if (inFlight) await inFlight;
        if (!validBinding()) return { ok: false, outcome: 'not_allowed' };
        const refreshed = latestWaiting.current.find(item => item.requestId === requestId);
        if (!refreshed) return { ok: false, outcome: 'settled' };
        const epoch = generation.current;
        const setCheck = (next: ReceiptCheck | null) => {
            if (!mounted.current || generation.current !== epoch || !validBinding()) return;
            setChecks(previous => {
                if (!next) {
                    if (!(requestId in previous)) return previous;
                    const copy = { ...previous }; delete copy[requestId]; return copy;
                }
                return { ...previous, [requestId]: next };
            });
        };
        setCheck({ ...currentCheck, checking: true, message: '正在与宿主最终核对原请求…', nextRetryAt: null });
        try {
            const result = await readDotsWorkspaceCommandReceipt(sessionId, workspaceId, refreshed);
            if (!validBinding()) return { ok: false, outcome: 'not_allowed' };
            if (isTerminalDotsWorkspaceResult(result)) {
                await settleDotsWorkspaceCommand(commandScope, refreshed, result);
                setCheck(null);
                if (mounted.current && generation.current === epoch && validBinding()) void refreshDirectory();
                return { ok: false, outcome: 'settled', message: '核对到宿主已返回最终回执，已按最新结果更新。' };
            }
            if (result.status !== 'unknown') {
                const status: PendingReceiptStatus = result.status === 'processing' ? 'processing' : 'queued';
                setCheck({
                    checking: false,
                    status,
                    message: '宿主已登记原请求，仍在处理中。',
                    autoAttempts: 0,
                    exhausted: false,
                    nextRetryAt: Date.now() + RECEIPT_BACKOFF_MS[0],
                });
                return { ok: false, outcome: 'in_progress', message: '宿主已登记原请求，仍在处理中，不能放弃。' };
            }
            const discarded = await discardDotsWorkspaceCommand(commandScope, refreshed);
            if (discarded && validBinding()) await restoreJournal().catch(() => {});
            setCheck(null);
            if (mounted.current && generation.current === epoch && validBinding()) void refreshDirectory();
            return discarded ? { ok: true, outcome: 'abandoned' } : { ok: false, outcome: 'settled' };
        } catch {
            setCheck({
                checking: false,
                status: 'unconfirmed',
                message: '暂时无法连接宿主核实原请求，未清理本地记录，请恢复连接后重试。',
                autoAttempts: 0,
                exhausted: false,
                nextRetryAt: Date.now() + RECEIPT_BACKOFF_MS[0],
            });
            return { ok: false, outcome: 'unconfirmed', message: '暂时无法连接宿主核实原请求，未清理本地记录，请恢复连接后重试。' };
        }
    }, [commandScope, validBinding, receiptChecks, sessionId, workspaceId, refreshDirectory, restoreJournal]);

    const submit = React.useCallback(async (request: DotsWorkspaceCommand): Promise<boolean> => {
        if (!ready || !commandScope || !validBinding() || !active) return false;
        const epoch = generation.current;
        const current = () => mounted.current && generation.current === epoch && validBinding();
        if (current()) setError(null);
        try {
            if (!await saveDotsWorkspaceCommand(commandScope, request)) return false;
        } catch (cause) {
            if (current()) {
                setError(cause instanceof Error && cause.message === 'dots_command_pending'
                    ? '这个目标已有待核对的操作，请先核对原请求。'
                    : '本机无法保存操作恢复记录，未发送新操作。请检查设备存储后重试。');
            }
            return false;
        }
        observed.add(request.requestId);
        if (!validBinding()) return true;
        try {
            const result = await requestDotsWorkspaceCommand(sessionId, workspaceId, request);
            if (!validBinding()) return true;
            if (isTerminalDotsWorkspaceResult(result)) {
                await settleDotsWorkspaceCommand(commandScope, request, result);
                if (current()) void refreshDirectory();
                return true;
            }
        } catch (cause) {
            if (isPreEnqueueDotsRejection(cause) && validBinding()) {
                await settleDotsWorkspaceCommand(commandScope, request, {
                    schemaVersion: 1,
                    workspaceId,
                    requestId: request.requestId,
                    status: 'rejected',
                    error: cause.code,
                }).catch(() => {});
                if (current()) void refreshDirectory();
                return true;
            }
            // A transport or ambiguous failure leaves the original request journaled.
        }
        if (current()) void checkCommand(request, { manual: true });
        return true;
    }, [ready, commandScope, validBinding, active, observed, sessionId, workspaceId, refreshDirectory, checkCommand]);

    // A read from the old transport cannot own a new foreground visit. Keep
    // the last good projection visible and revalidate it independently of writes.
    const online = foreground && socketStatus === 'connected';
    const wasOnline = React.useRef(online);
    React.useEffect(() => {
        const resumed = !wasOnline.current && online;
        wasOnline.current = online;
        if (!active) return;
        if (!online) {
            readGeneration.current++;
            inFlightRead.current = null;
            setRefreshing(false);
            if (ready && foreground) setReadError('连接暂不可用，恢复后将自动刷新工作台。');
        } else if (ready) {
            void refreshDirectory();
        } else if (resumed && sameAccount()) {
            setReload(value => value + 1);
        }
    }, [ready, active, foreground, online, sameAccount, refreshDirectory]);

    const actOnWork = async (request: DotWorkAction) => {
        if (!ready || !active || !validBinding() || detailDotId !== request.dotId) throw new Error('assistant_dot_binding_changed');
        const epoch = generation.current;
        const projection = latestProjection.current;
        if (!projection.snapshot?.ok || !projection.snapshot.dots.some(dot => dot.id === request.dotId && dot.sessionId === request.dotSessionId))
            throw new Error('assistant_dot_binding_changed');
        try {
            const status = await requestDotWorkAction(sessionId, workspaceId, request);
            await inFlightRead.current?.promise;
            if (status === 'dismissed' || status === 'restored') {
                workOffsets.historyOffset = 0;
                if (workRequest.query.history) workRequest.query = { ...workRequest.query, history: { offset: 0 } };
            }
            if (status === 'restored') workOffsets.activeOffset = 0;
            return status;
        } finally {
            await inFlightRead.current?.promise;
            if (mounted.current && epoch === generation.current && validBinding()) await refreshDirectory();
        }
    };
    const loadWorkPage = async (section: 'active' | 'history', offset: number) => {
        if (!ready || !active || !validBinding()) return;
        const epoch = generation.current;
        await inFlightRead.current?.promise;
        if (!mounted.current || epoch !== generation.current || !validBinding()) return;
        workOffsets[section === 'active' ? 'activeOffset' : 'historyOffset'] = offset;
        await refreshDirectory();
    };
    const loadWorkView = async (query: Pick<DotWorkViewQuery, 'history' | 'filter'>) => {
        if (!ready || !active || !validBinding()) return;
        const epoch = generation.current;
        workRequest.query = { ...workRequest.query, history: query.history, filter: query.filter };
        await inFlightRead.current?.promise;
        if (!mounted.current || epoch !== generation.current || !validBinding()) return;
        await refreshDirectory();
    };
    const selectWorkTask = (taskId?: string) => {
        if (!ready || !active || !validBinding()) return Promise.resolve();
        const previous = workRequest.query.taskId;
        if (previous === taskId && inFlightRead.current) return inFlightRead.current.promise;
        workRequest.query = { ...workRequest.query, taskId };
        if (previous !== taskId) {
            workRequest.detailRevision = undefined;
            const prior = workRequest.snapshot;
            if (prior?.workbench?.detail?.selectedTask) {
                workRequest.snapshot = withSelection(prior);
                setLive({ key: readKey, snapshot: workRequest.snapshot });
            }
        }
        if (taskId) return refreshDirectory({ keepExpanded: true, select: true });
        ++readGeneration.current;
        inFlightRead.current = null;
        setRefreshing(false);
        return Promise.resolve();
    };
    const loadMoreWork = () => {
        const filter = workRequest.snapshot?.workbench?.detail?.workView?.filter;
        const query = workRequest.query.filter, page = filter?.page;
        if (!ready || !page || page.nextOffset === null || filter?.section !== query?.section || filter?.query !== query?.query) return;
        return refreshDirectory({ append: { key: page.key, offset: page.nextOffset } });
    };
    const workDetail = detailDotId ? raw.details[detailDotId]?.data : undefined;
    const waitingForWorkCancel = workDetail?.selectedTask?.cancelPending || workDetail?.tasks.some(task => task.cancelPending);
    const selected = workDetail?.selectedTask;
    const selectedId = selected?.id, turnID = selected?.turnID;
    const dotSessionId = raw.snapshot?.dots.find(dot => dot.id === detailDotId)?.sessionId;
    const discover = ready && active && raw.snapshot?.workDetailRead && selected?.status === 'completed'
        && !selected.manualFollowups?.length && Boolean(selected.executionSessionId);
    React.useEffect(() => {
        if (!discover || !selectedId || !turnID || !detailDotId || !dotSessionId || workRequest.query.taskId !== selectedId) return;
        const epoch = generation.current;
        let cancelled = false;
        // Give a quick switch or close a chance to cancel the optional historical lookup.
        const timer = setTimeout(() => {
            void readManualFollowups(sessionId, randomUUID(), { workspaceId, dotId: detailDotId, dotSessionId, taskId: selectedId }, turnID)
                .then(extra => {
                    const prior = workRequest.snapshot, task = prior?.workbench?.detail?.selectedTask;
                    if (!extra || cancelled || generation.current !== epoch || !validBinding() || !prior
                        || workRequest.query.taskId !== selectedId || task?.id !== selectedId || task.turnID !== turnID
                        || task.status !== 'completed' || task.manualFollowups?.length) return;
                    const snapshot = withSelection(prior, { ...task, ...extra });
                    workRequest.snapshot = snapshot;
                    setLive({ key: readKey, snapshot });
                }).catch(() => { /* Keep the verified original. Reopening the item retries discovery. */ });
        }, 750);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [discover, selectedId, turnID, detailDotId, dotSessionId, sessionId, workspaceId, workRequest, readKey, validBinding]);
    // The process can exit while a permission prompt or stop reconciliation is open.
    const waitingOnExecutor = selected?.executionSessionId && !selected.dismissedAt
        && (selected.status === 'awaiting_user' || selected.reason === 'hosted_task_stopped_without_result');
    const pollWork = waitingForWorkCancel || (workVisible && (waitingOnExecutor || selected && needsWorkRefresh(selected)
        || !selected && workDetail?.tasks.some(needsWorkRefresh)));
    const asOf = detailDotId && raw.details[detailDotId]?.asOf;
    const staleWork = Boolean(pollWork && asOf && Date.now() - Date.parse(asOf) > 30_000);
    useFocusEffect(React.useCallback(() => {
        if (!ready || !active || !pollWork || !online) return;
        const timer = setInterval(() => void refreshDirectory({ poll: true, keepExpanded: true }), workPollInterval);
        return () => clearInterval(timer);
    }, [ready, active, pollWork, online, refreshDirectory]));

    useFocusEffect(React.useCallback(() => {
        if (ready && active && socketStatus === 'connected') void checkPending();
    }, [ready, active, socketStatus, checkPending]));

    // Bounded backoff scheduler for pending receipts: never polls forever at 5s.
    React.useEffect(() => {
        if (!ready || !active || socketStatus !== 'connected' || !waiting.length) return;
        const due: { command: DotsWorkspaceCommand; at: number; nextAttempt: number }[] = [];
        for (const command of waiting) {
            const check = checks[command.requestId];
            if (!check || check.checking || check.exhausted || check.nextRetryAt === null) continue;
            due.push({ command, at: check.nextRetryAt, nextAttempt: check.autoAttempts + 1 });
        }
        if (!due.length) return;
        const earliest = Math.min(...due.map(item => item.at));
        const waitMs = Math.max(0, earliest - Date.now());
        const timer = setTimeout(() => {
            const now = Date.now();
            for (const item of due) {
                if (item.at <= now + 50) {
                    void checkCommand(item.command, { manual: false, attempt: item.nextAttempt });
                }
            }
        }, waitMs);
        return () => clearTimeout(timer);
    }, [ready, active, socketStatus, waiting, checks, checkCommand]);

    React.useEffect(() => {
        if (!ready || !active || !isLoaded || recovered.current || !commandScope) return;
        recovered.current = true;
        const occupied = new Set(states.map(state => dotsWorkspaceCommandTarget(state.command)));
        // Legacy chat commands are already sent. Recover the latest unanswered intent per target.
        for (const request of [...history.pendingRequests].reverse()) {
            if (abandonedIds.has(request.requestId)) continue;
            const target = dotsWorkspaceCommandTarget(request);
            if (occupied.has(target)) continue;
            occupied.add(target);
            void saveDotsWorkspaceCommand(commandScope, request).then(saved => {
                if (saved) void checkCommand(request, { manual: true });
            }).catch(() => {
                if (mounted.current && validBinding()) setError('旧请求恢复记录尚未保存在本机，请检查设备存储后重试。');
            });
        }
    }, [ready, active, isLoaded, history.pendingRequests, commandScope, states, abandonedIds, validBinding, checkCommand]);

    React.useEffect(() => {
        if (!ready || !active) return;
        for (const request of waiting) {
            if (!detailDotId || dotsWorkspaceCommandTarget(request) === detailDotId) observed.add(request.requestId);
        }
    }, [ready, active, waiting, detailDotId, observed]);

    const confirmedDeletions = React.useMemo(() => confirmedDeletionsOf(raw), [raw]);

    React.useEffect(() => {
        const snapshot = raw.snapshot;
        if (!ready || !active || !snapshot?.ok) return;
        for (const id of retiredDotSessionIds(snapshot, Object.values(storage.getState().sessions))) sync.forgetDeletedDotSession(id);
    }, [ready, active, raw.snapshot, workspaceId]);
    const resolveDeletedDotLabel = React.useCallback((deletion: Deletion): string => {
        const local = storage.getState().sessions[deletion.sessionId];
        const localBinding = readTestloopDotsMetadata(local?.metadata);
        if (localBinding?.kind === 'dot' && localBinding.dotId === deletion.id
            && localBinding.workspaceId === workspaceId && localBinding.workspaceSessionId === sessionId) {
            const text = local?.metadata?.summary?.text;
            if (typeof text === 'string' && text.trim()) return text.trim();
        }
        const historicalName = latestProjection.current.dotNames?.[deletion.id];
        if (typeof historicalName === 'string' && historicalName.trim()) return historicalName.trim();
        return `${deletion.id.slice(0, 8)}（会话 ${deletion.sessionId.slice(0, 12)}）`;
    }, [sessionId, workspaceId]);

    const reconcileArchive = React.useCallback(async (deletion: Deletion, options?: { force?: boolean }) => {
        if (!validBinding()) return;
        const matchesBinding = (binding: ReturnType<typeof readTestloopDotsMetadata>) =>
            binding?.kind === 'dot' && binding.dotId === deletion.id
            && binding.workspaceId === workspaceId && binding.workspaceSessionId === sessionId;
        const alreadyMarked = reconciledArchivesRef.current.some(
            item => item.dotId === deletion.id && item.dotSessionId === deletion.sessionId
        );
        if (!options?.force && attemptedArchivesInView.has(deletion.requestId)) return;
        const existing = storage.getState().sessions[deletion.sessionId];
        const existingArchived = existing?.active === false && existing.metadata?.lifecycleState === 'archived';
        if (existing && existingArchived && matchesBinding(readTestloopDotsMetadata(existing.metadata))) {
            attemptedArchivesInView.add(deletion.requestId);
            setArchiveIssuesByDot(previous => {
                if (!(deletion.id in previous)) return previous;
                const next = { ...previous }; delete next[deletion.id]; return next;
            });
            if (!alreadyMarked && commandScope) {
                void saveReconciledDotArchive(commandScope, {
                    dotId: deletion.id, dotSessionId: deletion.sessionId, requestId: deletion.requestId, outcome: 'archived',
                }).catch(() => {});
            }
            return;
        }
        // Already authoritatively reconciled as archived or missing on Relay; skip unless local state contradicts it or user explicitly retries.
        if (!options?.force && alreadyMarked && !existing) {
            attemptedArchivesInView.add(deletion.requestId);
            return;
        }
        attemptedArchivesInView.add(deletion.requestId);

        const archiveKey = JSON.stringify([server, token, secret, sessionId, workspaceId, deletion.id]);
        let attempt = archiveAttempts.get(archiveKey);
        if (!attempt) {
            attempt = (async () => {
                const inspectStatus = typeof sync.inspectSessionById === 'function'
                    ? await sync.inspectSessionById(deletion.sessionId)
                    : await sync.ensureSessionReady(deletion.sessionId).then(() => 'ready' as const, () => 'unloaded' as const);
                if (!validBinding()) throw new ArchiveReconcileError('workspace_binding_changed');
                if (inspectStatus === 'missing') {
                    const current = latestProjection.current.snapshot;
                    if (current?.ok && current.revision >= deletion.revision
                        && !current.dots.some(dot => dot.id === deletion.id || dot.sessionId === deletion.sessionId)
                        && commandScope) {
                        await saveReconciledDotArchive(commandScope, {
                            dotId: deletion.id, dotSessionId: deletion.sessionId, requestId: deletion.requestId, outcome: 'missing',
                        }).catch(() => {});
                    }
                    return;
                }
                if (inspectStatus === 'unauthorized' || inspectStatus === 'network_error' || inspectStatus === 'unloaded') {
                    throw new ArchiveReconcileError(inspectStatus);
                }
                const hydrated = storage.getState().sessions[deletion.sessionId];
                const binding = readTestloopDotsMetadata(hydrated?.metadata);
                if (!matchesBinding(binding)) throw new ArchiveReconcileError('binding_mismatch');
                // A newer projection may have revived the same id. Never archive
                // a live binding on the strength of an older deletion receipt.
                const current = latestProjection.current.snapshot;
                if (!current?.ok || current.revision < deletion.revision
                    || current.dots.some(dot => dot.id === deletion.id || dot.sessionId === deletion.sessionId)) return;
                if (hydrated?.active === false && hydrated.metadata?.lifecycleState === 'archived') {
                    if (commandScope) {
                        await saveReconciledDotArchive(commandScope, {
                            dotId: deletion.id, dotSessionId: deletion.sessionId, requestId: deletion.requestId, outcome: 'archived',
                        }).catch(() => {});
                    }
                    return;
                }
                try {
                    await sessionArchiveTestloopDot(deletion.sessionId, deletion.id);
                } catch {
                    throw new ArchiveReconcileError('archive_failed');
                }
                if (commandScope && validBinding()) {
                    await saveReconciledDotArchive(commandScope, {
                        dotId: deletion.id, dotSessionId: deletion.sessionId, requestId: deletion.requestId, outcome: 'archived',
                    }).catch(() => {});
                }
            })();
            archiveAttempts.set(archiveKey, attempt);
            const running = attempt;
            running.then(() => {
                if (archiveAttempts.get(archiveKey) === running) archiveAttempts.delete(archiveKey);
            }, () => {
                if (archiveAttempts.get(archiveKey) === running) archiveAttempts.delete(archiveKey);
            });
        }
        setArchivePendingIds(previous => previous.includes(deletion.id) ? previous : [...previous, deletion.id]);
        setArchiveIssuesByDot(previous => {
            if (!(deletion.id in previous)) return previous;
            const next = { ...previous }; delete next[deletion.id]; return next;
        });
        try {
            await attempt;
            if (!mounted.current || !validBinding()) return;
            setArchiveIssuesByDot(previous => {
                if (!(deletion.id in previous)) return previous;
                const next = { ...previous }; delete next[deletion.id]; return next;
            });
        } catch (cause) {
            if (cause instanceof ArchiveReconcileError && cause.reason === 'workspace_binding_changed') return;
            if (mounted.current && validBinding()) {
                const reason: DotArchiveIssueReason = cause instanceof ArchiveReconcileError && cause.reason !== 'workspace_binding_changed'
                    ? cause.reason : 'archive_failed';
                const label = resolveDeletedDotLabel(deletion);
                setArchiveIssuesByDot(previous => ({
                    ...previous,
                    [deletion.id]: {
                        dotId: deletion.id,
                        sessionId: deletion.sessionId,
                        requestId: deletion.requestId,
                        label,
                        reason,
                        message: archiveIssueMessage(label, reason),
                        canRetry: reason !== 'binding_mismatch',
                    },
                }));
            }
        } finally {
            if (mounted.current && validBinding()) setArchivePendingIds(previous => previous.filter(id => id !== deletion.id));
        }
    }, [sessionId, workspaceId, validBinding, server, token, secret, commandScope, resolveDeletedDotLabel, attemptedArchivesInView]);

    React.useEffect(() => {
        if (!ready || !active) return;
        for (const deletion of confirmedDeletions) void reconcileArchive(deletion);
    }, [ready, active, confirmedDeletions, reconcileArchive]);
    const retryArchive = React.useCallback((dotId?: string) => {
        for (const deletion of confirmedDeletions) {
            if (dotId && deletion.id !== dotId) continue;
            const issue = archiveIssuesByDot[deletion.id];
            if (!dotId && !issue) continue;
            if (issue && !issue.canRetry) continue;
            void reconcileArchive(deletion, { force: true });
        }
    }, [confirmedDeletions, archiveIssuesByDot, reconcileArchive]);
    React.useEffect(() => {
        if (!ready || !active) return;
        for (const { command, result } of states) {
            if (command.action !== 'update' || result?.status !== 'applied'
                || !observed.has(command.requestId) || mirroredUpdates.has(command.requestId)) continue;
            mirroredUpdates.add(command.requestId);
            const dot = result.snapshot?.dots.find(item => item.id === command.dotId);
            if (!dot || command.name === undefined && command.instruction === undefined
                || command.name !== undefined && dot.name !== command.name
                || command.dotSessionId !== undefined && dot.sessionId !== command.dotSessionId
                || command.instruction !== undefined && dot.instruction !== command.instruction) continue;
            void sync.ensureSessionReady(dot.sessionId).then(() => {
                if (!validBinding()) return;
                const current = latestProjection.current.snapshot;
                const currentDot = current?.ok ? current.dots.find(item => item.id === dot.id) : undefined;
                if (!currentDot || currentDot.sessionId !== dot.sessionId || command.name !== undefined && currentDot.name !== dot.name
                    || currentDot.instruction !== dot.instruction) return;
                const binding = readTestloopDotsMetadata(storage.getState().sessions[dot.sessionId]?.metadata);
                if (binding?.kind !== 'dot' || binding.dotId !== dot.id || binding.workspaceId !== workspaceId
                    || binding.workspaceSessionId !== sessionId) throw new Error('dot_binding_changed');
                return sessionUpdateDotIdentity(dot.sessionId, command.name, dot.instruction);
            }).catch(error => console.error(`Failed to sync Dot identity for session ${dot.sessionId}`, error));
        }
    }, [active, ready, states, observed, mirroredUpdates, validBinding, sessionId, workspaceId]);

    const visible = (command: DotsWorkspaceCommand) => !detailDotId || dotsWorkspaceCommandTarget(command) === detailDotId;
    const pendingCommands = ready ? waiting.filter(visible).map(request => {
        const check = checks[request.requestId];
        return {
            request,
            checking: check?.checking ?? false,
            status: check?.status ?? ('pending' as PendingReceiptStatus),
            exhausted: check?.exhausted ?? false,
            canAbandon: check?.status === 'unknown' && !(check?.checking ?? false),
            message: check?.message ?? '正在等待后台回执，可核对原请求。',
        };
    }) : [];
    const pendingFor = (dotId?: string) => pendingCommands.find(({ request }) => dotsWorkspaceCommandTarget(request) === dotId);
    const archiveIssues: DotArchiveIssue[] = ready
        ? Object.values(archiveIssuesByDot).map(issue => ({ ...issue, pending: archivePendingIds.includes(issue.dotId) }))
        : [];

    const observedOrder = [...observed];
    const orderedStates = [...states].sort((left, right) =>
        observedOrder.indexOf(left.command.requestId) - observedOrder.indexOf(right.command.requestId));
    const rawFeedback = ready ? orderedStates.flatMap<CommandFeedback>(({ command, result }) => {
        if (!result || !visible(command) || !observed.has(command.requestId)
            || command.action === 'update' && command.dotSessionId && !command.expectedEditVersion) return [];
        const target = dotsWorkspaceCommandTarget(command);
        if (result.status === 'rejected') return [{ target, error: dotProjectError(result.error ?? '') ?? `后台未接受本次操作（${result.error}）。` }];
        if (command.action === 'delete') {
            return confirmedDeletions.some(deletion => deletion.requestId === command.requestId)
                ? [{ target, notice: '已删除 Dot，历史对话与记录已保留。' }]
                : [{ target, error: '后台已接受删除，正在等待最新列表确认目标已消失。' }];
        }
        if (command.action === 'clear') {
            const receiptDot = result.snapshot?.dots.find(dot => dot.id === command.dotId);
            const currentDot = raw.snapshot?.ok ? raw.snapshot.dots.find(dot => dot.id === command.dotId) : undefined;
            return receiptDot && currentDot?.sessionId === receiptDot.sessionId
                ? [{ target, notice: '已清空旧聊天并重置模型上下文；长期记忆、Dot 身份、模型设置、授权和独立任务保留。' }]
                : [{ target, error: '后台已接受清空，但最新列表尚未确认原 Dot 与会话仍存在，请刷新核对。' }];
        }
        if (command.action === 'clone') {
            const cloneResult = result.snapshot?.cloneResult;
            const warnings = cloneResult?.warnings?.length ? cloneResult.warnings.map(formatDotCloneWarning) : undefined;
            const clonedDotId = cloneResult?.clonedDotId;
            return [{
                target,
                notice: `已复制创建「${command.name}」。`,
                ...(warnings ? { warnings } : {}),
                ...(clonedDotId ? { clonedDotId } : {}),
            }];
        }
        if (command.action === 'update' && !command.name) return [{ target, notice: '已更新 Dot 设置。' }];
        return [{ target, notice: command.action === 'create' ? `已创建「${command.name}」。` : `已更新「${command.name}」。` }];
    }) : [];
    const latestFeedbackByTarget = new Map<string | undefined, CommandFeedback>();
    for (const item of rawFeedback) {
        latestFeedbackByTarget.delete(item.target);
        latestFeedbackByTarget.set(item.target, item);
    }
    const feedback = [...latestFeedbackByTarget.values()];
    const latestNotice = feedback.findLast(result => result.notice);
    const workspaceError = error ?? (ready ? readError : null);
    const errorFor = (dotId?: string) => latestFeedbackByTarget.get(dotId)?.error ?? workspaceError;
    const refresh = () => {
        if (!ready) {
            setReload(value => value + 1);
            return Promise.resolve();
        }
        return Promise.all([refreshDirectory(), checkPending()]).then(() => {});
    };
    return {
        ready, projection: ready ? raw : null, pendingCommands, pendingFor, refreshing: ready && refreshing,
        stale: ready && (!online || readError !== null || staleWork),
        error: feedback.findLast(result => result.error)?.error ?? workspaceError, errorFor,
        notice: latestNotice?.notice ?? null,
        warnings: latestNotice?.warnings ?? [],
        clonedDotId: latestNotice?.clonedDotId ?? null,
        archiveError: archiveIssues[0]?.message ?? null,
        archiveIssues,
        archivePending: ready && archivePendingIds.length > 0,
        resultFor: (requestId: string) => ready ? states.find(state => state.command.requestId === requestId && visible(state.command))?.result : undefined,
        submit, refresh, checkReceipt, abandonPending, retryArchive, loadDispatchOptions, loadDispatchConfig, loadProjectOptions, resolveProject,
        actOnWork, loadWorkPage, loadWorkView, selectWorkTask, loadMoreWork,
    };
}
