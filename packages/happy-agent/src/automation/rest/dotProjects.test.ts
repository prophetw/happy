import { join } from "node:path";
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { hash } from '../journal';
import { legacyPolicyKey } from './directoryMigration';
import { directoryRouteID } from './dotProjects';
import { directoryProjectID } from './schema';
import { ServiceTokenClient } from './client';
import { HTTPWorkerRunner } from './worker';

const fixturePath = new URL('../../../examples/rest-fixture.ts', import.meta.url).pathname;
const rigs: { close(): Promise<void> }[] = [];
afterEach(async () => { await Promise.all(rigs.splice(0).map(r => r.close())); });
async function setup(extra = {}) {
    const { fixtureRig } = await import(fixturePath);
    const r = await fixtureRig({ serviceTokenMcp: true, directorySelection: true, serviceTokens: {
        clients: [{ id: 'external', userID: 'userA', name: 'External', generation: '1' }] }, ...extra });
    rigs.push(r);
    return r;
}
function selection() {
    const grantID = randomUUID(), token = `hsvc1.${grantID}.${randomBytes(32).toString('base64url')}`;
    return { token, input: { workspaceId: randomUUID(), dotId: randomUUID(), workerID: 'worker', machineID: 'machineA',
        projectID: 'projectA', grantID, credentialDigest: hash(token) } };
}
it('preflights an unbound directory without credentials, tasks or a persistent grant', async () => {
    const r = await setup({ directorySelection: false });
    const { workspaceId, dotId, workerID, machineID } = selection().input;
    const query = new URLSearchParams({ workspaceId, dotId });
    const machines = async () => (await r.ownerRequest('/host-read/machines?' + query)).body.data.workers[0];
    const check = (directory = r.projectB) => r.ownerRequest('/dot-projects/task-options', 'POST',
        { workspaceId, dotId, machineID, workerID, directory });
    expect((await check()).body.error.code).toBe('WORKER_UNAVAILABLE');
    await r.startWorker();
    expect(await machines()).toMatchObject({ protocol: 1, taskBlocker: null });
    expect((await check()).body.data).toMatchObject({ machineID, workerID, directory: r.projectB,
        catalog: { fixedAgent: true, defaultAgent: 'codex', agents: [{ agent: 'codex', models: [] }] } });
    expect((await r.ownerRequest('/dot-access','GET')).status).toBe(404);
    expect((await r.ownerRequest('/dot-projects/task-path','POST',selection().input)).status).toBe(404);
    expect(r.gateway.store.list('dot-target:')).toEqual([]);
    expect((await r.ownerRequest('/dispatch-targets')).body.data.targets).toEqual([]);
    expect(r.spawnCount).toBe(0);
    expect(r.queueTasks()).toHaveLength(0);
});

it('shares only in-flight previews of the same directory within a Dot and checks again afterwards', async () => {
    const r = await setup({ directorySelection: false });
    const { workspaceId, dotId, workerID, machineID } = selection().input;
    const probe = (directory: string, dot = dotId) => r.ownerRequest('/dot-projects/task-options', 'POST',
        { workspaceId, dotId: dot, workerID, machineID, directory });
    await r.startWorker();
    const count = () => r.audit.filter((e: any) => e.method.endsWith('/worker/host-read/result')).length;
    const other = randomUUID();
    const reads = await Promise.all([probe(r.projectB), probe(r.projectB), probe(r.projectC), probe(r.projectB, other)]);
    expect(reads.map(x => x.status)).toEqual([200, 200, 200, 200]);
    expect(count()).toBe(3);
    expect((await probe(r.projectB)).status).toBe(200);
    expect(count()).toBe(4);
    expect(r.queueTasks()).toHaveLength(0);
});

it('previews only locally authorized and visible models with the same policy as dispatch', async () => {
    const r = await setup({
        launchOptions: { version: 1, agents: [{ agent: 'claude', models: ['default', 'claude-opus-5'], permissionModes: ['default'] }] },
        dispatchModels: async () => ({ version: 1, agents: [{ agent: 'claude', hiddenModels: ['claude-opus-5'], hiddenEfforts: {} }] }),
    });
    await r.startWorker();
    const { workspaceId, dotId, workerID, machineID } = selection().input;
    const result = await r.ownerRequest('/dot-projects/task-options', 'POST', { workspaceId, dotId, workerID, machineID, directory: r.projectB });
    expect(result.body.data?.catalog.agents, JSON.stringify(result.body)).toMatchObject([{ agent: 'claude', models: ['default'] }]);
    expect(r.spawnCount).toBe(0);
});

it('probes machine launch catalog without directory or project binding without issuing credentials', async () => {
    const r = await setup({
        directorySelection: false,
        launchOptions: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['default'] }] },
        catalog: () => [{
            agent: 'codex',
            models: ['gpt-5', 'gpt-5-mini'],
            permissionModes: ['default'],
            efforts: ['low', 'high'],
            defaultModel: 'gpt-5',
            defaultPermissionMode: 'default',
            defaultEffort: 'high',
        }],
    });
    const { workspaceId, dotId, workerID, machineID } = selection().input;
    const probe = () => r.ownerRequest('/dot-projects/task-options', 'POST', { workspaceId, dotId, machineID, workerID });
    expect((await probe()).body.error.code).toBe('WORKER_UNAVAILABLE');
    await r.startWorker();
    const res = await probe();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({
        machineID,
        workerID,
        catalog: { agents: [expect.objectContaining({ agent: 'codex', models: ['gpt-5', 'gpt-5-mini'] })] },
    });
    expect(res.body.data.directory).toBeUndefined();
    const machinesRes = await r.ownerRequest('/host-read/machines?' + new URLSearchParams({ workspaceId, dotId }));
    expect(machinesRes.body.data.workers[0]).toMatchObject({
        machineID,
        defaultDirectory: r.project,
    });
    expect(r.gateway.store.list('dot-grant:')).toEqual([]);
    expect(r.spawnCount).toBe(0);
    expect(r.queueTasks()).toHaveLength(0);
});

it('retires only the matched service registration and credential, preserves device pairs and prevents reissue', async () => {
    const r = await setup();
    const scope = { clientID: 'external', workerID: 'worker', machineID: 'machineA', projectID: 'projectA',
        methods:['tasks.create','requests.get'], sessionIDs:[], expiresAt:Date.now()+60000 };
    const c = (await r.ownerRequest('/service-connections', 'POST', scope)).body.data;
    const consent = (await r.ownerRequest('/connections/'+c.id+'/consent')).body.data;
    await r.ownerRequest('/connections/'+c.id+'/approve','POST',{digest:c.digest,challenge:consent.challenge,credentialMode:'service-token-v1'});
    const issued = await r.ownerRequest('/connections/'+c.id+'/service-token','POST');
    expect(issued.status).toBe(200);
    const payload = {workspaceId:randomUUID(),apply:true,entries:[{grantID:c.id,machineID:c.machineID,
        continuation:false,projects:c.projects,methods:c.methods}]};
    const retire = (body:unknown) => r.ownerRequest('/dot-projects/retire','POST',body);
    expect((await retire({...payload,entries:[{...payload.entries[0],machineID:'foreign'}]})).status).toBe(409);
    expect((await retire(payload)).status).toBe(200);
    expect((await retire(payload)).status).toBe(200);
    expect(r.gateway.store.get('service-token:'+c.id)).toBeNull();
    expect((await r.ownerRequest('/service-connections','POST',scope)).status).toBe(410);
    expect((await r.ownerRequest('/connections/'+c.id+'/edit','POST',{expiresInMs:60000})).status).toBeGreaterThanOrEqual(400);
    expect((await r.ownerRequest('/connections/'+c.id+'/service-token','POST')).status).toBeGreaterThanOrEqual(400);
    expect((await r.ownerRequest('/connections')).body.data).toEqual([]);
    expect((await r.ownerRequest('/dot-projects/bind','POST',selection().input)).status).toBe(404);
});

it('dispatches an owner directory once, recovers its queue after restart and refuses stale or foreign targets', async () => {
    const r = await setup({ directorySelection: false, serviceTokens: { clients: [] } });
    await r.startWorker();
    const { workspaceId, dotId, machineID } = selection().input;
    const directory = r.projectB, projectID = directoryProjectID(directory);
    const hex = hash(JSON.stringify(['owner-directory-v1', 'http://127.0.0.1', workspaceId, dotId, machineID, directory]));
    const grantID = [hex.slice(0,8), hex.slice(8,12), '4' + hex.slice(13,16), '8' + hex.slice(17,20), hex.slice(20,32)].join('-');
    const target = { workspaceId, dotId, machineID, grantID, directory, projectID };
    const dispatch = (method: string, params: unknown, override = {}, user = 'A') =>
        r.ownerRequest('/dot-projects/dispatch', 'POST', { ...target, method, params, ...override }, user);
    const params = { requestID: 'one', machineID, projectID };
    expect((await dispatch('tasks.create', params, {}, 'B')).status).toBe(403);
    expect((await dispatch('tasks.create', params, { dotId: randomUUID() })).status).toBe(403);
    expect((await dispatch('tasks.create', params, { directory: r.project })).status).toBe(403);
    expect((await dispatch('options.list', { machineID })).body.data.defaultAgent).toBe('codex');
    expect((await dispatch('requests.get', { requestID: 'one' })).status).toBe(404);
    expect(r.gateway.store.list('dot-target:')).toHaveLength(0);
    const first = await dispatch('tasks.create', params);
    const stored = r.gateway.store.get('dot-target:'+grantID);
    expect(stored.project.directory).toBe(directory);
    expect(JSON.stringify(stored)).not.toMatch(/credential|expiresAt|dotPersistent|challenge/i);
    expect(r.gateway.store.list('dot-grant:')).toHaveLength(0);
    expect(first.body, JSON.stringify(first.body)).toMatchObject({ ok: true, data: { state: 'confirmed' } });
    const sessionID = first.body.data.sessionID;
    expect(r.launches[0].directory).toBe(directory);
    expect((await dispatch('tasks.create', params)).body.data.sessionID).toBe(sessionID);
    expect((await dispatch('tasks.create', { ...params, title: 'changed' })).status).toBe(409);
    expect(r.spawnCount).toBe(1);
    expect((await dispatch('sessions.send', { sessionID, text: 'one', requestID: 'two' })).body.ok).toBe(true);
    await r.waitForSubmitted(grantID, 'two', async () => (await dispatch('requests.get', { requestID: 'two' })).body);
    await r.restartGateway();
    await r.startWorker();
    expect((await dispatch('sessions.status', { sessionID })).body.ok).toBe(true);
    expect((await dispatch('requests.get', { requestID: 'two' })).body.data.sessionID).toBe(sessionID);
    expect((await dispatch('tasks.create', params)).body.data.sessionID).toBe(sessionID);
    expect(r.spawnCount).toBe(1);
    expect((await r.ownerRequest('/dot-projects/revoke', 'POST', { workspaceId, dotId, grantID })).status).toBe(200);
    expect((await dispatch('tasks.create', params)).body.error.code).toBe('GRANT_REVOKED');
});

it('checks the entire migration first, keeps unrelated records and reopens the original session without a token', async () => {
    const r = await setup();
    await r.startWorker();
    const { workspaceId, dotId, machineID } = selection().input;
    const directory = r.projectB, projectID = directoryProjectID(directory);
    const grantID = directoryRouteID('http://127.0.0.1', { workspaceId, dotId, machineID, directory });
    const target = { workspaceId, dotId, machineID, directory, projectID, grantID };
    const call = (method: string, params: object, endpoint = 'dispatch', extra = {}) =>
        r.ownerRequest('/dot-projects/' + endpoint, 'POST', { ...target, method, params, ...extra });
    const create = { machineID, projectID, requestID: 'original' };
    const sessionID = (await call('tasks.create', create)).body.data.sessionID;
    const store = r.gateway.store, key = 'dot-grant:' + grantID, index = 'dot-target:' + grantID;
    const token = 'hsvc1.' + grantID + '.' + randomBytes(32).toString('base64url');
    const old = { ...r.gateway.grants.find(grantID), dotPersistent: true, dotCredentialDigest: hash(token) };
    store.delete(index);
    store.set(key, old);
    const policy = { revision: 2, roots: null, denied: [] };
    const local = legacyPolicyKey(old.userID, workspaceId, dotId, machineID);
    const foreign = legacyPolicyKey(old.userID, randomUUID(), dotId, machineID);
    store.set(local, policy);
    store.set(foreign, policy);
    const entries = [{ grantID, dotId, machineID, deleted: false, checksum: hash(JSON.stringify(old)) }];
    const policies = [{ dotId, machineID, checksum: hash(JSON.stringify(policy)) }];
    const migrate = (apply: boolean, patch = {}) => r.ownerRequest('/dot-projects/migrate-directories', 'POST',
        { workspaceId, apply, entries, policies, ...patch });
    const client = new ServiceTokenClient(r.address + '/happy-control/v1', token, { allowLoopback: true });
    expect((await client.request('GET', '/requests/original')).ok).toBe(false);
    expect((await migrate(false)).body.data.count).toBe(1);
    expect((await migrate(true, { workspaceId: randomUUID() })).status).toBe(409);
    expect((await migrate(true, { entries: [...entries, ...entries] })).status).toBe(409);
    expect((await migrate(true, { policies: [{ ...policies[0], checksum: hash('changed') }] })).status).toBe(409);
    expect(store.get(index)).toBeNull();
    expect(store.get(key)).toEqual(old);
    expect((await migrate(true)).body.data.count).toBe(1);
    expect(store.get(key)).toBeNull();
    expect(store.get(local)).toBeNull();
    expect(store.get(foreign)).toEqual(policy);
    expect(store.get(index)).toMatchObject({ dotAccessRevision: 2, project: { id: projectID, directory } });
    expect(JSON.stringify(store.get(index))).not.toMatch(/credential|expiresAt|dotPersistent|challenge/i);
    await r.restartGateway();
    await r.startWorker();
    expect((await call('sessions.status', { sessionID })).body.ok).toBe(true);
    expect((await call('tasks.create', create)).body.data.sessionID).toBe(sessionID);
    expect(r.spawnCount).toBe(1);
    // The earlier retirement format can still follow the exact original session.
    const history = { ...old, state: 'revoked', dotContinuation: true };
    delete history.dotOwnerPath;
    delete history.dotCredentialDigest;
    delete history.dotPersistent;
    r.gateway.store.delete(index);
    r.gateway.store.set(key, history);
    expect((await call('tasks.create', create, 'follow')).status).toBe(400);
    expect((await call('sessions.status', { sessionID }, 'follow', { dotId: randomUUID() })).status).toBe(403);
    expect((await call('sessions.send', { sessionID:'foreign', text:'denied', requestID:'bad' }, 'follow')).status).toBe(403);
    const send = () => call('sessions.send', { sessionID, requestID:'continued', text:'follow' }, 'follow');
    expect((await send()).body.ok).toBe(true);
    await r.waitForSubmitted(grantID, 'continued', async () => (await call('requests.get', { requestID:'continued' }, 'follow')).body);
    await send();
    expect(r.sendAttempts).toBe(1);
});
