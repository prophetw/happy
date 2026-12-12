import { randomBytes, randomUUID } from 'node:crypto';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { hash } from '../journal';
import { directoryProjectID } from './schema';
import { ServiceTokenClient } from './client';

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
    for (const route of [path, '/dispatch-targets']) {
        const response = await r.gateway.app.inject({ method: 'GET', url: '/happy-control/v1' + route,
            headers: { origin: r.gatewayOptions.origin, authorization: 'Bearer ' + token } });
        expect(response.statusCode).toBe(401);
    }
});

it('renews only the frozen managed project, including after expiry, and replays a lost response after restart', async () => {
    let now = Date.now();
    const r = await setup({ clock: () => now }), { input, token } = selection();
    const saved = (await r.ownerRequest('/dot-projects/bind', 'POST', input)).body.data;
    const renew = (body: unknown, account?: string) => r.ownerRequest('/dot-projects/renew', 'POST', body, account);
    const body = { ...identity(input), credentialDigest: input.credentialDigest, projectID: input.projectID, machineID: input.machineID,
        requestId: randomUUID(), expectedExpiresAt: saved.expiresAt, directory: r.project, methods: saved.methods };
    const query = '/dot-projects/options?workspaceId=' + input.workspaceId + '&dotId=' + input.dotId + '&grantIDs=' + input.grantID;
    expect((await r.ownerRequest(query)).body.data.checks).toEqual([saved]);
    expect((await r.ownerRequest(query, 'GET', undefined, 'B')).body.data.checks).toEqual([]);
    now = saved.expiresAt + 1;
    expect(() => r.gateway.grants.active(input.grantID)).toThrow();
    expect((await renew(body, 'B')).status).toBe(404);
    expect((await renew({ ...body, dotId: randomUUID() })).status).toBe(404);
    for (const wrong of [{ machineID: 'machineB' }, { directory: r.project + '/child' }, { methods: saved.methods.slice(1) },
        { projectID: 'projectB' }, { credentialDigest: '0'.repeat(64) }]) expect((await renew({ ...body, ...wrong })).status).toBe(403);
    const granted = (await renew(body)).body.data;
    expect(granted.expiresAt).toBeGreaterThan(now);
    expect(granted).toEqual({ ...saved, expiresAt: granted.expiresAt });
    await r.restartGateway();
    now += 1000;
    expect((await renew(body)).body.data).toEqual(granted);
    expect((await renew({ ...body, requestId: randomUUID() })).status).toBe(409);
    expect((await renew({ ...body, expectedExpiresAt: granted.expiresAt })).status).toBe(409);
    const original = new ServiceTokenClient(r.address + '/happy-control/v1', token, { allowLoopback: true });
    expect((await original.request('GET', '/projects')).data.projects).toEqual([{ projectID: 'projectA', directory: r.project }]);
    expect((await r.ownerRequest('/dot-projects/revoke', 'POST', identity(input))).status).toBe(200);
    expect((await renew(body)).status).toBe(403);
    expect((await r.ownerRequest(query)).body.data.checks).toEqual([]);
    expect(JSON.stringify(r.audit)).not.toContain(input.credentialDigest);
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
    const extended = await r.ownerRequest('/dot-projects/renew', 'POST', { ...identity(input), requestId: randomUUID(),
        machineID: input.machineID, projectID: input.projectID, directory: r.project, credentialDigest: input.credentialDigest,
        expectedExpiresAt: grant.expiresAt, methods: grant.methods });
    expect(extended.status).toBe(200);
    expect(extended.body.data.expiresAt).toBeGreaterThan(grant.expiresAt);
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
    const renewed = await r.ownerRequest('/dot-projects/renew','POST',{...identity(input),requestId:randomUUID(),
        machineID:input.machineID,projectID,directory:r.projectB,credentialDigest:input.credentialDigest,
        expectedExpiresAt:saved.body.data.expiresAt,methods:saved.body.data.methods});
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
