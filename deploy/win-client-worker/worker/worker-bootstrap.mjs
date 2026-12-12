#!/usr/bin/env node
/**
 * Happy Worker Bootstrap (runs inside WSL2 Linux ext4 private state directory)
 *
 * Commands:
 *   init           --config <json>                           Generate independent Ed25519 identity + machineID and export worker-registration.json
 *   probe          --config <json>                           Probe executors (codex/claude/agy/codebuddy), auth state, pairing, project mapping, and Worker PID
 *   web-pair       --config <json> [--timeout-ms 180000]     Start standard Happy /v1/auth/request terminal pairing, print connectPath, wait for Web approval, register machine, auto-fetch userID/machineID
 *   enroll         --config <json>                           Submit Ed25519 proof-of-possession dynamic Worker registration to remote Control (requires Owner approval)
 *   set-model-key  --config <json> --key-file <0600 json>    Store user-supplied model API key / optional endpoint in WSL 0600 state (never bundled)
 *   pair           --config <json> --account-file <0600 json> Non-interactive isolated pairing helper
 *   run            --config <json>                           Start real Happy Automation Worker via packages/happy-cli/dist/daemon/automationMain.mjs
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { chmod, mkdir, open, rename, writeFile } from 'node:fs/promises';
import { createPrivateKey, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import {
  MODEL_PROVIDER_PRESETS,
  applyProviderRuntimeToState,
  bindHarnessProvider,
  deleteProviderProfile,
  loadProvidersState,
  runtimeEnvFilePath,
  saveProviderProfile,
  testProviderConnection,
} from './provider-runtime.mjs';

process.umask(0o077);

const __dirname = dirname(fileURLToPath(import.meta.url));
const runtimeRoot = __dirname;
const cliRequire = createRequire(join(runtimeRoot, 'packages/happy-cli/package.json'));

const DEFAULT_METHODS = [
  'machines.list',
  'sessions.list',
  'options.list',
  'tasks.create',
  'requests.get',
  'sessions.send',
  'sessions.status',
  'sessions.logs',
  'sessions.result',
  'sessions.cancel',
];

function parseArgs(argv) {
  const cmd = argv[0];
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const k = argv[i];
    if (k.startsWith('--') && argv[i + 1] !== undefined) {
      flags[k.slice(2)] = argv[++i];
    }
  }
  return { cmd, flags };
}

function logEvent(code, extra = {}) {
  process.stdout.write(JSON.stringify({ event: 'happy-win-worker', code, ts: new Date().toISOString(), ...extra }) + '\n');
}

async function writePrivate(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const fd = await open(tmp, 'wx', 0o600);
  try {
    await fd.writeFile(content, 'utf8');
    await fd.sync();
  } finally {
    await fd.close();
  }
  await rename(tmp, filePath);
}

async function readPrivateJson(filePath) {
  let fd;
  try {
    fd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
      throw new Error(`UNSAFE_PRIVATE_FILE:${filePath}`);
    }
    return JSON.parse(await fd.readFile('utf8'));
  } finally {
    await fd.close();
  }
}

/**
 * When user explicitly provides a custom CA cert, merge it with system root CAs
 * into a 0600 bundle so BOTH Node.js (NODE_EXTRA_CA_CERTS) and Rust Codex (SSL_CERT_FILE)
 * verify TLS strictly against system + explicitly trusted custom CA. Never disables TLS verification.
 */
async function configureCustomCa(cfg, stateDir) {
  if (!cfg.wslCaCertPath) return null;
  if (!existsSync(cfg.wslCaCertPath)) {
    throw new Error(`CUSTOM_CA_NOT_FOUND:${cfg.wslCaCertPath}`);
  }
  const customPem = readFileSync(cfg.wslCaCertPath, 'utf8');
  if (!customPem.includes('BEGIN CERTIFICATE')) {
    throw new Error('INVALID_CUSTOM_CA_PEM');
  }
  const systemBundlePath = '/etc/ssl/certs/ca-certificates.crt';
  const systemPem = existsSync(systemBundlePath) ? readFileSync(systemBundlePath, 'utf8') : '';
  const mergedPath = join(stateDir, 'ca-bundle.pem');
  await writePrivate(mergedPath, `${systemPem.trimEnd()}\n${customPem.trim()}\n`);
  process.env.NODE_EXTRA_CA_CERTS = cfg.wslCaCertPath;
  process.env.SSL_CERT_FILE = mergedPath;
  return mergedPath;
}

function injectBundledPath() {
  const bundledPaths = [
    join(runtimeRoot, 'node/bin'),
    join(runtimeRoot, 'codex/bin'),
    join(runtimeRoot, 'codex/codex-path'),
    join(runtimeRoot, 'packages/happy-cli/bin'),
  ].filter(p => existsSync(p));
  process.env.PATH = [...bundledPaths, process.env.PATH || '/usr/local/bin:/usr/bin:/bin'].join(':');
}

function resolveProjectPath(cfg) {
  let candidate = cfg.wslProjectDir || '';
  let mappedFromWindows = false;
  if (!candidate && cfg.windowsProjectDir) {
    mappedFromWindows = true;
    const raw = cfg.windowsProjectDir.trim();
    if (raw.startsWith('\\\\')) {
      throw new Error(`UNSUPPORTED_UNC_PATH:${raw}`);
    }
    try {
      candidate = execFileSync('wslpath', ['-u', raw], { encoding: 'utf8' }).trim();
    } catch {
      const m = /^([A-Za-z]):[\\/](.*)$/.exec(raw);
      if (!m) throw new Error(`UNSUPPORTED_WINDOWS_PROJECT_PATH:${raw}`);
      candidate = `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/').replace(/\/+$/, '')}`;
    }
  }
  if (!candidate || !candidate.startsWith('/')) {
    throw new Error(`INVALID_WSL_PROJECT_PATH:${candidate}`);
  }
  if (!existsSync(candidate)) {
    mkdirSync(candidate, { recursive: true });
  }
  const real = realpathSync(candidate);
  const st = statSync(real);
  if (!st.isDirectory()) throw new Error(`PROJECT_NOT_DIRECTORY:${real}`);
  let writable = false;
  try {
    accessSync(real, constants.R_OK | constants.W_OK | constants.X_OK);
    writable = true;
  } catch {
    writable = false;
  }
  const isDrvFs = /^\/mnt\/[a-z](\/|$)/.test(real);
  return {
    windowsProjectDir: cfg.windowsProjectDir || '',
    wslProjectDir: real,
    mappedFromWindows,
    isDrvFs,
    writable,
    modeOctal: (st.mode & 0o777).toString(8),
  };
}

function ensurePrivateExt4StateDir(stateDir) {
  if (!stateDir || !stateDir.startsWith('/')) {
    throw new Error(`INVALID_STATE_DIR:${stateDir}`);
  }
  if (/^\/mnt\/[a-z](\/|$)/.test(stateDir)) {
    throw new Error('STATE_DIR_MUST_BE_WSL_EXT4_NOT_DRVFS');
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const st = statSync(stateDir);
  if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
    throw new Error(`UNSAFE_STATE_DIR_PERMISSIONS:${stateDir}`);
  }
  return realpathSync(stateDir);
}

async function loadOrCreateIdentity(stateDir) {
  const credentialsDirectory = join(stateDir, 'credentials');
  await mkdir(credentialsDirectory, { recursive: true, mode: 0o700 });
  await chmod(credentialsDirectory, 0o700);
  const identityFile = join(credentialsDirectory, 'identity.json');
  let identity = await readPrivateJson(identityFile);
  if (!identity) {
    const passphrase = randomBytes(48).toString('base64url');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase },
    });
    identity = {
      publicKey,
      privateKey,
      passphrase,
      machineID: randomUUID(),
      machineKey: randomBytes(32).toString('base64'),
      createdAt: new Date().toISOString(),
    };
    await writePrivate(identityFile, JSON.stringify(identity, null, 2) + '\n');
  }
  const encryptedPKCS8 = join(credentialsDirectory, 'worker.pem');
  const passphraseCredential = 'worker-passphrase';
  await writePrivate(encryptedPKCS8, identity.privateKey);
  await writePrivate(join(credentialsDirectory, passphraseCredential), identity.passphrase);
  return {
    ...identity,
    secrets: {
      type: 'encrypted-pkcs8-credentials',
      credentialsDirectory,
      keys: {
        worker: { encryptedPKCS8, passphraseCredential },
      },
    },
  };
}

function whichBinary(name) {
  try {
    return execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function probeVersion(binPath, args = ['--version']) {
  try {
    return execFileSync(binPath, args, { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0] || '';
  } catch {
    return '';
  }
}

async function probeExecutors(stateDir, cfg = {}) {
  injectBundledPath();
  const home = process.env.HOME || '';
  const providersState = await loadProvidersState(stateDir, cfg);
  const modelEnv = await readPrivateJson(join(stateDir, 'model.env.json'));
  const codexBin = whichBinary('codex');
  let claudeBin = whichBinary('claude');
  let claudeBundled = false;
  if (!claudeBin) {
    try {
      const sdkDir = dirname(cliRequire.resolve('@anthropic-ai/claude-agent-sdk/package.json'));
      const cliJs = join(sdkDir, 'cli.js');
      if (existsSync(cliJs)) {
        claudeBin = cliJs;
        claudeBundled = true;
      }
    } catch {}
  }
  const agyBin = whichBinary('agy');
  const codebuddyBin = whichBinary('codebuddy');

  const boundCodex = providersState.bindings.codex
    ? providersState.profiles.find((p) => p.id === providersState.bindings.codex) || null
    : null;
  const boundClaude = providersState.bindings.claude
    ? providersState.profiles.find((p) => p.id === providersState.bindings.claude) || null
    : null;

  const codexAuth = Boolean(
    boundCodex?.hasApiKey ||
    modelEnv?.OPENAI_API_KEY ||
    process.env.OPENAI_API_KEY ||
    existsSync(join(stateDir, 'codex', 'auth.json')) ||
    (home && existsSync(join(home, '.codex', 'auth.json')))
  );
  const claudeAuth = Boolean(
    boundClaude?.hasApiKey ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.ANTHROPIC_AUTH_TOKEN ||
    (home && (existsSync(join(home, '.claude', '.credentials.json')) || existsSync(join(home, '.claude.json'))))
  );
  const agyAuth = Boolean(agyBin && home && existsSync(join(home, '.gemini')));

  return {
    codex: {
      installed: Boolean(codexBin),
      bundled: Boolean(codexBin && codexBin.startsWith(runtimeRoot)),
      path: codexBin || null,
      version: codexBin ? probeVersion(codexBin) : null,
      authenticated: codexAuth,
      authMode: boundCodex?.hasApiKey ? 'api_key' : 'official_login',
      boundProviderId: boundCodex?.id || null,
      boundProviderName: boundCodex?.name || null,
      boundModel: boundCodex?.defaultModel || null,
      supportedProtocols: ['openai-responses'],
      authSource: boundCodex?.hasApiKey
        ? `provider:${boundCodex.id}`
        : modelEnv?.OPENAI_API_KEY
          ? 'worker-private-key'
          : existsSync(join(stateDir, 'codex', 'auth.json'))
            ? 'worker-codex-auth'
            : process.env.OPENAI_API_KEY
              ? 'env'
              : (home && existsSync(join(home, '.codex', 'auth.json')))
                ? 'wsl-codex-home'
                : 'missing',
    },
    claude: {
      installed: Boolean(claudeBin),
      bundled: claudeBundled,
      path: claudeBin || null,
      version: claudeBin && !claudeBundled ? probeVersion(claudeBin) : (claudeBundled ? 'sdk-bundled' : null),
      authenticated: claudeAuth,
      authMode: boundClaude?.hasApiKey ? 'api_key' : 'official_login',
      boundProviderId: boundClaude?.id || null,
      boundProviderName: boundClaude?.name || null,
      boundModel: boundClaude?.defaultModel || null,
      supportedProtocols: ['anthropic-messages'],
      authSource: boundClaude?.hasApiKey
        ? `provider:${boundClaude.id}`
        : (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)
          ? 'env'
          : (home && (existsSync(join(home, '.claude', '.credentials.json')) || existsSync(join(home, '.claude.json'))))
            ? 'wsl-claude-home'
            : 'missing',
    },
    agy: {
      installed: Boolean(agyBin),
      path: agyBin || null,
      version: agyBin ? probeVersion(agyBin) : null,
      authenticated: agyAuth,
      supportedProtocols: [],
    },
    codebuddy: {
      installed: Boolean(codebuddyBin),
      path: codebuddyBin || null,
      version: codebuddyBin ? probeVersion(codebuddyBin) : null,
      authenticated: false,
      supportedProtocols: [],
    },
  };
}

function isWorkerRunning(stateDir) {
  const pidFile = join(stateDir, 'worker.pid');
  if (!existsSync(pidFile)) return { running: false, pid: null };
  const raw = readFileSync(pidFile, 'utf8').trim();
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 0) return { running: false, pid: null };
  try {
    process.kill(pid, 0);
    return { running: true, pid };
  } catch {
    return { running: false, pid: null };
  }
}

function buildRegistration(cfg, identity, projectInfo, executors, providersState = null) {
  const boundCodex = providersState?.bindings?.codex
    ? providersState.profiles.find((p) => p.id === providersState.bindings.codex)
    : null;
  const codexModels = boundCodex?.models?.length ? boundCodex.models : [cfg.model || 'gpt-6.1-sol'];
  const boundClaude = providersState?.bindings?.claude
    ? providersState.profiles.find((p) => p.id === providersState.bindings.claude)
    : null;
  const agents = [
    {
      agent: 'codex',
      modelSource: 'machine',
      models: codexModels,
      permissionModes: ['default', 'read-only', 'auto', 'safe-yolo', 'yolo'],
    },
  ];
  if (executors?.claude?.installed) {
    agents.push({
      agent: 'claude',
      modelSource: 'machine',
      models: boundClaude?.models?.length ? boundClaude.models : [],
      permissionModes: ['default', 'acceptEdits', 'bypassPermissions'],
    });
  }
  if (executors?.agy?.installed) {
    agents.push({
      agent: 'agy',
      modelSource: 'machine',
      models: [],
      permissionModes: ['default', 'bypassPermissions'],
    });
  }
  return {
    id: cfg.workerID,
    userID: cfg.userID || 'UNSET_USER_ID',
    name: cfg.workerName || `Windows WSL2 Worker (${cfg.instanceName || 'trial'})`,
    publicKey: identity.publicKey,
    machineID: identity.machineID,
    projects: [
      {
        id: cfg.projectID || 'win-trial-project',
        directory: projectInfo.wslProjectDir,
        sessionIDs: [],
      },
    ],
    methods: DEFAULT_METHODS,
    protocol: 1,
    launchOptions: { version: 1, agents },
    machineConcurrency: 1,
  };
}

async function writeExportedFiles(cfg, registration, statusObj, enrollmentObj) {
  if (cfg.exportRegistrationPath && registration) {
    await mkdir(dirname(cfg.exportRegistrationPath), { recursive: true });
    await writeFile(cfg.exportRegistrationPath, JSON.stringify(registration, null, 2) + '\n', 'utf8');
  }
  if (cfg.exportStatusPath && statusObj) {
    await mkdir(dirname(cfg.exportStatusPath), { recursive: true });
    await writeFile(cfg.exportStatusPath, JSON.stringify(statusObj, null, 2) + '\n', 'utf8');
  }
  if (cfg.exportEnrollmentPath && enrollmentObj !== undefined) {
    await mkdir(dirname(cfg.exportEnrollmentPath), { recursive: true });
    await writeFile(cfg.exportEnrollmentPath, JSON.stringify(enrollmentObj, null, 2) + '\n', 'utf8');
  }
}

async function buildStatusSummary(cfg, stateDir, identity, projectInfo, phase) {
  const owner = await readPrivateJson(join(stateDir, 'owner.json'));
  const enrollment = await readPrivateJson(join(stateDir, 'enrollment.json'));
  const providersState = await loadProvidersState(stateDir, cfg);
  const executors = await probeExecutors(stateDir, cfg);
  const proc = isWorkerRunning(stateDir);
  const paired = existsSync(join(stateDir, 'happy', 'access.key')) && Boolean(owner?.userID);
  const userID = owner?.userID || cfg.userID || 'UNSET_USER_ID';
  const registration = buildRegistration({ ...cfg, userID }, identity, projectInfo, executors, providersState);
  const statusObj = {
    phase: proc.running ? 'running' : phase || (paired ? 'paired' : 'initialized'),
    updatedAt: new Date().toISOString(),
    instanceName: cfg.instanceName || 'default',
    wslStateDir: stateDir,
    workerID: registration.id,
    machineID: registration.machineID,
    userID,
    remoteOrigin: cfg.remoteOrigin || '',
    relayURL: cfg.relayURL || (cfg.remoteOrigin ? `${cfg.remoteOrigin}/home-relay` : ''),
    controlEndpoint: cfg.controlEndpoint || (cfg.remoteOrigin ? `${cfg.remoteOrigin}/happy-control/v1` : ''),
    projectMapping: projectInfo,
    paired,
    workerProcess: proc,
    executors,
    providers: providersState,
    enrollment: enrollment || null,
    customCaActive: Boolean(cfg.wslCaCertPath && existsSync(cfg.wslCaCertPath)),
  };
  return { registration, statusObj, owner, executors, providersState };
}

async function cmdInit(cfg) {
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  await configureCustomCa(cfg, stateDir);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj } = await buildStatusSummary(cfg, stateDir, identity, projectInfo, 'initialized');
  await writePrivate(join(stateDir, 'registration.json'), JSON.stringify(registration, null, 2) + '\n');
  await writeExportedFiles(cfg, registration, statusObj);
  logEvent('INITIALIZED', {
    workerID: registration.id,
    machineID: registration.machineID,
    wslProjectDir: projectInfo.wslProjectDir,
    isDrvFs: projectInfo.isDrvFs,
  });
}

async function cmdProbe(cfg) {
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj } = await buildStatusSummary(cfg, stateDir, identity, projectInfo);
  await writeExportedFiles(cfg, registration, statusObj);
  process.stdout.write(JSON.stringify(statusObj, null, 2) + '\n');
}

async function configureModelRuntime(stateDir, cfg, { apiKey, model, modelApiBase }) {
  const chosenModel = model || cfg.model || 'gpt-6.1-sol';
  const rawBase = modelApiBase && String(modelApiBase).trim() ? String(modelApiBase).trim() : 'https://api.openai.com/v1';
  const isDeepSeek = rawBase.includes('deepseek.com');
  await saveProviderProfile(stateDir, cfg, {
    id: isDeepSeek ? 'deepseek-codex' : (modelApiBase ? 'custom-codex' : 'openai'),
    preset: isDeepSeek ? 'deepseek-codex' : (modelApiBase ? 'custom' : 'openai'),
    name: isDeepSeek ? 'DeepSeek (Codex)' : (modelApiBase ? '自定义 Responses' : 'OpenAI (Codex)'),
    protocol: 'openai-responses',
    baseUrl: rawBase,
    defaultModel: chosenModel,
    models: [chosenModel],
    apiKey,
    bindToHarness: 'codex',
  });
}

function describeEffectStatus(stateDir, executors) {
  const proc = isWorkerRunning(stateDir);
  if (!proc.running) {
    return {
      mode: 'worker_stopped',
      workerRunning: false,
      message: '配置已保存到 WSL2 私有目录（0600），启动 Worker 后生效。',
    };
  }
  const hasRuntimeEnv = existsSync(runtimeEnvFilePath(stateDir));
  return {
    mode: hasRuntimeEnv ? 'immediate_for_new_sessions' : 'restart_recommended',
    workerRunning: true,
    pid: proc.pid,
    message: hasRuntimeEnv
      ? '配置已保存并写入运行时投影：新发起的会话和派活将立即使用新配置，不会中断正在运行的任务。如新启用了之前未登记的执行器，可在空闲时重启 Worker 并刷新登记。'
      : '配置已保存：当前运行中的旧版 Worker 进程需在空闲时重启后生效。',
    claudeInstalled: Boolean(executors?.claude?.installed),
  };
}

async function cmdListProviders(cfg) {
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  const state = await loadProvidersState(stateDir, cfg);
  const executors = await probeExecutors(stateDir, cfg);
  const effectStatus = describeEffectStatus(stateDir, executors);
  process.stdout.write(JSON.stringify({
    ok: true,
    state,
    presets: MODEL_PROVIDER_PRESETS,
    executors,
    effectStatus,
  }, null, 2) + '\n');
}

async function cmdSaveProvider(cfg, payloadFile) {
  if (!payloadFile) throw new Error('PAYLOAD_FILE_REQUIRED');
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  const payload = await readPrivateJson(payloadFile);
  const { state, profile } = await saveProviderProfile(stateDir, cfg, payload);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj, executors } = await buildStatusSummary(cfg, stateDir, identity, projectInfo);
  await writeExportedFiles(cfg, registration, statusObj);
  process.stdout.write(JSON.stringify({
    ok: true,
    state,
    profile,
    executors,
    effectStatus: describeEffectStatus(stateDir, executors),
  }, null, 2) + '\n');
}

async function cmdBindProvider(cfg, payloadFile) {
  if (!payloadFile) throw new Error('PAYLOAD_FILE_REQUIRED');
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  const payload = await readPrivateJson(payloadFile);
  const { state } = await bindHarnessProvider(stateDir, cfg, payload);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj, executors } = await buildStatusSummary(cfg, stateDir, identity, projectInfo);
  await writeExportedFiles(cfg, registration, statusObj);
  process.stdout.write(JSON.stringify({
    ok: true,
    state,
    executors,
    effectStatus: describeEffectStatus(stateDir, executors),
  }, null, 2) + '\n');
}

async function cmdDeleteProvider(cfg, payloadFile) {
  if (!payloadFile) throw new Error('PAYLOAD_FILE_REQUIRED');
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  const payload = await readPrivateJson(payloadFile);
  if (!payload || typeof payload.id !== 'string' || !payload.id.trim()) throw new Error('PROVIDER_ID_REQUIRED');
  const { state } = await deleteProviderProfile(stateDir, cfg, payload.id.trim());
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj, executors } = await buildStatusSummary(cfg, stateDir, identity, projectInfo);
  await writeExportedFiles(cfg, registration, statusObj);
  process.stdout.write(JSON.stringify({
    ok: true,
    state,
    executors,
    effectStatus: describeEffectStatus(stateDir, executors),
  }, null, 2) + '\n');
}

async function cmdTestProvider(cfg, payloadFile) {
  if (!payloadFile) throw new Error('PAYLOAD_FILE_REQUIRED');
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  await configureCustomCa(cfg, stateDir);
  const payload = await readPrivateJson(payloadFile);
  const result = await testProviderConnection(stateDir, cfg, payload);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

async function cmdSetModelKey(cfg, keyFile) {
  if (!keyFile) throw new Error('KEY_FILE_REQUIRED');
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  const data = await readPrivateJson(keyFile);
  if (!data || typeof data.apiKey !== 'string' || !data.apiKey.trim()) throw new Error('INVALID_MODEL_KEY_FILE');
  await configureModelRuntime(stateDir, cfg, {
    apiKey: data.apiKey.trim(),
    model: data.model || cfg.model,
    modelApiBase: data.modelApiBase || '',
  });
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj } = await buildStatusSummary(cfg, stateDir, identity, projectInfo);
  await writeExportedFiles(cfg, registration, statusObj);
  logEvent('MODEL_KEY_SAVED', { model: data.model || cfg.model || 'gpt-6.1-sol', hasCustomBase: Boolean(data.modelApiBase) });
}

/**
 * Reuses existing Happy terminal Web pairing (/v1/auth/request + /terminal/connect#key=...)
 * and automationMetadataMain (--preflight) to automatically fetch userID & machineID.
 */
async function cmdWebPair(cfg, timeoutMs = 180000) {
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  await configureCustomCa(cfg, stateDir);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const relayURL = (cfg.relayURL || `${cfg.remoteOrigin}${cfg.relayPath || '/home-relay'}`).replace(/\/+$/, '');
  if (!relayURL.startsWith('https://')) throw new Error('HTTPS_RELAY_REQUIRED');

  const tweetnacl = cliRequire('tweetnacl');
  const ephemeralSecret = new Uint8Array(randomBytes(32));
  const keypair = tweetnacl.box.keyPair.fromSecretKey(ephemeralSecret);
  const pubBase64 = Buffer.from(keypair.publicKey).toString('base64');
  const pubBase64Url = Buffer.from(keypair.publicKey).toString('base64url');

  const reqInit = async () => {
    const res = await fetch(`${relayURL.replace(/\/+$/, '')}/v1/auth/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Happy-Client': 'win-worker-pair/1' },
      body: JSON.stringify({ publicKey: pubBase64, supportsV2: true }),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`AUTH_REQUEST_HTTP_${res.status}`);
    return res.json();
  };

  await reqInit();
  logEvent('PAIR_REQUEST_CREATED', {
    publicKeyBase64Url: pubBase64Url,
    connectPath: `/terminal/connect#key=${pubBase64Url}`,
    mobileUrl: `happy://terminal?${pubBase64Url}`,
  });

  const deadline = Date.now() + Number(timeoutMs || 180000);
  let authorized = null;
  while (Date.now() < deadline) {
    await delay(1000);
    const polled = await reqInit();
    if (polled?.state === 'authorized' && polled.token && polled.response) {
      authorized = polled;
      break;
    }
  }
  if (!authorized) throw new Error('PAIR_TIMEOUT');

  const bundle = Buffer.from(authorized.response, 'base64');
  const ephPub = new Uint8Array(bundle.subarray(0, 32));
  const nonce = new Uint8Array(bundle.subarray(32, 32 + tweetnacl.box.nonceLength));
  const cipher = new Uint8Array(bundle.subarray(32 + tweetnacl.box.nonceLength));
  const decrypted = tweetnacl.box.open(cipher, nonce, ephPub, keypair.secretKey);
  if (!decrypted) throw new Error('PAIR_DECRYPT_FAILED');

  const happyHomeDirectory = join(stateDir, 'happy');
  await mkdir(happyHomeDirectory, { recursive: true, mode: 0o700 });
  process.env.HAPPY_HOME_DIR = happyHomeDirectory;
  process.env.HAPPY_SERVER_URL = relayURL;

  const { automationMetadataMain, registerSingleHostWorker } = await import(join(runtimeRoot, 'packages/happy-cli/dist/daemon/automationMain.mjs'));

  if (decrypted.length === 32) {
    await registerSingleHostWorker({
      relayURL,
      happyHomeDirectory,
      token: authorized.token,
      secret: Buffer.from(decrypted),
      machineId: identity.machineID,
      machineKey: Buffer.from(identity.machineKey, 'base64'),
    });
  } else if (decrypted[0] === 0 && decrypted.length >= 33) {
    // V2 dataKey response: 0x00 || 32-byte account content public key (never exposes account master secret)
    const contentPublicKey = new Uint8Array(decrypted.subarray(1, 33));
    await registerSingleHostWorker({
      relayURL,
      happyHomeDirectory,
      token: authorized.token,
      contentPublicKey,
      machineId: identity.machineID,
      machineKey: Buffer.from(identity.machineKey, 'base64'),
    });
  } else {
    throw new Error('UNSUPPORTED_PAIR_RESPONSE_FORMAT');
  }

  // Verify and auto-discover userID & machineID via existing automationMetadataMain!
  const meta = await automationMetadataMain(['--expected-relay', relayURL]);
  const { userID, machineID } = meta.data;
  await writePrivate(join(stateDir, 'owner.json'), JSON.stringify({ userID, machineID, pairedAt: new Date().toISOString(), method: 'web-terminal-pair' }, null, 2) + '\n');

  const { registration, statusObj } = await buildStatusSummary({ ...cfg, userID }, stateDir, identity, projectInfo, 'paired');
  await writePrivate(join(stateDir, 'registration.json'), JSON.stringify(registration, null, 2) + '\n');
  await writeExportedFiles(cfg, registration, statusObj);
  logEvent('PAIRED', { workerID: registration.id, machineID, userID, method: 'web-terminal-pair' });
}

/**
 * Submit signed Proof-of-Possession dynamic Worker registration to remote Control.
 * Control holds it as `pending` until the Owner explicitly approves it in Happy Web.
 */
async function cmdEnroll(cfg) {
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  await configureCustomCa(cfg, stateDir);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const owner = await readPrivateJson(join(stateDir, 'owner.json'));
  const access = await readPrivateJson(join(stateDir, 'happy', 'access.key'));
  if (!owner?.userID || !access?.token) {
    throw new Error('WORKER_NOT_PAIRED_BEFORE_ENROLL');
  }
  const executors = await probeExecutors(stateDir);
  const registration = buildRegistration({ ...cfg, userID: owner.userID }, identity, projectInfo, executors);
  const endpoint = cfg.controlEndpoint || `${cfg.remoteOrigin}/happy-control/v1`;
  const origin = new URL(endpoint).origin;

  const { signWorkerRegistrationProof } = await import(join(runtimeRoot, 'packages/happy-agent/dist/automation/rest/index.mjs'));
  const privateKey = createPrivateKey({
    key: identity.privateKey,
    format: 'pem',
    passphrase: identity.passphrase,
  });
  const proof = signWorkerRegistrationProof(owner.userID, registration, privateKey);

  const res = await fetch(`${endpoint}/workers/registrations`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${access.token}`,
      Origin: origin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ registration, proof }),
    signal: AbortSignal.timeout(15000),
  });
  const payload = await res.json();
  if (!res.ok || !payload.ok) {
    const code = payload?.error?.code || `HTTP_${res.status}`;
    throw new Error(`ENROLL_REJECTED:${code}`);
  }
  const enrollment = payload.data;
  await writePrivate(join(stateDir, 'enrollment.json'), JSON.stringify(enrollment, null, 2) + '\n');
  await writePrivate(join(stateDir, 'registration.json'), JSON.stringify(registration, null, 2) + '\n');
  const { statusObj } = await buildStatusSummary({ ...cfg, userID: owner.userID }, stateDir, identity, projectInfo, 'enrolled-pending');
  await writeExportedFiles(cfg, registration, statusObj, enrollment);
  logEvent('ENROLLMENT_SUBMITTED', {
    enrollmentID: enrollment.id,
    state: enrollment.state,
    workerID: registration.id,
    machineID: registration.machineID,
    workerFingerprint: enrollment.workerFingerprint,
  });
}

async function cmdPair(cfg, accountFile) {
  if (!accountFile) throw new Error('ACCOUNT_FILE_REQUIRED');
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  await configureCustomCa(cfg, stateDir);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const account = await readPrivateJson(accountFile);
  if (!account || !account.userID || !account.token || !account.secret) {
    throw new Error('INVALID_ACCOUNT_FILE');
  }
  const happyHomeDirectory = join(stateDir, 'happy');
  await mkdir(happyHomeDirectory, { recursive: true, mode: 0o700 });
  const relayURL = (cfg.relayURL || `${cfg.remoteOrigin}${cfg.relayPath || '/home-relay'}`).replace(/\/+$/, '');
  process.env.HAPPY_HOME_DIR = happyHomeDirectory;
  process.env.HAPPY_SERVER_URL = relayURL;

  const { registerSingleHostWorker } = await import(join(runtimeRoot, 'packages/happy-cli/dist/daemon/automationMain.mjs'));
  await registerSingleHostWorker({
    relayURL,
    happyHomeDirectory,
    token: account.token,
    secret: Buffer.from(account.secret, 'base64'),
    machineId: identity.machineID,
    machineKey: Buffer.from(identity.machineKey, 'base64'),
  });

  await writePrivate(join(stateDir, 'owner.json'), JSON.stringify({ userID: account.userID, machineID: identity.machineID, pairedAt: new Date().toISOString() }, null, 2) + '\n');

  if (account.apiKey) {
    await configureModelRuntime(stateDir, cfg, {
      apiKey: account.apiKey,
      model: account.model || cfg.model,
      modelApiBase: account.modelApiBase || '',
    });
  }

  const { registration, statusObj } = await buildStatusSummary({ ...cfg, userID: account.userID }, stateDir, identity, projectInfo, 'paired');
  await writePrivate(join(stateDir, 'registration.json'), JSON.stringify(registration, null, 2) + '\n');
  await writeExportedFiles(cfg, registration, statusObj);
  logEvent('PAIRED', { workerID: registration.id, machineID: registration.machineID, userID: account.userID });
}

async function cmdRun(cfg) {
  const stateDir = ensurePrivateExt4StateDir(cfg.wslStateDir);
  await configureCustomCa(cfg, stateDir);
  injectBundledPath();
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const owner = await readPrivateJson(join(stateDir, 'owner.json'));
  const userID = cfg.userID || owner?.userID;
  if (!userID || userID === 'UNSET_USER_ID') {
    throw new Error('WORKER_NOT_PAIRED_USER_ID_MISSING');
  }
  const happyHomeDirectory = join(stateDir, 'happy');
  if (!existsSync(join(happyHomeDirectory, 'access.key'))) {
    throw new Error('WORKER_NOT_PAIRED_ACCESS_KEY_MISSING');
  }
  const relayURL = (cfg.relayURL || `${cfg.remoteOrigin}${cfg.relayPath || '/home-relay'}`).replace(/\/+$/, '');
  const endpoint = cfg.controlEndpoint || `${cfg.remoteOrigin}/happy-control/v1`;
  const providersState = await loadProvidersState(stateDir, cfg);
  const runtimeEnv = await applyProviderRuntimeToState(stateDir, cfg, providersState);
  const executors = await probeExecutors(stateDir, cfg);
  const registration = buildRegistration({ ...cfg, userID }, identity, projectInfo, executors, providersState);

  process.env.HAPPY_HOME_DIR = happyHomeDirectory;
  process.env.HAPPY_SERVER_URL = relayURL;
  process.env.HAPPY_PROVIDER_RUNTIME_ENV_FILE = runtimeEnvFilePath(stateDir);

  for (const agentKey of ['codex', 'claude']) {
    const entry = runtimeEnv.byAgent?.[agentKey];
    if (!entry) continue;
    for (const key of entry.unset || []) delete process.env[key];
    for (const [key, val] of Object.entries(entry.set || {})) process.env[key] = val;
  }

  const workerConfigPath = join(stateDir, 'worker.json');
  const workerConfig = {
    version: 1,
    role: 'worker',
    endpoint,
    relayURL,
    happyHomeDirectory,
    identityRef: 'worker',
    registration,
    secrets: identity.secrets,
  };
  await writePrivate(workerConfigPath, JSON.stringify(workerConfig, null, 2) + '\n');
  await writePrivate(join(stateDir, 'registration.json'), JSON.stringify(registration, null, 2) + '\n');

  const { statusObj } = await buildStatusSummary({ ...cfg, userID }, stateDir, identity, projectInfo, 'running');
  statusObj.workerProcess = { running: true, pid: process.pid };
  await writeExportedFiles(cfg, registration, statusObj);
  logEvent('WORKER_STARTING', {
    pid: process.pid,
    workerID: registration.id,
    machineID: registration.machineID,
    endpoint,
    wslProjectDir: projectInfo.wslProjectDir,
    hasSslCertFile: Boolean(process.env.SSL_CERT_FILE),
  });

  const { automationWorkerMain } = await import(join(runtimeRoot, 'packages/happy-cli/dist/daemon/automationMain.mjs'));
  await automationWorkerMain(['--config', workerConfigPath], runtimeEnv.byAgent?.codex?.defaultModel || cfg.model || 'gpt-6.1-sol');
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
try {
  if (!flags.config) throw new Error('CONFIG_FLAG_REQUIRED');
  const cfg = JSON.parse(readFileSync(flags.config, 'utf8'));
  if (cmd === 'init') await cmdInit(cfg);
  else if (cmd === 'probe') await cmdProbe(cfg);
  else if (cmd === 'web-pair') await cmdWebPair(cfg, flags['timeout-ms']);
  else if (cmd === 'enroll') await cmdEnroll(cfg);
  else if (cmd === 'set-model-key') await cmdSetModelKey(cfg, flags['key-file']);
  else if (cmd === 'list-providers') await cmdListProviders(cfg);
  else if (cmd === 'save-provider') await cmdSaveProvider(cfg, flags['payload-file']);
  else if (cmd === 'bind-provider') await cmdBindProvider(cfg, flags['payload-file']);
  else if (cmd === 'delete-provider') await cmdDeleteProvider(cfg, flags['payload-file']);
  else if (cmd === 'test-provider') await cmdTestProvider(cfg, flags['payload-file']);
  else if (cmd === 'pair') await cmdPair(cfg, flags['account-file']);
  else if (cmd === 'run') await cmdRun(cfg);
  else throw new Error('Usage: worker-bootstrap.mjs <init|probe|web-pair|enroll|set-model-key|list-providers|save-provider|bind-provider|delete-provider|test-provider|pair|run> --config <path>');
} catch (err) {
  logEvent('ERROR', { message: err?.message || String(err) });
  process.stderr.write((err?.stack || String(err)) + '\n');
  process.exitCode = 1;
}
