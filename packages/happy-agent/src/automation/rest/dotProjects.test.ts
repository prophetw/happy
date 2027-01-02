import { join } from "node:path";
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { hash } from '../journal';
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
function identity({ workspaceId, dotId, grantID }: ReturnType<typeof selection>['input']) {
    return { workspaceId, dotId, grantID };
}

function pathGrant(r: any, { projectID, ...request }: ReturnType<typeof selection>['input']) {
    return r.ownerRequest('/dot-projects/task-path', 'POST', { ...request, directory: r.project });
}

it('supports owner directory tasks without registering any project service client', async () => {
    const r = await setup({ serviceTokens: { clients: [] } });
    await r.startWorker();
    expect((await r.ownerRequest('/service-connections/options')).body.data.clients).toEqual([]);
    expect((await pathGrant(r, selection().input)).status).toBe(200);
    expect((await r.ownerRequest('/service-connections', 'POST', {
        clientID: 'external', workerID: 'worker', machineID: 'machineA', projectID: 'projectA',
        methods: ['tasks.create'], expiresInMs: 60000,
    })).status).toBe(403);
});

it('exposes the live managed Dot grant to its owner without letting a service token inspect hidden choices', async () => {
    const agent = { agent: 'codebuddy', models: ['default', 'native'], permissionModes: ['default'], efforts: [],
        defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' };
    const r = await setup({
        launchOptions: { version: 1, agents: [{ agent: 'codebuddy', modelSource: 'machine', models: [], permissionModes: [] }] },
        catalog: () => [agent],
        dispatchModels: async () => ({ version: 1, agents: [{ agent: 'codebuddy', hiddenModels: agent.models, hiddenEfforts: {} }] }),
    });
    const { input, token } = selection();
    await r.startWorker();
    expect((await pathGrant(r, input)).status).toBe(200);
    expect((await r.ownerRequest('/dispatch-targets')).body.data.targets).toEqual([
        { connectionID: input.grantID, machineID: 'machineA', name: 'Dot', workerName: 'Fixture worker', online: true },
    ]);
    const path = `/connections/${input.grantID}/dispatch-catalog?machineID=machineA`;
    expect((await r.ownerRequest(path)).body.data.agents).toEqual([agent]);
    const client = new ServiceTokenClient(r.address + '/happy-control/v1', token, { allowLoopback: true });
    expect((await client.request('GET', '/options?machineID=machineA')).data.agents).toEqual([]);
    for (const route of [path, '/dispatch-targets', '/dispatch-catalog?machineID=machineA']) {
        const response = await r.gateway.app.inject({ method: 'GET', url: '/happy-control/v1' + route,
            headers: { origin: r.gatewayOptions.origin, authorization: 'Bearer ' + token } });
        expect(response.statusCode).toBe(401);
    }
});

it('shares a single options RPC, two signed checks and one result across 62 managed grants and concurrent owners', async () => {
    const r = await setup({ launchOptions: { version: 1, agentSource: 'machine', agents: [] },
        dispatchModels: async () => ({ version: 1, agents: [] }) });
    const ids = [];
    for (let i = 0; i < 62; i++) {
        const { input } = selection();
        r.gateway.grants.createDot('userA', { workspaceId: input.workspaceId, dotId: input.dotId }, input.grantID,
            input.credentialDigest, { workerID: 'worker', machineID: 'machineA', scopeVersion: 3, projectIDs: ['projectA'],
                projects: [{id:'projectA',directory:r.project}], sessionIDs: [], methods: ['tasks.create','options.list'],
                expiresAt: Date.now() + 60000 }, { ownerPath: true, persistent: true });
        ids.push(input.grantID);
    }
    // Drive just the signed catalog job, excluding the scheduler's background status probes.
    const runner = new HTTPWorkerRunner(r.workerClient, r.registration, r.transport, join(r.dir, 'worker'),
        Date.now, undefined, join(r.dir, 'queue'));
    await runner.pollOnce();
    const queue = vi.spyOn(runner.worker.queue, 'transaction');
    const rpc = vi.spyOn(r.transport, 'rpc');
    const revision = (await r.ownerRequest('/dispatch-targets')).body.data.revisions.machineA;
    const pending = Promise.all([1, 2, 3].map(() => r.ownerRequest('/dispatch-catalog?machineID=machineA')));
    expect(await runner.pollOnce()).toBe(true);
    const responses = await pending;
    for (const { status, body } of responses) {
        expect(status).toBe(200);
        expect(body.data.revision).toBe(revision);
        expect(body.data.catalogs).toHaveLength(1);
        expect(body.data.catalogs[0].connectionIDs.sort()).toEqual(ids.sort());
        expect(body.data.catalogs[0].catalog.management).toBeDefined();
        expect(JSON.stringify(body)).not.toMatch(/dotCredential|projectDirectory|clientFingerprint/);
    }
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0][1]).toMatchObject({ operation: 'options' });
    expect(queue).not.toHaveBeenCalled();
    const requests = (suffix: string) => r.audit.filter((e: { method: string }) => e.method.endsWith(suffix));
    expect(requests('/worker/check')).toHaveLength(2);
    expect(requests('/worker/result')).toHaveLength(1);
    expect(requests('/dispatch-catalog')).toContainEqual(expect.objectContaining({ claimWaitMs: expect.any(Number), workerReportMs: expect.any(Number) }));
});

it('observes an in-flight send after detachment, denies new work and reads only its recorded owner receipt', async () => {
    const r=await setup(), {input,token}=selection();
    await r.startWorker();
    const saved=await pathGrant(r, input);
    expect(saved.body.data.persistent).toBe(true);
    const client=()=>new ServiceTokenClient(r.address+'/happy-control/v1',token,{allowLoopback:true});
    const created=(await client().request('POST','/tasks',{machineID:'machineA',projectID:'projectA',requestID:'create'})).data;
    const sessionID=created.sessionID, requestID='send';
    const sent=await client().request('POST','/sessions/'+sessionID+'/messages',{requestID,text:'synthetic'});
    const admitted=await r.waitForSubmitted(input.grantID,requestID,()=>client().request('GET','/requests/'+requestID));
    expect(admitted.data.queueID).toBe(sent.data.queueID);
    const body={...identity(input),requestID,method:'requests.get',params:{}};
    const read=(overrides={},who='A')=>r.ownerRequest('/dot-projects/receipt','POST',{...body,...overrides},who);
    expect((await read()).status).toBe(403);
    const detach=()=>r.ownerRequest('/dot-projects/revoke','POST',{...identity(input),detach:true});
    expect((await detach()).status).toBe(200);
    expect((await detach()).status).toBe(200);
    expect((await client().request('POST','/sessions/'+sessionID+'/messages',{requestID:'other',text:'forbidden'})).error.code).toBe('GRANT_REVOKED');
    expect((await client().request('GET','/requests/'+requestID)).error.code).toBe('GRANT_REVOKED');
    expect((await client().request('POST','/dot-projects/receipt',body)).error.code).toBe('OWNER_ORIGIN_REQUIRED');
    const withOrigin=await r.gateway.app.inject({method:'POST',url:'/happy-control/v1/dot-projects/receipt',payload:body,
        headers:{origin:r.gatewayOptions.origin,authorization:'Bearer '+token}});
    expect(withOrigin.json().error.code).toBe('OWNER_AUTH_REQUIRED');
    expect((await r.workerClient.request('POST','/worker/authorize',{grantID:input.grantID})).error.code).toBe('GRANT_REVOKED');
    const observe={requestID,sessionID,deadline:Date.now()+60000};
    const asWorker=(fields={})=>r.workerClient.request('POST','/worker/authorize',{grantID:input.grantID,observe:{...observe,...fields}});
    expect((await asWorker()).data.methods.sort()).toEqual(['requests.get','sessions.status']);
    expect((await asWorker({sessionID:'existing'})).ok).toBe(false);
    expect((await asWorker({requestID:'unknown'})).ok).toBe(false);
    expect((await asWorker({deadline:Date.now()+86400000})).ok).toBe(false);
    await r.restartGateway();
    r.complete(sessionID,'turn1');
    await r.startWorker();
    for (let i=0;i<50 && r.queueTasks()[0].state!=='completed';i++) {await r.pump();await delay(20);}
    expect(r.queueTasks()[0].state).toBe('completed');
    expect((await read()).body.data).toMatchObject({requestID,sessionID,queueID:admitted.data.queueID});
    expect((await read({requestID:'create'})).body.data).toMatchObject({state:'confirmed',sessionID});
    for (const method of ['sessions.status','sessions.logs','sessions.result']) {
        const reply=await read({method,params:{sessionID,...(method==='sessions.result'?{turnID:'turn1'}:{})}});
        expect(reply.body).toMatchObject({ok:true});
    }
    for (const bad of [{dotId:randomUUID()},{workspaceId:randomUUID()},{requestID:'unknown'},
        {method:'sessions.status',params:{sessionID:'existing'}},{method:'sessions.send',params:{sessionID,text:'denied'}},
        {method:'sessions.status',params:{sessionID,requestID:'other'}},{method:'requests.get',params:{requestID:'other'}}]) {
        expect((await read(bad)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await read({},'B')).status).toBe(404);
    expect((await r.ownerRequest('/dot-projects/revoke','POST',identity(input))).status).toBe(200);
    await detach();
    expect((await read()).status).toBe(403);
    expect(r.sendAttempts).toBe(1);
    expect(r.spawnCount).toBe(1);
});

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
    expect((await r.ownerRequest('/dot-access', 'POST', { workspaceId, dotId, machineID, roots: [r.project], revision: 0 })).status).toBe(200);
    expect((await machines()).taskBlocker).toBe('DOT_EXECUTOR_NOT_ISOLATED');
    expect((await check(r.project)).body.error.code).toBe('DOT_EXECUTOR_NOT_ISOLATED');
    expect((await check()).body.error.code).toBe('DOT_DIRECTORY_DENIED');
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

it('dispatches an unregistered owner directory and fences old credentials, sessions and queued sends', async () => {
    const r = await setup({ directorySelection: false, projectConcurrency: 1 });
    await r.startWorker();
    const { input, token } = selection();
    const { projectID: _, ...binding } = input;
    const request = { ...binding, directory: r.projectB };
    const route = '/dot-projects/task-path';
    expect((await r.ownerRequest(route, 'POST', request, 'B')).status).toBe(403);
    const saved = await r.ownerRequest(route, 'POST', request);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await r.ownerRequest(route, 'POST', request)).body.data).toEqual(saved.body.data);
    expect((await r.ownerRequest('/dot-projects/options')).body.data.workers[0].projects).toHaveLength(1);
    const client = new ServiceTokenClient(r.address + '/happy-control/v1', token, { allowLoopback: true });
    const create = (requestID: string) => client.request('POST', '/tasks',
        { machineID: 'machineA', projectID: directoryProjectID(r.projectB), requestID });
    const send = (session: string, requestID: string) => client.request('POST', '/sessions/' + session + '/messages',
        { requestID, text: 'fixture only' });
    const first = await create('direct1'), second = await create('direct2');
    expect(first.data?.state, JSON.stringify(first)).toBe('confirmed');
    expect(r.launches[0].directory).toBe(r.projectB);
    await send(first.data.sessionID, 'first');
    await r.waitForSubmitted(input.grantID, 'first', () => client.request('GET', '/requests/first'));
    expect((await send(second.data.sessionID, 'second')).data.state).toBe('queued');
    const change = { workspaceId: input.workspaceId, dotId: input.dotId, machineID: input.machineID };
    expect((await r.ownerRequest('/dot-access', 'POST', { ...change, roots: [r.project], revision: 0 })).status).toBe(200);
    expect((await r.ownerRequest('/dispatch-targets')).body.data.targets).toEqual([]);
    expect((await r.ownerRequest(`/connections/${input.grantID}/dispatch-catalog?machineID=machineA`)).status).toBe(403);
    expect((await send(first.data.sessionID, 'third')).error.code).toBe('DOT_EXECUTOR_NOT_ISOLATED');
    expect((await create('outside')).error.code).toBe('DOT_EXECUTOR_NOT_ISOLATED');
    expect((await r.ownerRequest(route, 'POST', request)).body.error.code).toBe('DOT_DIRECTORY_DENIED');
    expect((await r.ownerRequest(route, 'POST', { ...request, directory: r.project })).body.error.code).toBe('DOT_EXECUTOR_NOT_ISOLATED');
    r.complete(first.data.sessionID);
    await r.pump();
    expect((await r.ownerRequest('/dot-access', 'POST', { ...change, roots: null, revision: 1 })).status).toBe(200);
    await r.pump();
    const receipt = async (id: string) => (await client.request('GET', '/requests/' + id)).data;
    await expect.poll(async () => { await r.pump(); return (await receipt('first'))?.executionState; }).toBe('completed');
    await expect.poll(async () => { await r.pump(); return (await receipt('second'))?.executionState; }).toBe('failed');
    expect(r.sendCount).toBe(1);
    expect(r.spawnCount).toBe(2);
    expect((await create('after')).data.state).toBe('confirmed');
    await r.ownerRequest('/dot-projects/revoke', 'POST', identity(input));
    expect((await r.ownerRequest(route, 'POST', request)).status).toBe(403);
    const retry = { ...request, grantID: randomUUID() };
    await r.restartGateway();
    await r.startWorker();
    expect((await r.ownerRequest(route, 'POST', retry)).body.error.code).toBe('DOT_DIRECTORY_DENIED');
    expect((await r.ownerRequest('/dot-access', 'POST', { ...change, roots: null, revision: 2 })).status).toBe(409);
    const preflight = (directory: string) => r.ownerRequest('/dot-projects/task-options', 'POST',
        { ...change, workerID: input.workerID, directory });
    expect((await preflight(r.projectB)).body.error.code).toBe('DOT_DIRECTORY_DENIED');
    expect((await preflight(r.project)).body.error.code).toBe('DOT_EXECUTOR_NOT_ISOLATED');
    const restore = { ...change, roots: null, revision: 3, restoreDirectory: r.projectB };
    expect((await r.ownerRequest('/dot-access', 'POST', restore, 'B')).status).toBe(403);
    expect((await r.ownerRequest('/dot-access', 'POST', restore)).body.data.denied).toEqual([]);
    await r.restartGateway();
    const access = await r.ownerRequest('/dot-access?' + new URLSearchParams({ workspaceId: change.workspaceId, dotId: change.dotId }));
    expect(access.body.data.workers[0].denied).toEqual([]);
    expect(r.gateway.grants.find(input.grantID)?.state).toBe('revoked');
});

it('reads only the admitted Dot turn with its directory still allowed and execution fenced', async () => {
    const r = await setup(), { input, token } = selection();
    const { workspaceId, dotId, machineID } = input;
    const change = (revision: number, roots: string[] | null) =>
        r.ownerRequest('/dot-access', 'POST', { workspaceId, dotId, machineID, revision, roots });
    expect((await change(0, null)).status).toBe(200);
    await r.startWorker();
    expect((await pathGrant(r, input)).status).toBe(200);
    const client = new ServiceTokenClient(r.address + '/happy-control/v1', token, { allowLoopback: true });
    const sessionID = (await client.request('POST', '/tasks', { machineID, projectID: 'projectA', requestID: 'create' })).data.sessionID;
    const read = () => client.request('GET', '/requests/one');
    await client.request('POST', '/sessions/' + sessionID + '/messages', { requestID: 'one', text: 'fixture only' });
    const sent = await r.waitForSubmitted(input.grantID, 'one', read);
    expect((await change(1, [r.project])).status).toBe(200);
    r.complete(sessionID);
    await r.pump();
    expect((await read()).ok).toBe(true);
    expect((await client.request('GET', '/sessions/' + sessionID + '/result?turnID=unrelated')).error.code).toBe('SCOPE_DENIED');
    for (const page of ['status','events','result?turnID=turn1']) {
        expect((await client.request('GET', '/sessions/' + sessionID + '/' + page)).ok).toBe(true);
        expect((await client.request('GET', '/sessions/existing/' + page)).ok).toBe(false);
    }
    expect((await client.request('POST', '/sessions/' + sessionID + '/messages', { requestID: 'two', text: 'blocked' })).error.code).toBe('DOT_EXECUTOR_NOT_ISOLATED');
    await expect.poll(async () => { await r.pump(); return (await read()).data; })
        .toMatchObject({ queueID: sent.data.queueID, executionState: 'completed' });
    expect(r.sendCount).toBe(1);
});

it('settles only the admitted Dot turn after restoring access across nonzero revisions', async () => {
    const r = await setup(), { input, token } = selection();
    const { workspaceId, dotId, machineID } = input;
    const change = (revision: number, roots: string[] | null) =>
        r.ownerRequest('/dot-access', 'POST', { workspaceId, dotId, machineID, revision, roots });
    expect((await change(0, null)).status).toBe(200);
    await r.startWorker();
    expect((await pathGrant(r, input)).status).toBe(200);
    const client = new ServiceTokenClient(r.address + '/happy-control/v1', token, { allowLoopback: true });
    const sessionID = (await client.request('POST', '/tasks', { machineID, projectID: 'projectA', requestID: 'create' })).data.sessionID;
    const read = () => client.request('GET', '/requests/one');
    await client.request('POST', '/sessions/' + sessionID + '/messages', { requestID: 'one', text: 'fixture only' });
    const sent = await r.waitForSubmitted(input.grantID, 'one', read);
    expect((await change(1, [])).status).toBe(200);
    r.complete(sessionID);
    await r.pump();
    expect((await read()).error.code).toBe('DOT_DIRECTORY_DENIED');
    expect((await change(2, null)).status).toBe(200);
    await expect.poll(async () => { await r.pump(); return (await read()).data; })
        .toMatchObject({ queueID: sent.data.queueID, executionState: 'completed' });
    expect(r.sendCount).toBe(1);
});

it('probes machine launch catalog without directory or project binding and still blocks non-isolated restricted machines', async () => {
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
    expect((await r.ownerRequest('/dot-access', 'POST', { workspaceId, dotId, machineID, roots: [r.project], revision: 0 })).status).toBe(200);
    expect((await probe()).body.error.code).toBe('DOT_EXECUTOR_NOT_ISOLATED');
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

it('withdraws a project bearer and follows only its original signed session under current directory policy', async () => {
    const r = await setup(), { input, token } = selection();
    await r.startWorker();
    const saved = await pathGrant(r,input);
    const { grantID, workspaceId, dotId, machineID, projectID } = input;
    const { methods, projects } = saved.body.data;
    const client = new ServiceTokenClient(r.address+'/happy-control/v1',token,{allowLoopback:true});
    const sessionID = (await client.request('POST','/tasks',{machineID,projectID,requestID:'create'})).data.sessionID;
    const entries = [{ grantID, dotId, machineID, methods, projects, continuation:true }];
    const retire = (apply:boolean) => r.ownerRequest('/dot-projects/retire','POST',{workspaceId,entries,apply});
    expect((await retire(true)).status).toBe(409);
    // Restore a pre-retirement single-project snapshot with a real Worker session.
    const previous = r.gateway.grants.find(grantID);
    delete previous.dotOwnerPath;
    r.gateway.store.set('dot-grant:'+grantID,previous);
    expect((await retire(false)).status).toBe(200);
    expect(r.gateway.grants.find(grantID).state).toBe('approved');
    expect((await retire(true)).status).toBe(200);
    expect((await retire(true)).status).toBe(200);
    expect(r.gateway.grants.find(grantID).dotCredentialDigest).toBeUndefined();
    expect((await client.request('GET','/requests/create')).ok).toBe(false);
    expect((await pathGrant(r,input)).status).toBe(409);
    const follow=(method:string,params:object,overrides={})=>r.ownerRequest('/dot-projects/follow','POST',
        {workspaceId,dotId,grantID,machineID,projectID,directory:r.project,method,params,...overrides});
    expect((await follow('tasks.create',{requestID:'new'})).status).toBe(400);
    expect((await follow('sessions.status',{sessionID},{dotId:randomUUID()})).status).toBe(403);
    expect((await follow('sessions.send',{sessionID:'existing',text:'denied',requestID:'bad'})).status).toBe(403);
    expect((await follow('requests.get',{requestID:'create'})).body.data.sessionID).toBe(sessionID);
    const send = () => follow('sessions.send',{sessionID,requestID:'continued',text:'follow'});
    const sent = await send();
    expect(sent.body.ok,JSON.stringify(sent.body)).toBe(true);
    await r.waitForSubmitted(grantID,'continued',async ()=>(await follow('requests.get',{requestID:'continued'})).body);
    await send();
    expect(r.spawnCount).toBe(1);
    expect(r.sendAttempts).toBe(1);
    expect((await r.ownerRequest('/dot-access','POST',{workspaceId,dotId,machineID,revision:0,roots:[]})).status).toBe(200);
    expect((await follow('sessions.status',{sessionID})).status).toBe(403);
    expect((await send()).status).toBe(403);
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
    const first = await dispatch('tasks.create', params);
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
