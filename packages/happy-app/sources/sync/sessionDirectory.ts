import { z } from 'zod';
import type { ApiMessage } from './apiTypes';

const PAGE_SIZE = 200;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const record = z.object({
    id: z.string().min(1).max(200), seq: z.number().int().nonnegative(),
    metadata: z.string(), metadataVersion: z.number().int().nonnegative(),
    agentState: z.string().nullable(), agentStateVersion: z.number().int().nonnegative(),
    dataEncryptionKey: z.string().nullable(), projectId: z.string().nullable().optional(),
    avatar: z.unknown().optional(), avatarVersion: z.unknown().optional(),
    active: z.boolean(), activeAt: z.number().nonnegative(),
    createdAt: z.number().nonnegative(), updatedAt: z.number().nonnegative(),
    tag: z.string().optional(),
}).passthrough();
export type SessionHydrationRecord = z.infer<typeof record> & { lastMessage: ApiMessage | null };
const page = z.object({ sessions: z.array(record).max(PAGE_SIZE), hasNext: z.boolean(),
    nextCursor: z.string().min(1).max(256).nullable() });
const singleSessionResponse = z.object({ session: record });
const sessionNotFoundResponse = z.object({ code: z.literal('session_not_found') }).passthrough();

export class SessionDirectoryHttpError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}

export type SessionLookupResult =
    | { status: 'found'; session: SessionHydrationRecord }
    | { status: 'missing' }
    | { status: 'unsupported' }
    | { status: 'unauthorized' }
    | { status: 'network_error' };

function assertCurrent(signal: AbortSignal | undefined, isCurrent: () => boolean) {
    if (signal?.aborted || !isCurrent()) throw new Error('Dots directory request canceled or account changed');
}
function parseJson(text: string): unknown {
    try { return JSON.parse(text) as unknown; }
    catch { throw new Error('Dots directory response is not valid JSON'); }
}
async function responseJson(response: Response, signal: AbortSignal | undefined, isCurrent: () => boolean) {
    assertCurrent(signal, isCurrent);
    if (Number(response.headers?.get('content-length')) > MAX_PAGE_BYTES) {
        throw new Error('Dots directory response exceeds its size limit');
    }
    const reader = response.body?.getReader?.();
    // React Native's fetch polyfill exposes text(), but no streaming body.
    if (!reader) {
        const text = await response.text();
        assertCurrent(signal, isCurrent);
        if (text.length > MAX_PAGE_BYTES || new TextEncoder().encode(text).byteLength > MAX_PAGE_BYTES) {
            throw new Error('Dots directory response exceeds its size limit');
        }
        return parseJson(text);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            assertCurrent(signal, isCurrent);
            const part = await reader.read();
            assertCurrent(signal, isCurrent);
            if (part.done) break;
            size += part.value.byteLength;
            if (size > MAX_PAGE_BYTES) throw new Error('Dots directory response exceeds its size limit');
            chunks.push(part.value);
        }
    } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return parseJson(new TextDecoder().decode(bytes));
}

export interface SessionDirectoryPageResult {
    sessions: SessionHydrationRecord[];
    hasNext: boolean;
    nextCursor: string | null;
}

/** Fetches a single page from the v2 session directory without waking any sessions. */
export async function fetchSessionDirectoryPage(options: {
    serverUrl: string;
    headers: Record<string, string>;
    cursor?: string | null;
    limit?: number;
    signal?: AbortSignal;
    isCurrent: () => boolean;
}): Promise<SessionDirectoryPageResult> {
    assertCurrent(options.signal, options.isCurrent);
    const limit = Math.max(1, Math.min(PAGE_SIZE, options.limit ?? PAGE_SIZE));
    const query = new URLSearchParams({ limit: String(limit) });
    if (options.cursor) query.set('cursor', options.cursor);
    const response = await fetch(`${options.serverUrl.replace(/\/$/, '')}/v2/sessions?${query}`, {
        headers: options.headers,
        signal: options.signal,
        redirect: 'error',
    });
    assertCurrent(options.signal, options.isCurrent);
    if (!response.ok) {
        throw new SessionDirectoryHttpError(`Failed to fetch session directory: ${response.status}`, response.status);
    }
    const parsed = page.safeParse(await responseJson(response, options.signal, options.isCurrent));
    if (!parsed.success) throw new Error('Session directory response has an invalid shape');
    const current = parsed.data;
    if (current.hasNext !== (current.nextCursor !== null)) {
        throw new Error('Session directory pagination is inconsistent');
    }
    const seen = new Set<string>();
    const sessions: SessionHydrationRecord[] = [];
    for (const session of current.sessions) {
        if (seen.has(session.id)) continue;
        seen.add(session.id);
        sessions.push({ ...session, lastMessage: null });
    }
    return {
        sessions,
        hasNext: current.hasNext,
        nextCursor: current.nextCursor,
    };
}

/** Existing v2 cursor protocol; publish nothing until every page completes cleanly. */
export async function fetchSessionDirectory(options: {
    serverUrl: string; headers: Record<string, string>; signal?: AbortSignal; isCurrent: () => boolean;
    onPage?: (sessions: SessionHydrationRecord[]) => boolean | void;
}): Promise<SessionHydrationRecord[]> {
    const rows: SessionHydrationRecord[] = [];
    const seenIds = new Set<string>(), seenCursors = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
        assertCurrent(options.signal, options.isCurrent);
        const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (cursor) query.set('cursor', cursor);
        const response = await fetch(`${options.serverUrl.replace(/\/$/, '')}/v2/sessions?${query}`, {
            headers: options.headers, signal: options.signal, redirect: 'error',
        });
        assertCurrent(options.signal, options.isCurrent);
        if (!response.ok) throw new SessionDirectoryHttpError(`Failed to fetch Dots directory: ${response.status}`, response.status);
        const parsed = page.safeParse(await responseJson(response, options.signal, options.isCurrent));
        if (!parsed.success) throw new Error('Dots directory response has an invalid shape');
        const current = parsed.data;
        if (current.hasNext !== (current.nextCursor !== null)) throw new Error('Dots directory pagination is inconsistent');
        const pageRows: SessionHydrationRecord[] = [];
        for (const session of current.sessions) {
            if (seenIds.has(session.id)) throw new Error('Dots directory cursor did not advance');
            seenIds.add(session.id);
            const hydrated: SessionHydrationRecord = { ...session, lastMessage: null };
            rows.push(hydrated);
            pageRows.push(hydrated);
        }
        if (options.onPage?.(pageRows) === true) return rows;
        if (!current.hasNext) return rows;
        const next = current.nextCursor!;
        if (current.sessions.length === 0 || next !== `cursor_v1_${current.sessions.at(-1)!.id}`
            || next === cursor || seenCursors.has(next)) throw new Error('Dots directory cursor did not advance');
        seenCursors.add(next); cursor = next;
    }
}

/**
 * Authoritative single-session lookup within the authenticated account.
 * Distinguishes an explicit `session_not_found` 404 from an ambiguous 404
 * (e.g. an older relay that does not expose `GET /v1/sessions/:sessionId`).
 */
export async function fetchSessionById(options: {
    serverUrl: string; headers: Record<string, string>; sessionId: string;
    signal?: AbortSignal; isCurrent: () => boolean;
}): Promise<SessionLookupResult> {
    try {
        assertCurrent(options.signal, options.isCurrent);
        const response = await fetch(`${options.serverUrl.replace(/\/$/, '')}/v1/sessions/${encodeURIComponent(options.sessionId)}`, {
            headers: options.headers, signal: options.signal, redirect: 'error',
        });
        assertCurrent(options.signal, options.isCurrent);
        if (response.status === 401 || response.status === 403) return { status: 'unauthorized' };
        if (response.status === 404) {
            try {
                const body = await responseJson(response, options.signal, options.isCurrent);
                if (sessionNotFoundResponse.safeParse(body).success) return { status: 'missing' };
            } catch {
                // Non-JSON or unreadable 404 body is ambiguous (likely proxy or older relay).
            }
            return { status: 'unsupported' };
        }
        if (!response.ok) return { status: 'network_error' };
        const parsed = singleSessionResponse.safeParse(await responseJson(response, options.signal, options.isCurrent));
        if (!parsed.success || parsed.data.session.id !== options.sessionId) return { status: 'network_error' };
        return { status: 'found', session: { ...parsed.data.session, lastMessage: null } };
    } catch {
        return { status: 'network_error' };
    }
}
