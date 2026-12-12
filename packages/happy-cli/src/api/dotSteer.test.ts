import { expect, it, vi } from 'vitest';
import { createDotSteerHandler, type SteerOutcome } from './dotSteer';
import { ClaudeDotSteer } from '../claude/dotSteer';

const session = { sessionId: 'session', hasInput: (seq: number, id: string) => seq === 4 && id === 'input' };
const target = { version: 1, requestID: 'r1', sessionID: 'session', messageID: 'input', seq: 4, turnID: 'live' };
const send = { ...target, operation: 'steer', text: 'one' };
const receipt = { ...target, operation: 'receipt' };

it('admits one bound request, only reconciles unknown receipts and rejects conflicting retries', async () => {
    let finish!: (outcome: SteerOutcome) => void;
    const dispatch = vi.fn(() => new Promise<SteerOutcome>(resolve => { finish = resolve; }));
    const rpc = createDotSteerHandler(session, dispatch);
    for (const wrong of [{ seq: 5 }, { messageID: 'other' }, { sessionID: 'other' }]) {
        expect(await rpc({ ...send, ...wrong })).toMatchObject({ state: 'failed', reason: 'steer_target_changed' });
    }
    const first = rpc(send);
    expect(await rpc(send)).toMatchObject({ state: 'pending' });
    expect(await rpc(receipt)).toMatchObject({ state: 'pending' });
    expect(await rpc({ ...send, text: 'changed' })).toMatchObject({ state: 'failed', reason: 'steer_conflict' });
    finish('delivered');
    expect(await first).toMatchObject({ ...target, state: 'delivered' });
    expect(await rpc(receipt)).toMatchObject({ state: 'delivered' });
    expect(await rpc({ ...receipt, turnID: 'other' })).toMatchObject({ state: 'failed' });
    const restarted = createDotSteerHandler(session, dispatch);
    expect(await restarted(receipt)).toMatchObject({ state: 'pending' });
    expect(dispatch).toHaveBeenCalledOnce();
});

it('keeps transport loss pending without another attempt', async () => {
    const dispatch = vi.fn(async () => { throw new Error('response lost'); });
    const rpc = createDotSteerHandler(session, dispatch);
    for (const data of [send, receipt, send]) expect(await rpc(data)).toMatchObject({ state: 'pending' });
    expect(dispatch).toHaveBeenCalledOnce();
});

it('injects Claude supplements once in order, requiring the same main turn to continue', async () => {
    const client = { claudeTurnID: 'live', startClaudeAutomationTurn: () => client.claudeTurnID };
    const dot = new ClaudeDotSteer(client);
    const rpc = createDotSteerHandler(session, input => dot.steer(input));
    dot.begin(4);
    const first = rpc(send);
    const second = rpc({ ...send, text: 'two', requestID: 'r2' });
    expect(dot.take()).toMatch(/one.*two/s);
    expect(dot.take()).toBeUndefined();
    const event = { type: 'stream_event', event: { type: 'message_start' } };
    dot.observe({ ...event, parent_tool_use_id: 'child' } as any);
    expect(await rpc(receipt)).toMatchObject({ state: 'pending' });
    dot.observe({ ...event, parent_tool_use_id: null } as any);
    expect(await Promise.all([first, second])).toMatchObject([{ state: 'delivered' }, { state: 'delivered' }]);
    const third = rpc({ ...send, requestID: 'r3' });
    client.claudeTurnID = 'replacement';
    expect(dot.take()).toBeUndefined();
    dot.end();
    expect(await third).toMatchObject({ state: 'failed', reason: 'steer_target_changed' });
    dot.begin(5);
    expect(dot.take()).toBeUndefined();
    expect(await rpc({ ...send, requestID: 'r4' })).toMatchObject({ state: 'failed' });
});

it('does not infer Claude delivery from a hook callback followed by cancellation', async () => {
    const dot = new ClaudeDotSteer({ claudeTurnID: 'live', startClaudeAutomationTurn: () => 'live' });
    const rpc = createDotSteerHandler(session, input => dot.steer(input));
    dot.begin(4);
    const pending = rpc(send);
    expect(dot.take()).toContain('one');
    dot.end();
    expect(await pending).toMatchObject({ state: 'pending' });
    expect(await rpc(send)).toMatchObject({ state: 'pending' });
    expect(dot.take()).toBeUndefined();
});
