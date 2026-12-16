import type { AgentKey } from './agentDefaults';
import type { MachineChoice } from './machineChoices';
import type { MachineMetadata } from './storageTypes';

/** Daemons refresh model catalogs every ~5 minutes; keep a recent one usable for up to 30. */
export const AGENT_CATALOG_FRESHNESS_MS = 30 * 60 * 1000;

function hasAgentCatalog(metadata: MachineMetadata | null | undefined, agent: AgentKey): boolean {
    if (!metadata) return false;
    switch (agent) {
        case 'codebuddy':
            return Boolean(metadata.codebuddyOptions);
        case 'codex':
            return Boolean(metadata.codexModels?.options.length);
        case 'agy':
            return Boolean(metadata.agyModels?.options.length);
        case 'claude':
            return Boolean(metadata.claudeModels);
        default:
            return false;
    }
}

function catalogDetectedAt(metadata: MachineMetadata, agent: AgentKey): number | null {
    switch (agent) {
        case 'codex': return metadata.codexModels?.detectedAt ?? null;
        case 'agy': return metadata.agyModels?.detectedAt ?? null;
        case 'claude': return metadata.claudeModels?.detectedAt ?? null;
        default: return null;
    }
}

/**
 * Sort machine choices stably for the agent-defaults screen.
 *
 * Online machines are ordered deterministically by name and ID instead of
 * `activeAt`, because daemon heartbeats bump `activeAt` every ~20s and would
 * otherwise reorder machines and flip whichever catalog is selected.
 */
export function sortAgentSettingsMachineChoices(choices: readonly MachineChoice[]): MachineChoice[] {
    return [...choices].sort((left, right) => (
        Number(right.online) - Number(left.online)
        || (!left.online && !right.online ? right.activeAt - left.activeAt : 0)
        || left.name.localeCompare(right.name)
        || left.id.localeCompare(right.id)
    ));
}

export type AgentCatalogSource = {
    metadata: MachineMetadata;
    machineId: string;
    machineName: string;
    online: boolean;
    detectedAt: number | null;
    fresh: boolean;
};

/**
 * Pick the preferred machine's catalog for the agent-defaults screen.
 *
 * The screen has no single target machine. Choose an online machine with a
 * catalog first (offline metadata never overrides an online one), prefer a
 * freshly detected catalog, and keep the deterministic online order stable
 * between refreshes so heartbeats do not flip the source.
 */
export function selectAgentCatalogSource(
    choices: readonly MachineChoice[],
    agent: AgentKey,
    now: number = Date.now(),
): AgentCatalogSource | undefined {
    const candidates: AgentCatalogSource[] = [];
    for (const choice of sortAgentSettingsMachineChoices(choices)) {
        const machine = choice.happyMachine;
        if (!machine?.metadata || !hasAgentCatalog(machine.metadata, agent)) continue;
        const detectedAt = catalogDetectedAt(machine.metadata, agent);
        candidates.push({
            metadata: machine.metadata,
            machineId: machine.id,
            machineName: choice.name,
            online: choice.online,
            detectedAt,
            fresh: detectedAt != null && now - detectedAt <= AGENT_CATALOG_FRESHNESS_MS,
        });
    }
    const online = candidates.filter(candidate => candidate.online);
    const pool = online.length > 0 ? online : candidates;
    return pool.find(candidate => candidate.fresh) ?? pool[0];
}

/**
 * Pick the preferred machine's metadata for an agent's model/permission catalog.
 */
export function selectAgentCatalogMetadata(
    choices: readonly MachineChoice[],
    agent: AgentKey,
    now: number = Date.now(),
): MachineMetadata | undefined {
    return selectAgentCatalogSource(choices, agent, now)?.metadata;
}
