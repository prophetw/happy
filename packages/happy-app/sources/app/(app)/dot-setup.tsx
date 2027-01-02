import * as React from 'react';
import * as Clipboard from 'expo-clipboard';
import { getRandomBytesAsync } from 'expo-crypto';
import { Redirect, useRouter } from 'expo-router';
import { ActivityIndicator, Platform, Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { authGetToken } from '@/auth/authGetToken';
import { formatSecretKeyForBackup, normalizeSecretKey } from '@/auth/secretKeyBackup';
import { RoundButton } from '@/components/RoundButton';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { encodeHex } from '@/encryption/hex';
import sodium from '@/encryption/libsodium.lib';
import { sha256Bytes } from '@/sync/dotKvCrypto';
import { resolveDotSetupConfigureError, resolveDotSetupStatusError, type DotSetupErrorCode } from '@/sync/dotSetupErrors';
import { Encryption } from '@/sync/encryption/encryption';
import { isDotSetupWeb } from '@/sync/serverConfig';
import { t } from '@/text';

type SetupStatus = {
    configured: boolean;
    pending: boolean;
    enableWorker?: boolean;
    publicOrigin?: string;
    lastBackup?: { lastBackupAt?: string; outputName?: string } | null;
};

type SetupStatusResponse = SetupStatus & {
    projectPath: string;
    error?: string;
    errorCode?: string;
};

export default function DotSetupScreen() {
    if (Platform.OS !== 'web' || !isDotSetupWeb()) return <Redirect href="/" />;
    return <DotSetup />;
}

function DotSetup() {
    const auth = useAuth();
    const router = useRouter();
    const { theme } = useUnistyles();
    const [status, setStatus] = React.useState<SetupStatus | null>(null);
    const [code, setCode] = React.useState('');
    const [projectPath, setProjectPath] = React.useState('');
    const [apiKey, setApiKey] = React.useState('');
    const [enableWorker, setEnableWorker] = React.useState(true);
    const [error, setError] = React.useState('');
    const [accountMismatch, setAccountMismatch] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [statusAttempt, setStatusAttempt] = React.useState(0);
    const [recoveryInput, setRecoveryInput] = React.useState('');
    const [recoveryVerified, setRecoveryVerified] = React.useState(false);
    const [recoveryError, setRecoveryError] = React.useState('');
    const [recoveryBusy, setRecoveryBusy] = React.useState(false);
    const [copiedKey, setCopiedKey] = React.useState(false);
    const [ownerCheck, setOwnerCheck] = React.useState<{ token: string; state: 'owner' | 'mismatch' | 'error' } | null>(null);
    const [ownerCheckAttempt, setOwnerCheckAttempt] = React.useState(0);
    const saving = React.useRef(false);
    const statusRequestSeqRef = React.useRef(0);
    const ownerRequestSeqRef = React.useRef(0);
    const currentSecretRef = React.useRef<string>(auth.credentials?.secret ?? '');
    currentSecretRef.current = auth.credentials?.secret ?? '';
    const mismatchedSecretRef = React.useRef<string | null>(null);
    const pending = status?.pending === true;
    const currentToken = auth.credentials?.token ?? '';
    // Derive ownership state synchronously from the active token so switching accounts or
    // receiving configured=true never flashes "配置已完成", a foreign key, or workspace entry.
    const resolvedOwnerState: 'idle' | 'checking' | 'owner' | 'mismatch' | 'error' = !status?.configured || !auth.isAuthenticated || !currentToken
        ? 'idle'
        : ownerCheck?.token === currentToken
            ? ownerCheck.state
            : 'checking';
    const translateSetupError = React.useCallback((errorCode: DotSetupErrorCode) => t(`dotSetup.errors.${errorCode}`), []);

    React.useEffect(() => {
        setRecoveryInput('');
        setRecoveryVerified(false);
        setRecoveryError('');
        setCopiedKey(false);
    }, [auth.credentials?.secret]);

    React.useEffect(() => {
        const currentSecret = auth.credentials?.secret ?? '';
        if (accountMismatch && mismatchedSecretRef.current !== null && currentSecret !== mismatchedSecretRef.current) {
            mismatchedSecretRef.current = null;
            setAccountMismatch(false);
            setError('');
        }
    }, [accountMismatch, auth.credentials?.secret]);

    const formattedRecoveryKey = React.useMemo(() => {
        if (!auth.credentials?.secret) return '';
        try {
            return formatSecretKeyForBackup(auth.credentials.secret);
        } catch {
            return '';
        }
    }, [auth.credentials?.secret]);

    React.useEffect(() => {
        const controller = new AbortController();
        const requestSeq = ++statusRequestSeqRef.current;
        let pollTimer: ReturnType<typeof setTimeout> | undefined;
        const isCurrentStatusRequest = () => !controller.signal.aborted && statusRequestSeqRef.current === requestSeq;
        const loadStatus = async () => {
            try {
                const response = await fetch('/dot-setup/api/status', {
                    cache: 'no-store', redirect: 'error', signal: controller.signal,
                });
                if (!response.ok) {
                    const errBody = await response.json().catch(() => null) as { error?: string; errorCode?: string } | null;
                    if (!isCurrentStatusRequest()) return;
                    const resolved = resolveDotSetupStatusError(errBody, t('dotSetup.errors.statusReadFailed'), translateSetupError);
                    setError(resolved?.message ?? t('dotSetup.errors.statusReadFailed'));
                    setAccountMismatch(Boolean(resolved?.isAccountMismatch));
                    mismatchedSecretRef.current = resolved?.isAccountMismatch ? currentSecretRef.current : null;
                    return;
                }
                const result: unknown = await response.json();
                if (!result || typeof result !== 'object' || !('configured' in result) || typeof result.configured !== 'boolean'
                    || !('projectPath' in result) || typeof result.projectPath !== 'string') {
                    throw new Error('setup_status_invalid');
                }
                if (!isCurrentStatusRequest()) return;
                const data = result as SetupStatusResponse;
                const isReady = data.configured === true && data.pending === false;
                const isPending = !isReady && data.pending === true;
                setStatus({
                    configured: isReady,
                    pending: isPending,
                    enableWorker: data.enableWorker,
                    publicOrigin: data.publicOrigin,
                    lastBackup: data.lastBackup,
                });
                setProjectPath(current => current || data.projectPath);
                if (typeof data.enableWorker === 'boolean' && !isReady && !isPending) {
                    setEnableWorker(data.enableWorker);
                }
                const resolvedStatusError = resolveDotSetupStatusError(
                    { error: data.error, errorCode: data.errorCode },
                    t('dotSetup.errors.fallback'),
                    translateSetupError,
                );
                if (resolvedStatusError) {
                    setError(resolvedStatusError.message);
                    setAccountMismatch(resolvedStatusError.isAccountMismatch);
                    mismatchedSecretRef.current = resolvedStatusError.isAccountMismatch ? currentSecretRef.current : null;
                } else {
                    setError('');
                    setAccountMismatch(false);
                    mismatchedSecretRef.current = null;
                }
                if (isReady) {
                    setCode('');
                    setApiKey('');
                } else {
                    // Never carry an earlier ownership result across a non-configured/pending status.
                    setOwnerCheck(null);
                    if (isPending) {
                        pollTimer = setTimeout(loadStatus, 1000);
                    }
                }
            } catch {
                if (isCurrentStatusRequest()) {
                    setAccountMismatch(false);
                    mismatchedSecretRef.current = null;
                    setError(t('dotSetup.errors.statusReadFailed'));
                }
            }
        };
        void loadStatus();
        return () => {
            controller.abort();
            clearTimeout(pollTimer);
        };
    }, [statusAttempt]);

    React.useEffect(() => {
        if (!status?.configured || !auth.isAuthenticated || !currentToken) return;
        const controller = new AbortController();
        const requestSeq = ++ownerRequestSeqRef.current;
        const isCurrentOwnerRequest = () => !controller.signal.aborted && ownerRequestSeqRef.current === requestSeq;

        const commitOwnerIfStillConfigured = async () => {
            // Re-verify live /dot-setup/api/status right before unlocking completion/recovery key/workspace
            // so a freshly restarted Control answering /site-owner cannot outrun pending setup readiness.
            const freshStatusRes = await fetch('/dot-setup/api/status', {
                cache: 'no-store',
                redirect: 'error',
                signal: controller.signal,
            });
            if (!isCurrentOwnerRequest()) return;
            if (!freshStatusRes.ok) {
                setOwnerCheck({ token: currentToken, state: 'error' });
                return;
            }
            const freshStatus: unknown = await freshStatusRes.json().catch(() => null);
            if (!isCurrentOwnerRequest()) return;
            if (!freshStatus || typeof freshStatus !== 'object' || !('configured' in freshStatus)
                || typeof freshStatus.configured !== 'boolean' || !('projectPath' in freshStatus)
                || typeof freshStatus.projectPath !== 'string') {
                setOwnerCheck({ token: currentToken, state: 'error' });
                return;
            }
            const data = freshStatus as SetupStatusResponse;
            const isReady = data.configured === true && data.pending === false;
            if (!isReady) {
                const isPending = data.pending === true;
                setOwnerCheck(null);
                setStatus({
                    configured: false,
                    pending: isPending,
                    enableWorker: data.enableWorker,
                    publicOrigin: data.publicOrigin,
                    lastBackup: data.lastBackup,
                });
                if (isPending) {
                    setStatusAttempt(value => value + 1);
                }
                return;
            }
            setStatus({
                configured: true,
                pending: false,
                enableWorker: data.enableWorker,
                publicOrigin: data.publicOrigin,
                lastBackup: data.lastBackup,
            });
            setOwnerCheck({ token: currentToken, state: 'owner' });
        };

        const verifySiteOwner = async () => {
            try {
                const response = await fetch('/happy-control/v1/site-owner', {
                    headers: { Authorization: `Bearer ${currentToken}` },
                    cache: 'no-store',
                    redirect: 'error',
                    signal: controller.signal,
                });
                if (!isCurrentOwnerRequest()) return;
                if (response.ok) {
                    const payload = await response.json().catch(() => null) as { ok?: unknown; data?: { isOwner?: unknown } } | null;
                    if (!isCurrentOwnerRequest()) return;
                    if (payload?.ok === true && typeof payload.data?.isOwner === 'boolean') {
                        if (!payload.data.isOwner) {
                            setOwnerCheck({ token: currentToken, state: 'mismatch' });
                            return;
                        }
                        await commitOwnerIfStillConfigured();
                        return;
                    }
                    setOwnerCheck({ token: currentToken, state: 'error' });
                    return;
                }
                // Compatibility fallback for older Control binaries without /site-owner when built-in worker is enabled.
                if (response.status === 404 && status.enableWorker !== false) {
                    const machinesRes = await fetch('/happy-control/v1/host-read/machines', {
                        headers: { Authorization: `Bearer ${currentToken}` },
                        cache: 'no-store',
                        redirect: 'error',
                        signal: controller.signal,
                    });
                    if (!isCurrentOwnerRequest()) return;
                    if (machinesRes.ok) {
                        const machinesPayload = await machinesRes.json().catch(() => null) as {
                            ok?: unknown;
                            data?: { workers?: Array<{ id?: unknown }> };
                        } | null;
                        if (!isCurrentOwnerRequest()) return;
                        if (machinesPayload?.ok === true && Array.isArray(machinesPayload.data?.workers)) {
                            const ownsSingleHostWorker = machinesPayload.data.workers.some(w => w?.id === 'single-host-worker');
                            if (!ownsSingleHostWorker) {
                                setOwnerCheck({ token: currentToken, state: 'mismatch' });
                                return;
                            }
                            await commitOwnerIfStillConfigured();
                            return;
                        }
                    }
                }
                // Fail closed: never claim ownership or show completion when verification cannot succeed.
                setOwnerCheck({ token: currentToken, state: 'error' });
            } catch {
                if (isCurrentOwnerRequest()) {
                    setOwnerCheck({ token: currentToken, state: 'error' });
                }
            }
        };
        void verifySiteOwner();
        return () => {
            controller.abort();
        };
    }, [status?.configured, status?.enableWorker, auth.isAuthenticated, currentToken, ownerCheckAttempt]);

    const retryStatus = () => {
        setError('');
        setAccountMismatch(false);
        mismatchedSecretRef.current = null;
        setOwnerCheck(null);
        setStatus(prev => (prev ? { ...prev, configured: false, pending: true } : null));
        setStatusAttempt(value => value + 1);
    };

    const retryOwnerCheck = () => {
        // Re-fetch both live setup readiness and current account ownership; never reuse a stale
        // configured=true status captured before Control restarted or became unavailable.
        setError('');
        setOwnerCheck(null);
        setStatus(prev => (prev ? { ...prev, configured: false, pending: true } : null));
        setStatusAttempt(value => value + 1);
        setOwnerCheckAttempt(value => value + 1);
    };

    const copyRecoveryKey = async () => {
        if (!formattedRecoveryKey) return;
        await Clipboard.setStringAsync(formattedRecoveryKey);
        setCopiedKey(true);
    };

    const verifyRecoveryLogin = async () => {
        if (!auth.credentials?.secret || recoveryBusy) return;
        setRecoveryBusy(true);
        setRecoveryError('');
        try {
            const normalized = normalizeSecretKey(recoveryInput.trim());
            const parsedSeed = decodeBase64(normalized, 'base64url');
            const currentSeed = decodeBase64(auth.credentials.secret, 'base64url');
            if (parsedSeed.length !== 32 || currentSeed.length !== 32) {
                setRecoveryError('恢复密钥格式无效，请重新核对。');
                return;
            }
            let diff = 0;
            for (let i = 0; i < 32; i++) diff |= parsedSeed[i]! ^ currentSeed[i]!;
            if (diff !== 0) {
                setRecoveryError('输入的恢复密钥与当前账号不匹配，请核对后重试。');
                return;
            }
            const verifiedToken = await authGetToken(parsedSeed);
            if (!verifiedToken) {
                setRecoveryError('使用恢复密钥验证登录失败，请检查 Relay 连接。');
                return;
            }
            setRecoveryVerified(true);
            setRecoveryInput('');
        } catch {
            setRecoveryError('恢复密钥验证失败，请检查输入格式与服务连接。');
        } finally {
            setRecoveryBusy(false);
        }
    };

    const configure = async () => {
        if (saving.current || !status || status.configured) return;
        saving.current = true;
        setBusy(true);
        setError('');
        setAccountMismatch(false);
        mismatchedSecretRef.current = null;
        try {
            let credentials = auth.credentials;
            if (!credentials) {
                const secret = await getRandomBytesAsync(32);
                const token = await authGetToken(secret);
                if (typeof token !== 'string' || !token) throw new Error('setup_auth_failed');
                credentials = { token, secret: encodeBase64(secret, 'base64url') };
                // Keep the same identity locally; recovery secret never leaves the browser.
                await auth.login(credentials.token, credentials.secret);
            }
            const accountSeed = decodeBase64(credentials.secret, 'base64url');
            const { contentDataKey } = await Encryption.create(accountSeed);
            const signKeyPair = sodium.crypto_sign_seed_keypair(accountSeed.slice());
            const challengeRes = await fetch('/dot-setup/api/challenge', {
                cache: 'no-store',
                redirect: 'error',
            });
            if (!challengeRes.ok) throw new Error('setup_challenge_failed');
            const { challenge } = await challengeRes.json() as { challenge?: string };
            if (typeof challenge !== 'string' || !challenge) throw new Error('setup_challenge_invalid');

            const contentPublicKeyB64 = encodeBase64(contentDataKey);
            const loginPublicKeyB64 = encodeBase64(signKeyPair.publicKey);
            const tokenDigestHex = encodeHex(await sha256Bytes(new TextEncoder().encode(credentials.token))).toLowerCase();
            const proofPayload = new TextEncoder().encode(
                `happy-dot-setup-v1\n${challenge}\n${contentPublicKeyB64}\n${tokenDigestHex}`,
            );
            const signature = sodium.crypto_sign_detached(proofPayload, signKeyPair.privateKey);

            // Never send the 32-byte recovery secret to the setup service.
            const response = await fetch('/dot-setup/api/configure', {
                method: 'POST',
                cache: 'no-store',
                redirect: 'error',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    code: code.trim(),
                    token: credentials.token,
                    loginPublicKey: loginPublicKeyB64,
                    contentPublicKey: contentPublicKeyB64,
                    challenge,
                    signature: encodeBase64(signature),
                    projectPath: projectPath.trim(),
                    apiKey: apiKey.trim(),
                    enableWorker,
                }),
            });
            if (!response.ok) {
                const body = await response.json().catch(() => null) as { error?: string; errorCode?: string } | null;
                if (body?.error === 'ALREADY_CONFIGURED') {
                    // Refresh status and force fresh ownership verification; never treat 409 as
                    // success for the current browser account without proving site ownership.
                    setCode('');
                    setApiKey('');
                    setOwnerCheck(null);
                    setOwnerCheckAttempt(value => value + 1);
                    setStatus(prev => ({ ...(prev ?? { configured: false, pending: true }), configured: false, pending: true, enableWorker }));
                    setStatusAttempt(value => value + 1);
                    return;
                }
                if (body?.error !== 'SETUP_PENDING') {
                    const resolved = resolveDotSetupConfigureError(
                        { error: body?.error, errorCode: body?.errorCode },
                        t('dotSetup.errors.fallback'),
                        translateSetupError,
                    );
                    setError(resolved.message);
                    setAccountMismatch(resolved.isAccountMismatch);
                    mismatchedSecretRef.current = resolved.isAccountMismatch ? credentials.secret : null;
                    return;
                }
            }
            setOwnerCheck(null);
            setStatus(prev => ({ ...(prev ?? { configured: false, pending: true }), configured: false, pending: true, enableWorker }));
            setStatusAttempt(value => value + 1);
        } catch {
            setAccountMismatch(false);
            mismatchedSecretRef.current = null;
            setError(t('dotSetup.errors.connectionFailed'));
        } finally {
            setBusy(false);
            saving.current = false;
        }
    };

    return <ScrollView style={styles.screen} contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
        <View style={styles.content}>
            <Text accessibilityRole="header" style={styles.title}>Happy Dot 首次配置</Text>
            {status?.configured ? (
                !auth.isAuthenticated ? <>
                    <Text style={styles.description}>{t('dotSetup.configuredUnauthenticated')}</Text>
                    {!!status.publicOrigin && (
                        <Text selectable style={styles.description}>对外访问入口：{status.publicOrigin}</Text>
                    )}
                    <RoundButton size="large" testID="dot-setup-restore-bound-account" title="恢复 Happy 账号"
                        onPress={() => router.push('/restore/manual')} />
                </> : resolvedOwnerState === 'owner' ? <>
                    <Text style={styles.description}>
                        配置已完成。安装服务未保存你的恢复密钥；请务必妥善保存并验证恢复密钥后再投入真实数据。
                    </Text>
                    {!!status.publicOrigin && (
                        <Text selectable style={styles.description}>对外访问入口：{status.publicOrigin}</Text>
                    )}
                    <Text style={styles.description}>
                        最近备份：{status.lastBackup?.lastBackupAt ? `${status.lastBackup.lastBackupAt}（${status.lastBackup.outputName ?? ''}）` : '尚未备份（建议运行 ./dot-admin backup）'}
                    </Text>
                    {!!formattedRecoveryKey && (
                        <View style={styles.recoveryBox}>
                            <Text style={styles.label}>保存并验证恢复密钥（仅本浏览器可见）</Text>
                            <Text selectable testID="dot-setup-recovery-key" style={styles.mono}>{formattedRecoveryKey}</Text>
                            <Pressable accessibilityRole="button" onPress={() => void copyRecoveryKey()} style={styles.inlineBtn}>
                                <Text style={styles.inlineBtnText}>{copiedKey ? '已复制恢复密钥' : '复制恢复密钥'}</Text>
                            </Pressable>
                            {recoveryVerified ? (
                                <Text testID="dot-setup-recovery-verified" style={styles.success}>
                                    已通过恢复登录校验：该密钥可独立恢复你的账号与密文数据。
                                </Text>
                            ) : (
                                <View style={styles.field}>
                                    <Text style={styles.description}>粘贴你刚刚保存的恢复密钥，验证可用它重新登录当前服务器：</Text>
                                    <TextInput
                                        style={styles.input}
                                        testID="dot-setup-recovery-verify-input"
                                        accessibilityLabel="验证恢复密钥"
                                        autoComplete="off"
                                        autoCapitalize="none"
                                        autoCorrect={false}
                                        placeholder="粘贴保存好的恢复密钥…"
                                        value={recoveryInput}
                                        onChangeText={setRecoveryInput}
                                    />
                                    {!!recoveryError && <Text accessibilityRole="alert" style={styles.error}>{recoveryError}</Text>}
                                    <RoundButton
                                        display="inverted"
                                        title="验证恢复登录"
                                        loading={recoveryBusy}
                                        disabled={recoveryBusy || !recoveryInput.trim()}
                                        onPress={() => void verifyRecoveryLogin()}
                                    />
                                </View>
                            )}
                        </View>
                    )}
                    <RoundButton size="large" testID="dot-setup-open-workspace" title="打开 Dots 工作台"
                        onPress={() => router.push('/dots')} />
                    <RoundButton display="inverted" title="备份 Happy 账号"
                        onPress={() => router.push('/settings/account')} />
                </> : resolvedOwnerState === 'mismatch' ? <>
                    <Text accessibilityRole="alert" testID="dot-setup-error" style={styles.error}>
                        {t('dotSetup.errors.ALREADY_CONFIGURED_OTHER_ACCOUNT')}
                    </Text>
                    <RoundButton
                        size="large"
                        testID="dot-setup-relogin-original-account"
                        title={t('dotSetup.switchToBoundAccount')}
                        onPress={() => router.push('/restore/manual')}
                    />
                </> : resolvedOwnerState === 'error' ? <>
                    <Text accessibilityRole="alert" testID="dot-setup-error" style={styles.error}>
                        {t('dotSetup.errors.ownerVerifyFailed')}
                    </Text>
                    <RoundButton
                        testID="dot-setup-retry-owner-check"
                        title={t('dotSetup.retryOwnerCheck')}
                        onPress={retryOwnerCheck}
                    />
                    <RoundButton
                        display="inverted"
                        testID="dot-setup-relogin-original-account"
                        title={t('dotSetup.switchToBoundAccount')}
                        onPress={() => router.push('/restore/manual')}
                    />
                </> : <>
                    <Text style={styles.description}>{t('dotSetup.verifyingOwner')}</Text>
                    <ActivityIndicator accessibilityLabel={t('dotSetup.verifyingOwner')} color={theme.colors.textSecondary} />
                </>
            ) : pending ? <>
                <Text style={styles.description}>正在启动 Dots 工作台与服务。</Text>
                {error ? <>
                    <Text accessibilityRole="alert" testID="dot-setup-error" style={styles.error}>{error}</Text>
                    <RoundButton title="重试读取安装状态" onPress={retryStatus} />
                </> : <ActivityIndicator accessibilityLabel="正在完成安装配置" color={theme.colors.textSecondary} />}
            </> : status ? <>
                <Text style={styles.description}>由浏览器本地证明账号身份（安装服务不保存恢复密钥），并配置模型与可选本机执行器。</Text>
                <View style={styles.fields}>
                    <View style={styles.field}>
                        <Text style={styles.label}>安装验证码</Text>
                        <TextInput style={styles.input} accessibilityLabel="安装验证码" testID="dot-setup-code"
                            autoComplete="off" autoCapitalize="none" autoCorrect={false} editable={!busy}
                            secureTextEntry value={code} onChangeText={setCode} maxLength={256} />
                        <Text style={styles.description}>从运行安装器的终端复制验证码（仅限本机回环地址访问）。</Text>
                    </View>
                    <View style={styles.switchRow}>
                        <View style={{ flex: 1, gap: 4 }}>
                            <Text style={styles.label}>同时启用本机 Worker 执行器</Text>
                            <Text style={styles.description}>关闭时本机仅作为中心 Hub，任务交由其他电脑纯 Worker 执行。</Text>
                        </View>
                        <Switch testID="dot-setup-enable-worker" value={enableWorker} onValueChange={setEnableWorker} disabled={busy} />
                    </View>
                    {enableWorker && <View style={styles.field}>
                        <Text style={styles.label}>项目目录</Text>
                        <TextInput style={styles.input} accessibilityLabel="项目目录" testID="dot-setup-project"
                            autoComplete="off" autoCapitalize="none" autoCorrect={false} editable={!busy}
                            value={projectPath} onChangeText={setProjectPath} maxLength={4096} />
                        <Text style={styles.description}>选择安装实例的 /projects 下的目录。</Text>
                    </View>}
                    <View style={styles.field}>
                        <Text style={styles.label}>OpenAI API 密钥</Text>
                        <TextInput style={styles.input} accessibilityLabel="OpenAI API 密钥" testID="dot-setup-api-key"
                            autoComplete="off" autoCapitalize="none" autoCorrect={false} editable={!busy}
                            secureTextEntry value={apiKey} onChangeText={setApiKey} maxLength={4096} />
                        <Text style={styles.description}>请使用可运行 Codex 模型的 OpenAI API 密钥。</Text>
                    </View>
                </View>
                {!!error && <Text accessibilityRole="alert" testID="dot-setup-error" style={styles.error}>{error}</Text>}
                {accountMismatch && (
                    <RoundButton
                        testID="dot-setup-relogin-original-account"
                        display="inverted"
                        title={t('dotSetup.reloginWithOriginalAccount')}
                        disabled={busy}
                        onPress={() => router.push('/restore/manual')}
                    />
                )}
                <RoundButton size="large" testID="dot-setup-submit" title="完成配置" loadingTitle="正在验证并配置…"
                    disabled={busy || !code.trim() || (enableWorker && !projectPath.trim().startsWith('/')) || !apiKey.trim()}
                    loading={busy} onPress={() => void configure()} />
            </> : error ? <>
                <Text accessibilityRole="alert" testID="dot-setup-error" style={styles.error}>{error}</Text>
                <RoundButton title="重试读取安装状态" onPress={retryStatus} />
            </> : <ActivityIndicator accessibilityLabel="正在读取安装状态" color={theme.colors.textSecondary} />}
        </View>
    </ScrollView>;
}

const styles = StyleSheet.create(theme => ({
    screen: { flex: 1, backgroundColor: theme.colors.surface },
    page: { flexGrow: 1, justifyContent: 'center', padding: 24 },
    content: { width: '100%', maxWidth: 500, alignSelf: 'center', gap: 20 },
    title: { color: theme.colors.text, fontSize: 28, fontWeight: '600' },
    description: { color: theme.colors.textSecondary, fontSize: 14, lineHeight: 20 },
    fields: { gap: 18 },
    field: { gap: 6 },
    switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    recoveryBox: { gap: 10, padding: 14, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.divider, backgroundColor: theme.colors.surfaceHigh },
    mono: { color: theme.colors.text, fontSize: 13, fontFamily: 'monospace' },
    inlineBtn: { alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: theme.colors.button.primary.background },
    inlineBtnText: { color: theme.colors.button.primary.tint, fontSize: 13, fontWeight: '600' },
    label: { color: theme.colors.text, fontSize: 15, fontWeight: '600' },
    input: { minHeight: 44, borderWidth: 1, borderColor: theme.colors.divider, borderRadius: 10,
        paddingHorizontal: 12, color: theme.colors.text, fontSize: 16 },
    error: { color: theme.colors.status.error, lineHeight: 22 },
    success: { color: '#15803d', fontSize: 14, lineHeight: 20, fontWeight: '600' },
}));
