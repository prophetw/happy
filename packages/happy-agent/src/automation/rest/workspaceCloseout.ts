import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceDeliveryReceiptSchema, workspaceDiscardTaskSchema, workspaceOperationSchema, type WorkspaceReleaseKind } from '@slopus/happy-wire';
import { z } from 'zod';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import { MetadataStore } from './store';
import { reclaimRecord, type ReclaimStatus } from './workspaceReclaimState';
import { readReclaimRequest } from './workspaceReclaimRequests';
import type { Workspace, QueueTask } from './taskQueue';

export function workspaceBinding(w: Workspace) {
    return hash(canonicalBody({ id:w.id, grant:w.grantID, project:w.projectID, root:w.root, cwd:w.cwd,
        repository:w.repository, base:w.baseCommit, creationBranch:w.branch, fingerprint:w.fingerprint, session:w.sessionID, manager:w.managedBy }));
}

/** A retired queue flag can precede the final Owner write. Only return the original completed removal. */
export function taskDiscardReceipt(directory:string, w:Workspace, task?:QueueTask) {
    const retirement=w.retirement;
    if (retirement?.phase!=='retired' || retirement.retainedRef!=='' || !w.managedBy) return;
    if (task && (task.workspaceID!==w.id || task.sessionID!==w.sessionID || task.grantID!==w.grantID)) return;
    const store=join(directory,'workspace-lifecycle');
    if (!existsSync(store)) return;
    const raw=new MetadataStore(store,128*1024,false).get('workspace:'+w.id);
    const record=z.object({binding:z.literal(workspaceBinding(w)),discard:z.object({
        operationID:z.literal(retirement.operationID),task:workspaceDiscardTaskSchema.optional(),
    }).optional(),operations:z.array(workspaceOperationSchema).max(16)}).safeParse(raw);
    if (!record.success) return;
    const op=record.data.operations.find(o=>o.id===retirement.operationID);
    if (op?.state!=='removed' || !op.removal || op.retainedRef!=='') return;
    if (record.data.discard) {
        const target=record.data.discard.task;
        // The plan is bound to one initiating turn, but removal retires the entire verified checkout.
        if (target && (target.sessionID!==w.sessionID || target.grantID && target.grantID!==w.grantID
            || target.queueID!==hash(w.grantID+'\n'+target.requestID))) return;
        if (!op.planID) return;
        return {state:'released' as const,operationID:op.id,reason:undefined,removal:op.removal};
    }
    // Historical absent checkouts reconciled by Owner carry removal='absence-confirmed' without a discard plan.
    if (op.removal!=='absence-confirmed' || op.planID) return;
    return {state:'released' as const,operationID:op.id,reason:'absence_confirmed' as const,removal:op.removal};
}

/** Read the authoritative Owner reclaim receipt for either a send task or a create-only workspace receipt. */
export function workspaceReclaimReceipt(directory: string, workspace: Workspace, task?: QueueTask): {
    reclaim?: ReclaimStatus;
    releaseKind?: WorkspaceReleaseKind;
    retainedBranch?: string;
} {
    let reclaim: ReclaimStatus | undefined;
    let releaseKind: WorkspaceReleaseKind | undefined;
    let retainedBranch: string | undefined;
    const req = readReclaimRequest(directory, workspace.id);
    if (workspace.retirement?.retainedRef === '') {
        const discarded = taskDiscardReceipt(directory, workspace, task);
        if (discarded?.state === 'released') {
            reclaim = { state: discarded.state, operationID: discarded.operationID, reason: discarded.reason };
            releaseKind = discarded.removal === 'absence-confirmed' ? 'absent' : 'discarded';
        }
    } else {
        reclaim = reclaimRecord(directory, workspace)?.status;
        if (req?.progress.state === 'released') {
            releaseKind = req.progress.releaseKind ?? (req.progress.branchRetained ? 'branch-retained' : undefined);
            retainedBranch = req.progress.retainedBranch;
            if (!reclaim || reclaim.state !== 'released') reclaim = { state: 'released', operationID: req.progress.operationID, reason: req.progress.reason };
        }
        if (!releaseKind && reclaim?.state === 'released') {
            releaseKind = reclaim.reason === 'branch_retained' ? 'branch-retained' : 'merged';
        }
        if (releaseKind === 'branch-retained' && !retainedBranch && workspace.branch) retainedBranch = workspace.branch;
    }
    return { reclaim, releaseKind, retainedBranch };
}

export function workspaceCloseoutEvidence(directory:string, w:Workspace, sendRequestID?:string) {
    if (!w.managedBy || w.execution.mode !== 'worktree' || !w.createRequestID && !w.admission) return;
    const evidence = { workspaceID:w.id, createRequestID:w.createRequestID ?? w.admission?.createRequestID,
        closeoutChoice:w.execution.closeout ?? w.admission?.choice, closeoutHeld:w.closeoutHeld,
        admissionPolicy:w.admission?.policy, workspaceMachineID:w.managedBy?.machineID };
    const path = join(directory,'workspace-delivery');
    if (!sendRequestID || !existsSync(path)) return evidence;
    try {
        const value = new MetadataStore(path,128*1024,false).get(w.id);
        if (!value) return evidence;
        const record = z.object({scope:z.literal(workspaceBinding(w)),requestID:z.string(),receipt:workspaceDeliveryReceiptSchema}).parse(value);
        if (record.requestID !== sendRequestID) return evidence;
        const receipt = record.receipt;
        return {...evidence,deliveryPhase:receipt.phase,deliveryOperationID:receipt.operationID,deliveryTarget:receipt.targetRef,
            deliveryRemote:receipt.remote,mergedTarget:receipt.mergedTarget,deliveryBlocker:receipt.blocker,localMain:receipt.localMain };
    } catch { return {...evidence,deliveryBlocker:'WORKSPACE_DELIVERY_UNCONFIRMED'}; }
}
