import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { createServer, request as proxyRequest } from 'node:http';
import { SignJWT, exportJWK } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { GetSkillResult, ListSkillsResult } from '@modelcontextprotocol/server/ext/skills';
import { z } from 'zod';
import { EncryptedCredentialProvider } from './secrets';
import { hostConfigSchema, workerConfigSchema } from './config';
import { prepareHost } from './host';
import { mountHttpMcp } from './httpMcp';
import { oauthVerifier, type OAuthConfig } from './oauth';
import { ProofClient } from '../rest/client';
import { launchOptionsPolicySchema, type ConnectionOptions } from '../rest/options';
import { loadControlSkills } from '../rest/skills';
import { toolContracts } from '../rest/mcp';
import { MetadataStore } from '../rest/store';
import { methods } from '../control';
import { readRemoteRef } from '../rest/remoteRef';
import { workspaceGit } from '../rest/taskWorkspaces';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'happy-production-fixture-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const principal = { issuer: 'https://issuer.fixture.invalid', subject: 'fixture-subject', tenant: 'fixture-tenant', oauthClientID: 'fixture-client' };
const oauth: OAuthConfig = { issuer: principal.issuer, resource: 'https://control.fixture.invalid/happy-control/mcp', jwksURL: principal.issuer + '/jwks', scope: 'happy:control', tenantClaim: 'tenant_id', algorithms: ['EdDSA'] };
const listSkillsResultSchema = z.custom<ListSkillsResult>(() => true);
const getSkillResultSchema = z.custom<GetSkillResult>(() => true);
async function tokens() {
    const keys = generateKeyPairSync('ed25519');
    const jwk = await exportJWK(keys.publicKey); jwk.kid = 'fixture'; jwk.alg = 'EdDSA';
    const mint = (claims: Record<string, unknown> = {}) => new SignJWT({ scope: 'happy:control', client_id: principal.oauthClientID, tenant_id: principal.tenant,
        iss: principal.issuer, aud: oauth.resource, sub: principal.subject, iat: Math.floor(Date.now()/1000), exp: Math.floor(Date.now()/1000)+60, ...claims }).setProtectedHeader({ alg: 'EdDSA', kid: 'fixture' }).sign(keys.privateKey);
    return { verify: oauthVerifier(oauth, { keys: [jwk] }), mint };
}
async function rig() { const module = await import(resolve('examples/rest-fixture.ts')); const r = await module.fixtureRig({ externalIdentity: principal }); cleanup.push(() => r.close()); return r; }
async function mcp(r: any, grantID?: string, maxMethods = [...methods]) {
    const auth = await tokens(), app = Fastify({ logger: false }), skills = await loadControlSkills(), scope = { workerID: 'worker', machineID: 'machineA', projectID: 'projectA', methods: maxMethods, sessionIDs: [], expiresAt: Date.now()+120000 };
    // Fixture issuer uses HTTPS audience; listener itself is explicitly temporary loopback.
    mountHttpMcp(app, { resource: 'http://127.0.0.1/happy-control/mcp', issuer: oauth.issuer, oauthScope: oauth.scope, allowLoopback: true,
        verify: auth.verify, bindings: [{ principal, registration: r.clientRegistration, client: r.client, grantID, scope }], skills });
    const address = await app.listen({ port: 0, host: '127.0.0.1' }); cleanup.push(() => app.close());
    async function sdk(token: string) {
        const client = new Client({ name: 'isolated-http-fixture', version: '1' });
        await client.connect(new StreamableHTTPClientTransport(new URL(address+'/happy-control/mcp'), { requestInit: { headers: { authorization: 'Bearer '+token } } }));
        cleanup.push(() => client.close()); return client;
    }
    return { ...auth, app, address, sdk };
}
function result(value: any) { return value.structuredContent ?? JSON.parse(value.content[0].text); }
function listSkills(client: Client) { return client.request({ method: 'skills/list', params: {} } as any, listSkillsResultSchema); }
const serviceClient = { id: 'serviceA', userID: 'userA', name: 'Fixture service', generation: 'identity_v1' };
async function serviceRig(clock?: () => number) {
    const module = await import(resolve('examples/rest-fixture.ts'));
    const r = await module.fixtureRig({ ...(clock ? { clock } : {}), serviceTokens: { clients: [serviceClient] } });
    cleanup.push(() => r.close()); return r;
}
async function serviceGrant(r: any, scope: { methods?: string[]; options?: ConnectionOptions; sessionIDs?: string[] } = {}) {
    const created = await r.ownerRequest('/service-connections', 'POST', { clientID: serviceClient.id, workerID: 'worker', machineID: 'machineA', projectID: 'projectA',
        methods: ['machines.list'], sessionIDs: [], expiresAt: r.gatewayOptions.now() + 120000, ...scope });
    const id = created.body.data.id;
    const consent = await r.ownerRequest(`/connections/${id}/consent`);
    await r.ownerRequest(`/connections/${id}/approve`, 'POST', { digest: consent.body.data.digest, challenge: consent.body.data.challenge, credentialMode: 'service-token-v1' });
    const issued = await r.ownerRequest(`/connections/${id}/service-token`, 'POST');
    return { id, token: issued.body.data.token as string, expiresAt: created.body.data.expiresAt as number };
}
async function serviceMcp(r: any) {
    const app = Fastify({ logger: false }), skills = await loadControlSkills();
    mountHttpMcp(app, { mode: 'service-token-v1', resource: 'http://127.0.0.1/happy-control/mcp', controlURL: r.address + '/happy-control/v1',
        authenticateService: r.gateway.authenticateService, allowLoopback: true, skills });
    const address = await app.listen({ port: 0, host: '127.0.0.1' }); cleanup.push(() => app.close());
    async function sdk(token: string) {
        const client = new Client({ name: 'service-token-http-fixture', version: '1' });
        await client.connect(new StreamableHTTPClientTransport(new URL(address + '/happy-control/mcp'), { requestInit: { headers: { authorization: 'Bearer ' + token } } }));
        cleanup.push(() => client.close()); return client;
    }
    return { app, sdk };
}

describe('production configuration and safe secret provider', () => {
    it('rejects public listeners, unknown secret fields and unencrypted/default providers', () => {
        expect(() => hostConfigSchema.parse({ version: 1, role: 'host', listen: { host: '0.0.0.0', port: 9010 } })).toThrow();
        expect(() => workerConfigSchema.parse({ version: 1, role: 'worker', token: 'fixture-never-valid' })).toThrow();
    });
    it('accepts only explicit additional browser origins and forwards them through the production host', async () => {
        const dir = temp(), origin = 'http://localhost:8989';
        const config = { version: 1 as const, role: 'host' as const, listen: { host: '127.0.0.1' as const, port: 9010 },
            origin: 'https://fixture.invalid', relayURL: 'https://fixture.invalid/home-relay', stateDirectory: join(dir, 'state'), clients: [], workers: [] };
        expect(hostConfigSchema.parse(config).additionalBrowserOrigins).toEqual([]);
        expect(hostConfigSchema.parse({ ...config, additionalBrowserOrigins: [origin] }).additionalBrowserOrigins).toEqual([origin]);
        for (const additionalBrowserOrigins of [['*'], [origin, origin], ['http://example.com'], [`${origin}/`], ['https://example.com:443'], Array.from({ length: 17 }, (_, i) => `https://origin-${i}.invalid`)]) {
            expect(() => hostConfigSchema.parse({ ...config, additionalBrowserOrigins })).toThrow();
        }
        const host = await prepareHost({ ...config, additionalBrowserOrigins: [origin] }, () => {}); cleanup.push(() => host.app.close());
        const allowed = await host.app.inject({ method: 'GET', url: '/happy-control/v1/compatibility', headers: { origin } });
        expect(allowed.statusCode).toBe(200); expect(allowed.headers['access-control-allow-origin']).toBe(origin);
        expect((await host.app.inject({ method: 'GET', url: '/happy-control/v1/compatibility', headers: { origin: 'https://evil.invalid' } })).statusCode).toBe(403);
    });
    it('enables service-token MCP without OAuth or signing secrets, but requires service tokens', async () => {
        const dir = temp();
        const base = { version: 1 as const, role: 'host' as const, listen: { host: '127.0.0.1' as const, port: 9010 },
            origin: 'https://fixture.invalid', relayURL: 'https://fixture.invalid/home-relay', stateDirectory: join(dir, 'state'), clients: [], workers: [] };
        const serviceTokens = { clients: [serviceClient] };
        expect(hostConfigSchema.safeParse({ ...base, mcp: { mode: 'service-token-v1' } }).success).toBe(false);
        const config = hostConfigSchema.parse({ ...base, serviceTokens, mcp: { mode: 'service-token-v1' } });
        expect(config.mcp).toEqual({ mode: 'service-token-v1' });
        const host = await prepareHost(config, () => {}); cleanup.push(() => host.app.close());
        expect((await host.app.inject('/.well-known/oauth-protected-resource/happy-control/mcp')).statusCode).toBe(404);
        const denied = await host.app.inject({ method: 'POST', url: '/happy-control/mcp', payload: {} });
        expect(denied.statusCode).toBe(401); expect(denied.headers['www-authenticate']).toBe('Bearer');
        expect(denied.headers['www-authenticate']).not.toContain('resource_metadata');
    });
    it('applies the host quota to authenticated service-client requests', async () => {
        const r = await serviceRig();
        const { id, token } = await serviceGrant(r);
        await r.gateway.app.close();
        const config = { version: 1 as const, role: 'host' as const, listen: { host: '127.0.0.1' as const, port: 9010 },
            origin: 'https://fixture.invalid', relayURL: 'https://fixture.invalid/home-relay', stateDirectory: r.gatewayOptions.directory,
            clients: r.gatewayOptions.clients, workers: [r.registration], serviceTokens: { clients: [serviceClient] } };
        for (const serviceClientRateLimit of [0, 1.5, 100001, '2500']) {
            expect(hostConfigSchema.safeParse({ ...config, serviceClientRateLimit }).success).toBe(false);
        }
        const host = await prepareHost({ ...config, serviceClientRateLimit: 1 }, () => {});
        cleanup.push(() => host.app.close());
        const readGrant = (bearer: string) => host.app.inject({
            url: `/happy-control/v1/connections/${id}`, headers: { authorization: `Bearer ${bearer}` },
        });
        expect((await readGrant('hsvc1.invalid.invalid')).statusCode).toBe(401);
        expect((await readGrant(token)).statusCode).toBe(200);
        expect((await readGrant(token)).statusCode).toBe(429);
    });
    it('loads only encrypted private PKCS8 via a private service credential and returns a signer; rotation/pin failures close access', async () => {
        const dir = temp(), creds = join(dir, 'credentials'); mkdirSync(creds, { mode: 0o700 });
        const keys = generateKeyPairSync('ed25519'), pass = Buffer.from('fixture-only-short-lived-passphrase');
        const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: pass });
        writeFileSync(join(dir,'key.pem'),pem,{mode:0o600}); writeFileSync(join(creds,'pass'),pass,{mode:0o400});
        const provider = new EncryptedCredentialProvider({ fixture: { encryptedPKCS8: join(dir,'key.pem'), passphraseCredential: 'pass' } },creds);
        const pub = keys.publicKey.export({type:'spki',format:'pem'}).toString();
        const signer = await provider.identity('fixture','assistant',pub);
        expect('privateKey' in signer).toBe(false); expect(JSON.stringify(signer)).not.toContain('PRIVATE');
        await expect(provider.identity('missing','assistant',pub)).rejects.toThrow('SECRET_PROVIDER_UNAVAILABLE');
        const other = generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'}).toString();
        await expect(provider.identity('fixture','assistant',other)).rejects.toThrow('SECRET_PROVIDER_UNAVAILABLE');
        writeFileSync(join(dir,'plain.pem'), keys.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
        const plain = new EncryptedCredentialProvider({fixture:{encryptedPKCS8:join(dir,'plain.pem'),passphraseCredential:'pass'}},creds);
        await expect(plain.identity('fixture','assistant',pub)).rejects.toThrow('SECRET_PROVIDER_UNAVAILABLE');
        await provider.close(); if ('sign' in signer) await expect(signer.sign(Buffer.from('test'))).rejects.toThrow('SECRET_PROVIDER_CLOSED'); pass.fill(0);
    });
    it('rejects permissive, symlinked or hardlinked encrypted material and credential files', async () => {
        const dir=temp(), creds=join(dir,'credentials');mkdirSync(creds,{mode:0o700});
        const keys=generateKeyPairSync('ed25519'), path=join(dir,'encrypted.pem'), pass=join(creds,'pass');
        writeFileSync(path,keys.privateKey.export({type:'pkcs8',format:'pem',cipher:'aes-256-cbc',passphrase:'fixture-only'}),{mode:0o600});
        writeFileSync(pass,'fixture-only',{mode:0o400});const pub=keys.publicKey.export({type:'spki',format:'pem'}).toString();
        const load=(keyPath=path)=>new EncryptedCredentialProvider({fixture:{encryptedPKCS8:keyPath,passphraseCredential:'pass'}},creds).identity('fixture','worker',pub);
        chmodSync(pass,0o644);await expect(load()).rejects.toThrow('SECRET_PROVIDER_UNAVAILABLE');chmodSync(pass,0o400);
        chmodSync(path,0o644);await expect(load()).rejects.toThrow('SECRET_PROVIDER_UNAVAILABLE');chmodSync(path,0o600);
        const alias=join(dir,'alias.pem');symlinkSync(path,alias);await expect(load(alias)).rejects.toThrow('SECRET_PROVIDER_UNAVAILABLE');
        linkSync(path,join(dir,'hardlink.pem'));await expect(load()).rejects.toThrow('SECRET_PROVIDER_UNAVAILABLE');
    });
    it('denies unsafe/symlinked metadata and startup failures never listen or create grants', async () => {
        const dir=temp(), unsafe=join(dir,'unsafe');mkdirSync(unsafe,{mode:0o755});
        chmodSync(unsafe,0o777); // Force the insecure fixture even when the caller uses umask 0077.
        expect(()=>new MetadataStore(unsafe)).toThrow('UNSAFE_PRIVATE_DIRECTORY');
        symlinkSync(unsafe,join(dir,'alias'));expect(()=>new MetadataStore(join(dir,'alias'))).toThrow();
        const closed=vi.fn(async()=>{});
        await expect(prepareHost({ version:1,role:'host',listen:{host:'127.0.0.1',port:9010},origin:'https://fixture.invalid',relayURL:'https://fixture.invalid/home-relay',stateDirectory:unsafe,clients:[],workers:[],maxGrantMs:60000,ipRateLimit:12000 },()=>{}, {identity:vi.fn(),close:closed})).rejects.toThrow('CONTROL_STARTUP_REJECTED');
        expect(closed).toHaveBeenCalled();
    });
    it('reports ready before grant bootstrap, but fails closed after state directory loss/audit failure', async () => {
        const r=await rig();expect((await r.gateway.app.inject('/readyz')).statusCode).toBe(200);
        const grant=await r.connect(); expect(grant).toBeTruthy();
        r.gatewayOptions.audit=()=>{throw new Error('fixture sink failure');};
        expect((await r.gateway.app.inject('/livez')).statusCode).toBe(200);
        expect((await r.gateway.app.inject('/readyz')).statusCode).toBe(503);
        rmSync(join(r.dir,'gateway/state'),{recursive:true});expect((await r.gateway.app.inject('/readyz')).statusCode).toBe(503);
    });
});

describe('OAuth resource adaptation without Happy account delegation', () => {
    it('validates issuer, audience, expiry, scope, client and tenant without leaking token errors', async () => {
        const a=await tokens();expect(await a.verify(await a.mint())).toEqual(principal);
        for (const c of [{iss:'https://evil.invalid'},{aud:'https://other.invalid'},{exp:1},{scope:'unrelated'},{tenant_id:null},{client_id:null},{azp:'other'},{exp:Math.floor(Date.now()/1000)+3600}]) {
            await expect(a.verify(await a.mint(c))).rejects.toThrow('OAUTH_INVALID_TOKEN');
        }
        expect(()=>oauthVerifier({...oauth,jwksURL:'https://evil.invalid/jwks'})).toThrow('INVALID_OAUTH_CONFIG');
    });
    it('rejects cross subject/tenant/client identities before any Happy operation; publishes protected resource discovery', async () => {
        const r=await rig(),g=await r.connect(),m=await mcp(r,g);
        const meta=await m.app.inject('/.well-known/oauth-protected-resource/happy-control/mcp');expect(meta.json().authorization_servers).toEqual([oauth.issuer]);
        for (const c of [{sub:'other-user'},{tenant_id:'other-tenant'},{client_id:'other-client'}]) {
            const response=await m.app.inject({method:'POST',url:'/happy-control/mcp',headers:{authorization:'Bearer '+await m.mint(c)},payload:{}});
            expect(response.statusCode).toBe(403);
        }
        const noauth=await m.app.inject({method:'POST',url:'/happy-control/mcp',headers:{cookie:'fixture-browser-cookie'},payload:{}});
        expect(noauth.statusCode).toBe(401);expect(noauth.headers['www-authenticate']).toContain('resource_metadata=');expect(r.spawnCount).toBe(0);
    });
    it('executes real SDK HTTP MCP → signed REST → outbound worker → durable daemon receipts with concurrent idempotency/log/cancel evidence', async () => {
        const r=await rig(),g=await r.connect(),m=await mcp(r,g); await r.startWorker();
        const client=await m.sdk(await m.mint());
        expect((await client.listTools()).tools.map(t=>t.name).sort()).toEqual([...Object.keys(toolContracts),'happy_request_connection'].sort());
        expect((await listSkills(client)).skills.some(s=>s.frontmatter.name==='happy-control')).toBe(true);
        const args={requestID:'concurrent-create',machineID:'machineA',projectID:'projectA'};
        const calls=await Promise.all([client.callTool({name:'happy_create_task',arguments:args}),client.callTool({name:'happy_create_task',arguments:args})]);
        expect(r.spawnCount).toBe(1);const created=result(calls[0]);expect(created.ok).toBe(true);const sessionID=created.data.sessionID;
        const sent=result(await client.callTool({name:'happy_send',arguments:{sessionID,requestID:'send-one',text:'fixture-only instruction'}}));expect(sent.data.state).toBe('queued');
        await r.waitForSubmitted('', 'send-one',async()=>result(await client.callTool({name:'happy_request_status',arguments:{requestID:'send-one'}})));
        r.complete(sessionID,'fixture-turn','completed','Bearer fixture-private-value');
        const logs=result(await client.callTool({name:'happy_events',arguments:{sessionID,after_seq:1,limit:2}}));expect(logs.data.nextCursor).toBe(3);expect(logs.data.hasMore).toBe(true);
        const completed=result(await client.callTool({name:'happy_result',arguments:{sessionID,turnID:'fixture-turn',after_seq:0}}));expect(completed.data.outcome).toBe('completed');expect(JSON.stringify(completed)).not.toContain('fixture-private-value');
        const cancel=result(await client.callTool({name:'happy_cancel',arguments:{sessionID,requestID:'cancel-one'}}));expect(cancel.data.state).toBe('cancel_requested');expect(cancel.data.process).toBe('unknown');
        const status=result(await client.callTool({name:'happy_request_status',arguments:{requestID:'concurrent-create'}}));expect(status.data.sessionID).toBe(sessionID);
        for(const foreign of [{machineID:'other-machine'},{projectID:'other-project'}])expect(result(await client.callTool({name:'happy_create_task',arguments:{...args,requestID:'denied',...foreign}})).error.code).toBe('SCOPE_DENIED');
    // Multiple signed HTTP operations and durable receipts share this one test budget.
    }, 15000);
    it('denies scope widening and revocation during in-flight execution; reconnect never restores revoked access', async () => {
        const r=await rig(),g=await r.connect(),m=await mcp(r,g); await r.startWorker(); const client=await m.sdk(await m.mint());
        const published=(await listSkills(client)).skills.find(s=>s.frontmatter.name==='happy-control')!;
        const release=r.pauseSpawn();const call=client.callTool({name:'happy_create_task',arguments:{requestID:'revoke-pending',machineID:'machineA',projectID:'projectA'}});
        await vi.waitFor(()=>expect(r.spawnCount).toBe(1));await r.ownerRequest(`/connections/${g}`,'DELETE');release();expect(result(await call).ok).toBe(false);
        await r.stopWorker();await r.startWorker(); const another=await m.sdk(await m.mint());
        expect(result(await another.callTool({name:'happy_machines',arguments:{}})).error.code).toBe('GRANT_UNAVAILABLE');
        await expect(listSkills(another)).rejects.toThrow();
        await expect(another.request({method:'skills/get',params:{uri:published.uri}} as any,getSkillResultSchema)).rejects.toThrow();
        await expect(another.readResource({uri:published.uri})).rejects.toThrow();
        const wide=result(await another.callTool({name:'happy_request_connection',arguments:{workerID:'worker',machineID:'machineA',projectID:'other-project',methods:['machines.list'],sessionIDs:[],expiresAt:Date.now()+60000}}));expect(wide.isError??wide.ok).not.toBe(true);
    });
    it('binds new connection approval to external identity and invalidates previously approved grants on mapping changes', async () => {
        const r=await rig(),g=await r.connect();const consent=await r.ownerRequest(`/connections/${g}/consent`);expect(consent.body.data.externalIdentity).toEqual(principal);
        r.gatewayOptions.clients[0].externalIdentity={...principal,tenant:'other-tenant'};
        expect((await r.client.request('GET','/machines',undefined,g)).error.code).toBe('CLIENT_IDENTITY_CHANGED');
    });
});

describe('service-token HTTP MCP with the existing REST grant boundary', () => {
    it('dispatches over its own listener when the public Control origin is unreachable', async () => {
        const r = await serviceRig();
        const grant = await serviceGrant(r, { methods: ['sessions.send', 'sessions.status', 'requests.get'], sessionIDs: ['existing'] });
        const listen = { host: '127.0.0.1' as const, port: Number(new URL(r.address).port) };
        await r.gateway.app.close();
        const host = await prepareHost({
            version: 1, role: 'host', listen, origin: 'https://control.invalid', relayURL: 'https://relay.invalid',
            stateDirectory: r.gatewayOptions.directory, clients: r.gatewayOptions.clients, workers: [r.registration],
            serviceTokens: { clients: [serviceClient] }, mcp: { mode: 'service-token-v1' },
        }, () => {});
        await host.app.listen(listen);
        cleanup.push(() => host.app.close());
        await r.startWorker();
        cleanup.push(() => r.stopWorker());
        const client = new Client({ name: 'loopback-fixture', version: '1' });
        cleanup.push(() => client.close());
        await client.connect(new StreamableHTTPClientTransport(new URL(r.address + '/happy-control/mcp'), {
            requestInit: { headers: { authorization: 'Bearer ' + grant.token } },
        }));
        const send = { sessionID: 'existing', requestID: 'local-send', text: 'fixture' };
        const submitted = result(await client.callTool({ name: 'happy_send', arguments: send }));
        expect(submitted.ok, JSON.stringify(submitted)).toBe(true);
        expect(submitted.data.state).toBe('queued');
        const receipt = await r.waitForSubmitted('', send.requestID, async () =>
            result(await client.callTool({ name: 'happy_request_status', arguments: { requestID: send.requestID } })));
        expect(receipt.data.state).toBe('submitted');
        expect(r.sendCount).toBe(1);
        const denied = result(await client.callTool({ name: 'happy_machines', arguments: {} }));
        expect(denied.ok).toBe(false);
    });

    it('reads a multi-page stream as one result tool call and keeps explicit event cursors usable', async () => {
        const r = await serviceRig(), sessionID = 'existing', turnID = 'streamed-turn';
        const grant = await serviceGrant(r, { methods: ['sessions.status', 'sessions.result', 'sessions.logs'], sessionIDs: [sessionID] });
        const mcp = await serviceMcp(r), client = await mcp.sdk(grant.token);
        const append = (ev: Record<string, unknown>, item?: string) =>
            r.append(sessionID, { role: 'session', content: { role: 'agent', turn: turnID, codexItemId: item, ev } });
        append({ t: 'turn-start' });
        const units = Array.from({ length: 1221 }, (_, index) => index % 2 === 0 ? '字' : '。');
        for (const [textOffset, text] of units.entries()) append({ t: 'text', text, textOffset }, 'final-answer');
        const text = units.join('');
        append({ t: 'text', text, textOffset: 0, textSnapshot: true }, 'final-answer');
        const end = append({ t: 'turn-end', status: 'completed' });
        const reverseReads = vi.spyOn(r.transport, 'messagesBefore');
        await r.startWorker();

        const call = async (name: string, args: Record<string, unknown>) => result(await client.callTool({ name, arguments: args }));
        const status = await call('happy_status', { sessionID });
        expect(status).toMatchObject({ ok: true, data: { sessionID, messages: [], nextCursor: end.seq, waitingForPermission: false,
            turn: { turnID, seq: end.seq, state: 'completed' } } });
        expect(reverseReads).toHaveBeenCalledTimes(1);

        const completed = await call('happy_result', { sessionID, turnID });
        expect(completed).toMatchObject({ ok: true, data: { sessionID, turnID, ready: true, outcome: 'completed',
            truncated: false, hasMore: false, nextCursor: end.seq } });
        expect(completed.data.messages).toHaveLength(3);
        expect(completed.data.messages[1]).toMatchObject({ kind: 'text', text, truncated: false });
        expect(reverseReads).toHaveBeenCalledTimes(4);

        const evidence = await call('happy_events', { sessionID, after_seq: 1, limit: 100 });
        expect(evidence).toMatchObject({ ok: true, data: { nextCursor: 101, hasMore: true } });
        expect(evidence.data.messages).toHaveLength(100);
        const pagedResult = await call('happy_result', { sessionID, turnID, after_seq: 1, limit: 100 });
        expect(pagedResult).toMatchObject({ ok: true, data: { ready: false, nextCursor: 101, hasMore: true } });
        expect(pagedResult.data.messages).toEqual(evidence.data.messages);
        expect((await call('happy_result', { sessionID: 'foreign', turnID })).error.code).toBe('SCOPE_DENIED');
        expect(reverseReads).toHaveBeenCalledTimes(4);
    });

    it('shares the machine CodeBuddy catalog across inherited grants and retains explicit limits', async () => {
        const policy = launchOptionsPolicySchema.parse({ version: 1, allowCodeBuddyApproval: true,
            agents: [{ agent: 'codebuddy', models: [], permissionModes: [] }] });
        const modes = ['default', 'bypassPermissions', 'fullAccess'];
        let nativeModels = ['model-a', 'model-b'];
        const { fixtureRig } = await import(resolve('examples/rest-fixture.ts'));
        const r = await fixtureRig({ serviceTokens: { clients: [serviceClient] }, launchOptions: policy, workerIntervalMs: 5,
            catalog: () => [{ agent: 'codebuddy', models: ['default', ...nativeModels], permissionModes: modes, efforts: [],
                defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '',
                codebuddy: { currentModel: nativeModels[0], models: nativeModels.map(model => ({ model })) } }] });
        cleanup.push(() => r.close());
        const scope = { methods: ['options.list', 'tasks.create', 'requests.get'] };
        const existing = await serviceGrant(r, scope);
        const limited = await serviceGrant(r, { ...scope, options: { agents: [{ agent: 'codebuddy', models: [], permissionModes: [] }] } });
        const mcp = await serviceMcp(r);
        const oldClient = await mcp.sdk(existing.token), limitedClient = await mcp.sdk(limited.token);
        const options = async (client: Client) => result(await client.callTool({ name: 'happy_options', arguments: { machineID: 'machineA' } })).data;
        await r.startWorker();
        expect((await options(oldClient)).agents[0].models).toEqual(['default']);

        const machine = launchOptionsPolicySchema.parse(JSON.parse(readFileSync(
            new URL('../../../../../deploy/automation/site-99-55/dynamic-model-catalog.fragment.json.example', import.meta.url), 'utf8')));
        policy.agents = machine.agents;
        delete policy.allowCodeBuddyApproval;
        const clients = [oldClient, await mcp.sdk((await serviceGrant(r, scope)).token), await mcp.sdk((await serviceGrant(r, scope)).token)];
        const expectShared = async () => {
            for (const client of clients) {
                const view = await options(client);
                expect(view.defaultAgent).toBe('codex');
                expect(view.agents.find((a: {agent: string}) => a.agent === 'codebuddy')).toMatchObject({
                    models: ['default', ...nativeModels], permissionModes: ['default', 'bypassPermissions'] });
                expect(view.codebuddy.models.map((item: {model: string}) => item.model)).toEqual(nativeModels);
            }
        };
        await expectShared();
        nativeModels = ['model-b', 'new-model'];
        await expectShared();
        const create = async (client: Client, id: string, model: string, mode?: string, projectID = 'projectA') => result(await client.callTool({
            name: 'happy_create_task', arguments: { requestID: id, machineID: 'machineA', projectID,
                options: { agent: 'codebuddy', model, ...(mode ? { permissionMode: mode } : {}) } } }));
        expect((await create(oldClient, 'native', 'new-model', 'bypassPermissions')).data.state).toBe('confirmed');
        expect((await create(oldClient, 'native', 'new-model', 'bypassPermissions')).data.state).toBe('confirmed');
        expect((await create(clients[1], 'ambient', 'model-b')).data.state).toBe('confirmed');
        expect(r.launches.map((launch: {options: unknown}) => launch.options)).toEqual([
            { agent: 'codebuddy', model: 'new-model', permissionMode: 'bypassPermissions', effort: '' },
            { agent: 'codebuddy', model: 'model-b', permissionMode: 'default', effort: '' },
        ]);
        expect((await create(oldClient, 'retired', 'model-a')).error.code).toBe('OPTION_DENIED');
        expect((await options(limitedClient)).agents[0]).toMatchObject({ models: ['default'], permissionModes: ['default'] });
        expect((await create(limitedClient, 'outside-model-limit', 'new-model')).error.code).toBe('OPTION_DENIED');
        const deniedMode = result(await limitedClient.callTool({ name: 'happy_create_task', arguments: { machineID: 'machineA',
            projectID: 'projectA', requestID: 'outside-mode-limit', options: { agent: 'codebuddy', permissionMode: 'bypassPermissions' } } }));
        expect(deniedMode.error.code).toBe('OPTION_DENIED');
        modes.splice(modes.indexOf('bypassPermissions'), 1);
        expect((await options(oldClient)).agents[0].permissionModes).toEqual(['default']);
        expect((await create(oldClient, 'removed-native-mode', 'new-model', 'bypassPermissions')).error.code).toBe('OPTION_DENIED');
        expect((await create(clients[2], 'other-project', 'new-model', undefined, 'other')).error.code).toBe('SCOPE_DENIED');
        expect((await r.ownerRequest('/connections/' + existing.id + '/consent', 'GET', undefined, 'B')).status).toBe(404);
    }, 25000);

    it('discovers projects and fixed tools without OAuth, rejects widening and revokes subsequent requests', async () => {
        const r = await serviceRig(), grant = await serviceGrant(r), m = await serviceMcp(r);
        await r.startWorker();
        const client = await m.sdk(grant.token), tools = await client.listTools(), names = tools.tools.map(t => t.name);
        expect(names.sort()).toEqual(Object.keys(toolContracts).sort());
        expect(names).not.toContain('happy_request_connection'); expect(names).not.toContain('happy_fetch');
        expect((await listSkills(client)).skills.some(s=>s.frontmatter.name==='happy-control')).toBe(true);
        const projects = result(await client.callTool({ name: 'happy_projects', arguments: {} }));
        const connection = result(await client.callTool({ name: 'happy_connection', arguments: {} }));
        expect(connection.data).toMatchObject({ id: grant.id, state: 'approved', credentialMode: 'service-token-v1', machineID: 'machineA' });
        expect(connection.data.projects).toEqual([{ id: 'projectA', directory: r.project }]);
        expect(connection.data.challenge).toBeUndefined();
        const extra = await client.callTool({ name: 'happy_connection', arguments: { grantID: 'another-grant' } });
        expect(extra.isError).toBe(true);
        expect(projects.data.projects).toEqual([{ projectID: 'projectA', directory: r.project }]);
        expect(result(await client.callTool({ name: 'happy_machines', arguments: {} })).ok).toBe(true);
        const denied = result(await client.callTool({ name: 'happy_create_task', arguments: { requestID: 'denied', machineID: 'machineA', projectID: 'projectA' } }));
        expect(denied.error.code).toBe('SCOPE_DENIED'); expect(r.spawnCount).toBe(0);
        expect((await m.app.inject('/.well-known/oauth-protected-resource/happy-control/mcp')).statusCode).toBe(404);
        const oauth = await m.app.inject({ method: 'POST', url: '/happy-control/mcp', headers: { authorization: 'Bearer oauth.jwt.fixture' }, payload: {} });
        expect(oauth.statusCode).toBe(401); expect(oauth.headers['www-authenticate']).toBe('Bearer');
        await r.ownerRequest(`/connections/${grant.id}`, 'DELETE');
        await expect(listSkills(client)).rejects.toThrow();
        await expect(client.callTool({ name: 'happy_projects', arguments: {} })).rejects.toThrow();
        await expect(m.sdk(grant.token)).rejects.toThrow();
    });
    it('reads distinct live remote trees through service MCP without admitting a task or changing the original Git repository', async () => {
        const r = await serviceRig(), area = temp(), writer = join(area, 'seed'), github = join(area, 'github.git'), origin = join(area, 'origin.git');
        const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
        git(area, 'init', '-q', '-b', 'main', writer);
        git(writer, 'config', 'user.name', 'Fixture'); git(writer, 'config', 'user.email', 'fixture@invalid');
        const ref = 'refs/heads/feature/oauth.v2';
        const path = 'docs/Guide + * 测试.md';
        mkdirSync(join(writer, 'docs'));
        writeFileSync(join(writer, path), 'Base guide\n');
        git(writer, 'add', '--', path); git(writer, 'commit', '-qm', 'base');
        const base = git(writer, 'rev-parse', 'HEAD');
        git(area, 'clone', '-q', writer, r.project);
        for (const remote of [github, origin]) git(area, 'init', '-q', '--bare', remote);
        writeFileSync(join(writer, path), 'Guide on github\n');
        git(writer, 'commit', '-qam', 'github version');
        const githubTip = git(writer, 'rev-parse', 'HEAD');
        git(writer, 'push', '-q', github, 'HEAD:' + ref);
        git(writer, 'switch', '-qc', 'origin-version', base);
        writeFileSync(join(writer, path), 'Guide on origin\n');
        git(writer, 'commit', '-qam', 'origin version');
        const originTip = git(writer, 'rev-parse', 'HEAD');
        git(writer, 'push', '-q', origin, 'HEAD:' + ref);
        git(r.project, 'remote', 'set-url', 'origin', origin); git(r.project, 'remote', 'add', 'github', github);
        git(r.project, 'update-ref', 'refs/remotes/github/feature/oauth.v2', base);
        git(r.project, 'update-ref', 'refs/remotes/origin/feature/oauth.v2', base);
        writeFileSync(join(r.project, path), 'Staged'); git(r.project, 'add', '--', path);
        writeFileSync(join(r.project, path), 'Unstaged'); writeFileSync(join(r.project, 'untracked'), 'Untracked');
        const checkout = () => ({
            head: git(r.project, 'rev-parse', 'HEAD'), branch: git(r.project, 'symbolic-ref', 'HEAD'),
            refs: git(r.project, 'show-ref'), worktrees: git(r.project, 'worktree', 'list', '--porcelain'),
            status: git(r.project, 'status', '--porcelain'), index: readFileSync(join(r.project, '.git', 'index')),
            content: readFileSync(join(r.project, path)), untracked: readFileSync(join(r.project, 'untracked')),
        });
        const before = checkout();
        for (const tip of [githubTip, originTip]) expect(() => git(r.project, 'cat-file', '-e', tip)).toThrow();

        const grant = await serviceGrant(r, { methods: ['tasks.create'] }), limited = await serviceGrant(r), m = await serviceMcp(r);
        await r.startWorker({ [r.project]: { origin, github } });
        const client = await m.sdk(grant.token), limitedClient = await m.sdk(limited.token);
        const tools = (await client.listTools()).tools;
        expect(tools.find(t => t.name === 'happy_create_task')?.description).toContain('happy_remote_ref');
        expect(tools.find(t => t.name === 'happy_remote_ref')?.inputSchema.required).toEqual(['projectID', 'remote', 'ref']);
        const input = { projectID: 'projectA', remote: 'github', ref, path, ancestor: githubTip };
        const call = async (overrides = {}, caller = client) => result(await caller.callTool({ name: 'happy_remote_ref', arguments: { ...input, ...overrides } }));
        expect((await call()).data).toMatchObject({ state: 'resolved', tip: githubTip, reachable: true,
            tree: git(writer, 'rev-parse', githubTip + '^{tree}'), entry: { type: 'blob', object: git(writer, 'rev-parse', githubTip + ':' + path) } });
        expect((await call({ remote: 'origin' })).data).toMatchObject({ state: 'resolved', tip: originTip, reachable: false, entry: { type: 'blob' } });
        expect((await call({ ancestor: undefined })).data).toMatchObject({ state: 'resolved', tip: githubTip, entry: { type: 'blob' } });
        expect((await call({ path: undefined, ancestor: undefined })).data).toMatchObject({ state: 'resolved', tip: githubTip });
        expect((await call({ path: 'docs/absent.md' })).data).toMatchObject({ state: 'resolved', tip: githubTip, entry: null });
        expect((await call({ ref: 'refs/heads/missing' })).data.state).toBe('ref_not_found');
        expect((await call({ projectID: 'other' })).error.code).toBe('SCOPE_DENIED');
        expect((await call({}, limitedClient)).error.code).toBe('SCOPE_DENIED');
        expect((await call({ remote: 'unapproved' })).error.code).toBe('REMOTE_REF_NOT_AUTHORIZED');
        expect((await client.callTool({ name: 'happy_remote_ref', arguments: { ...input, url: github } })).isError).toBe(true);
        git(r.project, 'remote', 'set-url', 'github', origin);
        expect((await call()).error.code).toBe('REMOTE_REF_NOT_AUTHORIZED');
        git(r.project, 'remote', 'set-url', 'github', github);

        const read = (runner: typeof workspaceGit) => readRemoteRef(r.project, github, input, Date.now() + 15000, Date.now, runner);
        const unreadable = await read(async (...args) => {
            if (args[1].includes('ls-tree')) throw new Error('fixture missing subtree');
            return workspaceGit(...args);
        });
        expect(unreadable).toMatchObject({ state: 'object_unavailable', tip: githubTip });
        const nextGitHubTip = git(writer, 'commit-tree', originTip + '^{tree}', '-p', githubTip, '-m', 'advance github');
        const transports: string[] = [];
        const moved = await read(async (...args) => {
            const command = args[1].find(arg => arg === 'fetch' || arg === 'ls-remote');
            if (command) transports.push(command);
            const output = await workspaceGit(...args);
            if (args[1].includes('ls-tree')) git(writer, 'push', '-q', github, nextGitHubTip + ':' + ref);
            return output;
        });
        expect(moved).toMatchObject({ state: 'ref_moved', tip: githubTip, currentTip: nextGitHubTip });
        expect(transports).toEqual(['fetch', 'ls-remote']);
        rmSync(github, { recursive: true });
        expect((await call()).data.state).toBe('remote_unavailable');
        expect(checkout()).toEqual(before);
        for (const tip of [githubTip, originTip]) expect(() => git(r.project, 'cat-file', '-e', tip)).toThrow();
        expect(r.spawnCount).toBe(0);
        expect(r.sendCount).toBe(0);
    }, 15000);
    it('rejects an expired service token on the next stateless MCP request', async () => {
        let time = Date.now();
        const r = await serviceRig(() => time), grant = await serviceGrant(r), m = await serviceMcp(r);
        const client = await m.sdk(grant.token);
        expect(result(await client.callTool({ name: 'happy_projects', arguments: {} })).ok).toBe(true);
        time = grant.expiresAt;
        await expect(client.callTool({ name: 'happy_projects', arguments: {} })).rejects.toThrow();
    });
});

describe('proxy and payload contracts', () => {
    it('preserves complete signed path/query through a real loopback proxy and rejects path rewriting', async () => {
        const r=await rig(),g=await r.connect();await r.startWorker();let rewrite=false;
        const proxy=createServer((req,res)=>{const upstream=proxyRequest(r.address+(rewrite?req.url!.replace('?limit=1','?limit=2'):req.url!),{method:req.method,headers:req.headers},incoming=>{res.writeHead(incoming.statusCode!,incoming.headers);incoming.pipe(res);});req.pipe(upstream);upstream.on('error',()=>{res.statusCode=502;res.end();});});
        await new Promise<void>(resolve=>proxy.listen(0,'127.0.0.1',resolve));cleanup.push(()=>new Promise<void>(resolve=>proxy.close(()=>resolve())));
        const port=(proxy.address() as {port:number}).port,c=new ProofClient(`http://127.0.0.1:${port}/happy-control/v1`,r.clientIdentity,'client',{allowLoopback:true});
        expect((await c.request('GET','/machines?limit=1',undefined,g)).ok).toBe(true);rewrite=true;expect((await c.request('GET','/machines?limit=1',undefined,g)).error.code).toBe('INVALID_PROOF');
    });
    it('returns bounded large log pages without silently losing cursor or ciphertext', async () => {
        const r=await rig(),g=await r.connect();await r.startWorker();const created=await r.client.request('POST','/tasks',{requestID:'large',machineID:'machineA',projectID:'projectA'},g),id=created.data.sessionID;
        for(let n=0;n<24;n++)r.complete(id,`turn_${n}`,'completed','汉'.repeat(16000));
        const result=await r.client.request('GET',`/sessions/${id}/events?after_seq=0&limit=100`,undefined,g);
        expect(result.ok).toBe(true);expect(result.data.messages).toHaveLength(72);expect(result.data.nextCursor).toBe(72);expect(JSON.stringify(result)).not.toMatch(/dataEncryptionKey|encryptionKey|ciphertext/);
    });
});
