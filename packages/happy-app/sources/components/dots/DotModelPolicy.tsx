import * as React from 'react';
import { Pressable, Switch, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { getHarnessName } from '@/utils/harnessCatalog';
import { dispatchModelEfforts, dispatchModelLabel, resolveDispatchCatalogModel, type DotDispatchValue } from '@/sync/testloopDots';
import type { DotDispatchConfig } from '@/sync/dotsWorkspaceRead';
import type { DotMachinesDispatchEditor, UnifiedMachinesDispatchPayload } from './DotMachinesAndDispatchPanel';
import { DotChoicePicker } from './DotDispatchDefaultsFields';
import { dotPanelColors } from './dotPanelColors';

export function DotModelPolicy({ config, editor, onDuty, onGlobal, onRefresh, errorText }: {
    config: DotDispatchConfig;
    editor: DotMachinesDispatchEditor;
    onDuty?: () => void;
    onGlobal?: () => void;
    onRefresh: () => void;
    errorText: (code: string | null | undefined) => string;
}) {
    const { theme } = useUnistyles();
    const { colors } = theme;
    const muted = { color: dotPanelColors(theme).secondary, fontSize: 13, lineHeight: 19 };
    const [target, setTarget] = React.useState<string>();
    const [pending, setPending] = React.useState<string>();
    const [error, setError] = React.useState<string>();
    const [expanded, setExpanded] = React.useState(false);
    const result = pending && editor.resultFor(pending);
    React.useEffect(() => {
        if (!result) return;
        if (result.status === 'rejected') {
            setError(errorText(result.error));
            setPending(undefined);
        } else if (result.status === 'applied') {
            setPending(undefined);
            onRefresh();
        }
    }, [result, onRefresh, errorText]);

    const busy = !!pending || editor.blocked;
    const automatic = !!config.automaticDispatch;
    const machines = config.machines.filter(m => m.enabled);
    const machine = machines.find(m => m.machineID === (target ?? config.defaultMachineID))
        ?? machines.find(m => m.online && !m.taskBlocker) ?? machines[0];
    const catalog = machine?.online && !machine.taskBlocker ? machine.catalog : undefined;
    const agents = catalog?.agents ?? [];
    const value = automatic ? undefined : machine?.fixedDispatch;
    const agent = agents.find(a => a.agent === (value?.agent ?? catalog?.defaultAgent));
    const reasoning = dispatchModelEfforts(catalog, agent, value?.model);
    const choices = agents.flatMap(a => {
        const models = catalog?.fixedAgent ? (a.agent === catalog.defaultAgent ? [a.defaultModel] : []) : a.models;
        return models.filter(model => model !== 'default' && !a.modelOptions?.some(row => row.model === model && row.selectable === false))
            .map(model => ({ agent: a.agent, model, label: dispatchModelLabel(a, model) }));
    });
    const models = choices.filter(m => m.agent === agent?.agent);
    const resolved = resolveDispatchCatalogModel(agent, value?.model);
    const modelKey = resolved.status === 'matched' ? resolved.model : value?.model;
    const locked = catalog?.fixedAgent ? agents.find(a => a.agent === catalog.defaultAgent) : undefined;
    const invalidFixed = !catalog || !value ? null
        : locked ? (value.agent !== locked.agent || (value.model && value.model !== locked.defaultModel)
            || (value.effort && value.effort !== locked.defaultEffort) ? '选择与机器锁定配置冲突' : null)
        : !agent ? '执行器已失效'
        : modelKey && !models.some(m => m.model === modelKey) ? '模型已失效'
        : value.effort && reasoning.known && !reasoning.values.includes(value.effort) ? '推理强度已失效' : null;
    const save = async (dispatchModelPolicy: UnifiedMachinesDispatchPayload['dispatchModelPolicy']) => {
        if (busy) return;
        const id = randomUUID();
        setPending(id);
        setError(undefined);
        const submitted = await editor.save(id, config.editVersion, { dispatchModelPolicy }).catch(() => false);
        if (!submitted) {
            setPending(undefined);
            setError('选模设置未保存，请刷新后重试。');
        }
    };
    const fix = (defaults: DotDispatchValue) => machine && void save({ automatic: false, fixed: { machineID: machine.machineID, defaults } });
    const field = (title: string, key: string | undefined, fallback: string, list: { key: string; label: string }[],
        select: (key: string) => void, disabled = false) => {
        const selected = list.find(item => item.key === key);
        const invalid = !!key && !selected;
        return <View style={{ gap: 3 }}>
            <Text style={muted}>{title}</Text>
            <View style={{ borderWidth: 1, borderColor: colors.divider, paddingHorizontal: 10, borderRadius: 9, minHeight: 40, justifyContent: 'center' }}>
                <DotChoicePicker title={title} value={key ?? ''} label={selected?.label ?? (key ? '不可用 · ' + key : fallback)}
                    choices={fallback ? [{ key: '', label: fallback }, ...list] : list}
                    disabled={disabled || busy} invalid={invalid} onSelect={select} />
            </View>
        </View>;
    };
    const link = (title: string, action: () => void) => <Pressable accessibilityRole="button" disabled={busy}
        onPress={action} style={{ minHeight: 34, justifyContent: 'center' }}>
        <Text style={{ color: colors.textLink, fontSize: 14 }}>{title}</Text>
    </Pressable>;
    const defaultAvailable = agent?.defaultModel !== 'default' || agent.models.includes(agent.defaultModel);
    return <View testID="dot-model-policy" style={{ backgroundColor: colors.surfaceHigh, borderRadius: 14, padding: 14, gap: 9 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Text accessibilityRole="header" style={{ color: colors.text, fontSize: 16, fontWeight: '600', flex: 1 }}>自动选择模型</Text>
            <Switch testID="dot-auto-model" accessibilityLabel="自动选择模型" value={automatic}
                disabled={busy} onValueChange={next => void save({ automatic: next })} />
        </View>
        <Text style={muted}>只影响本 Dot 派活。本次点名优先，未选的项跟随 Agents，再用执行器原生默认。</Text>
        {machines.length > 1 && field('查看机器目录', machine?.machineID, '', machines.map(m => ({
            key: m.machineID, label: m.name || m.machineID,
        })), key => { setTarget(key); setExpanded(false); })}
        {automatic ? <View testID="dot-auto-model-options" style={{ gap: 6 }}>
            <Text style={{ color: colors.text, fontWeight: '500' }}>可用模型 · {choices.length}</Text>
            {choices.length > 0 && <Text style={muted} numberOfLines={expanded ? undefined : 3}>{agents.map(a => {
                const names = choices.filter(m => m.agent === a.agent).map(m => m.label);
                return names.length ? getHarnessName(a.agent) + ' · ' + names.join('、') : '';
            }).filter(Boolean).join('\n')}</Text>}
            {choices.length > 2 && link(expanded ? '收起模型' : '查看全部模型', () => setExpanded(!expanded))}
            <Text style={muted}>选模指导（可选）可写在职责或全局偏好里。留空时 Dot 会按任务选择执行器、模型和兼容强度。</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 16 }}>
                {onDuty && link('编辑本 Dot 职责', onDuty)}
                {onGlobal && link('查看全局偏好', onGlobal)}
            </View>
        </View> : <View testID="dot-fixed-model-options" style={{ gap: 8 }}>
            {invalidFixed && <Text accessibilityRole="alert" style={{ color: colors.textDestructive }}>
                本 Dot 的固定{invalidFixed}，请{!catalog?.fixedAgent && '在下方重新选择或'}恢复跟随 Agents。
            </Text>}
            {catalog?.fixedAgent ? <Text style={muted}>机器已锁定执行器与模型 · {catalog.defaultAgent} / {locked?.defaultModel}</Text> : <>
                {field('默认执行器', value?.agent, '跟随机器默认', agents.map(a => ({ key: a.agent, label: getHarnessName(a.agent) })),
                    key => fix(key ? { agent: key } : null))}
                {field('默认模型', modelKey, '跟随 Agents', models.map(m => ({ key: m.model, label: m.label })),
                    key => agent && fix({ agent: agent.agent, model: key || undefined,
                        effort: dispatchModelEfforts(catalog, agent, key || undefined).values.includes(value?.effort ?? '') ? value?.effort : undefined }), !agent)}
                {field('推理强度', value?.effort, '跟随 Agents', reasoning.values.map(key => ({ key, label: key })),
                    key => agent && fix({ agent: agent.agent, model: value?.model, effort: key || undefined }), !agent)}
                {!!agent && !value?.model && !defaultAvailable && <Text style={{ color: colors.textDestructive }}>没有可确认的默认模型，请选择可用模型。</Text>}
                {!!catalog && !agent && !value?.agent && <Text style={{ color: colors.textDestructive }}>默认执行器不可用，请选择已授权的执行器。</Text>}
            </>}
            {!!value && link('恢复跟随 Agents', () => fix(null))}
        </View>}
        {(!catalog || !choices.length) && <Text style={muted}>{!catalog ? '尚未读取到可用机器目录，请核对在线状态与权限。' : '没有可点名的模型，请检查授权和可见性。'}</Text>}
        {!!pending && <Text accessibilityLiveRegion="polite" style={muted}>正在保存…</Text>}
        {!!error && <Text accessibilityRole="alert" style={{ color: colors.textDestructive }}>{error}</Text>}
        {(!catalog || error) && link('刷新设置', onRefresh)}
    </View>;
}
