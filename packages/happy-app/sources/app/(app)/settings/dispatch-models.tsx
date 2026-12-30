import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { useFocusEffect } from '@react-navigation/native';
import { automationApprovalApi } from '@/auth/automationApproval';
import { collectMachineCatalog, dispatchMachineChoices, machineGrantFailure, dispatchMachineReader } from '@/sync/dotDispatchMachines';
import type { Machine } from '@/sync/storageTypes';
import { useAuth } from '@/auth/AuthContext';
import { ItemList } from '@/components/ItemList';
import { dotPermissionModeLabel } from '@/components/dots/dotPermissionLabels';
import { DotChoicePicker } from '@/components/dots/DotDispatchDefaultsFields';
import { Modal } from '@/modal';
import { t } from '@/text';
import { getServerUrl } from '@/sync/serverConfig';
import { useAllMachines } from '@/sync/storage';
import { saveDotDispatchModelsPolicy, useDotDispatchModelsPolicy, type DotDispatchModelsValue } from '@/sync/dotDispatchModels';
import { migrateDispatchPolicyForCatalog, type DotDispatchAgentCatalog, type DispatchTargets, type AuthorizedDispatchCatalog, emptyDispatchPolicy, withDispatchModelDefaults,
    withExecutorEnabled, withDispatchDefaultPermissionMode, withDispatchEffortVisible, withDispatchModelVisible, withDispatchPermissionModeVisible } from '@/sync/dotDispatchModelCatalog';

const FOLLOW_SYSTEM = '__system__';

function Check({ checked }: { checked: boolean }) {
    const { theme } = useUnistyles();
    return <Ionicons name={checked ? 'checkbox' : 'square-outline'} size={22}
        color={checked ? theme.colors.textLink : theme.colors.textSecondary} />;
}

function Card({ children }: { children: React.ReactNode }) {
    const { theme } = useUnistyles();
    return <View style={[styles.card, { borderColor: theme.colors.divider }]}>{children}</View>;
}

type Access = { server: string; token: string };
type Selection = { machineID: string; account: boolean };
type Reader = ReturnType<typeof dispatchMachineReader>;
const readers = new WeakMap<object, { server: string; reader: Reader }>();

function Settings({ server, credentials }: { server: string; credentials: { token: string } }) {
    const { theme } = useUnistyles();
    const machines = useAllMachines({ includeOffline: true });
    const api = React.useMemo(() => {
        const existing = readers.get(credentials);
        if (existing?.server === server) return existing.reader;
        try {
            const reader = dispatchMachineReader(automationApprovalApi(server, () => `Bearer ${credentials.token}`));
            readers.set(credentials, { server, reader });
            return reader;
        } catch { return null; }
    }, [server, credentials]);
    const [targets, setTargets] = React.useState<DispatchTargets>();
    const [selection, setSelection] = React.useState<Selection>();
    const [reading, setReading] = React.useState(true);
    const [failed, setFailed] = React.useState(false);
    const [attempt, retry] = React.useReducer(n => n + 1, 0);
    const editing = React.useRef({ changed: false, saving: false });
    useFocusEffect(React.useCallback(() => {
        if (!api) return;
        let active = true;
        setReading(true);
        setFailed(false);
        api.targets().then(rows => {
            if (!active) return;
            setTargets(rows);
            const initial = dispatchMachineChoices(rows.targets, [])[0];
            if (initial) setSelection(previous => previous ?? { machineID: initial.key, account: false });
        }, () => { if (active) setFailed(true); }).finally(() => { if (active) setReading(false); });
        return () => { active = false; };
    }, [api, attempt]));

    const choices = dispatchMachineChoices(targets?.targets ?? [], machines);
    const selected = choices.find(row => row.key === selection?.machineID);
    const account = selection?.account ?? false;
    const change = async (next: Selection) => {
        if (editing.current.saving || next.machineID === selection?.machineID && next.account === account) return;
        if (editing.current.changed && !await Modal.confirm('放弃未保存的修改？', '切换后将重新读取对应的设置。',
            { cancelText: '取消', confirmText: '放弃并切换' })) return;
        editing.current = { changed: false, saving: false };
        setSelection(next);
        if (next.machineID !== selection?.machineID) {
            setReading(true);
            retry();
        }
    };
    const caption = [styles.caption, { color: theme.colors.textSecondary }];
    return <View style={styles.stack}>
        <Card>
            {choices.length > 0 && <>
                <Text style={caption}>执行机器</Text>
                <DotChoicePicker title="执行机器" choices={choices} disabled={choices.length === 1 && !!selected}
                    value={selected?.key ?? ''} label={selected?.label ?? '原机器不可用，请重新选择'}
                    onSelect={machineID => void change({ machineID, account })} />
                {selected && <>
                    <Text style={caption}>编辑范围</Text>
                    <DotChoicePicker title="编辑范围" choices={[{ key: 'machine', label: '仅这台机器' }, { key: 'account', label: '账号默认值' }]}
                        disabled={false} value={account ? 'account' : 'machine'} label={account ? '账号默认值' : '仅这台机器'}
                        onSelect={key => void change({ machineID: selected.key, account: key === 'account' })} />
                </>}
            </>}
            {!api || failed ? <Text style={caption}>无法读取执行机器，请检查服务连接。</Text>
                : reading ? <ActivityIndicator accessibilityLabel="正在读取执行机器" />
                : !choices.length ? <Text style={caption}>暂无可用机器。请在「助手连接」确认已授权查询模型和创建任务。</Text>
                : selected && !selected.online ? <Text style={caption}>这台机器已离线，暂时无法加载模型和权限。请切换机器或等它上线。</Text> : null}
            {api && !reading && (failed || !choices.length || selected && !selected.online) &&
                <Pressable accessibilityRole="button" onPress={retry} style={styles.action}>
                    <Text style={[styles.actionText, { color: theme.colors.textLink }]}>重试</Text>
                </Pressable>}
        </Card>
        {api && selection && <Editor key={JSON.stringify([selection.machineID, account])}
            server={server} token={credentials.token} api={api} {...selection} editing={editing} retry={retry}
            targets={!reading && !failed && selected?.online ? targets : undefined}
            machine={machines.find(row => row.id === selection.machineID)} />}
    </View>;
}

function Editor({ server, token, machineID, account, api, machine, editing, targets, retry }: Access & Selection & {
    api: Reader; machine?: Machine; targets?: DispatchTargets; retry: () => void;
    editing: React.MutableRefObject<{ changed: boolean; saving: boolean }>;
}) {
    const { theme } = useUnistyles();
    const machineId = account ? undefined : machineID;
    const { value, reload, acceptSaved } = useDotDispatchModelsPolicy(server, token, machineId);
    const [loaded, setLoaded] = React.useState<{ targets: DispatchTargets; grants: AuthorizedDispatchCatalog[] | null; error?: string }>();
    const live = targets && loaded?.targets === targets ? loaded.grants : undefined;
    React.useEffect(() => {
        if (!targets) return;
        let active = true;
        api.catalog(targets, machineID).then(
            grants => { if (active) setLoaded({ targets, grants }); },
            error => { if (active) setLoaded({ targets, grants: null, error: machineGrantFailure(error) }); },
        );
        return () => { active = false; };
    }, [api, machineID, targets]);
    const [draft, setDraft] = React.useState<{
        base: DotDispatchModelsValue; policy: DotDispatchModelsPolicy; source: AuthorizedDispatchCatalog[];
    }>();
    const [conflict, setConflict] = React.useState<DotDispatchModelsValue>();
    const [status, setStatus] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const pending = React.useRef(false);
    const base = draft?.base ?? value;
    const policy = draft?.policy ?? base?.policy ?? emptyDispatchPolicy();
    const { agents: catalog, management, defaultAgent, fixed } = React.useMemo(
        () => collectMachineCatalog(live ?? [], account, machine, policy, t), [live, account, machine, policy]);
    const [executor, setExecutor] = React.useState<string>();
    const changed = !!draft && JSON.stringify(draft.policy) !== JSON.stringify(draft.base.policy);
    const inheritedChanged = draft && value?.inherited && JSON.stringify(value.policy) !== JSON.stringify(draft.base.policy);
    const latest = draft && value && (value.version > draft.base.version || inheritedChanged) ? value : conflict;
    const canRestore = !!base && (account ? base.policy.agents.length > 0 : !base.inherited);
    React.useEffect(() => {
        editing.current = { changed, saving };
        return () => { editing.current = { changed: false, saving: false }; };
    }, [editing, changed, saving]);

    const update = (next: DotDispatchModelsPolicy) => {
        if (!base || !live || pending.current) return;
        setDraft({ base, policy: next, source: live });
        setStatus('');
    };
    const save = async (next: DotDispatchModelsPolicy | null) => {
        if (!base || base.machineId !== machineId || !targets || !live || pending.current || latest) return;
        pending.current = true;
        setSaving(true);
        setStatus('');
        try {
            let current: AuthorizedDispatchCatalog[];
            try {
                current = await api.catalog(targets, machineID, true);
            } catch (error) {
                setLoaded({ targets, grants: null, error: machineGrantFailure(error) });
                return;
            }
            if (JSON.stringify(current) !== JSON.stringify(live)) {
                setLoaded({ targets, grants: current });
                setStatus('可用选项已变化，请核对后再保存。');
                return;
            }
            const payload = next ? migrateDispatchPolicyForCatalog(next, collectMachineCatalog(current, account, machine, next, t).agents) : null;
            const result = await saveDotDispatchModelsPolicy(server, token, base.version, payload, base.defaultsVersion, machineId);
            acceptSaved(result.current);
            if (result.saved) {
                setDraft(undefined);
                setConflict(undefined);
                setStatus(account ? '已保存账号默认值。' : next ? '已保存机器专属设置。' : '已恢复继承账号默认值。');
            } else {
                setConflict(result.current);
                setStatus('设置已在别处修改，请核对最新设置。');
            }
        } catch {
            setStatus('暂时无法确认保存结果，草稿已保留。可以重试。');
        } finally {
            pending.current = false;
            setSaving(false);
        }
    };
    const restore = async () => {
        if (!base || base.machineId !== machineId || !targets || !live || pending.current || latest) return;
        const confirmed = await Modal.confirm(account ? '恢复账号默认值？' : '恢复继承账号设置？',
            account ? '清除整个账号的隐藏和默认值，所有继承账号设置的机器都会受到影响。机器专属设置保留。'
                : '清除这台机器的专属设置，今后跟随账号默认值。', { cancelText: '取消', confirmText: '确认恢复' });
        if (confirmed) await save(account ? emptyDispatchPolicy() : null);
    };

    if (!targets) return null;
    if (live === null) return <Card>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>{loaded?.error ?? machineGrantFailure(null)}</Text>
        <Pressable accessibilityRole="button" onPress={retry} style={styles.action}><Text style={[styles.actionText, { color: theme.colors.textLink }]}>重试</Text></Pressable>
    </Card>;
    if (value === null) return <Card>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>无法读取 Dot 派发模型设置。</Text>
        <Pressable accessibilityRole="button" onPress={reload} style={styles.action}><Text style={[styles.actionText, { color: theme.colors.textLink }]}>重试读取</Text></Pressable>
    </Card>;
    if (!live || !value) return <Card>
        <ActivityIndicator accessibilityLabel="正在读取 Dot 派发模型设置" color={theme.colors.textSecondary} />
    </Card>;

    // A removed choice must not remain in a draft and be saved invisibly on retry.
    if (changed && draft && live !== draft.source && JSON.stringify(live) !== JSON.stringify(draft.source)) return <Card>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>可用选项已变化，原草稿暂停保存。请放弃草稿后重新编辑。</Text>
        <Pressable accessibilityRole="button" style={styles.action} onPress={() => {
            setDraft(undefined); setConflict(undefined); setStatus(''); reload(); retry();
        }}><Text style={[styles.actionText, { color: theme.colors.textLink }]}>放弃草稿并重新读取</Text></Pressable>
    </Card>;
    const multipleGrants = targets.targets.filter(t => t.machineID === machineID && t.online).length > 1;
    const caption = [styles.caption, { color: theme.colors.textSecondary }];
    const preferred = catalog.find(item => item.agent === defaultAgent);
    if (fixed || !catalog.length) return <Card>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
            {fixed ? '这台机器只允许使用固定执行器，无法自定义派发选项。'
                : multipleGrants ? '这台机器的授权没有共同可配置的执行器。请检查「助手连接」中的授权范围。'
                    : '这台机器没有可配置的执行器。请检查安装、登录和授权状态。'}
        </Text>
    </Card>;

    // The policy stores defaults per executor. Selecting a row for editing
    // must not change the Worker's default or a Dot's own executor override.
    const agent = catalog.find(item => item.agent === executor) ?? preferred ?? catalog[0];
    const agentRow = policy.agents.find(row => row.agent === agent.agent);
    const modes = agent.permissionModes.filter(mode => agent.allowedModes.includes(mode.key))
        .map(mode => ({ key: mode.key, label: dotPermissionModeLabel(agent.agent, mode.key, mode.label) }));
    const savedMode = modes.find(mode => mode.key === agentRow?.defaultPermissionMode);
    const models = agent.availableModels;
    const systemModel = agent.systemModel;
    const savedModel = models.find(m => m.model === agent.savedDefaultModel);
    const effectiveModel = savedModel ?? systemModel;
    const efforts = effectiveModel?.efforts ?? [];
    const savedEffort = efforts.find(e => e.key === agentRow?.defaultEffort && (!agentRow.defaultModel || savedModel));
    const automatic = '自动选择（推荐）';
    const systemLabel = systemModel ? `${automatic} · 默认 ${systemModel.label}` : automatic;
    const executorLabel = (item: DotDispatchAgentCatalog) => item === preferred ? `${item.label}（默认执行器）` : item.label;
    return <View style={styles.stack}>
        <Card>
            <Text style={[styles.title, { color: theme.colors.text }]}>{account ? '账号默认值' : value.inherited ? '当前继承账号设置' : '机器专属设置'}</Text>
            <Text style={caption}>{account ? '保存后对所有继承账号设置的机器生效。'
                : value.inherited ? '保存后，这台机器将使用独立设置。' : '设置仅用于这台机器的新任务。'}</Text>
            {multipleGrants && <Text style={caption}>仅显示这台机器各项授权共同允许的选项。</Text>}
            <Text style={caption}>配置执行器</Text>
            <DotChoicePicker title="配置执行器" value={agent.agent} label={executorLabel(agent)}
                disabled={catalog.length === 1} choices={catalog.map(item => ({ key: item.agent, label: executorLabel(item) }))}
                onSelect={setExecutor} />
            {!preferred && <Text style={caption}>默认执行器未获共同授权。可在「本 Dot → 执行机器与模型」指定执行器。</Text>}
            {agentRow?.disabled && <Text style={caption}>此执行器已停用，可在下方恢复派发。</Text>}
            <Text style={caption}>指定模型或强度后，自动派活会遵守该选择。本次指定和本 Dot 的指定值优先。自动项按职责和全局分工选择，无策略时沿用系统默认。</Text>
            <Text style={caption}>默认模型{agentRow?.defaultModel ? ' · 用户指定' : ''}</Text>
            <DotChoicePicker title={`${agent.label} 默认模型`} value={savedModel?.model ?? FOLLOW_SYSTEM}
                label={savedModel?.label ?? (agentRow?.defaultModel ? '不可用 · ' + agentRow.defaultModel : systemLabel)} disabled={!models.length && !agentRow?.defaultModel}
                choices={[{ key: FOLLOW_SYSTEM, label: systemLabel }, ...models.map(m => ({ key: m.model, label: m.label }))]}
                onSelect={key => {
                    const next = key === FOLLOW_SYSTEM ? systemModel : models.find(m => m.model === key);
                    update(withDispatchModelDefaults(policy, agent.agent, key === FOLLOW_SYSTEM ? undefined : key,
                        next?.efforts.some(e => e.key === agentRow?.defaultEffort) ? agentRow?.defaultEffort : undefined, agent.modelIdentities));
                }} />
            {!models.length && <Text style={caption}>暂无可选模型，请检查授权和下方的模型可见性。</Text>}
            <Text style={caption}>推理强度{agentRow?.defaultEffort ? ' · 用户指定' : ''}</Text>
            <DotChoicePicker title={`${agent.label} 默认推理强度`} value={savedEffort?.key ?? FOLLOW_SYSTEM}
                label={savedEffort?.label ?? (agentRow?.defaultEffort ? '不可用 · ' + agentRow.defaultEffort : automatic)} disabled={!efforts.length && !agentRow?.defaultEffort}
                choices={[{ key: FOLLOW_SYSTEM, label: automatic }, ...efforts]}
                onSelect={key => update(withDispatchModelDefaults(policy, agent.agent, agentRow?.defaultModel,
                    key === FOLLOW_SYSTEM ? undefined : key, agent.modelIdentities))} />
            <Text style={caption}>权限模式</Text>
            <DotChoicePicker title={`${agent.label} 默认权限`} value={savedMode?.key ?? FOLLOW_SYSTEM}
                label={savedMode?.label ?? (modes.length ? '跟随系统' : '暂无可选权限')} disabled={!modes.length}
                choices={[{ key: FOLLOW_SYSTEM, label: '跟随系统' }, ...modes]}
                onSelect={key => update(withDispatchDefaultPermissionMode(policy, agent.agent, key === FOLLOW_SYSTEM ? undefined : key))} />
            {((agentRow?.defaultModel && !savedModel) || (agentRow?.defaultEffort && !savedEffort) ||
                (agentRow?.defaultPermissionMode && !savedMode)) &&
                <Text style={caption}>部分已保存的默认选项当前不可用，派发仍受实际授权限制。</Text>}
            {!agentRow?.disabled && !agent.effectivePermission && <Text style={[styles.body, { color: theme.colors.textDestructive }]}>
                当前没有安全的默认权限，请恢复可用权限或明确选择已授权的模式。
            </Text>}
            {(agentRow?.defaultModel || agentRow?.defaultEffort) && <Pressable accessibilityRole="button"
                accessibilityLabel={`恢复 ${agent.label} 默认模型和推理强度`} style={styles.action}
                onPress={() => update(withDispatchModelDefaults(policy, agent.agent))}>
                <Text style={[styles.actionText, { color: theme.colors.textLink }]}>恢复系统模型和推理强度</Text>
            </Pressable>}
            {!!latest && <View style={styles.notice}>
                <Text style={[styles.body, { color: theme.colors.text }]}>设置已在别处修改。请核对后以最新版本为基准保留草稿，或放弃本地修改。</Text>
                <Pressable accessibilityRole="button" style={styles.action} onPress={() => {
                    setDraft({ base: latest, policy, source: live });
                    setConflict(undefined);
                    setStatus('');
                }}><Text style={[styles.actionText, { color: theme.colors.textLink }]}>以最新版本为基准保留草稿</Text></Pressable>
                <Pressable accessibilityRole="button" style={styles.action} onPress={() => {
                    setDraft(undefined);
                    setConflict(undefined);
                    setStatus('');
                }}><Text style={[styles.actionText, { color: theme.colors.textSecondary }]}>放弃本地修改</Text></Pressable>
            </View>}
            <View style={styles.buttons}>
                <Pressable accessibilityRole="button" accessibilityLabel="保存 Dot 派发模型设置" accessibilityState={{ disabled: !changed || saving || Boolean(latest) }}
                    disabled={!changed || saving || Boolean(latest)} onPress={() => void save(policy)}
                    style={[styles.button, { backgroundColor: theme.colors.button.primary.background }, (!changed || saving || latest) && styles.dimmed]}>
                    <Text style={[styles.buttonText, { color: theme.colors.button.primary.tint }]}>{saving ? '保存中…' : '保存设置'}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={account ? '恢复账号默认值' : '恢复账号继承'} accessibilityState={{ disabled: saving || Boolean(latest) || !canRestore }}
                    disabled={saving || Boolean(latest) || !canRestore} onPress={() => void restore()}
                    style={[styles.button, { borderWidth: 1, borderColor: theme.colors.divider }, (saving || latest) && styles.dimmed]}>
                    <Text style={[styles.buttonText, { color: theme.colors.text }]}>{account ? '恢复账号默认值' : '恢复账号继承'}</Text>
                </Pressable>
            </View>
            {status !== '' && <Text accessibilityLiveRegion="polite" style={[styles.body, { color: theme.colors.textSecondary }]}>{status}</Text>}
        </Card>
        {catalog.map(item => <Visibility key={item.agent} agent={item} policy={policy} update={update} management={management} />)}
    </View>;
}

function Visibility({ agent, policy, update, management }: {
    agent: DotDispatchAgentCatalog; policy: DotDispatchModelsPolicy; update: (next: DotDispatchModelsPolicy) => void; management: boolean;
}) {
    const { theme } = useUnistyles();
    const [expanded, setExpanded] = React.useState(false);
    const agentRow = policy.agents.find(row => row.agent === agent.agent);
    const visibleCount = agent.models.filter(model => !model.hiddenByAlias && !model.hidden).length;
    return <Card>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}
            style={styles.agentHeader}>
            <Text style={[styles.agentTitle, { color: theme.colors.text }]}>{agent.label} 可见性与权限</Text>
            <Text style={[styles.badge, { color: theme.colors.textSecondary }]}>{agentRow?.disabled ? '已停用' : `${visibleCount}/${agent.models.length} 个模型`}</Text>
            <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={18} color={theme.colors.textSecondary} />
        </Pressable>
        {expanded && <>
            {management && <Pressable accessibilityRole="switch" accessibilityState={{ checked: !agentRow?.disabled }}
                accessibilityLabel={`允许派发 ${agent.label}`} onPress={() => update(withExecutorEnabled(policy, agent.agent, !!agentRow?.disabled))}
                style={styles.modelRow}>
                <Check checked={!agentRow?.disabled} />
                <Text style={[styles.body, { color: theme.colors.text }]}>允许派发 {agent.label}</Text>
            </Pressable>}
            {!visibleCount && agent.models.length > 0 && <Text style={[styles.body, { color: theme.colors.textDestructive }]}>
                模型已全部隐藏，Dot 不能派发到 {agent.label}。
            </Text>}
            {agent.models.map(model => {
                const visible = !model.hiddenByAlias && !model.hidden;
                const hiddenEfforts = model.hiddenEfforts;
                return <View key={model.model} style={[styles.model, { borderTopColor: theme.colors.divider }]}>
                    <Pressable accessibilityRole="checkbox" disabled={model.hiddenByAlias} accessibilityState={{ checked: visible, disabled: model.hiddenByAlias }} accessibilityLabel={`${visible ? '隐藏' : '显示'} ${agent.label} 模型 ${model.label}`}
                        onPress={() => update(withDispatchModelVisible(policy, agent.agent, model.model, !visible, agent.modelIdentities))}
                        style={styles.modelRow}>
                        <Check checked={visible} />
                        <Text style={[styles.modelLabel, { color: visible ? theme.colors.text : theme.colors.textSecondary }]} numberOfLines={2}>{model.label}</Text>
                        <Text style={[styles.modelKey, { color: theme.colors.textSecondary }]} numberOfLines={1}>{model.model}</Text>
                    </Pressable>
                    {model.hiddenByAlias && <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>
                        当前默认模型已隐藏。请先在对应模型上恢复可见性。
                    </Text>}
                    {visible && model.efforts.length > 0 && <View style={styles.efforts}>
                        <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>可用于 Dot 的推理档位</Text>
                        {model.efforts.map(effort => {
                            const checked = !hiddenEfforts.includes(effort.key);
                            return <Pressable key={effort.key} accessibilityRole="checkbox" accessibilityState={{ checked }}
                                accessibilityLabel={`${checked ? '隐藏' : '显示'} ${model.label} 的推理强度 ${effort.label}`}
                                onPress={() => update(withDispatchEffortVisible(policy, agent.agent, model.model, effort.key, !checked, agent.modelIdentities))}
                                style={[styles.chip, { borderColor: checked ? theme.colors.textLink : theme.colors.divider }]}>
                                <Text style={[styles.chipText, { color: checked ? theme.colors.textLink : theme.colors.textSecondary }]}>{effort.label}</Text>
                            </Pressable>;
                        })}
                    </View>}
                </View>;
            })}
        </>}
        {(expanded || agent.automatic) && agent.permissionModes.length > 0 && <View style={[styles.permissions, { borderTopColor: theme.colors.divider }]}>
            <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>可用于 Dot 的权限模式</Text>
            {agent.automatic && <Text style={[styles.body, { color: theme.colors.textSecondary }]}>勾选并保存即授权给此机器。Full Access 等高权限可跳过审批，请按需选择。</Text>}
            {agent.agent === 'codex' && agent.permissionModes.some(mode => mode.key === 'yolo') &&
                <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>YOLO 无沙箱、免询问，可使用系统账号的全部权限。</Text>}
            {agent.agent === 'claude' && agent.permissionModes.some(mode => mode.key === 'bypassPermissions') &&
                <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>bypassPermissions 跳过审批。</Text>}
            {agent.permissionModes.map(mode => {
                const visible = agent.allowedModes.includes(mode.key);
                return <Pressable key={mode.key} accessibilityRole="checkbox" accessibilityState={{ checked: visible }}
                    accessibilityLabel={`${visible ? '隐藏' : '显示'} ${agent.label} 权限模式 ${mode.label}`}
                    onPress={() => update(withDispatchPermissionModeVisible(policy, agent.agent, mode.key, !visible, agent.automatic))}
                    style={styles.modelRow}>
                    <Check checked={visible} />
                    <View style={styles.permissionText}>
                        <View style={styles.permissionTitle}>
                            <Text style={[styles.modelLabel, { color: visible ? theme.colors.text : theme.colors.textSecondary }]} numberOfLines={1}>{mode.label}</Text>
                            <Text style={[styles.modelKey, { color: theme.colors.textSecondary }]} numberOfLines={1}>{mode.key}</Text>
                            {management && <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>{visible ? '已授权' : '未授权'}</Text>}
                        </View>
                        {!!mode.description && <Text style={[styles.permissionDescription, { color: theme.colors.textSecondary }]} numberOfLines={2}>{mode.description}</Text>}
                    </View>
                </Pressable>;
            })}
        </View>}
    </Card>;
}

export default React.memo(function DispatchModelsScreen() {
    const { credentials, isAuthenticated } = useAuth();
    const server = getServerUrl();
    if (!isAuthenticated || !credentials?.token) return null;
    return <ItemList containerStyle={styles.container}>
        <Settings key={JSON.stringify([server, credentials.token])} server={server} credentials={credentials} />
    </ItemList>;
});

const styles = StyleSheet.create(theme => ({
    container: { width: '100%', maxWidth: 720, alignSelf: 'center', paddingHorizontal: 12, paddingTop: 12, paddingBottom: 40 },
    stack: { gap: 12 },
    card: { padding: 16, gap: 6, borderWidth: 1, borderRadius: 12, backgroundColor: theme.colors.surfaceHigh },
    title: { fontSize: 18, fontWeight: '600', lineHeight: 26 },
    agentHeader: { minHeight: 40, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    agentTitle: { flex: 1, fontSize: 15, fontWeight: '600' },
    badge: { fontSize: 12 },
    body: { fontSize: 14, lineHeight: 22 },
    notice: { padding: 12, gap: 8, borderRadius: 10, backgroundColor: theme.colors.surfaceHighest },
    buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
    button: { minHeight: 44, minWidth: 120, paddingHorizontal: 16, justifyContent: 'center', alignItems: 'center', borderRadius: 10 },
    buttonText: { fontSize: 14, fontWeight: '600' },
    action: { minHeight: 40, justifyContent: 'center' },
    actionText: { fontSize: 14 },
    dimmed: { opacity: 0.5 },
    model: { paddingTop: 10, gap: 8, borderTopWidth: 1 },
    modelRow: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40 },
    modelLabel: { flex: 1, minWidth: 0, fontSize: 15, lineHeight: 21 },
    modelKey: { maxWidth: '45%', fontSize: 11 },
    efforts: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingLeft: 32 },
    permissions: { paddingTop: 10, gap: 8, borderTopWidth: 1 },
    permissionText: { flex: 1, minWidth: 0, gap: 2 },
    permissionTitle: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
    permissionDescription: { fontSize: 11, lineHeight: 16 },
    caption: { fontSize: 13, lineHeight: 19 },
    chip: { borderWidth: 1, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 6 },
    chipText: { fontSize: 12 },
}));
