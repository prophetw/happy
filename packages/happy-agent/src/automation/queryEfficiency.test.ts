import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutomationControl, methods, type Policy } from './control';
import { Journal } from './journal';
import { projectResponse } from './rest/projection';
import type { MessagePage, Transport } from './relay';
import type { TurnWindow } from './sessionRead';
import type { DecryptedMachine, DecryptedSession } from '../api';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));
const policy: Policy = { version: 1, serverUrl: 'https://relay.invalid', methods: [...methods], machines: [{ id: 'm1', directories: ['/fixture'] }], sessionIDs: ['s1'] };
const session = { id: 's1', active: true, metadata: { machineId: 'm1', path: '/fixture', flavor: 'codex' }, encryption: { key: new Uint8Array([9, 8, 7]), variant: 'dataKey' }, agentState: {} } as unknown as DecryptedSession;
const machine = { id: 'm1', active: true, encryption: session.encryption, metadata: {} } as DecryptedMachine;
const req = (method: string, fields: Record<string, unknown> = {}) => ({ version: 1, method, ...fields });
const agentRow = (seq: number, ev: Record<string, unknown>, turn = 't1'): MessagePage['messages'][number] => ({
    id: `m${seq}`, seq, localId: null, content: { role: 'session', content: { role: 'agent', turn, ev } },
});
const hiddenRow = (seq: number, turn = 't1') => agentRow(seq, { t: 'tool-call-start', call: `call-${seq}` }, turn);
const textRow = (seq: number, text: string, turn = 't1') => agentRow(seq, { t: 'text', text }, turn);
const turnStart = (seq: number, turn = 't1') => agentRow(seq, { t: 'turn-start' }, turn);
const turnEnd = (seq: number, turn = 't1', status = 'completed') => agentRow(seq, { t: 'turn-end', status }, turn);

function setup(rows: MessagePage['messages'], resultWindow?: TurnWindow) {
    const dir = mkdtempSync(join(tmpdir(), 'happy-query-efficiency-'));
    dirs.push(dir);
    let reads = 0, rawRows = 0;
    const transport = {
        machines: vi.fn(async () => [machine]),
        sessions: vi.fn(async () => ({ sessions: [session], nextCursor: null })),
        rpc: vi.fn(async () => ({ version: 1, process: 'running' })),
        messages: vi.fn(async (_session: DecryptedSession, cursor: number, limit: number): Promise<MessagePage> => {
            reads++;
            const tail = rows.filter(row => row.seq > cursor);
            const page = tail.slice(0, limit);
            rawRows += page.length;
            return { messages: page, hasMore: tail.length > limit };
        }),
        messagesBefore: vi.fn(async (_session: DecryptedSession, before: number, limit: number): Promise<MessagePage> => {
            const found = rows.filter(row => row.seq < before).reverse();
            return { messages: found.slice(0, limit), hasMore: found.length > limit };
        }),
        send: vi.fn(async () => ({ id: 'm', seq: 1 })),
    };
    const control = new AutomationControl(transport as Transport, policy, new Journal(dir), undefined, resultWindow);
    return { control, transport, reads: () => reads, rawRows: () => rawRows };
}

async function collect(control: AutomationControl, method: string, fields: Record<string, unknown>) {
    const pages: any[] = [];
    const { after_seq, ...rest } = fields;
    let cursor = Number(fields.cursor ?? after_seq ?? 0);
    for (let guard = 0; guard < 100; guard++) {
        const result: any = await control.handle(req(method, { ...rest, cursor }));
        expect(result.ok, JSON.stringify(result)).toBe(true);
        pages.push(result.data);
        expect(result.data.nextCursor).toBeGreaterThanOrEqual(cursor);
        if (result.data.hasMore) expect(result.data.nextCursor).toBeGreaterThan(cursor);
        cursor = result.data.nextCursor;
        if (!result.data.hasMore) return pages;
    }
    throw new Error('pagination did not settle');
}

describe('query efficiency: hidden placeholder projection', () => {
    it('marks only a direct or queued client input on the next turn without copying its text', async () => {
        const user = (seq: number, meta: Record<string, unknown> = {}, localId = 'web-id') => ({
            id: 'u' + seq, seq, localId, content: { role: 'user', content: { type: 'text', text: 'private input' }, meta: { sentFrom: 'web', ...meta } },
        });
        const logs = async (rows: MessagePage['messages']) => {
            const { control } = setup([...rows, turnStart(15, 'next')]);
            const raw = await control.handle(req('sessions.logs', { sessionID: 's1', cursor: 9, limit: 8 }));
            const wire = projectResponse(projectResponse(raw));
            expect((wire.data as any).messages.at(-1)).not.toHaveProperty('text');
            const start = (wire.data as any).messages.at(-1);
            expect(start.turnID).toBe('next');
            return start;
        };
        expect(await logs([turnEnd(10), user(12), hiddenRow(13)])).toMatchObject({ source: 'manual', inputSeq: 12 });
        const queued = user(4, { deliveryMode: 'queue', sentFrom: 'ios' });
        expect(await logs([turnStart(2), queued, hiddenRow(8), turnEnd(10)])).toMatchObject({ source: 'manual', inputSeq: 4 });
        for (const rows of [[turnStart(2), user(4), turnEnd(10)], [turnStart(2), queued, turnStart(8, 'other'), turnEnd(10)],
            [turnStart(2), queued, user(6, { deliveryMode: 'queue' }), turnEnd(10)], [user(11)], [turnEnd(10)], [turnEnd(10), user(11), user(12)],
            [turnEnd(10), user(11, {}, 'automation:x')], ...[{ sentFrom: 'happy-automation' }, { deliveryMode: 'steer' },
                { dotSendRequestId: 'another' }, { dotTaskId: 'other' }, { forwarded: true }, { sentFrom: 'unknown' }]
                .map(meta => [turnEnd(10), user(11, meta)])]) {
            expect(await logs(rows)).not.toHaveProperty('inputSeq');
        }
    });

    it('drops omitted rows, scans a bounded number of raw rows, and advances the cursor', async () => {
        const rows = Array.from({ length: 2100 }, (_, index) => hiddenRow(index + 1));
        const s = setup(rows);
        const first: any = await s.control.handle(req('sessions.status', { sessionID: 's1', cursor: 1000, limit: 8 }));
        expect(first.ok).toBe(true);
        expect(first.data).toMatchObject({ sessionID: 's1', messages: [], omittedCount: 1000, nextCursor: 2000, hasMore: true });
        expect(JSON.stringify(first)).not.toContain('"kind":"omitted"');
        expect(s.reads()).toBeLessThanOrEqual(3);
        expect(s.rawRows()).toBe(1000);
        const second: any = await s.control.handle(req('sessions.status', { sessionID: 's1', cursor: 2000, limit: 8 }));
        expect(second.data).toMatchObject({ messages: [], omittedCount: 100, nextCursor: 2100, hasMore: false });
        expect(s.reads()).toBeLessThanOrEqual(5);
    });

    it('fills sparse pages with useful messages without loss or duplicates across the tail', async () => {
        const rows: MessagePage['messages'] = [];
        const expected: string[] = [];
        for (let seq = 1; seq <= 2100; seq++) {
            if (seq === 1) rows.push(turnStart(seq));
            else if (seq === 2100) rows.push(turnEnd(seq));
            else if (seq % 50 === 0) { rows.push(textRow(seq, `visible-${seq}`)); expected.push(`visible-${seq}`); }
            else rows.push(hiddenRow(seq));
        }
        const s = setup(rows);
        const pages = await collect(s.control, 'sessions.logs', { sessionID: 's1', cursor: 0, limit: 100 });
        const messages = pages.flatMap(page => page.messages);
        expect(pages.length).toBeLessThanOrEqual(3);
        expect(messages.every(message => message.kind !== 'omitted')).toBe(true);
        expect(messages.filter(message => message.kind === 'text').map(message => message.text)).toEqual(expected);
        expect(new Set(messages.map(message => message.seq)).size).toBe(messages.length);
        expect(messages.at(-1)).toMatchObject({ kind: 'turn', state: 'completed' });
        expect(pages.reduce((count, page) => count + (page.omittedCount ?? 0), 0)).toBe(rows.filter(row =>
            (row.content as any).content.ev.t === 'tool-call-start').length);
        expect(pages.at(-1).nextCursor).toBe(2100);
        expect(pages.at(-1).hasMore).toBe(false);
    });

    it('returns a new message after hidden-only history with tail semantics', async () => {
        const rows = [1, 2, 3, 4, 5].map(seq => hiddenRow(seq));
        rows.push(textRow(6, 'new visible message'), turnEnd(7));
        const s = setup(rows);
        const result: any = await s.control.handle(req('sessions.status', { sessionID: 's1', cursor: 0, limit: 8 }));
        expect(result.data).toMatchObject({ messages: [{ kind: 'text', seq: 6, text: 'new visible message' },
            { kind: 'turn', seq: 7, state: 'completed' }], omittedCount: 5, nextCursor: 7, hasMore: false, turn: { state: 'completed' } });
    });

    it('paginates turn results across hidden rows and stops at the bound result window', async () => {
        const rows: MessagePage['messages'] = [turnStart(1)];
        for (let seq = 2; seq <= 150; seq++) rows.push(seq % 2 === 0 ? hiddenRow(seq) : textRow(seq, `delta-${seq}`));
        rows.push(turnEnd(151));
        for (let seq = 152; seq <= 160; seq++) rows.push(hiddenRow(seq, 't2'));
        const s = setup(rows, { seq: 1, cursor: 151 });
        const pages = await collect(s.control, 'sessions.result', { sessionID: 's1', turnID: 't1', cursor: 0, limit: 100 });
        expect(pages).toHaveLength(1);
        expect(pages[0].ready).toBe(true);
        expect(pages[0].outcome).toBe('completed');
        expect(pages[0].nextCursor).toBe(151);
        expect(pages[0].hasMore).toBe(false);
        expect(pages[0].messages.every((message: any) => message.turnID === 't1')).toBe(true);
        expect(pages[0].messages.at(-1)).toMatchObject({ kind: 'turn', seq: 151, state: 'completed' });
        expect(pages[0].omittedCount).toBe(75);
        expect(JSON.stringify(pages[0])).not.toContain('"kind":"omitted"');
    });

    it('preserves internal scheduling evidence instead of applying the public projection', async () => {
        const s = setup([turnStart(1), hiddenRow(2), textRow(3, 'internal'), turnEnd(4)]);
        const result: any = await s.control.handle(req('sessions.status', { sessionID: 's1', cursor: 0, limit: 100 }), true);
        expect(result.ok).toBe(true);
        expect(result.data.messages).toMatchObject([
            { kind: 'turn', seq: 1, state: 'running' },
            { kind: 'tool-start', seq: 2, call: 'call-2' },
            { kind: 'text', seq: 3, text: 'internal' },
            { kind: 'turn', seq: 4, state: 'completed' },
        ]);
        const internal: any = await s.control.handle(req('sessions.status', { sessionID: 's1', cursor: 0, limit: 2 }), false, false);
        expect(internal.data.messages.some((message: any) => message.kind === 'omitted')).toBe(true);
    });

    it('keeps omittedCount through the gateway allowlist projection', () => {
        const projected = projectResponse({ version: 1, ok: true, data: {
            sessionID: 's1', messages: [], omittedCount: 42, nextCursor: 10, hasMore: false, secret: 'drop-me',
        } }) as any;
        expect(projected.data).toMatchObject({ sessionID: 's1', messages: [], omittedCount: 42, nextCursor: 10, hasMore: false });
        expect(projected.data.secret).toBeUndefined();
    });
});
