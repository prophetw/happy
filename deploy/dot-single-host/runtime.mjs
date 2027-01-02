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
const controlFile = join(setup, 'control-ready.json');
const origin = process.env.DOT_INTERNAL_ORIGIN;
const webOrigin = process.env.DOT_WEB_ORIGIN;
const hasEnvPublicOrigin = Object.hasOwn(process.env, 'DOT_PUBLIC_ORIGIN');
const envPublicOrigin = (process.env.DOT_PUBLIC_ORIGIN || '').trim();
const envEnableWorker = process.env.DOT_ENABLE_WORKER !== '0';
const relayURL = `${origin}/home-relay`;
const endpoint = `${origin}/happy-control/v1`;
const workerID = 'single-host-worker';
const projectID = 'single-host-project';
const methods = ['machines.list', 'sessions.list', 'options.list', 'tasks.create', 'requests.get', 'sessions.send', 'sessions.status', 'sessions.logs', 'sessions.result', 'sessions.cancel'];
const model = process.env.DOT_MODEL_ID || 'gpt-6.1-sol';
const launchOptions = { version: 1, agents: [{ agent: 'codex', models: [model], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo'] }] };

process.umask(0o077);

function report(code) {
    process.stdout.write(JSON.stringify({ event: 'dot-single-host', code }) + '\n');
}

function normalizePublicOrigin(raw) {
    if (!raw) return '';
    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        throw Error('INVALID_SETUP_ORIGIN');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
        throw Error('INVALID_SETUP_ORIGIN');
    }
    return parsed.origin;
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

async function validateSetupAccount(account) {
    const { projectPath, userID, token, contentPublicKey, apiKey } = account;
    const enableWorker = envEnableWorker && account.enableWorker !== false;
    if (typeof userID !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(userID)
        || typeof token !== 'string' || !token
        || typeof contentPublicKey !== 'string' || Buffer.from(contentPublicKey, 'base64').length !== 32
        || typeof apiKey !== 'string' || !apiKey) throw Error('INVALID_SETUP_ACCOUNT');
    let validatedProject = projectPath || '/projects/default';
    if (enableWorker) {
        if (typeof validatedProject !== 'string' || !validatedProject.startsWith('/projects/')) throw Error('INVALID_SETUP_PROJECT');
        if (await realpath(validatedProject) !== validatedProject || !(await stat(validatedProject)).isDirectory()) throw Error('INVALID_SETUP_PROJECT');
    }
    const effectivePublicOrigin = envPublicOrigin || (hasEnvPublicOrigin ? '' : String(account.publicOrigin || '').trim());
    const publicOrigin = normalizePublicOrigin(effectivePublicOrigin);
    return { projectPath: validatedProject, enableWorker, publicOrigin };
}

function createShutdownController() {
    const stop = new AbortController();
    const onSignal = () => stop.abort();
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, onSignal);
    return {
        stop,
        dispose() {
            for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, onSignal);
        },
    };
}

async function waitForShutdownSignal(stop) {
    if (stop.signal.aborted) return;
    // Keep a ref'd timer on the event loop so disabled/idle mode never triggers
    // Node's unsettled top-level await exit (code 13), and clear it on SIGINT/SIGTERM.
    const keepAlive = setInterval(() => {}, 60_000);
    try {
        await new Promise(resolve => {
            if (stop.signal.aborted) {
                resolve();
                return;
            }
            stop.signal.addEventListener('abort', resolve, { once: true });
        });
    } finally {
        clearInterval(keepAlive);
    }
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

async function startWorker(account, projectPath, enableWorker) {
    if (!enableWorker) {
        report('WORKER_DISABLED');
        await unlink(join(setup, 'worker.json')).catch(error => { if (error.code !== 'ENOENT') throw error; });
        const { stop, dispose } = createShutdownController();
        try {
            await waitForShutdownSignal(stop);
        } finally {
            dispose();
        }
        return;
    }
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
    // Bind Worker purely with verified contentPublicKey (no recovery secret stored on host).
    await registerSingleHostWorker({
        relayURL,
        happyHomeDirectory,
        token: account.token,
        contentPublicKey: Buffer.from(account.contentPublicKey, 'base64'),
        machineId: identity.machineID,
        machineKey: Buffer.from(identity.machineKey, 'base64'),
    });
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

async function directoryWorkerReady(account, registration) {
    const response = await fetch(endpoint + '/host-read/machines', { redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: { authorization: 'Bearer ' + account.token, origin } });
    if (!response.ok) return false;
    const { data } = await response.json();
    return data?.userID === account.userID && data.workers.some(w => w.id === registration.id
        && w.machineID === registration.machineID && w.online && w.hostReadSupported && w.ownerPaths);
}

async function startControl(account, projectPath, enableWorker, publicOrigin) {
    let workers = [];
    let registration = null;
    if (enableWorker) {
        registration = await waitForJSON(join(setup, 'worker.json'));
        if (registration.userID !== account.userID || registration.projects?.[0]?.directory !== projectPath) throw Error('WORKER_SETUP_BINDING_CHANGED');
        workers = [registration];
    }
    const additionalBrowserOrigins = [webOrigin, ...(publicOrigin ? [publicOrigin] : [])];
    const { startHost } = await import('../packages/happy-agent/dist/automation/production/index.mjs');
    await unlink(controlFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
    const host = await startHost({ version: 1, role: 'host', listen: { host: '127.0.0.1', port: 9010 },
        origin, additionalBrowserOrigins, relayURL, stateDirectory: control,
        clients: [], workers, serviceTokens: { clients: [] },
        mcp: { mode: 'service-token-v1' } }, event => process.stdout.write(JSON.stringify({ event: 'happy-control', ...event }) + '\n'));
    const { stop, dispose } = createShutdownController();
    try {
        if (!enableWorker) {
            await writeJSON(controlFile, { status: 'ready', workerMode: 'external-only', ...(publicOrigin ? { publicOrigin } : {}) });
            await waitForShutdownSignal(stop);
            return;
        }
        while (!stop.signal.aborted) {
            if (await directoryWorkerReady(account, registration).catch(() => false)) {
                await writeJSON(controlFile, { status: 'ready', machineID: registration.machineID, ...(publicOrigin ? { publicOrigin } : {}) });
                await waitForShutdownSignal(stop);
                break;
            }
            await delay(3000, undefined, { signal: stop.signal }).catch(error => {
                if (error.name !== 'AbortError') throw error;
            });
        }
    } finally {
        dispose();
        await host.app.close();
    }
}

const mode = process.argv[2];
try {
    if (!/^https:\/\/127\.0\.0\.1:\d+$/.test(origin || '') || !/^http:\/\/127\.0\.0\.1:\d+$/.test(webOrigin || '')) throw Error('INVALID_SETUP_ORIGIN');
    if (envPublicOrigin) normalizePublicOrigin(envPublicOrigin);
    if (mode !== 'worker' && mode !== 'control') throw Error('RUNTIME_ROLE_REQUIRED');
    report('WAITING_FOR_SETUP');
    const account = await waitForJSON(join(setup, 'account.json'));
    const { projectPath, enableWorker, publicOrigin } = await validateSetupAccount(account);
    if (mode === 'worker') await startWorker(account, projectPath, enableWorker);
    else await startControl(account, projectPath, enableWorker, publicOrigin);
} catch (error) {
    const safe = ['INVALID_SETUP_ORIGIN', 'INVALID_SETUP_ACCOUNT', 'INVALID_SETUP_PROJECT', 'INVALID_MODEL_ENDPOINT', 'UNSAFE_SETUP_FILE', 'WORKER_SETUP_BINDING_CHANGED', 'RUNTIME_ROLE_REQUIRED',
        'CONTROL_STARTUP_REJECTED', 'CONTROL_LISTEN_FAILED', 'AUTOMATION_HAPPY_HOME_MISMATCH', 'AUTOMATION_EXISTING_MACHINE_UNVERIFIED',
        'SINGLE_HOST_WORKER_ACCOUNT_CHANGED', 'SINGLE_HOST_WORKER_MACHINE_CHANGED'];
    report(safe.includes(error?.message) ? error.message : (mode === 'worker' ? 'WORKER_START_FAILED' : 'CONTROL_START_FAILED'));
    process.exitCode = 1;
}
