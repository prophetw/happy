import type { DispatchHistory } from '@/sync/sync';
import { DotDispatchDetail } from './DotDispatchDetail';
import { DotDispatchContext, type DispatchInput } from './DotDispatchContext';
import { ChatNoteScope } from './NoteReferences';
import type { ReferenceDraft } from './noteReference';
import { DotOutputImages } from './DotOutputImages';
import { DotInboxContext, disposition, workLabel, workReferenceLabel, type InboxWork } from './DotInbox';
import type { InboxChange } from '@/sync/dotsWorkspaceCommand';
import type { DotWorkReference } from '@slopus/happy-wire';
import { DotSearch } from './DotSearch';
import { dispatchReceiptText } from './dispatchReceiptText';
import { speedLabel } from './CodexSpeedPicker';
import { DotTaskTiming } from './DotTaskTiming';
import { canSupplement, DotWorkSupplement } from './DotWorkSupplement';
import { DotWorkReport } from './DotWorkReport';
import { formatWorkItemTimestamp } from '@/utils/messageTimestamp';
import * as React from 'react';
import { ActivityIndicator, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Modal as GlobalModal } from '@/modal';
import { randomUUID } from 'expo-crypto';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useFocusEffect } from '@react-navigation/native';
import { useUnistyles } from 'react-native-unistyles';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { ChatContentWidthContext } from '@/components/ChatContentWidthContext';
import { storage, useSession, useMachine } from '@/sync/storage';
import { formatMachineLabel } from '@/sync/machineLabel';
import { sync } from '@/sync/sync';
import type { Session } from '@/sync/storageTypes';
import { createTestloopDotsNavigationGuard } from '@/sync/testloopDotsNavigation';
import { collectingWorkResult, testloopWorkStatus, testloopWorkQueueReason, type TestloopDotsMetadata } from '@/sync/testloopDots';
import { kindLabel } from '@/sync/dotMemoryKinds';
import { t } from '@/text';
import { DotTaskReclaimNotice } from './DotTaskReclaimNotice';
import { useAuth } from '@/auth/AuthContext';
import { getServerUrl } from '@/sync/serverConfig';
import { dotMemoryEditError, dotMemoryEditRejected, dotMemoryValueBytes, DOT_MEMORY_VALUE_MAX_BYTES, readDotMemoryTombstone, requestDotMemoryEdit, type DotMemoryEditRequest } from '@/sync/dotMemoryEdit';
import { observationError } from '@/sync/dotObservation';
import { useDotsWorkspace } from './useDotsWorkspace';
import { DotsConnectionsPanel } from './DotsConnectionsPanel';
import { localMainStatus } from './workspaceLocalMainText';
import { DotWorkspaceCloseout } from './DotWorkspaceCloseout';
import { DotWorkDiscard } from './DotWorkDiscard';
import { DotAboutPanel } from './DotAboutPanel';
import { DotComposerDispatchBar } from './DotComposerDispatchBar';
import { dotPermissionModeLabel } from './dotPermissionLabels';
import type { DotDispatchOverride } from '@slopus/happy-wire';
import type { DotDispatchConfig } from '@/sync/dotsWorkspaceRead';
import { DotPlanPanel } from './DotPlanPanel';
import { DotCredentials } from './DotCredentials';
import { credentialIntent, executeCredential, instruction, listCredentials, type Credential } from '@/sync/dotCredentials';
import { DotFilesPanel } from './DotFilesPanel';
import { NoteTags } from './NoteTags';
import { DotNoteSaveContext } from './DotNoteSaveContext';
import { DotObservationPanel } from './DotObservationPanel';
import { dotPanelColors, dotPanelRowAccent } from './dotPanelColors';
import { DotMemoryToolHint } from './DotMemoryToolHint';
import { DotRecoveryNotice } from './DotRecoveryNotice';
import { ToolCallRendererContext, type ToolCallRenderer } from '@/components/tools/ToolCallRendererContext';
import { dotMemoryHint, type DotMemoryTarget } from '@/utils/dotMemoryTool';
import { DotClipBody, DotClipContext } from './DotClipBody';
import { DotClipMenu } from './DotClipMenu';
import { clipLabels, quoteClip, type ClipAction, type ClipSource } from '@/sync/dotClip';
import { readDotsWorkspace } from '@/sync/dotsWorkspaceRead';
import * as Clipboard from 'expo-clipboard';
import { writeDotPlan, noteDisplayTitle } from '@/sync/dotPlans';
import { extractChatDotFiles, listDotFiles, registerDotFile, type DotDeliveryFile, type DotFileEntry } from '@/sync/dotFiles';
import { formatAttachmentSize } from '@/utils/dotFile';

type DotMetadata = Extract<TestloopDotsMetadata, { kind: 'dot' }>;
type SideTab = 'work' | 'note' | 'files' | 'memory' | 'activity' | 'about';
type Tab = 'chat' | SideTab;
const SIDE_WIDTH = 320;
const tabLabels = { chat: '对话', work: '工作', note: '随记', files: '文件', memory: '记忆', activity: '活动', about: '本 Dot' };
const finishedWork = new Set(['completed', 'succeeded', 'failed', 'canceled', 'cancelled', 'unscheduled']);
const workNeedingAttention = new Set(['blocked', 'paused', 'awaiting_user', 'awaiting_approval']);
const workInProgress = new Set(['preparing', 'creating', 'running', 'executing', 'reviewing', 'repairing', 'canceling']);
type MemoryDraft = { binding: object; action: 'remember' | 'forget'; scope: 'dot' | 'user'; key: string; text: string;
    kind: 'fact' | 'preference' | 'commitment'; json: boolean; expiresAt: string | null; existing: boolean; revision: number; clip?: boolean; savedText?: string };
type MemoryTarget = DotMemoryTarget & { nonce: number; binding: object };
const memoryDraftKey = (draft: Pick<MemoryDraft, 'scope' | 'key'>) => JSON.stringify([draft.scope, draft.key.trim().normalize('NFC')]);

function taskWorkspaceSummary(execution?: {
    mode: string; workspaceState?: string; reclaimState?: string; reclaimReason?: string; reclaimOperationID?: string;
    reclaimPolicy?: 'automatic' | 'manual' | 'unknown'; dirty?: boolean; closeoutHeld?:boolean; closeoutChoice?:string; admissionPolicy?:string;
    releaseKind?: 'merged' | 'branch-retained' | 'no-change' | 'discarded' | 'absent'; retainedBranch?: string;
    deliveryPhase?: string; resultCommit?: string; baseCommit?: string; branch?: string;
}) {
    if (execution?.mode !== 'worktree') return;
    if (execution.releaseKind === 'branch-retained') return `已提交到本地分支（未合入主干 · 检出已释放${execution.retainedBranch ? ` · ${execution.retainedBranch}` : ''}）`;
    if (execution.releaseKind === 'discarded') return '工作区已删除';
    if (execution.releaseKind === 'absent') return '工作区记录已核销';
    if (execution.releaseKind === 'no-change') return '无改动 · 工作区已释放';
    if (execution.releaseKind === 'merged' || execution.deliveryPhase === 'released') return '已合入主干 · 工作区已释放';
    if (execution.reclaimOperationID && execution.reclaimState === 'released') return '工作区已回收';
    if (execution.closeoutHeld || execution.closeoutChoice==='keep' && !execution.admissionPolicy) return '工作区已保留';
    if (execution.resultCommit && execution.baseCommit && execution.resultCommit !== execution.baseCommit && !execution.dirty && execution.deliveryPhase !== 'merged') {
        if (execution.reclaimReason === 'WORKSPACE_NOT_IN_MAIN') return '已提交到本地分支（未合入主干）';
    }
    if (!execution.reclaimOperationID && !execution.admissionPolicy && execution.workspaceState !== 'retiring') {
        if (execution.reclaimPolicy === 'manual') return '工作区可手动删除或回收';
        if (execution.reclaimPolicy !== 'automatic' && (!execution.reclaimReason || execution.reclaimReason === 'task_running'))
            return '工作区回收方式待确认';
    }
    if (execution.reclaimReason === 'WORKSPACE_NOT_IN_MAIN') return '已提交到本地分支（未合入主干）';
    if (execution.reclaimReason === 'task_running') return '工作区可自动回收';
    if (execution.reclaimReason === 'queued_running_or_recovery_reference') return '等待其他任务或恢复操作释放工作区';
    if (execution.reclaimReason === 'workspace_idle_close_pending') return '自动收尾中 · 正在关闭空闲执行会话';
    if (execution.reclaimState === 'attention' || execution.dirty) return '工作区需处理 · 查看原因';
    if (execution.reclaimState === 'waiting' || execution.workspaceState === 'retiring') return '工作区正在自动收尾';
    return execution.reclaimPolicy === 'automatic' ? '工作区可自动回收' : '工作区回收方式待确认';
}

export type DotComposerDispatchBridge = {
    dispatchBar: React.ReactNode;
    dispatchOverride: DotDispatchOverride | null;
    oncePermission?: string;
    onClearDispatchOverride: () => void;
};

export type DotComposerFilesBridge = {
    reference?: DotWorkReference;
    referenceBar?: React.ReactNode;
    clearReference: () => void;
    onPickCredential: () => void;
    sendCredential: (message: string) => Promise<boolean>;
    attachFileRequest: { id: string; file: { ref: string; name: string; size: number; mimeType: string } } | null;
    onPickExistingFile?: () => void;
    onDotFileUploaded?: (file: { ref: string; name: string; size: number; mimeType: string }) => void;
};

// Keep frequent progress updates local. Re-rendering the entire Dot here can delay
// the first frame until the hidden conversation has also finished rendering.
function DispatchLookup({ sessionId, input, current, onFound, onError, error }: {
    sessionId: string; input: DispatchInput; current: () => boolean;
    onFound: (history?: DispatchHistory) => void; onError: (error: string) => void; error?: string;
}) {
    const { theme } = useUnistyles();
    const colors = theme.colors;
    const pending = React.useRef<AbortController | null>(null);
    const [stage, setStage] = React.useState<'local' | 'reading' | 'decrypting'>();
    React.useLayoutEffect(() => () => pending.current?.abort(), []);
    const locate = async () => {
        if (pending.current || !current()) return;
        const controller = new AbortController();
        pending.current = controller;
        setStage('local');
        try {
            const found = await sync.locateDispatchMessage(sessionId, input.inputId, input.inputSeq, controller.signal, setStage);
            if (controller.signal.aborted || !current()) return;
            if (found) onFound(found.history);
            else onError('未找到本次派发的用户消息，原消息可能已删除或关联已失效。');
        } catch {
            if (!controller.signal.aborted && current()) onError('暂时无法读取原消息，请检查网络后重试。');
        } finally {
            pending.current = null;
            if (!controller.signal.aborted) setStage(undefined);
        }
    };
    const label = stage ? '正在定位…' : error ? '重试定位' : '查看派发上下文';
    const ink = stage ? '#101820' : colors.text;
    return <>
        <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ busy: !!stage, disabled: !!stage }}
            disabled={!!stage} onPress={locate} style={{ backgroundColor: stage ? colors.textLink : colors.surfaceHigh,
                minHeight: 44, padding: 12, borderRadius: 10, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            {!!stage && <ActivityIndicator size="small" color={ink} />}
            <Text style={{ color: ink, fontSize: 14, lineHeight: 23, fontWeight: stage ? '700' : '400' }}>{label}</Text>
        </Pressable>
        {!stage && !!error && <Text accessibilityLiveRegion="polite" style={[{ color: colors.text, fontWeight: '600', width: '100%', lineHeight: 23 },
            dotPanelRowAccent(dotPanelColors(theme).failure)]}>{error}</Text>}
        {!!stage && <Text accessibilityLiveRegion="polite" style={{ color: colors.text, fontWeight: '600', width: '100%' }}>
            {stage === 'decrypting' ? '正在解密派发上下文…' : stage === 'reading' ? '正在读取原消息及附近对话…' : '正在检查本地消息…'}
        </Text>}
    </>;
}

/** Keep Happy's real conversation mounted while its host-backed work/memory panel changes. */
export function DotSessionContent({ session, metadata, active, children, search, renderWebHeader, desktopTools, topInset = 0, retired = false, simple = false }: {
    renderWebHeader?: (column?: { visible: boolean; toggle: () => void }) => React.ReactNode;
    desktopTools?: { sidebar: (onReturn: () => void) => React.ReactNode; open: boolean; overlay: React.ReactNode; onReturn: () => void };
    search?: { close: () => void; workspaceLink: React.ReactNode };
    simple?: boolean;
    session: Pick<Session, 'id' | 'presence'> & Partial<Pick<Session, 'metadata'>>;
    metadata: DotMetadata; active: boolean; retired?: boolean;
    children: (request: { id: string; text: string } | null, dotDispatch?: DotComposerDispatchBridge, dotFiles?: DotComposerFilesBridge) => React.ReactNode; topInset?: number;
}) {
    const { theme } = useUnistyles();
    const { credentials, isAuthenticated } = useAuth(), server = getServerUrl();
    const colors = theme.colors;
    const panelColors = dotPanelColors(theme);
    const navigate = useNavigateToSession(), router=useRouter();
    const navigation = React.useMemo(createTestloopDotsNavigationGuard, []);
    const [width, setWidth] = React.useState(0), [tab, setTab] = React.useState<Tab>('chat');
    const [managingConnections, setManagingConnections] = React.useState(false);
    const [sideTab, setSideTab] = React.useState<SideTab>('work'), [expanded, setExpanded] = React.useState(true);
    const [showTools, setShowTools] = React.useState(false);
    const [showHistory, setShowHistory] = React.useState(false);
    const [workFilter, setWorkFilter] = React.useState('');
    const [reference, setReference] = React.useState<DotWorkReference>();
    const [visit, setVisit] = React.useState<{ input: DispatchInput; history?: DispatchHistory; phase: 'locating' | 'found' | 'failed' }>();
    const [lookup, setLookup] = React.useState<string>();
    const workScroll = React.useRef<ScrollView>(null);
    const workOffset = React.useRef(0);
    const returnOffset = React.useRef(0);
    const [inboxRevision, setInboxRevision] = React.useState(0);
    const [followExpanded, setFollowExpanded] = React.useState(false);
    const [menuId, setMenuId] = React.useState<string>();
    const [showDeliveries, setShowDeliveries] = React.useState(false);
    const [showTaskDetails, setShowTaskDetails] = React.useState(false);
    const reviewLabels = { ack: '确认已人工完成', remove: '取消未派发任务', resume: '继续执行' };
    type WorkAction = { binding: object; taskId: string; operation: keyof typeof reviewLabels | 'cancel' | 'dismiss' | 'restore' | 'continue-archived' | 'stop-launch-watch' | 'continue-launch' };
    const workActionLock = React.useRef<WorkAction | null>(null);
    const [workBusy, setWorkBusy] = React.useState<WorkAction | null>(null);
    const [workFeedback, setWorkFeedback] = React.useState<{ taskId: string; text: string; error?: true; pending?: true } | null>(null);
    const [diagnosticMode, setDiagnosticMode] = React.useState<'activity' | 'basis' | null>(null);
    const [taskId, setTaskId] = React.useState<string | null>(null), [error, setError] = React.useState<string | null>(null);
    const [taskRouteAfterDismiss, setTaskRouteAfterDismiss] = React.useState<Href | null>(null);
    const [memoryEdit, setMemoryEdit] = React.useState<MemoryDraft | null>(null);
    const [memoryBusy, setMemoryBusy] = React.useState(false), [memoryUnknown, setMemoryUnknown] = React.useState(false);
    const [memoryError, setMemoryError] = React.useState<string | null>(null), [memoryRefresh, setMemoryRefresh] = React.useState(0);
    const [memoryOpen, setMemoryOpen] = React.useState(false);
    const [hintTarget, setMemoryTarget] = React.useState<MemoryTarget | null>(null);
    const memoryBinding = React.useMemo(() => ({}), [session.id, metadata.workspaceId, metadata.workspaceSessionId, metadata.dotId,
        credentials?.token, credentials?.secret, server, isAuthenticated, retired]);
    const memoryTarget = hintTarget?.binding === memoryBinding ? hintTarget : null;
    const memoryCurrent = React.useRef({ binding: memoryBinding, active });
    memoryCurrent.current = { binding: memoryBinding, active };
    const memoryAttempt = React.useRef<{ binding: object; request: DotMemoryEditRequest; running: boolean; uncertain: boolean } | null>(null);
    const memoryConflictDrafts = React.useRef(new Map<string, MemoryDraft>());
    const [undo, setUndo] = React.useState<{ notice: string; run: () => Promise<unknown> }>();
    const clipBusy = React.useRef(false);
    const [notice, setNotice] = React.useState<string | null>(null);
    const [clearConfirming, setClearConfirming] = React.useState(false);
    const [composeRequest, setComposeRequest] = React.useState<{ id: string; text: string } | null>(null);
    const [attachFileRequest, setAttachFileRequest] = React.useState<{ id: string; file: { ref: string; name: string; size: number; mimeType: string } } | null>(null);
    const [noteClip, setNoteClip] = React.useState<{
        binding: object; id: string; title: string; text: string; source?: ClipSource; tags?: string[]; failed?: boolean;
    }>();
    const [noteRefreshKey, setNoteRefreshKey] = React.useState(0);
    const [filesRefreshKey, setFilesRefreshKey] = React.useState(0);
    const [credentialMode, setCredentialMode] = React.useState<'manage' | 'pick' | 'history'>();
    const chosenCredential = React.useRef<Credential | undefined>(undefined);
    const [filePickerOpen, setFilePickerOpen] = React.useState(false);
    const [filePickerLoading, setFilePickerLoading] = React.useState(false);
    const [filePickerItems, setFilePickerItems] = React.useState<DotFileEntry[]>([]);
    const [filePickerDeliveries, setFilePickerDeliveries] = React.useState<DotDeliveryFile[]>([]);
    const [filePickerError, setFilePickerError] = React.useState('');
    const [oncePermission, setOncePermission] = React.useState<string>();
    const [dispatchOverride, setDispatchOverride] = React.useState<DotDispatchOverride | null>(null);
    const [showMachines, setShowMachines] = React.useState(false);
    const [dispatchConfig, setDispatchConfig] = React.useState<DotDispatchConfig | null>(null);
    const [dispatchConfigLoading, setDispatchConfigLoading] = React.useState(false);
    const [dispatchConfigUnsupported, setDispatchConfigUnsupported] = React.useState(false);
    // The desktop file picker is offered from 1100px window width. Measure
    // the space after the session list, before subtracting the single column.
    const wide = width >= 920 || !!desktopTools;
    const desktop = wide && Platform.OS === 'web';
    const toolOpen = !!desktopTools?.open;
    const columnVisible = wide ? expanded || toolOpen : tab !== 'chat';
    const chatWidth = width - (columnVisible ? SIDE_WIDTH : 0);
    // Let long lines grow more slowly than the viewport on large monitors.
    const contentWidth = desktop && chatWidth > 800 ? Math.min(1280, Math.round(800 + (chatWidth - 800) / 3)) : undefined;
    const returnToDot = desktopTools?.onReturn;
    React.useEffect(() => {
        if (simple) {
            setTab(current => current === 'activity' ? 'chat' : current);
            setSideTab(current => current === 'activity' ? 'work' : current);
            setDiagnosticMode(null);
        }
    }, [simple]);
    const workVisible = !retired && Boolean(visit || taskId || (wide ? expanded && !toolOpen && sideTab === 'work' : tab === 'work'));
    const data = useDotsWorkspace(metadata.workspaceSessionId, metadata.workspaceId, active, metadata.dotId, workVisible);
    const loadDispatchConfig = typeof data.loadDispatchConfig === 'function' ? data.loadDispatchConfig : undefined;
    const pending = data.pendingFor(metadata.dotId);
    const currentDots = React.useRef(data);
    currentDots.current = data;
    // Use the existing projection. A report can land while no running task is being polled.
    const wasVisible = React.useRef(workVisible);
    React.useEffect(() => {
        if (!wasVisible.current && workVisible && !taskId && active && data.ready) void currentDots.current.refresh();
        wasVisible.current = workVisible;
    }, [workVisible, active, data.ready, taskId]);
    React.useEffect(() => {
        if (!active || retired || !data.ready || !storage.subscribe) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unsubscribe = storage.subscribe((state, before) => {
            const latest = state.sessionMessages[session.id]?.messages;
            const previous = before.sessionMessages[session.id]?.messages;
            if (!latest || latest === previous || !previous?.length) return;
            const message = latest[0];
            if (message?.kind !== 'agent-text' || message.isThinking || message.id === previous[0].id) return;
            if (!message.meta?.dotReport && !latest.find(m => m.kind === 'user-text')?.meta?.workReference) return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                setInboxRevision(n => n + 1);
                void currentDots.current.refresh();
            }, 350);
        });
        return () => { clearTimeout(timer); unsubscribe(); };
    }, [active, retired, data.ready, session.id]);
    const dispatchConfigEpoch = React.useRef(0);
    React.useEffect(() => {
        dispatchConfigEpoch.current++;
        setOncePermission(undefined);
        setDispatchConfigLoading(false);
        setDispatchOverride(null);
        setShowMachines(false);
        setDispatchConfig(null);
        setDispatchConfigUnsupported(false);
    }, [session.id, metadata.dotId]);
    const refreshDispatchConfig = React.useCallback(async () => {
        if (retired || !active || !data.ready || !loadDispatchConfig || dispatchConfigUnsupported) return;
        const epoch = ++dispatchConfigEpoch.current;
        setDispatchConfigLoading(true);
        try {
            const loaded = await loadDispatchConfig(metadata.dotId);
            if (dispatchConfigEpoch.current === epoch) setDispatchConfig(loaded);
        } catch (cause) {
            if (dispatchConfigEpoch.current === epoch && cause instanceof Error && cause.message === 'dot_dispatch_config_unsupported') {
                setDispatchConfigUnsupported(true);
            }
        } finally {
            if (dispatchConfigEpoch.current === epoch) setDispatchConfigLoading(false);
        }
    }, [retired, active, data.ready, loadDispatchConfig, metadata.dotId, dispatchConfigUnsupported]);
    React.useEffect(() => {
        if (!retired && active && data.ready && loadDispatchConfig && !dispatchConfig && !dispatchConfigUnsupported) {
            void refreshDispatchConfig();
        }
    }, [retired, active, data.ready, loadDispatchConfig, dispatchConfig, dispatchConfigUnsupported, refreshDispatchConfig]);
    // A receipt may arrive after leaving About, or from another device.
    const dispatchRevision = data.projection?.snapshot?.editVersions?.[metadata.dotId];
    const lastRevision = React.useRef(dispatchRevision);
    React.useEffect(() => {
        if (!active || !dispatchRevision || lastRevision.current === dispatchRevision) return;
        lastRevision.current = dispatchRevision;
        if (dispatchConfig && dispatchConfig.editVersion !== dispatchRevision && !dispatchConfigLoading)
            void refreshDispatchConfig();
    }, [active, dispatchRevision, dispatchConfig, dispatchConfigLoading, refreshDispatchConfig]);
    const compactPanel = Platform.OS === 'web' || Platform.OS === 'ios' || Platform.OS === 'android';
    const narrowIos = Platform.OS === 'ios' && !wide;
    const wideRef = React.useRef(wide);
    wideRef.current = wide;
    const memoryNonce = React.useRef(0);
    // Hint targets open the observation panel without touching the chat draft.
    const openMemory = React.useCallback((target: DotMemoryTarget) => {
        setMemoryTarget({ binding: memoryBinding, keyDigest: target.keyDigest, scope: target.scope, nonce: ++memoryNonce.current });
        setMemoryOpen(false); setDiagnosticMode(null); setTaskId(null); setShowTools(false);
        returnToDot?.();
        if (wideRef.current) { setSideTab('memory'); setExpanded(true); } else setTab('memory');
    }, [returnToDot, memoryBinding]);
    const renderDotMemoryTool = React.useCallback<ToolCallRenderer>(({ tool }) => {
        const hint = dotMemoryHint(tool);
        return hint ? <DotMemoryToolHint hint={hint} onOpen={openMemory} /> : undefined;
    }, [openMemory]);
    const snapshot = data.projection?.snapshot;
    const ownedDot = snapshot?.dots.find(dot => dot.id === metadata.dotId && dot.sessionId === session.id);
    const own = Boolean(ownedDot);
    const profileDot = data.ready && snapshot?.ok && snapshot.workspaceId === metadata.workspaceId ? ownedDot : undefined;
    const view = own ? data.projection?.details[metadata.dotId] : undefined;
    const detail = view?.data.dotId === metadata.dotId ? view.data : undefined;
    const workView = detail?.workView;
    const selectedRow = detail?.tasks.find(task => task.id === taskId);
    const workItem = workView ? detail?.selectedTask : selectedRow;
    const selectedTask = workItem?.id === taskId ? workItem : undefined;
    // One sheet owns both the loading state and the loaded task so iOS never has to
    // present a second modal while the first is still being dismissed.
    const [searchTask, setSearchTask] = React.useState<{ id: string; title: string }>();
    const workSheetRow = selectedTask ?? (workView ? selectedRow : undefined) ?? (searchTask?.id === taskId ? searchTask : undefined);
    const [dispatch, setDispatch] = React.useState<{ scope: object; task: string }>();
    const showingDispatch = dispatch?.scope === memoryBinding && dispatch.task === selectedTask?.id && own && !retired;
    const closeWorkTask = () => {
        setDispatch(undefined);
        setTaskId(null);
        setSearchTask(undefined);
        if (workView) void data.selectWorkTask();
    };
    const [releasedWorkspace, setReleasedWorkspace] = React.useState<{ scope:object; taskId:string }>();
    const selectedWorkspaceReleased=releasedWorkspace?.scope===memoryBinding && releasedWorkspace.taskId===selectedTask?.id;
    const [ownerReleasedWorkspace,setOwnerReleasedWorkspace] = React.useState<{scope:object;taskId:string}>();
    const ownerReleased=ownerReleasedWorkspace?.scope===memoryBinding && ownerReleasedWorkspace.taskId===selectedTask?.id;
    const rememberOwnerRelease=React.useCallback(()=>{
        if(selectedTask?.id) setOwnerReleasedWorkspace(previous=>previous?.scope===memoryBinding && previous.taskId===selectedTask.id
            ? previous : {scope:memoryBinding,taskId:selectedTask.id});
    },[memoryBinding,selectedTask?.id]);
    const selectedWorkId = React.useRef(selectedTask?.id);
    selectedWorkId.current = selectedTask?.id;
    const sessionMachineID = useSession(selectedTask?.executionSessionId ?? '')?.metadata?.machineId;
    const taskMachineID = selectedTask?.executionMachineID ?? selectedTask?.workspaceCreation?.machineID ?? sessionMachineID;
    const taskExecutionDirectory = selectedTask?.executionDirectory ?? selectedTask?.execution?.directory;
    const taskMachine = useMachine(taskMachineID ?? '');
    const controllerMachineID = snapshot?.controllerMachineID ?? dispatchConfig?.controllerMachineID ?? undefined;
    const isTaskController = Boolean(taskMachineID && controllerMachineID && taskMachineID === controllerMachineID);
    React.useEffect(() => {
        if (taskRouteAfterDismiss && !selectedTask) setTaskRouteAfterDismiss(null);
    }, [selectedTask, taskRouteAfterDismiss]);
    const openTaskRoute = (destination: Href) => {
        if (Platform.OS === 'ios') {
            setTaskRouteAfterDismiss(destination);
            return;
        }
        if (Platform.OS !== 'web') closeWorkTask();
        router.push(destination);
    };
    const openProjectWorkspaces = (projectID: string, requestID?: string) => {
        const query = new URLSearchParams({ projectID, ...(requestID ? { requestID } : {}),
            ...(requestID && taskMachineID ? { machineID: taskMachineID } : {}) });
        const destination = `/settings/project-workspaces?${query}` as Href;
        if (requestID && Platform.OS === 'ios') {
            setTaskRouteAfterDismiss(destination);
            return;
        }
        if (requestID) closeWorkTask();
        router.push(destination);
    };
    const openSelectedWorkspace = selectedTask?.execution?.mode==='worktree'
        ? ()=>openProjectWorkspaces(selectedTask.execution!.projectID, selectedTask.sendRequestID) : undefined;
    type Delivery = NonNullable<NonNullable<typeof detail>['pendingIntegration']>['items'][number];
    const pendingByProject = new Map<string, Delivery[]>();
    for (const delivery of detail?.pendingIntegration?.items ?? []) {
        const project = pendingByProject.get(delivery.projectID) ?? [];
        project.push(delivery);
        pendingByProject.set(delivery.projectID, project);
    }
    useFocusEffect(React.useCallback(() => {
        navigation.update(`${session.id}:${metadata.workspaceId}:${metadata.dotId}`, active);
        return () => navigation.invalidate();
    }, [navigation, session.id, metadata.workspaceId, metadata.dotId, active, memoryBinding]));
    React.useEffect(() => {
        memoryAttempt.current = null; setMemoryEdit(null); setMemoryOpen(false); setMemoryBusy(false); setMemoryUnknown(false); setMemoryError(null);
        memoryConflictDrafts.current.clear();
        setUndo(undefined);
        setReference(undefined); setNotice(null); setDiagnosticMode(null); setMemoryTarget(null);
        setSearchTask(undefined); setTaskId(null); setShowTools(false); setShowHistory(false); setWorkFilter(''); setShowDeliveries(false); setFollowExpanded(false); setMenuId(undefined);
        setShowTaskDetails(false); setManagingConnections(false);
        setWorkBusy(null); setWorkFeedback(null);
    }, [memoryBinding]);
    React.useEffect(() => {
        memoryCurrent.current = { binding: memoryBinding, active };
        return () => { memoryCurrent.current = { binding: {}, active: false }; };
    }, [memoryBinding, active]);
    const memoryBindingIsCurrent = () => memoryCurrent.current.binding === memoryBinding
        && isAuthenticated && Boolean(credentials?.token) && sync.getCredentials()?.token === credentials?.token
        && sync.getCredentials()?.secret === credentials?.secret && getServerUrl() === server;
    const memoryIsCurrent = () => !retired && memoryBindingIsCurrent() && memoryCurrent.current.active
        && currentDots.current.ready && currentDots.current.projection?.snapshot?.dots.some(dot => dot.id === metadata.dotId && dot.sessionId === session.id);
    const beginMemoryEdit = (draft: Omit<MemoryDraft, 'binding'>) => {
        if (!memoryIsCurrent()) { setNotice('工作台数据还没就绪，稍后再处理这条记忆。'); return; }
        if (memoryAttempt.current?.binding === memoryBinding) { setMemoryOpen(true); return; }
        const conflict = draft.action === 'remember' && !draft.clip ? memoryConflictDrafts.current.get(memoryDraftKey(draft)) : undefined;
        setMemoryEdit({ ...draft, binding: memoryBinding, ...(conflict ? { text: conflict.text, json: conflict.json,
            expiresAt: conflict.expiresAt, savedText: draft.text } : {}) });
        setMemoryOpen(true); setMemoryError(null); setMemoryUnknown(false); setNotice(null);
    };
    const saveMemory = async () => {
        if (!memoryIsCurrent() || !memoryEdit || memoryEdit.binding !== memoryBinding || memoryAttempt.current?.running) return;
        let attempt = memoryAttempt.current;
        if (!attempt) {
            let operation: DotMemoryEditRequest['operation'];
            if (memoryEdit.action === 'forget') operation = { action: 'forget', key: memoryEdit.key, revision: memoryEdit.revision };
            else {
                if (!memoryEdit.key.trim() || !memoryEdit.text.trim()) { setMemoryError('请填写记忆名称和内容。'); return; }
                let value;
                try { value = memoryEdit.json ? JSON.parse(memoryEdit.text) : memoryEdit.text; }
                catch { setMemoryError('内容不是有效的 JSON，请修正后重试。'); return; }
                const valueBytes = dotMemoryValueBytes(value);
                if (valueBytes > DOT_MEMORY_VALUE_MAX_BYTES) {
                    setMemoryError(dotMemoryEditError(new Error('memory_edit_invalid_request'))); return;
                }
                const expiry = memoryEdit.expiresAt?.trim() || null;
                if (expiry && (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(expiry) || !Number.isFinite(Date.parse(expiry)) || Date.parse(expiry) <= Date.now())) {
                    setMemoryError('请输入包含时区的未来 ISO 时间，或清空有效期。'); return;
                }
                operation = { action: 'remember', key: memoryEdit.key.trim().normalize('NFC'), revision: memoryEdit.revision,
                    kind: memoryEdit.kind, value, expiresAt: expiry ? new Date(expiry).toISOString() : null };
            }
            attempt = { binding: memoryBinding, running: false, uncertain: false, request: { schemaVersion: 1, workspaceId: metadata.workspaceId,
                dotId: metadata.dotId, dotSessionId: session.id, scope: memoryEdit.scope, requestID: randomUUID(), operation } };
            memoryAttempt.current = attempt;
        }
        if (attempt.binding !== memoryBinding) return;
        attempt.running = true; setMemoryBusy(true); setMemoryError(null);
        let recreationChecked = false;
        try {
            for (;;) {
                try {
                    const receipt = await requestDotMemoryEdit(metadata.workspaceSessionId, attempt.request);
                    // An already submitted write still resolves while its screen is hidden or refreshing.
                    if (!memoryBindingIsCurrent() || memoryAttempt.current !== attempt) return;
                    memoryConflictDrafts.current.delete(memoryDraftKey(memoryEdit));
                    memoryAttempt.current = null; setMemoryEdit(null); setMemoryOpen(false); setMemoryUnknown(false); setMemoryRefresh(value => value + 1);
                    setNotice(receipt.currentRevision > receipt.revision ? '此次记忆操作已完成，记忆已有后续修改，正在刷新最新内容。'
                        : receipt.action === 'forget' ? '记忆已忘记。' : '记忆已保存。');
                    return;
                } catch (failure) {
                    if (!memoryBindingIsCurrent() || memoryAttempt.current !== attempt) return;
                    const attemptOperation: DotMemoryEditRequest['operation'] = attempt.request.operation;
                    if (!recreationChecked && !attempt.uncertain && failure instanceof Error && failure.message === 'memory_edit_revision_conflict'
                        && memoryEdit.action === 'remember' && !memoryEdit.existing && attemptOperation.action === 'remember' && attemptOperation.revision === 0) {
                        recreationChecked = true;
                        let tombstoneRevision: number | null;
                        try { tombstoneRevision = await readDotMemoryTombstone(metadata.workspaceSessionId, metadata.dotId, memoryEdit.scope, attemptOperation.key); }
                        catch (readFailure) {
                            memoryAttempt.current = null; memoryConflictDrafts.current.set(memoryDraftKey(memoryEdit), memoryEdit);
                            setMemoryError(observationError(readFailure)); return;
                        }
                        if (!memoryBindingIsCurrent() || memoryAttempt.current !== attempt) return;
                        if (tombstoneRevision !== null) {
                            const confirmed = await GlobalModal.confirm(t('common.recreateMemoryTitle'),
                                t('common.recreateMemoryMessage', { key: attemptOperation.key, revision: tombstoneRevision }), { confirmText: t('common.create') });
                            if (!memoryBindingIsCurrent() || memoryAttempt.current !== attempt) return;
                            if (confirmed) {
                                attempt = { binding: memoryBinding, running: true, uncertain: false, request: { ...attempt.request,
                                    requestID: randomUUID(), operation: { ...attemptOperation, revision: tombstoneRevision } } };
                                memoryAttempt.current = attempt;
                                continue;
                            }
                        }
                    }
                    if (!attempt.uncertain && dotMemoryEditRejected(failure)) {
                        memoryAttempt.current = null;
                        if (failure instanceof Error && failure.message === 'memory_edit_revision_conflict' && memoryEdit.action === 'remember')
                            memoryConflictDrafts.current.set(memoryDraftKey(memoryEdit), memoryEdit);
                    }
                    else { attempt.uncertain = true; setMemoryUnknown(true); }
                    setMemoryError(dotMemoryEditError(failure) + (attempt.uncertain && dotMemoryEditRejected(failure) ? ' 上次请求结果仍待核对，重试会沿用原请求。' : ''));
                    return;
                }
            }
        } finally {
            attempt.running = false;
            if (memoryCurrent.current.binding === memoryBinding) setMemoryBusy(false);
        }
    };
    const body = { color: colors.text, fontSize: 14, lineHeight: 23 };
    const muted = { color: colors.textSecondary, fontSize: 12, lineHeight: 21 };
    const heading = { color: colors.text, fontSize: 17, fontWeight: '600' as const };
    const button = { minHeight: 44, padding: 12, borderRadius: 10, backgroundColor: colors.surfaceHigh, justifyContent: 'center' as const };
    const compactButton = { minHeight: 34, paddingVertical: 6, paddingHorizontal: 12, borderRadius: 8 };
    const action = (label: string, onPress: () => void, disabled = false, compact = false, accessibilityLabel = label) => <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} disabled={disabled}
        onPress={onPress} style={[button, compact && compactButton, { opacity: disabled ? 0.5 : 1 }]}><Text style={body}>{label}</Text></Pressable>;
    // The selected tab owns the only filled chip, so the highlight can never be
    // mistaken for the page or another tab: weight and color move with it too.
    const tabButton = (label: string, selected: boolean, onPress: () => void, grow = false, disabled = false) => <Pressable key={label}
        accessibilityRole="tab" aria-selected={selected} accessibilityState={{ selected, disabled }} onPress={onPress} disabled={disabled}
        style={[button, { paddingHorizontal: grow ? desktop || width < 420 ? 4 : 7 : 10, paddingVertical: 8, alignItems: 'center',
            backgroundColor: selected ? colors.surfaceSelected : 'transparent' }, grow && { flexGrow: 1 }]}>
        <Text style={selected ? [body, { fontWeight: '600' as const }] : [body, { color: colors.textSecondary }]}>{label}</Text></Pressable>;
    const toConversation = (text: string) => {
        search?.close();
        setComposeRequest({ id: `${session.id}:${Date.now()}`, text });
        setTab('chat'); closeWorkTask(); setMemoryOpen(false); if (!memoryAttempt.current) setMemoryEdit(null);
        setNotice('已放入对话输入框。核对后发送，结果会回到这个 Dot。');
    };
    const replacement = data.projection?.snapshot?.ok ? data.projection.snapshot.dots.find(d => d.id === metadata.dotId)?.sessionId : undefined;
    React.useEffect(() => {
        if (!active || !replacement || replacement === session.id || pending?.request.action === 'clear') return;
        const operation = navigation.begin();
        if (!operation) return;
        void operation.afterReady(() => sync.ensureSessionReady(replacement), () => {
            if (currentDots.current.projection?.snapshot?.dots.find(d => d.id === metadata.dotId)?.sessionId === replacement) navigate(replacement);
        }).catch(() => { if (operation.isCurrent()) setError('新对话暂时无法打开，请返回工作台刷新重试。'); });
    }, [active, replacement, session.id, navigation, metadata.dotId, navigate, pending?.request.action, memoryBinding]);
    const clearConversation = async () => {
        if (clearConfirming || currentDots.current.pendingFor(metadata.dotId)) return;
        const current = currentDots.current.projection?.snapshot;
        const dot = current?.dots.find(item => item.id === metadata.dotId && item.sessionId === session.id);
        if (!dot) return;
        const operation = navigation.begin();
        if (!operation) return;
        setClearConfirming(true);
        try {
            const confirmed = await GlobalModal.confirm('清空当前对话？',
                '将删除当前聊天记录并重置模型上下文，正在进行的聊天轮次会停止。用户与 Dot 长期记忆、身份、模型设置和授权保留；独立后台任务继续运行，旧任务回报不注入新对话。此操作不可撤销。',
                { confirmText: '清空对话' });
            if (!confirmed || !operation.isCurrent() || currentDots.current.pendingFor(metadata.dotId)) return;
            const latestDot = currentDots.current.projection?.snapshot?.dots
                .find(item => item.id === metadata.dotId && item.sessionId === session.id);
            if (!latestDot) return;
            await currentDots.current.submit({ schemaVersion: 1, requestId: randomUUID(), action: 'clear', dotId: metadata.dotId });
        } finally {
            setClearConfirming(false);
        }
    };
    const openExecution = async (sessionId: string, context?: { dotTaskId?: string; dotSendRequestId?: string; dotSessionId?: string; dotTurnId?: string }) => {
        const operation = navigation.begin(); if (!operation) return;
        setError(null);
        try { await operation.afterReady(() => sync.ensureSessionReady(sessionId), () => {
            if (!storage.getState().sessions[sessionId]) throw new Error('execution_session_unavailable');
            closeWorkTask();
            navigate(sessionId, { dotExecution: true, ...context });
        }); } catch { if (operation.isCurrent()) setError('当前账号或服务器无法打开这条执行会话，请在 Dot 对话中核对执行端。'); }
    };
    const workSheetScroll = React.useRef<ScrollView | null>(null);
    const sheet = (title: string, onClose: () => void, content: React.ReactNode, taskModal?: {
        visible: boolean; onDismiss: () => void; footer?: React.ReactNode; wide?: boolean; scrollRef?: React.RefObject<ScrollView | null>;
    }, menu = false) => {
        const Frame = taskModal ? SafeAreaView : View;
        const size = { maxHeight: '90%', width: '100%', maxWidth: taskModal?.wide ? 720 : 620, borderRadius: 18, backgroundColor: colors.surface } as const;
        const body = <Frame style={{ flex: 1, backgroundColor: '#00000066', padding: 18, justifyContent: 'center', alignItems: 'center' }}>
            {taskModal ? <View accessibilityViewIsModal style={size}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, padding: 16, paddingBottom: 12 }}>
                    <Text style={[muted, { flex: 1 }]}>工作详情</Text>
                    {action('关闭', onClose)}
                </View>
                <ScrollView ref={taskModal.scrollRef} contentInsetAdjustmentBehavior="never" keyboardShouldPersistTaps="handled"
                    style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{
                        paddingHorizontal: narrowIos ? 18 : 24, paddingBottom: narrowIos ? 12 : 24, gap: narrowIos ? 12 : 18,
                    }}>
                    <Text accessibilityRole="header" style={heading}>{title}</Text>
                    {content}
                    {!narrowIos && action('关闭', onClose)}
                </ScrollView>
                {narrowIos && <View style={{ paddingHorizontal: 18, paddingVertical: 12, gap: 8, borderTopWidth: 1, borderTopColor: colors.divider }}>
                    {taskModal.footer}
                    {action('关闭', onClose)}
                </View>}
            </View> : <ScrollView contentInsetAdjustmentBehavior="never" keyboardShouldPersistTaps="handled" accessibilityViewIsModal
                style={[size, menu && { maxWidth: 380, flexGrow: 0 }]} contentContainerStyle={{ padding: 24, gap: menu ? 8 : 18 }}>
                <Text accessibilityRole="header" style={heading}>{title}</Text>{content}{action('关闭', onClose)}
            </ScrollView>}
        </Frame>;
        return <Modal transparent animationType="fade" visible={taskModal?.visible ?? true} onRequestClose={onClose} onDismiss={taskModal?.onDismiss}>
            {taskModal ? <SafeAreaProvider>{body}</SafeAreaProvider> : body}
        </Modal>;
    };
    // Keep the filtered ScrollView mounted while narrow screens show the conversation.
    const panelTab = wide ? sideTab : visit && tab === 'chat' ? 'work' : tab;
    const dispatchInput = selectedTask?.dispatchContext;
    const canLocate = selectedTask?.workSection === 'follow' && selectedTask.inbox?.state === 'open' && !selectedTask.inbox.message;
    const cleared = dispatchInput === 'cleared' || (dispatchInput && dispatchInput.epoch < (ownedDot?.conversationEpoch ?? 0));
    const available = canLocate && dispatchInput && dispatchInput !== 'cleared'
        && dispatchInput.epoch === (ownedDot?.conversationEpoch ?? 0) ? dispatchInput : undefined;
    React.useLayoutEffect(() => {
        setLookup(undefined);
    }, [taskId, memoryBinding, active, showingDispatch, available?.inputId, available?.inputSeq, available?.epoch]);
    React.useEffect(() => {
        setVisit(undefined);
    }, [memoryBinding, active, ownedDot?.conversationEpoch]);
    React.useEffect(() => { if (taskId) setVisit(undefined); }, [taskId]);

    const locateDotOrigin = React.useCallback(async (input: { kind: 'user' | 'authorization' | 'recovery'; epoch: number; inputSeq: number; inputId: string }) => {
        if (!active || !data.ready || !memoryIsCurrent()) return '当前会话暂不可用，请重试。';
        if (input.epoch !== (ownedDot?.conversationEpoch ?? 0)) return '原 Dot 对话已清空，无法定位原对话消息。';
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const found = await sync.locateDispatchMessage(session.id, input.inputId, input.inputSeq, controller.signal, () => {});
            if (!memoryIsCurrent() || selectedWorkId.current !== taskId) return '';
            if (!found) return '未找到本次派发的用户消息，原消息可能已删除或关联已失效。';
            returnOffset.current = panelTab === 'work' ? workOffset.current : 0;
            setLookup(undefined);
            setVisit({ input, history: found.history, phase: 'locating' });
            closeWorkTask();
            search?.close();
            returnToDot?.();
            setTab('chat');
            return '';
        } catch {
            return '暂时无法读取原对话消息，请检查网络后重试。';
        } finally {
            clearTimeout(timer);
        }
    }, [active, data.ready, ownedDot?.conversationEpoch, session.id, taskId, panelTab]);
    const target = React.useMemo(() => {
        if (!visit || !active || !own || visit.input.epoch !== (ownedDot?.conversationEpoch ?? 0)) return null;
        return { sessionId: session.id, input: visit.input, history: visit.history, latest: () => setVisit(undefined),
            located: visit.phase === 'locating' ? () => setVisit(v => v === visit ? { ...v, phase: 'found' } : v) : undefined };
    }, [visit, active, own, session.id, ownedDot?.conversationEpoch]);
    React.useEffect(() => {
        if (visit?.phase !== 'locating') return;
        const timer = setTimeout(() => setVisit(v => v === visit ? { ...v, phase: 'failed' } : v), 8000);
        return () => clearTimeout(timer);
    }, [visit]);
    const backToWork = () => {
        setVisit(undefined);
        setTab('work'); setSideTab('work'); setExpanded(true);
        requestAnimationFrame(() => workScroll.current?.scrollTo({ y: returnOffset.current, animated: false }));
    };
    const sideTabs: SideTab[] = ['work', 'note', 'files', 'memory', 'about'];
    const selectTab = (item: Tab) => {
        if (item === 'memory' && panelTab !== 'memory') setMemoryTarget(null);
        if (visit && item === 'work') return backToWork();
        if (item !== 'chat') setVisit(undefined);
        setShowMachines(false);
        if (wide && item !== 'chat') setSideTab(item);
        else setTab(item);
        setShowTools(false);
    };
    const observationPanel = (mode: 'memory' | 'activity' | 'basis') => <>
        <DotObservationPanel key={JSON.stringify([metadata.workspaceSessionId, metadata.dotId, session.id, mode, mode === 'memory' ? memoryTarget?.nonce : null])} sessionId={metadata.workspaceSessionId}
            workspaceId={metadata.workspaceId} dotId={metadata.dotId} dotSessionId={session.id}
            active={active && own && (mode === 'basis' || mode === 'activity' && !compactPanel || (wide ? expanded : tab !== 'chat'))}
            mode={mode} compactMemory={compactPanel} onBasis={compactPanel && mode === 'activity' ? () => setDiagnosticMode('basis') : undefined}
            presence={session.presence} refreshKey={memoryRefresh}
            initialMemory={mode === 'memory' && memoryTarget ? { keyDigest: memoryTarget.keyDigest, scope: memoryTarget.scope } : null}
            onExecution={id => void openExecution(id)}
            onEditMemory={(key, version, scope = 'dot') => {
                beginMemoryEdit({ action: 'remember', scope, key, revision: version.revision, text: typeof version.value === 'string' ? version.value : JSON.stringify(version.value),
                    kind: version.kind as MemoryDraft['kind'], json: typeof version.value !== 'string', expiresAt: version.expiresAt, existing: true });
            }} onForgetMemory={(key, revision, scope = 'dot') => {
                beginMemoryEdit({ action: 'forget', scope, key, revision, text: '', kind: 'fact', json: false, expiresAt: null, existing: true });
            }} onAddMemory={(scope = 'dot') => {
                beginMemoryEdit({ action: 'remember', scope, key: '', revision: 0, text: '', kind: 'preference', json: false, expiresAt: null, existing: false });
            }} />
    </>;
    const workSelected = panelTab === 'work';
    const filesSelected = panelTab === 'files';
    const encryption = sync.encryption;
    const dotRecordScope = React.useMemo(() => encryption ? {
        serverUrl: server, sessionId: metadata.workspaceSessionId, workspaceId: metadata.workspaceId,
        dotId: metadata.dotId, dotSessionId: session.id, encryption,
    } : null, [encryption, server, metadata.workspaceSessionId, metadata.workspaceId, metadata.dotId, session.id]);
    const sendCredential = async (text: string) => {
        const intent = credentialIntent(text);
        if (!intent || !dotRecordScope || !memoryIsCurrent()) {
            setNotice('暂时无法安全派活，请从＋选择凭据并单独发送。');
            return false;
        }
        try {
            const selected = chosenCredential.current;
            const matches = selected && instruction(selected) === text.trim() ? [selected]
                : (await listCredentials(dotRecordScope)).items.filter(r => r.name === intent.name);
            if (!memoryIsCurrent()) return false;
            if (matches.length !== 1 || intent.purpose !== matches[0].purpose) {
                setNotice(matches.length > 1 ? '存在同名凭据，请清空输入框后从＋选定一条。' : '未找到名称和用途匹配的凭据，请从＋重新选择。');
                return false;
            }
            setNotice('宿主正在执行凭据任务…');
            const result = await executeCredential(dotRecordScope, matches[0]);
            chosenCredential.current = undefined;
            if (memoryIsCurrent()) setNotice('凭据「' + intent.name + '」' + (result.status === 'passed' ? '验证成功' : '未确认成功。仅支持指定接口，未尝试其他方式。')
                + (result.delivered ? '' : ' 对话回传未确认，可在凭据中查看记录。'));
            return true;
        } catch (err) {
            if (memoryIsCurrent()) setNotice(err instanceof Error ? err.message : '凭据任务未确认，请查看记录。');
            return false;
        }
    };
    const noteSelected = panelTab === 'note';
    const attachExistingFile = React.useCallback((file: { ref: string; name: string; size: number; mimeType: string }) => {
        search?.close();
        setAttachFileRequest({ id: `${session.id}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`, file });
        setTab('chat');
        setFilePickerOpen(false);
        setNotice(`已引用「${file.name}」到输入框（无需重传）。`);
    }, [search, session.id]);
    const quoteDeliveryToChat = React.useCallback((delivery: DotDeliveryFile) => {
        toConversation(`请参考本 Dot 交付文件「${delivery.name}」（路径：${delivery.path}，来源工作项：${delivery.taskTitle} / ${delivery.taskId}）：\n`);
        setFilePickerOpen(false);
    }, [toConversation]);
    const saveMessageToNote = React.useCallback((text: string) => {
        if (!dotRecordScope || !own || retired) return;
        const body = text.trim().slice(0, 40000);
        if (!body) return;
        setNoteClip({ binding: memoryBinding, id: randomUUID(), title: '', text: body });
    }, [dotRecordScope, own, retired, memoryBinding]);
    const saveNoteClip = () => {
        if (!dotRecordScope || !noteClip || noteClip.binding !== memoryBinding) return;
        const { id, title, text, source, tags } = noteClip;
        void runClipWrite(async () => {
            try {
                const saved = await writeDotPlan(dotRecordScope, id, { operation: 'create', title, body: text, source, tags });
                if (!memoryIsCurrent()) return;
                setNoteClip(undefined);
                setNoteRefreshKey(v => v + 1);
                const notice = source ? '选文已存入随记' : '已保存到随记（不自动派活）。';
                setNotice(notice);
                setUndo({ notice, run: () => writeDotPlan(dotRecordScope, randomUUID(), {
                    operation: 'delete', id: saved.id, revision: saved.revision }) });
            } catch {
                if (memoryIsCurrent()) setNoteClip({ ...noteClip, failed: true });
            }
        });
    };
    const onDotFileUploaded = React.useCallback((file: { ref: string; name: string; size: number; mimeType: string }) => {
        if (!dotRecordScope || !own || retired) return;
        void registerDotFile(dotRecordScope, {
            ref: file.ref,
            name: file.name,
            size: file.size,
            mimeType: file.mimeType,
            source: 'chat',
            sourceSessionId: session.id,
        }).then(() => {
            setFilesRefreshKey(v => v + 1);
        }).catch(() => {});
    }, [dotRecordScope, own, retired, session.id]);
    const openExistingFilePicker = React.useCallback(() => {
        if (!dotRecordScope || !own || retired) return;
        setFilePickerOpen(true);
        setFilePickerLoading(true);
        setFilePickerError('');
        void listDotFiles(dotRecordScope).then(res => {
            const knownRefs = new Set(res.items.map(i => i.ref));
            const chatExtra = extractChatDotFiles(storage.getState().sessionMessages[session.id]?.messages, session.id)
                .filter(i => !knownRefs.has(i.ref));
            setFilePickerItems([...res.items, ...chatExtra]);
            setFilePickerDeliveries(res.deliveries ?? []);
        }).catch(() => {
            const chatExtra = extractChatDotFiles(storage.getState().sessionMessages[session.id]?.messages, session.id);
            setFilePickerItems(chatExtra);
            setFilePickerDeliveries([]);
            if (!chatExtra.length) setFilePickerError('暂时无法读取当前 Dot 文件，请稍后重试。');
        }).finally(() => setFilePickerLoading(false));
    }, [dotRecordScope, own, retired, session.id]);
    const openSource = async (source: ClipSource) => {
        if (source.sessionId !== session.id) {
            await sync.ensureSessionReady(source.sessionId).catch(() => undefined);
            if (!memoryIsCurrent()) return;
            if (!storage.getState().sessions[source.sessionId]) {
                setNotice('原会话暂时不可用，已保留摘录。');
                return;
            }
        }
        if (source.kind === 'report') {
            if (source.sessionId !== session.id) {
                router.push({ pathname: '/session/[id]', params: { id: source.sessionId, dotTaskId: source.id } });
            } else {
                setSearchTask({ id: source.id, title: '任务原报告' });
                openInboxTask(source.id);
            }
            return;
        }
        const found = await sync.ensureSessionMessage(source.sessionId, source.id).catch(() => false);
        if (!memoryIsCurrent()) return;
        if (!found) {
            setNotice('原消息缺失或暂时不可用，已保留摘录。');
            return;
        }
        router.push({ pathname: '/session/[id]/message/[messageId]', params: { id: source.sessionId, messageId: source.id } });
    };
    const [referenceDraft, setReferenceDraft] = React.useState<ReferenceDraft>();
    const notePanel = own && !retired && isAuthenticated && credentials?.token && dotRecordScope
        ? <DotPlanPanel key={JSON.stringify([server, dotRecordScope.encryption.anonID, metadata.workspaceSessionId, metadata.dotId, session.id])}
            scope={dotRecordScope} dotName={ownedDot!.name} visible={active && (!wide || expanded) && !toolOpen} refreshKey={noteRefreshKey}
            account={{ server, token: credentials.token }} dots={snapshot?.dots} partial={snapshot?.truncated === true}
            canEditDuty={!!snapshot?.instructionEditor} canEditWorker={!!snapshot?.workerInstructionEditor}
            onReference={draft => { setReferenceDraft(draft); selectTab('about'); if (wide) setExpanded(true); }}
            onSource={source => void openSource(source)} onQuoteToChat={text => { toConversation(text); if (wide) setExpanded(false); }} />
        : <Text style={muted}>{data.ready ? '当前会话无法查看此 Dot 的随记。' : '正在读取随记…'}</Text>;
    const filesPanel = own && !retired && isAuthenticated && credentials?.token && dotRecordScope
        ? <DotFilesPanel key={JSON.stringify([server, dotRecordScope.encryption.anonID, metadata.workspaceSessionId, metadata.dotId, session.id])}
            scope={dotRecordScope} dotName={ownedDot!.name} visible={active && (!wide || expanded) && !toolOpen}
            refreshKey={filesRefreshKey}
            onAttachExisting={attachExistingFile}
            onQuoteDelivery={quoteDeliveryToChat}
            onOpenFilePreview={openTaskRoute}
            onOpenOutput={row => {
                if (row.dotSessionId === session.id && row.dotId === metadata.dotId) {
                    setSearchTask({ id: row.taskId, title: row.title });
                    openInboxTask(row.taskId);
                } else {
                    void sync.ensureSessionReady(row.dotSessionId).then(() => {
                        if (memoryIsCurrent()) navigate(row.dotSessionId, { dotEntry: true, dotTaskId: row.taskId });
                    }).catch(() => setError('无法打开原工作项，请刷新重试。'));
                }
            }}
            onFilesChanged={() => setFilesRefreshKey(v => v + 1)} />
        : <Text style={muted}>{data.ready ? '当前会话无法查看此 Dot 的文件。' : '正在读取文件…'}</Text>;
    const aboutSelected = panelTab === 'about';
    const canEditDotInAbout = active && !retired && isAuthenticated && credentials?.token && snapshot?.instructionEditor
        && (snapshot.truncated !== true || snapshot.workbench?.detail?.dotId === profileDot?.id);
    const editVersion = profileDot ? snapshot?.editVersions?.[profileDot.id] : undefined;
    const aboutPanel = profileDot
        ? <DotAboutPanel key={`${metadata.workspaceId}:${profileDot.id}:${session.id}`} dot={profileDot} simple={simple}
            machinesOpen={showMachines} setMachinesOpen={setShowMachines}
            config={dispatchConfig?.dotId === profileDot.id ? dispatchConfig : null}
            configLoading={dispatchConfigLoading} defaultMachineID={snapshot?.defaultMachines?.[profileDot.id]}
            onMachinesSaved={() => { setShowMachines(false); void refreshDispatchConfig(); }}
            machineDefaults={snapshot?.dispatchByMachine?.[profileDot.id]}
            projects={snapshot?.projectBindings?.[profileDot.id]}
            global={isAuthenticated && credentials?.token ? { server, token: credentials.token } : undefined}
            noteScope={dotRecordScope ?? undefined} referenceDraft={referenceDraft} onDraftOpened={() => setReferenceDraft(undefined)}
            editor={canEditDotInAbout ? {
                scope: memoryBinding, blocked: !!pending, resultFor: data.resultFor, checkReceipt: data.checkReceipt,
                save: (requestId, expectedInstruction, instruction) => {
                    const current = currentDots.current, directory = current.projection?.snapshot;
                    if (!memoryIsCurrent() || !directory?.ok || directory.workspaceId !== metadata.workspaceId || current.pendingFor(profileDot.id))
                        return Promise.resolve(false);
                    return current.submit({ schemaVersion: 1, requestId, action: 'update', dotId: profileDot.id,
                        dotSessionId: session.id, expectedInstruction, instruction });
                },
            } : undefined}
            dispatchEditor={canEditDotInAbout && editVersion ? {
                scope: memoryBinding,
                blocked: !!pending,
                scoped: snapshot?.dispatchByMachine !== undefined,
                editVersion,
                loadOptions: data.loadDispatchOptions,
                resultFor: data.resultFor,
                checkReceipt: data.checkReceipt,
                save: (requestId, expectedEditVersion, payload) => {
                    const current = currentDots.current, directory = current.projection?.snapshot;
                    if (!memoryIsCurrent() || !directory?.ok || directory.workspaceId !== metadata.workspaceId || current.pendingFor(profileDot.id))
                        return Promise.resolve(false);
                    return current.submit({ schemaVersion: 1, requestId, action: 'update', dotId: profileDot.id,
                        dotSessionId: session.id, expectedEditVersion, ...payload });
                },
            } : undefined}
            machinesDispatchEditor={canEditDotInAbout && editVersion && loadDispatchConfig && !dispatchConfigUnsupported ? {
                scope: memoryBinding,
                workspaceSessionId: metadata.workspaceSessionId,
                blocked: !!pending,
                editVersion,
                loadConfig: loadDispatchConfig,
                resultFor: data.resultFor,
                checkReceipt: data.checkReceipt,
                onSavedConfig: setDispatchConfig,
                onOpenConnections: () => setManagingConnections(true),
                onOpenAutomationSettings: () => router.push('/settings/automation' as Href),
                onOpenDispatchModelsSettings: legacy => router.push(legacy ? { pathname: '/settings/agents', params: {
                    fromDot: legacy.agent, model: legacy.model, effort: legacy.effort, machineID: legacy.machineID,
                } } as Href : '/settings/agents' as Href),
                save: (requestId, expectedEditVersion, payload) => {
                    const current = currentDots.current, directory = current.projection?.snapshot;
                    if (!memoryIsCurrent() || !directory?.ok || directory.workspaceId !== metadata.workspaceId || current.pendingFor(profileDot.id))
                        return Promise.resolve(false);
                    return current.submit({ schemaVersion: 1, requestId, action: 'update', dotId: profileDot.id,
                        dotSessionId: session.id, expectedEditVersion, ...payload });
                },
            } : undefined}
            workerEditor={canEditDotInAbout && snapshot?.workerInstructionEditor ? {
                scope: memoryBinding, blocked: !!pending, resultFor: data.resultFor, checkReceipt: data.checkReceipt,
                save: (requestId, expectedWorkerInstruction, workerInstruction) => {
                    const current = currentDots.current, directory = current.projection?.snapshot;
                    if (!memoryIsCurrent() || !directory?.ok || directory.workspaceId !== metadata.workspaceId || current.pendingFor(profileDot.id))
                        return Promise.resolve(false);
                    return current.submit({ schemaVersion: 1, requestId, action: 'update', dotId: profileDot.id,
                        dotSessionId: session.id, expectedWorkerInstruction, workerInstruction });
                },
            } : undefined} />
        : <Text accessibilityLiveRegion="polite" style={{ ...muted, padding: 8 }}>
            {data.error || error ? '暂时无法读取此 Dot 的资料。' : data.ready && snapshot?.ok
                ? '当前会话无法查看此 Dot 的资料。' : '正在读取此 Dot 的资料…'}
        </Text>;
    const refreshWork = <Pressable accessibilityRole="button" accessibilityLabel="刷新工作项"
        accessibilityState={{ disabled: data.refreshing, busy: data.refreshing }} disabled={data.refreshing}
        onPress={() => void data.refresh()} style={{ height: 44, width: 44, alignItems: 'center', justifyContent: 'center' }}>
        {data.refreshing ? <ActivityIndicator size="small" color={panelColors.secondary} />
            : <Text style={{ fontSize: 24, color: panelColors.secondary }}>↻</Text>}
    </Pressable>;
    const tools = <>
        {own && action('工作区管理', () => { setShowTools(false); setShowDeliveries(true); }, false, !wide)}
        {compactPanel && !simple && action(tabLabels.activity, () => selectTab('activity'))}
        {!compactPanel && workSelected && refreshWork}
        {!simple && !compactPanel && action('诊断详情', () => setDiagnosticMode('activity'), !data.ready || !own, !wide)}
        {action('凭据', () => { setShowTools(false); setCredentialMode('manage'); }, !own || retired, !wide)}
        {action(compactPanel ? '管理连接与授权' : '可用连接与项目', () => { setShowTools(false); setManagingConnections(true); }, compactPanel && !own, !wide)}
        {action('清空当前对话', () => { setShowTools(false); void clearConversation(); }, !data.ready || !own || Boolean(pending) || clearConfirming, !wide)}
    </>;
    const more = <Pressable accessibilityRole="button" accessibilityLabel="更多 Dot 操作" accessibilityState={{ expanded: showTools }}
        aria-expanded={desktop ? showTools : undefined} onPress={() => { if (!wide && tab === 'chat') setTab('work'); setShowTools(value => !value); }}
        style={[button, { alignItems: 'center', minWidth: 44 }, compactPanel && panelTab === 'activity' && { backgroundColor: colors.surfaceSelected }]}>
        <Text style={body}>⋯</Text>
    </Pressable>;
    type Work = NonNullable<typeof detail>['tasks'][number];
    const runWorkAction = async (task: Work, operation: WorkAction['operation']) => {
        if (!active || !own || !data.ready || workActionLock.current?.binding === memoryBinding) return;
        const sendRequestID = task.sendRequestID;
        const createRequestID = task.createRequestID;
        const decision = operation === 'ack' || operation === 'remove' || operation === 'resume' ? operation : undefined;
        if (decision ? !task.review || !sendRequestID || !task.executionSessionId || task.turnID || task.status !== 'blocked'
            || !(decision === 'ack' ? task.review.canConfirm : decision === 'remove' ? task.review.canCancel : task.review.canResume)
            : operation === 'cancel' ? !sendRequestID || !task.canCancelQueued
            : operation === 'continue-archived' ? !sendRequestID || !task.canContinueInNewSession || !!task.continuation
            : operation === 'stop-launch-watch' ? !createRequestID || !task.canCloseUnverifiedCreate || Boolean(task.executionSessionId) || Boolean(sendRequestID)
            : operation === 'continue-launch' ? !createRequestID || Boolean(sendRequestID) || !task.canContinueInNewSession || !!task.continuation
            : operation === 'dismiss' ? !task.canDismiss || task.dismissedAt : !task.canRestore || !task.dismissedAt) return;
        const attempt = { binding: memoryBinding, taskId: task.id, operation };
        workActionLock.current = attempt;
        const current = () => workActionLock.current === attempt && memoryCurrent.current.active && memoryBindingIsCurrent();
        try {
            if (decision) {
                const warning = decision === 'resume'
                    ? '将重新排队并执行这条原请求一次，可能重复修改或部署。确认已核对人工操作，仍要继续吗？'
                    : decision === 'ack' ? '请确认人工轮次已完成所需工作。仅记录你的核验并结束未派发请求，不读取人工正文，不代表业务验收。'
                    : '只取消这条未派发请求，保留人工轮次，不会停止会话进程。';
                const confirmed = await GlobalModal.confirm(reviewLabels[decision],
                    '「' + task.title + '」' + warning + ' 本单结束后，同会话后单将按顺序重新检查。',
                    { confirmText: decision === 'resume' ? '确认承担重跑风险并继续' : reviewLabels[decision], cancelText: '返回' });
                if (!confirmed || !current() || selectedWorkId.current !== task.id) return;
                setWorkFeedback(null);
                setWorkBusy(attempt);
                const status = await data.actOnWork({ operation: 'queue-review', dotId: metadata.dotId, dotSessionId: session.id,
                    taskId: task.id, sendRequestID: sendRequestID!, executionSessionId: task.executionSessionId!, decision,
                    token: task.review!.token, checkedAt: task.review!.checkedAt, confirmed: true });
                if (current()) setWorkFeedback({ taskId: task.id, text: status === 'pending' ? '已提交，正在核对原请求，请勿重复操作。'
                    : decision === 'ack' ? '已记录人工核验，原请求未派发。' : '已取消未派发任务。' });
                return;
            }
            if (operation === 'cancel') {
                const confirmed = await GlobalModal.confirm('取消任务',
                    `仅取消「${task.title}」这条尚未派发的任务。同一会话的其他任务会继续。`,
                    { confirmText: '取消任务', cancelText: '返回' });
                if (!confirmed || !current() || selectedWorkId.current !== task.id) return;
            }
            if (operation === 'stop-launch-watch') {
                const confirmed = await GlobalModal.confirm('核对并终止等待',
                    `会先核对一次「${task.title}」的原创建回执：若发现匹配会话将直接恢复跟踪；若仍未确认会话，将停止后台观察并阻断原首消息迟到发送，原创建请求不会重放。`,
                    { confirmText: '核对并终止等待', cancelText: '返回' });
                if (!confirmed || !current() || selectedWorkId.current !== task.id) return;
            }
            setWorkFeedback(null);
            setWorkBusy(attempt);
            const binding = { dotId: metadata.dotId, dotSessionId: session.id, taskId: task.id };
            const result = await data.actOnWork(operation === 'cancel' || operation === 'continue-archived'
                ? { ...binding, operation, sendRequestID: sendRequestID! }
                : operation === 'stop-launch-watch' || operation === 'continue-launch'
                    ? { ...binding, operation, createRequestID: createRequestID! }
                    : { ...binding, operation: operation as 'dismiss' | 'restore' });
            if (!current()) return;
            if (!workView && result === 'dismissed') setShowHistory(true);
            const isContinue = operation === 'continue-archived' || operation === 'continue-launch';
            const text = isContinue && result === 'pending' ? t('dots.continueArchivedAccepted')
                : operation === 'stop-launch-watch'
                    ? ({ recovered: '已发现匹配会话并恢复跟踪，未取消原任务。', canceled: '已停止观察并阻断原首消息迟到发送；请按最新状态决定是否在新会话安全继续。',
                        pending: '原创建已确认未送达，系统将按原请求自动重试。', finished: '原创建已结束，请查看最新状态。' }[result as 'recovered' | 'canceled' | 'pending' | 'finished'] ?? '已核对原创建回执。')
                : operation === 'continue-launch' && result === 'recovered'
                    ? '复查原回执时发现迟到注册的会话，已阻止新建重复会话，请先查看原会话。'
                : { checked: '已核对原收尾回执。', dismissed: '已移出待办（仅隐藏卡片，不取消任务或停止后台核对；可从历史恢复）。', restored: '已恢复待办显示。', canceled: '已核对原任务的取消回执。',
                    finished: '原任务已经结束，请查看原结果。', pending: '正在核对原任务回执，尚未确认取消。', recovered: '已恢复原会话跟踪。', ignored: '已忽略该手动轮次。' }[result];
            setWorkFeedback({ taskId: task.id, text, ...(result === 'pending' && !isContinue ? { pending: true } : {}) });
        } catch (cause) {
            if (!current()) return;
            const error = cause instanceof Error ? cause.message : '';
            const messages: Record<string, string> = {
                hosted_task_review_changed: '轮次、授权或队列状态已变化，请刷新核对原任务。',
                hosted_task_cancel_no_longer_queued: '任务已离开可取消的队列，请按最新状态处理。',
                hosted_task_cancel_unavailable: '当前执行端不支持安全的按单取消。',
                hosted_task_dismissal_unavailable: '任务状态已变化，当前仍需处理，无法移出待办。',
                hosted_task_already_sent: '该任务已发出交办，不能按未发送创建终止观察或续办。',
                hosted_task_launch_acceptance_unverified: '原创建在执行端或 Relay 是否受理未排除，保留防重保护，暂不自动新建续办。',
                hosted_task_launch_check_unavailable: '复查原创建回执暂时失败，为防重复创建未新建会话，请稍后重试。',
                hosted_task_stop_watch_required: '请先核对并终止原创建等待，再新建会话继续。',
                assistant_dots_invalid_command: '当前宿主尚未提供按单处置能力。',
            };
            setWorkFeedback({ taskId: task.id, error: true,
                text: operation === 'continue-archived' ? t('dots.continueArchivedUnknown')
                    : messages[error] ?? (operation === 'continue-launch' ? t('dots.continueArchivedUnknown') : '暂未确认本次操作，请刷新并核对原任务状态。') });
        } finally {
            if (current()) setWorkBusy(null);
            if (workActionLock.current === attempt) workActionLock.current = null;
        }
    };
    const cancelInFlight = (task: Work) => workBusy?.binding === memoryBinding && workBusy.taskId === task.id && workBusy.operation === 'cancel';
    const canCancelWork = (task: Work) => task.canCancelQueued && Boolean(task.sendRequestID) && !task.cancelPending && !cancelInFlight(task);
    const canStopLaunchWatch = (task: Work) => task.canCloseUnverifiedCreate === true && Boolean(task.createRequestID) && !task.executionSessionId && !task.sendRequestID;
    const canDismissWork = (task: Work) => !task.inbox && task.canDismiss && !task.dismissedAt;
    const canRestoreWork = (task: Work) => task.canRestore && !!task.dismissedAt;
    const continueInFlight = (task: Work) => workBusy?.binding === memoryBinding && workBusy.taskId === task.id
        && (workBusy.operation === 'continue-archived' || workBusy.operation === 'continue-launch');
    const canContinueWork = (task: Work) => task.canContinueInNewSession === true
        && (Boolean(task.sendRequestID) || Boolean(task.createRequestID)) && !task.continuation;
    const selectedWorkActions = selectedTask && <>
        {own && selectedTask.review?.canConfirm && action(reviewLabels.ack, () => void runWorkAction(selectedTask, 'ack'), !data.ready || Boolean(workBusy))}
        {own && selectedTask.review?.canCancel && action(reviewLabels.remove, () => void runWorkAction(selectedTask, 'remove'), !data.ready || Boolean(workBusy))}
        {own && selectedTask.review?.canResume && action(reviewLabels.resume, () => void runWorkAction(selectedTask, 'resume'), !data.ready || Boolean(workBusy))}
        {own && canStopLaunchWatch(selectedTask) && action('核对并终止等待', () => void runWorkAction(selectedTask, 'stop-launch-watch'), !data.ready || Boolean(workBusy))}
        {own && canContinueWork(selectedTask) && action(t('dots.continueArchived'), () => void runWorkAction(selectedTask, selectedTask.sendRequestID ? 'continue-archived' : 'continue-launch'), !data.ready || Boolean(workBusy))}
        {canCancelWork(selectedTask) && action('取消任务', () => void runWorkAction(selectedTask, 'cancel'), Boolean(workBusy))}
        {own && canDismissWork(selectedTask) && action('移出待办', () => void runWorkAction(selectedTask, 'dismiss'), !data.ready || Boolean(workBusy))}
        {own && canRestoreWork(selectedTask) && action('恢复到待办', () => void runWorkAction(selectedTask, 'restore'), !data.ready || Boolean(workBusy))}
    </>;
    const selectedWorkFeedback = selectedTask && <>
        {continueInFlight(selectedTask) && <Text accessibilityLiveRegion="polite" style={muted}>{t('dots.continueArchivedPending')}</Text>}
        {(selectedTask.cancelPending || narrowIos && cancelInFlight(selectedTask)) && <Text accessibilityLiveRegion="polite" style={muted}>
            {selectedTask.cancelPending ? '已请求取消，正在核对原任务回执。' : '正在提交取消请求…'}
        </Text>}
        {narrowIos && !selectedTask.canDismiss && !selectedTask.dismissedAt && !selectedTask.cancelPending
            && !cancelInFlight(selectedTask) && !canContinueWork(selectedTask) && !selectedTask.continuation && ['failed', 'blocked', 'observing'].includes(selectedTask.status)
            && <Text accessibilityLiveRegion="polite" style={muted}>当前记录未确认可移出待办。可在「工作」中刷新核对。</Text>}
        {workFeedback?.taskId === selectedTask.id && !selectedTask.dismissedAt
            && (!workFeedback.pending || !selectedTask.cancelPending && !selectedTask.cancelUnavailable && !finishedWork.has(selectedTask.status))
            && <Text accessibilityRole={workFeedback.error ? 'alert' : undefined}
                accessibilityLiveRegion="polite" style={muted}>{workFeedback.text}</Text>}
    </>;
    const scope = React.useMemo(() => ({
        workspaceSessionId: metadata.workspaceSessionId, workspaceId: metadata.workspaceId, dotId: metadata.dotId, dotSessionId: session.id,
    }), [metadata.workspaceSessionId, metadata.workspaceId, metadata.dotId, session.id]);
    const openInboxTask = (id: string) => {
        setTaskId(id); setShowTaskDetails(false);
        void data.selectWorkTask(id);
    };
    const { dotTaskId } = useLocalSearchParams<{ dotTaskId?: string }>();
    const openedTask = React.useRef<string | undefined>(undefined);
    React.useEffect(() => {
        if (!active || !own || !data.ready || !dotTaskId || !/^[a-f0-9-]{36}$/.test(dotTaskId)) return;
        if (openedTask.current === dotTaskId) return;
        openedTask.current = dotTaskId;
        setSearchTask({ id: dotTaskId, title: '工作项' });
        openInboxTask(dotTaskId);
    }, [dotTaskId, active, own, data.ready]);
    const changeInbox = async (taskId: string, change: InboxChange) => {
        if (!memoryIsCurrent()) return;
        try {
            await data.actOnWork({ operation: 'inbox', taskId, dotId: metadata.dotId, dotSessionId: session.id, change });
            if (!memoryIsCurrent()) return;
            setInboxRevision(n => n + 1);
            setNotice(change.operation === 'pin' ? '已保存跟进' : null);
            if (change.operation === 'dispose' && selectedWorkId.current === taskId) closeWorkTask();
        } catch {
            if (memoryIsCurrent()) {
                setInboxRevision(n => n + 1);
                setNotice('未确认收件箱变更，请刷新核对。');
            }
        }
    };
    const quoteSelection = (source: ClipSource, text: string) => {
        setReference(undefined);
        returnToDot?.();
        toConversation(quoteClip(source, text));
        setNotice('已引用选文，请补充你的要求后发送。');
    };
    const runClipWrite = async (write: () => Promise<void>) => {
        if (clipBusy.current || !memoryIsCurrent()) return;
        clipBusy.current = true;
        try { await write(); }
        catch { if (memoryIsCurrent()) setNotice('未能确认片段操作，请刷新核对。'); }
        finally { clipBusy.current = false; }
    };
    const clipAction: ClipAction = (label, source, text) => {
        if (label === '复制') {
            void Clipboard.setStringAsync(text).then(ok => { if (!ok) setNotice('复制失败，请使用系统复制。'); }).catch(() => setNotice('复制失败，请使用系统复制。'));
            return;
        }
        if (!dotRecordScope || !memoryIsCurrent() || source.sessionId !== session.id) {
            setNotice('工作台尚未就绪，请稍后重试。');
            return;
        }
        if (label === '引用回复') return quoteSelection(source, text);
        if (taskId) closeWorkTask();
        const title = noteDisplayTitle('', text);
        if (label === '存记忆') {
            beginMemoryEdit({ action: 'remember', scope: 'dot', key: title, revision: 0, text,
                kind: 'fact', clip: true, json: false, expiresAt: null, existing: false });
            return;
        }
        if (text.length > 40000) { setNotice('选文超过 40000 字符，请缩短后再保存。'); return; }
        const id = randomUUID();
        if (label === '存随记') {
            setNoteClip({ binding: memoryBinding, id, title, text, source });
            return;
        }
        void runClipWrite(async () => {
            const target = { operation: 'inbox' as const, taskId: id, dotId: metadata.dotId, dotSessionId: session.id };
            await data.actOnWork({ ...target, change: { operation: 'clip', source, text } });
            if (!memoryIsCurrent()) return;
            selectTab('work');
            if (wide) setExpanded(true);
            if (workView?.history || workView?.filter) setWorkView({});
            const notice = '选文已加入待继续';
            setNotice(notice);
            setUndo({ notice, run: () => data.actOnWork({ ...target, change: { operation: 'undo-clip' } }) });
        });
    };
    const continueClip = async (task: InboxWork, source: ClipSource) => {
        if (clipBusy.current) return;
        clipBusy.current = true;
        try {
            const snapshot = await readDotsWorkspace(metadata.workspaceSessionId, { schemaVersion: 1, action: 'inspect',
                workspaceId: metadata.workspaceId, requestId: randomUUID(), dotId: metadata.dotId, workView: { taskId: task.id } });
            const inbox = snapshot.workbench?.detail?.selectedTask?.inbox;
            if (!inbox?.clipText || inbox.version !== task.inbox?.version) throw Error('clip_changed');
            const found = source.kind === 'report' || await sync.ensureSessionMessage(source.sessionId, source.id).catch(() => false);
            if (!memoryIsCurrent()) return;
            quoteSelection(source, inbox.clipText);
            if (!found) setNotice('原消息缺失或暂时不可用，已引用保存的摘录。');
        } catch { if (memoryIsCurrent()) setNotice('片段已变化或暂时不可用，请刷新核对。'); }
        finally { clipBusy.current = false; }
    };
    const continueWork = (task: InboxWork) => {
        if (!task.inbox) return;
        if (task.inbox.message?.source) return void continueClip(task, task.inbox.message.source);
        closeWorkTask(); returnToDot?.(); selectTab('chat');
        setReference({ id: task.id, version: task.inbox.version, label: workReferenceLabel(task.title, task.projectID) });
    };
    const disposeWork = (task: InboxWork, state: 'handled' | 'parked' | 'open') => {
        if (task.inbox) void changeInbox(task.id, { operation: 'dispose', version: task.inbox.version, state });
    };
    const inboxActions = (task: InboxWork, compact = false) => {
        if (!own || !task.inbox || retired) return null;
        return task.inbox.state === 'open' ? <>
            {action('以此继续', () => continueWork(task), false, true)}
            {action('已处理', () => disposeWork(task, 'handled'), !data.ready, true)}
            {!compact && action('搁置', () => disposeWork(task, 'parked'), !data.ready, true)}
        </> : <>
            <Text style={muted}>{disposition[task.inbox.state]}</Text>
            {action('恢复到待继续', () => disposeWork(task, 'open'), !data.ready, true)}
        </>;
    };
    const openOriginal = (task: Work) => {
        setMenuId(undefined);
        if (task.inbox?.message?.source) return void openSource(task.inbox.message.source);
        if (task.inbox?.message) {
            router.push({ pathname: '/session/[id]/message/[messageId]', params: { id: session.id, messageId: task.inbox.message.id } });
        } else if (workView) openInboxTask(task.id);
        else { setTaskId(task.id); setShowTaskDetails(false); }
    };
    const menuTask = menuId && detail?.tasks.find(task => task.id === menuId && task.inbox?.state === 'open');
    const menuAction = (label: string, run: () => void, disabled = false) =>
        <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
            onPress={() => { setMenuId(undefined); run(); }}
            style={{ minHeight: 44, justifyContent: 'center', borderBottomWidth: 1, borderBottomColor: colors.divider }}>
            <Text style={[body, disabled && { color: colors.textSecondary }]}>{label}</Text>
        </Pressable>;
    const workMenu = menuTask && active && own && !retired && sheet(workLabel(menuTask.title) || '工作项', () => setMenuId(undefined), <>
        {menuAction(menuTask.inbox?.message ? '查看原文' : '查看回报', () => openOriginal(menuTask))}
        {menuTask.executionSessionId && menuAction('打开执行会话', () => void openExecution(menuTask.executionSessionId!, {
            dotTaskId: menuTask.id, dotSendRequestId: menuTask.sendRequestID,
        }))}
        {menuAction('标记已处理', () => disposeWork(menuTask, 'handled'), !data.ready)}
        {menuAction('搁置', () => disposeWork(menuTask, 'parked'), !data.ready)}
    </>, undefined, true);
    const needsDelivery = (task: Work) => task.execution?.mode === 'worktree'
        && (task.execution.localMain?.state === 'pending' || task.execution.workspaceState !== 'retired' && task.execution.reclaimState !== 'released'
        && (task.execution.reclaimState === 'attention' || task.execution.reclaimReason === 'WORKSPACE_NOT_IN_MAIN'
            || Boolean(task.execution.deliveryBlocker && !['merged', 'released'].includes(task.execution.deliveryPhase ?? ''))));
    const sections = { follow: [] as Work[], attention: [] as Work[], current: [] as Work[], history: [] as Work[] };
    for (const task of detail?.tasks ?? []) {
        // Hosted completion also sets needsReview; only the legacy reason represents a specific pending review.
        if (task.workSection) sections[task.workSection].push(task);
        else if (task.dismissedAt) sections.history.push(task);
        else if (workNeedingAttention.has(task.status) || needsDelivery(task) || task.reason === 'execution_completed_needs_review') sections.attention.push(task);
        else if (finishedWork.has(task.status)) sections.history.push(task);
        else sections.current.push(task);
    }
    const dismissibleHistory = narrowIos ? sections.history.filter(canDismissWork).length : 0;
    const page = detail?.workPage;
    const historyLabel = showHistory ? '收起历史工作' : page ? `展开历史工作 · ${page.historyTotal}`
        : dismissibleHistory ? `展开历史工作 · ${dismissibleHistory} 项可移出` : '展开历史工作';
    const pageButtons = (section: 'active' | 'history', count: number) => {
        if (!page) return null;
        const offset = section === 'active' ? page.activeOffset : page.historyOffset;
        const total = section === 'active' ? page.activeTotal : page.historyTotal;
        const size = section === 'active' ? 10 - Math.min(page.historyTotal, 4) : 10 - Math.min(page.activeTotal, 6);
        const label = section === 'active' ? '工作' : '历史';
        return <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
            {offset > 0 && action(`上一页${label}`, () => void data.loadWorkPage(section, Math.max(0, offset - size)), data.refreshing, true)}
            {count > 0 && offset + count < total && action(`下一页${label}`, () => void data.loadWorkPage(section, offset + count), data.refreshing, true)}
        </View>;
    };
    const workRow = (task: Work, section?: keyof typeof sections, preview = false) => {
        const foreground = section === 'follow' || section === 'attention' || section === 'current';
        const accent = !section ? undefined : task.status === 'failed' ? panelColors.failure
            : section === 'attention' ? panelColors.attention
            : section === 'current' && (workInProgress.has(task.status) || task.goalPhase === 'reviewing' || task.goalPhase === 'repairing')
                ? panelColors.progress : undefined;
        const workspace = taskWorkspaceSummary(task.execution);
        const follow = task.inbox?.state === 'open' && own && !retired;
        const label = workLabel(task.title) || '工作项';
        const project = workLabel(task.projectID ?? '');
        const timestamp = formatWorkItemTimestamp({ createdAt: task.createdAt, updatedAt: task.inbox?.at ?? task.updatedAt });
        const queued = task.status === 'queued' || task.status === 'waiting-resource';
        const source = task.inbox?.message?.source;
        const excerpt = source && task.inbox?.message?.excerpt;
        const snippet = excerpt && (excerpt.startsWith(label) ? excerpt.slice(label.length).trim() : excerpt);
        const status = source ? clipLabels[source.kind] : needsDelivery(task) ? '交付需处理' : task.inbox?.message ? '聊天摘录' : task.inbox ? ''
            : cancelInFlight(task) ? '取消中' : queued ? task.status === 'queued' ? '排队中' : '排队中 · 等待资源' : testloopWorkStatus(task);
        const reason = task.queueReason || task.reason;
        const explanation = reason && testloopWorkQueueReason(reason);
        const readableReason = explanation && (explanation !== reason || !/^[a-z\d_-]{2,}$/i.test(explanation)) ? explanation : null;
        const hint = preview ? null : !compactPanel ? (task.queueID && (task.status === 'queued' || task.status === 'waiting-resource') ? task.recovery : null)
            : foreground ? (workspace && workspace !== '工作区可自动回收' && workspace !== '工作区已回收' ? workspace
                : task.recovery || readableReason) : null;
        const detailLabel = canCancelWork(task) ? '详情 · 可取消' : canStopLaunchWatch(task) ? '详情 · 可核对终止' : canDismissWork(task) ? '详情 · 可移出待办' : '详情';
        const legacyDetail = narrowIos && !workView;
        const color = needsDelivery(task) ? panelColors.attention : accent ?? panelColors.secondary;
        return <View key={task.id} style={{ paddingBottom: follow ? 0 : 10, borderBottomWidth: 1, borderBottomColor: colors.divider }}>
            <Pressable testID={`dot-work-task-${task.id}`} accessibilityRole="button" accessibilityLabel={`查看工作项：${label}`}
                accessibilityHint={[follow && task.resultPreview, status, timestamp, detailLabel].filter(Boolean).join('，')}
                onPress={() => openOriginal(task)} style={{ minHeight: 44, paddingTop: 12, gap: 5, justifyContent: 'center' }}>
                <Text numberOfLines={follow ? 2 : undefined} style={{ color: colors.text, fontSize: 15, lineHeight: 22, fontWeight: foreground ? '500' : '400' }}>{label}</Text>
                {!!snippet && <Text numberOfLines={2} style={muted}>{snippet}</Text>}
                {follow && !!task.resultPreview && <Text numberOfLines={1} style={muted}>{task.resultPreview}</Text>}
                {legacyDetail && <Text style={muted}>{detailLabel}</Text>}
                {!follow && <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 7 }}>
                    {!!status && foreground && <View style={{ width: 7, height: 7, borderRadius: 4, borderWidth: 1,
                        borderColor: color, backgroundColor: queued ? 'transparent' : color }} />}
                    {!!status && <Text style={[muted, { color }]}>{status}</Text>}
                    {!!project && <Text style={[muted, { flexShrink: 1 }]}>{project}</Text>}
                    {!!timestamp && <Text style={muted}>{timestamp}</Text>}
                </View>}
                {hint && hint !== status && <Text numberOfLines={2} style={muted}>{hint}</Text>}
                {task.dismissedAt && <Text style={muted}>已移出待办</Text>}
                {!preview && task.execution?.deliveryOperationID && <Text style={muted}>{task.execution.mergedTarget && ['merged','released'].includes(task.execution.deliveryPhase??'')
                    ? '交付已合入 '+task.execution.deliveryTarget
                    : '交付待处理 · '+(task.execution.deliveryBlocker ?? task.execution.deliveryPhase)}</Text>}
                {!preview && (task.execution?.localMain || task.execution?.mergedTarget) && <Text style={muted}>本地主干 · {localMainStatus(task.execution.localMain)}</Text>}
                {!preview && workspace && workspace !== hint && <Text style={muted}>{workspace}</Text>}
            </Pressable>
            {follow ? <View style={{ marginTop: -6, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text style={[muted, { flex: 1, color }]}>{[status, project, timestamp].filter(Boolean).join(' · ')}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel="继续" accessibilityHint={label}
                    onPress={() => continueWork(task)} style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}>
                    <Text style={{ color: panelColors.progress, fontSize: 15, fontWeight: '600' }}>继续</Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={`更多操作：${label}`} onPress={() => setMenuId(task.id)}
                    style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
                    <Text style={{ fontSize: 21, color: panelColors.secondary }}>⋯</Text>
                </Pressable>
            </View> : task.inbox && <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>{inboxActions(task)}</View>}
            {own && !preview && <View style={{ alignItems: 'flex-start' }}>
                {section === 'attention' && canDismissWork(task) && action('移出待办', () => void runWorkAction(task, 'dismiss'),
                    !data.ready || Boolean(workBusy), false, `移出待办：${task.title}`)}
                {section === 'history' && canRestoreWork(task) && action('恢复到待办', () => void runWorkAction(task, 'restore'),
                    !data.ready || Boolean(workBusy), false, `恢复到待办：${task.title}`)}
            </View>}
        </View>;
    };
    const deliveries = detail?.pendingIntegration && <>
        <Text accessibilityRole="header" style={heading}>交付候选 · {detail.pendingIntegration.total}</Text>
        {[...pendingByProject].map(([project, items]) => <View key={project} style={{ gap: 8 }}>
            {action(workLabel(project) || '查看工作区', () => { setShowDeliveries(false); openProjectWorkspaces(project); })}
            {items.map(delivery => <View key={delivery.id} style={{ gap: 4, paddingVertical: 8 }}>
                <Text style={body}>{workLabel(delivery.title)}</Text>
                {delivery.test && <Text selectable style={muted}>{delivery.test.command} · {delivery.test.exitCode === 0 ? '通过' : '失败'}</Text>}
                {delivery.sessionId && action('查看执行会话', () => { setShowDeliveries(false); void openExecution(delivery.sessionId!); })}
            </View>)}
        </View>)}
        {detail.pendingIntegration.total > detail.pendingIntegration.items.length && <Text style={muted}>当前展示 {detail.pendingIntegration.items.length} 项。</Text>}
    </>;
    const workTruncated = Boolean(detail && detail.taskTotal > detail.tasks.length);
    const workError = data.error || error;
    const staleWorkNotice = data.stale && view && <Text accessibilityLiveRegion="polite" style={muted}>
        工作状态可能已过期{Number.isFinite(Date.parse(view.asOf)) ? `，上次快照 ${new Date(view.asOf).toLocaleString()}` : ''}
    </Text>;
    const groups = ['attention', 'follow', 'current'] as const;
    const workGroupLabel = { follow: '待继续', current: '推进中', attention: '需要处理' };
    const filter = workView?.filter, historyPage = workView?.history;
    const setWorkView = (query: Parameters<typeof data.loadWorkView>[0]) => {
        setWorkFilter(query.filter?.query ?? '');
        void data.loadWorkView(query);
    };
    // A delivered report can still require manual closeout. Keep its inbox actions
    // and promote the row only on the combined home view.
    const blocked = sections.follow.filter(needsDelivery);
    const workHome = workView && <>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <View accessibilityRole="tablist" style={{ flexDirection: 'row', gap: 4 }}>
                {tabButton('当前', !historyPage, () => setWorkView({}), false, data.refreshing)}
                {tabButton('历史', Boolean(historyPage), () => setWorkView({ history: { offset: 0 } }), false, data.refreshing)}
            </View>
            {refreshWork}
        </View>
        {historyPage ? <>
            {own && !retired && action('凭据任务记录', () => setCredentialMode('history'))}
            <Text accessibilityRole="header" style={heading}>历史工作 · {workView.historyTotal}</Text>
            {sections.history.length ? sections.history.map(task => workRow(task, 'history')) : <Text style={muted}>暂无历史工作。</Text>}
            <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                {historyPage.previousOffset !== null && action('上一页历史', () => setWorkView({
                    history: { offset: historyPage.previousOffset!, key: historyPage.key },
                }), data.refreshing, true)}
                {historyPage.nextOffset !== null && action('下一页历史', () => setWorkView({
                    history: { offset: historyPage.nextOffset!, key: historyPage.key },
                }), data.refreshing, true)}
            </View>
        </> : filter ? <>
            {action('返回当前工作', () => setWorkView({}), data.refreshing, true)}
            <Text accessibilityRole="header" style={heading}>{workGroupLabel[filter.section]} · {filter.total}</Text>
            <TextInput accessibilityLabel={`筛选${workGroupLabel[filter.section]}`} placeholder="输入任务标题或编号"
                placeholderTextColor={colors.textSecondary} value={workFilter} onChangeText={setWorkFilter} maxLength={200}
                onSubmitEditing={() => setWorkView({ filter: { section: filter.section, query: workFilter.trim() } })}
                style={[body, { borderWidth: 1, borderColor: colors.divider, borderRadius: 8, padding: 10 }]} />
            {action('筛选工作项', () => setWorkView({ filter: { section: filter.section, query: workFilter.trim() } }), data.refreshing, true)}
            {sections[filter.section].map(task => workRow(task, filter.section))}
            {!filter.total && <Text style={muted}>没有符合条件的工作。</Text>}
            {filter.total > 0 && <Text style={muted}>已显示 {sections[filter.section].length} / 共 {filter.total}</Text>}
            {filter.page?.nextOffset != null && action('加载更多工作项', () => void data.loadMoreWork(), data.refreshing, true)}
        </> : <>
            {groups.map(section => {
                const items = section === 'attention' ? [...sections.attention, ...blocked]
                    : section === 'follow' ? sections.follow.filter(task => !needsDelivery(task)) : sections.current;
                const total = section === 'follow' ? (workView.followTotal ?? 0) - blocked.length
                    : section === 'current' ? workView.currentTotal : workView.attentionTotal + blocked.length;
                if (total <= 0) return null;
                const collapsible = section === 'follow' && items.length > 5;
                return <View key={section}>
                    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <Text accessibilityRole="header" style={heading}>{workGroupLabel[section]} · {total}</Text>
                        {total > items.length && action('查看全部', () => setWorkView({ filter: { section, query: '' } }),
                            data.refreshing, true, `查看全部${workGroupLabel[section]}`)}
                    </View>
                    {(collapsible && !followExpanded ? items.slice(0, 5) : items).map(task => workRow(task, section, true))}
                    {collapsible && <Pressable accessibilityRole="button" accessibilityState={{ expanded: followExpanded }}
                        onPress={() => setFollowExpanded(value => !value)} style={{ minHeight: 44, justifyContent: 'center' }}>
                        <Text style={{ color: panelColors.progress }}>{followExpanded ? '收起' : `展开更多（${items.length - 5}）`}</Text>
                    </Pressable>}
                </View>;
            })}
            {!workView.followTotal && !workView.currentTotal && !workView.attentionTotal && <Text style={muted}>暂无当前工作</Text>}
        </>}
    </>;
    const instructionsPanel = selectedTask?.workerInstructions && <View testID="dot-work-worker-instructions" style={{ gap: 8, padding: 12, borderRadius: 10, backgroundColor: colors.surfaceHigh }}>
        <Text accessibilityRole="header" style={heading}>本次任务的执行要求</Text>
        <Text style={muted}>以下内容在任务首次派发时确定，不改变权限或执行范围。</Text>
        {selectedTask.workerInstructions.account && <View style={{ gap: 4 }}>
            <Text style={muted}>通用执行要求 · v{selectedTask.workerInstructions.account.version}</Text>
            <Text testID="dot-work-worker-instructions-account" selectable style={body}>{selectedTask.workerInstructions.account.text}</Text>
        </View>}
        {selectedTask.workerInstructions.dot && <View style={{ gap: 4 }}>
            <Text style={muted}>本 Dot 执行要求 · v{selectedTask.workerInstructions.dot.version}</Text>
            <Text testID="dot-work-worker-instructions-dot" selectable style={body}>{selectedTask.workerInstructions.dot.text}</Text>
        </View>}
    </View>;
    const config = selectedTask?.dispatchOptions;
    const selectionText = selectedTask && (selectedTask.dispatchSelection || !simple && (config || selectedTask.dispatchSource || selectedTask.createRequestID))
        ? [dispatchReceiptText(selectedTask), [
            config?.speed && `所选速度 ${speedLabel(config.speed)}`,
            config?.permissionMode && dotPermissionModeLabel(config.agent, config.permissionMode),
        ].filter(Boolean).join(' / ')].filter(Boolean).join('\n')
        : undefined;
    const taskDetails = !simple && selectedTask && (selectedTask.projectID || selectedTask.execution || taskExecutionDirectory) && <>
        {compactPanel && action(showTaskDetails ? '收起技术详情' : '查看技术详情', () => setShowTaskDetails(value => !value), false, true)}
        {(!compactPanel || showTaskDetails) && <>
            {selectedTask.projectID && <Text style={muted}>项目：{selectedTask.projectID}</Text>}
            {taskExecutionDirectory && <Text selectable style={muted}>执行目录：{taskExecutionDirectory}</Text>}
            {selectedTask.execution && <>
                {selectedTask.execution.branch && <Text selectable style={muted}>分支：{selectedTask.execution.branch}</Text>}
                {selectedTask.execution.resultCommit && <Text selectable style={muted}>提交：{selectedTask.execution.resultCommit}</Text>}
                {selectedTask.execution.dirty && <Text style={muted}>存在未提交改动，现场已保留</Text>}
            </>}
            {selectedTask.execution?.testCleanup && <Text style={muted}>{selectedTask.execution.testCleanup === 'removed' ? '临时测试目录已清理' : '临时测试目录已保留'}</Text>}
            {selectedTask.execution?.source && <Text style={muted}>{selectedTask.execution.source === 'baseline' ? '固定的已提交基线' : '执行时取得的 checkout 快照'}</Text>}
        </>}
    </>;
    const panel = <View testID="dot-side-panel" style={{ flex: 1, minHeight: 0, display: toolOpen ? 'none' : 'flex' }}>
        {(wide || !compactPanel || showTools) && <View style={{ paddingHorizontal: desktop ? 10 : 16, paddingTop: 10, paddingBottom: 6, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            {wide && <View accessibilityRole="tablist" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, flexGrow: desktop ? 1 : 0 }}>
                {sideTabs.map(item => tabButton(tabLabels[item], sideTab === item, () => selectTab(item), desktop))}
            </View>}
            {wide && compactPanel && <View style={{ marginLeft: 'auto' }}>{more}</View>}
            {!compactPanel && tools}
            {compactPanel && showTools && <View style={{ width: '100%', flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>{tools}</View>}
        </View>}
        {filesSelected ? filesPanel : <ScrollView ref={workSelected ? workScroll : undefined}
            onScroll={workSelected ? e => { workOffset.current = e.nativeEvent.contentOffset.y; } : undefined}
            scrollEventThrottle={16} key={workSelected && workView ? JSON.stringify([panelTab, historyPage?.offset, filter?.section, filter?.query])
            : compactPanel || aboutSelected ? panelTab : 'panel'} keyboardShouldPersistTaps={noteSelected || aboutSelected ? 'handled' : undefined} contentContainerStyle={{ padding: compactPanel ? 12 : 16, gap: compactPanel ? 10 : 14 }}>
            {!aboutSelected && !noteSelected && <>
                {data.refreshing && !workView && (!compactPanel || workSelected && detail) && <Text accessibilityLiveRegion="polite" style={muted}>{compactPanel ? '正在刷新工作…' : '正在刷新工作与记忆…'}</Text>}
                {pending && <Text accessibilityLiveRegion="polite" style={body}>{pending.message}</Text>}
                {workError && <Text accessibilityRole="alert" style={body}>{workError}</Text>}
                {workSelected && !selectedTask && staleWorkNotice}
                {!selectedTask && workFeedback && <Text accessibilityRole={workFeedback.error ? 'alert' : undefined}
                    accessibilityLiveRegion="polite" style={muted}>{workFeedback.text}</Text>}
                {pending && <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                    {action('核对回执', () => void data.checkReceipt(pending.request.requestId), pending.checking)}
                    {pending.canAbandon && action('放弃等待', () => {
                        void GlobalModal.confirm(
                            '放弃这条本地等待记录？',
                            '宿主尚未登记这条请求。放弃只会清理本机等待记录，不会重发原操作。放弃前会再核对一次回执；若宿主已处理，将按最新结果同步。',
                            { confirmText: '放弃等待', destructive: true },
                        ).then(confirmed => confirmed ? data.abandonPending?.(pending.request.requestId) : undefined);
                    }, pending.checking)}
                </View>}
            </>}
            {aboutSelected ? aboutPanel : noteSelected ? notePanel : compactPanel && panelTab === 'activity' ? <>
                <Text accessibilityRole="header" style={heading}>{tabLabels.activity}</Text>
                {own ? observationPanel('activity') : !workError && <Text accessibilityLiveRegion="polite" style={muted}>正在读取此 Dot 的活动…</Text>}
            </> : !workSelected ? (!compactPanel || own ? observationPanel('memory') : !workError && <Text style={muted}>正在读取此 Dot 的记忆…</Text>) : workView ? workHome : compactPanel || page ? <>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    {sections.attention.length > 0 || sections.current.length > 0
                        ? <Text accessibilityRole="header" style={heading}>{page?.attentionTotal
                            ? `待处理 · ${page.attentionTotal}` : sections.attention.length ? '待处理' : '推进中'}</Text>
                        : <View style={{ flex: 1 }}>
                            {!detail ? !workError && <Text accessibilityLiveRegion="polite" style={muted}>{own && !data.refreshing ? '尚未收到这个 Dot 的工作记录。' : '正在读取此 Dot 的工作…'}</Text>
                                : <Text style={muted}>{!page && workTruncated ? '本次快照未发现待处理或进行中的工作' : '当前没有待处理或进行中的工作'}</Text>}
                        </View>}
                    {refreshWork}
                </View>
                {detail && <>
                    {sections.attention.length > 0 && <View>{sections.attention.map(task => workRow(task, 'attention'))}</View>}
                    {sections.current.length > 0 && <View>
                        {sections.attention.length > 0 && <Text accessibilityRole="header" style={heading}>推进中</Text>}
                        {sections.current.map(task => workRow(task, 'current'))}
                    </View>}
                    {pageButtons('active', sections.attention.length + sections.current.length)}
                    {!page && workTruncated && <Text style={muted}>工作台已读取 {detail.tasks.length} 项，其余工作可在对话中按名称或编号查询。</Text>}
                </>}
                {(page?.historyTotal ?? sections.history.length) > 0 && <>
                    {action(historyLabel, () => setShowHistory(value => !value), false, true)}
                    {showHistory && <>{sections.history.map(task => workRow(task, 'history'))}
                        {pageButtons('history', sections.history.length)}
                        {view && <Text style={muted}>列表读取于 {new Date(view.asOf).toLocaleString()}</Text>}
                    </>}
                </>}
            </> : !detail ? <Text style={muted}>尚未收到这个 Dot 的工作快照，请刷新核对。</Text> : <>
                <Text style={heading}>工作项 · {detail.taskTotal}</Text>
                <Text style={muted}>不同项目可以同时执行，同一项目默认最多 2 项，其余按排队顺序开始。</Text>
                {detail.tasks.map(task => workRow(task))}
                {!detail.tasks.length && <Text style={muted}>这个 Dot 还没有可查看的工作项。在对话中交办即可。</Text>}
                {workTruncated && <Text style={muted}>当前展示 {detail.tasks.length} 项，其余工作可在对话中按名称或编号查询。</Text>}
            </>}
            {!aboutSelected && !compactPanel && view && <Text style={muted}>列表读取于 {new Date(view.asOf).toLocaleString()}</Text>}
        </ScrollView>}
    </View>;
    if (retired) return <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, paddingTop: topInset, gap: 12 }}>
        <Text accessibilityRole="header" style={body}>旧对话已删除</Text>
        {pending && <>
            <Text accessibilityLiveRegion="polite" style={body}>{pending.message}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {action('核对回执', () => void data.checkReceipt(pending.request.requestId), pending.checking)}
                {pending.canAbandon && action('放弃等待', () => {
                    void GlobalModal.confirm(
                        '放弃这条本地等待记录？',
                        '宿主尚未登记这条请求。放弃只会清理本机等待记录，不会重发原操作。放弃前会再核对一次回执；若宿主已处理，将按最新结果同步。',
                        { confirmText: '放弃等待', destructive: true },
                    ).then(confirmed => confirmed ? data.abandonPending?.(pending.request.requestId) : undefined);
                }, pending.checking)}
            </View>
        </>}
        {(data.error || error) && <Text accessibilityRole="alert" style={body}>{data.error || error}</Text>}
    </View>;
    const toggleColumn = () => {
        returnToDot?.();
        setExpanded(!columnVisible);
    };
    const searching = search && !retired && memoryBindingIsCurrent();
    return <DotClipContext.Provider value={active && own && !retired ? { act: clipAction } : null}>
        {active && own && !retired && <DotClipMenu sessionId={session.id} act={clipAction} />}
        <View onLayout={event => setWidth(event.nativeEvent.layout.width)} style={{ flex: 1, minHeight: 0, paddingTop: topInset }}>
        {searching && <DotSearch sessionId={session.id} metadata={metadata}
            active={active} isCurrent={() => memoryBindingIsCurrent() && memoryCurrent.current.active}
            onClose={search.close} onTask={task => {
                if (!memoryIsCurrent()) { setNotice('工作台绑定已变化，请刷新后重试。'); search.close(); return; }
                setSearchTask(task); setTaskId(task.id); setShowTaskDetails(false);
                void data.selectWorkTask(task.id);
            }}>{search.workspaceLink}</DotSearch>}
        <View style={{ flex: 1, minHeight: 0, display: searching ? 'none' : 'flex' }}>
        {managingConnections && active && <DotsConnectionsPanel key={`${session.id}:${metadata.dotId}`} sessionId={metadata.workspaceSessionId} workspaceId={metadata.workspaceId} dotId={metadata.dotId} onClose={() => setManagingConnections(false)} />}
        {wide && !desktop && <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', paddingHorizontal: 12 }}>
            {action(columnVisible ? '收起工作栏' : '展开工作栏', toggleColumn)}
        </View>}
        {!wide && <View accessibilityRole="tablist" style={{ flexDirection: 'row', flexWrap: 'wrap', padding: 8, gap: 4 }}>
            {(['chat', ...sideTabs] as Tab[]).map(item => tabButton(tabLabels[item], tab === item, () => selectTab(item), true))}
            {compactPanel && more}
        </View>}
        {(data.notice || notice) && <View style={{ marginHorizontal: 14, marginVertical: 4, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12, paddingVertical: 6, paddingHorizontal: 10, borderRadius: 8, backgroundColor: colors.surfaceHigh }}>
            <Text accessibilityLiveRegion="polite" style={[muted, { color: colors.textSecondary }]}>{notice || data.notice}</Text>
            {undo && undo.notice === notice && action('撤销', () => void runClipWrite(async () => {
                await undo.run();
                if (!memoryIsCurrent()) return;
                setUndo(undefined); setNoteRefreshKey(n => n + 1); setNotice('已撤销保存。');
            }), false, true)}
        </View>}
        <View style={{ flex: 1, minHeight: 0, flexDirection: 'row' }}>
            <View testID="dot-conversation" style={{ flex: 1, display: wide || tab === 'chat' ? 'flex' : 'none', minWidth: 0 }}>
                <DotRecoveryNotice key={session.id} workspaceId={metadata.workspaceId} dotId={metadata.dotId} sessionId={session.id} online={session.presence === 'online'} />
                {visit && <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 4 }}>
                    {action('返回待继续', backToWork)}
                    {visit.phase === 'locating' && <ActivityIndicator size="small" color={colors.textLink} />}
                    <Text style={[visit.phase === 'failed' ? body : muted, { flex: 1 }]} accessibilityLiveRegion="polite">
                        {visit.phase === 'failed' ? '未能滚动到原消息。' : visit.phase === 'locating' ? '正在定位派发消息…'
                            : visit.input.kind === 'authorization' ? '按授权派发 · 已定位授权消息'
                            : visit.input.kind === 'recovery' ? '自动续派 · 已定位原始指令' : '已定位本次派发消息'}
                    </Text>
                    {visit.phase === 'failed' ? action('重试定位', () => setVisit({ ...visit, phase: 'locating' }))
                        : visit.history && action('回到最新', () => setVisit(undefined))}
                </View>}
                <DotDispatchContext.Provider value={target}>
                <ChatContentWidthContext.Provider value={contentWidth}>
                    <DotInboxContext.Provider value={!retired && (own || !snapshot) ? { scope, pending: !own,
                        retryWorkspace: !own && data.error ? data.refresh : undefined,
                        // Match the compact actions' actual wrapping before the inbox state arrives.
                        actionSpace: <>{['以此继续', '已处理'].map(label => <View key={label} aria-hidden style={compactButton}>
                            <Text style={body}>{'\u3000'.repeat(label.length)}</Text>
                        </View>)}</>,
                        revision: [inboxRevision, workView?.followTotal, workView?.historyTotal].join('/'), open: openInboxTask, actions: inboxActions,
                        pin: (id, text, at) => void changeInbox(randomUUID(), { operation: 'pin', message: {
                            id, excerpt: text.trim().slice(0, 200), createdAt: new Date(at).toISOString() } }) } : null}>
                    <ChatNoteScope.Provider value={own && !retired ? dotRecordScope : null}>
                    <DotNoteSaveContext.Provider value={own && !retired && dotRecordScope ? saveMessageToNote : null}>
                    <ToolCallRendererContext.Provider value={renderDotMemoryTool}>
                        {children(composeRequest, !retired && loadDispatchConfig && !dispatchConfigUnsupported ? {
                            dispatchBar: <DotComposerDispatchBar
                                lastSpeedReceipt={session.metadata?.codexSpeed}
                                config={dispatchConfig}
                                loading={dispatchConfigLoading}
                                override={dispatchOverride}
                                onChange={setDispatchOverride}
                                oncePermission={oncePermission}
                                onOncePermissionChange={setOncePermission}
                                onRefreshConfig={() => void refreshDispatchConfig()}
                                onOpenSettings={simple ? undefined : () => {
                                    returnToDot?.();
                                    selectTab('about');
                                    setShowMachines(true);
                                    if (wide) setExpanded(true);
                                }}
                            />,
                            dispatchOverride,
                            oncePermission,
                            onClearDispatchOverride: () => { setDispatchOverride(null); setOncePermission(undefined); },
                        } : undefined, !retired && own && dotRecordScope ? {
                            reference,
                            clearReference: () => setReference(current => current === reference ? undefined : current),
                            referenceBar: reference && <View style={{ paddingHorizontal: 10, borderRadius: 10,
                                backgroundColor: colors.surfaceHigh, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                                <Text style={[body, { flex: 1, minWidth: 0 }]} numberOfLines={2}>引用 · {reference.label}</Text>
                                {action('取消引用', () => setReference(undefined), false, true)}
                            </View>,
                            onPickCredential: () => setCredentialMode('pick'),
                            sendCredential,
                            attachFileRequest,
                            onPickExistingFile: openExistingFilePicker,
                            onDotFileUploaded,
                        } : undefined)}
                    </ToolCallRendererContext.Provider>
                    </DotNoteSaveContext.Provider>
                    </ChatNoteScope.Provider>
                    </DotInboxContext.Provider>
                </ChatContentWidthContext.Provider>
                </DotDispatchContext.Provider>
                {toolOpen && desktopTools.overlay}
            </View>
            <View testID="dot-work-column" style={{ width: wide ? SIDE_WIDTH : '100%', display: columnVisible ? 'flex' : 'none',
                borderLeftWidth: wide && !toolOpen ? 1 : 0, borderLeftColor: colors.divider }}>
                {panel}
                {toolOpen && desktopTools.sidebar(() => { returnToDot?.(); setExpanded(true); })}
            </View>
        </View>
        </View>
        {renderWebHeader?.(desktop ? { visible: columnVisible, toggle: toggleColumn } : undefined)}
        {credentialMode && active && own && !retired && dotRecordScope && isAuthenticated && credentials?.token &&
            sheet(credentialMode === 'pick' ? '引用凭据' : credentialMode === 'history' ? '凭据任务记录' : '凭据', () => setCredentialMode(undefined),
                <DotCredentials key={JSON.stringify([server, dotRecordScope.encryption.anonID, metadata.workspaceId, metadata.dotId, session.id])}
                    scope={dotRecordScope} mode={credentialMode} reference={item => {
                    chosenCredential.current = item;
                    setCredentialMode(undefined);
                    toConversation(instruction(item));
                }} />)}
        {noteClip?.binding === memoryBinding && dotRecordScope && active && own && !retired &&
            sheet('存入本 Dot 随记', () => { if (!clipBusy.current) setNoteClip(undefined); }, <>
                <Text style={body} numberOfLines={3}>{noteClip.text}</Text>
                {noteClip.failed ? <Text accessibilityRole="alert" style={body}>保存未确认，请核对或重试原操作。</Text> :
                    <NoteTags scope={dotRecordScope} tags={noteClip.tags} onChange={tags => setNoteClip({ ...noteClip, tags })} />}
                {action(noteClip.failed ? '重试保存' : '保存随记', saveNoteClip)}
            </>, undefined, true)}
        {filePickerOpen && active && own && sheet('选择本 Dot 已有文件', () => setFilePickerOpen(false), <View testID="dot-existing-file-picker" style={{ gap: 10 }}>
            <Text style={muted}>点击文件直接引用到对话输入框，派活时执行器自动取回原件，无需重新上传。</Text>
            {filePickerLoading && <ActivityIndicator />}
            {!!filePickerError && <Text accessibilityRole="alert" style={muted}>{filePickerError}</Text>}
            {!filePickerLoading && filePickerItems.length === 0 && filePickerDeliveries.length === 0 && (
                <View style={{ gap: 8 }}>
                    <Text style={muted}>当前 Dot 还没有可引用的已有文件。</Text>
                    {action('前往「文件」上传', () => {
                        setFilePickerOpen(false);
                        selectTab('files');
                        if (wide) setExpanded(true);
                    })}
                </View>
            )}
            {filePickerItems.map(file => (
                <Pressable key={file.ref} accessibilityRole="button" accessibilityLabel={`选择已有文件：${file.name}`}
                    onPress={() => attachExistingFile({ ref: file.ref, name: file.name, size: file.size, mimeType: file.mimeType })}
                    style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.divider, backgroundColor: colors.surfaceHigh, gap: 2 }}>
                    <Text style={[body, { fontWeight: '600' }]} numberOfLines={1}>{file.name}</Text>
                    <Text style={muted}>
                        {file.source === 'chat' ? '对话附件' : '已上传'}
                        {file.size > 0 ? ` · ${formatAttachmentSize(file.size)}` : ''}
                        {' · 无需重传'}
                    </Text>
                </Pressable>
            ))}
            {filePickerDeliveries.length > 0 && <>
                <Text style={[muted, { marginTop: 4, fontWeight: '600' }]}>工作交付文件</Text>
                {filePickerDeliveries.map(delivery => (
                    <Pressable key={delivery.id} accessibilityRole="button" accessibilityLabel={`选择交付文件：${delivery.name}`}
                        onPress={() => quoteDeliveryToChat(delivery)}
                        style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.divider, backgroundColor: colors.surfaceHigh, gap: 2 }}>
                        <Text style={[body, { fontWeight: '600' }]} numberOfLines={1}>{delivery.name}</Text>
                        <Text style={muted} numberOfLines={1}>交付 · {delivery.taskTitle} · {delivery.path}</Text>
                    </Pressable>
                ))}
            </>}
        </View>)}
        {diagnosticMode && active && own && sheet(compactPanel ? '本轮依据' : '诊断详情', () => setDiagnosticMode(null), <>
            {!compactPanel && <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {action('活动记录', () => setDiagnosticMode('activity'))}{action('本轮依据', () => setDiagnosticMode('basis'))}
            </View>}
            {observationPanel(diagnosticMode)}
        </>)}
        {active && own && showDeliveries && sheet('工作区管理', () => setShowDeliveries(false), <>
            {action('管理所有工作区', () => { setShowDeliveries(false); router.push('/settings/project-workspaces'); })}
            {deliveries}
        </>, undefined, true)}
        {workMenu || workSheetRow && (selectedTask ? active || taskRouteAfterDismiss : active) && sheet(workLabel(selectedTask?.title ?? workSheetRow.title) || '工作项', () => { closeWorkTask(); setTaskRouteAfterDismiss(null); }, selectedTask && showingDispatch ?
            <DotDispatchDetail key={selectedTask.id} workspace={metadata.workspaceSessionId}
                binding={{ workspaceId: metadata.workspaceId, dotId: metadata.dotId, dotSessionId: session.id, taskId: selectedTask.id }}
                task={selectedTask}
                machineLabel={taskMachineID ? `${formatMachineLabel(taskMachineID, taskMachine?.metadata)}${isTaskController ? ' [主控机]' : ''}` : undefined}
                directory={taskExecutionDirectory}
                execution={selectedTask.executionSessionId} selection={selectionText ?? dispatchReceiptText(selectedTask)}
                instructions={instructionsPanel} body={body} muted={muted} heading={heading} surface={colors.surfaceHigh}
                current={() => !!memoryIsCurrent() && selectedWorkId.current === selectedTask.id}
                onLocateOrigin={locateDotOrigin} scrollRef={workSheetScroll}
                action={action} back={() => setDispatch(undefined)} /> : selectedTask ? <>
            <Text accessibilityLiveRegion="polite" style={body}>{selectedTask.workspaceCreation && !selectedTask.review ? '执行结果 · ' : ''}{selectedTask.inbox?.message ? '聊天摘录' : selectedTask.inbox ? '已回报' : cancelInFlight(selectedTask) ? '取消中' : testloopWorkStatus(selectedTask)}</Text>
            {staleWorkNotice}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                {own && !retired && !selectedTask.inbox?.message && action('派发详情', () => setDispatch({ scope: memoryBinding, task: selectedTask.id }))}
                {inboxActions(selectedTask)}
                {canLocate && (available && active && own && data.ready ?
                    <DispatchLookup key={JSON.stringify([selectedTask.id, available.epoch, available.inputId, available.inputSeq])}
                        sessionId={session.id} input={available} error={lookup} onError={setLookup}
                        current={() => selectedWorkId.current === selectedTask.id && !!memoryIsCurrent()}
                        onFound={history => {
                            returnOffset.current = panelTab === 'work' ? workOffset.current : 0;
                            setVisit({ input: available, history, phase: 'locating' });
                            closeWorkTask();
                            search?.close();
                            returnToDot?.();
                            setTab('chat');
                        }} /> : action('查看派发上下文', () => {}, true))}
                {selectedTask.inbox?.message && action('查看原文', () => openTaskRoute({
                    pathname: '/session/[id]/message/[messageId]', params: { id: session.id, messageId: selectedTask.inbox!.message!.id },
                }))}
                {selectedTask.inbox?.nextId && action('查看后续工作', () => openInboxTask(selectedTask.inbox!.nextId!))}
                {selectedTask.previousId && action('查看前项', () => openInboxTask(selectedTask.previousId!))}
            </View>
            {canLocate && !available && <Text accessibilityLiveRegion="polite"
                style={[body, { fontWeight: '600' }, dotPanelRowAccent(panelColors.failure)]}>
                {cleared ? '原 Dot 对话已清空，无法查看派发上下文。' : '无法可靠关联本次派发的用户消息。'}
            </Text>}
            {!!selectedTask.manualFollowups?.length && <View testID="dot-work-manual-followups" style={{ gap: 10, padding: 12, borderRadius: 10, backgroundColor: colors.surfaceHigh }}>
                <Text accessibilityRole="header" style={heading}>执行会话内手动续办</Text>
                {selectedTask.manualFollowups.slice().reverse().map(turn => <View key={turn.turnID} style={{ gap: 4 }}>
                    <Text style={body}>{({ running: '执行中', completed: '已完成', partial: '部分完成', failed: '执行失败', cancelled: '已取消' })[turn.state]} · 用户输入 #{turn.inputSeq}</Text>
                    <Text selectable style={muted}>轮次 {turn.turnID}</Text>
                    {!!turn.result && <Text selectable style={body}>{turn.result}</Text>}
                    {turn.truncated && <Text style={muted}>仅显示摘要，可在执行会话查看完整回报。</Text>}
                </View>)}
                <Text selectable style={muted}>原派发轮次 {selectedTask.turnID}</Text>
            </View>}
            {selectedTask.review && <>
                {selectedTask.review.turnID && <Text selectable style={muted}>待核对人工轮次 · {selectedTask.review.turnID}</Text>}
                <Text style={muted}>{selectedTask.recovery}</Text>
                {!narrowIos && selectedWorkActions}
                {!narrowIos && selectedWorkFeedback}
            </>}
            {(selectedTask.timing?.deliveredAt !== undefined || selectedTask.notificationState === 'accepted') ? (
                <Text testID="dot-work-return-receipt" style={muted}>
                    回传原 Dot · 已送达{selectedTask.timing?.deliveredAt ? `（${new Date(selectedTask.timing.deliveredAt).toLocaleString()}）` : ''}
                </Text>
            ) : selectedTask.notificationState === 'queued' ? (
                <Text testID="dot-work-return-receipt" style={muted}>原 Dot 已入队，等待执行器接收</Text>
            ) : (selectedTask.notificationRetryAt || selectedTask.notificationState === 'pending') ? (
                <Text testID="dot-work-return-receipt" style={muted}>尚未确认原 Dot 接收，等待通知重试</Text>
            ) : null}
            {taskMachineID && <Text testID="dot-work-execution-machine" selectable style={muted}>执行机器 · {formatMachineLabel(taskMachineID, taskMachine?.metadata)}{isTaskController ? ' [主控机]' : ''}</Text>}
            {!simple && taskExecutionDirectory && <Text testID="dot-work-execution-directory" selectable style={muted}>执行目录 · {taskExecutionDirectory}</Text>}
            {selectionText && <Text testID="dot-work-execution-config" selectable style={muted}>
                {selectionText}
            </Text>}
            {!selectedWorkspaceReleased && !ownerReleased && selectedTask.execution?.mode === 'worktree' &&
                <Text style={muted}>{taskWorkspaceSummary(selectedTask.execution)}</Text>}
            {selectedTask.dismissedAt && <Text style={muted}>已移出待办 · 原状态和原因保留</Text>}
            {active && own && !retired && isAuthenticated && credentials?.token && sync.encryption?.anonID && <DotWorkspaceCloseout
                key={JSON.stringify([server,sync.encryption.anonID,session.id,selectedTask.id])} task={selectedTask} ownerReleased={ownerReleased} account={JSON.stringify([server,sync.encryption.anonID])}
                current={()=>!!memoryIsCurrent() && selectedWorkId.current===selectedTask.id}
                refresh={()=>selectedTask.workspaceCardTarget && selectedTask.sendRequestID
                    ? currentDots.current.actOnWork({operation:'refresh-closeout',dotId:metadata.dotId,dotSessionId:session.id,taskId:selectedTask.id,sendRequestID:selectedTask.sendRequestID})
                    : data.selectWorkTask(selectedTask.id)} retryCreate={()=>currentDots.current.actOnWork({operation:'retry-create',dotId:metadata.dotId,
                    dotSessionId:session.id,taskId:selectedTask.id,createRequestID:selectedTask.createRequestID!})} />}
            {!ownerReleased && ['failed','completed','canceled'].includes(selectedTask.status) && (selectedTask.status==='failed' || selectedTask.execution?.mode==='worktree') && own && active && !retired && isAuthenticated && credentials?.token && sync.encryption?.anonID && <DotWorkDiscard
                key={JSON.stringify([server,sync.encryption.anonID,metadata.workspaceId,metadata.dotId,session.id,selectedTask.id])} workspaceSessionId={metadata.workspaceSessionId}
                accountScope={JSON.stringify([server,sync.encryption.anonID])} dismissed={!!selectedTask.dismissedAt}
                binding={{workspaceId:metadata.workspaceId,dotId:metadata.dotId,dotSessionId:session.id,taskId:selectedTask.id}}
                failed={selectedTask.status==='failed'} hasBinding={selectedTask.execution?.mode==='worktree' && (!!selectedTask.sendRequestID && !!selectedTask.executionSessionId || !!selectedTask.createRequestID)}
                current={()=>!!memoryIsCurrent() && selectedWorkId.current===selectedTask.id}
                onReleased={()=>setReleasedWorkspace(current=>current?.scope===memoryBinding&&current.taskId===selectedTask.id
                    ? current : {scope:memoryBinding,taskId:selectedTask.id})}
                dismiss={releasedTask=>currentDots.current.actOnWork({operation:'dismiss',dotId:metadata.dotId,
                    dotSessionId:session.id,taskId:selectedTask.id,...(releasedTask ? { releasedTask } : {})})} />}
            {active && !selectedWorkspaceReleased && !taskRouteAfterDismiss && openSelectedWorkspace && selectedTask.execution?.mode==='worktree' && selectedTask.sendRequestID
                && !selectedTask.execution.closeoutHeld && (selectedTask.execution.closeoutChoice!=='keep' || !!selectedTask.execution.admissionPolicy)
                && <DotTaskReclaimNotice projectID={selectedTask.execution.projectID} requestID={selectedTask.sendRequestID}
                    directory={selectedTask.execution.directory} machineID={taskMachineID}
                    onReleased={rememberOwnerRelease}
                    released={!!selectedTask.execution.reclaimOperationID && selectedTask.execution.reclaimState==='released'}
                    state={selectedTask.execution.reclaimPolicy === 'automatic' || selectedTask.execution.reclaimOperationID
                        ? selectedTask.execution.reclaimState : undefined} reason={selectedTask.execution.reclaimReason} open={openSelectedWorkspace}/>}
            {!!selectedTask.originalTitle && selectedTask.originalTitle !== selectedTask.instruction &&
                <Text selectable style={muted}>原标题 · {selectedTask.originalTitle}</Text>}
            {selectedTask.instruction !== selectedTask.title && <Text style={body}>{selectedTask.instruction}</Text>}
            {selectedTask.mandateStatus === 'active' && <Text style={muted}>Dot 正在按原目标持续推进。可在对话中暂停、继续或停止。停止后不再派发，已发出的任务需另行核对。</Text>}
            {active && !retired && own && selectedTask.sendRequestID && <DotWorkSupplement
                key={JSON.stringify([server, sync.encryption?.anonID, session.id, selectedTask.id, selectedTask.sendRequestID, selectedTask.turnID])}
                dotSessionId={session.id} dot={metadata} task={selectedTask}
                current={() => !!memoryIsCurrent() && selectedWorkId.current === selectedTask.id}
                refresh={() => void data.selectWorkTask(selectedTask.id)} />}
            {selectedTask.manualTurn && <Text testID="dot-work-manual-turn" selectable style={muted}>
                已关联后续轮次 · {selectedTask.manualTurn.turnID}（{selectedTask.manualTurn.state === 'running' ? '进行中' : selectedTask.manualTurn.state}）
            </Text>}
            {selectedTask.failureHistory && selectedTask.failureHistory.length > 0 && <View testID="dot-work-failure-history" style={{ gap: 6, padding: 10, borderRadius: 10, backgroundColor: colors.surfaceHigh }}>
                <Text accessibilityRole="header" style={heading}>历史异常轮次（{selectedTask.failureHistory.length}）</Text>
                {selectedTask.failureHistory.map((item, idx) => <Text key={item.turnID ?? String(idx)} selectable style={muted}>
                    {item.turnID ?? '未知轮次'} · {item.error ?? item.outcome ?? 'failed'}{item.errorCode ? ` (${item.errorCode})` : ''} · {new Date(item.endedAt).toLocaleString()}
                    {item.resultExcerpt ? `\n${item.resultExcerpt.slice(0, 240)}` : ''}
                </Text>)}
            </View>}
            {instructionsPanel}
            {!selectedTask.review && selectedTask.queueReason && <Text style={muted}>排队原因：{testloopWorkQueueReason(selectedTask.queueReason)}</Text>}
            {!compactPanel && taskDetails}
            {(selectedTask.waitingSince != null || selectedTask.timing?.admittedAt != null || selectedTask.timing?.startedAt != null)
                && <DotTaskTiming timing={selectedTask.timing} waitingSince={selectedTask.waitingSince} style={muted} />}
            {!selectedTask.review && selectedTask.recovery && <Text style={muted}>{selectedTask.recovery}</Text>}
            {selectedTask.continuation && <View style={{ gap: 8 }}>
                <Text accessibilityRole="header" style={heading}>{t('dots.continuationTitle')}</Text>
                <Text style={muted}>{t('dots.continuationStatus', { status: testloopWorkStatus({ ...selectedTask.continuation, needsReview: false }) })}</Text>
                <Text selectable style={muted}>{t('dots.continuationCreateRequest')} · {selectedTask.continuation.createRequestID}</Text>
                {selectedTask.continuation.sendRequestID && <Text selectable style={muted}>{t('dots.continuationSendRequest')} · {selectedTask.continuation.sendRequestID}</Text>}
                {selectedTask.continuation.execution?.directory && <Text selectable style={muted}>{t('dots.continuationExecution', { directory: selectedTask.continuation.execution.directory })}</Text>}
                {selectedTask.continuation.sessionId && <>
                    <Text selectable style={muted}>{t('workspaces.session')} · {selectedTask.continuation.sessionId}</Text>
                    {action(t('dots.openContinuation'), () => void openExecution(selectedTask.continuation!.sessionId!, {
                        dotTaskId: selectedTask.continuation!.taskId,
                        dotSendRequestId: selectedTask.continuation!.sendRequestID,
                    }))}
                </>}
            </View>}
            {!narrowIos && !selectedTask.review && selectedWorkActions}
            {selectedTask.cancelUnavailable && <Text style={muted}>当前执行端暂不支持按轮取消已派发的任务。</Text>}
            {!narrowIos && !selectedTask.review && selectedWorkFeedback}
            {!selectedTask.review && selectedTask.reason && <Text style={muted}>状态原因：{testloopWorkQueueReason(selectedTask.reason)}</Text>}
            {selectedTask.nextWakeAt && <Text style={muted}>{selectedTask.queueID
                ? Date.parse(selectedTask.nextWakeAt) < Date.now() ? '计划检查时间已过' : '下次状态检查'
                : ['observing', 'creating', 'preparing', 'canceling'].includes(selectedTask.status)
                    ? Date.parse(selectedTask.nextWakeAt) < Date.now() ? '计划核对时间已过' : '下次核对回执'
                    : '最早执行时间'}：{new Date(selectedTask.nextWakeAt).toLocaleString()}</Text>}
            {selectedTask.steps.map(step => <Text key={step.id} style={body}>{step.title} · {step.status}</Text>)}
            {!selectedTask.inbox?.message && ['delegate', 'goal'].includes(selectedTask.kind) && <Text style={muted}>{selectedTask.businessVerification === 'mandate_verified'
                ? 'Dot 已核对本次交付的验收依据'
                : selectedTask.businessVerification === 'independent_agent_report' ? '已有独立执行会话提供的验收报告' : '业务验收尚未核验'}</Text>}
            <DotOutputImages sessionId={selectedTask.executionSessionId} images={selectedTask.outputImages} turn={selectedTask.turnID} />
            {selectedTask.createRequestID || selectedTask.sendRequestID
                ? active && !collectingWorkResult(selectedTask) && (selectedTask.executionSessionId || selectedTask.result) && <DotWorkReport key={selectedTask.id}
                    workspaceSessionId={metadata.workspaceSessionId} workspaceId={metadata.workspaceId} dotId={metadata.dotId}
                    dotSessionId={session.id} taskId={selectedTask.id} finished={finishedWork.has(selectedTask.status)}
                    at={selectedTask.finishedAt ?? selectedTask.createdAt} scope={memoryBinding} heading={heading} muted={muted} onOpenFilePreview={openTaskRoute} />
                : selectedTask.result && <><Text style={heading}>实际回报{selectedTask.resultTruncated ? '（已截断）' : ''}</Text><DotClipBody kind="report" sessionId={session.id} id={selectedTask.id} at={Date.parse(selectedTask.createdAt ?? '')} text={selectedTask.result}>
                    <Text selectable={Platform.OS !== 'ios'} style={body}>{selectedTask.result}</Text></DotClipBody></>}
            {selectedTask.executionSessionId && action('查看执行会话', () => void openExecution(selectedTask.executionSessionId!, {
                dotTaskId: selectedTask.id,
                dotSendRequestId: selectedTask.sendRequestID,
                ...(canSupplement(selectedTask) && ['running', 'awaiting_user'].includes(selectedTask.status) ? { dotSessionId: session.id, dotTurnId: selectedTask.turnID } : {}),
            }))}
            {!selectedTask.inbox && action('在对话中跟进此工作', () => toConversation(`请跟进当前 Dot 的工作项 ${selectedTask.id}（${selectedTask.title}），说明最新进展和仍需处理的事项。`))}
            {compactPanel && taskDetails}
        </> : <>
            <Text accessibilityLiveRegion="polite" style={muted}>{data.refreshing ? '正在读取工作详情…' : workError || (searchTask ? '工作详情暂不可用，请重新读取。' : '正在读取工作详情…')}</Text>
            {(workError || searchTask && !data.refreshing) && action('重试读取详情', () => void data.selectWorkTask(workSheetRow.id), data.refreshing)}
        </>, selectedTask ? { visible: active && !taskRouteAfterDismiss, wide: showingDispatch, scrollRef: workSheetScroll, footer: narrowIos && !showingDispatch && <>{selectedWorkActions}{selectedWorkFeedback}</>, onDismiss: () => {
            if (!taskRouteAfterDismiss) return;
            setTaskRouteAfterDismiss(null);
            closeWorkTask();
            if (active) router.push(taskRouteAfterDismiss);
        } } : undefined)}
        {!memoryOpen && memoryEdit?.binding === memoryBinding && memoryAttempt.current && <View style={{ padding: 12 }}>
            {action('恢复上次记忆操作', () => setMemoryOpen(true))}
        </View>}
        {memoryOpen && memoryEdit?.binding === memoryBinding && data.ready && own && sheet(memoryEdit.action === 'forget' ? '忘记记忆' : memoryEdit.existing ? '修改记忆' : '添加记忆', () => {
            setMemoryOpen(false);
            if (memoryConflictDrafts.current.has(memoryDraftKey(memoryEdit))) {
                memoryConflictDrafts.current.set(memoryDraftKey(memoryEdit), memoryEdit);
                setNotice('草稿已保留。刷新记忆并重新编辑同一条即可继续。');
            }
            if (!memoryAttempt.current) setMemoryEdit(null);
        }, <>
            {memoryEdit.clip && <View style={{ flexDirection: 'row', gap: 8 }}>
                {(['dot', 'user'] as const).map(scope => tabButton(scope === 'dot' ? '本 Dot' : '全局', memoryEdit.scope === scope,
                    () => setMemoryEdit(prev => prev && ({ ...prev, scope })), true, memoryBusy || memoryUnknown))}
            </View>}
            <Text style={muted}>范围：{memoryEdit.scope === 'user' ? '用户级 · 所有Dot共享' : 'Dot级 · 当前Dot私有'}</Text>
            {memoryEdit.action === 'forget' ? <Text style={body}>确认忘记「{memoryEdit.key}」？此操作只影响以上范围的这条记忆。</Text> : <>
            {memoryEdit.savedText !== undefined && <>
                <Text style={muted}>已恢复未保存的草稿，请核对当前内容后保存。</Text>
                <Text style={muted}>当前已保存内容（第 {memoryEdit.revision} 版）</Text><Text selectable style={body}>{memoryEdit.savedText}</Text>
            </>}
            <Text style={muted}>名称</Text><TextInput accessibilityLabel="记忆名称" value={memoryEdit.key} editable={!memoryEdit.existing && !memoryBusy && !memoryUnknown} onChangeText={key => setMemoryEdit(previous => previous && ({ ...previous, key }))} maxLength={200} style={{ color: colors.text, borderWidth: 1, borderColor: colors.divider, padding: 12, borderRadius: 10 }} />
            {!memoryEdit.clip && <>
            <Text style={muted}>类型{memoryEdit.existing ? '（创建后固定）' : ''}</Text>
            <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                {(['fact', 'preference', 'commitment'] as const).map(item => <Pressable key={item} accessibilityRole="button"
                    accessibilityLabel={`记忆类型：${kindLabel(item)}`} accessibilityState={{ selected: memoryEdit.kind === item }}
                    disabled={memoryEdit.existing || memoryBusy || memoryUnknown} onPress={() => setMemoryEdit(previous => previous && ({ ...previous, kind: item }))}
                    style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 14, borderRadius: 10, borderWidth: 1,
                        borderColor: memoryEdit.kind === item ? colors.surfaceHigh : colors.divider,
                        backgroundColor: memoryEdit.kind === item ? colors.surfaceHigh : 'transparent', opacity: memoryEdit.existing ? 0.6 : 1 }}>
                    <Text style={{ color: colors.text, fontSize: 13 }}>{kindLabel(item)}</Text></Pressable>)}
            </View>
            </>}
            <Text style={muted}>{memoryEdit.savedText !== undefined ? '待保存草稿' : memoryEdit.json ? 'JSON 内容' : '内容'}</Text><TextInput accessibilityLabel="记忆内容" value={memoryEdit.text} editable={!memoryBusy && !memoryUnknown} maxLength={4096} onChangeText={text => setMemoryEdit(previous => previous && ({ ...previous, text }))} multiline style={{ color: colors.text, borderWidth: 1, borderColor: colors.divider, minHeight: 120, padding: 12, borderRadius: 10, textAlignVertical: 'top' }} />
            {memoryEdit.clip ? (dotMemoryValueBytes(memoryEdit.text) > DOT_MEMORY_VALUE_MAX_BYTES && <Text style={muted}>选文超过记忆容量，请精简至 4096 字节内再保存。</Text>) : <>
            <Text style={muted}>有效期（ISO 时间，留空表示不设到期）</Text><TextInput accessibilityLabel="记忆有效期" value={memoryEdit.expiresAt ?? ''} editable={!memoryBusy && !memoryUnknown} onChangeText={expiresAt => setMemoryEdit(previous => previous && ({ ...previous, expiresAt: expiresAt || null }))} style={{ color: colors.text, borderWidth: 1, borderColor: colors.divider, padding: 12, borderRadius: 10 }} />
            </>}
            </>}
            {memoryError && <Text accessibilityRole="alert" style={body}>{memoryError}</Text>}
            {memoryBusy && <ActivityIndicator />}
            {action(memoryUnknown ? '重试上次记忆操作' : memoryEdit.action === 'forget' ? '确认忘记' : '保存记忆', () => void saveMemory(), memoryBusy)}
        </>, undefined, memoryEdit.clip)}
    </View></DotClipContext.Provider>;
}
