import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, TextInput, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Ionicons } from '@expo/vector-icons';
import { Redirect, Stack, useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { ItemList } from '@/components/ItemList';
import { ItemGroup } from '@/components/ItemGroup';
import { RoundButton } from '@/components/RoundButton';
import { QRCode } from '@/components/qr/QRCode';
import { layout } from '@/components/layout';
import { Modal } from '@/modal';
import { t } from '@/text';
import { useAuth } from '@/auth/AuthContext';
import { authQRStart, generateAuthKeyPair } from '@/auth/authQRStart';
import { authQRWait } from '@/auth/authQRWait';
import { authAccountApprove } from '@/auth/authAccountApprove';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { encryptBox } from '@/encryption/libsodium';
import { getPublicRelayUrl, getServerUrl, isLoopbackServerUrl } from '@/sync/serverConfig';
import {
    SERVER_SETTINGS_DEEP_LINK,
    ANDROID_APK,
    getWebEntries,
    windowsDownload,
    normalizeMobileRelayUrl,
    parseAccountPairingLink,
} from '@/sync/mobileConnect';
import windows from '@/sync/windowsRelease.json';

const stylesheet = StyleSheet.create((theme) => ({
    card: {
        backgroundColor: Platform.select({ web: theme.colors.surface, default: 'transparent' }),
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
    bodyText: {
        ...Typography.default(),
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.textSecondary,
    },
    tipBox: {
        borderRadius: 10,
        padding: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        backgroundColor: Platform.select({ web: theme.colors.groupped.background, default: theme.colors.surfaceHigh }),
        gap: 6,
    },
    monoBox: {
        backgroundColor: Platform.select({ web: theme.colors.input.background, default: theme.colors.surfaceHigh }),
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    monoText: {
        ...Typography.mono(),
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.text,
    },
    qrWrap: {
        alignItems: 'center',
        gap: 10,
        paddingVertical: 8,
    },
    qrFrame: {
        padding: 12,
        borderRadius: 14,
        backgroundColor: '#FFFFFF',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    qrCaption: {
        ...Typography.default(),
        fontSize: 12,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        textAlign: 'center',
    },
    row: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 10,
        alignItems: 'center',
    },
    columns: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 12,
    },
    column: {
        flexBasis: 310,
        flexGrow: 1,
        flexShrink: 1,
        minWidth: 0,
    },
    webRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    divider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
        marginVertical: 2,
    },
    platformCard: {
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        borderRadius: 12,
        padding: 14,
        gap: 10,
        backgroundColor: Platform.select({ web: theme.colors.groupped.background, default: theme.colors.surfaceHigh }),
    },
    platformHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    platformTitle: {
        ...Typography.default('semiBold'),
        fontSize: 15,
        color: theme.colors.text,
    },
    linkButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.button.primary.background,
    },
    linkButtonSecondary: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    linkButtonText: {
        ...Typography.default('semiBold'),
        fontSize: 13,
        color: theme.colors.button.primary.tint,
    },
    linkButtonSecondaryText: {
        ...Typography.default('semiBold'),
        fontSize: 13,
        color: theme.colors.text,
    },
    input: {
        backgroundColor: Platform.select({ web: theme.colors.input.background, default: theme.colors.surfaceHigh }),
        paddingHorizontal: 12,
        paddingVertical: 10,
        minHeight: 44,
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        ...Typography.mono(),
        fontSize: 13,
        color: theme.colors.input.text,
    },
    statusSuccess: {
        ...Typography.default('semiBold'),
        fontSize: 13,
        lineHeight: 19,
        color: '#16A34A',
    },
    statusError: {
        ...Typography.default(),
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.textDestructive,
    },
    warningBox: {
        borderRadius: 10,
        padding: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.textDestructive,
        gap: 8,
    },
}));

function fileSize(bytes: number) {
    return (bytes / 1_000_000).toFixed(1) + ' MB';
}

function DownloadLink({ url, label, testID, filename, secondary = false }: {
    url: string; label: string; testID: string; filename?: string; secondary?: boolean;
}) {
    const { theme } = useUnistyles();
    return (
        <a href={url} download={filename} data-testid={testID} style={{ textDecoration: 'none' }}>
            <View style={secondary ? stylesheet.linkButtonSecondary : stylesheet.linkButton}>
                <Ionicons name="download-outline" size={16} color={secondary ? theme.colors.text : theme.colors.button.primary.tint} />
                <Text style={secondary ? stylesheet.linkButtonSecondaryText : stylesheet.linkButtonText}>{label}</Text>
            </View>
        </a>
    );
}

// Keep the existing route for bookmarks and installed clients.
export default function ConnectMobileScreen() {
    if (Platform.OS !== 'web') {
        return <Redirect href="/" />;
    }
    return <ConnectMobileWeb />;
}

function ConnectMobileWeb() {
    const download = windowsDownload(windows);
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const auth = useAuth();

    const rawPublicRelayUrl = getPublicRelayUrl();
    const publicRelayUrl = React.useMemo(() => {
        if (!rawPublicRelayUrl) return null;
        try {
            return normalizeMobileRelayUrl(rawPublicRelayUrl);
        } catch {
            return null;
        }
    }, [rawPublicRelayUrl]);
    const desktopServerUrl = getServerUrl();
    const webEntries = React.useMemo(
        () => getWebEntries({ publicRelayUrl }),
        [publicRelayUrl],
    );

    const [showDownloadQr, setShowDownloadQr] = React.useState(false);
    const [copiedKey, setCopiedKey] = React.useState<string | null>(null);

    // Signed-out flow: existing mobile app scans this standard `happy:///account?<pubkey>` QR to sign Web in.
    const [qrAttempt, setQrAttempt] = React.useState(0);
    const [webLoginReady, setWebLoginReady] = React.useState(false);
    const [webLoginError, setWebLoginError] = React.useState<string | null>(null);
    const [webLoginLink, setWebLoginLink] = React.useState<string | null>(null);

    // Signed-in flow: optional end-to-end approval of an existing mobile app's `/restore` QR payload.
    const [pairInput, setPairInput] = React.useState('');
    const [pairStatus, setPairStatus] = React.useState<{ kind: 'idle' | 'success' | 'error'; text: string }>({
        kind: 'idle',
        text: '',
    });
    const [approvingMobile, setApprovingMobile] = React.useState(false);
    const [canDetectQrImage, setCanDetectQrImage] = React.useState(false);

    React.useEffect(() => {
        if (typeof window !== 'undefined' && 'BarcodeDetector' in window) {
            setCanDetectQrImage(true);
        }
    }, []);

    React.useEffect(() => {
        if (auth.isAuthenticated) {
            setWebLoginReady(false);
            setWebLoginLink(null);
            setWebLoginError(null);
            return;
        }

        let cancelled = false;
        const keypair = generateAuthKeyPair();
        const link = `happy:///account?${encodeBase64(keypair.publicKey, 'base64url')}`;
        setWebLoginReady(false);
        setWebLoginError(null);
        setWebLoginLink(link);

        void (async () => {
            try {
                const started = await authQRStart(keypair);
                if (cancelled) return;
                if (!started) {
                    setWebLoginError('暂时无法向当前 Happy Relay 创建配对请求，请检查网络与服务配置后重试。');
                    return;
                }
                setWebLoginReady(true);
                const credentials = await authQRWait(keypair, undefined, () => cancelled);
                if (cancelled) return;
                if (credentials) {
                    await auth.login(credentials.token, encodeBase64(credentials.secret, 'base64url'));
                    if (!cancelled) {
                        router.dismissTo('/');
                    }
                } else {
                    setWebLoginError('扫码等待已超时或中断，请点击刷新二维码重试。');
                }
            } catch {
                if (!cancelled) {
                    setWebLoginError('创建或轮询配对请求失败，请确认当前服务连通后重试。');
                }
            } finally {
                if (!cancelled) {
                    setWebLoginReady(false);
                }
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [auth.isAuthenticated, qrAttempt]);

    const parsedMobilePair = React.useMemo(() => {
        if (!pairInput.trim()) return null;
        return parseAccountPairingLink(pairInput);
    }, [pairInput]);

    const copyText = async (key: string, value: string) => {
        try {
            await Clipboard.setStringAsync(value);
            setCopiedKey(key);
            setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 2000);
        } catch {
            Modal.alert(t('common.error'), t('errors.operationFailed'));
        }
    };

    const handleApproveMobileLogin = async () => {
        if (!auth.credentials || approvingMobile) return;
        const parsed = parseAccountPairingLink(pairInput);
        if (!parsed.ok) {
            setPairStatus({ kind: 'error', text: '请输入手机「恢复已有账号」二维码对应的有效 happy:///account?... 一次性配对链接。' });
            return;
        }

        const fingerprint = `${parsed.publicKeyBase64Url.slice(0, 12)}…`;
        const confirmed = await Modal.confirm(
            '批准此手机登录当前账号？',
            `目标服务：${publicRelayUrl ?? desktopServerUrl}\n手机一次性公钥：${fingerprint}\n\n确认后将使用端到端加密把当前账号授权给该手机，手机将看到相同的 Dot 与会话。`,
            { confirmText: '批准登录' }
        );
        if (!confirmed) return;

        setApprovingMobile(true);
        setPairStatus({ kind: 'idle', text: '' });
        try {
            const response = encryptBox(decodeBase64(auth.credentials.secret, 'base64url'), parsed.publicKey);
            await authAccountApprove(auth.credentials.token, parsed.publicKey, response);
            setPairInput('');
            setPairStatus({
                kind: 'success',
                text: `已批准手机（${fingerprint}）登录！手机端将在 1–2 秒内自动进入同一账号并看到相同的 Dot。`,
            });
        } catch {
            setPairStatus({
                kind: 'error',
                text: '批准失败：请确认手机已切换到同一 Happy 服务，且手机端仍停留在二维码配对页面后重试。',
            });
        } finally {
            setApprovingMobile(false);
        }
    };

    const handlePickQrImageOnWeb = () => {
        if (typeof document === 'undefined' || typeof window === 'undefined') return;
        const BarcodeDetectorCtor = (window as unknown as { BarcodeDetector?: new (opts: { formats: string[] }) => { detect: (source: ImageBitmap) => Promise<Array<{ rawValue?: string }>> } }).BarcodeDetector;
        if (!BarcodeDetectorCtor) {
            setPairStatus({ kind: 'error', text: '当前浏览器不支持本地二维码图片识别，请粘贴识别后的 happy:///account?... 链接，或改用下方的官方恢复密钥路径。' });
            return;
        }
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.onchange = async () => {
            const file = input.files?.[0];
            if (!file) return;
            try {
                const bitmap = await createImageBitmap(file);
                try {
                    const detector = new BarcodeDetectorCtor({ formats: ['qr_code'] });
                    const codes = await detector.detect(bitmap);
                    const match = codes.find((item) => typeof item.rawValue === 'string' && item.rawValue.startsWith('happy:///account?'));
                    if (!match?.rawValue) {
                        setPairStatus({ kind: 'error', text: '未在图片中识别到有效的 happy:///account?... 配对二维码。' });
                        return;
                    }
                    setPairInput(match.rawValue);
                    setPairStatus({ kind: 'idle', text: '' });
                } finally {
                    bitmap.close();
                }
            } catch {
                setPairStatus({ kind: 'error', text: '读取二维码图片失败，请改用粘贴链接或恢复密钥路径。' });
            }
        };
        input.click();
    };

    return (
        <>
            <Stack.Screen
                options={{
                    headerShown: true,
                    headerTitle: '下载与访问',
                    headerTitleAlign: 'center',
                    headerBackTitle: t('common.back'),
                }}
            />
            <ItemList>
                <ItemGroup title="1. 选择使用方式">
                    <View style={styles.card}>
                        <Pressable
                            accessibilityRole="button"
                            testID="connect-mobile-existing-app-banner"
                            style={styles.row}
                            onPress={() => document.getElementById('connect-mobile-service')?.scrollIntoView()}
                        >
                            <Text style={styles.platformTitle}>已安装？直接连接服务</Text>
                            <Ionicons name="arrow-down-outline" size={18} color={theme.colors.text} />
                        </Pressable>
                        <View style={styles.columns}>
                            <View style={[styles.platformCard, styles.column]} testID="windows-download">
                                <View style={styles.platformHeader}>
                                    <Ionicons name="logo-windows" size={21} color="#1685DB" />
                                    <Text style={styles.platformTitle}>Windows x64</Text>
                                </View>
                                <Text style={styles.bodyText}>构建 {windows.buildNumber} · {fileSize(download.bytes)}</Text>
                                <View style={styles.row}>
                                    {download.filename && (
                                        <DownloadLink url={download.url} filename={download.filename} label="下载 HappySetup.exe" testID="windows-installer" />
                                    )}
                                    <DownloadLink url={windows.zip.url} label="下载 Windows ZIP" testID="windows-zip" secondary={!!download.filename} />
                                </View>
                                <Text selectable style={styles.bodyText}>{download.filename
                                    ? '运行 HappySetup.exe 即可安装，无需管理员权限。安装完成后会自动打开 Happy，引导你登录并连接本机。'
                                    : '解压后在 happy-win 中双击 Install-Happy-Windows.cmd，按引导完成本机配置。'}</Text>
                                <View style={styles.divider} />
                                <View style={styles.row}>
                                    <DownloadLink url={windows.wsl.url} label="可选 WSL2 组件" testID="windows-wsl" secondary />
                                    <Text style={styles.bodyText}>{fileSize(windows.wsl.bytes)}</Text>
                                </View>
                                <Text style={styles.bodyText}>仅选用 WSL2 时下载。将组件放在 happy-win 文件夹同级，无需解压。</Text>
                            </View>
                            <View style={[styles.platformCard, styles.column]} testID="connect-mobile-android-card">
                                <View style={styles.platformHeader}>
                                    <Ionicons name="logo-android" size={22} color="#3DDC84" />
                                    <Text style={styles.platformTitle}>Android</Text>
                                </View>
                                <Text style={styles.bodyText}>
                                    Happy 内测 {ANDROID_APK.version}（{ANDROID_APK.versionCode}） · {fileSize(ANDROID_APK.bytes)}
                                </Text>
                                <View style={styles.row}>
                                    <DownloadLink url={ANDROID_APK.url} label="下载 Android APK" testID="connect-mobile-android-apk-btn" />
                                    <Pressable
                                        accessibilityRole="button"
                                        accessibilityState={{ expanded: showDownloadQr }}
                                        testID="connect-mobile-android-apk-qr-toggle"
                                        onPress={() => setShowDownloadQr(value => !value)}
                                        style={styles.linkButtonSecondary}
                                    >
                                        <Ionicons name="qr-code-outline" size={16} color={theme.colors.text} />
                                        <Text style={styles.linkButtonSecondaryText}>
                                            {showDownloadQr ? '收起下载码' : '扫码下载'}
                                        </Text>
                                    </Pressable>
                                </View>
                                {showDownloadQr && (
                                    <View style={styles.qrWrap} testID="connect-mobile-android-apk-qr">
                                        <View style={styles.qrFrame}>
                                            <QRCode data={ANDROID_APK.url} size={184} />
                                        </View>
                                        <Text style={styles.qrCaption}>用手机相机扫码下载 APK。账号配对请看第 3 步。</Text>
                                    </View>
                                )}
                                <Text style={styles.bodyText}>打开 APK 安装，已预设服务地址。</Text>
                                <View style={styles.divider} />
                                <View style={styles.platformHeader} testID="connect-mobile-ios-card">
                                    <Ionicons name="logo-apple" size={21} color={theme.colors.text} />
                                    <Text style={styles.platformTitle}>iOS</Text>
                                </View>
                                <Text style={styles.bodyText}>已受邀用户请在 TestFlight 中安装 Happy (preview)。已安装可直接打开。</Text>
                            </View>
                        </View>
                        <View style={styles.platformCard} testID="web-access">
                            <View style={styles.platformHeader}>
                                <Ionicons name="globe-outline" size={21} color={theme.colors.text} />
                                <Text style={styles.platformTitle}>网页版</Text>
                            </View>
                            {webEntries.length === 0 ? (
                                <Text style={styles.bodyText}>暂未配置公网服务地址。请先在服务器配置中填写可访问的 HTTPS Relay 地址。</Text>
                            ) : webEntries.map(({ key, label, url }) => (
                                <View key={key} style={styles.webRow}>
                                    <Text style={styles.bodyText}>{label}</Text>
                                    <View style={styles.row}>
                                        <a href={url} target="_blank" rel="noopener noreferrer" data-testid={`open-${key}`}
                                            aria-label={`${label} · 打开网页版`} style={{ textDecoration: 'none' }}>
                                            <View style={styles.linkButton}>
                                                <Ionicons name="open-outline" size={16} color={theme.colors.button.primary.tint} />
                                                <Text style={styles.linkButtonText}>打开网页版</Text>
                                            </View>
                                        </a>
                                        <Pressable
                                            accessibilityRole="button"
                                            accessibilityLabel={`${label} · 复制链接`}
                                            testID={`copy-${key}`}
                                            onPress={() => { void copyText(key, url); }}
                                            style={styles.linkButtonSecondary}
                                        >
                                            <Ionicons name="copy-outline" size={15} color={theme.colors.text} />
                                            <Text style={styles.linkButtonSecondaryText}>{copiedKey === key ? '已复制' : '复制链接'}</Text>
                                        </Pressable>
                                    </View>
                                </View>
                            ))}
                        </View>
                    </View>
                </ItemGroup>

                <ItemGroup title={<Text nativeID="connect-mobile-service" style={styles.bodyText}>2. 连接同一服务</Text>}>
                    <View style={styles.card}>
                        {publicRelayUrl ? (
                            <>
                                <Text style={styles.bodyText}>
                                    手机已连接同一服务？直接到第 3 步配对。需要切换时，在手机「设置 → 服务器配置」中粘贴下方地址并保存。
                                </Text>
                                <View style={styles.monoBox}>
                                    <Text selectable testID="connect-mobile-relay-url" style={styles.monoText}>
                                        {publicRelayUrl}
                                    </Text>
                                </View>
                                <View style={styles.row}>
                                    <Pressable
                                        accessibilityRole="button"
                                        testID="connect-mobile-copy-relay-btn"
                                        onPress={() => { void copyText('relay', publicRelayUrl); }}
                                        style={styles.linkButton}
                                    >
                                        <Ionicons name="copy-outline" size={15} color={theme.colors.button.primary.tint} />
                                        <Text style={styles.linkButtonText}>
                                            {copiedKey === 'relay' ? '已复制服务地址' : '复制服务地址'}
                                        </Text>
                                    </Pressable>
                                    <Pressable
                                        accessibilityRole="button"
                                        testID="connect-mobile-copy-deeplink-btn"
                                        onPress={() => { void copyText('deeplink', SERVER_SETTINGS_DEEP_LINK); }}
                                        style={styles.linkButtonSecondary}
                                    >
                                        <Ionicons name="link-outline" size={15} color={theme.colors.text} />
                                        <Text style={styles.linkButtonSecondaryText}>
                                            {copiedKey === 'deeplink' ? '已复制配置页链接' : '复制配置页链接'}
                                        </Text>
                                    </Pressable>
                                </View>
                                <View style={styles.qrWrap} testID="connect-mobile-server-qr">
                                    <View style={styles.qrFrame}>
                                        <QRCode data={SERVER_SETTINGS_DEEP_LINK} size={188} />
                                    </View>
                                    <Text selectable testID="connect-mobile-server-deeplink" style={styles.qrCaption}>
                                        用手机相机扫码打开服务器配置
                                    </Text>
                                </View>
                            </>
                        ) : (
                            <View style={styles.warningBox} testID="connect-mobile-loopback-warning">
                                <Text style={styles.sectionTitle}>未检测到手机可达的公网 Relay 地址</Text>
                                <Text style={styles.bodyText}>
                                    当前桌面端服务地址为 {desktopServerUrl}
                                    {isLoopbackServerUrl(desktopServerUrl) ? '（本机回环，手机无法访问）' : ''}。
                                    请先在「服务器配置」或 Windows 启动器控制台配置手机可达的 HTTPS Relay 地址。
                                </Text>
                                <RoundButton
                                    size="normal"
                                    title="前往服务器配置"
                                    onPress={() => router.push('/server')}
                                />
                            </View>
                        )}
                    </View>
                </ItemGroup>

                <ItemGroup title="3. 配对登录">
                    <View style={styles.card}>
                        {!auth.isAuthenticated ? (
                            <>
                                <Text style={styles.sectionTitle}>用已登录的手机授权本电脑</Text>
                                <Text style={styles.bodyText}>
                                    在手机上打开「设置 → 账号 → 关联新设备」，扫描下方配对码并确认登录。
                                </Text>
                                <View style={styles.qrWrap} testID="connect-mobile-account-qr">
                                    {webLoginReady && webLoginLink ? (
                                        <>
                                            <View style={styles.qrFrame}>
                                                <QRCode data={webLoginLink} size={204} />
                                            </View>
                                            <Text style={styles.qrCaption}>
                                                一次性账号配对码，仅供本人使用
                                            </Text>
                                        </>
                                    ) : webLoginError ? (
                                        <Text style={styles.statusError}>{webLoginError}</Text>
                                    ) : (
                                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                    )}
                                </View>
                                <View style={styles.row}>
                                    <Pressable
                                        accessibilityRole="button"
                                        onPress={() => setQrAttempt((v) => v + 1)}
                                        style={styles.linkButtonSecondary}
                                    >
                                        <Ionicons name="refresh-outline" size={15} color={theme.colors.text} />
                                        <Text style={styles.linkButtonSecondaryText}>刷新一次性二维码</Text>
                                    </Pressable>
                                    <Pressable
                                        accessibilityRole="button"
                                        onPress={() => router.push('/restore/manual')}
                                        style={styles.linkButtonSecondary}
                                    >
                                        <Ionicons name="key-outline" size={15} color={theme.colors.text} />
                                        <Text style={styles.linkButtonSecondaryText}>改用密钥恢复</Text>
                                    </Pressable>
                                </View>
                            </>
                        ) : (
                            <>
                                <Text style={styles.sectionTitle}>电脑已登录 → 让手机登录同一账号</Text>
                                <View style={styles.tipBox}>
                                    <Text style={styles.bodyText}>
                                        在电脑的「账号设置」中查看恢复密钥，在手机上选择「恢复已有账号 → 使用密钥恢复」。请勿与他人分享密钥。
                                    </Text>
                                    <View style={styles.row}>
                                        <Pressable
                                            accessibilityRole="button"
                                            testID="connect-mobile-open-account-btn"
                                            onPress={() => router.push('/settings/account')}
                                            style={styles.linkButtonSecondary}
                                        >
                                            <Ionicons name="person-circle-outline" size={15} color={theme.colors.text} />
                                            <Text style={styles.linkButtonSecondaryText}>打开账号设置</Text>
                                        </Pressable>
                                    </View>
                                </View>
                                <Text style={styles.bodyText}>
                                    也可以在手机上选择「恢复已有账号」，将手机配对码对应的链接粘贴到下方{canDetectQrImage ? '（或上传手机二维码截图）' : ''}，核对后批准手机登录。
                                </Text>
                                <TextInput
                                    testID="connect-mobile-pair-input"
                                    accessibilityLabel="手机一次性配对链接"
                                    style={styles.input}
                                    value={pairInput}
                                    onChangeText={(value) => {
                                        setPairInput(value);
                                        if (pairStatus.kind !== 'idle') setPairStatus({ kind: 'idle', text: '' });
                                    }}
                                    placeholder="happy:///account?..."
                                    placeholderTextColor={theme.colors.input.placeholder}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    editable={!approvingMobile}
                                />
                                {parsedMobilePair && parsedMobilePair.ok && (
                                    <Text style={styles.bodyText} testID="connect-mobile-parsed-key">
                                        已识别手机一次性公钥：{parsedMobilePair.publicKeyBase64Url.slice(0, 12)}…（32 字节 X25519）
                                    </Text>
                                )}
                                {parsedMobilePair && !parsedMobilePair.ok && (
                                    <Text style={styles.statusError}>
                                        链接格式无效：仅接受手机恢复页生成的 happy:///account?&lt;32字节公钥&gt;。
                                    </Text>
                                )}
                                {pairStatus.kind === 'success' && (
                                    <Text style={styles.statusSuccess} testID="connect-mobile-approve-success">
                                        {pairStatus.text}
                                    </Text>
                                )}
                                {pairStatus.kind === 'error' && (
                                    <Text style={styles.statusError} testID="connect-mobile-approve-error">
                                        {pairStatus.text}
                                    </Text>
                                )}
                                <View style={styles.row}>
                                    <RoundButton
                                        size="normal"
                                        title={approvingMobile ? '正在批准…' : '批准此手机登录'}
                                        disabled={approvingMobile || !parsedMobilePair?.ok}
                                        loading={approvingMobile}
                                        onPress={() => { void handleApproveMobileLogin(); }}
                                    />
                                    {canDetectQrImage && (
                                        <Pressable
                                            accessibilityRole="button"
                                            onPress={handlePickQrImageOnWeb}
                                            style={styles.linkButtonSecondary}
                                        >
                                            <Ionicons name="image-outline" size={15} color={theme.colors.text} />
                                            <Text style={styles.linkButtonSecondaryText}>识别手机二维码图片</Text>
                                        </Pressable>
                                    )}
                                </View>
                            </>
                        )}
                    </View>
                </ItemGroup>
            </ItemList>
        </>
    );
}
