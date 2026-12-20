import {
    dispatchModelOptionsSchema, dispatchDefaultPermissionMode, emptyDotDispatchModelsPolicy,
    dotDispatchModelsAgent,
    type DotDispatchModelsPolicy,
} from '@slopus/happy-wire';
import { effortDisplayName, getMachinePermissionModes } from '@/components/modelModeOptions';
import { sortPermissionModes } from '@/utils/permissionModeLabels';
import { z } from 'zod';
import { dispatchModelEfforts, dotDispatchCatalog, dotDispatchTarget, type DotDispatchTarget } from './testloopDots';
import type { Machine } from './storageTypes';

export type DotDispatchEffort = { key: string; label: string };
export type DotDispatchPermissionMode = { key: string; label: string; description?: string | null };
export type DotDispatchModel = { model: string; label: string; efforts: DotDispatchEffort[]; hiddenByAlias: boolean };
export type DotDispatchAgentCatalog = {
    agent: string;
    label: string;
    models: DotDispatchModel[];
    availableModels: DotDispatchModel[];
    systemModel?: DotDispatchModel;
    effectivePermission?: string;
    permissionModes: DotDispatchPermissionMode[];
};

const agentOrder = ['codex', 'claude', 'agy', 'codebuddy'] as const;
const agentLabels: Record<string, string> = { codex: 'Codex', claude: 'Claude', agy: 'Antigravity', codebuddy: 'CodeBuddy' };

export const dispatchTargetsSchema = z.object({
    targets: z.array(dotDispatchTarget.extend({ workerName: z.string(), name: z.string(), online: z.boolean() }))
        .refine(rows => new Set(rows.map(row => row.connectionID)).size === rows.length),
});
export type DispatchTarget = z.infer<typeof dispatchTargetsSchema>['targets'][number];

const permission = z.string().min(1).max(128);
const dispatchCatalogSchema = dotDispatchCatalog.extend({
    ...dotDispatchTarget.shape,
    machinePolicy: z.literal(1),
    agents: z.array(dotDispatchCatalog.shape.agents.element.extend({
        agent: z.enum(agentOrder), permissionModes: z.array(permission).max(32), defaultPermissionMode: permission,
    })).max(agentOrder.length).refine(rows => new Set(rows.map(row => row.agent)).size === rows.length),
    modelOptions: dispatchModelOptionsSchema.optional(),
});
export type AuthorizedDispatchCatalog = z.infer<typeof dispatchCatalogSchema>;

export function readDispatchCatalog(target: DotDispatchTarget, response: unknown): AuthorizedDispatchCatalog {
    const catalog = dispatchCatalogSchema.parse(response);
    if (catalog.machineID !== target.machineID || catalog.connectionID !== target.connectionID) throw Error('SCOPE_DENIED');
    return catalog;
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
    return catalog.agents.map(entry => {
        const agent = entry.agent;
        const row = dotDispatchModelsAgent(policy, agent);
        const native = agent === 'codebuddy' ? catalog.codebuddy?.currentModel
            : agent === 'claude' ? metadata?.claudeModels?.currentCode : agent === 'agy' ? metadata?.agyModels?.currentCode : undefined;
        const names = agent === 'codebuddy' ? metadata?.codebuddyOptions?.models
            : agent === 'claude' ? metadata?.claudeModels?.options
            : agent === 'agy' ? metadata?.agyModels?.options : metadata?.codexModels?.options;
        const modelOptions = catalog.modelOptions?.filter(item => item.agent === agent);
        const models = entry.models.map(model => {
            const alias = model === 'default' && native && entry.models.includes(native) ? native : undefined;
            const aliasLabel = alias
                ? (modelOptions?.find(item => item.model === alias)?.label ?? names?.find(item => item.code === alias)?.value ?? alias)
                : undefined;
            const label = model === 'default' ? (aliasLabel ? `默认模型 · ${aliasLabel}` : '默认模型')
                : modelOptions?.find(item => item.model === model)?.label
                    || names?.find(item => item.code === model)?.value
                    || model;
            const levels = dispatchModelEfforts(catalog, { ...entry, modelOptions }, model).values;
            const hiddenByAlias = model === 'default' && !!native && native !== model && !!row?.hiddenModels.includes(native);
            return { model, label, hiddenByAlias, efforts: levels.map(key => ({ key, label: effortDisplayName(key) })) };
        });
        const visible = models.flatMap(item => {
            const model = item.model;
            const alias = model === 'default' ? native : undefined;
            if (row?.hiddenModels.includes(model) || item.hiddenByAlias) return [];
            return [{ ...item, efforts: item.efforts.filter(e => !row?.hiddenEfforts[model]?.includes(e.key)
                && !(alias && row?.hiddenEfforts[alias]?.includes(e.key))) }];
        });
        const availableModels = visible.filter(item =>
            !modelOptions?.some(option => option.model === item.model && option.selectable === false));
        const modes = getMachinePermissionModes(agent, metadata, translate);
        const permissionModes = sortPermissionModes(entry.permissionModes.map(key => {
            const mode = modes.find(item => item.key === key);
            return { key, name: mode?.name || key, description: mode?.description };
        })).map(mode => ({ key: mode.key, label: mode.name, description: mode.description }));
        const systemModel = visible.find(item => item.model === entry.defaultModel)
            ?? (row?.hiddenModels.includes(entry.defaultModel) || (entry.defaultModel === 'default' && native && row?.hiddenModels.includes(native))
                ? availableModels[0] : undefined);
        return { agent, label: agentLabels[agent], models, availableModels, systemModel, permissionModes,
            effectivePermission: dispatchDefaultPermissionMode(policy, entry) };
    }).sort((left, right) => agentOrder.indexOf(left.agent) - agentOrder.indexOf(right.agent));
}

function replaceAgent(policy: DotDispatchModelsPolicy, agent: string, patch: Partial<DotDispatchModelsPolicy['agents'][number]>) {
    const previous = dotDispatchModelsAgent(policy, agent);
    return normalizedPolicy({ version: 1, agents: [...policy.agents.filter(row => row.agent !== agent),
        { hiddenModels: [], hiddenEfforts: {}, ...previous, agent, ...patch }] });
}

export function withDispatchModelDefaults(policy: DotDispatchModelsPolicy, agent: string, defaultModel?: string, defaultEffort?: string) {
    return replaceAgent(policy, agent, { defaultModel, defaultEffort });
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
            return hiddenModels.length || Object.keys(hiddenEfforts).length || hiddenPermissionModes.length || defaultPermissionMode || defaultModel || defaultEffort
                ? [{ agent: row.agent, hiddenModels, hiddenEfforts, hiddenPermissionModes,
                    ...(defaultPermissionMode ? { defaultPermissionMode } : {}),
                    ...(defaultModel ? { defaultModel } : {}), ...(defaultEffort ? { defaultEffort } : {}) }] : [];
        }),
    };
}

/** One model's visibility, keeping every other agent/model choice as-is. */
export function withDispatchModelVisible(
    policy: DotDispatchModelsPolicy,
    agent: string,
    model: string,
    visible: boolean,
): DotDispatchModelsPolicy {
    const row = dotDispatchModelsAgent(policy, agent);
    const hiddenModels = new Set(row?.hiddenModels ?? []);
    if (visible) hiddenModels.delete(model); else hiddenModels.add(model);
    const hiddenEfforts = { ...(row?.hiddenEfforts ?? {}) };
    // Hiding a model also hides its effort choices; re-showing it does not
    // resurrect old effort hides the owner cannot see anymore.
    if (!visible) delete hiddenEfforts[model];
    return replaceAgent(policy, agent, { hiddenModels: [...hiddenModels], hiddenEfforts });
}

/** One per-model effort level's visibility. */
export function withDispatchEffortVisible(
    policy: DotDispatchModelsPolicy,
    agent: string,
    model: string,
    effort: string,
    visible: boolean,
): DotDispatchModelsPolicy {
    const row = dotDispatchModelsAgent(policy, agent);
    // A hidden model has no exposed effort row; its choices are moot until it
    // is shown again, at which point every effort is visible again.
    if (row?.hiddenModels.includes(model)) return policy;
    const hidden = new Set(row?.hiddenEfforts[model] ?? []);
    if (visible) hidden.delete(effort); else hidden.add(effort);
    const hiddenEfforts = { ...(row?.hiddenEfforts ?? {}), [model]: [...hidden] };
    if (!hidden.size) delete hiddenEfforts[model];
    return replaceAgent(policy, agent, { hiddenEfforts });
}

/** One executor-wide permission mode's visibility. */
export function withDispatchPermissionModeVisible(
    policy: DotDispatchModelsPolicy,
    agent: string,
    mode: string,
    visible: boolean,
): DotDispatchModelsPolicy {
    const row = dotDispatchModelsAgent(policy, agent);
    const hidden = new Set(row?.hiddenPermissionModes ?? []);
    if (visible) hidden.delete(mode); else hidden.add(mode);
    // Hiding the selected default removes the override, so dispatch falls back
    // to the system rule instead of keeping a preference that is not selectable.
    const defaultPermissionMode = row?.defaultPermissionMode === mode && !visible
        ? undefined : row?.defaultPermissionMode;
    return replaceAgent(policy, agent, { hiddenPermissionModes: [...hidden], defaultPermissionMode });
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
