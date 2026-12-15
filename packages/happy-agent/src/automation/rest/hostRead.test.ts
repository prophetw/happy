import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createGateway } from './gateway';
import { ProofClient } from './client';
import { HTTPWorkerRunner } from './worker';
import {
    evaluateHostReadPathPolicy,
    expandRawHostPath,
    inspectWorkerHostPath,
    pathWithinGrant,
    scanWorkerDiskUsage,
    type HostReadInspectJob,
    type HostReadScanJob,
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

describe('hostRead: path policy, metadata-only scanner, and Control+Worker security boundaries', () => {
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

    it('scans controlled directory accurately with custom prefixes, hardlink dedup, symlinks, unreadable subdirs, and bounded truncation', async () => {
        const root = makeTempDir();
        const outside = makeTempDir('host-read-outside-');
        writeFileSync(join(outside, 'secret-big.bin'), Buffer.alloc(256 * 1024, 0x41));

        // Custom prefixes (NOT happy-/testloop-!)
        const alphaDir = join(root, 'custom-alpha');
        const betaDir = join(root, 'zebra-logs');
        const unreadableDir = join(root, 'locked-vault');
        mkdirSync(alphaDir);
        mkdirSync(betaDir);
        mkdirSync(unreadableDir);

        // Create files of known sizes
        const fileA = join(alphaDir, 'data.bin');
        writeFileSync(fileA, Buffer.alloc(64 * 1024, 0x61));
        // Hardlink of fileA inside alphaDir: must NOT be double-counted!
        linkSync(fileA, join(alphaDir, 'data-hardlink.bin'));
        writeFileSync(join(betaDir, 'app.log'), Buffer.alloc(16 * 1024, 0x62));
        writeFileSync(join(root, 'root-note.txt'), Buffer.alloc(2048, 0x63));
        // Unreadable subdirectory with a file inside
        writeFileSync(join(unreadableDir, 'hidden.bin'), Buffer.alloc(4096, 0x64));
        chmodSync(unreadableDir, 0o000);
        cleanups.push(() => { try { chmodSync(unreadableDir, 0o700); } catch { /* ignore */ } });

        // Symlink pointing outside the granted directory must NOT be followed
        symlinkSync(outside, join(root, 'escape-link'));
        symlinkSync(join(outside, 'secret-big.bin'), join(alphaDir, 'secret-file-link'));

        const keys = makeKeys();
        const reg: WorkerRegistration = {
            id: 'worker-1', userID: 'user-1', name: 'Test Machine', publicKey: keys.publicKey,
            machineID: 'machine-1', projects: [], methods: [], protocol: 1,
        };
        const job: HostReadScanJob = {
            id: randomUUID(), workerID: reg.id, grantID: randomUUID(), deadline: Date.now() + 30_000,
            command: {
                method: 'owner.host-read-scan', scanID: randomUUID(), userID: reg.userID,
                workspaceId: randomUUID(), dotId: randomUUID(), machineID: reg.machineID,
                grantID: randomUUID(), grantDirectory: root, grantExpiresAt: Date.now() + 60_000,
                directory: root, operation: 'fs.disk_usage', topN: 20, maxDepth: 12, maxEntries: 10000, maxDurationMs: 10_000,
            },
        };

        const { data, cancelled } = await scanWorkerDiskUsage(reg, job, { homeDir: '/nonexistent-home-for-test' });
        expect(cancelled).toBe(false);
        expect(data.canonicalDirectory).toBe(root);
        expect(data.oneFileSystem).toBe(true);
        // Reclaimable is explicitly separated from occupied space
        expect(data.reclaimableBytes).toBeNull();
        expect(data.reclaimableStatus).toBe('not_verified');
        expect(data.reclaimableNote).toContain('未清理任何数据');

        // Symlinks skipped and outside 256 KiB secret NEVER counted
        expect(data.skippedSymlinks).toBe(2);
        expect(data.totalApparentBytes).toBe(64 * 1024 + 16 * 1024 + 2048);

        // Partial unreadable dir does NOT block the rest of the scan
        expect(data.unreadableCount).toBe(1);
        expect(data.unreadablePaths).toContain('locked-vault');

        // Ranking includes arbitrary custom prefixes ordered descending by allocatedBytes
        const names = data.topEntries.map(e => e.name);
        expect(names[0]).toBe('custom-alpha');
        expect(names[1]).toBe('zebra-logs');
        expect(names).toContain('root-note.txt');
        expect(names).toContain('locked-vault');
        const alpha = data.topEntries.find(e => e.name === 'custom-alpha')!;
        expect(alpha.apparentBytes).toBe(64 * 1024); // hardlink deduplicated!
        expect(alpha.fileCount).toBe(2);
        const locked = data.topEntries.find(e => e.name === 'locked-vault')!;
        expect(locked.partial).toBe(true);
        expect(locked.unreadableCount).toBe(1);

        // Bounded maxEntries truncation works cleanly
        const boundedJob: HostReadScanJob = {
            ...job,
            command: { ...job.command, maxEntries: 2 },
        };
        const bounded = await scanWorkerDiskUsage(reg, boundedJob, { homeDir: '/nonexistent-home-for-test' });
        expect(bounded.data.truncated).toBe(true);
        expect(bounded.data.truncationReason).toBe('max_entries');
    });

    it('detects TOCTOU concurrent directory replacement with a symlink during scan', async () => {
        const parent = makeTempDir('host-read-toctou-');
        const target = join(parent, 'target');
        const moved = join(parent, 'moved-away');
        const outside = makeTempDir('host-read-toctou-outside-');
        mkdirSync(join(target, 'sub'), { recursive: true });
        writeFileSync(join(target, 'sub', 'a.txt'), 'hello');
        writeFileSync(join(outside, 'secret.txt'), 'secret-data');

        const keys = makeKeys();
        const reg: WorkerRegistration = {
            id: 'worker-toctou', userID: 'user-1', name: 'Test Machine', publicKey: keys.publicKey,
            machineID: 'machine-1', projects: [], methods: [], protocol: 1,
        };
        const job: HostReadScanJob = {
            id: randomUUID(), workerID: reg.id, grantID: randomUUID(), deadline: Date.now() + 30_000,
            command: {
                method: 'owner.host-read-scan', scanID: randomUUID(), userID: reg.userID,
                workspaceId: randomUUID(), dotId: randomUUID(), machineID: reg.machineID,
                grantID: randomUUID(), grantDirectory: parent, grantExpiresAt: Date.now() + 60_000,
                directory: target, operation: 'fs.disk_usage', topN: 10, maxDepth: 5, maxEntries: 1000, maxDurationMs: 10_000,
            },
        };

        let swapped = false;
        await expect(scanWorkerDiskUsage(reg, job, {
            homeDir: '/nonexistent-home',
            batchSize: 1,
            onDirectoryVisited: dir => {
                if (dir === target && !swapped) {
                    swapped = true;
                    renameSync(target, moved);
                    symlinkSync(outside, target);
                }
            },
        })).rejects.toMatchObject({ code: 'HOST_READ_PATH_CHANGED' });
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

    it('enforces full Control Gateway + Outbound Signed Worker lifecycle: auth, isolation, reuse, revoke, expiry, cancel, and audit', async () => {
        const stateDir = makeTempDir('host-read-gateway-');
        const targetDir = makeTempDir('host-read-target-');
        const subDir = join(targetDir, 'sub-app');
        const siblingDir = makeTempDir('host-read-sibling-');
        mkdirSync(subDir);
        writeFileSync(join(subDir, 'payload.bin'), Buffer.alloc(12 * 1024, 0x7a));
        writeFileSync(join(targetDir, 'other-prefix.dat'), Buffer.alloc(4 * 1024, 0x79));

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

        // 2. Inspect path canonicalizes target directory
        const inspected = await ownerReq('owner-a', 'POST', '/host-read/inspect-path', {
            workerID: workerReg.id, machineID: workerReg.machineID, path: targetDir,
        });
        expect(inspected.status).toBe(200);
        expect(inspected.json.data.canonicalDirectory).toBe(targetDir);

        // 3. Create scoped grant bound to workspaceA + dotA
        const workspaceId = randomUUID();
        const dotA = randomUUID();
        const dotB = randomUUID();
        // Default owner access is independent of the project's catalog and of legacy grants.
        const identity = { workspaceId, dotId: dotB, machineID: workerReg.machineID };
        const scan = (path: string, token = 'owner-a', dotId = dotB) => ownerReq(token, 'POST', '/host-read/investigate',
            { ...identity, dotId, workerID: workerReg.id, path });
        const set = (roots: string[] | null, revision: number, token = 'owner-a') =>
            ownerReq(token, 'POST', '/dot-access', { ...identity, roots, revision });
        const direct = await scan(targetDir);
        expect(direct.status, JSON.stringify(direct.json)).toBe(200);
        expect(direct.json.data.result.topEntries[0].name).toBe('sub-app');
        expect((await scan(targetDir, 'owner-b')).status).toBe(403);
        expect((await set([targetDir], 0, 'owner-b')).status).toBe(403);
        expect((await set([targetDir, siblingDir], 0)).status).toBe(200);
        expect((await scan(siblingDir)).status).toBe(200);
        expect((await set([targetDir], 1)).status).toBe(200);
        expect((await set(null, 1)).status).toBe(409);
        expect((await scan(subDir)).status).toBe(200);
        expect((await scan(siblingDir)).json.error.code).toBe('DOT_DIRECTORY_DENIED');
        expect((await scan(siblingDir, 'owner-a', dotA)).status).toBe(200);
        symlinkSync(siblingDir, join(targetDir, 'escape'));
        expect((await scan(join(targetDir, 'escape'))).status).toBe(403);
        expect((await scan(targetDir + '/../' + siblingDir.split('/').at(-1))).status).toBe(403);
        expect((await set([join(targetDir, 'escape')], 2)).status).toBe(403);
        expect((await set([], 2)).status).toBe(200);
        expect((await scan(subDir)).status).toBe(403);
        expect((await set(null, 3)).status).toBe(200);
        expect((await scan(siblingDir)).status).toBe(200);
        const reqId = randomUUID();
        const created = await ownerReq('owner-a', 'POST', '/host-read/grants', {
            workspaceId, dotId: dotA, workerID: workerReg.id, machineID: workerReg.machineID,
            directory: targetDir, operations: ['fs.disk_usage'], expiresInMs: 60_000, requestId: reqId,
        });
        expect(created.status).toBe(200);
        const grantID = created.json.data.id as string;
        expect(created.json.data.state).toBe('active');

        // Idempotent replay with same requestId returns same grant; conflicting directory fails 409
        const replayed = await ownerReq('owner-a', 'POST', '/host-read/grants', {
            workspaceId, dotId: dotA, workerID: workerReg.id, machineID: workerReg.machineID,
            directory: targetDir, operations: ['fs.disk_usage'], expiresInMs: 60_000, requestId: reqId,
        });
        expect(replayed.status).toBe(200);
        expect(replayed.json.data.id).toBe(grantID);
        const conflict = await ownerReq('owner-a', 'POST', '/host-read/grants', {
            workspaceId, dotId: dotA, workerID: workerReg.id, machineID: workerReg.machineID,
            directory: subDir, operations: ['fs.disk_usage'], expiresInMs: 60_000, requestId: reqId,
        });
        expect(conflict.status).toBe(409);

        // 4. Cross-user, cross-Dot, and out-of-scope directory attempts all denied
        const crossUserList = await ownerReq('owner-b', 'GET', '/host-read/grants');
        expect(crossUserList.status).toBe(200);
        expect(crossUserList.json.data.grants).toEqual([]);

        const crossUserRevoke = await ownerReq('owner-b', 'POST', `/host-read/grants/${grantID}/revoke`, {});
        expect(crossUserRevoke.status).toBe(404);

        const crossDotScan = await ownerReq('owner-a', 'POST', '/host-read/scans', {
            workspaceId, dotId: dotB, grantID, machineID: workerReg.machineID, directory: targetDir,
        });
        expect(crossDotScan.status).toBe(403);
        expect(crossDotScan.json.error.code).toBe('SCOPE_DENIED');

        const outsideDirScan = await ownerReq('owner-a', 'POST', '/host-read/scans', {
            workspaceId, dotId: dotA, grantID, machineID: workerReg.machineID, directory: siblingDir,
        });
        expect(outsideDirScan.status).toBe(403);
        expect(outsideDirScan.json.error.code).toBe('SCOPE_DENIED');

        // 5. Authorized scan on targetDir AND subdirectory succeeds and reuses same grant
        const scan1 = await ownerReq('owner-a', 'POST', '/host-read/scans', {
            workspaceId, dotId: dotA, grantID, machineID: workerReg.machineID, directory: targetDir, waitMs: 3000,
        });
        expect(scan1.status).toBe(200);
        expect(scan1.json.data.status).toBe('completed');
        expect(scan1.json.data.result.topEntries[0].name).toBe('sub-app');
        expect(scan1.json.data.result.totalApparentBytes).toBe(16 * 1024);

        const scanSub = await ownerReq('owner-a', 'POST', '/host-read/scans', {
            workspaceId, dotId: dotA, grantID, machineID: workerReg.machineID, directory: subDir, waitMs: 3000,
        });
        expect(scanSub.status).toBe(200);
        expect(scanSub.json.data.status).toBe('completed');
        expect(scanSub.json.data.result.totalApparentBytes).toBe(12 * 1024);

        // 6. Revoke grant -> immediately blocked
        const revoked = await ownerReq('owner-a', 'POST', `/host-read/grants/${grantID}/revoke`, { workspaceId, dotId: dotA });
        expect(revoked.status).toBe(200);
        expect(revoked.json.data.state).toBe('revoked');

        const afterRevoke = await ownerReq('owner-a', 'POST', '/host-read/scans', {
            workspaceId, dotId: dotA, grantID, machineID: workerReg.machineID, directory: targetDir,
        });
        expect(afterRevoke.status).toBe(403);
        expect(afterRevoke.json.error.code).toBe('GRANT_REVOKED');

        expect((await scan(targetDir, 'owner-a', dotA)).json.error.code).toBe('DOT_DIRECTORY_DENIED');
        const oldCard = await ownerReq('owner-a', 'POST', '/host-read/grants', {
            workspaceId, dotId: dotA, workerID: workerReg.id, machineID: workerReg.machineID,
            directory: targetDir, operations: ['fs.disk_usage'], requestId: randomUUID(),
        });
        expect(oldCard.json.error.code).toBe('DOT_DIRECTORY_DENIED');
        const restored = await ownerReq('owner-a', 'POST', '/dot-access', {
            ...identity, dotId: dotA, revision: 1, roots: null, restoreDirectory: targetDir,
        });
        expect(restored.json.data.denied).toEqual([]);
        expect((await ownerReq('owner-a', 'POST', '/host-read/scans', {
            workspaceId, dotId: dotA, grantID, machineID: workerReg.machineID, directory: targetDir,
        })).json.error.code).toBe('GRANT_REVOKED');

        // 7. Expiry enforcement -> create short-TTL grant, advance clock, verify GRANT_EXPIRED
        const shortGrant = await ownerReq('owner-a', 'POST', '/host-read/grants', {
            workspaceId, dotId: dotA, workerID: workerReg.id, machineID: workerReg.machineID,
            directory: targetDir, operations: ['fs.disk_usage'], expiresInMs: 5000,
        });
        expect(shortGrant.status).toBe(200);
        const shortGrantID = shortGrant.json.data.id as string;
        currentNow += 6000;
        const afterExpiry = await ownerReq('owner-a', 'POST', '/host-read/scans', {
            workspaceId, dotId: dotA, grantID: shortGrantID, machineID: workerReg.machineID, directory: targetDir,
        });
        expect(afterExpiry.status).toBe(403);
        expect(afterExpiry.json.error.code).toBe('GRANT_EXPIRED');

        // Refresh worker heartbeat after clock jump before next online operation
        await new Promise(r => setTimeout(r, 80));

        // 8. Mid-scan cancellation and mid-scan revocation
        const cancelGrantRes = await ownerReq('owner-a', 'POST', '/host-read/grants', {
            workspaceId, dotId: dotA, workerID: workerReg.id, machineID: workerReg.machineID,
            directory: targetDir, operations: ['fs.disk_usage'], expiresInMs: 60_000,
        });
        expect(cancelGrantRes.status).toBe(200);
        const cancelGrantID = cancelGrantRes.json.data.id as string;

        const { data: cancelledData, cancelled: wasCancelled } = await scanWorkerDiskUsage(workerReg, {
            id: randomUUID(), workerID: workerReg.id, grantID: cancelGrantID, deadline: currentNow + 30_000,
            command: {
                method: 'owner.host-read-scan', scanID: randomUUID(), userID: workerReg.userID,
                workspaceId, dotId: dotA, machineID: workerReg.machineID, grantID: cancelGrantID,
                grantDirectory: targetDir, grantExpiresAt: currentNow + 60_000, directory: targetDir,
                operation: 'fs.disk_usage', topN: 10, maxDepth: 10, maxEntries: 1000, maxDurationMs: 10_000,
            },
        }, {
            now: () => currentNow,
            homeDir: '/nonexistent-home',
            batchSize: 1,
            reportProgress: async () => ({ active: false, reason: 'CANCELLED' }),
        });
        expect(wasCancelled).toBe(true);
        expect(cancelledData.truncated).toBe(true);
        expect(cancelledData.truncationReason).toBe('cancelled');

        await expect(scanWorkerDiskUsage(workerReg, {
            id: randomUUID(), workerID: workerReg.id, grantID: cancelGrantID, deadline: currentNow + 30_000,
            command: {
                method: 'owner.host-read-scan', scanID: randomUUID(), userID: workerReg.userID,
                workspaceId, dotId: dotA, machineID: workerReg.machineID, grantID: cancelGrantID,
                grantDirectory: targetDir, grantExpiresAt: currentNow + 60_000, directory: targetDir,
                operation: 'fs.disk_usage', topN: 10, maxDepth: 10, maxEntries: 1000, maxDurationMs: 10_000,
            },
        }, {
            now: () => currentNow,
            homeDir: '/nonexistent-home',
            batchSize: 1,
            reportProgress: async () => ({ active: false, reason: 'GRANT_REVOKED' }),
        })).rejects.toMatchObject({ code: 'GRANT_REVOKED' });

        // 9. Audit trail recorded grant & scan operations with workspaceId/dotId/grantID
        expect(auditEvents.some(e => e.method === '/happy-control/v1/host-read/grants' && e.grantID === grantID && e.dotId === dotA)).toBe(true);
        expect(auditEvents.some(e => e.method === '/happy-control/v1/host-read/scans' && e.grantID === grantID)).toBe(true);
        expect(auditEvents.some(e => e.method === '/happy-control/v1/host-read/grants/:id/revoke' && e.grantID === grantID)).toBe(true);
    });
});
