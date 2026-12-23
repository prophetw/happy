import { relayTransportUrl } from '@/relay/localTransport';
import { workspaceAdmissionSchema, type DotDispatchModelsPolicy } from '@slopus/happy-wire';
import { createWorkspaceOwnerRpc, readWorkspaceReclaimPolicy } from '@/api/workspaceOwnerRpc';
import { join } from 'node:path';
import { verifyAutomationWorkerOwner } from '@/api/automationIdentity';
import { createDaemonTransport, HTTPWorkerRunner, ProofClient, QueueLedgerError, WorkspaceAdmissionError, type DaemonTransportBindings,
    type ProofIdentity, type WorkerPresenceEvent, type WorkerRegistration } from 'happy-agent/automation';
import type { Machine } from '@/api/types';
import type { TrackedSession } from './types';
import { readRemoteRefPins } from 'happy-agent/automation/production';

export type DaemonAutomationOptions = {
    endpoint: string; identity: ProofIdentity; registration: WorkerRegistration;
    codexDefaultModel?: string;
    report: (event: WorkerPresenceEvent) => void;
};
/** Explicit opt-in only: no key-file discovery, login, public listener, or automatic grant. */
export async function startDaemonAutomation(options: DaemonAutomationOptions, bindings: {
    machine: Machine; token: string; serverUrl: string; happyHomeDir: string;
    sessions: () => TrackedSession[]; control: DaemonTransportBindings['control'];
    resumeSession?: DaemonTransportBindings['resumeSession'];
    localSessionStopped?: (sessionID: string) => boolean;
    taskSleepState?: DaemonTransportBindings['taskSleepState'];
    dispatchModels?: (requireFresh?: boolean) => Promise<DotDispatchModelsPolicy | undefined>;
    reconcileStoppedSessions?: () => Promise<void>;
    startupSignal?: AbortSignal;
    restoreSessions?: (worker: HTTPWorkerRunner['worker']) => void;
}) {
    if (options.registration.id !== options.identity.id || options.registration.machineID !== bindings.machine.id
        || bindings.machine.encryptionVariant !== 'dataKey') throw new Error('AUTOMATION_WORKER_IDENTITY_MISMATCH');
    await verifyAutomationWorkerOwner(bindings.serverUrl, bindings.token, options.registration.userID, bindings.startupSignal);
    await bindings.reconcileStoppedSessions?.();
    const machine = bindings.machine;
    const transport = createDaemonTransport({
        get serverUrl() { return relayTransportUrl(bindings.serverUrl, bindings.token); },
        get token() { return bindings.token; },
        control: bindings.control,
        dispatchModels: bindings.dispatchModels,
        resumeSession: bindings.resumeSession,
        localSessionStopped: bindings.localSessionStopped,
        taskSleepState: bindings.taskSleepState,
        machine: () => ({ ...machine, seq: 0, createdAt: 0, updatedAt: 0, active: true, activeAt: Date.now(), daemonState: null, dataEncryptionKey: null,
            encryption: { key: machine.encryptionKey, variant: machine.encryptionVariant } }),
        sessions: () => bindings.sessions().flatMap(s => s.happySessionId && s.encryption?.encryptionVariant === 'dataKey' ? [{
            id: s.happySessionId, seq: s.encryption.seq, createdAt: 0, updatedAt: 0, active: false, activeAt: 0,
            metadata: s.happySessionMetadataFromLocalWebhook, agentState: null, dataEncryptionKey: null,
            encryption: { key: s.encryption.encryptionKey, variant: s.encryption.encryptionVariant },
        }] : []),
    });
    // A poll already in flight may have claimed a job. Finish that job with its
    // original authorization while fencing new sends synchronously on SIGTERM.
    const controller = new AbortController();
    const requests = new AbortController();
    const client = new ProofClient(options.endpoint, options.identity, 'worker', { signal: requests.signal });
    let runner: HTTPWorkerRunner;
    try {
        const pinsFile = process.env.HAPPY_CONTROL_REMOTE_REFS_FILE;
        const pins = pinsFile ? readRemoteRefPins(pinsFile) : undefined;
        const owner = createWorkspaceOwnerRpc({url:process.env.HAPPY_WORKSPACE_OWNER_RPC_URL,origin:process.env.HAPPY_WORKSPACE_OWNER_RPC_ORIGIN},
            machine.id,()=>bindings.token);
        runner = new HTTPWorkerRunner(client, options.registration, transport, join(bindings.happyHomeDir, 'automation-worker'),
            Date.now, undefined, undefined, pins, target=>readWorkspaceReclaimPolicy(owner,target), async scope => {
                const reply = await owner?.({route:'admission',body:{...scope,action:'check'}});
                const received = reply?.body as {ok?:boolean;data?:unknown;error?:{code?:string}} | undefined;
                if (!received?.ok) throw new WorkspaceAdmissionError(received?.error?.code ?? 'WORKSPACE_OWNER_OFFLINE');
                return workspaceAdmissionSchema.parse(received.data);
            });
    }
    catch (error) {
        if (error instanceof QueueLedgerError) {
            try { options.report({ state: 'unavailable', code: error.code, queuePhase: error.queuePhase }); }
            catch { /* Preserve the startup error if reporting fails. */ }
        }
        throw error;
    }
    bindings.restoreSessions?.(runner.worker);
    const fence = () => controller.abort();
    if (bindings.startupSignal?.aborted) fence();
    bindings.startupSignal?.addEventListener('abort', fence, { once: true });
    const running = runner.run(controller.signal, 250, options.report);
    return {
        keepPendingCreate: runner.worker.keepPendingCreate.bind(runner.worker),
        manualSleepWorkspaceID: runner.worker.manualSleepWorkspaceID.bind(runner.worker),
        confirmTaskIdle: runner.worker.confirmTaskIdle.bind(runner.worker),
        authorizeTaskManualWake: runner.worker.authorizeTaskManualWake.bind(runner.worker),
        stop: async () => {
            bindings.startupSignal?.removeEventListener('abort', fence);
            fence();
            // Leave time for already claimed jobs to return their receipts within the six-second drain.
            const deadline = setTimeout(() => {
                runner.worker.queue.closeWriter();
                requests.abort();
            }, 5000);
            try { await running; } finally {
                clearTimeout(deadline);
                runner.worker.queue.closeWriter();
            }
        },
    };
}
