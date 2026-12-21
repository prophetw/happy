import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { DotConfirmationActionSchema, DotDispatchOverrideSchema } from '@slopus/happy-wire';
import { hash, HOSTED_STATE_MAX_BYTES, HostedAuthorityMetadata, parseHostedDotConfig } from './hostedDotState';
import { hostedStorageBackend, readHostedStorage, type HostedArchivedInput, type HostedInputKey } from './hostedDotStorage';

export const HOSTED_INPUT_AUTHORITY_VERSION = 1 as const;
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Input = z.object({ origin: z.enum(['user', 'task-result']).optional(), seq: integer.positive().optional(),
    id: z.string(), text: z.string(), permissionMode: z.string().optional(), dispatchOverride: DotDispatchOverrideSchema.optional(),
    confirmationAction: DotConfirmationActionSchema.optional(), forwarded: z.literal(true).optional(), displayTextMismatch: z.literal(true).optional(),
    epoch: integer.optional(),
    delivery: z.enum(['queue', 'steer']).optional(),
    status: z.enum(['queued', 'dispatching', 'accepted', 'completed', 'interrupted', 'failed', 'unknown', 'rejected'])
}).refine(row => row.origin === 'task-result' || row.seq !== undefined);
const Journal = z.object({ version: z.literal(1), binding: z.string(), epoch: integer,
    authority: HostedAuthorityMetadata,
    status: z.enum(['starting', 'ready', 'running', 'blocked', 'stopped']), inputs: z.array(Input).max(10000) });
const ArchiveRow = z.strictObject({ epoch: integer, seq: integer.positive(), id: z.string(),
    status: z.enum(['completed', 'failed', 'interrupted', 'rejected']),
    textDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/), permissionMode: z.string().optional() });
const ArchiveKeys = z.array(z.strictObject({ seq: integer.positive(), id: z.string() })).max(2);
type Request = { directory: string; dotId: string; sessionId: string; archiveKeys?: readonly HostedInputKey[] };
export type HostedInputAuthority = {
    version: 1; dotId: string; sessionId: string; epoch: number; revision: number;
    producer: z.infer<typeof HostedAuthorityMetadata>['producer']; status: z.infer<typeof Journal>['status'];
    archivedInputs?: HostedArchivedInput[];
    inputs: Array<Omit<z.infer<typeof Input>, 'origin' | 'seq'> & { origin: 'user'; seq: number }>;
};
/** Bounded descriptor reads avoid following links and stat/read replacement races. */
function stamp(file: string) { return lstatSync(file, { bigint: true }); }
function same(a: ReturnType<typeof stamp>, b: ReturnType<typeof stamp>): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function unchanged(file: string, before: ReturnType<typeof stamp>): void {
    if (!same(before, stamp(file))) throw new Error('hosted_authority_file_changed');
}
function readBounded(file: string, deferPathCheck = false) {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd, { bigint: true }), limit = BigInt(HOSTED_STATE_MAX_BYTES);
        if (!stat.isFile() || stat.size > limit) throw new Error('hosted_authority_file_invalid');
        const bytes = Buffer.alloc(Number(stat.size) + 1);
        let size = 0, n: number;
        while (size < bytes.length && (n = readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += n;
        if (BigInt(size) !== stat.size) throw new Error('hosted_authority_file_changed');
        const after = fstatSync(fd, { bigint: true });
        // rename-over unlinks the open old inode, legitimately changing ctime.
        // Only that exact transition may retain its immutable descriptor bytes.
        const detached = deferPathCheck && stat.nlink === 1n && after.nlink === 0n
            && stat.dev === after.dev && stat.ino === after.ino && stat.size === after.size && stat.mtimeNs === after.mtimeNs;
        if (!same(stat, after) && !detached) throw new Error('hosted_authority_file_changed');
        if (!deferPathCheck) unchanged(file, stat);
        return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))) as unknown, stamp: stat };
    } finally { closeSync(fd); }
}
function assertNotClearing(directory: string) {
    if (lstatSync(join(directory, 'lifecycle-clear.json'), { throwIfNoEntry: false })) throw new Error('hosted_authority_clear_pending');
}
/** Read-only, synchronous, fresh snapshot. Throws on unavailable or invalid authority.
 * This token is not a lifetime authorization: callers must verify producer liveness
 * and re-read immediately before each guarded operation. No recovery defaults apply.
 */
function readSnapshot(expected: Request, observe: (value: unknown, revision: number) => void): HostedInputAuthority {
    if (!expected || typeof expected.directory !== 'string' || !isAbsolute(expected.directory)
        || realpathSync(expected.directory) !== resolve(expected.directory)) throw new Error('hosted_authority_directory_invalid');
    assertNotClearing(expected.directory);
    const directoryStamp = stamp(expected.directory);
    const configFile = join(expected.directory, 'config.json'), stateFile = join(expected.directory, 'state.json');
    const configRead = readBounded(configFile), config = parseHostedDotConfig(configRead.value);
    if (config.dotId !== expected.dotId || config.sessionId !== expected.sessionId || config.directory !== expected.directory)
        throw new Error('hosted_authority_binding_changed');
    if (hostedStorageBackend(expected.directory) !== 'sqlite') throw Error('hosted_storage_migration_required');
    const keys = ArchiveKeys.parse(expected.archiveKeys ?? []);
    const stateRead = { value: readHostedStorage(stateFile, ['inputs'], keys), stamp: stamp(stateFile) };
    const read = (value: unknown) => ({ state: Journal.parse(value),
        archivedInputs: keys.length ? z.array(ArchiveRow).max(2).parse((value as any)?.archivedInputs ?? []) : undefined });
    const { state, archivedInputs } = read(stateRead.value);
    const floorFile = join(expected.directory, 'reset-epoch.json');
    let floorRead: ReturnType<typeof readBounded> | undefined;
    try {
        floorRead = readBounded(floorFile);
        const floor = z.object({ epoch: integer }).parse(floorRead.value);
        if (floor.epoch > state.epoch) throw new Error('hosted_authority_epoch_changed');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const { effort, ...legacy } = config;
    if (state.binding !== hash(config) && state.binding !== hash(legacy)) throw new Error('hosted_authority_binding_changed');
    const inputs: HostedInputAuthority['inputs'] = [];
    const seqs = new Set<number>(), ids = new Set<string>();
    let lastSeq = 0;
    for (const row of state.inputs) {
        if (row.origin === 'task-result') continue;
        if (row.seq! <= lastSeq || seqs.has(row.seq!) || ids.has(row.id)) throw new Error('hosted_authority_duplicate_input');
        lastSeq = row.seq!; seqs.add(row.seq!); ids.add(row.id);
        inputs.push({ ...row, origin: 'user', seq: row.seq! });
    }
    if (floorRead) unchanged(floorFile, floorRead.stamp);
    else {
        try { stamp(floorFile); throw new Error('hosted_authority_epoch_changed'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    unchanged(configFile, configRead.stamp);
    // Compare only authorization semantics across attempts, never output/log fields.
    // revision advances on every persistence, including output acknowledgements.
    observe({ config, epoch: state.epoch, producer: state.authority.producer, status: state.status, inputs, archivedInputs }, state.authority.revision);
    const currentDirectory = stamp(expected.directory);
    if (!currentDirectory.isDirectory() || currentDirectory.dev !== directoryStamp.dev || currentDirectory.ino !== directoryStamp.ino)
        throw new Error('hosted_authority_directory_invalid');
    const currentState = stamp(stateFile);
    if (!currentState.isFile()) throw new Error('hosted_authority_file_invalid');
    if (!same(stateRead.stamp, currentState)) {
        if (currentState.dev !== stateRead.stamp.dev || currentState.ino !== stateRead.stamp.ino) throw new StateSnapshotRace();
        throw new Error('hosted_authority_file_changed');
    }
    if (hash(read(readHostedStorage(stateFile, ['inputs'], keys))) !== hash({ state, archivedInputs })) throw new StateSnapshotRace();
    if (realpathSync(expected.directory) !== resolve(expected.directory)) throw new Error('hosted_authority_directory_invalid');
    assertNotClearing(expected.directory);
    return { version: 1, dotId: config.dotId, sessionId: config.sessionId, epoch: state.epoch,
        revision: state.authority.revision, producer: state.authority.producer, status: state.status, inputs, ...(archivedInputs === undefined ? {} : { archivedInputs }) };
}

// Only atomic state pathname replacement is recoverable. Descriptor mutation,
// config/reset changes, invalid bytes, missing files and links remain fail closed.
class StateSnapshotRace extends Error {
    constructor() { super('hosted_authority_file_changed'); }
}
export function readHostedInputAuthority(expected: Request): HostedInputAuthority {
    let baseline: string | undefined;
    let revision = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            return readSnapshot(expected, (value, currentRevision) => {
                const identity = JSON.stringify(value);
                if (currentRevision < revision || baseline !== undefined && baseline !== identity) throw new Error('hosted_authority_snapshot_changed');
                baseline = identity; revision = currentRevision;
            });
        } catch (error) {
            if (!(error instanceof StateSnapshotRace) || attempt === 3) throw error;
        }
    }
    throw new Error('hosted_authority_file_changed');
}
