import * as React from 'react';
import { Header } from './navigation/Header';
import { Platform, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter, useSegments, type Href } from 'expo-router';
import { getServerInfo, isLocalClientWeb, openLocalClientSetup } from '@/sync/serverConfig';
import { Image } from 'expo-image';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { ShortcutHintBadge, useShortcutHints } from './ShortcutHints';
import { HomeHeaderTitle } from './HomeHeaderTitle';
import { OnboardingHeader } from './onboarding/OnboardingHeader';

const HEADER_LOGO_SIZE = 19;

const stylesheet = StyleSheet.create((theme, runtime) => ({
    headerButton: {
        // marginHorizontal: 4,
        width: 32,
        height: 32,
        alignItems: 'center',
        justifyContent: 'center',
    },
    headerButtonShortcutActive: {
        borderRadius: 8,
        backgroundColor: theme.colors.surfaceSelected,
    },
    headerShortcutBadge: {
        position: 'absolute',
        top: -8,
        right: -12,
    },
    iconButton: {
        color: theme.colors.header.tint,
    },
    logoContainer: {
        // marginHorizontal: 4,
        width: 32,
        height: 32,
        alignItems: 'center',
        justifyContent: 'center',
        tintColor: theme.colors.header.tint,
    },
}));


export const HomeHeader = React.memo(() => {
    const { theme } = useUnistyles();
    const header = (
        <Header
            title={<HomeHeaderTitle title={t('sidebar.sessionsTitle')} />}
            headerRight={() => <HeaderRight />}
            headerLeft={() => <HeaderLeft />}
            headerLeftGlass={Platform.OS !== 'web'}
            headerShadowVisible={false}
            headerTransparent={true}
            mobileTitleSurface="plain"
            mobileTitleAlignment="center"
        />
    );

    return Platform.OS === 'web'
        ? <View style={{ backgroundColor: theme.colors.groupped.background }}>{header}</View>
        : header;
})

/**
 * The create-account screen's header. No title, no logo, and no socket
 * status: nothing is connected yet, so the only chrome is the server
 * settings action and, for self-hosters, the hostname they are pointed at.
 */
export const HomeHeaderNotAuth = React.memo(() => {
    useSegments(); // Re-rendered automatically when screen navigates back
    const serverInfo = getServerInfo();
    return (
        <OnboardingHeader
            subtitle={serverInfo.isCustom ? serverInfo.hostname + (serverInfo.port ? `:${serverInfo.port}` : '') : undefined}
            headerRight={() => <HeaderRightNotAuth />}
        />
    )
});

function HeaderRight() {
    const router = useRouter();
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const { visible: shortcutHintsVisible } = useShortcutHints();

    return (
        <Pressable
            onPress={() => router.navigate('/new')}
            hitSlop={15}
            style={[
                styles.headerButton,
                shortcutHintsVisible && styles.headerButtonShortcutActive,
            ]}
        >
            <Ionicons name="add-outline" size={28} color={theme.colors.header.tint} />
            <ShortcutHintBadge shortcutKey="N" style={styles.headerShortcutBadge} />
        </Pressable>
    );
}

function HeaderRightNotAuth() {
    const router = useRouter();
    const { theme } = useUnistyles();
    const styles = stylesheet;

    const localWinWeb = Platform.OS === 'web' && isLocalClientWeb();

    // Same gear the signed-in home uses: this is a settings action, and the
    // server-rack glyph named an object most people have never seen.
    return (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            {localWinWeb && (
                <Pressable
                    onPress={() => { openLocalClientSetup(); }}
                    hitSlop={10}
                    accessibilityRole="button"
                    accessibilityLabel="本机控制台"
                    testID="home-not-auth-local-setup-btn"
                    style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 5,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 999,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: theme.colors.divider,
                        backgroundColor: theme.colors.surface,
                    }}
                >
                    <Ionicons name="construct-outline" size={16} color={theme.colors.header.tint} />
                    <Text style={{ fontSize: 13, color: theme.colors.header.tint, ...Typography.default('semiBold') }}>
                        本机控制台
                    </Text>
                </Pressable>
            )}
            {Platform.OS === 'web' && (
                <Pressable
                    onPress={() => router.push('/connect-mobile' as Href)}
                    hitSlop={10}
                    accessibilityRole="button"
                    accessibilityLabel="下载与访问"
                    testID="home-not-auth-connect-mobile-btn"
                    style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 5,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 999,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: theme.colors.divider,
                        backgroundColor: theme.colors.surface,
                    }}
                >
                    <Ionicons name="download-outline" size={16} color={theme.colors.header.tint} />
                    <Text style={{ fontSize: 13, color: theme.colors.header.tint, ...Typography.default('semiBold') }}>
                        下载与访问
                    </Text>
                </Pressable>
            )}
            <Pressable
                onPress={() => router.push('/server')}
                hitSlop={15}
                accessibilityRole="button"
                accessibilityLabel={t('server.title')}
                style={styles.headerButton}
            >
                <Ionicons name="settings-outline" size={22} color={theme.colors.header.tint} />
            </Pressable>
        </View>
    );
}

function HeaderLeft() {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    return (
        <View style={styles.logoContainer}>
            <Image
                source={require('@/assets/images/logo-black.png')}
                contentFit="contain"
                style={{ width: HEADER_LOGO_SIZE, height: HEADER_LOGO_SIZE }}
                tintColor={theme.colors.header.tint}
            />
        </View>
    );
}
