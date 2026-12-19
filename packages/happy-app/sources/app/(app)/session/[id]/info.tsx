import React, { useCallback } from 'react';
import { View, Text, Platform } from 'react-native';
import { Stack, useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { Typography } from '@/constants/Typography';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { SessionSleepDetails } from '@/components/SessionSleepDetails';
import { ItemList } from '@/components/ItemList';
import { GitLineChanges } from '@/components/GitLineChanges';
import { useSession, useLocalSetting, useIsDataReady, useSessionGitStatus, useSessionGitStatusFiles } from '@/sync/storage';
import { getSessionName, useSessionStatus, formatOSPlatform, formatPathRelativeToHome, getResumeCommand } from '@/utils/sessionUtils';
import { resolveSessionGitPresentation } from '@/utils/sessionGitPresentation';
import * as Clipboard from 'expo-clipboard';
import { Modal } from '@/modal';
import { sessionKill, sessionDelete } from '@/sync/ops';
import { maybeCleanupWorktree } from '@/hooks/useWorktreeCleanup';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { isVersionSupported, MINIMUM_CLI_VERSION } from '@/utils/versionUtils';
import { CodeView } from '@/components/CodeView';
import { Session } from '@/sync/storageTypes';
import { useHappyAction } from '@/hooks/useHappyAction';
import { useSessionQuickActions } from '@/hooks/useSessionQuickActions';
import { useWorktreeTabSuccessor } from '@/hooks/useProjectWorktree';
import { copySessionMetadataToClipboard, copySessionMetadataAndLogsToClipboard } from '@/utils/copySessionMetadataToClipboard';
import { HappyError } from '@/utils/errors';
import { getRigIdentity, isRigMetadata } from '@/sync/rig';
import { MOBILE_GLASS_HEADER_HEIGHT } from '@/components/navigation/headerMetrics';
import { navigateToSession } from '@/hooks/useNavigateToSession';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';

function formatSandboxMetadata(sandbox: unknown, homeDir?: string): string {
    if (sandbox === null || sandbox === undefined) {
        return 'Disabled';
    }

    if (typeof sandbox === 'string') {
        return sandbox;
    }

    if (typeof sandbox !== 'object') {
        return String(sandbox);
    }

    const value = sandbox as Record<string, unknown>;
    if (value.enabled === false) {
        return 'Disabled';
    }

    const parts: string[] = ['Enabled'];
    const isolation = typeof value.sessionIsolation === 'string' ? value.sessionIsolation : undefined;
    const networkMode = typeof value.networkMode === 'string' ? value.networkMode : undefined;
    const workspaceRoot = typeof value.workspaceRoot === 'string' ? value.workspaceRoot : undefined;

    if (isolation) {
        parts.push(`isolation=${isolation}`);
    }
    if (networkMode) {
        parts.push(`network=${networkMode}`);
    }
    if (workspaceRoot) {
        parts.push(`workspace=${formatPathRelativeToHome(workspaceRoot, homeDir)}`);
    }

    return parts.join(' | ');
}

function formatDangerouslySkipPermissionsMetadata(
    value: unknown,
    flavor: string | null | undefined,
    permissionMode: Session['permissionMode'],
    sandbox: unknown,
): string {
    if (typeof value === 'boolean') {
        return value ? 'Enabled' : 'Disabled';
    }

    if (permissionMode === 'bypassPermissions' || permissionMode === 'yolo') {
        return 'Enabled';
    }

    if (flavor === 'claude' && sandbox && typeof sandbox === 'object') {
        const sandboxValue = sandbox as Record<string, unknown>;
        if (sandboxValue.enabled === true) {
            return 'Enabled';
        }
    }

    return 'Unknown';
}

function SessionInfoContent({ session }: { session: Session }) {
    const { theme } = useUnistyles();
    const router = useRouter();
    const simple = useLocalSetting('menuMode') === 'simple';
    const devModeEnabled = __DEV__;
    const sessionStatus = useSessionStatus(session);
    const isTestloopDotsSession = !!readTestloopDotsMetadata(session.metadata);
    // Asked now rather than after sleep, which may hide the chat from the
    // visible checkout once it becomes dormant.
    const tabSuccessor = useWorktreeTabSuccessor(session.id);

    const {
        canFork,
        forking,
        forkSession,
        openDuplicateSheet,
        resumeSession,
        resumingSession,
        retrySleepRelease,
        retryingRelease,
        sleepAction,
        sleepSession,
        sleepingSession,
    } = useSessionQuickActions(session, {
        onAfterSleep: () => {
            router.back();
            if (tabSuccessor) {
                router.replace(`/session/${tabSuccessor}`);
            } else {
                router.back();
            }
        },
    });

    const gitStatus = useSessionGitStatus(session.id);
    const gitStatusFiles = useSessionGitStatusFiles(session.id);
    const gitPresentation = React.useMemo(
        () => resolveSessionGitPresentation(session.metadata, gitStatus, gitStatusFiles),
        [session.metadata, gitStatus, gitStatusFiles],
    );

    // Check if CLI version is outdated
    const isCliOutdated = session.metadata?.version && !isVersionSupported(session.metadata.version, MINIMUM_CLI_VERSION);

    const handleCopySessionId = useCallback(async () => {
        if (!session) return;
        try {
            await Clipboard.setStringAsync(session.id);
            Modal.alert(t('common.success'), t('sessionInfo.happySessionIdCopied'));
        } catch (error) {
            Modal.alert(t('common.error'), t('sessionInfo.failedToCopySessionId'));
        }
    }, [session]);

    const handleCopyMetadata = useCallback(() => {
        void copySessionMetadataToClipboard(session);
    }, [session]);

    const handleCopyMetadataAndLogs = useCallback(() => {
        void copySessionMetadataAndLogsToClipboard(session);
    }, [session]);

    const handleSleepOrWakeAction = useCallback(() => {
        if (sleepAction.kind === 'none') return;
        if (sleepAction.disabled) {
            if (sleepAction.reason) {
                Modal.alert(sleepAction.label, sleepAction.reason);
            }
            return;
        }
        if (sleepAction.kind === 'wake') {
            resumeSession();
        } else {
            sleepSession();
        }
    }, [resumeSession, sleepAction, sleepSession]);

    // Use HappyAction for deletion - kills session first if needed, then deletes
    const [deletingSession, performDelete] = useHappyAction(async () => {
        if (readTestloopDotsMetadata(session.metadata)) {
            throw new HappyError('请在 Dots 工作台中管理此 Dot 或工作台；Happy 会话与历史必须保留。', false);
        }
        if (session.metadata?.bot) throw new HappyError('Archive the bot instead of deleting its conversation.', false);
        // Prompt for worktree cleanup before killing (needs an active machine connection)
        await maybeCleanupWorktree(session.id, session.metadata?.path, session.metadata?.machineId);

        // Navigate back optimistically
        router.back();
        router.back();

        // Kill session first if it's still active (best-effort)
        if (sessionStatus.isConnected || session.active) {
            await sessionKill(session.id).catch(() => {});
        }

        const result = await sessionDelete(session.id);
        if (!result.success) {
            throw new HappyError(result.message || t('sessionInfo.failedToDeleteSession'), false);
        }
    });

    const handleDeleteSession = useCallback(() => {
        Modal.alert(
            t('sessionInfo.deleteSession'),
            t('sessionInfo.deleteSessionWarning'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('sessionInfo.deleteSession'),
                    style: 'destructive',
                    onPress: performDelete
                }
            ]
        );
    }, [performDelete]);

    const formatDate = useCallback((timestamp: number) => {
        return new Date(timestamp).toLocaleString();
    }, []);

    const handleCopyUpdateCommand = useCallback(async () => {
        const updateCommand = 'npm install -g happy@latest';
        try {
            await Clipboard.setStringAsync(updateCommand);
            Modal.alert(t('common.success'), updateCommand);
        } catch (error) {
            Modal.alert(t('common.error'), t('common.error'));
        }
    }, []);

    return (
        <>
            <ItemList
                containerStyle={{
                    paddingTop: Platform.OS === 'ios' ? MOBILE_GLASS_HEADER_HEIGHT : 0,
                }}
            >
                {/* Quick Actions — changes are the first entry, above metadata. */}
                <ItemGroup title={t('sessionInfo.quickActions')}>
                    {!simple && <Item
                        title={t('files.changes')}
                        icon={<Octicons name="file-diff" size={26} color="#007AFF" />}
                        rightElement={gitPresentation.changedFileCount !== null || gitPresentation.changes ? (
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                {gitPresentation.changedFileCount !== null && (
                                    <Text style={{ fontSize: 12, color: theme.colors.textSecondary, ...Typography.default() }}>
                                        {t('files.changedFiles', { count: gitPresentation.changedFileCount })}
                                    </Text>
                                )}
                                <GitLineChanges changes={gitPresentation.changes} />
                                <Ionicons name="chevron-forward" size={17} color={theme.colors.groupped.chevron} />
                            </View>
                        ) : undefined}
                        onPress={() => router.push(`/session/${session.id}/changes`)}
                    />}
                    {session.metadata?.machineId && (
                        <Item
                            title={t('sessionInfo.viewMachine')}
                            subtitle={t('sessionInfo.viewMachineSubtitle')}
                            icon={<Ionicons name="server-outline" size={29} color="#007AFF" />}
                            onPress={() => router.push(`/machine/${session.metadata?.machineId}`)}
                        />
                    )}
                    {canFork && (
                        <Item
                            title={t('session.forkAction')}
                            subtitle={t('session.forkSubtitle')}
                            icon={<Ionicons name="git-branch-outline" size={29} color="#007AFF" />}
                            onPress={forkSession}
                            loading={forking}
                        />
                    )}
                    {canFork && (
                        <Item
                            title={t('session.duplicateAction')}
                            subtitle={t('session.duplicateSubtitle')}
                            icon={<Ionicons name="time-outline" size={29} color="#007AFF" />}
                            onPress={openDuplicateSheet}
                        />
                    )}
                    {session.metadata?.parentSessionId && (
                        <Item
                            title={t('session.forkedFromLabel')}
                            subtitle={t('session.forkedFromSubtitle')}
                            icon={<Ionicons name="return-up-back-outline" size={29} color="#5856D6" />}
                            onPress={() => navigateToSession(router, session.metadata!.parentSessionId!)}
                        />
                    )}
                    {isTestloopDotsSession ? <Item
                        title="Dots 管理"
                        subtitle="请在 Dots 工作台中管理此 Dot 或工作台；此处保留只读详情与复制，不提供通用休眠或永久删除。"
                        icon={<Ionicons name="settings-outline" size={29} color="#5856D6" />}
                        showChevron={false}
                    /> : <>
                        {sleepAction.kind !== 'none' && (
                            <Item
                                title={sleepAction.label}
                                subtitle={sleepAction.reason
                                    ?? (sleepAction.kind === 'wake' ? t('session.wakeSubtitle') : t('session.sleepSubtitle'))}
                                icon={
                                    <Ionicons
                                        name={sleepAction.icon}
                                        size={29}
                                        color={sleepAction.disabled
                                            ? theme.colors.textSecondary
                                            : sleepAction.kind === 'wake'
                                                ? '#007AFF'
                                                : sleepAction.isRetry
                                                    ? '#FF9500'
                                                    : '#5856D6'}
                                    />
                                }
                                loading={sleepingSession || resumingSession}
                                onPress={handleSleepOrWakeAction}
                            />
                        )}
                        {sleepAction.kind === 'wake' && sleepAction.needsReleaseRetry && (
                            <Item
                                title="重试释放进程"
                                subtitle="向宿主机再次确认并释放该休眠会话的残留执行进程"
                                icon={<Ionicons name="refresh-outline" size={29} color="#FF9500" />}
                                loading={retryingRelease}
                                onPress={retrySleepRelease}
                            />
                        )}
                        {!session.metadata?.bot && <Item
                            title={t('sessionInfo.deleteSession')}
                            subtitle={t('sessionInfo.deleteSessionSubtitle')}
                            icon={<Ionicons name="trash-outline" size={29} color="#FF3B30" />}
                            onPress={handleDeleteSession}
                        />}
                    </>}
                </ItemGroup>

                {/* CLI Version Warning */}
                {isCliOutdated && (
                    <ItemGroup>
                        <Item
                            title={t('sessionInfo.cliVersionOutdated')}
                            subtitle={t('sessionInfo.updateCliInstructions')}
                            icon={<Ionicons name="warning-outline" size={29} color="#FF9500" />}
                            showChevron={false}
                            onPress={handleCopyUpdateCommand}
                        />
                    </ItemGroup>
                )}

                <SessionSleepDetails session={session} />

                {/* Session Details */}
                <ItemGroup>
                    {!simple && <Item
                        title={t('sessionInfo.happySessionId')}
                        subtitle={`${session.id.substring(0, 8)}...${session.id.substring(session.id.length - 8)}`}
                        icon={<Ionicons name="finger-print-outline" size={29} color="#007AFF" />}
                        onPress={handleCopySessionId}
                    />}
                    {!simple && session.metadata?.claudeSessionId && (
                        <Item
                            title={t('sessionInfo.claudeCodeSessionId')}
                            subtitle={`${session.metadata.claudeSessionId.substring(0, 8)}...${session.metadata.claudeSessionId.substring(session.metadata.claudeSessionId.length - 8)}`}
                            icon={<Ionicons name="code-outline" size={29} color="#9C27B0" />}
                            onPress={async () => {
                                try {
                                    await Clipboard.setStringAsync(session.metadata!.claudeSessionId!);
                                    Modal.alert(t('common.success'), t('sessionInfo.claudeCodeSessionIdCopied'));
                                } catch (error) {
                                    Modal.alert(t('common.error'), t('sessionInfo.failedToCopyClaudeCodeSessionId'));
                                }
                            }}
                        />
                    )}
                    {!simple && session.metadata?.codexThreadId && (
                        <Item
                            title={t('sessionInfo.codexThreadId')}
                            subtitle={`${session.metadata.codexThreadId.substring(0, 8)}...${session.metadata.codexThreadId.substring(session.metadata.codexThreadId.length - 8)}`}
                            icon={<Ionicons name="terminal-outline" size={29} color="#10A37F" />}
                            onPress={async () => {
                                try {
                                    await Clipboard.setStringAsync(session.metadata!.codexThreadId!);
                                    Modal.alert(t('common.success'), t('sessionInfo.codexThreadIdCopied'));
                                } catch (error) {
                                    Modal.alert(t('common.error'), t('sessionInfo.failedToCopyCodexThreadId'));
                                }
                            }}
                        />
                    )}
                    {!simple && session.metadata?.agyConversationId && (
                        <Item
                            title={t('sessionInfo.agyConversationId')}
                            subtitle={`${session.metadata.agyConversationId.substring(0, 8)}...${session.metadata.agyConversationId.substring(session.metadata.agyConversationId.length - 8)}`}
                            icon={<Ionicons name="hardware-chip-outline" size={29} color="#4285F4" />}
                            onPress={async () => {
                                try {
                                    await Clipboard.setStringAsync(session.metadata!.agyConversationId!);
                                    Modal.alert(t('common.success'), t('sessionInfo.agyConversationIdCopied'));
                                } catch (error) {
                                    Modal.alert(t('common.error'), t('sessionInfo.failedToCopyAgyConversationId'));
                                }
                            }}
                        />
                    )}
                    {/* Resume command — shown for disconnected sessions with a backend session ID */}
                    {/* TODO: migrate to `happy resume <happy-session-id>` once it works without happy-agent auth */}
                    {!simple && !sessionStatus.isConnected && getResumeCommand(session) && (
                        <CopyableItem
                            title="Resume Command"
                            subtitle={getResumeCommand(session)!}
                            icon={<Ionicons name="play-circle-outline" size={29} color="#30D158" />}
                            copyText={getResumeCommand(session)!}
                        />
                    )}
                    <Item
                        title={t('sessionInfo.connectionStatus')}
                        detail={sessionStatus.isConnected ? t('status.online') : t('status.offline')}
                        icon={<Ionicons name="pulse-outline" size={29} color={sessionStatus.isConnected ? "#34C759" : "#8E8E93"} />}
                        showChevron={false}
                    />
                    <Item
                        title={t('sessionInfo.created')}
                        subtitle={formatDate(session.createdAt)}
                        icon={<Ionicons name="calendar-outline" size={29} color="#007AFF" />}
                        showChevron={false}
                    />
                    <Item
                        title={t('sessionInfo.lastUpdated')}
                        subtitle={formatDate(session.updatedAt)}
                        icon={<Ionicons name="time-outline" size={29} color="#007AFF" />}
                        showChevron={false}
                    />
                    {!simple && <Item
                        title={t('sessionInfo.sequence')}
                        detail={session.seq.toString()}
                        icon={<Ionicons name="git-commit-outline" size={29} color="#007AFF" />}
                        showChevron={false}
                    />}
                </ItemGroup>

                {/* Metadata */}
                {session.metadata && (!simple || !isRigMetadata(session.metadata)) && (
                    <ItemGroup title={simple ? '权限与隔离' : t('sessionInfo.metadata')}>
                        {!simple && <Item
                            title={t('sessionInfo.host')}
                            subtitle={session.metadata.host}
                            icon={<Ionicons name="desktop-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />}
                        {!simple && <Item
                            title={t('sessionInfo.path')}
                            subtitle={formatPathRelativeToHome(session.metadata.path, session.metadata.homeDir)}
                            icon={<Ionicons name="folder-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />}
                        {!simple && session.metadata.version && (
                            <Item
                                title={t('sessionInfo.cliVersion')}
                                subtitle={session.metadata.version}
                                detail={isCliOutdated ? '⚠️' : undefined}
                                icon={<Ionicons name="git-branch-outline" size={29} color={isCliOutdated ? "#FF9500" : "#5856D6"} />}
                                showChevron={false}
                            />
                        )}
                        {!simple && session.metadata.os && (
                            <Item
                                title={t('sessionInfo.operatingSystem')}
                                subtitle={formatOSPlatform(session.metadata.os)}
                                icon={<Ionicons name="hardware-chip-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                            />
                        )}
                        {!simple && isRigMetadata(session.metadata) && (
                            <Item
                                title="Client"
                                subtitle={`${session.metadata.client?.name ?? 'Rig'}${session.metadata.client?.version ? ` ${session.metadata.client.version}` : ''}`}
                                icon={<Ionicons name="terminal-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                            />
                        )}
                        {!simple && <Item
                            title={t('sessionInfo.aiProvider')}
                            subtitle={(() => {
                                const rigIdentity = getRigIdentity(session.metadata);
                                if (rigIdentity) return rigIdentity.providerName;
                                const flavor = session.metadata.flavor || 'claude';
                                if (flavor === 'claude') return 'Claude';
                                if (flavor === 'gpt' || flavor === 'openai') return 'Codex';
                                if (flavor === 'gemini') return 'Gemini';
                                if (flavor === 'openclaw') return 'OpenClaw';
                                return flavor;
                            })()}
                            icon={<Ionicons name="sparkles-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />}
                        {!simple && getRigIdentity(session.metadata)?.modelName && (
                            <Item
                                title="Model"
                                subtitle={getRigIdentity(session.metadata)!.modelName!}
                                icon={<Ionicons name="hardware-chip-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                            />
                        )}
                        {!isRigMetadata(session.metadata) && <Item
                            title="Sandbox"
                            subtitle={formatSandboxMetadata(session.metadata.sandbox, session.metadata.homeDir)}
                            icon={<Ionicons name="shield-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />}
                        {!isRigMetadata(session.metadata) && <Item
                            title="Dangerously Skip Permissions"
                            subtitle={formatDangerouslySkipPermissionsMetadata(
                                session.metadata.dangerouslySkipPermissions,
                                session.metadata.flavor,
                                session.permissionMode,
                                session.metadata.sandbox,
                            )}
                            icon={<Ionicons name="warning-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />}
                        {!simple && session.metadata.hostPid && (
                            <Item
                                title={t('sessionInfo.processId')}
                                subtitle={session.metadata.hostPid.toString()}
                                icon={<Ionicons name="terminal-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                            />
                        )}
                        {!simple && session.metadata.happyHomeDir && (
                            <Item
                                title={t('sessionInfo.happyHome')}
                                subtitle={formatPathRelativeToHome(session.metadata.happyHomeDir, session.metadata.homeDir)}
                                icon={<Ionicons name="home-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                            />
                        )}
                        {!simple && <Item
                            title={t('sessionInfo.copyMetadata')}
                            icon={<Ionicons name="copy-outline" size={29} color="#007AFF" />}
                            onPress={handleCopyMetadata}
                        />}
                        {!simple && <Item
                            title={t('sessionInfo.copyMetadata') + '\n& Client Logs'}
                            icon={<Ionicons name="document-text-outline" size={29} color="#007AFF" />}
                            onPress={handleCopyMetadataAndLogs}
                        />}
                    </ItemGroup>
                )}

                {/* Agent State */}
                {session.agentState && session.metadata?.client?.id !== 'rig' && (
                    <ItemGroup title={t('sessionInfo.agentState')}>
                        <Item
                            title={t('sessionInfo.controlledByUser')}
                            detail={session.agentState.controlledByUser ? t('common.yes') : t('common.no')}
                            icon={<Ionicons name="person-outline" size={29} color="#FF9500" />}
                            showChevron={false}
                        />
                        {session.agentState.requests && Object.keys(session.agentState.requests).length > 0 && (
                            <Item
                                title={t('sessionInfo.pendingRequests')}
                                detail={Object.keys(session.agentState.requests).length.toString()}
                                icon={<Ionicons name="hourglass-outline" size={29} color="#FF9500" />}
                                showChevron={false}
                            />
                        )}
                    </ItemGroup>
                )}

                {/* Activity */}
                <ItemGroup title={t('sessionInfo.activity')}>
                    <Item
                        title={t('sessionInfo.thinking')}
                        detail={session.thinking ? t('common.yes') : t('common.no')}
                        icon={<Ionicons name="bulb-outline" size={29} color={session.thinking ? "#FFCC00" : "#8E8E93"} />}
                        showChevron={false}
                    />
                    {session.thinking && (
                        <Item
                            title={t('sessionInfo.thinkingSince')}
                            subtitle={formatDate(session.thinkingAt)}
                            icon={<Ionicons name="timer-outline" size={29} color="#FFCC00" />}
                            showChevron={false}
                        />
                    )}
                    {(session.metadata?.activity?.subagents.running ?? 0) + (session.metadata?.activity?.subagents.queued ?? 0) > 0 && (
                        <Item
                            title="Subagents"
                            detail={`${session.metadata!.activity!.subagents.running} running · ${session.metadata!.activity!.subagents.queued} queued`}
                            icon={<Ionicons name="people-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />
                    )}
                    {(session.metadata?.activity?.workflows.running ?? 0) > 0 && (
                        <Item title="Workflows" detail={`${session.metadata!.activity!.workflows.running} running`} icon={<Ionicons name="git-network-outline" size={29} color="#5856D6" />} showChevron={false} />
                    )}
                    {(session.metadata?.activity?.processes.running ?? 0) > 0 && (
                        <Item title="Background processes" detail={`${session.metadata!.activity!.processes.running} running`} icon={<Ionicons name="terminal-outline" size={29} color="#5856D6" />} showChevron={false} />
                    )}
                    {(session.metadata?.activity?.tasks.pending ?? 0) + (session.metadata?.activity?.tasks.inProgress ?? 0) > 0 && (
                        <Item title="Tasks" detail={`${session.metadata!.activity!.tasks.inProgress} in progress · ${session.metadata!.activity!.tasks.pending} pending`} icon={<Ionicons name="checkbox-outline" size={29} color="#5856D6" />} showChevron={false} />
                    )}
                </ItemGroup>

                {/* Raw JSON (Dev Mode Only) */}
                {!simple && devModeEnabled && (
                    <ItemGroup title="Raw JSON (Dev Mode)">
                        {session.agentState && (
                            <>
                                <Item
                                    title="Agent State"
                                    icon={<Ionicons name="code-working-outline" size={29} color="#FF9500" />}
                                    showChevron={false}
                                />
                                <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                                    <CodeView 
                                        code={JSON.stringify(session.agentState, null, 2)}
                                        language="json"
                                    />
                                </View>
                            </>
                        )}
                        {session.metadata && (
                            <>
                                <Item
                                    title="Metadata"
                                    icon={<Ionicons name="information-circle-outline" size={29} color="#5856D6" />}
                                    showChevron={false}
                                />
                                <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                                    <CodeView 
                                        code={JSON.stringify(session.metadata, null, 2)}
                                        language="json"
                                    />
                                </View>
                            </>
                        )}
                        {sessionStatus && (
                            <>
                                <Item
                                    title="Session Status"
                                    icon={<Ionicons name="analytics-outline" size={29} color="#007AFF" />}
                                    showChevron={false}
                                />
                                <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                                    <CodeView 
                                        code={JSON.stringify({
                                            isConnected: sessionStatus.isConnected,
                                            statusText: sessionStatus.statusText,
                                            statusColor: sessionStatus.statusColor,
                                            statusDotColor: sessionStatus.statusDotColor,
                                            isPulsing: sessionStatus.isPulsing
                                        }, null, 2)}
                                        language="json"
                                    />
                                </View>
                            </>
                        )}
                        {/* Full Session Object */}
                        <Item
                            title="Full Session Object"
                            icon={<Ionicons name="document-text-outline" size={29} color="#34C759" />}
                            showChevron={false}
                        />
                        <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                            <CodeView 
                                code={JSON.stringify(session, null, 2)}
                                language="json"
                            />
                        </View>
                    </ItemGroup>
                )}
            </ItemList>
        </>
    );
}

export default React.memo(() => {
    const { theme } = useUnistyles();
    const { id } = useLocalSearchParams<{ id: string }>();
    const session = useSession(id);
    const isDataReady = useIsDataReady();
    const screenTitle = session
        ? getSessionName(session)
        : isDataReady
            ? t('errors.sessionDeleted')
            : '';
    const screenOptions = <Stack.Screen options={{ headerTitle: screenTitle, headerTitleAlign: 'center' }} />;

    // Handle three states: loading, deleted, and exists
    if (!isDataReady) {
        // Still loading data
        return (
            <>
                {screenOptions}
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.groupped.background }}>
                    <Ionicons name="hourglass-outline" size={48} color={theme.colors.textSecondary} />
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 17, marginTop: 16, ...Typography.default('semiBold') }}>{t('common.loading')}</Text>
                </View>
            </>
        );
    }

    if (!session) {
        // Session has been deleted or doesn't exist
        return (
            <>
                {screenOptions}
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.groupped.background }}>
                    <Ionicons name="trash-outline" size={48} color={theme.colors.textSecondary} />
                    <Text style={{ color: theme.colors.text, fontSize: 20, marginTop: 16, ...Typography.default('semiBold') }}>{t('errors.sessionDeleted')}</Text>
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 15, marginTop: 8, textAlign: 'center', paddingHorizontal: 32, ...Typography.default() }}>{t('errors.sessionDeletedDescription')}</Text>
                </View>
            </>
        );
    }

    return (
        <>
            {screenOptions}
            <SessionInfoContent session={session} />
        </>
    );
});

function CopyableItem({ title, subtitle, icon, copyText }: { title: string; subtitle: string; icon: React.ReactNode; copyText: string }) {
    const [copied, setCopied] = React.useState(false);
    return (
        <Item
            title={title}
            subtitle={subtitle}
            icon={icon}
            showChevron={false}
            rightElement={<Ionicons name={copied ? 'checkmark' : 'copy-outline'} size={18} color={copied ? '#30D158' : '#8E8E93'} />}
            onPress={async () => {
                await Clipboard.setStringAsync(copyText);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
            }}
        />
    );
}
