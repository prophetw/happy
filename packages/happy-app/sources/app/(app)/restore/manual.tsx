import React, { useState } from 'react';
import { Platform, View, Text, TextInput, ScrollView, KeyboardAvoidingView, Pressable } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { returnSessionId, sessionAfterLogin } from '@/auth/webSessionLink';
import { useAuth } from '@/auth/AuthContext';
import { classifyAuthError, type ClassifiedAuthError } from '@/auth/authError';
import { RoundButton } from '@/components/RoundButton';
import { Typography } from '@/constants/Typography';
import { normalizeSecretKey } from '@/auth/secretKeyBackup';
import { authGetToken } from '@/auth/authGetToken';
import { decodeBase64 } from '@/encryption/base64';
import { layout } from '@/components/layout';
import { Modal } from '@/modal';
import { t } from '@/text';
import { isDotSetupWeb, isLocalDotWeb, isLocalClientWeb, openLocalClientSetup } from '@/sync/serverConfig';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

const stylesheet = StyleSheet.create((theme) => ({
    keyboardAvoidingView: {
        flex: 1,
    },
    scrollView: {
        flex: 1,
        backgroundColor: Platform.select({ web: theme.colors.surface, default: 'transparent' }),
    },
    container: {
        flexGrow: 1,
        alignItems: 'center',
        paddingHorizontal: 24,
    },
    contentWrapper: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingVertical: 24,
    },
    instruction: {
        ...Typography.default(),
        fontSize: 17,
        lineHeight: 22,
        color: theme.colors.textSecondary,
        marginBottom: 14,
    },
    localNote: {
        ...Typography.default(),
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        marginBottom: 16,
        padding: 12,
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.groupped.background,
    },
    textInput: {
        backgroundColor: Platform.select({ web: theme.colors.input.background, default: theme.colors.surfaceHigh }),
        padding: 16,
        borderRadius: 12,
        fontFamily: 'IBMPlexMono-Regular',
        fontSize: 15,
        lineHeight: 22,
        minHeight: 120,
        textAlignVertical: 'top',
        color: theme.colors.input.text,
        marginBottom: 18,
    },
    errorBox: {
        marginBottom: 18,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: '#DC2626',
        backgroundColor: 'rgba(220, 38, 38, 0.10)',
        gap: 6,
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
    footerActions: {
        marginTop: 16,
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 12,
    },
    footerLink: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.divider,
    },
    footerLinkText: {
        ...Typography.default('semiBold'),
        fontSize: 13,
        color: theme.colors.textSecondary,
    },
}));

export default function Restore() {
    return <RestoreForm />;
}

type StartProps = { register: () => Promise<void>; error: ClassifiedAuthError | null; other: () => void };
export function QuickRestore(props: StartProps) {
    return <RestoreForm start={props} />;
}

function RestoreForm({ start }: { start?: StartProps }) {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const auth = useAuth();
    const router = useRouter();
    const params = useLocalSearchParams();
    const target = Platform.OS === 'web' ? returnSessionId(params.returnSessionId) : undefined;
    const [restoreKey, setRestoreKey] = useState('');
    const [restoreError, setRestoreError] = useState<ClassifiedAuthError | null>(null);
    const isLocalWinWeb = Platform.OS === 'web' && isLocalClientWeb();

    const handleRestore = async () => {
        const trimmedKey = restoreKey.trim();
        setRestoreError(null);

        if (!trimmedKey) {
            const emptyErr: ClassifiedAuthError = {
                kind: 'invalid_secret_key',
                title: t('common.error'),
                message: t('connect.enterSecretKey'),
                suggestRestoreKey: false,
                suggestServerCheck: false,
            };
            setRestoreError(emptyErr);
            if (Platform.OS !== 'web') {
                Modal.alert(emptyErr.title, emptyErr.message);
            }
            return;
        }

        try {
            // Normalize the key (handles both base64url and formatted input)
            const normalizedKey = normalizeSecretKey(trimmedKey);

            // Validate the secret key format
            const secretBytes = decodeBase64(normalizedKey, 'base64url');
            if (secretBytes.length !== 32) {
                throw new Error('Invalid secret key length');
            }

            // Get token from secret
            const token = await authGetToken(secretBytes);
            if (!token) {
                throw new Error('Failed to authenticate with provided key');
            }

            // Login with new credentials
            await auth.login(token, normalizedKey);

            if (isLocalDotWeb() && !target) {
                window.location.replace('/local-dot');
                return;
            }
            // Skip the QR restore screen underneath so it cannot restart pairing.
            router.dismissTo(isDotSetupWeb() ? '../dot-setup' : sessionAfterLogin(target));

        } catch (error) {
            if (!start) console.error('Restore error:', error);
            const classified = classifyAuthError(error, 'restore');
            setRestoreError(classified);
            if (Platform.OS !== 'web') {
                Modal.alert(classified.title, classified.message);
            }
        }
    };

    const [saving, setSaving] = useState(false);
    if (start) {
        const error = restoreError ?? start.error;
        const perform = async (action: () => Promise<void>) => {
            if (saving) return;
            setSaving(true);
            setRestoreError(null);
            try { await action(); } finally { setSaving(false); }
        };
        return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{
            flexGrow: 1, justifyContent: 'center', alignItems: 'center', padding: 28, backgroundColor: theme.colors.surface }}>
            <View style={{ width: '100%', maxWidth: 468, gap: 18 }}>
                <Text style={{ color: theme.colors.textSecondary, fontWeight: '600' }}>Happy　/　Windows</Text>
                <Text style={{ color: theme.colors.text, fontSize: 32, fontWeight: '700' }}>开始使用 Dot</Text>
                <Text style={styles.instruction}>注册或登录 Happy 账号，启用这台电脑并连接模型，几步即可开始使用个人助手。</Text>
                <Pressable testID="welcome-create-account-btn" disabled={saving} accessibilityRole="button"
                    style={{ padding: 15, backgroundColor: '#2358bd', borderRadius: 12 }} onPress={() => void perform(start.register)}>
                    <Text style={{ color: 'white', textAlign: 'center', fontSize: 17, fontWeight: '600' }}>{saving ? '正在处理…' : '创建新账号（首次使用）'}</Text>
                </Pressable>
                <View style={{ height: 1, backgroundColor: theme.colors.divider }} />
                <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600' }}>已有账号？使用恢复密钥登录</Text>
                <TextInput testID="restore-manual-key-input" accessibilityLabel="恢复密钥" secureTextEntry autoCorrect={false}
                    autoCapitalize="none" value={restoreKey} onChangeText={setRestoreKey} editable={!saving}
                    placeholder="输入已有账号的恢复密钥" placeholderTextColor={theme.colors.input.placeholder}
                    onSubmitEditing={() => void perform(handleRestore)}
                    style={{ padding: 15, borderRadius: 12, borderColor: theme.colors.divider, borderWidth: 1, color: theme.colors.text, fontSize: 16 }} />
                <Text style={styles.localNote}>从已登录设备的「设置 → 账号」获取。请勿发给他人，浏览器会保持登录。</Text>
                {!!error && <Text accessibilityRole="alert" style={styles.errorMessage}>{error.title}　{error.message}</Text>}
                <Pressable testID="restore-manual-submit-btn" disabled={saving} accessibilityRole="button"
                    style={{ padding: 14, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.divider, backgroundColor: theme.colors.surfaceHigh }} onPress={() => void perform(handleRestore)}>
                    <Text style={{ color: theme.colors.text, textAlign: 'center', fontSize: 16, fontWeight: '600' }}>{saving ? '正在登录…' : '恢复账号并登录'}</Text>
                </Pressable>
                <View style={{ flexDirection: 'row', justifyContent: 'flex-end' }}>
                    <Text disabled={saving} onPress={start.other} style={styles.footerLinkText}>其他登录方式（扫码等）</Text>
                </View>
            </View>
        </ScrollView>;
    }

    return (
        <KeyboardAvoidingView
            style={styles.keyboardAvoidingView}
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
            <ScrollView
                style={styles.scrollView}
                contentContainerStyle={styles.container}
                keyboardShouldPersistTaps="handled"
            >
                <View style={styles.contentWrapper}>
                    <Text style={styles.instruction}>{isLocalDotWeb() ? '请粘贴已有账号的恢复密钥。可在已登录设备的「设置 → 账号」中查找，或联系管理员开通账号。' : t('onboarding.secretKeyBody')}</Text>

                    {isLocalWinWeb && (
                        <Text style={styles.localNote} testID="restore-manual-local-note">
                            {isLocalDotWeb()
                                ? '密钥只在本机输入，请勿发给他人。浏览器会保留登录状态。登录后可继续配对这台电脑、批准 Worker、连接 Codex 并创建本地 Dot。'
                                : '本机浏览器会保存登录状态。登录后请前往本机控制台配对并启动 Worker。'}
                        </Text>
                    )}

                    <TextInput
                        testID="restore-manual-key-input"
                        style={styles.textInput}
                        placeholder="XXXXX-XXXXX-XXXXX..."
                        placeholderTextColor={theme.colors.input.placeholder}
                        value={restoreKey}
                        onChangeText={(value) => {
                            setRestoreKey(value);
                            if (restoreError) setRestoreError(null);
                        }}
                        autoCapitalize="characters"
                        autoCorrect={false}
                        autoFocus
                        multiline={true}
                        numberOfLines={4}
                    />

                    {restoreError && (
                        <View style={styles.errorBox} testID="restore-manual-error">
                            <Text style={styles.errorTitle}>{restoreError.title}</Text>
                            <Text style={styles.errorMessage}>{restoreError.message}</Text>
                        </View>
                    )}

                    <RoundButton
                        testID="restore-manual-submit-btn"
                        title={isLocalDotWeb() ? '恢复账号并登录' : t('onboarding.restoreButton')}
                        action={handleRestore}
                    />

                    {isLocalWinWeb && (
                        <View style={styles.footerActions}>
                            <Pressable
                                accessibilityRole="button"
                                onPress={() => { openLocalClientSetup(); }}
                                style={styles.footerLink}
                            >
                                <Text style={styles.footerLinkText}>打开本机 Worker 控制台</Text>
                            </Pressable>
                            <Pressable
                                accessibilityRole="button"
                                onPress={() => router.push('/server')}
                                style={styles.footerLink}
                            >
                                <Text style={styles.footerLinkText}>检查 Relay 服务配置</Text>
                            </Pressable>
                        </View>
                    )}
                </View>
            </ScrollView>
        </KeyboardAvoidingView>
    );
}
