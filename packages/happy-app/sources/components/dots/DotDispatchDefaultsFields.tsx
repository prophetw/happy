import * as React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { NativeOptionsPicker, type NativeOptionsPickerOption } from '@/components/NativeOptionsPicker';
import { PickerSheet, PickerSheetOption } from '@/components/PickerSheet';
import { useAllMachines } from '@/sync/storage';
import { machineLabels, machineShortID } from '@/sync/machineLabel';
import { dispatchModelEfforts, type TestloopDot } from '@/sync/testloopDots';
import type { useDotDispatchOptions } from './useDotDispatchOptions';

type DispatchDefaults = NonNullable<TestloopDot['dispatchDefaults']>;
type Choice = NativeOptionsPickerOption;
type Options = ReturnType<typeof useDotDispatchOptions>;
const toChoices = (values: string[]): Choice[] => [...new Set(values)].map(key => ({ key, label: key }));
const systemDefault = (value?: string) => value ? `系统默认 · ${value}` : '系统默认';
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

export function DotChoicePicker({ title, value, label, choices, disabled, invalid, onSelect }: {
    title: string; value: string; label: string; choices: Choice[]; disabled: boolean; invalid?: boolean; onSelect: (value: string) => void;
}) {
    const trigger = <ChoiceValue label={label} disabled={disabled} invalid={invalid} />;
    if (disabled) return trigger;
    const options = choices.some(choice => choice.key === value) ? choices : [{ key: value, label, disabled: true }, ...choices];
    return <NativeOptionsPicker title={title} triggerLabel={label} selectedKey={value} sections={[{ key: title, options }]}
        onSelect={selected => { if (choices.some(choice => choice.key === selected)) onSelect(selected); }}>
        {trigger}
    </NativeOptionsPicker>;
}

export function DotDispatchDefaultsFields({ value, onChange, options, disabled, projectMachines, projectsChanged, discardChange }: {
    value: DispatchDefaults | null; onChange: (value: DispatchDefaults | null) => void; options: Options; disabled: boolean;
    projectMachines?: readonly { machineID: string; name: string }[]; projectsChanged: boolean; discardChange?: () => void;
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
    const sourceLabel = choices.find(choice => choice.key === connection?.connectionID)?.label;
    const agent = catalog?.agents.find(option => option.agent === (value?.agent ?? catalog.defaultAgent));
    const agentChoices = toChoices(catalog?.agents.map(option => option.agent) ?? []);
    const models = toChoices(agent?.models ?? []);
    const reasoning = dispatchModelEfforts(catalog, agent, value?.model);
    const efforts = toChoices(reasoning.values);
    const agentState = optionState(value?.agent, agentChoices, systemDefault(catalog?.defaultAgent), !!catalog);
    const modelDefault = systemDefault(agent?.defaultModel);
    const effortDefault = agent?.agent === 'codebuddy' && !reasoning.known ? '当前模型的推理档位未确认'
        : agent && !efforts.length && !reasoning.defaultEffort ? '无可选推理强度' : systemDefault(reasoning.defaultEffort);
    const modelState = optionState(value?.model, models, modelDefault, !!agent);
    const effortState = value?.effort && agent?.agent === 'codebuddy' && !reasoning.known
        ? { label: `未确认 · ${value.effort}`, invalid: true }
        : optionState(value?.effort, efforts, effortDefault, !!agent);
    const chooseAgent = (id: string) => onChange(id ? { ...value, agent: id } : null);
    const chooseModel = (id?: string) => { if (value) onChange({ ...value, model: id }); };
    const chooseEffort = (id?: string) => { if (value) onChange({ ...value, effort: id }); };
    const changeModel = !!(value && agent && (models.length || value.model)) && !disabled;
    const filtered = models.filter(option => option.label.toLowerCase().includes(search.trim().toLowerCase()));
    const text = { color: theme.colors.textSecondary, fontSize: 13, lineHeight: 20 };
    const field = [styles.field, { borderColor: theme.colors.divider }];
    const closeModel = () => { setModelOpen(false); setSearch(''); };
    const reset = () => { closeModel(); onChange(null); };

    return <View style={{ gap: 10 }}>
        <Text accessibilityRole="header" style={{ color: theme.colors.text, fontSize: 18, fontWeight: '600' }}>派活默认值</Text>
        <Text style={text}>默认值用于此 Dot 的新任务。交办消息首行可用 /dispatch 单次覆盖。</Text>
        {projectsChanged ? <Text accessibilityRole="alert" style={text}>请先保存执行项目，再打开设置读取最新选项并修改派活默认值。</Text> : <>
            {choices.length > 1 && <>
                <Text style={text}>选项来源</Text>
                <View style={field}>
                    <DotChoicePicker title="选项来源" value={connection?.connectionID ?? ''}
                        label={sourceLabel ?? '选择机器或连接'} choices={choices} disabled={disabled} onSelect={selectTarget} />
                </View>
                <Text style={text}>选项来源仅用于读取和校验执行器、模型及推理强度。</Text>
            </>}
            {choices.length === 1 && <Text style={text}>读取选项 · {sourceLabel}</Text>}
            {loading && <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <ActivityIndicator size="small" /><Text accessibilityLiveRegion="polite" style={text}>正在读取派活选项…</Text>
            </View>}
            {failed && <Text accessibilityRole="alert" style={text}>无法读取派活选项，已保存的默认值仍可查看或清除。</Text>}
            {targets?.length === 0 && <Text style={text}>此 Dot 暂无选项来源。保存执行项目后，可重新读取派活选项。</Text>}
            {catalog?.agents.length === 0 && <Text style={text}>此来源没有授权执行器。</Text>}
            {!loading && <Pressable accessibilityRole="button" disabled={disabled} onPress={retry} style={styles.link}>
                <Text style={{ color: theme.colors.textLink }}>{failed ? '重试读取派活选项' : '刷新派活选项'}</Text>
            </Pressable>}
        </>}
        {discardChange && <Pressable accessibilityRole="button" accessibilityLabel="撤销派活默认值修改" disabled={disabled}
            onPress={() => { closeModel(); discardChange(); }} style={styles.link}>
            <Text style={{ color: theme.colors.textLink }}>撤销派活默认值修改</Text>
        </Pressable>}
        <Text style={text}>派发专属工作区时，可在指令首行写 /dispatch workspace=keep 创建并保留，workspace=reclaim 在报告可读后安全回收，或 workspace=deliver 按项目策略交付后回收。</Text>
        <Text style={text}>执行器</Text>
        <View style={field}>
            <DotChoicePicker title="派活执行器" value={value?.agent ?? ''} {...agentState}
                choices={[{ key: '', label: systemDefault(catalog?.defaultAgent) }, ...agentChoices]}
                disabled={disabled || !agentChoices.length} onSelect={chooseAgent} />
        </View>
        <Text style={text}>模型</Text>
        <Pressable style={field} accessibilityRole="button" accessibilityLabel="派活模型" accessibilityValue={{ text: modelState.label }}
            accessibilityState={{ expanded: modelOpen, disabled: !changeModel }} disabled={!changeModel}
            onPress={() => setModelOpen(true)}>
            <ChoiceValue {...modelState} disabled={!changeModel} />
        </Pressable>
        {modelOpen && changeModel && <PickerSheet title="选择派活模型" visible avoidKeyboard onClose={closeModel}>
            <TextInput accessibilityLabel="搜索派活模型" placeholder="搜索模型" placeholderTextColor={theme.colors.textSecondary}
                value={search} onChangeText={setSearch} autoCorrect={false} autoCapitalize="none"
                style={[styles.search, { borderColor: theme.colors.divider, color: theme.colors.text }]} />
            <PickerSheetOption label={modelDefault} selected={value?.model === undefined}
                onPress={() => { chooseModel(); closeModel(); }} />
            {filtered.map(option => <PickerSheetOption key={option.key} label={option.label} selected={option.key === value?.model}
                onPress={() => { chooseModel(option.key); closeModel(); }} />)}
            {search.trim() && !filtered.length ? <Text style={[text, styles.empty]}>没有匹配的模型</Text> : null}
        </PickerSheet>}
        <Text style={text}>推理强度</Text>
        <View style={field}>
            <DotChoicePicker title="派活推理强度" value={value?.effort ?? ''} {...effortState}
                choices={[{ key: '', label: effortDefault }, ...efforts]} onSelect={id => chooseEffort(id || undefined)}
                disabled={disabled || !value || !agent || (!efforts.length && !value.effort)} />
        </View>
        {!value && agentChoices.length > 0 && <Text style={text}>选择执行器后，可单独覆盖模型或推理强度。</Text>}
        {(agentState.invalid || modelState.invalid || effortState.invalid) && <Text accessibilityRole="alert" style={text}>
            有覆盖值在当前来源或执行器上不可用。请重选或清除后保存派活设置。
        </Text>}
        {value && <Pressable accessibilityRole="button" accessibilityLabel="恢复派活默认值" disabled={disabled} onPress={reset} style={styles.link}>
            <Text style={{ color: theme.colors.textLink }}>恢复系统默认</Text>
        </Pressable>}
    </View>;
}

const styles = StyleSheet.create({
    field: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, minWidth: 0 },
    value: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
    link: { minHeight: 44, alignSelf: 'flex-start', justifyContent: 'center' },
    search: { minHeight: 44, borderWidth: 1, borderRadius: 10, marginHorizontal: 24, marginVertical: 8, paddingHorizontal: 12 },
    empty: { paddingHorizontal: 24, paddingVertical: 12 },
});
