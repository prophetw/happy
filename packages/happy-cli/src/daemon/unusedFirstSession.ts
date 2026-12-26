import { createHash, createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { TaskQueue } from 'happy-agent/automation';
import type { ApiMachineClient, ManualSleepSessionResult } from '@/api/apiMachine';
import type { Metadata } from '@/api/types';
import { decodeBase64, encodeBase64, encrypt } from '@/api/encryption';
import { readPersistedSession } from '@/persistence';
import { observePersistedProcess } from './automationControl';
import { readCodexSleepPage, readPreviousCodexTaskProcess, sameSessionKey, sessionSleepOwner } from './codexSleep';
import { applyManualSleepMetadata } from './registerSleepSessionHandler';
import { resolveIdleSleepMs } from './sessionSleepPolicy';
import type { TrackedSession } from './types';

export type UnusedSessionRequest = {
    machineID: string; grantID: string; sessionId: string; createRequestID: string; sendRequestID: string;
    apply: boolean; at: number; proof: string;
};
export type UnusedSessionResult = {
    releaseState: 'eligible' | 'released' | 'releasing' | 'skipped'; pid?: number; reason?: string;
};
type Bindings = {
    token: string; machineId: string; workerID: string; bootTimeMs: number; serverUrl: string;
    queue: TaskQueue;
    api: Pick<ApiMachineClient, 'probeUnusedSession' | 'updateSessionMetadata'>;
    owner: () => TrackedSession | undefined;
    busy: (pid: number) => boolean;
    release: (id: string) => Promise<ManualSleepSessionResult>;
    deactivate: (id: string) => Promise<boolean>;
};

// The host attests the permanently blocked first assignment. Independently
// match its exact creation, original process, Worker ledger and raw Relay log.
export async function releaseUnusedFirstSession(input: UnusedSessionRequest, deps: Bindings): Promise<UnusedSessionResult> {
    const { sessionId: id, grantID, machineID, createRequestID, sendRequestID, apply, at } = input;
    const { token, serverUrl, api, queue, workerID } = deps;
    const skip = (reason: string): UnusedSessionResult => ({ releaseState: 'skipped', reason });
    const proof = createHmac('sha256', token).update(JSON.stringify(['session-release-unused',machineID,grantID,
        id,createRequestID,sendRequestID,apply,at])).digest();
    if (machineID !== deps.machineId || Math.abs(Date.now() - at) > 30000
        || !sameSessionKey(proof, decodeBase64(input.proof))) return skip('authorization');
    const workspaceID = createHash('sha256').update(grantID + '\n' + createRequestID).digest('hex');
    const saved = readPersistedSession(id, { strict: true });
    const registration = saved?.automationRegistration;
    const receipt = registration?.receipt;
    const pid = receipt?.launchPid;
    const owner = saved?.taskOwner;
    if (!saved || !pid || !owner || saved.codexSleep || saved.encryptionVariant !== 'dataKey'
        || registration?.workerID !== workerID || receipt.operation !== 'create' || receipt.state !== 'confirmed'
        || receipt.sessionID !== id || receipt.workspaceID !== workspaceID || owner.workspaceID !== workspaceID
        || owner.workerID !== workerID || owner.identity.pid !== pid || saved.savedAt < deps.bootTimeMs
        || !sessionSleepOwner(saved.metadata, machineID, pid, workspaceID)) return skip('registration');
    const key = decodeBase64(saved.encryptionKey);
    const read = async () => {
        const page = await readCodexSleepPage(serverUrl, token, id, 0, 8, { ...saved, encryptionKey: key });
        if (page.kind !== 'page' || !page.startupOnly || page.sleepState.archiveVersion !== 0
            || !sessionSleepOwner(page.metadata, machineID, pid, workspaceID)
            || page.metadata.path !== saved.metadata.path || page.metadata.flavor !== saved.metadata.flavor
            || !page.metadata.automationTask) return;
        return page;
    };
    const publish = (metadata: Metadata, version: number) => api.updateSessionMetadata(serverUrl,id,
        encodeBase64(encrypt(key,'dataKey',metadata)),version);
    const unclaimed = (includeHistory: boolean) => queue.transaction((s,cold) => {
        const workspaces = s.workspaces.filter(w => w.sessionID === id || w.id === workspaceID);
        const [w] = workspaces;
        return workspaces.length === 1 && w?.id === workspaceID && w.sessionID === id && w.grantID === grantID
            && w.stage === 'ready' && !w.retirement && w.cwd === saved.metadata.path
            && (!w.createRequestID || w.createRequestID === createRequestID)
            && !s.tasks.some(t => t.sessionID === id || t.workspaceID === workspaceID || t.requestID === sendRequestID)
            && !s.cancellations.some(c => c.sessionID === id) && !!cold && !cold.taskByRequest(grantID,sendRequestID)
            && (!includeHistory || !cold.listTasks().some(t => t.sessionID === id || t.workspaceID === workspaceID));
    },true);
    const tracked = deps.owner();
    const owns = () => {
        if (!tracked || deps.owner() !== tracked || tracked.pid !== pid || tracked.taskWorkspaceID !== workspaceID
            || tracked.happySessionId !== id || tracked.startedBy !== 'daemon' || tracked.tmuxSessionId
            || !(tracked.handoff ? tracked.handoff.valid() : tracked.childProcess?.pid === pid)
            || deps.busy(pid) || !resolveIdleSleepMs()) return false;
        const current = readPersistedSession(id,{ strict:true });
        const process = readPreviousCodexTaskProcess(pid, saved.metadata.path, saved.metadata.flavor);
        return process?.workspaceID === workspaceID && isDeepStrictEqual(process.identity, owner.identity)
            && current?.savedAt === saved.savedAt && !current.codexSleep && current.encryptionKey === saved.encryptionKey
            && isDeepStrictEqual(current.taskOwner,owner) && isDeepStrictEqual(current.automationRegistration,registration);
    };
    const exited = () => observePersistedProcess(saved,machineID,deps.bootTimeMs) === 'stopped';
    const before = await read();
    if (!before || !unclaimed(true)) return skip('input_or_queue');
    const { metadata, sleepState } = before;
    if (metadata.lifecycleState === 'sleeping' && metadata.sleep?.manual && exited()) {
        if (metadata.sleep.releaseState === 'released') return { releaseState:'released', pid };
        if (metadata.sleep.releaseState !== 'releasing') return skip('other_sleep');
    } else {
        const sleep = metadata.sleep;
        if (metadata.lifecycleState !== 'running' || !sleep?.applicable || sleep.reason !== 'managed-task'
            || sleep.block !== 'awaiting-completed-turn' || sleep.manual || sleep.wokeAt || sleep.sleepingAt
            || sleep.releaseState || sleep.dueAt || sleep.idleSince || !sleep.idleMs || !owns()) return skip('owner_or_policy');
        const start = performance.now();
        const probe = await api.probeUnusedSession(serverUrl,id,key,apply);
        // A runner surviving an upgrade knows the original non-forced RPC.
        // It checks native activity, permissions and input before this refusal.
        const legacy = tracked?.handoff && probe?.unused === undefined && probe?.block === 'awaiting-completed-turn';
        if (!probe || probe.success !== false || !legacy && (!probe.unused || probe.pid !== pid)) return skip('executor_busy');
        if (!owns() || !unclaimed(false)) return skip('changed');
        if (!apply) return { releaseState:'eligible', pid };
        const sleeping = applyManualSleepMetadata(metadata,{nativeContinuity:'fresh-context'});
        const version = sleepState.metadataVersion + 1;
        if (!await publish({...sleeping,sleep:{...sleeping.sleep!,releaseState:'releasing'}},version-1)) return skip('metadata_changed');
        // Never stop on stale observations. Revert only our own version if
        // input, approval, scheduling or ownership changed across the await.
        let stopping = false;
        try {
            const last = await read();
            if (!last || last.sleepState.metadataVersion !== version || last.sleepState.seq !== sleepState.seq
                || last.sleepState.agentStateVersion !== sleepState.agentStateVersion
                || !unclaimed(false) || !owns() || performance.now() - start > 12000) return skip('changed');
            const result = await deps.release(id);
            stopping = result.success && result.pid === pid;
            if (!stopping) return skip('stop_unconfirmed');
        } finally {
            if (!stopping && !await publish(metadata,version)) throw Error('unused_session_restore_unconfirmed');
        }
    }
    if (!exited() || !apply) return { releaseState:'releasing', pid };
    const after = await read();
    if (!after || after.metadata.lifecycleState !== 'sleeping' || !after.metadata.sleep?.manual
        || after.metadata.sleep.releaseState !== 'releasing' || !unclaimed(false) || !exited() || deps.busy(pid))
        return skip('exit_changed');
    if (!await deps.deactivate(id)) return skip('deactivation_unconfirmed');
    if (!await publish(applyManualSleepMetadata(after.metadata),after.sleepState.metadataVersion)) return skip('metadata_changed');
    return { releaseState:'released', pid };
}
