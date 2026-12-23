import type { Machine } from './storageTypes';

// A disconnect is timestamped immediately. The database only records periodic
// heartbeats, so even a fresh GET can describe the socket that just went away.
export function mergeMachineSnapshot(next: Machine, current?: Machine): Machine {
    if (!current) return next;
    const merged = { ...next };
    if (current.activeAt >= next.activeAt) {
        merged.active = current.active;
        merged.activeAt = current.activeAt;
        merged.reconnecting = current.reconnecting;
    }
    if (current.metadataVersion > next.metadataVersion) {
        merged.metadata = current.metadata;
        merged.metadataVersion = current.metadataVersion;
    }
    if (current.daemonStateVersion > next.daemonStateVersion) {
        merged.daemonState = current.daemonState;
        merged.daemonStateVersion = current.daemonStateVersion;
    }
    return merged;
}

export class MachinePresence {
    private checks = new Map<string, ReturnType<typeof setTimeout>>();

    constructor(
        private read: (id: string) => Machine | undefined,
        private write: (machine: Machine) => void,
        private probe: (id: string) => Promise<boolean>,
        private refresh: () => void,
    ) {}

    cancel(id: string) {
        clearTimeout(this.checks.get(id));
        this.checks.delete(id);
    }

    reset() {
        for (const id of this.checks.keys()) this.cancel(id);
    }

    activity(id: string, active: boolean, activeAt: number) {
        const current = this.read(id);
        if (!current) return this.refresh();
        if (activeAt < current.activeAt) return;
        if (!active && current.reconnecting && activeAt === current.activeAt) return;
        this.cancel(id);
        // Keep existing actions available during the Relay's RPC reconnect grace.
        const reconnecting = current.active && !active;
        this.write({ ...current, active: active || reconnecting, activeAt, reconnecting });
        if (reconnecting) this.check(id);
    }

    check(id: string) {
        if (this.checks.has(id)) return;
        const before = this.read(id);
        if (!before) return;
        const finish = (online: boolean) => {
            if (this.checks.get(id) !== timer) return;
            this.cancel(id);
            const current = this.read(id);
            if (!current || current.activeAt !== before.activeAt) return;
            if (online || current.reconnecting) {
                this.write({ ...current, active: online, reconnecting: false });
            }
            if (!online && before.reconnecting) this.refresh();
        };
        // Older daemons may not implement the probe. A newer heartbeat or
        // snapshot still wins, and a silent machine cannot stay pending forever.
        const timer = setTimeout(() => finish(false), 7000);
        this.checks.set(id, timer);
        void this.probe(id).then(online => { if (online) finish(true); }).catch(() => {});
    }
}
