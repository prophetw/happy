import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ApiError } from './schema';
import { archiveTree } from './workspaceArchive';
import { terminalTask, type QueueTask } from './taskQueue';

const day = 86400000;
const METRO_FILE_MAP_RE = /^metro-file-map-[a-f0-9]{16,64}-[a-f0-9]{16,64}$/;
const FIXTURE_TEMP_RE = /^testloop-web-tasks-[A-Za-z0-9]{6}$/;
const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'];
const FIXTURE_MARKERS = new Set([
    'pglite', 'happy-profile', 'assistant', 'data', 'models.json',
    'native-wrapper.mjs', 'model-requests.json', 'native-stderr.log',
    'native-wire.jsonl', 'codex', 'native-home', 'native-homes',
]);
const FIXTURE_RUNTIME_DIRS = new Set([
    'pglite', 'pglite-snapshot', 'pglite-before',
    'data', 'data-snapshot', 'data-before',
    'happy-profile', 'assistant', 'codex', 'planner-codex',
    'isolated-worker-codex-home', 'real-worker', 'worker-codex',
    'worker-happy', 'dot-codex', 'control', 'control-state',
    'native-home', 'native-homes', 'worker-queue', 'worker-state',
    'repo-project-a', 'alpha', 'beta', 'seed', 'cooperative-git',
    'github.git', 'origin.git', 'keys', 'project_a', 'project_b',
    '.gemini', '.codebuddy', '.local', '.dsh',
]);
const FIXTURE_RUNTIME_FILES = new Set([
    'allow-new-models', 'hosted-dot.mjs', 'model-requests.json',
    'model-failures.json', 'models.json', 'native-stderr.log',
    'native-wire.jsonl', 'native-wrapper.mjs', 'worker.json',
    'worker-config.json', 'worker-models.json', 'worker-credentials',
    'worker.pem', 'worker-secrets',
]);

export function disposableAt(tasks: QueueTask[]) {
    if (!tasks.length || tasks.some(t => !terminalTask(t) || !t.finishedAt || t.sleepLease ||
        (t.state === 'completed' && (!t.reportDigest || t.reason === 'partial_success')))) return Infinity;
    return Math.max(...tasks.map(t => t.finishedAt! + (t.state === 'completed' ? 0 : day)));
}

function requireSafe(ok: unknown): asserts ok {
    if (!ok) throw new ApiError('WORKSPACE_ARCHIVE_CHANGED',409);
}

function withinRoot(target: string, root: string) {
    return target === root || target.startsWith(root + '/');
}

function checkSymlinkWithin(linkPath: string, boundary: string) {
    const raw = readlinkSync(linkPath);
    const literal = resolve(dirname(linkPath), raw);
    requireSafe(withinRoot(literal, boundary));
    try {
        const resolved = realpathSync(linkPath);
        requireSafe(withinRoot(resolved, boundary));
    } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        requireSafe(code === 'ENOENT');
    }
}

export function cacheNames(root: string) {
    if (!lstatSync(root,{throwIfNoEntry:false})) return [];
    requireSafe(realpathSync(root) === root && lstatSync(root).isDirectory());
    return readdirSync(root).filter(n =>
        ['metro-cache','node-compile-cache','tsx-'+process.getuid!(),'v8-compile-cache-'+process.getuid!()].includes(n)
        || METRO_FILE_MAP_RE.test(n));
}

export function fixtureTempNames(root: string) {
    if (!lstatSync(root, { throwIfNoEntry: false })) return [];
    requireSafe(realpathSync(root) === root && lstatSync(root).isDirectory());
    return readdirSync(root).filter(n => {
        if (!FIXTURE_TEMP_RE.test(n)) return false;
        const st = lstatSync(join(root, n), { throwIfNoEntry: false });
        return Boolean(st?.isDirectory());
    }).sort();
}

// Names alone do not authorize removal. Accept only the actual generated cache layouts.
function cacheEntry(path:string, dir:boolean) {
    if (!path) return dir;
    if (METRO_FILE_MAP_RE.test(path)) return !dir;
    if (path.startsWith('metro-cache/')) return (dir ? /^metro-cache\/[a-f0-9]{2}$/ : /^metro-cache\/[a-f0-9]{2}\/[a-f0-9]{30,128}$/).test(path);
    if (path.startsWith('tsx-')) return !dir && /^tsx-\d+\/\d+-[a-f0-9]{40}$/.test(path);
    if (path.startsWith('node-compile-cache/')) return (dir ? /^node-compile-cache\/v[\w.-]+$/ : /^node-compile-cache\/v[\w.-]+\/[a-f0-9]{8}$/).test(path);
    return (dir ? /^v8-compile-cache-\d+\/[\d.]+-node\.\d+$/ : /^v8-compile-cache-\d+\/[\d.]+-node\.\d+\/zS[^/]+\.(BLOB|MAP)$/).test(path);
}

function unmounted(root:string) {
    for (const row of readFileSync('/proc/self/mountinfo','utf8').trim().split('\n'))
        for (const field of row.split(' ').slice(3,5)) {
            const path=field.replace(/\\([0-7]{3})/g,(_,v)=>String.fromCharCode(parseInt(v,8)));
            requireSafe(path!==root && !path.startsWith(root+'/'));
        }
}

// Called with Owner authorization, occupancy proof and workspace lock. Collect the exact
// entries first. A late file cannot be included by recursive removal.
export function verifiedArchive(gitDirectory:string, listing:string) {
    const tracked=new Map<string,{mode:string;oid:string}>();
    for(const line of listing.split('\0').filter(Boolean)) {
        const match=/^(100644|100755|120000) blob ([0-9a-f]{40})\t(.+)$/s.exec(line);
        requireSafe(match);
        tracked.set(match[3],{mode:match[1],oid:match[2]});
    }
    const read=(path:string)=>{
        const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        try { return readFileSync(fd); } finally { closeSync(fd); }
    };
    return (path:string,full:string,stat:BigIntStats)=>{
        if(path==='.git') {
            requireSafe(stat.isFile() && read(full).toString('utf8')==='gitdir: '+gitDirectory+'\n');
            return;
        }
        const file=tracked.get(path);
        requireSafe(file && stat.nlink===1n && (stat.isSymbolicLink() ? file.mode==='120000' :
            stat.isFile() && file.mode===((stat.mode&0o111n)?'100755':'100644')));
        const body=stat.isSymbolicLink()?readlinkSync(full,{encoding:'buffer'}):read(full);
        requireSafe(createHash('sha1').update('blob '+body.length+'\0').update(body).digest('hex')===file.oid);
        tracked.delete(path);
    };
}

export function removal(root:string, expected:string, cache?:string, tracked?:ReturnType<typeof verifiedArchive>) {
    const entries: {path:string; stat:BigIntStats}[]=[];
    const initial=lstatSync(root,{bigint:true});
    const flags=constants.O_DIRECTORY|constants.O_NOFOLLOW;
    if (cache && METRO_FILE_MAP_RE.test(cache)) {
        unmounted(root);
        requireSafe(realpathSync(root)===root && initial.isFile() && initial.nlink===1n && initial.uid===BigInt(process.getuid!()));
        return ()=>{
            unmounted(root);
            requireSafe(realpathSync(root)===root);
            const parentFd=openSync(dirname(root),flags);
            try {
                const full=join('/proc/self/fd/'+parentFd,basename(root));
                const now=lstatSync(full,{bigint:true});
                requireSafe(now.ino===initial.ino && now.dev===initial.dev && now.birthtimeNs===initial.birthtimeNs
                    && now.mode===initial.mode && now.mtimeNs===initial.mtimeNs && now.size===initial.size && now.nlink===1n);
                unlinkSync(full);
                return Number(initial.blocks)*512;
            } finally { closeSync(parentFd); }
        };
    }
    const collect=(path:string)=>{
        const full=join(root,path), stat=lstatSync(full,{bigint:true});
        requireSafe(stat.dev===initial.dev && stat.uid===BigInt(process.getuid!()) && (stat.isDirectory()||stat.isFile()||!!tracked&&stat.isSymbolicLink()));
        if (!stat.isDirectory()) tracked?.(path,full,stat);
        if (cache && path) requireSafe(cacheEntry(cache+'/'+path,stat.isDirectory()));
        if(stat.isDirectory()) for(const name of readdirSync(full)) collect(join(path,name));
        entries.push({path,stat});
    };
    unmounted(root);
    requireSafe(realpathSync(root)===root && archiveTree(root,undefined,!!cache)===expected);
    collect('');
    return ()=>{
        unmounted(root);
        requireSafe(realpathSync(root)===root && archiveTree(root,undefined,!!cache)===expected);
        let bytes=0;
        const fd=openSync(root,flags);
        try {
            requireSafe(fstatSync(fd,{bigint:true}).ino===initial.ino);
            for(const {path,stat} of entries) {
                const parts=path.split('/'), leaf=parts.pop()!;
                let parent=fd;
                try {
                    for(const part of parts) {
                        const next=openSync('/proc/self/fd/'+parent+'/'+part,flags);
                        if(parent!==fd) closeSync(parent);
                        parent=next;
                    }
                    const full=path?join('/proc/self/fd/'+parent,leaf):root;
                    requireSafe(realpathSync(dirname(full))===dirname(join(root,path)));
                    const now=lstatSync(full,{bigint:true});
                    requireSafe(now.ino===stat.ino && now.dev===stat.dev && now.birthtimeNs===stat.birthtimeNs && now.mode===stat.mode);
                    if(now.isDirectory()) rmdirSync(full);
                    else {
                        requireSafe(now.mtimeNs===stat.mtimeNs && now.size===stat.size);
                        unlinkSync(full);
                    }
                    if(now.isDirectory()||now.nlink===1n) bytes+=Number(stat.blocks)*512;
                } finally { if(parent!==fd) closeSync(parent); }
            }
        } finally { closeSync(fd); }
        return bytes;
    };
}

function removePinnedEntries(root: string, rootStat: BigIntStats, entries: { path: string; stat: BigIntStats }[], removeEmptyRoot: boolean) {
    const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
    unmounted(root);
    const curRoot = lstatSync(root, { bigint: true });
    requireSafe(realpathSync(root) === root && curRoot.dev === rootStat.dev && curRoot.ino === rootStat.ino && curRoot.birthtimeNs === rootStat.birthtimeNs);
    let bytes = 0;
    const fd = openSync(root, flags);
    try {
        requireSafe(fstatSync(fd, { bigint: true }).ino === rootStat.ino);
        for (const { path, stat } of entries) {
            const parts = path.split('/'), leaf = parts.pop()!;
            let parent = fd;
            try {
                for (const part of parts) {
                    const next = openSync('/proc/self/fd/' + parent + '/' + part, flags);
                    if (parent !== fd) closeSync(parent);
                    parent = next;
                }
                const full = join('/proc/self/fd/' + parent, leaf);
                const now = lstatSync(full, { bigint: true });
                requireSafe(now.ino === stat.ino && now.dev === stat.dev && now.birthtimeNs === stat.birthtimeNs && now.mode === stat.mode);
                if (now.isDirectory()) {
                    rmdirSync(full);
                    bytes += Number(stat.blocks) * 512;
                } else {
                    requireSafe(now.mtimeNs === stat.mtimeNs && now.size === stat.size);
                    unlinkSync(full);
                    if (now.nlink === 1n) bytes += Number(stat.blocks) * 512;
                }
            } finally { if (parent !== fd) closeSync(parent); }
        }
        if (removeEmptyRoot && readdirSync('/proc/self/fd/' + fd).length === 0) {
            const check = lstatSync(root, { bigint: true });
            requireSafe(check.dev === rootStat.dev && check.ino === rootStat.ino && check.birthtimeNs === rootStat.birthtimeNs);
            rmdirSync(root);
            bytes += Number(rootStat.blocks) * 512;
        }
    } finally { closeSync(fd); }
    return bytes;
}

/**
 * Safely remove known TestLoop isolated E2E fixture runtime outputs inside a
 * `testloop-web-tasks-XXXXXX` directory while preserving any unknown user files
 * and never traversing symlinks outside the fixture root.
 */
export function removeFixtureTemp(root: string): (() => number) | null {
    requireSafe(FIXTURE_TEMP_RE.test(basename(root)));
    const initial = lstatSync(root, { bigint: true });
    const uid = BigInt(process.getuid!());
    requireSafe(initial.isDirectory() && initial.uid === uid && realpathSync(root) === root);
    unmounted(root);
    const topNames = readdirSync(root);
    const markerHits = topNames.filter(n => FIXTURE_MARKERS.has(n)).length;
    if (markerHits < 2) return null;

    const entries: { path: string; stat: BigIntStats }[] = [];
    let selectedTop = 0;
    const walk = (rel: string) => {
        const full = join(root, rel);
        const st = lstatSync(full, { bigint: true });
        requireSafe(st.dev === initial.dev && st.uid === uid && entries.length < 300_000);
        if (st.isDirectory()) {
            for (const child of readdirSync(full)) walk(join(rel, child));
            entries.push({ path: rel, stat: st });
        } else if (st.isFile()) {
            entries.push({ path: rel, stat: st });
        } else if (st.isSymbolicLink()) {
            checkSymlinkWithin(full, root);
            entries.push({ path: rel, stat: st });
        } else {
            requireSafe(false);
        }
    };
    for (const name of topNames) {
        const full = join(root, name);
        const st = lstatSync(full, { bigint: true });
        if (st.isDirectory() && FIXTURE_RUNTIME_DIRS.has(name)) {
            selectedTop++;
            walk(name);
        } else if (st.isFile() && FIXTURE_RUNTIME_FILES.has(name)) {
            requireSafe(st.dev === initial.dev && st.uid === uid);
            selectedTop++;
            entries.push({ path: name, stat: st });
        }
    }
    if (!entries.length) return null;
    const removeRoot = selectedTop === topNames.length;
    return () => removePinnedEntries(root, initial, entries, removeRoot);
}

/**
 * Prepare safe removal of rebuildable `node_modules` directories (top-level and
 * workspace packages/apps only) inside an archived checkout, plus fixture temps
 * and standard caches inside `temporary/`.
 * Never deletes the archive itself, source files, uncommitted edits, Git metadata,
 * `RECOVERY.txt`, MetadataStore JSON records, or external symlink targets.
 */
export async function prepareArchiveDerivedCleanup(archiveDir: string, options: {
    isGitTracked?: (relPath: string) => Promise<boolean>;
} = {}): Promise<{ jobs: (() => number)[]; skipped: string[] }> {
    const uid = BigInt(process.getuid!());
    const rootStat = lstatSync(archiveDir, { bigint: true });
    requireSafe(rootStat.isDirectory() && rootStat.uid === uid && realpathSync(archiveDir) === archiveDir);
    const jobs: (() => number)[] = [];
    const skipped: string[] = [];

    // 1. Rebuildable node_modules inside checkout/ (only real dirs with package.json + lockfile)
    const checkout = join(archiveDir, 'checkout');
    const coStat = lstatSync(checkout, { bigint: true, throwIfNoEntry: false });
    if (coStat?.isDirectory() && coStat.uid === uid && coStat.dev === rootStat.dev && realpathSync(checkout) === checkout) {
        const hasLockfile = LOCKFILES.some(name => {
            const st = lstatSync(join(checkout, name), { throwIfNoEntry: false });
            return Boolean(st?.isFile());
        });
        if (hasLockfile) {
            const candidates: string[] = [join(checkout, 'node_modules')];
            for (const group of ['packages', 'apps']) {
                const groupDir = join(checkout, group);
                const gs = lstatSync(groupDir, { throwIfNoEntry: false });
                if (!gs?.isDirectory()) continue;
                for (const pkg of readdirSync(groupDir).sort()) {
                    if (pkg.startsWith('.')) continue;
                    const pkgDir = join(groupDir, pkg);
                    const ps = lstatSync(pkgDir, { throwIfNoEntry: false });
                    if (ps?.isDirectory()) candidates.push(join(pkgDir, 'node_modules'));
                }
            }
            for (const nmDir of candidates) {
                const st = lstatSync(nmDir, { bigint: true, throwIfNoEntry: false });
                if (!st) continue;
                if (st.isSymbolicLink()) {
                    skipped.push('node_modules_symlink');
                    continue;
                }
                if (!st.isDirectory() || st.uid !== uid || st.dev !== coStat.dev || realpathSync(nmDir) !== nmDir) {
                    skipped.push('node_modules_unsafe');
                    continue;
                }
                const pkgJson = lstatSync(join(dirname(nmDir), 'package.json'), { throwIfNoEntry: false });
                if (!pkgJson?.isFile()) {
                    skipped.push('node_modules_missing_package_json');
                    continue;
                }
                const relFromCheckout = nmDir.slice(checkout.length + 1);
                if (options.isGitTracked) {
                    try {
                        if (await options.isGitTracked(relFromCheckout)) {
                            skipped.push('node_modules_git_tracked');
                            continue;
                        }
                    } catch {
                        skipped.push('node_modules_git_check_failed');
                        continue;
                    }
                }
                try {
                    unmounted(nmDir);
                    const entries: { path: string; stat: BigIntStats }[] = [];
                    const walkNm = (rel: string) => {
                        const full = rel ? join(nmDir, rel) : nmDir;
                        const s = lstatSync(full, { bigint: true });
                        requireSafe(s.dev === st.dev && s.uid === uid && entries.length < 400_000);
                        if (s.isDirectory()) {
                            for (const child of readdirSync(full)) {
                                requireSafe(child !== '.git');
                                walkNm(rel ? join(rel, child) : child);
                            }
                            if (rel) entries.push({ path: rel, stat: s });
                        } else if (s.isFile()) {
                            entries.push({ path: rel, stat: s });
                        } else if (s.isSymbolicLink()) {
                            checkSymlinkWithin(full, checkout);
                            entries.push({ path: rel, stat: s });
                        } else {
                            requireSafe(false);
                        }
                    };
                    walkNm('');
                    jobs.push(() => removePinnedEntries(nmDir, st, entries, true));
                } catch {
                    skipped.push('node_modules_external_symlink_or_unsafe');
                }
            }
        }
    }

    // 2. Temporary testloop-web-tasks-* and rebuildable caches inside archive/temporary
    const tempDir = join(archiveDir, 'temporary');
    const tempStat = lstatSync(tempDir, { bigint: true, throwIfNoEntry: false });
    if (tempStat?.isDirectory() && tempStat.uid === uid && tempStat.dev === rootStat.dev && realpathSync(tempDir) === tempDir) {
        for (const name of fixtureTempNames(tempDir)) {
            try {
                const job = removeFixtureTemp(join(tempDir, name));
                if (job) jobs.push(job);
            } catch {
                skipped.push('archive_fixture_unsafe');
            }
        }
        for (const name of cacheNames(tempDir)) {
            const p = join(tempDir, name);
            try {
                if (METRO_FILE_MAP_RE.test(name)) {
                    jobs.push(removal(p, '', name));
                } else {
                    const fp = archiveTree(p, undefined, true);
                    if (fp) jobs.push(removal(p, fp, name));
                }
            } catch {
                skipped.push('archive_cache_unsafe');
            }
        }
    }

    return { jobs, skipped };
}
