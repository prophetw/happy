import * as React from 'react';
import {
    effortDisplayName,
    getAvailablePermissionModes,
    getEffortLevelsForModel,
    getRigCurrentModelOptionKey,
    resolveAgentModelCatalog,
    resolveCurrentOption,
    type EffortLevel,
} from '@/components/modelModeOptions';
import type { ModelMode, PermissionMode } from '@/components/PermissionModeSelector';
import { resolveAgentDefaultConfig, retireModelMode } from '@/sync/agentDefaults';
import { getRigReasoningSelection, isRigMetadata } from '@/sync/rig';
import { useMachine, useSetting } from '@/sync/storage';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';
import type { Session } from '@/sync/storageTypes';
import { t } from '@/text';

export interface ComposerModes {
    availableModes: PermissionMode[];
    permissionMode: PermissionMode | null;
    availableModels: ModelMode[];
    modelMode: ModelMode | null;
    availableEffortLevels: EffortLevel[];
    effortLevel: EffortLevel | null;
    running: { model: string | null; effort: string | null; effortUnsupported?: boolean } | null;
}

/**
 * What the composer's permission, model and effort chips show for a session.
 *
 * A pick can be recorded in three places — on the session, in the agent's own
 * metadata, or nowhere at all, leaving the account default to stand for it —
 * and the order they are consulted in is the difference between showing what
 * the agent will actually do and showing a guess. That order lives here so the
 * chat and the chat that has not started yet cannot drift apart.
 *
 * A null session is one that does not exist yet: every option falls back to the
 * defaults, which is exactly what a new chat starts with. `established` marks a
 * chat that already exists, whose running configuration has to be reported as
 * it is rather than replaced by those defaults.
 */
export function useComposerModes(
    session: Session | null | undefined,
    options?: { established?: boolean; dotExecution?: boolean },
): ComposerModes {
    const metadata = session?.metadata;
    const machine = useMachine(metadata?.machineId ?? '');
    const flavor = metadata?.flavor;
    const cliVersion = metadata?.version;
    const isRig = isRigMetadata(metadata);
    const isUnboundDot = readTestloopDotsMetadata(metadata)?.kind === 'dot' && !metadata?.hostedDotSettings;
    const isClaude = !flavor || flavor === 'claude';
    const isAgyAcp = flavor === 'agy' && (metadata?.agyEngine === 'acp' || !!metadata?.agyAcpSessionId);
    const effortUnsupported = isAgyAcp && metadata?.thoughtLevels?.length === 0;
    const showExecution = options?.established === true && !isRig && !!metadata && (
        options.dotExecution || metadata.automationTask === true || !!metadata.happyTask || !!metadata.happyTaskRestriction || flavor === 'codebuddy'
    );
    const reportedModel = showExecution && metadata?.currentModelCode !== 'default' ? metadata?.currentModelCode : undefined;
    const reportedEffort = showExecution && metadata?.currentThoughtLevelCode !== 'default' ? metadata?.currentThoughtLevelCode : undefined;
    const reportedPermissionMode: string | undefined = showExecution
        ? (flavor === 'agy' && typeof metadata?.agyAcpPermissionMode === 'string' && metadata.agyAcpPermissionMode
            ? metadata.agyAcpPermissionMode
            : flavor === 'agy' && metadata?.dangerouslySkipPermissions
                ? 'bypassPermissions'
                : (typeof metadata?.currentOperatingModeCode === 'string' ? metadata.currentOperatingModeCode : undefined)
                    ?? (metadata?.happyTaskRestriction ? 'read-only' : undefined)
                    ?? (metadata?.dangerouslySkipPermissions
                        ? (flavor === 'codex' ? 'yolo' : 'bypassPermissions')
                        : undefined))
        : undefined;
    const agentDefaultOverrides = useSetting('agentDefaultOverrides');
    const effectiveAgentDefaults = React.useMemo(() => (
        resolveAgentDefaultConfig(agentDefaultOverrides, flavor, cliVersion)
    ), [agentDefaultOverrides, cliVersion, flavor]);

    // A session picked on a since-retired row (`claude-opus-5[1m]`) shows the
    // row that runs the same model. The key itself is left alone, so the
    // session keeps sending exactly what it was started with.
    const stagedModel = isRig ? session?.modelMode : retireModelMode(flavor, session?.modelMode);
    const sessionModelMode = isAgyAcp && stagedModel
        ? metadata?.models?.find(model => model.value === stagedModel)?.code ?? stagedModel
        : stagedModel;
    // The model an existing Agy session is actually running. The daemon, the
    // terminal and automation workers all launch Agy with their own `--model`,
    // and the runner reports it here; it is evidence, not a default.
    const establishedAgyModel = flavor === 'agy' && options?.established === true
        ? metadata?.currentModelCode
        : undefined;
    const availableModels = React.useMemo(() => (
        resolveAgentModelCatalog({
            flavor,
            translate: t,
            machineMetadata: machine?.metadata,
            sessionMetadata: metadata,
            configuredModelKey: sessionModelMode ?? (showExecution ? reportedModel : establishedAgyModel ?? (isRig ? null : effectiveAgentDefaults.modelMode)),
            includeSession: true,
        }).models
    ), [flavor, metadata, sessionModelMode, reportedModel, showExecution, establishedAgyModel, effectiveAgentDefaults.modelMode, isRig, machine?.metadata]);
    const availableModes = React.useMemo(() => (
        getAvailablePermissionModes(flavor, metadata, t, session?.permissionMode ?? reportedPermissionMode)
    ), [flavor, metadata, session?.permissionMode, reportedPermissionMode]);

    const permissionMode = React.useMemo<PermissionMode | null>(() => {
        if (showExecution) {
            return resolveCurrentOption(availableModes, [
                session?.permissionMode,
                reportedPermissionMode,
            ]);
        }
        return resolveCurrentOption(availableModes, [
            session?.permissionMode,
            ...(isRig ? [
                metadata?.currentOperatingModeCode,
                metadata?.permissionMode,
                metadata?.session?.permissionMode,
            ] : [
                flavor === 'agy' && options?.established === true && metadata?.dangerouslySkipPermissions
                    ? 'bypassPermissions' : undefined,
                effectiveAgentDefaults.permissionMode,
                metadata?.currentOperatingModeCode,
            ]),
        ]);
    }, [availableModes, showExecution, session?.permissionMode, reportedPermissionMode, effectiveAgentDefaults.permissionMode, metadata?.currentOperatingModeCode, metadata?.permissionMode, metadata?.session?.permissionMode,
        metadata?.dangerouslySkipPermissions, flavor, options?.established, isRig]);

    // Agents whose sessions can be launched outside this app report the model
    // they are actually running in `metadata.currentModelCode`. An Agy session
    // started by the daemon / automation carries its own `--model`, so the
    // account default must not mask that running model in the composer — it
    // only stands in while the session has not reported one. An established
    // session that never reported a model has an unknown model, not the account
    // default: show no model rather than claiming the default as fact.
    const showsRunningModel = isClaude || flavor === 'agy';
    const runningModelLabel = reportedModel
        ? availableModels.find(model => model.key === reportedModel)?.name ?? reportedModel
        : null;
    const modelMode = React.useMemo<ModelMode | null>(() => {
        if (isUnboundDot) {
            const key = metadata?.currentModelCode && metadata.currentModelCode !== 'default'
                ? metadata.currentModelCode
                : null;
            return key ? resolveCurrentOption(availableModels, [key]) ?? { key, name: key } : null;
        }
        if (showExecution) {
            const key = sessionModelMode ?? reportedModel;
            return key ? resolveCurrentOption(availableModels, [key]) ?? { key, name: key } : null;
        }
        if (flavor === 'agy' && options?.established === true
            && !sessionModelMode && !metadata?.currentModelCode) {
            return null;
        }
        return resolveCurrentOption(availableModels, [
            sessionModelMode,
            isRig ? getRigCurrentModelOptionKey(metadata)
                : showsRunningModel ? metadata?.currentModelCode : effectiveAgentDefaults.modelMode,
            isRig ? undefined
                : showsRunningModel ? effectiveAgentDefaults.modelMode : metadata?.currentModelCode,
        ]);
    }, [availableModels, sessionModelMode, effectiveAgentDefaults.modelMode, metadata, isRig, isUnboundDot, showsRunningModel, flavor, options?.established, showExecution, reportedModel]);

    const modelKey = modelMode?.key ?? 'default';
    const availableEffortLevels = React.useMemo<EffortLevel[]>(() => (
        isUnboundDot ? [] : getEffortLevelsForModel(flavor, modelKey, metadata, machine?.metadata)
    ), [flavor, isUnboundDot, modelKey, metadata, machine?.metadata]);
    const savedEffort = session?.effortLevel;
    const effortLevel = React.useMemo<EffortLevel | null>(() => {
        if (isUnboundDot) {
            const key = savedEffort ?? (metadata?.currentThoughtLevelCode && metadata.currentThoughtLevelCode !== 'default'
                ? metadata.currentThoughtLevelCode
                : undefined);
            return key ? { key, name: effortDisplayName(key) } : null;
        }
        if (isAgyAcp) {
            return resolveCurrentOption(availableEffortLevels, [savedEffort, metadata?.currentThoughtLevelCode]);
        }
        if (showExecution) {
            const key = savedEffort ?? (modelKey === reportedModel ? reportedEffort : undefined);
            return key ? resolveCurrentOption(availableEffortLevels, [key]) ?? { key, name: effortDisplayName(key) } : null;
        }
        // Codex publishes its catalog after registering the session. Keep the
        // saved choice visible while the supported options are loading.
        if (!isRig && flavor === 'codex' && savedEffort && !availableEffortLevels.some(level => level.key === savedEffort)) {
            return { key: savedEffort, name: effortDisplayName(savedEffort) };
        }
        return resolveCurrentOption(availableEffortLevels, [
            savedEffort,
            isRig ? getRigReasoningSelection(metadata, modelKey)
                : flavor === 'codebuddy' ? metadata?.currentThoughtLevelCode : effectiveAgentDefaults.effortLevel,
        ]);
    }, [availableEffortLevels, savedEffort, effectiveAgentDefaults.effortLevel, metadata, modelKey, isRig, isUnboundDot, isAgyAcp, flavor, showExecution, reportedModel, reportedEffort]);

    return {
        availableModes,
        permissionMode,
        availableModels,
        modelMode,
        availableEffortLevels,
        effortLevel,
        running: showExecution ? {
            model: runningModelLabel,
            effort: !effortUnsupported && reportedEffort ? metadata?.thoughtLevels?.find(option => option.code === reportedEffort)?.value
                ?? effortDisplayName(reportedEffort) : null,
            ...(effortUnsupported ? { effortUnsupported: true } : {}),
        } : null,
    };
}
