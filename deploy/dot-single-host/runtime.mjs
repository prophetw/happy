import { constants } from 'node:fs';
import { mkdir, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { standardResponsesCatalog } from './model-catalog.mjs';

const setup = '/state/setup';
const worker = '/state/worker';
const control = '/state/control';
const happyHomeDirectory = join(worker, 'happy');
const credentialsDirectory = join(worker, 'credentials');
const controlFile = join(setup, 'control.json');
const origin = process.env.DOT_INTERNAL_ORIGIN;
const webOrigin = process.env.DOT_WEB_ORIGIN;
const relayURL = `${origin}/home-relay`;
const endpoint = `${origin}/happy-control/v1`;
const clientID = 'single-host-dot';
const workerID = 'single-host-worker';
const projectID = 'single-host-project';
const methods = ['machines.list', 'sessions.list', 'options.list', 'tasks.create', 'requests.get', 'sessions.send', 'sessions.status', 'sessions.logs', 'sessions.result', 'sessions.cancel'];
const model = process.env.DOT_MODEL_ID || 'gpt-6.1-sol';
const launchOptions = { version: 1, agents: [{ agent: 'codex', models: [model], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo'] }] };
const grantDuration = 30 * 24 * 60 * 60 * 1000;
const renewBefore = 7 * 24 * 60 * 60 * 1000;

process.umask(0o077);

function report(code) {
    process.stdout.write(JSON.stringify({ event: 'dot-single-host', code }) + '\n');
}

async function readJSON(path) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (!file) return null;
    try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > 65536 || info.uid !== process.getuid() || (info.mode & 0o077)) throw Error('UNSAFE_SETUP_FILE');
        return JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
}

async function writePrivate(path, value) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    const fd = await open(temporary, 'wx', 0o600);
    try {
        try { await fd.writeFile(value); await fd.sync(); } finally { await fd.close(); }
        await rename(temporary, path);
    } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

const writeJSON = (path, value) => writePrivate(path, JSON.stringify(value));

async function waitForJSON(path) {
    let data;
    while (!(data = await readJSON(path))) await delay(1000);
    return data;
}

async function accountProject(account) {
    const { projectPath, userID, token, secret, apiKey } = account;
    if (typeof userID !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(userID)
        || typeof projectPath !== 'string' || !projectPath.startsWith('/projects/')
        || typeof token !== 'string' || !token || typeof secret !== 'string' || Buffer.from(secret, 'base64').length !== 32
        || typeof apiKey !== 'string' || !apiKey) throw Error('INVALID_SETUP_ACCOUNT');
    if (await realpath(projectPath) !== projectPath || !(await stat(projectPath)).isDirectory()) throw Error('INVALID_SETUP_PROJECT');
    return projectPath;
}

async function prepareIdentity() {
    await mkdir(credentialsDirectory, { recursive: true, mode: 0o700 });
    const path = join(credentialsDirectory, 'identity.json');
    let identity = await readJSON(path);
    if (!identity) {
        const passphrase = randomBytes(48).toString('base64url');
        const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase },
        });
        identity = { publicKey, privateKey, passphrase, machineID: randomUUID(), machineKey: randomBytes(32).toString('base64') };
        await writeJSON(path, identity);
    }
    const encryptedPKCS8 = join(credentialsDirectory, 'worker.pem');
    const passphraseCredential = 'worker-passphrase';
    await writePrivate(encryptedPKCS8, identity.privateKey);
    await writePrivate(join(credentialsDirectory, passphraseCredential), identity.passphrase);
    return { ...identity, secrets: { type: 'encrypted-pkcs8-credentials', credentialsDirectory,
        keys: { worker: { encryptedPKCS8, passphraseCredential } } } };
}

async function startWorker(account, projectPath) {
    process.env.HAPPY_HOME_DIR = happyHomeDirectory;
    process.env.HAPPY_SERVER_URL = relayURL;
    const { automationWorkerMain, registerSingleHostWorker } = await import('../packages/happy-cli/dist/daemon/automationMain.mjs');
    const identity = await prepareIdentity();
    const codexHome = join(worker, 'codex');
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    process.env.CODEX_HOME = codexHome;
    process.env.OPENAI_API_KEY = account.apiKey;
    await writeJSON(join(codexHome, 'auth.json'), { auth_mode: 'apikey', OPENAI_API_KEY: account.apiKey });
    const modelCatalogFile = join(codexHome, 'models.json');
    await writeJSON(modelCatalogFile, standardResponsesCatalog(model));
    const modelConfig = [`model = ${JSON.stringify(model)}`, `model_catalog_json = ${JSON.stringify(modelCatalogFile)}`];
    if (process.env.DOT_MODEL_API_BASE) {
        const baseURL = new URL(process.env.DOT_MODEL_API_BASE);
        if (!['http:', 'https:'].includes(baseURL.protocol) || baseURL.username || baseURL.password || baseURL.search || baseURL.hash)
            throw Error('INVALID_MODEL_ENDPOINT');
        modelConfig.push('model_provider = "dot_acceptance"', '', '[model_providers.dot_acceptance]',
            'name = "Dot acceptance"', `base_url = ${JSON.stringify(baseURL.href)}`,
            'wire_api = "responses"', 'env_key = "OPENAI_API_KEY"');
    }
    await writePrivate(join(codexHome, 'config.toml'), modelConfig.join('\n') + '\n');
    await registerSingleHostWorker({ relayURL, happyHomeDirectory, token: account.token, secret: Buffer.from(account.secret, 'base64'),
        machineId: identity.machineID, machineKey: Buffer.from(identity.machineKey, 'base64') });
    const registration = { id: workerID, userID: account.userID, name: '本机 Codex', publicKey: identity.publicKey,
        machineID: identity.machineID, projects: [{ id: projectID, directory: projectPath, sessionIDs: [] }], methods, protocol: 1,
        launchOptions, machineConcurrency: 1 };
    const config = join(worker, 'worker.json');
    await writeJSON(config, { version: 1, role: 'worker', endpoint, relayURL, happyHomeDirectory,
        identityRef: 'worker', registration, secrets: identity.secrets });
    await writeJSON(join(setup, 'worker.json'), registration);
    report('WORKER_REGISTERED');
    await automationWorkerMain(['--config', config], model);
}

async function controlRequest(route, authorization, method = 'GET', body) {
    const response = await fetch(endpoint + route, { method, redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: { authorization: `Bearer ${authorization}`, origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json();
    if (!response.ok || !result.ok) throw Error(result.error?.code === 'SERVICE_TOKEN_ALREADY_ISSUED' ? 'SERVICE_TOKEN_ALREADY_ISSUED' : 'CONTROL_REQUEST_REJECTED');
    return result.data;
}

async function connectDot(account, registration) {
    const { machineID } = registration;
    const options = await controlRequest('/service-connections/options', account.token);
    if (!options.workers.some(candidate => candidate.machineID === machineID && candidate.online)) return false;
    const saved = await readJSON(controlFile);
    let grantID = saved?.grantID;
    if (grantID) {
        if (saved.machineID !== machineID || saved.projectID !== projectID) throw Error('SETUP_GRANT_BINDING_CHANGED');
        if (saved.token) {
            const live = await controlRequest(`/connections/${grantID}/consent`, account.token);
            if (live.state !== 'approved') throw Error('SETUP_GRANT_REVOKED');
            if (live.expiresAt - Date.now() < renewBefore) {
                const renewed = await controlRequest(`/connections/${grantID}/edit`, account.token, 'POST', { expiresInMs: grantDuration });
                await writeJSON(controlFile, { ...saved, expiresAt: renewed.expiresAt });
            }
            return true;
        }
    } else {
        const pending = await controlRequest('/service-connections', account.token, 'POST', { clientID, workerID, machineID, projectID,
            name: '本机 Dot', methods, expiresInMs: grantDuration,
            options: { agents: launchOptions.agents } });
        grantID = pending.id;
        await writeJSON(controlFile, { status: 'pending', grantID, machineID, projectID, workerID });
    }
    const consent = await controlRequest(`/connections/${grantID}/consent`, account.token);
    if (consent.state === 'pending') {
        await controlRequest(`/connections/${grantID}/approve`, account.token, 'POST', {
            digest: consent.digest, challenge: consent.challenge, credentialMode: 'service-token-v1',
        });
    }
    try {
        const granted = await controlRequest(`/connections/${grantID}/service-token`, account.token, 'POST');
        await writeJSON(controlFile, { status: 'ready', token: granted.token, expiresAt: granted.expiresAt, grantID, machineID, projectID, workerID });
    } catch (error) {
        // A crash after issuance can lose the one-time response, before any Dot had access to it.
        if (error.message !== 'SERVICE_TOKEN_ALREADY_ISSUED') throw error;
        await controlRequest(`/connections/${grantID}`, account.token, 'DELETE');
        await unlink(controlFile);
        return false;
    }
    report('WORKER_AND_CONTROL_READY');
    return true;
}

async function startControl(account, projectPath) {
    const registration = await waitForJSON(join(setup, 'worker.json'));
    if (registration.userID !== account.userID || registration.projects?.[0]?.directory !== projectPath) throw Error('WORKER_SETUP_BINDING_CHANGED');
    const { startHost } = await import('../packages/happy-agent/dist/automation/production/index.mjs');
    const host = await startHost({ version: 1, role: 'host', listen: { host: '127.0.0.1', port: 9010 },
        origin, additionalBrowserOrigins: [webOrigin], relayURL, stateDirectory: control,
        clients: [], workers: [registration], serviceTokens: { clients: [{ id: clientID, userID: account.userID, name: '本机 Dot', generation: '1' }] },
        mcp: { mode: 'service-token-v1' } }, event => process.stdout.write(JSON.stringify({ event: 'happy-control', ...event }) + '\n'));
    const stop = new AbortController();
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
    try {
        let firstReady = false;
        while (!stop.signal.aborted) {
            try { firstReady = await connectDot(account, registration) || firstReady; }
            catch { report('CONTROL_CONNECTION_PENDING'); }
            await delay(firstReady ? 3600000 : 3000, undefined, { signal: stop.signal }).catch(error => {
                if (error.name !== 'AbortError') throw error;
            });
        }
    } finally { await host.app.close(); }
}

const mode = process.argv[2];
try {
    if (!/^https:\/\/127\.0\.0\.1:\d+$/.test(origin || '') || !/^http:\/\/127\.0\.0\.1:\d+$/.test(webOrigin || '')) throw Error('INVALID_SETUP_ORIGIN');
    if (mode !== 'worker' && mode !== 'control') throw Error('RUNTIME_ROLE_REQUIRED');
    report('WAITING_FOR_SETUP');
    const account = await waitForJSON(join(setup, 'account.json'));
    const projectPath = await accountProject(account);
    if (mode === 'worker') await startWorker(account, projectPath);
    else await startControl(account, projectPath);
} catch (error) {
    const safe = ['INVALID_SETUP_ORIGIN', 'INVALID_SETUP_ACCOUNT', 'INVALID_SETUP_PROJECT', 'INVALID_MODEL_ENDPOINT', 'UNSAFE_SETUP_FILE', 'WORKER_SETUP_BINDING_CHANGED', 'RUNTIME_ROLE_REQUIRED',
        'CONTROL_STARTUP_REJECTED', 'CONTROL_LISTEN_FAILED', 'AUTOMATION_HAPPY_HOME_MISMATCH', 'AUTOMATION_EXISTING_MACHINE_UNVERIFIED',
        'SINGLE_HOST_WORKER_ACCOUNT_CHANGED', 'SINGLE_HOST_WORKER_MACHINE_CHANGED'];
    report(safe.includes(error?.message) ? error.message : (mode === 'worker' ? 'WORKER_START_FAILED' : 'CONTROL_START_FAILED'));
    process.exitCode = 1;
}
