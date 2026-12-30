import { t } from '@/text';
import * as React from 'react';
import { CodexSpeedPicker } from './CodexSpeedPicker';
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { DirectoryPicker } from '@/components/DirectoryPicker';
import { PickerSheet, PickerSheetOption } from '@/components/PickerSheet';
import { DotChoicePicker } from './DotDispatchDefaultsFields';
import { dotExplicitPermissionLabel, dotPermissionModeLabel } from './dotPermissionLabels';
import { dotPanelColors } from './dotPanelColors';
import { directoryAccess, dotHostReadError } from '@/sync/dotHostRead';
import type { DotsWorkspaceCommandResult } from '@/sync/dotsWorkspaceCommand';
import type { DotDispatchConfig, DotDispatchMachineItem, ReadDotDispatchConfig } from '@/sync/dotsWorkspaceRead';
import { machineLabels } from '@/sync/machineLabel';
import { useAllMachines, useMachine } from '@/sync/storage';
import {
    dispatchModelEfforts, dispatchSupportsFast,
    dispatchModelLabel,
    dotProjectError,
    resolveDispatchCatalogModel,
    type DotAllowedAgentsChange,
    type DotDispatchValue,
    type DotMachineDispatchChange,
    type DotShortcutInput,
} from '@/sync/testloopDots';

const executorNames: Record<string, string> = {
    codex: 'Codex',
    claude: 'Claude Code',
    codebuddy: 'CodeBuddy',
    agy: 'Antigravity',
};
const executorLabel = (agent: string) => (Object.hasOwn(executorNames, agent) ? executorNames[agent] : agent);

export type UnifiedMachinesDispatchPayload = {
    defaultMachineID?: string | null;
    allowedMachines?: string[] | null;
    allowedAgentsChanges?: DotAllowedAgentsChange[];
    machineDispatchChanges?: DotMachineDispatchChange[];
    shortcuts?: DotShortcutInput[];
};

export type DotMachinesDispatchEditor = {
    scope: object;
    workspaceSessionId: string;
    blocked: boolean;
    editVersion: string;
    loadConfig: ReadDotDispatchConfig;
    save: (requestId: string, expectedEditVersion: string, payload: UnifiedMachinesDispatchPayload) => Promise<boolean>;
    resultFor: (requestId: string) => DotsWorkspaceCommandResult | undefined;
    checkReceipt: (requestId: string) => Promise<void>;
    onSavedConfig?: (config: DotDispatchConfig) => void;
    onOpenConnections?: () => void;
    onOpenAutomationSettings?: () => void;
    onOpenDispatchModelsSettings?: () => void;
};

type DraftState = {
    allowedMachines: string[] | null;
    defaultMachineID: string | null;
    allowedAgentsByMachine: Record<string, string[] | null>;
    dispatchByMachine: Record<string, DotDispatchValue>;
    shortcuts: DotShortcutInput[];
};

function initialDraftFromConfig(config: DotDispatchConfig): DraftState {
    const allowedAgentsByMachine: Record<string, string[] | null> = {};
    const dispatchByMachine: Record<string, DotDispatchValue> = {};
    for (const machine of config.machines) {
        allowedAgentsByMachine[machine.machineID] = machine.allowedAgents ? [...machine.allowedAgents] : null;
        dispatchByMachine[machine.machineID] = machine.defaultDispatch ? { ...machine.defaultDispatch } : null;
    }
    return {
        allowedMachines: config.allowedMachines ? [...config.allowedMachines] : null,
        defaultMachineID: config.defaultMachineID,
        allowedAgentsByMachine,
        dispatchByMachine,
        shortcuts: config.shortcuts.map(row => ({
            machineID: row.machineID,
            directory: row.directory,
            ...(row.alias ? { alias: row.alias } : {}),
        })),
    };
}

function sameStringArray(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.length === b.length && a.every((v, i) => v === b[i]);
}

function sameDispatchValue(a: DotDispatchValue | undefined, b: DotDispatchValue | undefined): boolean {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.speed === b.speed && a.agent === b.agent && (a.model ?? undefined) === (b.model ?? undefined)
        && (a.effort ?? undefined) === (b.effort ?? undefined)
        && (a.permissionMode ?? undefined) === (b.permissionMode ?? undefined);
}

function sameShortcuts(a: readonly DotShortcutInput[], b: readonly DotShortcutInput[]): boolean {
    return a.length === b.length && a.every((row, i) => (
        row.machineID === b[i]?.machineID
        && row.directory === b[i]?.directory
        && (row.alias ?? '') === (b[i]?.alias ?? '')
    ));
}

function effortLabel(value: string) {
    return value === 'xhigh' ? 'XHigh' : value.charAt(0).toUpperCase() + value.slice(1);
}

/** Effective permission modes for one machine/executor, narrowed by the Dot's existing scope. */
function effectiveAgentPermissions(machine: DotDispatchMachineItem, agentId: string): { modes: string[]; defaultMode?: string; known: boolean } {
    const filtered = machine.catalog?.agents.find(entry => entry.agent === agentId);
    if (filtered) {
        const modes = filtered.permissionModes ?? [];
        return { modes, defaultMode: filtered.defaultPermissionMode, known: filtered.permissionModes !== undefined || Boolean(filtered.defaultPermissionMode) };
    }
    const raw = machine.rawCatalog?.agents.find(entry => entry.agent === agentId);
    if (!raw) return { modes: [], known: false };
    const scope = machine.permissionModes?.[agentId];
    const rawModes = raw.permissionModes ?? [];
    if (!scope) return { modes: rawModes, defaultMode: raw.defaultPermissionMode, known: raw.permissionModes !== undefined || Boolean(raw.defaultPermissionMode) };
    const modes = rawModes.filter(mode => scope.includes(mode));
    if (raw.defaultPermissionMode && scope.includes(raw.defaultPermissionMode)) {
        return { modes, defaultMode: raw.defaultPermissionMode, known: true };
    }
    const fallback = ['read-only', 'default'].find(mode => modes.includes(mode));
    return fallback ? { modes, defaultMode: fallback, known: true } : { modes: [], known: true };
}

function agentHasEffectiveAccess(machine: DotDispatchMachineItem, agentId: string): boolean {
    const info = effectiveAgentPermissions(machine, agentId);
    return !info.known || info.modes.length > 0 || info.defaultMode !== undefined;
}

function blockerDescription(machine: DotDispatchMachineItem, enabled: boolean): { label: string; detail?: string } {
    if (!machine.online) {
        return {
            label: '离线 · 不可接单',
            detail: '目标机器当前离线或 happy-automation-worker 未连接；点名该机时会明确失败，不会静默改派其他机器。',
        };
    }
    if (machine.controlBlocker === 'DOT_EXECUTOR_NOT_ISOLATED') {
        const reasons: string[] = [];
        if (machine.access?.roots !== null && machine.access?.roots !== undefined) {
            reasons.push(`已限制到 ${machine.access.roots.length} 个目录`);
        }
        if (machine.access?.denied?.length) {
            reasons.push(`保留 ${machine.access.denied.length} 条目录撤销`);
        }
        return {
            label: '在线 · 派活受阻（目录隔离拦截）',
            detail: `该机器${reasons.length ? `（${reasons.join('、')}）` : ''}处于目录限制/撤销状态，当前执行器不支持目录隔离，已被服务端拒绝派活。`,
        };
    }
    if (machine.controlBlocker === 'WORKER_HOST_READ_UPGRADE_REQUIRED') {
        return {
            label: '在线 · 需升级机器端软件',
            detail: '请升级目标机器的 happy-automation-worker 后重试。',
        };
    }
    if (machine.controlBlocker === 'DOT_PROJECT_METHODS_UNAVAILABLE') {
        return {
            label: '在线 · 接单权限未就绪',
            detail: '请核对目标机器的接单方法与授权设置。',
        };
    }
    if (!enabled) {
        return {
            label: '在线 · 本 Dot 已停用',
            detail: '已从本 Dot 的执行机器列表中隐藏并拦截派活（不影响其他 Dot，也不改动目录权限或其他机器的网络/SSH 连通性）。可随时在此重新启用。',
        };
    }
    if (machine.taskBlocker === 'DOT_AGENT_NOT_ALLOWED') {
        return {
            label: '在线 · 未勾选可用执行器',
            detail: '本 Dot 在该机器未勾选任何可用执行器，请勾选至少一个执行器或恢复全部可用。',
        };
    }
    return { label: '在线 · 可接单' };
}

function MachineShortcutPicker({ machine, onSelect }: { machine: DotDispatchMachineItem; onSelect: (dir: string) => void }) {
    const storeMachine = useMachine(machine.machineID);
    const homeDir = storeMachine?.metadata?.homeDir ?? machine.directoryRoots?.[0] ?? machine.defaultDirectory;
    if (!machine.online || !homeDir) return null;
    return (
        <DirectoryPicker
            machineId={machine.machineID}
            machineKey={machine.machineID}
            machineName={machine.name}
            homeDir={homeDir}
            initialPath={machine.shortcuts[0]?.directory ?? homeDir}
            recentPaths={machine.shortcuts.map(s => ({ key: s.directory, name: s.alias ?? s.directory, description: s.directory }))}
            onSelectDirectory={onSelect}
            onSelectRecent={onSelect}
            onRequestCustomPath={() => {}}
        />
    );
}

export function DotMachinesAndDispatchPanel({
    dotId,
    editor,
    onUnsupported,
    onApplied,
}: {
    dotId: string;
    editor: DotMachinesDispatchEditor;
    onUnsupported?: () => void;
    onApplied?: () => void;
}) {
    const { theme } = useUnistyles();
    const { colors } = theme;
    const secondary = dotPanelColors(theme).secondary;
    const machineLabel = machineLabels(useAllMachines({ includeOffline: true }));

    const [config, setConfig] = React.useState<DotDispatchConfig | null>(null);
    const [draft, setDraft] = React.useState<DraftState | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [loadError, setLoadError] = React.useState<string | null>(null);
    const [probingMachine, setProbingMachine] = React.useState<string | null>(null);
    const [expandedMachines, setExpandedMachines] = React.useState<Record<string, boolean>>({});
    const [shortcutInputs, setShortcutInputs] = React.useState<Record<string, { directory: string; alias: string; error?: string }>>({});
    const [modelPickerMachine, setModelPickerMachine] = React.useState<string | null>(null);
    const [modelSearch, setModelSearch] = React.useState('');
    const [accessBusyMachine, setAccessBusyMachine] = React.useState<string | null>(null);
    const [accessNotice, setAccessNotice] = React.useState<string | null>(null);
    const [saveRequestId, setSaveRequestId] = React.useState<string | null>(null);
    const [saveError, setSaveError] = React.useState<string | null>(null);
    const [saveNotice, setSaveNotice] = React.useState<string | null>(null);

    const epochRef = React.useRef(0);
    const mountedRef = React.useRef(true);
    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            epochRef.current++;
        };
    }, []);

    const load = React.useCallback(async (probeMachineID?: string) => {
        const epoch = ++epochRef.current;
        if (probeMachineID) setProbingMachine(probeMachineID);
        else setLoading(true);
        setLoadError(null);
        try {
            const next = await editor.loadConfig(dotId, probeMachineID);
            if (!mountedRef.current || epoch !== epochRef.current) return;
            setConfig(prev => {
                if (probeMachineID && prev) {
                    const updated = next.machines.find(m => m.machineID === probeMachineID);
                    if (updated) {
                        return {
                            ...next,
                            machines: prev.machines.map(m => (m.machineID === probeMachineID ? updated : m)),
                        };
                    }
                }
                return next;
            });
            if (!probeMachineID) {
                setDraft(initialDraftFromConfig(next));
                setExpandedMachines(prev => {
                    if (Object.keys(prev).length > 0) return prev;
                    const first = next.machines.find(m => m.isDefault)?.machineID ?? next.machines[0]?.machineID;
                    return first ? { [first]: true } : {};
                });
            }
            editor.onSavedConfig?.(next);
        } catch (err) {
            if (!mountedRef.current || epoch !== epochRef.current) return;
            const message = err instanceof Error ? err.message : 'dots_dispatch_config_unconfirmed';
            if (message === 'dot_dispatch_config_unsupported') {
                onUnsupported?.();
                return;
            }
            setLoadError(dotProjectError(message) ?? `暂时无法读取执行机器与模型配置（${message}）。`);
        } finally {
            if (mountedRef.current && epoch === epochRef.current) {
                setLoading(false);
                setProbingMachine(null);
            }
        }
    }, [dotId, editor, onUnsupported]);

    React.useEffect(() => {
        void load();
    }, [dotId, editor.scope]);

    const saveResult = saveRequestId ? editor.resultFor(saveRequestId) : undefined;
    React.useEffect(() => {
        if (!saveRequestId || !saveResult) return;
        if (saveResult.status === 'applied') {
            setSaveRequestId(null);
            setSaveError(null);
            if (onApplied) { onApplied(); return; }
            setSaveNotice('已保存本 Dot 的执行机器与模型设置。');
            void load();
        } else if (saveResult.status === 'rejected') {
            setSaveRequestId(null);
            setSaveError(dotProjectError(saveResult.error ?? '') ?? `配置未保存（${saveResult.error ?? 'unknown'}），草稿已保留。`);
        }
    }, [saveRequestId, saveResult, load, onApplied]);

    const baseline = React.useMemo(() => (config ? initialDraftFromConfig(config) : null), [config]);

    const buildPayload = React.useCallback((): UnifiedMachinesDispatchPayload => {
        if (!config || !draft || !baseline) return {};
        const payload: UnifiedMachinesDispatchPayload = {};
        if (!sameStringArray(draft.allowedMachines, baseline.allowedMachines)) {
            payload.allowedMachines = draft.allowedMachines;
        }
        if (draft.defaultMachineID !== baseline.defaultMachineID) {
            payload.defaultMachineID = draft.defaultMachineID;
        }
        const agentsChanges: DotAllowedAgentsChange[] = [];
        const dispatchChanges: DotMachineDispatchChange[] = [];
        for (const m of config.machines) {
            const nextAgents = draft.allowedAgentsByMachine[m.machineID] ?? null;
            const prevAgents = baseline.allowedAgentsByMachine[m.machineID] ?? null;
            if (!sameStringArray(nextAgents, prevAgents)) {
                agentsChanges.push({ machineID: m.machineID, agents: nextAgents });
            }
            const nextDispatch = draft.dispatchByMachine[m.machineID] ?? null;
            const prevDispatch = baseline.dispatchByMachine[m.machineID] ?? null;
            if (!sameDispatchValue(nextDispatch, prevDispatch)) {
                dispatchChanges.push({ machineID: m.machineID, defaults: nextDispatch });
            }
        }
        if (agentsChanges.length) payload.allowedAgentsChanges = agentsChanges;
        if (dispatchChanges.length) payload.machineDispatchChanges = dispatchChanges;
        if (!sameShortcuts(draft.shortcuts, baseline.shortcuts)) {
            payload.shortcuts = draft.shortcuts;
        }
        return payload;
    }, [config, draft, baseline]);

    const pendingPayload = React.useMemo(() => buildPayload(), [buildPayload]);
    const isDirty = Object.keys(pendingPayload).length > 0;
    const busy = Boolean(editor.blocked || saveRequestId || loading);

    const toggleMachineEnabled = (machineID: string, nextEnabled: boolean) => {
        if (!config || !draft) return;
        setSaveError(null);
        setSaveNotice(null);
        const allIds = config.machines.map(m => m.machineID);
        const currentSet = new Set(draft.allowedMachines ?? allIds);
        if (nextEnabled) currentSet.add(machineID);
        else currentSet.delete(machineID);
        const ordered = allIds.filter(id => currentSet.has(id));
        const nextAllowed = ordered.length === allIds.length && draft.allowedMachines === null ? null : ordered;
        const nextDefault = !nextEnabled && draft.defaultMachineID === machineID ? null : draft.defaultMachineID;
        setDraft({
            ...draft,
            allowedMachines: nextAllowed,
            defaultMachineID: nextDefault,
        });
    };

    const setDefaultMachine = (machineID: string | null) => {
        if (!draft) return;
        setSaveError(null);
        setSaveNotice(null);
        setDraft({ ...draft, defaultMachineID: machineID });
    };

    const toggleMachineAgent = (machine: DotDispatchMachineItem, agentId: string) => {
        if (!draft || !machine.rawCatalog?.agents.length) return;
        setSaveError(null);
        setSaveNotice(null);
        const rawIds = machine.rawCatalog.agents.map(a => a.agent);
        const current = draft.allowedAgentsByMachine[machine.machineID];
        const set = new Set(current ?? rawIds);
        if (set.has(agentId)) set.delete(agentId);
        else set.add(agentId);
        // A temporarily offline executor must not disappear from another edited scope.
        const normalized = [...set];
        const currentDefault = draft.dispatchByMachine[machine.machineID];
        const nextDefault = currentDefault && normalized !== null && !normalized.includes(currentDefault.agent)
            ? null
            : currentDefault;
        setDraft({
            ...draft,
            allowedAgentsByMachine: { ...draft.allowedAgentsByMachine, [machine.machineID]: normalized },
            dispatchByMachine: { ...draft.dispatchByMachine, [machine.machineID]: nextDefault },
        });
    };

    const resetMachineAgents = (machineID: string) => {
        if (!draft) return;
        setSaveError(null);
        setSaveNotice(null);
        setDraft({
            ...draft,
            allowedAgentsByMachine: { ...draft.allowedAgentsByMachine, [machineID]: null },
        });
    };

    const updateMachineDispatch = (machineID: string, value: DotDispatchValue) => {
        if (!draft) return;
        setSaveError(null);
        setSaveNotice(null);
        setDraft({
            ...draft,
            dispatchByMachine: { ...draft.dispatchByMachine, [machineID]: value },
        });
    };

    const addShortcut = (machineID: string, rawPath?: string) => {
        if (!draft) return;
        const form = shortcutInputs[machineID] ?? { directory: '', alias: '' };
        const dir = (rawPath ?? form.directory).trim();
        const isPosix = dir.startsWith('/') && dir.length >= 2 && !dir.includes('\\');
        const isWindows = /^[A-Za-z]:\\/.test(dir) && dir.length > 3;
        if (!isPosix && !isWindows) {
            setShortcutInputs(prev => ({ ...prev, [machineID]: { ...form, error: '请输入有效的绝对路径（如 /home/dev/code/app 或 C:\\code\\app）。' } }));
            return;
        }
        if (draft.shortcuts.length >= 16) {
            setShortcutInputs(prev => ({ ...prev, [machineID]: { ...form, error: '每个 Dot 最多保存 16 个快捷目录。' } }));
            return;
        }
        const normalized = dir.length > 3 ? dir.replace(/[\\/]+$/, '') : dir;
        if (draft.shortcuts.some(s => s.machineID === machineID && s.directory === normalized)) {
            setShortcutInputs(prev => ({ ...prev, [machineID]: { directory: '', alias: '' } }));
            return;
        }
        const alias = form.alias.trim();
        setSaveError(null);
        setSaveNotice(null);
        setDraft({
            ...draft,
            shortcuts: [...draft.shortcuts, { machineID, directory: normalized, ...(alias ? { alias } : {}) }],
        });
        setShortcutInputs(prev => ({ ...prev, [machineID]: { directory: '', alias: '' } }));
    };

    const removeShortcut = (machineID: string, directory: string) => {
        if (!draft) return;
        setSaveError(null);
        setSaveNotice(null);
        setDraft({
            ...draft,
            shortcuts: draft.shortcuts.filter(s => !(s.machineID === machineID && s.directory === directory)),
        });
    };

    const handleResolveAccess = async (machine: DotDispatchMachineItem, roots: string[] | null, restoreDirectory?: string) => {
        if (!machine.access) return;
        setAccessBusyMachine(machine.machineID);
        setAccessNotice(null);
        setSaveError(null);
        try {
            await directoryAccess(editor.workspaceSessionId, {
                action: 'set-access',
                dotId,
                machineID: machine.machineID,
                revision: machine.access.revision,
                roots,
                ...(restoreDirectory ? { restoreDirectory } : {}),
            });
            setAccessNotice(restoreDirectory
                ? `已恢复目录 ${restoreDirectory} 的访问。`
                : '已解除该机器的目录限制，恢复沿用本机默认权限。');
            await load();
        } catch (err) {
            setSaveError(dotHostReadError(err));
        } finally {
            setAccessBusyMachine(null);
        }
    };

    const handleSave = async () => {
        if (!config || !isDirty || busy) return;
        const requestId = randomUUID();
        setSaveRequestId(requestId);
        setSaveError(null);
        setSaveNotice(null);
        try {
            const ok = await editor.save(requestId, config.editVersion || editor.editVersion, pendingPayload);
            if (!ok) {
                setSaveRequestId(null);
                setSaveError('未能提交配置保存，草稿已保留，请重试。');
            }
        } catch {
            setSaveRequestId(null);
            setSaveError('提交配置保存失败，草稿已保留，请重试。');
        }
    };

    const muted = { color: secondary, fontSize: 13, lineHeight: 20 };
    const body = { color: colors.text, fontSize: 14, lineHeight: 21 };
    const heading = { color: colors.text, fontSize: 17, fontWeight: '600' as const };
    const chipButton = (label: string, onPress: () => void, options?: { key?: string; selected?: boolean; disabled?: boolean; primary?: boolean; testID?: string }) => (
        <Pressable
            key={options?.key}
            testID={options?.testID}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={{ selected: options?.selected, disabled: options?.disabled }}
            disabled={options?.disabled}
            onPress={onPress}
            style={[
                styles.chip,
                {
                    borderColor: options?.selected || options?.primary ? colors.textLink : colors.divider,
                    backgroundColor: options?.primary ? colors.surfaceSelected : options?.selected ? colors.surfaceHigh : colors.surface,
                    opacity: options?.disabled ? 0.5 : 1,
                },
            ]}
        >
            <Text style={{ color: options?.selected || options?.primary ? colors.textLink : colors.text, fontSize: 13, fontWeight: options?.selected || options?.primary ? '600' : '400' }}>
                {label}
            </Text>
        </Pressable>
    );

    const enabledMachines = React.useMemo(() => {
        if (!config || !draft) return [];
        return config.machines.filter(m => draft.allowedMachines === null || draft.allowedMachines.includes(m.machineID));
    }, [config, draft]);

    const activeModelMachine = modelPickerMachine ? config?.machines.find(m => m.machineID === modelPickerMachine) : undefined;
    const activeModelDraft = activeModelMachine && draft ? draft.dispatchByMachine[activeModelMachine.machineID] : null;
    const activeModelCatalog = activeModelMachine?.rawCatalog;
    const activeAllowedForModal = activeModelMachine && draft ? draft.allowedAgentsByMachine[activeModelMachine.machineID] : null;
    const activeAgentsForModal = (activeModelCatalog?.agents ?? []).filter(a => !activeAllowedForModal || activeAllowedForModal.includes(a.agent));
    const activeSelectedAgent = activeAgentsForModal.find(a => a.agent === (activeModelDraft?.agent ?? activeModelCatalog?.defaultAgent)) ?? activeAgentsForModal[0];
    const resolvedActiveModel = activeSelectedAgent && activeModelDraft?.model
        ? resolveDispatchCatalogModel(activeSelectedAgent, activeModelDraft.model)
        : undefined;
    const activeSelectedModelKey = resolvedActiveModel?.status === 'matched' ? resolvedActiveModel.model : activeModelDraft?.model;
    const searchQuery = modelSearch.trim().toLowerCase();
    const filteredModels = (activeSelectedAgent?.models ?? []).filter(m => {
        if (!searchQuery) return true;
        const label = dispatchModelLabel(activeSelectedAgent, m).toLowerCase();
        return m.toLowerCase().includes(searchQuery) || label.includes(searchQuery);
    });

    return (
        <View testID="dot-machines-dispatch-panel" style={{ gap: 12, paddingTop: 16, borderTopWidth: 1, borderTopColor: colors.divider }}>
            <View style={styles.rowBetween}>
                <Text accessibilityRole="header" style={heading}>执行机器与模型</Text>
                <Pressable
                    testID="dot-machines-refresh"
                    accessibilityRole="button"
                    accessibilityLabel="刷新执行机器与模型"
                    disabled={loading || Boolean(probingMachine)}
                    onPress={() => void load()}
                    style={styles.linkBtn}
                >
                    <Text style={{ color: colors.textLink, fontSize: 13 }}>{loading ? '刷新中…' : '刷新'}</Text>
                </Pressable>
            </View>
            <Text style={muted}>
                直接展示账号下可见机器；机器与 执行器范围均为可选，不限制时沿用原权限且各 Dot 互不影响。快捷目录仅用于定位，增删不会改变目录权限。
            </Text>

            {loading && !config && (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 }}>
                    <ActivityIndicator size="small" />
                    <Text style={muted}>正在读取账号机器与接单状态…</Text>
                </View>
            )}

            {loadError && (
                <View style={{ gap: 8, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.divider, backgroundColor: colors.surfaceHigh }}>
                    <Text accessibilityRole="alert" style={{ color: colors.textDestructive, fontSize: 13, lineHeight: 20 }}>{loadError}</Text>
                    {chipButton('重试读取', () => void load())}
                </View>
            )}

            {config && draft && (
                <>
                    <View style={[styles.summaryBox, { borderColor: colors.divider, backgroundColor: colors.surfaceHigh }]}>
                        <View style={styles.rowBetween}>
                            <Text style={{ color: colors.text, fontSize: 14, fontWeight: '600' }}>默认执行机器（可选）</Text>
                            {draft.allowedMachines !== null && (
                                <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel="恢复允许全部可见机器"
                                    disabled={busy}
                                    onPress={() => setDraft({ ...draft, allowedMachines: null })}
                                    style={styles.linkBtn}
                                >
                                    <Text style={{ color: colors.textLink, fontSize: 12 }}>允许全部机器</Text>
                                </Pressable>
                            )}
                        </View>
                        <Text style={muted}>
                            不指定时由本轮消息或输入框单次选择决定；指定后未点名机器时优先派往默认机（离线或停用时直接报错，不偷偷换机）。
                        </Text>
                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                            {chipButton('不指定（自动/按轮）', () => setDefaultMachine(null), {
                                selected: draft.defaultMachineID === null,
                                disabled: busy,
                                testID: 'dot-default-machine-none',
                            })}
                            {enabledMachines.map(m => chipButton(
                                `${machineLabel(m.machineID, m.name)}${m.isController ? ' [主控]' : ''}`,
                                () => setDefaultMachine(m.machineID),
                                {
                                    key: m.machineID,
                                    selected: draft.defaultMachineID === m.machineID,
                                    disabled: busy,
                                    testID: `dot-default-machine-${m.machineID}`,
                                },
                            ))}
                        </View>
                    </View>

                    {config.machines.length === 0 && (
                        <View style={[styles.card, { borderColor: colors.divider }]}>
                            <Text style={muted}>当前账号下还没有可见的 Happy 机器。请在目标机器启动 happy-automation-worker 后点右上角刷新。</Text>
                            {editor.onOpenAutomationSettings && chipButton('打开自动化设置', editor.onOpenAutomationSettings)}
                        </View>
                    )}

                    {config.machines.map(machine => {
                        const enabled = draft.allowedMachines === null || draft.allowedMachines.includes(machine.machineID);
                        const isDefault = draft.defaultMachineID === machine.machineID;
                        const expanded = Boolean(expandedMachines[machine.machineID]);
                        const allowedAgents = draft.allowedAgentsByMachine[machine.machineID] ?? null;
                        const machineDefault = draft.dispatchByMachine[machine.machineID] ?? null;
                        const machineShortcuts = draft.shortcuts.filter(s => s.machineID === machine.machineID);
                        const effectiveMachine: DotDispatchMachineItem = {
                            ...machine,
                            taskBlocker: !machine.online ? 'WORKER_UNAVAILABLE'
                                : machine.controlBlocker ? machine.controlBlocker
                                    : !enabled ? 'DOT_MACHINE_NOT_ALLOWED'
                                        : allowedAgents && allowedAgents.length === 0 ? 'DOT_AGENT_NOT_ALLOWED'
                                            : null,
                        };
                        const statusInfo = blockerDescription(effectiveMachine, enabled);
                        const rawAgents = machine.rawCatalog?.agents ?? [];
                        const usableAgents = rawAgents.filter(a => (allowedAgents === null || allowedAgents.includes(a.agent))
                            && agentHasEffectiveAccess(machine, a.agent));
                        const selectedAgentEntry = usableAgents.find(a => a.agent === (machineDefault?.agent ?? machine.rawCatalog?.defaultAgent)) ?? usableAgents[0];
                        const reasoning = dispatchModelEfforts(machine.catalog ?? machine.rawCatalog, selectedAgentEntry, machineDefault?.model);
                        const permissionInfo = selectedAgentEntry ? effectiveAgentPermissions(machine, selectedAgentEntry.agent) : { modes: [], known: false };
                        const permissionKeys = [...new Set([
                            ...permissionInfo.modes,
                            ...(permissionInfo.defaultMode ? [permissionInfo.defaultMode] : []),
                        ])];
                        const inheritPermissionLabel = t('workspaces.usePermission');
                        const defaultAgent = machine.rawCatalog?.defaultAgent;
                        const displayedAgent = machineDefault?.agent ?? defaultAgent;
                        const matchesAgent = selectedAgentEntry && selectedAgentEntry.agent === displayedAgent;
                        const defaultModel = matchesAgent && dispatchModelLabel(selectedAgentEntry, selectedAgentEntry.defaultModel);
                        const defaultEffort = matchesAgent && reasoning.defaultEffort;
                        const fixed = machine.rawCatalog?.fixedAgent;
                        const summary = [
                            displayedAgent && executorLabel(displayedAgent),
                            machineDefault?.model ? dispatchModelLabel(matchesAgent ? selectedAgentEntry : undefined, machineDefault.model)
                                : fixed ? defaultModel : t('workspaces.useModel'),
                            machineDefault?.effort ? '强度 ' + effortLabel(machineDefault.effort)
                                : fixed ? defaultEffort : machineDefault?.model ? '强度自动选择' : undefined,
                        ].filter(Boolean).join(' · ') || t('workspaces.unavailableDefault');
                        const savedPermission = machineDefault?.permissionMode;
                        const savedPermissionLabel = savedPermission && selectedAgentEntry
                            ? dotExplicitPermissionLabel(selectedAgentEntry.agent, savedPermission)
                            : savedPermission;
                        const permissionKnown = permissionInfo.known || permissionKeys.length > 0;
                        const permissionInvalid = Boolean(savedPermission) && (!permissionKnown
                            || !permissionKeys.includes(savedPermission!) && permissionInfo.defaultMode !== savedPermission);
                        const shortcutInput = shortcutInputs[machine.machineID] ?? { directory: '', alias: '' };
                        const displayName = machineLabel(machine.machineID, machine.name);

                        return (
                            <View
                                key={machine.machineID}
                                testID={`dot-machine-card-${machine.machineID}`}
                                style={[
                                    styles.card,
                                    {
                                        borderColor: isDefault ? colors.textLink : colors.divider,
                                        backgroundColor: colors.surface,
                                        opacity: enabled ? 1 : 0.85,
                                    },
                                ]}
                            >
                                <View style={styles.rowBetween}>
                                    <View style={{ flexGrow: 1, flexBasis: 160, minWidth: 0, gap: 4 }}>
                                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                                            <Text style={{ color: colors.text, fontSize: 15, fontWeight: '600', flexShrink: 1 }}>
                                                {displayName}
                                            </Text>
                                            {machine.isController && (
                                                <View style={[styles.badge, { backgroundColor: colors.surfaceSelected }]}>
                                                    <Text style={{ color: colors.textLink, fontSize: 11, fontWeight: '600' }}>主控机</Text>
                                                </View>
                                            )}
                                            {isDefault && (
                                                <View style={[styles.badge, { backgroundColor: colors.surfaceHigh }]}>
                                                    <Text style={{ color: colors.text, fontSize: 11, fontWeight: '600' }}>默认</Text>
                                                </View>
                                            )}
                                        </View>
                                        <Text
                                            style={{
                                                color: effectiveMachine.taskBlocker ? colors.textDestructive : secondary,
                                                fontSize: 12,
                                                lineHeight: 18,
                                            }}
                                        >
                                            {statusInfo.label}
                                        </Text>
                                    </View>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                                        <Text style={{ color: secondary, fontSize: 12 }}>{enabled ? '已启用' : '已停用'}</Text>
                                        <Switch
                                            testID={`dot-machine-toggle-${machine.machineID}`}
                                            accessibilityLabel={`启用机器 ${displayName}`}
                                            value={enabled}
                                            disabled={busy}
                                            onValueChange={val => toggleMachineEnabled(machine.machineID, val)}
                                        />
                                    </View>
                                </View>

                                <Text style={muted}>
                                    {t('workspaces.usesDefault')}{summary}
                                </Text>
                                <Text style={muted}>
                                    快捷目录：{machineShortcuts.length} 个
                                    {allowedAgents !== null ? ` · 已勾选 ${allowedAgents.length} 个执行器` : ''}
                                </Text>

                                {statusInfo.detail && (
                                    <View style={[styles.alertBox, { borderColor: colors.divider, backgroundColor: colors.surfaceHigh }]}>
                                        <Text style={{ color: effectiveMachine.taskBlocker ? colors.textDestructive : secondary, fontSize: 12, lineHeight: 19 }}>
                                            {statusInfo.detail}
                                        </Text>
                                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                            {machine.controlBlocker === 'DOT_EXECUTOR_NOT_ISOLATED' && machine.access?.roots !== null && machine.access?.roots !== undefined && (
                                                chipButton(
                                                    accessBusyMachine === machine.machineID ? '解除中…' : '解除目录限制',
                                                    () => void handleResolveAccess(machine, null),
                                                    { disabled: busy || accessBusyMachine === machine.machineID, primary: true, testID: `dot-machine-unrestrict-${machine.machineID}` },
                                                )
                                            )}
                                            {machine.controlBlocker === 'DOT_EXECUTOR_NOT_ISOLATED' && machine.access?.denied?.map(dir => (
                                                <React.Fragment key={dir}>
                                                    {chipButton(
                                                        `恢复撤销目录 ${dir}`,
                                                        () => void handleResolveAccess(machine, machine.access!.roots, dir),
                                                        { disabled: busy || accessBusyMachine === machine.machineID, testID: `dot-machine-restore-denied-${machine.machineID}` },
                                                    )}
                                                </React.Fragment>
                                            ))}
                                            {!machine.online && chipButton('重新检测状态', () => void load(machine.machineID), { disabled: busy || probingMachine === machine.machineID })}
                                            {!machine.online && editor.onOpenAutomationSettings && chipButton('检查自动化设置', editor.onOpenAutomationSettings)}
                                            {machine.controlBlocker && editor.onOpenConnections && chipButton('高级目录与连接管理', editor.onOpenConnections)}
                                        </View>
                                    </View>
                                )}

                                <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                    <Pressable
                                        testID={`dot-machine-expand-${machine.machineID}`}
                                        accessibilityRole="button"
                                        accessibilityLabel={`${expanded ? '收起' : '展开'} ${displayName} 详细配置`}
                                        accessibilityState={{ expanded }}
                                        onPress={() => setExpandedMachines(prev => ({ ...prev, [machine.machineID]: !prev[machine.machineID] }))}
                                        style={styles.linkBtn}
                                    >
                                        <Text style={{ color: colors.textLink, fontSize: 13, fontWeight: '600' }}>
                                            {expanded ? '收起详细配置 ▲' : '展开执行器、默认值与快捷目录 ▼'}
                                        </Text>
                                    </Pressable>
                                    {enabled && !isDefault && chipButton('设为默认机', () => setDefaultMachine(machine.machineID), { disabled: busy })}
                                </View>

                                {expanded && (
                                    <View style={{ gap: 12, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.divider }}>
                                        {machine.isController && (
                                            <View style={[styles.hintBox, { backgroundColor: colors.surfaceHigh }]}>
                                                <Text style={{ color: colors.text, fontSize: 12, fontWeight: '600' }}>主控机运维说明</Text>
                                                <Text style={{ color: secondary, fontSize: 12, lineHeight: 18 }}>
                                                    主控机本地执行器可在指定运维目录使用本机已有 SSH 授权部署私有环境（远端无需 Happy）；SSH 目标与 Happy 执行机授权互不推导。
                                                </Text>
                                            </View>
                                        )}

                                        {/* Section A: Optional Agent subset */}
                                        <View style={{ gap: 6 }}>
                                            <View style={styles.rowBetween}>
                                                <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600' }}>
                                                    {t('workspaces.availableAgents')}
                                                </Text>
                                                {allowedAgents !== null && (
                                                    <Pressable
                                                        accessibilityRole="button"
                                                        accessibilityLabel={`恢复 ${displayName} 全部可用执行器`}
                                                        disabled={busy}
                                                        onPress={() => resetMachineAgents(machine.machineID)}
                                                        style={styles.linkBtn}
                                                    >
                                                        <Text style={{ color: colors.textLink, fontSize: 12 }}>{t('workspaces.allAgents')}</Text>
                                                    </Pressable>
                                                )}
                                            </View>
                                            {rawAgents.length > 0 ? (
                                                <>
                                                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                                        {rawAgents.map(a => {
                                                            const checked = allowedAgents === null || allowedAgents.includes(a.agent);
                                                            return chipButton(
                                                                `${checked ? '✓ ' : ''}${executorLabel(a.agent)}`,
                                                                () => toggleMachineAgent(machine, a.agent),
                                                                {
                                                                    key: a.agent,
                                                                    selected: checked,
                                                                    disabled: busy || !enabled,
                                                                    testID: `dot-machine-agent-${machine.machineID}-${a.agent}`,
                                                                },
                                                            );
                                                        })}
                                                    </View>
                                                    <Text style={muted}>
                                                        {allowedAgents === null
                                                            ? t('workspaces.allAgentsHint')
                                                            : `仅允许本 Dot 在此机使用：${allowedAgents.length ? allowedAgents.map(executorLabel).join('、') : '无（将无法派活）'}。`}
                                                    </Text>
                                                </>
                                            ) : (
                                                <View style={{ gap: 6 }}>
                                                    <Text style={muted}>
                                                        {machine.catalogUnavailable === 'offline'
                                                            ? '机器离线，上线后可读取本机已授权执行器与模型列表。'
                                                            : machine.catalogUnavailable === 'blocked'
                                                                ? '机器当前受目录隔离阻塞，解除后可读取执行器与模型列表。'
                                                                : '尚未读取到此机的可用执行器列表。'}
                                                    </Text>
                                                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                                        {machine.online && !machine.controlBlocker && chipButton(
                                                            probingMachine === machine.machineID ? '探测中…' : '探测本机执行器目录',
                                                            () => void load(machine.machineID),
                                                            { disabled: busy || probingMachine === machine.machineID },
                                                        )}
                                                        {editor.onOpenDispatchModelsSettings && chipButton('账号模型可见性', editor.onOpenDispatchModelsSettings)}
                                                    </View>
                                                </View>
                                            )}
                                        </View>

                                        {/* Section B: Per-machine default Agent / Model / Effort */}
                                        <View style={{ gap: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.divider }}>
                                            <View style={styles.rowBetween}>
                                                <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600' }}>{t('workspaces.dispatchSettings')}</Text>
                                                {machineDefault && (
                                                    <Pressable
                                                        testID={`dot-machine-reset-default-${machine.machineID}`}
                                                        accessibilityRole="button"
                                                        accessibilityLabel={`${displayName} ${t('workspaces.restoreMachine')}`}
                                                        disabled={busy}
                                                        onPress={() => updateMachineDispatch(machine.machineID, null)}
                                                        style={styles.linkBtn}
                                                    >
                                                        <Text style={{ color: colors.textLink, fontSize: 12 }}>{t('workspaces.restoreMachine')}</Text>
                                                    </Pressable>
                                                )}
                                            </View>

                                            {usableAgents.length > 0 && !machine.rawCatalog?.fixedAgent ? (
                                                <>
                                                    <Text style={muted}>{t('workspaces.dispatchAutoHint')}</Text>
                                                    <Text style={muted}>{t('workspaces.defaultAgent')}</Text>
                                                    <View style={[styles.field, { borderColor: colors.divider }]}>
                                                        <DotChoicePicker
                                                            title={t('workspaces.defaultAgent')}
                                                            source={displayName}
                                                            value={machineDefault?.agent ?? ''}
                                                            label={machineDefault?.agent
                                                                ? executorLabel(machineDefault.agent)
                                                                : t('workspaces.useAgent')}
                                                            choices={[
                                                                { key: '', label: t('workspaces.useAgent') },
                                                                ...usableAgents.map(a => ({ key: a.agent, label: executorLabel(a.agent) })),
                                                            ]}
                                                            disabled={busy || !enabled}
                                                            onSelect={agentKey => {
                                                                if (!agentKey) updateMachineDispatch(machine.machineID, null);
                                                                else if (agentKey !== machineDefault?.agent) updateMachineDispatch(machine.machineID, { agent: agentKey });
                                                            }}
                                                        />
                                                    </View>
                                                    {!machineDefault && defaultAgent ? (
                                                        <Text style={muted}>{t('workspaces.currentDefault')}{executorLabel(defaultAgent)}</Text>
                                                    ) : null}

                                                    {selectedAgentEntry && (
                                                        <>
                                                            <Text style={muted}>{t('workspaces.defaultModel')}{machineDefault?.model ? ' · ' + t('workspaces.dispatchPicked') : ''}</Text>
                                                            <Pressable
                                                                testID={`dot-machine-model-btn-${machine.machineID}`}
                                                                accessibilityRole="button"
                                                                accessibilityLabel={`${displayName} ${t('workspaces.defaultModel')}`}
                                                                disabled={busy || !enabled || selectedAgentEntry.models.length === 0}
                                                                onPress={() => {
                                                                    setModelSearch('');
                                                                    setModelPickerMachine(machine.machineID);
                                                                }}
                                                                style={[styles.field, styles.pickerRow, { borderColor: colors.divider, opacity: busy || !enabled ? 0.5 : 1 }]}
                                                            >
                                                                <Text style={[body, { flex: 1 }]}>
                                                                    {machineDefault?.model
                                                                        ? dispatchModelLabel(selectedAgentEntry, machineDefault.model)
                                                                        : t('workspaces.useModel')}
                                                                </Text>
                                                                <Text style={muted}>选择 ▾</Text>
                                                            </Pressable>
                                                            {!machineDefault?.model && defaultModel ? (
                                                                <Text style={muted}>{t('workspaces.dispatchFallback')}{defaultModel}</Text>
                                                            ) : null}
                                                            {machineDefault?.model && resolveDispatchCatalogModel(selectedAgentEntry, machineDefault.model).status !== 'matched' && (
                                                                <Text accessibilityRole="alert" style={{ color: colors.textDestructive, fontSize: 12, lineHeight: 18 }}>
                                                                    已保存的默认模型「{machineDefault.model}」当前不在该机可用目录中（或无法唯一映射），派活会停止并提示修改；请重新选择可用模型或恢复机器默认设置。
                                                                </Text>
                                                            )}

                                                            <Text style={muted}>{t('workspaces.defaultEffort')}{machineDefault?.effort ? ' · ' + t('workspaces.dispatchPicked') : ''}</Text>
                                                            <View style={[styles.field, { borderColor: colors.divider }]}>
                                                                <DotChoicePicker
                                                                    title={t('workspaces.defaultEffort')}
                                                                    source={displayName}
                                                                    value={machineDefault?.effort ?? ''}
                                                                    label={machineDefault?.effort ? effortLabel(machineDefault.effort) : t('workspaces.useEffort')}
                                                                    choices={[
                                                                        { key: '', label: t('workspaces.useEffort') },
                                                                        ...reasoning.values.map(val => ({ key: val, label: effortLabel(val) })),
                                                                    ]}
                                                                    disabled={busy || !enabled || (!reasoning.values.length && !machineDefault?.effort)}
                                                                    onSelect={effortKey => {
                                                                        if (!effortKey && !machineDefault?.model && !machineDefault?.agent && !machineDefault?.permissionMode) {
                                                                            updateMachineDispatch(machine.machineID, null);
                                                                        } else {
                                                                            updateMachineDispatch(machine.machineID, {
                                                                                agent: machineDefault?.agent ?? selectedAgentEntry.agent,
                                                                                ...(machineDefault?.model ? { model: machineDefault.model } : {}),
                                                                                ...(effortKey ? { effort: effortKey } : {}),
                                                                                ...(machineDefault?.speed ? { speed: machineDefault.speed } : {}),
                                                                                ...(machineDefault?.permissionMode ? { permissionMode: machineDefault.permissionMode } : {}),
                                                                            });
                                                                        }
                                                                    }}
                                                                />
                                                            </View>
                                                            {!machineDefault?.effort && defaultEffort ? (
                                                                <Text style={muted}>{t('workspaces.dispatchFallback')}{effortLabel(defaultEffort)}</Text>
                                                            ) : null}

                                                            <CodexSpeedPicker title="默认派活速度" disabled={busy || !enabled}
                                                                supported={dispatchSupportsFast(selectedAgentEntry, machineDefault?.model)}
                                                                value={machineDefault?.speed}
                                                                onChange={speed => updateMachineDispatch(machine.machineID, {
                                                                    ...machineDefault, agent: selectedAgentEntry.agent, speed,
                                                                })} />
                                                            <Text style={muted}>默认权限</Text>
                                                            <View style={[styles.field, { borderColor: colors.divider }]}>
                                                                <DotChoicePicker
                                                                    title="默认权限"
                                                                    source={displayName}
                                                                    value={savedPermission ?? ''}
                                                                    label={savedPermission
                                                                        ? (permissionInvalid ? `已失效 · ${savedPermissionLabel}` : savedPermissionLabel!)
                                                                        : inheritPermissionLabel}
                                                                    choices={[
                                                                        { key: '', label: inheritPermissionLabel },
                                                                        ...permissionKeys.map(key => ({ key, label: dotExplicitPermissionLabel(selectedAgentEntry.agent, key) })),
                                                                    ]}
                                                                    disabled={busy || !enabled || (!permissionKeys.length && !savedPermission)}
                                                                    invalid={permissionInvalid}
                                                                    onSelect={permissionKey => {
                                                                        if (!permissionKey) {
                                                                            if (!machineDefault) return;
                                                                            const { permissionMode: _permissionMode, ...rest } = machineDefault;
                                                                            updateMachineDispatch(machine.machineID, rest);
                                                                        } else {
                                                                            updateMachineDispatch(machine.machineID, {
                                                                                agent: machineDefault?.agent ?? selectedAgentEntry.agent,
                                                                                ...(machineDefault?.model ? { model: machineDefault.model } : {}),
                                                                                ...(machineDefault?.effort ? { effort: machineDefault.effort } : {}),
                                                                                ...(machineDefault?.speed ? { speed: machineDefault.speed } : {}),
                                                                                permissionMode: permissionKey,
                                                                            });
                                                                        }
                                                                    }}
                                                                />
                                                            </View>
                                                            {permissionInvalid && (
                                                                <Text accessibilityRole="alert" testID={`dot-machine-permission-invalid-${machine.machineID}`}
                                                                    style={{ color: colors.textDestructive, fontSize: 12, lineHeight: 18 }}>
                                                                    {!permissionKnown
                                                                        ? `暂无法核对已保存的默认权限「${savedPermissionLabel}」，生效值待机器刷新确认；不会静默改用其他权限。`
                                                                        : `已保存的默认权限「${savedPermissionLabel}」当前不在该执行器的生效授权范围内（可能已不支持或已撤销）。派活会停止并提示修改，不会静默改用其他权限；请重新选择或恢复机器默认设置。`}
                                                                </Text>
                                                            )}
                                                            {!savedPermission && permissionInfo.defaultMode && (
                                                                <Text style={muted}>{t('workspaces.currentDefault')}{dotPermissionModeLabel(selectedAgentEntry.agent, permissionInfo.defaultMode)}</Text>
                                                            )}
                                                        </>
                                                    )}
                                                </>
                                            ) : (
                                                <Text style={muted}>
                                                    {machine.rawCatalog?.fixedAgent
                                                        ? `此机器锁定固定默认值：${executorLabel(machine.rawCatalog.defaultAgent)}。`
                                                        : `当前默认：${summary}（需机器在线且有可用执行器后调整默认配置）。`}
                                                </Text>
                                            )}
                                        </View>

                                        {/* Section C: Locator-only Shortcuts */}
                                        <View style={{ gap: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.divider }}>
                                            <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600' }}>
                                                快捷目录（仅定位，增删不改权限）
                                            </Text>
                                            {machineShortcuts.length === 0 ? (
                                                <Text style={muted}>尚未添加快捷目录；派活时也可在消息或输入框直接填写绝对路径。</Text>
                                            ) : (
                                                machineShortcuts.map(sc => (
                                                    <View
                                                        key={sc.directory}
                                                        testID={`dot-shortcut-row-${machine.machineID}-${sc.directory}`}
                                                        style={[styles.shortcutRow, { borderColor: colors.divider, backgroundColor: colors.surfaceHigh }]}
                                                    >
                                                        <View style={{ flex: 1, minWidth: 0 }}>
                                                            {sc.alias ? <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600' }}>{sc.alias}</Text> : null}
                                                            <Text selectable numberOfLines={2} style={{ color: secondary, fontSize: 12 }}>{sc.directory}</Text>
                                                        </View>
                                                        <Pressable
                                                            testID={`dot-shortcut-remove-${machine.machineID}-${sc.directory}`}
                                                            accessibilityRole="button"
                                                            accessibilityLabel={`移除快捷目录 ${sc.directory}`}
                                                            disabled={busy}
                                                            onPress={() => removeShortcut(machine.machineID, sc.directory)}
                                                            style={styles.linkBtn}
                                                        >
                                                            <Text style={{ color: colors.textDestructive, fontSize: 12 }}>移除</Text>
                                                        </Pressable>
                                                    </View>
                                                ))
                                            )}
                                            <View style={{ gap: 6 }}>
                                                <TextInput
                                                    testID={`dot-shortcut-path-input-${machine.machineID}`}
                                                    accessibilityLabel={`${displayName} 新快捷目录路径`}
                                                    placeholder="输入绝对路径（如 /home/dev/code/app）"
                                                    placeholderTextColor={secondary}
                                                    value={shortcutInput.directory}
                                                    editable={!busy}
                                                    autoCapitalize="none"
                                                    autoCorrect={false}
                                                    onChangeText={val => setShortcutInputs(prev => ({
                                                        ...prev,
                                                        [machine.machineID]: { ...shortcutInput, directory: val, error: undefined },
                                                    }))}
                                                    style={[styles.input, { borderColor: colors.divider, color: colors.text, backgroundColor: colors.surfaceHigh }]}
                                                />
                                                <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                                                    <TextInput
                                                        testID={`dot-shortcut-alias-input-${machine.machineID}`}
                                                        accessibilityLabel={`${displayName} 快捷目录别名`}
                                                        placeholder="别名（可选）"
                                                        placeholderTextColor={secondary}
                                                        value={shortcutInput.alias}
                                                        editable={!busy}
                                                        maxLength={48}
                                                        onChangeText={val => setShortcutInputs(prev => ({
                                                            ...prev,
                                                            [machine.machineID]: { ...shortcutInput, alias: val },
                                                        }))}
                                                        style={[styles.input, { flex: 1, minWidth: 120, borderColor: colors.divider, color: colors.text, backgroundColor: colors.surfaceHigh }]}
                                                    />
                                                    {chipButton('添加快捷目录', () => addShortcut(machine.machineID), {
                                                        disabled: busy || !shortcutInput.directory.trim(),
                                                        testID: `dot-shortcut-add-${machine.machineID}`,
                                                    })}
                                                    <MachineShortcutPicker machine={machine} onSelect={dir => addShortcut(machine.machineID, dir)} />
                                                </View>
                                                {shortcutInput.error && (
                                                    <Text accessibilityRole="alert" style={{ color: colors.textDestructive, fontSize: 12 }}>{shortcutInput.error}</Text>
                                                )}
                                            </View>
                                        </View>

                                        {/* Section D: Advanced Directory Access Link (Same Source) */}
                                        {editor.onOpenConnections && (
                                            <View style={[styles.rowBetween, { paddingTop: 6, borderTopWidth: 1, borderTopColor: colors.divider }]}>
                                                <Text style={{ color: secondary, fontSize: 12, flex: 1 }}>
                                                    目录访问范围：{machine.access?.roots ? `限制 ${machine.access.roots.length} 个根目录` : '沿用本机权限'}
                                                    {machine.access?.denied?.length ? ` · 已撤销 ${machine.access.denied.length} 项` : ''}
                                                </Text>
                                                <Pressable accessibilityRole="button" onPress={editor.onOpenConnections} style={styles.linkBtn}>
                                                    <Text style={{ color: colors.textLink, fontSize: 12 }}>高级目录权限</Text>
                                                </Pressable>
                                            </View>
                                        )}
                                    </View>
                                )}
                            </View>
                        );
                    })}

                    {accessNotice && <Text accessibilityLiveRegion="polite" style={muted}>{accessNotice}</Text>}
                    {saveNotice && !isDirty && <Text accessibilityLiveRegion="polite" style={{ color: colors.textLink, fontSize: 13 }}>{saveNotice}</Text>}
                    {saveError && <Text accessibilityRole="alert" style={{ color: colors.textDestructive, fontSize: 13, lineHeight: 20 }}>{saveError}</Text>}
                    {saveRequestId && <Text accessibilityLiveRegion="polite" style={muted}>正在保存本 Dot 的执行机器与模型设置…</Text>}

                    {(isDirty || saveRequestId) && (
                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingTop: 4 }}>
                            {saveRequestId
                                ? chipButton('核对保存结果', () => void editor.checkReceipt(saveRequestId))
                                : chipButton('保存执行机器与模型设置', () => void handleSave(), { primary: true, disabled: busy, testID: 'dot-machines-save' })}
                            {!saveRequestId && chipButton('放弃未保存修改', () => {
                                if (baseline) setDraft(baseline);
                                setSaveError(null);
                            }, { disabled: busy, testID: 'dot-machines-reset' })}
                        </View>
                    )}
                </>
            )}

            {activeModelMachine && activeSelectedAgent && (
                <PickerSheet
                    title={t('workspaces.defaultModel')}
                    visible
                    avoidKeyboard
                    onClose={() => setModelPickerMachine(null)}
                >
                    <TextInput
                        accessibilityLabel="搜索默认模型"
                        placeholder="搜索模型"
                        placeholderTextColor={secondary}
                        value={modelSearch}
                        onChangeText={setModelSearch}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={[styles.searchInput, { borderColor: colors.divider, color: colors.text }]}
                    />
                    <PickerSheetOption
                        label={t('workspaces.useModel')}
                        selected={activeModelDraft?.model === undefined}
                        onPress={() => {
                            if (activeModelDraft?.agent || activeModelDraft?.effort || activeModelDraft?.permissionMode) {
                                updateMachineDispatch(activeModelMachine.machineID, {
                                    agent: activeModelDraft?.agent ?? activeSelectedAgent.agent,
                                    ...(activeModelDraft?.speed ? { speed: activeModelDraft.speed } : {}),
                                    ...(activeModelDraft?.effort ? { effort: activeModelDraft.effort } : {}),
                                    ...(activeModelDraft?.permissionMode ? { permissionMode: activeModelDraft.permissionMode } : {}),
                                });
                            } else {
                                updateMachineDispatch(activeModelMachine.machineID, null);
                            }
                            setModelPickerMachine(null);
                        }}
                    />
                    {filteredModels.map(modelId => {
                        const label = dispatchModelLabel(activeSelectedAgent, modelId);
                        return (
                            <PickerSheetOption
                                wrapLabel
                                key={modelId}
                                label={label}
                                description={label !== modelId ? modelId : undefined}
                                selected={activeSelectedModelKey === modelId}
                                onPress={() => {
                                    updateMachineDispatch(activeModelMachine.machineID, {
                                        agent: activeModelDraft?.agent ?? activeSelectedAgent.agent,
                                        model: modelId,
                                        ...(activeModelDraft?.speed ? { speed: activeModelDraft.speed } : {}),
                                        ...(activeModelDraft?.effort ? { effort: activeModelDraft.effort } : {}),
                                        ...(activeModelDraft?.permissionMode ? { permissionMode: activeModelDraft.permissionMode } : {}),
                                    });
                                    setModelPickerMachine(null);
                                }}
                            />
                        );
                    })}
                    {modelSearch.trim() && !filteredModels.length ? (
                        <Text style={[muted, { paddingHorizontal: 24, paddingVertical: 12 }]}>没有匹配的模型</Text>
                    ) : null}
                </PickerSheet>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    rowBetween: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    summaryBox: { gap: 8, padding: 12, borderRadius: 12, borderWidth: 1 },
    card: { gap: 10, padding: 12, borderRadius: 12, borderWidth: 1 },
    badge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6 },
    alertBox: { gap: 8, padding: 10, borderRadius: 10, borderWidth: 1 },
    hintBox: { gap: 4, padding: 10, borderRadius: 10 },
    chip: { minHeight: 38, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 10, borderWidth: 1, justifyContent: 'center' },
    linkBtn: { maxWidth: '100%', minHeight: 36, justifyContent: 'center', paddingHorizontal: 4 },
    field: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, minWidth: 0 },
    pickerRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
    shortcutRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, borderWidth: 1 },
    input: { minHeight: 42, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, fontSize: 13 },
    searchInput: { minHeight: 44, borderWidth: 1, borderRadius: 10, marginHorizontal: 24, marginVertical: 8, paddingHorizontal: 12 },
});
