import { db } from "@/storage/db";
import { delay } from "@/utils/delay";
import { forever } from "@/utils/forever";
import { isShutdown, shutdownSignal } from "@/utils/shutdown";
import { activityCache } from "@/app/presence/sessionCache";
import { buildMachineActivityEphemeral, buildSessionActivityEphemeral, eventRouter } from "@/app/events/eventRouter";

// Live sessions send heartbeats every 2s and live machines every 20s, with DB flushes every ~30-55s.
// Disconnected sessions/machines without a live socket expire after 90s so disabled/crashed workers
// do not stay falsely online for 10 minutes, while connected normal long-running tasks retain the
// full 10-minute hard ceiling.
export const DISCONNECTED_STALE_TIMEOUT_MS = 1000 * 90;
export const CONNECTED_HARD_TIMEOUT_MS = 1000 * 60 * 10;
export const SWEEP_INTERVAL_MS = 1000 * 15;
export const DISCONNECT_OFFLINE_GRACE_MS = 1000 * 15;

export async function markDisconnectedSessionOffline(userId: string, sessionId: string, disconnectedAt: number): Promise<boolean> {
    if (isShutdown()) return false;
    if (await eventRouter.hasSessionConnection(userId, sessionId)) return false;
    const cachedLastSeen = activityCache.getSessionLastSeen(sessionId);
    if (cachedLastSeen !== undefined && cachedLastSeen > disconnectedAt) return false;
    const lastSeenAt = Math.max(disconnectedAt, cachedLastSeen ?? 0);
    const updated = await db.session.updateManyAndReturn({
        where: {
            id: sessionId,
            accountId: userId,
            active: true,
            lastActiveAt: { lte: new Date(disconnectedAt) },
        },
        data: {
            active: false,
            lastActiveAt: new Date(lastSeenAt),
        },
    });
    if (updated.length === 0) return false;
    activityCache.clearSessionCache(sessionId);
    eventRouter.emitEphemeral({
        userId,
        payload: buildSessionActivityEphemeral(sessionId, false, updated[0].lastActiveAt.getTime(), false),
        recipientFilter: { type: 'user-scoped-only' },
    });
    return true;
}

export async function markDisconnectedMachineOffline(userId: string, machineId: string, disconnectedAt: number): Promise<boolean> {
    if (isShutdown()) return false;
    if (await eventRouter.hasMachineConnection(userId, machineId)) return false;
    const cachedLastSeen = activityCache.getMachineLastSeen(machineId);
    if (cachedLastSeen !== undefined && cachedLastSeen > disconnectedAt) return false;
    const lastSeenAt = Math.max(disconnectedAt, cachedLastSeen ?? 0);
    const updated = await db.machine.updateManyAndReturn({
        where: {
            id: machineId,
            accountId: userId,
            active: true,
            lastActiveAt: { lte: new Date(disconnectedAt) },
        },
        data: {
            active: false,
            lastActiveAt: new Date(lastSeenAt),
        },
    });
    if (updated.length === 0) return false;
    activityCache.clearMachineCache(machineId);
    eventRouter.emitEphemeral({
        userId,
        payload: buildMachineActivityEphemeral(machineId, false, updated[0].lastActiveAt.getTime()),
        recipientFilter: { type: 'user-scoped-only' },
    });
    return true;
}

export async function sweepInactivePresence(now = Date.now()): Promise<void> {
    const disconnectedCutoff = new Date(now - DISCONNECTED_STALE_TIMEOUT_MS);
    const connectedCutoff = new Date(now - CONNECTED_HARD_TIMEOUT_MS);

    // Find timed out sessions
    const sessions = await db.session.findMany({
        where: {
            active: true,
            lastActiveAt: {
                lte: disconnectedCutoff,
            },
        },
    });
    for (const session of sessions) {
        const hasConnection = await eventRouter.hasSessionConnection(session.accountId, session.id);
        if (hasConnection && session.lastActiveAt.getTime() > connectedCutoff.getTime()) {
            continue;
        }
        const cutoff = hasConnection ? connectedCutoff : disconnectedCutoff;
        const lastSeenAt = Math.max(
            session.lastActiveAt.getTime(),
            activityCache.getSessionLastSeen(session.id) ?? 0,
        );
        const updated = await db.session.updateManyAndReturn({
            where: {
                id: session.id,
                active: true,
                lastActiveAt: { lte: cutoff },
            },
            data: {
                active: false,
                ...(lastSeenAt > session.lastActiveAt.getTime() ? { lastActiveAt: new Date(lastSeenAt) } : {}),
            },
        });
        if (updated.length === 0) {
            continue;
        }
        activityCache.clearSessionCache(session.id);
        eventRouter.emitEphemeral({
            userId: session.accountId,
            payload: buildSessionActivityEphemeral(session.id, false, updated[0].lastActiveAt.getTime(), false),
            recipientFilter: { type: 'user-scoped-only' },
        });
    }

    // Find timed out machines
    const machines = await db.machine.findMany({
        where: {
            active: true,
            lastActiveAt: {
                lte: disconnectedCutoff,
            },
        },
    });
    for (const machine of machines) {
        const hasConnection = await eventRouter.hasMachineConnection(machine.accountId, machine.id);
        if (hasConnection && machine.lastActiveAt.getTime() > connectedCutoff.getTime()) {
            continue;
        }
        const cutoff = hasConnection ? connectedCutoff : disconnectedCutoff;
        const lastSeenAt = Math.max(
            machine.lastActiveAt.getTime(),
            activityCache.getMachineLastSeen(machine.id) ?? 0,
        );
        const updated = await db.machine.updateManyAndReturn({
            where: {
                id: machine.id,
                active: true,
                lastActiveAt: { lte: cutoff },
            },
            data: {
                active: false,
                ...(lastSeenAt > machine.lastActiveAt.getTime() ? { lastActiveAt: new Date(lastSeenAt) } : {}),
            },
        });
        if (updated.length === 0) {
            continue;
        }
        activityCache.clearMachineCache(machine.id);
        eventRouter.emitEphemeral({
            userId: machine.accountId,
            payload: buildMachineActivityEphemeral(machine.id, false, updated[0].lastActiveAt.getTime()),
            recipientFilter: { type: 'user-scoped-only' },
        });
    }
}

export function startTimeout() {
    forever('session-timeout', async () => {
        while (true) {
            await sweepInactivePresence();
            await delay(SWEEP_INTERVAL_MS, shutdownSignal);
        }
    });
}
