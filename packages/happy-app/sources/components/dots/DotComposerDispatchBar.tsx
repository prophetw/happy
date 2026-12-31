import * as React from 'react';
import { Ionicons } from '@expo/vector-icons';
import type { Metadata } from '@/sync/storageTypes';
import { CodexSpeedPicker, speedReceiptLabel } from './CodexSpeedPicker';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import type { DotDispatchOverride } from '@slopus/happy-wire';
import type { DotDispatchConfig, DotDispatchMachineItem } from '@/sync/dotsWorkspaceRead';
import { dispatchSupportsFast, dispatchModelEfforts, dispatchModelLabel, resolveDispatchCatalogModel } from '@/sync/testloopDots';
import { machineLabels } from '@/sync/machineLabel';
import { useAllMachines } from '@/sync/storage';
import { dotPanelColors } from './dotPanelColors';
import { dotExplicitPermissionLabel, dotPermissionModeLabel } from './dotPermissionLabels';

const executorNames: Record<string, string> = {
    codex: 'Codex',
    claude: 'Claude Code',
    codebuddy: 'CodeBuddy',
    agy: 'Antigravity',
};
const executorLabel = (agent: string) => (Object.hasOwn(executorNames, agent) ? executorNames[agent] : agent);

function shortDir(dir: string): string {
    const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? dir;
}

export function unavailableMachineReason(machine: DotDispatchMachineItem): string | null {
    if (!machine.online) return '离线';
    if (machine.controlBlocker === 'DOT_EXECUTOR_NOT_ISOLATED') return '目录隔离受阻';
    if (machine.controlBlocker === 'WORKER_HOST_READ_UPGRADE_REQUIRED') return '需升级 Worker';
    if (machine.controlBlocker === 'DOT_PROJECT_METHODS_UNAVAILABLE') return '权限未就绪';
    if (!machine.enabled) return '本 Dot 已停用';
    if (machine.allowedAgents && machine.allowedAgents.length === 0) return '无可用 Agent';
    return null;
}

export function hasActiveDotDispatchOverride(value: DotDispatchOverride | null | undefined): value is DotDispatchOverride {
    return Boolean(value && (value.machineID || value.directory || value.agent || value.model || value.effort || value.speed || value.workspace));
}

export function DotComposerDispatchBar({
    config,
    loading,
    lastSpeedReceipt,
    override,
    onChange,
    oncePermission,
    onOncePermissionChange,
    onRefreshConfig,
    onOpenSettings,
}: {
    config: DotDispatchConfig | null;
    loading?: boolean;
    lastSpeedReceipt?: Metadata['codexSpeed'];
    override: DotDispatchOverride | null;
    onChange: (next: DotDispatchOverride | null) => void;
    oncePermission?: string;
    onOncePermissionChange?: (next: string | undefined) => void;
    onRefreshConfig?: () => void;
    onOpenSettings?: () => void;
}) {
    const { theme } = useUnistyles();
    const { colors } = theme;
    const secondary = dotPanelColors(theme).secondary;
    const machineLabel = machineLabels(useAllMachines({ includeOffline: true }));

    const [open, setOpen] = React.useState(false);
    const [draft, setDraft] = React.useState<DotDispatchOverride>({});
    const [draftPermission, setDraftPermission] = React.useState<string | undefined>(undefined);
    const [customDir, setCustomDir] = React.useState('');

    const openPicker = () => {
        setDraft(override ? { ...override } : {});
        setDraftPermission(oncePermission);
        setCustomDir(override?.directory ?? '');
        setOpen(true);
        if (!config && onRefreshConfig) onRefreshConfig();
    };

    const machines = config?.machines ?? [];
    const defaultMachine = config?.defaultMachineID
        ? machines.find(m => m.machineID === config.defaultMachineID)
        : (machines.filter(m => !unavailableMachineReason(m)).length === 1
            ? machines.find(m => !unavailableMachineReason(m))
            : undefined);

    const activeOverride = hasActiveDotDispatchOverride(override) ? override : null;
    const hasAnyOverride = Boolean(activeOverride || oncePermission);
    const selectedMachine = activeOverride?.machineID
        ? machines.find(m => m.machineID === activeOverride.machineID)
        : defaultMachine;

    // Show the applied selection, independent of the open draft and the previous turn.
    const defaults = selectedMachine?.defaultDispatch;
    const agent = activeOverride?.agent ?? defaults?.agent;
    const matchingDefaults = defaults?.agent === agent ? defaults : undefined;
    const catalog = selectedMachine?.catalog ?? selectedMachine?.rawCatalog;
    const agentEntry = catalog?.agents.find(row => row.agent === (agent ?? catalog.defaultAgent));
    const automatic = config?.automaticDispatch;
    const selectedModel = activeOverride?.model ?? matchingDefaults?.model;
    const model = dispatchModelLabel(agentEntry, selectedModel ?? (automatic ? undefined : agentEntry?.defaultModel));
    const reasoning = dispatchModelEfforts(catalog, agentEntry, selectedModel);
    const effort = activeOverride?.effort ?? (matchingDefaults?.effort && reasoning.values.includes(matchingDefaults.effort)
        ? matchingDefaults.effort : automatic ? undefined : reasoning.defaultEffort);
    const speed = activeOverride?.speed ?? matchingDefaults?.speed;
    const permission = oncePermission ?? matchingDefaults?.permissionMode;
    const permissionText = permission && dotPermissionModeLabel(agent ?? agentEntry?.agent, permission);
    const executor = agent ? executorLabel(agent) : selectedMachine && !model && !automatic ? (catalog?.fixedAgent ? '跟随 Worker' : '自动选择') : '';
    const machineID = activeOverride?.machineID ?? selectedMachine?.machineID;
    const machine = machineID ? machineLabel(machineID, selectedMachine?.name) : '';
    const target = selectedMachine?.isController ? `${machine} [主控]` : machine;
    const mode = automatic === undefined ? '' : automatic ? '自动选模' : defaults ? '固定偏好' : '跟随 Agents';
    const prefix = mode ? mode + (hasAnyOverride ? ' · 本次 ' : ' · ') : hasAnyOverride ? '本次：' : target ? '默认：' : '单次派活选择（可选）';
    const summaryText = prefix + [
        target, activeOverride?.directory, [executor, model, effort].filter(Boolean).join('/'),
        speed && (speed === 'fast' ? '已选择 Fast' : '已选择标准'), permissionText,
    ].filter(Boolean).join(' · ');

    // The conversation can be narrow even on a desktop with side panels.
    const [summaryWidth, setSummaryWidth] = React.useState(0);
    const compact = summaryWidth < 330;
    const machineText = compact && machineID ? machineLabel(machineID, selectedMachine?.name, true) : target;
    const context = [machineText, activeOverride?.directory && shortDir(activeOverride.directory)].filter(Boolean).join(' · ');
    const modelText = model && summaryWidth < 256 ? model : [executor, model].filter(Boolean).join('/');
    const summaryStyle = [styles.summaryText, { color: hasAnyOverride ? colors.textLink : secondary },
        hasAnyOverride && styles.overrideText];

    // Effective machine in modal: explicit draft.machineID or fallback defaultMachine
    const draftMachine = draft.machineID
        ? machines.find(m => m.machineID === draft.machineID)
        : defaultMachine;
    const draftCatalog = draftMachine?.catalog ?? draftMachine?.rawCatalog;
    const draftAgents = draftCatalog?.agents ?? [];
    const draftAgentEntry = draftAgents.find(a => a.agent === (draft.agent ?? draftMachine?.defaultDispatch?.agent ?? draftCatalog?.defaultAgent))
        ?? draftAgents[0];
    const draftModels = draftAgentEntry?.models ?? [];
    const saved = draftMachine?.defaultDispatch;
    const inherited = saved?.agent === draftAgentEntry?.agent ? saved : undefined;
    const draftModel = draft.model ?? inherited?.model;
    const canFast = dispatchSupportsFast(draftAgentEntry, draftModel);
    const draftReasoning = dispatchModelEfforts(draftCatalog, draftAgentEntry, draftModel);
    const rawDraftPermissionModes = draftAgentEntry?.permissionModes
        ?? (draftAgentEntry?.agent === 'codex' ? config?.localCodex?.permissionModes : undefined)
        ?? [];
    const draftPermissionModes = [...new Set(rawDraftPermissionModes)];
    const draftDefaultPermission = draftAgentEntry?.defaultPermissionMode
        ?? (draftAgentEntry?.agent === 'codex' ? config?.localCodex?.defaultPermissionMode : undefined);
    const allowedDraftPermissions = new Set([...draftPermissionModes, ...(draftDefaultPermission ? [draftDefaultPermission] : [])]);
    const routing = draftMachine?.routingDispatch ?? saved;
    const savedDefaultPermission = routing?.agent === draftAgentEntry?.agent ? routing?.permissionMode : undefined;
    const inheritedPermission = savedDefaultPermission ?? draftDefaultPermission;
    const savedDefaultPermissionInvalid = Boolean(savedDefaultPermission) && !allowedDraftPermissions.has(savedDefaultPermission!);
    const draftShortcuts = draftMachine ? draftMachine.shortcuts : [];

    const blocker = draftMachine && !draftCatalog ? '能力目录待刷新，请检查机器连接。'
        : draftMachine && !draftAgents.length ? '此 Dot 没有可用执行器，请在「执行机器与权限」检查授权。'
        : draft.agent && !draftAgents.some(row => row.agent === draft.agent) ? '执行器不可用，请检查安装与 Dot 授权。'
        : draft.model && !draftModels.includes(draft.model) ? '模型不可用，请在「设置 → Agents」核对。'
        : (draft.speed ?? inherited?.speed) === 'fast' && !canFast ? '当前模型或执行端未确认支持 Fast，请选择标准速度。'
        : draft.effort && !draftReasoning.values.includes(draft.effort) ? '所选模型不支持该推理强度，请在「设置 → Agents」核对。'
        : draftPermission && !allowedDraftPermissions.has(draftPermission) ? '权限模式未授权，请在「执行机器与权限」核对或恢复继承。'
        : !draftPermission && savedDefaultPermissionInvalid ? '已保存的默认权限当前不可用或已撤销，请在「执行机器与权限」更新，或本轮显式选择可用权限（不会静默改用其他权限）。' : null;

    const applyDraft = () => {
        const dir = customDir.trim();
        const next: DotDispatchOverride = {
            ...(draft.machineID ? { machineID: draft.machineID } : {}),
            ...(dir ? { directory: dir } : {}),
            ...(draft.agent ? { agent: draft.agent } : {}),
            ...(draft.model ? { model: draft.model } : {}),
            ...(draft.speed ? { speed: draft.speed } : {}),
            ...(draft.effort ? { effort: draft.effort } : {}),
            ...(draft.workspace ? { workspace: draft.workspace } : {}),
        };
        onChange(hasActiveDotDispatchOverride(next) ? next : null);
        if (onOncePermissionChange) onOncePermissionChange(draftPermission || undefined);
        setOpen(false);
    };

    const chip = (label: string, onPress: () => void, opts?: { key?: string; selected?: boolean; disabled?: boolean; testID?: string; destructive?: boolean }) => (
        <Pressable
            key={opts?.key}
            testID={opts?.testID}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={{ selected: opts?.selected, disabled: opts?.disabled }}
            disabled={opts?.disabled}
            onPress={onPress}
            style={[
                styles.chip,
                {
                    borderColor: opts?.selected ? colors.textLink : colors.divider,
                    backgroundColor: opts?.selected ? colors.surfaceSelected : colors.surfaceHigh,
                    opacity: opts?.disabled ? 0.45 : 1,
                },
            ]}
        >
            <Text style={{
                color: opts?.destructive ? colors.textDestructive : opts?.selected ? colors.textLink : colors.text,
                fontSize: 13,
                fontWeight: opts?.selected ? '600' : '400',
            }}>
                {label}
            </Text>
        </Pressable>
    );

    return (
        <View testID="dot-composer-dispatch-bar" style={[styles.bar, { borderColor: hasAnyOverride ? colors.textLink : colors.divider, backgroundColor: colors.surfaceHigh }]}>
            <Pressable
                testID="dot-composer-dispatch-trigger"
                accessibilityRole="button"
                accessibilityLabel={`${hasAnyOverride ? '修改单次派活指定' : '打开单次派活选择'}，${summaryText}`}
                onPress={openPicker}
                style={styles.barTrigger}
            >
                <View style={styles.summary} onLayout={event => setSummaryWidth(event.nativeEvent.layout.width)}>
                    <Text numberOfLines={1} style={[summaryStyle, styles.shrink]}>{prefix}{context}</Text>
                    {!!modelText && <Text numberOfLines={1} style={[summaryStyle, styles.model]}>
                        {context ? '\u2009· ' : ''}{modelText}
                    </Text>}
                    {!!effort && <Text numberOfLines={1} style={[summaryStyle, styles.effort]}>/{effort}</Text>}
                    {speed === 'fast' && <Ionicons name="flash" size={15} color={colors.textLink} style={{ marginLeft: 3, flexShrink: 0 }}
                        accessibilityRole="image" accessibilityLabel="派活速度已选择 Fast" />}
                    {!!permissionText && <Text numberOfLines={1} style={[summaryStyle, styles.shrink]}> · {permissionText}</Text>}
                </View>
                <Text numberOfLines={1} style={{ color: colors.textLink, fontSize: 12, fontWeight: '600', flexShrink: 0 }}>
                    {hasAnyOverride ? '修改' : '单次指定 ▾'}
                </Text>
            </Pressable>
            {hasAnyOverride && (
                <Pressable
                    testID="dot-composer-dispatch-clear"
                    accessibilityRole="button"
                    accessibilityLabel="清除单次派活指定"
                    onPress={() => { onChange(null); onOncePermissionChange?.(undefined); }}
                    style={styles.clearBtn}
                >
                    <Text style={{ color: secondary, fontSize: 12 }}>清除</Text>
                </Pressable>
            )}

            <Modal visible={open} transparent animationType="none" onRequestClose={() => setOpen(false)}>
                <View style={styles.backdrop}>
                    <View
                        testID="dot-composer-dispatch-sheet"
                        accessibilityViewIsModal
                        style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.divider }]}
                    >
                        <View style={[styles.sheetHeader, { borderBottomColor: colors.divider }]}>
                            <View style={{ flex: 1, minWidth: 0 }}>
                                <Text accessibilityRole="header" style={{ color: colors.text, fontSize: 16, fontWeight: '600' }}>本轮单次派活指定</Text>
                                <Text style={{ color: secondary, fontSize: 12, lineHeight: 18 }}>仅对即将发送的这一条消息生效，发送后自动清空，不改本 Dot 长期默认。</Text>
                            </View>
                            <Pressable accessibilityRole="button" accessibilityLabel="关闭单次派活选择" onPress={() => setOpen(false)} style={styles.closeBtn}>
                                <Text style={{ color: colors.textLink, fontSize: 13 }}>关闭</Text>
                            </Pressable>
                        </View>

                        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, gap: 14 }}>
                            <View style={{ gap: 4 }}>
                                <Text style={{ color: colors.text, fontSize: 13, lineHeight: 18 }}>{summaryText}</Text>
                                {lastSpeedReceipt && <Text style={{ color: secondary, fontSize: 12, lineHeight: 18 }}>
                                    {speedReceiptLabel(lastSpeedReceipt)}
                                </Text>}
                            </View>
                            {loading && !config && (
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                                    <ActivityIndicator size="small" />
                                    <Text style={{ color: secondary, fontSize: 13 }}>正在读取机器与模型列表…</Text>
                                </View>
                            )}

                            {/* 1. Machine */}
                            <View style={{ gap: 8 }}>
                                <View style={styles.rowBetween}>
                                    <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600' }}>执行机器</Text>
                                    {onRefreshConfig && (
                                        <Pressable accessibilityRole="button" onPress={onRefreshConfig}>
                                            <Text style={{ color: colors.textLink, fontSize: 12 }}>刷新状态</Text>
                                        </Pressable>
                                    )}
                                </View>
                                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                    {chip('沿用默认/消息指定', () => {
                                        setDraft(prev => ({ ...prev, machineID: undefined, agent: undefined, model: undefined, effort: undefined, speed: undefined }));
                                    }, { selected: !draft.machineID, testID: 'dot-override-machine-default' })}
                                    {machines.map(m => {
                                        const reason = unavailableMachineReason(m);
                                        const name = machineLabel(m.machineID, m.name);
                                        const label = `${name}${m.isController ? ' [主控]' : ''}${m.isDefault ? ' [默认]' : ''}${reason ? `（${reason}）` : ''}`;
                                        return chip(label, () => {
                                            setDraft(prev => ({
                                                ...prev,
                                                machineID: m.machineID,
                                                agent: undefined,
                                                model: undefined,
                                                effort: undefined, speed: undefined,
                                            }));
                                        }, {
                                            key: m.machineID,
                                            selected: draft.machineID === m.machineID,
                                            disabled: Boolean(reason),
                                            testID: `dot-override-machine-${m.machineID}`,
                                        });
                                    })}
                                </View>
                                {machines.some(m => unavailableMachineReason(m)) && (
                                    <Text style={{ color: secondary, fontSize: 12, lineHeight: 18 }}>
                                        离线、受阻或已停用的机器不可单次点选（不会偷偷换机）；如需调整请前往「本 Dot → 执行机器与权限」。
                                    </Text>
                                )}
                            </View>

                            {/* 2. Target Directory */}
                            <View style={{ gap: 8 }}>
                                <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600' }}>目标目录（可选）</Text>
                                {draftShortcuts.length > 0 && (
                                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                        {chip('不指定目录', () => setCustomDir(''), { selected: !customDir.trim() })}
                                        {draftShortcuts.map(sc => chip(
                                            sc.alias ? `${sc.alias} (${shortDir(sc.directory)})` : sc.directory,
                                            () => setCustomDir(sc.directory),
                                            { key: sc.directory, selected: customDir.trim() === sc.directory, testID: `dot-override-dir-${sc.directory}` },
                                        ))}
                                    </View>
                                )}
                                <TextInput
                                    testID="dot-override-dir-input"
                                    accessibilityLabel="本轮目标目录路径"
                                    placeholder="留空或输入绝对路径（如 /home/dev/code/app）"
                                    placeholderTextColor={secondary}
                                    value={customDir}
                                    onChangeText={setCustomDir}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    style={[styles.input, { borderColor: colors.divider, color: colors.text, backgroundColor: colors.surfaceHigh }]}
                                />
                            </View>

                            {/* 3. Agent */}
                            {draftAgents.length > 0 && !draftCatalog?.fixedAgent && (
                                <View style={{ gap: 8 }}>
                                    <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600' }}>执行 Agent（可选）</Text>
                                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                        {chip('沿用默认', () => setDraft(prev => ({ ...prev, agent: undefined, model: undefined, effort: undefined, speed: undefined })), {
                                            selected: !draft.agent,
                                            testID: 'dot-override-agent-default',
                                        })}
                                        {draftAgents.map(a => chip(executorLabel(a.agent), () => setDraft(prev => ({
                                            ...prev,
                                            agent: a.agent,
                                            model: undefined,
                                            effort: undefined, speed: undefined,
                                        })), {
                                            key: a.agent,
                                            selected: draft.agent === a.agent,
                                            testID: `dot-override-agent-${a.agent}`,
                                        }))}
                                    </View>
                                </View>
                            )}

                            {/* 4. Model */}
                            {draftModels.length > 0 && !draftCatalog?.fixedAgent && (
                                <View style={{ gap: 8 }}>
                                    <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600' }}>模型（可选）</Text>
                                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                        {chip('沿用默认', () => setDraft(prev => ({ ...prev, model: undefined })), {
                                            selected: !draft.model,
                                            testID: 'dot-override-model-default',
                                        })}
                                        {draftModels.map(modelId => {
                                            const resolvedDraft = draft.model ? resolveDispatchCatalogModel(draftAgentEntry, draft.model) : undefined;
                                            const selectedKey = resolvedDraft?.status === 'matched' ? resolvedDraft.model : draft.model;
                                            return chip(dispatchModelLabel(draftAgentEntry, modelId), () => setDraft(prev => ({
                                                ...prev,
                                                agent: prev.agent ?? draftAgentEntry?.agent,
                                                model: modelId,
                                            })), {
                                                key: modelId,
                                                selected: selectedKey === modelId,
                                                testID: `dot-override-model-${modelId}`,
                                            });
                                        })}
                                    </View>
                                </View>
                            )}

                            {/* 5. Effort */}
                            {draftReasoning.values.length > 0 && !draftCatalog?.fixedAgent && (
                                <View style={{ gap: 8 }}>
                                    <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600' }}>推理强度（可选）</Text>
                                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                        {chip('沿用默认', () => setDraft(prev => ({ ...prev, effort: undefined })), {
                                            selected: !draft.effort,
                                            testID: 'dot-override-effort-default',
                                        })}
                                        {draftReasoning.values.map(val => chip(val, () => setDraft(prev => ({
                                            ...prev,
                                            agent: prev.agent ?? draftAgentEntry?.agent,
                                            effort: val,
                                        })), {
                                            key: val,
                                            selected: draft.effort === val,
                                            testID: `dot-override-effort-${val}`,
                                        }))}
                                    </View>
                                </View>
                            )}

                            {!draftCatalog?.fixedAgent && <CodexSpeedPicker title="本次派活速度" supported={canFast}
                                inherit={inherited?.speed ?? 'standard'} value={draft.speed}
                                onChange={speed => setDraft(prev => ({ ...prev, speed }))} />}

                            {/* 6. Permission mode (single-turn override using real authorized capabilities only) */}
                            {onOncePermissionChange && draftPermissionModes.length > 0 && (
                                <View style={{ gap: 8 }}>
                                    <Text style={{ color: colors.text, fontSize: 13, fontWeight: '600' }}>本次权限模式（可选）</Text>
                                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                                        {chip(
                                            inheritedPermission
                                                ? `继承本机默认（${savedDefaultPermission ? '本 Dot' : 'Worker'}：${dotPermissionModeLabel(draftAgentEntry?.agent, inheritedPermission)}）`
                                                : '继承本机默认',
                                            () => setDraftPermission(undefined),
                                            { selected: !draftPermission, testID: 'dot-override-permission-inherit' },
                                        )}
                                        {draftPermissionModes.map(mode => chip(
                                            dotExplicitPermissionLabel(draftAgentEntry?.agent, mode),
                                            () => setDraftPermission(mode),
                                            { key: mode, selected: draftPermission === mode, testID: `dot-override-permission-${mode}` },
                                        ))}
                                    </View>
                                    {draftAgentEntry?.agent === 'codex' && draftPermissionModes.includes('yolo') && (
                                        <Text style={{ color: secondary, fontSize: 12, lineHeight: 18 }}>
                                            工作区（沙箱免询问）；YOLO（无沙箱免询问）。仅对下一条消息生效，发送后恢复继承。
                                        </Text>
                                    )}
                                    {draftAgentEntry?.agent === 'codex' && !draftPermissionModes.includes('yolo') && (
                                        <Text style={{ color: secondary, fontSize: 12, lineHeight: 18 }}>
                                            当前连接或执行端未提供 YOLO（旧版四档登记请升级该电脑客户端；受限连接按原限制保留）。
                                        </Text>
                                    )}
                                </View>
                            )}

                            {!!blocker && <Text accessibilityRole="alert" style={{ color: colors.textDestructive }}>{blocker}</Text>}
                            {onOpenSettings && (
                                <Pressable
                                    accessibilityRole="button"
                                    onPress={() => {
                                        setOpen(false);
                                        onOpenSettings();
                                    }}
                                    style={{ paddingVertical: 4 }}
                                >
                                    <Text style={{ color: colors.textLink, fontSize: 12 }}>管理机器、快捷目录与长期默认值 → 本 Dot</Text>
                                </Pressable>
                            )}
                        </ScrollView>

                        <View style={[styles.sheetFooter, { borderTopColor: colors.divider }]}>
                            {chip('清空本轮指定', () => {
                                setDraft({});
                                setDraftPermission(undefined);
                                setCustomDir('');
                                onChange(null);
                                onOncePermissionChange?.(undefined);
                                setOpen(false);
                            }, { testID: 'dot-override-reset' })}
                            <Pressable
                                testID="dot-override-apply"
                                accessibilityRole="button"
                                accessibilityLabel="应用本轮单次派活指定"
                                disabled={!!blocker}
                                accessibilityState={{ disabled: !!blocker }}
                                onPress={applyDraft}
                                style={[styles.applyBtn, { backgroundColor: colors.textLink }]}
                            >
                                <Text style={{ color: '#fff', fontSize: 13, fontWeight: '600' }}>仅本轮生效</Text>
                            </Pressable>
                        </View>
                    </View>
                </View>
            </Modal>
        </View>
    );
}

const styles = StyleSheet.create({
    bar: {
        flexDirection: 'row',
        alignItems: 'center',
        borderWidth: 1,
        borderRadius: 10,
        marginBottom: 6,
        paddingHorizontal: 7,
        minHeight: 34,
        gap: 8,
    },
    barTrigger: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingVertical: 6,
        minHeight: 32,
        minWidth: 0,
    },
    summary: {
        flex: 1,
        minWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
    },
    summaryText: { fontSize: 12, flexShrink: 0 },
    overrideText: { fontWeight: '600' },
    model: { maxWidth: '58%' },
    effort: { maxWidth: '22%' },
    shrink: {
        flexShrink: 1,
        minWidth: 0,
    },
    clearBtn: {
        minHeight: 32,
        justifyContent: 'center',
        paddingVertical: 6,
        paddingHorizontal: 4,
    },
    backdrop: {
        flex: 1,
        backgroundColor: '#00000066',
        justifyContent: 'center',
        alignItems: 'center',
        padding: 14,
    },
    sheet: {
        width: '100%',
        maxWidth: 520,
        maxHeight: '86%',
        borderRadius: 16,
        borderWidth: 1,
        overflow: 'hidden',
    },
    sheetHeader: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 12,
        paddingHorizontal: 16,
        paddingVertical: 14,
        borderBottomWidth: 1,
    },
    closeBtn: {
        paddingVertical: 4,
        paddingHorizontal: 6,
    },
    rowBetween: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    chip: {
        maxWidth: '100%',
        minHeight: 36,
        paddingHorizontal: 11,
        paddingVertical: 6,
        borderRadius: 10,
        borderWidth: 1,
        justifyContent: 'center',
    },
    input: {
        minHeight: 42,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: 10,
        fontSize: 13,
    },
    sheetFooter: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderTopWidth: 1,
        gap: 10,
    },
    applyBtn: {
        minHeight: 38,
        paddingHorizontal: 16,
        borderRadius: 10,
        justifyContent: 'center',
        alignItems: 'center',
    },
});
