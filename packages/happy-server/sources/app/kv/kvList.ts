import { db } from "@/storage/db";
import * as privacyKit from "privacy-kit";

export interface KVListOptions {
    prefix?: string;
    cursor?: string;
    limit?: number;
}

export interface KVListResult {
    items: Array<{
        key: string;
        value: string;
        version: number;
    }>;
    nextCursor: string | null;
}

/**
 * List key-value pairs for the authenticated user, optionally filtered by prefix
 * with keyset cursor pagination. Excludes entries with null values (deleted).
 */
export async function kvList(
    ctx: { uid: string },
    options?: KVListOptions
): Promise<KVListResult> {
    const where: any = {
        accountId: ctx.uid,
        value: {
            not: null  // Exclude deleted entries (null values)
        }
    };

    if (options?.prefix || options?.cursor) {
        where.key = {
            ...(options?.prefix ? { startsWith: options.prefix } : {}),
            ...(options?.cursor ? { gt: options.cursor } : {}),
        };
    }

    const limit = options?.limit ?? 100;
    const results = await db.userKVStore.findMany({
        where,
        orderBy: {
            key: 'asc'
        },
        take: limit + 1
    });

    const hasMore = results.length > limit;
    const page = hasMore ? results.slice(0, limit) : results;
    const items = page
        .filter(r => r.value !== null)
        .map(r => ({
            key: r.key,
            value: privacyKit.encodeBase64(r.value!),
            version: r.version
        }));

    return {
        items,
        nextCursor: hasMore && page.length > 0 ? page[page.length - 1]!.key : null,
    };
}