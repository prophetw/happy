import * as React from 'react';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import {
    getEffortLevelsForModel,
    getMachinePermissionModes,
    getHardcodedPermissionModes,
    resolveAgentModelCatalog,
    type ModeOption,
} from '@/components/modelModeOptions';
import { collectDshModelCatalog, getDshModelCatalogDefaultName } from '@/sync/dshModelCatalog';
import { useAllMachines, useSessions, useLocalSetting, useSettingMutable } from '@/sync/storage';
import {
    agentKeys,
    getCodeAgentDefaults,
    getAgentDefaultOverrideValue,
    hasAgentDefaultOverride,
    resolveAgentDefaultConfig,
    setAgentDefaultOverride,
    type AgentDefaultField,
    type AgentKey,
} from '@/sync/agentDefaults';
import { getHarnessName, isRetiredHarness } from '@/utils/harnessCatalog';
import { getCurrentLanguage, t } from '@/text';
import { Modal } from '@/modal';
import { preferredAgentMachineIds, selectAgentCatalogMetadata, sortAgentSettingsMachineChoices } from '@/sync/agentSettingsCatalog';
import { collectMachineChoices } from '@/sync/machineChoices';
import { isMachineOnline } from '@/utils/machineUtils';
import { isLocalClientWeb, openLocalClientSetup } from '@/sync/serverConfig';
import { useRouter } from 'expo-router';
import { Platform } from 'react-native';

type ExpandedField = {
    agent: AgentKey;
    field: AgentDefaultField;
} | null;

type FieldConfig = {
    field: AgentDefaultField;
    title: string;
    icon: keyof typeof Ionicons.glyphMap;
    options: ModeOption[];
    codeDefaultKey: string | null;
    /**
     * Label for a saved key that has no row — dsh's ambient 'default' is the
     * one that needs it, because its name (the model dsh runs without an
     * override) lives in the machine catalog rather than in the option rows.
     */
    unknownKeyLabel?: string;
};

const agentLabels: Record<AgentKey, string> = {
    claude: getHarnessName('claude'),
    codex: getHarnessName('codex'),
    gemini: getHarnessName('gemini'),
    openclaw: getHarnessName('openclaw'),
    agy: getHarnessName('agy'),
    dsh: getHarnessName('dsh'),
    codebuddy: getHarnessName('codebuddy'),
};

// A retired harness keeps its stored defaults — the schema still carries them,
// and "Reset all" still clears them — but there is nothing to configure for an
// agent you can no longer start a session with.
const configurableAgentKeys = agentKeys.filter((agent) => !isRetiredHarness(agent));

function optionName(options: ModeOption[], key: string | null | undefined, unknownKeyLabel?: string): string {
    if (!key) return 'none';
    return options.find((option) => option.key === key)?.name ?? unknownKeyLabel ?? key;
}

const IDLE_SLEEP_PRESETS = [5, 15, 30, 60, 0] as const;

function formatIdleSleepMinutes(minutes: number, zh: boolean): string {
    if (minutes === 0) return zh ? '已关闭' : 'Off';
    return zh ? `${minutes} 分钟` : `${minutes} min`;
}

export default function AgentsSettingsScreen() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const zh = getCurrentLanguage().startsWith('zh');
    const [agentDefaultOverrides, setAgentDefaultOverrides] = useSettingMutable('agentDefaultOverrides');
    const [sessionIdleSleepMinutes, setSessionIdleSleepMinutes] = useSettingMutable('sessionIdleSleepMinutes');
    const [idleSleepExpanded, setIdleSleepExpanded] = React.useState(false);
    const [expanded, setExpanded] = React.useState<ExpandedField>(null);
    const machines = useAllMachines({ includeOffline: true });
    const sessions = useSessions();
    const machineChoices = React.useMemo(() => (
        sortAgentSettingsMachineChoices(collectMachineChoices(machines))
    ), [machines]);
    const preferredMachineIdsByAgent = React.useMemo(() => {
        const preferred: Partial<Record<AgentKey, string[]>> = {};
        for (const agent of configurableAgentKeys) {
            preferred[agent] = preferredAgentMachineIds(sessions, agent);
        }
        return preferred;
    }, [sessions]);
    // The catalog behind dsh's Model rows: whichever connected machine probed
    // one, preferring online (its daemon is the one that can spawn sessions).
    const dshModelCatalog = React.useMemo(() => (
        collectDshModelCatalog(machines)
    ), [machines]);
    // Permission defaults depend on the CLI that will parse them. Prefer
    // online machines, then the one most recently active.
    const defaultsCliVersion = machineChoices.find((choice) => choice.happyMachine)
        ?.happyMachine?.metadata?.happyCliVersion;

    const updateOverride = React.useCallback((
        agent: AgentKey,
        field: AgentDefaultField,
        value: string | null,
    ) => {
        setAgentDefaultOverrides(setAgentDefaultOverride(agentDefaultOverrides, agent, field, value));
    }, [agentDefaultOverrides, setAgentDefaultOverrides]);

    const editCustomIdleSleepMinutes = React.useCallback(async () => {
        const value = await Modal.prompt(
            zh ? '自定义自动休眠时间（分钟）' : 'Custom idle auto-sleep (minutes)',
            zh ? '输入 1 到 1440 之间的整数分钟数（输入 0 关闭自动休眠）。' : 'Enter an integer between 1 and 1440 (0 disables auto-sleep).',
            {
                defaultValue: String(sessionIdleSleepMinutes),
                placeholder: '30',
                confirmText: zh ? '保存' : 'Save',
            },
        );
        const trimmed = value?.trim();
        if (!trimmed || !/^\d+$/.test(trimmed)) return;
        const parsed = Number(trimmed);
        if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 1440) {
            setSessionIdleSleepMinutes(parsed);
        }
    }, [sessionIdleSleepMinutes, setSessionIdleSleepMinutes, zh]);

    const editCustomCodexModel = React.useCallback(async (currentValue?: string) => {
        const value = await Modal.prompt(
            'Custom Codex model',
            'Enter an exact model ID. Availability depends on your Codex account or API configuration.',
            {
                defaultValue: currentValue ?? '',
                placeholder: 'model-id',
                confirmText: 'Save',
            },
        );
        const model = value?.trim();
        if (model) {
            updateOverride('codex', 'modelMode', model);
        }
    }, [updateOverride]);

    const renderOption = (
        agent: AgentKey,
        field: AgentDefaultField,
        title: string,
        subtitle: string | undefined,
        selected: boolean,
        value: string | null,
    ) => (
        <Item
            key={`${agent}-${field}-${value ?? 'default'}`}
            title={title}
            subtitle={subtitle}
            onPress={() => updateOverride(agent, field, value)}
            showChevron={false}
            rightElement={selected ? (
                <Ionicons name="checkmark" size={20} color={theme.colors.header.tint} />
            ) : undefined}
        />
    );

    const renderField = (agent: AgentKey, config: FieldConfig) => {
        const effectiveDefaults = resolveAgentDefaultConfig(agentDefaultOverrides, agent, defaultsCliVersion);
        const effectiveValue = effectiveDefaults[config.field];
        const overrideValue = getAgentDefaultOverrideValue(agentDefaultOverrides, agent, config.field);
        const hasOverride = hasAgentDefaultOverride(agentDefaultOverrides, agent, config.field);
        const isExpanded = expanded?.agent === agent && expanded.field === config.field;
        const labelFor = (key: string | null | undefined) => optionName(config.options, key, config.unknownKeyLabel);
        const detail = hasOverride
            ? labelFor(overrideValue)
            : `Default (${labelFor(effectiveValue)})`;
        const codeDefaultLabel = labelFor(config.codeDefaultKey);
        const isCustomCodexModel = agent === 'codex'
            && config.field === 'modelMode'
            && Boolean(overrideValue)
            && !config.options.some((option) => option.key === overrideValue);

        return (
            <React.Fragment key={`${agent}-${config.field}`}>
                <Item
                    title={config.title}
                    detail={detail}
                    icon={<Ionicons name={config.icon} size={29} color="#5856D6" />}
                    onPress={() => setExpanded(isExpanded ? null : { agent, field: config.field })}
                />
                {isExpanded && (
                    <>
                        {renderOption(
                            agent,
                            config.field,
                            'Use code default',
                            codeDefaultLabel ? codeDefaultLabel : undefined,
                            !hasOverride,
                            null,
                        )}
                        {config.options.map((option) => renderOption(
                            agent,
                            config.field,
                            option.name,
                            option.description ?? undefined,
                            hasOverride && overrideValue === option.key,
                            option.key,
                        ))}
                        {agent === 'codex' && config.field === 'modelMode' && (
                            <Item
                                title="Custom model…"
                                subtitle={isCustomCodexModel ? overrideValue : 'Enter an exact model ID'}
                                onPress={() => editCustomCodexModel(isCustomCodexModel ? overrideValue : undefined)}
                                showChevron={false}
                                rightElement={isCustomCodexModel ? (
                                    <Ionicons name="checkmark" size={20} color={theme.colors.header.tint} />
                                ) : undefined}
                            />
                        )}
                    </>
                )}
            </React.Fragment>
        );
    };

    const simple = useLocalSetting('menuMode') === 'simple';
    const isLocalWinWeb = Platform.OS === 'web' && isLocalClientWeb();
    const onlineHappyMachines = machineChoices.filter((choice) => choice.online && choice.happyMachine);
    const syncedMachineCount = onlineHappyMachines.filter(
        (choice) => choice.happyMachine?.daemonState?.idleSleepMinutes === sessionIdleSleepMinutes,
    ).length;
    const isCustomIdleSleep = !(IDLE_SLEEP_PRESETS as readonly number[]).includes(sessionIdleSleepMinutes);
    const idleSleepSubtitle = onlineHappyMachines.length === 0
        ? (zh ? '任务结束后按此空闲时间自动休眠并释放执行进程（下次设备上线自动同步）' : 'Auto-sleep sessions after turn completion (syncs when machines come online)')
        : syncedMachineCount === onlineHappyMachines.length
            ? (zh ? `已同步到 ${syncedMachineCount} 台在线设备（对普通会话与 Dot 执行会话生效）` : `Synced to ${syncedMachineCount} online machine(s)`)
            : (zh ? `正在同步到在线设备（${syncedMachineCount}/${onlineHappyMachines.length} 已生效）` : `Syncing to online machines (${syncedMachineCount}/${onlineHappyMachines.length})`);

    return (
        <ItemList style={{ paddingTop: 0 }}>
            <ItemGroup title={zh ? '空闲自动休眠' : 'Idle Auto-Sleep'}>
                <Item
                    testID="settings-idle-sleep-toggle"
                    title={zh ? '任务结束后自动休眠' : 'Auto-sleep after task ends'}
                    subtitle={idleSleepSubtitle}
                    detail={formatIdleSleepMinutes(sessionIdleSleepMinutes, zh)}
                    icon={<Ionicons name="moon-outline" size={29} color="#5856D6" />}
                    onPress={() => setIdleSleepExpanded((prev) => !prev)}
                />
                {idleSleepExpanded && (
                    <>
                        {IDLE_SLEEP_PRESETS.map((minutes) => (
                            <Item
                                key={`idle-sleep-${minutes}`}
                                testID={`settings-idle-sleep-option-${minutes}`}
                                title={minutes === 30
                                    ? (zh ? '30 分钟（默认）' : '30 min (Default)')
                                    : formatIdleSleepMinutes(minutes, zh)}
                                subtitle={minutes === 0
                                    ? (zh ? '不自动休眠，仅手动休眠' : 'Disable automatic idle sleep')
                                    : (zh ? `轮次结束空闲 ${minutes} 分钟后自动释放执行器并保留可恢复会话` : `Release executor ${minutes} min after turn ends; session stays resumable`)}
                                onPress={() => {
                                    setSessionIdleSleepMinutes(minutes);
                                    setIdleSleepExpanded(false);
                                }}
                                showChevron={false}
                                rightElement={sessionIdleSleepMinutes === minutes ? (
                                    <Ionicons name="checkmark" size={20} color={theme.colors.header.tint} />
                                ) : undefined}
                            />
                        ))}
                        <Item
                            testID="settings-idle-sleep-custom"
                            title={zh ? '自定义分钟数…' : 'Custom minutes…'}
                            subtitle={isCustomIdleSleep
                                ? formatIdleSleepMinutes(sessionIdleSleepMinutes, zh)
                                : (zh ? '输入 1–1440 分钟' : 'Enter 1–1440 minutes')}
                            onPress={editCustomIdleSleepMinutes}
                            showChevron={false}
                            rightElement={isCustomIdleSleep ? (
                                <Ionicons name="checkmark" size={20} color={theme.colors.header.tint} />
                            ) : undefined}
                        />
                    </>
                )}
            </ItemGroup>

            <ItemGroup title={simple ? '已连接设备' : 'Machines'}>
                {machineChoices.length === 0 ? (
                    isLocalWinWeb ? (
                        <Item
                            testID="agents-open-local-setup"
                            title="未发现已连接机器 — 前往本机 Worker 控制台"
                            subtitle="点击打开 /client-setup 完成本机一键配对并启动 Worker，完成后当前电脑将自动上线"
                            icon={<Ionicons name="construct-outline" size={29} color="#007AFF" />}
                            onPress={() => { openLocalClientSetup(); }}
                        />
                    ) : (
                        <Item
                            title={simple ? '暂无已连接设备' : 'No connected machines'}
                            subtitle={simple ? '在电脑上启动 Happy 即可连接' : 'Run Happy on a computer to connect it'}
                            icon={<Ionicons name="desktop-outline" size={29} color={theme.colors.textSecondary} />}
                            disabled
                            showChevron={false}
                        />
                    )
                ) : machineChoices.map((choice) => {
                    const machine = choice.happyMachine ?? choice.rigMachine;
                    const platform = machine?.metadata?.platform?.trim();
                    const subtitle = [platform, choice.online ? t('status.online') : t('status.offline')]
                        .filter(Boolean)
                        .join(' • ');
                    const targetMachine = [choice.happyMachine, choice.rigMachine]
                        .find((candidate) => candidate && isMachineOnline(candidate))
                        ?? machine;

                    return (
                        <Item
                            key={choice.id}
                            title={choice.name}
                            subtitle={subtitle}
                            icon={
                                <Ionicons
                                    name="desktop-outline"
                                    size={29}
                                    color={choice.online
                                        ? theme.colors.status.connected
                                        : theme.colors.status.disconnected}
                                />
                            }
                            style={{ opacity: choice.online ? 1 : 0.5 }}
                            onPress={targetMachine
                                ? () => router.push(`/machine/${targetMachine.id}`)
                                : undefined}
                        />
                    );
                })}
                {isLocalWinWeb && machineChoices.length > 0 && (
                    <Item
                        testID="agents-local-setup-entry"
                        title="本机 Worker 控制台 (/client-setup)"
                        subtitle="管理本机配对、启动/重启 Worker、原地修复权限与网关连通性探测"
                        icon={<Ionicons name="construct-outline" size={29} color="#007AFF" />}
                        onPress={() => { openLocalClientSetup(); }}
                    />
                )}
            </ItemGroup>

            {!simple && <ItemGroup
                title="Defaults"
            >
                <Item
                    title="Clear Overrides"
                    subtitle="Return every agent to code defaults"
                    icon={<Ionicons name="refresh-outline" size={29} color="#FF9500" />}
                    onPress={() => setAgentDefaultOverrides({})}
                    disabled={Object.keys(agentDefaultOverrides).length === 0}
                    showChevron={false}
                />
            </ItemGroup>}

            {!simple && configurableAgentKeys.map((agent) => {
                const codeDefaults = getCodeAgentDefaults(agent, defaultsCliVersion);
                const effectiveDefaults = resolveAgentDefaultConfig(agentDefaultOverrides, agent, defaultsCliVersion);
                // dsh's models come from the machine catalog the daemon probes
                // (dshModelCatalog.ts), not from a hardcoded table; the field
                // stays hidden until some machine publishes a catalog.
                const dshCatalog = agent === 'dsh' ? dshModelCatalog : null;
                const catalogMachine = selectAgentCatalogMetadata(
                    machineChoices,
                    agent,
                    Date.now(),
                    preferredMachineIdsByAgent[agent],
                );
                const permissionOptions = agent === 'codebuddy'
                    ? getMachinePermissionModes(agent, catalogMachine, t)
                    : getHardcodedPermissionModes(agent, t);
                const modelOptions = agent === 'dsh'
                    ? (dshCatalog?.options ?? []).map((option) => ({
                        key: option.code,
                        name: option.value,
                        description: option.description ?? null,
                    }))
                    : resolveAgentModelCatalog({
                        flavor: agent,
                        translate: t,
                        machineMetadata: catalogMachine,
                        configuredModelKey: effectiveDefaults.modelMode,
                    }).models.filter((option) => agent === 'claude' || option.key !== 'default');
                const effortOptions = getEffortLevelsForModel(agent, effectiveDefaults.modelMode, undefined, catalogMachine);
                const fields: FieldConfig[] = [
                    {
                        field: 'permissionMode',
                        title: 'Permission',
                        icon: 'shield-checkmark-outline',
                        options: permissionOptions,
                        codeDefaultKey: codeDefaults.permissionMode,
                    },
                    ...(modelOptions.length > 0 ? [{
                        field: 'modelMode' as const,
                        title: 'Model',
                        icon: 'hardware-chip-outline' as const,
                        options: modelOptions,
                        codeDefaultKey: codeDefaults.modelMode,
                        // dsh's ambient default is whatever dsh runs without
                        // an override — name it instead of showing the raw key.
                        unknownKeyLabel: agent === 'dsh'
                            ? getDshModelCatalogDefaultName(dshCatalog)
                            : undefined,
                    }] : []),
                    ...(effortOptions.length > 0 ? [{
                        field: 'effortLevel' as const,
                        title: 'Effort',
                        icon: 'speedometer-outline' as const,
                        options: effortOptions,
                        codeDefaultKey: codeDefaults.effortLevel,
                    }] : []),
                ];

                return (
                    <ItemGroup key={agent} title={agentLabels[agent]}>
                        {fields.map((field) => renderField(agent, field))}
                    </ItemGroup>
                );
            })}
        </ItemList>
    );
}
