import { cacheNames, disposableAt, fixtureTempNames, prepareArchiveDerivedCleanup, removal, removeFixtureTemp, verifiedArchive } from './workspaceDerived';
import { deliverFromLocalMain, reconcileLocalMain, type LocalDeliveryIntent, type LocalMainAccess } from './workspaceLocalMain';
import { workspaceBinding } from './workspaceCloseout';
import { closeSync, constants, rmSync, existsSync, fsyncSync, fstatSync, lstatSync, openSync, opendirSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { type WorkspaceAdmission, type WorkspaceCardAction, type WorkspaceDiscardCreate, workspaceDiscardCreateSchema, workspacePlanSchema, workspaceDiscardTaskSchema, workspaceDispositionSchema, workspaceOperationSchema, workspaceDeliveryReceiptSchema, workspaceReclaimProgressSchema, type WorkspaceItem, type WorkspaceDiscardTask, type WorkspaceDelivery, type WorkspaceDeliveryRequest, type WorkspaceDeliveryReceipt, type WorkspaceReclaimGuidance, type WorkspaceReclaimProgress, type WorkspaceReleaseKind } from '@slopus/happy-wire';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import { ApiError } from './schema';
import { MetadataStore } from './store';
import { privateDirectory, privateRead } from './privateFs';
import { TaskQueue, matchesCheckout, terminalTask, holdsReviewCheckout, type Workspace, type QueueTask, type ColdQueueLookup } from './taskQueue';
import { releaseWorkspaceLock, workspaceGit, workspaceLock } from './taskWorkspaces';
import { checkoutEvidence, testIntegratedCandidate, gitWorkspaces, integrationProof, remoteDeliveryRefs, ensureTargetCommit, type GitWorkspace } from './workspaceDeliveryEvidence';
import { githubDelivery, githubDeliveryPolicySchema, githubRemoteMatches } from './workspaceGithubDelivery';
import { recoverWorkspaceIdentity } from './workspaceIdentity';
import { readHostProcess, retirementProcessProof, type LinuxProcessIdentity } from './sessionProcessProofs';
import { getWin32BootIDSync, isWin32HostOrTest } from './win32Process';
import { scanWorkspaceProcesses, type Activity, type ProcessScope } from './workspaceProcessScan';
import { reclaimDueNow, reclaimRecord, rememberReclaimCreation, saveReclaimStatus, type ReclaimStatus } from './workspaceReclaimState';
import { proveReclaimTarget, readReclaimTarget, type ReclaimTarget } from './workspaceReclaimGit';
import { archiveMove, archiveTree, withArchiveIndexFence, withWorkspaceIndexFence } from './workspaceArchive';
import { deleteScheduledDiscard, dueRequestedReclaims, listScheduledDiscards, readReclaimRequest, readScheduledDiscard, retainReclaimRequestsAfterDiscard, saveReclaimRequest, saveScheduledDiscard, wakeWorkspaceReclaim, workspaceReclaimWoken, type ReclaimRequest, type ScheduledDiscard } from './workspaceReclaimRequests';
import { requestWorkspaceIdleClose, workspaceIdleEvidence } from './workspaceIdleProof';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), digest = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40,64}$/);
const absolute = z.string().max(4096).refine(s => isAbsolute(s) && resolve(s) === s && !/[\x00-\x1f]/.test(s));
export const workspacePolicySchema = z.object({ version: z.literal(1), id, machineID: id, grantID: id, projectID: id,
    root: absolute, mainRef: z.string().regex(/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9_./-]{0,240}$/)
        .refine(ref=>!ref.includes('..') && !ref.includes('//') && !ref.split('/').some(part=>part.startsWith('.')||part.endsWith('.lock')) && !/[./]$/.test(ref)),
    remote: id.optional(), reclaimRemoteURL:z.string().min(1).max(4096).optional(), allowHttpWithLocalMain:z.literal(true).optional(), delivery: z.object({
        automatic:z.literal(true).optional(), strategy:z.enum(['direct','pr']), remoteURL:z.string().min(1).max(4096).regex(/^[^\x00-\x1f]+$/),
        github:githubDeliveryPolicySchema.optional(),
        test:z.array(z.string().min(1).max(4096).regex(/^[^\x00-\x1f]+$/)).min(1).max(32),
    }).strict().refine(p=>!p.github||p.strategy==='pr'&&githubRemoteMatches(p.remoteURL,p.github.repository)).optional(), inventoryDirectories: z.array(absolute).max(20).optional(),
    protectedDirectories: z.array(absolute).max(100).default([]), allowApply: z.boolean().default(false),
    archiveRetentionDays:z.number().int().min(1).max(3650).optional(),
    automaticRetirementArchive: absolute.optional(), allowArchive: z.boolean().default(false), allowDiscard: z.boolean().default(false),
}).strict().refine(p=>!p.delivery||!!p.remote,'A delivery policy requires an explicit remote');
export type WorkspacePolicy = z.input<typeof workspacePolicySchema>;
export type { Activity } from './workspaceProcessScan';
export type ActivityProbe = (workspace: Workspace, tasks: Pick<QueueTask,'processID'|'sessionID'>[], archive?:string,unbound?:boolean) => Promise<Activity>;
const inside = (path: string, parent: string) => path === parent || path.startsWith(parent + '/');
const overlaps = (a: string, b: string) => inside(a,b) || inside(b,a);
const fingerprint = (value: unknown) => hash(canonicalBody(value));
function error(code: string): never { throw new ApiError(code,409); }

function hasSleepingSession(happyHome: string, sessionID: string): 'sleeping' | 'none' | 'unconfirmed' {
    const file = join(happyHome, 'sessions.json.sleep', `${hash(sessionID)}.json`);
    if (!lstatSync(file, { throwIfNoEntry: false })) return 'none';
    try {
        const parsed = JSON.parse(privateRead(file, 256 * 1024).toString('utf8')) as { id?: unknown; session?: { codexSleep?: unknown } };
        if (!parsed || typeof parsed !== 'object' || (parsed.id !== undefined && parsed.id !== sessionID)) return 'unconfirmed';
        return parsed.session?.codexSleep ? 'sleeping' : 'none';
    } catch {
        return 'unconfirmed';
    }
}

function hasProtectedIgnoredArtifact(entries: readonly string[]): boolean {
    for (const raw of entries) {
        const cleaned = raw.replace(/\/+$/, '');
        if (!cleaned) continue;
        const segments = cleaned.split('/');
        for (const segment of segments) {
            if (segment === '.secrets' || segment === '.e2e-artifacts' || segment === '.doc-work') return true;
        }
        const name = segments.at(-1) ?? '';
        if (name === '.env' || (name.startsWith('.env.') && !['.env.example', '.env.sample', '.env.template'].includes(name))) {
            return true;
        }
    }
    return false;
}

/** Cold, local operator probe. An unreadable process/namespace is uncertainty, not absence.
 * No argv, environment, process name or unrelated task data is returned to callers.
 */
export async function linuxWorkspaceActivity(workspace:Workspace,tasks:Pick<QueueTask,'processID'|'sessionID'>[],queueDirectory?:string,machineID?:string,
    scan: (cwd: string, scope: ProcessScope) => Promise<Activity> = scanWorkspaceProcesses, unbound=false, happyHome?:string):Promise<Activity> {
    if (process.platform !== 'linux' && !isWin32HostOrTest()) return { confirmed: false, blockers: ['activity_platform_unconfirmed'], fingerprint: '' };
    try {
        const knownPids=new Set<number>(), groups=new Set<number>();
        const boot = isWin32HostOrTest() ? getWin32BootIDSync() : readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
        if (!boot) return { confirmed: false, blockers: ['activity_visibility_unconfirmed'], fingerprint: '' };
        const sessions=new Set([...tasks.map(t=>t.sessionID),...(workspace.sessionID?[workspace.sessionID]:[])]);
        let sleeping = false;
        for(const sessionID of sessions) {
            if (happyHome) {
                const sleepState = hasSleepingSession(happyHome, sessionID);
                if (sleepState === 'unconfirmed') return { confirmed: false, blockers: ['activity_visibility_unconfirmed'], fingerprint: '' };
                if (sleepState === 'sleeping') sleeping = true;
            }
            const proof: LinuxProcessIdentity | null = queueDirectory&&machineID?retirementProcessProof(join(queueDirectory,'session-process-proofs'),machineID,sessionID,workspace,boot):null;
            if(!proof)return {confirmed:false,blockers:['session_mapping_unconfirmed'],fingerprint:''};
            // A ledger PID and a group number can both be reused. Workspace
            // paths, file descriptors and session arguments are scanned independently.
            if(proof.bootID!==boot)continue;
            const live=readHostProcess(proof.pid, workspace.cwd);
            if(live?.bootID===boot&&live.startTicks===proof.startTicks) {
                knownPids.add(proof.pid);
            }
            // With a missing leader, members of its old group can still exist.
            // A reused leader number can no longer name that old group.
            if(proof.processGroup===proof.pid && !(live && live.startTicks!==proof.startTicks))
                groups.add(proof.processGroup!);
        }
        // A confirmed failed spawn has no session ID. Still check every path
        // and use the workspace ID as an additional process argument token.
        if(!sessions.size&&unbound)sessions.add(workspace.id);
        if(!sessions.size)return {confirmed:false,blockers:['session_mapping_unconfirmed'],fingerprint:''};
        const result = await scan(workspace.cwd, { pids: [...knownPids], groups: [...groups], sessions: [...sessions] });
        if (!sleeping) return result;
        const blockers = [...new Set([...result.blockers, 'sleeping_session'])].sort();
        return { ...result, blockers };
    } catch { return { confirmed: false, blockers: ['activity_visibility_unconfirmed'], fingerprint: '' }; }
}

const dispositionSchema = workspaceDispositionSchema.extend({ retainedRef: z.string().max(256), source: z.string().min(1).max(200) });
const operationSchema = workspaceOperationSchema;
const purgeSchema = z.strictObject({
    operationID:id, tasks:digest, git:digest, gitDirectory:absolute, admin:z.string(), temporary:z.string().optional(),
    head:commit, branch:z.string(), registry:z.string(), source:workspaceReclaimProgressSchema.shape.source.unwrap(),
    preserveBranch:z.boolean().optional(), releaseKind:z.enum(['merged','branch-retained','no-change']).optional(),
});
type PermanentReclaim = z.infer<typeof purgeSchema>;
const discardSchema = z.strictObject({
    operationID:id, tasks:digest, git:digest,
    gitDirectory:absolute.optional(), admin:z.string().optional(),
    temporary:z.string().optional(), head:commit, branch:z.string(),
    registry:z.string().optional(), checkout:z.string().optional(),
    absent:z.boolean().optional(), deleteBranch:z.boolean().optional(),
    task:workspaceDiscardTaskSchema.optional(), create:workspaceDiscardCreateSchema.optional(),
});
type DiscardIntent = z.infer<typeof discardSchema>;

const recordSchema = z.object({ version: z.literal(1), binding: digest, revision: z.number().int().nonnegative(),
    purge:purgeSchema.optional(), discard:discardSchema.optional(), disposition: dispositionSchema.optional(), operations: z.array(operationSchema).max(16), checkedAt: z.number().optional(),
}).strict();
type Record = z.infer<typeof recordSchema>;
const deliveryIntentSchema=z.object({
    scope:digest, policy:digest, ownerID:id, requestID:id, evidence:z.string().max(16000).optional(),
    receipt:workspaceDeliveryReceiptSchema, previousPushedHead:commit.optional(),
    direct:z.strictObject({directory:absolute,identity:z.string().max(160),base:commit,commit}).optional(),
}).strict();
type DeliveryIntent=z.infer<typeof deliveryIntentSchema>;
const planSchema = workspacePlanSchema;
export type WorkspacePlan = z.infer<typeof planSchema>;
type Snapshot = { workspace: Workspace; tasks: QueueTask[]; related: QueueTask[]; others: Workspace[]; cancellations: { requestID: string; sessionID: string; sendRequestID?: string }[] };
const gitArchiveMaterialSchema=z.object({digest,commits:z.array(commit).max(64)}).strict();
type GitArchiveMaterial=z.infer<typeof gitArchiveMaterialSchema>;
type GitMaterial=GitArchiveMaterial&{bytes:Buffer};
type GitState = { fetched?:GitMaterial; reflog?:GitMaterial; head: string; branch: string; mainCommit: string; remoteCommit?: string; dirty: boolean; ignored: boolean; ignoredEntries: string[];
    registry: string; identity: string; digest: string; checkout:string };

/** One owner-authoritative lifecycle record per workspace, with bounded operation receipts.
 * A remote delivery requires a separate durable Owner authorization for an exact candidate.
 */
export class WorkspaceLifecycle {
    readonly policy: z.infer<typeof workspacePolicySchema>;
    private readonly policyHash: string;
    private readonly activity: ActivityProbe;
    constructor(readonly queue: TaskQueue, policy: WorkspacePolicy,
        activity?: ActivityProbe, private now = Date.now,
        private git = workspaceGit, private authorize: () => void | Promise<void> = () => {}, private authorizationCurrent: () => void = () => {},
        private archiveActivity?: ActivityProbe, private failedCreate?: (w:Workspace)=>string|undefined, private enrolledGrant = false, private verifyAdmission?: (workspace:Workspace)=>Promise<void>, private localMain:LocalMainAccess = {
            activity:directory=>scanWorkspaceProcesses(directory,{pids:[],groups:[],sessions:[]}),
        }, private lifecycleOptions: {
            allProjectGrants?: boolean; ownerSelfServiceDiscard?: boolean;
            deliveryPolicy?: WorkspacePolicy; legacyDeliveryReclaimPin?: string;
        } = {}) {
        this.policy = workspacePolicySchema.parse(policy); this.policyHash = fingerprint(this.policy);
        this.activity=activity??((w,t)=>linuxWorkspaceActivity(w,t,queue.directory,this.policy.machineID));
        if (queue.access.machineID !== this.policy.machineID) error('WORKSPACE_MACHINE_MISMATCH');
    }
    private grantMatches(w: { grantID: string }) {
        return Boolean(this.lifecycleOptions.allProjectGrants) || w.grantID === this.policy.grantID;
    }
    private discardAllowed() {
        return this.policy.allowApply && (this.policy.allowDiscard || Boolean(this.lifecycleOptions.ownerSelfServiceDiscard));
    }
    private isDedicatedBranch(w: Workspace, branch: string | undefined) {
        return Boolean(branch && branch === `dot-task/${w.id}` && `refs/heads/${branch}` !== this.policy.mainRef);
    }
    private verifiableLegacyOwnership(w: Workspace): boolean {
        if (w.managedBy) return false;
        try {
            absolute.parse(this.queue.directory);
            privateDirectory(this.queue.directory);
            if (realpathSync(this.queue.directory) !== this.queue.directory) return false;
            if (w.cwd !== join(this.queue.directory, 'worktrees', w.id)) return false;
            if (w.temporaryDirectory !== join(this.queue.directory, 'temporary', w.id)) return false;
            if (w.projectID !== this.policy.projectID || w.root !== this.policy.root) return false;
            if (!w.branch || !w.baseCommit || w.repository === w.root || w.stage !== 'ready') return false;
            if (realpathSync(w.root) !== w.root || realpathSync(w.repository) !== w.repository) return false;
            if (overlaps(w.cwd, w.root) || overlaps(w.cwd, w.repository) || inside(realpathSync(process.cwd()), w.cwd)
                || this.policy.protectedDirectories.some(p => overlaps(w.cwd, existsSync(p) ? realpathSync(p) : p))) return false;
            if (existsSync(w.cwd)) {
                const st = lstatSync(w.cwd);
                if (!st.isDirectory() || st.uid !== process.getuid!() || realpathSync(w.cwd) !== w.cwd) return false;
            }
            return true;
        } catch { return false; }
    }
    /** Auto-verify and durably backfill ownership on verifiable legacy dedicated worktrees. */
    private ensureManagedBy(w: Workspace): Workspace {
        if (w.managedBy) {
            if (w.managedBy.machineID !== this.policy.machineID || w.managedBy.uid !== process.getuid!()) error('WORKSPACE_OWNER_MISMATCH');
            return w;
        }
        if (!this.lifecycleOptions.ownerSelfServiceDiscard || !this.verifiableLegacyOwnership(w)) error('WORKSPACE_OWNER_UNCONFIRMED');
        const managedBy = { machineID: this.policy.machineID, uid: process.getuid!() };
        if (this.queue.access.readOnly) return { ...w, managedBy };
        const oldBinding = this.binding(w);
        const existingRecord = this.store()?.get<unknown>(`workspace:${w.id}`);
        const updated = this.queue.transaction((q,cold) => {
            const hot = q.workspaces.find(x => x.id === w.id);
            const current = hot ?? cold?.workspace(w.id);
            if (!current || this.binding(current) !== oldBinding) error('WORKSPACE_REVISION_CHANGED');
            current.managedBy = managedBy;
            if (!hot) cold!.saveWorkspace(current);
            return current;
        });
        if (existingRecord !== null && existingRecord !== undefined) {
            const parsed = recordSchema.parse(existingRecord);
            if (parsed.binding === oldBinding) {
                parsed.binding = this.binding(updated);
                this.write(updated, parsed);
            }
        }
        return updated;
    }
    private async authorizeCloseout(w: Workspace) {
        await this.authorize();
        if (w.closeoutHeld || w.execution.closeout === 'keep' && !w.admission) error('WORKSPACE_RETAINED');
        if (w.admission) {
            if (!this.verifyAdmission) error('WORKSPACE_AUTHORIZATION_CHANGED');
            await this.verifyAdmission(w);
        }
    }
    private snapshot(workspaceID: string): Snapshot {
        digest.parse(workspaceID);
        return this.queue.transaction((s, cold) => this.snapshotFor(s, workspaceID, false, cold), true);
    }
    private isCompletedEnclosingLegacy(
        s: { tasks: QueueTask[] },
        other: Workspace,
        cold?: { tasksForSession(sessionID: string): QueueTask[] },
    ): boolean {
        // A completed legacy inspection of an enclosing parent directory of the queue
        // (e.g. ~/.local/state) is not an active lease on every child worktree.
        // Never exempt peers inside or equal to the managed queue directory.
        if (other.execution.mode !== 'legacy' || other.root !== other.cwd || other.cwd === this.queue.directory
            || !inside(this.queue.directory, other.cwd) || other.stage !== 'ready' || other.closeoutHeld) return false;
        const linked = [
            ...s.tasks.filter(t => t.workspaceID === other.id || (other.sessionID && t.sessionID === other.sessionID)),
            ...(cold && other.sessionID ? cold.tasksForSession(other.sessionID) : []),
        ];
        return linked.length > 0 && linked.every(t => terminalTask(t) && Boolean(t.finishedAt) && !t.sleepLease && !holdsReviewCheckout(t));
    }
    private snapshotFor(s:{workspaces:Workspace[];tasks:QueueTask[];cancellations?:{requestID:string;grantID:string;sessionID:string;sendRequestID?:string}[]},workspaceID:string, automatic = false, cold?: ColdQueueLookup):Snapshot {
            const hot = s.workspaces.find(w=>w.id===workspaceID);
            // Only look up the requested archived checkout. Never enumerate the cold ledger on patrol.
            const archived = !hot && this.lifecycleOptions.ownerSelfServiceDiscard ? cold?.workspace(workspaceID) : undefined;
            const w = hot ?? (archived?.execution.mode==='read-only' && archived.branch ? archived : undefined);
            if (!w || !this.grantMatches(w) || w.projectID!==this.policy.projectID || w.root!==this.policy.root) error('WORKSPACE_SCOPE_DENIED');
            const tasks = s.tasks.filter(t=>t.workspaceID===workspaceID&&t.grantID===w.grantID);
            if (w.execution.mode==='read-only' && w.sessionID && cold) {
                for (const t of cold.tasksForSession(w.sessionID)) {
                    if (t.workspaceID===w.id && t.grantID===w.grantID && !tasks.some(row=>row.id===t.id)) tasks.push(t);
                }
                tasks.sort((a,b)=>a.order-b.order);
            }
            return { workspace: w, tasks,
                related: s.tasks.filter(t=>(!terminalTask(t) || holdsReviewCheckout(t)) && (t.sessionID===w!.sessionID || t.resources.some(r=>matchesCheckout(r.key,hash(w!.cwd))
                    || r.mode==='exclusive'&&(r.key==='machine'||r.key===`repo:${hash(w!.repository)}`)))),
                others: s.workspaces.filter(other=>other.id!==workspaceID && other.retirement?.phase!=='retired'
                    && overlaps(other.cwd,w!.cwd) && !this.isCompletedEnclosingLegacy(s, other, cold)
                    && (other.execution.candidate?.kind !== 'checkout' || automatic
                        && !s.tasks.some(task => task.workspaceID===other.id && terminalTask(task)))),
                cancellations: (s.cancellations ?? []).filter(c => c.grantID === w.grantID && c.sessionID === w.sessionID) };
    }
    private binding(w: Workspace) { return workspaceBinding(w); }
    private store(create = false) {
        const directory = join(this.queue.directory,'workspace-lifecycle');
        if (!create && !lstatSync(directory,{throwIfNoEntry:false})) return null;
        return new MetadataStore(directory,128*1024,create);
    }
    private read(w: Workspace): Record {
        const raw = this.store()?.get<unknown>(`workspace:${w.id}`);
        const present=lstatSync(join(this.queue.directory,'workspace-lifecycle',hash(`workspace:${w.id}`)+'.json'),{throwIfNoEntry:false});
        const value = present || raw!==null&&raw!==undefined ? recordSchema.parse(raw) : { version:1 as const, binding:this.binding(w),revision:0,operations:[] };
        if (value.binding!==this.binding(w)) error('WORKSPACE_METADATA_CHANGED');
        return value;
    }
    private write(w: Workspace, record: Record) { this.store(true)!.set(`workspace:${w.id}`,recordSchema.parse(record)); }
    private receipt(record: Record, operationID: string, fp: string) {
        const previous = record.operations.find(op=>op.id===operationID);
        if (previous && previous.fingerprint!==fp) error('WORKSPACE_OPERATION_CONFLICT');
        return previous;
    }
    private add(record: Record, operation: z.infer<typeof operationSchema>) {
        if (record.operations.length>=16) error('WORKSPACE_OPERATION_LIMIT');
        record.operations.push(operation); record.checkedAt=this.now();
    }
    private ownership(w: Workspace, legacy = false, checkTemporary = true) {
        absolute.parse(this.queue.directory);
        privateDirectory(this.queue.directory);
        if (realpathSync(this.queue.directory)!==this.queue.directory || w.cwd!==join(this.queue.directory,'worktrees',w.id)
            || !w.branch || !w.baseCommit || w.repository===w.root || w.stage!=='ready') error('WORKTREE_NOT_MANAGED');
        if (!legacy && !w.managedBy && !(this.lifecycleOptions.ownerSelfServiceDiscard && this.verifiableLegacyOwnership(w))) error('WORKSPACE_OWNER_UNCONFIRMED');
        if (w.managedBy && (w.managedBy.machineID!==this.policy.machineID || w.managedBy.uid!==process.getuid!())) error('WORKSPACE_OWNER_MISMATCH');
        if (realpathSync(w.root)!==w.root || realpathSync(w.repository)!==w.repository) error('WORKSPACE_PATH_CHANGED');
        if (overlaps(w.cwd,w.root) || overlaps(w.cwd,w.repository) || inside(realpathSync(process.cwd()),w.cwd)
            || this.policy.protectedDirectories.some(p=>overlaps(w.cwd,existsSync(p)?realpathSync(p):p))) error('WORKSPACE_PROTECTED_DIRECTORY');
        if (w.temporaryDirectory!==join(this.queue.directory,'temporary',w.id)) error('WORKSPACE_TEMP_BINDING_CHANGED');
        if (existsSync(w.temporaryDirectory)) {
            privateDirectory(w.temporaryDirectory);
            if (checkTemporary && readdirSync(w.temporaryDirectory).length) error('WORKSPACE_TEMPORARY_ARTIFACTS');
        }
    }
    private async registry(w: Workspace) {
        const common = realpathSync(resolve(w.root,await this.git(w.root,['rev-parse','--git-common-dir'])));
        if (common!==w.repository || realpathSync(join(common,'objects'))!==join(common,'objects')
            ||lstatSync(join(common,'objects','info','alternates'),{throwIfNoEntry:false})) error('WORKSPACE_OBJECT_STORE_UNCONFIRMED');
        return this.git(w.root,['worktree','list','--porcelain']);
    }
    private entry(registry: string, cwd: string) {
        const entries=registry.split('\n\n').filter(block=>block.split('\n')[0]===`worktree ${cwd}`);
        if(entries.length>1)error('WORKSPACE_REGISTRY_CHANGED');return entries[0];
    }
    private readGitArchiveFile(path:string) {
        const before=lstatSync(path,{throwIfNoEntry:false,bigint:true});
        if(!before)return;
        if(!before.isFile()||before.uid!==BigInt(process.getuid!())||before.nlink!==1n||before.size>65536n||realpathSync(path)!==path)
            error('WORKSPACE_GITDIR_ARTIFACTS');
        const fd=openSync(path,constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_RDONLY);
        let bytes:Buffer;
        try {
            const matches=(s:typeof before)=>s.dev===before.dev&&s.ino===before.ino&&s.size===before.size&&s.ctimeNs===before.ctimeNs;
            if(!matches(fstatSync(fd,{bigint:true})))error('WORKSPACE_GITDIR_ARTIFACTS');
            bytes=Buffer.alloc(Number(before.size)+1);
            let total=0,n:number;
            while(total<bytes.length&&(n=readSync(fd,bytes,total,bytes.length-total,null))>0)total+=n;
            if(total!==Number(before.size)||!matches(fstatSync(fd,{bigint:true}))||!matches(lstatSync(path,{bigint:true})))
                error('WORKSPACE_GITDIR_ARTIFACTS');
            return bytes.subarray(0,total);
        }finally{closeSync(fd);}
    }

    private async fetchedHistory(cwd:string,gitdir:string) {
        const bytes=this.readGitArchiveFile(join(gitdir,'FETCH_HEAD'));
        if(!bytes)return;
        const hashes=new Set<string>();
        for(const line of bytes.toString('latin1').split('\n')){
            if(!line)continue;
            const parsed=/^([a-f0-9]{40}|[a-f0-9]{64})\t(?:not-for-merge)?\t[^\x00\r]+$/.exec(line);
            if(!parsed)error('WORKSPACE_GITDIR_ARTIFACTS');
            hashes.add(parsed[1]);
        }
        if(hashes.size>32)error('WORKSPACE_GITDIR_ARTIFACTS');
        const commits=[...hashes];
        for(const oid of commits){
            const kind=await this.git(cwd,['cat-file','-t',oid]).catch(()=>undefined);
            if(kind!=='commit')error('WORKSPACE_GITDIR_ONLY_RESULTS');
        }
        // Only shared refs count. Worktree-local refs disappear during retirement.
        if(commits.length&&await this.git(cwd,['rev-list','--max-count=1',...commits,'--not','--branches','--tags','--remotes']))
            error('WORKSPACE_GITDIR_ONLY_RESULTS');
        return {commits,digest:hash(bytes.toString('base64')),bytes};
    }

    private reflogMaterial(gitdir:string, path=join(gitdir,'logs','HEAD')) {
        const bytes=this.readGitArchiveFile(path);
        if(!bytes)return;
        const commits=new Set<string>();
        for(const line of bytes.toString('latin1').split('\n')){
            if(!line)continue;
            const entry=/^([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) /.exec(line);
            if(!entry||entry[1].length!==entry[2].length)error('WORKSPACE_REFLOG_UNCONFIRMED');
            for(const oid of [entry[1],entry[2]]) if(!/^0+$/.test(oid))commits.add(oid);
        }
        return {bytes,digest:hash(bytes.toString('base64')),commits:[...commits]};
    }

    private async inspectGit(w: Workspace, legacy = false, automatic?: ReclaimTarget, localOnly = false, preserveContent = false, purgeMarker?:string, allowDetached = !!purgeMarker): Promise<GitState> {
        this.ownership(w,legacy,!preserveContent);
        if (realpathSync(w.cwd)!==w.cwd || lstatSync(w.cwd).uid!==process.getuid!() || !lstatSync(w.cwd).isDirectory()
            || !lstatSync(join(w.cwd,'.git')).isFile()) error('WORKSPACE_PATH_CHANGED');
        const registry = await this.registry(w), entry=this.entry(registry,w.cwd);
        if (!entry || /\n(?:locked|prunable)(?: |$)/.test(entry)) error('WORKSPACE_REGISTRY_CHANGED');
        const common = realpathSync(resolve(w.cwd,await this.git(w.cwd,['rev-parse','--git-common-dir'])));
        if (common!==w.repository || realpathSync(await this.git(w.cwd,['rev-parse','--show-toplevel']))!==w.cwd) error('WORKSPACE_REGISTRY_CHANGED');
        const gitdir=await this.git(w.cwd,['rev-parse','--absolute-git-dir']);
        if(realpathSync(gitdir)!==gitdir||resolve(gitdir,'..')!==join(w.repository,'worktrees')
            ||readFileSync(join(gitdir,'gitdir'),'utf8').trim()!==join(w.cwd,'.git'))error('WORKSPACE_REGISTRY_CHANGED');
        const ordinary=new Set(['HEAD','index','commondir','gitdir','ORIG_HEAD','COMMIT_EDITMSG','logs']);
        if(preserveContent)ordinary.add('FETCH_HEAD');
        // Newer Git creates an empty worktree-local refs directory at add time.
        // A real ref, other contents, or a symlink must still retain the checkout.
        const refs=join(gitdir,'refs'), refsStat=lstatSync(refs,{throwIfNoEntry:false});
        if(refsStat?.isDirectory() && readdirSync(refs).length===0)ordinary.add('refs');
        if(purgeMarker && lstatSync(join(gitdir,'index.lock'),{throwIfNoEntry:false})
            && privateRead(join(gitdir,'index.lock'),256).toString()===purgeMarker) ordinary.add('index.lock');
        if(readdirSync(gitdir).some(name=>!ordinary.has(name))
            ||existsSync(join(gitdir,'logs'))&&readdirSync(join(gitdir,'logs')).some(name=>name!=='HEAD'))error('WORKSPACE_GITDIR_ARTIFACTS');
        const fetched=preserveContent?await this.fetchedHistory(w.cwd,gitdir):undefined;
        const detached=entry.split('\n').includes('detached');
        const head=await this.git(w.cwd,['rev-parse','--verify','HEAD^{commit}']);
        // A detached HEAD names no branch to delete. Bind both the raw HEAD and the registry.
        if(detached && (!allowDetached || !w.branch || this.readGitArchiveFile(join(gitdir,'HEAD'))?.toString().trim()!==head))
            error('WORKSPACE_HEAD_UNREFERENCED');
        const branch=detached?w.branch!:await this.git(w.cwd,['symbolic-ref','--quiet','--short','HEAD']);
        let rootBranch='';try {rootBranch=await this.git(w.root,['symbolic-ref','--quiet','--short','HEAD']);}catch { /* Detached root is allowed. */ }
        if (branch===rootBranch||`refs/heads/${branch}`===this.policy.mainRef) error('WORKSPACE_ROOT_BRANCH');
        if(!entry.split('\n').includes(`HEAD ${head}`) || (detached ? entry.includes('\nbranch ') : !entry.split('\n').includes(`branch refs/heads/${branch}`)))
            error('WORKSPACE_REGISTRY_CHANGED');
        await this.git(w.cwd,['merge-base','--is-ancestor',w.baseCommit!,head]);
        await this.git(w.cwd,['cat-file','-e',head+'^{tree}']);
        // Worktree-local HEAD reflogs disappear with the directory. Do not lose a
        // dropped/rebased result that exists only there, even if today's HEAD is main.
        const reflog=(await this.git(w.cwd,['reflog','show','--format=%H','-n','1001','HEAD'])).split('\n').filter(Boolean);
        if(reflog.length>1000)error('WORKSPACE_REFLOG_UNCONFIRMED');
        const observedReflog=preserveContent?this.reflogMaterial(gitdir):undefined;
        const historyHeads=[...new Set([...reflog,...(observedReflog?.commits??[])])];
        const historyRefs=preserveContent?['--branches','--tags','--remotes']:['--single-worktree','--all'];
        let retainedReflog:GitMaterial|undefined;
        if(historyHeads.length&&await this.git(w.cwd,['rev-list','--max-count=1',...historyHeads,'--not',...historyRefs])) {
            if(!observedReflog||observedReflog.commits.length>64||historyHeads.some(oid=>!observedReflog.commits.includes(oid)))
                error('WORKSPACE_REFLOG_ONLY_RESULTS');
            retainedReflog=observedReflog;
        }
        const messageHeads=new Set([head,...reflog]);
        if(existsSync(join(gitdir,'ORIG_HEAD'))){
            const original=readFileSync(join(gitdir,'ORIG_HEAD'),'utf8');
            if(!/^[a-f0-9]{40,64}\n?$/.test(original))error('WORKSPACE_GITDIR_ARTIFACTS');
            if(!retainedReflog?.commits.includes(original.trim())
                &&await this.git(w.cwd,['rev-list','--max-count=1',original.trim(),'--not','--single-worktree','--all']))
                error('WORKSPACE_GITDIR_ONLY_RESULTS');
            messageHeads.add(original.trim());
        }
        if(existsSync(join(gitdir,'COMMIT_EDITMSG'))
            &&!(await this.git(w.cwd,['show','-s','--format=%B%x00',...messageHeads])).split('\0').map(text=>text.trim())
                .includes(readFileSync(join(gitdir,'COMMIT_EDITMSG'),'utf8').trim()))error('WORKSPACE_GITDIR_ARTIFACTS');
        let mainCommit=automatic?.commit ?? await this.git(w.root,['rev-parse','--verify',this.policy.mainRef+'^{commit}']);
        if(this.policy.delivery && !localOnly) await this.verifyDeliveryRemote();
        let remoteCommit: string|undefined;
        if (localOnly) {
            remoteCommit = automatic?.commit;
        } else if (automatic) {
            const remote = await readReclaimTarget(this.policy);
            if (head !== automatic.head) error('WORKSPACE_HEAD_CHANGED');
            if (remote.commit !== automatic.commit || remote.remoteURL !== automatic.remoteURL) error('WORKSPACE_REMOTE_UNCONFIRMED');
            remoteCommit = remote.commit;
        } else if (this.policy.remote) {
            remoteCommit=(await remoteDeliveryRefs(this.policy,[]))?.get(this.policy.mainRef);
            if(!remoteCommit)error('WORKSPACE_REMOTE_UNCONFIRMED');
            await this.git(w.root,['cat-file','-e',remoteCommit+'^{commit}']);
            if(this.policy.delivery) mainCommit=remoteCommit;
        }
        const indexFlags=await this.git(w.cwd,['ls-files','-v']);
        if(indexFlags.split('\n').some(line=>/^[a-zS] /.test(line)))error('WORKSPACE_INDEX_FLAGS_UNCONFIRMED');
        if((await this.git(w.cwd,['ls-files','--stage'])).split('\n').some(line=>line.startsWith('160000 ')))error('WORKSPACE_SUBMODULES_RETAINED');
        const status=await this.git(w.cwd,['status','--porcelain=v1','--untracked-files=all','--ignore-submodules=none']);
        const ignored=await this.git(w.cwd,['ls-files','--others','--ignored','--exclude-standard','--directory','--no-empty-directory']);
        const ignoredEntries=ignored.split('\n').filter(Boolean);
        const st=lstatSync(w.cwd), identity=`${st.dev}:${st.ino}:${lstatSync(join(w.cwd,'.git')).ino}`;
        const result={head,branch,mainCommit,remoteCommit,dirty:Boolean(status),ignored:Boolean(ignored),registry:entry!,identity};
        return {...result,ignoredEntries,fetched,reflog:retainedReflog,digest:fingerprint({...result,status,ignored}),checkout:fingerprint({head,branch,status,ignored,entry,identity})};
    }
    private taskDigest(s: Snapshot) {
        return fingerprint({tasks:s.tasks.map(t=>({id:t.id,state:t.state,dispatched:t.dispatched,session:t.sessionID,process:t.processID,
            result:t.resultCommit,dirty:t.worktreeDirty,seq:t.seq,turn:t.turnID})), related:s.related.map(t=>({id:t.id,state:t.state})), others:s.others.map(w=>w.id)});
    }
    private runtimeReasons(s: Snapshot) {
        const reasons:string[]=[];
        if (!s.tasks.length || s.tasks.some(t=>!terminalTask(t)) || s.related.length || s.others.length) reasons.push('queued_running_or_recovery_reference');
        if (s.tasks.some(t=>t.dispatched&&!t.resultCommit)) reasons.push('result_unconfirmed');
        return reasons;
    }
    async inventory(limit = 20, after = '') {
        if (!Number.isInteger(limit)||limit<1||limit>50) error('WORKSPACE_PAGE_LIMIT');
        const registered=this.queue.transaction(s=>s.workspaces.filter(w=>this.grantMatches(w)&&w.projectID===this.policy.projectID&&w.root===this.policy.root
            && !w.execution.candidate && !['text','inspect'].includes(w.execution.mode)).sort((a,b)=>a.id.localeCompare(b.id)),true);
        const rows=[...new Map(registered.map(w=>[w.cwd,w])).values()].sort((a,b)=>a.id.localeCompare(b.id));
        const page=rows.filter(w=>w.id>after).slice(0,limit);
        const items=page.map(w=>{const r=this.read(w);return {id:w.id,projectID:w.projectID,directory:w.cwd,baseCommit:w.baseCommit,
            branch:w.branch,revision:r.revision,state:w.retirement?.phase??(!w.managedBy?'legacy_unconfirmed':r.disposition?'resolved':'pending_disposition'),
            disposition:r.disposition, lastVerification:r.checkedAt, lastOperation:r.operations.at(-1)};});
        const pageCounts: {[state:string]:number}={};for(const item of items)pageCounts[item.state]=(pageCounts[item.state]??0)+1;
        return {total:rows.length,returned:items.length,pageCounts,items,next:rows.filter(w=>w.id>after).length>limit?page.at(-1)!.id:null};
    }
    /** Read-only reconciliation. Only the returned page gets checkout and remote probes. */
    async deliveryInventory(limit: number, after = '', view: 'pending'|'released'|'missing' = 'pending', requestID?:string, guidance = false, reclaim = false, separateMissing = false) {
        const ledger = this.queue.transaction(s => {
            const claimed = new Set<string>(), knownIDs=new Set<string>(), owned: Workspace[] = [], tasks = new Map<string, QueueTask[]>();
            for (const w of s.workspaces) {
                claimed.add(w.cwd);knownIDs.add(w.id);
                if (this.grantMatches(w) && w.projectID === this.policy.projectID && w.root === this.policy.root) owned.push(w);
            }
            const ownedIDs = new Set(owned.map(w => w.id));
            for (const t of s.tasks) {
                if (!this.grantMatches(t) || !t.workspaceID || (this.lifecycleOptions.allProjectGrants && knownIDs.has(t.workspaceID) && !ownedIDs.has(t.workspaceID))) continue;
                const list = tasks.get(t.workspaceID);
                if (list) list.push(t); else tasks.set(t.workspaceID,[t]);
            }
            return { claimed, knownIDs, owned, tasks };
        },true);
        const registry = await gitWorkspaces(this.policy.root);
        const entries = new Map(registry?.map(entry=>[entry.directory,entry]));
        const candidates = ledger.owned.filter(w=>w.branch && !w.execution.candidate
            && (view==='released') === (w.retirement?.phase==='retired'));
        const roots = [this.policy.root, ...this.policy.inventoryDirectories ?? []];
        const historical = view!=='pending' ? [] : (registry ?? []).filter(entry =>
            entry.directory!==this.policy.root && !ledger.claimed.has(entry.directory) && !inside(entry.directory,this.queue.directory)
            && !entry.branch?.startsWith('dot-task/')
            && roots.some(root=>entry.directory!==root && inside(entry.directory,root)));
        const orphanIDs=new Set([...ledger.tasks.keys()].filter(key=>!ledger.knownIDs.has(key)));
        if (view==='pending') for(const entry of registry??[]) {
            const workspaceID=entry.branch?.match(/^dot-task\/([a-f0-9]{64})$/)?.[1];
            if(workspaceID&&!ledger.knownIDs.has(workspaceID)&&entry.directory===join(this.queue.directory,'worktrees',workspaceID)) orphanIDs.add(workspaceID);
        }
        const recovered=view==='released'?[]:[...orphanIDs].flatMap(id=>{
            const identity=recoverWorkspaceIdentity(this.queue,this.policy,id);
            if(!identity||ledger.claimed.has(identity.directory)) return [];
            return [{id,workspace:undefined,identity,entry:entries.get(identity.directory)}];
        });
        const rows = [
            ...candidates.map(workspace=>({ id:workspace.id, workspace, identity:undefined, entry:entries.get(workspace.cwd) })),
            ...historical.map(entry=>({ id:hash(canonicalBody([this.policy.projectID,this.policy.grantID,entry.directory])), workspace:undefined, identity:undefined, entry })),
            ...recovered,
        ].filter(row=>!requestID||ledger.tasks.get(row.id)?.some(task=>task.requestID===requestID)).flatMap(row=>{
            if(view==='released'||view==='pending'&&!separateMissing) return [{...row, priority:0}];
            const path=row.workspace?.cwd ?? row.identity?.directory ?? row.entry?.directory;
            let present:boolean|undefined;
            try { if(path) present=!!lstatSync(path,{throwIfNoEntry:false}); } catch { /* An inaccessible path is unresolved. */ }
            const missing=registry!==undefined && !row.entry && present===false;
            return missing===(view==='missing') ? [{...row,priority:present&&row.entry?0:1}] : [];
        }).sort((a,b)=>a.priority-b.priority || a.id.localeCompare(b.id));
        const cursor = rows.findIndex(row=>row.id===after);
        const remaining = cursor>=0 ? rows.slice(cursor+1) : rows.filter(row=>row.id>after);
        const page = remaining.slice(0,limit);
        const remote = view!=='pending' || !page.length ? undefined : await remoteDeliveryRefs(this.policy,
            page.flatMap(row=>row.entry?.branch ?? row.workspace?.branch ?? row.identity?.branch ?? []));
        let repository: string | undefined;
        if (page.some(row=>!row.workspace&&!row.identity)) {
            try { repository=realpathSync(resolve(this.policy.root,await this.git(this.policy.root,['rev-parse','--git-common-dir']))); }
            catch { /* Keep the registry entry visible without inspecting the checkout. */ }
        }
        const tests = new Map<string,{ commit:string; status:string; order:number }>();
        for (const w of ledger.owned) {
            if (w.execution.candidate?.kind!=='test') continue;
            const {commit}=w.execution.candidate, key=canonicalBody([w.repository,commit]);
            for (const task of ledger.tasks.get(w.id) ?? []) {
                if (task.state==='completed' && task.testResult && (tests.get(key)?.order ?? -1)<task.order)
                    tests.set(key,{commit,status:task.testResult.exitCode===0?'passed':'failed',order:task.order});
            }
        }
        const items = await Promise.all(page.map(async ({id,workspace,identity,entry}):Promise<WorkspaceItem> => {
            if (workspace) {
                const tasks=ledger.tasks.get(workspace.id) ?? [];
                const item=this.workspaceItem(workspace,tasks);
                const head=entry?.head??[...item.tasks].reverse().find(task=>task.resultCommit)?.resultCommit;
                const test=head?tests.get(canonicalBody([workspace.repository,head])):undefined;
                const intent=this.storedDelivery(workspace);
                const authorized=intent && this.deliveryPolicyMatches(workspace,intent);
                const receipt=intent&&{...intent.receipt,...(!authorized?{blocker:'WORKSPACE_DELIVERY_AUTHORIZATION_CHANGED'}:{})};
                const delivery=await this.deliveryObservation(item,workspace.repository,entry,registry!==undefined,remote,
                    test&&{commit:test.commit,status:test.status},authorized?receipt?.pullRequestMerge:undefined);
                const reclaimGuidance = guidance ? await this.reclaimGuidance(workspace.id,delivery) : undefined;
                return {...item,...(reclaim?this.requestedReclaimProjection(workspace):{}),reclaimGuidance,branch:entry?.branch??item.branch,delivery:{...delivery,receipt,
                    canStart:!!(this.policy.delivery && workspace.managedBy && item.state!=='retired' && (!intent || this.canReplaceDelivery(workspace,intent,entry?.head)))}};
            }
            if(identity) {
                const tasks=ledger.tasks.get(id)??[];
                const item:WorkspaceItem={id,projectID:this.policy.projectID,directory:identity.directory,branch:entry?.branch??identity.branch,
                    baseCommit:identity.baseCommit,state:'mapping-missing',managed:false,revision:0,reasons:[],taskCount:tasks.length,tasks:this.taskLinks(tasks)};
                return {...item,delivery:await this.deliveryObservation(item,identity.repository,entry,registry!==undefined,remote)};
            }
            const item:WorkspaceItem={id,projectID:this.policy.projectID,directory:entry!.directory,branch:entry!.branch,
                state:'unclaimed',managed:false,revision:0,reasons:[],taskCount:0,tasks:[]};
            return {...item,delivery:await this.deliveryObservation(item,repository,entry,true,remote)};
        }));
        return { total:rows.length, returned:items.length, items,next:remaining.length>limit?page.at(-1)!.id:null };
    }
    private deliveryStore(create=false) {
        const directory=join(this.queue.directory,'workspace-delivery');
        return create||existsSync(directory)?new MetadataStore(directory,128*1024,create):undefined;
    }

    private storedDelivery(w:Workspace) {
        const raw=this.deliveryStore()?.get<unknown>(w.id);
        if (!raw) return undefined;
        const record=deliveryIntentSchema.parse(raw);
        if(record.scope!==this.binding(w)) error('WORKSPACE_METADATA_CHANGED');
        return record;
    }

    private configuredDeliveryPolicy() {
        return this.lifecycleOptions.deliveryPolicy ?? this.policy;
    }

    private deliveryPolicyMatches(w:Workspace,intent:DeliveryIntent) {
        const configured=this.configuredDeliveryPolicy();
        // Recover original receipts written by the former grant-scoped or
        // reclaim-pinned entry points with exactly the same project policy.
        const pinned={...configured,reclaimRemoteURL:configured.reclaimRemoteURL ?? this.lifecycleOptions.legacyDeliveryReclaimPin};
        return [configured,pinned].some(policy=>intent.policy===fingerprint(policy) || intent.policy===fingerprint({...policy,grantID:w.grantID}));
    }

    private canReplaceDelivery(w:Workspace,intent:DeliveryIntent, head:string|undefined) {
        const previous=intent.receipt;
        return !!head&&head!==previous.head&&this.deliveryPolicyMatches(w,intent)&&(
            ['authorized','testing','tested'].includes(previous.phase)
            || this.policy.delivery?.strategy==='direct'&&previous.phase==='pushed'&&previous.blocker==='WORKSPACE_DELIVERY_TARGET_ADVANCED');
    }

    private async verifyDeliveryRemote() {
        const {delivery,root,remote}=this.policy;
        if(!delivery||!remote) error('WORKSPACE_DELIVERY_DISABLED');
        const [read,write]=await Promise.all([
            this.git(root,['remote','get-url','--all',remote]),this.git(root,['remote','get-url','--push','--all',remote]),
        ]);
        if(read!==delivery.remoteURL||write!==delivery.remoteURL) error('WORKSPACE_DELIVERY_REMOTE_CHANGED');
        return { ...delivery, remote };
    }

    /** Caller holds the original workspace operation lock. Persist local observations independently of remote delivery and removal. */
    private async checkLocalMain(w:Workspace,intent:DeliveryIntent) {
        const {delivery,remote}=this.policy;
        if (!delivery || !remote || !intent.receipt.mergedTarget || !['merged','released'].includes(intent.receipt.phase))
            error('WORKSPACE_DELIVERY_MERGE_UNCONFIRMED');
        await reconcileLocalMain(this.queue,w,{...this.policy,remote,delivery},intent.receipt,this.localMain,
            ()=>this.authorizeCloseout(w),this.authorizationCurrent,localMain=>{
                intent.receipt=workspaceDeliveryReceiptSchema.parse({...intent.receipt,localMain,updatedAt:this.now()});
                this.deliveryStore(true)!.set(w.id,intent);
            },this.now);
    }

    private async runDeliveryTest(directory:string, argv:string[], fd:number) {
        return new Promise<number>((resolve,reject)=>{
            const child=spawn(argv[0],argv.slice(1),{cwd:directory,stdio:['ignore','ignore','ignore',fd],detached:true,
                env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:directory,CI:'1',GIT_TERMINAL_PROMPT:'0'}});
            const timer=setTimeout(()=>{
                if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch {/* Already exited. */}
            },120_000);
            child.once('error',()=>{clearTimeout(timer);reject(new ApiError('WORKSPACE_DELIVERY_TEST_UNKNOWN',409));});
            child.once('close',code=>{clearTimeout(timer);if(code===null)reject(new ApiError('WORKSPACE_DELIVERY_TEST_UNKNOWN',409));else resolve(code);});
        });
    }

    /** An Owner authorizes the exact candidate once. Each retry reads observable
     * Git state before any remote effect and rechecks current account policy. */
    async deliver(request:WorkspaceDeliveryRequest, ownerID:string):Promise<WorkspaceDeliveryReceipt> {
        if(this.queue.access.readOnly) error('WORKSPACE_READ_ONLY');
        const {workspaceID,operationID}=request;
        const progression = await this.locked(workspaceID,async fd=>{
            await this.authorize();
            const s=this.snapshot(workspaceID),w=s.workspace;
            await this.authorizeCloseout(w);
            if(this.read(w).discard) error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
            let intent=this.storedDelivery(w);
            const previous=intent;
            if (previous && (previous.ownerID!==ownerID||!this.deliveryPolicyMatches(w,previous))) error('WORKSPACE_DELIVERY_AUTHORIZATION_CHANGED');
            if (request.action==='start-delivery') {
                if (previous?.receipt.operationID===operationID &&
                    (previous.requestID!==request.requestID||previous.receipt.head!==request.head||previous.evidence!==request.evidence))
                    error('WORKSPACE_OPERATION_CONFLICT');
                if (!previous||previous.receipt.operationID!==operationID) {
                    this.ownership(w);
                    if(w.retirement||!this.policy.delivery||!this.policy.remote) error('WORKSPACE_DELIVERY_DISABLED');
                    const source=s.tasks.at(-1);
                    if(source?.state!=='completed'||!source.dispatched||source.requestID!==request.requestID||source.resultCommit!==request.head)
                        error('WORKSPACE_DELIVERY_CANDIDATE_CHANGED');
                    if(previous&&!this.canReplaceDelivery(w,previous,request.head))error('WORKSPACE_OPERATION_CONFLICT');
                    const store=this.deliveryStore(true)!;
                    if(store.get(`history:${w.id}:${operationID}`))error('WORKSPACE_OPERATION_CONFLICT');
                    const previousPushedHead=previous?.receipt.phase==='pushed'?previous.receipt.head:previous?.previousPushedHead;
                    intent={scope:this.binding(w),policy:fingerprint(this.configuredDeliveryPolicy()),ownerID,requestID:source.requestID,evidence:request.evidence,previousPushedHead,
                        receipt:{operationID,head:request.head,phase:'authorized',updatedAt:this.now(),remote:this.policy.remote,
                            targetRef:this.policy.mainRef,branch:w.branch}};
                    if(previous)store.set(`history:${w.id}:${previous.receipt.operationID}`,previous);
                    store.set(w.id,intent);
                }
            } else if(previous?.receipt.operationID!==operationID) {
                const older=this.deliveryStore()?.get(`history:${w.id}:${operationID}`);
                if(older) {
                    const saved=deliveryIntentSchema.parse(older);
                    if(saved.ownerID!==ownerID||!this.deliveryPolicyMatches(w,saved)||saved.scope!==this.binding(w))
                        error('WORKSPACE_DELIVERY_AUTHORIZATION_CHANGED');
                    return {...saved,receipt:{...saved.receipt,blocker:'WORKSPACE_DELIVERY_SUPERSEDED'}};
                }
                error('WORKSPACE_DELIVERY_AUTHORIZATION_REQUIRED');
            }
            if(!intent) error('WORKSPACE_DELIVERY_AUTHORIZATION_REQUIRED');
            const current=intent;
            const durable=this.deliveryStore(true)!;
            const save=(changes:Partial<WorkspaceDeliveryReceipt>)=>{
                current.receipt=workspaceDeliveryReceiptSchema.parse({...current.receipt,blocker:undefined,...changes,updatedAt:this.now()});
                durable.set(w.id,current);
                return current;
            };
            const { head }=current.receipt;
            if (current.receipt.mergedTarget && current.receipt.phase==='released') return current;
            if (current.receipt.mergedTarget && current.receipt.phase==='merged') {
                if (w.admission?.choice==='deliver') return current;
                if (this.policy.delivery?.strategy==='direct') return current.receipt.testExitCode===0 ? save({}) : current;
            }
            if(w.retirement?.phase==='retired') return this.result(w.id,operationID).operation?.state==='removed'
                ? save({phase:'released'}):save({blocker:'WORKSPACE_DELIVERY_RELEASE_UNCONFIRMED'});
            if(w.retirement?.phase==='retiring') return current;
            try {
                const policy=await this.verifyDeliveryRemote(), targetRef=this.policy.mainRef;
                const branch=w.branch!;
                const automatic = w.admission?.choice === 'deliver';
                if (automatic && (w.options?.permissionMode==='read-only' || (w.resolvedOptions as {permissionMode?:string}|undefined)?.permissionMode==='read-only')) error('WORKSPACE_DELIVERY_PERMISSION_DENIED');
                if (automatic && (!policy.automatic || s.tasks.length !== 1 || !s.tasks[0].reportDigest))
                    error('WORKSPACE_ACCEPTED_RESULT_UNCONFIRMED');
                const baseSnapshot=async()=>{
                    const latest=this.snapshot(w.id), source=latest.tasks.at(-1);
                    if(source?.requestID!==current.requestID||source.resultCommit!==head||this.runtimeReasons(latest).length) error('WORKSPACE_DELIVERY_CANDIDATE_CHANGED');
                    const state=await this.inspectGit(w,false,undefined,policy.strategy==='direct',!!w.permanentReclaim);
                    if(state.head!==head||state.branch!==branch) error('WORKSPACE_DELIVERY_CANDIDATE_CHANGED');
                    if(state.dirty||state.ignored&&!w.permanentReclaim) error('WORKSPACE_UNSAVED_ARTIFACTS');
                    return state;
                };
                const observe=async()=>{
                    const refs=await remoteDeliveryRefs(this.policy,[branch]), target=refs?.get(targetRef);
                    if(!target) error('WORKSPACE_REMOTE_UNCONFIRMED');
                    await ensureTargetCommit(w.root,policy.remote,targetRef,target,fd);
                    return {target,pushed:refs!.get('refs/heads/'+branch)};
                };
                if(policy.strategy==='direct') {
                    await baseSnapshot();
                    const confirmed=await deliverFromLocalMain(this.queue,w,{...this.policy,remote:policy.remote,delivery:policy},
                        current.receipt,this.localMain,current.direct,{
                            validate:async()=>{
                                await this.authorizeCloseout(w);
                                await this.verifyDeliveryRemote();
                                await baseSnapshot();
                            },
                            current:this.authorizationCurrent,
                            test:async(base,alreadyIntegrated)=>{
                                if (automatic && (!w.baseCommit || await integrationProof(w.root,w.baseCommit,base)!=='ancestor'
                                    || await integrationProof(w.root,w.baseCommit,head)!=='ancestor'))
                                    error('WORKSPACE_CREATION_BASE_UNCONFIRMED');
                                if (automatic && await this.git(w.root,['rev-list','--max-count=1','--merges',head,'--not',base],fd))
                                    error('WORKSPACE_FOREIGN_HISTORY_UNCONFIRMED');
                                const prior=current.receipt;
                                if (prior.testExitCode===0) {
                                    if (alreadyIntegrated && (prior.testedOn===base || current.direct?.commit===base)) return base;
                                    if (!alreadyIntegrated && prior.testedOn===base && prior.integrationCommit) return prior.integrationCommit;
                                }
                                save({phase:'testing',testedOn:base,testExitCode:undefined,integrationCommit:undefined});
                                await this.authorizeCloseout(w);
                                const tested=await testIntegratedCandidate(this.queue.directory,w.repository,base,alreadyIntegrated?base:head,fd,
                                    cwd=>this.runDeliveryTest(cwd,policy.test,fd));
                                save({phase:'tested',testExitCode:tested.exitCode,integrationCommit:tested.commit});
                                if(tested.exitCode!==0)error('WORKSPACE_DELIVERY_TEST_FAILED');
                                return tested.commit;
                            },
                            record:(attempt:LocalDeliveryIntent)=>{
                                current.direct=attempt;
                                save({phase:'merge-intent'});
                            },
                            observe:localMain=>save({localMain}),
                        },this.git,this.now);
                    return save({phase:'merged',mergedAt:this.now(),mergedTarget:confirmed,
                        pushedAt:current.receipt.pushedAt ?? (current.direct && current.direct.base!==confirmed ? this.now() : undefined)});
                }
                let {target,pushed}=await observe();
                if (automatic && (!w.baseCommit || await integrationProof(w.root,w.baseCommit,target)!=='ancestor'
                    || await integrationProof(w.root,w.baseCommit,head)!=='ancestor'))
                    error('WORKSPACE_CREATION_BASE_UNCONFIRMED');
                if(current.receipt.phase==='push-intent'&&pushed===head)
                    save({phase:'pushed',pushedAt:current.receipt.pushedAt??this.now()});
                await baseSnapshot();
                const provider=policy.github?githubDelivery(policy.github,branch,targetRef.slice('refs/heads/'.length),head):undefined;
                if(!provider)error('WORKSPACE_DELIVERY_PR_REQUIRED');
                const priorPR=await provider.read();
                const testCandidate=async(base:string)=>{
                    save({phase:'testing',testedOn:base,testExitCode:undefined});
                    await this.authorizeCloseout(w);
                    const tested = automatic
                        ? await testIntegratedCandidate(this.queue.directory,w.repository,base,head,fd,cwd=>this.runDeliveryTest(cwd,policy.test,fd))
                        : {commit:head,exitCode:await this.runDeliveryTest(w.cwd,policy.test,fd)};
                    const {exitCode} = tested;
                    save({phase:'tested',testExitCode:exitCode,integrationCommit:automatic ? tested.commit : undefined});
                    if(exitCode!==0)error('WORKSPACE_DELIVERY_TEST_FAILED');
                    await baseSnapshot();
                };
                const verifyPRMerge=async(merge:string, expectedTarget:string)=>{
                    return await integrationProof(w.root,merge,expectedTarget)==='ancestor';
                };
                const proof=await integrationProof(w.root,head,target,w.baseCommit);
                if(priorPR?.state==='MERGED'&&priorPR.mergeCommit&&await verifyPRMerge(priorPR.mergeCommit.oid,target)) {
                    if(current.receipt.testExitCode!==0)await testCandidate(target);
                    return save({phase:'merged',pullRequest:priorPR.number,pullRequestMerge:priorPR.mergeCommit.oid,
                        mergedAt:current.receipt.mergedAt??this.now(),mergedTarget:current.receipt.mergedTarget??target,
                        ...(current.receipt.testExitCode!==0?{blocker:'WORKSPACE_DELIVERY_TEST_REQUIRED'}:{})});
                }
                if (!proof||priorPR?.state==='MERGED') error('WORKSPACE_REMOTE_UNCONFIRMED');
                if (automatic && await this.git(w.root,['rev-list','--max-count=1','--merges',head,'--not',target],fd))
                    error('WORKSPACE_FOREIGN_HISTORY_UNCONFIRMED');
                if(!automatic && await this.git(w.root,['merge-base',head,target],fd)!==target) error('WORKSPACE_DELIVERY_TARGET_ADVANCED');
                if(current.receipt.testedOn!==target||current.receipt.testExitCode!==0)await testCandidate(target);
                await baseSnapshot();
                ({target,pushed}=await observe());
                if(target!==current.receipt.testedOn) error('WORKSPACE_DELIVERY_TARGET_ADVANCED');
                if(pushed&&pushed!==head&&(pushed!==current.previousPushedHead
                    ||await this.git(w.root,['merge-base',pushed,head],fd)!==pushed))error('WORKSPACE_DELIVERY_REMOTE_BRANCH_CHANGED');
                const push=async(ref:string, commit:string)=>{
                    await this.authorizeCloseout(w);
                    await this.verifyDeliveryRemote();
                    this.authorizationCurrent();
                    await this.git(w.root,['push','--porcelain','--',policy.remote,`${commit}:${ref}`],fd);
                };
                if(pushed!==head) {
                    save({phase:'push-intent'});
                    await push('refs/heads/'+branch,head);
                    if((await observe()).pushed!==head) error('WORKSPACE_DELIVERY_PUSH_UNKNOWN');
                }
                save({phase:'pushed',pushedAt:current.receipt.pushedAt??this.now()});
                let pr=await provider.read();
                if(!pr) {
                    save({phase:'pr-intent'});
                    await this.authorize();
                    this.authorizationCurrent();
                    await this.authorizeCloseout(w);
                    await provider.create();
                    pr=await provider.read();
                }
                if(!pr)error('WORKSPACE_DELIVERY_PR_UNAVAILABLE');
                if(pr.state!=='MERGED') {
                    save({phase:'pr-open',pullRequest:pr.number});
                    const blocker=await provider.blocker(pr);
                    if(blocker)return save({blocker});
                    await this.authorize();
                    if((await observe()).target!==target)error('WORKSPACE_DELIVERY_TARGET_ADVANCED');
                    await baseSnapshot();
                    this.authorizationCurrent();
                    save({phase:'merge-intent'});
                    await this.authorizeCloseout(w);
                    await provider.merge(pr);
                    pr=await provider.read();
                }
                const {target:confirmed}=await observe();
                if(pr?.state!=='MERGED'||!pr.mergeCommit||!await verifyPRMerge(pr.mergeCommit.oid,confirmed))
                    error('WORKSPACE_DELIVERY_MERGE_UNKNOWN');
                return save({phase:'merged',pullRequest:pr.number,pullRequestMerge:pr.mergeCommit.oid,mergedAt:this.now(),mergedTarget:confirmed});
            } catch(e) { return save({blocker:e instanceof ApiError?e.code:'WORKSPACE_DELIVERY_UNCONFIRMED'}); }
        });
        let receipt=progression.receipt;
        if(!['merged','released'].includes(receipt.phase)||receipt.blocker) return receipt;
        const check=this.snapshot(workspaceID).workspace;
        if (receipt.mergedTarget && this.policy.delivery?.strategy==='pr' &&
            (!receipt.localMain || receipt.localMain.reasons.includes('fast_forward_in_progress'))) {
            receipt=await this.locked(workspaceID,async()=>{
                const latest=this.storedDelivery(check)!;
                if (latest.receipt.operationID!==operationID) error('WORKSPACE_OPERATION_CONFLICT');
                if (!latest.receipt.localMain || latest.receipt.localMain.reasons.includes('fast_forward_in_progress'))
                    await this.checkLocalMain(check,latest);
                return latest.receipt;
            });
        }
        if (receipt.phase==='released') return receipt;
        if (this.policy.delivery?.strategy==='direct' && (!receipt.localMain || receipt.localMain.state==='pending'))
            return {...receipt,blocker:'WORKSPACE_DELIVERY_LOCAL_MAIN_BLOCKED'};
        if (check.admission?.choice === 'deliver') return receipt;
        let blocker:string|undefined;
        try {
            if(!progression.evidence) error('WORKSPACE_BUSINESS_ACCEPTANCE_REQUIRED');
            const finalized=await this.finalizeIntegrated(workspaceID,operationID,receipt.head,progression.evidence!,ownerID,receipt);
            if(finalized.state!=='removed') blocker=finalized.reason??'WORKSPACE_DELIVERY_RELEASE_UNCONFIRMED';
        } catch(e) { blocker=e instanceof ApiError?e.code:'WORKSPACE_DELIVERY_RELEASE_UNCONFIRMED'; }
        return this.locked(workspaceID,async()=>{
            const latest=this.storedDelivery(check)!;
            if(latest.receipt.phase==='released') return latest.receipt;
            latest.receipt=workspaceDeliveryReceiptSchema.parse({...latest.receipt,phase:blocker?'merged':'released',blocker,updatedAt:this.now()});
            this.deliveryStore(true)!.set(workspaceID,latest);
            return latest.receipt;
        });
    }

    private async deliveryObservation(item: WorkspaceItem, repository:string|undefined, entry:GitWorkspace|undefined,
        registryKnown:boolean, remote:Map<string,string>|undefined, test?:WorkspaceDelivery['test'], pullRequestMerge?:string):Promise<WorkspaceDelivery> {
        const at=this.now(), released=item.state==='retired', unclaimed=item.state==='unclaimed';
        const head=entry?.head??[...item.tasks].reverse().find(task=>task.resultCommit)?.resultCommit??item.disposition?.head;
        const checkout=repository?await checkoutEvidence(item.directory,repository):{directory:'unknown' as const};
        const remoteHead=remote?.get(this.policy.mainRef);
        const branch=entry?.branch??item.branch, pushedHead=branch?remote?.get('refs/heads/'+branch):undefined;
        const result=head && remoteHead && !unclaimed && head!==item.baseCommit ? await integrationProof(this.policy.root,head,remoteHead,item.baseCommit):undefined;
        const proof=result==='ancestor'||result==='exact-content'?result
            : remoteHead&&pullRequestMerge&&await integrationProof(this.policy.root,pullRequestMerge,remoteHead)==='ancestor'?'pull-request':undefined;
        let localMerged = false;
        let localCommitted = false;
        if (!released && !unclaimed && !proof && head && item.baseCommit && head !== item.baseCommit) {
            if (result === 'pending') localCommitted = true;
            else if (!this.policy.remote) {
                try {
                    const localMain = await this.git(this.policy.root, ['rev-parse', '--verify', this.policy.mainRef + '^{commit}']);
                    const localProof = await integrationProof(this.policy.root, head, localMain, item.baseCommit);
                    if (localProof === 'ancestor' || localProof === 'exact-content') localMerged = true;
                    else if (localProof === 'pending') localCommitted = true;
                } catch { /* Local main unavailable. */ }
            }
        }
        const state=released?'released':unclaimed?'unclaimed':proof||localMerged?'merged':result==='pending'?(head===pushedHead?'pushed':'committed-local'):localCommitted?'committed-local':'unknown';
        const registration=entry?'registered':registryKnown?'missing':'unknown';
        const next=released?'none':unclaimed?'claim':item.state==='mapping-missing'?'restore':checkout.directory==='missing'||registration==='missing'?'restore'
            :checkout.dirty?'preserve':proof?'finalize':state==='unknown'||checkout.dirty===undefined?'inspect'
            :test?.status==='passed'?'integrate':'test';
        return {...checkout,registration,ownership:unclaimed?'unclaimed':item.state==='mapping-missing'?'mapping-missing':item.managed?'managed':'legacy',state,
            head,remote:this.policy.remote,targetRef:this.policy.mainRef,remoteHead,pushedHead,proof,observedAt:at,test,next};
    }
    /** Owner UI projection: identifiers/status only, never task text or credentials. */
    overview(workspaceID: string): WorkspaceItem {
        const s = this.snapshot(workspaceID), w = s.workspace, r = this.read(w);
        return this.workspaceItem(w,s.tasks,r,this.runtimeReasons(s));
    }
    private taskLinks(tasks:QueueTask[]) {
        return tasks.slice(-20).map(t=>({id:t.id,requestID:t.requestID,sessionID:t.sessionID,state:t.state,resultCommit:t.resultCommit}));
    }
    private workspaceItem(w:Workspace,tasks:QueueTask[],r=this.read(w),reasons:string[]=[]):WorkspaceItem {
        const reclaim = reclaimRecord(this.queue.directory,w)?.status;
        const req = readReclaimRequest(this.queue.directory, w.id);
        const scheduled = !w.retirement ? readScheduledDiscard(this.queue.directory, w.id) : undefined;
        const automatic = reclaim && `automatic_reclaim:${reclaim.state}:${reclaim.reason ?? ''}`;
        const lastOp = r.operations.at(-1);
        let releaseKind: WorkspaceReleaseKind | undefined;
        let retainedBranch: string | undefined;
        if (w.retirement?.phase === 'retired') {
            if (w.retirement.retainedRef === '') {
                releaseKind = lastOp?.removal === 'absence-confirmed' ? 'absent' : 'discarded';
            } else if (req?.progress.releaseKind) {
                releaseKind = req.progress.releaseKind;
                retainedBranch = req.progress.retainedBranch;
            } else if (r.purge?.releaseKind) {
                releaseKind = r.purge.releaseKind;
                if (r.purge.preserveBranch) retainedBranch = r.purge.branch;
            } else if (reclaim?.reason === 'branch_retained') {
                releaseKind = 'branch-retained';
                retainedBranch = w.branch;
            } else if (r.disposition?.kind === 'no-change') {
                releaseKind = 'no-change';
            } else {
                releaseKind = 'merged';
            }
        }
        const legacyAutoVerified = !w.managedBy && Boolean(this.lifecycleOptions.ownerSelfServiceDiscard) && this.verifiableLegacyOwnership(w);
        return { id: w.id, projectID: w.projectID, directory: w.cwd, branch: w.branch, baseCommit: w.baseCommit,
            revision: r.revision, managed: !!w.managedBy, state: w.retirement?.phase ?? (!w.managedBy ? 'legacy_unconfirmed' : r.disposition ? 'resolved' : 'pending_disposition'),
            reasons: [...reasons, ...(automatic ? [automatic] : []), ...(!w.managedBy && !legacyAutoVerified ? ['WORKSPACE_OWNER_UNCONFIRMED'] : [])],
            taskCount: tasks.length, tasks: this.taskLinks(tasks), permanentReclaim:w.permanentReclaim,
            disposition: r.disposition, lastVerification: r.checkedAt, lastOperation: lastOp,
            ...(releaseKind ? { releaseKind } : {}), ...(retainedBranch ? { retainedBranch } : {}),
            ...(scheduled ? { scheduledDiscard: { operationID: scheduled.operationID, requestedAt: scheduled.requestedAt, ...(scheduled.reason ? { reason: scheduled.reason } : {}) } } : {}),
            ...(w.execution.retireAfterIntegration && w.managedBy && this.policy.allowApply && (this.policy.automaticRetirementArchive || w.permanentReclaim && this.archiveActivity) ? { canFinalizeIntegrated:true } : {}) };
    }
    /** Scoped diagnostics can show simultaneous blockers without changing
     * the deletion plan or relying on a cached previous attempt. */
    private async reclaimGuidance(workspaceID: string, checkout?: Pick<WorkspaceDelivery,'dirty'|'directory'>, includeNames = false): Promise<WorkspaceReclaimGuidance | undefined> {
        const snapshot = this.snapshot(workspaceID), w = snapshot.workspace;
        if (w.retirement?.phase === 'retired') return;
        const reasons = this.runtimeReasons(snapshot);
        let temporary: WorkspaceReclaimGuidance['temporary'];
        try {
            this.ownership(w,false,false);
            if (existsSync(w.temporaryDirectory)) {
                const names: string[] = [];
                let count = 0;
                const directory = opendirSync(w.temporaryDirectory);
                try {
                    for (let entry; count < 1000 && (entry=directory.readSync()); count++) {
                        if (includeNames && names.length < 8) names.push(entry.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'�').slice(0,160));
                    }
                } finally { directory.closeSync(); }
                if (count) {
                    temporary = {directory:w.temporaryDirectory,count,bounded:count===1000,...(includeNames?{names}:{})};
                    if(!w.permanentReclaim) reasons.push('WORKSPACE_TEMPORARY_ARTIFACTS');
                }
            }
            // Occupancy and saved content are separate observations. Scope
            // them to the still-registered, real checkout before probing.
            const metadata=lstatSync(w.cwd,{throwIfNoEntry:false});
            if (metadata?.isDirectory() && realpathSync(w.cwd)===w.cwd && metadata.uid===process.getuid?.()) {
                const current=checkout ?? await checkoutEvidence(w.cwd,w.repository);
                if (current.dirty) reasons.push('staged_unstaged_or_untracked');
                if (current.directory==='present' && typeof current.dirty==='boolean') {
                    try {
                        const activity=await this.activity(w,snapshot.tasks);
                        if (!activity.confirmed) reasons.push('activity_unconfirmed');
                        reasons.push(...activity.blockers);
                    } catch { reasons.push('activity_unconfirmed'); }
                }
            }
        } catch(error) { reasons.push(error instanceof ApiError?error.code:'git_or_path_unconfirmed'); }
        if (!this.policy.allowApply) reasons.push('policy_apply_disabled');
        if (w.retirement) reasons.push('retirement_in_progress');
        return {checkedAt:this.now(),reasons:[...new Set(reasons)].slice(0,32),temporary};
    }

    async detail(workspaceID: string, guidance = false, reclaim = false) {
        const item = this.overview(workspaceID), plan = await this.plan(workspaceID);
        let inspectedHead = plan.head, adoptionVerified = false;
        if (!item.managed && plan.workspaceState === 'active') {
            try { inspectedHead = (await this.inspectGit(this.snapshot(workspaceID).workspace, true)).head; adoptionVerified = true; }
            catch { /* Missing/unsafe legacy ownership remains unconfirmed, never auto-adopted. */ }
        }
        const reclaimGuidance = guidance ? await this.reclaimGuidance(workspaceID,undefined,true) : undefined;
        return { item: { ...item, ...(reclaim?this.requestedReclaimProjection(this.snapshot(workspaceID).workspace):{}), reclaimGuidance, reasons: [...plan.reasons,...item.reasons.filter(code=>code.startsWith('automatic_reclaim:'))] },
            plan, inspectedHead, adoptionVerified, result: this.result(workspaceID, undefined, true) };
    }
    async plan(workspaceID: string, acceptedForFinalize = false, automatic?: ReclaimTarget): Promise<WorkspacePlan> {
        const s=this.queue.transaction((state,cold)=>this.snapshotFor(state,workspaceID,!!automatic,cold),true),w=s.workspace,r=this.read(w);
        const retired = w.retirement?.phase === 'retired';
        const reasons = retired ? ['already_retired'] : this.runtimeReasons(s);
        if (r.discard&&!retired) reasons.push('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
        let state:GitState|undefined;
        if (!retired) {
            try {
                state=await this.inspectGit(w,false,automatic,false,!!w.permanentReclaim,undefined,!!w.permanentReclaim);
                if(state.dirty)reasons.push('staged_unstaged_or_untracked');
                if(state.ignored&&(!w.permanentReclaim||hasProtectedIgnoredArtifact(state.ignoredEntries)))reasons.push('ignored_artifacts');
                if(!r.disposition||r.disposition.head!==state.head)reasons.push(state.head===w.baseCommit?'no_change_needs_resolution':'result_needs_disposition');
                else {
                    if(r.disposition.policy!==this.policyHash)reasons.push('policy_changed_reverify_disposition');
                    if(r.disposition.mainCommit!==state.mainCommit||r.disposition.remoteCommit!==state.remoteCommit)reasons.push('target_main_changed_reverify_disposition');
                    if(r.disposition.taskDigest!==this.taskDigest(s))reasons.push('result_changed_reverify_disposition');
                    if(await this.git(w.root,['rev-parse','--verify',r.disposition.retainedRef])!==state.head)reasons.push('retained_ref_changed');
                }
                const activity=await this.activity(w,s.tasks);
                if(!activity.confirmed)reasons.push('activity_unconfirmed');reasons.push(...activity.blockers);
            } catch(e) {reasons.push(e instanceof ApiError?e.code:'git_or_path_unconfirmed');}
            if (w.retirement) reasons.push('retirement_in_progress');
            if (!this.policy.allowApply) reasons.push('policy_apply_disabled');
            if (w.permanentReclaim) reasons.push('WORKSPACE_PERMANENT_RECLAIM_REQUIRED');
            if (w.execution.retireAfterIntegration && !acceptedForFinalize) reasons.push('business_acceptance_required');
        }
        const checkedAt=this.now();
        const body:Omit<WorkspacePlan,'id'>={version:1 as const,policy:this.policyHash,workspaceID,revision:r.revision,checkedAt,expiresAt:checkedAt+60000,
            workspaceState:w.retirement?.phase??'active',
            outcome:(retired&&r.disposition?'resolved':!state?'unknown':state.dirty||state.ignored&&!w.permanentReclaim?'pending_commit':r.disposition?.head===state.head?'resolved':state.head===w.baseCommit?'no_change_unreviewed':'pending_integration') as WorkspacePlan['outcome'],
            eligible:reasons.length===0,reasons:[...new Set(reasons)].sort(),binding:this.binding(w),git:state?.digest??fingerprint(null),tasks:this.taskDigest(s),
            head:retired?w.retirement?.retainedCommit:state?.head,branch:state?.branch,mainCommit:state?.mainCommit,remoteCommit:state?.remoteCommit,checkout:state?.checkout};
        return {...body,id:fingerprint(body)};
    }
    private async locked<T>(workspaceID:string,action:(fd:number)=>Promise<T>) {
        const fd=await workspaceLock(this.queue.directory,workspaceID);
        try {return await action(fd);} finally {releaseWorkspaceLock(fd);}
    }
    private requestedReclaimProjection(w:Workspace) {
        const record=readReclaimRequest(this.queue.directory,w.id);
        const finalized=w.permanentReclaim && w.retirement?.phase==='retired' ? this.read(w).purge : undefined;
        const automatic=readReclaimRequest(this.queue.directory,w.id,true);
        const ownerEligible = Boolean(w.managedBy || this.lifecycleOptions.ownerSelfServiceDiscard && this.verifiableLegacyOwnership(w));
        const automaticReady = !automatic || automatic.progress.state==='attention'
            && (!!automatic.progress.permanent || Boolean(this.lifecycleOptions.ownerSelfServiceDiscard));
        return {canRequestReclaim:w.retirement?.retainedRef!=='' && this.archiveActivity && ownerEligible && !w.execution.retireAfterIntegration ? this.policy.allowApply && !!w.branch && w.stage==='ready' && w.execution.mode==='worktree' && !w.execution.candidate && (!w.retirement || !!record?.progress.permanent && record.progress.state==='attention')
            && automaticReady
            && (!record || record.progress.state==='attention') : undefined,
            reclaimRequest:record?.binding===this.binding(w) && record.projectID===this.policy.projectID ? record.progress
                : finalized ? {operationID:finalized.operationID,state:'released' as const,permanent:true as const,source:finalized.source,updatedAt:this.read(w).checkedAt??0} : undefined};
    }

    async requestReclaim(workspaceID:string,ownerID:string,automatic=false):Promise<WorkspaceReclaimProgress> {
        if (this.queue.access.readOnly || !this.policy.allowApply || !this.archiveActivity) error('WORKSPACE_APPLY_DISABLED');
        return this.locked(workspaceID,async()=>{
            await this.authorize();
            const {workspace:w}=this.snapshot(workspaceID);
            if(this.read(w).discard) error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
            this.ownership(w,false,false);
            if (w.execution.mode!=='worktree'||w.execution.candidate) error('WORKTREE_NOT_MANAGED');
            if (w.admission?.choice==='deliver' && this.storedDelivery(w)?.receipt.phase!=='merged') error('WORKSPACE_DELIVERY_MERGE_UNCONFIRMED');
            if(automatic && (!this.policy.remote || !w.managedBy || w.cwd!==join(this.queue.directory,'worktrees',w.id)))
                error('WORKSPACE_APPLY_DISABLED');
            if (!w.managedBy && this.lifecycleOptions.ownerSelfServiceDiscard) this.ensureManagedBy(w);
            return this.queue.transaction((state,cold)=>{
                const current=this.snapshotFor(state,w.id,true,cold).workspace;
                const binding=this.binding(current);
                const manual=readReclaimRequest(this.queue.directory,w.id,false);
                const background=readReclaimRequest(this.queue.directory,w.id,true);
                const previous=manual??background;
                if (previous) {
                    if(previous.ownerID!==ownerID || previous.binding!==binding)
                        error('WORKSPACE_AUTHORIZATION_CHANGED');
                    const policyRotated = previous.policy !== this.policyHash;
                    if (policyRotated && (!this.lifecycleOptions.ownerSelfServiceDiscard || !!current.retirement || !!this.read(current).purge))
                        error('WORKSPACE_AUTHORIZATION_CHANGED');
                    if (automatic && manual && !manual.progress.permanent) error('WORKSPACE_RECLAIM_REQUESTED');
                    if (w.execution.retireAfterIntegration && (manual || previous.progress.permanent)) error('business_acceptance_required');
                    const upgradeToPermanent = !automatic && Boolean(this.lifecycleOptions.ownerSelfServiceDiscard)
                        && !previous.progress.permanent && !current.retirement && !this.read(current).purge;
                    if (upgradeToPermanent || (previous.progress.state==='attention' && (previous.progress.permanent || !current.retirement)) || policyRotated) {
                        const retry = previous.progress.state==='attention';
                        const updatedProgress: WorkspaceReclaimProgress = upgradeToPermanent || retry
                            ? { ...previous.progress, ...(upgradeToPermanent ? { permanent: true as const } : {}), state: 'waiting', reason: undefined, updatedAt: this.now() }
                            : previous.progress;
                        // Wake the original namespace under the exact same operationID.
                        saveReclaimRequest(this.queue.directory,{...previous,policy:this.policyHash,progress:updatedProgress,
                            attempts:retry ? 0 : previous.attempts,nextAt:this.now()},!manual);
                        return updatedProgress;
                    }
                    return previous.progress;
                }
                if (w.execution.retireAfterIntegration) error('business_acceptance_required');
                if(current.retirement) error('WORKSPACE_RETIRED');
                const permanent = current.permanentReclaim || (!automatic && this.lifecycleOptions.ownerSelfServiceDiscard && !this.policy.allowArchive) ? true as const : undefined;
                const progress:WorkspaceReclaimProgress={operationID:hash(automatic?'automatic-archive:v1:'+w.id:'requested-reclaim:v1:'+binding),state:'waiting',...(permanent?{permanent}:{}),updatedAt:this.now()};
                if(automatic) rememberReclaimCreation(this.queue.directory,current);
                saveReclaimRequest(this.queue.directory,{workspaceID:w.id,binding,projectID:w.projectID,ownerID,policy:this.policyHash,
                    progress,nextAt:this.now(),attempts:0},automatic);
                return progress;
            });
        });
    }

    async reconcileAutomaticReclaims(root:string,ownerID:string,recover=false) {
        if(this.queue.access.readOnly||!this.policy.allowApply||!this.archiveActivity) return;
        if (recover && this.lifecycleOptions.ownerSelfServiceDiscard) {
            await this.reconcileAbsentRecords(ownerID);
        }
        await this.processScheduledDiscards(ownerID);
        const now=this.now(), directory=this.queue.directory;
        const scoped=this.queue.transaction(s=>s.workspaces.filter(w=>w.root===this.policy.root && w.projectID===this.policy.projectID
            && this.grantMatches(w) && w.execution.mode==='worktree' && !w.execution.candidate
            && (!!w.managedBy || Boolean(this.lifecycleOptions.ownerSelfServiceDiscard) && this.verifiableLegacyOwnership(w))
            && !w.retirement && (!this.enrolledGrant || !!w.admission) && !w.closeoutHeld && (w.execution.closeout !== 'keep' || !!w.admission)
            && (!w.permanentReclaim || !w.execution.retireAfterIntegration || !s.tasks.some(t => t.workspaceID === w.id && t.grantID === w.grantID))
            && w.cwd===join(directory,'worktrees',w.id)),true);
        const candidates=scoped.flatMap(w=>{
            if(readReclaimRequest(directory,w.id)) return [];
            const record=w.managedBy ? reclaimRecord(directory,w) : undefined;
            return record ? reclaimDueNow(directory,record,now) || recover&&!w.sessionID ? [{w,nextAt:record.nextAt}] : []
                : recover && w.stage==='ready' && existsSync(w.cwd) ? [{w,nextAt:0}] : [];
        }).sort((a,b)=>a.nextAt-b.nextAt||a.w.id.localeCompare(b.w.id));
        // Bound metadata recovery and archive work separately.
        const jobs=await Promise.allSettled(candidates.slice(0,8).map(async ({w})=>{
            if (w.admission?.choice === 'deliver') {
                const snapshot=this.snapshot(w.id), task=snapshot.tasks.at(-1);
                if (task && terminalTask(task)) {
                    const previous=this.storedDelivery(w)?.receipt;
                    const operationID=previous?.operationID ?? hash('automatic-delivery:v1:'+w.id+':'+task.id);
                    let reason:string|undefined;
                    if (snapshot.tasks.length!==1 || snapshot.related.length || snapshot.others.length) reason='queued_running_or_recovery_reference';
                    else if (task.state!=='completed' || !task.dispatched || !task.resultCommit || !task.reportDigest) reason='WORKSPACE_ACCEPTED_RESULT_UNCONFIRMED';
                    else if (task.worktreeDirty!==false) reason='WORKSPACE_UNSAVED_ARTIFACTS';
                    else try {
                        const scope={machineID:this.policy.machineID,projectID:w.projectID,workspaceID:w.id,operationID};
                        const result=await this.deliver(previous ? {...scope,action:'resume-delivery'} :
                            {...scope,action:'start-delivery',requestID:task.requestID,head:task.resultCommit},ownerID);
                        if (result.phase!=='merged' || result.blocker) reason=result.blocker??'WORKSPACE_DELIVERY_MERGE_UNKNOWN';
                    } catch (cause) { reason=cause instanceof ApiError ? cause.code : 'WORKSPACE_DELIVERY_UNCONFIRMED'; }
                    if (reason) {
                        const record=reclaimRecord(directory,w);
                        if (record) saveReclaimStatus(directory,{...record,status:{state:'attention',reason},
                            nextAt:reason==='WORKSPACE_DELIVERY_TARGET_ADVANCED' && !this.storedDelivery(w)?.direct
                                ? this.now()+1000 : Number.MAX_SAFE_INTEGER});
                        return;
                    }
                }
            }
            await this.locked(w.id,async()=>{
                const s0=this.queue.transaction((state,cold)=>this.snapshotFor(state,w.id,true,cold),true);
                let current=s0.workspace;
                if(current.retirement||current.closeoutHeld||readReclaimRequest(directory,w.id))return;
                if(!current.managedBy && this.lifecycleOptions.ownerSelfServiceDiscard && this.verifiableLegacyOwnership(current)) {
                    current = this.ensureManagedBy(current);
                }
                const s=this.queue.transaction((state,cold)=>this.snapshotFor(state,w.id,true,cold),true);
                current = s.workspace;
                rememberReclaimCreation(directory,current);
                const record=reclaimRecord(directory,current);
                if(!record)return;
                if(!existsSync(current.cwd)) {
                    saveReclaimStatus(directory,{...record,status:{state:'attention',reason:'WORKSPACE_RECOVERY_UNCONFIRMED'},nextAt:this.now()+3_600_000});
                    return;
                }
                const preSendClosed = !s.tasks.length && (Boolean(this.failedCreate?.(current)) || s.cancellations.length > 0
                    || (existsSync(join(current.cwd,'.git')) && this.now() - lstatSync(join(current.cwd,'.git')).mtimeMs >= 60_000));
                const reason=current.stage!=='ready'?'task_running':(!s.tasks.length && !preSendClosed)?'WORKSPACE_RESULT_UNCONFIRMED':
                    s.related.length||s.others.length||s.tasks.some(t=>!terminalTask(t))?'queued_running_or_recovery_reference':undefined;
                if(reason) {
                    saveReclaimStatus(directory,{...record,status:{state:'waiting',reason,operationID:record.status.operationID},nextAt:this.now()+300_000});
                    return;
                }
                const binding=this.binding(current), operationID=hash('automatic-archive:v1:'+current.id);
                const usePermanent = Boolean(current.permanentReclaim) || Boolean(this.lifecycleOptions.ownerSelfServiceDiscard);
                saveReclaimRequest(directory,{workspaceID:w.id,binding,projectID:w.projectID,ownerID,policy:this.policyHash,
                    progress:{operationID,state:'waiting',...(usePermanent ? {permanent:true as const} : {}),updatedAt:this.now()},nextAt:this.now(),attempts:0},true);
                saveReclaimStatus(directory,{...record,status:{state:'waiting',operationID},nextAt:this.now()});
            });
        }));
        await this.requestedReclaimDue(root,ownerID,true);
        const failed=jobs.find(job=>job.status==='rejected');
        if (failed?.status==='rejected') throw failed.reason;
    }

    /** Truthfully close out historical records whose checkout, Git registration, temp dir, and dedicated branch are all already gone. */
    async reconcileAbsentRecords(ownerID: string) {
        if (this.queue.access.readOnly || !this.policy.allowApply || !this.lifecycleOptions.ownerSelfServiceDiscard) return 0;
        const candidates = this.queue.transaction(s => s.workspaces.filter(w =>
            w.root === this.policy.root && w.projectID === this.policy.projectID && this.grantMatches(w)
            && Boolean(w.branch) && Boolean(w.baseCommit) && !w.execution.candidate && !w.retirement
            && w.cwd === join(this.queue.directory, 'worktrees', w.id)
            && !existsSync(w.cwd) && !existsSync(w.temporaryDirectory)
            && (!!w.managedBy || this.verifiableLegacyOwnership(w))), true).slice(0, 20);
        if (!candidates.length) return 0;
        let registry: string;
        try { registry = await this.registry(candidates[0]!); } catch { return 0; }
        let reconciled = 0;
        for (const candidate of candidates) {
            if (this.entry(registry, candidate.cwd)) continue;
            try {
                const branchRef = `refs/heads/${candidate.branch}`;
                if (await this.git(candidate.root, ['for-each-ref', '--format=%(refname)', branchRef])) continue;
            } catch { continue; }
            try {
                await this.locked(candidate.id, async () => {
                    await this.authorize();
                    const s0 = this.queue.transaction((state, cold) => this.snapshotFor(state, candidate.id, true, cold), true);
                    let w = s0.workspace;
                    if (w.retirement || s0.related.length || s0.others.length || s0.tasks.some(t => !terminalTask(t) || holdsReviewCheckout(t))) return;
                    if (existsSync(w.cwd) || existsSync(w.temporaryDirectory)) return;
                    const liveReg = await this.registry(w);
                    if (this.entry(liveReg, w.cwd)) return;
                    const branchRef = `refs/heads/${w.branch}`;
                    if (await this.git(w.root, ['for-each-ref', '--format=%(refname)', branchRef])) return;
                    if (!w.managedBy) w = this.ensureManagedBy(w);
                    const r = this.read(w);
                    if (r.discard || r.purge || r.operations.some(op => op.state === 'applying')) return;
                    const operationID = hash('reconcile-absent:v1:' + w.id);
                    const fp = fingerprint({ action: 'reconcile-absent', workspaceID: w.id, ownerID, policy: this.policyHash });
                    const existing = this.receipt(r, operationID, fp);
                    if (existing?.state === 'removed') return;
                    const head = [...s0.tasks].reverse().find(t => t.resultCommit)?.resultCommit ?? w.baseCommit!;
                    const op = { id: operationID, fingerprint: fp, state: 'applying' as const, revision: ++r.revision, head, branch: w.branch, retainedRef: '' };
                    this.add(r, op);
                    this.write(w, r);
                    this.queue.transaction(state => {
                        const current = state.workspaces.find(x => x.id === w.id)!;
                        if (!current.retirement) current.retirement = { operationID, phase: 'retiring', retainedRef: '', retainedCommit: head };
                    });
                    retainReclaimRequestsAfterDiscard(this.queue.directory, w.id);
                    deleteScheduledDiscard(this.queue.directory, w.id);
                    this.finish(w, r, op, 'absence-confirmed');
                    reconciled++;
                });
            } catch { /* Leave any ambiguous record untouched. */ }
        }
        return reconciled;
    }

    /** Continue user-confirmed "delete after task ends" operations automatically under their original operationID. */
    async processScheduledDiscards(ownerID: string) {
        if (this.queue.access.readOnly || !this.discardAllowed() || !this.archiveActivity) return;
        const entries = listScheduledDiscards(this.queue.directory, this.policy.projectID).filter(e => e.ownerID === ownerID);
        for (const entry of entries) {
            try {
                const s = this.snapshot(entry.workspaceID);
                if (s.workspace.retirement?.phase === 'retired') {
                    deleteScheduledDiscard(this.queue.directory, entry.workspaceID);
                    continue;
                }
                const plan = await this.discardPlan(entry.workspaceID, entry.task, entry.create);
                if (!plan.eligible) {
                    if (plan.reasons.length === 1 && plan.reasons[0] === 'live_session_or_process'
                        && s.tasks.length > 0 && s.tasks.every(terminalTask) && !s.related.length && !s.others.length) {
                        const latest = s.tasks.at(-1)!;
                        await this.authorize();
                        requestWorkspaceIdleClose(this.queue.directory, this.policy.machineID, s.workspace, latest, this.now());
                    }
                    saveScheduledDiscard(this.queue.directory, { ...entry, reason: plan.reasons[0] });
                    continue;
                }
                const op = await this.discard(plan, entry.operationID);
                if (op.state === 'removed') {
                    deleteScheduledDiscard(this.queue.directory, entry.workspaceID);
                }
            } catch { /* Keep scheduled discard durable for next tick. */ }
        }
    }

    async reapDerived(root:string, ownerID:string, grants:ReadonlySet<string>,
        review?:{batch:string;operations:{[op:string]:{id:string;policy:string;work:string}}}) {
        type Grant={policy:string;prepared:string;days:number;batch?:string;previousPolicy?:string;authorizedAt?:number;owner?:string};
        const audit={scheduled:[] as {op:string;due:number}[],checked:0, removed:0, releasedBytes:0, receipts:[] as {id:string;op?:string;bytes:number}[], retained:{} as {[reason:string]:number}};
        if(this.queue.access.readOnly || !this.policy.allowApply || !this.policy.allowDiscard || !this.archiveActivity) return audit;
        const ids=this.queue.transaction(s=>s.workspaces.filter(w=>w.projectID===this.policy.projectID && grants.has(w.grantID)
            && w.root===this.policy.root && w.managedBy && w.execution.mode==='worktree' && !w.closeoutHeld
            && (!w.retirement || w.retirement.phase==='retired') && w.stage==='ready').map(w=>[w.id,!!w.retirement] as const),true);
        for(const [id,retired] of ids) try {
            const temp=join(this.queue.directory,'temporary',digest.parse(id));
            if(!retired && !cacheNames(temp).length && !fixtureTempNames(temp).length) continue;
            if(retired && !readReclaimRequest(this.queue.directory,id)?.progress.archive) continue;
            audit.checked++;
            await this.locked(id,async fd=>{
                const initial=this.snapshot(id), w=initial.workspace;
                this.ownership(w,false,false);
                // Recheck cold leases under the same lock as their hot counterparts.
                const check=()=>{
                    const {view:s,history}=this.queue.transaction((state,cold)=>{
                        const view=this.snapshotFor(state,id,false,cold);
                        if(view.others.length) error('WORKSPACE_PEER_REFERENCE');
                        let history=view.tasks;
                        if (retired) {
                            if (!w.sessionID) error('WORKSPACE_RETAINED');
                            const prior=cold!.tasksForSession(w.sessionID).filter(t=>t.workspaceID===id);
                            history=[...prior,...state.tasks.filter(t=>t.workspaceID===id)];
                            if(!history.length || history.some(t=>t.grantID!==w.grantID || t.sessionID!==w.sessionID
                                || !terminalTask(t) || !t.finishedAt || t.sleepLease ||
                                (t.state!=='completed' && this.now()<t.finishedAt+86400000))) error('WORKSPACE_RETAINED');
                        }
                        // A persisted cancellation receipt remains in the ledger after its tasks settle.
                        for(const cancel of state.cancellations.filter(c=>c.grantID===w.grantID&&c.sessionID===w.sessionID)) {
                            if(!cancel.taskIDs.length||cancel.taskIDs.some(key=>!view.tasks.some(t=>t.id===key&&t.state==='cancelled'
                                &&t.finishedAt&&!t.sleepLease))) error('WORKSPACE_PENDING_CANCELLATION');
                        }
                        return {view,history};
                    },true);
                    if(!grants.has(s.workspace.grantID)||this.binding(s.workspace)!==this.binding(w)
                        ||fingerprint(s.workspace.retirement??null)!==fingerprint(w.retirement??null)
                        ||s.workspace.closeoutHeld||s.related.length
                        ||s.tasks.some(t=>t.sessionID!==w.sessionID)||this.taskDigest(initial)!==this.taskDigest(s)
                        ||(!retired && this.now()<disposableAt(s.tasks))) error('WORKSPACE_RETAINED');
                    return history;
                };
                const history=check();
                const jobs:(()=>number)[]=[];
                let op:string|undefined, store:MetadataStore|undefined, approval:Grant|undefined, markExpired=false;
                if(retired) {
                    const request=readReclaimRequest(this.queue.directory,id);
                    const a=request?.progress.archive, days=this.policy.archiveRetentionDays;
                    op=w.retirement?.operationID;
                    if(!request||!op||!digest.safeParse(op).success||!a||request.ownerID!==ownerID||request.binding!==this.binding(w)
                        ||request.progress.operationID!==op||request.progress.state!=='released'
                        ||a.directory!==join(root,op)||a.checkout!==join(root,op,'checkout')
                        ||!existsSync(join(a.directory,'RECOVERY.txt'))) error('WORKSPACE_RETAINED');
                    store=new MetadataStore(a.directory,128*1024,false);
                    const alreadyExpired=Boolean(store.get('expired'));
                    const rawPrepared=store.get('prepared');
                    const prepared=rawPrepared ? z.object({head:commit,work:z.string(),temporary:z.string().optional(),index:commit,retainedRef:z.string(),indexRef:z.string()}).passthrough().parse(rawPrepared) : null;
                    const collectArchiveDerived=async()=>{
                        const isGitTracked=prepared ? async(relPath:string)=>{
                            const out=await this.git(w.root,['ls-tree','-r','--name-only',prepared.head,'--',relPath],fd);
                            return Boolean(out.trim());
                        } : undefined;
                        const derived=await prepareArchiveDerivedCleanup(a.directory,{isGitTracked});
                        jobs.push(...derived.jobs);
                    };
                    if(alreadyExpired) {
                        // Archive checkout already expired; still reclaim any leftover temporary fixture/cache bloat without deleting RECOVERY.txt or metadata.
                        await collectArchiveDerived();
                        if(!jobs.length) return;
                    } else if(!a.integrated||!days||!this.policy.allowArchive||!prepared) {
                        await collectArchiveDerived();
                        if(!jobs.length) error('WORKSPACE_RETAINED');
                    } else {
                        const grant=store.get<Grant>('expiry-grant');
                        const pin=review?.operations[op];
                        let fullExpiryEligible=true;
                        if(!grant) {
                            if(!review||!pin||pin.id!==id||pin.policy!==request.policy||pin.work!==prepared.work) {
                                fullExpiryEligible=false;
                            } else {
                                approval={policy:this.policyHash,previousPolicy:request.policy,owner:hash(ownerID),days,
                                    batch:review.batch,prepared:fingerprint(prepared)};
                            }
                        } else {
                            if(grant.policy!==this.policyHash||grant.days!==days||grant.prepared!==fingerprint(prepared)
                                ||(grant.batch ? grant.previousPolicy!==request.policy||grant.owner!==hash(ownerID)
                                   ||!Number.isSafeInteger(grant.authorizedAt)||grant.authorizedAt!<request.progress.updatedAt
                                   : request.policy!==this.policyHash)) error('WORKSPACE_AUTHORIZATION_CHANGED');
                            const due=(grant.batch?grant.authorizedAt!:request.progress.updatedAt)+days*86400000;
                            if(this.now()<due) { audit.scheduled.push({op,due}); return; }
                        }
                        if(fullExpiryEligible) {
                            if(!prepared.integrated
                                ||prepared.head!==a.commit||prepared.retainedRef!==w.retirement?.retainedRef
                                ||await this.git(w.root,['rev-parse','--verify',prepared.retainedRef],fd)!==prepared.head
                                ||await this.git(w.root,['rev-parse',prepared.head+'^{tree}'],fd)!==prepared.index
                                ||this.entry(await this.registry(w),w.cwd)||existsSync(w.cwd)||existsSync(temp)) error('WORKSPACE_ARCHIVE_CHANGED');
                            await this.git(w.root,['merge-base','--is-ancestor',prepared.head,this.policy.mainRef],fd);
                            if(prepared.temporary) {
                                const path=join(a.directory,'temporary');
                                if(a.temporary!==path||realpathSync(path)!==path) error('WORKSPACE_TEMPORARY_ARTIFACTS');
                                // Keep independent evidence when the clean checkout expires.
                                if(!readdirSync(path).length) jobs.push(removal(path,prepared.temporary));
                            }
                            const admin=join(w.repository,'worktrees',w.id);
                            if(prepared.gitDirectory!==admin) error('WORKSPACE_ARCHIVE_CHANGED');
                            const listing=await this.git(w.root,['ls-tree','-r','-z',prepared.head],fd);
                            jobs.push(removal(a.checkout,prepared.work,undefined,verifiedArchive(admin,listing)));
                            markExpired=true;
                        } else {
                            // Archive not authorized for full checkout expiry; safely trim only rebuildable node_modules, fixture temps, and caches while preserving source & recovery records.
                            await collectArchiveDerived();
                            if(!jobs.length) error('WORKSPACE_RETAINED');
                        }
                    }
                } else {
                    if(w.retirement||w.execution.candidate||w.execution.retireAfterIntegration||readReclaimRequest(this.queue.directory,id)
                        ||!this.entry(await this.registry(w),w.cwd)) error('WORKSPACE_RETAINED');
                    for(const name of cacheNames(temp)) {
                        const path=join(temp,name);
                        const expected=lstatSync(path).isFile() ? '' : archiveTree(path,undefined,true)!;
                        jobs.push(removal(path,expected,name));
                    }
                    for(const name of fixtureTempNames(temp)) {
                        const job=removeFixtureTemp(join(temp,name));
                        if(job) jobs.push(job);
                    }
                }
                if(!approval && !jobs.length) return;
                await this.authorizeCloseout(w);
                const active=await this.archiveActivity!(w,history,op);
                if(!active.confirmed||active.blockers.length) error('WORKSPACE_RETAINED');
                check();
                this.authorizationCurrent();
                if(approval && store && op) {
                    const authorizedAt=this.now();
                    if(!store.claim('expiry-grant',{...approval,authorizedAt})) error('WORKSPACE_AUTHORIZATION_CHANGED');
                    audit.scheduled.push({op,due:authorizedAt+approval.days*86400000});
                    return;
                }
                let bytes=0;
                for(const job of jobs) bytes+=job();
                if(markExpired) store?.set('expired',{operationID:op,at:this.now(),releasedBytes:bytes});
                audit.removed+=jobs.length; audit.releasedBytes+=bytes;
                audit.receipts.push({id,op,bytes});
            });
        } catch(e) {
            const reason=e instanceof ApiError?e.code:'unverified';
            audit.retained[reason]=(audit.retained[reason]??0)+1;
        }
        return audit;
    }

    async requestedReclaimDue(root:string,ownerID:string,automatic=false) {
        if(this.queue.access.readOnly||!this.policy.allowApply||!this.archiveActivity) return;
        const eligible=this.queue.transaction(state=>new Set(state.workspaces.filter(w=>this.grantMatches(w)
            && w.root===this.policy.root && (!this.enrolledGrant || !!w.admission) && !w.closeoutHeld && w.retirement?.retainedRef!=='').map(w=>w.id)),true);
        const due=dueRequestedReclaims(this.queue.directory,this.now(),automatic).filter(record=>record.projectID===this.policy.projectID
            &&record.ownerID===ownerID&&eligible.has(record.workspaceID))
            .sort((a,b)=>a.nextAt-b.nextAt||a.workspaceID.localeCompare(b.workspaceID));
        if(!due.length)return;
        for (const dueItem of due.slice(0, automatic ? 8 : 1))
        await this.locked(dueItem.workspaceID,async(fd)=>{
            let request=readReclaimRequest(this.queue.directory,dueItem.workspaceID,automatic);
            if(!request||request.progress.state==='released'||request.nextAt>this.now()
                && !(automatic&&workspaceReclaimWoken(this.queue.directory,request.workspaceID,request.progress.updatedAt)))return;
            let recoveryLocation:string|undefined;
            let workspace:Workspace|undefined;
            let source:WorkspaceReclaimProgress['source'];
            let releaseMeta: { branchRetained?: true; retainedBranch?: string; releaseKind?: WorkspaceReleaseKind } = {};
            const publish=(state:WorkspaceReclaimProgress['state'],reason?:string,archive?:WorkspaceReclaimProgress['archive'])=>{
                const previous=request!;
                const attempts=previous.progress.reason===reason?Math.min(previous.attempts+1,8):0;
                // A new closeout wake still preempts the timer. External merges
                // without a wake are discovered by the bounded retry.
                const waitingForMerge=automatic && reason==='WORKSPACE_NOT_IN_MAIN';
                const maxDelay=state==='attention' || waitingForMerge ? 1_800_000 : 300_000;
                const nextAt=state==='released'?0:this.now()+Math.min(30_000*2**attempts,maxDelay);
                request={...previous,attempts,nextAt,progress:{operationID:previous.progress.operationID,state,reason,archive,recoveryLocation,permanent:previous.progress.permanent,source,
                    ...(releaseMeta.branchRetained ? { branchRetained: true as const } : {}),
                    ...(releaseMeta.retainedBranch ? { retainedBranch: releaseMeta.retainedBranch } : {}),
                    ...(releaseMeta.releaseKind ? { releaseKind: releaseMeta.releaseKind } : {}),
                    updatedAt:this.now()}};
                saveReclaimRequest(this.queue.directory,request,automatic);
                if ((automatic || previous.progress.permanent) && workspace) {
                    const record=reclaimRecord(this.queue.directory,workspace);
                    if(record) saveReclaimStatus(this.queue.directory,{...record,attempt:attempts,nextAt,
                        status:{state:state==='attention'||state==='released'?state:'waiting',reason:state==='released'&&releaseMeta.branchRetained?'branch_retained':reason,operationID:previous.progress.operationID}});
                }
            };
            try {
                await this.authorize();
                const snapshot=()=>this.queue.transaction((state,cold)=>this.snapshotFor(state,request!.workspaceID,true,cold),true);
                const initial=snapshot(), w=initial.workspace;
                workspace=w;
                if(this.read(w).discard) return;
                if(request.binding!==this.binding(w)) error('WORKSPACE_AUTHORIZATION_CHANGED');
                if(request.policy!==this.policyHash) {
                    if(!this.lifecycleOptions.ownerSelfServiceDiscard || !!w.retirement || !!this.read(w).purge)
                        error('WORKSPACE_AUTHORIZATION_CHANGED');
                    request={...request,policy:this.policyHash};
                    saveReclaimRequest(this.queue.directory,request,automatic);
                }
                const id=request.progress.operationID;
                if(w.retirement&&w.retirement.operationID!==id) {
                    if(w.retirement.phase==='retired'&&this.result(w.id).operation?.state==='removed') {publish('released');return;}
                    error('retirement_in_progress');
                }
                this.ownership(w,false,false);
                const latestTask=initial.tasks.at(-1);
                const failedCreate=automatic&&!latestTask?this.failedCreate?.(w):undefined;
                const preSendClosed = automatic && !latestTask && (Boolean(failedCreate) || initial.cancellations.length > 0
                    || (existsSync(join(w.cwd,'.git')) && this.now() - lstatSync(join(w.cwd,'.git')).mtimeMs >= 60_000));
                if(!(latestTask||preSendClosed) || initial.tasks.some(t=>t.sessionID!==w.sessionID)) error('WORKSPACE_SHARED_TASKS');
                if(initial.others.length || initial.related.length || initial.tasks.some(t=>!terminalTask(t)||t.sleepLease||holdsReviewCheckout(t)))
                    error('queued_running_or_recovery_reference');
                if(w.execution.retireAfterIntegration && (!automatic || (!preSendClosed && request.progress.permanent && !this.lifecycleOptions.ownerSelfServiceDiscard))) error('business_acceptance_required');
                if(request.progress.permanent) {
                    if(!w.permanentReclaim && !this.lifecycleOptions.ownerSelfServiceDiscard) error('WORKSPACE_RECOVERY_UNCONFIRMED');
                    const outcome=await this.permanentlyReclaim(initial,id,fd,latestTask,failedCreate,()=>publish('archiving'),
                        ()=>publish('closing','workspace_idle_close_pending'));
                    if(outcome) {
                        source = outcome.source;
                        releaseMeta = { branchRetained: outcome.branchRetained, retainedBranch: outcome.retainedBranch, releaseKind: outcome.releaseKind };
                        publish('released');
                    }
                    return;
                }
                if([w.cwd,w.root,w.repository,w.temporaryDirectory].some(path=>overlaps(path,root))
                    || inside(root,join(this.queue.directory,'worktrees'))) error('WORKSPACE_ARCHIVE_NOT_INDEPENDENT');
                privateDirectory(root,true);
                const directory=join(root,id);
                const store=new MetadataStore(directory,128*1024);
                const proveArchiveTarget=async(head:string,branch:string)=>{
                    const disposition=this.read(w).disposition;
                    // The read/resolve job uses the configured policy, while the
                    // background adds its pinned remote before rechecking it.
                    const {reclaimRemoteURL,...configuredPolicy}=this.policy;
                    if(disposition?.kind==='integrated' && disposition.proof==='patch-equivalent'
                        && disposition.head===head && (disposition.policy===this.policyHash
                            || reclaimRemoteURL && disposition.policy===fingerprint(configuredPolicy))
                        && disposition.taskDigest===this.taskDigest(initial) && disposition.remoteCommit) {
                        const target=await readReclaimTarget(this.policy);
                        if(target.commit===disposition.remoteCommit
                            && await this.git(w.root,['rev-parse','--verify',disposition.retainedRef],fd)===head)
                            return {...target,head,proof:disposition.proof};
                    }
                    return proveReclaimTarget(this.policy,w.repository,directory,{head,branch,base:w.baseCommit!});
                };
                const preparedSchema=z.strictObject({work:z.string(),temporary:z.string().optional(),index:commit,gitDirectory:absolute,admin:z.string(),
                    head:commit,branch:z.string(),integrated:z.boolean(),proof:dispositionSchema.shape.proof,
                    mainCommit:commit, retainedRef:z.string(),indexRef:z.string(),tasks:digest, thread:z.string().max(128).optional(),
                    fetched:gitArchiveMaterialSchema.optional(),reflog:gitArchiveMaterialSchema.optional()});
                const readPrepared=()=>{const raw=store.get('prepared');return raw?preparedSchema.parse(raw):undefined;};
                let prepared=readPrepared();
                if(prepared)recoveryLocation=directory;
                const retainedHistory=store.get('retained-history');
                if(retainedHistory){
                    await this.verifyGitMaterial(w,directory,id,'history','HEAD-reflog',gitArchiveMaterialSchema.parse(retainedHistory));
                    recoveryLocation=directory;
                }
                if(!prepared) {
                    const activity=await this.archiveActivity!(w,initial.tasks,undefined,!!failedCreate);
                    if(!activity.confirmed) error('activity_unconfirmed');
                    const canAskToClose=activity.blockers.length===1&&activity.blockers[0]==='live_session_or_process'
                        &&latestTask?.state==='completed'&&(automatic||initial.tasks.length===1);
                    if(!automatic&&activity.blockers.length&&!canAskToClose)error(activity.blockers[0]);
                    const git=await this.inspectGit(w,false,undefined,true,true);
                    if(automatic&&git.dirty)error('WORKSPACE_UNSAVED_ARTIFACTS');
                    if(failedCreate&&git.head!==w.baseCommit)error('WORKSPACE_HEAD_CHANGED');
                    let target:Awaited<ReturnType<typeof proveArchiveTarget>>|undefined;
                    try {target=await proveArchiveTarget(git.head,git.branch);}
                    catch(e) {
                        if(!(e instanceof ApiError)||e.code!=='WORKSPACE_NOT_IN_MAIN') throw e;
                        if (automatic && git.head!==w.baseCommit) {
                            await this.authorize();
                            await this.ensureReclaimRef(w,`refs/happy/workspaces/${w.id}/${git.head}`,git.head,fd);
                            throw e;
                        }
                        if(!automatic&&!this.policy.allowArchive) throw e;
                    }
                    if(activity.blockers.length&&!canAskToClose)error(activity.blockers[0]);
                    if(canAskToClose) {
                        await this.authorize();
                        if((target||automatic&&git.head===w.baseCommit) && requestWorkspaceIdleClose(this.queue.directory,this.policy.machineID,w,latestTask,this.now())
                            &&(automatic||workspaceIdleEvidence(this.queue.directory,w.id,latestTask))) {
                            publish('closing','workspace_idle_close_pending');return;
                        }
                        error('live_session_or_process');
                    }
                    const thread=latestTask?workspaceIdleEvidence(this.queue.directory,w.id,latestTask,this.now()):null;
                    if(thread===undefined)error('WORKSPACE_RECOVERY_UNCONFIRMED');
                    // A verified Git history can be retained independently of
                    // a checkout that still contains unarchivable shared files.
                    const reflog=await this.archiveGitMaterial(w,directory,id,'history','HEAD-reflog',git.reflog,fd);
                    if(reflog){
                        await this.verifyGitMaterial(w,directory,id,'history','HEAD-reflog',reflog);
                        this.writeRecoveryFile(join(directory,'GIT-HISTORY.txt'),[
                            'Each HEAD-reflog file is an exact copy of worktree-local Git metadata.',
                            `Pinned commits are under refs/happy/workspace-history/${id}/.`,
                            'This preserves Git history only. Follow the Owner receipt for the status of the workspace and its files.',
                            '',
                        ].join('\n'));
                        store.set('retained-history',reflog);
                        recoveryLocation=directory;
                    }
                    const priorArchive=request.progress.state==='archiving';
                    if(['WORKSPACE_ARCHIVE_LIMIT','WORKSPACE_ARCHIVE_UNSUPPORTED_FILE'].includes(request.progress.reason??'')) {
                        // Reject external aliases on a retry without hashing gigabytes of shared files.
                        archiveTree(w.cwd,undefined,true);
                        archiveTree(w.temporaryDirectory,undefined,true);
                    }
                    if(!priorArchive)publish('archiving');
                    const work=archiveTree(w.cwd), temporary=archiveTree(w.temporaryDirectory);
                    if(!work) error('WORKSPACE_ARCHIVE_CHANGED');
                    const index=await this.reclaimIndex(w,directory,fd);
                    const gitDirectory=await this.reclaimGitDirectory(w,fd),admin=archiveTree(gitDirectory,'happy-reclaim:'+id);
                    if(!admin)error('WORKSPACE_ARCHIVE_CHANGED');
                    const retainedRef=`refs/happy/workspaces/${w.id}/${git.head}`,indexRef=`refs/happy/workspace-index/${id}/${index}`;
                    await this.ensureReclaimRef(w,retainedRef,git.head,fd);
                    await this.ensureReclaimRef(w,indexRef,index,fd);
                    if(automatic) {
                        const results=new Set(initial.tasks.map(t=>t.resultCommit));
                        results.delete(git.head);
                        if(results.size>64)error('WORKSPACE_REFLOG_UNCONFIRMED');
                        for(const result of results) if(result) await this.ensureReclaimRef(w,`refs/happy/workspace-history/${id}/${result}`,result,fd);
                    }
                    const fetched=await this.archiveGitMaterial(w,directory,id,'fetch','FETCH_HEAD',git.fetched,fd);
                    prepared=preparedSchema.parse({work,temporary,index,gitDirectory,admin,fetched,reflog,head:git.head,branch:git.branch,integrated:!!target,
                        proof:target?.proof??'retained-ref',mainCommit:target?.commit??git.mainCommit,retainedRef,indexRef,tasks:this.taskDigest(initial),thread:thread??undefined});
                    store.set('prepared',prepared);
                    // No expiry is inferred for legacy archives or worktrees containing anything extra.
                    if(this.policy.allowDiscard && this.policy.allowArchive && this.policy.archiveRetentionDays
                        && target && !git.dirty && !await this.git(w.cwd,['status','--porcelain=v1','--ignored','-uall'],fd)
                        && archiveTree(w.cwd)===work)
                        store.claim('expiry-grant',{policy:this.policyHash,prepared:fingerprint(prepared),days:this.policy.archiveRetentionDays});
                    recoveryLocation=directory;
                }
                const original=prepared;
                if(fingerprint(readPrepared())!==fingerprint(original)) error('WORKSPACE_ARCHIVE_CHANGED');
                if(original.tasks!==this.taskDigest(snapshot())) {
                    if(automatic && !w.retirement && !this.read(w).operations.some(op=>op.id===id)
                        && !lstatSync(join(directory,'checkout'),{throwIfNoEntry:false}) && !lstatSync(join(directory,'temporary'),{throwIfNoEntry:false})) {
                        store.delete('prepared');
                        error('WORKSPACE_ARCHIVE_SETTLING');
                    }
                    error('WORKSPACE_ARCHIVE_CHANGED');
                }
                if(await this.git(w.root,['rev-parse','--verify',original.retainedRef])!==original.head
                    || await this.git(w.root,['rev-parse','--verify',original.indexRef+'^{tree}'])!==original.index) error('WORKSPACE_ARCHIVE_CHANGED');
                await this.verifyGitMaterial(w,directory,id,'fetch','FETCH_HEAD',original.fetched);
                await this.verifyGitMaterial(w,directory,id,'history','HEAD-reflog',original.reflog);
                const checkout=join(directory,'checkout'),temporaryPath=join(directory,'temporary');
                const wExists=!!lstatSync(w.cwd,{throwIfNoEntry:false}), tExists=!!lstatSync(w.temporaryDirectory,{throwIfNoEntry:false});
                if(wExists || tExists) {
                    const live=await this.archiveActivity!(w,initial.tasks,undefined,!!failedCreate);
                    if(!live.confirmed)error('activity_unconfirmed');
                    if(live.blockers.length)error(live.blockers[0]);
                }
                if (wExists) {
                    const current=await this.inspectGit(w,false,undefined,true,true);
                    if(current.head!==original.head||current.branch!==original.branch
                        ||await this.reclaimIndex(w,directory,fd)!==original.index) error('WORKSPACE_ARCHIVE_CHANGED');
                } else if (!w.retirement) error('WORKSPACE_RECOVERY_UNCONFIRMED');
                if (original.integrated && wExists) {
                    const confirm=await readReclaimTarget(this.policy);
                    if(confirm.commit!==original.mainCommit) await proveArchiveTarget(original.head,original.branch);
                }
                if(wExists&&!w.retirement&&!this.read(w).operations.some(op=>op.id===id)
                    && !lstatSync(checkout,{throwIfNoEntry:false})&&!lstatSync(temporaryPath,{throwIfNoEntry:false})
                    && (archiveTree(w.cwd)!==original.work||archiveTree(w.temporaryDirectory)!==original.temporary
                        ||archiveTree(original.gitDirectory,'happy-reclaim:'+id)!==original.admin
                        ||(await this.fetchedHistory(w.cwd,original.gitDirectory))?.digest!==original.fetched?.digest
                        ||(original.reflog&&this.reflogMaterial(original.gitDirectory)?.digest!==original.reflog.digest))) {
                    // Nothing moved. A new snapshot may safely include the new
                    // file on a later tick while this intent stays stable.
                    store.delete('prepared');
                    error('WORKSPACE_ARCHIVE_SETTLING');
                }
                await this.authorize();
                const current=this.read(w);
                let operation=current.operations.find(op=>op.id===id);
                if(operation?.state!=='removed') {
                    if(!operation) {
                        current.disposition=dispositionSchema.parse({kind:automatic&&original.head===w.baseCommit?'no-change':original.integrated?'integrated':'archived',head:original.head,
                            mainCommit:original.mainCommit,remoteCommit:original.integrated?original.mainCommit:undefined,proof:original.proof,
                            retainedRef:original.retainedRef,policy:this.policyHash,source:(automatic?'automatic-archive:':'one-click:')+id,recordedAt:this.now(),
                            taskDigest:original.tasks,sourceTaskID:latestTask?.id??w.id,sourceRequestID:latestTask?.requestID??failedCreate});
                        operation={id,fingerprint:fingerprint(original),state:'applying',revision:++current.revision,
                            head:original.head,branch:original.branch,retainedRef:original.retainedRef};
                        this.add(current,operation);this.write(w,current);
                    } else if (operation.fingerprint!==fingerprint(original)||operation.state!=='applying') error('WORKSPACE_ARCHIVE_CHANGED');
                    this.queue.transaction((state,cold)=>{
                        const next=this.snapshotFor(state,w.id,true,cold), retirement=next.workspace.retirement;
                        if(this.taskDigest(next)!==original.tasks||retirement&&retirement.operationID!==id) error('WORKSPACE_ARCHIVE_CHANGED');
                        if(!retirement) next.workspace.retirement={operationID:id,phase:'retiring',retainedRef:original.retainedRef,retainedCommit:original.head};
                    });
                }
                if(wExists || tExists) {
                    const finalActivity=await this.archiveActivity!(w,initial.tasks,undefined,!!failedCreate);
                    if(!finalActivity.confirmed)error('activity_unconfirmed');
                    if(finalActivity.blockers.length)error(finalActivity.blockers[0]);
                }
                this.authorizationCurrent();
                // The original trees move out of Git's reach. A normal, non-force
                // Git remove then clears only the resulting missing registration.
                archiveMove(w.temporaryDirectory,temporaryPath,original.temporary);
                archiveMove(w.cwd,checkout,original.work);
                const registry=this.entry(await this.registry(w),w.cwd);
                if(registry) {
                    if(resolve(original.gitDirectory,'..')!==join(w.repository,'worktrees')) error('WORKSPACE_REGISTRY_CHANGED');
                    if(!registry.split('\n').includes('HEAD '+original.head) || !registry.split('\n').includes('branch refs/heads/'+original.branch)
                        || /\nlocked(?: |$)/.test(registry)) error('WORKSPACE_REGISTRY_CHANGED');
                    const retainedActivity=await this.archiveActivity!(w,initial.tasks,id,!!failedCreate);
                    if(!retainedActivity.confirmed) error('activity_unconfirmed');
                    if(retainedActivity.blockers.length) error(retainedActivity.blockers[0]);
                    await withArchiveIndexFence(original.gitDirectory,original.admin,id,async()=>{
                        this.authorizationCurrent();
                        if(lstatSync(w.cwd,{throwIfNoEntry:false})) error('WORKSPACE_ARCHIVE_CHANGED');
                        if(await this.git(w.root,['rev-parse','--verify','refs/heads/'+original.branch],fd)!==original.head)
                            error('WORKSPACE_ARCHIVE_CHANGED');
                        await this.git(w.root,['worktree','remove','--',w.cwd],fd);
                    });
                }
                if(lstatSync(w.cwd,{throwIfNoEntry:false})||this.entry(await this.registry(w),w.cwd)) error('WORKSPACE_REMOVAL_UNCONFIRMED');
                this.writeRecoveryFile(join(directory,'RECOVERY.txt'),this.reclaimRecoveryGuide(w,original,checkout,id));
                if(operation.state!=='removed') this.finish(w,current,operation,registry?'git-confirmed':'absence-after-intent');
                publish('released',undefined,{directory,checkout,temporary:original.temporary?temporaryPath:undefined,
                    commit:original.head,indexRef:original.indexRef,integrated:original.integrated});
            } catch(error) {
                const reason=error instanceof ApiError?error.code:request.progress.permanent?'WORKSPACE_REMOVAL_UNCONFIRMED':'WORKSPACE_ARCHIVE_UNAVAILABLE';
                publish(['queued_running_or_recovery_reference','activity_unconfirmed','live_session_or_process','sleeping_session','open_file_reference',
                    'process_entrypoint_reference','mount_reference','WORKSPACE_REMOTE_UNCONFIRMED','WORKSPACE_NOT_IN_MAIN','retirement_in_progress','WORKSPACE_ARCHIVE_SETTLING'].includes(reason)
                    ?'waiting':'attention',reason);
            }
        });
    }

    private async permanentlyReclaim(initial:Snapshot, operationID:string, fd:number, task?:QueueTask, failedCreate?:string,
        removing:()=>void=()=>{}, closing?:()=>void, acceptedHead?:string, acceptance?:string): Promise<{ source: NonNullable<WorkspaceReclaimProgress['source']>; branchRetained?: true; retainedBranch?: string; releaseKind: 'merged'|'branch-retained'|'no-change' } | undefined> {
        let w=initial.workspace;
        await this.authorizeCloseout(w);
        if(process.env.HAPPY_DERIVED_ROOTS?.split(':').includes(w.root) && initial.tasks.some(t=>
            (t.state==='failed'||t.state==='cancelled') && (!t.finishedAt || this.now()-t.finishedAt<86400000))
            && existsSync(w.temporaryDirectory) && readdirSync(w.temporaryDirectory).length) error('WORKSPACE_TEMPORARY_ARTIFACTS');
        if (w.admission && !failedCreate && task) {
            if (w.admission.choice === 'deliver') {
                if (!task.reportDigest || initial.tasks.some(t=>!t.reportDigest)) error('WORKSPACE_REPORT_UNCONFIRMED');
                const receipt = this.storedDelivery(w)?.receipt;
                if (receipt?.phase !== 'merged' || receipt.testExitCode !== 0 || receipt.head !== task.resultCommit
                    || !receipt.mergedTarget || receipt.blocker) error('WORKSPACE_DELIVERY_RELEASE_UNCONFIRMED');
                if(this.policy.delivery?.strategy==='direct' && (!receipt.localMain || receipt.localMain.state==='pending'))
                    error('WORKSPACE_DELIVERY_LOCAL_MAIN_BLOCKED');
            }
        }
        if(!this.archiveActivity || !w.branch) error('WORKTREE_NOT_MANAGED');
        if (!w.managedBy && this.lifecycleOptions.ownerSelfServiceDiscard && this.verifiableLegacyOwnership(w)) {
            w = this.ensureManagedBy(w);
        }
        this.ownership(w,false,false);
        const current=this.read(w), marker='happy-permanent-reclaim:'+operationID;
        if(current.discard) error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
        const taskState=this.taskDigest(initial);
        const snapshot=()=>this.queue.transaction((s,cold)=>this.snapshotFor(s,w.id,true,cold),true);
        const identity=(path:string)=>{
            const stat=lstatSync(path,{throwIfNoEntry:false});
            if(!stat) return;
            if(!stat.isDirectory() || stat.uid!==process.getuid!() || realpathSync(path)!==path)
                error('WORKSPACE_PATH_CHANGED');
            return `${stat.dev}:${stat.ino}`;
        };
        const validateParents=()=>{
            privateDirectory(dirname(w.cwd));
            if(lstatSync(dirname(w.temporaryDirectory),{throwIfNoEntry:false})) privateDirectory(dirname(w.temporaryDirectory));
        };
        validateParents();
        if([w.root,w.repository,realpathSync(process.cwd()),...this.policy.protectedDirectories.map(p=>existsSync(p)?realpathSync(p):p)]
            .some(path=>overlaps(w.temporaryDirectory,path))) error('WORKSPACE_PROTECTED_DIRECTORY');
        const activity=async()=>{
            const live=await this.archiveActivity!(w,initial.tasks,undefined,!!failedCreate || !initial.tasks.length);
            if(!live.confirmed) error('activity_unconfirmed');
            return live.blockers;
        };
        const inspect=async()=>{
            const git=await this.inspectGit(w,false,undefined,true,true,marker);
            if(acceptedHead&&git.head!==acceptedHead || failedCreate&&git.head!==w.baseCommit)
                error('WORKSPACE_HEAD_CHANGED');
            if(!this.lifecycleOptions.ownerSelfServiceDiscard && git.branch!==w.branch) error('WORKSPACE_HEAD_CHANGED');
            // Some package installs set the executable bit on a tracked binary. Accept only
            // an unstaged mode change whose exact blob and mode are already on the pinned main.
            let modeChange:string|undefined;
            if(git.dirty) {
                if(!w.permanentReclaim || !this.policy.remote || !this.lifecycleOptions.ownerSelfServiceDiscard
                    || await this.git(w.cwd,['-c','core.fileMode=false','status','--porcelain=v1','-uall','--ignore-submodules=none'],fd))
                    error('WORKSPACE_UNSAVED_ARTIFACTS');
                const raw=await this.git(w.cwd,['diff','--raw','--no-abbrev','--no-ext-diff','--'],fd);
                const change=/^:100644 100755 ([a-f0-9]{40,64}) 0+ M\t([a-zA-Z0-9._/-]+)$/.exec(raw);
                if(!change || await this.git(w.cwd,['hash-object','--no-filters','--',change[2]],fd)!==change[1])
                    error('WORKSPACE_UNSAVED_ARTIFACTS');
                modeChange='100755 blob '+change[1]+'\t'+change[2];
            }
            if(git.ignored && (!w.permanentReclaim || hasProtectedIgnoredArtifact(git.ignoredEntries)))
                error('WORKSPACE_UNSAVED_ARTIFACTS');
            const gitDirectory=await this.reclaimGitDirectory(w,fd);
            const admin=identity(gitDirectory);
            if(!admin) error('WORKSPACE_REGISTRY_CHANGED');
            // Check both worktree and checked-out branch history before removing.
            const branchLog=this.reflogMaterial(w.repository,join(w.repository,'logs','refs','heads',git.branch));
            const original=this.readGitArchiveFile(join(gitDirectory,'ORIG_HEAD'))?.toString().trim();
            const branchHeads=(await this.git(w.cwd,['reflog','show','--format=%H','-n','1001','refs/heads/'+git.branch],fd).catch(()=>'')).split('\n').filter(Boolean);
            const history=[...new Set([...branchHeads,...(branchLog?.commits??[]),...(git.reflog?.commits??[]),...(git.fetched?.commits??[]),
                ...(original?[original]:[]),...initial.tasks.flatMap(t=>t.resultCommit?[t.resultCommit]:[])])];
            if(branchHeads.length>=1001 || history.length>1100) error('WORKSPACE_REFLOG_UNCONFIRMED');
            const reflogOrphans = history.length ? (await this.git(w.cwd,['rev-list','--max-count=33',...history,'--not',git.head,
                '--exclude=refs/heads/'+git.branch,'--branches','--tags','--remotes'],fd)).split('\n').filter(Boolean) : [];
            if (reflogOrphans.length) {
                let allSuperseded = Boolean(this.lifecycleOptions.ownerSelfServiceDiscard && reflogOrphans.length <= 32);
                if (allSuperseded) {
                    for (const orphan of reflogOrphans) {
                        const cherry = await this.git(w.cwd, ['cherry', git.head, orphan, `${orphan}^`], fd).catch(() => '');
                        if (cherry.trim() !== `- ${orphan}`) { allSuperseded = false; break; }
                    }
                }
                if (!allSuperseded) error('WORKSPACE_REFLOG_ONLY_RESULTS');
            }
            return { head:git.head, branch:git.branch, ignored:git.ignored, modeChange,
                git:fingerprint({identity:git.identity,history,...(modeChange?{modeChange}:{}),branchLog:branchLog?.digest,fetched:git.fetched?.digest}),
                registry:git.registry, gitDirectory, admin };
        };
        let expected=current.purge;
        let op=current.operations.find(value=>value.id===operationID);
        const fp=(value:PermanentReclaim)=>fingerprint({value,acceptance,policy:this.policyHash});
        if(expected && (expected.operationID!==operationID || expected.tasks!==taskState || op?.fingerprint!==fp(expected)))
            error('WORKSPACE_OPERATION_CONFLICT');
        if(op?.state==='removed' && expected) {
            return { source: expected.source, ...(expected.preserveBranch ? { branchRetained: true as const, retainedBranch: expected.branch } : {}),
                releaseKind: expected.releaseKind ?? (expected.preserveBranch ? 'branch-retained' : 'merged') };
        }
        if(!expected && (op || w.retirement || current.disposition)) error('retirement_in_progress');
        const present=!!identity(w.cwd);
        const temporary=identity(w.temporaryDirectory);
        if(!present && (!expected || w.retirement?.operationID!==operationID || temporary))
            error('WORKSPACE_RECOVERY_UNCONFIRMED');
        let confirmedModeChange=false;
        const blockers=present?await activity():[];
        const canIdleClose = blockers.length === 1 && blockers[0] === 'live_session_or_process' && !!task && terminalTask(task) && !!closing;
        if(blockers.length && !canIdleClose) error(blockers[0]);
        if(present) {
            const observed=await inspect();
            if(expected && (expected.head!==observed.head || expected.branch!==observed.branch || expected.git!==observed.git
                || expected.registry!==observed.registry || expected.gitDirectory!==observed.gitDirectory || expected.admin!==observed.admin))
                error('WORKSPACE_PLAN_CHANGED');
            if(!w.baseCommit) error('WORKTREE_NOT_MANAGED');
            const isNoChange = observed.head === w.baseCommit;
            if (!isNoChange && !initial.tasks.length) error('WORKSPACE_HEAD_CHANGED');
            const scratch=join(this.queue.directory,'workspace-reclaim-proof',w.id);
            privateDirectory(scratch,true);
            let target:ReclaimTarget | undefined;
            try {
                if (this.policy.remote) {
                    try {
                        target=await proveReclaimTarget(this.policy,w.repository,scratch,{head:observed.head,branch:observed.branch,base:w.baseCommit}, Boolean(this.lifecycleOptions.ownerSelfServiceDiscard));
                    } catch (cause) {
                        if (!(cause instanceof ApiError) || !['WORKSPACE_NOT_IN_MAIN','WORKSPACE_REMOTE_UNCONFIRMED'].includes(cause.code)) throw cause;
                        if (cause.code === 'WORKSPACE_REMOTE_UNCONFIRMED' && !isNoChange && !this.lifecycleOptions.ownerSelfServiceDiscard) throw cause;
                    }
                }
                if (!target && !observed.modeChange && (!this.policy.remote || isNoChange)) {
                    // Check local mainRef only for no-change checkouts or local-only repos without a configured remote.
                    try {
                        const localMain = await this.git(w.root, ['rev-parse', '--verify', this.policy.mainRef + '^{commit}'], fd);
                        const localProof = await integrationProof(w.root, observed.head, localMain, w.baseCommit);
                        if (localProof === 'ancestor' || localProof === 'exact-content') {
                            target = { commit: localMain, remoteURL: this.policy.reclaimRemoteURL ?? w.root, head: observed.head, proof: localProof };
                        } else if (!this.policy.remote && !isNoChange) {
                            try {
                                await this.git(w.root, ['merge-base', '--is-ancestor', w.baseCommit, localMain], fd);
                                if (!await this.git(w.root, ['rev-list', '--merges', `${localMain}..${observed.head}`], fd)) {
                                    const cherry = await this.git(w.root, ['cherry', localMain, observed.head, w.baseCommit], fd);
                                    const count = Number(await this.git(w.root, ['rev-list', '--count', `${localMain}..${observed.head}`], fd));
                                    if (count > 0 && cherry && cherry.split('\n').length === count && cherry.split('\n').every(line => line.startsWith('- ')))
                                        target = { commit: localMain, remoteURL: w.root, head: observed.head, proof: 'patch-equivalent' };
                                }
                            } catch { /* Not merged locally. */ }
                        }
                    } catch { /* Local main unavailable. */ }
                }
            } finally { rmSync(scratch,{recursive:true,force:true}); }
            if(observed.modeChange) {
                if(!target || await this.git(w.root,['ls-tree',target.commit,'--',observed.modeChange.split('\t')[1]],fd)!==observed.modeChange)
                    error('WORKSPACE_UNSAVED_ARTIFACTS');
                confirmedModeChange=true;
            }
            let releaseKind: 'merged'|'branch-retained'|'no-change';
            const detached = observed.registry.split('\n').includes('detached');
            if (detached && !target) error('WORKSPACE_NOT_IN_MAIN');
            let preserveBranch = detached || !this.isDedicatedBranch(w, observed.branch);
            let source: NonNullable<WorkspaceReclaimProgress['source']>;
            if (isNoChange) {
                releaseKind = 'no-change';
                source = { repository: target?.remoteURL ?? w.root, commit: observed.head, ref: this.policy.mainRef };
            } else if (target) {
                releaseKind = 'merged';
                source = { repository: target.remoteURL, commit: target.proof === 'ancestor' ? observed.head : target.commit, ref: this.policy.mainRef };
            } else if (!w.execution.retireAfterIntegration && this.lifecycleOptions.ownerSelfServiceDiscard) {
                // Clean local-branch-only commits: never drop ignored files when removing physical checkout.
                if (observed.ignored) error('WORKSPACE_UNSAVED_ARTIFACTS');
                // Preserve reachable branch + safety ref, release physical checkout.
                releaseKind = 'branch-retained';
                preserveBranch = true;
                source = { repository: w.root, commit: observed.head, ref: `refs/heads/${observed.branch}` };
            } else {
                error('WORKSPACE_NOT_IN_MAIN');
            }
            if(blockers.length) {
                await this.authorize();
                if(task && requestWorkspaceIdleClose(this.queue.directory,this.policy.machineID,w,task,this.now())) {
                    closing?.();return;
                }
                error(blockers[0]);
            }
            if(task && workspaceIdleEvidence(this.queue.directory,w.id,task,this.now())===undefined)
                error('WORKSPACE_RECOVERY_UNCONFIRMED');
            await this.authorizeCloseout(w);
            if (releaseKind === 'branch-retained') {
                await this.ensureReclaimRef(w, `refs/happy/workspaces/${w.id}/${observed.head}`, observed.head, fd);
            }
            if(!expected) {
                const { ignored: _ignored, modeChange: _modeChange, ...purgeObserved } = observed;
                expected=purgeSchema.parse({...purgeObserved,operationID,tasks:taskState,temporary,source,
                    ...(preserveBranch ? { preserveBranch: true } : {}), releaseKind});
                op={id:operationID,fingerprint:fp(expected),state:'applying',revision:++current.revision,head:expected.head,branch:expected.branch,
                    ...(releaseKind === 'branch-retained' ? { retainedRef: `refs/happy/workspaces/${w.id}/${observed.head}` } : {})};
                this.add(current,op);current.purge=expected;this.write(w,current);
            }
        }
        if(!expected || !op || op.state!=='applying') error('WORKSPACE_RECOVERY_UNCONFIRMED');
        const intent=expected;
        const retainedRef = intent.releaseKind === 'branch-retained' ? `refs/happy/workspaces/${w.id}/${intent.head}` : intent.source.ref;
        this.queue.transaction((state,cold)=>{
            const next=this.snapshotFor(state,w.id,true,cold), retirement=next.workspace.retirement;
            if(this.taskDigest(next)!==intent.tasks || retirement&&retirement.operationID!==operationID)
                error('WORKSPACE_PLAN_CHANGED');
            if(!retirement) next.workspace.retirement={operationID,phase:'retiring',retainedCommit:intent.releaseKind==='branch-retained'?intent.head:intent.source.commit,retainedRef};
        });
        removing();
        const registered=this.entry(await this.registry(w),w.cwd);
        if(registered && (registered!==intent.registry || identity(intent.gitDirectory)!==intent.admin))
            error('WORKSPACE_REGISTRY_CHANGED');
        if(present&&!registered || !registered&&identity(intent.gitDirectory)) error('WORKSPACE_REGISTRY_CHANGED');
        const keepBranch = Boolean(intent.preserveBranch) || !this.isDedicatedBranch(w, intent.branch);
        const removal=await this.removeReclaimFiles(w,intent,fd,registered,marker,async()=>{
            await this.authorizeCloseout(w);
            if(present) {
                const next=await inspect();
                if(next.git!==intent.git || next.admin!==intent.admin || next.gitDirectory!==intent.gitDirectory)
                    error('WORKSPACE_PLAN_CHANGED');
                const live=await activity();
                if(live.length) error(live[0]);
            } else if(identity(w.cwd)) error('WORKSPACE_PATH_CHANGED');
            this.authorizationCurrent();
            if(this.taskDigest(snapshot())!==intent.tasks) error('WORKSPACE_PLAN_CHANGED');
            validateParents();
            const temp=identity(w.temporaryDirectory);
            if(temp && temp!==intent.temporary) error('WORKSPACE_PATH_CHANGED');
            return temp;
        }, undefined, { forceWorktreeRemove: false, keepBranch, confirmedModeChange });
        if (intent.releaseKind === 'branch-retained') {
            // Verify both the local branch and safety ref still resolve to the committed HEAD.
            const liveBranch = await this.git(w.root, ['rev-parse', '--verify', `refs/heads/${intent.branch}`], fd);
            const liveSafety = await this.git(w.root, ['rev-parse', '--verify', `refs/happy/workspaces/${w.id}/${intent.head}`], fd);
            if (liveBranch !== intent.head || liveSafety !== intent.head) error('WORKSPACE_RECOVERY_UNCONFIRMED');
        }
        this.finish(w,current,op,removal);
        return { source: intent.source, ...(intent.releaseKind === 'branch-retained' ? { branchRetained: true as const, retainedBranch: intent.branch } : {}),
            releaseKind: intent.releaseKind ?? 'merged' };
    }

    private discardIdentity(path:string) {
        const stat=lstatSync(path,{throwIfNoEntry:false,bigint:true});
        if(!stat) return;
        if(!stat.isDirectory()||stat.uid!==BigInt(process.getuid!())||realpathSync(path)!==path) error('WORKSPACE_PATH_CHANGED');
        return `${stat.dev}:${stat.ino}`;
    }

    private discardOwnership(w:Workspace) {
        if(w.temporaryDirectory!==join(this.queue.directory,'temporary',w.id)) error('WORKSPACE_TEMP_BINDING_CHANGED');
        this.discardIdentity(w.temporaryDirectory);
        this.ownership(w,false,false);
    }

    private discardPaths(w:Workspace, gitDirectory?:string) {
        this.discardOwnership(w);
        privateDirectory(dirname(w.cwd));
        if(lstatSync(dirname(w.temporaryDirectory),{throwIfNoEntry:false})) privateDirectory(dirname(w.temporaryDirectory));
        const protectedPaths=this.policy.protectedDirectories.map(p=>existsSync(p)?realpathSync(p):p);
        const paths=[w.cwd,w.temporaryDirectory,...(gitDirectory?[gitDirectory]:[])];
        if([w.cwd,w.temporaryDirectory].some(path=>protectedPaths.some(p=>overlaps(path,p)))
            || (gitDirectory && protectedPaths.some(p=>inside(p,gitDirectory)))
            || overlaps(w.temporaryDirectory,w.root) || overlaps(w.temporaryDirectory,w.repository)
            || inside(realpathSync(process.cwd()),w.temporaryDirectory)) error('WORKSPACE_PROTECTED_DIRECTORY');
        // A bind mount can share a device number. Check mountpoints even
        // when rm's --one-file-system would see the same filesystem.
        if(process.platform!=='linux') error('activity_unconfirmed');
        if(readFileSync('/proc/self/mountinfo','utf8').split('\n').filter(Boolean).some(line=>{
            const path=line.split(' ')[4].replace(/\\([0-7]{3})/g,(_,octal)=>String.fromCharCode(parseInt(octal,8)));
            return paths.some(target=>inside(path,target));
        })) error('mount_reference');
        return {checkout:this.discardIdentity(w.cwd),temporary:this.discardIdentity(w.temporaryDirectory),admin:gitDirectory?this.discardIdentity(gitDirectory):undefined};
    }

    private async verifyDiscardGitDirectory(w:Workspace,gitDirectory:string,fd?:number,allowMissingCheckout=false) {
        const dotgit=join(w.cwd,'.git');
        const backlink=this.readGitArchiveFile(join(gitDirectory,'gitdir'))?.toString().trim();
        const marker=lstatSync(dotgit,{throwIfNoEntry:false});
        if(backlink!==dotgit || (!marker ? !allowMissingCheckout
            : !marker.isFile() || realpathSync(dotgit)!==dotgit || await this.reclaimGitDirectory(w,fd)!==gitDirectory))
            error('WORKSPACE_REGISTRY_CHANGED');
        return !!marker;
    }

    async cardAction(request: WorkspaceCardAction, adoption?:WorkspaceAdmission, ownerID?:string) {
        const workspaceID=hash(request.grantID+'\n'+request.createRequestID);
        const receipt={workspaceID,operationID:request.operationID,action:request.action};
        const fp=fingerprint(request);
        return this.locked(workspaceID,async()=>{
            await this.authorize();
            const s=this.snapshot(workspaceID), w=s.workspace, t=s.tasks.find(row=>row.id===request.task.queueID);
            const previous=w.closeoutOperations?.find(op=>op.id===request.operationID);
            if(previous && previous.fingerprint!==fp) error('WORKSPACE_OPERATION_CONFLICT');
            const wake = () => {
                const current=this.snapshot(w.id).workspace;
                if (current.closeoutHeld || current.closeoutOperations?.at(-1)?.id!==request.operationID) return;
                rememberReclaimCreation(this.queue.directory,current);
                const status=reclaimRecord(this.queue.directory,current);
                if(status && status.status.state!=='released') saveReclaimStatus(this.queue.directory,{...status,nextAt:0});
                for (const automatic of [false,true]) {
                    const pending=readReclaimRequest(this.queue.directory,w.id,automatic);
                    if (pending && pending.progress.state!=='released') saveReclaimRequest(this.queue.directory,{...pending,nextAt:0},automatic);
                }
                wakeWorkspaceReclaim(this.queue.directory,w.id);
            };
            if(previous) {wake();return receipt;}
            if(w.root!==this.policy.root || w.grantID!==request.grantID || w.projectID!==request.projectID
                || w.managedBy?.machineID!==request.machineID || w.managedBy.uid!==process.getuid!()
                || w.createRequestID && w.createRequestID!==request.createRequestID || w.stage!=='ready'
                || w.cwd!==request.directory || w.baseCommit!==request.baseCommit || w.execution.mode!=='worktree'
                || w.branch!=='dot-task/'+w.id || w.execution.candidate || w.sessionID!==request.task.sessionID
                || !t || t.sessionID!==request.task.sessionID
                || s.tasks.length!==1 && request.action!=='retry-closeout'
                || t.requestID!==request.task.requestID || t.id!==hash(w.grantID+'\n'+t.requestID))
                error('WORKSPACE_TASK_DISCARD_BINDING');
            const created=recoverWorkspaceIdentity(this.queue,w,workspaceID);
            if(!created || created.directory!==w.cwd || created.repository!==w.repository || created.branch!==w.branch || created.baseCommit!==w.baseCommit)
                error('WORKSPACE_CREATION_EVIDENCE_REQUIRED');
            if (request.action==='sync-local-main') {
                const delivery=this.storedDelivery(w);
                if (!ownerID || !delivery || delivery.ownerID!==ownerID || !this.deliveryPolicyMatches(w,delivery)
                    || delivery.requestID!==t.requestID || delivery.receipt.operationID!==request.operationID || delivery.receipt.head!==t.resultCommit)
                    error('WORKSPACE_DELIVERY_AUTHORIZATION_REQUIRED');
                await this.authorizeCloseout(w);
                await this.checkLocalMain(w,delivery);
                return receipt;
            }
            const record=this.read(w), pending=readReclaimRequest(this.queue.directory,w.id);
            if (record.discard || request.action!=='retry-closeout' && (w.retirement || record.purge || pending && ['archiving','closing','released'].includes(pending.progress.state)))
                error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
            this.ownership(w,false,false);
            if (request.action==='adopt-workspace') {
                if(!adoption || adoption.workspaceID!==workspaceID || adoption.grantID!==w.grantID || adoption.root!==w.root
                    || w.admission && canonicalBody(w.admission)!==canonicalBody(adoption)) error('WORKSPACE_AUTHORIZATION_CHANGED');
                if(pending && !pending.progress.permanent) error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
                await this.inspectGit(w,false,undefined,true,true);
            } else if (request.action==='retry-closeout' && !w.admission) error('WORKSPACE_CREATION_EVIDENCE_REQUIRED');
            await this.authorize();
            this.queue.transaction((state,cold)=>{
                const current=this.snapshotFor(state,workspaceID,false,cold);
                if(this.binding(current.workspace)!==this.binding(w)||this.taskDigest(current)!==this.taskDigest(s))
                    error('WORKSPACE_TASK_DISCARD_BINDING');
                if ((current.workspace.closeoutOperations?.length??0)>=64) error('WORKSPACE_OPERATION_LIMIT');
                if(request.action==='adopt-workspace') {
                    current.workspace.admission=adoption;current.workspace.permanentReclaim=true;
                    current.workspace.createRequestID=request.createRequestID;
                }
                if(request.action==='retry-closeout' && current.workspace.admission) current.workspace.permanentReclaim=true;
                current.workspace.closeoutHeld=request.action==='retain-workspace';
                (current.workspace.closeoutOperations??=[]).push({id:request.operationID,fingerprint:fp});
            });
            wake();
            return receipt;
        });
    }

    private assertDiscardTask(s:Snapshot, binding:WorkspaceDiscardTask) {
        const task = s.tasks.find(t=>t.id===binding.queueID);
        if(!task || task.grantID!==s.workspace.grantID || task.requestID!==binding.requestID
            || task.sessionID!==binding.sessionID || s.workspace.sessionID!==binding.sessionID || task.state!==(binding.state??'failed') || binding.grantID && binding.grantID!==task.grantID)
            error('WORKSPACE_TASK_DISCARD_BINDING');
    }

    private assertDiscardCreate(s:Snapshot, binding:WorkspaceDiscardCreate) {
        const w = s.workspace;
        const expectedID = hash(`${w.grantID}\n${binding.createRequestID}`);
        if (s.tasks.length !== 0 || w.execution.mode !== 'worktree'
            || (w.id !== expectedID && w.createRequestID !== binding.createRequestID)
            || (binding.sessionID && w.sessionID !== binding.sessionID)
            || (binding.grantID && w.grantID !== binding.grantID))
            error('WORKSPACE_TASK_DISCARD_BINDING');
    }

    async taskDiscardPlan(task:WorkspaceDiscardTask) {
        const workspaceID=this.queue.transaction((state,cold)=>{
            const queueTask=state.tasks.find(row=>row.id===task.queueID) ?? cold?.task(task.queueID);
            if(!queueTask?.workspaceID||!this.grantMatches(queueTask)||queueTask.requestID!==task.requestID||queueTask.sessionID!==task.sessionID)
                error('WORKSPACE_TASK_DISCARD_BINDING');
            return this.snapshotFor(state,queueTask.workspaceID,false,cold).workspace.id;
        },true);
        return this.discardPlan(workspaceID,task);
    }

    async createDiscardPlan(create:WorkspaceDiscardCreate) {
        const workspaceID = this.queue.transaction(state => {
            const match = state.workspaces.find(w =>
                w.projectID === this.policy.projectID && w.root === this.policy.root && this.grantMatches(w)
                && (!create.grantID || w.grantID === create.grantID)
                && (w.id === hash(`${w.grantID}\n${create.createRequestID}`) || w.createRequestID === create.createRequestID)
                && (!create.sessionID || w.sessionID === create.sessionID));
            if (!match) error('WORKSPACE_TASK_DISCARD_BINDING');
            return this.snapshotFor(state, match.id).workspace.id;
        }, true);
        return this.discardPlan(workspaceID, undefined, create);
    }

    private discardTaskState(s:Snapshot, task?:WorkspaceDiscardTask, create?:WorkspaceDiscardCreate) {
        if(task) this.assertDiscardTask(s,task);
        if(task && s.tasks.length>1 && (s.workspace.closeoutHeld || s.workspace.execution.closeout==='keep' && !s.workspace.admission))
            error('WORKSPACE_RETAINED');
        if(create) this.assertDiscardCreate(s,create);
        if (s.others.length || s.related.length || s.tasks.some(t=>!terminalTask(t)||t.sleepLease||holdsReviewCheckout(t)||t.sessionID!==s.workspace.sessionID))
            error('queued_running_or_recovery_reference');
        if(!s.tasks.length && !this.failedCreate?.(s.workspace) && !this.lifecycleOptions.ownerSelfServiceDiscard && !create) error('WORKSPACE_RECOVERY_UNCONFIRMED');
        return fingerprint(s.tasks.map(t=>[t.id,t.state,t.sessionID,t.processID]));
    }

    private async discardActivity(s:Snapshot) {
        if(!this.archiveActivity) error('activity_unconfirmed');
        const live=await this.archiveActivity(s.workspace,s.tasks,undefined,!s.tasks.length);
        if(!live.confirmed) error(live.blockers[0]??'activity_unconfirmed');
        if(live.blockers.length) error(live.blockers[0]);
    }

    private async discardEvidence(s:Snapshot,r:Record,fd?:number,task?:WorkspaceDiscardTask,create?:WorkspaceDiscardCreate) {
        const w=s.workspace;
        if (!this.discardAllowed()) error('WORKSPACE_DISPOSITION_NOT_AUTHORIZED');
        const allowedMode = w.execution.mode === 'worktree' || (this.lifecycleOptions.ownerSelfServiceDiscard && w.execution.mode === 'read-only' && Boolean(w.branch));
        if (!allowedMode || w.execution.candidate || !w.branch) error('WORKTREE_NOT_MANAGED');
        if (!this.lifecycleOptions.ownerSelfServiceDiscard && w.branch !== `dot-task/${w.id}`) error('WORKTREE_NOT_MANAGED');
        this.discardOwnership(w);
        const delivery=this.storedDelivery(w)?.receipt;
        const requests=[readReclaimRequest(this.queue.directory,w.id,false),readReclaimRequest(this.queue.directory,w.id,true)];
        if(w.retirement||r.purge||r.discard||r.operations.some(op=>op.state==='applying')
            || requests.some(request=>request && (!['attention','released'].includes(request.progress.state)
                && !((task || create || this.lifecycleOptions.ownerSelfServiceDiscard) && request.progress.state==='waiting' && !w.retirement && !r.purge)
                || request.progress.archive && request.progress.state!=='released'))
            || delivery&&!['merged','released'].includes(delivery.phase)
                && !(delivery.blocker && ['authorized','testing','tested','pushed','pr-open'].includes(delivery.phase))
                && delivery.blocker!=='WORKSPACE_DELIVERY_PUSH_REJECTED') error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
        const tasks=this.discardTaskState(s,task,create);
        const sharedTask=Boolean(task && s.tasks.length>1);
        const registry=await this.registry(w);
        const entry=this.entry(registry,w.cwd);
        const dirExists=Boolean(lstatSync(w.cwd,{throwIfNoEntry:false}));
        if (!dirExists && !entry) {
            if (!this.lifecycleOptions.ownerSelfServiceDiscard) error('WORKSPACE_REGISTRY_CHANGED');
            const { temporary } = this.discardPaths(w, undefined);
            if (temporary) await this.discardActivity(s);
            if (sharedTask && temporary && readdirSync(w.temporaryDirectory).length) error('WORKSPACE_TEMPORARY_ARTIFACTS');
            let rootBranch = '';
            try { rootBranch = await this.git(w.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], fd); } catch { /* Detached root ok. */ }
            const branchRef = `refs/heads/${w.branch}`;
            const branchLine = await this.git(w.root, ['for-each-ref', '--format=%(objectname) %(refname) %(symref)', branchRef], fd);
            const branchOid = branchLine ? branchLine.split(' ')[0] : undefined;
            const branchInUseElsewhere = registry.split('\n').includes('branch ' + branchRef);
            const deleteBranch = Boolean(!sharedTask && branchOid && this.isDedicatedBranch(w, w.branch) && w.branch !== rootBranch && !branchInUseElsewhere);
            const head = branchOid ?? [...s.tasks].reverse().find(t => t.resultCommit)?.resultCommit ?? w.baseCommit!;
            const git = fingerprint({ absent: true, temporary, branchOid, deleteBranch, requests, delivery });
            return { git, absent: true as const, checkout: undefined, registry: undefined, head, branch: w.branch,
                temporary, gitDirectory: undefined, admin: undefined, tasks, deleteBranch,
                discardImpact: { absent: true, ...(deleteBranch ? { leftoverBranch: w.branch } : {}) } };
        }
        await this.discardActivity(s);
        const gitDirectory=await this.reclaimGitDirectory(w,fd);
        const {checkout,temporary,admin}=this.discardPaths(w,gitDirectory);
        await this.verifyDiscardGitDirectory(w,gitDirectory,fd);
        if(lstatSync(join(gitDirectory,'index.lock'),{throwIfNoEntry:false})) error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
        const head=entry?.match(/(?:^|\n)HEAD ([a-f0-9]{40,64})(?:\n|$)/)?.[1];
        const branchMatch=entry?.match(/(?:^|\n)branch refs\/heads\/([^\n]+)(?:\n|$)/)?.[1];
        const observedBranch = branchMatch ?? w.branch;
        const branchRef='refs/heads/'+observedBranch;
        const detached=entry?.split('\n').includes('detached')===true;
        if(!checkout||!admin||!head||!entry||(!branchMatch && !detached) || (branchMatch && detached)
            || entry.split('\n').some(line=>/^(?:locked|prunable)(?: |$)/.test(line))
            || (!this.lifecycleOptions.ownerSelfServiceDiscard && observedBranch !== w.branch)
            || !detached && registry.split('\n').filter(line=>line==='branch '+branchRef).length!==1) error('WORKSPACE_REGISTRY_CHANGED');
        let rootBranch='';
        try { rootBranch=await this.git(w.root,['symbolic-ref','--quiet','--short','HEAD'],fd); } catch { /* Detached root ok. */ }
        if (observedBranch===rootBranch || branchRef===this.policy.mainRef) error('WORKSPACE_ROOT_BRANCH');
        if(!detached && await this.git(w.root,['for-each-ref','--format=%(objectname) %(refname) %(symref)',branchRef],fd)!==head+' '+branchRef)
            error('WORKSPACE_HEAD_CHANGED');
        const deleteBranch = !sharedTask && !detached && this.isDedicatedBranch(w, observedBranch);
        let dirty = false, unmerged = false;
        try { dirty = Boolean(await this.git(w.cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'], fd)); } catch { dirty = true; }
        if (w.baseCommit && head !== w.baseCommit) {
            try {
                const localMain = await this.git(w.root, ['rev-parse', '--verify', this.policy.mainRef + '^{commit}'], fd);
                const proof = await integrationProof(w.root, head, localMain, w.baseCommit);
                unmerged = proof !== 'ancestor' && proof !== 'exact-content';
            } catch { unmerged = true; }
        }
        // A failed turn cannot authorize discarding a sibling's work or an unreferenced commit.
        if (detached || sharedTask || w.execution.mode==='read-only') {
            await this.authorizeCloseout(w);
            const checked=await this.inspectGit(w,false,undefined,true,true,undefined,true);
            if(checked.head!==head || checked.registry!==entry) error('WORKSPACE_REGISTRY_CHANGED');
            if(dirty || checked.dirty || checked.ignored && (!w.permanentReclaim || hasProtectedIgnoredArtifact(checked.ignoredEntries)))
                error('WORKSPACE_UNSAVED_ARTIFACTS');
            if (temporary && !w.permanentReclaim && readdirSync(w.temporaryDirectory).length) error('WORKSPACE_TEMPORARY_ARTIFACTS');
            if (checked.reflog) error('WORKSPACE_REFLOG_ONLY_RESULTS');
            if(this.policy.remote && head!==w.baseCommit) {
                await proveReclaimTarget(this.policy,w.repository,this.queue.directory,{head,branch:observedBranch,base:w.baseCommit!},true);
                unmerged=false;
            }
            if(unmerged) error('WORKSPACE_NOT_IN_MAIN');
        }
        const git=fingerprint({checkout,temporary,admin,gitDirectory,entry,deleteBranch,requests,delivery});
        return {git, absent: false as const, checkout,registry:entry,head,branch:observedBranch,temporary,gitDirectory,admin,tasks,deleteBranch,
            discardImpact:{ dirty, unmerged, ...(deleteBranch ? {} : { branchPreserved: true }) }};
    }

    async discardPlan(workspaceID:string,task?:WorkspaceDiscardTask,create?:WorkspaceDiscardCreate):Promise<WorkspacePlan> {
        const s=this.snapshot(workspaceID), w=s.workspace,r=this.read(w), reasons:string[]=[];
        let observed:Awaited<ReturnType<WorkspaceLifecycle['discardEvidence']>>|undefined;
        try { observed=await this.discardEvidence(s,r,undefined,task,create); }
        catch(e) { reasons.push(e instanceof ApiError?e.code:'git_or_path_unconfirmed'); }
        const inUseReasons = new Set(['queued_running_or_recovery_reference','live_session_or_process','open_file_reference','process_entrypoint_reference','mount_reference','workspace_idle_close_pending']);
        const canScheduleDiscard = !observed && !w.retirement && !r.discard && this.discardAllowed()
            && reasons.length > 0 && reasons.every(code => inUseReasons.has(code));
        const checkedAt=this.now();
        const body:Omit<WorkspacePlan,'id'>={version:1,purpose:'discard',task,create,discardTarget:observed?{directory:w.cwd,temporaryDirectory:w.temporaryDirectory}:undefined,
            discardImpact:observed?.discardImpact, ...(canScheduleDiscard ? { canScheduleDiscard: true } : {}),
            policy:this.policyHash,workspaceID,revision:r.revision,
            workspaceState:w.retirement?.phase??'active',outcome:'unknown',checkedAt,expiresAt:checkedAt+60000,
            eligible:!!observed,reasons,binding:this.binding(w),git:observed?.git??fingerprint(null),tasks:observed?.tasks??fingerprint(null),
            head:observed?.head,branch:observed?.branch};
        return {...body,id:fingerprint(body)};
    }

    /** Durable "delete workspace after task ends" exit when currently in use. Idempotent on operationID. */
    async scheduleDiscard(workspaceID:string, operationID:string, ownerID:string, task?:WorkspaceDiscardTask, create?:WorkspaceDiscardCreate) {
        id.parse(operationID);
        if (this.queue.access.readOnly || !this.discardAllowed()) error('WORKSPACE_DISPOSITION_NOT_AUTHORIZED');
        return this.locked(workspaceID, async () => {
            await this.authorize();
            const s = this.snapshot(workspaceID), w = s.workspace, r = this.read(w);
            if (w.retirement?.phase === 'retired') {
                const priorOp = r.operations.find(op => op.id === operationID) ?? r.operations.at(-1);
                if (priorOp?.state === 'removed') return priorOp;
                error('already_retired');
            }
            const allowedMode = w.execution.mode === 'worktree' || (this.lifecycleOptions.ownerSelfServiceDiscard && w.execution.mode === 'read-only' && Boolean(w.branch));
            if (!allowedMode || w.execution.candidate || !w.branch) error('WORKTREE_NOT_MANAGED');
            this.discardOwnership(w);
            this.discardPaths(w, undefined);
            if (task) {
                const t = s.tasks.find(x => x.id === task.queueID);
                if (!t || t.requestID !== task.requestID || t.sessionID !== task.sessionID || w.sessionID !== task.sessionID)
                    error('WORKSPACE_TASK_DISCARD_BINDING');
            }
            if (create) this.assertDiscardCreate(s, create);
            const existing = readScheduledDiscard(this.queue.directory, w.id);
            const fp = fingerprint({ action: 'schedule-discard', workspaceID: w.id, operationID, task, create });
            if (existing) {
                if (existing.operationID !== operationID) error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
                return { id: operationID, fingerprint: fp, state: 'applying' as const, revision: r.revision, reason: existing.reason ?? 'scheduled_after_task_end' };
            }
            const plan = await this.discardPlan(w.id, task, create);
            if (plan.eligible) {
                // Already idle — execute immediately under the same operationID (release outer lock first via inner call? We hold workspaceID lock, so run discardLocked directly!).
                const { id: planID, ...body } = plan;
                return this.discardLockedUnlocked(body, planID, operationID, -1);
            }
            if (!plan.canScheduleDiscard) error(plan.reasons[0] ?? 'WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
            saveScheduledDiscard(this.queue.directory, {
                workspaceID: w.id, projectID: w.projectID, ownerID, operationID, binding: this.binding(w),
                requestedAt: this.now(), reason: plan.reasons[0], ...(task ? { task } : {}), ...(create ? { create } : {}),
            });
            wakeWorkspaceReclaim(this.queue.directory, w.id);
            return { id: operationID, fingerprint: fp, state: 'applying' as const, revision: r.revision, reason: plan.reasons[0] ?? 'scheduled_after_task_end' };
        });
    }

    async discard(raw:unknown,operationID:string) {
        id.parse(operationID);
        const parsed=planSchema.safeParse(raw);
        if(this.queue.access.readOnly||!this.discardAllowed()) error('WORKSPACE_DISPOSITION_NOT_AUTHORIZED');
        if(!parsed.success||parsed.data.purpose!=='discard') error('WORKSPACE_PLAN_INVALID');
        const {id:planID,...body}=parsed.data;
        if(fingerprint(body)!==planID||body.policy!==this.policyHash||!body.eligible) error('WORKSPACE_PLAN_INVALID');
        // Older automatic archive preparation owns this outer lock before
        // entering the per-workspace removal lock. Follow the same order.
        return this.locked(hash('automatic-retirement:' + body.workspaceID),()=>this.discardLocked(body,planID,operationID));
    }

    private async discardLocked(body:Omit<WorkspacePlan,'id'>,planID:string,operationID:string) {
        return this.locked(body.workspaceID, fd => this.discardLockedUnlocked(body, planID, operationID, fd));
    }

    private async discardLockedUnlocked(body:Omit<WorkspacePlan,'id'>,planID:string,operationID:string,fd:number) {
        const lockFD = fd >= 0 ? fd : undefined;
        const snapshot=()=>this.snapshot(body.workspaceID), initial=snapshot();
        let w=initial.workspace, r=this.read(w);
        const opFingerprint=fingerprint({planID,purpose:'discard'});
        let op=this.receipt(r,operationID,opFingerprint);
        if(op?.state==='removed') {
            deleteScheduledDiscard(this.queue.directory, w.id);
            return op;
        }
        let intent=r.discard;
        if(intent) {
            if(intent.operationID!==operationID||!op) error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
        } else {
            if(this.now()>body.expiresAt||body.revision!==r.revision||body.binding!==this.binding(w))
                error('WORKSPACE_PLAN_EXPIRED_OR_BLOCKED');
            const observed=await this.discardEvidence(initial,r,lockFD,body.task,body.create);
            if(observed.git!==body.git||observed.tasks!==body.tasks||observed.head!==body.head||observed.branch!==body.branch)
                error('WORKSPACE_PLAN_CHANGED');
            await this.authorize();
            if (!w.managedBy && this.lifecycleOptions.ownerSelfServiceDiscard && this.verifiableLegacyOwnership(w)) {
                w = this.ensureManagedBy(w);
                r = this.read(w);
            }
            const { discardImpact: _impact, ...persisted } = observed;
            intent=discardSchema.parse({...persisted,operationID,task:body.task,create:body.create});
            op={id:operationID,fingerprint:opFingerprint,planID,state:'applying',revision:++r.revision,
                head:intent.head,branch:intent.branch,retainedRef:''};
            this.add(r,op);
            r.discard=intent;
            this.write(w,r);
        }
        const durable=intent;
        const keepBranch = durable.deleteBranch === false || !this.isDedicatedBranch(w, durable.branch);
        const detached = durable.registry?.split('\n').includes('detached');
        const safeOnly = detached || body.task && initial.tasks.length>1 || w.execution.mode==='read-only';
        const verify=async()=>{
            const next=snapshot();
            if(this.discardTaskState(next,durable.task,durable.create)!==durable.tasks||next.workspace.retirement?.operationID!==operationID)
                error('WORKSPACE_PLAN_CHANGED');
            const observed=this.discardPaths(w,durable.gitDirectory);
            if (durable.absent) {
                if (observed.temporary) await this.discardActivity(next);
                if (observed.checkout || observed.temporary && observed.temporary !== durable.temporary) error('WORKSPACE_PATH_CHANGED');
                const registry = await this.registry(w), entry = this.entry(registry, w.cwd);
                if (entry) error('WORKSPACE_REGISTRY_CHANGED');
                this.authorizationCurrent();
                return { entry: undefined, temporary: observed.temporary };
            }
            await this.discardActivity(next);
            const registry=await this.registry(w), entry=this.entry(registry,w.cwd);
            if (observed.checkout && observed.checkout!==durable.checkout || observed.temporary && observed.temporary!==durable.temporary)
                error('WORKSPACE_PATH_CHANGED');
            if(entry) {
                if(observed.admin!==durable.admin) error('WORKSPACE_REGISTRY_CHANGED');
                const hasMarker=await this.verifyDiscardGitDirectory(w,durable.gitDirectory!,lockFD,true);
                const registered=hasMarker?entry:entry.split('\n').filter(line=>!/^prunable(?: |$)/.test(line)).join('\n');
                if(registered!==durable.registry) error('WORKSPACE_REGISTRY_CHANGED');
            } else if(observed.checkout||observed.admin||observed.temporary) error('WORKSPACE_REGISTRY_CHANGED');
            const branch='refs/heads/'+durable.branch;
            if (detached) {
                if (!keepBranch || entry && await this.git(w.cwd,['rev-parse','--verify','HEAD^{commit}'],lockFD)!==durable.head)
                    error('WORKSPACE_HEAD_CHANGED');
            } else if (registry.split('\n').filter(line=>line==='branch '+branch).length!==Number(!!entry))
                error('WORKSPACE_REGISTRY_CHANGED');
            else if(entry&&await this.git(w.root,['for-each-ref','--format=%(objectname) %(refname) %(symref)',branch],lockFD)!==durable.head+' '+branch)
                error('WORKSPACE_HEAD_CHANGED');
            this.authorizationCurrent();
            return {entry,temporary:observed.temporary};
        };
        try {
            await this.authorize();
            this.queue.transaction((state,cold)=>{
                const next=this.snapshotFor(state,w.id,false,cold),retirement=next.workspace.retirement;
                if (this.discardTaskState(next,durable.task,durable.create)!==durable.tasks||retirement&&retirement.operationID!==operationID)
                    error('WORKSPACE_PLAN_CHANGED');
                // Keep the queue record readable by older Workers. An empty ref means no retained copy.
                if(!retirement) next.workspace.retirement={operationID,phase:'retiring',retainedRef:'',retainedCommit:durable.head};
                else if(retirement.retainedRef!=='') error('WORKSPACE_OPERATION_CONFLICT');
                if(!retirement && !state.workspaces.includes(next.workspace)) cold!.saveWorkspace(next.workspace);
            });
            const {entry}=await verify();
            const removal=await this.removeReclaimFiles(w,durable,lockFD,entry,'happy-owner-discard:'+operationID,async()=>{
                const current=await verify();
                if(current.entry!==entry) error('WORKSPACE_REGISTRY_CHANGED');
                if(safeOnly && entry) {
                    const checked=await this.inspectGit(w,false,undefined,true,true,'happy-owner-discard:'+operationID);
                    if(checked.head!==durable.head || checked.registry!==entry || checked.dirty || checked.reflog
                        || checked.ignored && (!w.permanentReclaim || hasProtectedIgnoredArtifact(checked.ignoredEntries)))
                        error('WORKSPACE_PLAN_CHANGED');
                }
                return current.temporary;
            },async()=>{await this.authorize();await verify();},{ forceWorktreeRemove:!safeOnly,
                keepBranch, absent: durable.absent });
            retainReclaimRequestsAfterDiscard(this.queue.directory,w.id);
            deleteScheduledDiscard(this.queue.directory, w.id);
            const previousReclaim=reclaimRecord(this.queue.directory,w);
            if(previousReclaim) saveReclaimStatus(this.queue.directory,{...previousReclaim,nextAt:Number.MAX_SAFE_INTEGER});
            return this.finish(w,r,op!,removal);
        } catch(e) {
            op!.reason=e instanceof ApiError?e.code:'WORKSPACE_RECOVERY_UNCONFIRMED';
            this.write(w,r);
            return op!;
        }
    }

    private async removeReclaimFiles(w:Workspace,intent:{gitDirectory?:string;head:string;branch:string},fd:number|undefined,registered:string|undefined,
        marker:string,beforeRemove:()=>Promise<string|undefined>,recheckDiscard?:()=>Promise<void>,
        options: { forceWorktreeRemove?: boolean; keepBranch?: boolean; absent?: boolean; confirmedModeChange?: boolean } = {}) {
        const verifyAbsent=()=>{
            const paths = [w.cwd, w.temporaryDirectory, ...(intent.gitDirectory ? [intent.gitDirectory] : [])];
            if(paths.some(path=>lstatSync(path,{throwIfNoEntry:false})))
                error('WORKSPACE_REMOVAL_UNCONFIRMED');
        };
        const removeTemp = async () => {
            await new Promise<void>((resolve,reject)=>{
                const child=spawn('/usr/bin/rm',['-rf','--one-file-system','--',w.temporaryDirectory],{stdio:fd!==undefined?['ignore','ignore','ignore',fd]:['ignore','ignore','ignore']});
                child.once('error',reject);
                child.once('close',code=>code===0?resolve():reject(new ApiError('WORKSPACE_REMOVAL_UNCONFIRMED',409)));
            });
            if(lstatSync(w.temporaryDirectory,{throwIfNoEntry:false})) error('WORKSPACE_REMOVAL_UNCONFIRMED');
        };
        if(registered && intent.gitDirectory) await withWorkspaceIndexFence(intent.gitDirectory,marker,async()=>{
            const temp=await beforeRemove();
            if(temp) await removeTemp();
            if(recheckDiscard) await recheckDiscard();
            try { await this.git(w.root,[...(options.confirmedModeChange?['-c','core.fileMode=false']:[]),'worktree','remove',...(options.forceWorktreeRemove ? ['--force'] : []),'--',w.cwd],fd,120_000); }
            catch { error('WORKTREE_REMOVE_REFUSED'); }
        });
        else if (options.absent) {
            const temp = await beforeRemove();
            if (temp) await removeTemp();
        }
        if(recheckDiscard) await recheckDiscard();
        verifyAbsent();
        const entries=await this.registry(w), branch='refs/heads/'+intent.branch;
        if(this.entry(entries,w.cwd) || (!options.keepBranch && entries.split('\n').includes('branch '+branch))) error('WORKSPACE_REGISTRY_CHANGED');
        this.authorizationCurrent();
        let branchDeleted = false;
        if (!options.keepBranch) {
            const oid=await this.git(w.root,['for-each-ref','--format=%(objectname) %(refname) %(symref)',branch],fd);
            if(oid && oid!==intent.head+' '+branch) error('WORKSPACE_HEAD_CHANGED');
            if(oid) {
                await this.git(w.root,['-c','core.fsync=reference','update-ref','--no-deref','-d',branch,intent.head],fd);
                branchDeleted = true;
            }
            if(await this.git(w.root,['for-each-ref','--format=%(refname)',branch],fd))
                error('WORKSPACE_REMOVAL_UNCONFIRMED');
        }
        verifyAbsent();
        if(this.entry(await this.registry(w),w.cwd))
            error('WORKSPACE_REMOVAL_UNCONFIRMED');
        for(const parent of [dirname(w.cwd),dirname(w.temporaryDirectory),...(intent.gitDirectory?[dirname(intent.gitDirectory)]:[])]) {
            if(!existsSync(parent)) continue;
            const directory=openSync(parent,constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_RDONLY);
            try { fsyncSync(directory); } finally { closeSync(directory); }
        }
        if (options.absent) return branchDeleted ? 'git-confirmed' as const : 'absence-confirmed' as const;
        return registered?'git-confirmed' as const:'absence-after-intent' as const;
    }

    private writeRecoveryFile(path:string,contents:string) {
        if(!lstatSync(path,{throwIfNoEntry:false})){
            const output=openSync(path,constants.O_EXCL|constants.O_CREAT|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
            try{writeFileSync(output,contents);fsyncSync(output);}finally{closeSync(output);}
        }
        if(privateRead(path,32*1024).toString('utf8')!==contents)error('WORKSPACE_ARCHIVE_CHANGED');
    }

    private reclaimRecoveryGuide(w:Workspace,entry:{retainedRef:string;indexRef:string;fetched?:GitArchiveMaterial;reflog?:GitArchiveMaterial},checkout:string,operationID:string) {
        const q=(value:string)=>"'" + value.replaceAll("'", "'\\''") + "'";
        const path=join(this.queue.directory,'restored',w.id);
        return [
            'Preserved checkout. Run the commands only when you decide to restore it on the execution computer.',
            'The destination is a fresh checkout; keep the archive itself as evidence.',
            `git -C ${q(w.root)} worktree add --no-checkout --detach ${q(path)} ${q(entry.retainedRef)}`,
            `git -C ${q(path)} read-tree ${q(entry.indexRef)}`,
            `tar --exclude=./.git -cf - -C ${q(checkout)} . | tar -xf - -C ${q(path)}`,
            'Temporary files, if present, are in the sibling temporary directory.',
            ...entry.fetched?[`The preserved FETCH_HEAD metadata is in FETCH_HEAD-${entry.fetched.digest}.`,
                `Fetched commits are retained under refs/happy/workspace-fetch/${operationID}/.`]:[],
            ...entry.reflog?[`The preserved worktree HEAD reflog is in HEAD-reflog-${entry.reflog.digest}.`,
                `Local history is retained under refs/happy/workspace-history/${operationID}/. These refs do not certify delivery.`]:[],
            'Only use the commands as a sequence after the preceding command succeeds. Review archived symlinks before following them.',
            '',
        ].join('\n');
    }

    private async archiveGitMaterial(w:Workspace,directory:string,id:string,kind:'fetch'|'history',
        name:string,material:GitMaterial|undefined,lockFD:number) {
        if(!material)return;
        const {digest,commits,bytes}=material;
        const path=join(directory,name+'-'+digest);
        if(!lstatSync(path,{throwIfNoEntry:false})) {
            const fd=openSync(path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
            try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
        }
        for(const oid of commits)await this.ensureReclaimRef(w,`refs/happy/workspace-${kind}/${id}/${oid}`,oid,lockFD);
        return {digest,commits};
    }

    private async verifyGitMaterial(w:Workspace,directory:string,id:string,kind:'fetch'|'history',
        name:string,material?:GitArchiveMaterial) {
        if(!material)return;
        const bytes=privateRead(join(directory,name+'-'+material.digest),65536);
        if(hash(bytes.toString('base64'))!==material.digest)error('WORKSPACE_ARCHIVE_CHANGED');
        for(const oid of material.commits) {
            if(await this.git(w.root,['rev-parse','--verify',`refs/happy/workspace-${kind}/${id}/${oid}`])!==oid)
                error('WORKSPACE_ARCHIVE_CHANGED');
        }
    }

    private async ensureReclaimRef(w:Workspace,ref:string,object:string,fd:number) {
        let previous:string|undefined;
        try {previous=await this.git(w.root,['rev-parse','--verify',ref],fd);} catch {/* A new private recovery ref. */}
        if(!previous) await this.git(w.root,['update-ref',ref,object,'0'.repeat(object.length)],fd);
        if(await this.git(w.root,['rev-parse','--verify',ref],fd)!==object) error('WORKSPACE_ARCHIVE_CHANGED');
    }

    private async reclaimGitDirectory(w:Workspace,fd?:number) {
        const gitDirectory=await this.git(w.cwd,['rev-parse','--absolute-git-dir'],fd);
        if(realpathSync(gitDirectory)!==gitDirectory||resolve(gitDirectory,'..')!==join(w.repository,'worktrees'))
            error('WORKSPACE_REGISTRY_CHANGED');
        return gitDirectory;
    }

    private async reclaimIndex(w:Workspace,directory:string,fd:number) {
        const index=join(await this.reclaimGitDirectory(w,fd),'index');
        const snapshot=join(directory,'index-'+randomUUID());
        try {
            if(lstatSync(index,{throwIfNoEntry:false})) {
                const source=openSync(index,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
                try {
                    const stat=fstatSync(source);
                    if(!stat.isFile()||stat.nlink!==1||stat.size>32*1024*1024||stat.uid!==process.getuid?.())
                        error('WORKSPACE_ARCHIVE_UNSUPPORTED_FILE');
                    writeFileSync(snapshot,readFileSync(source),{flag:'wx',mode:0o600});
                } finally {closeSync(source);}
            }
            return commit.parse(await this.git(w.cwd,['write-tree'],fd,30_000,snapshot));
        } finally {if(lstatSync(snapshot,{throwIfNoEntry:false}))unlinkSync(snapshot);}
    }

    async reclaimDue(archiveDirectory: string, limit = 1, resumeOnly = false) {
        if (this.queue.access.readOnly || !this.policy.allowApply || !this.policy.remote) return;
        const now = this.now();
        const workspaces = this.queue.transaction(state => state.workspaces.filter(w => w.projectID === this.policy.projectID
            && this.grantMatches(w) && w.root === this.policy.root && w.stage === 'ready'
            && (!resumeOnly || w.retirement?.phase==='retiring')), true);
        const due = workspaces.flatMap(w => {
            const record = reclaimRecord(this.queue.directory, w);
            if(w.permanentReclaim || this.read(w).discard || readReclaimRequest(this.queue.directory,w.id))return [];
            return record && record.status.state !== 'released' && record.nextAt <= now ? [{w, record}] : [];
        }).sort((a,b) => a.record.nextAt - b.record.nextAt || a.w.id.localeCompare(b.w.id)).slice(0, limit);
        for (const {w} of due) {
            await this.locked(hash('automatic-retirement:' + w.id), async () => {
                const current = reclaimRecord(this.queue.directory, w);
                if (w.permanentReclaim || !current || current.status.state === 'released' || current.nextAt > this.now()
                    || this.read(w).discard || readReclaimRequest(this.queue.directory,w.id)) return;
                let operationID = hash('automatic-retirement:v1:' + w.id);
                let reason: string | undefined;
                try {
                    const snapshot = this.snapshot(w.id);
                    // A fresh attempt is allowed only after the previous operation
                    // durably failed with a verified intact checkout and no fence.
                    for (let attempt = 0; attempt < 3; attempt++) {
                        if (snapshot.workspace.retirement?.operationID === operationID) break;
                        const previous = this.result(w.id, operationID).operation;
                        if (previous?.state !== 'failed' || !['WORKTREE_REMOVE_REFUSED', 'WORKSPACE_IN_USE',
                                'WORKSPACE_PLAN_CHANGED','WORKSPACE_PLAN_EXPIRED_OR_BLOCKED'].includes(previous.reason ?? '')) break;
                        operationID = hash(operationID + ':retry');
                    }
                    reason = await this.reclaimOne(w.id, operationID, archiveDirectory);
                }
                catch (e) { reason = e instanceof ApiError ? e.code : 'WORKSPACE_INSPECTION_UNCONFIRMED'; }
                const waiting = reason && ['WORKSPACE_REMOTE_UNCONFIRMED','WORKSPACE_NOT_IN_MAIN','queued_running_or_recovery_reference',
                    'task_running','workspace_idle_close_pending','live_session_or_process','sleeping_session','open_file_reference','process_entrypoint_reference','mount_reference',
                    'WORKSPACE_IN_USE','activity_unconfirmed','WORKSPACE_CONTROL_UNAVAILABLE','WORKSPACE_MANAGER_BUSY',
                    'WORKTREE_PREPARATION_UNCONFIRMED'].includes(reason);
                const status: ReclaimStatus = reason ? {state:waiting?'waiting':'attention',reason,operationID}
                    : {state:'released',operationID:this.result(w.id).operation?.id ?? operationID};
                const attempt = current.status.reason === status.reason ? Math.min(current.attempt + 1, 10) : 0;
                const nextAt = status.state === 'released' ? 0 : this.now() + Math.min(30_000 * 2 ** attempt,
                    status.state === 'attention' ? 3_600_000 : 300_000);
                saveReclaimStatus(this.queue.directory,{...current,status,attempt,nextAt});
            });
        }
    }

    private async reclaimOne(workspaceID: string, operationID: string, archiveDirectory: string): Promise<string | undefined> {
        await this.authorize();
        const s = this.queue.transaction((state,cold)=>this.snapshotFor(state,workspaceID,true,cold),true), w = s.workspace;
        if (!reclaimRecord(this.queue.directory,w)) return 'WORKSPACE_OWNER_UNCONFIRMED';
        const existing = this.result(workspaceID,operationID).operation;
        if (w.retirement?.phase === 'retired' && this.result(w.id).operation?.state === 'removed') return undefined;
        if (s.tasks.some(t => !terminalTask(t)) || s.related.length || s.others.length) return 'queued_running_or_recovery_reference';
        if (s.tasks.length === 0) return 'task_running';
        const [task] = s.tasks;
        if (s.tasks.length !== 1 || task.sessionID !== w.sessionID) return 'WORKSPACE_SHARED_TASKS';
        if (task.worktreeDirty === true) return 'WORKSPACE_UNSAVED_ARTIFACTS';
        if (!w.baseCommit || !w.branch || task.state !== 'completed' || !task.dispatched || !task.resultCommit || task.worktreeDirty !== false)
            return 'WORKSPACE_RESULT_UNCONFIRMED';
        if ([w.cwd,w.root,w.repository].some(path=>overlaps(path,archiveDirectory))
            || inside(archiveDirectory,join(this.queue.directory,'worktrees'))) return 'WORKSPACE_ARCHIVE_NOT_INDEPENDENT';

        const archive = new MetadataStore(archiveDirectory,128*1024), key = 'reclaim:' + operationID;
        const targetSchema = z.strictObject({commit,head:commit,remoteURL:z.string().min(1).max(4096),
            proof:z.enum(['ancestor','exact-content','patch-equivalent','pull-request'])});
        const savedSchema = z.strictObject({ binding:digest,tasks:digest,policy:digest,target:targetSchema,plan:planSchema,
            requestID:id,sessionID:id,taskID:id,retainedRef:z.string().max(256),closedThread:id.optional() });
        const saved = archive.get(key);
        let entry;
        if (existing) {
            if (!saved) return 'WORKSPACE_RECOVERY_UNCONFIRMED';
            entry = savedSchema.parse(saved);
            if (existing.state === 'failed' && w.retirement?.operationID !== operationID)
                return existing.reason ?? 'WORKTREE_REMOVE_REFUSED';
        } else {
            this.ownership(w);
            const target = await proveReclaimTarget(this.policy,w.repository,archiveDirectory,
                {head:task.resultCommit,base:w.baseCommit,branch:w.branch});
            const preview = await this.plan(w.id,true,target);
            const blockers = preview.reasons.filter(reason => !['result_needs_disposition','no_change_needs_resolution',
                'target_main_changed_reverify_disposition','policy_changed_reverify_disposition','result_changed_reverify_disposition'].includes(reason));
            if (blockers.length) {
                if (blockers.length===1 && blockers[0]==='live_session_or_process') {
                    await this.authorize();
                    if (this.queue.transaction((state,cold) => this.taskDigest(this.snapshotFor(state,w.id,true,cold)) === this.taskDigest(s)
                        && requestWorkspaceIdleClose(this.queue.directory,this.policy.machineID,w,task,this.now()),true))
                        return workspaceIdleEvidence(this.queue.directory,w.id,task)?'workspace_idle_close_pending':'live_session_or_process';
                }
                return blockers[0];
            }
            const closedThread = workspaceIdleEvidence(this.queue.directory,w.id,task,preview.checkedAt);
            if (closedThread === undefined) return 'WORKSPACE_RECOVERY_UNCONFIRMED';
            const kind = target.head === w.baseCommit ? 'no-change' : 'integrated';
            const current = this.read(w);
            if (current.disposition?.head !== target.head || current.disposition.kind !== kind
                || current.disposition.remoteCommit !== target.commit || current.disposition.policy !== this.policyHash
                || current.disposition.taskDigest !== this.taskDigest(s)) {
                await this.resolve(w.id,{operationID:hash(operationID + ':proof:' + current.revision),expectedRevision:current.revision,
                    head:target.head,kind,source:'automatic-remote-proof:' + operationID},target);
            }
            const plan = await this.plan(w.id,true,target);
            if (!plan.eligible) return plan.reasons[0] ?? 'WORKSPACE_INSPECTION_UNCONFIRMED';
            const disposition=this.read(w).disposition!;
            entry = savedSchema.parse({binding:this.binding(w),tasks:this.taskDigest(s),policy:this.policyHash,target,plan,
                requestID:task.requestID,sessionID:task.sessionID,taskID:task.id,retainedRef:disposition.retainedRef,
                closedThread:closedThread ?? undefined});
            archive.set(key,entry);
        }
        const evidence = entry;
        const verifyArchive = () => {
            const current = this.queue.transaction((state,cold)=>this.snapshotFor(state,w.id,true,cold),true);
            if (fingerprint(savedSchema.parse(archive.get(key))) !== fingerprint(evidence)
                || evidence.binding !== this.binding(current.workspace) || evidence.tasks !== this.taskDigest(current)
                || evidence.policy !== this.policyHash || evidence.target.head !== task.resultCommit)
                error('WORKSPACE_ARCHIVE_CHANGED');
        };
        verifyArchive();
        const result = await this.apply(evidence.plan,operationID,verifyArchive,evidence.target);
        return result.state === 'removed' ? undefined : result.reason ?? 'WORKSPACE_RECOVERY_UNCONFIRMED';
    }

    async adopt(workspaceID:string,operationID:string,expectedRevision:number,expectedHead:string) {
        if(this.queue.access.readOnly)error('WORKSPACE_READ_ONLY');
        id.parse(operationID);commit.parse(expectedHead);
        return this.locked(workspaceID,async()=>{
            await this.authorize();
            const s=this.snapshot(workspaceID),w=s.workspace,r=this.read(w),fp=fingerprint({action:'adopt',policy:this.policyHash,workspaceID,expectedRevision,expectedHead});
            if(r.discard) error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
            const old=this.receipt(r,operationID,fp);if(old)return old;
            if(r.operations.length>=16)error('WORKSPACE_OPERATION_LIMIT');
            if(r.revision!==expectedRevision||w.retirement)error('WORKSPACE_REVISION_CHANGED');
            const state=await this.inspectGit(w,true);if(state.head!==expectedHead)error('WORKSPACE_HEAD_CHANGED');
            await this.authorize();
            const next={...w,managedBy:{machineID:this.policy.machineID,uid:process.getuid!()}};
            // Persist ownership first under the existing queue authority; no task state is rewritten.
            this.queue.transaction(q=>{const current=q.workspaces.find(x=>x.id===w.id)!;if(this.binding(current)!==this.binding(w))error('WORKSPACE_REVISION_CHANGED');current.managedBy=next.managedBy;});
            r.binding=this.binding(next);r.revision++;const receipt={id:operationID,fingerprint:fp,state:'adopted' as const,revision:r.revision};this.add(r,receipt);this.write(next,r);return receipt;
        });
    }
    async resolve(workspaceID:string,input:{operationID:string;expectedRevision:number;head:string;kind:z.infer<typeof dispositionSchema>['kind'];source:string;pullRequestMerge?:string}, automatic?: ReclaimTarget) {
        if(this.queue.access.readOnly)error('WORKSPACE_READ_ONLY');
        id.parse(input.operationID);commit.parse(input.head);z.string().min(1).max(200).parse(input.source);
        return this.locked(workspaceID,async()=>{
            await this.authorize();
            const s=this.snapshot(workspaceID),w=s.workspace,r=this.read(w),fp=fingerprint({action:'resolve',policy:this.policyHash,workspaceID,...input});
            if(r.discard) error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
            if(w.permanentReclaim) error('WORKSPACE_PERMANENT_RECLAIM_REQUIRED');
            const old=this.receipt(r,input.operationID,fp);if(old)return old;
            if(r.operations.length>=16)error('WORKSPACE_OPERATION_LIMIT');
            if(r.revision!==input.expectedRevision||w.retirement)error('WORKSPACE_REVISION_CHANGED');
            const state=await this.inspectGit(w,false,automatic);
            if(state.head!==input.head)error('WORKSPACE_HEAD_CHANGED');
            if(state.dirty||state.ignored)error('WORKSPACE_UNSAVED_ARTIFACTS');
            if(this.runtimeReasons(s).length)error('WORKSPACE_RESULT_UNCONFIRMED');
            if(state.remoteCommit&&state.remoteCommit!==state.mainCommit)error('WORKSPACE_MAIN_REMOTE_DIVERGED');
            for(const task of s.tasks)if(task.resultCommit){
                try{await this.git(w.root,['merge-base','--is-ancestor',task.resultCommit,state.head]);}
                catch{error('WORKSPACE_RESULT_HISTORY_UNCONFIRMED');}
            }
            let proof:z.infer<typeof dispositionSchema>['proof']='retained-ref';
            if(input.kind==='no-change'&&state.head!==w.baseCommit)error('WORKSPACE_NOT_UNCHANGED');
            if (automatic && ['integrated','no-change'].includes(input.kind)) proof=automatic.proof;
            else if(['integrated','no-change'].includes(input.kind)) {
                const target=state.remoteCommit??state.mainCommit;
                try {await this.git(w.root,['merge-base','--is-ancestor',state.head,target]);proof='ancestor';}
                catch {
                    if(input.kind==='no-change')error('WORKSPACE_NOT_IN_MAIN');
                    if(input.pullRequestMerge&&this.policy.delivery?.github) {
                        const provider=githubDelivery(this.policy.delivery.github,state.branch,this.policy.mainRef.slice('refs/heads/'.length),state.head);
                        const pr=await provider.read();
                        if(pr?.state!=='MERGED'||pr.mergeCommit?.oid!==input.pullRequestMerge
                            ||await integrationProof(w.root,pr.mergeCommit.oid,target)!=='ancestor')error('WORKSPACE_NOT_IN_MAIN');
                        proof='pull-request';
                    } else if(this.policy.delivery && await integrationProof(w.root,state.head,target,w.baseCommit)==='exact-content') proof='exact-content';
                    else {
                    await this.git(w.root,['merge-base','--is-ancestor',w.baseCommit!,target]);
                    if(await this.git(w.root,['rev-list','--merges',`${target}..${state.head}`]))error('WORKSPACE_EQUIVALENCE_UNCONFIRMED');
                    const cherry=await this.git(w.root,['cherry',target,state.head,w.baseCommit!]);
                    const count=Number(await this.git(w.root,['rev-list','--count',`${target}..${state.head}`]));
                    if(!cherry||cherry.split('\n').length!==count||cherry.split('\n').some(line=>!line.startsWith('- ')))error('WORKSPACE_NOT_IN_MAIN');
                    proof='patch-equivalent';
                    }
                }
            } else if(input.kind==='archived'?!this.policy.allowArchive:input.kind==='discarded'?!this.policy.allowDiscard:true)error('WORKSPACE_DISPOSITION_NOT_AUTHORIZED');
            const retainedRef=`refs/happy/workspaces/${w.id}/${state.head}`;
            await this.authorize();
            let previous='';try{previous=await this.git(w.root,['rev-parse','--verify',retainedRef]);}catch{/* New recovery ref. */}
            if(previous&&previous!==state.head)error('WORKSPACE_RETAINED_REF_CHANGED');
            if(!previous)await this.git(w.root,['update-ref',retainedRef,state.head,'0'.repeat(state.head.length)]);
            const latest=[...s.tasks].sort((a,b)=>b.order-a.order)[0];
            r.disposition=dispositionSchema.parse({kind:input.kind,head:state.head,mainCommit:state.mainCommit,remoteCommit:state.remoteCommit,
                retainedRef,proof,policy:this.policyHash,source:input.source,recordedAt:this.now(),taskDigest:this.taskDigest(s),sourceTaskID:latest.id,sourceRequestID:latest.requestID});
            r.revision++;const receipt={id:input.operationID,fingerprint:fp,state:'resolved' as const,revision:r.revision,head:state.head,retainedRef};this.add(r,receipt);this.write(w,r);return receipt;
        });
    }
    /** The authenticated Workspace Owner supplies explicit business acceptance.
     * Evidence, disposition and apply each use the existing durable owner store. */
    async finalizeIntegrated(workspaceID: string, operationID: string, head: string, evidence: string, acceptedBy: string, delivery?:WorkspaceDeliveryReceipt) {
        id.parse(operationID); commit.parse(head);
        const acceptance = z.object({ evidence: z.string().trim().min(1).max(16000), acceptedBy: id }).parse({evidence,acceptedBy});
        await this.authorize();
        const initial = this.snapshot(workspaceID), w = initial.workspace;
        if(w.permanentReclaim) {
            if(!w.execution.retireAfterIntegration || !this.policy.allowApply || !this.archiveActivity)
                error('WORKSPACE_AUTOMATIC_RETIREMENT_DISABLED');
            if(delivery&&(delivery.operationID!==operationID||delivery.head!==head||delivery.phase!=='merged'||delivery.testExitCode!==0||!delivery.mergedTarget))
                error('WORKSPACE_DELIVERY_RELEASE_UNCONFIRMED');
            return this.locked(workspaceID,async fd=>{
                await this.authorize();
                const snapshot=this.queue.transaction((state,cold)=>this.snapshotFor(state,w.id,true,cold),true);
                const task=snapshot.tasks.at(-1);
                if(!task || task.sessionID!==w.sessionID || snapshot.others.length || snapshot.related.length
                    || snapshot.tasks.some(t=>t.sessionID!==w.sessionID || t.state!=='completed' || !t.dispatched || !t.resultCommit)
                    || task.resultCommit!==head)
                    error('WORKSPACE_ACCEPTED_RESULT_UNCONFIRMED');
                await this.permanentlyReclaim(snapshot,operationID,fd,task,undefined,undefined,undefined,head,fingerprint({acceptance,delivery}));
                return this.result(workspaceID,operationID).operation!;
            });
        }
        if (!w.execution.retireAfterIntegration || !this.policy.allowApply || !this.policy.automaticRetirementArchive)
            error('WORKSPACE_AUTOMATIC_RETIREMENT_DISABLED');
        this.ownership(w);
        const archive = this.policy.automaticRetirementArchive;
        if ([w.cwd, w.root, w.repository].some(path => overlaps(path, archive))
            || inside(archive, join(this.queue.directory, 'worktrees'))) error('WORKSPACE_ARCHIVE_NOT_INDEPENDENT');
        const store = new MetadataStore(archive, 128 * 1024, false), key = `finalize:${w.id}:${operationID}`;
        if(delivery&&(delivery.operationID!==operationID||delivery.head!==head||delivery.phase!=='merged'||delivery.testExitCode!==0||!delivery.mergedTarget))
            error('WORKSPACE_DELIVERY_RELEASE_UNCONFIRMED');
        const deliveryEvidence=delivery&&{head:delivery.head,remote:delivery.remote,targetRef:delivery.targetRef,branch:delivery.branch,
            testedOn:delivery.testedOn,testExitCode:delivery.testExitCode,
            pushedAt:delivery.pushedAt,mergedAt:delivery.mergedAt,mergedTarget:delivery.mergedTarget,pullRequest:delivery.pullRequest,pullRequestMerge:delivery.pullRequestMerge};
        const binding = { workspaceID, operationID, head, acceptance, policy: this.policyHash, ...(deliveryEvidence?{delivery:deliveryEvidence}:{}) };
        const archiveSchema = z.object({ binding: digest, tasks: digest, workspace: digest, evidence: z.json() }).strict();
        const archiveEvidence = (tasks: QueueTask[]) => JSON.parse(JSON.stringify({ acceptance, ...(deliveryEvidence?{delivery:deliveryEvidence}:{}), tasks: tasks.map(t => ({ id:t.id, requestID:t.requestID,
            sessionID:t.sessionID, turnID:t.turnID, seq:t.seq, resultCommit:t.resultCommit, test:t.testResult })) }));
        const planKey = key + ':plan';
        const loadPlan = () => {
            const saved = store.get(planKey);
            return saved ? planSchema.parse(saved) : undefined;
        };
        const load = () => {
            const raw = store.get<unknown>(key);
            if (!raw) return;
            const record = archiveSchema.parse(raw);
            const current = this.snapshot(workspaceID);
            if (record.binding !== fingerprint(binding) || record.workspace !== this.binding(w)
                || record.tasks !== this.taskDigest(current)
                || fingerprint(record.evidence) !== fingerprint(archiveEvidence(current.tasks)))
                error('WORKSPACE_ARCHIVE_CHANGED');
            return record;
        };
        const prior = load();
        let archivedPlan = loadPlan();
        const verifyArchive = () => {
            if (!load() || loadPlan()?.id !== archivedPlan?.id) error('WORKSPACE_ARCHIVE_CHANGED');
        };
        const previous = this.result(workspaceID,operationID).operation;
        if (prior && archivedPlan && previous) return this.apply(archivedPlan, operationID, verifyArchive);
        const planIsCurrent=(plan:WorkspacePlan)=>plan.checkedAt<=this.now()&&plan.expiresAt>=this.now();
        const plan = await this.plan(workspaceID);
        const retained = (reasons: string[]) => ({ id: operationID, fingerprint: fingerprint(binding), state: 'failed' as const,
            revision: this.read(w).revision, reason: [...new Set(reasons)].join(',').slice(0,2048) });
        if (plan.head !== head) return retained(['WORKSPACE_HEAD_CHANGED', ...plan.reasons]);
        const blockers = plan.reasons.filter(reason => !['result_needs_disposition','no_change_needs_resolution','business_acceptance_required'].includes(reason));
        if (initial.tasks.some(t => t.state !== 'completed' || !t.dispatched || t.worktreeDirty !== false || !t.resultCommit))
            blockers.push('WORKSPACE_ACCEPTED_RESULT_UNCONFIRMED');
        if (blockers.length) return retained(blockers);
        if (!prior) await this.locked(workspaceID,async()=>{
            if(!store.get(key))store.set(key,{binding:fingerprint(binding),workspace:this.binding(w),
                tasks:this.taskDigest(initial),evidence:archiveEvidence(initial.tasks)});
        });
        if (!load()) error('WORKSPACE_ARCHIVE_CHANGED');
        const kind = head === w.baseCommit ? 'no-change' : 'integrated';
        let disposition = this.read(w).disposition;
        if (!disposition || disposition.kind !== kind) {
            try {
                await this.resolve(workspaceID,{ operationID:hash('finalize-disposition:' + w.id + ':' + operationID), expectedRevision:plan.revision,
                    head, kind, source:'owner-business-acceptance:' + operationID, ...(delivery?.pullRequestMerge?{pullRequestMerge:delivery.pullRequestMerge}:{}) });
            } catch (e) { if (e instanceof ApiError) return retained([e.code]); throw e; }
            disposition=this.read(w).disposition;
        }
        if (!disposition || disposition.head !== head || disposition.kind !== kind || disposition.proof === 'retained-ref')
            return retained(['WORKSPACE_NOT_IN_MAIN']);
        if (!archivedPlan||!planIsCurrent(archivedPlan)) {
            const latest = await this.plan(workspaceID, true);
            if (!latest.eligible) return retained(latest.reasons);
            archivedPlan=await this.locked(workspaceID,async()=>{
                const cached=loadPlan();
                if(cached&&(planIsCurrent(cached)||this.result(workspaceID,operationID).operation))return cached;
                store.set(planKey,latest);
                return latest;
            });
        }
        if (!archivedPlan) error('WORKSPACE_ARCHIVE_CHANGED');
        return this.apply(archivedPlan,operationID,verifyArchive);
    }
    async apply(raw:WorkspacePlan,operationID:string, verifyArchive?: () => void, automatic?: ReclaimTarget) {
        if(this.queue.access.readOnly)error('WORKSPACE_READ_ONLY');
        id.parse(operationID);const parsed=planSchema.safeParse(raw);if(!parsed.success)error('WORKSPACE_PLAN_INVALID');
        const plan=parsed.data!,{id:planID,...body}=plan;
        if(plan.purpose||planID!==fingerprint(body)||plan.policy!==this.policyHash)error('WORKSPACE_PLAN_INVALID');
        return this.locked(plan.workspaceID,async(fd)=>{
            await this.authorize();
            const s=this.snapshot(plan.workspaceID),w=s.workspace,r=this.read(w),fp=fingerprint({action:'apply',policy:this.policyHash,planID,operationID});
            if(r.discard) error('WORKSPACE_DISCARD_OPERATION_IN_PROGRESS');
            let op=this.receipt(r,operationID,fp);
            if(op&&op.state!=='applying'){
                if(op.state==='failed'&&w.retirement?.operationID===operationID)return this.fail(w,r,op,op.reason??'WORKTREE_REMOVE_REFUSED',automatic);
                return op;
            }
            if(!this.policy.allowApply)error('WORKSPACE_APPLY_DISABLED');
            if(w.permanentReclaim) error('WORKSPACE_PERMANENT_RECLAIM_REQUIRED');
            if(readReclaimRequest(this.queue.directory,w.id)) error('WORKSPACE_RECLAIM_REQUESTED');
            if (w.execution.retireAfterIntegration && !verifyArchive) error('WORKSPACE_BUSINESS_ACCEPTANCE_REQUIRED');
            verifyArchive?.();
            this.ownership(w);
            if(op&&w.retirement?.operationID===operationID&&!existsSync(w.cwd)&&!this.entry(await this.registry(w),w.cwd)) {
                if(!r.disposition||await this.git(w.root,['rev-parse','--verify',r.disposition.retainedRef])!==op.head)error('WORKSPACE_RECOVERY_UNCONFIRMED');
                return this.finish(w,r,op,'absence-after-intent');
            }
            // An archived, already fenced automatic operation can be reconciled
            // after a long stop. It still has to match a new full safety check.
            const recoverArchived=!!verifyArchive&&op?.state==='applying'&&w.retirement?.operationID===operationID;
            if((!recoverArchived&&(this.now()>plan.expiresAt||this.now()<plan.checkedAt))||!plan.eligible){
                if(op)return this.fail(w,r,op,'WORKSPACE_PLAN_EXPIRED_OR_BLOCKED',automatic);
                error('WORKSPACE_PLAN_EXPIRED_OR_BLOCKED');
            }
            const check=await this.plan(plan.workspaceID, !!verifyArchive,automatic);
            if(op) {
                // Only our own persisted fence/revision may differ while recovering an interrupted command.
                check.revision=plan.revision;check.reasons=check.reasons.filter(x=>x!=='retirement_in_progress');check.eligible=check.reasons.length===0;
            }
            if(!check.eligible||check.binding!==plan.binding||check.git!==plan.git||check.tasks!==plan.tasks||check.revision!==plan.revision){
                if(op)return this.fail(w,r,op,'WORKSPACE_PLAN_CHANGED',automatic);
                error('WORKSPACE_PLAN_CHANGED');
            }
            if(!op) {
                if(r.revision!==plan.revision||w.retirement)error('WORKSPACE_REVISION_CHANGED');
                r.revision++;op={id:operationID,fingerprint:fp,state:'applying',revision:r.revision,planID,head:plan.head!,branch:plan.branch,retainedRef:r.disposition!.retainedRef,checkout:plan.checkout};this.add(r,op);this.write(w,r);
            }
            if(w.retirement&&(w.retirement.operationID!==operationID||w.retirement.phase!=='retiring'))error('WORKSPACE_RECOVERY_UNCONFIRMED');
            if(!w.retirement) {
                try {this.queue.transaction((q,cold)=>{
                    const current=q.workspaces.find(x=>x.id===w.id)!;
                    if(current.retirement||this.binding(current)!==plan.binding
                        || automatic && this.taskDigest(this.snapshotFor(q,w.id,true,cold))!==plan.tasks || q.tasks.some(t=>(!terminalTask(t) || holdsReviewCheckout(t))&&(t.workspaceID===w.id||t.sessionID===w.sessionID||t.resources.some(x=>matchesCheckout(x.key,hash(w.cwd))
                        ||x.mode==='exclusive'&&(x.key==='machine'||x.key===`repo:${hash(w.repository)}`)))))error('WORKSPACE_IN_USE');
                    current.retirement={operationID,phase:'retiring',retainedRef:op!.retainedRef!,retainedCommit:op!.head!};
                });} catch {return this.fail(w,r,op,'WORKSPACE_IN_USE',automatic);}
            }
            // Network authorization precedes the last filesystem/activity probe.
            // It must not open an extra async gap after that safety snapshot.
            try { await this.authorize(); } catch { return this.fail(w,r,op,'WORKSPACE_AUTHORIZATION_CHANGED',automatic); }
            // Recheck after the durable fence; heavy work is outside the queue transaction.
            const latest=await this.plan(w.id, !!verifyArchive,automatic);
            if(latest.git!==plan.git||latest.tasks!==plan.tasks||latest.reasons.some(reason=>reason!=='retirement_in_progress'))return this.fail(w,r,op,'WORKSPACE_PLAN_CHANGED',automatic);
            try { verifyArchive?.(); } catch { return this.fail(w,r,op,'WORKSPACE_ARCHIVE_CHANGED',automatic); }
            try { this.authorizationCurrent(); } catch { return this.fail(w,r,op,'WORKSPACE_AUTHORIZATION_CHANGED',automatic); }
            if(!recoverArchived&&(this.now()>plan.expiresAt||this.now()<plan.checkedAt))return this.fail(w,r,op,'WORKSPACE_PLAN_EXPIRED_OR_BLOCKED',automatic);
            try {
                await this.git(w.root,['worktree','remove','--',w.cwd],fd);
            } catch {
                if(!existsSync(w.cwd)){op.reason='WORKSPACE_REMOVAL_UNCONFIRMED';this.write(w,r);error('WORKSPACE_REMOVAL_UNCONFIRMED');}
                return this.fail(w,r,op,'WORKTREE_REMOVE_REFUSED',automatic);
            }
            if(existsSync(w.cwd)||this.entry(await this.registry(w),w.cwd))error('WORKSPACE_REMOVAL_UNCONFIRMED');
            return this.finish(w,r,op,'git-confirmed');
        });
    }
    private async fail(w:Workspace,r:Record,op:z.infer<typeof operationSchema>,reason:string,automatic?:ReclaimTarget) {
        let intact=false;
        if(existsSync(w.cwd)&&op.checkout){try{intact=(await this.inspectGit(w,false,automatic,!!automatic)).checkout===op.checkout;}catch{/* Unknown keeps the fence. */}}
        if(!intact){op.state='applying';op.reason='WORKSPACE_RECOVERY_UNCONFIRMED';this.write(w,r);return op;}
        op.state='failed';op.reason=reason;r.revision++;op.revision=r.revision;this.write(w,r);
        // Clear only this operation's fence, only while the original path still exists.
        if(existsSync(w.cwd))this.queue.transaction(q=>{const current=q.workspaces.find(x=>x.id===w.id)!;if(current.retirement?.operationID===op.id&&current.retirement.phase==='retiring')delete current.retirement;});
        return op;
    }
    private finish(w:Workspace,r:Record,op:z.infer<typeof operationSchema>,removal:'git-confirmed'|'absence-after-intent'|'absence-confirmed') {
        this.queue.transaction((q,cold)=>{
            const hot=q.workspaces.find(x=>x.id===w.id);
            const current=hot??cold?.workspace(w.id);
            if(current?.retirement?.operationID!==op.id)error('WORKSPACE_RECOVERY_UNCONFIRMED');
            current.retirement.phase='retired';
            if(!hot) cold!.saveWorkspace(current);
        });
        op.state='removed';delete op.reason;op.removal=removal;r.revision++;op.revision=r.revision;r.checkedAt=this.now();this.write(w,r);
        const reclaim = reclaimRecord(this.queue.directory,w);
        if (reclaim) {
            const reason = r.discard
                ? (removal === 'absence-confirmed' ? 'absence_confirmed' : 'discarded')
                : (r.purge?.releaseKind === 'branch-retained' ? 'branch_retained' : undefined);
            saveReclaimStatus(this.queue.directory,{...reclaim,status:{state:'released',reason,operationID:op.id},nextAt:0});
        }
        return op;
    }
    result(workspaceID:string,operationID?:string,history=false,task?:WorkspaceDiscardTask,create?:WorkspaceDiscardCreate) {
        const snapshot=this.snapshot(workspaceID),w=snapshot.workspace,r=this.read(w);
        if(task) {
            if(r.discard?.task) {
                if(fingerprint(r.discard.task)!==fingerprint(task) || operationID && operationID!==r.discard.operationID)
                    error('WORKSPACE_TASK_DISCARD_BINDING');
            } else this.assertDiscardTask(snapshot,task);
        }
        if(create) {
            if(r.discard?.create) {
                if(fingerprint(r.discard.create)!==fingerprint(create) || operationID && operationID!==r.discard.operationID)
                    error('WORKSPACE_TASK_DISCARD_BINDING');
            } else this.assertDiscardCreate(snapshot,create);
        }
        const scheduled = !w.retirement ? readScheduledDiscard(this.queue.directory, w.id) : undefined;
        let last = (task && !r.discard?.task || create && !r.discard?.create) ? undefined
            : operationID ? r.operations.find(op => op.id === operationID) : r.operations.at(-1);
        if (!last && operationID && scheduled && scheduled.operationID === operationID) {
            last = { id: operationID, fingerprint: fingerprint({ action: 'schedule-discard', workspaceID: w.id, operationID, task: scheduled.task, create: scheduled.create }),
                state: 'applying', revision: r.revision, reason: scheduled.reason ?? 'scheduled_after_task_end' };
        }
        return {workspaceID,revision:r.revision,workspaceState:w.retirement?.phase??'active',disposition:r.disposition,operation:last,
            ...(history?{operations:r.operations}:{}),
            rebuild:r.disposition&&!w.permanentReclaim?{command:'git',args:['-C',w.root,'worktree','add','-b',`recovered/${w.id}/${r.disposition.head.slice(0,12)}`,
                join(this.queue.directory,'restored',`${w.id}-${r.disposition.head.slice(0,12)}`),r.disposition.retainedRef]}:undefined};
    }
}
