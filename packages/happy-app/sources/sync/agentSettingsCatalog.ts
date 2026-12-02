import type { AgentKey } from './agentDefaults';
import type { MachineChoice } from './machineChoices';
import type { MachineMetadata } from './storageTypes';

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

/**
 * Pick the preferred machine's metadata for an agent's model/permission catalog.
 */
export function selectAgentCatalogMetadata(
    choices: readonly MachineChoice[],
    agent: AgentKey,
): MachineMetadata | undefined {
    return choices.find(({ happyMachine }) => hasAgentCatalog(happyMachine?.metadata, agent))
        ?.happyMachine?.metadata ?? undefined;
}
