import { apiSocket } from './apiSocket';
import type { ApiMessage } from './apiTypes';
import type { DispatchRound } from './dotsWorkspaceRead';
import { noteEvidence } from './dispatchEvidence';
import { readWithDeadline } from './sessionRead';
import { sync } from './sync';
import { normalizeRawMessage, RawRecordSchema } from './typesRaw';

// Read a bounded window directly by sequence. Do not move the conversation's pagination
// cursor or import the session history into the Dot. Steers may have no Relay message.
export async function dispatchMessage(workspace: string, taskId: string, sessionId: string, round: DispatchRound,
    current: () => boolean) {
    if (!current() || sessionId !== round.sessionId || !round.position && !round.after) throw Error('missing_position');
    await sync.ensureSessionReady(sessionId);
    const key = sync.encryption.getSessionEncryption(sessionId);
    if (!key || !current()) throw Error('missing_session');
    const after = round.position ? round.position.seq - 1 : round.after!;
    const limit = round.notes.length || !round.position ? 100 : 1;
    const messages = await readWithDeadline(async signal => {
        const response = await apiSocket.request(`/v3/sessions/${sessionId}/messages?after_seq=${after}&limit=${limit}`, { signal });
        if (!response.ok) throw Error('missing_message');
        return (await response.json()).messages as ApiMessage[];
    }, undefined, 8000);
    if (!current() || key !== sync.encryption.getSessionEncryption(sessionId)) throw Error('changed_account');
    const rows = await key.decryptMessages(messages);
    if (!current() || key !== sync.encryption.getSessionEncryption(sessionId)) throw Error('changed_account');
    const index = rows.findIndex(row => {
        if (!row || row.content?.role !== 'user') return false;
        const route = (row.content.meta as { noteRoute?: { workspaceSession: string; taskId: string; sendId: string } })?.noteRoute;
        const bound = route?.workspaceSession === workspace && route.taskId === taskId && route.sendId === round.id;
        if (route && !bound) return false;
        const position = round.position;
        return position ? row.seq === position.seq && (!position.messageId || row.id === position.messageId) : bound;
    });
    const row = rows[index];
    if (!row || row.content?.role !== 'user' || typeof row.content.content.text !== 'string') throw Error('missing_message');
    const history = [];
    let started = false;
    for (const item of rows.slice(index + 1)) {
        if (!item?.content || item.content.role === 'user') break;
        if (item.content.role === 'session') {
            const parsed = RawRecordSchema.safeParse(item.content);
            if (!parsed.success || parsed.data.role !== 'session') break;
            const event = parsed.data.content.data;
            if (event.ev.t === 'turn-end' || event.ev.t === 'turn-start' && started) break;
            if (event.ev.t === 'turn-start') {
                if (round.turn && event.turn !== round.turn) break;
                started = true;
                continue;
            }
        }
        const normalized = normalizeRawMessage(item.id, item.localId, item.createdAt, item.content, item.seq ?? undefined);
        if (!normalized) break;
        history.push(normalized);
    }
    return { text: row.content.content.text, seq: row.seq, reads: noteEvidence(history, round.notes.map(note => note.id), round.turn) };
}

export type DotOriginMessage = { id: string; seq: number; text: string; createdAt?: number };

// Read only the single bound originating user message from the Dot conversation on demand.
export async function readDotOriginMessage(
    dotSessionId: string,
    origin: { inputSeq: number; inputId: string },
    current: () => boolean,
): Promise<DotOriginMessage | null> {
    if (!current()) return null;
    await sync.ensureSessionReady(dotSessionId);
    const key = sync.encryption.getSessionEncryption(dotSessionId);
    if (!key || !current()) return null;
    const after = Math.max(0, origin.inputSeq - 1);
    const messages = await readWithDeadline(async signal => {
        const response = await apiSocket.request(`/v3/sessions/${dotSessionId}/messages?after_seq=${after}&limit=1`, { signal });
        if (!response.ok) throw Error('missing_origin_message');
        return (await response.json()).messages as ApiMessage[];
    }, undefined, 8000);
    if (!current() || key !== sync.encryption.getSessionEncryption(dotSessionId)) return null;
    const rows = await key.decryptMessages(messages);
    if (!current() || key !== sync.encryption.getSessionEncryption(dotSessionId)) return null;
    const row = rows.find(item => item && item.seq === origin.inputSeq && item.id === origin.inputId && item.content?.role === 'user');
    if (!row || row.content?.role !== 'user' || typeof row.content.content.text !== 'string') return null;
    return { id: row.id, seq: origin.inputSeq, text: row.content.content.text, createdAt: row.createdAt };
}
