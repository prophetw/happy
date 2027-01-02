import { FormInstruction } from './FormInstruction';
import * as React from 'react';
import { CodexSpeedPicker, type CodexSpeed } from './CodexSpeedPicker';
import { ActivityIndicator, Modal as RNModal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Modal as GlobalModal } from '@/modal';
import { randomUUID } from 'expo-crypto';
import { useFocusEffect } from '@react-navigation/native';
import { DotFilesModal } from './DotFilesPanel';
import { useLocalSearchParams } from 'expo-router';
import { DotsConnectionsPanel } from './DotsConnectionsPanel';
import { DotsWorkspacesPanel } from './DotsWorkspacesPanel';
import { t } from '@/text';
import { useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { storage, useSession, useMachine, useAllMachines, useLocalSetting } from '@/sync/storage';
import { machineLabels } from '@/sync/machineLabel';
import { sync } from '@/sync/sync';
import { getServerUrl, isDotSetupWeb } from '@/sync/serverConfig';
import { useAuth } from '@/auth/AuthContext';
import { useDotDispatchModelsPolicy } from '@/sync/dotDispatchModels';
import { dotConversationModels } from '@/sync/dotConversationModels';
import { createTestloopDotsNavigationGuard, dotOpening } from '@/sync/testloopDotsNavigation';
import { readDotsWorkspace, type OutputWorkspace } from '@/sync/dotsWorkspaceRead';
import { useDotsWorkspace } from './useDotsWorkspace';
import { buildDotDispatchUpdatePayload, invalidDotDispatchChanges, isLegacyMultiDispatchHost, savedDotDispatchDefaults, updateDotDispatchChanges, useDotDispatchOptions } from './useDotDispatchOptions';
import { DotChoicePicker, DotDispatchDefaultsFields } from './DotDispatchDefaultsFields';
import { DotProjectFields, useDotProjectEditor } from './DotProjectFields';
import { DotRestartControl } from './DotRestartControl';
import { DotAvatar } from './DotAvatar';
import type { Session } from '@/sync/storageTypes';
import { formatDotProjectSummary, readTestloopDotsMetadata, testloopDotsLimitsText, testloopWorkStatus, type TestloopDot, type TestloopDotsSnapshot, type DotDispatchChange, type DotDispatchValue, type DotConversationAgent, type DotMachineProject } from '@/sync/testloopDots';

function DotsErrorBanner({ message, children }: { message: string; children?: React.ReactNode }) {
    const { theme } = useUnistyles();
    return <View accessibilityRole="alert" style={{ gap: 10, padding: 12, borderRadius: 10, borderWidth: 1,
        backgroundColor: theme.colors.box.error.background, borderColor: theme.colors.box.error.border }}>
        <Text style={{ color: theme.colors.box.error.text, fontSize: 13, lineHeight: 20 }}>{message}</Text>
        {children}
    </View>;
}

function DotsWarningBanner({ messages }: { messages: readonly string[] }) {
    const { theme } = useUnistyles();
    return <View testID="dots-clone-warning-banner" accessibilityLiveRegion="polite" style={{ gap: 6, padding: 12, borderRadius: 10, borderWidth: 1,
        backgroundColor: theme.colors.box.warning.background, borderColor: theme.colors.box.warning.border }}>
        <Text style={{ color: theme.colors.box.warning.text, fontSize: 13, fontWeight: '600', lineHeight: 19 }}>部分配置降级提醒</Text>
        {messages.map((message, index) => (
            <Text key={`${index}:${message}`} style={{ color: theme.colors.box.warning.text, fontSize: 13, lineHeight: 20 }}>{message}</Text>
        ))}
    </View>;
}

const DOT_CLONE_COPIED_ITEMS = [
    '职责与执行要求',
    '派活策略',
    'MCP 与快捷目录',
    'Dot 级长期记忆',
] as const;

function DotCloneSummaryCard({ sourceName }: { sourceName: string }) {
    const { theme } = useUnistyles();
    return <View testID="dots-clone-summary-card" style={{ gap: 10, padding: 14, borderRadius: 12, borderWidth: 1,
        borderColor: theme.colors.divider, backgroundColor: theme.colors.surfaceHigh }}>
        <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', lineHeight: 20 }}>
            基于「{sourceName}」复制，原 Dot 保持不动
        </Text>
        <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }}>默认复制</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {DOT_CLONE_COPIED_ITEMS.map(item => (
                    <View key={item} style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 4,
                        borderRadius: 8, borderWidth: 1, borderColor: theme.colors.divider, backgroundColor: theme.colors.surface }}>
                        <Ionicons name="checkmark-circle-outline" size={14} color={theme.colors.textLink} />
                        <Text style={{ color: theme.colors.text, fontSize: 12 }}>{item}</Text>
                    </View>
                ))}
            </View>
        </View>
        <Text style={{ color: theme.colors.textSecondary, fontSize: 12, lineHeight: 18 }}>
            不复制：随记、文件、聊天记录、历史任务、临时只读授权
        </Text>
    </View>;
}

function truncateCodePointSafe(text: string, maxUnits: number): string {
    if (text.length <= maxUnits) return text;
    let out = '';
    for (const ch of text) {
        if (out.length + ch.length > maxUnits) break;
        out += ch;
    }
    return out.trimEnd();
}

export function suggestClonedDotName(sourceName: string, existingNames: readonly string[]): string {
    const trimmed = sourceName.trim() || 'Dot';
    const taken = new Set(existingNames.map(item => item.trim()));
    for (let index = 1; ; index++) {
        const suffix = index === 1 ? ' 副本' : ` 副本 ${index}`;
        const maxBase = Math.max(1, 80 - suffix.length);
        const base = truncateCodePointSafe(trimmed, maxBase) || 'Dot';
        const candidate = `${base}${suffix}`;
        if (!taken.has(candidate)) return candidate;
    }
}

export function resolveClonedChatSettings(
    sourceSettings: TestloopDot['settings'] | undefined,
    availableAgents: readonly DotConversationAgent[],
    catalogFor: (targetAgent: DotConversationAgent) => { options: { code: string; thinkingLevels: string[]; defaultThinkingLevel: string }[]; model: string; effort: string },
): { agent: DotConversationAgent; model: string; effort: string } {
    const preferredAgent = sourceSettings?.agent ?? 'codex';
    const candidates = availableAgents.length ? availableAgents : (['codex'] as const);
    const hasOptions = (targetAgent: DotConversationAgent) => catalogFor(targetAgent).options.length > 0;
    const nextAgent: DotConversationAgent = candidates.includes(preferredAgent) && hasOptions(preferredAgent)
        ? preferredAgent
        : candidates.find(hasOptions) ?? (candidates.includes(preferredAgent) ? preferredAgent : candidates[0]);
    const catalog = catalogFor(nextAgent);
    if (!catalog.options.length) {
        return {
            agent: nextAgent,
            model: sourceSettings && nextAgent === sourceSettings.agent ? sourceSettings.model : '',
            effort: sourceSettings && nextAgent === sourceSettings.agent ? sourceSettings.effort : '',
        };
    }
    if (sourceSettings && nextAgent === sourceSettings.agent) {
        const matched = catalog.options.find(option => option.code === sourceSettings.model);
        if (matched) {
            return {
                agent: nextAgent,
                model: matched.code,
                effort: matched.thinkingLevels.includes(sourceSettings.effort) ? sourceSettings.effort : matched.defaultThinkingLevel,
            };
        }
    }
    return { agent: nextAgent, model: catalog.model, effort: catalog.effort };
}

type WorkOverview = NonNullable<TestloopDotsSnapshot['workbench']>['dots'][number];

function workCounts(work: WorkOverview) {
    if (!work.available) return '工作进展暂不可用';
    const tasks = work.tasks.filter(task => !task.dismissedAt);
    const running = tasks.filter(task => ['running', 'executing', 'observing'].includes(task.status) && !task.needsReview);
    const blocked = tasks.filter(task => task.status === 'blocked');
    const review = tasks.filter(task => task.needsReview);
    const counts = [`运行中 ${running.length}`, `阻塞 ${blocked.length}`, `待验收 ${review.length}`];
    if (work.taskTotal != null) counts.unshift(work.taskTotal > work.tasks.length
        ? `工作 ${work.taskTotal}（展示 ${work.tasks.length} 项）` : `工作 ${work.taskTotal}`);
    return counts.join(' · ');
}

function DotRow({ dot, work, projects, machineLabel, onOpen, onEdit, onClone, disabled }: {
    machineLabel: ReturnType<typeof machineLabels>;
    dot: TestloopDot; work?: WorkOverview; projects?: DotMachineProject[]; onOpen: () => void; onEdit?: () => void; onClone?: () => void; disabled: boolean;
}) {
    const { theme } = useUnistyles();
    const session = useSession(dot.sessionId);
    const status = !session ? '尚未读取会话状态' : session.presence !== 'online' ? '连接状态待确认' : session.thinking ? '正在处理' : '在线';
    return <View style={{ flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, borderBottomColor: theme.colors.divider }}>
        <Pressable accessibilityRole="button" accessibilityLabel={`打开 ${dot.name} 的专属对话`} disabled={disabled} onPress={onOpen}
            style={({ pressed }) => ({ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 22,
                opacity: disabled || pressed ? 0.5 : 1 })}>
            {disabled ? <ActivityIndicator accessibilityLabel="正在打开" /> : <DotAvatar name={dot.name} />}
            <View style={{ flex: 1, minWidth: 0, gap: 6 }}><Text style={{ color: theme.colors.text, fontSize: 17, fontWeight: '600' }}>{dot.name}</Text>
                <Text numberOfLines={2} style={{ color: theme.colors.textSecondary, lineHeight: 21 }}>{dot.instruction}</Text>
                {work && <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>{workCounts(work)}</Text>}
                {projects && <Text numberOfLines={3} style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                    {projects.length ? projects.map(p => formatDotProjectSummary(p, machineLabel(p.machineID))).join('\n') : '未添加快捷项目'}
                </Text>}
                <Text style={{ color: session?.thinking ? theme.colors.textLink : theme.colors.textSecondary, fontSize: 12 }}>{status}{dot.settings ? ` · ${dot.settings.agent} / ${dot.settings.model} / ${dot.settings.effort}${dot.settings.speed === 'fast' ? ' / ⚡ Fast' : ''}` : ''}</Text>
            </View><Ionicons name="chevron-forward" size={17} color={theme.colors.textSecondary} />
        </Pressable>
        {onClone && <Pressable accessibilityRole="button" accessibilityLabel={`复制 ${dot.name}`} disabled={disabled} onPress={onClone}
            style={({ pressed }) => ({ padding: 12, opacity: disabled || pressed ? 0.5 : 1 })}>
            <Ionicons name="copy-outline" size={19} color={theme.colors.textSecondary} />
        </Pressable>}
        {onEdit && <Pressable accessibilityRole="button" accessibilityLabel={`管理 ${dot.name}`} disabled={disabled} onPress={onEdit}
            style={({ pressed }) => ({ padding: 12, opacity: disabled || pressed ? 0.5 : 1 })}>
            <Ionicons name="create-outline" size={19} color={theme.colors.textSecondary} />
        </Pressable>}
    </View>;
}

export function DotsWorkspacePanel({ session, workspaceId, additional, active, topInset = 0 }: {
    additional?: readonly (OutputWorkspace & { active?: boolean })[];
    session: Session; workspaceId: string; active: boolean; topInset?: number;
}) {
    const { theme } = useUnistyles();
    const simple = useLocalSetting('menuMode') === 'simple';
    const data = useDotsWorkspace(session.id, workspaceId, active);
    const { credentials } = useAuth();
    const preferences = useDotDispatchModelsPolicy(getServerUrl(), active ? credentials?.token : undefined, session.metadata?.machineId);
    const machine = useMachine(session.metadata?.machineId ?? '');
    const machineLabel = machineLabels(useAllMachines({ includeOffline: true }));
    const currentData = React.useRef(data);
    currentData.current = data;
    const { connections, workspaces, manageDot } = useLocalSearchParams<{ connections?: string; workspaces?: string; manageDot?: string }>();
    const [managingConnections, setManagingConnections] = React.useState(connections === '1');
    const [managingWorkspaces, setManagingWorkspaces] = React.useState(workspaces === '1');
    React.useEffect(() => { if (connections === '1') setManagingConnections(true); }, [connections]);
    React.useEffect(() => { if (workspaces === '1') setManagingWorkspaces(true); }, [workspaces]);
    const navigate = useNavigateToSession();
    const navigation = React.useMemo(createTestloopDotsNavigationGuard, []);
    const [width, setWidth] = React.useState(0), [creating, setCreating] = React.useState(false);
    const [name, setName] = React.useState(''), [instruction, setInstruction] = React.useState(''), [workerInstruction, setWorkerInstruction] = React.useState('');
    const [agent, setAgent] = React.useState<DotConversationAgent>('codex');
    const [speed, setSpeed] = React.useState<CodexSpeed>();
    const [model, setModel] = React.useState(''), [effort, setEffort] = React.useState('');
    const [dispatchChanges, setDispatchChanges] = React.useState<DotDispatchChange[]>([]);
    const [editing, setEditing] = React.useState<TestloopDot | null>(null);
    const [cloning, setCloning] = React.useState<TestloopDot | null>(null);
    const [cloneName, setCloneName] = React.useState('');
    const dispatchOptions = useDotDispatchOptions(active ? editing?.id : undefined, data.loadDispatchOptions);
    const editingRef = React.useRef<TestloopDot | null>(null);
    editingRef.current = editing;
    const [editName, setEditName] = React.useState(''), [editInstruction, setEditInstruction] = React.useState(''), [editWorkerInstruction, setEditWorkerInstruction] = React.useState('');
    const opening = React.useSyncExternalStore(dotOpening.subscribe, dotOpening.target, dotOpening.target);
    const preparing = React.useRef<ReturnType<typeof dotOpening.begin>>(null);
    const [openError, setOpenError] = React.useState<string | null>(null);
    const [deleteConfirming, setDeleteConfirming] = React.useState(false);
    const formSubmitting = React.useRef(new Set<string | undefined>());
    const createId = React.useRef<string | null>(null), cloneId = React.useRef<string | null>(null), deleteId = React.useRef<string | null>(null);
    const updateIds = React.useRef(new Map<string, string>());
    const compact = width < 760;
    useFocusEffect(React.useCallback(() => {
        navigation.update(`${session.id}:${workspaceId}`, active); setOpenError(null);
        return () => { navigation.invalidate(); preparing.current?.cancel(); };
    }, [navigation, session.id, workspaceId, active]));
    React.useEffect(() => {
        if (createId.current && data.projection?.receipts[createId.current]?.ok) {
            createId.current = null; setName(''); setInstruction(''); setWorkerInstruction(''); setCreating(false);
        }
    }, [data.projection]);
    React.useEffect(() => {
        if (cloneId.current && data.projection?.receipts[cloneId.current]?.ok) {
            cloneId.current = null; setCloneName(''); setCloning(null);
        }
    }, [data.projection]);
    React.useEffect(() => {
        for (const [dotId, requestId] of updateIds.current) {
            const receipt = data.projection?.receipts[requestId];
            if (!receipt) continue;
            updateIds.current.delete(dotId);
            if (receipt.ok && editingRef.current?.id === dotId) {
                setEditing(null); setEditName(''); setEditInstruction(''); setEditWorkerInstruction('');
            }
        }
    }, [data.projection]);
    React.useEffect(() => {
        const requestId = deleteId.current;
        if (!requestId || !editing) return;
        const receipt = data.projection?.receipts[requestId];
        const current = data.projection?.snapshot;
        if (!receipt?.ok || receipt.deletedDot?.id !== editing.id || !current?.ok || current.revision < receipt.revision) return;
        if (current.dots.some(dot => dot.id === editing.id || dot.sessionId === receipt.deletedDot!.sessionId)) return;
        deleteId.current = null;
        closeEdit();
    }, [data.projection, editing]);
    const [files, setFiles] = React.useState(false);
    const openDot = async (dot: TestloopDot, dotTaskId?: string, source?: OutputWorkspace) => {
        const intent = dotOpening.begin(dot.sessionId);
        if (!intent) return;
        const operation = navigation.begin();
        if (!operation) { intent.cancel(); return; }
        preparing.current = intent;
        setOpenError(null);
        try { await operation.afterReady(() => sync.ensureSessionReady(dot.sessionId), () => {
            if (!intent.current()) return;
            const binding = readTestloopDotsMetadata(storage.getState().sessions[dot.sessionId]?.metadata);
            if (binding?.kind !== 'dot' || binding.dotId !== dot.id || binding.workspaceId !== (source?.workspaceId ?? workspaceId)
                || binding.workspaceSessionId !== (source?.sessionId ?? session.id)) throw new Error('dot_binding_changed');
            preparing.current = null;
            navigate(dot.sessionId, { dotEntry: true, dotTaskId });
        }); } catch {
            if (operation.isCurrent() && intent.current()) setOpenError('暂时无法打开这个 Dot，请刷新后重试。');
            intent.cancel();
        }
    };
    const [editVersion, setEditVersion] = React.useState<string>();
    const openEdit = React.useCallback((dot: TestloopDot) => {
        setCreating(false);
        setCloning(null);
        setCloneName('');
        const currentSnapshot = currentData.current.projection?.snapshot;
        setEditVersion(currentSnapshot?.editVersions?.[dot.id]);
        if (currentSnapshot?.localDotHost && !dot.settings) {
            setAgent('codex');
            setModel('__follow_machine__');
            setEffort('');
        } else {
            setAgent(dot.settings?.agent ?? 'codex');
            setSpeed(dot.settings?.speed);
            setModel(dot.settings?.model ?? ''); setEffort(dot.settings?.effort ?? '');
        }
        setDispatchChanges([]);
        setEditing(dot); setEditName(dot.name); setEditInstruction(dot.instruction); setEditWorkerInstruction(dot.workerInstruction ?? '');
    }, []);
    const managementRequest = typeof manageDot === 'string' ? manageDot : undefined;
    const openedManagement = React.useRef<string | null>(null);
    const snapshot = data.projection?.snapshot;
    const noteDot = editing ?? snapshot?.dots[0];
    const noteScope = React.useMemo(() => noteDot && sync.encryption ? {
        serverUrl: getServerUrl(), sessionId: session.id, workspaceId, encryption: sync.encryption,
        dotId: noteDot.id, dotSessionId: noteDot.sessionId,
    } : undefined, [session.id, workspaceId, noteDot?.id, noteDot?.sessionId, sync.encryption]);
    const supportsProjectSelection = snapshot?.projectSelectionEditor === 1;
    const supportsCloneDot = snapshot?.cloneDotEditor === 1;
    const projects = useDotProjectEditor(Boolean(active && data.ready && supportsProjectSelection && (creating || editing)),
        editing?.id, data.loadProjectOptions, data.resolveProject);
    React.useEffect(() => {
        if (!managementRequest) { openedManagement.current = null; return; }
        if (!active || !data.ready || !snapshot?.ok || snapshot.workspaceId !== workspaceId) return;
        const key = `${session.id}:${workspaceId}:${managementRequest}`;
        if (openedManagement.current === key) return;
        const dot = snapshot.dots.find(candidate => candidate.id === managementRequest);
        if (!dot) return;
        openedManagement.current = key;
        openEdit(dot);
    }, [active, data.ready, managementRequest, openEdit, session.id, snapshot, workspaceId]);
    const scoped = snapshot?.dispatchByMachine !== undefined;
    const target = dispatchOptions.target;
    // Native menus may deliver a selection after their target has been replaced.
    const activeTarget = React.useRef(target);
    React.useLayoutEffect(() => { activeTarget.current = target; }, [target]);
    const { savedEntry: saved, savedDispatch } = savedDotDispatchDefaults(
        editing,
        editing ? snapshot?.dispatchByMachine?.[editing.id] : undefined,
        target?.machineID,
    );
    const draft = dispatchChanges.find(row => row.machineID === target?.machineID);
    const dispatch = draft ? draft.defaults : savedDispatch;
    const setDispatch = (defaults: DotDispatchValue) => {
        if (!target || activeTarget.current !== target) return;
        setDispatchChanges(rows => updateDotDispatchChanges(rows, target, savedDispatch, defaults));
    };
    const selectedProjects = projects.draft?.catalog.projects.filter(project => project.selected)
        ?? (editing ? snapshot?.projectBindings?.[editing.id] : undefined);
    const legacyMulti = isLegacyMultiDispatchHost(scoped, dispatchOptions.targets, selectedProjects);
    const launchChanged = dispatchChanges.length > 0;
    const invalidChanges = invalidDotDispatchChanges(dispatchChanges, dispatchOptions.catalogFor, projects.changed || legacyMulti);
    const launchValid = !invalidChanges.length && !(launchChanged && dispatchOptions.loading);
    const FOLLOW_MACHINE_MODEL = '__follow_machine__';
    const isLocalHost = Boolean(snapshot?.localDotHost);
    const followMachine = isLocalHost && model === FOLLOW_MACHINE_MODEL;
    const chatSettingsChanged = Boolean(editing && (
        editing.settings
            ? (!followMachine && (model !== editing.settings.model || effort !== editing.settings.effort || speed !== editing.settings.speed))
            : (isLocalHost && !followMachine && Boolean(model) && Boolean(effort))
    ));
    const supportsWorkerInstruction = Boolean(snapshot?.workerInstructionEditor);
    const savedWorkerInstruction = editing?.workerInstruction ?? '';
    const normalizedEditWorkerInstruction = editWorkerInstruction.trim() ? editWorkerInstruction : '';
    const workerInstructionChanged = supportsWorkerInstruction && !!editing && normalizedEditWorkerInstruction !== savedWorkerInstruction;
    const workerInstructionInput = editing ? editWorkerInstruction : workerInstruction;
    const workerInstructionTooLong = !cloning && supportsWorkerInstruction && workerInstructionInput.length > 2000;
    const closeEdit = () => { setEditing(null); setEditName(''); setEditInstruction(''); setEditWorkerInstruction(''); };
    const closeClone = () => { setCloning(null); setCloneName(''); };
    const saveForm = async () => {
        const target = editing?.id;
        if (!canSubmit || !currentData.current.ready || formSubmitting.current.has(target) || currentData.current.pendingFor(target)) return;
        formSubmitting.current.add(target);
        try {
            const requestId = randomUUID();
            if (editing) {
                const lockedAgent = editing.settings?.agent ?? 'codex';
                updateIds.current.set(editing.id, requestId);
                await currentData.current.submit({ schemaVersion: 1, requestId, action: 'update', dotId: editing.id,
                    ...(editVersion ? {
                        dotSessionId: editing.sessionId, expectedEditVersion: editVersion,
                        ...(editName.trim() !== editing.name ? { name: editName.trim() } : {}),
                        ...(editInstruction !== editing.instruction ? { instruction: editInstruction.trim() } : {}),
                    } : { name: editName.trim(), instruction: editInstruction.trim() }),
                    ...(workerInstructionChanged ? { workerInstruction: normalizedEditWorkerInstruction || null } : {}),
                    ...(chatSettingsChanged ? { settings: { agent: lockedAgent, model, ...(speed ? { speed } : {}), effort: effort as NonNullable<TestloopDot['settings']>['effort'] } } : {}),
                    ...(projects.selection ? { projectSelection: projects.selection } : {}),
                    ...(launchChanged ? buildDotDispatchUpdatePayload(scoped, dispatchChanges, dispatchOptions.target) : {}) });
            } else if (cloning) {
                cloneId.current = requestId;
                await currentData.current.submit({
                    schemaVersion: 1,
                    requestId,
                    action: 'clone',
                    sourceDotId: cloning.id,
                    name: cloneName.trim(),
                    settings: { agent, model, ...(speed ? { speed } : {}), effort: effort as NonNullable<TestloopDot['settings']>['effort'] },
                    copyModules: {
                        instructions: true,
                        dispatch: true,
                        mcpAndProjects: true,
                        memory: true,
                        todos: false,
                    },
                });
            } else {
                createId.current = requestId;
                await currentData.current.submit({ schemaVersion: 1, requestId, action: 'create', name: name.trim(), instruction: instruction.trim(),
                    ...(supportsWorkerInstruction && workerInstruction.trim() ? { workerInstruction } : {}),
                    ...(supportsProjectSelection ? { projectSelection: projects.selection ?? { projects: [] } } : {}),
                    ...(!followMachine ? { settings: { agent, model, ...(speed ? { speed } : {}), effort: effort as NonNullable<TestloopDot['settings']>['effort'] } } : {}) });
            }
        } finally { formSubmitting.current.delete(target); }
    };
    const deleteDot = async () => {
        const target = editingRef.current;
        if (!target || deleteConfirming || currentData.current.pendingFor(target.id)) return;
        setDeleteConfirming(true);
        try {
            const confirmed = await GlobalModal.confirm(`删除「${target.name}」？`,
                '删除后该 Dot 会从工作台消失，并解除本地 REST/MCP 绑定。Happy 会话与历史审计会保留，不会物理删除。',
                { confirmText: '删除 Dot', destructive: true });
            if (!confirmed || currentData.current.pendingFor(target.id) || editingRef.current?.id !== target.id) return;
            const current = currentData.current.projection?.snapshot;
            if (!current?.dots.some(dot => dot.id === target.id && dot.sessionId === target.sessionId)) return;
            const requestId = randomUUID();
            deleteId.current = requestId;
            void currentData.current.submit({ schemaVersion: 1, requestId, action: 'delete', dotId: target.id });
        } finally {
            setDeleteConfirming(false);
        }
    };
    const editUnchanged = !!editing && editName.trim() === editing.name && editInstruction.trim() === editing.instruction && !chatSettingsChanged && !launchChanged && !workerInstructionChanged && !projects.changed;
    const formPending = data.pendingFor(editing?.id);
    const formError = data.errorFor(editing?.id) || openError;
    const archiveIssues = data.archiveIssues ?? [];
    const archiveError = data.archiveError;
    const workspaceError = data.error || openError;
    const confirmAbandonPending = async (requestId: string, label: string) => {
        const confirmed = await GlobalModal.confirm(
            `放弃「${label}」的本地等待记录？`,
            '宿主尚未登记这条请求。放弃只会清理本机等待记录，不会重发原操作，也不会改动宿主已有设置。放弃前会再核对一次回执；若宿主已处理，将按最新结果同步。',
            { confirmText: '放弃等待', destructive: true },
        );
        if (!confirmed) return;
        await data.abandonPending?.(requestId);
    };
    const nativeOptionsFor = (targetAgent: DotConversationAgent) => (
        snapshot?.agentModelOptions?.[targetAgent]
        ?? (targetAgent === 'codex' ? (snapshot?.modelOptions ?? []) : [])
    );
    const chatCatalog = (targetAgent: DotConversationAgent) => dotConversationModels(targetAgent,
        preferences.value ? nativeOptionsFor(targetAgent) : [], preferences.value?.policy.agents.find(row => row.agent === targetAgent), machine?.metadata);
    const activeAgent = editing ? (editing.settings?.agent ?? 'codex') : agent;
    const claudeAvailable = Boolean(snapshot?.agentModelOptions?.claude?.length);
    const agyAvailable = Boolean(snapshot?.agentModelOptions?.agy?.length);
    const agentChoices = [
        { key: 'codex', label: 'Codex' },
        ...(claudeAvailable ? [{ key: 'claude', label: 'Claude Code' }] : []),
        ...(agyAvailable ? [{ key: 'agy', label: 'AGY' }] : []),
    ];
    const agentLabel = { codex: 'Codex', claude: 'Claude Code', agy: 'AGY' }[activeAgent];
    const modelOptions = chatCatalog(activeAgent).options;
    const allowFollowOption = isLocalHost && !cloning && (!editing || !editing.settings);
    const chatSettingsValid = (editing && !chatSettingsChanged) || followMachine || modelOptions.some(o => o.code === model && o.thinkingLevels.includes(effort)
        && (speed !== 'fast' || o.serviceTiers?.includes('priority')));
    const modelChoices = [
        ...(allowFollowOption ? [{ key: FOLLOW_MACHINE_MODEL, label: '跟随本机当前模型配置' }] : []),
        ...modelOptions.map(option => ({ key: option.code, label: option.value })),
    ];
    const selectedModel = modelOptions.find(option => option.code === model);
    const formatEffort = (level: string) => level === 'none' ? '默认（不指定档位）' : level;
    const effortChoices = followMachine ? [] : (selectedModel?.thinkingLevels ?? []).map(level => ({ key: level, label: formatEffort(level) }));
    const modelLabel = followMachine ? '跟随本机当前模型配置' : (selectedModel?.value ?? model);
    const effortLabel = followMachine ? '跟随本机当前配置' : (effort ? formatEffort(effort) : '无可选推理强度');
    const legacyCreateNotice = isDotSetupWeb()
        ? '当前宿主会使用首次配置时授权的项目。升级宿主后可在此选择执行项目或仅聊天。'
        : '当前宿主尚未支持在此选择执行项目。新建 Dot 后可以聊天。';
    const selectAgent = (nextAgent: DotConversationAgent) => {
        setSpeed(undefined);
        setAgent(nextAgent);
        const choice = chatCatalog(nextAgent);
        setModel(choice.model);
        setEffort(choice.effort);
    };
    const selectModel = (code: string) => {
        if (code === FOLLOW_MACHINE_MODEL) {
            setSpeed(undefined);
            setModel(FOLLOW_MACHINE_MODEL);
            setEffort('');
            return;
        }
        const option = modelOptions.find(candidate => candidate.code === code);
        if (!option) return;
        setModel(option.code);
        if (!option.thinkingLevels.includes(effort)) setEffort(option.defaultThinkingLevel);
    };
    const openCreate = () => {
        setSpeed(undefined);
        closeEdit();
        closeClone();
        if (isLocalHost) {
            setAgent('codex');
            setModel(FOLLOW_MACHINE_MODEL);
            setEffort('');
        } else {
            selectAgent('codex');
        }
        setWorkerInstruction('');
        setCreating(true);
    };
    const openClone = (dot: TestloopDot) => {
        setCreating(false);
        closeEdit();
        const existingNames = (currentData.current.projection?.snapshot?.dots ?? []).map(item => item.name);
        const availableAgents = agentChoices
            .map(choice => choice.key as DotConversationAgent)
            .filter(item => !(item === 'agy' && snapshot?.hostedAgentBlocks?.agy));
        const resolved = resolveClonedChatSettings(dot.settings, availableAgents, chatCatalog);
        setCloneName(suggestClonedDotName(dot.name, existingNames));
        setSpeed(undefined);
        setAgent(resolved.agent);
        setModel(resolved.model);
        setEffort(resolved.effort);
        setCloning(dot);
    };
    const canSubmit = active && data.ready && !formPending && !workerInstructionTooLong && !projects.unfinished && (editing
        ? !!editName.trim() && !!editInstruction.trim() && !editUnchanged && launchValid
        : cloning
            ? !!cloneName.trim()
            : !!name.trim() && !!instruction.trim()) && Boolean(chatSettingsValid);
    const clonedDot = data.clonedDotId ? snapshot?.dots.find(item => item.id === data.clonedDotId) : undefined;
    const cloneWarnings = data.warnings ?? [];
    // Old independent bindings remain read-only here. Never submit commands
    // or reconcile archives for them through the primary management session.
    const [other, setOther] = React.useState<{ source: OutputWorkspace; snapshot?: TestloopDotsSnapshot }[]>([]);
    const [refreshKey, reloadOthers] = React.useReducer(n => n + 1, 0);
    React.useEffect(() => {
        if (!active) return;
        if (!additional?.length) { setOther([]); return; }
        let current = true;
        const encryption = sync.encryption;
        // Old independent hosts remain in account history after shutdown. A
        // missing RPC handler there is expected. Recheck presence on refresh.
        const sessions = storage.getState().sessions;
        const online = additional.filter(source => (sessions[source.sessionId]?.active ?? source.active) !== false);
        void Promise.all(online.map(async source => {
            try {
                const snapshot = await readDotsWorkspace(source.sessionId, {
                    schemaVersion: 1, action: 'list', workspaceId: source.workspaceId, requestId: randomUUID(),
                });
                return { source, snapshot };
            } catch { return { source }; }
        })).then(rows => {
            if (current && encryption === sync.encryption) setOther(rows);
        });
        return () => { current = false; };
    }, [active, additional, refreshKey]);
    const directories = [{ source: undefined, snapshot }, ...other];
    const attention = directories.flatMap(({ source, snapshot }) => snapshot?.workbench?.dots.flatMap(dot => dot.tasks
        .filter(task => !task.dismissedAt && (task.needsReview || ['awaiting_user', 'awaiting_approval', 'blocked', 'failed'].includes(task.status)))
        .map(task => ({ ...task, source, dot: snapshot.dots.find(item => item.id === dot.id)! }))) ?? []);
    const limits = testloopDotsLimitsText(snapshot?.limits);
    const unavailable = other.some(item => !item.snapshot?.workbench) || directories.some(item => item.snapshot?.workbench?.dots.some(dot => !dot.available));
    const s = React.useMemo(() => StyleSheet.create({
        page: { padding: compact ? 18 : 28, paddingTop: topInset + (compact ? 18 : 28), gap: 24, width: '100%', maxWidth: 1140, alignSelf: 'center', paddingBottom: 40 },
        row: { flexDirection: 'row', gap: 12, alignItems: 'center', flexWrap: 'wrap' },
        title: { color: theme.colors.text, fontSize: 30, fontWeight: '600' },
        heading: { color: theme.colors.text, fontSize: 18, fontWeight: '600' },
        muted: { color: theme.colors.textSecondary, fontSize: 13, lineHeight: 22 },
        button: { minHeight: 44, paddingHorizontal: 16, paddingVertical: 12, borderRadius: 10, backgroundColor: theme.colors.surfaceHigh, justifyContent: 'center', alignItems: 'center' },
        input: { borderWidth: 1, borderColor: theme.colors.divider, color: theme.colors.text, padding: 14, borderRadius: 10, fontSize: 15 },
        choiceField: { borderWidth: 1, borderColor: theme.colors.divider, borderRadius: 10, paddingHorizontal: 12, minWidth: 0 },
        attention: { padding: 18, gap: 14, backgroundColor: theme.colors.surfaceHigh, borderRadius: 14 },
    }), [theme, compact, topInset]);
    return <View onLayout={event => setWidth(event.nativeEvent.layout.width)} style={{ flex: 1, backgroundColor: theme.colors.surface }}>
        {files && active && snapshot?.ok && <DotFilesModal key={workspaceId} onClose={() => setFiles(false)} />}
        <ScrollView contentContainerStyle={s.page} keyboardShouldPersistTaps="handled">
            <View style={[s.row, { justifyContent: 'space-between' }]}><View style={{ gap: 7, flex: 1, minWidth: 160 }}>
                <Text accessibilityRole="header" style={s.title}>Dots</Text><Text style={s.muted}>你的长期助理与正在推进的工作。</Text>
            </View><Pressable accessibilityRole="button" accessibilityLabel="新建 Dot" disabled={!data.ready || !preferences.value} onPress={openCreate}
                style={[s.button, { backgroundColor: '#6650b7', opacity: data.ready && preferences.value ? 1 : 0.5 }]}><Text style={{ color: '#fff', fontWeight: '600' }}>＋ 新建 Dot</Text></Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel="文件" disabled={!snapshot?.ok} onPress={() => setFiles(true)} style={s.button}>
                    <Text style={{ color: theme.colors.textLink, fontWeight: '600' }}>文件</Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel="刷新 Dot 列表" disabled={data.refreshing} onPress={() => { void data.refresh(); reloadOthers(); }} style={s.button}><Text style={s.muted}>刷新</Text></Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel="连接与授权" onPress={() => setManagingConnections(true)} style={s.button}><Text style={s.muted}>连接与授权</Text></Pressable>
                {!simple && <Pressable accessibilityRole="button" accessibilityLabel={t('workspaces.title')} disabled={!active} onPress={() => setManagingWorkspaces(true)} style={s.button}>
                    <Text style={s.muted}>{t('workspaces.title')}</Text></Pressable>}
            </View>
            {limits && <Text style={s.muted}>{limits}</Text>}
            {preferences.value === null && <DotsErrorBanner message="无法读取账号的 Dot 模型设置。">
                <Pressable accessibilityRole="button" onPress={preferences.reload}><Text style={s.muted}>重试读取设置</Text></Pressable>
            </DotsErrorBanner>}
            {workspaceError && <DotsErrorBanner message={workspaceError} />}
            {archiveIssues.length > 0 ? archiveIssues.map(issue => <DotsErrorBanner key={issue.dotId} message={issue.message}>
                {issue.canRetry && <Pressable accessibilityRole="button"
                    accessibilityLabel={archiveIssues.length === 1 ? '重试本地归档' : `重试「${issue.label}」的本地归档`}
                    disabled={issue.pending} onPress={() => data.retryArchive(issue.dotId)}
                    style={{ alignSelf: 'flex-start', minHeight: 40, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8,
                        borderWidth: 1, borderColor: theme.colors.box.error.border, justifyContent: 'center', alignItems: 'center' }}>
                    <Text style={{ color: theme.colors.box.error.text, fontWeight: '600' }}>{issue.pending ? '正在归档…' : '重试本地归档'}</Text></Pressable>}
            </DotsErrorBanner>) : archiveError && <DotsErrorBanner message={archiveError}>
                <Pressable accessibilityRole="button" accessibilityLabel="重试本地归档" disabled={data.archivePending} onPress={() => data.retryArchive()}
                    style={{ alignSelf: 'flex-start', minHeight: 40, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8,
                        borderWidth: 1, borderColor: theme.colors.box.error.border, justifyContent: 'center', alignItems: 'center' }}>
                    <Text style={{ color: theme.colors.box.error.text, fontWeight: '600' }}>{data.archivePending ? '正在归档…' : '重试本地归档'}</Text></Pressable>
            </DotsErrorBanner>}
            {data.notice && <View style={{ gap: 10 }}>
                <View style={[s.row, { justifyContent: 'space-between' }]}>
                    <Text accessibilityLiveRegion="polite" style={[s.muted, { flex: 1, minWidth: 160 }]}>{data.notice}</Text>
                    {clonedDot && <Pressable
                        testID="dots-clone-quick-open"
                        accessibilityRole="button"
                        accessibilityLabel={`立即打开 ${clonedDot.name}`}
                        disabled={opening === clonedDot.sessionId}
                        onPress={() => void openDot(clonedDot)}
                        style={[s.button, { backgroundColor: '#6650b7', opacity: opening === clonedDot.sessionId ? 0.5 : 1 }]}
                    >
                        <Text style={{ color: '#fff', fontWeight: '600' }}>立即打开「{clonedDot.name}」</Text>
                    </Pressable>}
                </View>
                {cloneWarnings.length > 0 && <DotsWarningBanner messages={cloneWarnings} />}
            </View>}
            {data.refreshing && <View style={s.row}><ActivityIndicator /><Text style={s.muted}>正在刷新{snapshot ? '，当前显示上次读取的内容' : ' Dots 列表'}…</Text></View>}
            {data.pendingCommands.map(({ request, message, checking, canAbandon }) => {
                const name = 'dotId' in request ? snapshot?.dots.find(dot => dot.id === request.dotId)?.name ?? 'Dot' : request.name;
                const operation = { create: '创建', clone: '复制', update: '更新', clear: '清空对话', delete: '删除' }[request.action];
                const label = `${operation}「${name}」`;
                return <View style={s.row} key={request.requestId}>
                    <Text accessibilityLiveRegion="polite" style={s.muted}>{label}。{message}</Text>
                    <Pressable accessibilityRole="button" accessibilityLabel={`核对${label}的回执`} disabled={checking}
                        onPress={() => void data.checkReceipt(request.requestId)} style={s.button}><Text style={s.muted}>核对回执</Text></Pressable>
                    {canAbandon && <Pressable accessibilityRole="button" accessibilityLabel={`放弃${label}的本地等待`} disabled={checking}
                        onPress={() => void confirmAbandonPending(request.requestId, label)} style={s.button}><Text style={s.muted}>放弃等待</Text></Pressable>}
                </View>;
            })}
            <View style={{ flexDirection: compact ? 'column' : 'row', gap: 30, alignItems: 'flex-start' }}>
                <View style={{ flex: 1, width: '100%', minWidth: 0, gap: 8 }}><Text style={s.heading}>助理目录{snapshot ? ` · ${directories.reduce((n, item) => n + (item.snapshot?.dots.length ?? 0), 0)}` : ''}</Text>
                    {!snapshot ? <Text style={s.muted}>{workspaceError ? 'Dots 列表暂不可用' : '正在读取 Dots 列表…'}</Text> : !directories.some(item => item.snapshot?.dots.length) ? <Text style={[s.muted, { paddingVertical: 24 }]}>还没有 Dot，创建第一个助理开始交办。</Text>
                        : directories.map(({ source, snapshot: directory }) => directory?.dots.map(dot => <DotRow key={dot.id}
                            dot={dot} work={directory.workbench?.dots.find(row => row.id === dot.id)}
                            machineLabel={machineLabel} projects={directory.projectBindings?.[dot.id]}
                            disabled={opening === dot.sessionId} onOpen={() => void openDot(dot, undefined, source)}
                            onClone={!source && supportsCloneDot ? () => openClone(dot) : undefined}
                            onEdit={source ? undefined : () => openEdit(dot)} />))}
                </View>
                <View style={[s.attention, { width: compact ? '100%' : 280 }]}><Text style={s.heading}>需要你处理</Text>
                    {additional && additional.length > other.length && <Text style={s.muted}>仅汇总在线工作台的工作项。</Text>}
                    {unavailable && <Text accessibilityRole="alert" style={s.muted}>部分助理的工作项暂时无法读取，请进入对应对话核对或刷新重试。</Text>}
                    {!snapshot?.workbench ? <Text style={s.muted}>{snapshot ? '当前宿主尚未提供任务概览，请升级宿主后刷新。'
                        : workspaceError ? '工作进展暂不可用' : '正在读取工作进展…'}</Text>
                        : !attention.length ? !unavailable && <Text style={s.muted}>当前展示的工作项中没有待处理事项。</Text> : attention.map(task => <Pressable key={`${task.dot.sessionId}:${task.id}`} accessibilityRole="button"
                            accessibilityLabel={`查看 ${task.dot.name} 的工作：${task.title}`} disabled={opening === task.dot.sessionId} onPress={() => void openDot(task.dot, task.id, task.source)}
                            style={{ gap: 5, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: theme.colors.divider }}>
                            <Text style={{ color: theme.colors.text, lineHeight: 22 }}>{task.title}</Text><Text style={s.muted}>{task.dot.name} · {testloopWorkStatus(task)}</Text>
                        </Pressable>)}
                    {snapshot?.workbench && <Text style={[s.muted, { fontSize: 11 }]}>各 Dot 最多展示 5 项工作 · 更新于 {new Date(snapshot.workbench.asOf).toLocaleString()}</Text>}
                </View>
            </View>
        </ScrollView>
        {managingWorkspaces && active && <RNModal visible animationType="slide" onRequestClose={() => setManagingWorkspaces(false)}>
            <DotsWorkspacesPanel key={`${session.id}:${workspaceId}`} sessionId={session.id} workspaceId={workspaceId} onClose={() => setManagingWorkspaces(false)} />
        </RNModal>}
        {managingConnections && active && <DotsConnectionsPanel key={`${session.id}:${workspaceId}`} sessionId={session.id} workspaceId={workspaceId} onClose={() => setManagingConnections(false)} />}
        <RNModal visible={creating || editing !== null || cloning !== null} transparent animationType="fade" onRequestClose={() => { setCreating(false); closeEdit(); closeClone(); }}>
            <View style={{ flex: 1, backgroundColor: '#00000066', justifyContent: 'center', alignItems: 'center', padding: 18 }}>
                <ScrollView keyboardShouldPersistTaps="handled" style={{ width: '100%', maxWidth: 520, maxHeight: '90%', backgroundColor: theme.colors.surface, borderRadius: 18 }} contentContainerStyle={{ padding: 24, gap: 18 }}>
                    <Text accessibilityRole="header" style={s.heading}>{editing ? '管理 Dot' : cloning ? '复制 Dot' : '创建一个 Dot'}</Text>
                    <Text style={s.muted}>名称</Text><TextInput accessibilityLabel="Dot 名称" value={editing ? editName : cloning ? cloneName : name}
                        onChangeText={editing ? setEditName : cloning ? setCloneName : setName} maxLength={80} editable={!formPending} style={s.input} />
                    {(!editing || editing.settings || isLocalHost) && <>
                    {!editing && (claudeAvailable || agyAvailable) && <>
                        <Text style={s.muted}>对话后端</Text>
                        <View style={s.choiceField}><DotChoicePicker title="对话后端" value={agent} label={agentLabel} choices={agentChoices}
                            disabled={Boolean(formPending)} onSelect={value => selectAgent(value as DotConversationAgent)} /></View>
                    </>}
                    {!editing && !agyAvailable && !isLocalHost && snapshot?.hostedAgentBlocks?.agy === 'agy_hosted_acp_unverified' &&
                        <Text testID="dots-form-agy-hosted-block" style={s.muted}>AGY（Antigravity）主对话暂不可用。本机宿主尚未配置可用的 AGY ACP 主对话。派活执行器可单独选择。</Text>}
                    <Text style={s.muted}>
                        {editing
                            ? `Dot 对话：${activeAgent} · 当前轮次完成后应用`
                            : cloning
                                ? `Dot 对话：${activeAgent} · 复制创建后生效`
                                : followMachine
                                    ? 'Dot 对话：跟随本机当前模型配置 · 创建后生效'
                                    : `Dot 对话：${activeAgent} · 创建后生效`}
                    </Text>
                    <Text style={s.muted}>模型</Text>
                    <View style={s.choiceField}><DotChoicePicker title="对话模型" value={model} label={modelLabel} choices={modelChoices}
                        disabled={Boolean(formPending) || !modelChoices.length} onSelect={selectModel} /></View>
                    <Text style={s.muted}>推理强度</Text>
                    <View style={s.choiceField}><DotChoicePicker title="对话推理强度" value={effort} label={effortLabel} choices={effortChoices}
                        disabled={Boolean(formPending) || !effortChoices.length} onSelect={setEffort} /></View>
                    {activeAgent === 'codex' && !followMachine && <CodexSpeedPicker title="对话速度"
                        supported={!!selectedModel?.serviceTiers?.includes('priority')} value={speed}
                        disabled={Boolean(formPending)} onChange={setSpeed} />}
                    {!modelOptions.length && <Text style={s.muted}>{isLocalHost
                        ? '当前未读取到本机模型目录。已可用的本机 Codex 可直接使用，无需额外 API Key；如尚未连接模型，请从 Windows 本机配置控制台完成 Codex 登录或模型配置后刷新。'
                        : !preferences.value ? '正在等待账号模型设置。'
                        : nativeOptionsFor(activeAgent).length ? '账号可见选项与此宿主的模型、推理档位没有交集。请调整模型设置或选择其他后端。'
                        : '宿主尚未提供模型目录，请等待宿主启动后刷新。'}</Text>}
                    {editing?.settings && preferences.value && !modelOptions.some(option => option.code === editing.settings?.model
                        && option.thinkingLevels.includes(editing.settings.effort)) && <Text style={s.muted}>已保存的对话选择当前不可选。修改其他设置会保留原选择。</Text>}
                    </>}
                    {cloning ? (
                        <DotCloneSummaryCard sourceName={cloning.name} />
                    ) : <>
                    {editing && snapshot?.defaultMachines !== undefined ? !simple && (
                        <View testID="dots-form-unified-machine-entry" style={{ gap: 8, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.divider, backgroundColor: theme.colors.surfaceHigh }}>
                            <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>机器、默认派活与快捷目录</Text>
                            <Text style={s.muted}>
                                默认机器：{snapshot.defaultMachines[editing.id] ? machineLabel(snapshot.defaultMachines[editing.id]) : '未指定（按轮/自动）'}
                                {' · '}可用机器：{snapshot.allowedMachines?.[editing.id] ? `已选 ${snapshot.allowedMachines[editing.id].length} 台` : '全部可见机器'}
                                {' · '}快捷目录：{(snapshot.projectBindings?.[editing.id] ?? []).length} 个
                            </Text>
                            <Text style={s.muted}>常用机器启用、执行器范围、按机默认模型与快捷目录已集中到该 Dot 的「本 Dot → 执行机器与权限」，避免重复配置。</Text>
                            <Pressable
                                testID="dots-form-open-dot-machines"
                                accessibilityRole="button"
                                accessibilityLabel="前往本 Dot 配置执行机器与权限"
                                onPress={() => {
                                    const targetDot = editing;
                                    closeEdit();
                                    void openDot(targetDot);
                                }}
                                style={[s.button, { alignSelf: 'flex-start' }]}
                            >
                                <Text style={{ color: theme.colors.textLink, fontWeight: '600' }}>打开「{editing.name}」配置执行机器与权限</Text>
                            </Pressable>
                        </View>
                    ) : <>
                    {supportsProjectSelection && (creating || editing) && <DotProjectFields editor={projects} editing={!!editing} machineLabel={machineLabel}
                        localDotHost={isLocalHost}
                        saved={editing && snapshot?.projectBindings?.[editing.id] || undefined}
                        disabled={!active || !data.ready || Boolean(formPending)} />}
                    {!simple && editing && <DotDispatchDefaultsFields key={JSON.stringify([editing.id, target?.machineID, target?.connectionID])} value={dispatch} onChange={setDispatch}
                        legacy={!!editing.dispatchDefaults && !saved && !draft} legacyMulti={legacyMulti} changes={dispatchChanges}
                        projectMachines={projects.draft?.catalog.machines} projectsChanged={projects.changed}
                        projects={selectedProjects} invalidChanges={invalidChanges}
                        discardChange={id => setDispatchChanges(rows => rows.filter(row => row.machineID !== id))}
                        options={dispatchOptions} disabled={!data.ready || Boolean(formPending)} />}
                    </>}
                     <Text style={s.muted}>长期职责（仅用于本 Dot 的对话与任务安排）</Text>
                    <FormInstruction duty editing={!!editing} noteScope={noteScope} value={editing ? editInstruction : instruction}
                        onChangeText={editing ? setEditInstruction : setInstruction} disabled={!!formPending} />
                    {!simple && supportsWorkerInstruction && <>
                        <Text style={s.muted}>执行要求（可选，仅用于当前 Dot 派出的任务）</Text>
                        <FormInstruction editing={!!editing} noteScope={noteScope} value={workerInstructionInput}
                            onChangeText={editing ? setEditWorkerInstruction : setWorkerInstruction} disabled={!!formPending} />
                        <Text style={s.muted}>任务首次派发时附上，不改变权限或执行范围。留空保存即可清空。</Text>
                    </>}
                    {editing && !editVersion && <Text style={s.muted}>此宿主没有提供编辑版本。保存会同时提交名称和职责，请勿在多台设备同时修改。</Text>}
                    {editing ? <Text style={s.muted}>保存后从宿主同步完成的下一轮起使用新职责和模型设置。旧宿主调整长期职责时需停机维护。</Text>
                        : !supportsProjectSelection && <Text style={s.muted}>{legacyCreateNotice}</Text>}
                    {!simple && editing?.settings && <DotRestartControl key={editing.sessionId} workspaceId={workspaceId} dot={editing}
                        disabled={!data.ready || Boolean(formPending) || deleteConfirming} />}
                    {editing && supportsCloneDot && <Pressable
                        testID="dots-form-clone-entry"
                        accessibilityRole="button"
                        accessibilityLabel="复制此 Dot"
                        disabled={!data.ready || Boolean(formPending) || deleteConfirming}
                        onPress={() => openClone(editing)}
                        style={[s.button, { flexDirection: 'row', gap: 8, borderWidth: 1, borderColor: theme.colors.divider,
                            opacity: !data.ready || formPending || deleteConfirming ? 0.5 : 1 }]}
                    >
                        <Ionicons name="copy-outline" size={17} color={theme.colors.text} />
                        <Text style={{ color: theme.colors.text, fontWeight: '600' }}>复制此 Dot</Text>
                    </Pressable>}
                    {editing && <View style={{ gap: 10, paddingTop: 16, borderTopWidth: 1, borderTopColor: theme.colors.divider }}>
                        <Text style={s.heading}>危险操作</Text>
                        <Text style={s.muted}>删除会逻辑停用 Dot 并解除本地 REST/MCP 绑定；不会删除 Happy 会话、旧聊天或历史审计。</Text>
                        <Pressable accessibilityRole="button" accessibilityLabel="删除 Dot" disabled={!data.ready || Boolean(formPending) || deleteConfirming}
                            onPress={() => void deleteDot()} style={[s.button, { borderWidth: 1, borderColor: '#c43c32',
                                opacity: formPending || deleteConfirming ? 0.5 : 1 }]}>
                            <Text style={{ color: '#c43c32', fontWeight: '600' }}>{deleteConfirming ? '等待确认…' : '删除 Dot'}</Text>
                        </Pressable>
                    </View>}
                    </>}
                    {data.refreshing && <View style={s.row}><ActivityIndicator /><Text style={s.muted}>正在刷新{snapshot ? '，当前显示上次读取的内容' : ' Dots 列表'}…</Text></View>}
                    {formPending && <View style={{ gap: 10 }}>
                        <Text accessibilityLiveRegion="polite" style={s.muted}>{formPending.message}</Text>
                        <View style={s.row}>
                            <Pressable accessibilityRole="button" accessibilityLabel="核对编辑表单的回执" disabled={formPending.checking}
                                onPress={() => void data.checkReceipt(formPending.request.requestId)} style={s.button}><Text style={s.muted}>核对回执</Text></Pressable>
                            {formPending.canAbandon && <Pressable accessibilityRole="button" accessibilityLabel="放弃编辑表单的本地等待" disabled={formPending.checking}
                                onPress={() => void confirmAbandonPending(formPending.request.requestId, editing ? `更新「${editing.name}」` : cloning ? `复制「${cloning.name}」` : '创建 Dot')} style={s.button}><Text style={s.muted}>放弃等待</Text></Pressable>}
                        </View>
                    </View>}
                    {formError && <DotsErrorBanner message={formError} />}
                    {!editing && !cloning && (!name.trim() || !instruction.trim()) && (
                        <Text testID="dots-form-required-hint" style={[s.muted, { color: '#b45309' }]}>
                            请先填写必填项：{[...(!name.trim() ? ['名称'] : []), ...(!instruction.trim() ? ['长期职责'] : [])].join('、')}，填完即可点击「创建 Dot」。
                        </Text>
                    )}
                    <Pressable accessibilityRole="button" accessibilityLabel={editing ? '保存 Dot' : cloning ? '复制 Dot' : '创建 Dot'} disabled={!canSubmit} onPress={() => void saveForm()}
                        style={[s.button, { backgroundColor: '#6650b7', opacity: canSubmit ? 1 : 0.5 }]}><Text style={{ color: '#fff' }}>{editing ? '保存修改' : cloning ? '确认复制' : '创建 Dot'}</Text></Pressable>
                    <Pressable accessibilityRole="button" accessibilityLabel={editing ? '关闭编辑表单' : cloning ? '关闭复制表单' : '关闭创建表单'}
                        onPress={() => { setCreating(false); closeEdit(); closeClone(); }} style={s.button}><Text style={s.muted}>关闭</Text></Pressable>
                </ScrollView>
            </View>
        </RNModal>
    </View>;
}
