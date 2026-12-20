import type { MachineMetadata, Metadata } from '@/sync/storageTypes';
import { getMachineDshModelCatalog } from '@/sync/dshModelCatalog';
import { hackModes } from '@/sync/modeHacks';
import { sortPermissionModes } from '@/utils/permissionModeLabels';
import { sortRigModelsForPicker } from '@/utils/rigModelPickerOrder';
import { compareVersionsWithPrerelease, isWellFormedVersion } from '@/utils/versionUtils';
import { CLI_VERSION_WITH_AUTO, getCodeAgentDefaults, normalizeAgentKey, retireModelMode } from '@/sync/agentDefaults';
export { CLI_VERSION_WITH_AUTO } from '@/sync/agentDefaults';
import {
    getRigCurrentModel,
    getRigModels,
    getRigReasoningLevels,
    getRigSelectedModelKey,
    isRigMetadataV1,
} from '@/sync/rig';

export type ModeOption = {
    key: string;
    name: string;
    description?: string | null;
    semanticKind?: string | null;
    disabled?: boolean;
    // The happy-cli version that first parses this mode. Untagged modes are
    // offered to every CLI; tagged ones are hidden from CLIs known to be older
    // (see filterPermissionModesForCli).
    sinceCliVersion?: string;
};

export type PermissionMode = ModeOption;
export type ModelMode = ModeOption & {
    modelId?: string;
    providerId?: string;
    providerName?: string;
    providerKind?: string;
    contextWindow?: number;
    serviceTiers?: string[];
    thinkingLevels?: string[];
    defaultThinkingLevel?: string | null;
    unavailable?: boolean;
};

export type ModelModeProviderGroup = {
    key: string;
    title: string | null;
    models: ModelMode[];
};

/**
 * Group models without sorting them. Provider groups keep the order in which
 * the backend first publishes each provider, and rows keep their wire order.
 */
export function groupModelModesByProvider(models: readonly ModelMode[]): ModelModeProviderGroup[] {
    const groups = new Map<string, ModelModeProviderGroup>();
    for (const model of models) {
        const providerId = model.providerId?.trim() || null;
        const key = providerId ?? '__models__';
        let group = groups.get(key);
        if (!group) {
            group = {
                key,
                title: model.providerName?.trim() || providerId,
                models: [],
            };
            groups.set(key, group);
        }
        group.models.push(model);
    }
    return [...groups.values()];
}

export type EffortLevel = ModeOption;
export type PermissionModeKey = string;
export type ModelModeKey = string;

export type AgentFlavor = 'claude' | 'codex' | 'gemini' | string | null | undefined;

type Translate = (key: any) => string;

type MetadataOption = {
    code: string;
    value: string;
    description?: string | null;
    thinkingLevels?: string[];
    defaultThinkingLevel?: string | null;
};

const GEMINI_MODEL_FALLBACKS: ModelMode[] = [
    { key: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro', description: 'latest & most capable' },
    { key: 'gemini-3-flash-preview', name: 'Gemini 3 Flash', description: 'latest & fast' },
    { key: 'gemini-3.1-flash-lite-preview', name: 'Gemini 3.1 Flash Lite', description: 'latest & fastest' },
    { key: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', description: 'most capable' },
    { key: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', description: 'fast & efficient' },
    { key: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite', description: 'fastest' },
];

export function mapMetadataOptions(options?: MetadataOption[] | null): ModelMode[] {
    if (!options || options.length === 0) {
        return [];
    }

    return options.map((option) => ({
        key: option.code,
        name: option.value,
        description: option.description ?? null,
        ...(option.thinkingLevels ? { thinkingLevels: option.thinkingLevels } : {}),
        ...(option.defaultThinkingLevel != null ? { defaultThinkingLevel: option.defaultThinkingLevel } : {}),
    }));
}

// Mode names are deliberately untranslated single words, because the composer
// chip that shows the current mode has room for one word — see
// permissionModeLabels.ts. They are Happy's own vocabulary, not a quote of each
// CLI's: Claude's UI calls our `default` "Manual". Every list below is ordered
// by that file's ranking so the modes line up across harnesses, with one
// documented exception at agy.

// Auto leads because it is the everyday mode: the harness reviews its own calls
// and stops only when it actually wants a human. Claude ships it in the Agent
// SDK's PermissionMode union, and it is carried end to end — the CLI's
// PermissionMode type, MessageMetaSchema, and the SDK adapter's QueryOptions.
// `dontAsk` stays absent: that one really is missing from MessageMetaSchema, so
// sending it fails UserMessageSchema.safeParse and drops the whole prompt.
export function getClaudePermissionModes(translate: Translate): PermissionMode[] {
    return [
        { key: 'auto', name: 'Auto', description: translate('agentInput.permissionMode.auto'), sinceCliVersion: CLI_VERSION_WITH_AUTO },
        { key: 'acceptEdits', name: 'Edits', description: translate('agentInput.permissionMode.acceptEdits') },
        { key: 'plan', name: 'Plan', description: translate('agentInput.permissionMode.plan') },
        { key: 'bypassPermissions', name: 'Yolo', description: translate('agentInput.permissionMode.bypassPermissions') },
        { key: 'default', name: 'Default', description: translate('agentInput.permissionMode.default') },
    ];
}

// Auto is Codex's own everyday preset, spelled `on-request` + workspace-write
// by resolveCodexExecutionPolicy: Codex runs what it can and asks when it wants
// more. `default` is Happy's stricter baseline — `untrusted` + workspace-write,
// which stops for anything off the trusted list — and is named Default because
// it is where you land having picked nothing. `safe-yolo` keeps the workspace
// sandbox but stops asking, so it is the one named for the sandbox.
export function getCodexPermissionModes(translate: Translate): PermissionMode[] {
    return [
        { key: 'auto', name: 'Auto', description: translate('agentInput.codexPermissionMode.autoDescription'), sinceCliVersion: CLI_VERSION_WITH_AUTO },
        { key: 'safe-yolo', name: 'Workspace', description: translate('agentInput.codexPermissionMode.safeYoloDescription') },
        { key: 'read-only', name: 'Read', description: translate('agentInput.codexPermissionMode.readOnlyDescription') },
        { key: 'yolo', name: 'Yolo', description: translate('agentInput.codexPermissionMode.yoloDescription') },
        { key: 'default', name: 'Default', description: translate('agentInput.codexPermissionMode.defaultDescription') },
    ];
}

// Only the keys runGemini actually honours (its validModes list). Gemini is
// retired from the harness picker, but existing sessions still open this menu,
// and the two modes that used to be here were both broken: `auto_edit` is not
// in MessageMetaSchema at all, so picking it dropped the entire message, and
// `plan` passed the schema only to be ignored by runGemini — which left the
// session on whatever it had before, up to and including yolo.
export function getGeminiPermissionModes(translate: Translate): PermissionMode[] {
    return [
        { key: 'yolo', name: 'Yolo', description: translate('agentInput.geminiPermissionMode.yolo') },
        { key: 'default', name: 'Default', description: translate('agentInput.geminiPermissionMode.default') },
    ];
}

// A gateway may accept none of Anthropic's public model IDs. Until the host
// publishes its configuration, only offer the ambient, no-override default.
export function getClaudeModelModes(catalog?: MachineMetadata['claudeModels'] | null): ModelMode[] {
    const options = mapMetadataOptions(catalog?.options).filter(model => model.key !== 'default');
    const currentName = options.find(model => model.key === catalog?.currentCode)?.name ?? catalog?.currentCode;
    return [
        { key: 'default', name: currentName || 'Default model', description: 'Claude Code default' },
        ...options,
    ];
}

// Display names for Claude models that left the list but can still be saved,
// so their saved row reads like the rest instead of as a raw model ID.
const UNLISTED_CLAUDE_MODEL_NAMES: Record<string, string> = {
    'claude-sonnet-5': 'Sonnet 5',
};

export function getCodexModelModes(catalog?: MachineMetadata['codexModels'] | null): ModelMode[] {
    if (catalog?.options.length) {
        return mapMetadataOptions(catalog.options).map(model => ({
            ...model, providerId: 'openai', providerName: 'OpenAI',
        }));
    }
    return [
        { key: 'gpt-6-astra', name: 'GPT-6 Astra', description: 'most capable', providerId: 'openai', providerName: 'OpenAI' },
        { key: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', description: null, providerId: 'openai', providerName: 'OpenAI' },
        { key: 'gpt-6-sol', name: 'GPT-6 Sol', description: null, providerId: 'openai', providerName: 'OpenAI' },
        { key: 'gpt-6-luna', name: 'GPT-6 Luna', description: null, providerId: 'openai', providerName: 'OpenAI' },
        { key: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', description: null, providerId: 'openai', providerName: 'OpenAI' },
        { key: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', description: null, providerId: 'openai', providerName: 'OpenAI' },
        { key: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', description: null, providerId: 'openai', providerName: 'OpenAI' },
    ];
}

/**
 * Appends the saved model when the list does not offer it, so a pick that left
 * the catalog still shows as itself instead of the picker landing on whatever
 * leads the list. For Claude that is a model that was retired from the picker
 * but still runs (Sonnet 5); a saved `[1m]` key is first mapped onto its row.
 */
export function includeConfiguredModel(
    flavor: AgentFlavor,
    models: ModelMode[],
    configuredModelKey: string | null | undefined,
): ModelMode[] {
    const isClaude = flavor !== 'rig' && normalizeAgentKey(flavor) === 'claude';
    const key = retireModelMode(flavor, configuredModelKey);
    if (
        (flavor !== 'codex' && flavor !== 'agy' && !isClaude)
        || !key
        || key === 'default'
        || models.some((model) => model.key === key)
    ) {
        return models;
    }
    return [
        ...models,
        {
            key,
            name: (isClaude ? UNLISTED_CLAUDE_MODEL_NAMES[key] : undefined) ?? key,
            description: flavor === 'codex' ? 'custom model' : 'saved model',
        },
    ];
}

export function getGeminiModelModes(): ModelMode[] {
    return GEMINI_MODEL_FALLBACKS;
}

// runOpenClaw never reads permissionMode, so neither of these changes what
// openclaw does. Both are kept so an existing session's saved mode still has a
// row to select, but the descriptions say plainly that the choice is inert.
export function getOpenClawPermissionModes(translate: Translate): PermissionMode[] {
    return [
        { key: 'bypassPermissions', name: 'Yolo', description: translate('agentInput.permissionMode.openclawInert') },
        { key: 'default', name: 'Default', description: translate('agentInput.permissionMode.openclawInert') },
    ];
}

// agy --print only distinguishes --sandbox (default) from --dangerously-skip-permissions,
// so only these two modes are offered. Default gets its own wording because agy
// --print is one-shot and cannot prompt: it never asks, it just runs under agy's
// own sandbox settings.
//
// The one place the shared ranking is deliberately ignored. Default sorts last
// everywhere else because it means "ask me about everything", the choice you
// make when none of the others fit. Here it means the opposite: it is agy's own
// launch default, the only sandboxed option, and the one agentDefaults picks.
// Ranking it below Yolo would put the escape hatch at the top of a two-item
// list and read as the recommendation.
export function getAgyPermissionModes(translate: Translate): PermissionMode[] {
    return [
        { key: 'default', name: 'Default', description: translate('agentInput.permissionMode.agyDefault') },
        { key: 'bypassPermissions', name: 'Yolo', description: translate('agentInput.permissionMode.bypassPermissions') },
    ];
}

// dsh's ACP profile has no mode selector: under its workspace-write preset
// every sensitive tool call is a permission request Happy forwards to the app,
// and "yolo" is enforced client side by runAcp answering those requests
// itself. Like agy, Default sorts first because it is the safe baseline, not
// the escape hatch.
export function getDshPermissionModes(translate: Translate): PermissionMode[] {
    return [
        { key: 'default', name: 'Default', description: translate('agentInput.permissionMode.dshDefault') },
        { key: 'bypassPermissions', name: 'Yolo', description: translate('agentInput.permissionMode.bypassPermissions') },
    ];
}

// Before the release tagged above the CLI's MessageMetaSchema rejected `auto`,
// and a rejected mode dropped the whole prompt — the same failure mode
// `dontAsk` had.

/**
 * True when the CLI at `cliVersion` parses this mode. An untagged mode is
 * supported everywhere. An absent version stays permissive: every happy-cli
 * reports its version in both session and machine metadata, so no version
 * means the client is not happy-cli (e.g. a pre-catalog Rig session). A
 * version that is present but unparseable hides tagged modes instead — a
 * mangled happy-cli version is more likely old than new.
 */
export function modeSupportedByCli(
    mode: Pick<ModeOption, 'sinceCliVersion'>,
    cliVersion: string | null | undefined,
): boolean {
    if (!mode.sinceCliVersion || !cliVersion) {
        return true;
    }
    if (!isWellFormedVersion(cliVersion)) {
        return false;
    }
    return compareVersionsWithPrerelease(cliVersion, mode.sinceCliVersion) >= 0;
}

// The version tags by mode key, for callers that hold a bare key rather than
// a ModeOption — the option lists below and the outbound-message path both
// read from here so the two can never disagree.
const PERMISSION_MODE_SINCE_CLI_VERSION: Record<string, string> = {
    auto: CLI_VERSION_WITH_AUTO,
};

/**
 * True when the CLI at `cliVersion` parses this mode key. The bare-key twin of
 * modeSupportedByCli, for callers that hold a saved key rather than a
 * ModeOption. Picker filtering alone does not cover those: an existing session
 * or a saved agent default can carry a mode the session's older CLI never
 * offered, and the send path must refuse it loudly rather than substitute a
 * different mode behind the user's back.
 */
export function permissionModeSupportedByCli(
    modeKey: string | null | undefined,
    cliVersion: string | null | undefined,
): boolean {
    if (!modeKey) {
        return true;
    }
    return modeSupportedByCli(
        { sinceCliVersion: PERMISSION_MODE_SINCE_CLI_VERSION[modeKey] },
        cliVersion,
    );
}

/**
 * Drops modes the CLI on the receiving machine cannot parse, going by each
 * mode's own sinceCliVersion tag. Applies to the hardcoded flavor lists only —
 * a harness that publishes its own catalog (rig metadata) owns its codes and
 * already matches its own version.
 */
export function filterPermissionModesForCli<T extends ModeOption>(
    modes: T[],
    cliVersion: string | null | undefined,
): T[] {
    return modes.filter((mode) => modeSupportedByCli(mode, cliVersion));
}

export function getHardcodedPermissionModes(flavor: AgentFlavor, translate: Translate): PermissionMode[] {
    if (flavor === 'codex') {
        return getCodexPermissionModes(translate);
    }
    if (flavor === 'gemini') {
        return getGeminiPermissionModes(translate);
    }
    if (flavor === 'openclaw') {
        return getOpenClawPermissionModes(translate);
    }
    if (flavor === 'agy') {
        return getAgyPermissionModes(translate);
    }
    if (flavor === 'dsh') {
        return getDshPermissionModes(translate);
    }
    if (flavor === 'codebuddy') {
        return [{ key: 'default', name: 'Default', description: null }];
    }
    return getClaudePermissionModes(translate);
}

/**
 * CodeBuddy publishes two distinct elevated modes. Keep the provider's names
 * but make the safety difference explicit: "Bypass Permissions" still asks for
 * HIGH/CRITICAL commands, while the native "Full Access" mode skips every
 * check. Without this note both rows read as "no prompts".
 */
function describeCodeBuddyPermissionMode(mode: PermissionMode): PermissionMode {
    if (mode.key !== 'bypassPermissions' && mode.key !== 'fullAccess') {
        return mode;
    }
    const note = mode.key === 'bypassPermissions'
        ? 'HIGH/CRITICAL commands still require approval.'
        : 'Skips all permission checks, including HIGH/CRITICAL commands.';
    const native = mode.description?.trim();
    return { ...mode, description: native ? `${native} ${note}` : note };
}

export function getMachinePermissionModes(
    flavor: AgentFlavor,
    metadata: MachineMetadata | null | undefined,
    translate: Translate,
): PermissionMode[] {
    const base = getHardcodedPermissionModes(flavor, translate);
    if (flavor === 'codebuddy') {
        const modes = mapMetadataOptions(metadata?.codebuddyOptions?.permissionModes)
            .map(describeCodeBuddyPermissionMode);
        return modes.some(mode => mode.key === 'default') ? modes : [...base, ...modes];
    }
    return filterPermissionModesForCli(base, metadata?.happyCliVersion);
}

export function getOpenClawModelModes(): ModelMode[] {
    return [
        { key: 'default', name: 'Default model', description: null },
    ];
}

// Pre-spawn fallback when no catalog is known: dsh's real model list arrives
// over ACP as session config options (metadata.models) once the session
// starts, and as machine metadata (dshModels) before that — the daemon probes
// a throwaway session at startup (dsh/discoverModels.ts). dsh's option values
// are opaque provider/model routes, so no hardcoded list can match them. Only
// the ambient "no override" row belongs here, ahead of the probed catalog rows.
export function getDshModelModes(
    catalog?: { options: MetadataOption[]; currentCode?: string | null } | null,
): ModelMode[] {
    const rows = (catalog?.options ?? []).map((option) => ({
        key: option.code,
        name: option.value,
        description: option.description ?? null,
    }));
    if (rows.length === 0) {
        return [{ key: 'default', name: 'Default model', description: null }];
    }
    const currentName = catalog?.currentCode
        ? rows.find((row) => row.key === catalog.currentCode)?.name
        : undefined;
    return [
        {
            key: 'default',
            name: 'Default model',
            description: currentName ? `dsh default (${currentName})` : null,
        },
        ...rows,
    ];
}

// Gemini effort is deliberately not encoded into separate model rows. Happy's
// existing effort picker carries `low`/`medium`/`high` independently, and happy-cli
// resolves the pair to the exact display name `agy --model` accepts.
export function getAgyModelModes(catalog?: MachineMetadata['agyModels'] | null): ModelMode[] {
    if (catalog) {
        const currentLabel = catalog.currentCode
            ? catalog.options.find(option => option.code === catalog.currentCode)?.value ?? catalog.currentCode
            : 'Default model';
        return [{ key: 'default', name: currentLabel, description: 'Agy default' },
            ...mapMetadataOptions(catalog.options).filter(model => model.key !== 'default')];
    }
    return [
        { key: 'Gemini 3.8 Flash', name: 'Gemini 3.8 Flash', description: null, providerId: 'google', providerName: 'Google' },
        { key: 'Claude Sonnet 4.6 (Thinking)', name: 'Claude Sonnet 4.6 (Thinking)', description: null, providerId: 'anthropic', providerName: 'Anthropic' },
        { key: 'Claude Opus 4.6 (Thinking)', name: 'Claude Opus 4.6 (Thinking)', description: null, providerId: 'anthropic', providerName: 'Anthropic' },
        { key: 'GPT-OSS 120B (Medium)', name: 'GPT-OSS 120B (Medium)', description: null, providerId: 'openai', providerName: 'OpenAI' },
    ];
}

export function getHardcodedModelModes(flavor: AgentFlavor, _translate: Translate): ModelMode[] {
    if (flavor === 'codex') {
        return getCodexModelModes();
    }
    if (flavor === 'gemini') {
        return getGeminiModelModes();
    }
    if (flavor === 'openclaw') {
        return getOpenClawModelModes();
    }
    if (flavor === 'agy') {
        return getAgyModelModes();
    }
    if (flavor === 'dsh') {
        return getDshModelModes();
    }
    if (flavor === 'codebuddy') {
        return [{ key: 'default', name: 'Default model', description: null }];
    }
    return getClaudeModelModes();
}

export type ModelCatalogSource = 'rig' | 'machine' | 'session' | 'static';

export type AgentModelCatalog = {
    models: ModelMode[];
    source: ModelCatalogSource;
    /** Happy's code default for the agent; separate from the machine's own default. */
    codeDefaultModelKey: string;
    /** Codex app-server's reported default from machine metadata, when present. */
    machineDefaultModelKey: string | null;
};

export type ResolveAgentModelCatalogInput = {
    flavor: AgentFlavor;
    translate: Translate;
    machineMetadata?: MachineMetadata | null;
    sessionMetadata?: Metadata | null;
    configuredModelKey?: string | null;
    /** Existing session composer: allow session-published models as a fallback. */
    includeSession?: boolean;
};

function getRigModelModes(metadata: Metadata | null | undefined, selectedKey?: string | null): ModelMode[] {
    if (!metadata) return [];
    const models: ModelMode[] = sortRigModelsForPicker(getRigModels(metadata)).map((model) => ({
        key: model.key,
        name: model.name,
        description: model.providerName,
        modelId: model.id,
        providerId: model.providerId,
        providerName: model.providerName,
        providerKind: model.providerKind,
        contextWindow: model.contextWindow,
        serviceTiers: model.serviceTiers,
        thinkingLevels: model.thinkingLevels,
        defaultThinkingLevel: model.defaultThinkingLevel,
    }));
    const current = getRigCurrentModel(metadata);
    if (current?.unavailable && !models.some((model) => model.key === current.key)) {
        models.push({
            key: current.key,
            name: current.name,
            description: `${current.providerName} · unavailable`,
            modelId: current.id,
            providerId: current.providerId,
            providerName: current.providerName,
            providerKind: current.providerKind,
            thinkingLevels: [],
            serviceTiers: [],
            unavailable: true,
            disabled: true,
        });
    }
    const locallySelectedKey = selectedKey ?? metadata?.modelMode;
    if (locallySelectedKey && locallySelectedKey.includes(':') && !models.some((model) => model.key === locallySelectedKey)) {
        const separator = locallySelectedKey.indexOf(':');
        const providerId = locallySelectedKey.slice(0, separator);
        const modelId = locallySelectedKey.slice(separator + 1);
        models.push({
            key: locallySelectedKey,
            name: modelId,
            description: `${providerId} · unavailable`,
            modelId,
            providerId,
            providerName: providerId,
            providerKind: 'custom',
            unavailable: true,
            disabled: true,
        });
    }
    return models;
}

/**
 * Single model-catalog resolver for settings, new sessions and existing
 * sessions. Codex follows the selected/preferred machine's probe, then the
 * session-published catalog (existing sessions only), then the static table.
 */
export function resolveAgentModelCatalog(input: ResolveAgentModelCatalogInput): AgentModelCatalog {
    const { flavor, translate, includeSession = false } = input;
    const sessionMetadata = input.sessionMetadata ?? null;
    const machineMetadata = input.machineMetadata ?? null;
    const configuredModelKey = input.configuredModelKey;
    const codeDefaultModelKey = getCodeAgentDefaults(flavor).modelMode;

    if (includeSession && isRigMetadataV1(sessionMetadata)) {
        return {
            models: getRigModelModes(sessionMetadata, configuredModelKey),
            source: 'rig',
            codeDefaultModelKey,
            machineDefaultModelKey: null,
        };
    }

    if (flavor === 'codex') {
        const machineCatalog = machineMetadata?.codexModels;
        if (machineCatalog?.options.length) {
            return {
                models: includeConfiguredModel(flavor, getCodexModelModes(machineCatalog), configuredModelKey),
                source: 'machine',
                codeDefaultModelKey,
                machineDefaultModelKey: machineCatalog.currentCode ?? null,
            };
        }
        if (includeSession) {
            const metadataModels = mapMetadataOptions(sessionMetadata?.models);
            if (metadataModels.length > 0) {
                const models = metadataModels.some(model => model.key === 'default')
                    ? metadataModels
                    : [{ key: 'default', name: 'default model', description: null }, ...metadataModels];
                return {
                    models: includeConfiguredModel(flavor, models, configuredModelKey),
                    source: 'session',
                    codeDefaultModelKey,
                    machineDefaultModelKey: null,
                };
            }
        }
        return {
            models: includeConfiguredModel(flavor, getHardcodedModelModes(flavor, translate), configuredModelKey),
            source: 'static',
            codeDefaultModelKey,
            machineDefaultModelKey: null,
        };
    }

    if (includeSession) {
        const metadataModels = mapMetadataOptions(sessionMetadata?.models);
        if (flavor === 'agy') {
            if (metadataModels.length > 0) {
                const active = includeConfiguredModel(flavor, metadataModels, sessionMetadata?.currentModelCode);
                const key = active.find(model => model.name === configuredModelKey)?.key ?? configuredModelKey;
                return {
                    models: includeConfiguredModel(flavor, active, key),
                    source: 'session',
                    codeDefaultModelKey,
                    machineDefaultModelKey: null,
                };
            }
            if (machineMetadata?.agyModels) {
                return {
                    models: includeConfiguredModel(flavor, getAgyModelModes(machineMetadata.agyModels), configuredModelKey),
                    source: 'machine',
                    codeDefaultModelKey,
                    machineDefaultModelKey: machineMetadata.agyModels.currentCode ?? null,
                };
            }
        }
        const isClaude = !flavor || flavor === 'claude';
        if (isClaude && (metadataModels.length > 0 || sessionMetadata?.currentModelCode)) {
            const models: ModelMode[] = metadataModels.some(model => model.key === 'default')
                ? metadataModels
                : [{ key: 'default', name: 'Default model', description: 'Claude Code default' }, ...metadataModels];
            // A running or locally selected model can outlive its host catalog.
            // Keep it visible so the chip cannot say "default" while sending an
            // old override. The ambient row lets the user explicitly reset it.
            for (const key of [configuredModelKey, sessionMetadata?.currentModelCode]) {
                if (key && !models.some(model => model.key === key)) {
                    models.push({ key, name: key, description: 'Not in host model configuration', disabled: true, unavailable: true });
                }
            }
            return { models, source: 'session', codeDefaultModelKey, machineDefaultModelKey: null };
        }
        if (metadataModels.length > 0) {
            return { models: metadataModels, source: 'session', codeDefaultModelKey, machineDefaultModelKey: null };
        }
        return {
            models: includeConfiguredModel(flavor, getHardcodedModelModes(flavor, translate), configuredModelKey),
            source: 'static',
            codeDefaultModelKey,
            machineDefaultModelKey: null,
        };
    }

    if (flavor !== 'rig' && normalizeAgentKey(flavor) === 'claude' && machineMetadata?.claudeModels) {
        return {
            models: getClaudeModelModes(machineMetadata.claudeModels),
            source: 'machine',
            codeDefaultModelKey,
            machineDefaultModelKey: machineMetadata.claudeModels.currentCode ?? null,
        };
    }
    if (flavor === 'agy' && machineMetadata?.agyModels) {
        return {
            models: includeConfiguredModel(flavor, getAgyModelModes(machineMetadata.agyModels), configuredModelKey),
            source: 'machine',
            codeDefaultModelKey,
            machineDefaultModelKey: machineMetadata.agyModels.currentCode ?? null,
        };
    }
    if (flavor === 'dsh') {
        return {
            models: getDshModelModes(getMachineDshModelCatalog(machineMetadata)),
            source: machineMetadata?.dshModels ? 'machine' : 'static',
            codeDefaultModelKey,
            machineDefaultModelKey: machineMetadata?.dshModels?.currentCode ?? null,
        };
    }
    if (flavor === 'codebuddy') {
        const catalog = machineMetadata?.codebuddyOptions;
        const models = mapMetadataOptions(catalog?.models);
        const defaultName = models.find(model => model.key === catalog?.currentModelCode)?.name;
        return {
            models: [
                { key: 'default', name: 'Default model', description: defaultName ? `CodeBuddy default (${defaultName})` : null },
                ...models.filter(model => model.key !== 'default'),
            ],
            source: catalog ? 'machine' : 'static',
            codeDefaultModelKey,
            machineDefaultModelKey: catalog?.currentModelCode ?? null,
        };
    }
    return {
        models: includeConfiguredModel(flavor, getHardcodedModelModes(flavor, translate), configuredModelKey),
        source: 'static',
        codeDefaultModelKey,
        machineDefaultModelKey: null,
    };
}

/** Convenience wrapper for UI callers that only need the resolved rows. */
export function getAgentModelModes(input: ResolveAgentModelCatalogInput): ModelMode[] {
    return resolveAgentModelCatalog(input).models;
}

export function getAvailableModels(
    flavor: AgentFlavor,
    metadata: Metadata | null | undefined,
    translate: Translate,
    selectedKey?: string | null,
    machineMetadata?: MachineMetadata | null,
): ModelMode[] {
    return resolveAgentModelCatalog({
        flavor,
        translate,
        machineMetadata,
        sessionMetadata: metadata,
        configuredModelKey: selectedKey,
        includeSession: true,
    }).models;
}

/** All session creation entrypoints must use the chosen machine's catalog. */
export function getMachineModelModes(
    flavor: AgentFlavor,
    metadata: MachineMetadata | null | undefined,
    translate: Translate,
    configuredModelKey?: string | null,
): ModelMode[] {
    return resolveAgentModelCatalog({
        flavor,
        translate,
        machineMetadata: metadata,
        sessionMetadata: null,
        configuredModelKey,
        includeSession: false,
    }).models;
}

export function getAvailablePermissionModes(
    flavor: AgentFlavor,
    metadata: Metadata | null | undefined,
    translate: Translate,
    selectedKey?: string | null,
): PermissionMode[] {
    if (isRigMetadataV1(metadata)) {
        const modes: PermissionMode[] = sortPermissionModes((metadata?.operatingModes ?? []).map((mode) => ({
            key: mode.code,
            name: mode.value,
            description: mode.description ?? null,
            semanticKind: mode.kind ?? null,
        })));
        const current = selectedKey
            ?? metadata?.currentOperatingModeCode
            ?? metadata?.permissionMode
            ?? metadata?.session?.permissionMode;
        if (current && !modes.some((mode) => mode.key === current)) {
            modes.unshift({
                key: current,
                name: current,
                description: 'Unavailable in the current Happy mode catalog',
                semanticKind: null,
                disabled: true,
            });
        }
        return modes;
    }
    if (flavor === 'claude' || flavor === 'codex' || flavor === 'openclaw' || flavor === 'agy' || flavor === 'dsh') {
        // metadata.version is the happy-cli version running this session
        // (createSessionMetadata.ts), which is what has to parse the mode.
        return hackModes(filterPermissionModesForCli(
            getHardcodedPermissionModes(flavor, translate),
            metadata?.version,
        ));
    }

    const metadataModes = mapMetadataOptions(metadata?.operatingModes);
    if (metadataModes.length > 0) {
        return sortPermissionModes(hackModes(
            flavor === 'codebuddy' ? metadataModes.map(describeCodeBuddyPermissionMode) : metadataModes,
        ));
    }

    return hackModes(getHardcodedPermissionModes(flavor, translate));
}

export function findOptionByKey<T extends ModeOption>(options: T[], key: string | null | undefined): T | null {
    if (!key) {
        return null;
    }
    return options.find((option) => option.key === key) ?? null;
}

export function resolveCurrentOption<T extends ModeOption>(
    options: T[],
    preferredKeys: Array<string | null | undefined>,
): T | null {
    for (const key of preferredKeys) {
        const option = findOptionByKey(options, key);
        if (option) {
            return option;
        }
    }
    return null;
}

export function getDefaultModelKey(flavor: AgentFlavor, cliVersion?: string | null): string {
    return getCodeAgentDefaults(flavor, cliVersion).modelMode;
}

export function getDefaultPermissionModeKey(flavor: AgentFlavor): string {
    return getCodeAgentDefaults(flavor).permissionMode;
}

// Effort levels per agent type

// Display capitalization only — the key is what the wire protocol accepts.
// `xhigh` keeps its camel-cased brand spelling instead of plain title case.
const EFFORT_DISPLAY_NAMES: Record<string, string> = {
    xhigh: 'xHigh',
};

export function effortDisplayName(key: string): string {
    return EFFORT_DISPLAY_NAMES[key] ?? (key.charAt(0).toUpperCase() + key.slice(1));
}

function effortLevels(keys: readonly string[]): EffortLevel[] {
    return keys.map((key) => ({ key, name: effortDisplayName(key) }));
}

// The Claude Agent SDK's own EffortLevel union, in order
// (node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:546). There is no
// `off`: Claude's floor is `low`.
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

// Antigravity exposes Gemini 3.8 Flash's three selectable thinking variants as
// separate model display names. Happy presents them through its effort picker;
// happy-cli performs the final model-name mapping at the provider boundary.
const AGY_EFFORTS_BY_MODEL: Record<string, readonly string[]> = {
    'Gemini 3.8 Flash': ['low', 'medium', 'high'],
};

// Exactly what each model publishes in Codex's own registry, in its order
// (codex-rs/models-manager/models.json; astra verified against the 0.153.4
// host registry). This really is per-model: astra, sol, and terra reach
// `ultra`, luna stops at `max`. `ultra` is documented as maximum reasoning
// with automatic task delegation, so it is a different kind of run rather
// than one more notch — but it is a level these models accept, so the picker
// offers it rather than deciding for you.
const CODEX_EFFORTS_BY_MODEL: Record<string, readonly string[]> = {
    'gpt-6-astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'gpt-6.1-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'gpt-6-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'gpt-6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-5.6-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'gpt-5.6-terra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'gpt-5.6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
};
const CODEX_EFFORTS_FALLBACK = ['low', 'medium', 'high', 'xhigh'] as const;

export function getClaudeEffortLevels(): EffortLevel[] {
    return effortLevels(CLAUDE_EFFORTS);
}

export function getAgyEffortLevels(modelKey?: string | null): EffortLevel[] {
    return effortLevels((modelKey ? AGY_EFFORTS_BY_MODEL[modelKey] : undefined) ?? []);
}

/**
 * Codex efforts for one model. An unknown model — a workspace's own, or one
 * newer than this table — gets the conservative set every gpt-5 accepts rather
 * than a guess at the top of its range.
 */
export function getCodexEffortLevels(modelKey?: string | null): EffortLevel[] {
    return effortLevels(
        (modelKey ? CODEX_EFFORTS_BY_MODEL[modelKey] : undefined) ?? CODEX_EFFORTS_FALLBACK,
    );
}

export function getHardcodedEffortLevels(flavor: AgentFlavor): EffortLevel[] {
    if (flavor === 'claude') return getClaudeEffortLevels();
    if (flavor === 'codex') return getCodexEffortLevels();
    if (flavor === 'agy') return getAgyEffortLevels(getDefaultModelKey('agy'));
    return [];
}

export function getDefaultEffortKey(flavor: AgentFlavor): string | null {
    return getCodeAgentDefaults(flavor).effortLevel;
}

// Per-model effort: returns effort levels for a specific model, or empty if the model has no effort
export function getEffortLevelsForModel(
    flavor: AgentFlavor,
    modelKey: string,
    metadata?: Metadata | null,
    machineMetadata?: MachineMetadata | null,
): EffortLevel[] {
    if (isRigMetadataV1(metadata)) {
        return getRigReasoningLevels(metadata, modelKey).map((level) => ({
            key: level,
            name: effortDisplayName(level),
        }));
    }
    // Claude's effort scale is a property of the SDK rather than of the model:
    // one union for every model, and a level the chosen model cannot reach is
    // silently downgraded rather than rejected (sdk.d.ts:174). Codex is the
    // opposite — each model publishes its own supported levels — so it is asked
    // per model.
    if (flavor === 'claude') {
        return getClaudeEffortLevels();
    }
    if (flavor === 'codex') {
        const levels = machineMetadata?.codexModels?.options.find(model => model.code === modelKey)?.thinkingLevels
            ?? metadata?.models?.find(model => model.code === modelKey)?.thinkingLevels;
        if (levels) return effortLevels(levels);
        return getCodexEffortLevels(modelKey);
    }
    if (flavor === 'agy') {
        if (metadata?.agyEngine === 'acp' || metadata?.agyAcpSessionId) {
            return modelKey === metadata.currentModelCode
                ? (metadata.thoughtLevels ?? []).map(level => ({ key: level.code, name: level.value }))
                : [];
        }
        return getAgyEffortLevels(modelKey);
    }
    if (flavor === 'codebuddy') {
        return (metadata?.thoughtLevels ?? []).map(level => ({ key: level.code, name: level.value }));
    }
    return [];
}

export function getRigCurrentModelOptionKey(metadata: Metadata | null | undefined): string | null {
    return getRigSelectedModelKey(metadata);
}

// Default effort for a model — highest the model allows
export function getDefaultEffortKeyForModel(flavor: AgentFlavor, modelKey: string): string | null {
    const levels = getEffortLevelsForModel(flavor, modelKey);
    if (levels.length === 0) return null;
    return getCodeAgentDefaults(flavor).effortLevel ?? levels[levels.length - 1].key;
}

export function getSupportsWorktree(flavor: AgentFlavor): boolean {
    if (flavor === 'openclaw') return false;
    return true;
}

/** The most characters a model name may take on the composer's chip. */
export const MODEL_CHIP_LABEL_MAX_LENGTH = 16;

/**
 * The model name as it fits on the composer's chip.
 *
 * The chip is the only elastic thing between the add button and send, so a long
 * name — "Claude Sonnet thinking" — used to push send over. Native menus size
 * their trigger to the whole string they are handed, so the cut has to happen
 * here rather than being left to `numberOfLines`. It falls on a word boundary
 * when one is near the limit: "Claude Sonnet…" rather than "Claude Sonnet th…".
 */
export function truncateModelLabel(
    label: string,
    max: number = MODEL_CHIP_LABEL_MAX_LENGTH,
): string {
    const trimmed = label.trim();
    if (trimmed.length <= max) return trimmed;
    const cut = trimmed.slice(0, max);
    const lastSpace = cut.lastIndexOf(' ');
    const head = lastSpace >= max - 8 ? cut.slice(0, lastSpace) : cut.trimEnd();
    return `${head}…`;
}
