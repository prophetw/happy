import { agyDispatchVariant, alnumModelKey, codeBuddyModelEfforts, defaultCodeBuddyEffort, dotDispatchModelsAgent, ambientDispatchPermissionMode, dispatchDefaultPermissionMode, expandDispatchPolicyModelSet, hiddenDotDispatchEfforts, hiddenDotDispatchModels,
    hiddenDotDispatchPermissionModes, resolveDispatchPolicyModelKey,
    type DotDispatchModelsPolicy } from '@slopus/happy-wire';
/**
 * Owner-approved launch option allowlists and the option resolution contract.
 *
 * A delegated task may only use launch options the owner explicitly granted for
 * that worker/machine (or approved in the individual connection scope). Callers
 * can never raise permissions above the ambient defaults by supplying fields;
 * unknown or unlisted values fail closed with OPTION_DENIED.
 *
 * This module must not import from ./schema (schema imports this file).
 */
import { z } from 'zod';

export const launchAgents = ['claude', 'codex', 'agy', 'codebuddy'] as const;
// Installed Claude provider model IDs may include a context window suffix such as [1M].
export const launchOptionValue = z.string().regex(/^[A-Za-z0-9_.:\[\]-]{1,128}$/);
/** Agy uses the exact display name as its model argument, including spaces and parentheses. */
export const launchModelValue = z.string().regex(/^[A-Za-z0-9_.:\[\]() -]{1,256}$/);

const agentPolicyFields = {
    agent: z.enum(launchAgents),
    /** Explicitly allowed override values; empty list = no override for that field. */
    models: z.array(launchModelValue).max(256).default([]),
    permissionModes: z.array(launchOptionValue).max(16).default([]),
} as const;
export const launchAgentPolicySchema = z.object({ ...agentPolicyFields,
    /** Explicit owner opt-in: follow the same live machine catalog the Happy picker reads. */
    modelSource: z.literal('machine').optional(),
}).strict();
export const launchOptionsPolicySchema = z.object({
    version: z.literal(1),
    /** Enables owner edits on individual CodeBuddy service grants. Has no effect on inherited launch options. */
    allowCodeBuddyApproval: z.literal(true).optional(),
    /** Owner consent for this machine's current and future supported CLIs. Rows override, never union. */
    agentSource: z.literal('machine').optional(),
    agents: z.array(launchAgentPolicySchema).max(launchAgents.length)
        .refine(a => new Set(a.map(p => p.agent)).size === a.length),
}).strict().refine(p => p.agents.length > 0 || p.agentSource === 'machine');
export type LaunchOptionsPolicy = z.infer<typeof launchOptionsPolicySchema>;

/** A discovered executor has only the ordinary default mode. Installation never grants a mode override. */
function agentPolicy(policy: LaunchOptionsPolicy, agent: string, dispatch?: DotDispatchModelsPolicy) {
    const owner = dotDispatchModelsAgent(dispatch, agent);
    if (owner?.disabled) return undefined;
    const explicit = policy.agents.find(row => row.agent === agent);
    if (explicit || policy.agentSource !== 'machine') return explicit;
    const supported = launchAgents.find(name => name === agent);
    return supported ? { agent: supported, modelSource: 'machine' as const, models: [] as string[], permissionModes: ['default', ...(owner?.approvedModes ?? [])] } : undefined;
}

function safeAmbientMode(policy: LaunchOptionsPolicy, entry: OptionCatalogEntry) {
    return entry.defaultPermissionMode === 'default' || policy.agentSource !== 'machine'
        || policy.agents.some(row => row.agent === entry.agent);
}

/** The authenticated host ceiling is a restriction even when a grant inherits it. */
export function inheritedLaunchScope(policy: LaunchOptionsPolicy): ConnectionOptions {
    return { agents: launchAgents.flatMap(agent => agentPolicy(policy, agent) ?? []) };
}

/** Intersect Worker and Control launch allowlists without widening either side. */
export function intersectLaunchScope(workerPolicy: LaunchOptionsPolicy, hostPolicy: LaunchOptionsPolicy): ConnectionOptions {
    const agents = launchAgents.flatMap(agent => {
        const w = agentPolicy(workerPolicy, agent);
        const h = agentPolicy(hostPolicy, agent);
        if (!w || !h) return [];
        const permissionModes = w.permissionModes.filter(mode => h.permissionModes.includes(mode));
        if (agent === 'agy' && !permissionModes.length && (w.permissionModes.length || h.permissionModes.length)) return [];
        const modelSource = w.modelSource === 'machine' && h.modelSource === 'machine' ? 'machine' as const : undefined;
        const models = modelSource
            ? []
            : w.modelSource === 'machine'
                ? [...h.models]
                : h.modelSource === 'machine'
                    ? [...w.models]
                    : w.models.filter(model => h.models.some(hm => hm === model
                        || (agent === 'agy' && alnumModelKey(hm) === alnumModelKey(model))));
        return [{ agent, ...(modelSource ? { modelSource } : {}), models, permissionModes }];
    });
    return { agents };
}

export const codeBuddyLaunchApprovalSchema = z.object({
    machineModels: z.boolean(),
    bypassPermissions: z.boolean(),
}).strict();
export type CodeBuddyLaunchApproval = z.infer<typeof codeBuddyLaunchApprovalSchema>;

/** Local registration and owner approval are both necessary for an additional launch capability. */
export function policyForCodeBuddyApproval(policy: LaunchOptionsPolicy | undefined, approval?: CodeBuddyLaunchApproval): LaunchOptionsPolicy | undefined {
    if (!policy?.allowCodeBuddyApproval || !approval) return policy;
    return { ...policy, agents: policy.agents.map(row => row.agent !== 'codebuddy' ? row : {
        ...row,
        ...(approval.machineModels ? { modelSource: 'machine' as const } : {}),
        ...(approval.bypassPermissions ? { permissionModes: [...new Set([...row.permissionModes, 'bypassPermissions'])] } : {}),
    }) };
}

/** Optional per-task overrides. Omitted fields always fall back to worker defaults. */
export const taskOptionsSchema = z.object({
    agent: z.enum(launchAgents).optional(),
    model: launchModelValue.optional(),
    permissionMode: launchOptionValue.optional(),
    effort: launchOptionValue.optional(),
    speed: z.enum(['standard', 'fast']).optional(),
}).strict();
export type TaskOptions = z.infer<typeof taskOptionsSchema>;

/** Connection field (owner-approved) limiting what a grant may select. */
export const connectionOptionsSchema = z.object({
    agents: z.array(z.object({ ...agentPolicyFields, modelSource: z.literal('machine').optional() }).strict()
        .refine(row => !row.modelSource || row.agent === 'codebuddy' && row.models.length === 0)).min(1).max(launchAgents.length)
        .refine(a => new Set(a.map(p => p.agent)).size === a.length),
}).strict();
export type ConnectionOptions = z.infer<typeof connectionOptionsSchema>;

const nativeSelectionSchema = z.object({
    values: z.array(launchOptionValue).max(32),
    current: launchOptionValue.optional(),
}).strict();

/** Observations made by the CodeBuddy ACP probe. Native selectors do not grant launch overrides. */
export const codeBuddyOptionsDetailsSchema = z.object({
    currentModel: launchModelValue.optional(),
    currentPermissionMode: launchOptionValue.optional(),
    permissionModes: z.array(launchOptionValue).max(32).optional(),
    models: z.array(z.object({
        model: launchModelValue,
        maxInputTokens: z.number().int().positive().optional(),
        effortOptions: z.array(launchOptionValue).max(32).optional(),
        sessionEffort: nativeSelectionSchema.optional(),
        contextWindow: nativeSelectionSchema.optional(),
    }).strict()).max(256),
}).strict();
export type CodeBuddyOptionsDetails = z.infer<typeof codeBuddyOptionsDetailsSchema>;

/** Per-agent catalog entry as enforced by the daemon that actually spawns. */
export type OptionCatalogEntry = {
    agent: string;
    models: string[];
    permissionModes: string[];
    /** Union of every listed model's efforts; per-model support is enforced by the agent CLI. */
    efforts: string[];
    defaultModel: string;
    defaultPermissionMode: string;
    /** Empty string = no effort flag passed to the CLI. */
    defaultEffort: string;
    modelEfforts?: Record<string, string[]>;
    fastModels?: string[];
    modelLabels?: Record<string, string>;
    currentModel?: string;
    codebuddy?: CodeBuddyOptionsDetails;
};

export class OptionsDenied extends Error {
    readonly code = 'OPTION_DENIED';
    constructor(readonly reason: 'AGENT_UNAUTHORIZED' | 'CATALOG_REFRESH_REQUIRED' | 'MODEL_UNAVAILABLE'
        | 'SPEED_UNSUPPORTED' | 'EFFORT_UNSUPPORTED' | 'PERMISSION_UNAUTHORIZED' = 'AGENT_UNAUTHORIZED') { super('OPTION_DENIED'); }
}

/** Wire shape of the daemon's `options` RPC reply. It carries IDs and typed native observations. */
export const optionCatalogEntrySchema = z.object({
    agent: launchOptionValue,
    models: z.array(launchModelValue).max(256),
    permissionModes: z.array(launchOptionValue).max(32),
    efforts: z.array(launchOptionValue).max(32),
    defaultModel: launchModelValue,
    defaultPermissionMode: launchOptionValue,
    defaultEffort: z.union([launchOptionValue, z.literal('')]),
    fastModels: z.array(launchModelValue).max(256).optional(),
    modelEfforts: z.record(launchModelValue, z.array(launchOptionValue).max(32)).optional(),
    modelLabels: z.record(launchModelValue, z.string().min(1).max(256)).optional(),
    currentModel: launchModelValue.optional(),
    codebuddy: codeBuddyOptionsDetailsSchema.optional().catch(undefined),
}).strict();

function entryIdentityCandidates(entry: Pick<OptionCatalogEntry, 'models' | 'defaultModel' | 'modelLabels'>) {
    return [...new Set([...entry.models, entry.defaultModel])].map(model => {
        const label = entry.modelLabels?.[model];
        return { model, ...(label && label !== model ? { label, aliases: [label] } : {}) };
    });
}

export function canonicalizeCatalogModel(
    entry: Pick<OptionCatalogEntry, 'agent' | 'models' | 'defaultModel' | 'modelLabels'>,
    requested: string,
) {
    const candidates = entryIdentityCandidates(entry);
    const direct = resolveDispatchPolicyModelKey(entry.agent, requested, candidates);
    if (direct.status !== 'unavailable' || entry.agent !== 'agy') return direct;
    const key = alnumModelKey(requested);
    if (!key) return direct;
    const labelAlnum = [...new Set(candidates
        .filter(c => c.model !== 'default' && Boolean(
            (c.label && alnumModelKey(c.label) === key)
            || c.aliases?.some(alias => alnumModelKey(alias) === key),
        ))
        .map(c => c.model))];
    if (labelAlnum.length === 1) return { status: 'matched' as const, model: labelAlnum[0]!, via: 'slug' as const };
    if (labelAlnum.length > 1) return { status: 'ambiguous' as const, candidates: labelAlnum };
    return direct;
}

function expandModelSet(
    entry: Pick<OptionCatalogEntry, 'agent' | 'models' | 'defaultModel' | 'modelLabels'>,
    values: Iterable<string>,
): Set<string> {
    return expandDispatchPolicyModelSet(entry.agent, entryIdentityCandidates(entry), values);
}
export const confirmedAgyOptionsSchema = taskOptionsSchema.omit({ speed: true }).required().extend({
    agent: z.literal('agy'),
    effort: optionCatalogEntrySchema.shape.defaultEffort,
});
export const optionCatalogSchema = z.object({
    version: z.literal(1), defaultAgent: launchOptionValue,
    agents: z.array(optionCatalogEntrySchema).max(8),
    unavailable: z.array(z.object({ agent: launchOptionValue, reason: z.enum(['not_installed', 'authentication', 'refresh']) })).max(8).optional(),
}).strict();
export type OptionCatalog = z.infer<typeof optionCatalogSchema>;

/**
 * Single source of truth for grant-permitted permission modes (before owner visibility policy).
 * - Any mode offered by the live catalog AND explicitly present in the worker allowlist
 *   AND (when present) the grant allowlist.
 * - Plus the concrete ambient baseline `'default'` ONLY when the live catalog actually offers it
 *   as `entry.defaultPermissionMode` (so stream-only AGY never gains `'default'`, and no elevated
 *   mode can ever pass without explicit allowlist approval).
 */
function permittedPermissionModes(
    entry: OptionCatalogEntry,
    workerModes: readonly string[],
    grantModes: readonly string[] | undefined,
): string[] {
    const workerSet = new Set(workerModes);
    const grantSet = grantModes ? new Set(grantModes) : undefined;
    return entry.permissionModes.filter(mode => {
        if (mode === 'default' && mode === entry.defaultPermissionMode) return true;
        return workerSet.has(mode) && (!grantSet || grantSet.has(mode));
    });
}

/**
 * Discovery view: only the options this grant can actually select. Ambient
 * defaults stay listed; legacy workers without an allowlist expose defaults
 * only (empty selectable lists), matching their fixed-launch behaviour.
 */
export function filterCatalogForGrant(catalog: OptionCatalog, workerPolicy: LaunchOptionsPolicy | undefined,
    grantOptions: ConnectionOptions | undefined, dispatch?: DotDispatchModelsPolicy): {
        defaultAgent: string; agents: OptionCatalogEntry[]; codebuddy?: CodeBuddyOptionsDetails;
    } {
    if (!workerPolicy) {
        return { defaultAgent: catalog.defaultAgent, agents: catalog.agents.filter(a => a.agent === catalog.defaultAgent
            && (a.agent !== 'agy' || a.permissionModes.includes(a.defaultPermissionMode)))
            .map(a => ({ agent: a.agent, models: [], permissionModes: [], efforts: [],
                defaultModel: a.defaultModel, defaultPermissionMode: a.defaultPermissionMode, defaultEffort: a.defaultEffort })) };
    }
    const agents: OptionCatalogEntry[] = [];
    let codebuddy: CodeBuddyOptionsDetails | undefined;
    for (const entry of catalog.agents) {
        const workerAgent = agentPolicy(workerPolicy, entry.agent, dispatch);
        if (!workerAgent || !safeAmbientMode(workerPolicy, entry)) continue;
        const grantAgent = grantOptions?.agents.find(a => a.agent === entry.agent);
        if (grantOptions && !grantAgent) continue;
        const narrow = (values: string[], workerList: string[], grantList: string[] | undefined, fallback: string, expandModels = false) => {
            const workerSet = expandModels ? expandModelSet(entry, workerList) : new Set(workerList);
            const grantSet = grantList ? (expandModels ? expandModelSet(entry, grantList) : new Set(grantList)) : undefined;
            let result = values.filter(v => workerSet.has(v) || v === fallback);
            if (grantSet) result = result.filter(v => grantSet.has(v) || v === fallback);
            return result;
        };
        const models = narrow(entry.models, workerAgent.modelSource === 'machine' ? entry.models : workerAgent.models,
            grantAgent?.modelSource === 'machine' ? undefined : grantAgent?.models, entry.defaultModel, true);
        const permissionModes = permittedPermissionModes(entry, workerAgent.permissionModes, grantAgent?.permissionModes);
        if (entry.agent === 'agy' && !permissionModes.length) continue;
        agents.push({ agent: entry.agent, models, permissionModes,
            efforts: entry.efforts,
            defaultModel: entry.defaultModel, defaultPermissionMode: entry.defaultPermissionMode, defaultEffort: entry.defaultEffort });
        if (entry.agent === 'codebuddy' && entry.codebuddy) {
            const details = entry.codebuddy;
            const currentModel = details.currentModel && entry.models.includes(details.currentModel) ? details.currentModel : undefined;
            codebuddy = {
                ...(currentModel ? { currentModel } : {}),
                ...(details.currentPermissionMode && permissionModes.includes(details.currentPermissionMode) ? { currentPermissionMode: details.currentPermissionMode } : {}),
                ...(details.permissionModes ? { permissionModes: details.permissionModes.filter(mode =>
                    permissionModes.includes(mode)) } : {}),
                // Grants can use the ambient model. Other model details follow the launch allowlist.
                models: details.models.filter(profile => profile.model === currentModel || models.includes(profile.model)),
            };
        }
    }
    return { defaultAgent: catalog.defaultAgent, agents, ...(codebuddy ? { codebuddy } : {}) };
}

export type ResolvedTaskOptions = { agent: string; model: string; permissionMode: string; effort: string; speed?: TaskOptions['speed'] };

export type DispatchCatalogView = {
    defaultAgent: string;
    agents: OptionCatalogEntry[];
    codebuddy?: CodeBuddyOptionsDetails;
};

/**
 * Selectable models after the owner's account policy. A legacy entry with an
 * empty model list exposes only its ambient default, matching its fixed-launch
 * discovery shape; a CodeBuddy `default` row is dropped when the native current
 * model it resolves to is hidden, so no hidden model can be launched through it.
 */
export function exposableDispatchModels(policy: DotDispatchModelsPolicy | undefined, entry: OptionCatalogEntry,
    currentModel: string | undefined = entry.currentModel ?? entry.codebuddy?.currentModel): string[] {
    const hidden = expandModelSet(entry, hiddenDotDispatchModels(policy, entry.agent));
    if (!entry.models.length) return hidden.has(entry.defaultModel) ? [] : entry.models;
    const models = entry.models.filter(model => !hidden.has(model));
    return currentModel && hidden.has(currentModel) ? models.filter(model => model !== 'default') : models;
}

function dispatchableModels(policy: DotDispatchModelsPolicy | undefined, entry: OptionCatalogEntry,
    currentModel?: string): boolean {
    if (!entry.models.length) return !expandModelSet(entry, hiddenDotDispatchModels(policy, entry.agent)).has(entry.defaultModel);
    return exposableDispatchModels(policy, entry, currentModel).length > 0;
}

/** Hidden efforts for a model, matching unique aliases/slugs and treating `default` as an alias of its native current model. */
function hiddenEffortsForModel(policy: DotDispatchModelsPolicy | undefined, entry: OptionCatalogEntry, model: string): ReadonlySet<string> {
    const out = new Set<string>(hiddenDotDispatchEfforts(policy, entry.agent, model));
    const row = dotDispatchModelsAgent(policy, entry.agent);
    const native = model === 'default' ? entry.currentModel ?? entry.codebuddy?.currentModel : undefined;
    if (row) {
        for (const [rawKey, levels] of Object.entries(row.hiddenEfforts)) {
            if (rawKey === model) continue;
            if (native && native !== model && rawKey === native) {
                for (const level of levels) out.add(level);
                continue;
            }
            const resolved = canonicalizeCatalogModel(entry, rawKey);
            if (resolved.status === 'matched' && (resolved.model === model || (native && native !== model && resolved.model === native))) {
                for (const level of levels) out.add(level);
            }
        }
    }
    return out;
}

/** Permission modes the owner exposes for one executor. */
export function exposableDispatchPermissionModes(policy: DotDispatchModelsPolicy | undefined, entry: OptionCatalogEntry,
    allowed?: ReadonlySet<string>): string[] {
    const hidden = hiddenDotDispatchPermissionModes(policy, entry.agent);
    return entry.permissionModes.filter(mode => !hidden.has(mode) && (!allowed || allowed.has(mode)));
}

/** Per-model effort exposure. CodeBuddy keeps returning undefined for an unprobed model. */
export function exposedDispatchEfforts(policy: DotDispatchModelsPolicy | undefined, entry: OptionCatalogEntry, model: string): string[] | undefined {
    const hidden = hiddenEffortsForModel(policy, entry, model);
    if (entry.agent === 'codebuddy') return codeBuddyModelEfforts(entry.codebuddy, model)?.filter(effort => !hidden.has(effort));
    const actual = model === 'default' ? entry.currentModel ?? model : model;
    const levels = entry.modelEfforts?.[model] ?? entry.modelEfforts?.[actual] ?? entry.efforts;
    return levels.filter(effort => !hidden.has(effort));
}

/** Ambient effort for a model: the same value as before unless the policy hides it. */
function ambientDispatchEffort(policy: DotDispatchModelsPolicy | undefined, entry: OptionCatalogEntry, model: string, defaultModel?: string): string {
    const row = dotDispatchModelsAgent(policy, entry.agent);
    const native = entry.currentModel ?? entry.codebuddy?.currentModel;
    const canonicalRowModel = row?.defaultModel
        ? (() => {
            const resolved = canonicalizeCatalogModel(entry, row.defaultModel);
            return resolved.status === 'matched' ? resolved.model : row.defaultModel;
        })()
        : undefined;
    const sameModel = (a: string, b: string) => a === b || a === 'default' && b === native || b === 'default' && a === native;
    const visible = exposedDispatchEfforts(policy, entry, model);
    if (defaultModel && row?.defaultEffort && sameModel(model, defaultModel) && (!canonicalRowModel || sameModel(canonicalRowModel, defaultModel))
        && visible?.includes(row.defaultEffort)) return row.defaultEffort;
    if (entry.agent === 'codebuddy') return defaultCodeBuddyEffort(visible) ?? '';
    if (!hiddenEffortsForModel(policy, entry, model).has(entry.defaultEffort)) {
        // Never pass the executor's default effort to a model that explicitly excludes it.
        return entry.modelEfforts && !visible?.includes(entry.defaultEffort) ? '' : entry.defaultEffort;
    }
    return visible?.at(-1) ?? '';
}

function ambientDispatchModel(policy: DotDispatchModelsPolicy | undefined, entry: OptionCatalogEntry,
    currentModel: string | undefined = entry.currentModel ?? entry.codebuddy?.currentModel, allowed?: (model: string) => boolean): string | undefined {
    if (!policy?.agents.length) return entry.defaultModel;
    const hidden = expandModelSet(entry, hiddenDotDispatchModels(policy, entry.agent));
    if (!entry.models.length) return hidden.has(entry.defaultModel) ? undefined : entry.defaultModel;
    const models = exposableDispatchModels(policy, entry, currentModel);
    const rawPreferred = dotDispatchModelsAgent(policy, entry.agent)?.defaultModel;
    const preferred = rawPreferred
        ? (() => {
            const resolved = canonicalizeCatalogModel(entry, rawPreferred);
            return resolved.status === 'matched' ? resolved.model : rawPreferred;
        })()
        : undefined;
    if (preferred && models.includes(preferred) && (!allowed || allowed(preferred))) return preferred;
    if (models.includes(entry.defaultModel)) return entry.defaultModel;
    // Only the policy may replace the catalog's ambient model. A default that
    // was already absent from the catalog list for another reason stays as-is.
    const removedByPolicy = hidden.has(entry.defaultModel)
        || (entry.defaultModel === 'default' && !!currentModel && hidden.has(currentModel));
    return removedByPolicy ? models.find(model => !allowed || allowed(model)) : entry.defaultModel;
}

function dispatchDefaultAgent(policy: DotDispatchModelsPolicy | undefined, fallback: string, catalog: OptionCatalogEntry[]): string {
    if (!policy?.agents.length) return fallback;
    const dispatchable = (entry: OptionCatalogEntry) => !dotDispatchModelsAgent(policy, entry.agent)?.disabled && dispatchableModels(policy, entry)
        && dispatchDefaultPermissionMode(policy, entry) !== undefined;
    const preferred = catalog.find(entry => entry.agent === fallback);
    if (preferred && dispatchable(preferred)) return fallback;
    return catalog.find(dispatchable)?.agent ?? fallback;
}

function filterCodeBuddyDetails(details: CodeBuddyOptionsDetails, policy: DotDispatchModelsPolicy, agent: string,
    visibleModels: ReadonlySet<string>): CodeBuddyOptionsDetails {
    const hiddenModels = hiddenDotDispatchModels(policy, agent);
    const hiddenPermissionModes = hiddenDotDispatchPermissionModes(policy, agent);
    return {
        ...(details.currentModel && !hiddenModels.has(details.currentModel) ? { currentModel: details.currentModel } : {}),
        ...(details.currentPermissionMode && !hiddenPermissionModes.has(details.currentPermissionMode)
            ? { currentPermissionMode: details.currentPermissionMode } : {}),
        ...(details.permissionModes ? { permissionModes: details.permissionModes.filter(mode => !hiddenPermissionModes.has(mode)) } : {}),
        models: details.models.filter(profile => visibleModels.has(profile.model)).map(profile => {
            const hidden = hiddenDotDispatchEfforts(policy, agent, profile.model);
            return { ...profile, ...(profile.effortOptions ? { effortOptions: profile.effortOptions.filter(effort => !hidden.has(effort)) } : {}) };
        }),
    };
}

/**
 * Apply the owner's account policy to a grant-filtered discovery view. Hidden
 * models, and every duplicate CodeBuddy/effort listing of them, leave the
 * reply; a hidden ambient default is replaced by the first visible model so Dot
 * never adopts a launch default the owner removed. Agents left without a
 * selectable model are omitted. An absent or empty policy returns the view
 * unchanged, which keeps accounts without a saved policy byte-for-byte stable.
 */
export function filterCatalogForDispatchPolicy(view: DispatchCatalogView, policy: DotDispatchModelsPolicy | undefined,
    source?: readonly OptionCatalogEntry[]): DispatchCatalogView {
    if (!policy?.agents.length) return view;
    const agents = view.agents.flatMap(entry => {
        if (!policy.agents.some(row => row.agent === entry.agent)) return [entry];
        // Grant-filtered entries drop the per-entry CodeBuddy block; the
        // observed native default model stays on the view-level copy.
        const raw = source?.find(candidate => candidate.agent === entry.agent);
        const currentModel = entry.agent === 'codebuddy' ? entry.codebuddy?.currentModel ?? view.codebuddy?.currentModel : raw?.currentModel;
        const capabilities = { ...entry, currentModel, modelEfforts: raw?.modelEfforts ?? entry.modelEfforts,
            modelLabels: raw?.modelLabels ?? entry.modelLabels,
            codebuddy: entry.codebuddy ?? (entry.agent === 'codebuddy' ? view.codebuddy : undefined) };
        if (!dispatchableModels(policy, capabilities, currentModel)) return [];
        const permissionModes = exposableDispatchPermissionModes(policy, entry);
        const permissionMode = dispatchDefaultPermissionMode(policy, entry);
        // A saved default that is no longer available falls back to the system
        // rule. A hidden system default without a visible mode at or below its
        // safety rank still leaves no safe automatic permission; the executor is
        // not dispatchable until the owner re-opens one. Never auto-promote.
        if (permissionMode === undefined || (entry.agent === 'agy' && !permissionModes.length)) return [];
        const models = exposableDispatchModels(policy, capabilities, currentModel);
        const efforts = entry.efforts.filter(effort => models.some(model => exposedDispatchEfforts(policy, capabilities, model)?.includes(effort)));
        const model = ambientDispatchModel(policy, capabilities, currentModel)!;
        const codebuddy = entry.codebuddy ? filterCodeBuddyDetails(entry.codebuddy, policy, entry.agent,
            new Set([...models, ...(entry.codebuddy.currentModel && !hiddenDotDispatchModels(policy, entry.agent).has(entry.codebuddy.currentModel)
                ? [entry.codebuddy.currentModel] : [])])) : undefined;
        return [{
            ...entry, models, permissionModes, efforts, defaultModel: model, defaultPermissionMode: permissionMode,
            defaultEffort: ambientDispatchEffort(policy, capabilities, model, models.length ? model : undefined),
            ...(codebuddy ? { codebuddy } : {}),
        }];
    });
    const byAgent = new Map(agents.map(entry => [entry.agent, entry]));
    let codebuddy = view.codebuddy;
    if (view.codebuddy) {
        const entry = byAgent.get('codebuddy');
        const current = view.codebuddy.currentModel;
        codebuddy = entry && policy.agents.some(row => row.agent === 'codebuddy')
            ? filterCodeBuddyDetails(view.codebuddy, policy, 'codebuddy', new Set([...entry.models,
                ...(current && !hiddenDotDispatchModels(policy, 'codebuddy').has(current) ? [current] : [])]))
            : entry ? view.codebuddy : undefined;
    }
    const defaultAgent = agents.some(entry => entry.agent === view.defaultAgent)
        ? view.defaultAgent : agents[0]?.agent ?? view.defaultAgent;
    return { defaultAgent, agents, ...(codebuddy ? { codebuddy } : {}) };
}

/**
 * Resolve requested options against the worker allowlist and the grant's own
 * approved subset. The allowlists constrain *overrides*; the ambient defaults
 * (what the owner's automation already launches with no options) stay valid,
 * except that the owner's account policy may hide them: a hidden default model
 * is replaced by a visible one and a hidden default effort by a visible level,
 * so an omitted option never resolves back to a hidden choice.
 */
export function resolveTaskOptions(requested: TaskOptions, workerPolicy: LaunchOptionsPolicy | undefined,
    grantOptions: ConnectionOptions | undefined, defaultAgent: string, catalog: OptionCatalogEntry[],
    dispatchPolicy?: DotDispatchModelsPolicy): ResolvedTaskOptions {
    const entry = (agent: string) => {
        const found = catalog.find(c => c.agent === agent);
        if (!found) throw new OptionsDenied('CATALOG_REFRESH_REQUIRED');
        return found;
    };
    const defaultsOf = (agent: string): ResolvedTaskOptions => {
        const c = entry(agent);
        const model = ambientDispatchModel(dispatchPolicy, c, undefined, () => false);
        const permissionMode = ambientDispatchPermissionMode(dispatchPolicy, c);
        if (model === undefined || permissionMode === undefined
            || (agent === 'agy' && !c.permissionModes.includes(permissionMode))) throw new OptionsDenied();
        return { agent: c.agent, model, permissionMode, effort: ambientDispatchEffort(dispatchPolicy, c, model) };
    };
    const agent = requested.agent ?? dispatchDefaultAgent(dispatchPolicy, defaultAgent, catalog);
    const anyOverride = requested.agent !== undefined || requested.model !== undefined
        || requested.permissionMode !== undefined || requested.effort !== undefined || requested.speed !== undefined;
    // Legacy workers without an allowlist keep the old fixed-launch behaviour.
    if (!workerPolicy) {
        if (anyOverride) throw new OptionsDenied();
        return defaultsOf(agent);
    }
    const workerAgent = agentPolicy(workerPolicy, agent, dispatchPolicy);
    if (!workerAgent) throw new OptionsDenied();
    const grantAgent = grantOptions?.agents.find(a => a.agent === agent);
    if (grantOptions && !grantAgent) throw new OptionsDenied();
    const c = entry(agent);
    if (!safeAmbientMode(workerPolicy, c)) throw new OptionsDenied('PERMISSION_UNAUTHORIZED');
    if (!dispatchableModels(dispatchPolicy, c)) throw new OptionsDenied('MODEL_UNAVAILABLE');
    // Automatic permission resolution uses the owner's saved default when it
    // remains visible and inside both allowlists, otherwise the old ambient
    // rule. An explicit request below still wins. A replacement forced by the
    // visibility policy must also be allowed by the worker and the grant;
    // otherwise there is no safe permission default and dispatch fails instead
    // of silently promoting access.
    const allowedPermissions = new Set(permittedPermissionModes(c, workerAgent.permissionModes, grantAgent?.permissionModes));
    const defaultPermission = dispatchDefaultPermissionMode(dispatchPolicy, c, allowedPermissions);
    if (defaultPermission === undefined) throw new OptionsDenied('PERMISSION_UNAUTHORIZED');
    const workerModels = workerAgent.modelSource === 'machine' ? new Set(c.models) : expandModelSet(c, workerAgent.models);
    const grantModels = !grantAgent || grantAgent.modelSource === 'machine' ? undefined : expandModelSet(c, grantAgent.models);
    const allowedModel = (model: string) => model === c.defaultModel || (workerModels.has(model) && (!grantModels || grantModels.has(model)));
    const defaultModel = ambientDispatchModel(dispatchPolicy, c, undefined, allowedModel);
    let requestedModel: string | undefined;
    if (requested.model !== undefined) {
        const resolvedRequest = canonicalizeCatalogModel(c, requested.model);
        if (resolvedRequest.status !== 'matched') throw new OptionsDenied('MODEL_UNAVAILABLE');
        requestedModel = resolvedRequest.model;
    }
    const saved = dotDispatchModelsAgent(dispatchPolicy, agent);
    if (!requestedModel && saved?.defaultModel) {
        const chosen = canonicalizeCatalogModel(c, saved.defaultModel);
        if (chosen.status !== 'matched' || chosen.model !== defaultModel) throw new OptionsDenied('MODEL_UNAVAILABLE');
    }
    const model = requestedModel ?? defaultModel;
    if (model === undefined) throw new OptionsDenied('MODEL_UNAVAILABLE');
    if (requested.speed && (agent !== 'codex' || (requested.speed === 'fast'
        && !c.fastModels?.includes(model === 'default' ? c.currentModel ?? model : model)))) throw new OptionsDenied('SPEED_UNSUPPORTED');
    const resolved: ResolvedTaskOptions = { agent, model, ...(requested.speed ? { speed: requested.speed } : {}),
        permissionMode: requested.permissionMode ?? defaultPermission,
        effort: requested.effort ?? ambientDispatchEffort(dispatchPolicy, c, model, defaultModel) };
    if (!requested.effort && saved?.defaultEffort) {
        // A higher-priority model may displace an incompatible level, but a
        // stale saved pair must not silently resolve to an unrelated default.
        if (exposedDispatchEfforts(dispatchPolicy, c, model)?.includes(saved.defaultEffort)) {
            resolved.effort = saved.defaultEffort;
        } else if (!requestedModel || requestedModel === defaultModel) {
            throw new OptionsDenied('EFFORT_UNSUPPORTED');
        }
    }
    // A stream-only AGY has no implicit approval mode. Only a permitted explicit
    // choice or an owner-selected default can use its advertised mode.
    if (agent === 'agy' && !c.permissionModes.includes(resolved.permissionMode)) throw new OptionsDenied('PERMISSION_UNAUTHORIZED');
    const check = (value: string, requestedValue: string | undefined, workerList: ReadonlySet<string> | string[], grantList: ReadonlySet<string> | string[] | undefined, catalogList: string[]) => {
        if (requestedValue === undefined) return; // Ambient default, see doc comment.
        const has = (collection: ReadonlySet<string> | string[]) => Array.isArray(collection) ? collection.includes(value) : collection.has(value);
        if (!has(workerList)) throw new OptionsDenied('MODEL_UNAVAILABLE');
        if (grantList && !has(grantList)) throw new OptionsDenied('MODEL_UNAVAILABLE');
        // A live catalog rejects values the agent does not actually offer.
        if ((catalogList.length || agent === 'codebuddy') && !catalogList.includes(value)) throw new OptionsDenied('MODEL_UNAVAILABLE');
    };
    check(resolved.model, requestedModel, workerModels, grantModels, c.models);
    // The owner's policy narrows discovery and dispatch independently of the
    // worker/grant allowlists; an explicit request for a hidden value fails
    // instead of silently falling back to a different model or effort.
    if (requestedModel !== undefined) {
        const hiddenModels = expandModelSet(c, hiddenDotDispatchModels(dispatchPolicy, agent));
        const nativeDefault = c.currentModel ?? c.codebuddy?.currentModel;
        if (hiddenModels.has(requestedModel)
            || (requestedModel === 'default' && !!nativeDefault && hiddenModels.has(nativeDefault))) throw new OptionsDenied('MODEL_UNAVAILABLE');
    }
    if (requested.permissionMode !== undefined
        && hiddenDotDispatchPermissionModes(dispatchPolicy, agent).has(requested.permissionMode)) throw new OptionsDenied('PERMISSION_UNAUTHORIZED');
    if (requested.permissionMode !== undefined && !allowedPermissions.has(resolved.permissionMode)) throw new OptionsDenied('PERMISSION_UNAUTHORIZED');
    const efforts = exposedDispatchEfforts(dispatchPolicy, c, resolved.model);
    if (agent === 'agy') {
        // The display name can itself select a level, even with no effort flag.
        // A global union must not authorize a level missing from the model's row.
        const native = model === 'default' ? c.currentModel ?? model : model;
        const variant = agyDispatchVariant(native).effort;
        const level = resolved.effort || variant;
        if (!c.models.includes(model)) throw new OptionsDenied('MODEL_UNAVAILABLE');
        if (c.defaultPermissionMode !== 'default') throw new OptionsDenied('PERMISSION_UNAUTHORIZED');
        if (variant && level !== variant) throw new OptionsDenied('EFFORT_UNSUPPORTED');
        if (level && !efforts?.includes(level)) throw new OptionsDenied('EFFORT_UNSUPPORTED');
        if (level && c.modelEfforts && !(c.modelEfforts[model] ?? c.modelEfforts[native])?.includes(level))
            throw new OptionsDenied('EFFORT_UNSUPPORTED');
    } else if (agent === 'codebuddy') {
        if (requested.effort !== undefined && !efforts?.includes(requested.effort)) throw new OptionsDenied('EFFORT_UNSUPPORTED');
    } else if (requested.effort !== undefined && (((c.modelEfforts || c.efforts.length) && !(efforts ?? []).includes(resolved.effort))
        || hiddenEffortsForModel(dispatchPolicy, c, resolved.model).has(resolved.effort))) {
        throw new OptionsDenied('EFFORT_UNSUPPORTED');
    }
    return resolved;
}

// Keep the v1 agent rows stable for strict older hosts. Only send exceptions for
// models that survived both the grant and account policy, never the raw daemon map.
export function dispatchOptionCatalog(catalog: OptionCatalog, worker: LaunchOptionsPolicy | undefined,
    grant: ConnectionOptions | undefined, policy: DotDispatchModelsPolicy | undefined) {
    const view = filterCatalogForDispatchPolicy(filterCatalogForGrant(catalog, worker, grant, policy), policy, catalog.agents);
    if (!worker) return { ...view, fixedAgent: true };
    // A grant may omit the Worker's ambient executor. Don't present the first
    // remaining executor as inherited when a launch without options would fail.
    const defaultAgent = dispatchDefaultAgent(policy, catalog.defaultAgent, catalog.agents);
    const modelOptions = view.agents.flatMap(entry => {
        const source = catalog.agents.find(row => row.agent === entry.agent)!;
        const allowed = agentPolicy(worker, entry.agent)!;
        const scope = grant?.agents.find(row => row.agent === entry.agent);
        const workerSet = allowed.modelSource === 'machine' ? undefined : expandModelSet(source, allowed.models);
        const grantSet = !scope || scope.modelSource === 'machine' ? undefined : expandModelSet(source, scope.models);
        return [...new Set([...entry.models, entry.defaultModel])].flatMap(model => {
            const selectable = (!workerSet || workerSet.has(model))
                && (!grantSet || grantSet.has(model)) && entry.models.includes(model);
            // A provider can advertise models before it returns their effort levels.
            const actual = model === 'default' ? source.currentModel ?? model : model;
            const unconfirmed = source.modelEfforts && !source.modelEfforts[model] && !source.modelEfforts[actual];
            const efforts = unconfirmed ? undefined : exposedDispatchEfforts(policy, source, model);
            const defaultEffort = ambientDispatchEffort(policy, source, model, entry.defaultModel);
            const label = source.modelLabels?.[model];
            const hasLabel = Boolean(label && label !== model);
            const aliases = hasLabel && launchModelValue.safeParse(label).success ? [label!] : undefined;
            // CodeBuddy already publishes native per-model choices.
            const native = entry.agent === 'codebuddy';
            const levels = native ? codeBuddyModelEfforts(view.codebuddy, model) : entry.efforts;
            const fallback = native ? defaultCodeBuddyEffort(levels) ?? '' : entry.defaultEffort;
            const supportsFast = entry.agent === 'codex' && source.fastModels?.includes(actual);
            if (!supportsFast && !hasLabel && selectable && defaultEffort === fallback && efforts?.length === levels?.length
                && (!efforts || efforts.every((level, i) => level === levels?.[i]))) return [];
            return [{
                agent: entry.agent,
                model,
                ...(supportsFast ? { supportsFast: true as const } : {}),
                ...(hasLabel ? { label } : {}),
                ...(aliases ? { aliases } : {}),
                efforts,
                defaultEffort,
                ...(!selectable ? { selectable: false as const } : {}),
            }];
        });
    });
    return { ...view, defaultAgent, ...(modelOptions.length ? { modelOptions } : {}) };
}

/** Owner-only capability evidence. The ordinary v1 rows keep their existing meaning for older apps. */
export function ownerDispatchCatalog(catalog: OptionCatalog, worker?: LaunchOptionsPolicy, grant?: ConnectionOptions) {
    const baseline = dispatchOptionCatalog(catalog, worker, grant, undefined);
    if (!worker) return baseline;
    const automatic = catalog.agents.filter(entry => worker.agentSource === 'machine'
        && !worker.agents.some(row => row.agent === entry.agent) && safeAmbientMode(worker, entry));
    // Simulate explicit consent solely to compute the editable ceiling, still bounded by the connection.
    const editable = dispatchOptionCatalog(catalog, worker, grant, { version: 1, agents: automatic.map(entry => ({
        agent: entry.agent, hiddenModels: [], hiddenEfforts: {}, approvedModes: entry.permissionModes,
    })) });
    return { ...baseline, management: { ...editable, automatic: automatic.map(row => row.agent),
        supported: catalog.agents, unavailable: catalog.unavailable } };
}

/** A connection may only narrow the worker's own allowlist. */
export function validateGrantOptions(requested: ConnectionOptions | undefined, workerPolicy: LaunchOptionsPolicy | undefined): boolean {
    if (!requested) return true;
    if (!workerPolicy) return false;
    return requested.agents.every(grantAgent => {
        const workerAgent = agentPolicy(workerPolicy, grantAgent.agent);
        return !!workerAgent
            && (!grantAgent.modelSource || workerAgent.modelSource === 'machine')
            && (workerAgent.modelSource === 'machine' || grantAgent.models.every(m => workerAgent.models.includes(m)))
            && grantAgent.permissionModes.every(p => workerAgent.permissionModes.includes(p));
    });
}
