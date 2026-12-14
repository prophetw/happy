import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { MetadataStore } from './store';
import { canonicalRepository } from './taskWorkspaces';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import {
    getCurrentWin32OwnerUidSync,
    isWin32HostOrTest,
    readWin32ProcessIdentity,
    sameHostPath,
} from './win32Process';

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const absolute = z.string().min(1).max(4096).refine(isAbsolute);
export const PersistedSessionProcessSchema = z.object({
    savedAt: z.number().finite().positive(),
    metadata: z.object({ machineId: identifier, hostPid: z.number().int().positive(),
        startedBy: z.literal('daemon'), startedFromDaemon: z.literal(true) }).strict(),
}).strict();
export type PersistedSessionProcess = z.infer<typeof PersistedSessionProcessSchema>;
const archivedProcessSchema = z.object({ sessionID: identifier, process: PersistedSessionProcessSchema }).strict();

/** Minimal launch records, independent of expiring message keys and old-version writers.
 * Generations are immutable: an old process cannot overwrite a newer session binding.
 * No record grants kill/dispatch authority or proves exit without fresh owner checks.
 */
export class SessionProcessArchive {
    constructor(readonly directory: string) {}
    private store(sessionID: string, create = true) {
        identifier.parse(sessionID);
        return new MetadataStore(join(this.directory, hash(sessionID)), 1024 * 1024, create);
    }
    record(sessionID: string, process: PersistedSessionProcess) {
        const record = archivedProcessSchema.parse({ sessionID, process }), store = this.store(sessionID);
        const key = `process:${process.savedAt}:${hash(canonicalBody(record))}`;
        if (store.get(key) === null) store.set(key, record);
    }
    read(sessionID: string): PersistedSessionProcess | undefined {
        identifier.parse(sessionID);
        if (!lstatSync(join(this.directory, hash(sessionID)), { throwIfNoEntry: false })) return undefined;
        const records = this.store(sessionID, false).list<unknown>('process:').map(value => {
            const record = archivedProcessSchema.parse(value);
            if (record.sessionID !== sessionID) throw new Error('SESSION_PROCESS_BINDING_CHANGED');
            return record.process;
        }).sort((a, b) => b.savedAt - a.savedAt);
        if (records.length > 1 && records[0].savedAt === records[1].savedAt
            && canonicalBody(records[0]) !== canonicalBody(records[1])) throw new Error('SESSION_PROCESS_BINDING_AMBIGUOUS');
        return records[0];
    }
}
export const LinuxProcessIdentitySchema = z.object({
    pid: z.number().int().positive(), uid: z.number().int().nonnegative(),
    bootID: z.string().uuid(), startTicks: z.string().regex(/^\d{1,32}$/),
    cwd: absolute, cgroup: z.string().min(1).max(4096),
    processGroup: z.number().int().positive().optional(),
}).strict();
export type LinuxProcessIdentity = z.infer<typeof LinuxProcessIdentitySchema>;
const proofSchema = z.object({ version: z.literal(1), machineID: identifier, sessionID: identifier,
    directory: absolute, repository: absolute, identity: LinuxProcessIdentitySchema,
    recordedAt: z.number().int().nonnegative(), source: z.enum(['rpc-running', 'operator-verified']),
}).strict();
type Session = { id: string; metadata: unknown };

/** Existence is not daemon ownership. This fingerprint is used only for scheduling. */
export function readLinuxProcess(pid: number): LinuxProcessIdentity | null {
    if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 0) return null;
    try {
        const root = `/proc/${pid}`;
        const first = readFileSync(`${root}/stat`, 'utf8');
        const before = first.slice(first.lastIndexOf(')') + 2).trim().split(/\s+/);
        if (['Z', 'X'].includes(before[0])) return null;
        const uid = statSync(root).uid;
        const bootID = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        const cwd = realpathSync(readlinkSync(`${root}/cwd`));
        const cgroup = readFileSync(`${root}/cgroup`, 'utf8');
        const last = readFileSync(`${root}/stat`, 'utf8');
        const after = last.slice(last.lastIndexOf(')') + 2).trim().split(/\s+/);
        if (before[19] !== after[19] || ['Z', 'X'].includes(after[0]) || statSync(root).uid !== uid
            || readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() !== bootID
            || realpathSync(readlinkSync(`${root}/cwd`)) !== cwd || readFileSync(`${root}/cgroup`, 'utf8') !== cgroup) return null;
        return LinuxProcessIdentitySchema.parse({ pid, uid, bootID, startTicks: after[19], cwd, cgroup, processGroup: Number(after[2]) });
    } catch { return null; }
}
export function currentProcessOwnerUid(): number | undefined {
    if (isWin32HostOrTest()) return getCurrentWin32OwnerUidSync();
    return process.getuid?.();
}

/** Platform-aware live process identity: Linux /proc or Windows Win32_Process + Owner SID + LastBootUpTime. */
export function readHostProcess(pid: number, expectedCwd?: string): LinuxProcessIdentity | null {
    if (isWin32HostOrTest()) {
        const win = readWin32ProcessIdentity(pid, expectedCwd);
        return win ? LinuxProcessIdentitySchema.parse(win) : null;
    }
    return readLinuxProcess(pid);
}

const sameIdentity = (a: LinuxProcessIdentity, b: LinuxProcessIdentity) =>
    a.pid === b.pid && a.uid === b.uid && a.bootID === b.bootID && a.startTicks === b.startTicks && sameHostPath(a.cwd, b.cwd) && a.cgroup === b.cgroup
        && (a.processGroup === undefined || b.processGroup === undefined || a.processGroup === b.processGroup);

/** Read a bound launch identity. Only an independently known newer boot makes the old group unnecessary. */
export function retirementProcessProof(directory: string, machineID: string, sessionID: string, workspace: {cwd:string;repository:string}, currentBoot?: string): LinuxProcessIdentity | null {
    try {
        const proof=proofSchema.parse(new MetadataStore(directory,1024*1024,false).get(`session:${sessionID}`));
        if(proof.machineID!==machineID||proof.sessionID!==sessionID||!sameHostPath(proof.directory,workspace.cwd)||!sameHostPath(proof.repository,workspace.repository)
            ||proof.identity.uid!==currentProcessOwnerUid()
            ||!proof.identity.processGroup&&(!currentBoot||proof.identity.bootID===currentBoot))return null;
        return proof.identity;
    } catch {return null;}
}

/** Machine-local corroboration, never a grant, running-status override, or kill right. */
export class SessionProcessProofs {
    private readonly store: MetadataStore;
    private readonly inspect: (pid: number, expectedCwd?: string) => LinuxProcessIdentity | null;
    constructor(readonly directory: string, readonly machineID: string,
        options: { inspect?: (pid: number, expectedCwd?: string) => LinuxProcessIdentity | null } = {}) {
        identifier.parse(machineID);
        this.store = new MetadataStore(directory);
        this.inspect = options.inspect ?? readHostProcess;
    }
    private target(session: Session) {
        identifier.parse(session.id);
        const metadata = session.metadata as { machineId?: unknown; hostPid?: unknown; path?: unknown } | null;
        if (!metadata || metadata.machineId !== this.machineID || !Number.isSafeInteger(metadata.hostPid) || Number(metadata.hostPid) <= 0
            || typeof metadata.path !== 'string' || !isAbsolute(metadata.path) || !sameHostPath(realpathSync(metadata.path), metadata.path) || !statSync(metadata.path).isDirectory()) return null;
        const identity = this.inspect(Number(metadata.hostPid), metadata.path);
        if (!identity || !LinuxProcessIdentitySchema.safeParse(identity).success || identity.pid !== metadata.hostPid || identity.uid !== currentProcessOwnerUid() || !sameHostPath(identity.cwd, metadata.path)) return null;
        return { identity, directory: metadata.path, repository: canonicalRepository(metadata.path) };
    }
    private record(session: Session, source: 'rpc-running' | 'operator-verified', expected?: LinuxProcessIdentity): boolean {
        try {
            const target = this.target(session);
            if (!target || expected && !sameIdentity(target.identity, LinuxProcessIdentitySchema.parse(expected))) return false;
            const key = `session:${session.id}`, prior = this.store.get<unknown>(key);
            if (prior !== null && !proofSchema.safeParse(prior).success) return false;
            // Real Windows readHostProcess already performs an internal atomic double-read
            // inside querySingleWin32ProcessTwiceSync; avoid spawning a redundant second PowerShell.
            if (!(process.platform === 'win32' && this.inspect === readHostProcess)) {
                const current = this.inspect(target.identity.pid, target.directory);
                if (!current || !sameIdentity(current, target.identity)) return false;
            }
            if (prior !== null) {
                const saved = proofSchema.parse(prior);
                if (saved.machineID === this.machineID && saved.sessionID === session.id && sameHostPath(saved.directory, target.directory)
                    && sameHostPath(saved.repository, target.repository) && sameIdentity(saved.identity, target.identity)
                    && (saved.identity.processGroup !== undefined || target.identity.processGroup === undefined)) return true;
            }
            this.store.set(key, proofSchema.parse({ version: 1, machineID: this.machineID, sessionID: session.id, ...target, recordedAt: Date.now(), source }));
            return true;
        } catch { return false; }
    }
    recordRunning(session: Session, rpcProcess: unknown): boolean {
        return rpcProcess === 'running' && this.record(session, 'rpc-running');
    }
    /** Called as the original OS user after the root bootstrap verifies maintenance evidence. */
    importVerified(session: Session, expected: LinuxProcessIdentity): boolean {
        return this.record(session, 'operator-verified', expected);
    }
    verify(session: Session, requireRunningSource = false): boolean {
        try {
            const proof = proofSchema.parse(this.store.get(`session:${session.id}`));
            const target = this.target(session);
            if (!target) return false;
            return (!requireRunningSource || proof.source === 'rpc-running') && proof.machineID === this.machineID && proof.sessionID === session.id && sameHostPath(proof.directory, target.directory)
                && sameHostPath(proof.repository, target.repository) && sameIdentity(proof.identity, target.identity);
        } catch { return false; }
    }
}
