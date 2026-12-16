import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { ApiError } from './schema';
import { archiveTree } from './workspaceArchive';
import { terminalTask, type QueueTask } from './taskQueue';

const day = 86400000;
export function disposableAt(tasks: QueueTask[]) {
    if (!tasks.length || tasks.some(t => !terminalTask(t) || !t.finishedAt || t.sleepLease ||
        (t.state === 'completed' && (!t.reportDigest || t.reason === 'partial_success')))) return Infinity;
    return Math.max(...tasks.map(t => t.finishedAt! + (t.state === 'completed' ? 0 : day)));
}

function requireSafe(ok: unknown): asserts ok {
    if (!ok) throw new ApiError('WORKSPACE_ARCHIVE_CHANGED',409);
}

export function cacheNames(root: string) {
    if (!lstatSync(root,{throwIfNoEntry:false})) return [];
    requireSafe(realpathSync(root) === root && lstatSync(root).isDirectory());
    return readdirSync(root).filter(n => ['metro-cache','node-compile-cache','tsx-'+process.getuid!(),'v8-compile-cache-'+process.getuid!()].includes(n));
}

// Names alone do not authorize removal. Accept only the actual generated cache layouts.
function cacheEntry(path:string, dir:boolean) {
    if (!path) return dir;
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
