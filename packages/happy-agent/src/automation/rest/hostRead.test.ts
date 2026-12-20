import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { MetadataStore } from './store';
import { assertDirectory, readAccess, writeAccess } from './dotAccess';
import { createGateway } from './gateway';
import { ProofClient } from './client';
import { HTTPWorkerRunner } from './worker';
import {
    HostReadManager,
    evaluateHostReadPathPolicy,
    expandRawHostPath,
    inspectWorkerHostPath,
    pathWithinGrant,
    type HostReadInspectJob,
} from './hostRead';
import type { WorkerRegistration } from './schema';
import type { Transport } from '../relay';

function makeKeys() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return {
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        privateKey,
    };
}

const dummyTransport: Transport = {
    async machines() { return { machines: [] }; },
    async sessions() { return { sessions: [] }; },
    async messages() { return { messages: [], hasMore: false }; },
    async send() { return { messageID: 'm1', seq: 1 }; },
    async control() { return { ok: true }; },
    async decrypt() { return {}; },
} as unknown as Transport;

describe('hostRead: path policy and Control+Worker security boundaries', () => {
    const cleanups: Array<() => Promise<void> | void> = [];

    afterEach(async () => {
        while (cleanups.length) {
            const fn = cleanups.pop()!;
            try { await fn(); } catch { /* ignore cleanup error */ }
        }
    });

    function makeTempDir(prefix = 'host-read-test-') {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
        cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
        return dir;
    }

    it('enforces minimum-scope path policy and strict prefix boundaries', () => {
        const fakeHome = '/home/alice';
        expect(evaluateHostReadPathPolicy('/', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_ROOT_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy('/home', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_ROOT_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy('/tmp', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_ROOT_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy(fakeHome, { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_HOME_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy('/etc', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy('/etc/nginx', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy('/proc/1', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy('/sys/kernel', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy('/home/alice/.ssh', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy('/home/alice/.ssh/keys', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy('/home/alice/.gnupg', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' });
        expect(evaluateHostReadPathPolicy('/home/alice/.config/happy-control', { homeDir: fakeHome })).toEqual({ allowed: false, code: 'HOST_READ_SCOPE_FORBIDDEN' });

        // Specific user subdirectories are allowed when explicitly authorized
        expect(evaluateHostReadPathPolicy('/home/alice/.local/state', { homeDir: fakeHome })).toEqual({ allowed: true });
        expect(evaluateHostReadPathPolicy('/tmp/controlled-fixture', { homeDir: fakeHome })).toEqual({ allowed: true });

        // Sibling prefix bypass must NEVER succeed
        expect(pathWithinGrant('/tmp/box', '/tmp/box')).toBe(true);
        expect(pathWithinGrant('/tmp/box/sub', '/tmp/box')).toBe(true);
        expect(pathWithinGrant('/tmp/box-evil', '/tmp/box')).toBe(false);
        expect(pathWithinGrant('/tmp/box/../box-evil', '/tmp/box')).toBe(false);

        // Expansion handles ~ and rejects relative paths
        expect(expandRawHostPath('~/.local/state', fakeHome)).toBe('/home/alice/.local/state');
        expect(expandRawHostPath('~', fakeHome)).toBe(fakeHome);
        expect(() => expandRawHostPath('relative/dir', fakeHome)).toThrow();
        expect(() => expandRawHostPath('/tmp/bad\u0000path', fakeHome)).toThrow();
    });

    it('inspectWorkerHostPath rejects symlink pointing to forbidden home or /etc and nonexistent paths', () => {
        const parent = makeTempDir('host-read-inspect-');
        const fakeHome = makeTempDir('host-read-fakehome-');
        const linkToHome = join(parent, 'sneaky-home-link');
        const linkToEtc = join(parent, 'sneaky-etc-link');
        const plainFile = join(parent, 'just-a-file.txt');
        symlinkSync(fakeHome, linkToHome);
        symlinkSync('/etc', linkToEtc);
        writeFileSync(plainFile, 'abc');

        const keys = makeKeys();
        const reg: WorkerRegistration = {
            id: 'worker-insp', userID: 'user-1', name: 'M', publicKey: keys.publicKey,
            machineID: 'machine-1', projects: [], methods: [], protocol: 1,
        };
        const makeJob = (path: string): HostReadInspectJob => ({
            id: randomUUID(), workerID: reg.id, grantID: 'owner-host-read-inspect', deadline: Date.now() + 10_000,
            command: { method: 'owner.host-read-inspect', userID: reg.userID, machineID: reg.machineID, path },
        });

        expect(() => inspectWorkerHostPath(reg, makeJob(linkToHome), Date.now, { homeDir: fakeHome })).toThrow(/HOST_READ_HOME_FORBIDDEN/);
        expect(() => inspectWorkerHostPath(reg, makeJob(linkToEtc), Date.now, { homeDir: fakeHome })).toThrow(/HOST_READ_SCOPE_FORBIDDEN/);
        expect(() => inspectWorkerHostPath(reg, makeJob(join(parent, 'does-not-exist')), Date.now, { homeDir: fakeHome })).toThrow(/DIRECTORY_NOT_FOUND/);
        expect(() => inspectWorkerHostPath(reg, makeJob(plainFile), Date.now, { homeDir: fakeHome })).toThrow(/NOT_A_DIRECTORY/);
        expect(inspectWorkerHostPath(reg, makeJob(parent), Date.now, { homeDir: fakeHome })).toEqual({ canonicalDirectory: parent });
    });

    it('keeps revoked directories denied until the owner explicitly restores access', () => {
        const store = new MetadataStore(makeTempDir());
        const manager = new HostReadManager(store);
        const scope = { workspaceId: randomUUID(), dotId: randomUUID(), machineID: 'machine-a' };
        const id = randomUUID(), path = makeTempDir();
        store.set('host-read:' + id, { ...scope, id, canonicalDirectory: path, userID: 'a',
            workerID: 'worker-a', operations: ['fs.disk_usage'], state: 'approved', createdAt: 0, expiresAt: 1 });
        expect(() => manager.revokeGrant('b', id)).toThrow('NOT_FOUND');
        expect(manager.revokeGrant('a', id).state).toBe('revoked');
        expect(manager.listGrants('a')[0].state).toBe('revoked');
        const access = readAccess(store, 'a', scope);
        expect(() => assertDirectory(access, join(path, 'child'))).toThrow('DOT_DIRECTORY_DENIED');
        expect(writeAccess(store, 'a', { ...scope, revision: access.revision, roots: null }).denied).toEqual([path]);
        expect(writeAccess(store, 'a', { ...scope, revision: access.revision + 1, roots: null, restoreDirectory: path }).denied).toEqual([]);
    });

    it('enforces full Control Gateway + Outbound Signed Worker lifecycle: auth and directory access', async () => {
        const stateDir = makeTempDir('host-read-gateway-');
        const targetDir = makeTempDir('host-read-target-');

        const workerKeys = makeKeys();
        const workerReg: WorkerRegistration = {
            id: 'worker-e2e', userID: 'user-a', name: 'DevBox', publicKey: workerKeys.publicKey,
            machineID: 'machine-a', projects: [], methods: ['machines.list'], protocol: 1,
        };

        let currentNow = Date.now();
        const auditEvents: Array<Record<string, unknown>> = [];
        const origin = 'https://happy.example.test';
        const gw = createGateway({
            directory: stateDir,
            origin,
            clients: [],
            workers: [workerReg],
            now: () => currentNow,
            verifyOwner: async auth => {
                if (auth === 'Bearer owner-a') return 'user-a';
                if (auth === 'Bearer owner-b') return 'user-b';
                throw new Error('unauthorized');
            },
            audit: event => auditEvents.push(event),
        });
        const address = await gw.app.listen({ host: '127.0.0.1', port: 0 });
        cleanups.push(() => gw.app.close());

        const workerClient = new ProofClient(`${address}/happy-control/v1`, {
            id: workerReg.id, privateKey: workerKeys.privateKey,
        }, 'worker', { allowLoopback: true, now: () => currentNow });
        const runner = new HTTPWorkerRunner(workerClient, workerReg, dummyTransport, makeTempDir('worker-dir-'), () => currentNow);
        const controller = new AbortController();
        const runnerPromise = runner.run(controller.signal, 30, () => {});
        cleanups.push(async () => { controller.abort(); await runnerPromise; });

        const ownerReq = async (token: string, method: 'GET' | 'POST', route: string, body?: unknown, customOrigin: string | null = origin) => {
            const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
            if (customOrigin) headers.Origin = customOrigin;
            if (body !== undefined) headers['Content-Type'] = 'application/json';
            const res = await fetch(`${address}/happy-control/v1${route}`, {
                method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            });
            return { status: res.status, json: await res.json() as any };
        };

        // Wait for worker poll to register hostRead capability
        for (let i = 0; i < 40; i++) {
            const m = await ownerReq('owner-a', 'GET', '/host-read/machines');
            if (m.json.data?.workers?.[0]?.online && m.json.data?.workers?.[0]?.hostReadSupported) break;
            await new Promise(r => setTimeout(r, 30));
        }

        // 1. Service token CANNOT impersonate Owner; missing Origin rejected
        const forgedSvc = await ownerReq('hsvc1.fakegrant.' + 'A'.repeat(43), 'GET', '/host-read/machines');
        expect(forgedSvc.status).toBe(401);
        const noOrigin = await ownerReq('owner-a', 'GET', '/host-read/machines', undefined, null);
        expect(noOrigin.status).toBe(403);


        for (const route of ['investigate', 'scans', 'inspect-path', 'grants']) {
            expect((await ownerReq('owner-a', 'POST', '/host-read/' + route, {})).status).toBe(404);
        }
        const scope = { workspaceId: randomUUID(), dotId: randomUUID(), machineID: workerReg.machineID };
        const set = (token: string, revision: number) => ownerReq(token, 'POST', '/dot-access', { ...scope, roots: [targetDir], revision });
        expect((await set('owner-b', 0)).status).toBe(403);
        const saved = await set('owner-a', 0);
        expect(saved.json.data.roots).toEqual([targetDir]);
        expect((await set('owner-a', 0)).status).toBe(409);
    });

    it('intersects Control and Worker launchOptions on unbound directory task-options without widening or blocking other executors', async () => {
        const makeCatalogTransport = () => ({
            async machines() { return [{ id: 'machine-a', active: true }]; },
            async rpc(_machine: unknown, payload: { operation: string }) {
                if (payload.operation === 'capabilities') {
                    return { version: 1, operations: ['create', 'request', 'status', 'cancel', 'options'] };
                }
                if (payload.operation === 'options') {
                    return {
                        version: 1,
                        defaultAgent: 'agy',
                        agents: [
                            {
                                agent: 'codex', models: ['gpt-6.3-astra'], permissionModes: ['safe-yolo', 'read-only', 'yolo'],
                                efforts: ['medium', 'high'], defaultModel: 'gpt-6.3-astra', defaultPermissionMode: 'yolo', defaultEffort: 'high',
                            },
                            {
                                agent: 'agy', models: ['gemini-helium-high'], permissionModes: ['default', 'bypassPermissions'],
                                efforts: ['high'], defaultModel: 'gemini-helium-high', defaultPermissionMode: 'default', defaultEffort: 'high',
                            },
                        ],
                    };
                }
                throw new Error('unexpected rpc');
            },
            // Omit dispatchModels to simulate no account visibility override (no OPTION_DENIED).
        }) as unknown as Transport;

        const runScenario = async (opts: {
            workerPolicy: NonNullable<WorkerRegistration['launchOptions']>;
            hostPolicy: NonNullable<WorkerRegistration['launchOptions']>;
            methods?: string[];
            restrictDir?: string;
            targetDir?: string;
            omitHostLaunchOptions?: boolean;
            tamperDigest?: boolean;
        }) => {
            const stateDir = makeTempDir('host-read-policy-state-');
            const targetDir = opts.targetDir ?? makeTempDir('host-read-policy-target-');
            const workerKeys = makeKeys();
            const methods = opts.methods ?? ['machines.list', 'sessions.list', 'tasks.create', 'requests.get', 'sessions.send', 'sessions.status', 'sessions.logs', 'sessions.result', 'sessions.cancel', 'options.list'];
            const workerReg: WorkerRegistration = {
                id: 'worker-policy', userID: 'user-a', name: '4090Wsl2', publicKey: workerKeys.publicKey,
                machineID: 'machine-a', projects: [], methods, protocol: 1, launchOptions: opts.workerPolicy,
            };
            const hostWorkerReg: WorkerRegistration = { ...workerReg, launchOptions: opts.hostPolicy };
            const origin = 'https://happy.example.test';
            const gw = createGateway({
                directory: stateDir,
                origin,
                clients: [],
                workers: [hostWorkerReg],
                serviceTokenMcp: true,
                serviceTokens: { maxGrantMs: 60_000, clients: [{ id: 'svc-a', userID: 'user-a', name: 'Svc', generation: 'gen-1' }] },
                verifyOwner: async auth => {
                    if (auth === 'Bearer owner-a') return 'user-a';
                    throw new Error('unauthorized');
                },
                audit: () => {},
            });
            const address = await gw.app.listen({ host: '127.0.0.1', port: 0 });
            cleanups.push(() => gw.app.close());

            const baseClient = new ProofClient(`${address}/happy-control/v1`, {
                id: workerReg.id, privateKey: workerKeys.privateKey,
            }, 'worker', { allowLoopback: true });
            const workerClient = opts.omitHostLaunchOptions || opts.tamperDigest
                ? ({
                    async request(method: string, route: string, body?: unknown) {
                        const res = await baseClient.request(method as 'GET' | 'POST', route, body) as Record<string, unknown>;
                        if (route === '/worker/host-read/check' && res.ok) {
                            if (opts.omitHostLaunchOptions) {
                                const copy = { ...res };
                                delete copy.launchOptions;
                                return copy;
                            }
                            if (opts.tamperDigest) {
                                return { ...res, launchOptions: { version: 1, agents: [{ agent: 'codex', models: [], permissionModes: ['read-only'] }] } };
                            }
                        }
                        return res;
                    },
                } as unknown as ProofClient)
                : baseClient;

            const runner = new HTTPWorkerRunner(workerClient, workerReg, makeCatalogTransport(), makeTempDir('worker-policy-dir-'));
            const controller = new AbortController();
            const runnerPromise = runner.run(controller.signal, 25, () => {});
            cleanups.push(async () => { controller.abort(); await runnerPromise; });

            const ownerReq = async (method: 'GET' | 'POST', route: string, body?: unknown) => {
                const res = await fetch(`${address}/happy-control/v1${route}`, {
                    method,
                    headers: { Authorization: 'Bearer owner-a', Origin: origin, 'Content-Type': 'application/json' },
                    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                });
                return { status: res.status, json: await res.json() as any };
            };

            for (let i = 0; i < 40; i++) {
                const m = await ownerReq('GET', '/host-read/machines?workspaceId=' + randomUUID() + '&dotId=' + randomUUID());
                if (m.json.data?.workers?.[0]?.online && m.json.data?.workers?.[0]?.ownerPaths) break;
                await new Promise(r => setTimeout(r, 25));
            }
            const scope = { workspaceId: randomUUID(), dotId: randomUUID() };
            if (opts.restrictDir) {
                const saved = await ownerReq('POST', '/dot-access', { ...scope, machineID: workerReg.machineID, roots: [opts.restrictDir], revision: 0 });
                expect(saved.status).toBe(200);
            }
            const res = await ownerReq('POST', '/dot-projects/task-options', {
                ...scope, machineID: workerReg.machineID, workerID: workerReg.id, directory: targetDir,
            });
            return { res, grants: gw.store.list('dot-grant:'), targetDir };
        };

        // 1. Original 4090 diff: Worker has agy [default, bypassPermissions], Control has agy [bypassPermissions]
        const original = await runScenario({
            workerPolicy: { version: 1, agents: [
                { agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['safe-yolo', 'read-only', 'yolo'] },
                { agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['default', 'bypassPermissions'] },
            ] },
            hostPolicy: { version: 1, agents: [
                { agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['safe-yolo', 'read-only', 'yolo'] },
                { agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['bypassPermissions'] },
            ] },
        });
        expect(original.res.status, JSON.stringify(original.res.json)).toBe(200);
        expect(original.grants).toEqual([]);
        const agy = original.res.json.data.catalog.agents.find((a: any) => a.agent === 'agy');
        expect(agy.permissionModes).toEqual(['bypassPermissions']);
        expect(original.res.json.data.catalog.agents.map((a: any) => a.agent)).toEqual(['codex', 'agy']);

        // 2. Single executor disjoint permissionModes: agy dropped, codex unaffected, defaultAgent falls back to codex
        const partial = await runScenario({
            workerPolicy: { version: 1, agents: [
                { agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['read-only'] },
                { agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['default'] },
            ] },
            hostPolicy: { version: 1, agents: [
                { agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['read-only'] },
                { agent: 'agy', modelSource: 'machine', models: [], permissionModes: ['bypassPermissions'] },
            ] },
        });
        expect(partial.res.status, JSON.stringify(partial.res.json)).toBe(200);
        expect(partial.res.json.data.catalog.defaultAgent).toBe('codex');
        expect(partial.res.json.data.catalog.agents.map((a: any) => a.agent)).toEqual(['codex']);

        // 3. No common executors -> LAUNCH_POLICY_NO_INTERSECTION
        const disjoint = await runScenario({
            workerPolicy: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['read-only'] }] },
            hostPolicy: { version: 1, agents: [{ agent: 'claude', modelSource: 'machine', models: [], permissionModes: ['default'] }] },
        });
        expect(disjoint.res.status).toBe(403);
        expect(disjoint.res.json.error.code).toBe('LAUNCH_POLICY_NO_INTERSECTION');

        // 4. Tampered policy digest -> LAUNCH_POLICY_MISMATCH
        const tampered = await runScenario({
            workerPolicy: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['read-only'] }] },
            hostPolicy: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['read-only'] }] },
            tamperDigest: true,
        });
        expect(tampered.res.status).toBe(403);
        expect(tampered.res.json.error.code).toBe('LAUNCH_POLICY_MISMATCH');

        // 5. Real directory restriction still enforced
        const allowedRoot = makeTempDir('host-read-allowed-root-');
        const deniedDir = makeTempDir('host-read-denied-dir-');
        const restricted = await runScenario({
            workerPolicy: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['read-only'] }] },
            hostPolicy: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['read-only'] }] },
            restrictDir: allowedRoot,
            targetDir: deniedDir,
        });
        expect(restricted.res.status).toBe(403);
        expect(restricted.res.json.error.code).toBe('DOT_DIRECTORY_DENIED');

        // 6. Older Control omitting launchOptions keeps legacy SCOPE_DENIED contract
        const legacy = await runScenario({
            workerPolicy: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['read-only'] }] },
            hostPolicy: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['yolo'] }] },
            omitHostLaunchOptions: true,
        });
        expect(legacy.res.status).toBe(403);
        expect(legacy.res.json.error.code).toBe('SCOPE_DENIED');

        // 7. Missing requiredMethods -> DOT_PROJECT_METHODS_UNAVAILABLE
        const missingMethods = await runScenario({
            workerPolicy: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['read-only'] }] },
            hostPolicy: { version: 1, agents: [{ agent: 'codex', modelSource: 'machine', models: [], permissionModes: ['read-only'] }] },
            methods: ['machines.list'],
        });
        expect(missingMethods.res.status).toBe(403);
        expect(missingMethods.res.json.error.code).toBe('DOT_PROJECT_METHODS_UNAVAILABLE');
    });
});
