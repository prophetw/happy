import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readLinuxProcess, SessionProcessProofs, type PersistedSessionProcess } from 'happy-agent/automation';
import type { PersistedSession } from '@/persistence';
import { createAutomationControl, observePersistedProcess } from './automationControl';
import { registeredCreate, recoverTaskOwner, stopBinding } from './automationHandoff';

it.skipIf(process.platform !== 'linux')('adopts only an authenticated original runner and retries an unconfirmed stop once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-handoff-'));
    const directory = join(root, 'control'), workspace = { id: 'a'.repeat(64), cwd: root };
    let child: ChildProcess | undefined;
    try {
        execFileSync('git', ['init', '-q', root]);
        const stop = vi.fn(() => false);
        const old = createAutomationControl({
            directory, stop, observe: () => 'unknown',
            spawn: async (cwd, _, __, create) => {
                const { requestID, launchID } = create.binding;
                child = spawn(process.execPath, ['-e', 'delete process.env.HAPPY_AUTOMATION_CREATE;setInterval(()=>{},1000)'], {
                    cwd, detached: true, stdio: 'ignore',
                    env: { HAPPY_TASK_ID: workspace.id, HAPPY_AUTOMATION_CREATE: requestID + ':' + launchID },
                });
                await once(child, 'spawn');
                create.bindPid(child.pid!);
                return { type: 'success', sessionId: 's1' };
            },
        });
        expect(await old({ version: 1, operation: 'create', directory: root, requestID: 'launch' })).toMatchObject({ state: 'confirmed' });
        const pid = child!.pid!, metadata = { machineId: 'm', startedBy: 'daemon', startedFromDaemon: true, hostPid: pid } as const;
        const saved = { savedAt: Date.now() - 10, metadata };
        let latest: PersistedSessionProcess = saved;
        const session = { ...saved, metadata: { ...metadata, path: root } } as PersistedSession;
        const receipt = JSON.parse(readFileSync(join(directory, readdirSync(directory)[0]), 'utf8'));
        const previous = { ...receipt, state: 'unknown', sessionID: undefined, errorCode: 'SPAWN_EXITED_UNVERIFIED' };
        const registered: PersistedSession = { ...session, encryptionKey: Buffer.alloc(32, 1).toString('base64'), encryptionVariant: 'dataKey',
            taskOwner: {workerID:'w',workspaceID:workspace.id,identity:readLinuxProcess(pid)!} };
        const legacy = (override = {}) => registeredCreate({s1:registered}, 'w', 'm', 'launch', {...previous, ...override}, workspace.id);
        expect(legacy()).toMatchObject({sessionID:'s1',state:'confirmed'});
        expect(legacy({launchID:'wrong'})).toBeUndefined();
        expect(legacy({launchPid:pid+1})).toBeUndefined();
        registered.automationRegistration = {workerID:'w',receipt:{...receipt,workspaceID:workspace.id}};
        expect(registeredCreate({s1:registered}, 'w', 'm', 'launch', null)?.sessionID).toBe('s1');
        expect(() => registeredCreate({other:registered}, 'w', 'm', 'launch', previous)).toThrow();
        expect(() => registeredCreate({s1:registered}, 'foreign', 'm', 'launch', previous)).toThrow();
        expect(() => registeredCreate({s1:registered}, 'w', 'other', 'launch', previous)).toThrow();
        const proof = new SessionProcessProofs(join(root, 'proof'), 'm');
        const local = { id: 's1', metadata: session.metadata };
        const target: Parameters<typeof recoverTaskOwner>[0] = {
            sessionID: 's1', session, machineID: 'm', workerID: 'w', workspace, latest: () => latest,
            confirmLegacy: (binding, ownerPID) => old.confirmedLaunch(binding, ownerPID, 's1') && proof.verify(local, true),
        };
        const cancel = { version: 1, operation: 'cancel', requestID: 'cancel', sessionID: 's1', expectedPID: pid };
        expect(await old(cancel)).toMatchObject({ state: 'unknown' });
        expect(await old(cancel)).toMatchObject({ state: 'unknown' });
        expect(stop).toHaveBeenCalledOnce();
        const identity = readLinuxProcess(pid)!;
        const current = { ...session, taskOwner: { identity, workerID: 'w', workspaceID: workspace.id } };
        expect(recoverTaskOwner({ ...target, session: current })?.valid()).toBe(true);
        expect(recoverTaskOwner({ ...target, session: current, workerID: 'changed' })).toBeUndefined();
        expect(recoverTaskOwner({ ...target, session: { ...current, taskOwner: {
            ...current.taskOwner, identity: { ...identity, startTicks: '1' },
        } } })).toBeUndefined();
        expect(recoverTaskOwner(target)).toBeUndefined();
        const imported = new SessionProcessProofs(join(root, 'import'), 'm');
        expect(imported.importVerified(local, identity)).toBe(true);
        expect(imported.verify(local, true)).toBe(false);
        expect(proof.recordRunning(local, 'running')).toBe(true);
        expect(recoverTaskOwner({ ...target, confirmLegacy: () => false })).toBeUndefined();
        expect(recoverTaskOwner({ ...target, workspace: { ...workspace, id: 'b'.repeat(64) } })).toBeUndefined();
        const handoff = recoverTaskOwner(target)!;
        expect(handoff.valid()).toBe(true);
        latest = { ...saved, savedAt: saved.savedAt + 1 };
        expect(handoff.stop()).toBe(false);
        expect(readLinuxProcess(pid)).toEqual(identity);
        latest = saved;
        const recoveredStop = vi.fn(handoff.stop);
        const deps = { directory, spawn: vi.fn(), stop: recoveredStop, stopBinding: () => handoff.registration,
            observe: () => handoff.valid() ? 'running' as const : observePersistedProcess(saved, 'm', 1) };
        const next = createAutomationControl(deps);
        expect(await next({ ...cancel, expectedPID: pid + 1 })).toMatchObject({ errorCode: 'CANCEL_TARGET_CHANGED' });
        expect(await next({ ...cancel, registeredBy: saved.savedAt - 1 })).toMatchObject({ errorCode: 'CANCEL_TARGET_CHANGED' });
        expect(await next({ version: 1, operation: 'request', requestID: 'cancel' })).toMatchObject({ state: 'unknown', process: 'running' });
        expect(recoveredStop).not.toHaveBeenCalled();
        const exit = once(child!, 'exit');
        expect(await next(cancel)).toMatchObject({ state: 'cancel_requested' });
        await exit;
        expect(await createAutomationControl(deps)(cancel)).toMatchObject({ state: 'cancel_requested', process: 'stopped' });
        expect(recoveredStop).toHaveBeenCalledOnce();
    } finally {
        if (child?.pid && child.exitCode === null && child.signalCode === null) {
            const exit = once(child, 'exit');
            child.kill('SIGKILL');
            await exit;
        }
        rmSync(root, { recursive: true, force: true });
    }
});

it('persists the new proof before retry and never recycles a PID or reuses a failed proof', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'happy-stop-once-'));
    try {
        const saved = { savedAt: 1, metadata: { machineId: 'm', hostPid: 10, startedBy: 'daemon', startedFromDaemon: true } } as const;
        const original = stopBinding(saved, 's');
        const stop = vi.fn(() => false);
        const control = (owner: typeof original) => createAutomationControl({
            directory, spawn: vi.fn(), stop, stopBinding: () => owner, observe: () => 'unknown',
        });
        const request = { version: 1, operation: 'cancel', requestID: 'r', sessionID: 's', expectedPID: 10 };
        await control(original)(request);
        await control({ ...stopBinding({ ...saved, savedAt: 2 }, 's'), evidence: 'replacement' })(request);
        expect(stop).toHaveBeenCalledOnce();
        for (let i = 0; i < 3; i++) expect(await control({ ...original, evidence: 'verified' })(request)).toMatchObject({ state: 'unknown' });
        expect(stop).toHaveBeenCalledTimes(2);
    } finally { rmSync(directory, { recursive: true, force: true }); }
});
