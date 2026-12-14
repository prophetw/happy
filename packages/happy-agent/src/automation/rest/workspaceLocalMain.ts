import { closeSync, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { WorkspaceDeliveryReceipt, WorkspaceLocalMain } from '@slopus/happy-wire';
import { hash } from '../journal';
import { privateDirectory } from './privateFs';
import { ApiError } from './schema';
import { holdsReviewCheckout, matchesCheckout, terminalTask, type TaskQueue, type Workspace } from './taskQueue';
import { checkoutAccessID, releaseWorkspaceLock, workspaceGit as git, workspaceLock } from './taskWorkspaces';
import { ensureTargetCommit, gitWorkspaces, integrationProof, remoteDeliveryRefs, type DeliveryTarget } from './workspaceDeliveryEvidence';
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

export type LocalDeliveryIntent = { directory:string; identity:string; base:string; commit:string };

/** Check the ref advertisement Git will actually use for this ordinary push.
 * Git's remote ref transaction detects subsequent races with that advertisement. */
async function pushLocalMain(queue:TaskQueue,policy:Target,directory:string,base:string,commit:string,fd:number,effect:typeof git) {
    const parent=join(queue.directory,'integration-tests');
    privateDirectory(parent,true);
    const hooks=mkdtempSync(join(parent,'push-'));
    try {
        writeFileSync(join(hooks,'expected'),`${policy.mainRef} ${commit} ${base}\n${policy.delivery.remoteURL}\n`,{mode:0o600});
        writeFileSync(join(hooks,'pre-push'),`#!/bin/sh
set -eu
{
    read -r ref tip base
    IFS= read -r url
} < "\${0%/*}/expected"
[ "$2" = "$url" ]
read -r source new target old
[ "$source" = "$ref" ] && [ "$new" = "$tip" ] && [ "$target" = "$ref" ] && [ "$old" = "$base" ] || exit 1
if read -r extra; then exit 1; fi
[ "$(git symbolic-ref HEAD)" = "$ref" ]
[ "$(git rev-parse --verify HEAD)" = "$tip" ]
[ -z "$(git status --porcelain=v1 --untracked-files=all --ignore-submodules=none)" ]
`,{mode:0o700});
        await effect(directory,['-c',`core.hooksPath=${hooks}`,'push','--porcelain','--no-follow-tags','--no-mirror','--recurse-submodules=no','--',
            policy.remote,`${policy.mainRef}:${policy.mainRef}`],fd);
    } finally { rmSync(hooks,{recursive:true,force:true}); }
}

/** Hold the same checkout lease used by ordinary launches across integration and
 * publication. Only an exact commit recorded by this operation may be locally ahead. */
export async function deliverFromLocalMain(queue:TaskQueue,w:Workspace,policy:Target,receipt:WorkspaceDeliveryReceipt,
    access:LocalMainAccess,attempt:LocalDeliveryIntent|undefined, actions:{
        validate:()=>Promise<void>;
        current:()=>void;
        test:(base:string,alreadyIntegrated:boolean)=>Promise<string>;
        record:(intent:LocalDeliveryIntent)=>void;
        observe:(value:WorkspaceLocalMain)=>void;
    }, effect=git, now=Date.now):Promise<string> {
    const value:WorkspaceLocalMain={state:'pending',relation:'unknown',reasons:[],observedAt:now()};
    const stop=(reason:string,code='WORKSPACE_DELIVERY_LOCAL_MAIN_BLOCKED'):never=>{
        value.reasons.push(reason);
        throw new ApiError(code,409);
    };
    const local=()=>git(w.root,['rev-parse','--verify',policy.mainRef+'^{commit}']);
    const inspect=async(tip:string)=>inspectCheckout(policy,w,tip).catch((e:Error)=>
        stop(knownReasons.has(e.message)?e.message:'checkout_identity_unconfirmed'));
    const first=await local().then(inspect).catch(e=>{
        if(!(e instanceof ApiError)||e.code!=='WORKSPACE_DELIVERY_LOCAL_MAIN_BLOCKED')value.reasons.push('local_ref_unconfirmed');
        actions.observe(value);
        throw new ApiError('WORKSPACE_DELIVERY_LOCAL_MAIN_BLOCKED',409);
    });
    const {directory,identity}=first;
    value.directory=directory;
    const authorized=()=>access.directory===directory && (!access.currentDirectory || access.currentDirectory()===directory);
    let fd:number|undefined;
    try {
        if (!authorized()) stop('local_fast_forward_not_authorized');
        fd=await workspaceLock(queue.directory,checkoutAccessID(directory));
        const readRemote=async()=>{
            // The main checkout may have per-worktree config. Bind its push URL
            // as well as the project root's live read URL.
            const urls=await Promise.all([
                git(directory,['remote','get-url','--all',policy.remote],fd),
                git(directory,['remote','get-url','--push','--all',policy.remote],fd),
            ]);
            if(urls.some(url=>url!==policy.delivery.remoteURL)) stop('remote_changed','WORKSPACE_DELIVERY_REMOTE_CHANGED');
            const tip=(await remoteDeliveryRefs({...policy,root:directory},[]))?.get(policy.mainRef);
            if(!tip) return stop('remote_unconfirmed','WORKSPACE_REMOTE_UNCONFIRMED');
            await ensureTargetCommit(directory,policy.remote,policy.mainRef,tip,fd!);
            return tip;
        };
        const sample=async(remote:string)=>{
            const tip=await local();
            const checked=await inspect(tip);
            if(checked.directory!==directory||checked.identity!==identity) stop('checkout_changed');
            Object.assign(value,await compareTips(directory,tip,remote),{
                localCommit:tip,checkoutHead:checked.checkoutHead,remoteCommit:remote,reasons:checked.reasons,
            });
            return tip;
        };
        const writable=async()=>{
            if (value.reasons.length) throw new ApiError('WORKSPACE_DELIVERY_LOCAL_MAIN_BLOCKED',409);
            if (occupied(queue,w,directory)) stop('checkout_task_in_use');
            if ((await git(directory,['ls-files','-v','-z'],fd)).split('\0').some(row=>/^[a-zS] /.test(row)))
                stop('index_visibility_unconfirmed');
        };
        const gate=async(expectedLocal:string,expectedRemote:string)=>{
            await actions.validate();
            const activity=await access.activity(directory,w).catch(()=>({confirmed:false,blockers:['activity_visibility_unconfirmed']}));
            if (!activity.confirmed || activity.blockers.length) {
                value.reasons=activity.blockers.slice(0,23);
                if(!activity.confirmed)value.reasons.push('activity_unconfirmed');
                throw new ApiError('WORKSPACE_DELIVERY_LOCAL_MAIN_BLOCKED',409);
            }
            const remote=await readRemote();
            const tip=await sample(remote);
            if (remote!==expectedRemote) stop('remote_changed','WORKSPACE_DELIVERY_TARGET_ADVANCED');
            if (tip!==expectedLocal) stop('checkout_changed');
            await writable();
            actions.current();
            if (!authorized()) stop('local_fast_forward_not_authorized');
        };
        const fastForward=async(from:string,to:string,remote:string)=>{
            await gate(from,remote);
            try {
                await effect(directory,['-c','merge.autostash=false','-c','submodule.recurse=false','merge','--ff-only','--no-autostash','--no-squash',
                    '--no-overwrite-ignore','--no-edit','--no-stat','--',to],fd);
            } catch { stop('fast_forward_unconfirmed'); }
            if(await sample(remote)!==to) stop('checkout_changed');
            await writable();
        };
        const remote=await readRemote();
        let tip=await sample(remote);
        if (await git(directory,['rev-parse','--is-shallow-repository'],fd)!=='false') stop('shallow_history');
        await writable();
        const proof=await remoteProof(directory,w,receipt,remote);
        value.remoteProof=proof;
        if (attempt && (attempt.directory!==directory || attempt.identity!==identity)) stop('checkout_changed');
        const recovered=attempt?.commit===tip ? attempt : undefined;
        if (value.localOnly && (!recovered || remote!==recovered.base)) {
            if(recovered && proof==='unconfirmed') value.reasons.push('local_integration_pending_push');
            stop(value.remoteOnly?'local_diverged':'local_ahead',recovered?'WORKSPACE_DELIVERY_TARGET_ADVANCED':undefined);
        }
        if (tip!==remote && !recovered) {
            value.previousLocal=tip;
            await fastForward(tip,remote,remote);
            tip=remote;
        }
        if (recovered) value.previousLocal=recovered.base;
        const alreadyIntegrated=proof!=='unconfirmed';
        if (recovered && !alreadyIntegrated && (receipt.integrationCommit!==recovered.commit
            || receipt.testedOn!==recovered.base || receipt.testExitCode!==0))
            throw new ApiError('WORKSPACE_DELIVERY_TEST_REQUIRED',409);
        const candidate = recovered && !alreadyIntegrated ? recovered.commit : await actions.test(remote,alreadyIntegrated);
        if (await integrationProof(directory,remote,candidate)!=='ancestor'
            || !alreadyIntegrated && await integrationProof(directory,receipt.head,candidate)!=='ancestor')
            throw new ApiError('WORKSPACE_DELIVERY_CANDIDATE_CHANGED',409);
        if (tip!==candidate) {
            // Persist before changing the real checkout so a lost local or
            // remote acknowledgement can resume with this exact commit.
            attempt={directory,identity,base:remote,commit:candidate};
            actions.record(attempt);
            await fastForward(tip,candidate,remote);
            value.previousLocal??=tip;
        }
        if (candidate!==remote) {
            await gate(candidate,remote);
            value.reasons=['local_integration_pending_push'];
            actions.observe({...value,observedAt:now()});
            try {
                await pushLocalMain(queue,policy,directory,remote,candidate,fd,effect);
            } catch (cause) {
                if (!(cause instanceof ApiError) || cause.code!=='WORKTREE_PREPARATION_UNCONFIRMED') throw cause;
                const observed=await readRemote();
                if (observed!==candidate) {
                    await sample(observed);
                    stop('local_integration_pending_push',observed===remote?'WORKSPACE_DELIVERY_PUSH_REJECTED':'WORKSPACE_DELIVERY_TARGET_ADVANCED');
                }
            }
        }
        const confirmed=await readRemote();
        const finalTip=await sample(confirmed);
        if(confirmed!==candidate || finalTip!==confirmed)
            stop(confirmed!==candidate?'remote_changed':'checkout_changed','WORKSPACE_DELIVERY_TARGET_ADVANCED');
        await writable();
        const confirmedProof=await remoteProof(directory,w,receipt,confirmed);
        if(confirmedProof==='unconfirmed') stop('remote_integration_unconfirmed','WORKSPACE_DELIVERY_MERGE_UNKNOWN');
        Object.assign(value,{state:value.previousLocal?'fast-forwarded':'current',remoteProof:confirmedProof});
        return confirmed;
    } finally {
        if (fd!==undefined) releaseWorkspaceLock(fd);
        if (attempt && value.localCommit===attempt.commit && value.remoteCommit===attempt.base && attempt.commit!==attempt.base
            && !value.reasons.includes('local_integration_pending_push'))
            value.reasons.push('local_integration_pending_push');
        value.observedAt=now();
        actions.observe(value);
    }
}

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
        if (fd!==undefined) releaseWorkspaceLock(fd);
        value.reasons=[...new Set(value.reasons)];
        value.observedAt=now();
        save(value);
    }
}
