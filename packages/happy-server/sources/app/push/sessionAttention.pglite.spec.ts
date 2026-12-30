import { expect, it, vi } from 'vitest';
import { SESSION_ATTENTION_PREFIX } from './sessionAttentionValue';

it('joins only attention keys for owned sessions and keeps badge visibility rules', async () => {
    vi.stubEnv('DB_PROVIDER', 'pglite');
    vi.stubEnv('PGLITE_DIR', 'memory://');
    const { db, getPGlite } = await import('@/storage/db');
    const pg = getPGlite()!;
    try {
        const { listSessionAttention, getAttentionBadgeCount } = await import('./sessionAttention');
        await pg.exec(`
            CREATE TABLE "Session" (id text PRIMARY KEY, "accountId" text, active boolean);
            CREATE TABLE "UserKVStore" ("accountId" text, key text, value bytea, UNIQUE ("accountId", key));
            INSERT INTO "Session" VALUES ('a:b','u',true), ('other','v',true), ('offline','u',false),
                ('persistent','u',false), ('hidden','u',true), ('archived','u',true), ('read','u',true);
        `);
        for (const [id, flags] of Object.entries({
            'a:b': {}, missing: {}, other: {}, offline: {}, persistent: { visibility: 'persistent' },
            hidden: { visibility: 'hidden' }, archived: { archivedAt: 2 }, read: { read: true },
        })) {
            const value = { kind: 'done', eventId: 'done:1', at: 1, read: false, ...flags };
            await pg.query('INSERT INTO "UserKVStore" VALUES ($1,$2,$3)',
                ['u', SESSION_ATTENTION_PREFIX + id, Buffer.from(JSON.stringify(value))]);
        }
        // Same suffix with a different prefix or owner must not duplicate the item.
        await pg.query(`INSERT INTO "UserKVStore"
            SELECT 'u', 'x' || substr(key, 2), value FROM "UserKVStore" WHERE key = $1
            UNION ALL SELECT 'v', key, value FROM "UserKVStore" WHERE key = $1`, [SESSION_ATTENTION_PREFIX + 'a:b']);

        expect((await listSessionAttention('u')).map(item => item.sessionId).sort()).toEqual(['a:b', 'persistent']);
        expect(await getAttentionBadgeCount('u')).toBe(2);
        expect(await listSessionAttention('v')).toEqual([]);
    } finally {
        await db.$disconnect();
        if (!pg.closed) await pg.close();
        vi.unstubAllEnvs();
    }
}, 15_000);
