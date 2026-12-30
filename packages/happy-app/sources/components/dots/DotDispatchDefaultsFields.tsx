import * as React from 'react';
import { CodexSpeedPicker } from './CodexSpeedPicker';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { NativeOptionsPicker, type NativeOptionsPickerOption } from '@/components/NativeOptionsPicker';
import { PickerSheet, PickerSheetOption } from '@/components/PickerSheet';
import { useAllMachines } from '@/sync/storage';
import { machineLabels, machineShortID } from '@/sync/machineLabel';
import { dispatchSupportsFast, dispatchModelEfforts, type DotDispatchChange, type DotDispatchValue, type DotMachineProject } from '@/sync/testloopDots';
import type { useDotDispatchOptions } from './useDotDispatchOptions';
import { dotExplicitPermissionLabel, dotInheritPermissionLabel } from './dotPermissionLabels';

type Choice = NativeOptionsPickerOption;
type Options = ReturnType<typeof useDotDispatchOptions>;
const toChoices = (values: string[]): Choice[] => [...new Set(values)].map(key => ({ key, label: key }));
const inherited = (value: string) => `继承 · ${value}`;
const shortId = (id: string) => id.length > 12 ? id.slice(0, 12) : id;

function optionState(value: string | undefined, options: Choice[], fallback: string, verified: boolean) {
    if (value === undefined) return { label: fallback, invalid: false };
    const found = options.some(option => option.key === value);
    return { label: verified && !found ? `已失效 · ${value}` : value, invalid: verified && !found };
}

function ChoiceValue({ label, disabled = false, invalid = false }: { label: string; disabled?: boolean; invalid?: boolean }) {
    const { theme } = useUnistyles();
    const color = invalid ? theme.colors.textDestructive : (disabled ? theme.colors.textSecondary : theme.colors.text);
    return <View style={styles.value}>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color }}>{label}</Text>
        <Ionicons name="chevron-down" color={color} size={16} />
    </View>;
}

export function DotChoicePicker({ title, source, value, label, choices, disabled, invalid, onSelect }: {
    title: string; source?: string; value: string; label: string; choices: Choice[]; disabled: boolean; invalid?: boolean; onSelect: (value: string) => void;
}) {
    const trigger = <ChoiceValue label={label} disabled={disabled} invalid={invalid} />;
    if (disabled) return trigger;
    const selectedKey = invalid ? '#invalid' : value;
    const options = choices.some(choice => choice.key === selectedKey) ? choices
        : [{ key: selectedKey, label: invalid ? '不可用，请重选' : label, disabled: true }, ...choices];
    return <NativeOptionsPicker title={title} triggerLabel={label} selectedKey={selectedKey} sections={[{ key: title, title: source, options }]}
        onSelect={selected => { if (choices.some(choice => choice.key === selected)) onSelect(selected); }}>
        {trigger}
    </NativeOptionsPicker>;
}

export function DotDispatchDefaultsFields({ value, onChange, options, disabled, projectMachines, projectsChanged, discardChange,
    projects, legacy, legacyMulti, changes, invalidChanges, hideHeader = false, showWorkspaceHint = true, restoreLabel = '恢复继承此机器的默认值' }: {
    value: DotDispatchValue; onChange: (value: DotDispatchValue) => void; options: Options; disabled: boolean;
    projects?: DotMachineProject[]; legacy: boolean; legacyMulti: boolean; changes: DotDispatchChange[];
    projectMachines?: readonly { machineID: string; name: string }[]; projectsChanged: boolean;
    invalidChanges: DotDispatchChange[]; discardChange: (machineID: string) => void;
    hideHeader?: boolean; showWorkspaceHint?: boolean; restoreLabel?: string;
}) {
    const { theme } = useUnistyles();
    const [modelOpen, setModelOpen] = React.useState(false);
    const [search, setSearch] = React.useState('');
    const { targets, connection, loading, failed, selectTarget, retry } = options;
    const catalog = projectsChanged ? undefined : options.catalog;
    const machines = useAllMachines({ includeOffline: true });
    const machineLabel = machineLabels(machines);
    const directory = targets ?? [];
    const sources = directory.map(item => {
        const worker = projectMachines?.find(m => m.machineID === item.machineID);
        const machine = machineLabel(item.machineID, worker?.name);
        const shared = directory.some(other => other.machineID === item.machineID && other.connectionID !== item.connectionID);
        const showConnection = shared || machine === machineShortID(item.machineID);
        return { ...item, label: showConnection && item.name !== machine && item.name !== item.machineID ? `${machine} · ${item.name}` : machine };
    });
    const choices = sources.map(item => {
        const duplicates = sources.filter(other => other.label === item.label);
        const id = shortId(item.connectionID);
        const suffix = duplicates.some(other => other.connectionID !== item.connectionID && shortId(other.connectionID) === id)
            ? item.connectionID : id;
        return { key: item.connectionID, label: duplicates.length > 1 ? `${item.label} · ${suffix}` : item.label };
    });
    const missing = [...new Set(projects?.map(p => p.machineID))].filter(id => !directory.some(t => t.machineID === id));
    const machineName = (id: string) => machineLabel(id, projectMachines?.find(m => m.machineID === id)?.name);
    const catalogSource = choices.find(choice => choice.key === connection?.connectionID)?.label;
    const locked = disabled || legacyMulti || !!catalog?.fixedAgent;
    const defaultAgent = catalog?.agents.find(row => row.agent === catalog.defaultAgent);
    const agent = catalog?.agents.find(option => option.agent === (value?.agent ?? catalog.defaultAgent));
    const agentChoices = toChoices(catalog?.agents.map(option => option.agent) ?? []);
    const models = toChoices(agent?.models ?? []);
    const modelSummary = agent ? `${agent.agent} · ${models.length} 个模型 · 默认 ${agent.defaultModel}` : undefined;
    const automatic = (fallback?: string) => catalog?.fixedAgent ? inherited(fallback ?? '固定')
        : '自动选择（推荐）' + (fallback ? ' · 执行器默认 ' + fallback : '');
    const modelDefault = agent ? automatic(agent.defaultModel) : '请先选择执行器';
    const modelState = optionState(value?.model, models, modelDefault, !!agent);
    const reasoning = dispatchModelEfforts(catalog, modelState.invalid ? undefined : agent, value?.model);
    const efforts = toChoices(reasoning.values);
    const agentDefault = defaultAgent ? inherited(defaultAgent.agent) : '默认执行器未获授权，请选择';
    const agentState = optionState(value?.agent, catalog?.fixedAgent ? [] : agentChoices, agentDefault, !!catalog);
    const effortDefault = !reasoning.known ? (reasoning.defaultEffort ? automatic(reasoning.defaultEffort) : '此模型的推理档位未确认')
        : reasoning.defaultEffort ? automatic(reasoning.defaultEffort) : efforts.length ? automatic() : '无可选推理强度';
    const effortState = value?.effort && !reasoning.known
        ? { label: `未确认 · ${value.effort}`, invalid: true }
        : optionState(value?.effort, efforts, effortDefault, !!agent);
    const permissionKeys = [...new Set([
        ...(agent?.permissionModes ?? []),
        ...(agent?.defaultPermissionMode ? [agent.defaultPermissionMode] : []),
    ])];
    const inheritedPermission = dotInheritPermissionLabel(agent?.agent, agent?.defaultPermissionMode);
    const savedPermissionLabel = value?.permissionMode && agent
        ? dotExplicitPermissionLabel(agent.agent, value.permissionMode)
        : value?.permissionMode;
    const permissionInvalid = Boolean(value?.permissionMode) && !!agent
        && !permissionKeys.includes(value!.permissionMode!) && agent.defaultPermissionMode !== value!.permissionMode;
    const permissionState = {
        label: value?.permissionMode
            ? (permissionInvalid ? `已失效 · ${savedPermissionLabel}` : savedPermissionLabel!)
            : inheritedPermission,
        invalid: permissionInvalid,
    };
    const chooseAgent = (id: string) => {
        if (!id) return onChange(null);
        if (value?.agent === id) return onChange({ ...value, agent: id });
        const { permissionMode: _permissionMode, speed: _speed, ...rest } = value ?? {};
        onChange({ ...rest, agent: id });
    };
    const chooseModel = (id?: string) => { if (agent && (value || id)) onChange({ ...value, agent: agent.agent, model: id }); };
    const chooseEffort = (id?: string) => { if (agent && (value || id)) onChange({ ...value, agent: agent.agent, effort: id }); };
    const choosePermission = (id?: string) => {
        if (!agent) return;
        if (!id) {
            if (!value) return;
            const { permissionMode: _permissionMode, ...rest } = value;
            onChange(rest);
            return;
        }
        onChange({ ...(value ?? {}), agent: agent.agent, permissionMode: id });
    };
    const changeModel = !!(agent && (models.length || value?.model)) && !locked;
    const source = legacy ? '继承旧设置' : '用户指定';
    const nativeModel = agent?.agent === 'codebuddy' && (value?.model ?? agent.defaultModel) === 'default'
        ? catalog?.codebuddy?.currentModel : undefined;
    const filtered = models.filter(option => option.label.toLowerCase().includes(search.trim().toLowerCase()));
    const text = { color: theme.colors.textSecondary, fontSize: 13, lineHeight: 20 };
    const field = [styles.field, { borderColor: theme.colors.divider }];
    const closeModel = () => { setModelOpen(false); setSearch(''); };
    const reset = () => { closeModel(); onChange(null); };

    return <View style={{ gap: 10 }}>
        {!hideHeader && <>
            <Text accessibilityRole="header" style={{ color: theme.colors.text, fontSize: 18, fontWeight: '600' }}>派活默认值</Text>
            <Text style={text}>只用于此 Dot 在目标机器上的新任务。首行 /dispatch 可单次覆盖，不影响主对话。</Text>
        </>}
        {projectsChanged ? <Text accessibilityRole="alert" style={text}>项目草稿请单独保存，派活默认值可稍后修改。</Text> : <>
            {!!choices.length && <Text style={text}>目标机器</Text>}
            {choices.map(({ key, label }, index) => {
                const item = sources[index];
                const selected = key === connection?.connectionID;
                const shared = sources.some(other => other !== item && other.machineID === item.machineID);
                const names = projects?.filter(project => project.machineID === item.machineID)
                    .map(project => project.directory?.split('/').filter(Boolean).at(-1) ?? project.projectID);
                return <Pressable key={key} accessibilityRole="button" accessibilityLabel={`选择派活机器 ${label}`}
                    accessibilityState={{ selected }} disabled={disabled || selected} onPress={() => { closeModel(); selectTarget(key); }}
                    style={[styles.field, { paddingVertical: 9, minHeight: 44, justifyContent: 'center',
                        borderColor: selected ? theme.colors.textLink : theme.colors.divider }]}>
                    <Text style={{ color: selected ? theme.colors.textLink : theme.colors.text, fontWeight: '600' }}>
                        {selected ? '✓ ' : ''}{label}{changes.some(change => change.machineID === item.machineID) ? ' · 待保存' : ''}
                    </Text>
                    {shared ? <Text style={text}>同机共用默认值，按此连接核对权限</Text>
                        : !!names?.length && <Text style={text}>{names.join('、')}</Text>}
                </Pressable>;
            })}
            {choices.length === 1 && !missing.length && <Text style={text}>当前只有一台电脑提供了派活默认值。</Text>}
            {targets && missing.map(id => <Text key={id} style={text}>{machineName(id)} · 暂无可读取派活选项的授权连接</Text>)}
            {loading && <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <ActivityIndicator size="small" /><Text accessibilityLiveRegion="polite" style={text}>正在读取派活选项，生效值待确认…</Text>
            </View>}
            {failed && <Text accessibilityRole="alert" style={text}>{options.unavailable === 'offline' ? '机器离线或 Worker 暂不可用'
                : options.unavailable === 'denied' ? '当前连接无权读取派活选项' : '未能读回派活选项'}，生效值待确认。</Text>}
            {targets?.length === 0 && !missing.length && <Text style={text}>{projects?.length === 0
                ? '未设置派活默认值，使用执行器现有选项。' : '暂无可读取派活选项的授权连接。'}</Text>}
            {catalog && connection && <View>
                <Text style={{ color: theme.colors.text, fontWeight: '600' }}>目录来源 · {catalogSource}</Text>
                <Text style={text}>读取连接 · {connection.name} · {shortId(connection.connectionID)}</Text>
                <Text style={text}>只显示此连接有权执行的选项。</Text>
            </View>}
            {catalog?.agents.length === 0 && <Text style={text}>此连接没有可用的授权执行器。</Text>}
            {legacyMulti && <Text style={text}>当前宿主仅支持同一 Dot 共用默认值，请升级宿主后分机器编辑。</Text>}
            {catalog?.fixedAgent && <Text style={text}>此机器只允许使用固定默认值。</Text>}
            {(!catalog?.agents.length && !loading && value) && <Text style={text}>未核实的{legacy ? '旧设置' : '设置'} · {[value.agent, value.model, value.effort, value.permissionMode].filter(Boolean).join(' / ')}</Text>}
            {!loading && <Pressable accessibilityRole="button" disabled={disabled} onPress={retry} style={styles.link}>
                <Text style={{ color: theme.colors.textLink }}>{failed ? '重试读取派活选项' : '刷新派活选项'}</Text>
            </Pressable>}
        </>}
        {invalidChanges.map(({ machineID, connectionID }) => <Pressable key={machineID} accessibilityRole="button" disabled={disabled}
            accessibilityLabel={`撤销派活修改 ${machineName(machineID)}`}
            onPress={() => { closeModel(); discardChange(machineID); }} style={styles.link}>
            <Text style={{ color: theme.colors.textLink }}>
                {choices.find(choice => choice.key === connectionID)?.label ?? machineName(machineID)} 的修改尚未通过核对。
                {connectionID !== connection?.connectionID && choices.some(choice => choice.key === connectionID) ? '请切回该连接，或点此撤销' : '点此撤销'}
            </Text>
        </Pressable>)}
        {!!catalog?.agents.length && <>
            <Text style={text}>执行器{value ? ' · ' + source : ''}</Text>
            <View style={field}>
                <DotChoicePicker title="派活执行器" source={catalogSource} value={value?.agent ?? ''} {...agentState}
                    choices={[...(defaultAgent ? [{ key: '', label: agentDefault }] : []), ...agentChoices]}
                    disabled={locked || !agentChoices.length} onSelect={chooseAgent} />
            </View>
            {agent && !agentState.invalid && <>
                <Text style={text}>{modelSummary}</Text>
                <Text style={text}>模型{value?.model ? ' · ' + source : ''}</Text>
                <Pressable style={field} accessibilityRole="button" accessibilityLabel="派活模型" accessibilityValue={{ text: modelState.label }}
                    accessibilityState={{ expanded: modelOpen, disabled: !changeModel }} disabled={!changeModel}
                    onPress={() => setModelOpen(true)}>
                    <ChoiceValue {...modelState} disabled={!changeModel} />
                </Pressable>
                {modelOpen && changeModel && <PickerSheet title="选择派活模型" visible avoidKeyboard onClose={closeModel}>
                    <Text style={[text, { marginHorizontal: 24 }]}>{catalogSource} · {modelSummary}</Text>
                    <TextInput accessibilityLabel="搜索派活模型" placeholder="搜索模型" placeholderTextColor={theme.colors.textSecondary}
                        value={search} onChangeText={setSearch} autoCorrect={false} autoCapitalize="none"
                        style={[styles.search, { borderColor: theme.colors.divider, color: theme.colors.text }]} />
                    <PickerSheetOption label={modelDefault} selected={value?.model === undefined}
                        onPress={() => { chooseModel(); closeModel(); }} />
                    {filtered.map(option => <PickerSheetOption key={option.key} label={option.label} selected={option.key === value?.model}
                        onPress={() => { chooseModel(option.key); closeModel(); }} />)}
                    {search.trim() && !filtered.length ? <Text style={[text, styles.empty]}>没有匹配的模型</Text> : null}
                </PickerSheet>}
                {nativeModel && <Text style={text}>当前默认模型 · {nativeModel}</Text>}
                {!modelState.invalid && <>
                    <Text style={text}>推理强度{value?.effort ? ' · ' + source : ''}</Text>
                    <View style={field}>
                        <DotChoicePicker title="派活推理强度" source={catalogSource} value={value?.effort ?? ''} {...effortState}
                            choices={[{ key: '', label: effortDefault }, ...efforts]} onSelect={id => chooseEffort(id || undefined)}
                            disabled={locked || (!efforts.length && !value?.effort)} />
                    </View>
                </>}
                <CodexSpeedPicker title="默认派活速度" value={value?.speed} disabled={locked}
                    supported={dispatchSupportsFast(agent, value?.model)}
                    onChange={speed => onChange({ ...value, agent: agent.agent, speed })} />
                <Text style={text}>默认权限{value?.permissionMode ? ' · ' + source : ''}</Text>
                <View style={field}>
                    <DotChoicePicker title="默认权限" source={catalogSource} value={value?.permissionMode ?? ''} {...permissionState}
                        choices={[
                            { key: '', label: inheritedPermission },
                            ...permissionKeys.map(key => ({ key, label: dotExplicitPermissionLabel(agent.agent, key) })),
                        ]}
                        onSelect={id => choosePermission(id || undefined)}
                        disabled={locked || (!permissionKeys.length && !value?.permissionMode)} />
                </View>
                <Text style={text}>“跟随 Worker”继承此机此执行器当前默认；选择具体权限（含显式 Default）只覆盖本 Dot 在此机该执行器的新任务默认，不改 Worker 或其他 Dot。生效值仍受机主授权限制。</Text>
            </>}
            {!value && agent && !locked && <Text style={text}>指定模型、推理强度或权限时会同时保存当前执行器。</Text>}
            {permissionInvalid && <Text accessibilityRole="alert" style={text}>
                已保存的默认权限「{savedPermissionLabel}」当前不在该执行器的生效授权范围内（可能已不支持或已撤销）。派活会停止并提示修改，不会静默改用其他权限；请重新选择或恢复跟随 Worker。
            </Text>}
            {(agentState.invalid || modelState.invalid || effortState.invalid || permissionInvalid) && <Text accessibilityRole="alert" style={text}>
                {!agentState.invalid && !modelState.invalid && !effortState.invalid && !reasoning.known ? '尚未确认此模型支持的推理档位。'
                    : agentState.invalid && legacy ? '旧设置与此机器不兼容。' : '此组合在当前机器上不可用。'}请重新选择或恢复继承。
            </Text>}
            {value && defaultAgent && !legacyMulti && <Pressable accessibilityRole="button" accessibilityLabel="恢复派活默认值" disabled={disabled} onPress={reset} style={styles.link}>
                <Text style={{ color: theme.colors.textLink }}>{restoreLabel}</Text>
            </Pressable>}
        </>}
        {showWorkspaceHint && <Text style={text}>派发专属工作区时，可在指令首行写 /dispatch workspace=keep 创建并保留，workspace=reclaim 在报告可读后安全回收，或 workspace=deliver 按项目策略交付后回收。</Text>}
    </View>;
}

const styles = StyleSheet.create({
    field: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, minWidth: 0 },
    value: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
    link: { minHeight: 44, alignSelf: 'flex-start', justifyContent: 'center' },
    search: { minHeight: 44, borderWidth: 1, borderRadius: 10, marginHorizontal: 24, marginVertical: 8, paddingHorizontal: 12 },
    empty: { paddingHorizontal: 24, paddingVertical: 12 },
});
