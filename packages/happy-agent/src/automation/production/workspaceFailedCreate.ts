import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { hash } from '../journal';
import { canonicalBody } from '../rest/auth';
import { privateDirectory, privateRead } from '../rest/privateFs';
import type { Workspace } from '../rest/taskQueue';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const attempt = z.strictObject({ id:identifier, digest, previous:identifier.nullable(), titleDigest:digest.optional() });
const journal = z.object({ requestID:identifier, machineID:identifier, directory:z.string(), method:z.literal('tasks.create'),
    state:z.literal('failed'), sessionID:z.undefined().optional(), createAttempt:attempt });
const receipt = z.object({ operation:z.literal('create'), state:z.literal('failed'), sessionID:z.undefined().optional(),
    errorCode:z.enum(['SPAWN_NOT_STARTED','SPAWN_EXITED_BEFORE_SESSION_REQUEST']), createAttempt:attempt });

function privateFiles(directory:string) {
    try {
        privateDirectory(directory);
        const names=readdirSync(directory).filter(name=>/^[a-f0-9]{64}\.json$/.test(name));
        return names.length<=4096?names.map(name=>join(directory,name)):[];
    } catch { return []; }
}
function read(file:string) {
    try { return JSON.parse(privateRead(file,128*1024).toString('utf8')); }
    catch { return undefined; }
}

/** A failed creation with two matching durable receipts proves the directory
 * never acquired an execution session. A missing receipt is inconclusive. */
export function failedWorkspaceCreate(profile:string,machineID:string) {
    let failures:Map<string,string>|undefined;
    return (workspace:Workspace) => {
        if(workspace.sessionID) return;
        if(!failures) {
            failures=new Map();
            const receipts=new Set(privateFiles(join(profile,'automation-receipts',machineID)).flatMap(file=>{
                const value=receipt.safeParse(read(file));
                return value.success?[canonicalBody(value.data.createAttempt)]:[];
            }));
            const root=join(profile,'automation-worker');
            if(!existsSync(root))return;
            privateDirectory(root);
            const dirs=readdirSync(root,{withFileTypes:true});
            if(dirs.length>64 || !receipts.size)return;
            let remaining=8192;
            for(const directory of dirs.filter(d=>d.isDirectory()&&digest.safeParse(d.name).success)) {
                const files=privateFiles(join(root,directory.name));
                remaining-=files.length;
                if(remaining<0)break;
                for(const file of files) {
                    const value=journal.safeParse(read(file));
                    if(!value.success)continue;
                    const row=value.data;
                    if(row.machineID===machineID && basename(file)===hash(row.requestID)+'.json'
                        && receipts.has(canonicalBody(row.createAttempt))) failures.set(row.directory,row.requestID);
                }
            }
        }
        const requestID=failures.get(workspace.cwd);
        return requestID && hash(`${workspace.grantID}\n${requestID}`)===workspace.id ? requestID : undefined;
    };
}
