import { createHash } from 'node:crypto';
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
    it('blocks unbind when non-terminal in-flight queue tasks exist without cancelInFlight', async () => {
        const home = makeHome();
        mkdirSync(join(home, 'automation-worker'), { recursive: true });
        writeFileSync(join(home, 'automation-worker', 'queue.json'), JSON.stringify({
            tasks: [{ id: 'task-run-1', sessionID: 'sess-1', state: 'running', pid: 999991 }],
        }));
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok', serverUrl: 'https://old.example/home-relay' }));

        const result = await executeWorkerUnbind({
            happyHomeDir: home,
            isPidAliveFn: pid => pid === 999991,
        });

        expect(result.status).toBe('blocked_inflight');
        expect(result.inFlightTasks).toHaveLength(1);
        expect(result.aliveChildPids).toEqual([999991]);
        expect(existsSync(join(home, 'access.key'))).toBe(true);
    });

    it('discovers sharded sessions.json.processes (layout 2), stops live idle session during normal unbind, deactivates on Relay, clears owner.json/sleep, and supports idempotent repeat', async () => {
        const home = makeHome();
        const configDir = makeHome();
        const sid = 'cmye9hqdr000lsa07vj6ks6no';
        const shardDir = join(home, 'sessions.json.processes', createHash('sha256').update(sid).digest('hex'));
        mkdirSync(shardDir, { recursive: true });
        writeFileSync(join(shardDir, 'record.json'), JSON.stringify({
            key: `process:${Date.now()}:abc`,
            value: {
                sessionID: sid,
                process: {
                    savedAt: Date.now(),
                    metadata: { machineId: 'm-shard', hostPid: 424242, startedBy: 'daemon', startedFromDaemon: true },
                },
            },
        }));
        mkdirSync(join(home, 'sessions.json.sleep'), { recursive: true });
        writeFileSync(join(home, 'sessions.json.sleep', `${sid}.json`), JSON.stringify({ version: 1, id: sid, session: {} }));
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok-shard', serverUrl: 'https://old.example/home-relay' }));
        writeFileSync(join(home, 'settings.json'), JSON.stringify({ serverUrl: 'https://old.example/home-relay', machineId: 'm-shard', theme: 'light' }));
        writeFileSync(join(configDir, 'worker.json'), JSON.stringify({
            endpoint: 'https://old.example/happy-control/v1',
            relayURL: 'https://old.example/home-relay',
            registration: { id: 'worker-shard', machineID: 'm-shard' },
        }));
        writeFileSync(join(configDir, 'enrollment.json'), JSON.stringify({
            id: 'enroll-shard',
            registration: { id: 'worker-shard', machineID: 'm-shard' },
        }));
        writeFileSync(join(configDir, 'owner.json'), JSON.stringify({ owner: 'test' }));

        const alivePids = new Set([424242]);
        const stoppedCalls: number[] = [];
        let regState: 'approved' | 'revoked' = 'approved';
        let activeWorkers = [{ id: 'worker-shard', machineID: 'm-shard' }];
        const deactivatedHeaders: Array<{ url: string; header: string | null }> = [];

        const fetchMock: typeof fetch = async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            const headers = new Headers(init?.headers);
            if (url.endsWith(`/v1/sessions/${sid}/archive`) && method === 'POST') {
                deactivatedHeaders.push({ url, header: headers.get('X-Happy-Deactivate-Only') });
                return Response.json({ ok: true });
            }
            if (url.endsWith('/workers/registrations') && method === 'GET') {
                return Response.json({ ok: true, data: [{ id: 'enroll-shard', state: regState, registration: { id: 'worker-shard', machineID: 'm-shard' } }] });
            }
            if (url.endsWith('/workers/registrations/enroll-shard') && method === 'DELETE') {
                regState = 'revoked';
                activeWorkers = [];
                return Response.json({ ok: true, data: { id: 'enroll-shard', state: 'revoked' } });
            }
            if (url.endsWith('/host-read/machines')) return Response.json({ ok: true, data: { userID: 'acct-1', workers: activeWorkers } });
            if (url.endsWith('/connections')) return Response.json({ ok: true, data: [] });
            if (url.includes('/host-read/grants')) return Response.json({ ok: true, data: { grants: [] } });
            if (url.endsWith('/v1/account/profile')) return Response.json({ id: 'acct-1' });
            return new Response('not found', { status: 404 });
        };

        const result = await executeWorkerUnbind({
            happyHomeDir: home,
            workerConfigPath: join(configDir, 'worker.json'),
            enrollmentPath: join(configDir, 'enrollment.json'),
            fetchFn: fetchMock,
            isPidAliveFn: pid => alivePids.has(pid),
            verifySessionOwnershipFn: () => 'owned',
            stopSessionProcessFn: async proc => {
                stoppedCalls.push(proc.pid);
                alivePids.delete(proc.pid);
                return { stopped: true, method: 'test_group_stop' };
            },
            stopDaemonFn: async () => ({ attempted: true, stopped: true, detail: 'stopped' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });

        expect(result.status).toBe('confirmed');
        expect(stoppedCalls).toEqual([424242]);
        expect(result.sessionsStop.status).toBe('confirmed');
        expect(result.sessionsStop.stopped).toEqual([{ sessionID: sid, pid: 424242, method: 'test_group_stop' }]);
        expect(result.sessionsStop.deactivatedSessionIDs).toEqual([sid]);
        expect(deactivatedHeaders).toEqual([{ url: `https://old.example/home-relay/v1/sessions/${sid}/archive`, header: '1' }]);
        expect(existsSync(join(configDir, 'owner.json'))).toBe(false);
        expect(existsSync(join(home, 'sessions.json.sleep'))).toBe(false);
        expect(existsSync(join(home, 'access.key'))).toBe(false);

        // Repeat unbind is idempotent and confirms cleanly.
        const repeat = await executeWorkerUnbind({
            happyHomeDir: home,
            workerConfigPath: join(configDir, 'worker.json'),
            enrollmentPath: join(configDir, 'enrollment.json'),
            fetchFn: fetchMock,
            isPidAliveFn: pid => alivePids.has(pid),
            stopDaemonFn: async () => ({ attempted: false, stopped: true, detail: 'no daemon.state.json' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });
        expect(repeat.status).toBe('confirmed');
        expect(repeat.sessionsStop.status).toBe('skipped');
        expect(repeat.controlConnection.status).toBe('skipped');
    });

    it('never kills foreign or unverifiable PIDs, fails closed on unverifiable/stuck sessions preserving local files, and confirms on retry', async () => {
        const home = makeHome();
        const sidForeign = 'sess-foreign';
        const sidUnverifiable = 'sess-unverifiable';
        const sidStuck = 'sess-stuck';
        for (const [sid, pid] of [[sidForeign, 501001], [sidUnverifiable, 501002], [sidStuck, 501003]] as const) {
            const dir = join(home, 'sessions.json.processes', createHash('sha256').update(sid).digest('hex'));
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, 'p.json'), JSON.stringify({
                value: { sessionID: sid, process: { savedAt: Date.now(), metadata: { machineId: 'm-own', hostPid: pid } } },
            }));
        }
        writeFileSync(join(home, 'access.key'), JSON.stringify({ token: 'tok-own', serverUrl: 'https://old.example/home-relay' }));
        writeFileSync(join(home, 'worker.json'), JSON.stringify({
            endpoint: 'https://old.example/happy-control/v1',
            relayURL: 'https://old.example/home-relay',
            registration: { id: 'worker-own', machineID: 'm-own' },
        }));

        const alivePids = new Set([501001, 501002, 501003]);
        const attemptedStops: number[] = [];
        let allowStop = false;
        let unverifiableResolved = false;

        const fetchMock: typeof fetch = async (input) => {
            const url = String(input);
            if (url.endsWith('/workers/registrations')) return Response.json({ ok: true, data: [] });
            if (url.endsWith('/host-read/machines')) return Response.json({ ok: true, data: { userID: 'acct-1', workers: [] } });
            if (url.endsWith('/connections')) return Response.json({ ok: true, data: [] });
            if (url.includes('/host-read/grants')) return Response.json({ ok: true, data: { grants: [] } });
            if (url.endsWith('/v1/account/profile')) return Response.json({ id: 'acct-1' });
            return new Response('ok', { status: 200 });
        };

        const first = await executeWorkerUnbind({
            happyHomeDir: home,
            fetchFn: fetchMock,
            isPidAliveFn: pid => alivePids.has(pid),
            verifySessionOwnershipFn: proc => {
                if (proc.pid === 501001) return 'foreign';
                if (proc.pid === 501002) return unverifiableResolved ? 'owned' : 'unverifiable';
                return 'owned';
            },
            stopSessionProcessFn: async proc => {
                attemptedStops.push(proc.pid);
                if (allowStop) {
                    alivePids.delete(proc.pid);
                    return { stopped: true, method: 'retry_stop' };
                }
                return { stopped: false, method: 'retry_stop', detail: 'refused_to_exit' };
            },
            stopDaemonFn: async () => ({ attempted: true, stopped: true, detail: 'stopped' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });

        // Neither foreign nor unverifiable PID may ever be signalled!
        expect(attemptedStops).toEqual([501003]);
        expect(first.status).toBe('unconfirmed');
        expect(first.sessionsStop.status).toBe('unconfirmed');
        expect(first.sessionsStop.skippedUnowned).toEqual([{ sessionID: sidForeign, pid: 501001, reason: 'process_not_owned_by_worker' }]);
        expect(first.sessionsStop.unconfirmed).toEqual([{ sessionID: sidUnverifiable, pid: 501002, reason: 'ownership_unverifiable' }]);
        expect(first.sessionsStop.failed).toEqual([{ sessionID: sidStuck, pid: 501003, reason: 'refused_to_exit' }]);
        // Local files preserved for retry because session teardown was unconfirmed!
        expect(existsSync(join(home, 'access.key'))).toBe(true);
        expect(existsSync(join(home, 'worker.json'))).toBe(true);

        // Retry once ownership is verifiable and session exits cleanly; foreign PID remains untouched.
        allowStop = true;
        unverifiableResolved = true;
        const retry = await executeWorkerUnbind({
            happyHomeDir: home,
            fetchFn: fetchMock,
            isPidAliveFn: pid => alivePids.has(pid),
            verifySessionOwnershipFn: proc => (proc.pid === 501001 ? 'foreign' : 'owned'),
            stopSessionProcessFn: async proc => {
                attemptedStops.push(proc.pid);
                alivePids.delete(proc.pid);
                return { stopped: true, method: 'retry_stop' };
            },
            stopDaemonFn: async () => ({ attempted: true, stopped: true, detail: 'stopped' }),
            disableAutostartFn: async () => ({ attempted: true, disabled: true, detail: 'disabled' }),
        });

        expect(retry.status).toBe('confirmed');
        expect(retry.sessionsStop.status).toBe('confirmed');
        expect(alivePids.has(501001)).toBe(true); // Foreign PID still untouched!
        expect(alivePids.has(501002)).toBe(false);
        expect(alivePids.has(501003)).toBe(false);
        expect(existsSync(join(home, 'access.key'))).toBe(false);
        expect(existsSync(join(home, 'worker.json'))).toBe(false);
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
