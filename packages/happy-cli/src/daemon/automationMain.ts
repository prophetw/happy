import { realpathSync } from 'node:fs';
import { EncryptedCredentialProvider, readProductionConfig, type SecretProvider, type WorkerConfig } from 'happy-agent/automation/production';
import type { ProofIdentity } from 'happy-agent/automation';
import { inspectAutomationMetadata } from './automationMetadata';

/** Normal authenticated read-only preflight; never returns credentials or starts the daemon. */
export async function automationMetadataMain(argv: string[]) {
    if (argv.length !== 2 || argv[0] !== '--expected-relay') throw new Error('AUTOMATION_EXPECTED_RELAY_REQUIRED');
    const { configuration } = await import('../configuration');
    const { readCredentials, readSettings } = await import('../persistence');
    const result = await inspectAutomationMetadata(argv[1], { relayURL: configuration.serverUrl,
        credentials: readCredentials, settings: readSettings,
        request: async (url, authorization) => {
            const response = await fetch(url, { method: 'GET', headers: { Authorization: authorization }, redirect: 'error', signal: AbortSignal.timeout(10000) });
            if (!response.ok) throw new Error('AUTHENTICATED_METADATA_UNAVAILABLE');
            return response.json();
        } });
    return { version: 1, ok: true, data: result };
}

/** Injectable boot seam; tests do not import configuration/persistence or read Happy credentials. */
export async function launchAutomationWorker(config: WorkerConfig, provider: SecretProvider, boot: (identity: ProofIdentity) => Promise<void>) {
    try {
        if (config.registration.projects.some(p => realpathSync(p.directory) !== p.directory)) throw new Error('AUTOMATION_PROJECT_REALPATH_REQUIRED');
        const identity = await provider.identity(config.identityRef, config.registration.id, config.registration.publicKey);
        await boot(identity);
    } finally { await provider.close(); }
}
export async function automationWorkerMain(argv: string[], codexDefaultModel?: string) {
    if (argv.length !== 2 || argv[0] !== '--config') throw new Error('CONFIG_ARGUMENT_REQUIRED');
    const config = readProductionConfig(argv[1]);
    if (config.role !== 'worker') throw new Error('WORKER_CONFIG_REQUIRED');
    const provider = new EncryptedCredentialProvider(config.secrets.keys, config.secrets.credentialsDirectory);
    await launchAutomationWorker(config, provider, async identity => {
        // The configured Relay is the fallback for profiles created before live switching.
        process.env.HAPPY_HOME_DIR = config.happyHomeDirectory;
        process.env.HAPPY_SERVER_URL = config.relayURL;
        const { configuration } = await import('../configuration');
        if (configuration.happyHomeDir !== config.happyHomeDirectory) throw new Error('AUTOMATION_HAPPY_HOME_MISMATCH');
        const { startDaemon } = await import('./run');
        await startDaemon({ existingOnly: true, closeAutomationCredentials: () => provider.close(), automation: { endpoint: config.endpoint, identity, registration: config.registration, codexDefaultModel,
            report: event => { process.stdout.write(JSON.stringify({ event: 'automation-worker', ...event }) + '\n'); } } });
    });
}

/** Single-host setup invokes this only after the local Relay account owner opts in. */
export async function registerSingleHostWorker(input: {
    relayURL: string; happyHomeDirectory: string; token: string; secret?: Uint8Array; contentPublicKey?: Uint8Array;
    machineId: string; machineKey: Uint8Array; signal?: AbortSignal;
}) {
    const { normalizeServerUrl } = await import('@slopus/happy-wire/serverUrl');
    const hasSecret = Boolean(input.secret && input.secret.length === 32);
    const hasPublicKey = Boolean(input.contentPublicKey && input.contentPublicKey.length === 32);
    if ((!hasSecret && !hasPublicKey) || input.machineKey.length !== 32) throw new Error('SINGLE_HOST_WORKER_KEY_INVALID');
    const normalizedRelay = typeof input.relayURL === 'string' ? normalizeServerUrl(input.relayURL) : '';
    if (!normalizedRelay.startsWith('https://')) throw new Error('AUTOMATION_RELAY_HTTPS_REQUIRED');
    process.env.HAPPY_HOME_DIR = input.happyHomeDirectory;
    process.env.HAPPY_SERVER_URL = normalizedRelay;
    const { requireAutomationRelayUrl } = await import('../api/automationIdentity');
    const relayURL = requireAutomationRelayUrl(normalizedRelay);
    const { configuration } = await import('../configuration');
    if (configuration.happyHomeDir !== input.happyHomeDirectory) throw new Error('AUTOMATION_HAPPY_HOME_MISMATCH');
    const { deriveKey } = await import('../utils/deriveKey');
    const { libsodiumPublicKeyFromSecretKey } = await import('../api/encryption');
    const { readCredentialsWithRelay, updateSettings, writeCredentialsDataKey } = await import('../persistence');
    const { ApiClient } = await import('../api/api');
    const { initialMachineMetadata } = await import('./run');
    const publicKey = input.contentPublicKey && input.contentPublicKey.length === 32
        ? new Uint8Array(input.contentPublicKey)
        : libsodiumPublicKeyFromSecretKey(await deriveKey(input.secret!, 'Happy EnCoder', ['content']));
    const existing = await readCredentialsWithRelay();
    const current = existing?.credentials ?? null;
    if (current && (current.token !== input.token || current.encryption.type !== 'dataKey'
        || !Buffer.from(current.encryption.publicKey).equals(publicKey)
        || !Buffer.from(current.encryption.machineKey).equals(input.machineKey))) throw new Error('SINGLE_HOST_WORKER_ACCOUNT_CHANGED');
    if (existing && Object.prototype.hasOwnProperty.call(existing, 'serverUrl') && existing.serverUrl !== undefined) {
        if (typeof existing.serverUrl !== 'string' || !existing.serverUrl.trim() || normalizeServerUrl(existing.serverUrl) !== relayURL) {
            throw new Error('SINGLE_HOST_WORKER_RELAY_CHANGED');
        }
    }
    // Always bind the paired Relay URL explicitly so env-stripped child MCP gateways
    // never fall back to the upstream default endpoint.
    configuration.setRelayServerUrl(relayURL, true);
    if (!current || existing?.serverUrl === undefined) {
        await writeCredentialsDataKey({ token: input.token, publicKey, machineKey: input.machineKey });
    }
    await updateSettings(async settings => {
        if (settings.machineId && settings.machineId !== input.machineId) throw new Error('SINGLE_HOST_WORKER_MACHINE_CHANGED');
        if (settings.serverUrl && normalizeServerUrl(settings.serverUrl) !== relayURL) throw new Error('SINGLE_HOST_WORKER_RELAY_CHANGED');
        return { ...settings, machineId: input.machineId, serverUrl: relayURL };
    });
    const api = await ApiClient.create({ token: input.token, encryption: { type: 'dataKey', publicKey, machineKey: input.machineKey } }, { serverUrl: relayURL });
    try { await api.getExistingAutomationMachine(input.machineId, input.signal); }
    catch (error) {
        if (input.signal?.aborted) throw error;
        await api.getOrCreateMachine({ machineId: input.machineId, metadata: initialMachineMetadata });
        await api.getExistingAutomationMachine(input.machineId, input.signal);
    }
}

// Use the same execution endpoint as the managed daemon in isolated release acceptance.
export { createAutomationControl } from './automationControl';
export { acquireAutomationDaemonLock } from './automationBootstrap';
// Importing the app-server client also initializes configuration. The managed
// home and Relay must be selected before that happens, including on Windows.
export async function discoverCodexModels() {
    const models = await import('../codex/discoverModels');
    return models.discoverCodexModels();
}
