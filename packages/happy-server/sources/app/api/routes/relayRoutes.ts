import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import type { Fastify } from '../types';
import { db } from '@/storage/db';
import { auth } from '@/app/auth/auth';
import { allocateUserSeq } from '@/storage/seq';
import { eventRouter, buildNewSessionUpdate } from '@/app/events/eventRouter';
import { randomKeyNaked } from '@/utils/randomKeyNaked';
import { activityCache } from '@/app/presence/sessionCache';

const RELAY_INSTANCE_ID_KEY = 'relay:instance-id';
let cachedRelayInstanceId: string | null = null;

/** Cross-restart persistent Relay instance ID stored in the Relay's own database. */
export async function getRelayInstanceId(): Promise<string> {
    if (cachedRelayInstanceId) return cachedRelayInstanceId;
    const existing = await db.simpleCache.findUnique({ where: { key: RELAY_INSTANCE_ID_KEY } });
    if (existing?.value) {
        cachedRelayInstanceId = existing.value;
        return existing.value;
    }
    const generated = randomUUID();
    try {
        const created = await db.simpleCache.create({
            data: { key: RELAY_INSTANCE_ID_KEY, value: generated },
        });
        cachedRelayInstanceId = created.value;
        return created.value;
    } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            const concurrent = await db.simpleCache.findUnique({ where: { key: RELAY_INSTANCE_ID_KEY } });
            if (concurrent?.value) {
                cachedRelayInstanceId = concurrent.value;
                return concurrent.value;
            }
        }
        throw error;
    }
}

export function resetRelayInstanceIdCacheForTest(): void {
    cachedRelayInstanceId = null;
}

export function relayRoutes(app: Fastify) {
    app.get('/v1/relay', {
        preHandler: app.authenticate,
        schema: {
            querystring: z.object({
                challenge: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/).optional(),
            }),
        },
    }, async (request) => {
        const publicKey = auth.getRelayIdentityPublicKey();
        if (!publicKey) {
            return { liveSwitch: 1 };
        }
        const relayId = await getRelayInstanceId();
        const challenge = request.query.challenge;
        const proof = challenge
            ? await auth.createRelayIdentityProof(request.userId, relayId, challenge)
            : undefined;
        return {
            liveSwitch: 1,
            identity: {
                version: 1,
                relayId,
                publicKey,
                accountId: request.userId,
                ...(proof ? { proof } : {}),
            },
        };
    });

    // Only the current encrypted snapshot is registered. No transcript or
    // attachment is copied, and an existing session's messages stay untouched.
    app.put('/v1/relay/sessions/:sessionId', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) }),
            body: z.object({
                metadata: z.string().min(1),
                agentState: z.string().nullable(),
                dataEncryptionKey: z.string().base64().nullish(),
            }),
        },
    }, async (request, reply) => {
        const id = request.params.sessionId;
        const snapshot = {
            metadata: request.body.metadata,
            agentState: request.body.agentState,
            dataEncryptionKey: request.body.dataEncryptionKey
                ? new Uint8Array(Buffer.from(request.body.dataEncryptionKey, 'base64')) : undefined,
        };
        const session = await db.$transaction(async tx => {
            const existing = await tx.session.findUnique({ where: { id } });
            if (existing && existing.accountId !== request.userId) return null;
            return existing
                ? tx.session.update({ where: { id }, data: {
                    ...snapshot, metadataVersion: { increment: 1 }, agentStateVersion: { increment: 1 },
                } })
                : tx.session.create({ data: { id, accountId: request.userId, tag: `relay:${id}`, ...snapshot } });
        });
        if (!session) return reply.code(409).send({ error: 'Session belongs to a different account' });
        activityCache.resumeSessionUpdates(id);
        eventRouter.emitUpdate({
            userId: request.userId,
            payload: buildNewSessionUpdate(session, await allocateUserSeq(request.userId), randomKeyNaked(12)),
            recipientFilter: { type: 'user-scoped-only' },
        });
        return {
            id: session.id, seq: session.seq,
            metadataVersion: session.metadataVersion, agentStateVersion: session.agentStateVersion,
        };
    });
}
