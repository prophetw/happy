import React from 'react';
import { Platform, View, Text, Pressable } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Typography } from '@/constants/Typography';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useAllMachines } from '@/sync/storage';
import { useRouter } from 'expo-router';
import { collectMachineChoices } from '@/sync/machineChoices';
import { useOfflineMachineTroubleshooting } from '@/hooks/useOfflineMachineTroubleshooting';
import { isLocalClientWeb, openLocalClientSetup } from '@/sync/serverConfig';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: 48,
    },
    iconContainer: {
        marginBottom: 24,
    },
    titleText: {
        fontSize: 20,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 8,
        ...Typography.default('regular'),
    },
    descriptionText: {
        fontSize: 16,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 24,
        ...Typography.default(),
    },
    button: {
        backgroundColor: theme.colors.button.primary.background,
        paddingHorizontal: 24,
        paddingVertical: 12,
        borderRadius: 12,
        flexDirection: 'row',
        alignItems: 'center',
    },
    buttonDisabled: {
        backgroundColor: theme.colors.textSecondary,
        opacity: 0.6,
    },
    buttonIcon: {
        marginRight: 8,
    },
    buttonText: {
        fontSize: 16,
        color: theme.colors.button.primary.tint,
        fontWeight: '600',
        ...Typography.default('semiBold'),
    },
}));

export function EmptySessionsTablet() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const machines = useAllMachines({ includeOffline: true });
    const machineChoices = React.useMemo(() => collectMachineChoices(machines), [machines]);
    const hasOnlineMachines = machineChoices.some((machine) => machine.online);
    const hasOfflineMachines = machineChoices.length > 0 && !hasOnlineMachines;
    const isLocalWinWeb = Platform.OS === 'web' && isLocalClientWeb();
    const troubleshoot = useOfflineMachineTroubleshooting();
    
    const handleStartNewSession = () => {
        router.navigate('/new');
    };
    
    return (
        <View style={styles.container}>
            <Ionicons
                name={hasOfflineMachines ? 'cloud-offline-outline' : 'terminal-outline'}
                size={64} 
                color={theme.colors.textSecondary}
                style={styles.iconContainer}
            />
            
            <Text style={styles.titleText}>
                {hasOfflineMachines
                    ? machineChoices.length === 1
                        ? `${machineChoices[0].name} is unreachable`
                        : 'No machines are reachable'
                    : 'No sessions yet'}
            </Text>
            
            {hasOnlineMachines ? (
                <>
                    <Text style={styles.descriptionText}>
                        Start a new session on any of your connected machines.
                    </Text>
                    <Pressable
                        style={styles.button}
                        onPress={handleStartNewSession}
                    >
                        <Ionicons
                            name="add"
                            size={20}
                            color={theme.colors.button.primary.tint}
                            style={styles.buttonIcon}
                        />
                        <Text style={styles.buttonText}>
                            Start New Session
                        </Text>
                    </Pressable>
                </>
            ) : hasOfflineMachines ? (
                <>
                    <Text style={styles.descriptionText}>
                        {isLocalWinWeb
                            ? '本机已配对但 Worker 尚未启动或暂未连上 Relay。打开本机控制台点击「启动本机 Worker」即可上线。'
                            : 'Bring a machine online to start a session.'}
                    </Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10, justifyContent: 'center' }}>
                        {isLocalWinWeb && (
                            <Pressable
                                testID="empty-tablet-local-setup-btn"
                                style={styles.button}
                                onPress={() => { openLocalClientSetup(); }}
                            >
                                <Ionicons
                                    name="construct-outline"
                                    size={20}
                                    color={theme.colors.button.primary.tint}
                                    style={styles.buttonIcon}
                                />
                                <Text style={styles.buttonText}>打开本机控制台启动 Worker</Text>
                            </Pressable>
                        )}
                        <Pressable style={styles.button} onPress={troubleshoot}>
                            <Ionicons
                                name="help-circle-outline"
                                size={20}
                                color={theme.colors.button.primary.tint}
                                style={styles.buttonIcon}
                            />
                            <Text style={styles.buttonText}>Troubleshoot</Text>
                        </Pressable>
                    </View>
                </>
            ) : (
                <>
                    <Text style={styles.descriptionText}>
                        {isLocalWinWeb
                            ? '当前电脑尚未配对本机 Worker。前往本机控制台完成配对并启动后，即可立即新建会话。'
                            : 'Install and run Happy on your computer to connect it.'}
                    </Text>
                    {isLocalWinWeb && (
                        <Pressable
                            testID="empty-tablet-local-setup-btn"
                            style={styles.button}
                            onPress={() => { openLocalClientSetup(); }}
                        >
                            <Ionicons
                                name="construct-outline"
                                size={20}
                                color={theme.colors.button.primary.tint}
                                style={styles.buttonIcon}
                            />
                            <Text style={styles.buttonText}>前往本机 Worker 控制台</Text>
                        </Pressable>
                    )}
                </>
            )}
        </View>
    );
}