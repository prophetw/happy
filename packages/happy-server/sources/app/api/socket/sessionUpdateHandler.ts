import { getMetricsLabelsFromSocket, sessionAliveEventsCounter, websocketEventsCounter } from "@/app/monitoring/metrics2";
import { activityCache } from "@/app/presence/sessionCache";
import { buildNewMessageUpdate, buildSessionActivityEphemeral, buildUpdateSessionUpdate, ClientConnection, eventRouter } from "@/app/events/eventRouter";
import { db } from "@/storage/db";
import { allocateSessionSeq, allocateUserSeq } from "@/storage/seq";
import { AsyncLock } from "@/utils/lock";
import { log } from "@/utils/log";
import { randomKeyNaked } from "@/utils/randomKeyNaked";
import { Socket } from "socket.io";
import { z } from 'zod';
import { inTx, type Tx } from '@/storage/inTx';
import { archiveSessionAttention, retireAttentionResult, syncAttentionAction } from '@/app/push/sessionAttention';
import { attentionActionKindSchema, attentionVisibilitySchema } from '@/app/push/sessionAttentionValue';
import { readSessionArchiveCursor } from '@/app/session/sessionArchiveCursor';

const attentionStateSchema = z.object({
    kind: attentionActionKindSchema.nullable(),
    at: z.number().int().nonnegative(),
    visibility: attentionVisibilitySchema,
});

const wakePresenceSchema = z.object({
    sid: z.string().min(1),
    afterSeq: z.number().int().positive(),
    metadataVersion: z.number().int().nonnegative(),
});

export function sessionUpdateHandler(userId: string, socket: Socket, connection: ClientConnection) {
    const labels = getMetricsLabelsFromSocket(socket);
    let scopedSessionEnded = false;
    const ownsSocketScope = (sid: string) => connection.connectionType === 'session-scoped' && connection.sessionId === sid;
    socket.on('update-metadata', async (data: any, callback: (response: any) => void) => {
        try {
            const { sid, metadata, expectedVersion } = data;

            // Validate input
            if (!sid || typeof metadata !== 'string' || typeof expectedVersion !== 'number') {
                if (callback) {
                    callback({ result: 'error' });
                }
                return;
            }

            // Resolve session
            const session = await db.session.findUnique({
                where: { id: sid, accountId: userId }
            });
            if (!session) {
                return;
            }

            // Check version
            if (session.metadataVersion !== expectedVersion) {
                callback({ result: 'version-mismatch', version: session.metadataVersion, metadata: session.metadata });
                return null;
            }

            // Update metadata
            const { count } = await db.session.updateMany({
                where: { id: sid, metadataVersion: expectedVersion },
                data: {
                    metadata: metadata,
                    metadataVersion: expectedVersion + 1
                }
            });
            if (count === 0) {
                callback({ result: 'version-mismatch', version: session.metadataVersion, metadata: session.metadata });
                return null;
            }

            // Generate session metadata update
            const updSeq = await allocateUserSeq(userId);
            const metadataUpdate = {
                value: metadata,
                version: expectedVersion + 1
            };
            const updatePayload = buildUpdateSessionUpdate(sid, updSeq, randomKeyNaked(12), metadataUpdate);
            eventRouter.emitUpdate({
                userId,
                payload: updatePayload,
                recipientFilter: { type: 'all-interested-in-session', sessionId: sid }
            });

            // Send success response with new version via callback
            callback({ result: 'success', version: expectedVersion + 1, metadata: metadata });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in update-metadata: ${error}`);
            if (callback) {
                callback({ result: 'error' });
            }
        }
    });

    socket.on('update-state', async (data: any, callback: (response: any) => void) => {
        try {
            const { sid, agentState, expectedVersion } = data;

            // Validate input
            if (!sid || (typeof agentState !== 'string' && agentState !== null) || typeof expectedVersion !== 'number') {
                if (callback) {
                    callback({ result: 'error' });
                }
                return;
            }

            // Resolve session
            const session = await db.session.findUnique({
                where: {
                    id: sid,
                    accountId: userId
                }
            });
            if (!session) {
                callback({ result: 'error' });
                return null;
            }

            // Check version
            if (session.agentStateVersion !== expectedVersion) {
                callback({ result: 'version-mismatch', version: session.agentStateVersion, agentState: session.agentState });
                return null;
            }

            // Update agent state
            const attention = attentionStateSchema.safeParse(data.attention);
            const updateState = async (tx: Tx) => {
                const result = await tx.session.updateMany({
                    where: { id: sid, agentStateVersion: expectedVersion },
                    data: { agentState, agentStateVersion: expectedVersion + 1 }
                });
                if (result.count && attention.success) {
                    const { visibility, ...action } = attention.data;
                    const current = await tx.session.findUnique({ where: { id: sid }, select: { active: true } });
                    await syncAttentionAction(tx, userId, sid, { ...action, version: expectedVersion + 1 }, visibility, current?.active === true);
                }
                return result;
            };
            const { count } = await (attention.success ? inTx(updateState) : updateState(db));
            if (count === 0) {
                callback({ result: 'version-mismatch', version: session.agentStateVersion, agentState: session.agentState });
                return null;
            }

            // Generate session agent state update
            const updSeq = await allocateUserSeq(userId);
            const agentStateUpdate = {
                value: agentState,
                version: expectedVersion + 1
            };
            const updatePayload = buildUpdateSessionUpdate(sid, updSeq, randomKeyNaked(12), undefined, agentStateUpdate);
            eventRouter.emitUpdate({
                userId,
                payload: updatePayload,
                recipientFilter: { type: 'all-interested-in-session', sessionId: sid }
            });

            // Send success response with new version via callback
            callback({ result: 'success', version: expectedVersion + 1, agentState: agentState });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in update-state: ${error}`);
            if (callback) {
                callback({ result: 'error' });
            }
        }
    });
    let observedAttentionTurnStart = 0;
    socket.on('session-alive', async (data: {
        sid: string;
        time: number;
        thinking?: boolean;
        turnStartedAt?: number;
        attentionVisibility?: unknown;
    }) => {
        try {
            // Track metrics
            websocketEventsCounter.inc({ event_type: 'session-alive', ...labels });
            sessionAliveEventsCounter.inc();

            // Basic validation
            if (!data || typeof data.time !== 'number' || !data.sid
                || (scopedSessionEnded && ownsSocketScope(data.sid))) {
                return;
            }

            let t = data.time;
            if (t > Date.now()) {
                t = Date.now();
            }
            if (t < Date.now() - 1000 * 60 * 10) {
                return;
            }

            const { sid, thinking } = data;

            // Check session validity using cache
            const isValid = await activityCache.isSessionValid(sid, userId);
            if (!isValid || (scopedSessionEnded && ownsSocketScope(sid))) {
                return;
            }

            // Queue database update (will only update if time difference is significant)
            activityCache.queueSessionUpdate(sid, t);

            // Emit session activity update
            const sessionActivity = buildSessionActivityEphemeral(sid, true, t, thinking || false);
            eventRouter.emitEphemeral({
                userId,
                payload: sessionActivity,
                recipientFilter: { type: 'user-scoped-only' }
            });
            if (connection.connectionType === 'session-scoped' && connection.sessionId === sid && thinking
                && typeof data.turnStartedAt === 'number' && Number.isSafeInteger(data.turnStartedAt)
                && data.turnStartedAt > observedAttentionTurnStart && data.turnStartedAt <= data.time) {
                const startedAt = data.turnStartedAt;
                observedAttentionTurnStart = startedAt;
                try {
                    await retireAttentionResult(userId, sid, Math.min(startedAt, t), attentionVisibilitySchema.safeParse(data.attentionVisibility).data);
                } catch (error) {
                    if (observedAttentionTurnStart === startedAt) observedAttentionTurnStart = 0;
                    throw error;
                }
            }
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in session-alive: ${error}`);
        }
    });

    socket.on('session-wake', async (raw: unknown, acknowledge?: (response: { active: boolean }) => void) => {
        if (typeof acknowledge !== 'function') return;
        const wake = wakePresenceSchema.safeParse(raw);
        if (!wake.success || scopedSessionEnded || !ownsSocketScope(wake.data.sid)) {
            acknowledge({ active: false });
            return;
        }
        const { sid, afterSeq, metadataVersion } = wake.data;
        const fence = activityCache.sessionWakeFence(sid);
        if (fence?.state === 'stopped' && !fence.wakeable) {
            acknowledge({ active: false });
            return;
        }
        try {
            const at = Date.now();
            const activated = await inTx(async tx => {
                // Read and write under the same serializable transaction as an archive.
                // The archive cursor stores the session seq visible when the user archived.
                if (await readSessionArchiveCursor(userId, sid, tx) >= afterSeq) return false;
                const updated = await tx.session.updateMany({
                    where: { id: sid, accountId: userId, metadataVersion, seq: { gte: afterSeq } },
                    data: { active: true, lastActiveAt: new Date(at) },
                });
                return updated.count === 1;
            });
            if (!activated || scopedSessionEnded || !activityCache.resumeSessionWake(sid, fence, metadataVersion)) {
                acknowledge({ active: false });
                return;
            }
            eventRouter.emitEphemeral({
                userId,
                payload: buildSessionActivityEphemeral(sid, true, at, false),
                recipientFilter: { type: 'user-scoped-only' },
            });
            acknowledge({ active: true });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in session-wake: ${error}`);
            acknowledge({ active: false });
        }
    });

    const receiveMessageLock = new AsyncLock();
    socket.on('message', async (data: any) => {
        await receiveMessageLock.inLock(async () => {
            try {
                websocketEventsCounter.inc({ event_type: 'message', ...labels });
                const { sid, message, localId } = data;

                log({ module: 'websocket' }, `Received message from socket ${socket.id}: sessionId=${sid}, messageLength=${message.length} bytes, connectionType=${connection.connectionType}, connectionSessionId=${connection.connectionType === 'session-scoped' ? connection.sessionId : 'N/A'}`);

                // Resolve session
                const session = await db.session.findUnique({
                    where: { id: sid, accountId: userId }
                });
                if (!session) {
                    return;
                }
                let useLocalId = typeof localId === 'string' ? localId : null;

                // Create encrypted message
                const msgContent: PrismaJson.SessionMessageContent = {
                    t: 'encrypted',
                    c: message
                };

                // Resolve seq
                const updSeq = await allocateUserSeq(userId);
                const msgSeq = await allocateSessionSeq(sid);

                // Check if message already exists
                if (useLocalId) {
                    const existing = await db.sessionMessage.findFirst({
                        where: { sessionId: sid, localId: useLocalId }
                    });
                    if (existing) {
                        return { msg: existing, update: null };
                    }
                }

                // Create message
                const msg = await db.sessionMessage.create({
                    data: {
                        sessionId: sid,
                        seq: msgSeq,
                        content: msgContent,
                        localId: useLocalId
                    }
                });

                // Emit new message update to relevant clients
                const updatePayload = buildNewMessageUpdate(msg, sid, updSeq, randomKeyNaked(12));
                eventRouter.emitUpdate({
                    userId,
                    payload: updatePayload,
                    recipientFilter: { type: 'all-interested-in-session', sessionId: sid },
                    skipSenderConnection: connection
                });
            } catch (error) {
                log({ module: 'websocket', level: 'error' }, `Error in message handler: ${error}`);
            }
        });
    });

    socket.on('session-end', async (data: {
        sid: string;
        time: number;
        sleepMetadataVersion?: number;
    }) => {
        try {
            const { sid, time, sleepMetadataVersion } = data;
            const scoped = ownsSocketScope(sid);
            if (sleepMetadataVersion !== undefined && (!scoped || !Number.isSafeInteger(sleepMetadataVersion)
                || sleepMetadataVersion < 0)) return;
            let t = time;
            if (typeof t !== 'number') {
                return;
            }
            if (t > Date.now()) {
                t = Date.now();
            }
            if (t < Date.now() - 1000 * 60 * 10) { // Ignore if time is in the past 10 minutes
                return;
            }

            if (scoped) scopedSessionEnded = true;
            if (sleepMetadataVersion === undefined) {
                const session = await db.session.findUnique({ where: { id: sid, accountId: userId } });
                if (!session) return;
                activityCache.clearSessionUpdates(sid, scoped);
            }

            const stopped = await inTx(async tx => {
                const updated = await tx.session.updateMany({
                    where: { id: sid, accountId: userId, ...(sleepMetadataVersion === undefined ? {} : { metadataVersion: sleepMetadataVersion }) },
                    data: { lastActiveAt: new Date(t), active: false },
                });
                if (updated.count !== 1) return false;
                await archiveSessionAttention(tx, userId, sid, t, true);
                return true;
            });
            if (!stopped || (sleepMetadataVersion !== undefined && !activityCache.stopSessionAfterSleep(sid, sleepMetadataVersion))) return;

            // Emit session activity update
            const sessionActivity = buildSessionActivityEphemeral(sid, false, t, false);
            eventRouter.emitEphemeral({
                userId,
                payload: sessionActivity,
                recipientFilter: { type: 'user-scoped-only' }
            });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in session-end: ${error}`);
        }
    });

}
