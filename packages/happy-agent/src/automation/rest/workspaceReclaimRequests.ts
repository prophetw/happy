import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { workspaceDiscardCreateSchema, workspaceDiscardTaskSchema, workspaceReclaimProgressSchema } from '@slopus/happy-wire';
import { MetadataStore } from './store';

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const scheduledDiscardSchema = z.strictObject({
    workspaceID: hex, projectID: z.string(), ownerID: z.string(),
    operationID: identifier, binding: hex, requestedAt: z.number().int().nonnegative(),
    reason: z.string().max(128).optional(),
    task: workspaceDiscardTaskSchema.optional(),
    create: workspaceDiscardCreateSchema.optional(),
});
export type ScheduledDiscard = z.infer<typeof scheduledDiscardSchema>;
const requestSchema = z.strictObject({
    workspaceID: hex, binding: hex, policy: hex, projectID: z.string(), ownerID: z.string(),
    progress: workspaceReclaimProgressSchema,
    nextAt: z.number().int(), attempts: z.number().int(),
});
export type ReclaimRequest = z.infer<typeof requestSchema>;

function store(directory:string, create=false, history=false, automatic=false) {
    // The previous Owner must never interpret an automatic intent as manual permission to archive unmerged work.
    const prefix=automatic?'automatic':'requested';
    const path=join(directory,history?prefix+'-reclaim-history':prefix+'-reclaims');
    return create || existsSync(path) ? new MetadataStore(path,32*1024,create) : undefined;
}
export function readReclaimRequest(directory:string,workspaceID:string,automatic?:boolean):ReclaimRequest|undefined {
    if (automatic===undefined) return readReclaimRequest(directory,workspaceID,false) ?? readReclaimRequest(directory,workspaceID,true);
    const raw=store(directory,false,true,automatic)?.get(workspaceID) ?? store(directory,false,false,automatic)?.get(workspaceID);
    return raw ? requestSchema.parse(raw) : undefined;
}
export function saveReclaimRequest(directory:string,request:ReclaimRequest,automatic=false) {
    const pending=store(directory,true,false,automatic)!;
    const entry=requestSchema.parse(request);
    if (entry.progress.state!=='released') { pending.set(entry.workspaceID,entry);return; }
    const history=store(directory,true,true,automatic)!;
    history.set(entry.workspaceID,entry);
    if (requestSchema.parse(history.get(entry.workspaceID)).progress.state==='released') pending.delete(entry.workspaceID);
}
/** Keep the original blocked receipt without leaving a background job due. */
export function retainReclaimRequestsAfterDiscard(directory:string,workspaceID:string) {
    for(const automatic of [false,true]) {
        const pending=store(directory,false,false,automatic),raw=pending?.get(workspaceID);
        if(!raw) continue;
        const request=requestSchema.parse(raw);
        if(!['attention','waiting'].includes(request.progress.state)) continue;
        store(directory,true,true,automatic)!.set(workspaceID,request);
        pending!.delete(workspaceID);
    }
}
function wakeStore(directory:string,create=false) {
    const path=join(directory,'workspace-closeout-wake');
    return create || existsSync(path) ? new MetadataStore(path,8192,create) : undefined;
}
export function wakeWorkspaceReclaim(directory:string,workspaceID:string) {
    wakeStore(directory,true)!.set(workspaceID,Date.now());
}
export function workspaceReclaimWoken(directory:string,workspaceID:string,since:number) {
    return (wakeStore(directory)?.get<number>(workspaceID) ?? 0) > since;
}
export function dueRequestedReclaims(directory:string,now:number,automatic=false) {
    return (store(directory,false,false,automatic)?.list<unknown>('')??[]).map(value=>requestSchema.parse(value))
        .filter(r=>(r.nextAt<=now || automatic&&workspaceReclaimWoken(directory,r.workspaceID,r.progress.updatedAt))
            && readReclaimRequest(directory,r.workspaceID,automatic)?.progress.state!=='released');
}
export function reclaimRequestFenced(directory:string,workspaceID:string) {
    const manual=readReclaimRequest(directory,workspaceID,false);
    if (manual && !['released','attention'].includes(manual.progress.state)) return true;
    const automatic=readReclaimRequest(directory,workspaceID,true);
    return automatic?.progress.state==='archiving';
}
function scheduledDiscardStore(directory: string, create = false) {
    const path = join(directory, 'workspace-scheduled-discards');
    return create || existsSync(path) ? new MetadataStore(path, 32 * 1024, create) : undefined;
}
export function readScheduledDiscard(directory: string, workspaceID: string): ScheduledDiscard | undefined {
    const raw = scheduledDiscardStore(directory, false)?.get(workspaceID);
    return raw ? scheduledDiscardSchema.parse(raw) : undefined;
}
export function saveScheduledDiscard(directory: string, entry: ScheduledDiscard) {
    scheduledDiscardStore(directory, true)!.set(entry.workspaceID, scheduledDiscardSchema.parse(entry));
}
export function deleteScheduledDiscard(directory: string, workspaceID: string) {
    scheduledDiscardStore(directory, false)?.delete(workspaceID);
}
export function listScheduledDiscards(directory: string, projectID?: string): ScheduledDiscard[] {
    const list = (scheduledDiscardStore(directory, false)?.list<unknown>('') ?? []).map(v => scheduledDiscardSchema.parse(v));
    return projectID ? list.filter(v => v.projectID === projectID) : list;
}
