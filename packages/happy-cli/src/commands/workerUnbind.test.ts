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

    it('revokes dynamic registration via DELETE with Origin, verifies server readback, deletes grants, and only then clears local credentials', async () => {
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
            registration: { id: 'worker-dyn-1', machineID: 'm-1' },
        }));

        let regState: 'approved' | 'revoked' = 'approved';
        let activeWorkers = [{ id: 'worker-dyn-1', machineID: 'm-1' }];
        const calls: Array<{ method: string; url: string; origin: string | null; localKeyExistedAtCall: boolean }> = [];

        const fetchMock: typeof fetch = async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            const headers = new Headers(init?.headers);
            calls.push({ method, url, origin: headers.get('origin'), localKeyExistedAtCall: existsSync(join(home, 'access.key')) });

            if (url.endsWith('/workers/registrations') && method === 'GET') {
                expect(headers.get('origin')).toBe('https://old.example');
                return Response.json({
                    ok: true,
                    data: [{ id: 'enroll-1', state: regState, registration: { id: 'worker-dyn-1', machineID: 'm-1' } }],
                });
            }
            if (url.endsWith('/workers/registrations/enroll-1') && method === 'DELETE') {
                expect(headers.get('origin')).toBe('https://old.example');
                regState = 'revoked';
                activeWorkers = [];
                return Response.json({
                    ok: true,
                    data: { id: 'enroll-1', state: 'revoked', registration: { id: 'worker-dyn-1', machineID: 'm-1' } },
                });
            }
            if (url.endsWith('/host-read/machines') && method === 'GET') {
                return Response.json({ ok: true, data: { userID: 'acct-1', workers: activeWorkers } });
            }
            if (url.endsWith('/connections') && method === 'GET') {
                return Response.json({
                    ok: true,
                    data: [
                        { id: 'grant-1', workerID: 'worker-dyn-1', state: 'approved' },
                        { id: 'grant-other', workerID: 'other-worker', state: 'approved' },
                    ],
                });
            }
            if (url.endsWith('/connections/grant-1') && method === 'DELETE') {
                return Response.json({ ok: true, data: { id: 'grant-1', state: 'revoked' } });
            }
            if (url.includes('/host-read/grants') && method === 'GET') {
                return Response.json({
                    ok: true,
                    data: { grants: [{ id: 'hr-1', workerID: 'worker-dyn-1', machineID: 'm-1', state: 'active' }] },
                });
            }
            if (url.endsWith('/host-read/grants/hr-1/revoke') && method === 'POST') {
                return Response.json({ ok: true, data: { id: 'hr-1', state: 'revoked' } });
            }
            if (url.endsWith('/v1/account/profile')) {
                return Response.json({ id: 'acct-1' });
            }
            return new Response('not found', { status: 404 });
        };

        const result = await executeWorkerUnbind({
            happyHomeDir: home,
            fetchFn: fetchMock,
            stopDaemonFn: async () => ({ attempted: true, stopped: true, detail: 'stopped' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });

        expect(result.status).toBe('confirmed');
        expect(result.controlConnection.staticWorker).toBe(false);
        expect(result.controlConnection.enrollmentRevoked).toBe('revoked');
        expect(result.controlConnection.revokedRegistrationIDs).toEqual(['enroll-1']);
        expect(result.controlConnection.grantsDeleted).toEqual(['grant-1', 'host-read:hr-1']);
        expect(result.controlConnection.localConfigCleared).toBe(true);
        expect(result.relayConnection.status).toBe('confirmed');
        expect(result.relayConnection.localCredentialsCleared).toBe(true);
        expect(existsSync(join(home, 'access.key'))).toBe(false);
        expect(existsSync(join(home, 'worker.json'))).toBe(false);
        expect(existsSync(join(home, 'enrollment.json'))).toBe(false);
        expect(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))).toEqual({ theme: 'dark' });
        // Server calls MUST happen BEFORE local credentials are deleted!
        expect(calls.every(c => c.localKeyExistedAtCall)).toBe(true);
        expect(calls.some(c => c.method === 'DELETE' && c.url === 'https://old.example/happy-control/v1/workers/registrations/enroll-1')).toBe(true);
        expect(calls.some(c => c.url.endsWith('/revoke') && c.url.includes('/workers/registrations/'))).toBe(false);
        expect(calls.some(c => c.method === 'DELETE' && c.url === 'https://old.example/happy-control/v1/connections/grant-other')).toBe(false);
        expect(result.receiptPath && existsSync(result.receiptPath)).toBe(true);
    });

    it('discovers and revokes dynamic registration even when enrollment.json is absent', async () => {
        const home = makeHome();
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok-dyn', serverUrl: 'https://old.example/home-relay' }));
        writeFileSync(join(home, 'worker.json'), JSON.stringify({
            endpoint: 'https://old.example/happy-control/v1',
            relayURL: 'https://old.example/home-relay',
            registration: { id: 'worker-dyn-2', machineID: 'm-2' },
        }));

        let regState: 'approved' | 'revoked' = 'approved';
        let activeWorkers = [{ id: 'worker-dyn-2', machineID: 'm-2' }];
        const fetchMock: typeof fetch = async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            if (url.endsWith('/workers/registrations') && method === 'GET') {
                return Response.json({
                    ok: true,
                    data: [{ id: 'enroll-discovered', state: regState, registration: { id: 'worker-dyn-2', machineID: 'm-2' } }],
                });
            }
            if (url.endsWith('/workers/registrations/enroll-discovered') && method === 'DELETE') {
                regState = 'revoked';
                activeWorkers = [];
                return Response.json({ ok: true, data: { id: 'enroll-discovered', state: 'revoked' } });
            }
            if (url.endsWith('/host-read/machines')) return Response.json({ ok: true, data: { userID: 'acct-1', workers: activeWorkers } });
            if (url.endsWith('/connections')) return Response.json({ ok: true, data: [] });
            if (url.includes('/host-read/grants')) return Response.json({ ok: true, data: { grants: [] } });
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
        expect(result.controlConnection.staticWorker).toBe(false);
        expect(result.controlConnection.enrollmentRevoked).toBe('revoked');
        expect(result.controlConnection.revokedRegistrationIDs).toEqual(['enroll-discovered']);
        expect(existsSync(join(home, 'worker.json'))).toBe(false);
    });

    it('handles static workers by confirming static_immutable, deleting Control & host-read grants, and clearing local worker config', async () => {
        const home = makeHome();
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok-static', serverUrl: 'https://old.example/home-relay' }));
        writeFileSync(join(home, 'worker.json'), JSON.stringify({
            endpoint: 'https://old.example/happy-control/v1',
            relayURL: 'https://old.example/home-relay',
            registration: { id: 'single-host-worker', machineID: 'm-static' },
        }));

        const fetchMock: typeof fetch = async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            if (url.endsWith('/workers/registrations') && method === 'GET') return Response.json({ ok: true, data: [] });
            if (url.endsWith('/host-read/machines') && method === 'GET') {
                return Response.json({ ok: true, data: { userID: 'acct-1', workers: [{ id: 'single-host-worker', machineID: 'm-static' }] } });
            }
            if (url.endsWith('/connections') && method === 'GET') {
                return Response.json({ ok: true, data: [{ id: 'grant-static', workerID: 'single-host-worker', state: 'approved' }] });
            }
            if (url.endsWith('/connections/grant-static') && method === 'DELETE') {
                return Response.json({ ok: true, data: { id: 'grant-static', state: 'revoked' } });
            }
            if (url.includes('/host-read/grants') && method === 'GET') {
                return Response.json({ ok: true, data: { grants: [] } });
            }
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
        expect(existsSync(join(home, 'access.key'))).toBe(false);
    });

    it('refuses to misreport revoked or clear local credentials when server DELETE fails (404/500) or readback remains approved', async () => {
        const home = makeHome();
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok-fail', serverUrl: 'https://old.example/home-relay' }));
        writeFileSync(join(home, 'worker.json'), JSON.stringify({
            endpoint: 'https://old.example/happy-control/v1',
            relayURL: 'https://old.example/home-relay',
            registration: { id: 'worker-fail', machineID: 'm-fail' },
        }));
        writeFileSync(join(home, 'enrollment.json'), JSON.stringify({
            id: 'enroll-fail',
            registration: { id: 'worker-fail', machineID: 'm-fail' },
        }));

        const fetchMock: typeof fetch = async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            if (url.endsWith('/workers/registrations') && method === 'GET') {
                return Response.json({
                    ok: true,
                    data: [{ id: 'enroll-fail', state: 'approved', registration: { id: 'worker-fail', machineID: 'm-fail' } }],
                });
            }
            if (url.endsWith('/workers/registrations/enroll-fail') && method === 'DELETE') {
                return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } }), { status: 404 });
            }
            if (url.endsWith('/connections') && method === 'GET') return Response.json({ ok: true, data: [] });
            if (url.includes('/host-read/grants') && method === 'GET') return Response.json({ ok: true, data: { grants: [] } });
            if (url.endsWith('/v1/account/profile')) return Response.json({ id: 'acct-1' });
            return new Response('not found', { status: 404 });
        };

        const result = await executeWorkerUnbind({
            happyHomeDir: home,
            fetchFn: fetchMock,
            stopDaemonFn: async () => ({ attempted: true, stopped: true, detail: 'stopped' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });

        expect(result.status).toBe('unconfirmed');
        expect(result.controlConnection.status).toBe('unconfirmed');
        expect(result.controlConnection.enrollmentRevoked).toBe('unconfirmed');
        expect(result.controlConnection.localConfigCleared).toBe(false);
        expect(result.relayConnection.localCredentialsCleared).toBe(false);
        // Local credentials MUST remain intact for retry when server did not confirm!
        expect(existsSync(join(home, 'access.key'))).toBe(true);
        expect(existsSync(join(home, 'worker.json'))).toBe(true);
        expect(existsSync(join(home, 'enrollment.json'))).toBe(true);
    });

    it('preserves local credentials by default when old site is unreachable, and clears them only with forceLocalClear while keeping status unconfirmed', async () => {
        const home = makeHome();
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok-offline', serverUrl: 'https://unreachable.invalid/home-relay' }));
        writeFileSync(join(home, 'worker.json'), JSON.stringify({
            endpoint: 'https://unreachable.invalid/happy-control/v1',
            relayURL: 'https://unreachable.invalid/home-relay',
            registration: { id: 'worker-offline', machineID: 'm-off' },
        }));

        const first = await executeWorkerUnbind({
            happyHomeDir: home,
            fetchFn: async () => { throw new Error('ECONNREFUSED'); },
            stopDaemonFn: async () => ({ attempted: true, stopped: true, detail: 'stopped' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });

        expect(first.status).toBe('unconfirmed');
        expect(first.controlConnection.status).toBe('unconfirmed');
        expect(first.controlConnection.enrollmentRevoked).toBe('unconfirmed');
        expect(first.controlConnection.localConfigCleared).toBe(false);
        expect(first.relayConnection.status).toBe('unconfirmed');
        expect(first.relayConnection.localCredentialsCleared).toBe(false);
        expect(first.credentialsToRotateIfOldHostUnreachable.length).toBeGreaterThanOrEqual(3);
        expect(existsSync(join(home, 'access.key'))).toBe(true);
        expect(existsSync(join(home, 'worker.json'))).toBe(true);

        const forced = await executeWorkerUnbind({
            happyHomeDir: home,
            forceLocalClear: true,
            fetchFn: async () => { throw new Error('ECONNREFUSED'); },
            stopDaemonFn: async () => ({ attempted: true, stopped: true, detail: 'stopped' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });

        expect(forced.status).toBe('unconfirmed');
        expect(forced.controlConnection.status).toBe('unconfirmed');
        expect(forced.controlConnection.enrollmentRevoked).toBe('unconfirmed');
        expect(forced.controlConnection.localConfigCleared).toBe(true);
        expect(forced.relayConnection.status).toBe('unconfirmed');
        expect(forced.relayConnection.localCredentialsCleared).toBe(true);
        expect(existsSync(join(home, 'access.key'))).toBe(false);
        expect(existsSync(join(home, 'worker.json'))).toBe(false);
    });
});
