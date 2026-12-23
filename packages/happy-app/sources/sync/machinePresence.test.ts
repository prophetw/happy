import { afterEach, expect, it, vi } from 'vitest';
import { MachinePresence, mergeMachineSnapshot } from './machinePresence';
import type { Machine } from './storageTypes';
import { isMachineOnline } from '../utils/machineUtils';

function setup() {
    vi.useFakeTimers();
    const machines: Record<string, Machine> = {};
    for (const id of ['a', 'b']) machines[id] = { id, active: true, activeAt: 10, metadataVersion: 2 } as Machine;
    const refresh = vi.fn();
    const replies: ((result: boolean) => void)[] = [];
    const presence = new MachinePresence(id => machines[id], m => { machines[m.id] = m; },
        () => new Promise(resolve => replies.push(resolve)), refresh);
    return { machines, refresh, replies, presence };
}
afterEach(() => vi.useRealTimers());

it('keeps actions available on a short disconnect and ignores delayed events and snapshots', async () => {
    const { machines, presence, refresh } = setup();
    presence.activity('a', false, 11);
    expect(machines.a.reconnecting).toBe(true);
    expect(isMachineOnline(machines.a)).toBe(true);
    presence.activity('a', true, 12);
    presence.activity('a', false, 11);
    await vi.advanceTimersByTimeAsync(9000);
    for (const activeAt of [10, 12]) {
        const stale = { ...machines.a, activeAt, active: false, metadataVersion: 1 };
        expect(mergeMachineSnapshot(stale, machines.a)).toMatchObject({ active: true, reconnecting: false, metadataVersion: 2 });
    }
    expect(refresh).not.toHaveBeenCalled();
});

it('repairs a missed online event by RPC and times out only the unreachable machine', async () => {
    const { machines, replies, presence, refresh } = setup();
    presence.activity('a', false, 11);
    presence.activity('b', false, 12);
    presence.activity('b', false, 12);
    expect(replies).toHaveLength(2);
    replies[0](true);
    await vi.advanceTimersByTimeAsync(7000);
    expect(machines.a).toMatchObject({ active: true, reconnecting: false });
    expect(machines.b).toMatchObject({ active: false, reconnecting: false });
    expect(refresh).toHaveBeenCalledOnce();
    expect(mergeMachineSnapshot({ ...machines.b, active: true, activeAt: 10 }, machines.b).active).toBe(false);
    expect(mergeMachineSnapshot({ ...machines.b, active: true, activeAt: 13 }, machines.b).active).toBe(true);
});

it('discards a replaced connection reply and a deleted machine timer', async () => {
    const { machines, replies, presence } = setup();
    presence.activity('a', false, 15);
    presence.reset();
    presence.check('a');
    replies[0](true);
    presence.activity('b', false, 16);
    delete machines.b;
    await vi.advanceTimersByTimeAsync(7000);
    expect(machines.a.active).toBe(false);
    expect(machines.b).toBeUndefined();
});
