import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statfsSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { MetadataStore } from './store';
import { ApiError } from './schema';
import type { TaskQueue, Workspace } from './taskQueue';
import { sameHostPath } from './win32Process';

const OVERLAYFS_SUPER_MAGIC = 0x794c7630;

function isOverlayFs(path: string): boolean {
    if (process.platform !== 'linux') return false;
    try {
        return Number(statfsSync(path).type) === OVERLAYFS_SUPER_MAGIC;
    } catch {
        return false;
    }
}

export function isSleepWorkspace(w: Workspace) {
    const { mode, candidate, handoff } = w.execution;
    return !candidate && !handoff && !w.retirement
        && ['legacy', 'integration', 'worktree', 'inspect', 'text'].includes(mode);
}

const directoryIdentity = (path: string) => {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || !sameHostPath(realpathSync(path), path)) throw new ApiError('WORKTREE_BINDING_CHANGED', 403);
    const normalized = process.platform === 'win32' ? path.toLowerCase() : path;
    // On Linux OverlayFS (e.g. a fresh container's /tmp in lowerdir), the first write copies the
    // directory up to upperdir: dev and ino remain stable while birthtimeNs changes from the image
    // timestamp to the copy-up time. Directory replacement or recreation still changes ino.
    return isOverlayFs(path)
        ? [normalized, String(stat.dev), String(stat.ino)]
        : [normalized, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
};

const binding = (w: Workspace) => JSON.stringify([w.fingerprint, w.execution.mode,
    ...[...new Set([w.root, w.cwd, w.repository, w.temporaryDirectory])].map(directoryIdentity)]);

function store(queue: TaskQueue, create = false) {
    const directory = join(queue.directory, 'task-sleep-workspaces');
    return create || existsSync(directory) ? new MetadataStore(directory, 32_768, create) : undefined;
}

export function pinTaskSleepDirectory(queue: TaskQueue, w: Workspace) {
    if (!isSleepWorkspace(w)) return;
    const records = store(queue, true)!;
    const value = binding(w);
    const previous = records.get<string>(w.id);
    if (previous === null && !w.sessionID) records.set(w.id, value);
    else if (previous !== null && previous !== value) throw new ApiError('WORKTREE_BINDING_CHANGED', 403);
}

export function verifyTaskSleepDirectory(queue: TaskQueue, w: Workspace) {
    const pinned = store(queue)?.get<string>(w.id);
    try {
        if (pinned && pinned === binding(w)) return true;
    } catch { /* The original directory is no longer available. */ }
    if (pinned) throw new ApiError('WORKTREE_BINDING_CHANGED', 403);
    return false;
}

// The snapshot stays at the original path. Include each entry's identity and
// change time so in-place edits, added entries and replacement all fail closed.
async function inspectIdentity(w: Workspace) {
    const digest = createHash('sha256');
    const source = join(w.cwd, 'source');
    let count = 0;
    const visit = async (relative: string) => {
        if (++count > 100_000) throw new Error('snapshot entry limit');
        const path = join(source, relative);
        const stat = await lstat(path, { bigint: true });
        if (!stat.isFile() && !stat.isDirectory()) throw new Error('invalid snapshot entry');
        digest.update(JSON.stringify([relative, stat.dev, stat.ino, stat.mode, stat.size, stat.ctimeNs].map(String)));
        if (stat.isDirectory()) {
            for (const name of (await readdir(path)).sort()) await visit(join(relative, name));
        }
    };
    try {
        directoryIdentity(source);
        await visit('');
        return digest.digest('hex');
    } catch {
        throw new ApiError('INSPECTION_SOURCE_UNAVAILABLE', 409);
    }
}

export function pinnedTaskInspection(queue: TaskQueue, w: Workspace) {
    return store(queue)?.get<string>(w.id + ':source');
}

export async function verifyTaskInspection(queue: TaskQueue, w: Workspace, initial = false) {
    if (w.execution.mode !== 'inspect') return true;
    const pinned = pinnedTaskInspection(queue, w);
    if (!pinned && !initial) return false;
    const current = await inspectIdentity(w);
    if (pinned && pinned !== current) throw new ApiError('INSPECTION_SOURCE_UNAVAILABLE', 409);
    if (!pinned) store(queue, true)!.set(w.id + ':source', current);
    return true;
}
