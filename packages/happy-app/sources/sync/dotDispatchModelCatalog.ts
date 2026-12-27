import {
    dispatchModelOptionsSchema, dispatchDefaultPermissionMode, emptyDotDispatchModelsPolicy,
    dotDispatchModelsAgent, expandDispatchPolicyModelSet, resolveDispatchPolicyModelKey,
    type DotDispatchModelsPolicy, type ModelIdentityCandidate,
} from '@slopus/happy-wire';
import { effortDisplayName, getMachinePermissionModes } from '@/components/modelModeOptions';
import { sortPermissionModes } from '@/utils/permissionModeLabels';
import { z } from 'zod';
import { dispatchModelEfforts, dotDispatchCatalog, dotDispatchTarget, type DotDispatchTarget } from './testloopDots';
import type { Machine } from './storageTypes';

export type DotDispatchEffort = { key: string; label: string };
export type DotDispatchPermissionMode = { key: string; label: string; description?: string | null };
export type DotDispatchModel = {
    model: string;
    label: string;
    efforts: DotDispatchEffort[];
    hiddenByAlias: boolean;
    hidden: boolean;
    hiddenEfforts: string[];
};
export type DotDispatchAgentCatalog = {
    agent: string;
    label: string;
    models: DotDispatchModel[];
    availableModels: DotDispatchModel[];
    systemModel?: DotDispatchModel;
    savedDefaultModel?: string;
    modelIdentities: ModelIdentityCandidate[];
    effectivePermission?: string;
    permissionModes: DotDispatchPermissionMode[];
    automatic: boolean;
    allowedModes: string[];
};

const agentOrder = ['codex', 'claude', 'agy', 'codebuddy'] as const;
const agentLabels: Record<string, string> = { codex: 'Codex', claude: 'Claude', agy: 'Antigravity', codebuddy: 'CodeBuddy' };

const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const dispatchTargetsSchema = z.object({
    revisions: z.record(dotDispatchTarget.shape.machineID, revision),
    targets: z.array(dotDispatchTarget.extend({ workerName: z.string(), name: z.string(), online: z.boolean() }))
        .refine(rows => new Set(rows.map(row => row.connectionID)).size === rows.length),
});
export type DispatchTargets = z.infer<typeof dispatchTargetsSchema>;
export type DispatchTarget = DispatchTargets['targets'][number];

const permission = z.string().min(1).max(128);
const editorCatalog = dotDispatchCatalog.extend({
    ...dotDispatchTarget.shape,
    machinePolicy: z.literal(1),
    agents: z.array(dotDispatchCatalog.shape.agents.element.extend({
        agent: z.enum(agentOrder), permissionModes: z.array(permission).max(32), defaultPermissionMode: permission,
    })).max(agentOrder.length).refine(rows => new Set(rows.map(row => row.agent)).size === rows.length),
    modelOptions: dispatchModelOptionsSchema.optional(),
});
const dispatchCatalogSchema = editorCatalog.extend({
    management: editorCatalog.omit({ machineID: true, machinePolicy: true, connectionID: true }).extend({
        automatic: z.array(z.string()),
        unavailable: z.array(z.object({ agent: z.string(), reason: z.enum(['not_installed', 'authentication', 'refresh']) })).optional(),
        supported: z.array(z.object({
            agent: z.string(), models: z.array(z.string()), permissionModes: z.array(z.string()), efforts: z.array(z.string()),
            codebuddy: z.object({ models: z.array(z.object({
                model: z.string(), maxInputTokens: z.number().optional(),
                contextWindow: z.object({ values: z.array(z.string()) }).optional(),
            })) }).optional(),
        })),
    }).optional(),
});
export type AuthorizedDispatchCatalog = z.infer<typeof dispatchCatalogSchema>;

export const machineCatalogSchema = z.object({
    machineID: dotDispatchTarget.shape.machineID, revision,
    catalogs: z.array(z.object({
        connectionIDs: z.array(dotDispatchTarget.shape.connectionID).min(1),
        catalog: dispatchCatalogSchema.omit({ connectionID: true }),
    })).min(1),
});

export function readDispatchCatalog(target: DotDispatchTarget, response: unknown): AuthorizedDispatchCatalog {
    const catalog = dispatchCatalogSchema.parse(response);
    if (catalog.machineID !== target.machineID || catalog.connectionID !== target.connectionID) throw Error('SCOPE_DENIED');
    return catalog;
}

function buildModelIdentities(
    entryModels: readonly string[],
    defaultModel: string,
    modelOptions?: readonly { model: string; label?: string; aliases?: readonly string[] }[],
    metadataOptions?: readonly { code: string; value?: string | null }[],
): ModelIdentityCandidate[] {
    return [...new Set([...entryModels, defaultModel])].map(model => {
        const option = modelOptions?.find(item => item.model === model);
        const rawLabel = model === 'default'
            ? undefined
            : (option?.label ?? metadataOptions?.find(item => item.code === model)?.value ?? undefined);
        const label = rawLabel && rawLabel !== model ? rawLabel : undefined;
        const aliases = [...new Set([
            ...(option?.aliases ?? []),
            ...(label ? [label] : []),
        ])].filter(alias => alias !== model);
        return {
            model,
            ...(label ? { label } : {}),
            ...(aliases.length ? { aliases } : {}),
        };
    });
}

function hiddenEffortsForCatalogModel(
    agent: string,
    identities: readonly ModelIdentityCandidate[],
    hiddenEffortsMap: Readonly<Record<string, string[]>> | undefined,
    model: string,
    native?: string,
): string[] {
    if (!hiddenEffortsMap) return [];
    const out = new Set<string>(hiddenEffortsMap[model] ?? []);
    for (const [rawKey, levels] of Object.entries(hiddenEffortsMap)) {
        if (rawKey === model) continue;
        if (native && native !== model && rawKey === native) {
            for (const level of levels) out.add(level);
            continue;
        }
        const resolved = resolveDispatchPolicyModelKey(agent, rawKey, identities);
        if (resolved.status === 'matched' && (resolved.model === model || (native && native !== model && resolved.model === native))) {
            for (const level of levels) out.add(level);
        }
    }
    return [...out];
}

function isSameCatalogModel(
    agent: string,
    rawKey: string,
    targetModel: string,
    identities?: readonly ModelIdentityCandidate[],
): boolean {
    if (rawKey === targetModel) return true;
    if (!identities) return false;
    const resolved = resolveDispatchPolicyModelKey(agent, rawKey, identities);
    return resolved.status === 'matched' && resolved.model === targetModel;
}

// Only the fresh Worker/grant intersection supplies choices. Local metadata can
// improve labels, never add an executor, model, effort or permission.
export function collectDotDispatchCatalog(
    catalog: AuthorizedDispatchCatalog,
    machine?: Machine,
    policy?: DotDispatchModelsPolicy,
    translate: (key: any) => string = () => '',
): DotDispatchAgentCatalog[] {
    if (catalog.fixedAgent) return [];
    const metadata = machine?.id === catalog.machineID ? machine.metadata : undefined;
    const view = catalog.management ?? catalog;
    return view.agents.map(entry => {
        const agent = entry.agent;
        const row = dotDispatchModelsAgent(policy, agent);
        const native = agent === 'codebuddy' ? view.codebuddy?.currentModel
            : agent === 'claude' ? metadata?.claudeModels?.currentCode : agent === 'agy' ? metadata?.agyModels?.currentCode : undefined;
        const names = agent === 'codebuddy' ? metadata?.codebuddyOptions?.models
            : agent === 'claude' ? metadata?.claudeModels?.options
            : agent === 'agy' ? metadata?.agyModels?.options : metadata?.codexModels?.options;
        const modelOptions = view.modelOptions?.filter(item => item.agent === agent);
        const modelIdentities = buildModelIdentities(entry.models, entry.defaultModel, modelOptions, names);
        const hiddenSet = expandDispatchPolicyModelSet(agent, modelIdentities, row?.hiddenModels ?? []);
        const models = entry.models.map(model => {
            const alias = model === 'default' && native && entry.models.includes(native) ? native : undefined;
            const aliasLabel = alias
                ? (modelOptions?.find(item => item.model === alias)?.label ?? names?.find(item => item.code === alias)?.value ?? alias)
                : undefined;
            const name = model === 'default' ? (aliasLabel ? `默认模型 · ${aliasLabel}` : '默认模型')
                : modelOptions?.find(item => item.model === model)?.label
                    || names?.find(item => item.code === model)?.value
                    || model;
            const profile = catalog.management?.supported.find(item => item.agent === agent)?.codebuddy?.models.find(item => item.model === (alias ?? model));
            const window = profile?.contextWindow?.values.join('/') || profile?.maxInputTokens;
            const label = window ? `${name} · 上下文 ${window}` : name;
            const levels = dispatchModelEfforts(view, { ...entry, modelOptions }, model).values;
            const hiddenByAlias = model === 'default' && !!native && native !== model && hiddenSet.has(native);
            const hidden = hiddenSet.has(model);
            const hiddenEfforts = hiddenEffortsForCatalogModel(agent, modelIdentities, row?.hiddenEfforts, model, model === 'default' ? (native ?? undefined) : undefined);
            return { model, label, hiddenByAlias, hidden, hiddenEfforts, efforts: levels.map(key => ({ key, label: effortDisplayName(key) })) };
        });
        const visible = models.flatMap(item => {
            if (item.hidden || item.hiddenByAlias) return [];
            return [{ ...item, efforts: item.efforts.filter(e => !item.hiddenEfforts.includes(e.key)) }];
        });
        const availableModels = visible.filter(item =>
            !modelOptions?.some(option => option.model === item.model && option.selectable === false));
        const modes = getMachinePermissionModes(agent, metadata, translate);
        const permissionModes = sortPermissionModes(entry.permissionModes.map(key => {
            const mode = modes.find(item => item.key === key);
            return { key, name: mode?.name || key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase()), description: mode?.description };
        })).map(mode => ({ key: mode.key, label: mode.name, description: mode.description }));
        const systemModel = visible.find(item => item.model === entry.defaultModel)
            ?? (hiddenSet.has(entry.defaultModel) || (entry.defaultModel === 'default' && !!native && hiddenSet.has(native))
                ? availableModels[0] : undefined);
        const resolvedDefault = row?.defaultModel
            ? resolveDispatchPolicyModelKey(agent, row.defaultModel, modelIdentities)
            : undefined;
        const savedDefaultModel = resolvedDefault?.status === 'matched' ? resolvedDefault.model : row?.defaultModel;
        const automatic = catalog.management?.automatic.includes(agent) ?? false;
        const allowedModes = entry.permissionModes.filter(mode => !row?.hiddenPermissionModes?.includes(mode)
            && (!automatic || mode === 'default' || row?.approvedModes?.includes(mode)));
        return { agent, automatic, allowedModes, label: agentLabels[agent], models, availableModels, systemModel, savedDefaultModel, modelIdentities, permissionModes,
            effectivePermission: row?.disabled ? undefined : dispatchDefaultPermissionMode(policy, entry, new Set(allowedModes)) };
    }).sort((left, right) => agentOrder.indexOf(left.agent) - agentOrder.indexOf(right.agent));
}

function replaceAgent(policy: DotDispatchModelsPolicy, agent: string, patch: Partial<DotDispatchModelsPolicy['agents'][number]>) {
    const previous = dotDispatchModelsAgent(policy, agent);
    return normalizedPolicy({ version: 1, agents: [...policy.agents.filter(row => row.agent !== agent),
        { hiddenModels: [], hiddenEfforts: {}, ...previous, agent, ...patch }] });
}

export function withDispatchModelDefaults(
    policy: DotDispatchModelsPolicy,
    agent: string,
    defaultModel?: string,
    defaultEffort?: string,
    identities?: readonly ModelIdentityCandidate[],
) {
    const resolved = defaultModel && identities
        ? resolveDispatchPolicyModelKey(agent, defaultModel, identities)
        : undefined;
    const canonicalModel = resolved?.status === 'matched' ? resolved.model : defaultModel;
    return replaceAgent(policy, agent, { defaultModel: canonicalModel, defaultEffort });
}

/**
 * Normalize uniquely matched legacy model keys (display names / aliases) to canonical catalog IDs.
 * Ambiguous, unconfirmed, or other-agent entries are kept intact so nothing is silently dropped.
 */
export function migrateDispatchPolicyForCatalog(
    policy: DotDispatchModelsPolicy,
    catalog: readonly DotDispatchAgentCatalog[],
): DotDispatchModelsPolicy {
    const byAgent = new Map(catalog.map(item => [item.agent, item]));
    return normalizedPolicy({
        version: 1,
        agents: policy.agents.map(row => {
            const entry = byAgent.get(row.agent);
            if (!entry) return row;
            const canonicalize = (raw: string) => {
                const resolved = resolveDispatchPolicyModelKey(row.agent, raw, entry.modelIdentities);
                return resolved.status === 'matched' ? resolved.model : raw;
            };
            const hiddenModels = [...new Set(row.hiddenModels.map(canonicalize))];
            const hiddenEfforts: Record<string, string[]> = {};
            for (const [rawKey, levels] of Object.entries(row.hiddenEfforts)) {
                const key = canonicalize(rawKey);
                hiddenEfforts[key] = [...new Set([...(hiddenEfforts[key] ?? []), ...levels])];
            }
            const defaultModel = row.defaultModel ? canonicalize(row.defaultModel) : undefined;
            return {
                ...row,
                hiddenModels,
                hiddenEfforts,
                ...(defaultModel ? { defaultModel } : {}),
            };
        }),
    });
}

function normalizedPolicy(policy: DotDispatchModelsPolicy): DotDispatchModelsPolicy {
    return {
        version: 1,
        agents: policy.agents.flatMap(row => {
            const hiddenModels = [...new Set(row.hiddenModels)];
            const hiddenEfforts: Record<string, string[]> = {};
            for (const [model, efforts] of Object.entries(row.hiddenEfforts)) {
                const list = [...new Set(efforts)];
                if (list.length) hiddenEfforts[model] = list;
            }
            const hiddenPermissionModes = [...new Set(row.hiddenPermissionModes ?? [])];
            const { defaultPermissionMode } = row;
            const defaultModel = row.defaultModel && !hiddenModels.includes(row.defaultModel) ? row.defaultModel : undefined;
            const defaultEffort = (!row.defaultModel || defaultModel) && !hiddenEfforts[defaultModel ?? 'default']?.includes(row.defaultEffort ?? '')
                ? row.defaultEffort : undefined;
            return row.disabled || row.approvedModes?.length || hiddenModels.length || Object.keys(hiddenEfforts).length || hiddenPermissionModes.length || defaultPermissionMode || defaultModel || defaultEffort
                ? [{ agent: row.agent, hiddenModels, hiddenEfforts, hiddenPermissionModes,
                    ...(row.disabled ? { disabled: true as const } : {}),
                    ...(row.approvedModes?.length ? { approvedModes: row.approvedModes } : {}),
                    ...(defaultPermissionMode ? { defaultPermissionMode } : {}),
                    ...(defaultModel ? { defaultModel } : {}), ...(defaultEffort ? { defaultEffort } : {}) }] : [];
        }),
    };
}

/** One model's visibility, keeping every other agent/model choice and ambiguous/unknown legacy keys as-is. */
export function withDispatchModelVisible(
    policy: DotDispatchModelsPolicy,
    agent: string,
    model: string,
    visible: boolean,
    identities?: readonly ModelIdentityCandidate[],
): DotDispatchModelsPolicy {
    const row = dotDispatchModelsAgent(policy, agent);
    const hiddenModels = new Set((row?.hiddenModels ?? []).filter(raw => !isSameCatalogModel(agent, raw, model, identities)));
    if (!visible) hiddenModels.add(model);
    const hiddenEfforts = { ...(row?.hiddenEfforts ?? {}) };
    // Hiding a model also hides its effort choices; re-showing it does not
    // resurrect old effort hides the owner cannot see anymore.
    if (!visible) {
        for (const rawKey of Object.keys(hiddenEfforts)) {
            if (isSameCatalogModel(agent, rawKey, model, identities)) delete hiddenEfforts[rawKey];
        }
    }
    const defaultModel = row?.defaultModel && !visible && isSameCatalogModel(agent, row.defaultModel, model, identities)
        ? undefined : row?.defaultModel;
    const defaultEffort = !visible && defaultModel === undefined && row?.defaultModel ? undefined : row?.defaultEffort;
    return replaceAgent(policy, agent, { hiddenModels: [...hiddenModels], hiddenEfforts, defaultModel, defaultEffort });
}

/** One per-model effort level's visibility, folding uniquely matched legacy keys into the canonical model ID. */
export function withDispatchEffortVisible(
    policy: DotDispatchModelsPolicy,
    agent: string,
    model: string,
    effort: string,
    visible: boolean,
    identities?: readonly ModelIdentityCandidate[],
): DotDispatchModelsPolicy {
    const row = dotDispatchModelsAgent(policy, agent);
    // A hidden model has no exposed effort row; its choices are moot until it
    // is shown again, at which point every effort is visible again.
    if (row?.hiddenModels.some(raw => isSameCatalogModel(agent, raw, model, identities))) return policy;
    const hiddenEfforts: Record<string, string[]> = {};
    const hidden = new Set<string>();
    for (const [rawKey, levels] of Object.entries(row?.hiddenEfforts ?? {})) {
        if (isSameCatalogModel(agent, rawKey, model, identities)) {
            for (const level of levels) hidden.add(level);
        } else {
            hiddenEfforts[rawKey] = levels;
        }
    }
    if (visible) hidden.delete(effort); else hidden.add(effort);
    if (hidden.size) hiddenEfforts[model] = [...hidden];
    return replaceAgent(policy, agent, { hiddenEfforts });
}

export function withExecutorEnabled(policy: DotDispatchModelsPolicy, agent: string, enabled: boolean) {
    return replaceAgent(policy, agent, { disabled: enabled ? undefined : true });
}

/** One executor-wide permission mode's visibility. */
export function withDispatchPermissionModeVisible(
    policy: DotDispatchModelsPolicy,
    agent: string,
    mode: string,
    visible: boolean,
    automatic = false,
): DotDispatchModelsPolicy {
    const row = dotDispatchModelsAgent(policy, agent);
    const hidden = new Set(row?.hiddenPermissionModes ?? []);
    if (visible) hidden.delete(mode); else hidden.add(mode);
    // Hiding the selected default removes the override, so dispatch falls back
    // to the system rule instead of keeping a preference that is not selectable.
    const defaultPermissionMode = row?.defaultPermissionMode === mode && !visible
        ? undefined : row?.defaultPermissionMode;
    const approved = new Set(row?.approvedModes);
    if (!visible) approved.delete(mode);
    else if (automatic && mode !== 'default') approved.add(mode);
    return replaceAgent(policy, agent, { hiddenPermissionModes: [...hidden], defaultPermissionMode, approvedModes: [...approved] });
}

/** The owner's preferred default permission; undefined means follow system. */
export function withDispatchDefaultPermissionMode(
    policy: DotDispatchModelsPolicy,
    agent: string,
    mode: string | undefined,
): DotDispatchModelsPolicy {
    const row = dotDispatchModelsAgent(policy, agent);
    // A hidden mode cannot become the default; callers only offer visible rows.
    if (mode && row?.hiddenPermissionModes?.includes(mode)) return policy;
    return replaceAgent(policy, agent, { defaultPermissionMode: mode });
}

export function countDispatchDefaults(policy: DotDispatchModelsPolicy): number {
    return policy.agents.reduce((count, row) => count + Number(!!row.defaultPermissionMode) + Number(!!row.defaultModel) + Number(!!row.defaultEffort), 0);
}

export function emptyDispatchPolicy(): DotDispatchModelsPolicy {
    return { ...emptyDotDispatchModelsPolicy, agents: [] };
}

export function countHiddenDispatchChoices(policy: DotDispatchModelsPolicy): { models: number; efforts: number; permissionModes: number } {
    let models = 0, efforts = 0, permissionModes = 0;
    for (const row of policy.agents) {
        models += row.hiddenModels.length;
        permissionModes += row.hiddenPermissionModes?.length ?? 0;
        for (const list of Object.values(row.hiddenEfforts)) efforts += list.length;
    }
    return { models, efforts, permissionModes };
}
