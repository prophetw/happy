import { promisify } from 'node:util';
import { closeSync, fsync, fsyncSync, openSync, renameSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hash } from '../journal';
import { ApiError } from './schema';
import { privateDirectory, privateRead } from './privateFs';

const flush = promisify(fsync);

/** Windows cannot fsync a directory handle (EPERM); POSIX needs it for rename durability. */
function syncDirectory(path: string) {
    if (process.platform === 'win32') return;
    const dir = openSync(path, 'r'); try { fsyncSync(dir); } finally { closeSync(dir); }
}

/** Non-secret metadata only. Corruption never becomes an empty/default grant store. */
function resolveShardDir(base: string, target: string): string | null {
    if (!target) return null;
    if (target.split(/[\\/]+/).includes('..')) return null;
    if (isAbsolute(target)) return resolve(target);
    return !target.includes('/') && !target.includes('\\') ? join(base, target) : null;
}

export class MetadataStore {
    private mappedPrefixes: Array<[string, string]>;
    constructor(
        private directory: string,
        private maxBytes = 1024 * 1024,
        create = true,
        private keyDirectories: Record<string, string> = {},
    ) {
        privateDirectory(directory, create);
        this.mappedPrefixes = Object.entries(keyDirectories)
            .flatMap(([prefix, target]): Array<[string, string]> => {
                const resolved = resolveShardDir(directory, target);
                return prefix.length > 0 && resolved ? [[prefix, resolved]] : [];
            })
            .sort((a, b) => b[0].length - a[0].length);
        for (const [, dir] of this.mappedPrefixes) privateDirectory(dir, create);
    }
    private directoryForKey(keyOrPrefix: string): { dir: string; sharded: boolean } {
        for (const [prefix, dir] of this.mappedPrefixes) {
            if (keyOrPrefix.startsWith(prefix)) return { dir, sharded: true };
        }
        return { dir: this.directory, sharded: false };
    }
    private pathIn(dir: string, key: string) { return join(dir, `${hash(key)}.json`); }
    private path(key: string) { return this.pathIn(this.directoryForKey(key).dir, key); }
    get<T>(key: string): T | null {
        const { dir, sharded } = this.directoryForKey(key);
        privateDirectory(dir);
        const primary = this.read<T>(this.pathIn(dir, key), key);
        if (primary !== null || !sharded) return primary;
        privateDirectory(this.directory);
        return this.read<T>(this.pathIn(this.directory, key), key);
    }
    private read<T>(path: string, key: string): T | null {
        try {
            const record=JSON.parse(privateRead(path, this.maxBytes).toString('utf8'));
            if(!record||record.key!==key||!Object.hasOwn(record,'value'))throw Error('invalid metadata envelope');
            return record.value as T;
        }
        catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new ApiError('STORE_UNAVAILABLE', 503); }
    }
    private readDirMatches<T>(dir: string, prefix: string): T[] {
        privateDirectory(dir);
        try {
            return readdirSync(dir)
                .filter(p => /^[a-f0-9]{64}\.json$/.test(p))
                .map(p => JSON.parse(privateRead(join(dir, p)).toString('utf8')))
                .filter(v => typeof v.key === 'string' && v.key.startsWith(prefix))
                .map(v => v.value as T);
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw new ApiError('STORE_UNAVAILABLE', 503);
        }
    }
    list<T>(prefix: string): T[] {
        const { dir, sharded } = this.directoryForKey(prefix);
        if (sharded) return this.readDirMatches<T>(dir, prefix);
        const out = this.readDirMatches<T>(this.directory, prefix);
        const seen = new Set<string>();
        for (const [mappedPrefix, mappedDir] of this.mappedPrefixes) {
            if (!mappedPrefix.startsWith(prefix) || seen.has(mappedDir)) continue;
            seen.add(mappedDir);
            out.push(...this.readDirMatches<T>(mappedDir, prefix));
        }
        return out;
    }
    migrateKeyDirectories(): number {
        if (!this.mappedPrefixes.length) return 0;
        privateDirectory(this.directory);
        let moved = 0;
        try {
            for (const p of readdirSync(this.directory)) {
                if (!/^[a-f0-9]{64}\.json$/.test(p)) continue;
                const fullPath = join(this.directory, p);
                const record = JSON.parse(privateRead(fullPath, this.maxBytes).toString('utf8')) as { key?: unknown };
                if (typeof record?.key !== 'string') continue;
                const { dir, sharded } = this.directoryForKey(record.key);
                if (!sharded) continue;
                privateDirectory(dir);
                const dest = join(dir, p);
                try {
                    const existing = this.read(dest, record.key);
                    if (existing !== null) unlinkSync(fullPath);
                    else renameSync(fullPath, dest);
                    moved++;
                } catch (e) {
                    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
                }
            }
        } catch (e) {
            if (e instanceof ApiError) throw e;
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ApiError('STORE_UNAVAILABLE', 503);
        }
        return moved;
    }
    // Reserve and finish the small record before yielding, so replay checks and
    // pruning never see an empty file. Only the durable barriers run off-loop.
    async claimWorkerProof(key: string, value: { expiresAt: number }): Promise<boolean> {
        privateDirectory(this.directory);
        let fd: number;
        try { fd = openSync(this.path(key), 'wx', 0o600); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; throw e; }
        try {
            writeFileSync(fd, JSON.stringify({ key, value }));
            await flush(fd);
        } finally { closeSync(fd); }
        if (process.platform !== 'win32') {
            const dir = openSync(this.directory, 'r');
            try { await flush(dir); } finally { closeSync(dir); }
        }
        return true;
    }
    claim(key: string, value: unknown): boolean {
        const { sharded } = this.directoryForKey(key);
        if (sharded && this.read(this.pathIn(this.directory, key), key) !== null) return false;
        try { this.write(key, value, true); return true; }
        catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; throw e; }
    }
    set(key: string, value: unknown, verify?: (staged: unknown) => void) {
        this.write(key, value, false, verify);
    }
    delete(key: string) {
        const { dir, sharded } = this.directoryForKey(key);
        privateDirectory(dir);
        let unlinked = false;
        try { unlinkSync(this.pathIn(dir, key)); unlinked = true; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ApiError('STORE_UNAVAILABLE', 503); }
        if (unlinked) syncDirectory(dir);
        if (sharded) {
            try { unlinkSync(this.pathIn(this.directory, key)); syncDirectory(this.directory); }
            catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ApiError('STORE_UNAVAILABLE', 503); }
        }
    }
    pruneStaleTmp(now: number, maxAgeMs = 60 * 60 * 1000, keyPrefix?: string) {
        const targetPrefix = keyPrefix ? `${hash(keyPrefix)}.json.` : undefined;
        const dirs = new Set<string>([this.directory, ...this.mappedPrefixes.map(([, dir]) => dir)]);
        for (const dir of dirs) {
            try {
                for (const p of readdirSync(dir)) {
                    if (!/^[a-f0-9]{64}\.json\.[0-9a-f-]{36}\.tmp$/i.test(p)) continue;
                    if (targetPrefix && !p.startsWith(targetPrefix)) continue;
                    const fullPath = join(dir, p);
                    try {
                        if (maxAgeMs > 0 && statSync(fullPath).mtimeMs + maxAgeMs > now) continue;
                        unlinkSync(fullPath);
                    } catch (e) {
                        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
                    }
                }
            } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ApiError('STORE_UNAVAILABLE', 503); }
        }
    }
    pruneExpired(now: number) {
        for (const record of this.list<{ expiresAt: number }>('proof:')) {
            if (!Number.isFinite(record.expiresAt)) throw new ApiError('STORE_UNAVAILABLE', 503);
        }
        try {
            for (const p of readdirSync(this.directory).filter(p => /^[a-f0-9]{64}\.json$/.test(p))) {
                const record = JSON.parse(privateRead(join(this.directory, p)).toString('utf8'));
                if (record.key.startsWith('proof:') && record.value.expiresAt < now) unlinkSync(join(this.directory, p));
            }
        } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ApiError('STORE_UNAVAILABLE', 503); }
        this.pruneStaleTmp(now);
    }
    private write(key: string, value: unknown, exclusive: boolean, verify?: (staged: unknown) => void) {
        const { dir } = this.directoryForKey(key);
        privateDirectory(dir);
        const path = this.pathIn(dir, key), target = exclusive ? path : `${path}.${randomUUID()}.tmp`;
        const fd = openSync(target, 'wx', 0o600);
        let staged = !exclusive;
        try {
            try { writeFileSync(fd, JSON.stringify({ key, value })); fsyncSync(fd); } finally { closeSync(fd); }
            if (staged) {
                verify?.(this.read(target, key));
                renameSync(target, path);
                staged = false;
            }
            syncDirectory(dir);
        } finally {
            if (staged) rmSync(target, { force: true });
        }
    }
}
