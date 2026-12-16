import type { AgentKey } from './agentDefaults';
import type { MachineChoice } from './machineChoices';
import type { MachineMetadata, Session } from './storageTypes';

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
 * The machines this account actually uses for an agent, most recently used
 * first.
 *
 * Settings has no target machine of its own. Without this, two online
 * machines with different Codex versions are decided by machine name or by
 * whichever daemon probed last, so a rarely used Windows install can hide the
 * newer catalog on the machine where the person actually works. Follow the
 * latest non-archived session for the agent instead; callers fall back to the
 * online/fresh order when the account has no such history.
 */
export function preferredAgentMachineIds(
    sessions: readonly (Session | string)[] | null | undefined,
    agent: AgentKey,
): string[] {
    const latestByMachine = new Map<string, number>();
    for (const session of sessions ?? []) {
        if (typeof session === 'string') continue;
        const metadata = session.metadata;
        if (!metadata?.machineId) continue;
        if (metadata.isSideChat || metadata.lifecycleState === 'archived') continue;
        const flavor = metadata.flavor;
        const matches = agent === 'claude' ? !flavor || flavor === 'claude' : flavor === agent;
        if (!matches) continue;
        const at = Math.max(session.updatedAt || 0, session.createdAt || 0);
        if (at > (latestByMachine.get(metadata.machineId) ?? -Infinity)) {
            latestByMachine.set(metadata.machineId, at);
        }
    }
    return [...latestByMachine.entries()]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([machineId]) => machineId);
}

/**
 * Pick the preferred machine's catalog for the agent-defaults screen.
 *
 * The screen has no single target machine. Among the machines that can serve
 * the agent (online when any is online, so offline metadata never overrides
 * an online one), follow the machine the person most recently used for that
 * agent when it has a catalog. Otherwise prefer a freshly detected online
 * catalog and keep the deterministic machine order stable between refreshes
 * so heartbeats do not flip the source.
 */
export function selectAgentCatalogSource(
    choices: readonly MachineChoice[],
    agent: AgentKey,
    now: number = Date.now(),
    preferredMachineIds: readonly string[] = [],
): AgentCatalogSource | undefined {
    const candidates: Array<{ choice: MachineChoice; source: AgentCatalogSource }> = [];
    for (const choice of sortAgentSettingsMachineChoices(choices)) {
        const machine = choice.happyMachine;
        if (!machine?.metadata || !hasAgentCatalog(machine.metadata, agent)) continue;
        const detectedAt = catalogDetectedAt(machine.metadata, agent);
        candidates.push({
            choice,
            source: {
                metadata: machine.metadata,
                machineId: machine.id,
                machineName: choice.name,
                online: choice.online,
                detectedAt,
                fresh: detectedAt != null && now - detectedAt <= AGENT_CATALOG_FRESHNESS_MS,
            },
        });
    }
    const online = candidates.filter(candidate => candidate.source.online);
    const pool = online.length > 0 ? online : candidates;
    for (const machineId of preferredMachineIds) {
        const preferred = pool.find(candidate => candidate.choice.machineIds.includes(machineId));
        if (preferred) return preferred.source;
    }
    return (pool.find(candidate => candidate.source.fresh) ?? pool[0])?.source;
}

/**
 * Pick the preferred machine's metadata for an agent's model/permission catalog.
 */
export function selectAgentCatalogMetadata(
    choices: readonly MachineChoice[],
    agent: AgentKey,
    now: number = Date.now(),
    preferredMachineIds: readonly string[] = [],
): MachineMetadata | undefined {
    return selectAgentCatalogSource(choices, agent, now, preferredMachineIds)?.metadata;
}
