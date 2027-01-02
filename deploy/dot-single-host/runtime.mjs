import { constants } from 'node:fs';
import { mkdir, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { standardResponsesCatalog } from './model-catalog.mjs';

const setup = '/state/setup';
const worker = '/state/worker';
const control = '/state/control';
const happyHomeDirectory = join(worker, 'happy');
const credentialsDirectory = join(worker, 'credentials');
const accountFile = join(setup, 'account.json');
const hostedFile = join(setup, 'hosted.json');
const importedOwnerFile = join(setup, 'imported-owner.json');
const setupWorkerFile = join(setup, 'worker.json');
const controlFile = join(setup, 'control-ready.json');
const workerProvisionalFile = join(worker, 'setup-provisional.json');
const controlProvisionalFile = join(control, 'setup-provisional.json');
const controlConfirmedFile = join(control, 'setup-confirmed.json');
const origin = process.env.DOT_INTERNAL_ORIGIN;
const webOrigin = process.env.DOT_WEB_ORIGIN;
const hasEnvPublicOrigin = Object.hasOwn(process.env, 'DOT_PUBLIC_ORIGIN');
const envPublicOrigin = (process.env.DOT_PUBLIC_ORIGIN || '').trim();
const envEnableWorker = process.env.DOT_ENABLE_WORKER !== '0';
const relayWaitTimeoutMs = (() => {
    const parsed = Number(process.env.DOT_RELAY_WAIT_TIMEOUT_MS);
    return Number.isFinite(parsed) && parsed > 0 && parsed <= 300_000 ? parsed : 60_000;
})();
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

async function unlinkQuiet(path) {
    await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

async function fileExists(path) {
    try {
        await stat(path);
        return true;
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
}

function matchesImportedOwner(account, importedOwner) {
    if (!importedOwner || typeof importedOwner !== 'object') return true;
    const expectedFp = typeof importedOwner.accountFingerprint === 'string' && importedOwner.accountFingerprint.trim()
        ? importedOwner.accountFingerprint.trim().toLowerCase()
        : null;
    const expectedPub = typeof importedOwner.ownerPublicKey === 'string' && importedOwner.ownerPublicKey.trim()
        ? importedOwner.ownerPublicKey.trim().toLowerCase()
        : null;
    if (!expectedFp && !expectedPub) return true;
    if (typeof account?.loginPublicKey !== 'string' || !account.loginPublicKey.trim()) return false;
    const pubBytes = Buffer.from(account.loginPublicKey, 'base64');
    if (pubBytes.length !== 32) return false;
    const loginPubHex = pubBytes.toString('hex').toLowerCase();
    const actualFp = createHash('sha256').update(`happy-account-v1:${loginPubHex}`).digest('hex');
    if (expectedFp && actualFp !== expectedFp) return false;
    if (expectedPub && loginPubHex !== expectedPub) return false;
    return true;
}

function isHostedImportMismatch(hosted) {
    return Boolean(hosted && hosted.status === 'error' && hosted.error === 'import_account_mismatch');
}

function isHostedReadyForUser(hosted, userID) {
    return Boolean(hosted?.status === 'ready' && userID && (!hosted.userID || hosted.userID === userID));
}

const tlsErrorCodes = new Set([
    'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'CERT_UNTRUSTED',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * Wait through transient Relay/nginx startup windows (e.g. parallel `docker compose restart`
 * where Relay/PGlite takes several seconds to listen, yielding 502/503/504 or ECONNREFUSED)
 * without masking TLS trust failures, unexpected 500s, or permanent outages.
 */
async function waitForRelayReady(signal, deadline = Date.now() + relayWaitTimeoutMs) {
    let waiting = false;
    while (!signal.aborted) {
        try {
            const response = await fetch(`${relayURL}/health`, {
                redirect: 'error',
                signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
            });
            await response.body?.cancel().catch(() => {});
            if (response.status < 500) return true;
            if (![502, 503, 504].includes(response.status)) {
                throw Error(`RELAY_HEALTH_UNEXPECTED_${response.status}`);
            }
        } catch (error) {
            if (signal.aborted) return false;
            const causeCode = String(error?.cause?.code || error?.code || '');
            if (tlsErrorCodes.has(causeCode) || causeCode.startsWith('ERR_TLS_') || causeCode.startsWith('CERT_')) {
                throw error;
            }
            if (String(error?.message || '').startsWith('RELAY_HEALTH_UNEXPECTED_')) {
                throw error;
            }
        }
        if (Date.now() >= deadline) return true;
        if (!waiting) {
            report('WAITING_FOR_RELAY');
            waiting = true;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return true;
        await delay(Math.min(1000, remaining), undefined, { signal }).catch(error => {
            if (error.name !== 'AbortError') throw error;
        });
    }
    return false;
}

async function waitForSetupAccount(signal) {
    let lastRejectedKey = null;
    while (!signal.aborted) {
        const account = await readJSON(accountFile);
        if (account) {
            const [importedOwner, hosted] = await Promise.all([
                readJSON(importedOwnerFile).catch(() => null),
                readJSON(hostedFile).catch(() => null),
            ]);
            const accountKey = `${account.userID ?? ''}:${account.configuredAt ?? ''}:${account.loginPublicKey ?? ''}`;
            if (!matchesImportedOwner(account, importedOwner) || isHostedImportMismatch(hosted)) {
                if (lastRejectedKey !== accountKey) {
                    report('WAITING_FOR_IMPORT_ACCOUNT_MATCH');
                    lastRejectedKey = accountKey;
                }
            } else {
                return account;
            }
        }
        await delay(1000, undefined, { signal }).catch(error => {
            if (error.name !== 'AbortError') throw error;
        });
    }
    return null;
}

async function clearProvisionalWorkerBinding(provisional) {
    // Only removes unconfirmed first-time binding files written for a rejected setup attempt.
    // Never touches /state/hosted, /projects, or confirmed account state.
    const setupWorker = await readJSON(setupWorkerFile).catch(() => null);
    if (setupWorker && (!provisional?.userID || setupWorker.userID === provisional.userID)) {
        await unlinkQuiet(setupWorkerFile);
    }
    await Promise.all([
        unlinkQuiet(join(worker, 'worker.json')),
        unlinkQuiet(join(happyHomeDirectory, 'access.key')),
        unlinkQuiet(join(happyHomeDirectory, 'settings.json')),
        unlinkQuiet(join(credentialsDirectory, 'identity.json')),
        unlinkQuiet(join(credentialsDirectory, 'worker.pem')),
        unlinkQuiet(join(credentialsDirectory, 'worker-passphrase')),
        unlinkQuiet(workerProvisionalFile),
    ]);
    report('PROVISIONAL_WORKER_BINDING_CLEARED');
}

async function reconcileProvisionalWorkerOnBoot() {
    const provisional = await readJSON(workerProvisionalFile).catch(() => null);
    if (!provisional) return;
    const [account, hosted] = await Promise.all([
        readJSON(accountFile).catch(() => null),
        readJSON(hostedFile).catch(() => null),
    ]);
    if (isHostedReadyForUser(hosted, provisional.userID) && account?.userID === provisional.userID) {
        await unlinkQuiet(workerProvisionalFile);
        return;
    }
    if (isHostedImportMismatch(hosted) || (!isHostedReadyForUser(hosted, provisional.userID) && account?.userID && account.userID !== provisional.userID)) {
        await clearProvisionalWorkerBinding(provisional);
    }
}

async function requestLocalDaemonStop() {
    const daemonState = await readJSON(join(happyHomeDirectory, 'daemon.state.json')).catch(() => null);
    const port = Number(daemonState?.httpPort);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
        try {
            await fetch(`http://127.0.0.1:${port}/stop`, { method: 'POST', signal: AbortSignal.timeout(2500) });
            return;
        } catch {}
    }
    try { process.kill(process.pid, 'SIGTERM'); } catch {}
}

async function waitForControlWorkerRegistration(account, projectPath, isConfirmed, signal) {
    while (!signal.aborted) {
        const [registration, hosted, latestAccount] = await Promise.all([
            readJSON(setupWorkerFile),
            readJSON(hostedFile).catch(() => null),
            readJSON(accountFile).catch(() => null),
        ]);
        if (!isConfirmed && (isHostedImportMismatch(hosted) || (latestAccount && latestAccount.userID !== account.userID))) {
            return null;
        }
        if (registration) {
            const matches = registration.userID === account.userID && registration.projects?.[0]?.directory === projectPath;
            if (matches) return registration;
            if (isConfirmed) throw Error('WORKER_SETUP_BINDING_CHANGED');
        }
        await delay(1000, undefined, { signal }).catch(error => {
            if (error.name !== 'AbortError') throw error;
        });
    }
    return null;
}

async function startWorker(account, projectPath, enableWorker, stop) {
    if (!enableWorker) {
        report('WORKER_DISABLED');
        await unlinkQuiet(setupWorkerFile);
        await waitForShutdownSignal(stop);
        return;
    }
    process.env.HAPPY_HOME_DIR = happyHomeDirectory;
    process.env.HAPPY_SERVER_URL = relayURL;
    const { automationWorkerMain, registerSingleHostWorker } = await import('../packages/happy-cli/dist/daemon/automationMain.mjs');
    const hadAccessKey = await fileExists(join(happyHomeDirectory, 'access.key'));
    const existingProvisional = await readJSON(workerProvisionalFile).catch(() => null);
    const isProvisional = !hadAccessKey || Boolean(existingProvisional);
    const identity = await prepareIdentity();
    if (!hadAccessKey) {
        await writeJSON(workerProvisionalFile, { userID: account.userID, machineID: identity.machineID, startedAt: new Date().toISOString() });
    }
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
    // Wait through transient Relay/nginx 502/503/504 startup windows (e.g. parallel compose restart)
    // before registering so Worker does not crash-restart on startup, while preserving real errors.
    const relayDeadline = Date.now() + relayWaitTimeoutMs;
    if (!await waitForRelayReady(stop.signal, relayDeadline)) return;
    const remainingWaitMs = Math.max(0, relayDeadline - Date.now());
    // Bind Worker purely with verified contentPublicKey (no recovery secret stored on host).
    await registerSingleHostWorker({
        relayURL,
        happyHomeDirectory,
        token: account.token,
        contentPublicKey: Buffer.from(account.contentPublicKey, 'base64'),
        machineId: identity.machineID,
        machineKey: Buffer.from(identity.machineKey, 'base64'),
        ...(remainingWaitMs > 0 ? { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(remainingWaitMs)]) } : {}),
    });
    const registration = { id: workerID, userID: account.userID, name: '本机 Codex', publicKey: identity.publicKey,
        machineID: identity.machineID, projects: [{ id: projectID, directory: projectPath, sessionIDs: [] }], methods, protocol: 1,
        launchOptions, machineConcurrency: 1 };
    const config = join(worker, 'worker.json');
    await writeJSON(config, { version: 1, role: 'worker', endpoint, relayURL, happyHomeDirectory,
        identityRef: 'worker', registration, secrets: identity.secrets });
    await writeJSON(setupWorkerFile, registration);
    report('WORKER_REGISTERED');

    let provisionalTimer;
    if (isProvisional) {
        let settling = false;
        const checkProvisional = async () => {
            if (settling || stop.signal.aborted) return;
            settling = true;
            try {
                const stillProvisional = await readJSON(workerProvisionalFile).catch(() => null);
                if (!stillProvisional) {
                    clearInterval(provisionalTimer);
                    return;
                }
                const [hosted, latestAccount] = await Promise.all([
                    readJSON(hostedFile).catch(() => null),
                    readJSON(accountFile).catch(() => null),
                ]);
                if (isHostedReadyForUser(hosted, account.userID) && latestAccount?.userID === account.userID) {
                    await unlinkQuiet(workerProvisionalFile);
                    clearInterval(provisionalTimer);
                    return;
                }
                if (isHostedImportMismatch(hosted) || (!isHostedReadyForUser(hosted, account.userID) && latestAccount?.userID && latestAccount.userID !== account.userID)) {
                    clearInterval(provisionalTimer);
                    await clearProvisionalWorkerBinding({ userID: account.userID, machineID: identity.machineID });
                    await requestLocalDaemonStop();
                }
            } catch {} finally {
                settling = false;
            }
        };
        provisionalTimer = setInterval(() => { void checkProvisional(); }, 1000);
        provisionalTimer.unref();
    }

    try {
        await automationWorkerMain(['--config', config], model);
    } finally {
        clearInterval(provisionalTimer);
    }
}

async function directoryWorkerReady(account, registration) {
    const response = await fetch(endpoint + '/host-read/machines', { redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: { authorization: 'Bearer ' + account.token, origin } });
    if (!response.ok) return false;
    const { data } = await response.json();
    return data?.userID === account.userID && data.workers.some(w => w.id === registration.id
        && w.machineID === registration.machineID && w.online && w.hostReadSupported && w.ownerPaths);
}

async function isControlSetupConfirmed() {
    if (await readJSON(controlConfirmedFile).catch(() => null)) return true;
    const provisional = await readJSON(controlProvisionalFile).catch(() => null);
    if (provisional) return false;
    const entries = (await readdir(control).catch(() => [])).filter(
        name => name !== 'setup-confirmed.json' && name !== 'setup-provisional.json',
    );
    return entries.length > 0;
}

async function startControl(account, projectPath, enableWorker, publicOrigin, stop) {
    let isConfirmed = await isControlSetupConfirmed();
    let workers = [];
    let registration = null;
    if (enableWorker) {
        registration = await waitForControlWorkerRegistration(account, projectPath, isConfirmed, stop.signal);
        if (!registration) return !stop.signal.aborted;
        workers = [registration];
    }
    if (!isConfirmed) {
        await writeJSON(controlProvisionalFile, { userID: account.userID, startedAt: new Date().toISOString() });
    }
    const additionalBrowserOrigins = [webOrigin, ...(publicOrigin ? [publicOrigin] : [])];
    const { startHost } = await import('../packages/happy-agent/dist/automation/production/index.mjs');
    await unlinkQuiet(controlFile);
    const host = await startHost({ version: 1, role: 'host', listen: { host: '127.0.0.1', port: 9010 },
        origin, additionalBrowserOrigins, relayURL, stateDirectory: control,
        siteOwnerUserID: account.userID,
        clients: [], workers, serviceTokens: { clients: [] },
        mcp: { mode: 'service-token-v1' } }, event => process.stdout.write(JSON.stringify({ event: 'happy-control', ...event }) + '\n'));

    const roundStop = new AbortController();
    const onGlobalStop = () => roundStop.abort();
    stop.signal.addEventListener('abort', onGlobalStop, { once: true });
    let shouldRewait = false;
    let provisionalTimer;

    const triggerProvisionalReset = async () => {
        if (shouldRewait || stop.signal.aborted) return;
        shouldRewait = true;
        clearInterval(provisionalTimer);
        await unlinkQuiet(controlFile);
        await writeJSON(controlProvisionalFile, { userID: null, status: 'awaiting-account' });
        report('PROVISIONAL_CONTROL_BINDING_CLEARED');
        roundStop.abort();
    };

    if (!isConfirmed) {
        let checking = false;
        const checkProvisional = async () => {
            if (checking || roundStop.signal.aborted || stop.signal.aborted) return;
            checking = true;
            try {
                const [hosted, latestAccount] = await Promise.all([
                    readJSON(hostedFile).catch(() => null),
                    readJSON(accountFile).catch(() => null),
                ]);
                if (isHostedReadyForUser(hosted, account.userID) && latestAccount?.userID === account.userID) {
                    isConfirmed = true;
                    await writeJSON(controlConfirmedFile, { userID: account.userID, confirmedAt: new Date().toISOString() });
                    await unlinkQuiet(controlProvisionalFile);
                    clearInterval(provisionalTimer);
                    return;
                }
                if (isHostedImportMismatch(hosted) || (!isHostedReadyForUser(hosted, account.userID) && latestAccount?.userID && latestAccount.userID !== account.userID)) {
                    await triggerProvisionalReset();
                }
            } catch {} finally {
                checking = false;
            }
        };
        provisionalTimer = setInterval(() => { void checkProvisional(); }, 1000);
        provisionalTimer.unref();
    }

    try {
        if (!enableWorker) {
            await writeJSON(controlFile, { status: 'ready', userID: account.userID, workerMode: 'external-only', ...(publicOrigin ? { publicOrigin } : {}) });
            await waitForShutdownSignal(roundStop);
            return shouldRewait;
        }
        if (!await waitForRelayReady(roundStop.signal)) return shouldRewait;
        while (!roundStop.signal.aborted) {
            if (await directoryWorkerReady(account, registration).catch(() => false)) {
                if (roundStop.signal.aborted) break;
                await writeJSON(controlFile, { status: 'ready', userID: account.userID, machineID: registration.machineID, ...(publicOrigin ? { publicOrigin } : {}) });
                await waitForShutdownSignal(roundStop);
                break;
            }
            await delay(3000, undefined, { signal: roundStop.signal }).catch(error => {
                if (error.name !== 'AbortError') throw error;
            });
        }
        return shouldRewait;
    } finally {
        clearInterval(provisionalTimer);
        stop.signal.removeEventListener('abort', onGlobalStop);
        await unlinkQuiet(controlFile).catch(() => {});
        await host.app.close();
    }
}

const mode = process.argv[2];
const { stop: globalStop, dispose: disposeGlobalStop } = createShutdownController();
try {
    if (!/^https:\/\/127\.0\.0\.1:\d+$/.test(origin || '') || !/^http:\/\/127\.0\.0\.1:\d+$/.test(webOrigin || '')) throw Error('INVALID_SETUP_ORIGIN');
    if (envPublicOrigin) normalizePublicOrigin(envPublicOrigin);
    if (mode !== 'worker' && mode !== 'control') throw Error('RUNTIME_ROLE_REQUIRED');
    if (mode === 'worker') await reconcileProvisionalWorkerOnBoot();
    while (!globalStop.signal.aborted) {
        report('WAITING_FOR_SETUP');
        const account = await waitForSetupAccount(globalStop.signal);
        if (!account || globalStop.signal.aborted) break;
        const { projectPath, enableWorker, publicOrigin } = await validateSetupAccount(account);
        if (mode === 'worker') {
            await startWorker(account, projectPath, enableWorker, globalStop);
            break;
        }
        const shouldRewait = await startControl(account, projectPath, enableWorker, publicOrigin, globalStop);
        if (!shouldRewait) break;
    }
} catch (error) {
    const safe = ['INVALID_SETUP_ORIGIN', 'INVALID_SETUP_ACCOUNT', 'INVALID_SETUP_PROJECT', 'INVALID_MODEL_ENDPOINT', 'UNSAFE_SETUP_FILE', 'WORKER_SETUP_BINDING_CHANGED', 'RUNTIME_ROLE_REQUIRED',
        'CONTROL_STARTUP_REJECTED', 'CONTROL_LISTEN_FAILED', 'AUTOMATION_HAPPY_HOME_MISMATCH', 'AUTOMATION_EXISTING_MACHINE_UNVERIFIED',
        'SINGLE_HOST_WORKER_ACCOUNT_CHANGED', 'SINGLE_HOST_WORKER_MACHINE_CHANGED'];
    report(safe.includes(error?.message) ? error.message : (mode === 'worker' ? 'WORKER_START_FAILED' : 'CONTROL_START_FAILED'));
    process.exitCode = 1;
} finally {
    disposeGlobalStop();
}
