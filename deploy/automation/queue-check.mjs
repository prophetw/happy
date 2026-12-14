// Read-only dual-reader queue verification for managed Happy Worker transitions.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';

const [action, directory, planJSON, liveDirectory] = process.argv.slice(2);
const plan = JSON.parse(planJSON);
const { TaskQueue: Old, SessionProcessArchive, readLinuxProcess } = await import(pathToFileURL(plan.oldRestPath));
const { TaskQueue: Candidate } = await import(pathToFileURL(plan.candidateRestPath));
const options = { machineID: plan.machineID };
const terminalTask = t => ['completed', 'failed', 'cancelled'].includes(t.state);
const read = (Reader, root) => new Reader(root, plan.queuePolicy, { ...options, readOnly: true })
    .transaction(state => state, true);
const summarize = s => ({
    policy: s.policy,
    tasks: s.tasks.length,
    workspaces: s.workspaces.length,
    dispatched: s.tasks.filter(t => t.dispatched).length,
    schedulers: Object.keys(s.schedulers).length,
});
const machineExclusive = t => !terminalTask(t) && !['queued', 'waiting-resource'].includes(t.state)
    && t.resources.some(r => r.key === 'machine' && r.mode === 'exclusive');

// A reader can initialize stdin as a nonblocking pipe. Drain the full proof
// before locking the queue so large proofs never fail mid-read with EAGAIN.
const baseline = action === 'retention' ? JSON.parse(Buffer.from(await text(process.stdin), 'base64').toString('utf8')) : null;
// Keep both readers on the same generation while live scheduling continues.
const original = new Old(directory, plan.queuePolicy, { ...options, readOnly: true }).transaction((state, cold) => {
    if (action !== 'handoff') assert.deepEqual(read(Candidate, directory), state);
    if (baseline) {
        state = { ...state, tasks: [...state.tasks] };
        const hot = new Set(state.tasks.map(t => t.id));
        for (const previous of baseline.taskBindings) {
            if (!hot.has(previous.id)) {
                const archived = cold?.task(previous.id);
                assert.ok(archived, 'LOST_TASK');
                state.tasks.push(archived);
            }
        }
        for (const previous of baseline.cancelBindings) {
            const current = state.cancellations.find(c => c.grantID === previous.grantID && c.requestID === previous.requestID)
                ?? cold?.cancellation(previous.grantID, previous.requestID);
            assert.deepEqual(current, previous, 'CANCEL_BINDING_CHANGED');
        }
    }
    return state;
}, true);
const hasCancellation = t => original.cancellations.some(c =>
    c.grantID === t.grantID && c.sessionID === t.sessionID && c.taskIDs.includes(t.id)
    && (!c.sendRequestID || c.sendRequestID === t.requestID));
const lease = task => createHash('sha256').update(JSON.stringify([task.authorization, task.workspaceID])).digest('hex');
const target = ({ id, sessionID, processID, workerID, grantID }) => ({ id, sessionID, processID, workerID, grantID });
for (const t of original.tasks.filter(t => !terminalTask(t))) {
    assert.ok(t.workerID && t.workerID === plan.workerID && t.grantID && t.sessionID, 'QUEUE_WORKER_BINDING_CHANGED');
    if (t.state === 'canceling') assert.ok(t.dispatched && hasCancellation(t), 'CANCEL_BINDING_MISSING');
}
const originalExclusive = original.tasks.filter(machineExclusive);
const holder = plan.knownGlobalHolder;
const matchesHolder = t => Boolean(holder) && t.id === holder.taskID && t.requestID === holder.requestID
    && t.sessionID === holder.sessionID && t.processID === holder.processID
    && t.dispatched && t.seq === holder.seq;
assert.ok(originalExclusive.every(matchesHolder), 'UNEXPLAINED_ORIGINAL_MACHINE_EXCLUSIVE');

if (action === 'cold-baseline') {
    console.log(JSON.stringify({
        readersAgree: true,
        ...summarize(original),
        taskBindings: original.tasks.map(t => ({
            id: t.id,
            requestID: t.requestID,
            workerID: t.workerID,
            grantID: t.grantID,
            messageID: t.messageID ?? null,
            processID: t.processID ?? null,
            sessionID: t.sessionID,
            state: t.state,
            dispatched: t.dispatched ?? null,
            seq: t.seq ?? null,
            fingerprint: t.fingerprint,
            lease: lease(t),
            terminal: terminalTask(t),
        })),
        cancelBindings: original.cancellations,
        workspaceBindings: original.workspaces.map(w => ({ id: w.id, fingerprint: w.fingerprint })),
    }));
} else if (action === 'handoff') {
    if (holder) {
        const task = originalExclusive.find(matchesHolder);
        const identity = readLinuxProcess(holder.processID);
        const proofName = createHash('sha256').update('session:' + holder.sessionID).digest('hex') + '.json';
        const proof = JSON.parse(readFileSync(join(directory, 'session-process-proofs', proofName), 'utf8')).value;
        const processesDir = plan.sessionsProcessesDir || join(homedir(), '.happy/sessions.json.processes');
        const launch = new SessionProcessArchive(processesDir).read(holder.sessionID);
        assert.ok(task?.state === 'running' && task.grantID && task.turnID
            && identity?.startTicks === holder.startTicks && identity.processGroup === holder.processID
            && proof.machineID === plan.machineID && proof.sessionID === holder.sessionID && proof.source === 'rpc-running'
            && launch?.metadata.hostPid === holder.processID && launch.metadata.machineId === plan.machineID,
            'MACHINE_EXCLUSIVE_PROOF_MISMATCH');
        assert.deepEqual(identity, proof.identity, 'MACHINE_EXCLUSIVE_IDENTITY_CHANGED');
    }
    const preparing = original.tasks.filter(task => task.state === 'preparing');
    const abandoned = new Map((plan.abandonedPreparations ?? []).map(row => [row.taskID, row]));
    const hasUncertain = preparing.some(task => {
        const recovered = abandoned.get(task.id);
        if (recovered && task.state === 'preparing' && !task.dispatched && task.seq === undefined
            && task.sessionID === recovered.sessionID && task.processID === recovered.processID) return false;
        // Past the durable send boundary, the next scheduler will only observe.
        if (task.dispatched) return false;
        return task.seq !== undefined
            || task.ownerPID !== Number(liveDirectory) || !task.sessionID || task.reason === 'session_resuming';
    });
    assert.ok(!hasUncertain, 'UNSAFE_PREPARATION_HANDOFF');
    const active = original.tasks.filter(t => t.dispatched && !terminalTask(t) && t.processID).flatMap(t => {
        const identity = readLinuxProcess(t.processID);
        return identity?.processGroup === t.processID ? [{ ...target(t), startTicks: identity.startTicks }] : [];
    });
    console.log(JSON.stringify({ active, preparing: preparing.length, preparingUnsent: preparing.every(t => !t.dispatched), canceling: original.tasks.filter(t => t.state === 'canceling').length, knownMachineHolderProved: Boolean(holder) }));
} else if (action === 'compatibility') {
    const cancelled = original.tasks.filter(t => t.dispatched && t.state === 'cancelled' && hasCancellation(t)).map(target);
    console.log(JSON.stringify({ readersAgree: true, cancelled, ...summarize(original) }));
} else if (action === 'retention') {
    const before = baseline;
    const tasks = new Map(original.tasks.map(t => [t.id, t]));
    const workspaces = new Map(original.workspaces.map(w => [w.id, w]));
    for (const previous of before.taskBindings) {
        const current = tasks.get(previous.id);
        assert.ok(current && current.requestID === previous.requestID && current.sessionID === previous.sessionID);
        assert.ok(!previous.dispatched || current.dispatched);
        assert.ok(previous.workerID === current.workerID && previous.grantID === current.grantID);
        if (previous.dispatched && previous.processID !== null) assert.equal(current.processID, previous.processID);
        assert.ok(previous.seq === null || current.seq === previous.seq);
        assert.ok(previous.messageID === null || current.messageID === previous.messageID);
        if (previous.state === 'canceling') assert.ok(['canceling', 'cancelled'].includes(current.state));
        // Generated checkout leases can be refined on restart. The original grant cannot change.
        assert.equal(previous.lease, lease(current));
        if (previous.terminal) assert.ok(current.state === previous.state && current.fingerprint === previous.fingerprint);
    }
    for (const previous of before.workspaceBindings) {
        assert.ok(workspaces.get(previous.id)?.fingerprint === previous.fingerprint);
    }
    console.log(JSON.stringify({
        readersAgree: true,
        ...summarize(original),
        retainedTasks: before.taskBindings.length,
        retainedWorkspaces: before.workspaceBindings.length,
    }));
} else {
    throw Error('UNKNOWN_ACTION');
}
