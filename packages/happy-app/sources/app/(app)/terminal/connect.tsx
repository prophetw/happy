import React, { useState, useEffect } from 'react';
import { View, Platform } from 'react-native';
import { Text } from '@/components/StyledText';
import { useRouter } from 'expo-router';
import { Typography } from '@/constants/Typography';
import { RoundButton } from '@/components/RoundButton';
import { useConnectTerminal } from '@/hooks/useConnectTerminal';
import { useAuth } from '@/auth/AuthContext';
import { classifyAuthError, type ClassifiedAuthError } from '@/auth/authError';
import { isLocalClientWeb, isLocalDotWeb, openLocalClientSetup } from '@/sync/serverConfig';
import { Ionicons } from '@expo/vector-icons';
import { ItemList } from '@/components/ItemList';
import { ItemGroup } from '@/components/ItemGroup';
import { Item } from '@/components/Item';
import { t } from '@/text';

export default function TerminalConnectScreen() {
    const router = useRouter();
    const auth = useAuth();
    const isLocalWinWeb = Platform.OS === 'web' && isLocalClientWeb();
    const [publicKey, setPublicKey] = useState<string | null>(null);
    const [hashProcessed, setHashProcessed] = useState(false);
    const [connectState, setConnectState] = useState<'idle' | 'approved' | 'error'>('idle');
    const [connectError, setConnectError] = useState<ClassifiedAuthError | null>(null);
    const { processAuthUrl, isLoading } = useConnectTerminal({
        onSuccess: () => {
            setConnectError(null);
            if (Platform.OS === 'web') {
                setConnectState('approved');
            } else {
                router.back();
            }
        },
        onError: (err) => {
            setConnectError(classifyAuthError(err, 'terminal-connect'));
            setConnectState('error');
        },
    });

    // Extract key from hash on web platform
    useEffect(() => {
        if (Platform.OS === 'web' && typeof window !== 'undefined' && !hashProcessed) {
            const hash = window.location.hash;
            if (hash.startsWith('#key=')) {
                const key = hash.substring(5); // Remove '#key='
                setPublicKey(key);
                
                // Clear the hash from URL to prevent exposure in browser history
                window.history.replaceState(null, '', window.location.pathname + window.location.search);
                setHashProcessed(true);
            } else {
                setHashProcessed(true);
            }
        }
    }, [hashProcessed]);

    const handleConnect = async () => {
        if (!publicKey) return;
        setConnectError(null);
        setConnectState('idle');
        // Convert the hash key format to the expected happy:// URL format
        const authUrl = `happy://terminal?${publicKey}`;
        await processAuthUrl(authUrl);
    };

    const handleReject = () => {
        if (Platform.OS === 'web') {
            if (isLocalWinWeb) {
                openLocalClientSetup();
            } else {
                router.replace('/');
            }
            return;
        }
        router.back();
    };

    // Show placeholder for mobile platforms
    if (Platform.OS !== 'web') {
        return (
            <ItemList>
                <ItemGroup>
                    <View style={{ 
                        alignItems: 'center',
                        paddingVertical: 32,
                        paddingHorizontal: 16
                    }}>
                        <Ionicons 
                            name="laptop-outline" 
                            size={64} 
                            color="#8E8E93" 
                            style={{ marginBottom: 16 }} 
                        />
                        <Text style={{ 
                            ...Typography.default('semiBold'), 
                            fontSize: 18, 
                            textAlign: 'center',
                            marginBottom: 12 
                        }}>
                            {t('terminal.webBrowserRequired')}
                        </Text>
                        <Text style={{ 
                            ...Typography.default(), 
                            fontSize: 14, 
                            color: '#666', 
                            textAlign: 'center',
                            lineHeight: 20 
                        }}>
                            {t('terminal.webBrowserRequiredDescription')}
                        </Text>
                    </View>
                </ItemGroup>
            </ItemList>
        );
    }

    // Show loading state while processing hash
    if (!hashProcessed) {
        return (
            <ItemList>
                <ItemGroup>
                    <View style={{ 
                        alignItems: 'center',
                        paddingVertical: 32,
                        paddingHorizontal: 16
                    }}>
                        <Text style={{ ...Typography.default(), color: '#666' }}>
                            {t('terminal.processingConnection')}
                        </Text>
                    </View>
                </ItemGroup>
            </ItemList>
        );
    }

    // Require signed-in browser session before approving terminal/worker connection
    if (!auth.isAuthenticated || !auth.credentials) {
        return (
            <ItemList>
                <ItemGroup>
                    <View testID="terminal-connect-login-required" style={{
                        alignItems: 'center',
                        paddingVertical: 32,
                        paddingHorizontal: 16,
                        gap: 12,
                    }}>
                        <Ionicons name="person-circle-outline" size={52} color="#F59E0B" />
                        <Text style={{
                            ...Typography.default('semiBold'),
                            fontSize: 18,
                            textAlign: 'center',
                        }}>
                            请先登录 Happy 账号再批准本机连接
                        </Text>
                        <Text style={{
                            ...Typography.default(),
                            fontSize: 14,
                            color: '#666',
                            textAlign: 'center',
                            lineHeight: 20,
                            maxWidth: 420,
                        }}>
                            当前浏览器尚未登录。请先使用恢复密钥（免手机）或账号登录，再返回本机控制台重新发起配对。
                        </Text>
                        <View style={{ width: '100%', maxWidth: 320, gap: 10, marginTop: 8 }}>
                            <RoundButton
                                title="使用恢复密钥登录（免手机）"
                                size="large"
                                onPress={() => router.push('/restore/manual')}
                            />
                            <RoundButton
                                title="返回首页登录"
                                size="normal"
                                display="inverted"
                                onPress={() => router.replace('/')}
                            />
                        </View>
                    </View>
                </ItemGroup>
            </ItemList>
        );
    }

    // Show explicit confirmation screen after approving on web (target="_blank" tabs have no router.back history)
    if (connectState === 'approved') {
        return (
            <ItemList>
                <ItemGroup>
                    <View testID="terminal-connect-success" style={{
                        alignItems: 'center',
                        paddingVertical: 32,
                        paddingHorizontal: 16,
                        gap: 12,
                    }}>
                        <Ionicons name="checkmark-circle" size={56} color="#16A34A" />
                        <Text style={{
                            ...Typography.default('semiBold'),
                            fontSize: 20,
                            textAlign: 'center',
                        }}>
                            已批准本机连接！
                        </Text>
                        <Text style={{
                            ...Typography.default(),
                            fontSize: 14,
                            color: '#666',
                            textAlign: 'center',
                            lineHeight: 20,
                            maxWidth: 440,
                        }}>
                            {isLocalDotWeb()
                                ? '授权已发送。请点「继续设置本地 Dot」，向导会等待本机完成配对，可能需要几十秒。无需再次申请。'
                                : '授权已发送。请返回本机设置确认配对状态并继续。'}
                        </Text>
                        <View style={{ width: '100%', maxWidth: 340, gap: 10, marginTop: 10 }}>
                            {isLocalWinWeb && (
                                <RoundButton
                                    testID="terminal-connect-back-setup-btn"
                                    title={isLocalDotWeb() ? '继续设置本地 Dot' : '返回本机 Worker 控制台'}
                                    size="large"
                                    onPress={() => isLocalDotWeb() ? window.location.replace('/local-dot') : openLocalClientSetup()}
                                />
                            )}
                            <RoundButton
                                testID="terminal-connect-open-home-btn"
                                title="打开 Happy Web 首页"
                                size="large"
                                display={isLocalWinWeb ? 'inverted' : 'default'}
                                onPress={() => router.replace('/')}
                            />
                            {typeof window !== 'undefined' && (
                                <RoundButton
                                    title="关闭此标签页"
                                    size="normal"
                                    display="inverted"
                                    onPress={() => { window.close(); }}
                                />
                            )}
                        </View>
                    </View>
                </ItemGroup>
            </ItemList>
        );
    }

    // Show error if no key found
    if (!publicKey) {
        return (
            <ItemList>
                <ItemGroup>
                    <View style={{ 
                        alignItems: 'center',
                        paddingVertical: 32,
                        paddingHorizontal: 16,
                        gap: 10,
                    }}>
                        <Ionicons 
                            name="warning-outline" 
                            size={48} 
                            color="#FF3B30" 
                            style={{ marginBottom: 6 }} 
                        />
                        <Text style={{ 
                            ...Typography.default('semiBold'), 
                            fontSize: 16, 
                            color: '#FF3B30',
                            textAlign: 'center',
                        }}>
                            {t('terminal.invalidConnectionLink')}
                        </Text>
                        <Text style={{ 
                            ...Typography.default(), 
                            fontSize: 14, 
                            color: '#666', 
                            textAlign: 'center',
                            lineHeight: 20 
                        }}>
                            {t('terminal.invalidConnectionLinkDescription')}
                        </Text>
                        {isLocalWinWeb && (
                            <View style={{ width: '100%', maxWidth: 320, marginTop: 8 }}>
                                <RoundButton
                                    title={isLocalDotWeb() ? '继续设置本地 Dot' : '返回本机 Worker 控制台'}
                                    size="normal"
                                    onPress={() => isLocalDotWeb() ? window.location.replace('/local-dot') : openLocalClientSetup()}
                                />
                            </View>
                        )}
                    </View>
                </ItemGroup>
            </ItemList>
        );
    }

    // Show confirmation screen for valid connection
    return (
        <ItemList>
            {/* Connection Request Header */}
            <ItemGroup>
                <View style={{ 
                    alignItems: 'center',
                    paddingVertical: 24,
                    paddingHorizontal: 16
                }}>
                    <Ionicons 
                        name="terminal-outline" 
                        size={48} 
                        color="#007AFF" 
                        style={{ marginBottom: 16 }} 
                    />
                    <Text style={{ 
                        ...Typography.default('semiBold'), 
                        fontSize: 20, 
                        textAlign: 'center',
                        marginBottom: 12
                    }}>
                        {t('terminal.connectTerminal')}
                    </Text>
                    <Text style={{ 
                        ...Typography.default(), 
                        fontSize: 14, 
                        color: '#666', 
                        textAlign: 'center',
                        lineHeight: 20 
                    }}>
                        {t('terminal.terminalRequestDescription')}
                    </Text>
                </View>
            </ItemGroup>

            {/* Connection Details */}
            <ItemGroup title={t('terminal.connectionDetails')}>
                <Item
                    title={t('terminal.publicKey')}
                    detail={`${publicKey.substring(0, 12)}...`}
                    icon={<Ionicons name="key-outline" size={29} color="#007AFF" />}
                    showChevron={false}
                />
                <Item
                    title={t('terminal.encryption')}
                    detail={t('terminal.endToEndEncrypted')}
                    icon={<Ionicons name="lock-closed-outline" size={29} color="#34C759" />}
                    showChevron={false}
                />
            </ItemGroup>

            {connectState === 'error' && connectError && (
                <ItemGroup>
                    <View testID="terminal-connect-error" style={{
                        paddingHorizontal: 16,
                        paddingVertical: 14,
                        gap: 6,
                    }}>
                        <Text style={{ ...Typography.default('semiBold'), fontSize: 15, color: '#DC2626' }}>
                            {connectError.title}
                        </Text>
                        <Text style={{ ...Typography.default(), fontSize: 13, color: '#666', lineHeight: 19 }}>
                            {connectError.message}
                        </Text>
                    </View>
                </ItemGroup>
            )}

            {/* Action Buttons */}
            <ItemGroup>
                <View style={{ 
                    paddingHorizontal: 16,
                    paddingVertical: 16,
                    gap: 12 
                }}>
                    <RoundButton
                        testID="terminal-connect-accept-btn"
                        title={isLoading ? t('terminal.connecting') : (connectState === 'error' ? '重试批准连接' : t('terminal.acceptConnection'))}
                        onPress={handleConnect}
                        size="large"
                        disabled={isLoading}
                        loading={isLoading}
                    />
                    <RoundButton
                        title={isLocalWinWeb ? '返回本机控制台' : t('terminal.reject')}
                        onPress={handleReject}
                        size="large"
                        display="inverted"
                        disabled={isLoading}
                    />
                </View>
            </ItemGroup>

            {/* Security Notice */}
            <ItemGroup 
                title={t('terminal.security')}
                footer={t('terminal.securityFooter')}
            >
                <Item
                    title={t('terminal.clientSideProcessing')}
                    subtitle={t('terminal.linkProcessedLocally')}
                    icon={<Ionicons name="shield-checkmark-outline" size={29} color="#34C759" />}
                    showChevron={false}
                />
            </ItemGroup>
        </ItemList>
    );
}