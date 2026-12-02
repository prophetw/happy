import { closeSync, lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { WorkspaceDeliveryReceipt, WorkspaceLocalMain } from '@slopus/happy-wire';
import { hash } from '../journal';
import { ApiError } from './schema';
import { holdsReviewCheckout, matchesCheckout, terminalTask, type TaskQueue, type Workspace } from './taskQueue';
import { checkoutAccessID, workspaceGit as git, workspaceLock } from './taskWorkspaces';
import { gitWorkspaces, integrationProof, remoteDeliveryRefs, type DeliveryTarget } from './workspaceDeliveryEvidence';
import { withTargetObjects } from './workspaceReclaimGit';
import type { Activity } from './workspaceProcessScan';

type Target = DeliveryTarget & { remote:string; delivery:{remoteURL:string} };
export type LocalMainAccess = { directory?:string; currentDirectory?:()=>string|undefined; activity:(directory:string, workspace:Workspace)=>Promise<Activity> };

function directoryID(path:string) {
    const s=lstatSync(path,{bigint:true});
    if (!s.isDirectory() || realpathSync(path)!==path || s.uid!==BigInt(process.getuid!())) throw Error('checkout_identity_unconfirmed');
    return [s.dev,s.ino].join(':');
}

async function inspectCheckout(policy:Target,w:Workspace,local:string) {
    const entries=(await gitWorkspaces(w.root))?.filter(entry=>'refs/heads/'+entry.branch===policy.mainRef);
    if (entries?.length!==1) throw Error(entries?.length===0?'main_not_checked_out':'checkout_identity_unconfirmed');
    const [{directory,head,locked}]=entries;
    const identity=directoryID(directory), gitDir=await git(directory,['rev-parse','--absolute-git-dir']);
    const checkoutHead=await git(directory,['rev-parse','--verify','HEAD']);
    if (head!==local || checkoutHead!==local || await git(directory,['symbolic-ref','HEAD'])!==policy.mainRef
        || await git(directory,['rev-parse','--show-toplevel'])!==directory
        || realpathSync(resolve(directory,await git(directory,['rev-parse','--git-common-dir'])))!==w.repository) throw Error('checkout_identity_unconfirmed');
    const reasons:string[]=[];
    if (locked) reasons.push('worktree_locked');
    const operations=['MERGE_HEAD','MERGE_AUTOSTASH','AUTO_MERGE','REBASE_HEAD','REVERT_HEAD','CHERRY_PICK_HEAD','BISECT_START','rebase-merge','rebase-apply','sequencer','HEAD.lock','index.lock'];
    if (operations.some(marker=>lstatSync(join(gitDir,marker),{throwIfNoEntry:false}))
        || [policy.mainRef+'.lock','packed-refs.lock','shallow.lock'].some(marker=>lstatSync(join(w.repository,marker),{throwIfNoEntry:false}))) reasons.push('git_operation_in_progress');
    if (await git(directory,['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none'])) reasons.push('checkout_dirty');
    return {directory,checkoutHead,identity:identity+':'+directoryID(gitDir),reasons};
}

function occupied(queue:TaskQueue,w:Workspace,directory:string) {
    const checkout=hash(directory),repo='repo:'+hash(w.repository);
    return queue.transaction(s=>{
        const workspaceIDs=new Set(s.workspaces.filter(other=>other.cwd===directory).map(other=>other.id));
        return s.tasks.some(t=>(!terminalTask(t)||holdsReviewCheckout(t)) && (
            t.workspaceID && workspaceIDs.has(t.workspaceID)
            || t.resources.some(r=>matchesCheckout(r.key,checkout)||r.mode==='exclusive'&&(r.key===repo||r.key==='machine'))));
    },true);
}

async function compareTips(graph:string,local:string,remote:string) {
    const counts=await git(graph,['rev-list','--left-right','--count',local+'...'+remote]);
    if (!/^\d+\s+\d+$/.test(counts)) throw Error('graph_unconfirmed');
    const [localOnly,remoteOnly]=counts.split(/\s+/).map(Number);
    const relation:WorkspaceLocalMain['relation']=localOnly ? remoteOnly?'diverged':'ahead' : remoteOnly?'behind':'equal';
    return {localOnly,remoteOnly,relation};
}

async function remoteProof(graph:string,w:Workspace,receipt:WorkspaceDeliveryReceipt,target:string) {
    const proof=await integrationProof(graph,receipt.head,target,w.baseCommit);
    if (proof==='ancestor' || proof==='exact-content') return proof;
    if (receipt.pullRequestMerge && await integrationProof(graph,receipt.pullRequestMerge,target)==='ancestor') return 'pull-request';
    return 'unconfirmed';
}

const knownReasons = new Set(['checkout_identity_unconfirmed','main_not_checked_out','checkout_changed','remote_changed','fast_forward_unconfirmed']);

/** The original delivery is already proven. This path has no send, push, release or checkout command. */
export async function reconcileLocalMain(queue:TaskQueue,w:Workspace,policy:Target,receipt:WorkspaceDeliveryReceipt,access:LocalMainAccess,
    authorize:()=>Promise<void>, current:()=>void, save:(value:WorkspaceLocalMain)=>void, now=Date.now) {
    const value:WorkspaceLocalMain={state:'pending',relation:'unknown',reasons:[],observedAt:now()};
    const readLocal=()=>git(w.root,['rev-parse','--verify',policy.mainRef+'^{commit}']);
    const readRemote=async()=>(await remoteDeliveryRefs(policy,[]))?.get(policy.mainRef);
    let fd:number|undefined;
    try {
        const projectIdentity=directoryID(w.root), repositoryIdentity=directoryID(w.repository);
        if (realpathSync(resolve(w.root,await git(w.root,['rev-parse','--git-common-dir'])))!==w.repository) throw Error('checkout_identity_unconfirmed');
        const sampledLocal=value.localCommit=await readLocal().catch(()=>undefined);
        if (!sampledLocal) value.reasons.push('local_ref_unconfirmed');
        const checkout=sampledLocal && await inspectCheckout(policy,w,sampledLocal).catch(e=>{
            value.reasons.push(knownReasons.has(e.message)?e.message:'checkout_identity_unconfirmed');
            return undefined;
        });
        if (checkout) {
            value.directory=checkout.directory;value.checkoutHead=checkout.checkoutHead;
            value.reasons.push(...checkout.reasons);
        }
        const remote=value.remoteCommit=await readRemote();
        if (!remote) {value.remoteProof='unconfirmed';value.reasons.push('remote_unconfirmed');return;}
        await withTargetObjects(policy,w.repository,queue.directory,{commit:remote,remoteURL:policy.delivery.remoteURL},async graph=>{
            value.remoteProof=await remoteProof(graph,w,receipt,remote);
            if (value.remoteProof==='unconfirmed') value.reasons.push('remote_integration_unconfirmed');
            if (!sampledLocal) return;
            let local=sampledLocal;
            if (await git(w.root,['rev-parse','--is-shallow-repository'])!=='false') {value.reasons.push('shallow_history');return;}
            Object.assign(value,await compareTips(graph,local,remote));
            if (await readLocal()!==local) throw Error('checkout_changed');
            if (await readRemote()!==remote) throw Error('remote_changed');
            if (value.relation==='equal' && checkout && value.remoteProof!=='unconfirmed') {
                const prior=receipt.localMain;
                value.state=prior?.state==='fast-forwarded' && prior.localCommit===local && prior.remoteCommit===remote?'fast-forwarded':'current';
                value.previousLocal=value.state==='fast-forwarded'?prior?.previousLocal:undefined;
                return;
            }
            if (value.localOnly) value.reasons.push(value.remoteOnly?'local_diverged':'local_ahead');
            if (value.relation!=='behind' || !checkout) return;
            if (access.directory!==checkout.directory) value.reasons.push('local_fast_forward_not_authorized');
            if (occupied(queue,w,checkout.directory)) value.reasons.push('checkout_task_in_use');
            if (value.reasons.length) return;
            // Ordinary users of this directory take shared access. Only the final local update needs exclusive access.
            fd=await workspaceLock(queue.directory,checkoutAccessID(checkout.directory));
            await authorize();
            const activity=await access.activity(checkout.directory,w).catch(()=>({confirmed:false,blockers:['activity_visibility_unconfirmed']}));
            value.reasons.push(...activity.blockers);
            if (!activity.confirmed) value.reasons.push('activity_unconfirmed');
            if (value.reasons.length) return;
            await authorize();
            if (await readRemote()!==remote) throw Error('remote_changed');
            const gatedLocal=await readLocal();
            const latest=await inspectCheckout(policy,w,gatedLocal);
            if (latest.directory!==checkout.directory || latest.identity!==checkout.identity || directoryID(w.root)!==projectIdentity
                || directoryID(w.repository)!==repositoryIdentity) throw Error('checkout_changed');
            value.reasons.push(...latest.reasons);
            if (gatedLocal!==local) {
                local=value.localCommit=gatedLocal;
                value.checkoutHead=latest.checkoutHead;
                const updated=await compareTips(graph,local,remote);
                Object.assign(value,updated);
                if (updated.relation==='equal') {value.state='current';return;}
                if (updated.localOnly) {value.reasons.push(updated.remoteOnly?'local_diverged':'local_ahead');return;}
            }
            if (occupied(queue,w,checkout.directory)) value.reasons.push('checkout_task_in_use');
            // Status may suppress tracked changes behind assume-unchanged or skip-worktree flags.
            if (!value.reasons.length && (await git(checkout.directory,['ls-files','-v','-z'])).split('\0').some(row=>/^[a-zS] /.test(row)))
                value.reasons.push('index_visibility_unconfirmed');
            if (value.reasons.length) return;
            if (graph!==w.root) await git(w.root,['fetch','--no-tags','--no-write-fetch-head','--refmap=','--',graph,remote],fd);
            if (await git(checkout.directory,['symbolic-ref','HEAD'])!==policy.mainRef || await readLocal()!==local) throw Error('checkout_changed');
            current();
            if (access.currentDirectory && access.currentDirectory()!==checkout.directory) {
                value.reasons.push('local_fast_forward_not_authorized');
                return;
            }
            save({...value,previousLocal:local,reasons:['fast_forward_in_progress'],observedAt:now()});
            try {
                await git(checkout.directory,['-c','merge.autostash=false','-c','submodule.recurse=false','merge','--ff-only','--no-autostash','--no-squash',
                    '--no-overwrite-ignore','--no-edit','--no-stat','--',remote],fd);
            } catch { throw Error('fast_forward_unconfirmed'); }
            const after=await readLocal();
            const checked=await inspectCheckout(policy,w,after);
            if (after!==remote || checked.checkoutHead!==remote || checked.directory!==checkout.directory || checked.identity!==checkout.identity)
                throw Error('checkout_changed');
            Object.assign(value,{state:'fast-forwarded',relation:'equal',localCommit:after,previousLocal:local,checkoutHead:checked.checkoutHead,
                localOnly:0,remoteOnly:0,reasons:checked.reasons});
            const finalRemote=await readRemote();
            if (finalRemote!==remote) {
                Object.assign(value,{state:'pending',relation:'unknown',remoteCommit:finalRemote,localOnly:undefined,remoteOnly:undefined,remoteProof:'unconfirmed'});
                value.reasons.push('remote_changed');
            }
        });
    } catch (e) {
        const reason=e instanceof ApiError ? e.code : e instanceof Error && knownReasons.has(e.message)?e.message:'local_state_unconfirmed';
        value.reasons.push(reason);
    } finally {
        if (fd!==undefined) closeSync(fd);
        value.reasons=[...new Set(value.reasons)];
        value.observedAt=now();
        save(value);
    }
}
