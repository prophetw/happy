import { constants } from 'node:fs';
import { open, readlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

const maxBytes = 512 * 1024;

export async function readSessionFilePreview(workingDirectory: string, input: unknown) {
    const path = (input as { path?: unknown } | null)?.path;
    if (typeof path !== 'string' || path.length > 4096 || !/\.(md|json)$/i.test(path)
        || /[\\:\u0000-\u001f\u007f]/.test(path)) return { ok: false, status: 'denied' } as const;
    if (process.platform !== 'linux' || !isAbsolute(workingDirectory)) return { ok: false, status: 'unavailable' } as const;

    const root = resolve(workingDirectory);
    const relative = path.startsWith(root + '/') ? path.slice(root.length + 1) : path;
    const parts = relative.split('/');
    if (parts.length > 64 || parts.some(part => !part || part.startsWith('.'))) return { ok: false, status: 'denied' } as const;

    const handles: FileHandle[] = [];
    const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    try {
        const parents = root.split('/').slice(1);
        if (root === '/' || parents.length > 64) return { ok: false, status: 'denied' } as const;
        let current = await open('/', directoryFlags);
        handles.push(current);
        for (const parent of parents) {
            current = await open(`/proc/self/fd/${current.fd}/${parent}`, directoryFlags);
            handles.push(current);
        }
        const rootDevice = (await current.stat({ bigint: true })).dev;
        for (const part of parts.slice(0, -1)) {
            current = await open(`/proc/self/fd/${current.fd}/${part}`, directoryFlags);
            handles.push(current);
            if ((await current.stat({ bigint: true })).dev !== rootDevice) return { ok: false, status: 'denied' } as const;
        }
        // O_PATH lets us reject special files before opening the pinned inode for I/O.
        const pinned = await open(`/proc/self/fd/${current.fd}/${parts.at(-1)}`, 0o10000000 | constants.O_NOFOLLOW);
        handles.push(pinned);
        const before = await pinned.stat({ bigint: true });
        if (!before.isFile() || before.nlink !== 1n || before.dev !== rootDevice || before.size > BigInt(maxBytes))
            return { ok: false, status: 'denied' } as const;
        const file = await open(`/proc/self/fd/${pinned.fd}`, constants.O_RDONLY | constants.O_NONBLOCK);
        handles.push(file);
        const bytes = Buffer.alloc(Number(before.size) + 1);
        let length = 0;
        while (length < bytes.length) {
            const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
            if (bytesRead === 0) break;
            length += bytesRead;
        }
        const after = await file.stat({ bigint: true });
        // Verify the opened file still has the expected name and remained stable during the read.
        if (length !== Number(before.size) || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs
            || after.nlink !== 1n || await readlink(`/proc/self/fd/${file.fd}`) !== root + '/' + relative)
            return { ok: false, status: 'denied' } as const;
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
        if (text.includes('\0')) return { ok: false, status: 'denied' } as const;
        return { ok: true, name: parts.at(-1)!, text } as const;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { ok: false, status: code === 'ENOENT' ? 'missing' : 'denied' } as const;
    } finally {
        await Promise.allSettled(handles.map(handle => handle.close()));
    }
}
