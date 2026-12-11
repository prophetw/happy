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
import { openExternalUrl } from '@/utils/openExternalUrl';
import { getPublicRelayUrl, getServerUrl, isLoopbackServerUrl } from '@/sync/serverConfig';
import {
    SERVER_SETTINGS_DEEP_LINK,
    getMobileDownloadConfig,
    normalizeMobileRelayUrl,
    parseAccountPairingLink,
} from '@/sync/mobileConnect';

type DownloadQrKey = 'androidStore' | 'androidApk' | 'iosStore' | 'iosTestFlight' | null;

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

/**
 * Web-only "Connect Mobile" hub for the Windows trial package.
 * Designed strictly around capabilities already present in existing released
 * Android & iOS packages — no mobile rebuild or OTA update required.
 */
export default function ConnectMobileScreen() {
    if (Platform.OS !== 'web') {
        return <Redirect href="/" />;
    }
    return <ConnectMobileWeb />;
}

function ConnectMobileWeb() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const auth = useAuth();

    const downloads = React.useMemo(() => getMobileDownloadConfig(), []);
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

    const [activeDownloadQr, setActiveDownloadQr] = React.useState<DownloadQrKey>(null);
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

    const toggleDownloadQr = (key: Exclude<DownloadQrKey, null>) => {
        setActiveDownloadQr((current) => (current === key ? null : key));
    };

    return (
        <>
            <Stack.Screen
                options={{
                    headerShown: true,
                    headerTitle: '连接手机',
                    headerTitleAlign: 'center',
                    headerBackTitle: t('common.back'),
                }}
            />
            <ItemList>
                <ItemGroup
                    title="1. 使用现有手机 App 或前往分发渠道"
                    footer="移动端继续沿用原有官方商店或 TestFlight / EAS 更新渠道，无需重新打包或更新即可按下方路径连接。"
                >
                    <View style={styles.card}>
                        <View style={styles.tipBox} testID="connect-mobile-existing-app-banner">
                            <Text style={styles.sectionTitle}>已有 Happy 手机端？直接跳到第 2 步连接</Text>
                            <Text style={styles.bodyText}>
                                已安装的个人预览版（iOS TestFlight `com.prophetwayen.happy.preview` / Android Preview，version 1.8.0 / runtime 21）已原生支持带路径前缀的 Relay（如 `/home-relay/`）与 Dots 工作台，无需更新移动端即可直接使用。
                            </Text>
                        </View>

                        <View style={styles.platformCard} testID="connect-mobile-android-card">
                            <View style={styles.platformHeader}>
                                <Ionicons name="logo-android" size={22} color="#3DDC84" />
                                <Text style={styles.platformTitle}>Android</Text>
                            </View>
                            <Text style={styles.bodyText}>
                                官方商店入口：Google Play（包名 com.ex3ndr.happy）。注意：上游官方商店版目前 WebSocket 固定连根路径 `/v1/updates/`（不支持 `/home-relay/` 路径前缀与个人 Dots 工作台）；如需连接 `/home-relay/` 并查看同一个 Dot，请使用现有个人 Preview Android 包或已获准签名 APK。
                            </Text>
                            <View style={styles.row}>
                                <Pressable
                                    accessibilityRole="link"
                                    testID="connect-mobile-android-store-btn"
                                    onPress={() => { void openExternalUrl(downloads.androidStoreUrl); }}
                                    style={styles.linkButton}
                                >
                                    <Ionicons name="open-outline" size={15} color={theme.colors.button.primary.tint} />
                                    <Text style={styles.linkButtonText}>打开 Google Play</Text>
                                </Pressable>
                                <Pressable
                                    accessibilityRole="button"
                                    testID="connect-mobile-android-store-qr-toggle"
                                    onPress={() => toggleDownloadQr('androidStore')}
                                    style={styles.linkButtonSecondary}
                                >
                                    <Ionicons name="qr-code-outline" size={15} color={theme.colors.text} />
                                    <Text style={styles.linkButtonSecondaryText}>
                                        {activeDownloadQr === 'androidStore' ? '收起下载码' : '扫码打开商店'}
                                    </Text>
                                </Pressable>
                            </View>
                            {activeDownloadQr === 'androidStore' && (
                                <View style={styles.qrWrap}>
                                    <View style={styles.qrFrame}>
                                        <QRCode data={downloads.androidStoreUrl} size={172} />
                                    </View>
                                    <Text style={styles.qrCaption}>{downloads.androidStoreUrl}</Text>
                                </View>
                            )}
                            {downloads.androidApkUrl ? (
                                <>
                                    <Text style={styles.bodyText}>获准的签名 APK（由当前安装包配置提供）：</Text>
                                    <View style={styles.row}>
                                        <Pressable
                                            accessibilityRole="link"
                                            testID="connect-mobile-android-apk-btn"
                                            onPress={() => { void openExternalUrl(downloads.androidApkUrl!); }}
                                            style={styles.linkButtonSecondary}
                                        >
                                            <Ionicons name="download-outline" size={15} color={theme.colors.text} />
                                            <Text style={styles.linkButtonSecondaryText}>下载获准签名 APK</Text>
                                        </Pressable>
                                        <Pressable
                                            accessibilityRole="button"
                                            onPress={() => toggleDownloadQr('androidApk')}
                                            style={styles.linkButtonSecondary}
                                        >
                                            <Ionicons name="qr-code-outline" size={15} color={theme.colors.text} />
                                            <Text style={styles.linkButtonSecondaryText}>
                                                {activeDownloadQr === 'androidApk' ? '收起 APK 二维码' : '扫码下载 APK'}
                                            </Text>
                                        </Pressable>
                                    </View>
                                    {activeDownloadQr === 'androidApk' && (
                                        <View style={styles.qrWrap}>
                                            <View style={styles.qrFrame}>
                                                <QRCode data={downloads.androidApkUrl} size={172} />
                                            </View>
                                            <Text style={styles.qrCaption}>{downloads.androidApkUrl}</Text>
                                        </View>
                                    )}
                                </>
                            ) : (
                                <Text style={styles.bodyText}>
                                    获准签名 APK：当前安装包未内置额外 APK 链接；如有已核验的个人 Preview 签名 APK，可在 `/client-setup` 中填入 HTTPS 下载地址。
                                </Text>
                            )}
                        </View>

                        <View style={styles.platformCard} testID="connect-mobile-ios-card">
                            <View style={styles.platformHeader}>
                                <Ionicons name="logo-apple" size={22} color={theme.colors.text} />
                                <Text style={styles.platformTitle}>iOS</Text>
                            </View>
                            <Text style={styles.bodyText}>
                                官方商店入口：App Store（Happy - Claude Code Client）。注意：上游官方商店版同样不支持 `/home-relay/` 路径前缀与个人 Dots 工作台；连接 `/home-relay/` 并查看同一个 Dot 请直接使用现有的个人 TestFlight 预览版（`Happy (preview)`，`com.prophetwayen.happy.preview`，runtime 21）。
                            </Text>
                            <View style={styles.row}>
                                <Pressable
                                    accessibilityRole="link"
                                    testID="connect-mobile-ios-store-btn"
                                    onPress={() => { void openExternalUrl(downloads.iosStoreUrl); }}
                                    style={styles.linkButton}
                                >
                                    <Ionicons name="open-outline" size={15} color={theme.colors.button.primary.tint} />
                                    <Text style={styles.linkButtonText}>打开 App Store</Text>
                                </Pressable>
                                <Pressable
                                    accessibilityRole="button"
                                    testID="connect-mobile-ios-store-qr-toggle"
                                    onPress={() => toggleDownloadQr('iosStore')}
                                    style={styles.linkButtonSecondary}
                                >
                                    <Ionicons name="qr-code-outline" size={15} color={theme.colors.text} />
                                    <Text style={styles.linkButtonSecondaryText}>
                                        {activeDownloadQr === 'iosStore' ? '收起下载码' : '扫码打开商店'}
                                    </Text>
                                </Pressable>
                            </View>
                            {activeDownloadQr === 'iosStore' && (
                                <View style={styles.qrWrap}>
                                    <View style={styles.qrFrame}>
                                        <QRCode data={downloads.iosStoreUrl} size={172} />
                                    </View>
                                    <Text style={styles.qrCaption}>{downloads.iosStoreUrl}</Text>
                                </View>
                            )}
                            {downloads.iosTestFlightUrl ? (
                                <>
                                    <Text style={styles.bodyText}>已配置的 TestFlight 入口：</Text>
                                    <View style={styles.row}>
                                        <Pressable
                                            accessibilityRole="link"
                                            testID="connect-mobile-ios-testflight-btn"
                                            onPress={() => { void openExternalUrl(downloads.iosTestFlightUrl!); }}
                                            style={styles.linkButtonSecondary}
                                        >
                                            <Ionicons name="paper-plane-outline" size={15} color={theme.colors.text} />
                                            <Text style={styles.linkButtonSecondaryText}>打开 TestFlight</Text>
                                        </Pressable>
                                        <Pressable
                                            accessibilityRole="button"
                                            onPress={() => toggleDownloadQr('iosTestFlight')}
                                            style={styles.linkButtonSecondary}
                                        >
                                            <Ionicons name="qr-code-outline" size={15} color={theme.colors.text} />
                                            <Text style={styles.linkButtonSecondaryText}>
                                                {activeDownloadQr === 'iosTestFlight' ? '收起 TestFlight 码' : '扫码打开 TestFlight'}
                                            </Text>
                                        </Pressable>
                                    </View>
                                    {activeDownloadQr === 'iosTestFlight' && (
                                        <View style={styles.qrWrap}>
                                            <View style={styles.qrFrame}>
                                                <QRCode data={downloads.iosTestFlightUrl} size={172} />
                                            </View>
                                            <Text style={styles.qrCaption}>{downloads.iosTestFlightUrl}</Text>
                                        </View>
                                    )}
                                </>
                            ) : (
                                <Text style={styles.bodyText}>
                                    TestFlight：已受邀的 iOS 设备直接打开现有 `Happy (preview)`（`com.prophetwayen.happy.preview`）即可使用；如需展示公开 TestFlight 邀请二维码，可在 `/client-setup` 中填入已获批的 HTTPS 邀请链接。
                                </Text>
                            )}
                        </View>
                    </View>
                </ItemGroup>

                <ItemGroup
                    title="2. 手机连接同一 Happy 服务（现有包最短路径）"
                    footer="本区块仅包含公开 Relay 地址与现有安装包原生支持的 happy://server 跳转深链，不含任何账号密钥或令牌，不依赖电脑 127.0.0.1 回环。"
                >
                    <View style={styles.card}>
                        {publicRelayUrl ? (
                            <>
                                <Text style={styles.bodyText}>
                                    ① 点击下方按钮复制手机可达的公网 Relay 地址（已自动规范化端口与路径前缀）：{'\n'}
                                    ② 手机相机扫描下方 `happy://server` 二维码直达「服务器配置」页（或在 Happy App 内打开「设置 → 服务器配置」）；{'\n'}
                                    ③ 粘贴地址并点击「保存」（一次设置后持久生效，支持 HTTPS、7100 端口及 `/home-relay/` 尾斜杠）。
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
                                            {copiedKey === 'deeplink' ? '已复制 happy://server' : '复制打开配置页深链'}
                                        </Text>
                                    </Pressable>
                                </View>
                                <View style={styles.qrWrap} testID="connect-mobile-server-qr">
                                    <View style={styles.qrFrame}>
                                        <QRCode data={SERVER_SETTINGS_DEEP_LINK} size={188} />
                                    </View>
                                    <Text selectable testID="connect-mobile-server-deeplink" style={styles.qrCaption}>
                                        {SERVER_SETTINGS_DEEP_LINK}（扫码直达手机「服务器配置」页）
                                    </Text>
                                </View>
                                <Text style={styles.bodyText}>
                                    版本说明：当前已发行的手机包原生支持 `happy://server` 打开服务器配置页，但暂不支持从二维码参数自动填入 URL；粘贴一次上方地址保存即可。
                                </Text>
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

                <ItemGroup
                    title="3. 登录同一 Happy 账号（复用现有配对协议）"
                    footer="配对全程复用现有端到端加密协议（/v1/auth/account/request 与 response）；二维码、安装包与日志绝不嵌入长效凭证。"
                >
                    <View style={styles.card}>
                        {!auth.isAuthenticated ? (
                            <>
                                <Text style={styles.sectionTitle}>推荐最短路径：已登录手机扫码登录本电脑（零手写）</Text>
                                <Text style={styles.bodyText}>
                                    确认手机已完成第 2 步并连接到同一 Happy 服务后，在手机打开「设置 → 账号 → 关联新设备」，直接扫描下方一次性配对二维码批准本电脑登录：
                                </Text>
                                <View style={styles.qrWrap} testID="connect-mobile-account-qr">
                                    {webLoginReady && webLoginLink ? (
                                        <>
                                            <View style={styles.qrFrame}>
                                                <QRCode data={webLoginLink} size={204} />
                                            </View>
                                            <Text style={styles.qrCaption}>
                                                标准 happy:///account? 一次性临时公钥配对码（现有手机包直接可扫，不含长效凭证）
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
                                        方式 A（现有手机包原生内置最短路径）：手机完成第 2 步切到同一服务后，在手机登录页选择「恢复已有账号 → 使用密钥恢复」，打开下方「账号设置」查看恢复密钥完成恢复（本页与二维码不嵌入账号密钥）。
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
                                    方式 B（端到端加密免密钥审批）：在手机点击「恢复已有账号」生成 `happy:///account?...` 二维码后，将识别出的链接粘贴到下方{canDetectQrImage ? '（或上传手机二维码截图）' : ''}，核对一次性公钥并批准，手机 1–2 秒内自动登录并看到相同的 Dot。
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
