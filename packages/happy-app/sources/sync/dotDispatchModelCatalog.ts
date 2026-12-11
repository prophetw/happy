import {
    agyDispatchModelEfforts, codeBuddyModelEfforts, DOT_CODEX_DEFAULT_MODEL, emptyDotDispatchModelsPolicy,
    dotDispatchModelsAgent,
    type DotDispatchModelsPolicy,
} from '@slopus/happy-wire';
import { getEffortLevelsForModel, effortDisplayName, getMachinePermissionModes } from '@/components/modelModeOptions';
import { sortPermissionModes } from '@/utils/permissionModeLabels';
import type { Machine, MachineMetadata } from './storageTypes';

export type DotDispatchEffort = { key: string; label: string };
export type DotDispatchPermissionMode = { key: string; label: string; description?: string | null };
export type DotDispatchModel = { model: string; label: string; efforts: DotDispatchEffort[] };
export type DotDispatchAgentCatalog = {
    agent: string;
    label: string;
    models: DotDispatchModel[];
    availableModels: DotDispatchModel[];
    systemModels: string[];
    permissionModes: DotDispatchPermissionMode[];
};

const agentOrder = ['codex', 'claude', 'agy', 'codebuddy'] as const;
const agentLabels: Record<string, string> = { codex: 'Codex', claude: 'Claude', agy: 'Antigravity', codebuddy: 'CodeBuddy' };
const DEFAULT_MODEL_LABEL = '默认模型';

/**
 * Match the worker's per-model scale, including native default aliases.
 */
function modelEfforts(agent: string, model: string, metadata: MachineMetadata): string[] {
    if (agent === 'codebuddy') {
        return codeBuddyModelEfforts(metadata.codebuddyOptions?.details, model) ?? [];
    }
    if (agent === 'agy') return agyDispatchModelEfforts(model, metadata.agyModels?.options.map(option => option.code) ?? [],
        metadata.agyModels?.currentCode);
    return getEffortLevelsForModel(agent, model, null, metadata).map(level => level.key);
}

function effortList(keys: readonly string[]): DotDispatchEffort[] {
    return [...new Set(keys)].map(key => ({ key, label: effortDisplayName(key) }));
}

/**
 * The full catalog the settings page offers for selection. It follows the data
 * the daemon's automation catalog is built from (machine model metadata and CLI
 * availability), merges machines, and re-adds every entry the saved policy
 * hides so a hidden choice always stays visible and reversible — even after the
 * live catalog stops reporting it.
 */
export function collectDotDispatchCatalog(
    machines: readonly Machine[] | null | undefined,
    policy?: DotDispatchModelsPolicy,
    translate: (key: any) => string = () => '',
): DotDispatchAgentCatalog[] {
    const agents = new Map<string, Map<string, { label: string; efforts: Set<string> }>>();
    const available = new Map<string, Map<string, { label: string; efforts: Set<string> }>>();
    const systemModels = new Map<string, Set<string>>();
    const permissions = new Map<string, Map<string, { label: string; description?: string | null }>>();
    const addTo = (target: typeof agents, agent: string, model: string, label: string | null | undefined, efforts: readonly string[]) => {
        if (!model) return;
        const rows = target.get(agent) ?? new Map();
        target.set(agent, rows);
        const row = rows.get(model) ?? { label: '', efforts: new Set<string>() };
        if (!row.label && label) row.label = label;
        for (const effort of efforts) row.efforts.add(effort);
        rows.set(model, row);
    };
    const addPermission = (agent: string, key: string, label: string | null | undefined, description?: string | null) => {
        if (!key) return;
        const rows = permissions.get(agent) ?? new Map();
        permissions.set(agent, rows);
        const row = rows.get(key) ?? { label: '', description: null };
        if (!row.label && label) row.label = label;
        if (!row.description && description) row.description = description;
        rows.set(key, row);
    };
    for (const machine of machines ?? []) {
        const metadata = machine.metadata;
        if (!metadata) continue;
        const availability = metadata.cliAvailability;
        const add = (agent: string, model: string, label: string, efforts: string[], alias?: string | null) => {
            const row = dotDispatchModelsAgent(policy, agent);
            const display = alias && alias !== model ? `${label} · ${alias}` : label;
            addTo(agents, agent, model, display, efforts);
            if (row?.hiddenModels.includes(model) || alias && row?.hiddenModels.includes(alias)) return;
            addTo(available, agent, model, display, efforts.filter(effort =>
                !row?.hiddenEfforts[model]?.includes(effort) && !(alias && row?.hiddenEfforts[alias]?.includes(effort))));
            if (model === (agent === 'codex' ? metadata.codexModels?.dispatchDefaultModel ?? DOT_CODEX_DEFAULT_MODEL : 'default')) {
                const keys = systemModels.get(agent) ?? new Set<string>();
                keys.add(model);
                systemModels.set(agent, keys);
            }
        };
        if (availability?.codex !== false) {
            for (const option of metadata.codexModels?.options ?? []) add('codex', option.code, option.value, modelEfforts('codex', option.code, metadata));
        }
        if (availability?.claude !== false) {
            add('claude', 'default', DEFAULT_MODEL_LABEL, modelEfforts('claude', 'default', metadata), metadata.claudeModels?.currentCode);
            for (const option of metadata.claudeModels?.options ?? []) {
                if (option.code !== 'default') add('claude', option.code, option.value, modelEfforts('claude', option.code, metadata));
            }
        }
        if (availability?.agy !== false && metadata.agyModels) {
            add('agy', 'default', DEFAULT_MODEL_LABEL, modelEfforts('agy', 'default', metadata), metadata.agyModels.currentCode);
            for (const option of metadata.agyModels.options ?? []) add('agy', option.code, option.value, modelEfforts('agy', option.code, metadata));
        }
        if (availability?.codebuddy === true) {
            add('codebuddy', 'default', DEFAULT_MODEL_LABEL, modelEfforts('codebuddy', 'default', metadata), metadata.codebuddyOptions?.details?.currentModel);
            for (const option of metadata.codebuddyOptions?.models ?? []) {
                if (option.code !== 'default') add('codebuddy', option.code, option.value, modelEfforts('codebuddy', option.code, metadata));
            }
        }
        // Permission modes are executor-wide, not per model. Read the same
        // machine catalog the manual pickers use; CodeBuddy only publishes
        // bypass/full-access when the current CLI actually offers them.
        if (availability?.codex !== false) {
            for (const mode of getMachinePermissionModes('codex', metadata, translate)) addPermission('codex', mode.key, mode.name, mode.description);
        }
        if (availability?.claude !== false) {
            for (const mode of getMachinePermissionModes('claude', metadata, translate)) addPermission('claude', mode.key, mode.name, mode.description);
        }
        if (availability?.agy !== false && metadata.agyModels) {
            for (const mode of getMachinePermissionModes('agy', metadata, translate)) addPermission('agy', mode.key, mode.name, mode.description);
        }
        if (availability?.codebuddy === true) {
            for (const mode of getMachinePermissionModes('codebuddy', metadata, translate)) addPermission('codebuddy', mode.key, mode.name, mode.description);
        }
    }
    // A saved hidden entry outlives the catalog it came from. Show it so the
    // owner can unhide it; restore-default clears such stale keys for good.
    for (const row of policy?.agents ?? []) {
        if ((row.defaultModel || row.defaultEffort) && !agents.has(row.agent)) agents.set(row.agent, new Map());
        for (const model of row.hiddenModels) addTo(agents, row.agent, model, model, row.hiddenEfforts[model] ?? []);
        for (const [model, efforts] of Object.entries(row.hiddenEfforts)) addTo(agents, row.agent, model, model, efforts);
        for (const mode of row.hiddenPermissionModes ?? []) addPermission(row.agent, mode, mode, null);
    }
    const ordered = [...agents.keys()].sort((a, b) => {
        const left = agentOrder.indexOf(a as typeof agentOrder[number]), right = agentOrder.indexOf(b as typeof agentOrder[number]);
        return (left < 0 ? agentOrder.length : left) - (right < 0 ? agentOrder.length : right) || a.localeCompare(b);
    });
    const modelsFrom = (source: typeof agents, agent: string) => [...source.get(agent)?.entries() ?? []].map(([model, value]) => ({
        model, label: value.label || model, efforts: effortList([...value.efforts]),
    }));
    return ordered.map(agent => ({
        agent, label: agentLabels[agent] ?? agent,
        models: modelsFrom(agents, agent), availableModels: modelsFrom(available, agent),
        systemModels: [...systemModels.get(agent) ?? []],
        permissionModes: sortPermissionModes([...permissions.get(agent)?.entries() ?? []]
            .map(([key, value]) => ({ key, name: value.label || key, description: value.description })))
            .map(mode => ({ key: mode.key, label: mode.name, description: mode.description })),
    }));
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
