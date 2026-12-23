import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGateway } from './gateway';
import { signedHeaders } from './auth';
import { signWorkerRegistrationProof } from './workerRegistrations';
import { ApiError, type WorkerRegistration } from './schema';

const tempDirs: string[] = [];
afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function keypair() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return {
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        privateKey,
    };
}

function makeWorker(id: string, machineID: string, userID: string, publicKey: string, directory = '/mnt/d/win-test'): WorkerRegistration {
    return {
        id,
        userID,
        name: `Worker ${id}`,
        publicKey,
        machineID,
        projects: [{ id: 'proj-1', directory, sessionIDs: [] }],
        methods: ['machines.list', 'sessions.list', 'options.list', 'tasks.create', 'requests.get', 'sessions.send', 'sessions.status', 'sessions.logs', 'sessions.result', 'sessions.cancel'],
        protocol: 1,
        launchOptions: { version: 1, agents: [{ agent: 'codex', models: ['gpt-6.1-sol'], permissionModes: ['default', 'yolo'] }] },
        machineConcurrency: 1,
    };
}

function setupGateway(dir: string, staticWorkers: WorkerRegistration[] = [], clock = { now: 1_750_000_000_000 }) {
    return createGateway({
        directory: dir,
        origin: 'https://control.example.test',
        clients: [],
        workers: staticWorkers,
        serviceTokens: {
            clients: [{ id: 'svc-1', userID: 'owner-1', name: 'Test Dispatcher', generation: '1' }],
        },
        now: () => clock.now,
        verifyOwner: async auth => {
            if (auth === 'Bearer owner-token-1') return 'owner-1';
            if (auth === 'Bearer owner-token-2') return 'owner-2';
            throw new ApiError('OWNER_AUTH_REQUIRED', 401);
        },
        audit: () => {},
    });
}

describe('dynamic worker registrations', () => {
    it('binds discovery to explicit owner consent and rejects an older blind approval', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-discovery-'));
        tempDirs.push(dir);
        const keys = keypair(), now = Date.now(), gw = setupGateway(dir, [], { now });
        const registration = makeWorker('worker-auto', 'machine-auto', 'owner-1', keys.publicKey);
        registration.launchOptions = { version: 1, agentSource: 'machine', agents: [] };
        const headers = { authorization: 'Bearer owner-token-1', origin: 'https://control.example.test' };
        const url = '/happy-control/v1/workers/registrations';
        try {
            const proof = signWorkerRegistrationProof('owner-1', registration, keys.privateKey, now);
            const { id, digest, challenge } = (await gw.app.inject({ method: 'POST', headers, url, payload: { registration, proof } })).json().data;
            const approve = (agentSource?: 'machine') => gw.app.inject({ method: 'POST', headers, url: url + '/' + id + '/approve',
                payload: { digest, challenge, agentSource } });
            expect((await approve()).statusCode).toBe(409);
            expect((await approve('machine')).statusCode).toBe(200);
        } finally { await gw.app.close(); }
    });

    it('keeps static host.json workers working while approving a dynamic worker live without restart', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-worker-reg-'));
        tempDirs.push(dir);
        const clock = { now: 1_750_000_000_000 };
        const staticKey = keypair();
        const dynKey = keypair();
        const staticWorker = makeWorker('worker-static', 'machine-static', 'owner-1', staticKey.publicKey, '/home/dev/static');
        const dynWorker = makeWorker('worker-win-1', 'machine-win-1', 'owner-1', dynKey.publicKey, '/mnt/d/win-project');

        const gw = setupGateway(dir, [staticWorker], clock);
        try {
            const ownerHeaders = { authorization: 'Bearer owner-token-1', origin: 'https://control.example.test' };

            // Compatibility advertises workerRegistrations: 1
            const compat = await gw.app.inject({ method: 'GET', url: '/happy-control/v1/compatibility' });
            expect(compat.statusCode).toBe(200);
            expect(compat.json().data.workerRegistrations).toBe(1);

            // Static worker can poll immediately
            const staticPollBody = { protocol: 1, projectScopes: 1 };
            const staticPoll = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/worker/poll', payload: staticPollBody,
                headers: signedHeaders({ id: staticWorker.id, privateKey: staticKey.privateKey }, 'worker', 'POST', '/happy-control/v1/worker/poll', staticPollBody, '', clock.now),
            });
            expect(staticPoll.statusCode).toBe(200);

            // Unregistered dynamic worker is rejected on /worker/poll
            const beforePollBody = { protocol: 1, projectScopes: 1 };
            const beforePoll = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/worker/poll', payload: beforePollBody,
                headers: signedHeaders({ id: dynWorker.id, privateKey: dynKey.privateKey }, 'worker', 'POST', '/happy-control/v1/worker/poll', beforePollBody, '', clock.now),
            });
            expect(beforePoll.statusCode).toBe(401);

            // Submit signed enrollment
            const proof = signWorkerRegistrationProof('owner-1', dynWorker, dynKey.privateKey, clock.now);
            const createRes = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/workers/registrations',
                headers: ownerHeaders,
                payload: { registration: dynWorker, proof },
            });
            expect(createRes.statusCode).toBe(200);
            const enrollment = createRes.json().data;
            expect(enrollment.state).toBe('pending');

            // Still rejected while pending (approval required)
            const pendingPoll = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/worker/poll', payload: beforePollBody,
                headers: signedHeaders({ id: dynWorker.id, privateKey: dynKey.privateKey }, 'worker', 'POST', '/happy-control/v1/worker/poll', beforePollBody, '', clock.now + 1),
            });
            expect(pendingPoll.statusCode).toBe(401);

            // Duplicate pending registration is rejected
            const dupProof = signWorkerRegistrationProof('owner-1', dynWorker, dynKey.privateKey, clock.now + 2);
            const dupPending = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/workers/registrations',
                headers: ownerHeaders,
                payload: { registration: dynWorker, proof: dupProof },
            });
            expect(dupPending.statusCode).toBe(409);
            expect(dupPending.json().error.code).toBe('WORKER_REGISTRATION_CONFLICT');

            // Wrong owner cannot see or approve
            const otherOwnerApprove = await gw.app.inject({
                method: 'POST', url: `/happy-control/v1/workers/registrations/${enrollment.id}/approve`,
                headers: { authorization: 'Bearer owner-token-2', origin: 'https://control.example.test' },
                payload: { digest: enrollment.digest, challenge: enrollment.challenge },
            });
            expect(otherOwnerApprove.statusCode).toBe(404);

            // Wrong digest/challenge is rejected
            const badApprove = await gw.app.inject({
                method: 'POST', url: `/happy-control/v1/workers/registrations/${enrollment.id}/approve`,
                headers: ownerHeaders,
                payload: { digest: enrollment.digest, challenge: 'wrong-challenge' },
            });
            expect(badApprove.statusCode).toBe(409);
            expect(badApprove.json().error.code).toBe('APPROVAL_BINDING_MISMATCH');

            // Owner approves -> dynamic worker goes live immediately WITHOUT restart
            const approveRes = await gw.app.inject({
                method: 'POST', url: `/happy-control/v1/workers/registrations/${enrollment.id}/approve`,
                headers: ownerHeaders,
                payload: { digest: enrollment.digest, challenge: enrollment.challenge },
            });
            expect(approveRes.statusCode).toBe(200);
            expect(approveRes.json().data.state).toBe('approved');

            // Approved worker polls immediately and shows online in service-connections/options
            const livePoll = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/worker/poll', payload: beforePollBody,
                headers: signedHeaders({ id: dynWorker.id, privateKey: dynKey.privateKey }, 'worker', 'POST', '/happy-control/v1/worker/poll', beforePollBody, '', clock.now + 10),
            });
            expect(livePoll.statusCode).toBe(200);

            const opts = await gw.app.inject({
                method: 'GET', url: '/happy-control/v1/service-connections/options',
                headers: ownerHeaders,
            });
            expect(opts.statusCode).toBe(200);
            const workers = opts.json().data.workers;
            expect(workers.find((w: any) => w.id === 'worker-static')?.online).toBe(true);
            expect(workers.find((w: any) => w.id === 'worker-win-1')?.online).toBe(true);

            // Duplicate against already-approved worker is rejected
            const dupAfterProof = signWorkerRegistrationProof('owner-1', dynWorker, dynKey.privateKey, clock.now + 20);
            const dupAfter = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/workers/registrations',
                headers: ownerHeaders,
                payload: { registration: dynWorker, proof: dupAfterProof },
            });
            expect(dupAfter.statusCode).toBe(409);
            expect(dupAfter.json().error.code).toBe('WORKER_ALREADY_REGISTERED');
        } finally {
            await gw.app.close();
        }

        // Restart gateway on the same state directory -> approved dynamic worker persists
        const gw2 = setupGateway(dir, [staticWorker], clock);
        try {
            const ownerHeaders = { authorization: 'Bearer owner-token-1', origin: 'https://control.example.test' };
            const pollBody = { protocol: 1, projectScopes: 1 };
            const afterRestartPoll = await gw2.app.inject({
                method: 'POST', url: '/happy-control/v1/worker/poll', payload: pollBody,
                headers: signedHeaders({ id: dynWorker.id, privateKey: dynKey.privateKey }, 'worker', 'POST', '/happy-control/v1/worker/poll', pollBody, '', clock.now + 50),
            });
            expect(afterRestartPoll.statusCode).toBe(200);

            // Revoke dynamic worker -> immediately blocked on poll
            const listRes = await gw2.app.inject({ method: 'GET', url: '/happy-control/v1/workers/registrations', headers: ownerHeaders });
            const approvedId = listRes.json().data[0].id;
            const revokeRes = await gw2.app.inject({ method: 'DELETE', url: `/happy-control/v1/workers/registrations/${approvedId}`, headers: ownerHeaders });
            expect(revokeRes.statusCode).toBe(200);
            expect(revokeRes.json().data.state).toBe('revoked');

            const revokedPoll = await gw2.app.inject({
                method: 'POST', url: '/happy-control/v1/worker/poll', payload: pollBody,
                headers: signedHeaders({ id: dynWorker.id, privateKey: dynKey.privateKey }, 'worker', 'POST', '/happy-control/v1/worker/poll', pollBody, '', clock.now + 60),
            });
            expect(revokedPoll.statusCode).toBe(401);
        } finally {
            await gw2.app.close();
        }
    });

    it('rejects unauthorized requests, forged proofs, proof replay, duplicate static IDs, and rejected enrollments', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-worker-reg-sec-'));
        tempDirs.push(dir);
        const clock = { now: 1_750_000_000_000 };
        const staticKey = keypair();
        const goodKey = keypair();
        const wrongKey = keypair();
        const staticWorker = makeWorker('worker-static', 'machine-static', 'owner-1', staticKey.publicKey);
        const gw = setupGateway(dir, [staticWorker], clock);

        try {
            const ownerHeaders = { authorization: 'Bearer owner-token-1', origin: 'https://control.example.test' };
            const candidate = makeWorker('worker-win-2', 'machine-win-2', 'owner-1', goodKey.publicKey);

            // Unauthenticated request rejected
            const unauth = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/workers/registrations',
                headers: { origin: 'https://control.example.test' },
                payload: { registration: candidate, proof: signWorkerRegistrationProof('owner-1', candidate, goodKey.privateKey, clock.now) },
            });
            expect(unauth.statusCode).toBe(401);

            // Forged proof signed with wrong private key rejected
            const forged = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/workers/registrations',
                headers: ownerHeaders,
                payload: { registration: candidate, proof: signWorkerRegistrationProof('owner-1', candidate, wrongKey.privateKey, clock.now) },
            });
            expect(forged.statusCode).toBe(401);
            expect(forged.json().error.code).toBe('INVALID_PROOF');

            // Duplicate against static worker ID rejected
            const dupStatic = makeWorker('worker-static', 'machine-other', 'owner-1', goodKey.publicKey);
            const dupStaticRes = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/workers/registrations',
                headers: ownerHeaders,
                payload: { registration: dupStatic, proof: signWorkerRegistrationProof('owner-1', dupStatic, goodKey.privateKey, clock.now) },
            });
            expect(dupStaticRes.statusCode).toBe(409);
            expect(dupStaticRes.json().error.code).toBe('WORKER_ALREADY_REGISTERED');

            // Valid submission, replay of same proof rejected, then Owner rejects -> cannot approve afterwards
            const validProof = signWorkerRegistrationProof('owner-1', candidate, goodKey.privateKey, clock.now);
            const submitted = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/workers/registrations',
                headers: ownerHeaders,
                payload: { registration: candidate, proof: validProof },
            });
            expect(submitted.statusCode).toBe(200);
            const enrollment = submitted.json().data;

            const replay = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/workers/registrations',
                headers: ownerHeaders,
                payload: { registration: candidate, proof: validProof },
            });
            expect(replay.statusCode).toBe(409);
            expect(replay.json().error.code).toBe('PROOF_REPLAY');

            const rejected = await gw.app.inject({
                method: 'POST', url: `/happy-control/v1/workers/registrations/${enrollment.id}/reject`,
                headers: ownerHeaders,
            });
            expect(rejected.statusCode).toBe(200);
            expect(rejected.json().data.state).toBe('rejected');

            const approveAfterReject = await gw.app.inject({
                method: 'POST', url: `/happy-control/v1/workers/registrations/${enrollment.id}/approve`,
                headers: ownerHeaders,
                payload: { digest: enrollment.digest, challenge: enrollment.challenge },
            });
            expect(approveAfterReject.statusCode).toBe(409);
            expect(approveAfterReject.json().error.code).toBe('APPROVAL_REPLAY');
        } finally {
            await gw.app.close();
        }
    });

    it('replaces an approved worker permissions atomically via replacesID without stopping or auto-escalating', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-worker-reg-replace-'));
        tempDirs.push(dir);
        const clock = { now: 1_750_000_000_000 };
        const keys = keypair();
        const otherKeys = keypair();
        const base = makeWorker('worker-win-upd', 'machine-win-upd', 'owner-1', keys.publicKey, '/mnt/d/win-upd');
        base.launchOptions = { version: 1, agents: [{ agent: 'codex', models: ['gpt-6.1-sol'], permissionModes: ['default', 'safe-yolo'] }] };
        const gw = setupGateway(dir, [], clock);

        try {
            const ownerHeaders = { authorization: 'Bearer owner-token-1', origin: 'https://control.example.test' };
            const createUrl = '/happy-control/v1/workers/registrations';

            // Initial registration & approval without yolo
            const initRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: base, proof: signWorkerRegistrationProof('owner-1', base, keys.privateKey, clock.now) },
            });
            const orig = initRes.json().data;
            const origApprove = await gw.app.inject({
                method: 'POST', url: `${createUrl}/${orig.id}/approve`, headers: ownerHeaders,
                payload: { digest: orig.digest, challenge: orig.challenge },
            });
            expect(origApprove.statusCode).toBe(200);

            // Wrong key / project dir replacement must be rejected
            const wrongKeyReg: WorkerRegistration = { ...base, publicKey: otherKeys.publicKey, launchOptions: { version: 1, agents: [{ agent: 'codex', models: ['gpt-6.1-sol'], permissionModes: ['default', 'safe-yolo', 'yolo'] }] } };
            const badKeyRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: wrongKeyReg, proof: signWorkerRegistrationProof('owner-1', wrongKeyReg, otherKeys.privateKey, clock.now + 1), replacesID: orig.id },
            });
            expect(badKeyRes.statusCode).toBe(409);
            expect(badKeyRes.json().error.code).toBe('REPLACEMENT_TARGET_MISMATCH');

            const wrongDirReg = { ...base, projects: [{ id: 'proj-1', directory: '/mnt/d/other', sessionIDs: [] }] };
            const badDirRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: wrongDirReg, proof: signWorkerRegistrationProof('owner-1', wrongDirReg, keys.privateKey, clock.now + 2), replacesID: orig.id },
            });
            expect(badDirRes.statusCode).toBe(409);
            expect(badDirRes.json().error.code).toBe('REPLACEMENT_TARGET_MISMATCH');

            // Submit valid YOLO replacement
            const upgraded: WorkerRegistration = { ...base, launchOptions: { version: 1, agents: [{ agent: 'codex', models: ['gpt-6.1-sol'], permissionModes: ['default', 'safe-yolo', 'yolo'] }] } };
            const repRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: upgraded, proof: signWorkerRegistrationProof('owner-1', upgraded, keys.privateKey, clock.now + 3), replacesID: orig.id },
            });
            expect(repRes.statusCode).toBe(200);
            const rep = repRes.json().data;
            expect(rep.replacesID).toBe(orig.id);
            expect(rep.state).toBe('pending');

            // Before approval: old worker stays live and keeps polling (no downtime, no auto-escalation)
            const pollBody = { protocol: 1, projectScopes: 1 };
            const pollBefore = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/worker/poll', payload: pollBody,
                headers: signedHeaders({ id: base.id, privateKey: keys.privateKey }, 'worker', 'POST', '/happy-control/v1/worker/poll', pollBody, '', clock.now + 4),
            });
            expect(pollBefore.statusCode).toBe(200);

            // Owner approves replacement -> old revoked, new approved atomically, worker keeps polling
            const repApprove = await gw.app.inject({
                method: 'POST', url: `${createUrl}/${rep.id}/approve`, headers: ownerHeaders,
                payload: { digest: rep.digest, challenge: rep.challenge },
            });
            expect(repApprove.statusCode).toBe(200);
            expect(repApprove.json().data.state).toBe('approved');

            const listRes = await gw.app.inject({ method: 'GET', url: createUrl, headers: ownerHeaders });
            const items = listRes.json().data;
            expect(items.find((x: any) => x.id === orig.id)?.state).toBe('revoked');
            expect(items.find((x: any) => x.id === rep.id)?.state).toBe('approved');

            const pollAfter = await gw.app.inject({
                method: 'POST', url: '/happy-control/v1/worker/poll', payload: pollBody,
                headers: signedHeaders({ id: base.id, privateKey: keys.privateKey }, 'worker', 'POST', '/happy-control/v1/worker/poll', pollBody, '', clock.now + 5),
            });
            expect(pollAfter.statusCode).toBe(200);
        } finally {
            await gw.app.close();
        }
    });

    it('auto-approves only exact legacy 4-mode Codex machine upgrades with owner + Ed25519 proof and blocks every broadening or unauthorized attempt', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-worker-reg-codex-default-'));
        tempDirs.push(dir);
        const clock = { now: 1_750_000_000_000 };
        const keys = keypair();
        const otherKeys = keypair();
        const staticKeys = keypair();
        const staticWorker = makeWorker('worker-static', 'machine-static', 'owner-1', staticKeys.publicKey, '/mnt/d/static');
        staticWorker.launchOptions = {
            version: 1,
            agentSource: 'machine',
            agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo'] }],
        };
        const gw = setupGateway(dir, [staticWorker], clock);

        try {
            const ownerHeaders = { authorization: 'Bearer owner-token-1', origin: 'https://control.example.test' };
            const otherHeaders = { authorization: 'Bearer owner-token-2', origin: 'https://control.example.test' };
            const createUrl = '/happy-control/v1/workers/registrations';

            const compatRes = await gw.app.inject({ method: 'GET', url: '/happy-control/v1/compatibility' });
            expect(compatRes.statusCode).toBe(200);
            expect(compatRes.json().data.codexDefaultPermissions).toBe(1);

            // 1. Standard legacy 4-mode machine registration with explicit model restriction and independent Claude mode
            const legacy = makeWorker('worker-legacy-4', 'machine-legacy-4', 'owner-1', keys.publicKey, '/mnt/d/win-legacy');
            legacy.launchOptions = {
                version: 1,
                agentSource: 'machine',
                agents: [
                    { agent: 'codex', models: ['gpt-6.1-sol'], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo'] },
                    { agent: 'claude', modelSource: 'machine', models: [], permissionModes: ['default'] },
                ],
            };
            const initRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: legacy, proof: signWorkerRegistrationProof('owner-1', legacy, keys.privateKey, clock.now) },
            });
            const orig = initRes.json().data;
            const origApprove = await gw.app.inject({
                method: 'POST', url: `${createUrl}/${orig.id}/approve`, headers: ownerHeaders,
                payload: { digest: orig.digest, challenge: orig.challenge, agentSource: 'machine' },
            });
            expect(origApprove.statusCode).toBe(200);

            // Unauthorized owner or invalid proof must fail
            const fiveMode: WorkerRegistration = {
                ...legacy,
                launchOptions: {
                    version: 1,
                    agentSource: 'machine',
                    agents: [
                        { agent: 'codex', models: ['gpt-6.1-sol'], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo', 'yolo'] },
                        { agent: 'claude', modelSource: 'machine', models: [], permissionModes: ['default'] },
                    ],
                },
            };
            const wrongOwnerRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: otherHeaders,
                payload: { registration: fiveMode, proof: signWorkerRegistrationProof('owner-2', fiveMode, keys.privateKey, clock.now + 1), replacesID: orig.id },
            });
            expect(wrongOwnerRes.statusCode).toBe(403);

            const wrongProofRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: fiveMode, proof: signWorkerRegistrationProof('owner-1', fiveMode, otherKeys.privateKey, clock.now + 2), replacesID: orig.id },
            });
            expect(wrongProofRes.statusCode).toBe(401);

            // Broadening model allowlist or Claude permissions must stay pending
            const broadenedModel: WorkerRegistration = {
                ...legacy,
                launchOptions: {
                    version: 1,
                    agentSource: 'machine',
                    agents: [
                        { agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo', 'yolo'] },
                        { agent: 'claude', modelSource: 'machine', models: [], permissionModes: ['default'] },
                    ],
                },
            };
            const broadenModelRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: broadenedModel, proof: signWorkerRegistrationProof('owner-1', broadenedModel, keys.privateKey, clock.now + 3), replacesID: orig.id },
            });
            expect(broadenModelRes.statusCode).toBe(200);
            expect(broadenModelRes.json().data.state).toBe('pending');
            await gw.app.inject({ method: 'POST', url: `${createUrl}/${broadenModelRes.json().data.id}/reject`, headers: ownerHeaders });

            const broadenedClaude: WorkerRegistration = {
                ...legacy,
                launchOptions: {
                    version: 1,
                    agentSource: 'machine',
                    agents: [
                        { agent: 'codex', models: ['gpt-6.1-sol'], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo', 'yolo'] },
                        { agent: 'claude', modelSource: 'machine', models: [], permissionModes: ['default', 'bypassPermissions'] },
                    ],
                },
            };
            const broadenClaudeRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: broadenedClaude, proof: signWorkerRegistrationProof('owner-1', broadenedClaude, keys.privateKey, clock.now + 4), replacesID: orig.id },
            });
            expect(broadenClaudeRes.statusCode).toBe(200);
            expect(broadenClaudeRes.json().data.state).toBe('pending');
            await gw.app.inject({ method: 'POST', url: `${createUrl}/${broadenClaudeRes.json().data.id}/reject`, headers: ownerHeaders });

            // Exact 4 -> 5 Codex default upgrade auto-approves atomically and preserves model limit + Claude
            const autoRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: fiveMode, proof: signWorkerRegistrationProof('owner-1', fiveMode, keys.privateKey, clock.now + 5), replacesID: orig.id },
            });
            expect(autoRes.statusCode).toBe(200);
            const autoData = autoRes.json().data;
            expect(autoData.state).toBe('approved');
            expect(autoData.replacesID).toBe(orig.id);
            expect(autoData.registration.launchOptions.agents.find((a: any) => a.agent === 'codex')).toEqual({
                agent: 'codex', models: ['gpt-6.1-sol'], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo', 'yolo'],
            });
            expect(autoData.registration.launchOptions.agents.find((a: any) => a.agent === 'claude').permissionModes).toEqual(['default']);

            const listRes = await gw.app.inject({ method: 'GET', url: createUrl, headers: ownerHeaders });
            const records = listRes.json().data;
            expect(records.find((x: any) => x.id === orig.id)?.state).toBe('revoked');
            expect(records.find((x: any) => x.id === autoData.id)?.state).toBe('approved');

            // 2. Narrowed registration (missing safe-yolo/auto) must NOT auto-upgrade
            const narrowKeys = keypair();
            const narrow = makeWorker('worker-narrow', 'machine-narrow', 'owner-1', narrowKeys.publicKey, '/mnt/d/win-narrow');
            narrow.launchOptions = {
                version: 1,
                agentSource: 'machine',
                agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['default', 'read-only'] }],
            };
            const narrowInit = (await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: narrow, proof: signWorkerRegistrationProof('owner-1', narrow, narrowKeys.privateKey, clock.now + 6) },
            })).json().data;
            await gw.app.inject({
                method: 'POST', url: `${createUrl}/${narrowInit.id}/approve`, headers: ownerHeaders,
                payload: { digest: narrowInit.digest, challenge: narrowInit.challenge, agentSource: 'machine' },
            });
            const narrowUp: WorkerRegistration = {
                ...narrow,
                launchOptions: {
                    version: 1,
                    agentSource: 'machine',
                    agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo', 'yolo'] }],
                },
            };
            const narrowUpRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: narrowUp, proof: signWorkerRegistrationProof('owner-1', narrowUp, narrowKeys.privateKey, clock.now + 7), replacesID: narrowInit.id },
            });
            expect(narrowUpRes.statusCode).toBe(200);
            expect(narrowUpRes.json().data.state).toBe('pending');

            // 3. Revoked registration can never be resurrected via replacesID
            const revokeRes = await gw.app.inject({ method: 'DELETE', url: `${createUrl}/${autoData.id}`, headers: ownerHeaders });
            expect(revokeRes.statusCode).toBe(200);
            const resurrectRes = await gw.app.inject({
                method: 'POST', url: createUrl, headers: ownerHeaders,
                payload: { registration: fiveMode, proof: signWorkerRegistrationProof('owner-1', fiveMode, keys.privateKey, clock.now + 8), replacesID: autoData.id },
            });
            expect(resurrectRes.statusCode).toBe(409);
            expect(resurrectRes.json().error.code).toBe('REPLACEMENT_TARGET_NOT_APPROVED');
        } finally {
            await gw.app.close();
        }
    });
});
