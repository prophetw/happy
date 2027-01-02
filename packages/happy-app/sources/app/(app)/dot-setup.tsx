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
import { Encryption } from '@/sync/encryption/encryption';
import { isDotSetupWeb } from '@/sync/serverConfig';

type SetupStatus = {
    configured: boolean;
    pending: boolean;
    enableWorker?: boolean;
    publicOrigin?: string;
    lastBackup?: { lastBackupAt?: string; outputName?: string } | null;
};

const setupErrorMessages: Record<string, string> = {
    INVALID_SETUP_CODE: '安装验证码无效，请核对安装器显示的验证码。',
    INVALID_ACCOUNT: 'Happy 账号验证失败。请刷新页面后重试。',
    INVALID_ACCOUNT_PROOF: '账号签名证明校验失败。请刷新页面后重试。',
    SECRET_NOT_ALLOWED: '安全策略禁止向安装服务上传恢复密钥。',
    INVALID_CHALLENGE: '安装挑战码无效，请重试。',
    CHALLENGE_EXPIRED: '安装挑战码已过期，请重试。',
    LOCAL_ADMIN_ONLY: '管理配置入口仅允许在本机回环地址访问。',
    INVALID_PROJECT_PATH: '请使用 /projects 下的绝对路径。',
    PROJECT_UNAVAILABLE: '项目目录不可用，请检查路径及读写权限。',
    INVALID_MODEL_KEY: 'Codex 授权失败，请检查 OpenAI API 密钥。',
    MODEL_NOT_AVAILABLE: '当前 OpenAI 账号无法使用配置所需的 Codex 模型。',
    MODEL_SERVICE_UNAVAILABLE: '暂时无法验证 Codex 授权，请检查服务器网络后重试。',
    RELAY_UNAVAILABLE: '暂时无法连接 Happy Relay，请通过安装器的诊断入口检查服务。',
    RUNTIME_SETUP_FAILED: '执行器或工作台启动失败，请通过安装器的诊断入口检查服务后重试。',
    SETUP_UNAVAILABLE: '暂时无法保存配置，请通过安装器的诊断入口检查服务后重试。',
};

function setupError(code: unknown): string | undefined {
    return typeof code === 'string' && Object.hasOwn(setupErrorMessages, code) ? setupErrorMessages[code] : undefined;
}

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
    const [busy, setBusy] = React.useState(false);
    const [statusAttempt, setStatusAttempt] = React.useState(0);
    const [recoveryInput, setRecoveryInput] = React.useState('');
    const [recoveryVerified, setRecoveryVerified] = React.useState(false);
    const [recoveryError, setRecoveryError] = React.useState('');
    const [recoveryBusy, setRecoveryBusy] = React.useState(false);
    const [copiedKey, setCopiedKey] = React.useState(false);
    const saving = React.useRef(false);
    const pending = status?.pending === true;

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
        let pollTimer: ReturnType<typeof setTimeout> | undefined;
        const loadStatus = async () => {
            try {
                const response = await fetch('/dot-setup/api/status', {
                    cache: 'no-store', redirect: 'error', signal: controller.signal,
                });
                if (!response.ok) throw new Error('setup_status_failed');
                const result: unknown = await response.json();
                if (!result || typeof result !== 'object' || !('configured' in result) || typeof result.configured !== 'boolean'
                    || !('projectPath' in result) || typeof result.projectPath !== 'string') {
                    throw new Error('setup_status_invalid');
                }
                if (controller.signal.aborted) return;
                const data = result as SetupStatus & { projectPath: string; error?: string };
                const isPending = !data.configured && data.pending === true;
                setStatus({
                    configured: data.configured,
                    pending: isPending,
                    enableWorker: data.enableWorker,
                    publicOrigin: data.publicOrigin,
                    lastBackup: data.lastBackup,
                });
                setProjectPath(current => current || data.projectPath);
                if (typeof data.enableWorker === 'boolean' && !data.configured && !isPending) {
                    setEnableWorker(data.enableWorker);
                }
                setError(data.error
                    ? setupError(data.error) ?? '配置暂未完成。请通过安装器的诊断入口检查服务后重试。'
                    : '');
                if (data.configured) {
                    setCode('');
                    setApiKey('');
                } else if (isPending) {
                    pollTimer = setTimeout(loadStatus, 2000);
                }
            } catch {
                if (!controller.signal.aborted) setError('暂时无法读取安装状态。请检查安装服务后重试。');
            }
        };
        void loadStatus();
        return () => {
            controller.abort();
            clearTimeout(pollTimer);
        };
    }, [statusAttempt]);

    const retryStatus = () => {
        setError('');
        setStatusAttempt(value => value + 1);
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
                const body = await response.json().catch(() => null);
                if (body?.error !== 'ALREADY_CONFIGURED' && body?.error !== 'SETUP_PENDING') {
                    setError(setupError(body?.error) ?? (response.status === 401 || response.status === 403
                        ? setupErrorMessages.INVALID_SETUP_CODE
                        : '配置暂未完成。请通过安装器的诊断入口检查服务后重试。'));
                    return;
                }
            }
            setStatus(prev => ({ ...(prev ?? { configured: false, pending: true }), configured: false, pending: true, enableWorker }));
            setStatusAttempt(value => value + 1);
        } catch {
            setError('配置暂未完成。请检查连接后重试，或刷新页面查看安装状态。');
        } finally {
            setBusy(false);
            saving.current = false;
        }
    };

    return <ScrollView style={styles.screen} contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
        <View style={styles.content}>
            <Text accessibilityRole="header" style={styles.title}>Happy Dot 首次配置</Text>
            {status?.configured ? <>
                <Text style={styles.description}>
                    配置已完成。安装服务未保存你的恢复密钥；请务必妥善保存并验证恢复密钥后再投入真实数据。
                </Text>
                {!!status.publicOrigin && (
                    <Text selectable style={styles.description}>对外访问入口：{status.publicOrigin}</Text>
                )}
                <Text style={styles.description}>
                    最近备份：{status.lastBackup?.lastBackupAt ? `${status.lastBackup.lastBackupAt}（${status.lastBackup.outputName ?? ''}）` : '尚未备份（建议运行 ./dot-admin backup）'}
                </Text>
                {auth.isAuthenticated && !!formattedRecoveryKey && (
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
                <RoundButton size="large" title={auth.isAuthenticated ? '打开 Dots 工作台' : '恢复 Happy 账号'}
                    onPress={() => router.push(auth.isAuthenticated ? '/dots' : '/restore/manual')} />
                {auth.isAuthenticated && <RoundButton display="inverted" title="备份 Happy 账号"
                    onPress={() => router.push('/settings/account')} />}
            </> : pending ? <>
                <Text style={styles.description}>正在启动 Dots 工作台与服务。</Text>
                {error ? <>
                    <Text accessibilityRole="alert" style={styles.error}>{error}</Text>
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
                {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
                <RoundButton size="large" title="完成配置" loadingTitle="正在验证并配置…"
                    disabled={busy || !code.trim() || (enableWorker && !projectPath.trim().startsWith('/')) || !apiKey.trim()}
                    loading={busy} onPress={() => void configure()} />
            </> : error ? <>
                <Text accessibilityRole="alert" style={styles.error}>{error}</Text>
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
