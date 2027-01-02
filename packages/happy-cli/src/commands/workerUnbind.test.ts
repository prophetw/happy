import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeWorkerUnbind } from './workerUnbind';

const tempDirs: string[] = [];
function makeHome() {
    const dir = mkdtempSync(join(tmpdir(), 'happy-unbind-test-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('executeWorkerUnbind (V1.0 five-layer deactivate & unbind)', () => {
    it('blocks unbind when in-flight tasks or live child processes exist without cancelInFlight', async () => {
        const home = makeHome();
        mkdirSync(join(home, 'sessions.json.processes'), { recursive: true });
        writeFileSync(join(home, 'sessions.json.processes', 'sess-1.json'), JSON.stringify({ sessionID: 'sess-1', pid: 999991 }));
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok', serverUrl: 'https://old.example/home-relay' }));

        const result = await executeWorkerUnbind({
            happyHomeDir: home,
            isPidAliveFn: pid => pid === 999991,
        });

        expect(result.status).toBe('blocked_inflight');
        expect(result.aliveChildPids).toEqual([999991]);
        expect(existsSync(join(home, 'access.key'))).toBe(true);
    });

    it('revokes dynamic enrollment, deletes Control grants, stops daemon, disables autostart, and clears both Relay & Control', async () => {
        const home = makeHome();
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok-1', serverUrl: 'https://old.example/home-relay' }));
        writeFileSync(join(home, 'settings.json'), JSON.stringify({ serverUrl: 'https://old.example/home-relay', machineId: 'm-1', theme: 'dark' }));
        writeFileSync(join(home, 'worker.json'), JSON.stringify({
            endpoint: 'https://old.example/happy-control/v1',
            relayURL: 'https://old.example/home-relay',
            registration: { id: 'worker-dyn-1', machineID: 'm-1' },
        }));
        writeFileSync(join(home, 'enrollment.json'), JSON.stringify({
            id: 'enroll-1',
            registration: { id: 'worker-dyn-1' },
        }));

        const calls: string[] = [];
        const fetchMock: typeof fetch = async (input, init) => {
            const url = String(input);
            calls.push(`${init?.method ?? 'GET'} ${url}`);
            if (url.endsWith('/workers/registrations/enroll-1/revoke')) return Response.json({ ok: true });
            if (url.endsWith('/connections')) return Response.json({ data: [{ id: 'grant-1', workerID: 'worker-dyn-1' }, { id: 'grant-other', workerID: 'other-worker' }] });
            if (url.endsWith('/connections/grant-1')) return Response.json({ ok: true });
            if (url.endsWith('/v1/account/profile')) return Response.json({ id: 'acct-1' });
            return new Response('not found', { status: 404 });
        };

        const result = await executeWorkerUnbind({
            happyHomeDir: home,
            fetchFn: fetchMock,
            stopDaemonFn: async () => ({ attempted: true, stopped: true, detail: 'stopped' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });

        expect(result.status).toBe('confirmed');
        expect(result.controlConnection.enrollmentRevoked).toBe('revoked');
        expect(result.controlConnection.grantsDeleted).toEqual(['grant-1']);
        expect(result.relayConnection.status).toBe('confirmed');
        expect(result.relayConnection.localCredentialsCleared).toBe(true);
        expect(existsSync(join(home, 'access.key'))).toBe(false);
        expect(existsSync(join(home, 'worker.json'))).toBe(false);
        expect(existsSync(join(home, 'enrollment.json'))).toBe(false);
        expect(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))).toEqual({ theme: 'dark' });
        expect(calls).toContain('POST https://old.example/happy-control/v1/workers/registrations/enroll-1/revoke');
        expect(calls).toContain('DELETE https://old.example/happy-control/v1/connections/grant-1');
        expect(calls).not.toContain('DELETE https://old.example/happy-control/v1/connections/grant-other');
        expect(result.receiptPath && existsSync(result.receiptPath)).toBe(true);
    });

    it('handles STATIC_WORKER_IMMUTABLE by deleting Control grants and clearing static worker config', async () => {
        const home = makeHome();
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok-static', serverUrl: 'https://old.example/home-relay' }));
        writeFileSync(join(home, 'worker.json'), JSON.stringify({
            endpoint: 'https://old.example/happy-control/v1',
            relayURL: 'https://old.example/home-relay',
            registration: { id: 'single-host-worker', machineID: 'm-static' },
        }));

        const fetchMock: typeof fetch = async (input, init) => {
            const url = String(input);
            if (url.endsWith('/connections')) return Response.json({ data: [{ id: 'grant-static', workerID: 'single-host-worker' }] });
            if (url.endsWith('/connections/grant-static') && init?.method === 'DELETE') return Response.json({ ok: true });
            if (url.endsWith('/v1/account/profile')) return Response.json({ id: 'acct-1' });
            return new Response('not found', { status: 404 });
        };

        const result = await executeWorkerUnbind({
            happyHomeDir: home,
            fetchFn: fetchMock,
            stopDaemonFn: async () => ({ attempted: true, stopped: true, detail: 'stopped' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });

        expect(result.status).toBe('confirmed');
        expect(result.controlConnection.staticWorker).toBe(true);
        expect(result.controlConnection.enrollmentRevoked).toBe('static_immutable');
        expect(result.controlConnection.grantsDeleted).toEqual(['grant-static']);
        expect(existsSync(join(home, 'worker.json'))).toBe(false);
    });

    it('marks unconfirmed and lists credentials to rotate when old site is unreachable, without retrying unknown tasks', async () => {
        const home = makeHome();
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok-offline', serverUrl: 'https://unreachable.invalid/home-relay' }));
        writeFileSync(join(home, 'worker.json'), JSON.stringify({
            endpoint: 'https://unreachable.invalid/happy-control/v1',
            relayURL: 'https://unreachable.invalid/home-relay',
            registration: { id: 'worker-offline', machineID: 'm-off' },
        }));

        const result = await executeWorkerUnbind({
            happyHomeDir: home,
            fetchFn: async () => { throw new Error('ECONNREFUSED'); },
            stopDaemonFn: async () => ({ attempted: true, stopped: true, detail: 'stopped' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });

        expect(result.status).toBe('unconfirmed');
        expect(result.controlConnection.status).toBe('unconfirmed');
        expect(result.relayConnection.status).toBe('unconfirmed');
        expect(result.credentialsToRotateIfOldHostUnreachable.length).toBeGreaterThanOrEqual(3);
        expect(existsSync(join(home, 'access.key'))).toBe(false);
        expect(existsSync(join(home, 'worker.json'))).toBe(false);
    });
});
