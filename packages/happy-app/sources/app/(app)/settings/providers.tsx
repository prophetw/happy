import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, TextInput, View } from 'react-native';
import { Stack } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { ItemList } from '@/components/ItemList';
import { ItemGroup } from '@/components/ItemGroup';
import { layout } from '@/components/layout';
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
        modelsText: profile.models.join(', '),
        disableServerWebSearch: Boolean(profile.disableServerWebSearch),
        apiKey: '',
        bindToHarness: boundHarness,
        hasExistingKey: profile.hasApiKey,
        existingKeyHint: profile.apiKeyHint,
        originalBaseUrl: profile.baseUrl,
    };
}

const styles = StyleSheet.create((theme) => ({
    card: {
        backgroundColor: Platform.select({ web: theme.colors.surface, default: theme.colors.surfaceHigh }),
        paddingHorizontal: 16,
        paddingVertical: 16,
        width: '100%',
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
        gap: 12,
    },
    sectionTitle: {
        ...Typography.default('semiBold'),
        fontSize: 16,
        color: theme.colors.text,
    },
    subTitle: {
        ...Typography.default('semiBold'),
        fontSize: 14,
        color: theme.colors.text,
    },
    bodyText: {
        ...Typography.default(),
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.textSecondary,
    },
    monoText: {
        ...Typography.mono(),
        fontSize: 12,
        lineHeight: 18,
        color: theme.colors.text,
    },
    row: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
        alignItems: 'center',
    },
    rowBetween: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: 8,
    },
    box: {
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        borderRadius: 10,
        padding: 12,
        gap: 8,
        backgroundColor: Platform.select({ web: theme.colors.groupped.background, default: theme.colors.surface }),
    },
    noticeBox: {
        borderWidth: 1,
        borderColor: theme.colors.divider,
        borderRadius: 10,
        padding: 12,
        gap: 6,
        backgroundColor: theme.colors.surfaceHighest,
    },
    warningBox: {
        borderWidth: 1,
        borderColor: '#D97706',
        borderRadius: 10,
        padding: 12,
        gap: 6,
        backgroundColor: 'rgba(217, 119, 6, 0.10)',
    },
    errorBox: {
        borderWidth: 1,
        borderColor: '#DC2626',
        borderRadius: 10,
        padding: 12,
        gap: 6,
        backgroundColor: 'rgba(220, 38, 38, 0.10)',
    },
    okBox: {
        borderWidth: 1,
        borderColor: '#16A34A',
        borderRadius: 10,
        padding: 12,
        gap: 6,
        backgroundColor: 'rgba(22, 163, 74, 0.10)',
    },
    chip: {
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    chipActive: {
        borderColor: theme.colors.button.primary.background,
        backgroundColor: theme.colors.button.primary.background,
    },
    chipText: {
        ...Typography.default('semiBold'),
        fontSize: 12,
        color: theme.colors.text,
    },
    chipTextActive: {
        color: theme.colors.button.primary.tint,
    },
    badge: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        backgroundColor: theme.colors.surfaceHighest,
    },
    badgeText: {
        ...Typography.default('semiBold'),
        fontSize: 11,
        color: theme.colors.text,
    },
    label: {
        ...Typography.default('semiBold'),
        fontSize: 13,
        color: theme.colors.text,
    },
    input: {
        borderWidth: 1,
        borderColor: theme.colors.divider,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        fontSize: 14,
        color: theme.colors.text,
        backgroundColor: theme.colors.input.background,
    },
    primaryBtn: {
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 8,
        backgroundColor: theme.colors.button.primary.background,
    },
    primaryBtnText: {
        ...Typography.default('semiBold'),
        fontSize: 13,
        color: theme.colors.button.primary.tint,
    },
    secondaryBtn: {
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    secondaryBtnText: {
        ...Typography.default('semiBold'),
        fontSize: 13,
        color: theme.colors.text,
    },
    dangerBtn: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: '#DC2626',
    },
    dangerBtnText: {
        ...Typography.default('semiBold'),
        fontSize: 12,
        color: '#DC2626',
    },
    dimmed: {
        opacity: 0.5,
    },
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
    titleWrap: {
        flexShrink: 1,
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 6,
        minWidth: 0,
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
    if (exec.authSource && exec.authSource !== 'missing') return { tone: 'success', label: '已认证 · 本机账号' };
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
        if (!activeTarget) return;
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
        }
    };

    const handleDelete = async (profile: ModelProviderProfile) => {
        if (!activeTarget) return;
        const confirmed = await Modal.confirm(
            '删除供应商配置',
            `确认从目标执行机删除「${profile.name}」并清除其私有保存的 API Key 吗？`,
            { confirmText: '删除', destructive: true },
        );
        if (!confirmed) return;
        setActionMessage(null);
        try {
            const res = await deleteProviderForTarget(activeTarget, profile.id);
            setPayload(res);
            if (draft.id === profile.id) {
                setDraft(createDraftFromPreset('deepseek-codex'));
            }
            setActionMessage({ kind: 'ok', text: `已删除「${profile.name}」并清除目标执行机上的私有密钥。` });
        } catch (err) {
            setActionMessage({ kind: 'error', text: err instanceof Error ? err.message : '删除失败。' });
        }
    };

    const profiles = payload?.state.profiles ?? [];
    const bindings = payload?.state.bindings ?? { codex: null, claude: null };
    const codexExec = payload?.executors.codex;
    const claudeExec = payload?.executors.claude;
    const agyExec = payload?.executors.agy;
    const codebuddyExec = payload?.executors.codebuddy;

    return (
        <>
            <Stack.Screen options={{ headerTitle: '大模型供应商' }} />
            <ItemList>
                <ItemGroup title="当前配置目标（已授权执行机 / Worker）">
                    <View style={styles.card}>
                        {!auth.isAuthenticated && !localLauncherSupported ? (
                            <View style={styles.warningBox} testID="provider-auth-required">
                                <Text style={styles.subTitle}>请先登录 Happy 账号</Text>
                                <Text style={styles.bodyText}>
                                    常规 Happy Web 通过已登录账号的端到端加密通道直接管理你名下已授权执行机（Happy CLI / Worker）的大模型供应商与 API Key，不会连接浏览器本机 localhost。请先登录账号后再配置。
                                </Text>
                            </View>
                        ) : targetOptions.length === 0 ? (
                            <View style={styles.warningBox} testID="provider-no-machines">
                                <Text style={styles.subTitle}>当前账号下还没有已连接的执行机（Worker / Happy CLI）</Text>
                                <Text style={styles.bodyText}>
                                    大模型供应商配置和 API Key 私有存储在你的执行机上（0600 权限，Relay 不可见明文）。请先在执行机上运行 `happy daemon start` 或完成 Windows 安装包配对登录后，回到此页面刷新即可配置。
                                </Text>
                            </View>
                        ) : (
                            <>
                                <Text style={styles.bodyText}>
                                    选择要配置大模型供应商和 API Key 的目标执行机。API Key 通过既有端到端加密通道传输并仅写入目标执行机私有文件（0600），Relay 与同步设置均不保存明文。
                                </Text>
                                <View style={styles.row} testID="provider-target-list">
                                    {targetOptions.map((opt) => {
                                        const active = selectedOption?.key === opt.key;
                                        return (
                                            <Pressable
                                                key={opt.key}
                                                accessibilityRole="button"
                                                testID={`provider-target-${opt.key}`}
                                                style={[styles.chip, active && styles.chipActive]}
                                                onPress={() => setSelectedTargetKey(opt.key)}
                                            >
                                                <Text style={[styles.chipText, active && styles.chipTextActive]}>
                                                    {opt.label} · {opt.online ? '在线' : '离线'}
                                                </Text>
                                            </Pressable>
                                        );
                                    })}
                                </View>
                                {selectedOption && (
                                    <View style={styles.noticeBox} testID="provider-target-summary">
                                        <View style={styles.rowBetween}>
                                            <Text style={styles.subTitle}>
                                                当前目标：{selectedOption.label}
                                            </Text>
                                            <ProviderStatusBadge
                                                tone={selectedOption.online ? 'success' : 'neutral'}
                                                label={selectedOption.online
                                                    ? (selectedOption.target.kind === 'machine' ? '在线 · 端到端加密 RPC' : '本机启动器 127.0.0.1')
                                                    : '执行机离线'}
                                            />
                                        </View>
                                        <Text style={styles.monoText}>
                                            主机：{selectedOption.host} · 平台：{selectedOption.platform} · 版本：{selectedOption.version}
                                            {selectedOption.target.kind === 'machine' ? ` · 机器 ID：${selectedOption.target.machineId.slice(0, 12)}` : ''}
                                        </Text>
                                    </View>
                                )}
                                {selectedOption && !selectedOption.online && (
                                    <View style={styles.warningBox} testID="provider-target-offline">
                                        <Text style={styles.subTitle}>所选执行机当前离线</Text>
                                        <Text style={styles.bodyText}>
                                            请在「{selectedOption.label}」上启动 Happy Daemon / Worker 后等待上线，或切换上方其他在线执行机。为保证密钥归属与安全，常规 Web 不会回退到浏览器本机 localhost。
                                        </Text>
                                    </View>
                                )}
                            </>
                        )}
                    </View>
                </ItemGroup>

                {activeTarget && (
                    <>
                        <ItemGroup title="执行器当前认证与绑定（新派活立即生效）">
                            <View style={styles.card}>
                                {!payload && !loadError ? (
                                    <View style={styles.row}>
                                        <ActivityIndicator color={theme.colors.textSecondary} />
                                        <ProviderStatusBadge tone="neutral" label="读取中" />
                                    </View>
                                ) : loadError ? (
                                    <View style={styles.errorBox} testID="provider-load-error">
                                        <View style={styles.row}>
                                            <ProviderStatusBadge tone="danger" label="读取失败" />
                                            <Text style={styles.subTitle}>读取目标执行机供应商配置失败</Text>
                                        </View>
                                        <Text style={styles.bodyText}>{loadError}</Text>
                                        <Pressable style={styles.secondaryBtn} disabled={loading} onPress={() => void reload()}>
                                            <Text style={styles.secondaryBtnText}>重试连接</Text>
                                        </Pressable>
                                    </View>
                                ) : (
                                    <>
                                        {payload?.effectStatus && (
                                            <View style={styles.noticeBox} testID="provider-effect-status">
                                                <Text style={styles.subTitle}>
                                                    生效状态：{payload.effectStatus.workerRunning ? `执行机运行中 (PID ${payload.effectStatus.pid ?? '-'})` : 'Worker 未运行'}
                                                    {typeof payload.effectStatus.runningSessionCount === 'number'
                                                        ? ` · 当前运行中会话 ${payload.effectStatus.runningSessionCount} 个`
                                                        : ''}
                                                </Text>
                                                <Text style={styles.bodyText}>{payload.effectStatus.message}</Text>
                                            </View>
                                        )}
                                        {payload?.state.migratedFromLegacy && (
                                            <View style={styles.okBox} testID="provider-legacy-migrated">
                                                <Text style={styles.bodyText}>
                                                    已自动迁移旧版模型凭证（model.env.json）到统一供应商配置格式，原有 Codex 配置保持兼容。
                                                </Text>
                                            </View>
                                        )}

                                        {(['codex', 'claude'] as const).map((harness) => {
                                            const exec = harness === 'codex' ? codexExec : claudeExec;
                                            const boundId = bindings[harness];
                                            const boundProfile = profiles.find((p) => p.id === boundId) ?? null;
                                            const executorStatus = describeExecutorStatus(exec, boundId);
                                            const compatibleProfiles = profiles.filter(
                                                (p) => p.hasApiKey && isProtocolCompatibleWithHarness(p.protocol, harness),
                                            );
                                            return (
                                                <View key={harness} style={styles.box}>
                                                    <View style={styles.rowBetween}>
                                                        <View style={styles.titleWrap}>
                                                            <Text style={styles.subTitle}>
                                                                {HARNESS_LABELS[harness]}
                                                                {harness === 'codex' ? ' · 仅支持 OpenAI Responses' : ' · 仅支持 Anthropic Messages'}
                                                            </Text>
                                                        </View>
                                                        <View style={styles.row}>
                                                            {exec?.installed && (
                                                                <ProviderStatusBadge
                                                                    tone="neutral"
                                                                    label={exec.bundled ? '已内置' : `已安装 ${exec.version ?? ''}`.trim()}
                                                                />
                                                            )}
                                                            <ProviderStatusBadge
                                                                tone={executorStatus.tone}
                                                                label={executorStatus.label}
                                                                testID={`provider-executor-status-${harness}`}
                                                            />
                                                        </View>
                                                    </View>
                                                    <Text style={styles.bodyText}>
                                                        当前方式：
                                                        {boundProfile
                                                            ? `自带 API Key → ${boundProfile.name}（模型 ${boundProfile.defaultModel}，密钥 ${boundProfile.apiKeyHint ?? '已配置'}）`
                                                            : `本机官方账号登录 / 环境默认（状态：${exec?.authenticated ? `已认证 ${exec.authSource ?? ''}` : '未认证'}）${exec?.authenticated ? '，无需自带 Key' : '，可在目标机登录或绑定下方 API Key 配置'}`}
                                                    </Text>
                                                    <Text style={styles.monoText}>
                                                        能力分层：CLI {exec?.installed ? '已发现' : '未发现'} · 认证 {exec?.authenticated ? '已通过' : '未认证'} · 模型目录 {describeModelCatalogSummary(exec)} · 执行 {exec?.executable ? '就绪' : '不可用'}
                                                    </Text>
                                                    {exec?.unavailableReason && (
                                                        <Text style={styles.bodyText}>不可用原因：{exec.unavailableReason}</Text>
                                                    )}
                                                    {!exec?.installed && harness === 'claude' && (
                                                        <View style={styles.warningBox}>
                                                            <Text style={styles.bodyText}>
                                                                当前执行机尚未探测到 Claude Code（claude）。最短操作：
                                                            </Text>
                                                            <Text style={styles.monoText}>
                                                                1) 立即使用：若已安装 Codex，可直接选择「DeepSeek (Codex / OpenAI Responses)」填 Key 即用。{'\n'}
                                                                2) 若需使用 Claude Code：在目标执行机终端执行 npm install -g @anthropic-ai/claude-code 后点击下方「刷新探测」。
                                                            </Text>
                                                        </View>
                                                    )}
                                                    <View style={styles.row}>
                                                        {activeTarget.kind === 'local-launcher' && exec?.installed && !exec.authenticated && !boundId && (
                                                            <Pressable
                                                                accessibilityRole="button"
                                                                testID={`provider-official-login-${harness}`}
                                                                disabled={!!loginBusyExecutor}
                                                                style={[styles.primaryBtn, !!loginBusyExecutor && styles.dimmed]}
                                                                onPress={() => void handleLocalOfficialLogin(harness)}
                                                            >
                                                                <Text style={styles.primaryBtnText}>
                                                                    {loginBusyExecutor === harness ? '等待浏览器授权…' : `启动 ${HARNESS_LABELS[harness]} 官方登录`}
                                                                </Text>
                                                            </Pressable>
                                                        )}
                                                        <Pressable
                                                            accessibilityRole="button"
                                                            style={[styles.chip, !boundId && styles.chipActive]}
                                                            onPress={() => void handleBind(harness, null)}
                                                        >
                                                            <Text style={[styles.chipText, !boundId && styles.chipTextActive]}>
                                                                本机官方账号登录（订阅）
                                                            </Text>
                                                        </Pressable>
                                                        {compatibleProfiles.map((p) => (
                                                            <Pressable
                                                                key={p.id}
                                                                accessibilityRole="button"
                                                                style={[styles.chip, boundId === p.id && styles.chipActive]}
                                                                onPress={() => void handleBind(harness, p.id)}
                                                            >
                                                                <Text style={[styles.chipText, boundId === p.id && styles.chipTextActive]}>
                                                                    {p.name} ({p.defaultModel})
                                                                </Text>
                                                            </Pressable>
                                                        ))}
                                                    </View>
                                                </View>
                                            );
                                        })}
                                        {(agyExec || codebuddyExec) && (
                                            <View style={styles.box} testID="provider-extra-executors">
                                                <Text style={styles.subTitle}>其他自动发现执行器（复用本机登录态，不读取明文密钥）</Text>
                                                {([
                                                    ['agy', 'AGY (Antigravity CLI)', agyExec],
                                                    ['codebuddy', 'CodeBuddy CLI', codebuddyExec],
                                                ] as const).map(([key, title, exec]) => {
                                                    if (!exec) return null;
                                                    const st = describeExecutorStatus(exec, null);
                                                    return (
                                                        <View key={key} style={styles.rowBetween}>
                                                            <View style={styles.titleWrap}>
                                                                <Text style={styles.bodyText}>
                                                                    {title}：{exec.installed ? `已发现${exec.version ? ` (${exec.version})` : ''}` : '未发现'}
                                                                    {` · 模型目录：${describeModelCatalogSummary(exec)}`}
                                                                    {exec.unavailableReason ? ` · ${exec.unavailableReason}` : ''}
                                                                </Text>
                                                            </View>
                                                            <View style={styles.row}>
                                                                {activeTarget.kind === 'local-launcher' && key === 'agy' && exec.installed && !exec.authenticated && (
                                                                    <Pressable
                                                                        accessibilityRole="button"
                                                                        testID="provider-official-login-agy"
                                                                        disabled={!!loginBusyExecutor}
                                                                        style={[styles.primaryBtn, !!loginBusyExecutor && styles.dimmed]}
                                                                        onPress={() => void handleLocalOfficialLogin('agy')}
                                                                    >
                                                                        <Text style={styles.primaryBtnText}>
                                                                            {loginBusyExecutor === 'agy' ? '等待授权…' : '启动 AGY 登录'}
                                                                        </Text>
                                                                    </Pressable>
                                                                )}
                                                                <ProviderStatusBadge tone={st.tone} label={st.label} testID={`provider-executor-status-${key}`} />
                                                            </View>
                                                        </View>
                                                    );
                                                })}
                                            </View>
                                        )}
                                        {!!loginFallbackUrl && (
                                            <View style={styles.noticeBox}>
                                                <Text style={styles.bodyText}>
                                                    如浏览器未自动弹出，请点击：
                                                    <Text
                                                        style={{ color: '#2563eb', textDecorationLine: 'underline' }}
                                                        onPress={() => window.open(loginFallbackUrl, '_blank', 'noopener')}
                                                    >
                                                        打开官方登录授权页
                                                    </Text>
                                                </Text>
                                            </View>
                                        )}
                                        <View style={styles.row}>
                                            <Pressable style={styles.secondaryBtn} disabled={loading} onPress={() => void reload()}>
                                                <Text style={styles.secondaryBtnText}>刷新执行器与配置探测</Text>
                                            </Pressable>
                                        </View>
                                    </>
                                )}
                            </View>
                        </ItemGroup>

                        {payload && !loadError && (
                            <>
                                <ItemGroup title="已保存的供应商配置">
                                    <View style={styles.card}>
                                        {profiles.length === 0 ? (
                                            <Text style={styles.bodyText}>
                                                当前执行机尚未保存自带 API Key 的供应商配置。可在下方直接选择 DeepSeek 等预设并填入 API Key。
                                            </Text>
                                        ) : (
                                            profiles.map((p) => {
                                                const isBoundCodex = bindings.codex === p.id;
                                                const isBoundClaude = bindings.claude === p.id;
                                                const savedStatus = describeSavedProfileStatus(p, bindings);
                                                return (
                                                    <View key={p.id} style={styles.box} testID={`provider-saved-${p.id}`}>
                                                        <View style={styles.rowBetween}>
                                                            <View style={styles.titleWrap}>
                                                                <Text style={styles.subTitle}>{p.name}</Text>
                                                            </View>
                                                            <View style={styles.row}>
                                                                <View style={styles.badge}>
                                                                    <Text style={styles.badgeText}>{p.protocol}</Text>
                                                                </View>
                                                                <ProviderStatusBadge
                                                                    tone={savedStatus.tone}
                                                                    label={savedStatus.label}
                                                                    testID={`provider-saved-status-${p.id}`}
                                                                />
                                                            </View>
                                                        </View>
                                                        {p.hasApiKey && !isBoundCodex && !isBoundClaude && (
                                                            <Text style={styles.bodyText} testID={`provider-unbound-${p.id}`}>
                                                                已保存但尚未绑定到 Codex / Claude，新派活不会使用此配置；需要时在上方执行器卡片中绑定。
                                                            </Text>
                                                        )}
                                                        <Text style={styles.monoText}>
                                                            Base URL: {p.baseUrl}{'\n'}
                                                            模型: {p.models.join(', ')}（默认 {p.defaultModel}）{'\n'}
                                                            API Key: {p.hasApiKey ? `已配置 (${p.apiKeyHint ?? '****'})` : '未配置'}
                                                        </Text>
                                                        <View style={styles.row}>
                                                            <Pressable
                                                                testID={`provider-edit-${p.id}`}
                                                                style={styles.secondaryBtn}
                                                                onPress={() => {
                                                                    setDraft(createDraftFromProfile(p, bindings));
                                                                    setTestResult(null);
                                                                    setActionMessage(null);
                                                                }}
                                                            >
                                                                <Text style={styles.secondaryBtnText}>编辑 / 替换 Key</Text>
                                                            </Pressable>
                                                            <Pressable style={styles.dangerBtn} onPress={() => void handleDelete(p)}>
                                                                <Text style={styles.dangerBtnText}>删除</Text>
                                                            </Pressable>
                                                        </View>
                                                    </View>
                                                );
                                            })
                                        )}
                                    </View>
                                </ItemGroup>

                                <ItemGroup title={draft.id && profiles.some((p) => p.id === draft.id) ? '编辑供应商 / 替换 Key' : '新增自带 API Key 供应商'}>
                                    <View style={styles.card}>
                                        <Text style={styles.label}>1. 选择预设（选 DeepSeek 后仅需填 API Key）</Text>
                                        <View style={styles.row}>
                                            {MODEL_PROVIDER_PRESETS.map((preset) => (
                                                <Pressable
                                                    key={preset.id}
                                                    accessibilityRole="button"
                                                    testID={`provider-preset-${preset.id}`}
                                                    style={[styles.chip, draft.preset === preset.id && styles.chipActive]}
                                                    onPress={() => selectPreset(preset.id)}
                                                >
                                                    <Text style={[styles.chipText, draft.preset === preset.id && styles.chipTextActive]}>
                                                        {preset.label}
                                                    </Text>
                                                </Pressable>
                                            ))}
                                        </View>

                                        <Text style={styles.label}>2. 协议类型（按执行器真实协议能力匹配）</Text>
                                        <View style={styles.row}>
                                            {MODEL_PROVIDER_PROTOCOLS.map((proto) => (
                                                <Pressable
                                                    key={proto}
                                                    accessibilityRole="button"
                                                    testID={`provider-protocol-${proto}`}
                                                    style={[styles.chip, draft.protocol === proto && styles.chipActive]}
                                                    onPress={() => selectProtocol(proto)}
                                                >
                                                    <Text style={[styles.chipText, draft.protocol === proto && styles.chipTextActive]}>
                                                        {PROTOCOL_LABELS[proto]}
                                                    </Text>
                                                </Pressable>
                                            ))}
                                        </View>

                                        <View
                                            testID="provider-protocol-compat"
                                            style={protocolCompat.compatibleHarnesses.length === 0 ? styles.warningBox : styles.noticeBox}
                                        >
                                            <Text style={styles.bodyText}>{protocolCompat.summary}</Text>
                                            {draft.protocol === 'anthropic-messages' && claudeExec && !claudeExec.installed && (
                                                <Text style={styles.bodyText}>
                                                    提示：当前执行机未探测到 claude。可先安装 Claude Code，或改选「DeepSeek (Codex / OpenAI Responses)」直接复用 Codex。
                                                </Text>
                                            )}
                                        </View>

                                        <Text style={styles.label}>显示名称</Text>
                                        <TextInput
                                            testID="provider-name-input"
                                            style={styles.input}
                                            value={draft.name}
                                            onChangeText={(text) => setDraft((prev) => ({ ...prev, name: text }))}
                                            placeholder="例如 DeepSeek (Codex)"
                                            placeholderTextColor={theme.colors.textSecondary}
                                        />

                                        <Text style={styles.label}>Base URL（仅允许 https:// 或目标机本机 http://127.0.0.1，不含 /v1/messages 等后缀）</Text>
                                        <TextInput
                                            testID="provider-baseurl-input"
                                            style={styles.input}
                                            value={draft.baseUrl}
                                            onChangeText={(text) => setDraft((prev) => ({ ...prev, baseUrl: text }))}
                                            placeholder="https://api.deepseek.com"
                                            autoCapitalize="none"
                                            autoCorrect={false}
                                            placeholderTextColor={theme.colors.textSecondary}
                                        />
                                        {baseUrlCheck && !baseUrlCheck.ok && (
                                            <Text style={[styles.bodyText, { color: '#DC2626' }]}>{baseUrlCheck.error}</Text>
                                        )}
                                        {baseUrlCheck && baseUrlCheck.ok && baseUrlCheck.warning && (
                                            <Text style={[styles.bodyText, { color: '#D97706' }]}>{baseUrlCheck.warning}</Text>
                                        )}
                                        {originChanged && (
                                            <View style={styles.warningBox}>
                                                <Text style={styles.bodyText}>
                                                    安全校验：Base URL 域名已变更，为防止旧供应商密钥被发送到新主机，必须重新输入新主机的 API Key。
                                                </Text>
                                            </View>
                                        )}

                                        <Text style={styles.label}>模型 ID（第一个为默认模型，多个用逗号分隔，不含 /）</Text>
                                        <TextInput
                                            testID="provider-models-input"
                                            style={styles.input}
                                            value={draft.modelsText}
                                            onChangeText={(text) => setDraft((prev) => ({ ...prev, modelsText: text }))}
                                            placeholder="deepseek-flash, deepseek-v4-pro"
                                            autoCapitalize="none"
                                            autoCorrect={false}
                                            placeholderTextColor={theme.colors.textSecondary}
                                        />

                                        <Text style={styles.label}>
                                            API Key（端到端加密传至目标执行机，仅写 0600 私有文件，不上传 Relay 明文或同步设置）
                                            {draft.hasExistingKey ? ` · 已配置 ${draft.existingKeyHint ?? '****'}，同域名留空则保留` : ''}
                                        </Text>
                                        <TextInput
                                            testID="provider-apikey-input"
                                            style={styles.input}
                                            value={draft.apiKey}
                                            onChangeText={(text) => setDraft((prev) => ({ ...prev, apiKey: text }))}
                                            placeholder={draft.hasExistingKey ? '留空保留已保存密钥，或输入新 Key 替换' : 'sk-...'}
                                            secureTextEntry
                                            autoCapitalize="none"
                                            autoCorrect={false}
                                            placeholderTextColor={theme.colors.textSecondary}
                                        />

                                        {draft.protocol === 'anthropic-messages' && (
                                            <>
                                                <Text style={styles.label}>Anthropic 认证头</Text>
                                                <View style={styles.row}>
                                                    <Pressable
                                                        style={[styles.chip, draft.headerStyle === 'bearer' && styles.chipActive]}
                                                        onPress={() => setDraft((prev) => ({ ...prev, headerStyle: 'bearer' }))}
                                                    >
                                                        <Text style={[styles.chipText, draft.headerStyle === 'bearer' && styles.chipTextActive]}>
                                                            Authorization: Bearer（DeepSeek / 网关推荐）
                                                        </Text>
                                                    </Pressable>
                                                    <Pressable
                                                        style={[styles.chip, draft.headerStyle === 'x-api-key' && styles.chipActive]}
                                                        onPress={() => setDraft((prev) => ({ ...prev, headerStyle: 'x-api-key' }))}
                                                    >
                                                        <Text style={[styles.chipText, draft.headerStyle === 'x-api-key' && styles.chipTextActive]}>
                                                            x-api-key（Anthropic 官方）
                                                        </Text>
                                                    </Pressable>
                                                </View>
                                            </>
                                        )}

                                        <Text style={styles.label}>保存后绑定到执行器</Text>
                                        <View style={styles.row}>
                                            {(['codex', 'claude'] as const).map((harness) => {
                                                const compatible = isProtocolCompatibleWithHarness(draft.protocol, harness);
                                                return (
                                                    <Pressable
                                                        key={harness}
                                                        disabled={!compatible}
                                                        style={[
                                                            styles.chip,
                                                            draft.bindToHarness === harness && styles.chipActive,
                                                            !compatible && styles.dimmed,
                                                        ]}
                                                        onPress={() => compatible && setDraft((prev) => ({ ...prev, bindToHarness: harness }))}
                                                    >
                                                        <Text style={[styles.chipText, draft.bindToHarness === harness && styles.chipTextActive]}>
                                                            绑定 {HARNESS_LABELS[harness]}{compatible ? '' : '（协议不兼容）'}
                                                        </Text>
                                                    </Pressable>
                                                );
                                            })}
                                            <Pressable
                                                style={[styles.chip, draft.bindToHarness === 'none' && styles.chipActive]}
                                                onPress={() => setDraft((prev) => ({ ...prev, bindToHarness: 'none' }))}
                                            >
                                                <Text style={[styles.chipText, draft.bindToHarness === 'none' && styles.chipTextActive]}>
                                                    仅保存暂不绑定
                                                </Text>
                                            </Pressable>
                                        </View>

                                        <View style={styles.row}>
                                            <Pressable
                                                testID="provider-test-btn"
                                                disabled={testing || saving}
                                                style={[styles.secondaryBtn, (testing || saving) && styles.dimmed]}
                                                onPress={() => void handleTest()}
                                            >
                                                <Text style={styles.secondaryBtnText}>{testing ? '测试中…' : '测试连接'}</Text>
                                            </Pressable>
                                            <Pressable
                                                testID="provider-save-btn"
                                                disabled={saving || testing}
                                                style={[styles.primaryBtn, (saving || testing) && styles.dimmed]}
                                                onPress={() => void handleSave(false)}
                                            >
                                                <Text style={styles.primaryBtnText}>{saving ? '保存中…' : '保存配置'}</Text>
                                            </Pressable>
                                            {draft.hasExistingKey && (
                                                <Pressable
                                                    disabled={saving || testing}
                                                    style={[styles.dangerBtn, (saving || testing) && styles.dimmed]}
                                                    onPress={() => void handleSave(true)}
                                                >
                                                    <Text style={styles.dangerBtnText}>清除已存 Key</Text>
                                                </Pressable>
                                            )}
                                        </View>

                                        {testResult && (
                                            <View testID="provider-test-result" style={testResult.ok ? styles.okBox : styles.errorBox}>
                                                <Text style={styles.subTitle}>
                                                    {testResult.ok ? '连接测试通过' : `连接测试失败 (${testResult.code})`}
                                                </Text>
                                                <Text style={styles.bodyText}>{testResult.message}</Text>
                                                {testResult.endpointTested && (
                                                    <Text style={styles.monoText}>探测端点：{testResult.endpointTested}</Text>
                                                )}
                                            </View>
                                        )}

                                        {actionMessage && (
                                            <View testID="provider-action-msg" style={actionMessage.kind === 'ok' ? styles.okBox : styles.errorBox}>
                                                <Text style={styles.bodyText}>{actionMessage.text}</Text>
                                            </View>
                                        )}
                                    </View>
                                </ItemGroup>
                            </>
                        )}
                    </>
                )}

                <ItemGroup title="厂商官方订阅登录与费用归属说明（沿用官方登录，不代理令牌）">
                    <View style={styles.card}>
                        <View style={styles.box}>
                            <Text style={styles.subTitle}>1. ChatGPT 订阅（Plus / Pro / Business / Enterprise）→ Codex CLI</Text>
                            <Text style={styles.bodyText}>
                                • 登录方式：在上方将 Codex 设为「本机官方账号登录」，在目标执行机终端运行 `codex login` 按浏览器提示授权；用 `codex login status` 查看状态，过期时重新执行即可。{'\n'}
                                • 费用与限制：ChatGPT 消费订阅与 OpenAI API Platform 完全分账，不含 API 用量，也不能用于自定义 Base URL。若环境变量残留 `OPENAI_API_KEY` 会绕过订阅直接按 Token 扣 API 费。
                            </Text>
                        </View>
                        <View style={styles.box}>
                            <Text style={styles.subTitle}>2. Claude 订阅（Pro / Max / Team / Enterprise）→ Claude Code</Text>
                            <Text style={styles.bodyText}>
                                • 登录方式：将 Claude Code 设为「本机官方账号登录」，在目标执行机终端运行 `claude auth login`（用 `claude auth status` 检查）；过期后重登即可。{'\n'}
                                • 费用与限制：Claude 消费订阅不含 Anthropic Console API 额度，且官方条款禁止将订阅 OAuth 用于第三方工具或自定义 Base URL（切勿把订阅登录当作通用 API Key 转发）。
                            </Text>
                        </View>
                        <View style={styles.box}>
                            <Text style={styles.subTitle}>3. DeepSeek（仅 API Key 按量余额，无付费消费订阅）</Text>
                            <Text style={styles.bodyText}>
                                • DeepSeek 网页/App 聊天免费，与开放平台（platform.deepseek.com）预付余额完全独立。请在控制台创建 API Key 并充值后填入上方 DeepSeek 预设即可；无需也不建议抽取网页 Cookie 冒充 API Key。{'\n'}
                                • 本版本不提供 Dot 自营托管订阅或代充值服务，所有调用费用均直接归属你自己的厂商账号。
                            </Text>
                        </View>
                    </View>
                </ItemGroup>
            </ItemList>
        </>
    );
}
