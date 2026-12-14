import fastify from "fastify";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Fastify } from "../types";

type SessionRow = {
    id: string;
    accountId: string;
    seq: number;
    createdAt: Date;
    updatedAt: Date;
    metadata: string;
    metadataVersion: number;
    agentState: string | null;
    agentStateVersion: number;
    dataEncryptionKey: Uint8Array | null;
    projectId: string | null;
    avatarRef: string | null;
    avatarPreview: string | null;
    avatarVersion: number;
    active: boolean;
    lastActiveAt: Date;
};

const { state, dbMock, resetState, seedSession } = vi.hoisted(() => {
    const state = { sessions: [] as SessionRow[] };
    const resetState = () => { state.sessions = []; };
    const seedSession = (input: Partial<SessionRow> & Pick<SessionRow, "id" | "accountId">) => {
        const now = new Date(1700000000000);
        state.sessions.push({
            id: input.id,
            accountId: input.accountId,
            seq: input.seq ?? 1,
            createdAt: input.createdAt ?? now,
            updatedAt: input.updatedAt ?? now,
            metadata: input.metadata ?? "enc-meta",
            metadataVersion: input.metadataVersion ?? 1,
            agentState: input.agentState ?? null,
            agentStateVersion: input.agentStateVersion ?? 0,
            dataEncryptionKey: input.dataEncryptionKey ?? null,
            projectId: input.projectId ?? null,
            avatarRef: input.avatarRef ?? null,
            avatarPreview: input.avatarPreview ?? null,
            avatarVersion: input.avatarVersion ?? 0,
            active: input.active ?? false,
            lastActiveAt: input.lastActiveAt ?? now,
        });
    };
    const dbMock = {
        session: {
            findUnique: vi.fn(async (args: { where: { id: string; accountId: string } }) =>
                state.sessions.find((s) => s.id === args.where.id && s.accountId === args.where.accountId) ?? null
            ),
            findMany: vi.fn(async () => []),
        },
    };
    return { state, dbMock, resetState, seedSession };
});

vi.mock("@/storage/db", () => ({ db: dbMock }));
vi.mock("@/app/events/eventRouter", () => ({
    eventRouter: { emitUpdate: vi.fn(), emitEphemeral: vi.fn() },
    buildNewSessionUpdate: vi.fn(),
    buildSessionActivityEphemeral: vi.fn(),
}));
vi.mock("@/utils/randomKeyNaked", () => ({ randomKeyNaked: () => "rand" }));
vi.mock("@/storage/seq", () => ({ allocateUserSeq: vi.fn(async () => 1) }));
vi.mock("@/app/session/sessionDelete", () => ({ sessionDelete: vi.fn(async () => true) }));
vi.mock("@/app/presence/sessionCache", () => ({ activityCache: { clearSessionUpdates: vi.fn() } }));
vi.mock("@/app/attention/sessionAttention", () => ({ archiveSessionAttention: vi.fn(async () => {}) }));
vi.mock("@/app/session/sessionArchiveMarker", () => ({ recordSessionArchive: vi.fn(async () => {}) }));
vi.mock("@/storage/inTx", () => ({ inTx: vi.fn(async (fn: any) => fn(dbMock)) }));
vi.mock("@/utils/log", () => ({ log: vi.fn() }));
vi.mock("./sessionAvatarRoutes", () => ({ sessionAvatar: () => null, sessionAvatarRoutes: vi.fn() }));

import { sessionRoutes } from "./sessionRoutes";

async function createApp() {
    const app = fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate("authenticate", async (request: any, reply: any) => {
        const userId = request.headers["x-test-user-id"];
        if (typeof userId !== "string" || !userId) {
            return reply.code(401).send({ error: "Unauthorized" });
        }
        request.userId = userId;
    });
    sessionRoutes(app as unknown as Fastify);
    await app.ready();
    return app;
}

describe("GET /v1/sessions/:sessionId", () => {
    let app: Awaited<ReturnType<typeof createApp>>;

    beforeEach(async () => {
        resetState();
        vi.clearAllMocks();
        app = await createApp();
    });

    afterEach(async () => {
        await app.close();
    });

    it("returns an owned session by ID even when outside the top-150 recent list", async () => {
        seedSession({
            id: "old-archived-dot",
            accountId: "acc-1",
            active: false,
            metadata: "enc-archived-meta",
            metadataVersion: 4,
            dataEncryptionKey: Uint8Array.from([1, 2, 3]),
        });

        const res = await app.inject({
            method: "GET",
            url: "/v1/sessions/old-archived-dot",
            headers: { "x-test-user-id": "acc-1" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({
            session: expect.objectContaining({
                id: "old-archived-dot",
                active: false,
                metadata: "enc-archived-meta",
                metadataVersion: 4,
                dataEncryptionKey: Buffer.from([1, 2, 3]).toString("base64"),
                lastMessage: null,
            }),
        });
    });

    it("returns structured session_not_found 404 when missing or owned by another account", async () => {
        seedSession({ id: "foreign-session", accountId: "acc-2" });

        const missing = await app.inject({
            method: "GET",
            url: "/v1/sessions/does-not-exist",
            headers: { "x-test-user-id": "acc-1" },
        });
        expect(missing.statusCode).toBe(404);
        expect(missing.json()).toEqual({ error: "Session not found", code: "session_not_found" });

        const foreign = await app.inject({
            method: "GET",
            url: "/v1/sessions/foreign-session",
            headers: { "x-test-user-id": "acc-1" },
        });
        expect(foreign.statusCode).toBe(404);
        expect(foreign.json()).toEqual({ error: "Session not found", code: "session_not_found" });
    });

    it("requires authentication", async () => {
        seedSession({ id: "s1", accountId: "acc-1" });
        const res = await app.inject({ method: "GET", url: "/v1/sessions/s1" });
        expect(res.statusCode).toBe(401);
    });
});
