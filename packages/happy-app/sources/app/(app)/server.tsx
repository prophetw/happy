import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { View, TextInput, KeyboardAvoidingView, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { CameraView } from 'expo-camera';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { RoundButton } from '@/components/RoundButton';
import { Switch } from '@/components/Switch';
import { Modal } from '@/modal';
import { layout } from '@/components/layout';
import { t } from '@/text';
import {
    getServerUrl,
    setServerUrl,
    validateServerUrl,
    getServerInfo,
    isLoopbackServerUrl,
    setUseCustomServerForVoice,
    shouldUseCustomServerForVoice,
} from '@/sync/serverConfig';
import { parseServerConnectInput, SERVER_DEEP_LINK_PREFIX } from '@/sync/mobileConnect';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { cancelRelayMigration, getRelayMigrationStatus, subscribeRelayMigrations, type RelayMigrationTask } from '@/sync/relayMigrations';
import { normalizeServerUrl } from '@slopus/happy-wire/serverUrl';
import { checkServerConnection } from '@/sync/checkServerConnection';
import { useAuth } from '@/auth/AuthContext';
import { useCheckScannerPermissions } from '@/hooks/useCheckCameraPermissions';
import { useScanQrCode } from '@/hooks/useScanQrCode';

const stylesheet = StyleSheet.create((theme) => ({
    keyboardAvoidingView: {
        flex: 1,
    },
    itemListContainer: {
        flex: 1,
    },
    contentContainer: {
        backgroundColor: Platform.select({ web: theme.colors.surface, default: 'transparent' }),
        paddingHorizontal: 16,
        paddingVertical: 12,
        width: '100%',
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
    },
    labelText: {
        ...Typography.default('semiBold'),
        fontSize: 12,
        color: theme.colors.textSecondary,
        textTransform: 'uppercase',
        letterSpacing: 0.5,
        marginBottom: 8,
    },
    textInput: {
        backgroundColor: Platform.select({ web: theme.colors.input.background, default: theme.colors.surfaceHigh }),
        paddingHorizontal: 14,
        paddingVertical: 12,
        minHeight: 44,
        borderRadius: 10,
        marginBottom: 8,
        ...Typography.mono(),
        fontSize: 15,
        color: theme.colors.input.text,
    },
    textInputValidating: {
        opacity: 0.6,
    },
    errorText: {
        ...Typography.default(),
        fontSize: 12,
        color: theme.colors.textDestructive,
        marginBottom: 12,
    },
    validatingText: {
        ...Typography.default(),
        fontSize: 12,
        color: theme.colors.status.connecting,
        marginBottom: 12,
    },
    buttonColumn: {
        gap: 4,
        marginTop: 4,
        marginBottom: 12,
    },
    statusText: {
        ...Typography.default(),
        fontSize: 12,
        color: theme.colors.textSecondary,
        textAlign: 'center',
    },
}));

export default function ServerConfigScreen() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const params = useLocalSearchParams<{ url?: string | string[]; server?: string | string[] }>();
    const auth = useAuth();
    const checkScannerPermissions = useCheckScannerPermissions();
    const serverInfo = getServerInfo();
    const [inputUrl, setInputUrl] = useState(serverInfo.isCustom ? getServerUrl() : '');
    const [prefillNotice, setPrefillNotice] = useState<string | null>(null);
    const [isCustomServer, setIsCustomServer] = useState(serverInfo.isCustom);
    const [useCustomServerForVoice, setUseCustomServerForVoiceState] = useState(shouldUseCustomServerForVoice());
    const [error, setError] = useState<string | null>(null);
    const [isValidating, setIsValidating] = useState(false);
    const [cancellingTask, setCancellingTask] = useState<string | null>(null);
    const switching = useRef(false);
    const handledPrefillRef = useRef<string | null>(null);
    const isProcessingScanRef = useRef(false);
    const migration = useSyncExternalStore(subscribeRelayMigrations, getRelayMigrationStatus, getRelayMigrationStatus);

    const applyPrefilledCandidate = React.useCallback((raw: string, sourceLabel: string): boolean => {
        const parsed = parseServerConnectInput(raw);
        if (!parsed.ok) {
            setError(parsed.error);
            setPrefillNotice(null);
            return false;
        }
        if (Platform.OS !== 'web' && parsed.isLoopback) {
            setError('手机无法连接电脑本机回环地址（127.0.0.1 / localhost），请使用公网或局域网 Relay 地址。');
            setPrefillNotice(null);
            return false;
        }
        setInputUrl(parsed.relayUrl);
        setError(null);
        setPrefillNotice(
            parsed.relayUrl === getServerUrl()
                ? '当前已连接到该 Happy 服务，无需重复切换。'
                : `已从${sourceLabel}填入服务地址，请核对后点击保存以切换。`
        );
        return true;
    }, []);

    useEffect(() => {
        const rawParam = params.url ?? params.server;
        const candidate = Array.isArray(rawParam) ? rawParam[0] : rawParam;
        if (!candidate || typeof candidate !== 'string' || handledPrefillRef.current === candidate) {
            return;
        }
        handledPrefillRef.current = candidate;
        applyPrefilledCandidate(candidate, '连接链接');
    }, [params.url, params.server, applyPrefilledCandidate]);

    const scanWithCamera = React.useCallback(async () => {
        if (await checkScannerPermissions()) {
            await CameraView.launchScanner({ barcodeTypes: ['qr'] });
        } else {
            Modal.alert(t('common.error'), t('modals.cameraPermissionsRequiredToScanQr'), [{ text: t('common.ok') }]);
        }
    }, [checkScannerPermissions]);

    const { scanQrCode: scanServerQr, isPickingImage } = useScanQrCode({
        urlPrefix: SERVER_DEEP_LINK_PREFIX,
        onScan: async (scanned) => applyPrefilledCandidate(scanned, '二维码'),
        scanWithCamera,
    });

    useEffect(() => {
        if (Platform.OS === 'web' || !CameraView.isModernBarcodeScannerAvailable) return;
        const subscription = CameraView.onModernBarcodeScanned(async (event) => {
            if (isProcessingScanRef.current) return;
            const candidate = event.data?.trim() ?? '';
            if (!candidate.toLowerCase().startsWith('happy://server?') && !candidate.toLowerCase().startsWith('happy:///server?')) {
                return;
            }
            isProcessingScanRef.current = true;
            try {
                if (Platform.OS === 'ios') {
                    try { await CameraView.dismissScanner(); } catch {}
                }
                applyPrefilledCandidate(candidate, '二维码');
            } finally {
                isProcessingScanRef.current = false;
            }
        });
        return () => {
            subscription.remove();
            isProcessingScanRef.current = false;
        };
    }, [applyPrefilledCandidate]);

    const handleSave = async () => {
        if (!inputUrl.trim()) {
            Modal.alert(t('common.error'), t('server.enterServerUrl'));
            return;
        }

        const validation = validateServerUrl(inputUrl);
        if (!validation.valid) {
            setError(validation.error || t('errors.invalidFormat'));
            return;
        }
        if (Platform.OS !== 'web' && isLoopbackServerUrl(inputUrl)) {
            setError('手机无法连接电脑本机回环地址（127.0.0.1 / localhost），请使用手机可达的 Relay 地址。');
            return;
        }

        await applyServer(inputUrl);
    };

    const applyServer = async (url: string | null) => {
        if (switching.current || cancellingTask) return;
        if (url !== null && normalizeServerUrl(url) === getServerUrl()) return;
        switching.current = true;
        setIsValidating(true);
        setError(null);
        try {
            if (url !== null) {
                const result = await checkServerConnection(url);
                if (!result.valid) {
                    setError(result.error === 'connection' ? t('server.failedToConnectToServer')
                        : result.error === 'response' ? t('server.serverReturnedError')
                        : t('server.notValidHappyServer'));
                    return;
                }
            }
            await auth.switchServer(url);
            setInputUrl(getServerUrl());
            setIsCustomServer(getServerInfo().isCustom);
        } catch (error) {
            setError(error instanceof Error ? error.message : t('errors.operationFailed'));
        } finally {
            switching.current = false;
            setIsValidating(false);
        }
    };

    const handleReset = async () => {
        await applyServer(null);
    };

    const handleUseCustomServerForVoice = (enabled: boolean) => {
        setUseCustomServerForVoice(enabled);
        setUseCustomServerForVoiceState(enabled);
    };

    const handleStopReconnecting = async (task: RelayMigrationTask) => {
        if (switching.current || cancellingTask) return;
        const confirmed = await Modal.confirm(
            t('server.relayMigrationStop'),
            `${task.name}\n\n${t('server.relayMigrationStopDescription')}`,
            { confirmText: t('server.relayMigrationStop'), destructive: true },
        );
        if (!confirmed) return;
        setCancellingTask(`${task.kind}:${task.entityId}`);
        try {
            await cancelRelayMigration(task);
        } catch (error) {
            Modal.alert(t('common.error'), error instanceof Error ? error.message : t('errors.operationFailed'));
        } finally {
            setCancellingTask(null);
        }
    };

    return (
        <>
            <Stack.Screen
                options={{
                    headerShown: true,
                    headerTitle: t('server.title'),
                    headerTitleAlign: 'center',
                    headerBackTitle: t('common.back'),
                }}
            />

            <KeyboardAvoidingView 
                style={styles.keyboardAvoidingView}
                behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            >
                <ItemList style={styles.itemListContainer}>
                    <ItemGroup footer={t('server.selfHostFooter')}>
                        <View style={styles.contentContainer}>
                            <Text style={styles.labelText}>{t('server.serverUrlLabel').toUpperCase()}</Text>
                            <TextInput
                                style={[
                                    styles.textInput,
                                    isValidating && styles.textInputValidating
                                ]}
                                value={inputUrl}
                                onChangeText={(text) => {
                                    setInputUrl(text);
                                    setError(null);
                                    setPrefillNotice(null);
                                }}
                                placeholder={t('common.urlPlaceholder')}
                                placeholderTextColor={theme.colors.input.placeholder}
                                autoCapitalize="none"
                                autoCorrect={false}
                                keyboardType="url"
                                editable={!isValidating}
                            />
                            {prefillNotice && !error && (
                                <Text style={styles.validatingText}>
                                    {prefillNotice}
                                </Text>
                            )}
                            {error && (
                                <Text style={styles.errorText}>
                                    {error}
                                </Text>
                            )}
                            {isValidating && (
                                <Text style={styles.validatingText}>
                                    {t('server.validatingServer')}
                                </Text>
                            )}
                            {migration.pending > 0 && (
                                <Text style={styles.statusText}>
                                    {t('server.relayMigrationPending', { count: migration.pending })}
                                </Text>
                            )}
                            {migration.lastError && (
                                <Text style={styles.statusText}>{migration.lastError}</Text>
                            )}
                            <View style={styles.buttonColumn}>
                                <RoundButton
                                    title={isValidating ? t('server.validating') : t('common.save')}
                                    size="normal"
                                    action={handleSave}
                                    disabled={isValidating || cancellingTask !== null}
                                />
                                {Platform.OS !== 'web' && (
                                    <RoundButton
                                        title={isPickingImage ? t('common.scanning') : '扫码填入服务地址'}
                                        size="normal"
                                        display="inverted"
                                        onPress={() => { void scanServerQr(); }}
                                        disabled={isValidating || isPickingImage || cancellingTask !== null}
                                    />
                                )}
                                {isCustomServer && (
                                    <RoundButton
                                        title={t('server.resetToDefault')}
                                        size="normal"
                                        display="inverted"
                                        onPress={handleReset}
                                        disabled={isValidating || cancellingTask !== null}
                                    />
                                )}
                            </View>
                            {isCustomServer && (
                                <Text style={styles.statusText}>
                                    {t('server.currentlyUsingCustomServer')}
                                </Text>
                            )}
                        </View>
                    </ItemGroup>

                    {migration.tasks.length > 0 && (
                        <ItemGroup title={t('server.relayMigrationTasks')} footer={t('server.relayMigrationTasksHint')}>
                            {migration.tasks.map(task => (
                                <Item
                                    key={`${task.kind}:${task.entityId}`}
                                    title={task.name}
                                    subtitle={task.lastError ?? undefined}
                                    detail={t('server.relayMigrationStop')}
                                    onPress={() => { void handleStopReconnecting(task); }}
                                    loading={cancellingTask === `${task.kind}:${task.entityId}`}
                                    disabled={isValidating || cancellingTask !== null}
                                    showChevron={false}
                                />
                            ))}
                        </ItemGroup>
                    )}

                    {isCustomServer && (
                        <ItemGroup
                            title={t('server.services')}
                            footer={t('server.customServerVoiceFooter')}
                        >
                            <Item
                                title={t('server.useCustomServerForVoice')}
                                subtitle={useCustomServerForVoice
                                    ? t('server.customServerVoiceEnabled')
                                    : t('server.customServerVoiceDisabled')}
                                icon={<Ionicons name="mic-outline" size={29} color="#34C759" />}
                                rightElement={
                                    <Switch
                                        value={useCustomServerForVoice}
                                        onValueChange={handleUseCustomServerForVoice}
                                    />
                                }
                                showChevron={false}
                            />
                        </ItemGroup>
                    )}

                    </ItemList>
            </KeyboardAvoidingView>
        </>
    );
}
