// Read-only dual-reader queue verification for managed Happy Worker transitions.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

const original = read(Old, directory);
const originalExclusive = original.tasks.filter(machineExclusive);
const holder = plan.knownGlobalHolder;
const matchesHolder = t => Boolean(holder) && t.id === holder.taskID && t.requestID === holder.requestID
    && t.sessionID === holder.sessionID && t.processID === holder.processID
    && t.dispatched && t.seq === holder.seq;
assert.ok(originalExclusive.every(matchesHolder), 'UNEXPLAINED_ORIGINAL_MACHINE_EXCLUSIVE');
if (action !== 'handoff') assert.deepEqual(read(Candidate, directory), original);

if (action === 'cold-baseline') {
    console.log(JSON.stringify({
        readersAgree: true,
        ...summarize(original),
        taskBindings: original.tasks.map(t => ({
            id: t.id,
            requestID: t.requestID,
            sessionID: t.sessionID,
            state: t.state,
            dispatched: t.dispatched ?? null,
            seq: t.seq ?? null,
            fingerprint: t.fingerprint,
            terminal: terminalTask(t),
        })),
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
        return task.dispatched || task.seq !== undefined
            || task.ownerPID !== Number(liveDirectory) || !task.sessionID || task.reason === 'session_resuming';
    });
    assert.ok(!hasUncertain && !original.tasks.some(task => task.state === 'canceling'), 'UNSAFE_PREPARATION_HANDOFF');
    console.log(JSON.stringify({ preparing: preparing.length, preparingUnsent: !hasUncertain, knownMachineHolderProved: Boolean(holder) }));
} else if (action === 'compatibility') {
    console.log(JSON.stringify({ readersAgree: true, ...summarize(original) }));
} else if (action === 'retention') {
    const before = JSON.parse(Buffer.from(readFileSync(0, 'utf8'), 'base64').toString('utf8'));
    const tasks = new Map(original.tasks.map(t => [t.id, t]));
    const workspaces = new Map(original.workspaces.map(w => [w.id, w]));
    for (const previous of before.taskBindings) {
        const current = tasks.get(previous.id);
        assert.ok(current && current.requestID === previous.requestID && current.sessionID === previous.sessionID);
        assert.ok(!previous.dispatched || current.dispatched);
        assert.ok(previous.seq === null || current.seq >= previous.seq);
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
