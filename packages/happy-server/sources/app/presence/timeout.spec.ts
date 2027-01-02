import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    sessionFindMany: vi.fn(),
    sessionUpdateManyAndReturn: vi.fn(),
    machineFindMany: vi.fn(),
    machineUpdateManyAndReturn: vi.fn(),
    hasSessionConnection: vi.fn(),
    hasMachineConnection: vi.fn(),
    emitEphemeral: vi.fn(),
    clearSessionCache: vi.fn(),
    clearMachineCache: vi.fn(),
    getSessionLastSeen: vi.fn(),
    getMachineLastSeen: vi.fn(),
    isShutdown: vi.fn(),
}));

vi.mock("@/storage/db", () => ({
    db: {
        session: {
            findMany: mocks.sessionFindMany,
            updateManyAndReturn: mocks.sessionUpdateManyAndReturn,
        },
        machine: {
            findMany: mocks.machineFindMany,
            updateManyAndReturn: mocks.machineUpdateManyAndReturn,
        },
    },
}));

vi.mock("@/utils/shutdown", () => ({
    shutdownSignal: new AbortController().signal,
    isShutdown: mocks.isShutdown,
}));

vi.mock("@/app/presence/sessionCache", () => ({
    activityCache: {
        clearSessionCache: mocks.clearSessionCache,
        clearMachineCache: mocks.clearMachineCache,
        getSessionLastSeen: mocks.getSessionLastSeen,
        getMachineLastSeen: mocks.getMachineLastSeen,
    },
}));

vi.mock("@/app/events/eventRouter", () => ({
    eventRouter: {
        hasSessionConnection: mocks.hasSessionConnection,
        hasMachineConnection: mocks.hasMachineConnection,
        emitEphemeral: mocks.emitEphemeral,
    },
    buildSessionActivityEphemeral: (id: string, active: boolean, activeAt: number, thinking: boolean) => ({
        type: 'activity', id, active, activeAt, thinking,
    }),
    buildMachineActivityEphemeral: (id: string, active: boolean, activeAt: number) => ({
        type: 'machine-activity', id, active, activeAt,
    }),
}));

import {
    CONNECTED_HARD_TIMEOUT_MS,
    DISCONNECTED_STALE_TIMEOUT_MS,
    markDisconnectedMachineOffline,
    markDisconnectedSessionOffline,
    sweepInactivePresence,
} from "./timeout";

describe("Relay presence timeout and disconnect persistence", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.isShutdown.mockReturnValue(false);
        mocks.sessionFindMany.mockResolvedValue([]);
        mocks.machineFindMany.mockResolvedValue([]);
        mocks.hasSessionConnection.mockResolvedValue(false);
        mocks.hasMachineConnection.mockResolvedValue(false);
        mocks.getSessionLastSeen.mockReturnValue(undefined);
        mocks.getMachineLastSeen.mockReturnValue(undefined);
    });

    it("marks disconnected stale sessions and machines offline after 90s while keeping live connected long-running tasks online", async () => {
        const now = Date.parse("2027-01-02T14:30:00.000Z");
        const staleAt = new Date(now - DISCONNECTED_STALE_TIMEOUT_MS - 30_000); // 120s stale
        const longTaskAt = new Date(now - 5 * 60 * 1000); // 5 min (< 10 min hard cap) while connected

        mocks.sessionFindMany.mockResolvedValue([
            { id: "sess-disabled", accountId: "user-1", lastActiveAt: staleAt },
            { id: "sess-long-task", accountId: "user-1", lastActiveAt: longTaskAt },
        ]);
        mocks.machineFindMany.mockResolvedValue([
            { id: "mach-disabled", accountId: "user-1", lastActiveAt: staleAt },
            { id: "mach-live", accountId: "user-1", lastActiveAt: longTaskAt },
        ]);
        mocks.hasSessionConnection.mockImplementation(async (_u: string, sid: string) => sid === "sess-long-task");
        mocks.hasMachineConnection.mockImplementation(async (_u: string, mid: string) => mid === "mach-live");
        mocks.getSessionLastSeen.mockImplementation((sid: string) => sid === "sess-disabled" ? staleAt.getTime() + 15_000 : undefined);
        mocks.sessionUpdateManyAndReturn.mockResolvedValue([{ id: "sess-disabled", lastActiveAt: new Date(staleAt.getTime() + 15_000) }]);
        mocks.machineUpdateManyAndReturn.mockResolvedValue([{ id: "mach-disabled", lastActiveAt: staleAt }]);

        await sweepInactivePresence(now);

        // Only the disconnected disabled session & machine are flipped to active=false
        expect(mocks.sessionUpdateManyAndReturn).toHaveBeenCalledTimes(1);
        expect(mocks.sessionUpdateManyAndReturn).toHaveBeenCalledWith({
            where: {
                id: "sess-disabled",
                active: true,
                lastActiveAt: { lte: new Date(now - DISCONNECTED_STALE_TIMEOUT_MS) },
            },
            data: {
                active: false,
                lastActiveAt: new Date(staleAt.getTime() + 15_000),
            },
        });
        expect(mocks.clearSessionCache).toHaveBeenCalledWith("sess-disabled");

        expect(mocks.machineUpdateManyAndReturn).toHaveBeenCalledTimes(1);
        expect(mocks.machineUpdateManyAndReturn).toHaveBeenCalledWith({
            where: {
                id: "mach-disabled",
                active: true,
                lastActiveAt: { lte: new Date(now - DISCONNECTED_STALE_TIMEOUT_MS) },
            },
            data: { active: false },
        });
        expect(mocks.clearMachineCache).toHaveBeenCalledWith("mach-disabled");
        expect(mocks.emitEphemeral).toHaveBeenCalledTimes(2);
    });

    it("still enforces the 10-minute hard ceiling if a connected socket stops sending heartbeats altogether", async () => {
        const now = Date.parse("2027-01-02T14:30:00.000Z");
        const hungAt = new Date(now - CONNECTED_HARD_TIMEOUT_MS - 10_000);
        mocks.sessionFindMany.mockResolvedValue([{ id: "sess-hung", accountId: "user-1", lastActiveAt: hungAt }]);
        mocks.hasSessionConnection.mockResolvedValue(true);
        mocks.sessionUpdateManyAndReturn.mockResolvedValue([{ id: "sess-hung", lastActiveAt: hungAt }]);

        await sweepInactivePresence(now);

        expect(mocks.sessionUpdateManyAndReturn).toHaveBeenCalledTimes(1);
        expect(mocks.clearSessionCache).toHaveBeenCalledWith("sess-hung");
    });

    it("persists active=false on disconnect after grace only when still disconnected and Relay is not shutting down", async () => {
        const disconnectedAt = Date.parse("2027-01-02T14:25:00.000Z");

        // Still disconnected -> marks offline & emits ephemeral
        mocks.sessionUpdateManyAndReturn.mockResolvedValueOnce([{ id: "sess-1", lastActiveAt: new Date(disconnectedAt) }]);
        await expect(markDisconnectedSessionOffline("user-1", "sess-1", disconnectedAt)).resolves.toBe(true);
        expect(mocks.clearSessionCache).toHaveBeenCalledWith("sess-1");
        expect(mocks.emitEphemeral).toHaveBeenCalledWith({
            userId: "user-1",
            payload: { type: "activity", id: "sess-1", active: false, activeAt: disconnectedAt, thinking: false },
            recipientFilter: { type: "user-scoped-only" },
        });

        mocks.machineUpdateManyAndReturn.mockResolvedValueOnce([{ id: "mach-1", lastActiveAt: new Date(disconnectedAt) }]);
        await expect(markDisconnectedMachineOffline("user-1", "mach-1", disconnectedAt)).resolves.toBe(true);
        expect(mocks.clearMachineCache).toHaveBeenCalledWith("mach-1");

        // Reconnected within grace window -> must NOT flip offline!
        vi.clearAllMocks();
        mocks.isShutdown.mockReturnValue(false);
        mocks.hasSessionConnection.mockResolvedValue(true);
        mocks.hasMachineConnection.mockResolvedValue(true);
        await expect(markDisconnectedSessionOffline("user-1", "sess-1", disconnectedAt)).resolves.toBe(false);
        await expect(markDisconnectedMachineOffline("user-1", "mach-1", disconnectedAt)).resolves.toBe(false);
        expect(mocks.sessionUpdateManyAndReturn).not.toHaveBeenCalled();
        expect(mocks.machineUpdateManyAndReturn).not.toHaveBeenCalled();

        // Relay shutting down -> must NOT flip offline!
        mocks.isShutdown.mockReturnValue(true);
        mocks.hasSessionConnection.mockResolvedValue(false);
        mocks.hasMachineConnection.mockResolvedValue(false);
        await expect(markDisconnectedSessionOffline("user-1", "sess-1", disconnectedAt)).resolves.toBe(false);
        await expect(markDisconnectedMachineOffline("user-1", "mach-1", disconnectedAt)).resolves.toBe(false);

        // Newer buffered heartbeat arrived after disconnectedAt (e.g. fast reconnect before DB flush) -> must NOT flip offline!
        mocks.isShutdown.mockReturnValue(false);
        mocks.getSessionLastSeen.mockReturnValue(disconnectedAt + 2000);
        mocks.getMachineLastSeen.mockReturnValue(disconnectedAt + 2000);
        await expect(markDisconnectedSessionOffline("user-1", "sess-1", disconnectedAt)).resolves.toBe(false);
        await expect(markDisconnectedMachineOffline("user-1", "mach-1", disconnectedAt)).resolves.toBe(false);
        expect(mocks.sessionUpdateManyAndReturn).not.toHaveBeenCalled();
        expect(mocks.machineUpdateManyAndReturn).not.toHaveBeenCalled();
    });
});
