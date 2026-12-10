import {
    emptyDotDispatchModelsPolicy,
    dotDispatchModelsAgent,
    type DotDispatchModelsPolicy,
} from '@slopus/happy-wire';
import { getEffortLevelsForModel, effortDisplayName } from '@/components/modelModeOptions';
import type { Machine, MachineMetadata } from './storageTypes';

export type DotDispatchEffort = { key: string; label: string };
export type DotDispatchModel = { model: string; label: string; efforts: DotDispatchEffort[] };
export type DotDispatchAgentCatalog = { agent: string; label: string; models: DotDispatchModel[] };

const agentOrder = ['codex', 'claude', 'agy', 'codebuddy'] as const;
const agentLabels: Record<string, string> = { codex: 'Codex', claude: 'Claude', agy: 'Antigravity', codebuddy: 'CodeBuddy' };
const DEFAULT_MODEL_LABEL = '默认模型';

/**
 * Effort levels the automation catalog can expose for one model. Claude's scale
 * is uniform; Codex and Agy publish per-model levels (Agy's automation catalog
 * uses the same three levels for every model); CodeBuddy carries its native
 * per-model options only when the ACP probe reported them.
 */
function modelEfforts(agent: string, model: string, metadata: MachineMetadata): string[] {
    if (agent === 'codebuddy') {
        return metadata.codebuddyOptions?.details?.models?.find(profile => profile.model === model)?.effortOptions ?? [];
    }
    const levels = getEffortLevelsForModel(agent, model, null, metadata).map(level => level.key);
    // Agy's automation catalog publishes the same three levels for every model.
    return agent === 'agy' && levels.length === 0 ? ['low', 'medium', 'high'] : levels;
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
): DotDispatchAgentCatalog[] {
    const agents = new Map<string, Map<string, { label: string; efforts: Set<string> }>>();
    const add = (agent: string, model: string, label: string | null | undefined, efforts: readonly string[]) => {
        if (!model) return;
        const rows = agents.get(agent) ?? new Map();
        agents.set(agent, rows);
        const row = rows.get(model) ?? { label: '', efforts: new Set<string>() };
        if (!row.label && label) row.label = label;
        for (const effort of efforts) row.efforts.add(effort);
        rows.set(model, row);
    };
    for (const machine of machines ?? []) {
        const metadata = machine.metadata;
        if (!metadata) continue;
        const availability = metadata.cliAvailability;
        if (availability?.codex !== false) {
            for (const option of metadata.codexModels?.options ?? []) add('codex', option.code, option.value, modelEfforts('codex', option.code, metadata));
        }
        if (availability?.claude !== false) {
            add('claude', 'default', DEFAULT_MODEL_LABEL, modelEfforts('claude', 'default', metadata));
            for (const option of metadata.claudeModels?.options ?? []) {
                if (option.code !== 'default') add('claude', option.code, option.value, modelEfforts('claude', option.code, metadata));
            }
        }
        if (availability?.agy !== false && metadata.agyModels) {
            add('agy', 'default', DEFAULT_MODEL_LABEL, modelEfforts('agy', 'default', metadata));
            for (const option of metadata.agyModels.options ?? []) add('agy', option.code, option.value, modelEfforts('agy', option.code, metadata));
        }
        if (availability?.codebuddy === true) {
            add('codebuddy', 'default', DEFAULT_MODEL_LABEL, modelEfforts('codebuddy', 'default', metadata));
            for (const option of metadata.codebuddyOptions?.models ?? []) {
                if (option.code !== 'default') add('codebuddy', option.code, option.value, modelEfforts('codebuddy', option.code, metadata));
            }
        }
    }
    // A saved hidden entry outlives the catalog it came from. Show it so the
    // owner can unhide it; restore-default clears such stale keys for good.
    for (const row of policy?.agents ?? []) {
        for (const model of row.hiddenModels) add(row.agent, model, model, row.hiddenEfforts[model] ?? []);
        for (const [model, efforts] of Object.entries(row.hiddenEfforts)) add(row.agent, model, model, efforts);
    }
    const ordered = [...agents.keys()].sort((a, b) => {
        const left = agentOrder.indexOf(a as typeof agentOrder[number]), right = agentOrder.indexOf(b as typeof agentOrder[number]);
        return (left < 0 ? agentOrder.length : left) - (right < 0 ? agentOrder.length : right) || a.localeCompare(b);
    });
    return ordered.map(agent => ({
        agent, label: agentLabels[agent] ?? agent,
        models: [...agents.get(agent)!.entries()].map(([model, value]) => ({
            model, label: value.label || model, efforts: effortList([...value.efforts]),
        })),
    })).filter(agent => agent.models.length > 0);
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
            return hiddenModels.length || Object.keys(hiddenEfforts).length
                ? [{ agent: row.agent, hiddenModels, hiddenEfforts }] : [];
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
    const agents = policy.agents.filter(item => item.agent !== agent);
    return normalizedPolicy({ version: 1, agents: [...agents, { agent, hiddenModels: [...hiddenModels], hiddenEfforts }] });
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
    const agents = policy.agents.filter(item => item.agent !== agent);
    return normalizedPolicy({ version: 1, agents: [...agents,
        { agent, hiddenModels: [...new Set(row?.hiddenModels ?? [])], hiddenEfforts }] });
}

export function emptyDispatchPolicy(): DotDispatchModelsPolicy {
    return { ...emptyDotDispatchModelsPolicy, agents: [] };
}

export function countHiddenDispatchChoices(policy: DotDispatchModelsPolicy): { models: number; efforts: number } {
    let models = 0, efforts = 0;
    for (const row of policy.agents) {
        models += row.hiddenModels.length;
        for (const list of Object.values(row.hiddenEfforts)) efforts += list.length;
    }
    return { models, efforts };
}
