import type { PromptResponse } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { AgyPromptTurn } from './AgyPromptTurn';

const target = { seq: 7, turnID: 't' };
const end = { stopReason: 'end_turn' } as const;
function start(toolRunning = false) {
  const replies: { resolve(value: PromptResponse): void; reject(error: unknown): void }[] = [];
  const send = vi.fn(() => new Promise<PromptResponse>((resolve, reject) => replies.push({ resolve, reject })));
  const turn = new AgyPromptTurn(target, send, () => toolRunning);
  const settled = vi.fn();
  const done = turn.start([]).then(result => { settled(result); return result; });
  const add = (text: string) => turn.steer({ ...target, version: 1, sessionID: 's', messageID: 'm', requestID: text, text });
  return { replies, add, done, settled, send, turn };
}

describe('AGY native prompt handoff', () => {
  it.each([[0, 1, 2], [2, 1, 0], [1, 0, 2], [0, 2, 1]])(
    'owns the last submitted result when responses arrive %i, %i, %i', async (a, b, c) => {
      const { replies, add, done, settled, send } = start();
      const receipts = [add('A'), add('B')];
      const tail = { stopReason: 'max_tokens' } as const;
      const finish = (index: number) => replies[index].resolve(index === 2 ? tail : end);
      finish(a);
      finish(b);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      finish(c);
      expect(await done).toBe(tail);
      expect(await Promise.all(receipts)).toEqual(['delivered', 'pending']);
      expect(await add('late')).toBe('steer_target_changed');
      expect(settled).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(3);
    });

  it('keeps a text handoff pending until the new prompt confirms, and fences a refusal', async () => {
    const { replies, add, done } = start();
    const ack = vi.fn();
    const receipt = add('A').then(ack);
    replies[0].resolve(end);
    await Promise.resolve();
    expect(ack).not.toHaveBeenCalled();
    replies[1].resolve({ stopReason: 'refusal' });
    await receipt;
    expect(ack).toHaveBeenCalledWith('steer_rejected');
    expect(await done).toEqual({ stopReason: 'refusal' });
  });

  it('confirms a text-phase handoff as soon as a post-handoff tool call starts under the new prompt', async () => {
    const { replies, add, done, settled, turn } = start(false);
    const ack = vi.fn();
    const receipt = add('A').then(ack);
    // A tool starting before prompt[0] resolves could still belong to prompt[0].
    turn.observeToolStart();
    await Promise.resolve();
    expect(ack).not.toHaveBeenCalled();
    // Prompt[0] hands off while no tool is running.
    replies[0].resolve(end);
    await Promise.resolve();
    expect(ack).not.toHaveBeenCalled();
    // Once a new tool starts after prompt[0] already ended, prompt[1] is proven active.
    turn.observeToolStart();
    await receipt;
    expect(ack).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledWith('delivered');
    expect(settled).not.toHaveBeenCalled();
    // A second sequential supplement can now be handed off cleanly.
    const second = add('B');
    replies[1].resolve(end);
    await Promise.resolve();
    turn.observeToolStart();
    expect(await second).toBe('delivered');
    replies[2].resolve(end);
    expect(await done).toEqual(end);
  });

  it('leaves the previous prompt in charge if a supplement is refused before handoff', async () => {
    const { replies, add, done, settled } = start(true);
    const receipt = add('A');
    replies[1].resolve({ stopReason: 'refusal' });
    expect(await receipt).toBe('steer_rejected');
    expect(settled).not.toHaveBeenCalled();
    const second = add('B');
    replies[0].resolve(end);
    expect(await second).toBe('delivered');
    expect(settled).not.toHaveBeenCalled();
    replies[2].resolve(end);
    expect(await done).toEqual(end);
  });

  it('never retries an uncertain prompt or completes from a late original reply', async () => {
    const { replies, add, done, send } = start();
    const receipt = add('A');
    replies[1].reject(new Error('disconnected'));
    await expect(done).rejects.toThrow('disconnected');
    replies[0].resolve(end);
    expect(await receipt).toBe('pending');
    expect(await add('other')).toBe('steer_target_changed');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps cancellation in the same turn and stops accepting new requests', async () => {
    const { replies, add, done, turn } = start();
    const receipt = add('A');
    turn.close();
    expect(await receipt).toBe('pending');
    expect(await add('B')).toBe('steer_target_changed');
    replies[1].resolve({ stopReason: 'cancelled' });
    replies[0].resolve(end);
    expect(await done).toEqual({ stopReason: 'cancelled' });
  });
});
