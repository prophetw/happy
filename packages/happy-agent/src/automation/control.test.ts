import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { AutomationControl, methods, projectMessage, redact, redactValue, validatePolicy, type Policy } from './control';
import { Journal } from './journal';
import { serveJsonLines } from './main';
import type { MessagePage, Transport } from './relay';
import type { DecryptedMachine, DecryptedSession } from '../api';
import { readManualCompletedTurn } from './sessionRead';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(p => rmSync(p, { recursive: true, force: true })));
const policy: Policy = { version: 1, serverUrl: 'https://relay.invalid', methods: [...methods], machines: [{ id: 'm1', directories: ['/fixture'] }], sessionIDs: ['s1'] };
const session = { id: 's1', active: true, metadata: { machineId: 'm1', path: '/fixture', flavor: 'codex', secret: 'NEVER_OUTPUT' }, encryption: { key: new Uint8Array([9,8,7]), variant: 'dataKey' }, agentState: {} } as unknown as DecryptedSession;
const machine = { id: 'm1', active: true, encryption: session.encryption, metadata: { secret: 'NEVER_OUTPUT' } } as DecryptedMachine;
function setup(p = structuredClone(policy)) {
    const dir = mkdtempSync(join(tmpdir(), 'happy-connector-test-')); dirs.push(dir);
    const journal = new Journal(dir);
    const transport = {
        machines: vi.fn(async () => [machine]),
        sessions: vi.fn(async () => ({ sessions: [session], nextCursor: null as string | null })),
        rpc: vi.fn(async (_m: DecryptedMachine, r: Record<string, unknown>): Promise<Record<string, unknown>> => r.operation === 'status'
            ? { version: 1, process: 'running' } : { version: 1, sessionID: 's1', state: r.operation === 'cancel' ? 'cancel_requested' : 'confirmed', process: 'running' }),
        messages: vi.fn(async () => ({ messages: [] as { id: string; seq: number; localId: string | null; content: unknown }[], hasMore: false })),
        messagesBefore: vi.fn(async (_session: DecryptedSession, _before: number, _limit: number): Promise<MessagePage> =>
            ({ messages: [], hasMore: false })),
        send: vi.fn(async () => ({ id: 'msg1', seq: 10 })),
    };
    return { dir, journal, transport, control: new AutomationControl(transport as Transport, p, journal) };
}
const req = (method: string, fields: Record<string, unknown> = {}) => ({ version: 1, method, ...fields });
const create = req('tasks.create', { requestID: 'r1', machineID: 'm1', directory: '/fixture' });
const send = req('sessions.send', { requestID: 'send1', sessionID: 's1', text: 'do fixture work' });
const call = async (s: ReturnType<typeof setup>, input: unknown) => await s.control.handle(input) as any;

it('proves a manual completion from contiguous Relay rows without accepting an automation receipt', async () => {
    const input = { id: 'manual', seq: 10, localId: 'ac783c70-0d64-4719-b83c-804686226228',
        content: { role: 'user', content: { type: 'text', text: 'continue' } } };
    const start = agentRow(11, { t: 'turn-start' });
    const complete = agentRow(12, { t: 'turn-end', status: 'completed' });
    const prove = (rows: MessagePage['messages']) => readManualCompletedTurn(10, async cursor => ({
        messages: rows.filter(row => row.seq > cursor).slice(0, 2), hasMore: rows.some(row => row.seq > cursor + 2),
    }));
    await expect(prove([input, start, complete])).resolves.toBe(12);
    await expect(prove([input, agentRow(11, { t: 'turn-end', status: 'cancelled' }, undefined, 'interrupted'),
        { ...start, seq: 12 }, { ...complete, seq: 13 }])).resolves.toBe(13);
    await expect(prove([{ ...input, localId: 'automation:old-request' }, start, complete])).resolves.toBeUndefined();
    await expect(prove([input, complete])).resolves.toBeUndefined();
    await expect(prove([input, start, agentRow(12, { t: 'turn-end', status: 'completed' }, undefined, 'other-turn')])).resolves.toBeUndefined();
    await expect(prove([input, start, complete, { ...input, seq: 13 }])).resolves.toBeUndefined();
});

function agentRow(seq: number, ev: Record<string, unknown>, item?: string, turn = 't1'): MessagePage['messages'][number] {
    return { id: `message_${seq}`, seq, localId: null,
        content: { role: 'session', content: { role: 'agent', turn, codexItemId: item, ev } } };
}

describe('compact session reads', () => {
    it('uses the latest turn and returns its complete snapshot once across multiple pages', async () => {
        const s = setup();
        const pieces = Array.from({ length: 1221 }, (_, index) => agentRow(index + 4,
            { t: 'text', text: '字', textOffset: index }, 'answer'));
        const answer = '字'.repeat(pieces.length);
        const rows = [
            agentRow(1, { t: 'turn-start' }),
            agentRow(2, { t: 'text', text: '先检查文件。' }),
            agentRow(3, { t: 'text', text: 'PRIVATE_THOUGHT', thinking: true }),
            ...pieces,
            agentRow(1225, { t: 'text', text: answer, textOffset: 0, textSnapshot: true }, 'answer'),
            agentRow(1226, { t: 'turn-end', status: 'completed' }),
            agentRow(1227, { t: 'turn-start' }, undefined, 't2'),
        ];
        s.transport.messagesBefore.mockImplementation(async (_session, before, limit) => {
            const found = rows.filter(row => row.seq < before).reverse();
            return { messages: found.slice(0, limit), hasMore: found.length > limit };
        });
        expect(await call(s, req('sessions.status', { sessionID: 's1', view: 'compact' }))).toMatchObject({
            ok: true, data: { messages: [], nextCursor: 1227, hasMore: false, turn: { turnID: 't2', state: 'running' } },
        });
        expect(s.transport.messagesBefore).toHaveBeenCalledTimes(1);
        expect(s.transport.messagesBefore).toHaveBeenCalledWith(session, 2_147_483_647, 500);
        s.transport.messagesBefore.mockClear();
        const result = await call(s, req('sessions.result', { sessionID: 's1', turnID: 't1', view: 'compact' }));
        expect(result).toMatchObject({ ok: true, data: { ready: true, outcome: 'completed', hasMore: false, truncated: false } });
        expect(result.data.messages.filter((message: { kind: string }) => message.kind === 'text').map((message: { text: string }) => message.text))
            .toEqual(['先检查文件。', answer]);
        expect(result.data.messages.every((message: { turnID: string }) => message.turnID === 't1')).toBe(true);
        expect(s.transport.messagesBefore).toHaveBeenCalledTimes(3);
        expect(s.transport.messages).not.toHaveBeenCalled();
    });

    it('reconstructs legacy offsets and redacts secrets spanning fragments', async () => {
        const s = setup(), prefix = '🔎  Bearer ';
        s.transport.messagesBefore.mockResolvedValueOnce({ messages: [
            agentRow(7, { t: 'turn-end', status: 'partial' }),
            agentRow(6, { t: 'text', text: 'missing suffix', textOffset: 9 }, 'gap'),
            agentRow(5, { t: 'text', text: 'ok', textOffset: 0 }, 'gap'),
            agentRow(4, { t: 'text', text: 'ken\n下一行', textOffset: prefix.length + 'private-to'.length }, 'legacy'),
            agentRow(3, { t: 'text', text: 'private-to', textOffset: prefix.length }, 'legacy'),
            agentRow(2, { t: 'text', text: prefix, textOffset: 0 }, 'legacy'),
            agentRow(1, { t: 'turn-start' }),
        ], hasMore: false });
        const result = await call(s, req('sessions.result', { sessionID: 's1', turnID: 't1', view: 'compact' }));
        expect(result).toMatchObject({ ok: true, data: { ready: true, outcome: 'partial', truncated: true } });
        expect(result.data.messages.slice(1, -1)).toMatchObject([
            { kind: 'text', text: '🔎  Bearer [REDACTED]\n下一行', truncated: false },
            { kind: 'text', text: 'ok', truncated: true },
        ]);
    });

    it('marks a bounded lookup as truncated when the requested turn is outside its window', async () => {
        const s = setup();
        s.transport.messagesBefore.mockImplementation(async (_session, before, limit) => ({
            messages: Array.from({ length: limit }, (_, index) => agentRow(Math.min(before, 10001) - index - 1,
                { t: 'text', text: 'other turn' }, undefined, 't2')),
            hasMore: true,
        }));
        expect(await call(s, req('sessions.result', { sessionID: 's1', turnID: 't1', view: 'compact' }))).toMatchObject({
            ok: true, data: { ready: false, outcome: 'unknown', messages: [], nextCursor: 10000, hasMore: false, truncated: true },
        });
        expect(s.transport.messagesBefore).toHaveBeenCalledTimes(12);
    });
});

describe('scoped JSONL automation contract', () => {
    it('creates a task receipt and never re-spawns a confirmed task', async () => {
        const s = setup();
        expect(await call(s, create)).toMatchObject({ ok: true, data: { taskID: 'r1', sessionID: 's1', state: 'confirmed' } });
        expect(await call(s, create)).toMatchObject({ ok: true });
        expect(s.transport.rpc.mock.calls.map(c => c[1].operation)).toEqual(['create', 'request']);
        expect(await call(s, { ...create, directory: '/other' })).toMatchObject({ ok: false });
    });
    it('persists unknown before dispatch, queries after timeout, never resends on lookup', async () => {
        const s = setup();
        s.transport.send.mockRejectedValueOnce(new Error('Authorization: Bearer PRIVATE'));
        expect(await call(s, send)).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE_OR_UNKNOWN' } });
        expect(s.journal.get('send1')?.state).toBe('unknown');
        s.transport.messages.mockResolvedValueOnce({ messages: [{ id: 'msg1', seq: 10, localId: 'automation:send1', content: null }], hasMore: false });
        const restarted = new AutomationControl(s.transport as Transport, policy, new Journal(s.dir));
        expect(await restarted.handle(req('requests.get', { requestID: 'send1' }))).toMatchObject({ ok: true, data: { state: 'submitted', messageID: 'msg1' } });
        expect(s.transport.send).toHaveBeenCalledTimes(1);
        expect(readFileSync(join(s.dir, readdirSync(s.dir)[0]), 'utf8')).not.toContain('do fixture work');
    });
    it('allows explicit same-key retry using receiver dedupe, rejects conflicting payloads', async () => {
        const s = setup();
        s.transport.send.mockRejectedValueOnce(new Error('timeout'));
        await call(s, send);
        expect(await call(s, { ...send, text: 'different payload' })).toMatchObject({ error: { code: 'REQUEST_ID_CONFLICT' } });
        expect(await call(s, send)).toMatchObject({ data: { state: 'submitted' } });
        expect(s.transport.send.mock.calls.map(c => (c as unknown[])[1])).toEqual(['send1', 'send1']);
    });
    it('does not grant a create retry on a missing receipt after a network failure', async () => {
        const s = setup();
        s.transport.rpc.mockRejectedValueOnce(new Error('offline'));
        expect(await call(s, create)).toMatchObject({ ok: false });
        s.transport.rpc.mockResolvedValueOnce({ version: 1, errorCode: 'NOT_FOUND' });
        expect(await call(s, req('requests.get', { requestID: 'r1' }))).toMatchObject({ data: { state: 'unavailable', safeToRetrySameRequestID: false } });
        expect(s.transport.rpc.mock.calls.map(c => c[1].operation)).toEqual(['create', 'request']);
        expect(await call(s, create)).toMatchObject({ data: { state: 'confirmed' } });
        expect(s.transport.rpc.mock.calls.map(c => c[1].operation)).toEqual(['create', 'request', 'request']);
    });
    it.each(['AGY_ACP_PROTOCOL_UNSUPPORTED', 'AGY_ACP_LOAD_REQUIRED', 'AGY_ACP_UNAVAILABLE', 'AGY_ACP_BYPASS_UNAVAILABLE',
        'AGY_ACP_MODEL_UNAVAILABLE', 'AGY_ACP_EFFORT_UNAVAILABLE', 'AGY_ACP_MODE_UNAVAILABLE'])(
        'preserves bound AGY incompatibility %s without arbitrary diagnostic data', async errorCode => {
            const s = setup();
            s.transport.rpc.mockResolvedValue({ version:1, operation:'create', state:'failed', errorCode, stderr:'private' });
            for (const input of [create, req('requests.get',{requestID:'r1'}), create]) {
                const reply = await call(s,input);
                expect(reply).toMatchObject({ ok:true, data:{ state:'failed', errorCode, safeToRetrySameRequestID:false } });
                expect(JSON.stringify(reply)).not.toContain('private');
            }
            expect(s.transport.rpc.mock.calls.map(c => c[1].operation)).toEqual(['create', 'request', 'request']);
        });
    it('does not withdraw or replace a known launch after the endpoint loses its receipt', async () => {
        const s = setup();
        const attempt = {id:'first',digest:'a'.repeat(64),previous:null};
        s.control = new AutomationControl(s.transport as Transport, policy, s.journal, attempt);
        s.transport.rpc.mockResolvedValueOnce({version:1,operation:'create',state:'unknown',createAttempt:attempt,errorCode:'SPAWN_EXITED_UNVERIFIED'});
        await call(s,create);
        s.transport.rpc.mockResolvedValueOnce({version:1,errorCode:'NOT_FOUND'});
        await call(s,req('requests.get',{requestID:'r1'}));
        for (const next of [{...attempt,digest:'b'.repeat(64)}, {...attempt,id:'second',previous:'first'}]) {
            s.control = new AutomationControl(s.transport as Transport,policy,s.journal,next);
            expect(await call(s,create)).toMatchObject({ok:false,error:{code:'REQUEST_ID_CONFLICT'}});
        }
        expect(s.transport.rpc.mock.calls.map(c=>c[1].operation)).toEqual(['create','request']);
    });
    it('rejects a mismatched generation or missing session without overwriting the original launch', async () => {
        const s = setup();
        s.transport.rpc.mockRejectedValueOnce(new Error('offline'));
        await call(s, create);
        for (const invalid of [{sessionID:'s1',createAttempt:{id:'foreign'}}, {}]) {
            s.transport.rpc.mockResolvedValueOnce({version:1,state:'confirmed',...invalid});
            expect(await call(s, create)).toMatchObject({ok:false,error:{code:'REQUEST_ID_CONFLICT'}});
            expect(s.journal.get('r1')?.sessionID).toBeUndefined();
        }
        expect(s.transport.rpc.mock.calls.filter(c => c[1].operation === 'create')).toHaveLength(1);
    });
    it('keeps cancel ack separate from stopped and does not infer completion from idle', async () => {
        const s = setup();
        expect(await call(s, req('sessions.cancel', { requestID: 'c1', sessionID: 's1' }))).toMatchObject({ data: { state: 'cancel_requested', process: 'running' } });
        expect(await call(s, req('sessions.status', { sessionID: 's1' }))).toMatchObject({ data: { process: 'running', turn: { state: 'unknown' } } });
        s.transport.rpc.mockResolvedValueOnce({ version: 1, process: 'stopped' });
        expect(await call(s, req('sessions.status', { sessionID: 's1' }))).toMatchObject({ data: { process: 'stopped' } });
    });
    it('uses scoped log cursors and preserves failed/cancelled turn outcomes', async () => {
        const s = setup();
        s.transport.messages.mockResolvedValueOnce({ messages: [
            { id: 'msg1', seq: 11, localId: null, content: { role: 'session', content: { role: 'agent', turn: 't1', ev: { t: 'turn-end', status: 'failed' } } } },
        ], hasMore: true });
        expect(await call(s, req('sessions.logs', { sessionID: 's1', cursor: 10, limit: 1 }))).toMatchObject({ data: { nextCursor: 11, hasMore: true, turn: { state: 'failed' } } });
        expect(s.transport.messages).toHaveBeenCalledWith(session, 10, 1);
        expect(projectMessage({ id: 'msg', seq: 1, content: { role: 'session', content: { role: 'agent', ev: { t: 'turn-end', status: 'cancelled' } } } })).toMatchObject({ state: 'cancelled' });
        expect(projectMessage({ id: 'msg', seq: 2, content: { role: 'session', content: { role: 'agent', turn: 'partial-turn', ev: { t: 'turn-end', status: 'partial', errorCode: 'partialSuccess' } } } })).toMatchObject({ state: 'partial', turnID: 'partial-turn' });
        expect(projectMessage({ id: 'msg', seq: 3, content: { role: 'session', content: { role: 'agent', turn: 'partial-turn', ev: { t: 'service', text: 'Error: edits applied; token=fixture123' } } } }, true)).toMatchObject({ text: 'Error: edits applied; token=[REDACTED]' });
        expect(redactValue({ 'access-token': 'raw-token', 'client-secret': 'raw-secret', 'x-api-key': 'raw-key', nested: { safe: 'visible' } }))
            .toEqual({ 'access-token': '[REDACTED]', 'client-secret': '[REDACTED]', 'x-api-key': '[REDACTED]', nested: { safe: 'visible' } });
    });
    it('returns a redacted AGY native failure with its bound turn outcome', async () => {
        const s = setup();
        s.transport.sessions.mockResolvedValueOnce({
            sessions: [{ ...session, metadata: { ...session.metadata!, flavor: 'agy' } }],
            nextCursor: null,
        });
        const row = (seq: number, ev: Record<string, unknown>) => ({
            id: `msg${seq}`, seq, localId: null, content: { role: 'session', content: { role: 'agent', turn: 't1', ev } },
        });
        s.transport.messagesBefore.mockResolvedValueOnce({ messages: [
            row(13, { t: 'turn-end', status: 'failed', errorCode: 'agyNativeNotFound' }),
            row(12, { t: 'service', text: 'Error: NOT_FOUND (code 404); token=fixtureSecret' }),
            row(11, { t: 'turn-start' }),
        ], hasMore: false });
        expect(await call(s, req('sessions.result', { sessionID: 's1', turnID: 't1', view: 'compact' }))).toMatchObject({
            data: { ready: true, outcome: 'failed', messages: expect.arrayContaining([
                expect.objectContaining({ kind: 'text', turnID: 't1', text: 'Error: NOT_FOUND (code 404); token=[REDACTED]' }),
            ]) },
        });
    });
    it('paginates sessions beyond v1 150 limit and filters unauthorized records', async () => {
        const s = setup();
        s.transport.sessions.mockResolvedValueOnce({ sessions: [], nextCursor: 'cursor_v1_next' });
        expect(await call(s, req('sessions.status', { sessionID: 's1' }))).toMatchObject({ ok: true });
        expect(s.transport.sessions).toHaveBeenNthCalledWith(2, 'cursor_v1_next');
        s.transport.sessions.mockResolvedValueOnce({ sessions: [{ ...session, id: 'private' }], nextCursor: 'cursor_v1_next' });
        expect(await call(s, req('sessions.list'))).toMatchObject({ data: { sessions: [], nextCursor: 'cursor_v1_next' } });
    });
    it('rereads a scoped create receipt on each authorization and falls back safely when it changes', async () => {
        const p = { ...structuredClone(policy), sessionIDs: [] };
        const s = setup(p);
        const entry = { requestID: 'r', method: 'tasks.create', sessionID: 's1', machineID: 'm1',
            directory: '/fixture', fingerprint: 'fingerprint', state: 'confirmed' };
        s.journal.claim(entry); // existing journal, no hint
        const all = vi.spyOn(s.journal, 'entries');
        const status = req('sessions.status', { sessionID: 's1' });
        expect(await call(s, status)).toMatchObject({ ok: true });
        expect(all).toHaveBeenCalledTimes(1);
        const reopened = new Journal(s.dir);
        const scan = vi.spyOn(reopened, 'entries');
        s.control = new AutomationControl(s.transport as Transport, p, reopened);
        expect(await call(s, status)).toMatchObject({ ok: true });
        expect(scan).not.toHaveBeenCalled();
        const other = setup(p);
        expect(await call(other, status)).toMatchObject({ error: { code: 'FORBIDDEN' } });
        p.machines[0].directories.push('/different');
        s.journal.save({ ...entry, directory: '/different' });
        expect(await call(s, status)).toMatchObject({ error: { code: 'FORBIDDEN' } });
        s.journal.claim({ ...entry, requestID: 'second' });
        expect(await call(s, status)).toMatchObject({ ok: true });
        p.machines[0].directories = [];
        expect(await call(s, status)).toMatchObject({ error: { code: 'FORBIDDEN' } });
    });
    it('denies prefixes, unauthorized targets, arbitrary options and revoked policy', async () => {
        const s = setup();
        for (const input of [
            req('sessions.send', { ...send, sessionID: 's' }),
            { ...create, machineID: 'm2' }, { ...create, shell: 'echo unsafe' },
            req('sessions.status', { sessionID: 's1', cursor: -1 }),
        ]) expect(await call(s, input)).toMatchObject({ ok: false });
        expect(s.transport.send).not.toHaveBeenCalled();
        const p = structuredClone(policy); p.sessionIDs = []; p.methods = ['requests.get'];
        await call(s, send);
        const revoked = new AutomationControl(s.transport as Transport, p, s.journal);
        expect(await revoked.handle(req('requests.get', { requestID: 'send1' }))).toMatchObject({ error: { code: 'FORBIDDEN' } });
    });
    it('returns only allowlisted projections and sanitized errors', async () => {
        const s = setup();
        const result = JSON.stringify(await call(s, req('machines.list')));
        expect(result).not.toMatch(/NEVER_OUTPUT|encryption|dataEncryptionKey|metadata/);
        const text = 'Bearer abcdef token=secret123 api_key="hidden" sk-fixture123 ghp_fixture123';
        expect(redact(text)).not.toMatch(/abcdef|secret123|hidden|sk-fixture123|ghp_fixture123/);
        expect(redact('-----BEGIN PRIVATE KEY-----\nunfinished-secret')).toBe('[REDACTED]');
        s.transport.machines.mockRejectedValue(new Error('Bearer PRIVATE'));
        expect(JSON.stringify(await call(s, req('machines.list')))).not.toContain('PRIVATE');
    });
    it('JSONL survives invalid input and never writes credentials or prose to stdout', async () => {
        const s = setup(), input = new PassThrough(), output = new PassThrough();
        let text = ''; output.on('data', c => { text += c.toString(); });
        const running = serveJsonLines(s.control, input, output);
        input.end('{invalid\n' + JSON.stringify(req('machines.list')) + '\n');
        await running;
        const lines = text.trim().split('\n').map(l => JSON.parse(l));
        expect(lines).toHaveLength(2); expect(lines[0].error.code).toBe('INVALID_JSON'); expect(lines[1].ok).toBe(true);
    });
    it('requires valid policy, HTTPS for remote relay, and method scope', async () => {
        expect(() => validatePolicy(policy)).not.toThrow();
        expect(() => validatePolicy({ ...policy, serverUrl: 'http://remote.invalid' })).toThrow();
        expect(() => validatePolicy({ ...policy, serverUrl: 'https://user:pass@relay.invalid' })).toThrow();
        const s = setup({ ...policy, methods: ['machines.list'] });
        expect(await call(s, send)).toMatchObject({ error: { code: 'FORBIDDEN' } });
    });
});
