import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ControlError } from './relay';

export type CreateAttempt = { id: string; digest: string; previous: string | null; titleDigest?: string };
export type RecordEntry = {
    createAttempt?: CreateAttempt;
    /** A later missing receipt cannot turn an accepted launch into an unclaimed job. */
    launchObserved?: true;
    requestID: string; fingerprint: string; method: string; machineID: string;
    sessionID?: string; directory?: string; state: string; messageID?: string; seq?: number;
    cursor?: number;
    /** Raw requested launch options (tasks.create only); never credentials or prompts. */
    options?: { agent?: string; model?: string; permissionMode?: string; effort?: string; speed?: 'standard' | 'fast' };
};
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
// A worker opens a new Journal for every RPC. Remember only the location,
// never a receipt or an authorization decision.
const creationRequests = new Map<string, string>();
/** Single-writer claim across processes; no prompt, credential or plaintext log persistence. */
export class Journal<Entry extends RecordEntry = RecordEntry> {
    constructor(private directory: string) {}
    private path(id: string) { return join(this.directory, `${hash(id)}.json`); }
    get(id: string): Entry | null {
        try { return JSON.parse(readFileSync(this.path(id), 'utf8')) as Entry; }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw new ControlError('JOURNAL_UNAVAILABLE');
        }
    }
    entries(): Entry[] {
        try { return readdirSync(this.directory).filter(p => /^[a-f0-9]{64}\.json$/.test(p)).map(p => JSON.parse(readFileSync(join(this.directory, p), 'utf8')) as Entry); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw new ControlError('JOURNAL_UNAVAILABLE');
        }
    }
    private rememberCreation(entry: Entry) {
        if (entry.method !== 'tasks.create' || !entry.sessionID || !entry.requestID) return;
        creationRequests.set(this.directory + '\0' + entry.sessionID, entry.requestID);
        if (creationRequests.size > 1024) creationRequests.delete(creationRequests.keys().next().value!);
    }
    hasCreation(sessionID: string, allowed: (entry: Entry) => boolean): boolean {
        const matches = (e: Entry) => e.method === 'tasks.create' && e.sessionID === sessionID && allowed(e);
        const request = creationRequests.get(this.directory + '\0' + sessionID);
        const current = request && this.get(request);
        if (current && current.requestID === request && matches(current)) return true;
        // Covers restart, replacement and multiple creation receipts for one session.
        const entry = this.entries().find(matches);
        if (!entry) return false;
        this.rememberCreation(entry);
        return true;
    }
    claim(entry: Entry): boolean {
        try { this.write(entry, true); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
    }
    save(entry: Entry) { this.write(entry, false); this.rememberCreation(entry); }
    private write(entry: Entry, exclusive: boolean) {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        const target = exclusive ? this.path(entry.requestID) : `${this.path(entry.requestID)}.${randomUUID()}.tmp`;
        const fd = openSync(target, 'wx', 0o600);
        try { writeFileSync(fd, JSON.stringify(entry)); fsyncSync(fd); } finally { closeSync(fd); }
        if (!exclusive) renameSync(target, this.path(entry.requestID));
        if (process.platform !== 'win32') {
            const dir = openSync(this.directory, 'r');
            try { fsyncSync(dir); } finally { closeSync(dir); }
        }
    }
}
