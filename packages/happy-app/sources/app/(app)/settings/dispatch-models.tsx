import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { useAuth } from '@/auth/AuthContext';
import { ItemList } from '@/components/ItemList';
import { NativeOptionsPicker } from '@/components/NativeOptionsPicker';
import { DotChoicePicker } from '@/components/dots/DotDispatchDefaultsFields';
import { Modal } from '@/modal';
import { t } from '@/text';
import { getServerUrl } from '@/sync/serverConfig';
import { useAllMachines } from '@/sync/storage';
import { saveDotDispatchModelsPolicy, useDotDispatchModelsPolicy, type DotDispatchModelsValue } from '@/sync/dotDispatchModels';
import { collectDotDispatchCatalog, countDispatchDefaults, countHiddenDispatchChoices, emptyDispatchPolicy, withDispatchModelDefaults,
    withDispatchDefaultPermissionMode, withDispatchEffortVisible, withDispatchModelVisible, withDispatchPermissionModeVisible } from '@/sync/dotDispatchModelCatalog';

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

function Editor({ server, token }: { server: string; token: string }) {
    const { theme } = useUnistyles();
    const machines = useAllMachines({ includeOffline: true });
    const { value, reload, acceptSaved } = useDotDispatchModelsPolicy(server, token);
    const [draft, setDraft] = React.useState<{ base: DotDispatchModelsValue; policy: DotDispatchModelsPolicy }>();
    const [conflict, setConflict] = React.useState<DotDispatchModelsValue>();
    const [status, setStatus] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const pending = React.useRef(false);
    const base = draft?.base ?? value;
    const policy = draft?.policy ?? base?.policy ?? emptyDispatchPolicy();
    const catalog = React.useMemo(() => collectDotDispatchCatalog(machines, policy, t), [machines, policy]);
    const hidden = countHiddenDispatchChoices(policy);
    const defaults = countDispatchDefaults(policy);
    const savedHidden = countHiddenDispatchChoices(base?.policy ?? emptyDispatchPolicy());
    const savedDefaults = countDispatchDefaults(base?.policy ?? emptyDispatchPolicy());
    const changed = !!draft && JSON.stringify(draft.policy) !== JSON.stringify(draft.base.policy);
    const latest = draft && value && value.version > (conflict?.version ?? draft.base.version) ? value : conflict;
    const summary = [
        hidden.models || hidden.efforts || hidden.permissionModes
            ? `当前隐藏 ${hidden.models} 个模型、${hidden.efforts} 个推理档位、${hidden.permissionModes} 个权限模式`
            : '',
        defaults ? `已设置 ${defaults} 项自定义默认值` : '',
    ].filter(Boolean).join('；') || '当前没有隐藏任何选项，Dot 使用连接授权的完整目录';

    const update = (next: DotDispatchModelsPolicy) => {
        if (!base) return;
        setDraft({ base, policy: next });
        setStatus('');
    };
    const save = async (next: DotDispatchModelsPolicy) => {
        if (!base || pending.current || latest) return;
        pending.current = true;
        setSaving(true);
        setStatus('');
        try {
            const result = await saveDotDispatchModelsPolicy(server, token, base.version, next, base.defaultsVersion);
            if (result.saved) {
                acceptSaved(result.current);
                setDraft(undefined);
                setConflict(undefined);
                setStatus('已保存。设置用于后续派发和 Dot 对话模型选择。');
            } else {
                setConflict(result.current);
                setStatus('设置已在别处修改，你的草稿已保留。');
            }
        } catch {
            setStatus('暂时无法确认保存结果，草稿已保留。可以重试。');
        } finally {
            pending.current = false;
            setSaving(false);
        }
    };
    const restore = async () => {
        if (!base || pending.current || latest) return;
        const confirmed = await Modal.confirm('恢复 Dot 派发模型默认值', '清除账号的隐藏选项以及默认模型、推理强度和权限，恢复各执行器的系统默认值。保存后立即生效。',
            { cancelText: '取消', confirmText: '恢复默认' });
        if (confirmed) await save(emptyDispatchPolicy());
    };

    if (value === null) return <Card>
        <Text style={[styles.body, { color: theme.colors.textSecondary }]}>无法读取 Dot 派发模型设置。</Text>
        <Pressable accessibilityRole="button" onPress={reload} style={styles.action}><Text style={[styles.actionText, { color: theme.colors.textLink }]}>重试读取</Text></Pressable>
    </Card>;
    if (!value) return <Card>
        <ActivityIndicator accessibilityLabel="正在读取 Dot 派发模型设置" color={theme.colors.textSecondary} />
    </Card>;

    return <View style={styles.stack}>
        <Card>
            <Text style={[styles.title, { color: theme.colors.text }]}>可供 Dot 派发的模型</Text>
            <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                勾选的模型和推理档位可用于后续派发。创建或编辑 Dot 主对话时，只显示对应宿主也支持的选项。当次派发明确指定的选项和 Dot 专属设置优先于账号默认值。
            </Text>
            <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                {summary}。{hidden.models || hidden.efforts || hidden.permissionModes
                    ? '被隐藏的选项仍会列在这里，可随时重新勾选。' : ''}
            </Text>
            {!!latest && <View style={styles.notice}>
                <Text style={[styles.body, { color: theme.colors.text }]}>设置已在别处修改（当前版本 v{latest.version}）。请核对后以最新版本为基准保留草稿，或放弃本地修改。</Text>
                <Pressable accessibilityRole="button" style={styles.action} onPress={() => {
                    setDraft({ base: latest, policy });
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
                <Pressable accessibilityRole="button" accessibilityLabel="恢复 Dot 派发模型默认值" accessibilityState={{ disabled: saving || Boolean(latest) || (!savedHidden.models && !savedHidden.efforts && !savedHidden.permissionModes && !savedDefaults && !changed) }}
                    disabled={saving || Boolean(latest) || (!savedHidden.models && !savedHidden.efforts && !savedHidden.permissionModes && !savedDefaults && !changed)} onPress={() => void restore()}
                    style={[styles.button, { borderWidth: 1, borderColor: theme.colors.divider }, (saving || latest) && styles.dimmed]}>
                    <Text style={[styles.buttonText, { color: theme.colors.text }]}>恢复默认</Text>
                </Pressable>
            </View>
            {status !== '' && <Text accessibilityLiveRegion="polite" style={[styles.body, { color: theme.colors.textSecondary }]}>{status}</Text>}
        </Card>
        {catalog.length === 0 && <Card>
            <Text style={[styles.body, { color: theme.colors.textSecondary }]}>尚未收到任何机器的模型目录。机器联网并上报目录后，这里会列出可派发的模型。</Text>
        </Card>}
        {catalog.map(agent => {
            const agentRow = policy.agents.find(row => row.agent === agent.agent);
            const agentHidden = countHiddenDispatchChoices({ version: 1, agents: agentRow ? [agentRow] : [] });
            const everyModelHidden = agent.models.every(model => agentRow?.hiddenModels.includes(model.model));
            const visiblePermissionModes = agent.permissionModes.filter(mode => !(agentRow?.hiddenPermissionModes ?? []).includes(mode.key));
            const savedDefaultMode = agentRow?.defaultPermissionMode;
            const defaultModeAvailable = !!savedDefaultMode && visiblePermissionModes.some(mode => mode.key === savedDefaultMode);
            const selectedDefaultKey = defaultModeAvailable ? savedDefaultMode! : FOLLOW_SYSTEM;
            const selectedDefaultLabel = selectedDefaultKey === FOLLOW_SYSTEM
                ? '跟随系统'
                : visiblePermissionModes.find(mode => mode.key === selectedDefaultKey)?.label ?? selectedDefaultKey;
            const savedDefaultLabel = agent.permissionModes.find(mode => mode.key === savedDefaultMode)?.label ?? savedDefaultMode;
            const models = agent.availableModels;
            const systemModel = agent.systemModels.length === 1 ? models.find(m => m.model === agent.systemModels[0]) : undefined;
            const savedModel = models.find(m => m.model === agentRow?.defaultModel);
            const effectiveModel = savedModel ?? systemModel;
            const efforts = effectiveModel?.efforts ?? [];
            const savedEffort = efforts.find(e => e.key === agentRow?.defaultEffort && (!agentRow.defaultModel || savedModel));
            const systemLabel = systemModel ? `跟随系统 · ${systemModel.label}` : '跟随系统';
            return <Card key={agent.agent}>
                <View style={styles.agentHeader}>
                    <Text accessibilityRole="header" style={[styles.agentTitle, { color: theme.colors.text }]}>{agent.label}</Text>
                    <Text style={[styles.badge, { color: theme.colors.textSecondary }]}>{agent.models.length - agentHidden.models}/{agent.models.length} 个模型</Text>
                </View>
                <View style={styles.defaultMode}>
                    <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>默认模型</Text>
                    <DotChoicePicker title={`${agent.label} 默认模型`} value={savedModel?.model ?? FOLLOW_SYSTEM}
                        label={savedModel?.label ?? systemLabel} disabled={false}
                        choices={[{ key: FOLLOW_SYSTEM, label: systemLabel }, ...models.map(m => ({ key: m.model, label: m.label }))]}
                        onSelect={key => {
                            const next = key === FOLLOW_SYSTEM ? systemModel : models.find(m => m.model === key);
                            update(withDispatchModelDefaults(policy, agent.agent, key === FOLLOW_SYSTEM ? undefined : key,
                                next?.efforts.some(e => e.key === agentRow?.defaultEffort) ? agentRow?.defaultEffort : undefined));
                        }} />
                    <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>默认推理强度</Text>
                    <DotChoicePicker title={`${agent.label} 默认推理强度`} value={savedEffort?.key ?? FOLLOW_SYSTEM}
                        label={savedEffort?.label ?? '跟随系统'} disabled={false}
                        choices={[{ key: FOLLOW_SYSTEM, label: '跟随系统' }, ...efforts]}
                        onSelect={key => update(withDispatchModelDefaults(policy, agent.agent, savedModel?.model,
                            key === FOLLOW_SYSTEM ? undefined : key))} />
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
                    const row = policy.agents.find(item => item.agent === agent.agent);
                    const visible = !row?.hiddenModels.includes(model.model);
                    const hiddenEfforts = row?.hiddenEfforts[model.model] ?? [];
                    return <View key={model.model} style={[styles.model, { borderTopColor: theme.colors.divider }]}>
                        <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: visible }} accessibilityLabel={`${visible ? '隐藏' : '显示'} ${agent.label} 模型 ${model.label}`}
                            onPress={() => update(withDispatchModelVisible(policy, agent.agent, model.model, !visible))}
                            style={styles.modelRow}>
                            <Check checked={visible} />
                            <Text style={[styles.modelLabel, { color: visible ? theme.colors.text : theme.colors.textSecondary }]} numberOfLines={2}>{model.label}</Text>
                            <Text style={[styles.modelKey, { color: theme.colors.textSecondary }]} numberOfLines={1}>{model.model}</Text>
                        </Pressable>
                        {visible && model.efforts.length > 0 && <View style={styles.efforts}>
                            <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>可用于 Dot 的推理档位</Text>
                            {model.efforts.map(effort => {
                                const checked = !hiddenEfforts.includes(effort.key);
                                return <Pressable key={effort.key} accessibilityRole="checkbox" accessibilityState={{ checked }}
                                    accessibilityLabel={`${checked ? '隐藏' : '显示'} ${model.label} 的推理强度 ${effort.label}`}
                                    onPress={() => update(withDispatchEffortVisible(policy, agent.agent, model.model, effort.key, !checked))}
                                    style={[styles.chip, { borderColor: checked ? theme.colors.textLink : theme.colors.divider }]}>
                                    <Text style={[styles.chipText, { color: checked ? theme.colors.textLink : theme.colors.textSecondary }]}>{effort.label}</Text>
                                </Pressable>;
                            })}
                        </View>}
                    </View>;
                })}
                {agent.permissionModes.length > 0 && <View style={[styles.permissions, { borderTopColor: theme.colors.divider }]}>
                    <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>可用于 Dot 的权限模式</Text>
                    {agentHidden.permissionModes === agent.permissionModes.length && <Text style={[styles.body, { color: theme.colors.textDestructive }]}>
                        该执行器的权限模式已全部隐藏，Dot 不能派发到 {agent.label}。
                    </Text>}
                    <Text style={[styles.caption, { color: theme.colors.textSecondary }]}>
                        跟随系统时，系统默认档位被隐藏后只会自动选择不高于原默认权限的可见档位；没有安全档位时不会向该执行器派发。
                    </Text>
                    {agent.permissionModes.map(mode => {
                        const visible = !(agentRow?.hiddenPermissionModes ?? []).includes(mode.key);
                        return <Pressable key={mode.key} accessibilityRole="checkbox" accessibilityState={{ checked: visible }}
                            accessibilityLabel={`${visible ? '隐藏' : '显示'} ${agent.label} 权限模式 ${mode.label}`}
                            onPress={() => update(withDispatchPermissionModeVisible(policy, agent.agent, mode.key, !visible))}
                            style={styles.modelRow}>
                            <Check checked={visible} />
                            <View style={styles.permissionText}>
                                <View style={styles.permissionTitle}>
                                    <Text style={[styles.modelLabel, { color: visible ? theme.colors.text : theme.colors.textSecondary }]} numberOfLines={1}>{mode.label}</Text>
                                    <Text style={[styles.modelKey, { color: theme.colors.textSecondary }]} numberOfLines={1}>{mode.key}</Text>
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
                            已保存的默认权限「{savedDefaultLabel}」当前不可用，Dot 会按系统默认处理。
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
        <Editor key={JSON.stringify([server, credentials.token])} server={server} token={credentials.token} />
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
