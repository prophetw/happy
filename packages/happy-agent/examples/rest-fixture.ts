import Fastify from 'fastify';
import { mountHttpMcp } from '../src/automation/production/httpMcp';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGateway } from '../src/automation/rest/gateway';
import { ProofClient } from '../src/automation/rest/client';
import { HTTPWorkerRunner } from '../src/automation/rest/worker';
import { methods } from '../src/automation/control';
import { hash } from '../src/automation/journal';
import { withManagedWorkspaceLaunch } from '../src/automation/rest/taskWorkspaces';
import { encrypt, decrypt, encodeBase64, decodeBase64 } from '../src/encryption';
import { createAutomationControl } from '../../happy-cli/src/daemon/automationControl';
import type { LaunchOptionsPolicy, OptionCatalogEntry } from '../src/automation/rest/options';

/** Synthetic keys-only catalog; no real Codex/Claude installation is consulted. */
const fixtureCatalog: OptionCatalogEntry[] = [
    { agent: 'codex', models: ['gpt-6.1-sol', 'gpt-6-sol'], permissionModes: ['default', 'auto', 'safe-yolo', 'read-only', 'yolo'],
        efforts: ['low', 'medium', 'high'], defaultModel: 'gpt-6.1-sol', defaultPermissionMode: 'default', defaultEffort: 'high' },
    { agent: 'claude', models: ['default', 'claude-opus-5'], permissionModes: ['default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions'],
        efforts: ['low', 'medium', 'high'], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '' },
];
import type { Transport } from '../src/automation/relay';
import type { DecryptedSession, DecryptedMachine } from '../src/api';

/** Isolated real loopback HTTP + real receipts + synthetic encrypted relay. Never reads Happy home. */
export async function fixtureRig(options: { defaultAgent?: string; firstSessionId?: string; timeoutMs?: number; offerRetryMs?: number; clock?: () => number; externalIdentity?: import('../src/automation/rest/schema').ExternalIdentity;
    origin?: string; additionalBrowserOrigins?: string[]; workerIntervalMs?: number; multipleProjects?: boolean; directorySelection?: boolean; serviceTokens?: import('../src/automation/rest/schema').ServiceTokensConfig;
    serviceTokenMcp?: boolean; projectConcurrency?: number; managedWorkspaceLaunch?: boolean; executeText?: (text: string, directory: string) => string; launchOptions?: LaunchOptionsPolicy; catalog?: () => OptionCatalogEntry[];
    dispatchModels?: () => Promise<import('@slopus/happy-wire').DotDispatchModelsPolicy | undefined> } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'happy-rest-fixture-')), project = join(dir, 'project'); mkdirSync(project);
    const projectB = join(dir, 'project-b'), projectC = join(dir, 'project-c'); mkdirSync(projectB); mkdirSync(projectC);
    const now = options.clock ?? Date.now;
    const identity = (id: string) => { const pair = generateKeyPairSync('ed25519'); return { id, privateKey: pair.privateKey, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() }; };
    const clientIdentity = identity('assistant'), workerIdentity = identity('worker'), otherIdentity = identity('other');
    const clientRegistration = { id: clientIdentity.id, userID: 'userA', name: 'Fixture assistant', publicKey: clientIdentity.publicKey, ...(options.externalIdentity ? { externalIdentity: options.externalIdentity } : {}) };
    const registration = { id: workerIdentity.id, userID: 'userA', name: 'Fixture worker', publicKey: workerIdentity.publicKey, machineID: 'machineA',
        projects: [{ id: 'projectA', directory: project, sessionIDs: ['existing'] }, ...(options.multipleProjects ? [
            { id: 'projectB', directory: projectB, sessionIDs: ['existingB'] }, { id: 'projectC', directory: projectC, sessionIDs: ['existingC'] },
        ] : [])], ...(options.directorySelection ? { directorySelection: { roots: [dir] } } : {}), methods: [...methods], protocol: 1 as const,
        ...(options.launchOptions ? { launchOptions: options.launchOptions } : {}), projectConcurrency: options.projectConcurrency };
    const audit: unknown[] = [];
    const gatewayOptions = { directory: join(dir, 'gateway'), origin: options.origin ?? 'http://127.0.0.1', additionalBrowserOrigins: options.additionalBrowserOrigins, clients: [clientRegistration,
        { id: otherIdentity.id, userID: 'userB', name: 'Other user', publicKey: otherIdentity.publicKey }], workers: [registration],
        now, timeoutMs: options.timeoutMs ?? 5000, offerRetryMs: options.offerRetryMs, serviceTokens: options.serviceTokens,
        serviceTokenMcp: options.serviceTokenMcp, audit: (e: unknown) => { audit.push(e); },
        verifyOwner: async (authorization: string | undefined) => {
            if (authorization === 'Bearer fixture-owner-A') return 'userA';
            if (authorization === 'Bearer fixture-owner-B') return 'userB';
            throw new Error('owner rejected');
        } };
    let gateway = createGateway(gatewayOptions);
    let address = await gateway.app.listen({ port: 0, host: '127.0.0.1' });
    const makeClient = (id: typeof clientIdentity, kind: 'client' | 'worker' = 'client') => new ProofClient(`${address}/happy-control/v1`,id,kind,{allowLoopback:true,now,timeoutMs:10000});
    let client = makeClient(clientIdentity), workerClient = makeClient(workerIdentity, 'worker');
    const key = new Uint8Array(32).fill(31), encryption = { key, variant: 'dataKey' as const };
    const machine = { id: 'machineA', encryption, active: true, activeAt: now(), metadata: {} } as DecryptedMachine;
    const sessions: DecryptedSession[] = [];
    const ciphertext = new Map<string, { id: string; seq: number; localId: string | null; c: string }[]>();
    let spawnCount = 0, sendCount = 0, sendAttempts = 0, processState = 'running', spawnDelay = 0, loseAck = false, losePoll = false;
    let sendHandoffFault: 'poll' | 'check' | 'result' | undefined, sendHandoffDrops = 0;
    const sendOffers: string[] = [];
    const launches: { directory: string; options: unknown }[] = [];
    let spawnBarrier: Promise<void> | undefined, releaseSpawn: (() => void) | undefined;
    function addSession(id: string, directory = project, flavor = 'codex') {
        const s = { id, metadata: { machineId: 'machineA', path: directory, flavor }, agentState: {}, encryption, active: true } as DecryptedSession;
        sessions.push(s); ciphertext.set(id, []); return s;
    }
    addSession('existing'); addSession('foreign', join(dir, 'different-project'));
    if (options.multipleProjects) { addSession('existingB', projectB); addSession('existingC', projectC); }
    const machines = join(dir, 'machines');
    const queueDirectory = options.managedWorkspaceLaunch ? join(machines, hash(registration.machineID)) : join(dir, 'queue');
    function append(sessionID: string, content: unknown, localId: string | null = null) {
        const list = ciphertext.get(sessionID)!;
        const m = { id: `message_${list.length+1}`, seq: list.length+1, localId, c: encodeBase64(encrypt(key, 'dataKey', content)) }; list.push(m); return m;
    }
    const control = createAutomationControl({ directory: join(dir, 'daemon'),
        spawn: async (directory, launch) => {
            const start = async () => {
                launches.push({ directory, options: launch }); const number = ++spawnCount;
                if (spawnBarrier) await spawnBarrier;
                if (spawnDelay) await new Promise(r => setTimeout(r, spawnDelay));
                return { type: 'success', sessionId: addSession(number === 1 && options.firstSessionId || `session_${number}`, directory, launch.agent).id };
            };
            return options.managedWorkspaceLaunch ? withManagedWorkspaceLaunch(directory, start, machines) : start();
        },
        options: async () => ({ defaultAgent: options.defaultAgent ?? 'codex', catalog: options.catalog?.() ?? fixtureCatalog, policy: options.launchOptions,
            ...(options.dispatchModels ? { dispatchModels: await options.dispatchModels() } : {}) }),
        stop: () => { processState = 'unknown'; return true; }, observe: () => processState as 'running' | 'stopping' | 'stopped' | 'unknown' });
    function readMessages(session: DecryptedSession, cursor: number, limit: number, backward = false) {
        const rows = ciphertext.get(session.id)!.filter(row => backward ? row.seq < cursor : row.seq > cursor);
        if (backward) rows.reverse();
        return { hasMore: rows.length > limit, messages: rows.slice(0, limit).map(row => ({
            id: row.id, seq: row.seq, localId: row.localId, content: decrypt(key, 'dataKey', decodeBase64(row.c)),
        })) };
    }
    const transport: Transport = {
        machines: async () => [machine], sessions: async () => ({ sessions, nextCursor: null }),
        dispatchModels: options.dispatchModels,
        rpc: async (_machine, command, grant) => await control(command, grant) as Record<string, unknown>,
        messages: async (s, after, limit) => readMessages(s, after, limit),
        messagesBefore: async (s, before, limit) => readMessages(s, before, limit, true),
        send: async (s, requestID, text) => {
            sendAttempts++;
            const previous = ciphertext.get(s.id)!.find(m => m.localId === `automation:${requestID}`);
            const message = previous ?? append(s.id, { role: 'user', content: { type: 'text', text } }, `automation:${requestID}`);
            if (!previous) sendCount++;
            if (!previous && options.executeText) {
                const turn = 'turn_' + message.seq;
                setTimeout(() => {
                    append(s.id, { role: 'session', content: { role: 'agent', turn, time: Date.now(), ev: {t:'turn-start'} } });
                    setTimeout(() => {
                        const text = options.executeText!(String((decrypt(key,'dataKey',decodeBase64(message.c)) as any).content.text), String(s.metadata?.path));
                        append(s.id, { role: 'session', content: { role: 'agent', turn, ev: {t:'text',text} } });
                        append(s.id, { role: 'session', content: { role: 'agent', turn, time: Date.now(), ev: {t:'turn-end',status:'completed'} } });
                    }, 120);
                }, 10);
            }
            if (loseAck) { loseAck = false; throw new Error('fixture relay ack lost'); }
            return { id: message.id, seq: message.seq };
        },
    };
    let abort: AbortController | undefined, running: Promise<void> | undefined, runner: HTTPWorkerRunner | undefined;
    const statuses: unknown[] = [];
    async function startWorker(remoteRefPins?: import('../src/automation/rest/remoteRefSchema').RemoteRefPins) {
        abort = new AbortController();
        // Lose a handoff after the real HTTP request, or before posting a committed queue receipt.
        const workerTransport = new Proxy(workerClient, { get(target, prop, receiver) {
            if (prop !== 'request') return Reflect.get(target, prop, receiver);
            return async (method: string, route: string, body?: unknown, grantID = '', timing?: Parameters<ProofClient['request']>[4]) => {
                const posted = body as { jobID?: string; result?: { ok?: boolean; data?: { queueID?: string } } } | undefined;
                const sendJob = !!posted?.jobID && sendOffers.includes(posted.jobID);
                const drop = () => { sendHandoffFault = undefined; sendHandoffDrops++; throw new Error('fixture send handoff lost'); };
                if (sendHandoffFault === 'result' && sendJob && route === '/worker/result'
                    && posted?.result?.ok && posted.result.data?.queueID) drop();
                const reply = await target.request(method, route, body, grantID, timing);
                if (route === '/worker/poll' && reply?.data?.command?.method === 'sessions.send') {
                    sendOffers.push(reply.data.id);
                    if (sendHandoffFault === 'poll') drop();
                }
                if (sendHandoffFault === 'check' && sendJob && route === '/worker/check' && reply?.ok) drop();
                if (losePoll && route === '/worker/poll' && reply?.data) { losePoll = false; throw new Error('fixture poll response lost'); }
                return reply;
            };
        } });
        runner = new HTTPWorkerRunner(workerTransport, registration, transport, join(dir, 'worker'), now, undefined, queueDirectory, remoteRefPins);
        await runner.pollOnce(); running = runner.run(abort.signal, options.workerIntervalMs ?? 25, s => { statuses.push(s); });
    }
    async function stopWorker() { abort?.abort(); await running; abort = undefined; running = undefined; }
    async function ownerRequest(route: string, method = 'GET', body?: unknown, user = 'A', origin = gatewayOptions.origin) {
        const response = await gateway.app.inject({ method: method as any, url: `/happy-control/v1${route}`, headers: {
            origin, authorization: `Bearer fixture-owner-${user}`,
        }, ...(body === undefined ? {} : { payload: body }) }); return { status: response.statusCode, body: response.json(), headers: response.headers };
    }
    async function connect(scope: Partial<{ methods: typeof methods[number][]; expiresAt: number; sessionIDs: string[]; options: import('../src/automation/rest/options').ConnectionOptions }> = {}) {
        const pending = await client.request('POST', '/connections', { workerID: 'worker', machineID: 'machineA', projectID: 'projectA', methods: [...methods], sessionIDs: [], expiresAt: now()+60000, ...scope });
        if (!pending.ok) throw new Error(`fixture setup: ${pending.error.code}`);
        const consent = await ownerRequest(`/connections/${pending.data.id}/consent`);
        const approved = await ownerRequest(`/connections/${pending.data.id}/approve`, 'POST', { digest: consent.body.data.digest, challenge: consent.body.data.challenge });
        if (!approved.body.ok) throw new Error('fixture approval failed'); return pending.data.id as string;
    }
    let mcp: ReturnType<typeof Fastify> | undefined;
    async function startMcp() {
        // Close the loopback MCP event stream when its isolated fixture is disposed.
        mcp = Fastify({ logger: false, forceCloseConnections: true });
        mountHttpMcp(mcp, { mode: 'service-token-v1', resource: 'http://127.0.0.1/happy-control/mcp',
            controlURL: address + '/happy-control/v1', authenticateService: gateway.authenticateService!, allowLoopback: true });
        return (await mcp.listen({ port: 0, host: '127.0.0.1' })) + '/happy-control/mcp';
    }
    return {
        dir, project, projectB, projectC, registration, gatewayOptions, clientIdentity, workerIdentity, otherIdentity, clientRegistration, transport, ciphertext, audit, statuses, addSession, append,
        get gateway() { return gateway; }, get client() { return client; }, get workerClient() { return workerClient; }, get address() { return address; },
        get spawnCount() { return spawnCount; }, get sendCount() { return sendCount; }, get launches() { return launches; },
        get sendAttempts() { return sendAttempts; }, get sendHandoffDrops() { return sendHandoffDrops; }, sendOffers,
        loseSendHandoff(stage: NonNullable<typeof sendHandoffFault>) { sendHandoffFault = stage; },
        queueTasks() { return runner?.worker.queue.tasks() ?? []; },
        pauseSpawn() { spawnBarrier = new Promise<void>(resolve => { releaseSpawn = resolve; }); return () => { releaseSpawn?.(); spawnBarrier = undefined; }; },
        delaySpawn(ms: number) { spawnDelay = ms; }, loseSendAck() { loseAck = true; }, losePollOnce() { losePoll = true; }, setProcess(state: string) { processState = state; },
        complete(sessionID: string, turnID = 'turn1', outcome = 'completed', text = 'fixture result') {
            append(sessionID, { role: 'session', content: { role: 'agent', turn: turnID, ev: { t: 'turn-start' } } });
            append(sessionID, { role: 'session', content: { role: 'agent', turn: turnID, ev: { t: 'text', text } } });
            append(sessionID, { role: 'session', content: { role: 'agent', turn: turnID, ev: { t: 'turn-end', status: outcome } } });
        },
        startWorker, stopWorker, startMcp, connect, ownerRequest,
        async pump() { await runner?.worker.tick(); },
        async waitForSubmitted(grant: string, requestID: string, read?: () => Promise<any>) {
            const end = Date.now() + 3000;
            for (;;) {
                await runner?.worker.tick();
                const receipt = read ? await read() : await client.request('GET', '/requests/' + requestID, undefined, grant);
                if (receipt.data?.state === 'submitted') return receipt;
                if (Date.now() > end) throw new Error('fixture_submission_timeout');
                await new Promise(resolve => setTimeout(resolve, 20));
            }
        },
        async restartGateway() { await stopWorker(); await gateway.app.close(); gateway = createGateway(gatewayOptions); address = await gateway.app.listen({ port: 0, host: '127.0.0.1' }); client = makeClient(clientIdentity); workerClient = makeClient(workerIdentity, 'worker'); },
        async close() { releaseSpawn?.(); await stopWorker(); await mcp?.close(); await gateway.app.close(); rmSync(dir, { recursive: true, force: true }); },
    };
}

async function main() {
    const rig = await fixtureRig();
    try {
        const grant = await rig.connect(); await rig.startWorker();
        const created = await rig.client.request('POST', '/tasks', { requestID: 'fixture_create', machineID: 'machineA', projectID: 'projectA' }, grant);
        if (!created.ok) throw new Error(`create: ${created.error?.code}`);
        const sessionID = created.data.sessionID;
        const sent = await rig.client.request('POST', `/sessions/${sessionID}/messages`, { requestID: 'fixture_send', text: 'Synthetic fixture instruction' }, grant);
        rig.complete(sessionID);
        const result = await rig.client.request('GET', `/sessions/${sessionID}/result?turnID=turn1`, undefined, grant);
        const cancelled = await rig.client.request('POST', `/sessions/${sessionID}/cancel`, { requestID: 'fixture_cancel' }, grant);
        const revoked = await rig.ownerRequest(`/connections/${grant}`, 'DELETE');
        process.stdout.write(JSON.stringify({ fixture: true, created: created.ok, sent: sent.data?.state, result: result.data?.outcome, cancel: cancelled.data?.state,
            process: cancelled.data?.process, revoked: revoked.body.data?.state, realAuth: false })+'\n');
    } finally { await rig.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { process.stderr.write(`Fixture failed: ${error instanceof Error ? error.message : 'unknown'}\n`); process.exitCode = 1; });
