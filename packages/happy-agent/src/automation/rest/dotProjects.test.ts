import { randomBytes, randomUUID } from 'node:crypto';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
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

it('exposes the live managed Dot grant to its owner without letting a service token inspect hidden choices', async () => {
    const agent = { agent: 'codebuddy', models: ['default', 'native'], permissionModes: ['default'], efforts: [],
        defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' };
    const r = await setup({
        launchOptions: { version: 1, agents: [{ agent: 'codebuddy', modelSource: 'machine', models: [], permissionModes: [] }] },
        catalog: () => [agent],
        dispatchModels: async () => ({ version: 1, agents: [{ agent: 'codebuddy', hiddenModels: agent.models, hiddenEfforts: {} }] }),
    });
    const { input, token } = selection();
    expect((await r.ownerRequest('/dot-projects/bind', 'POST', input)).status).toBe(200);
    await r.startWorker();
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
        expect((await r.ownerRequest('/dot-projects/bind', 'POST', input)).status).toBe(200);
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

it('adopts only the exact live managed selection and keeps a bounded lease across restarts', async () => {
    let now = Date.now();
    const r = await setup({ clock: () => now }), { input, token } = selection();
    const bind = (body: unknown) => r.ownerRequest('/dot-projects/bind', 'POST', body);
    const saved = (await bind(input)).body.data;
    const adopt = { ...input, directory:r.project, methods:saved.methods, persistent:true };
    const query = '/dot-projects/options?workspaceId=' + input.workspaceId + '&dotId=' + input.dotId + '&grantIDs=' + input.grantID;
    expect((await r.ownerRequest(query)).body.data).toMatchObject({ checks:[saved],persistentGrantIDs:[] });
    for (const wrong of [{ directory:r.projectB }, { methods:saved.methods.slice(1) }, { credentialDigest:'0'.repeat(64) }])
        expect((await bind({ ...adopt, ...wrong })).status).toBe(409);
    expect((await bind({ ...adopt, grantID:randomUUID() })).status).toBe(404);
    const adopted = (await bind(adopt)).body.data;
    expect(adopted).toEqual({ ...saved, persistent:true });
    expect((await bind(input)).body.data).toEqual(saved);
    expect((await r.ownerRequest(query)).body.data.checks).toEqual([saved]);
    expect((await r.ownerRequest(query, 'GET', undefined, 'B')).body.data.checks).toEqual([]);
    now = saved.expiresAt + 31 * 86400000;
    await r.restartGateway();
    const current = (await bind(adopt)).body.data;
    expect(current).toEqual({ ...adopted, expiresAt:now+30*86400000 });
    expect((await r.ownerRequest(query)).body.data.persistentGrantIDs).toEqual([input.grantID]);
    const client = new ServiceTokenClient(r.address + '/happy-control/v1', token, { allowLoopback:true });
    expect((await client.request('GET','/projects')).data.projects).toEqual([{projectID:'projectA',directory:r.project}]);
    await r.startWorker();
    const created = await client.request('POST','/tasks',{ machineID:'machineA',projectID:'projectA',requestID:'live' });
    expect(created.data.state).toBe('confirmed');
    expect((await r.ownerRequest('/dot-projects/renew','POST',{...identity(input), credentialDigest:input.credentialDigest})).status).toBe(404);
    expect(JSON.stringify(r.audit)).not.toContain(input.credentialDigest);
});

it('does not adopt expired, explicitly revoked or downgraded records; legacy renewal is unavailable', async () => {
    for (const mode of ['expired','revoked','downgraded']) {
        let now = Date.now();
        const r=await setup({clock:()=>now}), {input,token}=selection();
        const initial = mode==='downgraded' ? {...input,persistent:true} : input;
        const saved=(await r.ownerRequest('/dot-projects/bind','POST',initial)).body.data;
        if (mode==='revoked') await r.ownerRequest('/dot-projects/revoke','POST',identity(input));
        if (mode==='downgraded') {
            const key='dot-grant:'+input.grantID;
            r.gateway.store.set(key,{...r.gateway.store.get(key),state:'expired'});
        }
        now=saved.expiresAt+1;
        await r.restartGateway();
        const body={...input,directory:r.project,methods:saved.methods,persistent:true};
        expect((await r.ownerRequest('/dot-projects/bind','POST',body)).status).toBe(403);
        expect((await r.ownerRequest('/dot-projects/renew','POST',{...identity(input), requestId:randomUUID(),
            machineID:input.machineID,projectID:input.projectID,directory:r.project,methods:saved.methods,
            expectedExpiresAt:saved.expiresAt,credentialDigest:input.credentialDigest})).status).toBe(404);
        const client=new ServiceTokenClient(r.address+'/happy-control/v1',token,{allowLoopback:true});
        expect((await client.request('GET','/projects')).ok).toBe(false);
        expect((await r.ownerRequest('/dot-projects/options?workspaceId='+input.workspaceId+'&dotId='+input.dotId+'&grantIDs='+input.grantID)).body.data.checks).toEqual([]);
    }
});

it('binds only one owner-selected project, reconciles a lost response, and isolates the Dot and external grants', async () => {
    const r = await setup({ multipleProjects: true }), { input, token } = selection();
    const externalID = await r.connect();
    const catalog = await r.ownerRequest('/dot-projects/options');
    expect(catalog.body.data).toMatchObject({ userID: 'userA', workers: [{ machineID: 'machineA',
        projects: [{ id: 'projectA', directory: r.project }, { id: 'projectB' }, { id: 'projectC' }] }] });
    expect(JSON.stringify(catalog.body)).not.toContain('sessionIDs');
    expect((await r.ownerRequest('/dot-projects/options', 'GET', undefined, 'B')).body.data).toEqual({ userID: 'userB', workers: [] });
    expect((await r.ownerRequest('/dot-projects/bind', 'POST', input, 'B')).status).toBe(403);
    const bind = (body: unknown) => r.ownerRequest('/dot-projects/bind', 'POST', body);
    const [first, second] = await Promise.all([bind(input), bind(input)]);
    expect(first.status).toBe(200);
    expect(second.body.data).toEqual(first.body.data);
    expect(first.body.data.projects).toEqual([{ id: 'projectA', directory: r.project }]);
    expect((await bind({ ...input, projectID: 'projectB' })).body.error.code).toBe('REQUEST_ID_CONFLICT');
    expect((await bind({ ...input, ...identity(input), grantID: randomUUID() })).body.error.code).toBe('DOT_PROJECT_ALREADY_BOUND');
    expect((await r.ownerRequest('/connections')).body.data.map((c: { id: string }) => c.id)).toEqual([externalID]);
    expect((await r.ownerRequest(`/connections/${input.grantID}/edit`, 'POST', { projectID: 'projectB' })).status).toBe(409);
    expect((await r.ownerRequest(`/connections/${input.grantID}/service-token`, 'POST')).status).toBe(409);
    expect((await r.ownerRequest(`/connections/${input.grantID}/record`, 'DELETE')).status).toBe(409);
    await r.restartGateway();
    expect((await bind(input)).body.data).toEqual(first.body.data);
    const client = new ServiceTokenClient(r.address + '/happy-control/v1', token, { allowLoopback: true });
    expect((await client.request('GET', '/projects')).data.projects).toEqual([{ projectID: 'projectA', directory: r.project }]);
    const grant = (await client.request('GET', '/connections/' + input.grantID)).data;
    expect(grant.projects).toEqual(first.body.data.projects);
    expect(JSON.stringify(grant)).not.toContain(input.credentialDigest);
    expect((await client.request('POST', '/tasks', { projectID: 'projectB', machineID: 'machineA', requestID: 'denied' })).error.code).toBe('SCOPE_DENIED');
    await r.startWorker();
    const created = (await client.request('POST', '/tasks', { projectID: 'projectA', machineID: 'machineA', requestID: 'create1' })).data;
    expect(created.state).toBe('confirmed');
    const extended = await bind({ ...input, persistent:true, methods:grant.methods, directory:r.project });
    expect(extended.status).toBe(200);
    expect(extended.body.data.persistent).toBe(true);
    expect((await client.request('GET', '/requests/create1')).data).toMatchObject({ state:'confirmed',sessionID:created.sessionID });
    expect(r.spawnCount).toBe(1);
    const revoke = (body: unknown, user?: string) => r.ownerRequest('/dot-projects/revoke', 'POST', body, user);
    expect((await revoke({ ...identity(input), dotId: randomUUID() })).status).toBe(404);
    expect((await revoke(identity(input), 'B')).status).toBe(404);
    expect((await revoke({ ...identity(input), grantID: externalID })).status).toBe(404);
    expect((await revoke(identity(input))).body.data.state).toBe('revoked');
    expect((await revoke(identity(input))).status).toBe(200);
    expect((await client.request('POST', '/tasks', { projectID: 'projectA', machineID: 'machineA', requestID: 'create2' })).error.code).toBe('GRANT_REVOKED');
    expect((await bind(input)).body.error.code).toBe('GRANT_REVOKED');
    expect(r.gateway.grants.active(externalID).state).toBe('approved');
    expect(r.audit).toContainEqual(expect.objectContaining({ principalID: 'owner:userA', method: '/happy-control/v1/dot-projects/revoke',
        ...identity(input), status: 200 }));
    const audit = JSON.stringify(r.audit);
    expect(audit).not.toContain(input.credentialDigest);
    expect(audit).not.toContain(token);
});

it('re-resolves dynamic selections with the signed worker and checks roots, canonical path and project identity', async () => {
    const r = await setup(), { input } = selection();
    const projectID = directoryProjectID(r.projectB), selected = { ...input, directory: r.projectB, projectID };
    const bind = (body: unknown) => r.ownerRequest('/dot-projects/bind', 'POST', body);
    expect((await bind(selected)).body.error.code).toBe('WORKER_UNAVAILABLE');
    await r.startWorker();
    const resolved = await r.ownerRequest('/dot-projects/resolve', 'POST', { workerID: 'worker', machineID: 'machineA', directories: [r.projectB] });
    expect(resolved.body.data.projects).toEqual([{ id: projectID, directory: r.projectB }]);
    expect((await bind({ ...selected, directory: '/etc' })).status).toBe(403);
    expect((await bind({ ...selected, projectID: 'forged' })).status).toBe(403);
    const link = join(r.dir, 'linked');
    symlinkSync('/etc', link);
    expect((await bind({ ...selected, directory: link, projectID: directoryProjectID(link) })).status).toBe(403);
    const saved = await bind(selected);
    expect(saved.body.data.projects).toEqual(resolved.body.data.projects);
    expect(r.gateway.grants.active(input.grantID)).toMatchObject({ scopeVersion: 3, sessionIDs: [], projectIDs: [projectID] });
    expect((await r.ownerRequest('/dot-projects/options')).body.data.workers[0].projects).toContainEqual(resolved.body.data.projects[0]);
    const renewed = await bind({...selected,persistent:true,methods:saved.body.data.methods});
    expect(renewed.body.data).toMatchObject({grantID:input.grantID,projects:resolved.body.data.projects});
    const other = selection();
    expect((await bind({ ...other.input, projectID })).status).toBe(200);
    expect((await r.ownerRequest('/dot-projects/revoke', 'POST', identity(input))).status).toBe(200);
    expect(r.gateway.grants.active(other.input.grantID).state).toBe('approved');
});

it('retains absent-grant compensation across restart and reports unavailable service-token MCP', async () => {
    const r = await setup(), { input } = selection();
    expect((await r.ownerRequest('/dot-projects/revoke', 'POST', identity(input))).body.data).toEqual({ grantID: input.grantID, state: 'revoked' });
    await r.restartGateway();
    expect((await r.ownerRequest('/dot-projects/bind', 'POST', input)).body.error.code).toBe('GRANT_REVOKED');
    expect(r.gateway.store.list('connection:')).toEqual([]);
    const disabled = await setup({ serviceTokenMcp: false });
    expect((await disabled.ownerRequest('/dot-projects/options')).body.error.code).toBe('DOT_PROJECT_SERVICE_UNAVAILABLE');
    expect((await disabled.ownerRequest('/dot-projects/bind', 'POST', selection().input)).status).toBe(503);
});

it('lets revocation overtake a bind waiting for directory verification', async () => {
    const r = await setup(), { input } = selection();
    const poll = () => r.workerClient.request('POST', '/worker/poll', { protocol: 1, projectScopes: 1, directoryScopes: 1 });
    await poll();
    const selected = { ...input, directory: r.projectB, projectID: directoryProjectID(r.projectB) };
    const binding = r.ownerRequest('/dot-projects/bind', 'POST', selected);
    let job = (await poll()).data;
    for (let count = 0; !job && count < 20; count++) { await delay(10); job = (await poll()).data; }
    expect(job?.command.method).toBe('owner.resolve-directories');
    expect((await r.ownerRequest('/dot-projects/revoke', 'POST', identity(input))).status).toBe(200);
    const result = await r.workerClient.request('POST', '/worker/directory-result', { jobID: job.id,
        projects: [{ id: selected.projectID, directory: selected.directory }] });
    expect(result.ok).toBe(true);
    expect((await binding).body.error.code).toBe('GRANT_REVOKED');
    expect(r.gateway.grants.find(input.grantID)).toBeNull();
});

it('copies only the selected directory, sessions and launch limits from an existing delivered service grant', async () => {
    let now=Date.now();
    const r=await setup({clock:()=>now, multipleProjects:true, launchOptions:{version:1,
        agents:[{agent:'codex',models:['default','other'],permissionModes:['default']}]}}), {input,token}=selection();
    const methods=['machines.list','sessions.list','tasks.create','requests.get','sessions.send','sessions.status','options.list'];
    const options={agents:[{agent:'codex',models:['default'],permissionModes:['default']}]};
    const initial=await r.ownerRequest('/service-connections','POST',{ clientID:'external',workerID:'worker',machineID:'machineA',
        scopeVersion:2,projectIDs:['projectA','projectB'],methods,options,sessionIDs:['existing','existingB'],expiresAt:now+90000 });
    expect(initial.status).toBe(200);
    const id=initial.body.data.id;
    const query='/dot-projects/options?workspaceId='+input.workspaceId+'&dotId='+input.dotId+'&grantIDs='+id+','+input.grantID+',legacy_unknown';
    const ownerChecks=async()=> (await r.ownerRequest(query)).body.data;
    const consent=(await r.ownerRequest('/connections/'+id+'/consent')).body.data;
    expect((await r.ownerRequest('/connections/'+id+'/approve','POST',{digest:consent.digest,challenge:consent.challenge,
        credentialMode:'service-token-v1',scopeVersion:2})).status).toBe(200);
    expect((await ownerChecks()).checks).toEqual([]);
    const external=(await r.ownerRequest('/connections/'+id+'/service-token','POST')).body.data.token;
    expect((await ownerChecks()).checks).toEqual([expect.objectContaining({grantID:id,methods})]);
    const original=r.gateway.grants.find(id);
    const body={...input,persistent:true,directory:r.project,fromGrantID:id,fromCredentialDigest:hash(external),fromMethods:methods};
    const bind=(change={},user='A')=>r.ownerRequest('/dot-projects/bind','POST',{...body,...change},user);
    for (const wrong of [{fromMethods:[...methods,'sessions.cancel']},{fromMethods:methods.slice(1)},{fromCredentialDigest:'f'.repeat(64)},
        {projectID:'projectC',directory:r.projectC},{directory:r.projectB},{machineID:'machineB'},{workerID:'wrong'}]) {
        expect((await bind(wrong)).status).toBe(403);
    }
    expect((await bind({},'B')).status).toBe(403);
    const first=await bind();
    expect(first.body.data).toMatchObject({persistent:true,methods,projects:[{id:'projectA',directory:r.project}]});
    expect((await bind()).body.data).toEqual(first.body.data);
    expect((await bind({fromCredentialDigest:'f'.repeat(64)})).status).toBe(409);
    expect(r.gateway.grants.find(id)).toEqual(original);
    expect(r.gateway.grants.find(input.grantID)).toMatchObject({projectID:'projectA',sessionIDs:['existing'],options,methods});
    const checked=await ownerChecks();
    expect(checked.persistentGrantIDs).toEqual([input.grantID]);
    expect(checked.checks[1]).not.toHaveProperty('persistent');
    expect((await r.ownerRequest(query.replace(input.dotId,randomUUID()))).body.data.checks.map((c:{grantID:string})=>c.grantID)).toEqual([id]);
    const c=new ServiceTokenClient(r.address+'/happy-control/v1',token,{allowLoopback:true});
    expect((await c.request('POST','/tasks',{machineID:'machineA',projectID:'projectB',requestID:'denied'})).error.code).toBe('SCOPE_DENIED');
    expect((await c.request('GET','/sessions/existingB/status')).error.code).toBe('SCOPE_DENIED');
    expect((await c.request('POST','/sessions/existing/cancel',{requestID:'deny-cancel'})).error.code).toBe('SCOPE_DENIED');
    const e=new ServiceTokenClient(r.address+'/happy-control/v1',external,{allowLoopback:true});
    expect((await e.request('GET','/projects')).data.projects).toHaveLength(2);
    expect(JSON.stringify(await c.request('GET','/connections/'+input.grantID))).not.toContain('dotSourceBinding');
    expect(JSON.stringify(r.audit)).not.toContain(body.fromCredentialDigest);
    now+=31*86400000;
    expect((await e.request('GET','/projects')).error.code).toBe('GRANT_EXPIRED');
    expect((await c.request('GET','/projects')).data.projects).toEqual([{projectID:'projectA',directory:r.project}]);
    expect((await ownerChecks()).checks.map((c:{grantID:string})=>c.grantID)).toEqual([input.grantID]);
    expect((await bind({...selection().input,directory:r.projectB,projectID:'projectB'})).status).toBe(403);
});

it('observes an in-flight send after detachment, denies new work and reads only its recorded owner receipt', async () => {
    const r=await setup(), {input,token}=selection();
    const saved=await r.ownerRequest('/dot-projects/bind','POST',{...input,persistent:true});
    expect(saved.body.data.persistent).toBe(true);
    await r.startWorker();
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
    expect((await r.ownerRequest('/dot-projects/bind', 'POST', input)).status).toBe(200);
    await r.startWorker();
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
    expect((await r.ownerRequest('/dot-projects/bind', 'POST', input)).status).toBe(200);
    await r.startWorker();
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
