/** Local-owner admission fence. Separate from the business journal/storage backend.
 * Pause drains native turns; it never discards inputs, aborts tools or stops business agents.
 * Expired leases stay closed until an explicit CAS resume. Legacy producers never ACK.
 */
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync, type BigIntStats } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve, parse } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

export const HOSTED_DOT_ADMISSION_VERSION = 1;
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Identity = z.strictObject({ pid: integer.positive(), start: z.string().regex(/^\d+$/), boot: z.string().uuid() });
const Binding = z.strictObject({ directory: z.string().startsWith('/'), dotId: z.string().uuid(), sessionId: z.string().min(1), epoch: integer });
export type AdmissionBinding = z.infer<typeof Binding>;
const Operation = z.strictObject({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/), action: z.enum(['pause', 'resume']), leaseUntil: integer, expectedRevision: integer });
type AdmissionOperation = z.infer<typeof Operation>;
const Receipt = z.strictObject({ binding: Binding, operation: Operation });
const Intent = z.strictObject({ version: z.literal(1), binding: Binding, revision: integer.positive(), operation: Operation, history: z.array(Operation).max(64) });
const Status = z.strictObject({ version: z.literal(1), binding: Binding, owner: Identity, revision: integer, operationId: z.string().nullable(),
    phase: z.enum(['open', 'draining', 'paused', 'stopped']), expired: z.boolean(), at: integer });
type IntentValue = z.infer<typeof Intent>;
function pathCheck(path: string) {
    if (resolve(path) !== path) throw Error('hosted_admission_path_invalid');
    let p = parse(path).root;
    for (const part of path.slice(p.length).split('/').filter(Boolean)) {
        p = join(p, part); if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('hosted_admission_symlink');
    }
}
function read(file: string) {
    const privateFile = (s: BigIntStats, detached = false) => s.isFile() && (s.nlink === 1n || detached && s.nlink === 0n)
        && s.uid === BigInt(process.getuid!()) && !(s.mode & 0o077n) && s.size <= 65536n;
    const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
    const named = () => {
        pathCheck(file); const current = lstatSync(file, { bigint: true });
        if (!privateFile(current)) throw Error('hosted_admission_file_invalid');
        return current;
    };
    for (let attempt = 0; ; attempt++) {
        pathCheck(file); const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const before = fstatSync(fd, { bigint: true });
            if (!privateFile(before, true)) throw Error('hosted_admission_file_invalid');
            // rename-over can unlink the inode between open and the first fstat.
            // Never consume detached bytes: only a different valid named inode permits one fresh read.
            if (before.nlink === 0n) {
                if (sameInode(before, named()) || attempt !== 0) throw Error('hosted_admission_file_changed');
                continue;
            }
            const bytes = Buffer.alloc(Number(before.size) + 1); let size = 0, count: number;
            while (size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += count;
            const end = fstatSync(fd, { bigint: true });
            if (!privateFile(end, true) || !sameInode(before, end) || before.uid !== end.uid || before.mode !== end.mode
                || before.size !== end.size || before.mtimeNs !== end.mtimeNs || BigInt(size) !== before.size
                || before.ctimeNs !== end.ctimeNs && end.nlink !== 0n) throw Error('hosted_admission_file_changed');
            const current = named();
            if (!sameInode(before, current)) {
                if (attempt !== 0) throw Error('hosted_admission_file_changed');
                continue;
            }
            if (end.nlink !== 1n || before.ctimeNs !== end.ctimeNs || before.size !== current.size
                || before.mtimeNs !== current.mtimeNs || before.ctimeNs !== current.ctimeNs) throw Error('hosted_admission_file_changed');
            return JSON.parse(bytes.subarray(0, size).toString('utf8'));
        } finally { closeSync(fd); }
    }
}
function present(file: string) { pathCheck(file); return lstatSync(file, { throwIfNoEntry: false }) !== undefined; }
function write(file: string, value: unknown) {
    pathCheck(file); if (present(file)) read(file);
    const tmp = file + '.' + randomUUID() + '.tmp', fd = openSync(tmp, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
    syncDirectory(resolve(file, '..'));
}
function syncDirectory(directory: string) {
    const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(parent); } finally { closeSync(parent); }
}
function same(a: unknown, b: unknown) { return JSON.stringify(a) === JSON.stringify(b); }
function privateDirectory(directory: string) {
    pathCheck(directory);
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) throw Error('hosted_admission_directory_invalid');
}
function check(raw: AdmissionBinding) {
    const b = Binding.parse(raw);
    privateDirectory(b.directory);
    const config = read(join(b.directory, 'config.json'));
    if (config.directory !== b.directory || config.dotId !== b.dotId || config.sessionId !== b.sessionId) throw Error('hosted_admission_binding_changed');
    return b;
}
function intent(b: AdmissionBinding): IntentValue | null {
    const file = join(b.directory, 'admission-intent.json');
    if (!present(file)) return null;
    const value = Intent.parse(read(file));
    if (!same(value.binding, b)) throw Error('hosted_admission_binding_changed');
    return value;
}
const receiptsDirectory = (b: AdmissionBinding) => join(b.directory, 'admission-receipts');
function receiptFile(b: AdmissionBinding, id: string) {
    const key = createHash('sha256').update(JSON.stringify([b.dotId, b.sessionId, b.epoch, id])).digest('hex');
    return join(receiptsDirectory(b), key + '.json');
}
function archivedOperation(b: AdmissionBinding, id: string) {
    const directory = receiptsDirectory(b);
    if (!present(directory)) return;
    privateDirectory(directory);
    const file = receiptFile(b, id);
    if (!present(file)) return;
    const receipt = Receipt.parse(read(file));
    if (!same(receipt.binding, b) || receipt.operation.id !== id) throw Error('hosted_admission_receipt_binding_changed');
    return receipt.operation;
}
/** Caller holds admission.lock. Park completed receipts before publishing the v1 intent. */
function archiveHistory(b: AdmissionBinding, history: AdmissionOperation[]) {
    const directory = receiptsDirectory(b);
    pathCheck(directory);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    privateDirectory(directory);
    for (const operation of history.slice(0, -32)) {
        const stored = archivedOperation(b, operation.id);
        if (!stored) write(receiptFile(b, operation.id), { binding: b, operation });
        else if (!same(stored, operation)) throw Error('hosted_admission_receipt_conflict');
    }
    syncDirectory(directory);
    syncDirectory(b.directory);
    return history.slice(-32);
}
function alive(owner: z.infer<typeof Identity>) {
    try {
        const s = readFileSync(`/proc/${owner.pid}/stat`, 'utf8').split(') ').pop()!.split(' ');
        return !['Z', 'X'].includes(s[0]) && s[19] === owner.start && readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() === owner.boot;
    } catch { return false; }
}
function lock(directory: string, name: string) {
    const file = join(directory, name); pathCheck(file);
    const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) { closeSync(fd); throw Error('hosted_admission_lock_invalid'); }
    if (spawnSync('flock', ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'pipe', 'pipe', fd] }).status !== 0) { closeSync(fd); throw Error('hosted_admission_busy'); }
    return () => closeSync(fd);
}
/** No remote/model endpoint. Caller must be the same OS owner of the private runtime. */
export function readHostedAdmission(raw: AdmissionBinding) {
    const b = check(raw), desired = intent(b), file = join(b.directory, 'admission-status.json');
    const status = present(file) ? Status.parse(read(file)) : null;
    if (status && !same(status.binding, b)) throw Error('hosted_admission_binding_changed');
    return { version: 1 as const, desired, status, supported: Boolean(status && status.phase !== 'stopped' && alive(status.owner)),
        acknowledged: Boolean(status && status.phase !== 'stopped' && alive(status.owner) && status.revision === (desired?.revision ?? 0)),
        expired: Boolean(desired?.operation.action === 'pause' && desired.operation.leaseUntil < Date.now()) };
}
/** Serialize a local lifecycle operation with native pause/resume requests. */
export function withLockedHostedAdmission<T>(raw: AdmissionBinding, action: (admission: ReturnType<typeof readHostedAdmission>) => T): T {
    const b = check(raw), release = lock(b.directory, 'admission.lock');
    try { return action(readHostedAdmission(b)); } finally { release(); }
}
/** CAS command. A stopped runtime can be boot-held explicitly; a legacy live runtime is refused. */
export function requestHostedAdmission(raw: AdmissionBinding & { operation: AdmissionOperation; bootstrapStopped?: boolean }) {
    const b = check({ directory: raw.directory, dotId: raw.dotId, sessionId: raw.sessionId, epoch: raw.epoch }), op = Operation.parse(raw.operation), release = lock(b.directory, 'admission.lock');
    let releaseRuntime: (() => void) | undefined;
    try {
        const current = intent(b);
        const replay = current?.history.find(x => x.id === op.id) ?? archivedOperation(b, op.id);
        if (replay) { if (!same(replay, op)) throw Error('hosted_admission_operation_conflict'); return readHostedAdmission(b); }
        if ((current?.revision ?? 0) !== op.expectedRevision) throw Error('hosted_admission_revision_conflict');
        const state = raw.bootstrapStopped ? undefined : readHostedAdmission(b);
        const history = current?.history ?? [];
        // Leave room for a hold/open pair in each direction. Protect an unconfirmed or active intent.
        const compact = op.action === 'pause' && history.length >= 61 && current?.operation.action === 'resume'
            && state?.acknowledged && state.status?.phase === 'open' && state.status.operationId === current.operation.id;
        if (!compact && history.length >= (op.action === 'pause' ? 63 : 64)) throw Error('hosted_admission_history_full');
        if (op.action === 'pause' && (op.leaseUntil <= Date.now() || op.leaseUntil > Date.now() + 3600000)) throw Error('hosted_admission_lease_invalid');
        if (raw.bootstrapStopped) {
            if (op.action !== 'pause') throw Error('hosted_admission_bootstrap_invalid');
            releaseRuntime = lock(b.directory, 'runtime.lock');
        } else if (!state?.supported) throw Error('hosted_admission_legacy_or_offline');
        const retained = compact ? archiveHistory(b, history) : history;
        write(join(b.directory, 'admission-intent.json'), { version: 1, binding: b, revision: op.expectedRevision + 1, operation: op, history: [...retained, op] });
        return readHostedAdmission(b);
    } finally { releaseRuntime?.(); release(); }
}
/** Called only while holding the native runtime lock. Checks immediately before every dispatch. */
export function createHostedAdmission(raw: AdmissionBinding, owner: z.infer<typeof Identity>) {
    const b = check(raw); Identity.parse(owner);
    let last = '', lastAt = 0;
    const tick = (active: boolean, stopped = false) => {
        const desired = intent(b), holding = desired?.operation.action === 'pause';
        const value = { version: 1, binding: b, owner, revision: desired?.revision ?? 0, operationId: desired?.operation.id ?? null,
            phase: stopped ? 'stopped' : holding ? active ? 'draining' : 'paused' : 'open',
            expired: Boolean(holding && desired!.operation.leaseUntil < Date.now()), at: Date.now() };
        const key = JSON.stringify({ ...value, at: 0 });
        if (key !== last || Date.now() - lastAt >= 1000) { write(join(b.directory, 'admission-status.json'), value); last = key; lastAt = Date.now(); }
        return !holding;
    };
    return { permits: tick, stopped: () => tick(false, true) };
}
