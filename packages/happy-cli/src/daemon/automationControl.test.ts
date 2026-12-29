import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createAutomationControl, observeOwnedProcess, observePersistedProcess } from './automationControl';
import type { AutomationCreateLaunch } from './automationCreate';
import { buildAutomationCatalog, AUTOMATION_DEFAULT_AGENT } from './automationOptions';
import type { LaunchOptionsPolicy } from 'happy-agent/automation';
import type { DotDispatchModelsPolicy } from '@slopus/happy-wire';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(p => rmSync(p, { recursive: true, force: true })));
function setup() {
    const directory = mkdtempSync(join(tmpdir(), 'happy-control-test-')); dirs.push(directory);
    const spawn = vi.fn<Parameters<typeof createAutomationControl>[0]['spawn']>(async () => ({ type: 'success', sessionId: 's1' }));
    const stop = vi.fn(() => true);
    const observe = vi.fn((): 'running' | 'stopping' | 'stopped' | 'unknown' => 'running');
    const deps = { directory, spawn, stop, observe };
    return { ...deps, control: createAutomationControl(deps) };
}
const create = { version: 1, operation: 'create', requestID: 'r1', directory: '/fixture' };
describe('durable encrypted automation RPC contract', () => {
    it.skipIf(process.platform === 'win32')('reconciles an actual exited process group through a recreated owner', async () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
        await once(child, 'spawn');
        const saved = { savedAt: Date.now(), metadata: { machineId: 'm', hostPid: child.pid!, startedBy: 'daemon', startedFromDaemon: true } };
        const deps = setup(), observe = () => observePersistedProcess(saved, 'm', 1);
        try {
            const owner = createAutomationControl({ ...deps, observe });
            expect(await owner({ version: 1, operation: 'status', sessionID: 's1' })).toMatchObject({ process: 'unknown' });
            const exit = once(child, 'exit'); process.kill(-child.pid!, 'SIGTERM'); await exit;
            const restarted = createAutomationControl({ ...deps, observe });
            expect(await restarted({ version: 1, operation: 'status', sessionID: 's1' })).toMatchObject({ process: 'stopped' });
            expect(deps.stop).not.toHaveBeenCalled(); expect(deps.spawn).not.toHaveBeenCalled();
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                const exit = once(child, 'exit'); process.kill(-child.pid!, 'SIGTERM'); await exit;
            }
        }
    });
    it('proves a persisted session stopped only for this machine and with no surviving group', () => {
        const saved = { savedAt: 200, metadata: { machineId: 'm', hostPid: 123, startedBy: 'daemon', startedFromDaemon: true } };
        const absent = vi.fn(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
        expect(observePersistedProcess(saved, 'm', 100, absent, 'linux')).toBe('stopped');
        expect(absent.mock.calls).toEqual([[123, 0], [-123, 0]]);
        expect(observePersistedProcess(saved, 'm', 100, () => {}, 'linux')).toBe('unknown');
        expect(observePersistedProcess(saved, 'm', 100, pid => { if (pid > 0) absent(); }, 'linux')).toBe('unknown');
        expect(observePersistedProcess(saved, 'm', 100, () => { throw Object.assign(new Error(), { code: 'EPERM' }); }, 'linux')).toBe('unknown');
        expect(observePersistedProcess(saved, 'm', 100, pid => { throw Object.assign(new Error(), { code: pid > 0 ? 'ESRCH' : 'EACCES' }); }, 'linux')).toBe('unknown');
        absent.mockClear();
        for (const bad of [undefined, { ...saved, savedAt: NaN }, { ...saved, metadata: { ...saved.metadata, machineId: 'other' } },
            { ...saved, metadata: { ...saved.metadata, startedFromDaemon: false } }, { ...saved, metadata: { ...saved.metadata, hostPid: 0 } },
            { ...saved, metadata: { ...saved.metadata, startedBy: 'terminal' } }])
            expect(observePersistedProcess(bad, 'm', 100, absent, 'linux')).toBe('unknown');
        expect(absent).not.toHaveBeenCalled();
        expect(observePersistedProcess(saved, 'm', 100, absent, 'win32')).toBe('unknown');
        expect(observePersistedProcess(saved, 'm', 300, () => {}, 'linux')).toBe('stopped');
    });
    it('requires absence of parent AND descendants; EPERM/restart/Windows stay unknown', () => {
        const info = { pid: 123, owned: true, stopping: true };
        const absent = () => { throw Object.assign(new Error('absent'), { code: 'ESRCH' }); };
        expect(observeOwnedProcess(info, absent, 'linux')).toBe('stopped');
        expect(observeOwnedProcess(info, pid => { if (pid > 0) absent(); }, 'linux')).toBe('stopping');
        expect(observeOwnedProcess(info, () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); }, 'linux')).toBe('unknown');
        expect(observeOwnedProcess({ ...info, owned: false }, absent, 'linux')).toBe('unknown');
        expect(observeOwnedProcess(info, absent, 'win32')).toBe('unknown');
    });
    it('deduplicates in-flight and persisted creates, including after restart', async () => {
        const s = setup(); let resolve!: (value: { type: string; sessionId: string }) => void;
        s.spawn.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
        const running = s.control(create);
        expect(await s.control(create)).toMatchObject({ state: 'pending' });
        expect(await s.control({ version: 1, operation: 'request', requestID: 'r1' })).toMatchObject({ state: 'pending' });
        resolve({ type: 'success', sessionId: 's1' });
        expect(await running).toMatchObject({ state: 'confirmed', sessionID: 's1' });
        expect(await createAutomationControl(s)(create)).toMatchObject({ state: 'confirmed', sessionID: 's1' });
        expect(s.spawn).toHaveBeenCalledTimes(1);
        expect(readFileSync(join(s.directory, readdirSync(s.directory)[0]), 'utf8')).not.toContain('/fixture');
    });
    it('rejects changed payload on an existing requestID', async () => {
        const s = setup(); await s.control(create);
        expect(await s.control({ ...create, directory: '/other' })).toMatchObject({ errorCode: 'REQUEST_ID_CONFLICT' });
        expect(s.spawn).toHaveBeenCalledTimes(1);
    });
    it('does not redispatch a crash-window intent or corrupted receipt', async () => {
        const s = setup(); await s.control(create);
        const path = join(s.directory, readdirSync(s.directory)[0]);
        const receipt = JSON.parse(readFileSync(path, 'utf8')); receipt.state = 'pending'; delete receipt.sessionID;
        writeFileSync(path, JSON.stringify(receipt));
        expect(await createAutomationControl(s)(create)).toMatchObject({ state: 'unknown', errorCode: 'SPAWN_EVIDENCE_UNAVAILABLE' });
        delete receipt.launchID;
        writeFileSync(path, JSON.stringify({ ...receipt, state: 'unknown', errorCode: 'SPAWN_NOT_CONFIRMED' }));
        expect(await createAutomationControl(s)(create)).toMatchObject({ state: 'unknown', errorCode: 'SPAWN_NOT_CONFIRMED' });
        writeFileSync(path, '{broken');
        expect(await createAutomationControl(s)(create)).toMatchObject({ errorCode: 'INVALID_REQUEST_OR_JOURNAL_UNAVAILABLE' });
        expect(s.spawn).toHaveBeenCalledTimes(1);
    });
    it('recovers a bound registration after exit and restart even when the receipt was lost', async () => {
        const s = setup(), createAttempt = { id: 'generation', digest: 'd'.repeat(64), previous: null };
        const input = { ...create, createAttempt, taskEnvironment: { HAPPY_TASK_ID: 'workspace' } };
        let child!: AutomationCreateLaunch;
        s.spawn.mockImplementation(async (_, __, ___, launch) => {
            child = launch;
            launch.bindPid(1234);
            launch.report('SPAWN_EXITED_UNVERIFIED');
            return { type: 'error' };
        });
        expect(await s.control(input)).toMatchObject({ state: 'unknown' });
        const file = join(s.directory, readdirSync(s.directory)[0]);
        const stale = readFileSync(file, 'utf8');
        const query = { version: 1, operation: 'request', requestID: 'r1', createAttempt, directory: '/fixture', workspaceID: 'workspace' };
        const proof = s.control.registrationFor(child.binding, 1234, 'registered', '/fixture', 'workspace')!;
        expect(proof).toMatchObject({ ...JSON.parse(stale), sessionID: 'registered', state: 'confirmed', errorCode: undefined });
        expect(s.control.registrationFor(child.binding, 1234, 'other', '/foreign', 'workspace')).toBeUndefined();
        const restart = (registration = proof) => createAutomationControl({ ...s, registration: () => registration });
        for (const mismatch of [{launchID:'old'}, {launchPid:12}, {requestID:'other'}, {createAttempt:{...createAttempt,id:'old'}},
            {fingerprint:'wrong'}, {sessionID:undefined}]) {
            expect(await restart({ ...proof, ...mismatch })(query)).not.toMatchObject({state:'confirmed'});
        }
        expect(await restart()({ ...query, directory: '/foreign' })).not.toMatchObject({state:'confirmed'});
        expect(await restart()({ ...query, workspaceID: 'foreign' })).not.toMatchObject({state:'confirmed'});
        const expected = { state: 'confirmed', sessionID: 'registered' };
        expect(await restart()(query)).toMatchObject(expected);
        child.report('SPAWN_EXITED_UNVERIFIED');
        expect(await createAutomationControl(s)(query)).toMatchObject(expected);
        rmSync(file);
        const recovered = restart();
        for (const result of await Promise.all([recovered(input), recovered(query), recovered({...input, operation:'withdraw-create'})]))
            expect(result).toMatchObject(expected);
        expect(s.spawn).toHaveBeenCalledOnce();
    });
    it('uses the persisted launch binding for a late registration after daemon restart', async () => {
        const s = setup();
        let child!: AutomationCreateLaunch;
        s.spawn.mockImplementation(async (_directory, _options, _environment, launch) => {
            child = launch;
            child.bindPid(12345);
            child.report('SPAWN_REGISTRATION_PENDING');
            return { type: 'error' };
        });
        expect(await s.control(create)).toMatchObject({ state: 'unknown', errorCode: 'SPAWN_REGISTRATION_PENDING' });
        const restart = createAutomationControl(s);
        const query = { version: 1, operation: 'request', requestID: 'r1' };
        expect(await restart(query)).toMatchObject({ state: 'unknown', errorCode: 'SPAWN_EVIDENCE_UNAVAILABLE' });
        expect(restart.matchesCreate({ ...child.binding, launchID: 'wrong' }, 12345, 's1')).toBe(false);
        expect(restart.matchesCreate(child.binding, 12346, 's1')).toBe(false);
        expect(restart.matchesCreate(child.binding, 12345, 's1')).toBe(true);
        restart.confirmCreate(child.binding, 's1');
        child.report('SPAWN_EXITED_UNVERIFIED');
        expect(await restart(query)).toMatchObject({ state: 'confirmed', sessionID: 's1' });
        expect(restart.matchesCreate(child.binding, 12345, 'different-session')).toBe(false);
        expect(s.spawn).toHaveBeenCalledOnce();
    });
    it('separates cancel receipt from actual process exit', async () => {
        const s = setup();
        const cancel = { version: 1, operation: 'cancel', requestID: 'c1', sessionID: 's1' };
        expect(await s.control(cancel)).toMatchObject({ state: 'cancel_requested', process: 'running' });
        s.observe.mockReturnValue('stopping');
        expect(await s.control({ version: 1, operation: 'status', sessionID: 's1' })).toMatchObject({ process: 'stopping' });
        s.observe.mockReturnValue('stopped');
        expect(await s.control(cancel)).toMatchObject({ state: 'cancel_requested', process: 'stopped' });
        expect(s.stop).toHaveBeenCalledTimes(1);
    });
    it('cancels an existing session with an AGY-only grant without selecting the default launch agent', async () => {
        const s = setup();
        const catalog = [{ agent: 'agy', models: ['default'], permissionModes: ['default'], efforts: [],
            defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' }];
        const agents = [{ agent: 'agy' as const, models: [], permissionModes: ['default'] }];
        const control = createAutomationControl({ ...s, options: () => ({ defaultAgent: 'codex', catalog, policy: { version: 1, agents } }) });
        const grant = { options: { agents } };
        expect(await control(create, grant)).toMatchObject({ errorCode: 'OPTION_DENIED' });
        const cancel = { version: 1, operation: 'cancel', requestID: 'c1', sessionID: 's1' };
        expect(await control(cancel, grant)).toMatchObject({ state: 'cancel_requested', process: 'running' });
        expect(await control(cancel, grant)).toMatchObject({ state: 'cancel_requested' });
        expect(s.stop).toHaveBeenCalledExactlyOnceWith('s1');
        expect(s.spawn).not.toHaveBeenCalled();
    });
    it('fails closed on bad IDs/versions and keeps dispatch exceptions uncertain', async () => {
        const s = setup();
        expect(await s.control({ ...create, version: 2 })).toMatchObject({ errorCode: 'UNSUPPORTED_VERSION' });
        expect(await s.control({ ...create, requestID: '../escape' })).toMatchObject({ errorCode: 'INVALID_REQUEST_OR_JOURNAL_UNAVAILABLE' });
        s.spawn.mockRejectedValue(new Error('sensitive-token'));
        const reply = await s.control(create);
        expect(reply).toMatchObject({ state: 'unknown', errorCode: 'SPAWN_EVIDENCE_UNAVAILABLE' });
        expect(JSON.stringify(reply)).not.toContain('sensitive-token');
    });
});

describe('launch options: catalog discovery and owner allowlist enforcement', () => {
    it('requires the local worker grant context for connection-only CodeBuddy overrides', async () => {
        const s = setup();
        const policy: LaunchOptionsPolicy = {version:1, allowCodeBuddyApproval:true,
            agents:[{agent:'codebuddy',models:[],permissionModes:[]}]};
        const catalog = [{agent:'codebuddy',models:['default','native'],permissionModes:['default','bypassPermissions'],
            efforts:[], defaultModel:'default',defaultPermissionMode:'default',defaultEffort:''}];
        const control = createAutomationControl({...s,options:()=>({defaultAgent:'codex',catalog,policy})});
        const codebuddyLaunch = {machineModels:true,bypassPermissions:true};
        const command = {...create,options:{agent:'codebuddy',model:'native',permissionMode:'bypassPermissions'}};
        expect(await control({...command,codebuddyLaunch,grant:{codebuddyLaunch}})).toMatchObject({errorCode:'OPTION_DENIED'});
        expect(await control(command, {codebuddyLaunch})).toMatchObject({state:'confirmed'});
        expect(s.spawn).toHaveBeenCalledTimes(1);
    });
    it('enforces native CodeBuddy fullAccess in the daemon launch allowlist', async () => {
        const catalog = [{agent:'codebuddy',models:['default'],
            permissionModes:['default','bypassPermissions','fullAccess'], efforts:[],
            defaultModel:'default',defaultPermissionMode:'default',defaultEffort:''}];
        const command = {...create, options:{agent:'codebuddy',model:'default',permissionMode:'fullAccess'}};
        const allowedPolicy: LaunchOptionsPolicy = {version:1,
            agents:[{agent:'codebuddy',models:['default'],permissionModes:['fullAccess']}]};
        const allowedSetup = setup();
        const allowed = createAutomationControl({...allowedSetup, options:()=>({defaultAgent:'codex',catalog,policy:allowedPolicy})});
        expect(await allowed(command)).toMatchObject({state:'confirmed'});
        expect(allowedSetup.spawn.mock.calls[0]![1])
            .toEqual({agent:'codebuddy',model:'default',permissionMode:'fullAccess',effort:''});
        const deniedSetup = setup();
        const deniedPolicy: LaunchOptionsPolicy = {version:1,
            agents:[{agent:'codebuddy',models:['default'],permissionModes:['bypassPermissions']}]};
        const denied = createAutomationControl({...deniedSetup, options:()=>({defaultAgent:'codex',catalog,policy:deniedPolicy})});
        expect(await denied({...command, requestID:'r-fullaccess-denied'})).toMatchObject({errorCode:'OPTION_DENIED'});
        expect(deniedSetup.spawn).not.toHaveBeenCalled();
    });
    const policy: LaunchOptionsPolicy = { version: 1, agents: [
        { agent: 'codex', models: ['gpt-6-sol'], permissionModes: ['auto', 'yolo'] },
        { agent: 'claude', models: ['claude-opus-5'], permissionModes: ['acceptEdits'] },
    ] };
    function optionSetup(p: LaunchOptionsPolicy | undefined) {
        const s = setup();
        const metadata = { cliAvailability: { codex: true, claude: true, gemini: false, openclaw: false, detectedAt: 0 },
        codexModels: { options: [
            { code: 'gpt-6.2-sol', value: 'GPT-6.2 Sol', thinkingLevels: ['low', 'high', 'max'], defaultThinkingLevel: 'high' },
            { code: 'gpt-6.1-sol', value: 'GPT-6.1 Sol', thinkingLevels: ['low', 'medium', 'high'], defaultThinkingLevel: 'high' },
            { code: 'gpt-6-sol', value: 'GPT-6 Sol', thinkingLevels: ['low', 'medium', 'high'], defaultThinkingLevel: 'high' },
        ], currentCode: 'gpt-6.1-sol', detectedAt: 0 },
        claudeModels: { options: [{ code: 'claude-opus-5', value: 'Opus 5' }], currentCode: 'claude-opus-5', detectedAt: 0 } } as import('@/api/types').MachineMetadata;
        const catalog = buildAutomationCatalog(metadata).map(entry => ({ agent: entry.agent,
            models: entry.models.map(m => m.key), permissionModes: entry.permissionModes.map(m => m.key), efforts: entry.efforts,
            defaultModel: entry.defaultModel, defaultPermissionMode: entry.defaultPermissionMode, defaultEffort: entry.defaultEffort }));
        const control = createAutomationControl({ ...s, options: () => ({ defaultAgent: AUTOMATION_DEFAULT_AGENT, catalog, policy: p }) });
        return { ...s, control };
    }
    it('advertises the options capability only with a catalog and serves keys-only entries', async () => {
        const legacy = setup();
        expect(await legacy.control({ version: 1, operation: 'capabilities' })).toMatchObject({ operations: ['create', 'withdraw-create', 'request', 'status', 'cancel'] });
        expect(await legacy.control({ version: 1, operation: 'options' })).toMatchObject({ errorCode: 'UNSUPPORTED_VERSION' });
        const s = optionSetup(policy);
        expect(await s.control({ version: 1, operation: 'capabilities' })).toMatchObject({ operations: ['create', 'withdraw-create', 'request', 'status', 'cancel', 'options'] });
        const reply = await s.control({ version: 1, operation: 'options' }) as any;
        expect(reply.defaultAgent).toBe('codex');
        const codex = reply.agents.find((a: any) => a.agent === 'codex');
        expect(codex).toMatchObject({ defaultModel: 'gpt-6.2-sol', defaultPermissionMode: 'default', defaultEffort: 'max' });
        expect(codex.models).toEqual(expect.arrayContaining(['gpt-6.2-sol', 'gpt-6.1-sol']));
        expect(codex.efforts).toContain('max');
        expect(reply.agents.find((a: any) => a.agent === 'claude').defaultEffort).toBe('max');
    });
    it('spawns with resolved allowlisted overrides and echoes the selection in the receipt', async () => {
        const s = optionSetup(policy);
        const reply = await s.control({ ...create, options: { model: 'gpt-6-sol', permissionMode: 'yolo', effort: 'low' } });
        expect(reply).toMatchObject({ state: 'confirmed', options: { agent: 'codex', model: 'gpt-6-sol', permissionMode: 'yolo', effort: 'low' } });
        expect(s.spawn).toHaveBeenCalledWith('/fixture', { agent: 'codex', model: 'gpt-6-sol', permissionMode: 'yolo', effort: 'low' },
            undefined, { binding: { requestID: 'r1', launchID: expect.any(String) }, bindPid: expect.any(Function), report: expect.any(Function) });
        expect(await s.control({ ...create, options: { agent: 'claude', permissionMode: 'acceptEdits' } })).toMatchObject({ errorCode: 'REQUEST_ID_CONFLICT' });
        expect(s.spawn).toHaveBeenCalledTimes(1);
    });
    it('rejects new creates carrying HAPPY_TASK_RESTRICTION without spawning while keeping real read-only permission', async () => {
        const s = optionSetup({ version: 1, agents: [
            { agent: 'codex', models: ['gpt-6-sol'], permissionModes: ['auto', 'read-only', 'yolo'] },
        ] });
        expect(await s.control({
            ...create,
            requestID: 'r-inspect',
            options: { agent: 'codex', permissionMode: 'read-only' },
            taskEnvironment: { HAPPY_TASK_RESTRICTION: 'inspect' },
        })).toEqual({ version: 1, errorCode: 'INSPECT_MODE_RETIRED_USE_ORDINARY_DISPATCH' });
        expect(await s.control({
            ...create,
            requestID: 'r-text',
            options: { agent: 'codex', permissionMode: 'read-only' },
            taskEnvironment: { HAPPY_TASK_RESTRICTION: 'text' },
        })).toEqual({ version: 1, errorCode: 'TEXT_MODE_RETIRED_USE_AUTHORIZED_ORDINARY_DISPATCH' });
        expect(s.spawn).not.toHaveBeenCalled();

        const ordinaryReadOnly = await s.control({
            ...create,
            requestID: 'r-ro-perm',
            options: { agent: 'codex', permissionMode: 'read-only' },
        });
        expect(ordinaryReadOnly).toMatchObject({ state: 'confirmed', options: { agent: 'codex', permissionMode: 'read-only' } });
        expect(s.spawn).toHaveBeenCalledTimes(1);
    });
    it('denies unlisted or unknown overrides without spawning, and permits default launches', async () => {
        const s = optionSetup(policy);
        for (const options of [{ permissionMode: 'safe-yolo' }, { model: 'gpt-9' }, { permissionMode: 'bypassPermissions' }, { effort: 'ultra' }, { model: 42 }, { agent: 'gemini' }]) {
            expect(await s.control({ ...create, options })).toMatchObject({ errorCode: expect.stringMatching(/OPTION_DENIED|INVALID_REQUEST_OR_JOURNAL_UNAVAILABLE/) });
        }
        expect(s.spawn).not.toHaveBeenCalled();
        expect(await s.control(create)).toMatchObject({ state: 'confirmed', options: { agent: 'codex', model: 'gpt-6.2-sol', permissionMode: 'default', effort: 'max' } });
        const noPolicy = optionSetup(undefined);
        expect(await noPolicy.control({ ...create, options: { permissionMode: 'yolo' } })).toMatchObject({ errorCode: 'OPTION_DENIED' });
        expect(noPolicy.spawn).not.toHaveBeenCalled();
    });
    it('defaults an ordinary Claude launch to max and keeps an explicit lower level', async () => {
        const s = optionSetup(policy);
        const base = { agent: 'claude', model: 'claude-opus-5', permissionMode: 'acceptEdits' };
        expect(await s.control({ ...create, requestID: 'rc1', options: base }))
            .toMatchObject({ state: 'confirmed', options: { ...base, effort: 'max' } });
        expect(s.spawn).toHaveBeenLastCalledWith('/fixture', { ...base, effort: 'max' },
            undefined, expect.objectContaining({ binding: expect.anything() }));
        expect(await s.control({ ...create, requestID: 'rc2', options: { ...base, effort: 'medium' } }))
            .toMatchObject({ state: 'confirmed', options: { ...base, effort: 'medium' } });
        expect(s.spawn).toHaveBeenLastCalledWith('/fixture', { ...base, effort: 'medium' },
            undefined, expect.objectContaining({ binding: expect.anything() }));
    });
    it.each([undefined, 'default', 'read-only'])('binds AGY permission %s to the process and receipt', async permissionMode => {
        const s = setup();
        const modes = ['default', 'bypassPermissions'];
        const catalog = [{ agent: 'agy', models: ['default'], permissionModes: modes, efforts: [],
            defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' }];
        const policy: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'agy', models: [], permissionModes: modes }] };
        const dispatchModels: DotDispatchModelsPolicy = { version: 1, agents: [
            { agent: 'agy', hiddenModels: [], hiddenEfforts: {}, defaultPermissionMode: 'bypassPermissions' },
        ] };
        const control = createAutomationControl({ ...s, options: () => ({ defaultAgent: 'agy', catalog, policy, dispatchModels }) });
        const receipt = await control({ ...create, options: { agent: 'agy', permissionMode } });
        if (permissionMode === 'read-only') {
            expect(receipt).toMatchObject({ errorCode: 'OPTION_DENIED' });
            expect(s.spawn).not.toHaveBeenCalled();
            return;
        }
        const expected = { agent: 'agy', permissionMode: permissionMode ?? 'bypassPermissions' };
        expect(receipt).toMatchObject({ state: 'confirmed', options: expected });
        expect(s.spawn.mock.calls[0]![1]).toMatchObject(expected);
    });
    it('applies the account Dot dispatch policy at the final spawn resolution', async () => {
        const s = setup();
        const catalog = [{ agent: 'codex', models: ['gpt-6.1-sol', 'gpt-6-sol'], permissionModes: ['default', 'yolo'],
            efforts: ['low', 'high'], defaultModel: 'gpt-6.1-sol', defaultPermissionMode: 'default', defaultEffort: 'high' }];
        const workerPolicy: LaunchOptionsPolicy = { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['default', 'yolo'] }] };
        const dispatchModels: DotDispatchModelsPolicy = { version: 1, agents: [
            { agent: 'codex', hiddenModels: ['gpt-6.1-sol'], hiddenEfforts: { 'gpt-6-sol': ['high'] } },
        ] };
        const control = createAutomationControl({ ...s, options: async () => ({ defaultAgent: 'codex', catalog, policy: workerPolicy, dispatchModels }) });
        expect(await control(create)).toMatchObject({ state: 'confirmed', options: { agent: 'codex', model: 'gpt-6-sol', effort: 'low' } });
        expect(s.spawn).toHaveBeenLastCalledWith('/fixture', { agent: 'codex', model: 'gpt-6-sol', permissionMode: 'default', effort: 'low' },
            undefined, expect.objectContaining({ binding: expect.anything() }));
        expect(await control({ ...create, requestID: 'r-hidden-model', options: { model: 'gpt-6.1-sol' } }))
            .toMatchObject({ errorCode: 'OPTION_DENIED' });
        expect(await control({ ...create, requestID: 'r-hidden-effort', options: { model: 'gpt-6-sol', effort: 'high' } }))
            .toMatchObject({ errorCode: 'OPTION_DENIED' });
        expect(s.spawn).toHaveBeenCalledTimes(1);
        expect(await control({ ...create, requestID: 'r-visible', options: { model: 'gpt-6-sol', effort: 'low' } }))
            .toMatchObject({ state: 'confirmed', options: { model: 'gpt-6-sol', effort: 'low' } });
    });
});

it('passes only fixed task-local environment keys without changing launch permissions', async()=>{
    const s=setup(),environment={TMPDIR:'/fixture/task-temp',HAPPY_TASK_ID:'task-a',HAPPY_TASK_PORT:'20001',HAPPY_TASK_ROOT:'/fixture',HAPPY_TASK_TITLE:'可读任务'};
    expect(await s.control({...create,taskEnvironment:environment})).toMatchObject({state:'confirmed'});
    expect(s.spawn.mock.calls[0].slice(0, 3)).toEqual(['/fixture',{agent:'codex',model:'gpt-6.2-sol',permissionMode:'default',effort:'max'},environment]);
    expect(await s.control({...create,taskEnvironment:{...environment,HAPPY_TASK_TITLE:'另一标题'}})).toMatchObject({errorCode:'REQUEST_ID_CONFLICT'});
    expect(s.spawn).toHaveBeenCalledTimes(1);
    for(const file of readdirSync(s.directory))expect(readFileSync(join(s.directory,file),'utf8')).not.toContain('可读任务');
    const rejected=setup();expect(await rejected.control({...create,taskEnvironment:{NODE_OPTIONS:'--require /untrusted'}})).toMatchObject({errorCode:'INVALID_REQUEST_OR_JOURNAL_UNAVAILABLE'});expect(rejected.spawn).not.toHaveBeenCalled();
    const invalid=setup();expect(await invalid.control({...create,taskEnvironment:{HAPPY_TASK_ID:'task-a',HAPPY_TASK_ROOT:'relative',HAPPY_TASK_TITLE:'标题'}})).toMatchObject({errorCode:'INVALID_REQUEST_OR_JOURNAL_UNAVAILABLE'});expect(invalid.spawn).not.toHaveBeenCalled();
});

it('persists an exact withdrawal before delayed, mismatched and competing creates, including after restart', async () => {
    const fixture = setup(), attempt = {id:'attempt-a',digest:'a'.repeat(64),previous:null};
    const close = {...create,operation:'withdraw-create',createAttempt:attempt};
    expect(await fixture.control(close)).toMatchObject({state:'withdrawn',createAttempt:attempt,requestID:create.requestID});
    const restarted = createAutomationControl(fixture);
    for (const createAttempt of [undefined, attempt, {...attempt,id:'b'}, {...attempt,id:'b',previous:attempt.id,digest:'b'.repeat(64)}])
        expect(await restarted({...create,createAttempt})).toMatchObject({errorCode:'REQUEST_ID_CONFLICT'});
    const next = {id:'attempt-b',digest:attempt.digest,previous:attempt.id};
    expect(await restarted({...create,directory:'/different-directory',createAttempt:next})).toMatchObject({errorCode:'REQUEST_ID_CONFLICT'});
    expect(await restarted({...close,createAttempt:next})).toMatchObject({state:'withdrawn',createAttempt:next});
    expect(await restarted({...create,createAttempt:next})).toMatchObject({errorCode:'REQUEST_ID_CONFLICT'});
    expect(await restarted({...close,createAttempt:attempt})).toMatchObject({errorCode:'REQUEST_ID_CONFLICT'});
    expect(fixture.spawn).toHaveBeenCalledTimes(0);
    const final = {...create,createAttempt:{id:'attempt-c',digest:attempt.digest,previous:next.id}};
    const [created, raced] = await Promise.all([restarted(final),restarted({...close,createAttempt:final.createAttempt})]);
    expect(created).toMatchObject({state:'confirmed'}); expect(raced).toMatchObject({state:'pending'});
    expect(await createAutomationControl(fixture)({...close,createAttempt:final.createAttempt})).toMatchObject({state:'confirmed'});
    expect(fixture.spawn).toHaveBeenCalledTimes(1);
});

describe('CodeBuddy native permission catalog', () => {
    it('keeps fullAccess distinct from bypassPermissions for delegated launch', () => {
        const metadata = {
            cliAvailability: { codebuddy: true },
            codebuddyOptions: {
                models: [
                    { code: 'default', value: 'CLI default' },
                    { code: 'host-model', value: 'Host Model' },
                ],
                currentModelCode: 'host-model',
                permissionModes: [
                    { code: 'default', value: 'Always Ask' },
                    { code: 'bypassPermissions', value: 'Bypass Permissions', description: 'Skips all permission prompts' },
                    { code: 'fullAccess', value: 'Full Access',
                        description: 'Skips ALL permission checks including dangerous commands for all agents' },
                ],
            },
        } as unknown as import('@/api/types').MachineMetadata;
        const entry = buildAutomationCatalog(metadata).find(item => item.agent === 'codebuddy')!;
        expect(entry.permissionModes.map(mode => mode.key)).toEqual(['default', 'bypassPermissions', 'fullAccess']);
        expect(entry.permissionModes.find(mode => mode.key === 'bypassPermissions')?.description)
            .toContain('all permission prompts');
        expect(entry.permissionModes.find(mode => mode.key === 'fullAccess')?.description)
            .toContain('ALL permission checks');
    });
});
