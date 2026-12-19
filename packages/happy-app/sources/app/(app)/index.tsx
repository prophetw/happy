import { QuickRestore } from './restore/manual';
import { RoundButton } from "@/components/RoundButton";
import { useAuth } from "@/auth/AuthContext";
import { Platform, Pressable, Text, View } from "react-native";
import * as React from 'react';
import { encodeBase64 } from "@/encryption/base64";
import { authGetToken } from "@/auth/authGetToken";
import { classifyAuthError, type ClassifiedAuthError } from "@/auth/authError";
import { useRouter } from "expo-router";
import { getRandomBytesAsync } from "expo-crypto";
import { trackAccountCreated, trackAccountRestored } from '@/track';
import { HomeHeaderNotAuth } from "@/components/HomeHeader";
import { MainView } from "@/components/MainView";
import { OnboardingLinkComputer } from "@/components/onboarding/LinkComputer";
import { OnboardingScreen } from "@/components/onboarding/OnboardingScreen";
import { WelcomeContent } from "@/components/onboarding/OnboardingContent";
import { shouldShowFirstRunInstall } from "@/components/onboarding/firstRunOnboarding";
import { useLocalSetting, useAllMachines, useIsDataReady, useProfile } from "@/sync/storage";
import { isLocalClientWeb, isLocalDotWeb, openLocalClientSetup } from "@/sync/serverConfig";
import { Modal } from "@/modal";
import { Typography } from "@/constants/Typography";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { t } from '@/text';
import { isRunningOnMac } from '@/utils/platform';

const welcomeStyles = StyleSheet.create((theme) => ({
    localHintBox: {
        marginTop: 14,
        padding: 12,
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
        gap: 6,
    },
    localHintText: {
        ...Typography.default(),
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.textSecondary,
    },
    errorBox: {
        marginTop: 14,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: '#DC2626',
        backgroundColor: 'rgba(220, 38, 38, 0.10)',
        gap: 8,
    },
    errorTitle: {
        ...Typography.default('semiBold'),
        fontSize: 14,
        color: '#DC2626',
    },
    errorMessage: {
        ...Typography.default(),
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.text,
    },
    actionRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 10,
        marginTop: 4,
    },
    inlineLink: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    inlineLinkText: {
        ...Typography.default('semiBold'),
        fontSize: 13,
        color: theme.colors.text,
    },
}));

export default function Home() {
    const auth = useAuth();
    if (!auth.isAuthenticated) {
        return <NotAuthenticated />;
    }
    return (
        <Authenticated />
    )
}

function Authenticated() {
    const isDataReady = useIsDataReady();
    const { id } = useProfile();
    const simple = useLocalSetting('menuMode') === 'simple';
    React.useEffect(() => {
        if (!id || !isDataReady || !isLocalDotWeb() || location.pathname !== '/' || location.search || location.hash) return;
        const seen = localStorage.getItem('local-dot-intro-' + id);
        if (!seen || (simple && !sessionStorage.getItem('dot-visit-' + id))) {
            sessionStorage.setItem('dot-visit-' + id, '1');
            location.replace(seen ? '/local-dot?resume=1' : '/local-dot');
        }
    }, [id, isDataReady, simple]);
    const machines = useAllMachines({ includeOffline: true });
    // Until a computer is linked there is nothing for the home chrome to do:
    // the dock, filters, session list, and tablet sidebar all need a machine.
    // Native phones and tablets therefore share the same link screen. Web
    // and desktop retain their existing account-linking flow.
    const showInstallStep = shouldShowFirstRunInstall({
        isAuthenticated: true,
        isDataReady,
        machineCount: machines.length,
        isWeb: Platform.OS === 'web',
        isRunningOnMac: isRunningOnMac(),
    });
    if (showInstallStep) {
        return <OnboardingLinkComputer />;
    }
    return <MainView variant="phone" />;
}

export function NotAuthenticated({ returnSessionId }: { returnSessionId?: string }) {
    const auth = useAuth();
    const router = useRouter();
    useUnistyles();
    const isMobile = Platform.OS === 'android' || Platform.OS === 'ios';
    const isLocalWinWeb = Platform.OS === 'web' && isLocalClientWeb();
    const [authError, setAuthError] = React.useState<ClassifiedAuthError | null>(null);

    const openManualRestore = () => {
        setAuthError(null);
        trackAccountRestored();
        router.push(returnSessionId ? { pathname: '/restore/manual', params: { returnSessionId } } : '/restore/manual');
    };

    const openRestore = () => {
        setAuthError(null);
        trackAccountRestored();
        router.push(returnSessionId ? { pathname: '/restore', params: { returnSessionId } } : '/restore');
    };

    const createAccount = async () => {
        setAuthError(null);
        try {
            const secret = await getRandomBytesAsync(32);
            const token = await authGetToken(secret);
            if (token && secret) {
                await auth.login(token, encodeBase64(secret, 'base64url'));
                trackAccountCreated();
                if (!returnSessionId && isLocalDotWeb()) window.location.replace('/local-dot');
            }
        } catch (error) {
            console.error('Error creating account', error);
            const classified = classifyAuthError(error, 'create');
            setAuthError(classified);
            // On web the inline error card renders directly above the primary CTA with
            // one-click actions; keep Modal.alert for native platforms where inline cards are hidden.
            if (Platform.OS !== 'web') {
                const buttons: Array<{ text: string; onPress?: () => void; style?: 'cancel' | 'default' | 'destructive' }> = [];
                if (classified.suggestRestoreKey) {
                    buttons.push({ text: '使用恢复密钥登录', onPress: openManualRestore });
                }
                if (classified.suggestServerCheck) {
                    buttons.push({ text: '服务器配置', onPress: () => router.push('/server') });
                }
                buttons.push({ text: t('common.ok'), style: 'cancel' });
                Modal.alert(classified.title, classified.message, buttons);
            }
        }
    };

    const simple = useLocalSetting('menuMode') === 'simple';
    if (simple && isLocalDotWeb() && !returnSessionId)
        return <QuickRestore register={createAccount} error={authError} other={openRestore} />;

    const content = (
        <View>
            <WelcomeContent localDot={isLocalDotWeb()} />
            {isLocalWinWeb && (
                <View style={welcomeStyles.localHintBox} testID="welcome-local-desktop-guide">
                    <Text style={welcomeStyles.localHintText}>
                        {isLocalDotWeb() ? '已有账号请用恢复密钥登录，无需手机。服务器允许时也可创建账号。登录后将引导你连接本机、登录模型并创建本地 Dot。' : '已有或受邀账号请用恢复密钥登录，无需手机。服务器允许时也可在下方创建账号。'}
                    </Text>
                    <View style={welcomeStyles.actionRow}>
                        <Pressable
                            accessibilityRole="button"
                            testID="welcome-mobile-qr-optional-btn"
                            onPress={openRestore}
                            style={welcomeStyles.inlineLink}
                        >
                            <Text style={welcomeStyles.inlineLinkText}>用手机扫码登录（可选）</Text>
                        </Pressable>
                        <Pressable
                            accessibilityRole="button"
                            testID="welcome-open-local-setup-btn"
                            onPress={() => { openLocalClientSetup(); }}
                            style={welcomeStyles.inlineLink}
                        >
                            <Text style={welcomeStyles.inlineLinkText}>本机 Worker 控制台</Text>
                        </Pressable>
                    </View>
                </View>
            )}
            {authError && (
                <View style={welcomeStyles.errorBox} testID="welcome-auth-error">
                    <Text style={welcomeStyles.errorTitle}>{authError.title}</Text>
                    <Text style={welcomeStyles.errorMessage}>{authError.message}</Text>
                    <View style={welcomeStyles.actionRow}>
                        {authError.suggestRestoreKey && (
                            <Pressable
                                accessibilityRole="button"
                                testID="welcome-error-restore-key-btn"
                                onPress={openManualRestore}
                                style={welcomeStyles.inlineLink}
                            >
                                <Text style={welcomeStyles.inlineLinkText}>使用恢复密钥登录（免手机）</Text>
                            </Pressable>
                        )}
                        {isLocalWinWeb && (
                            <Pressable
                                accessibilityRole="button"
                                testID="welcome-error-local-setup-btn"
                                onPress={() => { openLocalClientSetup(); }}
                                style={welcomeStyles.inlineLink}
                            >
                                <Text style={welcomeStyles.inlineLinkText}>打开本机控制台</Text>
                            </Pressable>
                        )}
                    </View>
                </View>
            )}
        </View>
    );

    // On local Windows launcher web: desktop-first (secret key restore without phone as primary,
    // explicit new account creation as secondary, optional mobile QR in guide above).
    // On mobile / remote web: keep existing primary/secondary layout while surfacing auth errors.
    return (
        <OnboardingScreen
            header={<HomeHeaderNotAuth />}
            content={content}
            primary={isMobile ? (
                <RoundButton title={t('onboarding.createAccount')} action={createAccount} />
            ) : isLocalWinWeb ? (
                <RoundButton testID="welcome-restore-key-primary-btn" title="使用恢复密钥登录（免手机）" onPress={openManualRestore} />
            ) : (
                <RoundButton title={t('welcome.loginWithMobileApp')} onPress={openRestore} />
            )}
            secondary={isMobile
                ? { title: t('onboarding.restoreExisting'), onPress: openRestore }
                : isLocalWinWeb
                    ? { title: '纯电脑首次使用（创建新账号）', action: createAccount }
                    : { title: t('welcome.createAccount'), action: createAccount }}
        />
    );
}
