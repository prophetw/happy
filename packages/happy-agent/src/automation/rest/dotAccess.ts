import { z } from 'zod';
import { hash } from '../journal';
import { ApiError, directoryPath, identifier, type Connection } from './schema';
import type { MetadataStore } from './store';

export const dotIdentity = z.strictObject({ workspaceId: z.uuid(), dotId: z.uuid() });
const directories = z.array(directoryPath).max(16).refine(paths => new Set(paths).size === paths.length);
export const accessChange = dotIdentity.extend({
    machineID: identifier, revision: z.number().int().nonnegative(), roots: directories.nullable(), restoreDirectory: directoryPath.optional(),
});
export const accessClone = z.strictObject({
    workspaceId: z.uuid(),
    sourceDotId: z.uuid(),
    targetDotId: z.uuid(),
    machineID: identifier,
}).refine(value => value.sourceDotId !== value.targetDotId, {
    message: 'sourceDotId must differ from targetDotId',
});
const policy = accessChange.pick({ revision: true, roots: true }).extend({ denied: z.array(directoryPath) });
export type DotAccess = z.infer<typeof policy>;
export type DotAccessCloneResult = { ok: true; copied: boolean; access: DotAccess };
type Target = z.infer<typeof dotIdentity> & { machineID: string };

function key(userID: string, target: Target) {
    return 'dot-access:' + hash(JSON.stringify([userID, target.workspaceId, target.dotId, target.machineID]));
}

function samePathList(left: readonly string[], right: readonly string[]) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameRoots(left: readonly string[] | null, right: readonly string[] | null) {
    return left === right || (left !== null && right !== null && samePathList(left, right));
}

// null follows the local identity. An empty allowlist explicitly denies everything.
export function readAccess(store: MetadataStore, userID: string, target: Target): DotAccess {
    const stored = store.get(key(userID, target));
    if (stored === null) return { revision: 0, roots: null, denied: [] };
    const parsed = policy.safeParse(stored);
    if (!parsed.success) throw new ApiError('STORE_UNAVAILABLE', 503);
    return parsed.data;
}
export function writeAccess(store: MetadataStore, userID: string, change: z.infer<typeof accessChange>) {
    const current = readAccess(store, userID, change);
    if (change.revision !== current.revision) throw new ApiError('DOT_ACCESS_CHANGED', 409);
    if (change.restoreDirectory && !current.denied.includes(change.restoreDirectory)) throw new ApiError('DOT_ACCESS_CHANGED', 409);
    const next = { roots: change.roots, revision: current.revision + 1,
        denied: current.denied.filter(dir => dir !== change.restoreDirectory) };
    store.set(key(userID, change), next);
    return next;
}
export function cloneAccess(store: MetadataStore, userID: string, input: z.infer<typeof accessClone>): DotAccessCloneResult {
    const source = readAccess(store, userID, { workspaceId: input.workspaceId, dotId: input.sourceDotId, machineID: input.machineID });
    if (!limited(source)) {
        return { ok: true, copied: false, access: { revision: 0, roots: null, denied: [] } };
    }
    const targetKey = key(userID, { workspaceId: input.workspaceId, dotId: input.targetDotId, machineID: input.machineID });
    const existingRaw = store.get(targetKey);
    if (existingRaw !== null) {
        const parsed = policy.safeParse(existingRaw);
        if (!parsed.success) throw new ApiError('STORE_UNAVAILABLE', 503);
        const existing = parsed.data;
        if (sameRoots(existing.roots, source.roots) && samePathList(existing.denied, source.denied)) {
            return { ok: true, copied: true, access: existing };
        }
        throw new ApiError('DOT_ACCESS_CONFLICT', 409);
    }
    const next: DotAccess = {
        revision: 1,
        roots: source.roots ? [...source.roots] : null,
        denied: [...source.denied],
    };
    store.set(targetKey, next);
    return { ok: true, copied: true, access: next };
}

export function rememberGrantRevocation(store: MetadataStore, grant: Connection) {
    if (!grant.dotBinding || grant.dotDetached) return;
    const target = { ...grant.dotBinding, machineID: grant.machineID };
    const paths = grant.projects?.map(project => project.directory) ?? [grant.projectDirectory];
    for (const directory of paths) if (directory) rememberRevocation(store, grant.userID, target, directory);
}

// A revoked temporary exception must never silently become ordinary owner access.
export function rememberRevocation(store: MetadataStore, userID: string, target: Target, directory: string) {
    const current = readAccess(store, userID, target);
    if (!current.denied.includes(directory)) store.set(key(userID, target),
        { ...current, denied: [...current.denied, directory], revision: current.revision + 1 });
}
function contains(root: string, path: string) {
    return root.startsWith('/') ? path === root || path.startsWith(root + '/')
        : path.toLowerCase() === root.toLowerCase() || path.toLowerCase().startsWith(root.toLowerCase() + '\\');
}
export function limited(access: DotAccess) {
    return access.roots !== null || access.denied.length > 0;
}
export function assertDirectory(access: DotAccess, directory: string) {
    if (!directoryPath.safeParse(directory).success || access.roots && !access.roots.some(root => contains(root, directory))
        || access.denied.some(root => contains(root, directory) || contains(directory, root)))
        throw new ApiError('DOT_DIRECTORY_DENIED', 403);
}
// Reading a stored receipt does not launch an executor. Recheck every frozen
// directory, including revocations. A missing binding never implies owner access.
export function assertReceiptAccess(store: MetadataStore, grant: Connection) {
    if (!grant.dotBinding) return;
    const access = readAccess(store, grant.userID, { ...grant.dotBinding, machineID: grant.machineID });
    for (const path of grant.projects?.map(p => p.directory) ?? [grant.projectDirectory]) {
        if (!path) throw new ApiError('SCOPE_DENIED', 403);
        assertDirectory(access, path);
    }
}
// A cwd, read-only label, or a project token is not a filesystem sandbox.
export function assertExecutor(store: MetadataStore, grant: Pick<Connection, 'userID'|'machineID'|'dotBinding'>) {
    if (!grant.dotBinding) return;
    const access = readAccess(store, grant.userID, { ...grant.dotBinding, machineID: grant.machineID });
    if (limited(access)) throw new ApiError('DOT_EXECUTOR_NOT_ISOLATED', 403);
}
