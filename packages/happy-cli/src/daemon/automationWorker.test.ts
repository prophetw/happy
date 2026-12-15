import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { startDaemonAutomation } from './automationWorker';
import type { DaemonAutomationOptions } from './automationWorker';
import type { Machine } from '@/api/types';

const mocks = vi.hoisted(() => ({ get: vi.fn(), transport: vi.fn(), proof: vi.fn(), run: vi.fn(), keep: vi.fn(), idle: vi.fn(), wake: vi.fn() }));
vi.mock('axios', () => ({ default: { get: mocks.get } }));
vi.mock('happy-agent/automation', () => ({
    createDaemonTransport: mocks.transport,
    ProofClient: class { constructor(...args: unknown[]) { mocks.proof(...args); } },
    HTTPWorkerRunner: class { worker = {queue: { closeWriter: vi.fn() },keepPendingCreate:mocks.keep,manualSleepWorkspaceID:vi.fn(),confirmTaskIdle:mocks.idle,authorizeTaskManualWake:mocks.wake}; run(signal: AbortSignal) { mocks.run(signal); return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })); } },
}));
beforeEach(() => { vi.clearAllMocks(); mocks.get.mockResolvedValue({ data: { id: 'userA' } }); });
function setup() {
    const pair = generateKeyPairSync('ed25519');
    const options: DaemonAutomationOptions = { endpoint: 'https://control.invalid/happy-control/v1', identity: { id: 'worker', privateKey: pair.privateKey },
        registration: { id: 'worker', userID: 'userA', name: 'Fixture', publicKey: pair.publicKey.export({ format: 'pem', type: 'spki' }).toString(), machineID: 'machineA', projects: [], methods: [], protocol: 1 }, report: vi.fn() };
    const bindings = { machine: { id: 'machineA', encryptionVariant: 'dataKey', encryptionKey: new Uint8Array(32) } as Machine,
        token: 'fixture-private-bearer', serverUrl: 'https://relay.invalid', happyHomeDir: '/fixture-unused', sessions: () => [], control: async () => ({ version: 1 }) };
    return { options, bindings };
}
describe('explicit daemon worker bootstrap (no credentials/files/network)', () => {
    it('rejects mismatched machine, identity and legacy keys before profile or worker startup', async () => {
        const { options, bindings } = setup();
        await expect(startDaemonAutomation(options, { ...bindings, machine: { ...bindings.machine, id: 'other' } })).rejects.toThrow('AUTOMATION_WORKER_IDENTITY_MISMATCH');
        await expect(startDaemonAutomation(options, { ...bindings, machine: { ...bindings.machine, encryptionVariant: 'legacy' } })).rejects.toThrow('AUTOMATION_WORKER_IDENTITY_MISMATCH');
        expect(mocks.get).not.toHaveBeenCalled(); expect(mocks.run).not.toHaveBeenCalled();
    });
    it('checks actual owner identity and sanitizes profile failures without leaking bearer', async () => {
        const { options, bindings: fixture } = setup();
        const bindings = { ...fixture, reconcileStoppedSessions: vi.fn() };
        mocks.get.mockResolvedValueOnce({ data: { id: 'wrong-user' } });
        await expect(startDaemonAutomation(options, bindings)).rejects.toThrow('AUTOMATION_WORKER_OWNER_UNVERIFIED');
        mocks.get.mockRejectedValueOnce(new Error('Bearer fixture-private-bearer'));
        await expect(startDaemonAutomation(options, bindings)).rejects.toThrow('AUTOMATION_WORKER_OWNER_UNVERIFIED');
        expect(bindings.reconcileStoppedSessions).not.toHaveBeenCalled();
        expect(mocks.run).not.toHaveBeenCalled();
    });
    it('starts only the outbound runner and aborts it on stop; exposes no credential in the handle', async () => {
        const { options, bindings } = setup(); const handle = await startDaemonAutomation(options, bindings);
        expect(mocks.run).toHaveBeenCalledTimes(1); expect(mocks.transport).toHaveBeenCalledTimes(1);
        expect(mocks.get).toHaveBeenCalledWith('https://relay.invalid/v1/account/profile', expect.objectContaining({ maxRedirects: 0, timeout: 10000 }));
        expect(Object.keys(handle).sort()).toEqual(['authorizeTaskManualWake','confirmTaskIdle','keepPendingCreate','manualSleepWorkspaceID','stop']);
        await handle.keepPendingCreate({createRequestID:'original'});
        expect(mocks.keep).toHaveBeenCalledWith({createRequestID:'original'});
        await handle.stop();
    });
    it('restores only after owner verification and fences the running worker on shutdown', async () => {
        const { options, bindings } = setup();
        const start = new AbortController(), restoreSessions = vi.fn();
        const handle = await startDaemonAutomation(options, { ...bindings, startupSignal: start.signal, restoreSessions });
        expect(restoreSessions).toHaveBeenCalledOnce();
        expect(restoreSessions.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.get.mock.invocationCallOrder[0]);
        expect(restoreSessions.mock.invocationCallOrder[0]).toBeLessThan(mocks.run.mock.invocationCallOrder[0]);
        start.abort();
        expect(mocks.run.mock.calls[0][0].aborted).toBe(true);
        await handle.stop();
    });
    it('keeps reading the live daemon credentials while the signed runner stays connected to Control', async () => {
        const { options, bindings } = setup();
        const worker = await startDaemonAutomation(options, bindings);
        try {
            bindings.serverUrl = 'https://new-relay.invalid/home-relay';
            bindings.token = 'new-token';
            expect(mocks.transport.mock.calls[0][0]).toMatchObject({
                serverUrl: bindings.serverUrl, token: bindings.token,
            });
            expect(mocks.proof).toHaveBeenCalledExactlyOnceWith(options.endpoint, options.identity, 'worker', expect.any(Object));
            expect(mocks.run).toHaveBeenCalledOnce();
        } finally {
            await worker.stop();
        }
    });
});
