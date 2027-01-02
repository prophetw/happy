import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const mocks = vi.hoisted(() => ({
    getExistingAutomationMachine: vi.fn(),
    getOrCreateMachine: vi.fn(),
}));

vi.mock('../api/api', () => ({
    ApiClient: {
        create: vi.fn(async () => ({
            getExistingAutomationMachine: mocks.getExistingAutomationMachine,
            getOrCreateMachine: mocks.getOrCreateMachine,
        })),
    },
}));

vi.mock('./run', () => ({
    initialMachineMetadata: { host: 'fixture-host', platform: 'win32', happyCliVersion: '0.0.0-test', happyHomeDir: '/tmp/unused', homeDir: '/tmp/unused' },
}));

describe('registerSingleHostWorker fail-closed Relay serverUrl persistence', () => {
    const dirs: string[] = [];
    const savedHome = process.env.HAPPY_HOME_DIR;
    const savedServer = process.env.HAPPY_SERVER_URL;

    beforeEach(() => {
        vi.resetModules();
    });

    afterEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
        if (savedHome === undefined) delete process.env.HAPPY_HOME_DIR;
        else process.env.HAPPY_HOME_DIR = savedHome;
        if (savedServer === undefined) delete process.env.HAPPY_SERVER_URL;
        else process.env.HAPPY_SERVER_URL = savedServer;
    });

    function makeHome() {
        const dir = mkdtempSync(join(tmpdir(), 'happy-single-host-relay-'));
        dirs.push(dir);
        return dir;
    }

    it('writes serverUrl into both access.key and settings.json on fresh registration', async () => {
        const home = makeHome();
        const contentPublicKey = randomBytes(32);
        const machineKey = randomBytes(32);
        mocks.getExistingAutomationMachine.mockResolvedValue({ id: 'machine-1' });

        const { registerSingleHostWorker } = await import('./automationMain');
        await registerSingleHostWorker({
            relayURL: 'https://relay.example.invalid:7100/home-relay/',
            happyHomeDirectory: home,
            token: 'fixture-token-1',
            contentPublicKey,
            machineId: 'machine-1',
            machineKey,
        });

        const access = JSON.parse(readFileSync(join(home, 'access.key'), 'utf8'));
        const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));
        expect(access.serverUrl).toBe('https://relay.example.invalid:7100/home-relay');
        expect(settings.serverUrl).toBe('https://relay.example.invalid:7100/home-relay');
        expect(settings.machineId).toBe('machine-1');
    });

    it('backfills missing serverUrl on legacy matching credentials without replacing identity', async () => {
        const home = makeHome();
        const contentPublicKey = randomBytes(32);
        const machineKey = randomBytes(32);
        writeFileSync(join(home, 'access.key'), JSON.stringify({
            token: 'fixture-token-legacy',
            encryption: {
                publicKey: contentPublicKey.toString('base64'),
                machineKey: machineKey.toString('base64'),
            },
        }, null, 2));
        writeFileSync(join(home, 'settings.json'), JSON.stringify({
            schemaVersion: 2,
            onboardingCompleted: false,
            machineId: 'machine-legacy',
        }, null, 2));
        mocks.getExistingAutomationMachine.mockResolvedValue({ id: 'machine-legacy' });

        const { registerSingleHostWorker } = await import('./automationMain');
        await registerSingleHostWorker({
            relayURL: 'https://relay.example.invalid:7100/home-relay',
            happyHomeDirectory: home,
            token: 'fixture-token-legacy',
            contentPublicKey,
            machineId: 'machine-legacy',
            machineKey,
        });

        const access = JSON.parse(readFileSync(join(home, 'access.key'), 'utf8'));
        const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));
        expect(access.serverUrl).toBe('https://relay.example.invalid:7100/home-relay');
        expect(settings.serverUrl).toBe('https://relay.example.invalid:7100/home-relay');
    });

    it('fails closed when existing access.key or settings.json is bound to a different Relay URL', async () => {
        const home1 = makeHome();
        const contentPublicKey = randomBytes(32);
        const machineKey = randomBytes(32);
        writeFileSync(join(home1, 'access.key'), JSON.stringify({
            token: 'fixture-token-a',
            serverUrl: 'https://other-relay.example.invalid/home-relay',
            encryption: {
                publicKey: contentPublicKey.toString('base64'),
                machineKey: machineKey.toString('base64'),
            },
        }, null, 2));

        const { registerSingleHostWorker: register1 } = await import('./automationMain');
        await expect(register1({
            relayURL: 'https://relay.example.invalid:7100/home-relay',
            happyHomeDirectory: home1,
            token: 'fixture-token-a',
            contentPublicKey,
            machineId: 'machine-a',
            machineKey,
        })).rejects.toThrow('SINGLE_HOST_WORKER_RELAY_CHANGED');
        expect(mocks.getExistingAutomationMachine).not.toHaveBeenCalled();

        vi.resetModules();
        const home2 = makeHome();
        writeFileSync(join(home2, 'settings.json'), JSON.stringify({
            schemaVersion: 2,
            onboardingCompleted: false,
            machineId: 'machine-b',
            serverUrl: 'https://other-relay.example.invalid/home-relay',
        }, null, 2));

        const { registerSingleHostWorker: register2 } = await import('./automationMain');
        await expect(register2({
            relayURL: 'https://relay.example.invalid:7100/home-relay',
            happyHomeDirectory: home2,
            token: 'fixture-token-b',
            contentPublicKey,
            machineId: 'machine-b',
            machineKey,
        })).rejects.toThrow('SINGLE_HOST_WORKER_RELAY_CHANGED');
        expect(mocks.getExistingAutomationMachine).not.toHaveBeenCalled();
    });

    it('forwards startup AbortSignal to getExistingAutomationMachine and stops cleanly if aborted without calling getOrCreateMachine', async () => {
        const home = makeHome();
        const contentPublicKey = randomBytes(32);
        const machineKey = randomBytes(32);
        const controller = new AbortController();
        mocks.getExistingAutomationMachine.mockResolvedValueOnce({ id: 'machine-signal' });

        const { registerSingleHostWorker } = await import('./automationMain');
        await registerSingleHostWorker({
            relayURL: 'https://relay.example.invalid:7100/home-relay',
            happyHomeDirectory: home,
            token: 'fixture-token-signal',
            contentPublicKey,
            machineId: 'machine-signal',
            machineKey,
            signal: controller.signal,
        });
        expect(mocks.getExistingAutomationMachine).toHaveBeenCalledWith('machine-signal', controller.signal);
        expect(mocks.getOrCreateMachine).not.toHaveBeenCalled();

        // When aborted while waiting on Relay, must rethrow without invoking getOrCreateMachine
        mocks.getExistingAutomationMachine.mockImplementationOnce(async () => {
            controller.abort();
            throw new Error('AUTOMATION_EXISTING_MACHINE_UNVERIFIED');
        });
        await expect(registerSingleHostWorker({
            relayURL: 'https://relay.example.invalid:7100/home-relay',
            happyHomeDirectory: home,
            token: 'fixture-token-signal',
            contentPublicKey,
            machineId: 'machine-signal',
            machineKey,
            signal: controller.signal,
        })).rejects.toThrow('AUTOMATION_EXISTING_MACHINE_UNVERIFIED');
        expect(mocks.getOrCreateMachine).not.toHaveBeenCalled();
    });
});
