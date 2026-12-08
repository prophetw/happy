import * as React from 'react';
import { getRandomBytesAsync } from 'expo-crypto';
import { Redirect, useRouter } from 'expo-router';
import { ActivityIndicator, Platform, ScrollView, Text, TextInput, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { authGetToken } from '@/auth/authGetToken';
import { RoundButton } from '@/components/RoundButton';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { Encryption } from '@/sync/encryption/encryption';
import { isDotSetupWeb } from '@/sync/serverConfig';

type SetupStatus = { configured: boolean; pending: boolean };

const setupErrorMessages: Record<string, string> = {
    INVALID_SETUP_CODE: '安装验证码无效，请核对安装器显示的验证码。',
    INVALID_ACCOUNT: 'Happy 账号验证失败。请刷新页面后重试。',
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
    const [error, setError] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [statusAttempt, setStatusAttempt] = React.useState(0);
    const saving = React.useRef(false);
    const pending = status?.pending === true;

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
                const { configured, projectPath } = result;
                const pending = !configured && 'pending' in result && result.pending === true;
                setStatus({ configured, pending });
                setProjectPath(current => current || projectPath);
                setError('error' in result && result.error
                    ? setupError(result.error) ?? '配置暂未完成。请通过安装器的诊断入口检查服务后重试。'
                    : '');
                if (result.configured) {
                    setCode('');
                    setApiKey('');
                } else if (pending) {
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
                // Keep the same identity if provisioning fails or the response is lost.
                await auth.login(credentials.token, credentials.secret);
            }
            const accountSeed = decodeBase64(credentials.secret, 'base64url');
            const { contentDataKey } = await Encryption.create(accountSeed);
            const response = await fetch('/dot-setup/api/configure', {
                method: 'POST',
                cache: 'no-store',
                redirect: 'error',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    code: code.trim(),
                    token: credentials.token,
                    secret: encodeBase64(accountSeed),
                    contentPublicKey: encodeBase64(contentDataKey),
                    projectPath: projectPath.trim(),
                    apiKey: apiKey.trim(),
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
            setStatus({ configured: false, pending: true });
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
                <Text style={styles.description}>配置已完成。{auth.isAuthenticated ? '可以打开 Dots 工作台。' : '请恢复首次配置时的 Happy 账号。'}</Text>
                <RoundButton size="large" title={auth.isAuthenticated ? '打开 Dots 工作台' : '恢复 Happy 账号'}
                    onPress={() => router.push(auth.isAuthenticated ? '/dots' : '/restore/manual')} />
                {auth.isAuthenticated && <RoundButton display="inverted" title="备份 Happy 账号"
                    onPress={() => router.push('/settings/account')} />}
            </> : pending ? <>
                <Text style={styles.description}>正在启动 Codex 执行器和 Dots 工作台。</Text>
                {error ? <>
                    <Text accessibilityRole="alert" style={styles.error}>{error}</Text>
                    <RoundButton title="重试读取安装状态" onPress={retryStatus} />
                </> : <ActivityIndicator accessibilityLabel="正在完成安装配置" color={theme.colors.textSecondary} />}
            </> : status ? <>
                <Text style={styles.description}>为 Codex 执行器授权，并选择第一个可用项目目录。</Text>
                <View style={styles.fields}>
                    <View style={styles.field}>
                        <Text style={styles.label}>安装验证码</Text>
                        <TextInput style={styles.input} accessibilityLabel="安装验证码" testID="dot-setup-code"
                            autoComplete="off" autoCapitalize="none" autoCorrect={false} editable={!busy}
                            secureTextEntry value={code} onChangeText={setCode} maxLength={256} />
                        <Text style={styles.description}>从运行安装器的终端复制验证码。</Text>
                    </View>
                    <View style={styles.field}>
                        <Text style={styles.label}>项目目录</Text>
                        <TextInput style={styles.input} accessibilityLabel="项目目录" testID="dot-setup-project"
                            autoComplete="off" autoCapitalize="none" autoCorrect={false} editable={!busy}
                            value={projectPath} onChangeText={setProjectPath} maxLength={4096} />
                        <Text style={styles.description}>选择安装实例的 /projects 下的目录。</Text>
                    </View>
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
                    disabled={busy || !code.trim() || !projectPath.trim().startsWith('/') || !apiKey.trim()}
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
    content: { width: '100%', maxWidth: 470, alignSelf: 'center', gap: 20 },
    title: { color: theme.colors.text, fontSize: 28, fontWeight: '600' },
    description: { color: theme.colors.textSecondary, fontSize: 14, lineHeight: 20 },
    fields: { gap: 18 },
    field: { gap: 6 },
    label: { color: theme.colors.text, fontSize: 15, fontWeight: '600' },
    input: { minHeight: 44, borderWidth: 1, borderColor: theme.colors.divider, borderRadius: 10,
        paddingHorizontal: 12, color: theme.colors.text, fontSize: 16 },
    error: { color: theme.colors.status.error, lineHeight: 22 },
}));
