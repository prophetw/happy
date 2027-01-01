import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, TextInput, View } from 'react-native';
import { Stack } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { ItemList } from '@/components/ItemList';
import { ItemGroup } from '@/components/ItemGroup';
import { Item } from '@/components/Item';
import { DotChoicePicker } from '@/components/dots/DotDispatchDefaultsFields';
import { Ionicons } from '@expo/vector-icons';
import { Modal } from '@/modal';
import { collectMachineChoices } from '@/sync/machineChoices';
import { useAllMachines } from '@/sync/storage';
import type { Machine } from '@/sync/storageTypes';
import { isMachineOnline } from '@/utils/machineUtils';
import {
    MODEL_PROVIDER_PRESETS,
    MODEL_PROVIDER_PROTOCOLS,
    bindProviderForTarget,
    canUseLocalProvidersApi,
    deleteProviderForTarget,
    describeProtocolCompatibility,
    fetchProvidersForTarget,
    getCompatibleHarnessesForProtocol,
    getLocalLauncherRuntimeMode,
    getModelProviderPreset,
    isProtocolCompatibleWithHarness,
    parseModelListInput,
    saveProviderForTarget,
    testProviderForTarget,
    validateProviderBaseUrl,
    type ModelProviderHeaderStyle,
    type ModelProviderPresetId,
    type ModelProviderProfile,
    type ModelProviderProtocol,
    type ModelProvidersResponse,
    type ModelProviderTestResult,
    type ProviderManagedHarness,
    type ProviderTarget,
} from '@/sync/modelProviders';

const PROTOCOL_LABELS: Record<ModelProviderProtocol, string> = {
    'openai-responses': 'OpenAI Responses (/v1/responses)',
    'anthropic-messages': 'Anthropic Messages (/v1/messages)',
    'openai-chat': 'OpenAI Chat Completions (/v1/chat/completions)',
};

const HARNESS_LABELS: Record<ProviderManagedHarness, string> = {
    codex: 'Codex CLI',
    claude: 'Claude Code',
};

type TargetOption =
    | {
        key: string;
        target: { kind: 'machine'; machineId: string };
        label: string;
        host: string;
        platform: string;
        version: string;
        online: boolean;
        machine: Machine;
    }
    | {
        key: 'local-launcher';
        target: { kind: 'local-launcher' };
        label: string;
        host: string;
        platform: string;
        version: string;
        online: true;
    };

type FormDraft = {
    id?: string;
    preset: ModelProviderPresetId;
    name: string;
    protocol: ModelProviderProtocol;
    baseUrl: string;
    headerStyle: ModelProviderHeaderStyle;
    modelsText: string;
    disableServerWebSearch: boolean;
    apiKey: string;
    bindToHarness: ProviderManagedHarness | 'none';
    hasExistingKey: boolean;
    existingKeyHint?: string;
    originalBaseUrl?: string;
};

function createDraftFromPreset(presetId: ModelProviderPresetId): FormDraft {
    const preset = getModelProviderPreset(presetId) ?? MODEL_PROVIDER_PRESETS[0];
    const compat = getCompatibleHarnessesForProtocol(preset.protocol);
    return {
        id: preset.id === 'custom' ? undefined : preset.id,
        preset: preset.id,
        name: preset.id === 'custom' ? '自定义供应商' : preset.label,
        protocol: preset.protocol,
        baseUrl: preset.defaultBaseUrl,
        headerStyle: preset.headerStyle,
        modelsText: preset.suggestedModels.join(', '),
        disableServerWebSearch: Boolean(preset.disableServerWebSearch),
        apiKey: '',
        bindToHarness: compat[0] ?? 'none',
        hasExistingKey: false,
    };
}

function createDraftFromProfile(profile: ModelProviderProfile, bindings: { codex: string | null; claude: string | null }): FormDraft {
    const boundHarness: ProviderManagedHarness | 'none' =
        bindings.codex === profile.id ? 'codex'
            : bindings.claude === profile.id ? 'claude'
                : (getCompatibleHarnessesForProtocol(profile.protocol)[0] ?? 'none');
    return {
        id: profile.id,
        preset: profile.preset,
        name: profile.name,
        protocol: profile.protocol,
        baseUrl: profile.baseUrl,
        headerStyle: profile.headerStyle ?? 'bearer',
        modelsText: [profile.defaultModel, ...profile.models.filter(model => model !== profile.defaultModel)].join(', '),
        disableServerWebSearch: Boolean(profile.disableServerWebSearch),
        apiKey: '',
        bindToHarness: boundHarness,
        hasExistingKey: profile.hasApiKey,
        existingKeyHint: profile.apiKeyHint,
        originalBaseUrl: profile.baseUrl,
    };
}

const styles = StyleSheet.create((theme) => ({
    card: { padding: 16, gap: 14 },
    row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
    line: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
    field: { gap: 6, minWidth: 0 },
    column: { flexGrow: 1, flexBasis: 245, minWidth: 0, gap: 6 },
    label: { ...Typography.default('semiBold'), color: theme.colors.text, fontSize: 14, lineHeight: 20 },
    hint: { ...Typography.default(), fontSize: 13, lineHeight: 19, color: theme.colors.textSecondary },
    input: {
        justifyContent: 'center', minWidth: 0, minHeight: 44, borderWidth: 1, borderColor: theme.colors.divider,
        borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15,
        color: theme.colors.text, backgroundColor: theme.colors.input.background,
    },
    button: {
        minHeight: 42, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8,
        borderRadius: 10, backgroundColor: theme.colors.surfaceHighest,
    },
    primary: { backgroundColor: theme.colors.button.primary.background },
    primaryText: { color: theme.colors.button.primary.tint },
    danger: { color: theme.colors.textDestructive },
    divider: { height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.divider },
    disclosure: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40 },
    statusBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
        flexShrink: 0,
    },
    statusDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
    },
    statusLabel: {
        ...Typography.default('semiBold'),
        fontSize: 11,
        lineHeight: 14,
    },
}));

type ProviderStatusTone = 'success' | 'warning' | 'danger' | 'neutral';

function ProviderStatusBadge({ tone, label, testID }: { tone: ProviderStatusTone; label: string; testID?: string }) {
    const { theme } = useUnistyles();
    const toneColor = tone === 'success' ? theme.colors.success
        : tone === 'warning' ? theme.colors.box.warning.border
            : tone === 'danger' ? theme.colors.box.error.border
                : theme.colors.status.default;
    const textColor = theme.dark
        ? (tone === 'warning' ? theme.colors.box.warning.text
            : tone === 'danger' ? theme.colors.box.error.text
                : tone === 'success' ? theme.colors.success
                    : theme.colors.textSecondary)
        : (tone === 'success' ? '#187A33'
            : tone === 'warning' ? '#995700'
                : tone === 'danger' ? '#B42318'
                    : theme.colors.textSecondary);
    return (
        <View
            testID={testID}
            accessibilityRole="text"
            accessibilityLabel={label}
            style={[styles.statusBadge, { backgroundColor: `${toneColor}18`, borderColor: `${toneColor}55` }]}
        >
            <View style={[styles.statusDot, { backgroundColor: toneColor }]} />
            <Text style={[styles.statusLabel, { color: textColor }]} numberOfLines={1}>
                {label}
            </Text>
        </View>
    );
}

function describeExecutorStatus(
    exec: ModelProvidersResponse['executors']['codex'] | undefined,
    boundProfileId: string | null,
): { tone: ProviderStatusTone; label: string } {
    if (!exec) return { tone: 'neutral', label: '状态未知' };
    if (!exec.installed) return { tone: 'warning', label: '未发现' };
    if (!exec.authenticated) return { tone: 'warning', label: '已发现 · 未认证' };
    if (exec.canListModels === false) return { tone: 'warning', label: '已认证 · 无法列模型' };
    if (exec.executable === false) return { tone: 'warning', label: '已认证 · 暂不可执行' };
    if (boundProfileId) return { tone: 'success', label: '已绑定 · 可执行' };
    if (exec.authSource === 'env') return { tone: 'success', label: '已认证 · 环境变量' };
    if (exec.authSource && exec.authSource !== 'missing') return { tone: 'success', label: '已认证 · 官方账号' };
    return { tone: 'success', label: '已认证 · 可执行' };
}

function describeModelCatalogSummary(exec: ModelProvidersResponse['executors']['codex'] | undefined): string {
    if (!exec || !exec.installed) return '未探测';
    if (exec.modelCatalogStatus === 'skipped_unauthenticated' || !exec.authenticated) return '未认证跳过';
    if (exec.canListModels === true) {
        if (typeof exec.modelsCount === 'number' && exec.modelsCount > 0) return `可列 ${exec.modelsCount} 个模型`;
        return '可用（默认模型）';
    }
    if (exec.canListModels === false || exec.modelCatalogStatus === 'unavailable') return '不可获取';
    return '待探测';
}

function describeSavedProfileStatus(
    profile: ModelProviderProfile,
    bindings: { codex: string | null; claude: string | null },
): { tone: ProviderStatusTone; label: string } {
    const boundHarnesses = [
        bindings.codex === profile.id ? 'Codex' : null,
        bindings.claude === profile.id ? 'Claude' : null,
    ].filter(Boolean) as string[];
    if (!profile.hasApiKey) return { tone: 'warning', label: '缺 Key' };
    if (boundHarnesses.length > 0) return { tone: 'success', label: `已绑定 ${boundHarnesses.join(' / ')}` };
    return { tone: 'warning', label: '待绑定' };
}

export default function ModelProvidersSettingsScreen() {
    const { theme } = useUnistyles();
    const auth = useAuth();
    const allMachines = useAllMachines({ includeOffline: true });
    const localLauncherSupported = React.useMemo(() => canUseLocalProvidersApi(), []);
    const localRuntimeMode = React.useMemo(() => getLocalLauncherRuntimeMode(), []);

    const targetOptions = React.useMemo<TargetOption[]>(() => {
        const list: TargetOption[] = [];
        if (auth.isAuthenticated) {
            const choices = collectMachineChoices(allMachines)
                .filter((choice) => choice.happyMachine !== null)
                .sort((a, b) => (
                    Number(isMachineOnline(b.happyMachine!)) - Number(isMachineOnline(a.happyMachine!))
                    || (b.happyMachine!.activeAt ?? 0) - (a.happyMachine!.activeAt ?? 0)
                ));
            for (const choice of choices) {
                const machine = choice.happyMachine!;
                list.push({
                    key: `machine:${machine.id}`,
                    target: { kind: 'machine', machineId: machine.id },
                    label: choice.name,
                    host: machine.metadata?.host || choice.name,
                    platform: machine.metadata?.platform || 'unknown',
                    version: machine.metadata?.happyCliVersion || '-',
                    online: isMachineOnline(machine),
                    machine,
                });
            }
        }
        if (localLauncherSupported) {
            const isWsl = localRuntimeMode === 'wsl2';
            list.push({
                key: 'local-launcher',
                target: { kind: 'local-launcher' },
                label: isWsl ? '本机 Windows 启动器 · WSL2 模式 (127.0.0.1)' : '本机 Windows 启动器 · 原生模式 (127.0.0.1)',
                host: isWsl ? '127.0.0.1 (WSL2 Worker)' : '127.0.0.1 (Windows 原生 Worker)',
                platform: isWsl ? 'windows-wsl2' : 'win32',
                version: 'local',
                online: true,
            });
        }
        return list;
    }, [auth.isAuthenticated, allMachines, localLauncherSupported, localRuntimeMode]);

    const [selectedTargetKey, setSelectedTargetKey] = React.useState<string>('');

    React.useEffect(() => {
        if (targetOptions.length === 0) {
            if (selectedTargetKey !== '') setSelectedTargetKey('');
            return;
        }
        if (selectedTargetKey && targetOptions.some((o) => o.key === selectedTargetKey)) {
            return;
        }
        const preferred = targetOptions.find((o) => o.online) ?? targetOptions[0];
        setSelectedTargetKey(preferred.key);
    }, [targetOptions, selectedTargetKey]);

    const selectedOption = React.useMemo(
        () => targetOptions.find((o) => o.key === selectedTargetKey) ?? null,
        [targetOptions, selectedTargetKey],
    );
    // Any machine heartbeat rebuilds the options, even for an unchanged selection.
    const kind = selectedOption?.online ? selectedOption.target.kind : null;
    const machineId = selectedOption?.target.kind === 'machine' ? selectedOption.target.machineId : null;
    const activeTarget = React.useMemo<ProviderTarget | null>(() => {
        if (kind === 'local-launcher') return { kind };
        return kind === 'machine' && machineId ? { kind, machineId } : null;
    }, [kind, machineId]);

    const [loading, setLoading] = React.useState(false);
    const [payload, setPayload] = React.useState<ModelProvidersResponse | null>(null);
    const [loadError, setLoadError] = React.useState<string>('');
    const [draft, setDraft] = React.useState<FormDraft>(() => createDraftFromPreset('deepseek-codex'));
    const [testing, setTesting] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    const [loginBusyExecutor, setLoginBusyExecutor] = React.useState<'codex' | 'claude' | 'agy' | null>(null);
    const [loginFallbackUrl, setLoginFallbackUrl] = React.useState('');
    const [testResult, setTestResult] = React.useState<ModelProviderTestResult | null>(null);
    const [actionMessage, setActionMessage] = React.useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

    const [editing, setEditing] = React.useState(false);
    const [advanced, setAdvanced] = React.useState(false);
    const [details, setDetails] = React.useState(false);
    const [billing, setBilling] = React.useState(false);
    const [binding, setBinding] = React.useState(false);
    const busy = saving || testing || binding;
    const requestSeqRef = React.useRef(0);

    const reload = React.useCallback(async () => {
        if (!activeTarget) {
            setPayload(null);
            setLoadError('');
            setLoading(false);
            return;
        }
        const seq = ++requestSeqRef.current;
        setLoading(true);
        setLoadError('');
        try {
            const data = await fetchProvidersForTarget(activeTarget);
            if (requestSeqRef.current !== seq) return;
            setPayload(data);
        } catch (err) {
            if (requestSeqRef.current !== seq) return;
            setPayload(null);
            setLoadError(err instanceof Error ? err.message : '无法读取目标执行机的供应商配置。');
        } finally {
            if (requestSeqRef.current === seq) {
                setLoading(false);
            }
        }
    }, [activeTarget]);

    React.useLayoutEffect(() => {
        setDraft(createDraftFromPreset('deepseek-codex'));
        setEditing(false);
        setAdvanced(false);
        setLoginFallbackUrl('');
        setPayload(null);
        setLoadError('');
        setTestResult(null);
        setActionMessage(null);
        void reload();
        return () => { requestSeqRef.current++; };
    }, [reload]);

    // Refresh executor auth status automatically when returning from an external browser OAuth callback (throttled).
    const lastFocusReloadRef = React.useRef(0);
    React.useEffect(() => {
        if (Platform.OS !== 'web' || activeTarget?.kind !== 'local-launcher') return;
        const onFocus = () => {
            const now = Date.now();
            if (now - lastFocusReloadRef.current < 30_000) return;
            lastFocusReloadRef.current = now;
            void reload();
        };
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
    }, [activeTarget, reload]);

    const handleLocalOfficialLogin = async (executor: 'codex' | 'claude' | 'agy') => {
        if (activeTarget?.kind !== 'local-launcher' || loginBusyExecutor) return;
        setLoginBusyExecutor(executor);
        setLoginFallbackUrl('');
        setActionMessage(null);
        const label = executor === 'codex' ? 'Codex' : executor === 'claude' ? 'Claude Code' : 'AGY';
        try {
            const startRes = await fetch('/api/local/executor/login', {
                method: 'POST',
                cache: 'no-store',
                headers: { 'Content-Type': 'application/json', 'X-Happy-Local': '1' },
                body: JSON.stringify({ executor }),
            });
            const startData = await startRes.json();
            if (!startRes.ok || !startData.ok) {
                throw new Error(startData.error || 'LOGIN_START_FAILED');
            }
            if (startData.alreadyAuthenticated) {
                await reload();
                setActionMessage({ kind: 'ok', text: `${label} 已登录，无需重复授权。` });
                return;
            }
            if (startData.state?.authUrl) setLoginFallbackUrl(startData.state.authUrl);
            setActionMessage({ kind: 'ok', text: `已启动 ${label} 官方登录，请在浏览器完成授权，回调后将自动刷新状态。` });
            for (let i = 0; i < 90; i++) {
                await new Promise((r) => setTimeout(r, 2000));
                const stRes = await fetch('/api/local/status', { cache: 'no-store' });
                const stData = await stRes.json().catch(() => null);
                const loginState = stData?.executorLogins?.[executor];
                if (loginState?.authUrl) setLoginFallbackUrl(loginState.authUrl);
                if (!loginState || loginState.status !== 'pending') break;
            }
            await reload();
            setLoginFallbackUrl('');
        } catch (err) {
            setActionMessage({ kind: 'error', text: err instanceof Error ? err.message : `${label} 登录未能完成，请重试。` });
        } finally {
            setLoginBusyExecutor(null);
        }
    };

    const protocolCompat = React.useMemo(
        () => describeProtocolCompatibility(draft.protocol),
        [draft.protocol],
    );
    const baseUrlCheck = React.useMemo(
        () => (draft.baseUrl.trim() ? validateProviderBaseUrl(draft.baseUrl, draft.protocol) : null),
        [draft.baseUrl, draft.protocol],
    );
    const originChanged = React.useMemo(() => {
        if (!draft.hasExistingKey || !draft.originalBaseUrl || !baseUrlCheck?.ok) return false;
        const origCheck = validateProviderBaseUrl(draft.originalBaseUrl, draft.protocol);
        return origCheck.ok && origCheck.origin !== baseUrlCheck.origin;
    }, [draft.hasExistingKey, draft.originalBaseUrl, draft.protocol, baseUrlCheck]);

    const selectPreset = (presetId: ModelProviderPresetId) => {
        setAdvanced(presetId === 'custom');
        const next = createDraftFromPreset(presetId);
        const existing = payload?.state.profiles.find((p) => p.id === presetId);
        if (existing && payload) {
            setDraft(createDraftFromProfile(existing, payload.state.bindings));
        } else {
            setDraft(next);
        }
        setTestResult(null);
        setActionMessage(null);
    };

    const selectProtocol = (protocol: ModelProviderProtocol) => {
        setDraft((prev) => {
            const compat = getCompatibleHarnessesForProtocol(protocol);
            const nextBind: ProviderManagedHarness | 'none' =
                prev.bindToHarness !== 'none' && isProtocolCompatibleWithHarness(protocol, prev.bindToHarness)
                    ? prev.bindToHarness
                    : (compat[0] ?? 'none');
            return { ...prev, protocol, bindToHarness: nextBind };
        });
        setTestResult(null);
    };

    const handleTest = async () => {
        if (!activeTarget) return;
        setActionMessage(null);
        setTestResult(null);
        const urlCheck = validateProviderBaseUrl(draft.baseUrl, draft.protocol);
        if (!urlCheck.ok) {
            setActionMessage({ kind: 'error', text: urlCheck.error });
            return;
        }
        const modelsCheck = parseModelListInput(draft.modelsText);
        if (!modelsCheck.ok) {
            setActionMessage({ kind: 'error', text: modelsCheck.error });
            return;
        }
        if (originChanged && !draft.apiKey.trim()) {
            setActionMessage({ kind: 'error', text: '地址已变更，请输入新地址的 API Key 后再测试。' });
            return;
        }
        setTesting(true);
        try {
            const res = await testProviderForTarget(activeTarget, {
                profileId: draft.id,
                protocol: draft.protocol,
                baseUrl: urlCheck.normalizedUrl,
                headerStyle: draft.headerStyle,
                defaultModel: modelsCheck.defaultModel,
                apiKey: draft.apiKey.trim() || undefined,
                ...(activeTarget.kind === 'local-launcher' && draft.protocol === 'openai-responses' && draft.bindToHarness === 'codex'
                    ? { preset: draft.preset, checkCodexCompat: true }
                    : {}),
            } as Parameters<typeof testProviderForTarget>[1]);
            setTestResult(res);
        } catch (err) {
            setActionMessage({ kind: 'error', text: err instanceof Error ? err.message : '连接测试失败。' });
        } finally {
            setTesting(false);
        }
    };

    const handleSave = async (clearApiKey = false) => {
        if (!activeTarget || busy) return;
        setTestResult(null);
        setActionMessage(null);
        const urlCheck = validateProviderBaseUrl(draft.baseUrl, draft.protocol);
        if (!urlCheck.ok) {
            setActionMessage({ kind: 'error', text: urlCheck.error });
            return;
        }
        const modelsCheck = parseModelListInput(draft.modelsText);
        if (!modelsCheck.ok) {
            setActionMessage({ kind: 'error', text: modelsCheck.error });
            return;
        }
        if (originChanged && !draft.apiKey.trim() && !clearApiKey) {
            setActionMessage({
                kind: 'error',
                text: '检测到 Base URL 域名已变更。为防止把旧供应商的 API Key 误发到新主机，请重新输入新主机的 API Key。',
            });
            return;
        }
        if (draft.bindToHarness !== 'none' && !isProtocolCompatibleWithHarness(draft.protocol, draft.bindToHarness)) {
            setActionMessage({
                kind: 'error',
                text: '所选协议与目标执行器不兼容，请更换协议或改为「仅保存暂不绑定」。',
            });
            return;
        }
        setSaving(true);
        try {
            const res = await saveProviderForTarget(activeTarget, {
                id: draft.id,
                name: draft.name.trim() || draft.preset,
                preset: draft.preset,
                protocol: draft.protocol,
                baseUrl: urlCheck.normalizedUrl,
                headerStyle: draft.headerStyle,
                defaultModel: modelsCheck.defaultModel,
                models: modelsCheck.models,
                disableServerWebSearch: draft.disableServerWebSearch,
                apiKey: clearApiKey ? undefined : (draft.apiKey.trim() || undefined),
                clearApiKey,
                bindToHarness: clearApiKey ? 'none' : draft.bindToHarness,
            });
            setPayload(res);
            setDraft(createDraftFromProfile(res.profile, res.state.bindings));
            setActionMessage({
                kind: 'ok',
                text: res.effectStatus?.message || '已保存到目标执行机私有目录（0600），新派活立即生效。',
            });
        } catch (err) {
            setActionMessage({ kind: 'error', text: err instanceof Error ? err.message : '保存失败。' });
        } finally {
            setSaving(false);
        }
    };

    const handleBind = async (harness: ProviderManagedHarness, profileId: string | null) => {
        if (!activeTarget) return;
        setActionMessage(null);
        setTestResult(null);
        setBinding(true);
        try {
            const res = await bindProviderForTarget(activeTarget, harness, profileId);
            setPayload(res);
            setActionMessage({
                kind: 'ok',
                text: (profileId ? `已将 ${HARNESS_LABELS[harness]} 绑定到 API Key 配置。` : `已将 ${HARNESS_LABELS[harness]} 切换为「本机官方账号登录（订阅）」，并清理残留 API Key 环境变量。`)
                    + ' ' + (res.effectStatus?.message || ''),
            });
        } catch (err) {
            setActionMessage({ kind: 'error', text: err instanceof Error ? err.message : '切换绑定失败。' });
        } finally { setBinding(false); }
    };

    const handleDelete = async (profile: ModelProviderProfile) => {
        if (!activeTarget) return;
        const confirmed = await Modal.confirm(
            '删除供应商配置',
            `确认从目标执行机删除「${profile.name}」并清除其私有保存的 API Key 吗？`,
            { confirmText: '删除', destructive: true },
        );
        if (!confirmed) return;
        setSaving(true);
        setTestResult(null);
        setActionMessage(null);
        try {
            const res = await deleteProviderForTarget(activeTarget, profile.id);
            setPayload(res);
            if (draft.id === profile.id) {
                setEditing(false);
                setDraft(createDraftFromPreset('deepseek-codex'));
            }
            setActionMessage({ kind: 'ok', text: `已删除「${profile.name}」并清除目标执行机上的私有密钥。` });
        } catch (err) {
            setActionMessage({ kind: 'error', text: err instanceof Error ? err.message : '删除失败。' });
        } finally { setSaving(false); }
    };

    const profiles = payload?.state.profiles ?? [];
    const bindings = payload?.state.bindings ?? { codex: null, claude: null };
    const claudeExec = payload?.executors.claude;


    const editingProfile = profiles.find(p => p.id === draft.id);
    const formVisible = editing || !profiles.length;
    const clearFeedback = () => { setActionMessage(null); setTestResult(null); };
    const change = (patch: Partial<FormDraft>) => {
        clearFeedback();
        setDraft(prev => ({ ...prev, ...patch }));
    };
    const openEditor = (profile?: ModelProviderProfile) => {
        clearFeedback();
        const firstFree = MODEL_PROVIDER_PRESETS.find(p => !profiles.some(saved => saved.id === p.id));
        const next = profile ? createDraftFromProfile(profile, bindings) : createDraftFromPreset(firstFree?.id ?? 'custom');
        setDraft(next);
        setEditing(true);
        setAdvanced(next.preset === 'custom');
    };
    const picker = (title: string, value: string, choices: { key: string; label: string }[], onSelect: (key: string) => void) => (
        <View style={[styles.input, { paddingVertical: 0 }]}>
            <DotChoicePicker title={title} value={value} label={choices.find(c => c.key === value)?.label ?? value}
                choices={choices} disabled={busy} onSelect={onSelect} />
        </View>
    );
    const action = (title: string, onPress: () => void, testID?: string, tone?: 'primary' | 'danger') => (
        <Pressable testID={testID} accessibilityRole="button" disabled={busy || loading} onPress={onPress}
            style={({ pressed }) => [styles.button, tone === 'primary' && styles.primary, { opacity: busy || loading || pressed ? 0.55 : 1 }]}>
            <Text style={[styles.label, tone === 'primary' && styles.primaryText, tone === 'danger' && styles.danger]}>{title}</Text>
        </Pressable>
    );
    const disclosure = (label: string, expanded: boolean, toggle: () => void) => (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded }} accessibilityLabel={label}
            style={styles.disclosure} onPress={toggle}>
            <Text style={[styles.label, { flex: 1 }]}>{label}</Text>
            <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={17} color={theme.colors.textSecondary} />
        </Pressable>
    );
    const feedback = actionMessage && <Text testID="provider-action-msg" accessibilityLiveRegion="polite"
        style={[styles.label, actionMessage.kind === 'error' ? styles.danger : { color: theme.colors.success }]}>
        {actionMessage.text}
    </Text>;
    const inputProps = { autoCapitalize: 'none', autoCorrect: false, editable: !busy, style: styles.input,
        placeholderTextColor: theme.colors.textSecondary } as const;
    return <>
        <Stack.Screen options={{ headerTitle: '大模型供应商' }} />
        <ItemList keyboardShouldPersistTaps="handled">
            <ItemGroup title="执行机">
                <View style={styles.card}>
                    {!auth.isAuthenticated && !localLauncherSupported
                        ? <Text testID="provider-auth-required" style={styles.hint}>请先登录 Happy 账号，再选择要配置的执行机。</Text>
                        : !targetOptions.length
                            ? <Text testID="provider-no-machines" style={styles.hint}>尚未连接执行机。请在目标电脑上启动 Happy 并完成配对。</Text>
                            : <View testID="provider-target-list" style={styles.field}>
                                {picker('选择执行机', selectedTargetKey, targetOptions.map(o => ({
                                    key: o.key, label: o.label + (o.online ? '' : ' · 离线'),
                                })), setSelectedTargetKey)}
                                {selectedOption && <View testID="provider-target-summary" style={styles.row}>
                                    <ProviderStatusBadge tone={selectedOption.online ? 'success' : 'warning'} label={selectedOption.online ? '在线' : '离线'} />
                                    <Text style={styles.hint}>{selectedOption.platform} · {selectedOption.version}</Text>
                                </View>}
                                {selectedOption && !selectedOption.online && <Text testID="provider-target-offline" style={styles.hint}>
                                    请在这台电脑上启动 Happy 或切换到在线设备。
                                </Text>}
                            </View>}
                    {activeTarget && !payload && (loadError
                        ? <View testID="provider-load-error" style={styles.field}>
                            <Text accessibilityRole="alert" style={styles.danger}>{loadError}</Text>
                            {action('重试连接', () => void reload())}
                        </View>
                        : <View style={styles.row}><ActivityIndicator /><Text style={styles.hint}>读取中…</Text></View>)}
                </View>
            </ItemGroup>
            {activeTarget && payload && <>
                {(profiles.length > 0 || payload.state.migratedFromLegacy) && <ItemGroup title="供应商与模型">
                    {profiles.map(p => {
                        const status = describeSavedProfileStatus(p, bindings);
                        return <Item key={p.id} testID={`provider-edit-${p.id}`} title={p.name} disabled={busy}
                            subtitle={p.defaultModel + (p.models.length > 1 ? ` · 共 ${p.models.length} 个模型` : '')
                                + (status.label === '待绑定' ? ' · 已保存但尚未绑定' : '')}
                            rightElement={<ProviderStatusBadge {...status} testID={`provider-saved-status-${p.id}`} />}
                            onPress={() => openEditor(p)} />;
                    })}
                    {profiles.length > 0 && (!editing || !!editingProfile) && <Item title="添加供应商" disabled={busy}
                        icon={<Ionicons name="add-circle-outline" color={theme.colors.textSecondary} size={24} />}
                        onPress={() => openEditor()} showChevron={false} />}
                    {payload.state.migratedFromLegacy && <Item title="已迁移旧版配置" subtitle="原有 Codex 凭证已保留。" />}
                    {!formVisible && feedback && <View style={styles.card}>{feedback}</View>}
                </ItemGroup>}
                {formVisible && <ItemGroup title={editingProfile ? '编辑供应商' : '添加供应商'}>
                    <View style={styles.card}>
                        {!profiles.length && <Text style={styles.hint}>尚未保存供应商。选择预设后填入 API Key，或用自定义网关连接 LiteLLM。</Text>}
                        <View style={styles.line}>
                            <View style={styles.column}>
                                <Text style={styles.label}>供应商</Text>
                                {picker('供应商', draft.preset, MODEL_PROVIDER_PRESETS.map(p => ({
                                    key: p.id, label: p.id === 'custom' ? '自定义网关 / LiteLLM' : p.label.split(' / ')[0].replace(' (', ' · '),
                                })), key => selectPreset(key as ModelProviderPresetId))}
                            </View>
                            <View style={styles.column}>
                                <Text style={styles.label}>保存后使用</Text>
                                {picker('保存后使用', draft.bindToHarness, [
                                    ...protocolCompat.compatibleHarnesses.map(key => ({ key, label: HARNESS_LABELS[key] })),
                                    { key: 'none', label: '仅保存，暂不绑定' },
                                ], key => change({ bindToHarness: key as FormDraft['bindToHarness'] }))}
                            </View>
                        </View>
                        <View style={styles.field}>
                            <Text style={styles.label}>模型 ID</Text>
                            <TextInput {...inputProps} testID="provider-models-input" accessibilityLabel="模型 ID"
                                value={draft.modelsText} onChangeText={modelsText => change({ modelsText })} placeholder="deepseek-flash" />
                            <Text style={styles.hint}>多个模型用逗号分隔，第一个为默认模型。</Text>
                        </View>
                        <View style={styles.field}>
                            <Text style={styles.label}>服务地址</Text>
                            <TextInput {...inputProps} testID="provider-baseurl-input" accessibilityLabel="Base URL" value={draft.baseUrl}
                                onChangeText={baseUrl => change({ baseUrl })} placeholder="https://api.example.com/v1" />
                            {baseUrlCheck && !baseUrlCheck.ok && <Text style={styles.danger}>{baseUrlCheck.error}</Text>}
                            {baseUrlCheck?.ok && baseUrlCheck.warning && <Text style={styles.hint}>{baseUrlCheck.warning}</Text>}
                            {originChanged && <Text style={styles.danger}>地址已变更，请重新输入新地址的 API Key。</Text>}
                        </View>
                        <View style={styles.field}>
                            <Text style={styles.label}>API Key</Text>
                            <TextInput {...inputProps} testID="provider-apikey-input" secureTextEntry accessibilityLabel="API Key"
                                value={draft.apiKey} onChangeText={apiKey => change({ apiKey })}
                                placeholder={draft.hasExistingKey && !originChanged ? '留空保留已存密钥' : '输入 API Key'} />
                            <Text style={styles.hint}>密钥仅保存在所选执行机。新配置用于后续任务。</Text>
                        </View>
                        {disclosure('高级设置', advanced, () => setAdvanced(!advanced))}
                        {advanced && <>
                            <View style={styles.field}>
                                <Text style={styles.label}>显示名称</Text>
                                <TextInput {...inputProps} testID="provider-name-input" accessibilityLabel="显示名称" value={draft.name}
                                    onChangeText={name => change({ name })} />
                            </View>
                            <View style={styles.field}>
                                <Text style={styles.label}>协议</Text>
                                {picker('协议', draft.protocol, MODEL_PROVIDER_PROTOCOLS.map(key => ({ key, label: PROTOCOL_LABELS[key] })),
                                    key => { clearFeedback(); selectProtocol(key as ModelProviderProtocol); })}
                                <Text testID="provider-protocol-compat" style={styles.hint}>{protocolCompat.summary}</Text>
                            </View>
                            {draft.protocol === 'anthropic-messages' && <View style={styles.field}>
                                <Text style={styles.label}>认证头</Text>
                                {picker('认证头', draft.headerStyle, [{ key: 'bearer', label: 'Authorization: Bearer' },
                                    { key: 'x-api-key', label: 'x-api-key' }], key => change({ headerStyle: key as ModelProviderHeaderStyle }))}
                            </View>}
                            {editingProfile && <View style={styles.row}>
                                {draft.hasExistingKey && action('清除已存 Key', () => void handleSave(true), undefined, 'danger')}
                                {action('删除供应商', () => void handleDelete(editingProfile), undefined, 'danger')}
                            </View>}
                        </>}
                        {draft.protocol === 'anthropic-messages' && claudeExec && !claudeExec.installed
                            && <Text style={styles.hint}>当前执行机未检测到 Claude Code。请安装后刷新，或先保存配置。</Text>}
                        <View style={styles.divider} />
                        <View style={styles.row}>
                            {action(testing ? '测试中…' : '测试连接', () => void handleTest(), 'provider-test-btn')}
                            {action(saving ? '保存中…' : '保存配置', () => void handleSave(), 'provider-save-btn', 'primary')}
                            {!!profiles.length && action('收起', () => { setEditing(false); change({ apiKey: '' }); })}
                        </View>
                        {testResult && <View testID="provider-test-result" accessibilityLiveRegion="polite" style={styles.field}>
                            <View style={styles.row}><ProviderStatusBadge tone={testResult.ok ? 'success' : 'danger'}
                                label={testResult.ok ? '连接测试通过' : `连接测试失败 (${testResult.code})`} /></View>
                            <Text style={styles.hint}>{testResult.message}</Text>
                            {!!testResult.endpointTested && <Text selectable style={styles.hint}>{testResult.endpointTested}</Text>}
                        </View>}
                        {feedback}
                    </View>
                </ItemGroup>}
                <ItemGroup title="执行器">
                    <View style={styles.card}>
                        {(['codex', 'claude', 'agy', 'codebuddy'] as const).map(key => {
                            const exec = payload.executors[key];
                            const managed = key === 'codex' || key === 'claude';
                            if (!managed && !exec) return null;
                            const label = managed ? HARNESS_LABELS[key] : key === 'agy' ? 'AGY' : 'CodeBuddy CLI';
                            const bound = managed ? bindings[key] : null;
                            const status = describeExecutorStatus(exec, bound);
                            const choices = managed ? profiles.filter(p => p.hasApiKey && isProtocolCompatibleWithHarness(p.protocol, key))
                                .map(p => ({ key: p.id, label: p.name + ' · ' + p.defaultModel })) : [];
                            const login = activeTarget.kind === 'local-launcher' && (!loginBusyExecutor || loginBusyExecutor === key) && exec?.installed && !exec.authenticated && !bound && key !== 'codebuddy';
                            if (!managed && !details && !login) return null;
                            return <View key={key} style={styles.field}>
                                <View style={styles.line}>
                                    <Text style={styles.label}>{label}</Text>
                                    <ProviderStatusBadge {...status} testID={`provider-executor-status-${key}`} />
                                </View>
                                {managed && (choices.length || bound ? picker(label, bound ?? '', [
                                    { key: '', label: '本机官方账号 / 默认环境' }, ...choices,
                                ], value => void handleBind(key, value || null)) :
                                    <Text style={styles.hint}>{exec?.authenticated ? '使用本机登录，无需自带 Key' : '暂未绑定供应商'}</Text>)}
                                {login && action(loginBusyExecutor === key ? '等待授权…' : '登录 ' + label,
                                    () => void handleLocalOfficialLogin(key), 'provider-official-login-' + key)}
                                {details && <Text style={styles.hint}>{[exec?.bundled && '内置', exec?.version,
                                    describeModelCatalogSummary(exec), exec?.unavailableReason].filter(Boolean).join(' · ')}</Text>}
                            </View>;
                        })}
                        {!!loginFallbackUrl && <Text onPress={() => window.open(loginFallbackUrl, '_blank', 'noopener')}>打开官方登录授权页</Text>}
                        <View style={styles.divider} />
                        {disclosure('执行器详情', details, () => setDetails(!details))}
                        {details && <>
                            <Text testID="provider-effect-status" style={styles.hint}>
                                {payload.effectStatus.workerRunning ? '执行机运行中' : '执行机未运行'}
                                {payload.effectStatus.pid ? ' · PID ' + payload.effectStatus.pid : ''}
                                {typeof payload.effectStatus.runningSessionCount === 'number' ? ' · 会话 ' + payload.effectStatus.runningSessionCount : ''}
                                {'\n'}{payload.effectStatus.message}
                            </Text>
                            {action('刷新执行器与配置', () => void reload())}
                        </>}
                        <View style={styles.divider} />
                        {disclosure('官方订阅与 API 费用', billing, () => setBilling(!billing))}
                        {billing && <Text style={styles.hint}>
                            ChatGPT 和 Claude 订阅可在执行机通过 codex login 和 claude auth login 使用。自定义服务地址需要单独的 API Key，费用由供应商收取。DeepSeek 使用 API 余额。
                        </Text>}
                    </View>
                </ItemGroup>
            </>}
        </ItemList>
    </>;
}
