import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
    currentProcessOwnerUid,
    isWin32HostOrTest,
    killWin32ProcessTree,
    readHostProcess,
    readLinuxProcess,
    sameHostPath,
    type PersistedSessionProcess,
    type Win32LaunchBindingsStore,
} from 'happy-agent/automation';
import type { Receipt } from './automationControl';
import type { PersistedSession } from '@/persistence';
import { AUTOMATION_CREATE_ENV, type AutomationCreateBinding } from './automationCreate';

// Search only local records that already contain a session key. Relay metadata,
// a matching title, directory, or a recycled PID cannot establish a launch.
export function registeredCreate(
    sessions: Record<string, PersistedSession>, workerID: string, machineID: string,
    requestID: string, previous: Receipt | null, workspaceID?: string,
): Receipt | undefined {
    let found: Receipt | undefined;
    for (const [sessionID, session] of Object.entries(sessions)) {
        const stored = session.automationRegistration;
        const owner = session.taskOwner;
        const m = session.metadata;
        let proof = stored?.receipt;
        if (proof) {
            if (proof.requestID !== requestID) continue;
            if (stored?.workerID !== workerID || proof.sessionID !== sessionID || proof.launchPid !== m.hostPid
                || proof.directoryHash && proof.directoryHash !== createHash('sha256').update(m.path).digest('hex')
                || owner && (owner.workerID !== workerID || owner.workspaceID !== proof.workspaceID)
                || m.happyTask && m.happyTask.taskId !== proof.workspaceID) throw new Error('CREATE_REGISTRATION_CONFLICT');
        } else {
            // Older records lack the nonce. Require the still-live original
            // process, including its kernel generation and initial environment.
            if (!workspaceID || !owner || owner.workspaceID !== workspaceID) continue;
            if (!previous) throw new Error('CREATE_REGISTRATION_UNVERIFIED');
            if (!previous.launchID
                || previous.launchPid !== m.hostPid || owner.workerID !== workerID || process.platform !== 'linux'
                || m.startedBy !== 'daemon' || !m.startedFromDaemon || m.happyTask && m.happyTask.taskId !== workspaceID
                || owner.identity.pid !== m.hostPid || !sameHostPath(owner.identity.cwd, m.path)) continue;
            if (!isDeepStrictEqual(readLinuxProcess(m.hostPid), owner.identity)) continue;
            let env: string[];
            try { env = readFileSync(`/proc/${m.hostPid}/environ`, 'utf8').split('\0'); }
            catch { continue; }
            if (!env.includes(`${AUTOMATION_CREATE_ENV}=${requestID}:${previous.launchID}`)
                || !env.includes('HAPPY_TASK_ID=' + workspaceID) || !isDeepStrictEqual(readLinuxProcess(m.hostPid), owner.identity)) continue;
            proof = { ...previous, directoryHash: createHash('sha256').update(m.path).digest('hex'),
                workspaceID, sessionID, state: 'confirmed', errorCode: undefined };
        }
        if (found || m.machineId !== machineID || !session.encryptionKey || session.encryptionVariant !== 'dataKey'
            || Buffer.from(session.encryptionKey, 'base64').length !== 32) throw new Error('CREATE_REGISTRATION_CONFLICT');
        found = proof;
    }
    return found;
}

export type StopBinding = { pid: number; savedAt: number; target: string; evidence?: string; original?: boolean };

export function stopBinding(process: PersistedSessionProcess, sessionID: string): StopBinding {
    const { machineId, hostPid } = process.metadata;
    const target = createHash('sha256').update(JSON.stringify([machineId, sessionID, hostPid, process.savedAt])).digest('hex');
    return { pid: hostPid, savedAt: process.savedAt, target };
}

/** Only for verified detached task runners (Linux /proc or Windows Win32_Process + daemon-private binding). A saved PID or scheduling proof alone is never sufficient. */
export function recoverTaskOwner(input: {
    sessionID: string; session: PersistedSession; machineID: string; workerID: string;
    workspace: { id: string; cwd: string };
    latest: () => PersistedSessionProcess | undefined;
    confirmLegacy: (binding: AutomationCreateBinding, pid: number) => boolean;
    win32Bindings?: Win32LaunchBindingsStore;
}) {
    const { sessionID, session, machineID, workerID, workspace, latest, win32Bindings } = input;
    const m = session.metadata, pid = m.hostPid;
    const isWin = isWin32HostOrTest();
    if ((process.platform !== 'linux' && !isWin) || !pid || session.codexSleep || m.machineId !== machineID
        || m.startedBy !== 'daemon' || !m.startedFromDaemon || !sameHostPath(m.path, workspace.cwd)
        || m.happyTask && m.happyTask.taskId !== workspace.id) return;
    const identity = isWin ? readHostProcess(pid, workspace.cwd) : readLinuxProcess(pid);
    if (!identity || identity.uid !== currentProcessOwnerUid() || identity.processGroup !== pid || !sameHostPath(identity.cwd, workspace.cwd)) return;
    const saved = latest();
    if (!saved || saved.savedAt !== session.savedAt || saved.metadata.hostPid !== pid || saved.metadata.machineId !== machineID) return;
    const registration = stopBinding(saved, sessionID);
    const valid = () => {
        const current = latest();
        const live = isWin ? readHostProcess(pid, workspace.cwd) : readLinuxProcess(pid);
        return !!current && stopBinding(current, sessionID).target === registration.target
            && isDeepStrictEqual(live, identity);
    };
    try {
        if (isWin) {
            const binding = win32Bindings?.read(pid, identity.startTicks);
            if (!binding || binding.workspaceID !== workspace.id || binding.bootID !== identity.bootID
                || binding.cgroup !== identity.cgroup || !sameHostPath(binding.cwd, workspace.cwd)
                || binding.machineId !== machineID || (binding.workerID && binding.workerID !== workerID)) return;
            if (session.taskOwner) {
                const owner = session.taskOwner;
                if (owner.workerID !== workerID || owner.workspaceID !== workspace.id || !isDeepStrictEqual(identity, owner.identity)) return;
            } else {
                if (!binding.automationCreate
                    || !input.confirmLegacy(binding.automationCreate, pid)) return;
                registration.original = true;
            }
            if (!valid()) return;
            registration.evidence = createHash('sha256').update(JSON.stringify([registration.target, workerID, workspace.id, identity])).digest('hex');
            return {
                registration,
                identity,
                valid,
                stop: () => {
                    if (!valid()) return false;
                    return killWin32ProcessTree(pid);
                },
            };
        }
        // Linux exposes the initial environment even after the CLI removes the launch marker.
        const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
        const unique = (key: string) => {
            const fields = env.filter(row => row.startsWith(key + '='));
            return fields.length === 1 ? fields[0].slice(key.length + 1) : undefined;
        };
        if (unique('HAPPY_TASK_ID') !== workspace.id) return;
        const launch = unique(AUTOMATION_CREATE_ENV);
        if (session.taskOwner) {
            const owner = session.taskOwner;
            if (owner.workerID !== workerID || owner.workspaceID !== workspace.id || !isDeepStrictEqual(identity, owner.identity)) return;
        } else {
            // A pre-upgrade child needs the daemon's confirmed launch nonce AND
            // its independently recorded rpc-running identity, not an imported proof.
            const parts = launch?.split(':');
            if (parts?.length !== 2 || !parts[0] || !parts[1]
                || !input.confirmLegacy({ requestID: parts[0], launchID: parts[1] }, pid)) return;
            registration.original = true;
        }
        if (!valid()) return;
        registration.evidence = createHash('sha256').update(JSON.stringify([registration.target, workerID, workspace.id, identity])).digest('hex');
        return { registration, identity, valid, stop: () => {
            if (!valid()) return false;
            try { process.kill(-pid, 'SIGTERM'); return true; } catch { return false; }
        } };
    } catch { return; }
}
