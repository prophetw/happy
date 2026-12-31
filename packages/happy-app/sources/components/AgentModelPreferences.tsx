import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useLocalSearchParams, useRouter } from 'expo-router';
import type { DotDispatchModelsAgent, DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { useFocusEffect } from '@react-navigation/native';
import { automationApprovalApi } from '@/auth/automationApproval';
import { collectMachineCatalog, dispatchMachineReader, dispatchMachineChoices } from '@/sync/dotDispatchMachines';
import type { AuthorizedDispatchCatalog, DispatchTargets } from '@/sync/dotDispatchModelCatalog';
import { useAuth } from '@/auth/AuthContext';
import { getServerUrl } from '@/sync/serverConfig';
import { useSettingMutable } from '@/sync/storage';
import type { Machine } from '@/sync/storageTypes';
import { agentKeys, setAgentDefaultOverride, type AgentKey } from '@/sync/agentDefaults';
import { useDotDispatchModelsPolicy, saveDotDispatchModelsPolicy } from '@/sync/dotDispatchModels';
import { withDispatchModelVisible } from '@/sync/dotDispatchModelCatalog';
import { AUTO_EFFORT, sessionModelOptions } from '@/sync/sessionModelOptions';
import { getHarnessName, isRetiredHarness } from '@/utils/harnessCatalog';
import { DotChoicePicker } from './dots/DotDispatchDefaultsFields';
import { AgentModelVisibility } from './AgentModelVisibility';
import { ItemGroup } from './ItemGroup';
import { Item } from './Item';

const agents = agentKeys.filter(key => !isRetiredHarness(key));
type Row = DotDispatchModelsAgent;
const hasOld = (row?: Row) => Boolean(row && (row.defaultModel || row.defaultEffort || row.hiddenModels.length || Object.keys(row.hiddenEfforts).length));

export function AgentModelPreferences({ machines }: { machines: { name: string; happyMachine: Machine | null; online: boolean }[] }) {
    const { theme: { colors } } = useUnistyles();
    const router = useRouter();
    const { fromDot, model, effort, machineID } = useLocalSearchParams<{
        fromDot?: string; model?: string; effort?: string; machineID?: string;
    }>();
    const [reviewDot, setReviewDot] = React.useState(Boolean(fromDot && (model || effort)));
    const token = useAuth().credentials?.token;
    const server = getServerUrl();
    const account = useDotDispatchModelsPolicy(server, token);
    const [legacy, setLegacy] = useSettingMutable('agentDefaultOverrides');
    const [machineId, setMachine] = React.useState<string | undefined>(machineID);
    const [agent, setAgent] = React.useState<AgentKey>(agents.find(key => key === fromDot) ?? 'codex');
    const [expanded, setExpanded] = React.useState(false);
    const [status, setStatus] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const reader = React.useMemo(() => {
        try { return token && dispatchMachineReader(automationApprovalApi(server, () => 'Bearer ' + token)); }
        catch { return undefined; }
    }, [server, token]);
    const [targets, setTargets] = React.useState<DispatchTargets>();
    const [grants, setGrants] = React.useState<{ id: string; rows: AuthorizedDispatchCatalog[] }>();
    useFocusEffect(React.useCallback(() => {
        let active = true;
        if (reader) reader.targets().then(value => { if (active) setTargets(value); },
            () => { if (active) setTargets(undefined); });
        return () => { active = false; };
    }, [reader]));
    const nativeChoices = machines.filter(item => item.happyMachine).map(item => ({
        key: item.happyMachine!.id, online: item.online, label: item.name + (item.online ? '' : ' · 离线'), machine: item.happyMachine!,
    }));
    const remoteChoices = dispatchMachineChoices(targets?.targets ?? [], [])
        .filter(item => !nativeChoices.some(other => other.key === item.key)).map(item => ({ ...item, machine: undefined }));
    const choices = [...nativeChoices, ...remoteChoices].sort((a, b) => Number(b.online) - Number(a.online));
    const selected = choices.find(choice => choice.key === machineId) ?? choices[0];
    React.useEffect(() => {
        let active = true;
        setGrants(undefined);
        if (reader && targets && selected?.online && !selected.machine) {
            const id = selected.key;
            reader.catalog(targets, id, true).then(rows => { if (active) setGrants({ id, rows }); },
                () => { if (active) setStatus('未能读取机器目录，请检查授权。'); });
        }
        return () => { active = false; };
    }, [reader, targets, selected?.key, selected?.online, selected?.machine]);
    const local = useDotDispatchModelsPolicy(server, selected && token, selected?.key);
    const base = account.value;
    const policy = base?.policy;
    const row = policy?.agents.find(item => item.agent === agent);
    const oldMachine = local.value?.machinePolicy?.agents.find(item => item.agent === agent);
    const old = legacy[agent];
    const worker = policy && grants && grants.id === selected?.key
        ? collectMachineCatalog(grants.rows, false, undefined, policy, String).agents.find(item => item.agent === agent)
        : undefined;
    const options = sessionModelOptions(agent, selected?.machine?.metadata, row, undefined, worker);
    const { models, efforts, candidates, hidden, identities } = options;
    const visibilityItems = [...new Set([...candidates.map(item => item.key), ...(row?.hiddenModels ?? [])])]
        .map(key => ({
            key,
            label: candidates.find(item => item.key === key)?.name
                ?? identities.find(item => item.model === key)?.label
                ?? key,
        }));
    const muted = { color: colors.textSecondary, fontSize: 13, lineHeight: 19 };
    const line = { borderColor: colors.divider, borderWidth: 1, borderRadius: 10, padding: 12 };
    const pending = (key: AgentKey) => legacy[key]?.modelMode || legacy[key]?.effortLevel
        || hasOld(local.value?.machinePolicy?.agents.find(item => item.agent === key))
        || Object.keys(policy?.agents.find(item => item.agent === key)?.hiddenEfforts ?? {}).length;
    const patch = (changes: Partial<Row>): DotDispatchModelsPolicy => ({
        version: 1, agents: [...policy!.agents.filter(item => item.agent !== agent),
            { agent, hiddenModels: [], hiddenEfforts: {}, ...row, ...changes }],
    });
    async function save(next: DotDispatchModelsPolicy, resolve?: 'session' | 'machine' | 'dot') {
        if (!base || !token || saving) return;
        setSaving(true);
        setStatus('');
        try {
            const result = await saveDotDispatchModelsPolicy(server, token, base.version, next, base.defaultsVersion);
            account.acceptSaved(result.current);
            if (!result.saved) {
                setStatus('账号偏好已在别处修改，已读取最新值，请重新核对。');
                return;
            }
            if (resolve === 'dot') setReviewDot(false);
            if (resolve === 'session') {
                setLegacy(setAgentDefaultOverride(setAgentDefaultOverride(legacy, agent, 'modelMode', null), agent, 'effortLevel', null));
            }
            if (resolve === 'machine' && selected && local.value?.machinePolicy) {
                const cleaned = local.value.machinePolicy.agents.map(item => item.agent !== agent ? item : {
                    ...item, defaultModel: undefined, defaultEffort: undefined, hiddenModels: [], hiddenEfforts: {},
                });
                const result = await saveDotDispatchModelsPolicy(server, token, local.value.version,
                    { version: 1, agents: cleaned }, undefined, selected.key);
                local.acceptSaved(result.current);
                if (!result.saved) {
                    setStatus('账号已保存。机器设置已变更，旧值保留，请重新核对。');
                    return;
                }
            }
            setStatus('已保存到账号');
        } catch {
            setStatus('无法确认保存结果，请刷新后核对。');
        } finally { setSaving(false); }
    }
    const action = (label: string, onPress: () => void) => <Pressable accessibilityRole="button" disabled={saving} onPress={onPress}>
        <Text style={{ color: colors.textLink, paddingVertical: 8 }}>{label}</Text>
    </Pressable>;
    function review(source: 'session' | 'machine' | 'dot', model?: string, effort?: string, hide?: string[]) {
        const conflict = (model && row?.defaultModel && model !== row.defaultModel) || (effort && row?.defaultEffort && effort !== row.defaultEffort);
        return <View style={line}>
            <Text style={{ color: colors.text }}>{conflict ? '偏好冲突 · ' : ''}{source === 'session' ? '旧普通会话' : source === 'dot' ? '旧 Dot 设置' : '旧机器设置'} · 未生效</Text>
            <Text style={muted}>{[model, effort, hide?.length && '隐藏 ' + hide.join('、')].filter(Boolean).join(' / ') || '旧档位可见性已停用'}</Text>
            {action('合并到账号（冲突项采用旧值）', () => void save(patch({
                ...(model ? { defaultModel: model === 'default' ? undefined : model } : {}),
                ...(effort ? { defaultEffort: effort } : {}),
                hiddenModels: [...new Set([...(row?.hiddenModels ?? []), ...hide ?? []])],
            }), source))}
            {source === 'dot' ? action('仅保留历史记录', () => setReviewDot(false))
                : action('保留账号值并清除这条旧设置', () => void save(policy!, source))}
        </View>;
    }
    return <ItemGroup title="模型与推理强度">
        <View style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 9 }}>
            <Text style={muted}>这里设置普通新会话的默认值。Dot 派活先用本次指定，再按「本 Dot」自动选择或使用固定值，缺少的项才跟随这里的偏好。</Text>
            <Text style={muted}>查看机器目录 · 切换不改变账号偏好</Text>
            <View style={line}><DotChoicePicker title="机器目录" disabled={saving || choices.length < 2} choices={choices}
                value={selected?.key ?? ''} label={selected?.label ?? '暂无机器'} onSelect={key => { setMachine(key); setStatus(''); }} /></View>
            <Text style={muted}>执行器</Text>
            <View style={line}><DotChoicePicker title="执行器" disabled={saving} value={agent} label={getHarnessName(agent)}
                choices={agents.map(key => ({ key, label: getHarnessName(key) + (pending(key) ? ' · 待迁移' : '') }))}
                onSelect={key => { setAgent(key as AgentKey); setStatus(''); setExpanded(false); }} /></View>
            {agents.some(pending) && <Text style={muted}>有旧设置待核对 · {agents.filter(pending).map(getHarnessName).join('、')}</Text>}
            {policy ? <>
                <Text style={muted}>模型</Text>
                <View style={line}><DotChoicePicker title="模型" value={options.key} disabled={saving}
                    choices={models.filter(item => !item.disabled).map(item => ({ key: item.key, label: item.name }))}
                    label={models.find(item => item.key === options.key)!.name}
                    onSelect={key => void save(patch({ defaultModel: key === 'default' ? undefined : key }))} /></View>
                <Text style={muted}>推理强度</Text>
                <View style={line}><DotChoicePicker title="推理强度" value={options.effortKey} disabled={saving}
                    choices={efforts.filter(item => !item.disabled).map(item => ({ key: item.key, label: item.name }))}
                    label={efforts.find(item => item.key === options.effortKey)!.name}
                    onSelect={key => void save(patch({ defaultEffort: key === AUTO_EFFORT ? undefined : key }))} /></View>
                {options.error && <Text accessibilityRole="alert" style={{ color: colors.textDestructive }}>{options.error}</Text>}
                <AgentModelVisibility
                    items={visibilityItems}
                    hidden={hidden}
                    disabled={saving}
                    expanded={expanded}
                    onExpandedChange={setExpanded}
                    onVisibilityChange={(item, visible) =>
                        void save(withDispatchModelVisible(policy, agent, item.key, visible, identities))}
                />
                {reviewDot && fromDot === agent && review('dot', model, effort)}
                {(old?.modelMode || old?.effortLevel) && review('session', old.modelMode, old.effortLevel)}
                {hasOld(oldMachine) && review('machine', oldMachine?.defaultModel, oldMachine?.defaultEffort, oldMachine?.hiddenModels)}
                {!!Object.keys(row?.hiddenEfforts ?? {}).length && action('旧档位可见性已停用，清除记录', () => void save(patch({ hiddenEfforts: {} })))}
                {local.value === null && action('未读取旧机器设置，重试', local.reload)}
                {!!status && <Text accessibilityLiveRegion="polite" style={muted}>{status}</Text>}
            </> : account.value === null ? action('未读取账号偏好，重试', account.reload) : <Text style={muted}>正在读取账号偏好…</Text>}
        </View>
        <Item title="Dot 执行权限" subtitle="按机器核对执行器与已授权模式" onPress={() => router.push('/settings/dispatch-models')} />
    </ItemGroup>;
}
