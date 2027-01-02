import { SettingsInstructionDocument } from './dots/SettingsInstructionDocument';
import { NativeScrollEvent, NativeSyntheticEvent, View, ScrollView, Pressable, Platform } from 'react-native';
import { openExternalUrl } from '@/utils/openExternalUrl';
import { Image } from 'expo-image';
import * as React from 'react';
import { Text } from '@/components/StyledText';
import { useRouter, type Href } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import Constants from 'expo-constants';
import { useAuth } from '@/auth/AuthContext';
import { Typography } from "@/constants/Typography";
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { useConnectTerminal } from '@/hooks/useConnectTerminal';
import { useEntitlement, useLocalSetting, useLocalSettingMutable, useSetting } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { getServerUrl, isLocalClientWeb, isUsingCustomServer, openLocalClientSetup, subscribeServerUrl } from '@/sync/serverConfig';
import { trackPaywallButtonClicked, trackWhatsNewClicked } from '@/track';
import { Modal } from '@/modal';
import { useMultiClick } from '@/hooks/useMultiClick';
import { useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { useHappyAction } from '@/hooks/useHappyAction';
import { getGitHubOAuthParams, disconnectGitHub } from '@/sync/apiGithub';
import { disconnectService } from '@/sync/apiServices';
import { useProfile } from '@/sync/storage';
import { getDisplayName, getAvatarUrl, getBio } from '@/sync/profile';
import { Avatar } from '@/components/Avatar';
import { t } from '@/text';

type BuildConfig = {
    buildCommitSha?: unknown;
    buildCommitTimestamp?: unknown;
};

function getBuildConfig(): BuildConfig {
    const appConfig = Constants.expoConfig?.extra?.app;
    return appConfig && typeof appConfig === 'object' ? appConfig as BuildConfig : {};
}

function formatUtcTimestamp(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return value;
    }

    return date.toISOString()
        .replace(/\.\d{3}Z$/, 'Z')
        .replace(/:\d{2}Z$/, 'Z')
        .replace('T', ' ')
        .replace('Z', ' UTC');
}

function formatBuildSubtitle(buildConfig: BuildConfig): string | undefined {
    const commitTimestamp = typeof buildConfig.buildCommitTimestamp === 'string'
        ? formatUtcTimestamp(buildConfig.buildCommitTimestamp)
        : undefined;
    const commitSha = typeof buildConfig.buildCommitSha === 'string'
        ? buildConfig.buildCommitSha.slice(0, 7)
        : undefined;

    if (!commitTimestamp && !commitSha) {
        return undefined;
    }

    return [
        commitTimestamp ? `Commit ${commitTimestamp}` : 'Commit',
        commitSha,
    ].filter(Boolean).join(' / ');
}

function WindowsSetupItem() {
    const { theme: { colors } } = useUnistyles();
    const [expanded, setExpanded] = React.useState(false);
    const [port, setPort] = React.useState('18765');
    const valid = /^\d{4,5}$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535;
    const windows = typeof navigator !== 'undefined' && /Windows NT/i.test(navigator.userAgent);
    const hint = { color: colors.textSecondary, fontSize: 14, lineHeight: 21 };

    return (
        <>
            <Item
                testID="settings-local-setup-entry"
                title="Windows 本机配置"
                subtitle="配对电脑、设置模型和管理 Worker"
                icon={<Ionicons name="desktop-outline" size={29} color="#007AFF" />}
                onPress={() => {
                    if (isLocalClientWeb() && ['127.0.0.1', 'localhost'].includes(window.location.hostname)) {
                        openLocalClientSetup();
                    } else {
                        setExpanded(value => !value);
                    }
                }}
            />
            {expanded && (
                <View style={{ paddingHorizontal: 20, paddingVertical: 14, gap: 10, borderBottomWidth: 1, borderColor: colors.divider }}>
                    <Text selectable style={hint}>请在安装 Happy 的 Windows 电脑上操作。手机或其他电脑无法打开那台电脑的本机设置。</Text>
                    {windows && (
                        <>
                            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
                                <Text style={{ color: colors.text }}>本机端口</Text>
                                <input aria-label="本机端口" value={port} inputMode="numeric"
                                    onChange={e => setPort(e.target.value)}
                                    style={{ width: 76, padding: 9, fontSize: 16, color: colors.text, background: colors.surface, border: '1px solid ' + colors.divider, borderRadius: 8 }} />
                                {valid ? (
                                    // Navigate on a user gesture. Never probe local APIs from the public site.
                                    <a href={`http://127.0.0.1:${Number(port)}/client-setup`} target="_blank" rel="noopener noreferrer"
                                        style={{ background: colors.button.primary.background, color: colors.button.primary.tint, padding: '10px 16px', borderRadius: 9, textDecoration: 'none' }}>
                                        打开本机控制台 ↗
                                    </a>
                                ) : <Text style={{ color: colors.textDestructive }}>请输入 1024 至 65535 的端口号</Text>}
                            </View>
                            <Text selectable style={hint}>端口默认 18765，实际值见安装目录 Status-Happy.cmd 的 Console URL。服务未启动、连接失败或浏览器拦截时，请使用下方脚本。</Text>
                        </>
                    )}
                    <Text selectable style={hint}>双击 happy-win 或安装目录里的 Open-Happy-Console.cmd，自动启动并打开本机配置。未安装请先到「下载与访问」获取 Windows 包。</Text>
                </View>
            )}
        </>
    );
}

export const SettingsView = React.memo(function SettingsView({
    topContentInset = 0,
    bottomContentInset = 0,
    onScroll,
}: {
    topContentInset?: number;
    bottomContentInset?: number;
    onScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
}) {
    const { theme } = useUnistyles();
    const currentServerUrl = React.useSyncExternalStore(subscribeServerUrl, getServerUrl, getServerUrl);
    const router = useRouter();
    const appVersion = Constants.expoConfig?.version || '1.0.0';
    const runtimeVersion = typeof Constants.expoConfig?.runtimeVersion === 'string'
        ? Constants.expoConfig.runtimeVersion
        : undefined;
    const versionDetail = [
        appVersion,
        runtimeVersion ? `runtime ${runtimeVersion}` : undefined,
    ].filter(Boolean).join(' / ');
    const versionSubtitle = formatBuildSubtitle(getBuildConfig());
    const auth = useAuth();
    const [instructions, setInstructions] = React.useState<'global' | 'account'>();
    const [devModeEnabled, setDevModeEnabled] = useLocalSettingMutable('devModeEnabled');
    const simple = useLocalSetting('menuMode') === 'simple';
    const isPro = __DEV__ || useEntitlement('pro');
    const experiments = useSetting('experiments');
    const isCustomServer = isUsingCustomServer();
    const profile = useProfile();
    const displayName = getDisplayName(profile);
    const avatarUrl = getAvatarUrl(profile);
    const bio = getBio(profile);

    const { connectTerminal, connectWithUrl, isLoading } = useConnectTerminal();

    const handleGitHub = async () => {
        await openExternalUrl('https://github.com/slopus/happy');
    };

    const handleReportIssue = async () => {
        await openExternalUrl('https://github.com/slopus/happy/issues');
    };

    const handleSubscribe = async () => {
        trackPaywallButtonClicked('voluntary_support');
        const result = await sync.presentPaywall('voluntary_support');
        if (!result.success) {
            console.error('Failed to present paywall:', result.error);
        } else if (result.purchased) {
            console.log('Purchase successful!');
        }
    };

    // Use the multi-click hook for version clicks
    const handleVersionClick = useMultiClick(() => {
        // Toggle dev mode
        const newDevMode = !devModeEnabled;
        setDevModeEnabled(newDevMode);
        Modal.alert(
            t('modals.developerMode'),
            newDevMode ? t('modals.developerModeEnabled') : t('modals.developerModeDisabled')
        );
    }, {
        requiredClicks: 10,
        resetTimeout: 2000
    });

    // Connection status
    const isGitHubConnected = !!profile.github;
    const isAnthropicConnected = profile.connectedServices?.includes('anthropic') || false;

    // GitHub connection
    const [connectingGitHub, connectGitHub] = useHappyAction(async () => {
        const params = await getGitHubOAuthParams(auth.credentials!);
        await openExternalUrl(params.url);
    });

    // GitHub disconnection
    const [disconnectingGitHub, handleDisconnectGitHub] = useHappyAction(async () => {
        const confirmed = await Modal.confirm(
            t('modals.disconnectGithub'),
            t('modals.disconnectGithubConfirm'),
            { confirmText: t('modals.disconnect'), destructive: true }
        );
        if (confirmed) {
            await disconnectGitHub(auth.credentials!);
        }
    });

    // Anthropic connection
    const [connectingAnthropic, connectAnthropic] = useHappyAction(async () => {
        router.push('/settings/connect/claude');
    });

    // Anthropic disconnection
    const [disconnectingAnthropic, handleDisconnectAnthropic] = useHappyAction(async () => {
        const confirmed = await Modal.confirm(
            t('modals.disconnectService', { service: 'Claude' }),
            t('modals.disconnectServiceConfirm', { service: 'Claude' }),
            { confirmText: t('modals.disconnect'), destructive: true }
        );
        if (confirmed) {
            await disconnectService(auth.credentials!, 'anthropic');
            await sync.refreshProfile();
        }
    });


    return (

        <ItemList
            style={{ paddingTop: 0 }}
            containerStyle={{ paddingTop: topContentInset, paddingBottom: bottomContentInset }}
            onScroll={onScroll}
            scrollEventThrottle={16}
        >
            <ItemGroup>
                <Item
                    testID="settings-menu-entry"
                    title="菜单设置"
                    detail={simple ? '简洁版' : '开发版'}
                    icon={<Ionicons name="list-outline" size={29} color="#5856D6" />}
                    onPress={() => router.push('/settings/menu' as Href)}
                />
            </ItemGroup>

            {/* App Info Header */}
            {!simple && <View style={{ maxWidth: layout.maxWidth, alignSelf: 'center', width: '100%' }}>
                <View
                    style={{
                    alignItems: 'center',
                    paddingVertical: 24,
                    backgroundColor: theme.colors.surface,
                    marginTop: 16,
                    borderRadius: Platform.select({ web: 12, default: 16 }),
                    marginHorizontal: 16,
                    borderWidth: Platform.OS === 'web' ? 0 : 0.5,
                    borderColor: theme.colors.divider,
                }}>
                    {profile.firstName ? (
                        // Profile view: Avatar + name + version
                        <>
                            <View style={{ marginBottom: 12 }}>
                                <Avatar
                                    id={profile.id}
                                    size={90}
                                    imageUrl={avatarUrl}
                                    thumbhash={profile.avatar?.thumbhash}
                                />
                            </View>
                            <Text style={{ fontSize: 20, fontWeight: '600', color: theme.colors.text, marginBottom: bio ? 4 : 8 }}>
                                {displayName}
                            </Text>
                            {bio && (
                                <Text style={{ fontSize: 14, color: theme.colors.textSecondary, textAlign: 'center', marginBottom: 8, paddingHorizontal: 16 }}>
                                    {bio}
                                </Text>
                            )}
                        </>
                    ) : (
                        // Logo view: Original logo + version
                        <>
                            <Image
                                source={theme.dark ? require('@/assets/images/logotype-light.png') : require('@/assets/images/logotype-dark.png')}
                                contentFit="contain"
                                style={{ width: 300, height: 90, marginBottom: 12 }}
                            />
                        </>
                    )}
                </View>
            </View>}

            <ItemGroup>
                <Item
                    title={t('server.serverConfiguration')}
                    subtitle={simple ? undefined : currentServerUrl}
                    icon={<Ionicons name="server-outline" size={29} color="#007AFF" />}
                    onPress={() => router.push('/server')}
                />
                {Platform.OS === 'web' && <WindowsSetupItem />}
                {Platform.OS === 'web' && (
                    <Item
                        title="下载与访问"
                        subtitle={simple ? '下载客户端或配对设备' : '下载 Windows 和手机端，打开网页版或配对设备'}
                        icon={<Ionicons name="download-outline" size={29} color="#34C759" />}
                        onPress={() => router.push('/connect-mobile' as Href)}
                    />
                )}
                {Platform.OS === 'web' && auth.isAuthenticated && (
                    <Item
                        testID="settings-personal-export-entry"
                        title="导出我的全部数据"
                        subtitle="免命令行加密归档全部知识、随记、记忆、聊天与附件，并支持离线阅读"
                        icon={<Ionicons name="archive-outline" size={29} color="#FF9500" />}
                        onPress={() => router.push('/settings/export' as Href)}
                    />
                )}
                {!simple && <Item
                    title={t('workspaces.title')}
                    icon={<Ionicons name="git-branch-outline" size={29} color="#007AFF" />}
                    onPress={() => router.push('/settings/project-workspaces' as Href)}
                />}
            </ItemGroup>

            {/* Connect Terminal - Only show on native platforms */}
            {Platform.OS !== 'web' && (
                <ItemGroup>
                    <Item
                        title={t('settings.scanQrCodeToAuthenticate')}
                        icon={<Ionicons name="qr-code-outline" size={29} color="#007AFF" />}
                        onPress={connectTerminal}
                        loading={isLoading}
                        showChevron={false}
                    />
                    <Item
                        title={t('connect.enterUrlManually')}
                        icon={<Ionicons name="link-outline" size={29} color="#007AFF" />}
                        onPress={async () => {
                            const url = await Modal.prompt(
                                t('modals.authenticateTerminal'),
                                t('modals.pasteUrlFromTerminal'),
                                {
                                    placeholder: 'happy://terminal?...',
                                    confirmText: t('common.authenticate')
                                }
                            );
                            if (url?.trim()) {
                                connectWithUrl(url.trim());
                            }
                        }}
                        showChevron={false}
                    />
                </ItemGroup>
            )}

            {/* Support Us */}
            {!simple && <ItemGroup>
                <Item
                    title={t('settings.supportUs')}
                    subtitle={isPro ? t('settings.supportUsSubtitlePro') : t('settings.supportUsSubtitle')}
                    icon={<Ionicons name="heart" size={29} color="#FF3B30" />}
                    showChevron={false}
                    onPress={isPro ? undefined : handleSubscribe}
                />
            </ItemGroup>}

            {(!simple || isAnthropicConnected || isGitHubConnected) && <ItemGroup title={t('settings.connectedAccounts')}>
                <Item
                    title="Claude Code"
                    subtitle={isAnthropicConnected
                        ? t('settingsAccount.statusActive')
                        : t('settings.connectAccount')
                    }
                    icon={
                        <Image
                            source={require('@/assets/images/icon-claude.png')}
                            style={{ width: 29, height: 29 }}
                            contentFit="contain"
                        />
                    }
                    onPress={isAnthropicConnected ? handleDisconnectAnthropic : connectAnthropic}
                    loading={connectingAnthropic || disconnectingAnthropic}
                    showChevron={false}
                />
                <Item
                    title={t('settings.github')}
                    subtitle={isGitHubConnected
                        ? t('settings.githubConnected', { login: profile.github?.login! })
                        : t('settings.connectGithubAccount')
                    }
                    icon={
                        <Ionicons
                            name="logo-github"
                            size={29}
                            color={isGitHubConnected ? theme.colors.status.connected : theme.colors.textSecondary}
                        />
                    }
                    onPress={isGitHubConnected ? handleDisconnectGitHub : connectGitHub}
                    loading={connectingGitHub || disconnectingGitHub}
                    showChevron={false}
                />
            </ItemGroup>}

            {/* Social */}
            {/* <ItemGroup title={t('settings.social')}>
                <Item
                    title={t('navigation.friends')}
                    subtitle={t('friends.manageFriends')}
                    icon={<Ionicons name="people-outline" size={29} color="#007AFF" />}
                    onPress={() => router.push('/friends')}
                />
            </ItemGroup> */}

            {instructions && <SettingsInstructionDocument kind={instructions} close={() => setInstructions(undefined)} />}
            <ItemGroup title="个人助理">
                <Pressable accessibilityRole="button" accessibilityLabel="Dots 工作台" testID="settings-dots-entry"
                    onPress={() => router.push('/dots')} style={{ flexDirection: 'row', alignItems: 'center',
                        paddingHorizontal: 16, paddingVertical: 14, minHeight: 56, gap: 12 }}>
                    <Ionicons name="grid-outline" size={29} color="#4f46e5" />
                    <View style={{ flex: 1, gap: 4 }}>
                        <Text style={{ color: theme.colors.text, fontSize: 16 }}>Dots 工作台</Text>
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>创建与管理个人助理</Text>
                    </View>
                    <Ionicons name="chevron-forward" size={18} color={theme.colors.textSecondary} />
                </Pressable>
                {!simple && <Item title="Dots 连接与授权" subtitle="管理 MCP 服务和各个 Dot 可用的工具"
                    icon={<Ionicons name="key-outline" size={29} color="#6650b7" />}
                    onPress={() => router.push({ pathname: '/dots', params: { connections: '1' } })} />}
                {!simple && auth.isAuthenticated && <Item title="全局偏好" subtitle="所有 Dot 都遵循的要求"
                    icon={<Ionicons name="document-text-outline" size={29} color="#6650b7" />}
                    onPress={() => setInstructions('global')} />}
                {!simple && auth.isAuthenticated && <Item title="通用执行要求" subtitle="所有 Dot 派出的任务都遵循"
                    icon={<Ionicons name="send-outline" size={29} color="#6650b7" />}
                    onPress={() => setInstructions('account')} />}
                {!simple && <Item title="大模型供应商" subtitle="配置 DeepSeek / OpenAI / Anthropic / 自定义 API Key、协议与连接测试"
                    icon={<Ionicons name="cloud-outline" size={29} color="#007AFF" />}
                    onPress={() => router.push('/settings/providers' as Href)} />}
                <Item title="助手连接" subtitle={simple ? '查看或撤销授权' : '审查扫码授权、有限范围和有效期，或撤销访问'}
                    icon={<Ionicons name="shield-checkmark-outline" size={29} color="#007AFF" />}
                    onPress={() => router.push('/settings/automation')} />
            </ItemGroup>

            {/* Features */}
            <ItemGroup title={t('settings.features')}>
                <Item
                    title={t('settings.account')}
                    subtitle={simple ? undefined : t('settings.accountSubtitle')}
                    icon={<Ionicons name="person-circle-outline" size={29} color="#007AFF" />}
                    onPress={() => router.push('/settings/account')}
                />
                <Item
                    title={t('settings.appearance')}
                    subtitle={simple ? undefined : t('settings.appearanceSubtitle')}
                    icon={<Ionicons name="color-palette-outline" size={29} color="#5856D6" />}
                    onPress={() => router.push('/settings/appearance')}
                />
                <Item
                    title={t('settings.voiceAssistant')}
                    subtitle={simple ? undefined : t('settings.voiceAssistantSubtitle')}
                    icon={<Ionicons name="mic-outline" size={29} color="#34C759" />}
                    onPress={() => router.push('/settings/voice')}
                />
                <Item
                    title="Agents"
                    subtitle="模型、推理强度、权限与已连接设备"
                    icon={<Ionicons name="options-outline" size={29} color="#5AC8FA" />}
                    onPress={() => router.push('/settings/agents' as any)}
                />
                {!simple && experiments && (
                    <Item
                        title={t('settings.usage')}
                        subtitle={t('settings.usageSubtitle')}
                        icon={<Ionicons name="analytics-outline" size={29} color="#007AFF" />}
                        onPress={() => router.push('/settings/usage')}
                    />
                )}
            </ItemGroup>

            {/* Developer */}
            {!simple && (__DEV__ || devModeEnabled) && (
                <ItemGroup title={t('settings.developer')}>
                    <Item
                        title={t('settings.developerTools')}
                        icon={<Ionicons name="construct-outline" size={29} color="#5856D6" />}
                        onPress={() => router.push('/dev')}
                    />
                </ItemGroup>
            )}

            {/* About */}
            <ItemGroup title={t('settings.about')} footer={t('settings.aboutFooter')}>
                <Item
                    title={t('settings.whatsNew')}
                    subtitle={t('settings.whatsNewSubtitle')}
                    icon={<Ionicons name="sparkles-outline" size={29} color="#FF9500" />}
                    onPress={() => {
                        trackWhatsNewClicked();
                        router.push('/changelog');
                    }}
                />
                {!simple && <Item
                    title={t('settings.github')}
                    icon={<Ionicons name="logo-github" size={29} color={theme.colors.text} />}
                    detail="slopus/happy"
                    onPress={handleGitHub}
                />}
                {!simple && <Item
                    title={t('settings.reportIssue')}
                    icon={<Ionicons name="bug-outline" size={29} color="#FF3B30" />}
                    onPress={handleReportIssue}
                />}
                <Item
                    title={t('settings.privacyPolicy')}
                    icon={<Ionicons name="shield-checkmark-outline" size={29} color="#007AFF" />}
                    onPress={() => openExternalUrl('https://happy.engineering/privacy/')}
                />
                <Item
                    title={t('settings.termsOfService')}
                    icon={<Ionicons name="document-text-outline" size={29} color="#007AFF" />}
                    onPress={() => openExternalUrl('https://happy.engineering/terms/')}
                />
                {Platform.OS === 'ios' && (
                    <Item
                        title={t('settings.eula')}
                        icon={<Ionicons name="document-text-outline" size={29} color="#007AFF" />}
                        onPress={() => openExternalUrl('https://www.apple.com/legal/internet-services/itunes/dev/stdeula/')}
                    />
                )}
                <Item
                    title={t('common.version')}
                    subtitle={simple ? undefined : versionSubtitle}
                    subtitleLines={2}
                    detail={simple ? appVersion : versionDetail}
                    icon={<Ionicons name="information-circle-outline" size={29} color={theme.colors.textSecondary} />}
                    onPress={simple ? undefined : handleVersionClick}
                    showChevron={false}
                />
            </ItemGroup>

        </ItemList>
    );
});
