import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { KvItem, KvMutation } from './apiKv';
import { DotDrafts, draftPreview, type SavedDotDraft } from './dotDrafts';

const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
function setup() {
    const drafts = new DotDrafts();
    const disk = new Map<string, SavedDotDraft>();
    const relay = new Map<string, KvItem>();
    const put = (key: string, text: string) => {
        const item = { key, value: JSON.stringify({ key, text }), version: (relay.get(key)?.version ?? -1) + 1 };
        relay.set(key, item);
        return item;
    };
    const read = vi.fn(async (keys: string[]) => ({ values: [...relay.values()].filter(v => keys.includes(v.key)) }));
    const write = vi.fn(async ({ key, value, version }: KvMutation) => {
        const current = relay.get(key);
        if (current && current.version !== version) {
            return { success: false as const, errors: [{ ...current, error: 'version-mismatch' as const }] };
        }
        return { success: true as const, results: [put(key, JSON.parse(value!).text)] };
    });
    const start = () => drafts.start({
        load: key => disk.get(key), save: (key, value) => disk.set(key, value),
        current: () => true, read, write,
        encrypt: async data => JSON.stringify(data), decrypt: async value => JSON.parse(value),
    });
    start();
    const draft = drafts.get('a', 'one')!;
    return { drafts, disk, read, write, put, relay, draft, start };
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('batches reads, saves locally before debounce, keeps exact text and isolates both ids', async () => {
    const { drafts, disk, read, write, draft } = setup();
    for (let i = 0; i < 100; i++) drafts.get('a', String(i));
    await settle();
    expect(read.mock.calls.map(([keys]) => keys.length)).toEqual([100, 1]);
    draft.edit('hello');
    draft.edit('  hello\n world  ');
    expect(disk.get(draft.key)?.text).toBe(draft.text);
    expect(draftPreview(draft.text)).toBe('hello world');
    expect(draftPreview('🌍'.repeat(38))).toBe('🌍'.repeat(36) + '…');
    expect(drafts.get('a', 'two')!.text).toBe('');
    expect(drafts.get('b', 'one')!.text).toBe('');
    await settle(599);
    expect(write).not.toHaveBeenCalled();
    drafts.flush();
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    expect(disk.get(draft.key)).toEqual({ text: '  hello\n world  ', version: 0, pending: null });
});

it('restores unsynced edits, compares with a tombstone before writing and requires a choice', async () => {
    const { draft, drafts, start, write, put } = setup();
    put(draft.key, 'before');
    await settle();
    draft.edit('offline');
    put(draft.key, '');
    start();
    const restored = drafts.get('a', 'one')!;
    await settle();
    expect(restored.text).toBe('offline');
    expect(restored.conflict).toEqual({ text: '', version: 1 });
    expect(write).not.toHaveBeenCalled();
    restored.choose(restored.conflict!, 'remote');
    expect(restored.text).toBe('');
    expect(restored.dirty).toBe(false);
});

it('handles a real version race between read and mutation, including another change during choice', async () => {
    const { draft, put, read, relay } = setup();
    await settle();
    read.mockImplementationOnce(async () => {
        put(draft.key, 'other');
        return { values: [] };
    });
    draft.edit('mine');
    await settle(600);
    expect(draft.conflict?.text).toBe('other');
    const stale = draft.conflict!;
    put(draft.key, 'newer');
    draft.choose(stale, 'local');
    await settle();
    expect(draft.conflict?.text).toBe('newer');
    draft.choose(stale, 'remote');
    expect(draft.text).toBe('mine');
    draft.choose(draft.conflict!, 'local');
    await settle();
    expect(JSON.parse(relay.get(draft.key)!.value).text).toBe('mine');
    expect(draft.conflict).toBeNull();
});

it('does not let a late ACK clear a newer revision, including identical retyped text', async () => {
    const { draft, relay, put } = setup();
    draft.edit('send');
    await settle(600);
    const delivered = draft.receipt('send');
    draft.edit('next');
    draft.edit('send');
    delivered();
    expect(draft.text).toBe('send');
    await settle(600);
    const next = draft.receipt('send');
    put(draft.key, 'new remote');
    next();
    await settle();
    expect(draft.text).toBe('new remote');
    expect(relay.get(draft.key)?.version).toBe(2);
});

it('clears only on receipt, even with a draft write in flight, using an encrypted empty record', async () => {
    const { draft, write, put, relay } = setup();
    let commit!: () => void;
    write.mockImplementationOnce(({ key }) => new Promise(resolve => {
        commit = () => resolve({ success: true, results: [put(key, 'send')] });
    }));
    draft.edit('send');
    const delivered = draft.receipt('send');
    await settle(600);
    expect(draft.text).toBe('send');
    delivered();
    commit();
    await settle();
    expect(draft.text).toBe('');
    expect(relay.get(draft.key)).toEqual({ key: draft.key, version: 1, value: JSON.stringify({ key: draft.key, text: '' }) });
});

it('detaches old account callbacks and never submits an unverified remote payload', async () => {
    const { draft, drafts, write, relay, disk } = setup();
    relay.set(draft.key, {key: draft.key, version: 0, value: JSON.stringify({key:'another', text:'foreign'})});
    draft.edit('mine');
    await settle(600);
    expect(draft.text).toBe('mine');
    const delivered = draft.receipt('mine');
    drafts.stop();
    delivered();
    draft.edit('later');
    await settle(20000);
    expect(disk.get(draft.key)?.text).toBe('mine');
    expect(write).not.toHaveBeenCalled();
});
