import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { useFocusEffect } from '@react-navigation/native';
import { automationApprovalApi } from '@/auth/automationApproval';
import { machineLabels, machineShortID } from '@/sync/machineLabel';
import type { Machine } from '@/sync/storageTypes';
import { useAuth } from '@/auth/AuthContext';
import { ItemList } from '@/components/ItemList';
import { NativeOptionsPicker } from '@/components/NativeOptionsPicker';
import { DotChoicePicker } from '@/components/dots/DotDispatchDefaultsFields';
import { Modal } from '@/modal';
import { t } from '@/text';
import { getServerUrl } from '@/sync/serverConfig';
import { useAllMachines } from '@/sync/storage';
import { saveDotDispatchModelsPolicy, useDotDispatchModelsPolicy, type DotDispatchModelsValue } from '@/sync/dotDispatchModels';
import { collectDotDispatchCatalog, dispatchTargetsSchema, migrateDispatchPolicyForCatalog, readDispatchCatalog, type DispatchTarget, type AuthorizedDispatchCatalog, emptyDispatchPolicy, withDispatchModelDefaults,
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
type Selection = { target: DispatchTarget; account: boolean };

function Settings({ server, token }: Access) {
    const { theme } = useUnistyles();
    const machines = useAllMachines({ includeOffline: true });
    const label = machineLabels(machines);
    const api = React.useMemo(() => {
        try { return automationApprovalApi(server, () => `Bearer ${token}`); }
        catch { return null; }
    }, [server, token]);
    const [targets, setTargets] = React.useState<DispatchTarget[] | null>();
    const [selection, setSelection] = React.useState<Selection>();
    const [hint, setHint] = React.useState('');
    const [refresh, setRefresh] = React.useState(0);
    const editing = React.useRef({ changed: false, saving: false });
    useFocusEffect(React.useCallback(() => {
        let active = true;
        if (!api) { setTargets(null); return; }
        const read = async () => dispatchTargetsSchema.parse(await api.dispatchTargets()).targets;
        const load = async () => read();
        setHint('');
        load().then(
            targets => {
                if (!active) return;
                setTargets(targets);
                const first = targets.find(row => row.online) ?? targets[0];
                if (first) setSelection(previous => {
                    if (!previous) return { target: first, account: false };
                    if (targets.some(row => row.connectionID === previous.target.connectionID) || editing.current.changed || editing.current.saving) return previous;
                    const replacement = targets.find(row => row.machineID === previous.target.machineID);
                    return replacement ? { ...previous, target: replacement } : previous;
                });
            },
            () => { if (active) setTargets(null); },
        );
        return () => { active = false; };
    }, [api, refresh]));

    const target = selection ? targets?.find(row => row.machineID === selection.target.machineID
        && row.connectionID === selection.target.connectionID) : undefined;
    const account = selection?.account ?? false;
    const change = async (next: Selection) => {
        if (editing.current.saving || next.target.connectionID === target?.connectionID && next.account === account) return;
        if (editing.current.changed && !await Modal.confirm('放弃未保存的修改？', '切换后将重新读取对应的设置。',
            { cancelText: '取消', confirmText: '放弃并切换' })) return;
        editing.current = { changed: false, saving: false };
        setSelection(next);
    };
    if (targets === undefined) return <ActivityIndicator accessibilityLabel="正在读取授权机器" />;
    const byMachine = new Map<string, DispatchTarget>();
    for (const item of targets ?? []) {
        if (!byMachine.has(item.machineID) || !byMachine.get(item.machineID)?.online) byMachine.set(item.machineID, item);
    }
    const choices = [...byMachine].map(([key, item]) => ({
        key, label: label(key, item.workerName) + (item.online ? '' : ' · 离线'),
    }));
    const connections = targets?.filter(row => row.machineID === target?.machineID)
        .map(row => ({ key: row.connectionID, label: `${row.name} · ${machineShortID(row.connectionID)}`, item: row })) ?? [];
    const caption = [styles.caption, { color: theme.colors.textSecondary }];
    return <View style={styles.stack}>
        <Card>
            <Text style={[styles.title, { color: theme.colors.text }]}>派活模型</Text>
            {!targets ? <Text style={caption}>无法获取授权机器，请检查 Control 版本和连接。</Text>
                : !targets.length ? <Text style={caption}>暂未查到可派活和查询模型的连接。{hint || '请在助手连接核对模型查询（options.list）和创建任务（tasks.create）两项授权。'}</Text>
                : <>
                    <Text style={caption}>执行机器</Text>
                    <DotChoicePicker title="执行机器" choices={choices} disabled={choices.length === 1 && !!target}
                        value={target?.machineID ?? ''} label={choices.find(row => row.key === target?.machineID)?.label ?? '原连接已失效，请重新选择'}
                        onSelect={key => void change({ target: byMachine.get(key)!, account })} />
                    {target && <>
                        <Text style={caption}>授权目录来源</Text>
                        <DotChoicePicker title="授权连接" choices={connections} disabled={connections.length < 2}
                            value={target.connectionID} label={connections.find(row => row.key === target.connectionID)!.label}
                            onSelect={key => void change({ target: connections.find(row => row.key === key)!.item, account })} />
                        <Text style={caption}>编辑范围</Text>
                        <DotChoicePicker title="编辑范围" choices={[{ key: 'machine', label: '仅这台机器' }, { key: 'account', label: '账号默认值' }]}
                            disabled={false} value={account ? 'account' : 'machine'} label={account ? '账号默认值' : '仅这台机器'}
                            onSelect={key => void change({ target, account: key === 'account' })} />
                        {!target.online && <Text style={caption}>所选 Worker 离线，暂时无法读取授权目录。</Text>}
                    </>}
                </>}
            <Pressable accessibilityRole="button" onPress={() => setRefresh(n => n + 1)} style={styles.action}>
                <Text style={[styles.actionText, { color: theme.colors.textLink }]}>刷新授权目录</Text>
            </Pressable>
        </Card>
        {api && target?.online && <Editor key={JSON.stringify([target.machineID, target.connectionID, account])}
            server={server} token={token} api={api} target={target} account={account} editing={editing}
            machine={machines.find(row => row.id === target.machineID)} />}
    </View>;
}

function Editor({ server, token, target, account, api, machine, editing }: Access & Selection & {
    api: ReturnType<typeof automationApprovalApi>; machine?: Machine;
    editing: React.MutableRefObject<{ changed: boolean; saving: boolean }>;
}) {
    const { theme } = useUnistyles();
    const machineId = account ? undefined : target.machineID;
    const { value, reload, acceptSaved } = useDotDispatchModelsPolicy(server, token, machineId);
    const [live, setLive] = React.useState<AuthorizedDispatchCatalog | null>();
    const load = React.useCallback(async () => {
        const response = readDispatchCatalog(target, await api.dispatchCatalog(target.connectionID, target.machineID));
        if (account) delete response.management;
        return response;
    }, [api, target, account]);
    useFocusEffect(React.useCallback(() => {
        let active = true;
        setLive(undefined);
        load().then(result => { if (active) setLive(result); }, () => { if (active) setLive(null); });
        return () => { active = false; };
    }, [load]));
    const [draft, setDraft] = React.useState<{
        base: DotDispatchModelsValue; policy: DotDispatchModelsPolicy; source: AuthorizedDispatchCatalog;
    }>();
    const [conflict, setConflict] = React.useState<DotDispatchModelsValue>();
    const [status, setStatus] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const pending = React.useRef(false);
    const base = draft?.base ?? value;
    const policy = draft?.policy ?? base?.policy ?? emptyDispatchPolicy();
    const catalog = React.useMemo(() => live ? collectDotDispatchCatalog(live, machine, policy, t) : [], [live, machine, policy]);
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
        if (!base || base.machineId !== machineId || !live || pending.current || latest) return;
        pending.current = true;
        setSaving(true);
        setStatus('');
        try {
            const current = await load().catch(() => null);
            if (!current || JSON.stringify(current) !== JSON.stringify(live)) {
                setLive(current);
                setStatus('授权目录已变化，请核对后再保存。');
                return;
            }
            const payload = next ? migrateDispatchPolicyForCatalog(next, collectDotDispatchCatalog(current, machine, next, t)) : null;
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
        if (!base || base.machineId !== machineId || !live || pending.current || latest) return;
        const confirmed = await Modal.confirm(account ? '恢复账号默认值？' : '恢复继承账号设置？',
            account ? '清除整个账号的隐藏和默认值，所有继承账号设置的机器都会受到影响。机器专属设置保留。'
                : '清除这台机器的专属设置，今后跟随账号默认值。', { cancelText: '取消', confirmText: '确认恢复' });
        if (confirmed) await save(account ? emptyDispatchPolicy() : null);
    };

    if (live === null) return <Card><Text style={[styles.body, { color: theme.colors.textSecondary }]}>
        无法核实这条连接的授权目录。请检查连接和 Worker 版本后刷新。
    </Text></Card>;
    if (value === null) return <Card>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>无法读取 Dot 派发模型设置。</Text>
        <Pressable accessibilityRole="button" onPress={reload} style={styles.action}><Text style={[styles.actionText, { color: theme.colors.textLink }]}>重试读取</Text></Pressable>
    </Card>;
    if (!live || !value) return <Card>
        <ActivityIndicator accessibilityLabel="正在读取 Dot 派发模型设置" color={theme.colors.textSecondary} />
    </Card>;

    // A removed choice must not remain in a draft and be saved invisibly on retry.
    if (changed && draft && live !== draft.source && JSON.stringify(live) !== JSON.stringify(draft.source)) return <Card>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>授权目录已变化，原草稿暂停保存。可以刷新授权目录或放弃草稿后重新编辑。</Text>
        <Pressable accessibilityRole="button" style={styles.action} onPress={() => {
            setDraft(undefined); setConflict(undefined); setStatus(''); reload();
        }}><Text style={[styles.actionText, { color: theme.colors.textLink }]}>放弃草稿并重新读取</Text></Pressable>
    </Card>;
    if (!catalog.length && !live.management) return <Card><Text style={[styles.body, { color: theme.colors.textSecondary }]}>
        {live.fixedAgent ? '这条连接只允许固定启动，无法自定义选项。' : '这条连接当前没有可配置的执行器。'}
    </Text></Card>;
    return <View style={styles.stack}>
        <Card>
            <Text style={[styles.title, { color: theme.colors.text }]}>{account ? '账号默认值' : value.inherited ? '当前继承账号设置' : '机器专属设置'}</Text>
            <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                {account ? '修改会影响所有继承账号设置的机器。这里只列出所选连接的授权选项。'
                    : '保存后，这台机器将独立使用整份设置。每条连接仍受各自授权限制。'}
            </Text>
            <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                在可用范围内，依次采用当次选择、Dot 默认值、机器专属设置或继承的账号设置，最后跟随执行器默认值。
            </Text>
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
        {live.management && <Card>
            <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>机器探测结果 · 每个 Dot 还需在「机器与派活」中允许对应执行器和权限。保存后下次派活生效。</Text>
            {live.management.unavailable?.map(row => <Text key={row.agent} style={[styles.body, { color: theme.colors.textSecondary }]}>
                {row.agent} · {row.reason === 'not_installed' ? 'Worker 未找到可执行文件，请检查安装和 PATH'
                    : row.reason === 'authentication' ? '请检查登录状态' : '能力目录待刷新'}
            </Text>)}
            {live.management.supported.map(row => {
                const editable = catalog.find(item => item.agent === row.agent);
                const blocked = row.permissionModes.filter(key => !editable?.permissionModes.some(mode => mode.key === key));
                const models = row.models.filter(key => !editable?.models.some(model => model.model === key));
                return <Text key={row.agent} style={[styles.body, { color: theme.colors.text }]}>
                    {row.agent} · {row.models.length} 个模型 · {editable ? editable.automatic ? '自动发现' : '按注册授权' : '执行器未授权'}
                    {(blocked.length > 0 || models.length > 0) && ` · 注册或连接限制 ${[...blocked, ...models].join('、')}`}
                </Text>;
            })}
            {!catalog.length && <Text style={[styles.body, { color: theme.colors.textSecondary }]}>无可派执行器。请检查安装、登录和连接授权后刷新目录。</Text>}
        </Card>}
        {catalog.map(agent => {
            const agentRow = policy.agents.find(row => row.agent === agent.agent);
            const visibleCount = agent.models.filter(model => !model.hiddenByAlias && !model.hidden).length;
            const everyModelHidden = agent.models.length > 0 && visibleCount === 0;
            const visiblePermissionModes = agent.permissionModes.filter(mode => agent.allowedModes.includes(mode.key));
            const savedDefaultMode = agentRow?.defaultPermissionMode;
            const defaultModeAvailable = !!savedDefaultMode && visiblePermissionModes.some(mode => mode.key === savedDefaultMode);
            const selectedDefaultKey = defaultModeAvailable ? savedDefaultMode! : FOLLOW_SYSTEM;
            const selectedDefaultLabel = selectedDefaultKey === FOLLOW_SYSTEM
                ? '跟随系统'
                : visiblePermissionModes.find(mode => mode.key === selectedDefaultKey)?.label ?? selectedDefaultKey;
            const models = agent.availableModels;
            const systemModel = agent.systemModel;
            const savedModel = models.find(m => m.model === agent.savedDefaultModel);
            const effectiveModel = savedModel ?? systemModel;
            const efforts = effectiveModel?.efforts ?? [];
            const savedEffort = efforts.find(e => e.key === agentRow?.defaultEffort && (!agentRow.defaultModel || savedModel));
            const systemLabel = systemModel ? `跟随系统 · ${systemModel.label}` : '跟随系统';
            return <Card key={agent.agent}>
                {live.management && <Pressable accessibilityRole="switch" accessibilityState={{ checked: !agentRow?.disabled }}
                    accessibilityLabel={`允许派发 ${agent.label}`} onPress={() => update(withExecutorEnabled(policy, agent.agent, !!agentRow?.disabled))}
                    style={styles.modelRow}>
                    <Check checked={!agentRow?.disabled} />
                    <Text style={[styles.body, { color: theme.colors.text }]}>允许派发 {agent.label} · {agentRow?.disabled ? '已停用' : `生效默认权限 ${agent.effectivePermission ?? '无'}`}</Text>
                </Pressable>}
                <View style={styles.agentHeader}>
                    <Text accessibilityRole="header" style={[styles.agentTitle, { color: theme.colors.text }]}>{agent.label}</Text>
                    <Text style={[styles.badge, { color: theme.colors.textSecondary }]}>{visibleCount}/{agent.models.length} 个模型</Text>
                </View>
                <View style={styles.defaultMode}>
                    <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>默认模型</Text>
                    <DotChoicePicker title={`${agent.label} 默认模型`} value={savedModel?.model ?? FOLLOW_SYSTEM}
                        label={savedModel?.label ?? systemLabel} disabled={false}
                        choices={[{ key: FOLLOW_SYSTEM, label: systemLabel }, ...models.map(m => ({ key: m.model, label: m.label }))]}
                        onSelect={key => {
                            const next = key === FOLLOW_SYSTEM ? systemModel : models.find(m => m.model === key);
                            update(withDispatchModelDefaults(policy, agent.agent, key === FOLLOW_SYSTEM ? undefined : key,
                                next?.efforts.some(e => e.key === agentRow?.defaultEffort) ? agentRow?.defaultEffort : undefined, agent.modelIdentities));
                        }} />
                    <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>默认推理强度</Text>
                    <DotChoicePicker title={`${agent.label} 默认推理强度`} value={savedEffort?.key ?? FOLLOW_SYSTEM}
                        label={savedEffort?.label ?? '跟随系统'} disabled={false}
                        choices={[{ key: FOLLOW_SYSTEM, label: '跟随系统' }, ...efforts]}
                        onSelect={key => update(withDispatchModelDefaults(policy, agent.agent, savedModel?.model,
                            key === FOLLOW_SYSTEM ? undefined : key, agent.modelIdentities))} />
                    {!efforts.length && <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>当前默认模型没有已确认的可选推理档位。可选择一个已上报档位的模型。</Text>}
                    {((agentRow?.defaultModel && !savedModel) || (agentRow?.defaultEffort && !savedEffort)) &&
                        <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>已保存的默认选项当前不可用，派发时会使用可用的默认值。</Text>}
                    {(agentRow?.defaultModel || agentRow?.defaultEffort) && <Pressable accessibilityRole="button"
                        accessibilityLabel={`恢复 ${agent.label} 默认模型和推理强度`} style={styles.action}
                        onPress={() => update(withDispatchModelDefaults(policy, agent.agent))}>
                        <Text style={[styles.actionText, { color: theme.colors.textLink }]}>恢复此执行器的系统模型和推理强度</Text>
                    </Pressable>}
                </View>
                {everyModelHidden && <Text style={[styles.body, { color: theme.colors.textDestructive }]}>
                    该执行器的模型已全部隐藏，Dot 不能派发到 {agent.label}。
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
                {agent.permissionModes.length > 0 && <View style={[styles.permissions, { borderTopColor: theme.colors.divider }]}>
                    <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>可用于 Dot 的权限模式</Text>
                    {agent.automatic && <Text style={[styles.body, { color: theme.colors.textSecondary }]}>勾选并保存即授权给此机器。Full Access 等高权限可跳过审批，请按需选择。</Text>}
                    {agent.agent === 'codex' && <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>
                        Workspace（safe-yolo）在工作区沙箱内免询问。YOLO 无沙箱、免询问，可使用当前系统账号的全部权限。默认仍为 Default，可选不代表自动选中。
                    </Text>}
                    {agent.agent === 'claude' && <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>
                        Claude Code 使用独立的权限模式。bypassPermissions 跳过审批。
                    </Text>}
                    {agent.agent === 'codex' && !agent.permissionModes.some(mode => mode.key === 'yolo') && (
                        <Text style={[styles.caption, { color: theme.colors.textSecondary }]} testID="dispatch-permission-unavailable-codex">
                            当前连接或执行端未提供 YOLO（旧版四档登记请升级该电脑客户端；受限连接按原限制保留）。
                        </Text>
                    )}
                    {agent.agent === 'claude' && !agent.permissionModes.some(mode => mode.key === 'bypassPermissions') && (
                        <Text style={[styles.caption, { color: theme.colors.textSecondary }]} testID="dispatch-permission-unavailable-claude">
                            当前执行器或连接范围未开放 bypassPermissions（Claude 独立授权，不与 Codex YOLO 互通）。
                        </Text>
                    )}
                    {!agent.effectivePermission && <Text style={[styles.body, { color: theme.colors.textDestructive }]}>
                        {agent.label} 当前不能派发。请恢复系统默认权限，或明确选择一个已授权的可见权限。
                    </Text>}
                    <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>
                        跟随系统时，隐藏默认权限后只会自动选择不高于原权限的可见档位。
                    </Text>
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
                                    {!!live.management && <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>{visible ? '已授权' : '未授权'}</Text>}
                                </View>
                                {!!mode.description && <Text style={[styles.permissionDescription, { color: theme.colors.textSecondary }]} numberOfLines={2}>{mode.description}</Text>}
                            </View>
                        </Pressable>;
                    })}
                    {visiblePermissionModes.length > 0 && <View style={styles.defaultMode}>
                        <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>默认权限</Text>
                        <View style={styles.defaultModeRow}>
                            <View style={styles.defaultModeTrigger}>
                                <NativeOptionsPicker
                                    title={`${agent.label} 默认权限`}
                                    triggerLabel={selectedDefaultLabel}
                                    selectedKey={selectedDefaultKey}
                                    onSelect={key => update(withDispatchDefaultPermissionMode(policy, agent.agent,
                                        key === FOLLOW_SYSTEM ? undefined : key))}
                                    sections={[{
                                        key: 'default-permission',
                                        options: [
                                            { key: FOLLOW_SYSTEM, label: '跟随系统' },
                                            ...visiblePermissionModes.map(mode => ({ key: mode.key, label: mode.label })),
                                        ],
                                    }]}
                                >
                                    <Text style={[styles.defaultModeValue, { color: theme.colors.text }]} numberOfLines={1}>{selectedDefaultLabel}</Text>
                                </NativeOptionsPicker>
                            </View>
                            <Ionicons name="chevron-down" size={18} color={theme.colors.textSecondary} />
                        </View>
                        <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>
                            未指定权限时使用该默认；当次明确指定的权限优先。实际生效还需同时通过连接与 Worker 授权，不可用时跟随系统安全默认。
                        </Text>
                        {!!savedDefaultMode && !defaultModeAvailable && <Text style={[styles.caption, { color: theme.colors.textDestructive }]}>
                            已保存的默认权限当前不可用，请核对所选连接的权限。
                        </Text>}
                    </View>}
                </View>}
            </Card>;
        })}
    </View>;
}

export default React.memo(function DispatchModelsScreen() {
    const { credentials, isAuthenticated } = useAuth();
    const server = getServerUrl();
    if (!isAuthenticated || !credentials?.token) return null;
    return <ItemList>
        <Settings key={JSON.stringify([server, credentials.token])} server={server} token={credentials.token} />
    </ItemList>;
});

const styles = StyleSheet.create(theme => ({
    stack: { gap: 12, paddingTop: 8, paddingBottom: 40 },
    card: { padding: 18, gap: 12, borderWidth: 1, borderRadius: 12, backgroundColor: theme.colors.surfaceHigh },
    title: { fontSize: 18, fontWeight: '600', lineHeight: 26 },
    agentHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    agentTitle: { fontSize: 16, fontWeight: '600' },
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
    defaultMode: { gap: 6, paddingTop: 4 },
    defaultModeRow: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40 },
    defaultModeTrigger: { flex: 1, minWidth: 0 },
    defaultModeValue: { fontSize: 15, lineHeight: 21 },
    caption: { fontSize: 12 },
    chip: { borderWidth: 1, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 6 },
    chipText: { fontSize: 12 },
}));
