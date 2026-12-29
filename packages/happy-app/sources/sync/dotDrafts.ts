import type { KvItem, KvMutation, KvMutateResponse } from './apiKv';

export type SavedDotDraft = {
    text: string;
    version: number;
    pending: 'edit' | 'sent' | null;
};

type Remote = { text: string; version: number };
type Binding = {
    load(key: string, sessionId: string): SavedDotDraft | undefined;
    save(key: string, value: SavedDotDraft): void;
    read(keys: string[]): Promise<{ values: KvItem[] }>;
    write(change: KvMutation): Promise<KvMutateResponse>;
    encrypt(value: { key: string; text: string }): Promise<string>;
    decrypt(value: string): Promise<unknown>;
    current(): boolean;
};

export function draftPreview(text: string) {
    const line = text.trim().replace(/\s+/g, ' ');
    const chars = Array.from(line.slice(0, 80));
    return chars.length > 36 ? chars.slice(0, 36).join('') + '…' : line;
}

// The local version is the base of the edit, never the last version merely seen.
// A sent marker can only clear that base. A newer remote draft wins over the marker.
export class DotDraft {
    private local: SavedDotDraft;
    private revision = 0;
    private listeners = new Set<() => void>();
    private timer?: ReturnType<typeof setTimeout>;
    conflict: Remote | null = null;
    localSaveFailed = false;
    retryDelay = 2000;
    busy = false;
    again = false;

    constructor(readonly key: string, initial: SavedDotDraft | undefined, private binding: Binding,
        private request: (draft: DotDraft) => void) {
        this.local = initial ?? { text: '', version: -1, pending: null };
    }

    get text() { return this.local.text; }
    get dirty() { return !!this.local.pending; }
    subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };

    private update(local: SavedDotDraft, conflict: Remote | null = null) {
        if (!this.binding.current()) return;
        if (this.text !== local.text) this.revision++;
        this.local = local;
        this.conflict = conflict;
        try {
            this.binding.save(this.key, local);
            this.localSaveFailed = false;
        } catch {
            // Web storage can fill up. Keep editing and syncing in memory.
            this.localSaveFailed = true;
        }
        this.listeners.forEach(listener => listener());
    }

    edit(text: string) {
        if (this.text === text || !this.binding.current()) return;
        this.update({ ...this.local, text, pending: 'edit' }, this.conflict);
        this.schedule(600);
    }

    // Capture at the gesture, before uploads. Survives navigation and detects
    // edits even when the user types the very same text again.
    receipt(text: string) {
        const revision = this.revision;
        return () => {
            if (!text || revision !== this.revision || text !== this.text || !this.binding.current()) return;
            if (this.conflict) this.choose(this.conflict, 'remote');
            else {
                this.update({ text: '', version: this.local.version, pending: 'sent' });
                this.flush();
            }
        };
    }

    choose(remote: Remote, choice: 'local' | 'remote') {
        if (remote !== this.conflict) return;
        this.revision++;
        if (choice === 'remote') this.update({ ...remote, pending: null });
        else {
            this.update({ text: this.text, version: remote.version, pending: 'edit' });
            this.flush();
        }
    }

    schedule(ms: number) {
        clearTimeout(this.timer);
        this.timer = setTimeout(this.flush, ms);
    }

    flush = () => {
        this.stopTimer();
        if (this.binding.current()) this.request(this);
    };

    stopTimer() {
        clearTimeout(this.timer);
        this.timer = undefined;
    }

    private async reconcile(item: KvItem) {
        if (item.version <= this.local.version || item.version <= (this.conflict?.version ?? -1)) return;
        const data = await this.binding.decrypt(item.value);
        if (!data || typeof data !== 'object' || !('key' in data) || data.key !== this.key
            || !('text' in data) || typeof data.text !== 'string') throw new Error('Invalid encrypted draft');
        const remote = { text: data.text, version: item.version };
        if (this.local.pending === 'edit' && this.text !== remote.text) {
            this.update(this.local, remote);
        } else {
            this.revision++;
            this.update({ ...remote, pending: null });
        }
    }

    // One read/conditional write at a time per key, including socket echoes.
    async sync(item?: KvItem) {
        if (item) await this.reconcile(item);
        if (!this.binding.current() || this.conflict || !this.dirty || this.timer) return;
        const { text, version } = this.local;
        const revision = this.revision;
        const value = await this.binding.encrypt({ key: this.key, text });
        if (!this.binding.current() || this.revision !== revision) return;
        const result = await this.binding.write({ key: this.key, value, version });
        if (!this.binding.current()) return;
        if (!result.success) {
            const latest = result.errors[0];
            if (!latest.value) throw new Error('Missing encrypted draft');
            await this.reconcile({ ...latest, value: latest.value });
            return;
        }
        this.update({ ...this.local, version: result.results[0].version,
            pending: revision === this.revision ? null : this.local.pending });
    }
}

export class DotDrafts {
    private entries = new Map<string, DotDraft>();
    private queued = new Set<DotDraft>();
    private binding?: Binding;

    start(binding: Binding) {
        this.stop();
        this.binding = binding;
    }

    stop() {
        this.entries.forEach(draft => draft.stopTimer());
        this.entries.clear();
        this.queued.clear();
        this.binding = undefined;
    }

    get(dotId: string, sessionId: string) {
        const key = 'dot-draft-v1:' + dotId + ':' + sessionId;
        const binding = this.binding;
        if (!binding) return;
        let draft = this.entries.get(key);
        if (!draft) {
            draft = new DotDraft(key, binding.load(key, sessionId), {
                ...binding, current: () => this.binding === binding && binding.current(),
            }, this.enqueue);
            this.entries.set(key, draft);
            draft.flush();
        }
        return draft;
    }

    refresh() { this.entries.forEach(draft => draft.flush()); }
    flush() { this.entries.forEach(draft => { if (draft.dirty) draft.flush(); }); }
    changed(key: string) { this.entries.get(key)?.flush(); }

    private enqueue = (draft: DotDraft) => {
        if (draft.busy) {
            draft.again = true;
            return;
        }
        if (!this.queued.size) void Promise.resolve().then(() => this.drain());
        this.queued.add(draft);
    };

    private drain() {
        const binding = this.binding;
        if (!binding?.current()) return;
        const drafts = [...this.queued];
        this.queued.clear();
        for (let i = 0; i < drafts.length; i += 100) {
            const batch = drafts.slice(i, i + 100);
            const read = binding.read(batch.map(d => d.key));
            for (const draft of batch) {
                draft.busy = true;
                void read.then(({ values }) => {
                    if (binding === this.binding) return draft.sync(values.find(item => item.key === draft.key));
                }).then(() => { draft.retryDelay = 2000; }).catch(() => {
                    // Never log a payload or retry an old mutation. Retry from a read.
                    if (binding === this.binding && binding.current()) {
                        draft.schedule(draft.retryDelay);
                        draft.retryDelay = Math.min(draft.retryDelay * 2, 60000);
                    }
                }).finally(() => {
                    draft.busy = false;
                    if (draft.again) {
                        draft.again = false;
                        draft.flush();
                    }
                });
            }
        }
    }
}

export const dotDrafts = new DotDrafts();
