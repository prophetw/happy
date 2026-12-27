import type { Machine } from './storageTypes';

type DisplayMachine = Pick<Machine, 'id'> & {
    metadata?: { displayName?: string; host?: string } | null;
};

export const machineShortID = (id: string) => id.length > 12 ? id.slice(0, 8) : id;

export function formatMachineLabel(machineID: string, metadata?: DisplayMachine['metadata'], workerName?: string, compact = false) {
    if (!machineID) return '';
    const short = machineShortID(machineID);
    const name = [metadata?.displayName, metadata?.host, workerName]
        .map(value => value?.trim()).find(value => value && value !== machineID && value !== short);
    if (compact && name) return name;
    return name ? `${name} · ${short}` : short;
}

// Scoped to the current account's decrypted snapshot. Never pair machines by host or path.
export function machineLabels(machines: readonly DisplayMachine[]) {
    const metadata = new Map(machines.map(machine => [machine.id, machine.metadata]));
    return (machineID: string, workerName?: string, compact = false) => formatMachineLabel(machineID, metadata.get(machineID), workerName, compact);
}
