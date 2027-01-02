import * as React from 'react';
import { useHappyAction } from '@/hooks/useHappyAction';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { Modal } from '@/modal';
import {
    machineManualSleepSession,
    machineResumeSession,
    sessionDeactivateOnly,
    sessionSetAgentModes,
    sessionSleep,
    sessionUpdateManualSleepMetadata,
    forkAndSpawn,
    type ForkSource,
} from '@/sync/ops';
import { storage, useLocalSetting, useMachine, useSetting, useSession } from '@/sync/storage';
import { Machine, Session } from '@/sync/storageTypes';
import { sync } from '@/sync/sync';
import { resolveMessageModeMeta, UnsupportedPermissionModeError } from '@/sync/messageMeta';
import { getCurrentLanguage, t } from '@/text';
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
import { isSessionDormant, isSleepingSession } from '@/sync/sessionArchive';
import {
    assessClientManualSleepRisk,
    assessRuntimeManualSleepRisk,
    hasNativeResumeCheckpoint,
    resolveSessionSleepAction,
    sessionSleepOperationStore,
    useSessionSleepOperation,
    type ManualSleepRisk,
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
    willStartFreshContext: boolean;
    subtitle: string;
    message: string;
};

const WAKEABLE_FLAVORS = new Set(['claude', 'codex', 'agy', 'codebuddy', 'gemini', 'openclaw']);
const RPC_METHOD_UNAVAILABLE_PATTERN = /\b(?:RPC method not available|Method not found)\b/i;

export function formatResumeSessionErrorMessage(
    errorMessage: string | undefined,
    machine: Machine | null | undefined,
): string {
    const raw = (errorMessage ?? '').trim();
    if (!raw) {
        return t('sessionInfo.resumeSessionFailed');
    }
    if (!RPC_METHOD_UNAVAILABLE_PATTERN.test(raw)) {
        return raw;
    }
    if (!machine) {
        return t('sessionInfo.resumeSessionSameMachineOnly');
    }
    if (!isMachineOnline(machine)) {
        return t('sessionInfo.resumeSessionMachineOffline');
    }
    return t('sessionInfo.resumeSessionRpcUnavailable');
}

export function getResumeAvailability(
    session: Session,
    machine: Machine | null | undefined,
    isConnected: boolean,
): ResumeAvailability {
    if (readTestloopDotsMetadata(session.metadata) || isRigMetadata(session.metadata) || session.metadata?.capabilities?.resume === false) {
        return {
            canResume: false,
            canShowResume: false,
            willStartFreshContext: false,
            subtitle: '',
            message: '',
        };
    }
    if (isConnected) {
        return {
            canResume: false,
            canShowResume: false,
            willStartFreshContext: false,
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
            willStartFreshContext: false,
            subtitle: message,
            message,
        };
    }

    const hasBackendResumeId = hasNativeResumeCheckpoint(session.metadata);
    const flavor = session.metadata?.flavor ?? 'claude';
    const supportsFreshContextWake = Boolean(
        session.metadata?.path
        && session.metadata?.sleep?.manual === true
        && (WAKEABLE_FLAVORS.has(flavor) || Boolean(session.metadata?.flavor)),
    );
    if (!hasBackendResumeId && !supportsFreshContextWake) {
        const message = session.metadata?.flavor === 'codebuddy'
            ? 'CodeBuddy CLI did not supply a loadable session ID.'
            : t('sessionInfo.resumeSessionMissingBackendId');
        return {
            canResume: false,
            canShowResume: true,
            willStartFreshContext: false,
            subtitle: message,
            message,
        };
    }

    if (!machine) {
        const message = t('sessionInfo.resumeSessionSameMachineOnly');
        return {
            canResume: false,
            canShowResume: true,
            willStartFreshContext: false,
            subtitle: message,
            message,
        };
    }

    if (!isMachineOnline(machine)) {
        return {
            canResume: false,
            canShowResume: true,
            willStartFreshContext: false,
            subtitle: t('sessionInfo.resumeSessionMachineOffline'),
            message: t('sessionInfo.resumeSessionMachineOffline'),
        };
    }

    if (machine.metadata?.resumeSupport?.rpcAvailable !== true) {
        return {
            canResume: false,
            canShowResume: false,
            willStartFreshContext: false,
            subtitle: '',
            message: '',
        };
    }

    const willStartFreshContext = !hasBackendResumeId || session.metadata?.sleep?.nativeContinuity === 'fresh-context';
    const language = getCurrentLanguage();
    const zh = language === 'zh-Hans' || language === 'zh-Hant';
    const subtitle = willStartFreshContext
        ? (zh ? '在原会话与原目录开启新原生上下文继续对话' : 'Wake in original directory with a fresh native context')
        : t('session.wakeSubtitle');

    return {
        canResume: true,
        canShowResume: true,
        willStartFreshContext,
        subtitle,
        message: subtitle,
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
            willStartFreshContext: resumeAvailability.willStartFreshContext,
        }),
        [
            inFlight,
            lastError,
            machine,
            resumeAvailability.canResume,
            resumeAvailability.message,
            resumeAvailability.willStartFreshContext,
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
                case 'error': {
                    const latestMachine = storage.getState().machines[machineId];
                    throw new HappyError(formatResumeSessionErrorMessage(result.errorMessage, latestMachine), false);
                }
            }
        } finally {
            sessionSleepOperationStore.getState().setInFlight(session.id, null);
        }
    });

    const executeConfirmedManualSleep = React.useCallback(async (
        liveSession: Session,
        risk: ManualSleepRisk,
    ) => {
        const opStore = sessionSleepOperationStore.getState();
        if (opStore.inFlight[liveSession.id]) {
            return;
        }
        opStore.setInFlight(liveSession.id, 'sleeping');
        try {
            const liveMachineId = liveSession.metadata?.machineId ?? machineId;
            const liveMachine = liveMachineId ? storage.getState().machines[liveMachineId] ?? machine : machine;
            const machineOnline = Boolean(liveMachineId && liveMachine && isMachineOnline(liveMachine));
            const sleepingAt = Date.now();
            const nativeContinuity = risk.noNativeCheckpoint ? 'fresh-context' as const : 'native' as const;

            // 1. Persist manual sleep intent on Relay first so reloads and
            //    workers immediately honor the user's decision.
            await sessionUpdateManualSleepMetadata(liveSession.id, {
                sleepingAt,
                releaseState: machineOnline ? 'releasing' : 'pending-offline',
                nativeContinuity,
                interrupted: risk.interrupted,
            });

            // 2. Bounded host resource release.
            let finalReleaseState: 'released' | 'releasing' | 'pending-offline' | 'failed' = machineOnline ? 'releasing' : 'pending-offline';
            let releaseError: string | undefined;

            if (!machineOnline) {
                await sessionDeactivateOnly(liveSession.id).catch(() => {});
            } else {
                // Cooperative forced manual sleep first if the runner is online:
                // cleanly interrupts active turns and flushes state before exit.
                let cooperativeSlept = false;
                if (liveSession.active) {
                    const cooperativeReceipt = await sessionSleep(liveSession.id, {
                        force: true,
                        interrupted: risk.interrupted,
                        timeoutMs: 4_000,
                    }).catch(() => undefined);
                    cooperativeSlept = Boolean(cooperativeReceipt?.success);
                }

                // Verify or enforce bounded process exit through the host daemon.
                const daemonResult = await machineManualSleepSession(liveMachineId, liveSession.id);
                finalReleaseState = daemonResult.releaseState;
                if (finalReleaseState !== 'released' && daemonResult.message) {
                    releaseError = daemonResult.message;
                }

                await sessionUpdateManualSleepMetadata(liveSession.id, {
                    sleepingAt,
                    releaseState: finalReleaseState,
                    nativeContinuity,
                    interrupted: risk.interrupted,
                    releaseError,
                }).catch(() => {});

                // Only call deactivate-only when cooperative sleep did not already emit
                // a wakeable `session-end(sleeping=true)` on Relay; otherwise archive's
                // non-wakeable presence fence would suppress heartbeats on immediate wake.
                if (finalReleaseState === 'released' && !cooperativeSlept) {
                    await sessionDeactivateOnly(liveSession.id).catch(() => {});
                }
            }

            sessionSleepOperationStore.getState().setError(liveSession.id, null);
            await sync.refreshSessions();
            onAfterSleep?.();
            onAfterArchive?.();
        } finally {
            sessionSleepOperationStore.getState().setInFlight(liveSession.id, null);
        }
    }, [machine, machineId, onAfterArchive, onAfterSleep]);

    const [retryingRelease, performRetrySleepRelease] = useHappyAction(async () => {
        const liveSession = storage.getState().sessions[session.id] ?? session;
        if (!isSleepingSession(liveSession.metadata)) return;
        const liveMachineId = liveSession.metadata?.machineId ?? machineId;
        const liveMachine = liveMachineId ? storage.getState().machines[liveMachineId] ?? machine : machine;
        const language = getCurrentLanguage();
        const zh = language === 'zh-Hans' || language === 'zh-Hant';
        if (!liveMachineId || !liveMachine || !isMachineOnline(liveMachine)) {
            throw new HappyError(
                zh ? '宿主机仍离线，请待宿主机恢复在线后再重试释放进程。' : 'Host machine is still offline; retry once it reconnects.',
                false,
            );
        }
        const opStore = sessionSleepOperationStore.getState();
        if (opStore.inFlight[liveSession.id]) return;
        opStore.setInFlight(liveSession.id, 'sleeping');
        try {
            const result = await machineManualSleepSession(liveMachineId, liveSession.id);
            await sessionUpdateManualSleepMetadata(liveSession.id, {
                sleepingAt: liveSession.metadata?.sleep?.sleepingAt,
                releaseState: result.releaseState,
                nativeContinuity: liveSession.metadata?.sleep?.nativeContinuity,
                interrupted: liveSession.metadata?.sleep?.interrupted,
                releaseError: result.releaseState === 'released' ? undefined : result.message,
            });
            if (result.releaseState === 'released') {
                await sessionDeactivateOnly(liveSession.id).catch(() => {});
            }
            await sync.refreshSessions();
            if (result.releaseState !== 'released') {
                throw new HappyError(result.message || (zh ? '进程尚未完全退出，请稍后再试。' : 'Process has not exited yet; try again shortly.'), false);
            }
        } finally {
            sessionSleepOperationStore.getState().setInFlight(liveSession.id, null);
        }
    });

    const [sleepingSession, performSleep] = useHappyAction(async () => {
        const liveSession = storage.getState().sessions[session.id] ?? session;
        if (readTestloopDotsMetadata(liveSession.metadata)) {
            throw new HappyError('Dots 工作台和助理的会话历史受保护。', false);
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

        const language = getCurrentLanguage();
        const zh = language === 'zh-Hans' || language === 'zh-Hant';
        const confirmTitle = zh ? '确认手动休眠' : 'Confirm sleep';
        const confirmText = zh ? '确认休眠' : 'Sleep now';

        const liveMachineId = liveSession.metadata?.machineId ?? machineId;
        const liveMachine = liveMachineId ? storage.getState().machines[liveMachineId] ?? machine : machine;
        const clientRisk = assessClientManualSleepRisk({
            session: liveSession,
            machine: liveMachine,
            sessionState: sessionStatus.state,
        });

        if (clientRisk) {
            const confirmed = await Modal.confirm(confirmTitle, clientRisk.confirmMessage, {
                cancelText: t('common.cancel'),
                confirmText,
                destructive: clientRisk.destructive,
            });
            if (!confirmed) {
                return;
            }
            await executeConfirmedManualSleep(liveSession, clientRisk);
            return;
        }

        // Fast 1-click safe sleep when no client-known risks exist.
        opStore.setInFlight(liveSession.id, 'sleeping');
        let receipt;
        try {
            receipt = await sessionSleep(liveSession.id, { timeoutMs: 6_000 });
            if (receipt.success) {
                sessionSleepOperationStore.getState().setError(liveSession.id, null);
                await sync.refreshSessions();
                onAfterSleep?.();
                onAfterArchive?.();
                return;
            }
        } finally {
            sessionSleepOperationStore.getState().setInFlight(liveSession.id, null);
        }

        // Safe sleep returned a runtime blocker: ask ONCE with actual consequences,
        // never show a dead-end error modal with only OK.
        const latestSession = storage.getState().sessions[liveSession.id] ?? liveSession;
        if (isSessionDormant(latestSession)) {
            return;
        }
        const machineOffline = Boolean(liveMachine && !isMachineOnline(liveMachine));
        const runtimeRisk = assessRuntimeManualSleepRisk(latestSession, receipt, machineOffline);
        const confirmed = await Modal.confirm(confirmTitle, runtimeRisk.confirmMessage, {
            cancelText: t('common.cancel'),
            confirmText,
            destructive: runtimeRisk.destructive,
        });
        if (!confirmed) {
            return;
        }
        await executeConfirmedManualSleep(latestSession, runtimeRisk);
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

    const retrySleepRelease = React.useCallback(() => {
        performRetrySleepRelease();
    }, [performRetrySleepRelease]);

    return {
        actionItems,
        showActionAlert,
        sleepAction,
        sleepSession: sleepSessionAction,
        sleepingSession: sleepingSession || inFlight === 'sleeping',
        retrySleepRelease,
        retryingRelease,
        // Legacy aliases kept for internal callers
        archiveSession: sleepSessionAction,
        archivingSession: sleepingSession || inFlight === 'sleeping',
        canArchive: sleepAction.kind === 'sleep' && !sleepAction.disabled,
        canCopySessionMetadata,
        canResume: resumeAvailability.canResume,
        canShowResume: resumeAvailability.canShowResume,
        willStartFreshContext: resumeAvailability.willStartFreshContext,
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
