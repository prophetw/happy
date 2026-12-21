import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isContinuationCue, isVerificationRequiredText, readManualContinuationAfter } from '../sessionRead';
import type { MessagePage } from '../relay';
import { TaskQueue, continuableTask, recoverableFailedTask } from './taskQueue';
import { TaskScheduler, type Observation, type QueueExecutor } from './taskScheduler';
import { verifyManualTurn } from './turnContinuation';
import { projectResponse } from './projection';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

const userRow = (seq: number, text: string, meta: Record<string, unknown> = {}, localId = '11111111-1111-4111-8111-111111111111') => ({
    id: `u-${seq}`,
    seq,
    localId,
    content: { role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'web', ...meta } },
});
const turnRow = (seq: number, turnID: string, status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled', errorCode?: string) => ({
    id: `t-${seq}`,
    seq,
    localId: null as string | null,
    content: {
        role: 'session',
        content: {
            role: 'agent',
            turn: turnID,
            ev: status === 'running'
                ? { t: 'turn-start' }
                : { t: 'turn-end', status, ...(errorCode ? { errorCode } : {}) },
        },
    },
});
const textRow = (seq: number, turnID: string, text: string) => ({
    id: `m-${seq}`,
    seq,
    localId: null as string | null,
    content: { role: 'session', content: { role: 'agent', turn: turnID, ev: { t: 'text', text } } },
});
const pager = (rows: MessagePage['messages']) => async (cursor: number, limit: number): Promise<MessagePage> => {
    const slice = rows.filter(r => r.seq > cursor).slice(0, limit);
    const last = slice.at(-1)?.seq ?? cursor;
    return { messages: slice, hasMore: rows.some(r => r.seq > last) };
};

it('classifies Verification Required and continuation cues precisely', () => {
    expect(isVerificationRequiredText('Error: Verification Required')).toBe(true);
    expect(isVerificationRequiredText('  Verification Required  ')).toBe(true);
    expect(isVerificationRequiredText('Ordinary build error')).toBe(false);
    expect(isContinuationCue('继续 ')).toBe(true);
    expect(isContinuationCue('请继续。')).toBe(true);
    expect(isContinuationCue('continue')).toBe(true);
    expect(isContinuationCue('顺便帮我改一下登录页')).toBe(false);
});

const wsID = 'a'.repeat(64);
it('holds AGY Verification Required partial turn as blocked awaiting user without failing or replaying', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-verify-req-'));
    roots.push(root);
    const queue = new TaskQueue(root, {}, { machineID: 'machine' });
    const row = queue.enqueue({ requestID: 'send-1', grantID: 'grant', workerID: 'worker', sessionID: 'session', workspaceID: wsID, authorization: '', text: 'fix', resources: [{ key: 'machine', mode: 'shared' }] });
    let observation: Observation = { process: 'running', cursor: 2, seq: 2, messageID: 'm-2', turnID: 'old-turn', outcome: 'running' };
    let sends = 0;
    const executor: QueueExecutor = {
        authorize: async () => {},
        observe: async () => observation,
        send: async () => { sends++; return { seq: 2, id: 'm-2' }; },
        stop: async () => {},
    };
    const scheduler = new TaskScheduler(queue, executor, 'worker');
    await scheduler.tick();
    observation = { process: 'running', cursor: 963, seq: 2, messageID: 'm-2', turnID: 'old-turn', outcome: 'partial', verificationRequired: true, externalRunning: false };
    await scheduler.tick();
    const settled = queue.taskById(row.id)!;
    expect(settled).toMatchObject({ state: 'blocked', reason: 'verification_required_awaiting_user', turnID: 'old-turn', cursor: 963 });
    expect(sends).toBe(1);
    expect(continuableTask(settled)).toBe(true);
    expect(recoverableFailedTask(settled)).toBe(false);
});

it('readManualContinuationAfter distinguishes continuation cue, explicit binding, ambiguous input, and unrelated task', async () => {
    const runningRows = [
        turnRow(963, 'b3lob4o8td1v2hnk2miein8j', 'partial'),
        userRow(966, '继续 '),
        turnRow(967, 'ba22g30u641pygbzjaremioz', 'running'),
        textRow(978, 'ba22g30u641pygbzjaremioz', 'progress'),
    ];
    expect(await readManualContinuationAfter(963, 'b3lob4o8td1v2hnk2miein8j', 'partial', 'req-1', pager(runningRows))).toEqual({
        attribution: 'continuation_cue',
        inputSeq: 966,
        turnID: 'ba22g30u641pygbzjaremioz',
        startSeq: 967,
        state: 'running',
    });

    const completedRows = [
        ...runningRows,
        turnRow(1000, 'ba22g30u641pygbzjaremioz', 'completed'),
    ];
    expect(await readManualContinuationAfter(963, 'b3lob4o8td1v2hnk2miein8j', 'partial', 'req-1', pager(completedRows))).toEqual({
        attribution: 'continuation_cue',
        inputSeq: 966,
        turnID: 'ba22g30u641pygbzjaremioz',
        startSeq: 967,
        state: 'completed',
        seq: 1000,
    });

    const explicitRows = [
        turnRow(963, 'old', 'partial'),
        userRow(966, 'do the second part', { dotSendRequestId: 'req-1' }),
        turnRow(967, 'manual-1', 'running'),
        textRow(968, 'manual-1', 'Error: Verification Required'),
        turnRow(969, 'manual-1', 'partial'),
    ];
    expect(await readManualContinuationAfter(963, 'old', 'partial', 'req-1', pager(explicitRows))).toEqual({
        attribution: 'explicit',
        inputSeq: 966,
        turnID: 'manual-1',
        startSeq: 967,
        state: 'partial',
        seq: 969,
        verificationRequired: true,
    });

    const ambiguousRows = [
        turnRow(963, 'old', 'partial'),
        userRow(966, '顺便看看另一个项目'),
        turnRow(967, 'manual-amb', 'running'),
    ];
    expect(await readManualContinuationAfter(963, 'old', 'partial', 'req-1', pager(ambiguousRows))).toMatchObject({
        attribution: 'ambiguous',
        turnID: 'manual-amb',
        state: 'running',
    });

    const unrelatedRows = [
        turnRow(963, 'old', 'partial'),
        userRow(966, 'next task', { dotSendRequestId: 'req-other' }),
        turnRow(967, 'other-turn', 'running'),
    ];
    expect(await readManualContinuationAfter(963, 'old', 'partial', 'req-1', pager(unrelatedRows))).toBeUndefined();

    const stoppedRows = [
        userRow(100, 'continue'),
        turnRow(101, 'post-stop', 'running'),
    ];
    expect(await readManualContinuationAfter(99, 'dead-turn', 'stopped', 'req-1', pager(stoppedRows))).toEqual({
        attribution: 'continuation_cue',
        inputSeq: 100,
        turnID: 'post-stop',
        startSeq: 101,
        state: 'running',
    });
});

it('verifyManualTurn validates partial/failed historical continuation including running turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-verify-manual-'));
    roots.push(root);
    const queue = new TaskQueue(root, {}, { machineID: 'machine' });
    const row = queue.enqueue({ requestID: 'req-1', grantID: 'grant', workerID: 'worker', sessionID: 'session', workspaceID: wsID, authorization: '', text: 'fix', resources: [{ key: 'machine', mode: 'shared' }] });
    queue.update(row.id, t => {
        t.dispatched = true;
        t.state = 'failed';
        t.reason = 'partial_success';
        t.seq = 2;
        t.messageID = 'm-2';
        t.turnID = 'old-turn';
        t.cursor = 963;
    });
    const task = queue.taskById(row.id)!;
    expect(recoverableFailedTask(task)).toBe(true);
    const rows = [
        turnRow(3, 'old-turn', 'running'),
        turnRow(963, 'old-turn', 'partial'),
        userRow(966, '继续'),
        turnRow(967, 'new-turn', 'running'),
    ];
    const transport = { messages: async (_s: unknown, c: number, l: number) => pager(rows)(c, l) } as any;
    expect(await verifyManualTurn(transport, {} as any, task, { turnID: 'new-turn', seq: 967 }, { oldEndState: 'partial', allowActive: true })).toBe(true);
    expect(await verifyManualTurn(transport, {} as any, task, { turnID: 'new-turn', seq: 967 }, { oldEndState: 'cancelled', allowActive: true })).toBe(false);
});

it('projects valid manualContinuation through gateway projection and strips invalid shapes', () => {
    const valid = projectResponse({
        version: 1,
        ok: true,
        data: {
            requestID: 'req-1',
            sessionID: 'sess-1',
            turnID: 'old-turn',
            executionDispatched: true,
            executionState: 'failed',
            manualContinuation: {
                attribution: 'continuation_cue',
                inputSeq: 966,
                turnID: 'ba22g30u641pygbzjaremioz',
                startSeq: 967,
                state: 'running',
            },
        },
    });
    expect((valid.data as any).manualContinuation).toEqual({
        attribution: 'continuation_cue',
        inputSeq: 966,
        turnID: 'ba22g30u641pygbzjaremioz',
        startSeq: 967,
        state: 'running',
    });

    const invalid = projectResponse({
        version: 1,
        ok: true,
        data: {
            requestID: 'req-1',
            sessionID: 'sess-1',
            turnID: 'old-turn',
            executionDispatched: true,
            executionState: 'failed',
            manualContinuation: { attribution: 'bogus', turnID: 'x' },
        },
    });
    expect((invalid.data as any).manualContinuation).toBeUndefined();
});
