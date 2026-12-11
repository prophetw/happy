import type { Session } from './storageTypes';
import type { Settings } from './settings';
import type { MessageMeta } from './typesMessageMeta';
import { resolveSessionState } from './sessionState';
import { getAgentDefaultOverride, resolveAgentDefaultConfig, retirePermissionMode } from './agentDefaults';
import { readTestloopDotsMetadata } from './testloopDots';
import { permissionModeSupportedByCli } from '@/components/modelModeOptions';
import type { PermissionModeKey } from '@/components/PermissionModeSelector';
import {
    getRigComposerMode,
    getRigCurrentModel,
    getRigModels,
    getRigReasoningLevels,
    getRigReasoningSelection,
    getRigSelectedModelKey,
    isRigMetadataV1,
    rigSendsMessageReceipts,
} from './rig';

export function resolveMessageDeliveryMeta(
    session: Pick<Session, 'metadata' | 'thinking' | 'agentState'>,
    isNewSession = false,
    hasPendingUserMessage = false,
): Pick<MessageMeta, 'expectsAcceptance' | 'queuedWhileBusy'> {
    if (!rigSendsMessageReceipts(session.metadata)) return {};
    const state = resolveSessionState({
        agentState: session.agentState,
        thinking: session.thinking,
        isOnline: true,
    });
    return {
        expectsAcceptance: true,
        // Startup is not a previous turn to wait for. Ignore connectivity here:
        // being offline alone does not mean another turn is occupying the agent.
        // A pending question is also ready for the user's answer, not a turn the
        // answer must wait behind. Permission requests still block new input.
        queuedWhileBusy: !isNewSession && (
            hasPendingUserMessage || state === 'thinking' || state === 'permission_required'
        ),
    };
}

export type MessageModeMeta = {
    permissionMode?: PermissionModeKey;
    model?: string | null;
    modelProviderId?: string;
    effort?: string | null;
    serviceTier?: string | null;
};

/**
 * The session or a saved default carries a permission mode the session's CLI
 * cannot parse. Thrown instead of substituting another mode: swapping in the
 * code default would silently change what the agent is allowed to do — for
 * Claude it would escalate a user who chose reviewed Auto into yolo. Callers
 * surface the message and do not send.
 */
export class UnsupportedPermissionModeError extends Error {
    readonly mode: string;
    readonly cliVersion: string;

    constructor(mode: string, cliVersion: string) {
        super(
            `This session's Happy CLI (v${cliVersion}) does not support the '${mode}' permission mode. `
            + 'Pick a different mode for this session, or update the Happy CLI on that machine.',
        );
        this.name = 'UnsupportedPermissionModeError';
        this.mode = mode;
        this.cliVersion = cliVersion;
        Object.setPrototypeOf(this, UnsupportedPermissionModeError.prototype);
    }
}

export function resolveMessageModeMeta(
    session: Pick<Session, 'permissionMode' | 'modelMode' | 'metadata' | 'effortLevel' | 'serviceTier'>,
    settings?: Pick<Settings, 'agentDefaultOverrides'>,
    options?: { isNewSession?: boolean; dotExecution?: boolean },
): MessageModeMeta {
    if (isRigMetadataV1(session.metadata)) {
        // The local mirror is the composer (draft, then lastMode); the
        // deprecated display fields are only the final fallback.
        const meta: MessageModeMeta = {};
        const composerMode = getRigComposerMode(session.metadata);
        const permissionMode = session.permissionMode
            ?? composerMode?.permissionMode
            ?? session.metadata?.currentOperatingModeCode
            ?? session.metadata?.permissionMode
            ?? session.metadata?.session?.permissionMode;
        if (permissionMode) meta.permissionMode = permissionMode;
        if (session.serviceTier !== undefined) meta.serviceTier = session.serviceTier;
        else if (composerMode) meta.serviceTier = composerMode.serviceTier;

        const selectedKey = session.modelMode ?? getRigSelectedModelKey(session.metadata);
        const selectedModel = getRigModels(session.metadata).find((model) => model.key === selectedKey)
            ?? (selectedKey === getRigSelectedModelKey(session.metadata) ? getRigCurrentModel(session.metadata) : null);
        if (selectedModel) {
            meta.model = selectedModel.id;
            meta.modelProviderId = selectedModel.providerId;
        } else if (selectedKey?.includes(':')) {
            const separator = selectedKey.indexOf(':');
            meta.modelProviderId = selectedKey.slice(0, separator);
            meta.model = selectedKey.slice(separator + 1);
        }

        const levels = getRigReasoningLevels(session.metadata, selectedKey);
        const localEffort = session.effortLevel;
        const effort = localEffort && levels.includes(localEffort)
            ? localEffort
            : getRigReasoningSelection(session.metadata, selectedKey);
        if (effort) meta.effort = effort;
        return meta;
    }

    const flavor = session.metadata?.flavor;
    const execution = options?.dotExecution || session.metadata?.automationTask || session.metadata?.happyTask || session.metadata?.happyTaskRestriction || flavor === 'codebuddy';
    // A Dot message carries the permission the host authenticates for the
    // dispatch. Only a real per-session pick may travel there: an ordinary
    // agent default is not a Dot dispatch choice and would shadow the saved
    // CodeBuddy dispatch default (the Worker applies it when no permission is
    // sent). Legacy clients keep sending their value, so the host still fails
    // closed for data it cannot classify.
    const dotSession = options?.dotExecution === true || readTestloopDotsMetadata(session.metadata)?.kind === 'dot';
    const agentOverrides = getAgentDefaultOverride(settings?.agentDefaultOverrides, flavor);
    const meta: MessageModeMeta = {};
    // The happy-cli version running this session. A mode key saved before the
    // session's CLI learned it (an old session's `auto`, or a global default of
    // `auto` applied to an old CLI) must not reach the wire: the old CLI's
    // schema rejects it and drops the whole message. It is refused here, not
    // mapped: substituting a mode would silently change permissions.
    const cliVersion = session.metadata?.version;
    const supported = (mode: PermissionModeKey | undefined) => {
        if (mode !== undefined && !permissionModeSupportedByCli(mode, cliVersion)) {
            throw new UnsupportedPermissionModeError(mode, cliVersion ?? 'unknown');
        }
        return mode;
    };

    if (flavor === 'codex' || flavor === 'agy') {
        const defaults = resolveAgentDefaultConfig(settings?.agentDefaultOverrides, flavor, cliVersion);
        const nativeAgySession = flavor === 'agy' && options?.isNewSession !== true
            && (session.metadata?.agyEngine === 'acp' || session.metadata?.agyEngine === 'stream-json'
                || session.metadata?.agyAcpSessionId || session.metadata?.agyConversationId);
        // An established AGY process owns its launch permissions. Sending the
        // account default here could restart ACP or make stream-json reject the input.
        // A Dot session likewise only carries an explicit session pick; its
        // ordinary agent default must not become the child dispatch's
        // authenticated permission.
        const mode = session.permissionMode ?? (nativeAgySession || dotSession ? undefined : defaults.permissionMode);
        if (mode !== undefined) {
            const retired = retirePermissionMode(mode);
            const normalized = flavor === 'codex' && retired === 'bypassPermissions' ? 'yolo' : retired;
            meta.permissionMode = supported(normalized);
        }

        if (flavor === 'agy') {
            // An Agy session can be launched by the daemon, the terminal or an
            // automation worker with a model that differs from the account
            // default, and the runner reports the model it is actually running
            // in `metadata.currentModelCode`. Re-sending the account default on
            // an ordinary message would silently re-model (and restart) that
            // session, so an existing session keeps its running model: send an
            // explicit pick if there is one, otherwise the reported model, and
            // nothing at all when neither is known. Only a new session's first
            // message is seeded from the account defaults.
            const isNewSession = options?.isNewSession === true;
            const runningModel = isNewSession || execution ? undefined : session.metadata?.currentModelCode;
            const modelMode = session.modelMode ?? runningModel
                ?? (isNewSession ? defaults.modelMode : undefined);
            if (modelMode !== undefined) {
                meta.model = modelMode === 'default' ? null : modelMode;
            }
            // A default effort must not be combined with an unknown running
            // model: only an explicit pick or a new session carries one.
            const effort = session.effortLevel ?? (isNewSession ? defaults.effortLevel : undefined);
            if (effort !== undefined) {
                meta.effort = effort;
            }
            return meta;
        }

        // Older Codex sessions may be running with launch choices unknown to
        // the app. A missing pick leaves that field in the CLI's control.
        const useDefaults = options?.isNewSession === true;
        const modelMode = session.modelMode ?? (useDefaults ? defaults.modelMode : undefined);
        if (modelMode !== undefined) {
            meta.model = modelMode === 'default' ? null : modelMode;
        }
        const effort = session.effortLevel ?? (useDefaults ? defaults.effortLevel : undefined);
        if (effort !== undefined) {
            meta.effort = effort;
        }
        return meta;
    }

    if (session.permissionMode !== null && session.permissionMode !== undefined) {
        // A session picked before a mode was retired still carries the old key,
        // and the CLI rejects the whole message envelope on an unknown one.
        meta.permissionMode = supported(retirePermissionMode(session.permissionMode, flavor));
    } else if (!dotSession && agentOverrides.permissionMode !== undefined) {
        // Ordinary sessions still seed their first move from the agent default.
        // Dot messages omit it: the dispatch default belongs to the Worker and
        // an inherited agent default must not bind the child task.
        meta.permissionMode = supported(agentOverrides.permissionMode);
    }

    // Saved model defaults seed new sessions. Without an explicit session pick,
    // omit the override so the CLI keeps its current model on ordinary sends.
    const modelMode = session.modelMode ?? (options?.isNewSession === true ? agentOverrides.modelMode : undefined);
    if (modelMode !== undefined) {
        meta.model = modelMode === 'default' ? null : modelMode;
    }

    const effort = session.effortLevel ?? (!execution || options?.isNewSession ? agentOverrides.effortLevel : undefined);
    if (effort !== undefined) {
        meta.effort = effort;
    }

    return meta;
}
