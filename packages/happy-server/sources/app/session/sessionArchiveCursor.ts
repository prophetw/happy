import { db } from '@/storage/db';
import type { Tx } from '@/storage/inTx';

// Presence also becomes inactive when a runner sleeps. Keep the explicit
// archive position separately so a delayed wake cannot undo the user's action.
export const sessionArchiveCursorKey = (sessionId: string) => `session-archive-cursor:${sessionId}`;

export async function recordSessionArchive(tx: Tx, accountId: string, sessionId: string) {
    // The caller already updated (and locked) this session in the transaction.
    const { seq } = await tx.session.findUniqueOrThrow({ where: { id: sessionId }, select: { seq: true } });
    const key = sessionArchiveCursorKey(sessionId);
    await tx.userKVStore.upsert({
        where: { accountId_key: { accountId, key } },
        create: { accountId, key, version: seq },
        update: { version: seq },
    });
}

export async function readSessionArchiveCursor(accountId: string, sessionId: string, tx?: Tx): Promise<number> {
    const row = await (tx ?? db).userKVStore.findUnique({
        where: { accountId_key: { accountId, key: sessionArchiveCursorKey(sessionId) } },
        select: { version: true },
    });
    return row?.version ?? 0;
}
