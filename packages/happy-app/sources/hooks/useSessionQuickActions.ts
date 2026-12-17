import * as React from 'react';
import { useHappyAction } from '@/hooks/useHappyAction';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { Modal } from '@/modal';
import {
    machineResumeSession,
    sessionSetAgentModes,
    sessionSleep,
    forkAndSpawn,
    type ForkSource,
} from '@/sync/ops';
import { storage, useLocalSetting, useMachine, useSetting, useSession } from '@/sync/storage';
import { Machine, Session } from '@/sync/storageTypes';
import { sync } from '@/sync/sync';
import { resolveMessageModeMeta, UnsupportedPermissionModeError } from '@/sync/messageMeta';
import { t } from '@/text';
import { HappyError } from '@/utils/errors';
import { copySessionMetadataToClipboard, copySessionMetadataAndLogsToClipboard } from '@/utils/copySessionMetadataToClipboard';
import { useSessionStatus } from '@/utils/sessionUtils';
import { isMachineOnline } from '@/utils/machineUtils';
import { getSessionForkSource } from '@/utils/sessionFork';
import { useRouter } from 'expo-router';
import { DuplicateSheet } from '@/components/DuplicateSheet';
import type { SessionActionShortcutId } from '@/keyboard/shortcuts';
import { isRigMetadata } from '@/sync/rig';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';
import { isSessionDormant } from '@/sync/sessionArchive';
import {
    formatSleepBlockReason,
    formatSleepPolicyReason,
    resolveSessionSleepAction,
    sessionSleepOperationStore,
    useSessionSleepOperation,
    type ResolvedSessionSleepAction,
} from '@/sync/sessionSleepAction';

export interface SessionActionItem {
    id: SessionActionShortcutId;
    label: string;
    subtitle?: string;
    icon: string;
    onPress: () => void;
    destructive?: boolean;
    disabled?: boolean;
}

interface UseSessionQuickActionsOptions {
    dotExecution?: boolean;
    dotTaskId?: string;
    dotSendRequestId?: string;
    /** Kept for compatibility; invoked only AFTER sleep succeeds with a real receipt. */
    onBeforeArchive?: () => void;
    onAfterArchive?: () => void;
    onAfterSleep?: () => void;
    onAfterWake?: () => void;
    onAfterDelete?: () => void;
    onAfterCopySessionMetadata?: () => void;
}

export type ResumeAvailability = {
    canResume: boolean;
    canShowResume: boolean;
    subtitle: string;
    message: string;
};

export function getResumeAvailability(
    session: Session,
    machine: Machine | null | undefined,
    isConnected: boolean,
): ResumeAvailability {
    if (readTestloopDotsMetadata(session.metadata) || isRigMetadata(session.metadata) || session.metadata?.capabilities?.resume === false) {
        return {
            canResume: false,
            canShowResume: false,
            subtitle: '',
            message: '',
        };
    }
    if (isConnected) {
        return {
            canResume: false,
            canShowResume: false,
            subtitle: '',
            message: '',
        };
    }

    const machineId = session.metadata?.machineId;
    if (!machineId) {
        const message = t('sessionInfo.resumeSessionMissingMachine');
        return {
            canResume: false,
            canShowResume: true,
            subtitle: message,
            message,
        };
    }

    const hasBackendResumeId = Boolean(
        session.metadata?.claudeSessionId ||
        session.metadata?.codexThreadId ||
        session.metadata?.agyConversationId ||
        session.metadata?.agyAcpSessionId ||
        session.metadata?.codebuddySessionId
    );
    if (!hasBackendResumeId) {
        const message = session.metadata?.flavor === 'codebuddy'
            ? 'CodeBuddy CLI did not supply a loadable session ID.'
            : t('sessionInfo.resumeSessionMissingBackendId');
        return {
            canResume: false,
            canShowResume: true,
            subtitle: message,
            message,
        };
    }

    if (!machine) {
        const message = t('sessionInfo.resumeSessionSameMachineOnly');
        return {
            canResume: false,
            canShowResume: true,
            subtitle: message,
            message,
        };
    }

    if (!isMachineOnline(machine)) {
        return {
            canResume: false,
            canShowResume: true,
            subtitle: t('sessionInfo.resumeSessionMachineOffline'),
            message: t('sessionInfo.resumeSessionMachineOffline'),
        };
    }

    if (machine.metadata?.resumeSupport?.rpcAvailable !== true) {
        return {
            canResume: false,
            canShowResume: false,
            subtitle: '',
            message: '',
        };
    }

    return {
        canResume: true,
        canShowResume: true,
        subtitle: t('session.wakeSubtitle'),
        message: t('session.wakeSubtitle'),
    };
}

export function useSessionQuickActions(
    session: Session,
    options: UseSessionQuickActionsOptions = {},
) {
    const {
        onAfterArchive,
        onAfterSleep,
        onAfterWake,
        onAfterCopySessionMetadata,
    } = options;
    const router = useRouter();
    const navigateToSession = useNavigateToSession();
    const sessionStatus = useSessionStatus(session);
    const machineId = session.metadata?.machineId ?? '';
    const machine = useMachine(machineId);
    const devModeEnabled = useLocalSetting('devModeEnabled');
    const continuationExperimentsEnabled = useSetting('expResumeSession');
    const { inFlight, lastError } = useSessionSleepOperation(session.id);

    const resumeAvailability = React.useMemo(
        () => getResumeAvailability(session, machine, sessionStatus.isConnected),
        [machine, session, sessionStatus.isConnected],
    );

    const sleepAction = React.useMemo<ResolvedSessionSleepAction>(
        () => resolveSessionSleepAction({
            session,
            machine,
            sessionState: sessionStatus.state,
            isConnected: sessionStatus.isConnected,
            inFlight,
            lastError,
            canWake: resumeAvailability.canResume,
            wakeUnavailableReason: resumeAvailability.message || undefined,
        }),
        [
            inFlight,
            lastError,
            machine,
            resumeAvailability.canResume,
            resumeAvailability.message,
            session,
            sessionStatus.isConnected,
            sessionStatus.state,
        ],
    );

    const forkSource = React.useMemo(() => getSessionForkSource(session), [
        session.id,
        session.metadata?.flavor,
        session.metadata?.machineId,
        session.metadata?.path,
        session.metadata?.claudeSessionId,
        session.metadata?.codexThreadId,
        session.metadata?.agyConversationId,
    ]);
    const canFork = Boolean(
        continuationExperimentsEnabled
        && !isRigMetadata(session.metadata)
        && forkSource
        && machine
        && isMachineOnline(machine)
    );

    const openDetails = React.useCallback(() => {
        router.push(`/session/${session.id}/info`);
    }, [router, session.id]);

    const copySessionMetadata = React.useCallback(() => {
        void (async () => {
            const copied = await copySessionMetadataToClipboard(session);
            if (copied) {
                onAfterCopySessionMetadata?.();
            }
        })();
    }, [onAfterCopySessionMetadata, session]);

    const copySessionMetadataAndLogs = React.useCallback(() => {
        void (async () => {
            const copied = await copySessionMetadataAndLogsToClipboard(session);
            if (copied) {
                onAfterCopySessionMetadata?.();
            }
        })();
    }, [onAfterCopySessionMetadata, session]);

    const [resumingSession, performResume] = useHappyAction(async () => {
        if (!resumeAvailability.canResume) {
            throw new HappyError(resumeAvailability.message || t('sessionInfo.resumeSessionMachineOffline'), false);
        }
        if (!machineId) {
            throw new HappyError(t('sessionInfo.resumeSessionMissingMachine'), false);
        }
        const opStore = sessionSleepOperationStore.getState();
        if (opStore.inFlight[session.id]) {
            return;
        }

        let modeMeta: ReturnType<typeof resolveMessageModeMeta>;
        try {
            modeMeta = resolveMessageModeMeta(session, storage.getState().settings);
        } catch (error) {
            if (error instanceof UnsupportedPermissionModeError) {
                throw new HappyError(error.message, false);
            }
            throw error;
        }

        opStore.setInFlight(session.id, 'waking');
        try {
            const result = await machineResumeSession({
                machineId,
                sessionId: session.id,
                model: options?.dotExecution || session.metadata?.automationTask || session.metadata?.happyTask || session.metadata?.happyTaskRestriction
                    ? undefined : modeMeta.model ?? undefined,
                permissionMode: modeMeta.permissionMode,
            });

            switch (result.type) {
                case 'success': {
                    opStore.setError(session.id, null);
                    await sync.refreshSessions();

                    if (session.permissionMode) {
                        sessionSetAgentModes(result.sessionId, { permissionMode: session.permissionMode });
                    }

                    onAfterWake?.();
                    navigateToSession(result.sessionId, options?.dotExecution ? {
                        dotExecution: true,
                        dotTaskId: options.dotTaskId,
                        dotSendRequestId: options.dotSendRequestId,
                    } : undefined);
                    return;
                }
                case 'requestToApproveDirectoryCreation':
                    throw new HappyError(t('sessionInfo.resumeSessionUnexpectedDirectoryPrompt'), false);
                case 'error':
                    throw new HappyError(result.errorMessage, false);
            }
        } finally {
            sessionSleepOperationStore.getState().setInFlight(session.id, null);
        }
    });

    const [sleepingSession, performSleep] = useHappyAction(async () => {
        const liveSession = storage.getState().sessions[session.id] ?? session;
        if (readTestloopDotsMetadata(liveSession.metadata)) {
            throw new HappyError('请在 Dots 工作台中管理此 Dot 或工作台。', false);
        }
        if (isSessionDormant(liveSession)) {
            return;
        }
        const opStore = sessionSleepOperationStore.getState();
        if (opStore.inFlight[session.id]) {
            return;
        }
        if (sleepAction.kind === 'sleep' && sleepAction.disabled) {
            throw new HappyError(sleepAction.reason || t('session.failedToSleepSession'), false);
        }

        opStore.setInFlight(session.id, 'sleeping');
        try {
            const receipt = await sessionSleep(session.id);
            if (!receipt.success) {
                const reasonText = receipt.block
                    ? formatSleepBlockReason(receipt.block, receipt.processBlock as any)
                    : receipt.reason && receipt.reason !== 'unknown' && receipt.reason !== 'unsupported'
                        ? formatSleepPolicyReason(receipt.reason)
                        : (receipt.message || t('session.failedToSleepSession'));
                sessionSleepOperationStore.getState().setError(session.id, {
                    message: reasonText,
                    block: receipt.block,
                    at: Date.now(),
                });
                throw new HappyError(reasonText, false);
            }
            sessionSleepOperationStore.getState().setError(session.id, null);
            await sync.refreshSessions();
            onAfterSleep?.();
            onAfterArchive?.();
        } finally {
            sessionSleepOperationStore.getState().setInFlight(session.id, null);
        }
    });

    const sleepSessionAction = React.useCallback(() => {
        performSleep();
    }, [performSleep]);

    const resumeSession = React.useCallback(() => {
        performResume();
    }, [performResume]);

    const [forking, performFork] = useHappyAction(async () => {
        if (!canFork || !forkSource) {
            throw new HappyError(t('session.forkErrorMissingMetadata'), false);
        }
        const result = await forkAndSpawn(forkSource as ForkSource);
        if (result.type !== 'success') {
            throw new HappyError(result.type === 'error' ? result.errorMessage : t('session.forkErrorGeneric'), false);
        }
        navigateToSession(result.sessionId);
    });

    const forkSession = React.useCallback(() => {
        performFork();
    }, [performFork]);

    const openDuplicateSheet = React.useCallback(() => {
        if (!canFork) return;
        Modal.show({
            component: DuplicateSheet,
            props: { sessionId: session.id },
        } as any);
    }, [canFork, session.id]);

    const canCopySessionMetadata = __DEV__ || devModeEnabled;

    const actionItems = React.useMemo<SessionActionItem[]>(() => {
        const items: SessionActionItem[] = [
            { id: 'details', icon: 'information-circle-outline', label: t('profile.details'), onPress: openDetails },
        ];

        if (canFork) {
            items.push({ id: 'fork', icon: 'git-branch-outline', label: t('session.forkAction'), onPress: forkSession });
            items.push({ id: 'duplicate', icon: 'time-outline', label: t('session.duplicateAction'), onPress: openDuplicateSheet });
        }

        if (canCopySessionMetadata) {
            items.push({ id: 'copy-metadata', icon: 'bug-outline', label: t('sessionInfo.copyMetadata'), onPress: copySessionMetadata });
            items.push({ id: 'copy-metadata-and-logs', icon: 'document-text-outline', label: t('sessionInfo.copyMetadata') + ' & Client Logs', onPress: copySessionMetadataAndLogs });
        }

        if (sleepAction.kind === 'wake') {
            items.push({
                id: 'wake',
                icon: sleepAction.icon,
                label: sleepAction.label,
                subtitle: sleepAction.reason,
                disabled: sleepAction.disabled,
                onPress: resumeSession,
            });
        } else if (sleepAction.kind === 'sleep') {
            items.push({
                id: 'sleep',
                icon: sleepAction.icon,
                label: sleepAction.label,
                subtitle: sleepAction.reason,
                disabled: sleepAction.disabled,
                onPress: sleepSessionAction,
            });
        }

        return items;
    }, [
        canCopySessionMetadata,
        canFork,
        copySessionMetadata,
        copySessionMetadataAndLogs,
        forkSession,
        openDetails,
        openDuplicateSheet,
        resumeSession,
        sleepAction,
        sleepSessionAction,
    ]);

    const showActionAlert = React.useCallback(() => {
        const hint = sleepAction.kind !== 'none' && sleepAction.reason ? sleepAction.reason : undefined;
        const buttons: Array<{ text: string; onPress?: () => void; style?: 'cancel' | 'destructive' | 'default' }> = actionItems.map(item => ({
            text: item.disabled && item.subtitle ? `${item.label}（${item.subtitle}）` : item.label,
            onPress: item.disabled
                ? () => {
                    if (item.subtitle) Modal.alert(item.label, item.subtitle);
                }
                : item.onPress,
            style: item.destructive ? 'destructive' as const : undefined,
        }));
        buttons.push({ text: t('common.cancel'), style: 'cancel' });
        Modal.alert(t('session.actionsTitle'), hint, buttons);
    }, [actionItems, sleepAction]);

    return {
        actionItems,
        showActionAlert,
        sleepAction,
        sleepSession: sleepSessionAction,
        sleepingSession: sleepingSession || inFlight === 'sleeping',
        // Legacy aliases kept for internal callers
        archiveSession: sleepSessionAction,
        archivingSession: sleepingSession || inFlight === 'sleeping',
        canArchive: sleepAction.kind === 'sleep' && !sleepAction.disabled,
        canCopySessionMetadata,
        canResume: resumeAvailability.canResume,
        canShowResume: resumeAvailability.canShowResume,
        canFork,
        copySessionMetadata,
        copySessionMetadataAndLogs,
        forkSession,
        forking,
        openDetails,
        openDuplicateSheet,
        resumeSession,
        resumeSessionSubtitle: resumeAvailability.subtitle,
        resumingSession: resumingSession || inFlight === 'waking',
    };
}

export const MISSING_SESSION: Session = Object.freeze({
    id: '',
    seq: 0,
    createdAt: 0,
    updatedAt: 0,
    active: false,
    activeAt: 0,
    metadata: null,
    metadataVersion: 0,
    agentState: null,
    agentStateVersion: 0,
    thinking: false,
    thinkingAt: 0,
    presence: 0,
});

export function useSessionActionAlert(sessionId: string, options: UseSessionQuickActionsOptions = {}) {
    const session = useSession(sessionId);
    const { showActionAlert } = useSessionQuickActions(session ?? MISSING_SESSION, options);
    return session ? showActionAlert : undefined;
}

/**
 * Unified swipe action for mobile session rows: manual sleep / retry sleep / wake session,
 * respecting execution-in-progress protection and never force-killing.
 */
export function useSessionSleepSwipeAction(sessionId: string) {
    const session = useSession(sessionId);
    const { sleepAction, sleepSession, resumeSession, sleepingSession, resumingSession } = useSessionQuickActions(session ?? MISSING_SESSION);
    const busy = sleepingSession || resumingSession;
    const onPress = React.useCallback(() => {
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
    return {
        sleepAction,
        busy,
        onPress,
    };
}

export function useSessionArchiveAction(sessionId: string) {
    const session = useSession(sessionId);
    const { sleepSession, sleepingSession } = useSessionQuickActions(session ?? MISSING_SESSION);
    return { archiveSession: sleepSession, archivingSession: sleepingSession };
}
