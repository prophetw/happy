#!/usr/bin/env node
/**
 * Happy Worker Bootstrap (Dual-Mode: Native Windows default OR optional WSL2 Linux ext4)
 *
 * Commands:
 *   init           --config <json>                           Generate independent Ed25519 identity + machineID and export worker-registration.json
 *   probe          --config <json>                           Probe executors (codex/claude/agy/codebuddy), auth state, pairing, project mapping, and Worker PID
 *   web-pair       --config <json> [--timeout-ms 180000]     Start standard Happy /v1/auth/request terminal pairing, print connectPath, wait for Web approval, register machine, auto-fetch userID/machineID
 *   enroll         --config <json>                           Submit Ed25519 proof-of-possession dynamic Worker registration to remote Control (requires Owner approval)
 *   set-model-key  --config <json> --key-file <private json> Store user-supplied model API key / optional endpoint in private state (never bundled)
 *   list-providers --config <json>                           List BYOK providers + local executor discovery
 *   save-provider  --config <json> --payload-file <json>     Save provider profile & project runtime env
 *   bind-provider  --config <json> --payload-file <json>     Bind/unbind provider for codex/claude
 *   delete-provider --config <json> --payload-file <json>    Delete provider profile
 *   test-provider  --config <json> --payload-file <json>     Protocol-matched provider connection test
 *   pair           --config <json> --account-file <json>     Non-interactive isolated pairing helper
 *   run            --config <json>                           Start real Happy Automation Worker via packages/happy-cli/dist/daemon/automationMain.mjs
 */
import { writeFileSync, renameSync, accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { chmod, mkdir, open, rename, writeFile } from 'node:fs/promises';
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import os from 'node:os';
import tls from 'node:tls';
import { basename, delimiter, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import {
  MODEL_PROVIDER_PRESETS,
  applyProviderRuntimeToState,
  bindHarnessProvider,
  buildLocalDotModelCatalog,
  codexEnrollmentPolicy,
  isLegacyCodexDefaultPolicy,
  upgradeLegacyCodexPolicy,
  deleteProviderProfile,
  loadProvidersState,
  runtimeEnvFilePath,
  saveProviderProfile,
  syncLocalDotModelCatalog,
  testProviderConnection,
  validateProviderBaseUrl,
} from './provider-runtime.mjs';

const IS_WIN = process.platform === 'win32';
if (!IS_WIN) {
  process.umask(0o077);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const runtimeRoot = __dirname;
const cliRequire = createRequire(join(runtimeRoot, 'packages', 'happy-cli', 'package.json'));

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
    if (k.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k.slice(2)] = argv[++i];
      } else {
        flags[k.slice(2)] = true;
      }
    }
  }
  return { cmd, flags };
}

function logEvent(code, extra = {}) {
  process.stdout.write(JSON.stringify({ event: 'happy-win-worker', code, ts: new Date().toISOString(), ...extra }) + '\n');
}

function importLocalModule(absPath) {
  return import(pathToFileURL(absPath).href);
}

async function writePrivate(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  if (!IS_WIN) {
    await chmod(dirname(filePath), 0o700).catch(() => {});
  }
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const fd = await open(tmp, 'wx', 0o600);
  try {
    await fd.writeFile(content, 'utf8');
    await fd.sync();
  } finally {
    await fd.close();
  }
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tmp, filePath);
        break;
      } catch (err) {
        if (!IS_WIN || attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) throw err;
        await delay(50 * (attempt + 1));
      }
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

async function readPrivateJson(filePath) {
  if (IS_WIN) {
    try {
      if (lstatSync(filePath).isSymbolicLink()) {
        throw new Error(`UNSAFE_PRIVATE_FILE:${filePath}`);
      }
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }
  let fd;
  try {
    const flags = constants.O_RDONLY | (IS_WIN ? 0 : constants.O_NOFOLLOW);
    fd = await open(filePath, flags);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (IS_WIN && (err.code === 'EPERM' || err.code === 'EACCES')) {
      const wrapped = new Error(`STATE_ACL_EPERM:${filePath}`);
      wrapped.code = err.code;
      wrapped.cause = err;
      throw wrapped;
    }
    throw err;
  }
  try {
    const info = await fd.stat();
    if (!info.isFile()) {
      throw new Error(`UNSAFE_PRIVATE_FILE:${filePath}`);
    }
    if (!IS_WIN) {
      if (info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
        throw new Error(`UNSAFE_PRIVATE_FILE:${filePath}`);
      }
    }
    return JSON.parse(await fd.readFile('utf8'));
  } finally {
    await fd.close();
  }
}

let cachedWindowsUserSid = null;
function getCurrentWindowsUserSid() {
  if (cachedWindowsUserSid) return cachedWindowsUserSid;
  const out = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  }).trim();
  const match = out.match(/S-\d+-\d+(?:-\d+)+/);
  if (!match) throw new Error('WINDOWS_SID_UNAVAILABLE');
  cachedWindowsUserSid = match[0];
  return cachedWindowsUserSid;
}

function resolveAclHelperScript(cfg = {}) {
  const candidates = [
    resolve(runtimeRoot, '..', 'scripts', 'acl-helpers.ps1'),
    cfg.windowsRuntimeDir ? resolve(cfg.windowsRuntimeDir, '..', 'scripts', 'acl-helpers.ps1') : '',
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function repairWindowsPrivateStateAcl(dirPath, { verifyOnly = false, createIfMissing = false, cfg = {} } = {}) {
  if (!IS_WIN) {
    return {
      ok: true,
      code: 'OK',
      method: 'posix-0700',
      repairedDirs: 0,
      repairedFiles: 0,
      unreadableFiles: [],
      foreignOwnerPaths: [],
      skippedReparsePoints: [],
    };
  }
  const helperPath = resolveAclHelperScript(cfg);
  if (helperPath) {
    const psCmd = [
      `$ErrorActionPreference = 'Stop'`,
      `. $env:HAPPY_ACL_HELPER`,
      `$res = Repair-WindowsPrivateStateAcl -DirPath $env:HAPPY_ACL_TARGET ${verifyOnly ? '-VerifyOnly' : ''} ${createIfMissing ? '-CreateIfMissing' : ''}`,
      `$res | ConvertTo-Json -Depth 6 -Compress`,
    ].join('; ');
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd];
    const options = {
      encoding: 'utf8',
      timeout: 45000,
      windowsHide: true,
      env: { ...process.env, HAPPY_ACL_HELPER: helperPath, HAPPY_ACL_TARGET: dirPath },
    };
    // A populated Codex home can contain thousands of files. Do not stall
    // worker heartbeats or the Relay connection during the full startup audit.
    if (verifyOnly) {
      return promisify(execFile)('powershell.exe', args, { ...options, timeout: 90000 })
        .then(({ stdout }) => ({ method: 'ntfs-dotnet-acl', ...JSON.parse(stdout) }));
    }
    const out = execFileSync('powershell.exe', args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    const parsed = JSON.parse(out);
    return { method: 'ntfs-dotnet-acl', ...parsed };
  }
  // Fallback when helper script is unavailable: ONLY harden root dir (NEVER /T with (OI)(CI) on files!)
  const sid = getCurrentWindowsUserSid();
  if (!verifyOnly) {
    execFileSync('icacls.exe', [dirPath, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }
  return {
    ok: true,
    code: 'OK',
    method: 'ntfs-icacls-root',
    ownerSid: sid,
    repairedDirs: verifyOnly ? 0 : 1,
    repairedFiles: 0,
    unreadableFiles: [],
    foreignOwnerPaths: [],
    skippedReparsePoints: [],
  };
}

function hardenWindowsPrivateDirectoryAcl(dirPath, cfg = {}) {
  if (!IS_WIN) return { hardened: false, method: 'posix-mode' };
  const result = repairWindowsPrivateStateAcl(dirPath, { verifyOnly: false, createIfMissing: true, cfg });
  if (!result.ok) {
    throw new Error(`STATE_ACL_HARDEN_FAILED:${result.code || 'UNKNOWN'}`);
  }
  return {
    hardened: true,
    method: result.method || 'ntfs-dotnet-acl',
    ownerSid: result.ownerSid || getCurrentWindowsUserSid(),
    repairedDirs: result.repairedDirs || 0,
    repairedFiles: result.repairedFiles || 0,
  };
}

function listUnreadableCriticalStateFiles(dirPath) {
  const relativeFiles = [
    join('credentials', 'identity.json'),
    join('credentials', 'worker.pem'),
    join('credentials', 'worker-passphrase'),
    'registration.json',
    'owner.json',
    'enrollment.json',
    'providers.json',
    'worker.json',
    join('happy', 'access.key'),
    join('happy', 'settings.json'),
  ];
  const unreadable = [];
  for (const rel of relativeFiles) {
    const full = join(dirPath, rel);
    if (!existsSync(full)) continue;
    try {
      accessSync(full, constants.R_OK);
    } catch {
      unreadable.push(rel);
    }
  }
  return unreadable;
}

function verifyWindowsPrivateDirectoryAcl(dirPath) {
  if (!IS_WIN) return { ok: true, method: 'posix-0700', unreadableFiles: [] };
  const unreadableFiles = listUnreadableCriticalStateFiles(dirPath);
  try {
    const out = execFileSync('icacls.exe', [dirPath], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const broadPattern = /(Everyone|BUILTIN\\Users|NT AUTHORITY\\Authenticated Users|\\Users:)/i;
    const rootClean = !broadPattern.test(out);
    const ok = rootClean && unreadableFiles.length === 0;
    return {
      ok,
      method: 'ntfs-icacls',
      rootClean,
      unreadableFiles,
      reason: !rootClean ? 'BROAD_ACL' : (unreadableFiles.length > 0 ? 'UNREADABLE_STATE_FILES' : null),
    };
  } catch {
    return { ok: false, method: 'ntfs-icacls-error', rootClean: false, unreadableFiles, reason: 'ACL_CHECK_ERROR' };
  }
}

/**
 * When user explicitly provides a custom CA cert, merge it with system root CAs
 * into a private bundle so BOTH Node.js (NODE_EXTRA_CA_CERTS) and Rust Codex (SSL_CERT_FILE)
 * verify TLS strictly against system + explicitly trusted custom CA. Never disables TLS verification.
 */
async function configureCustomCa(cfg, stateDir) {
  const caPath = IS_WIN ? (cfg.caCertPath || '') : (cfg.wslCaCertPath || '');
  if (!caPath) return null;
  if (!existsSync(caPath)) {
    throw new Error(`CUSTOM_CA_NOT_FOUND:${caPath}`);
  }
  const customPem = readFileSync(caPath, 'utf8');
  if (!customPem.includes('BEGIN CERTIFICATE')) {
    throw new Error('INVALID_CUSTOM_CA_PEM');
  }
  let systemPem = '';
  if (IS_WIN) {
    systemPem = Array.isArray(tls.rootCertificates) ? tls.rootCertificates.join('\n') : '';
  } else {
    const systemBundlePath = '/etc/ssl/certs/ca-certificates.crt';
    systemPem = existsSync(systemBundlePath) ? readFileSync(systemBundlePath, 'utf8') : '';
  }
  const mergedPath = join(stateDir, 'ca-bundle.pem');
  await writePrivate(mergedPath, `${systemPem.trimEnd()}\n${customPem.trim()}\n`);
  process.env.NODE_EXTRA_CA_CERTS = caPath;
  process.env.SSL_CERT_FILE = mergedPath;
  return mergedPath;
}

function getWindowsRuntimeBase(cfg = {}) {
  if (cfg.windowsRuntimeDir && existsSync(cfg.windowsRuntimeDir)) {
    return cfg.windowsRuntimeDir;
  }
  const sibling = resolve(runtimeRoot, '..', 'runtime-win');
  if (existsSync(sibling)) return sibling;
  return dirname(process.execPath);
}

function injectBundledPath(cfg = {}) {
  if (IS_WIN) {
    const winRuntimeDir = getWindowsRuntimeBase(cfg);
    const home = os.homedir() || process.env.USERPROFILE || '';
    const front = [
      dirname(process.execPath),
      winRuntimeDir,
      join(winRuntimeDir, 'codex', 'bin'),
      join(winRuntimeDir, 'codex', 'codex-path'),
      join(runtimeRoot, 'packages', 'happy-cli', 'bin'),
    ].filter(p => p && existsSync(p));

    const existing = (process.env.PATH || process.env.Path || '')
      .split(';')
      .map(s => s.trim())
      .filter(Boolean);

    const commonUserBins = [
      process.env.APPDATA ? join(process.env.APPDATA, 'npm') : '',
      home ? join(home, 'AppData', 'Roaming', 'npm') : '',
      home ? join(home, '.local', 'bin') : '',
      home ? join(home, '.cargo', 'bin') : '',
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'antigravity-cli') : '',
    ].filter(p => p && existsSync(p));

    const merged = [];
    const seen = new Set();
    for (const dir of [...front, ...existing, ...commonUserBins]) {
      const key = dir.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(dir);
    }
    const joined = merged.join(delimiter);
    process.env.PATH = joined;
    process.env.Path = joined;
    return;
  }

  const bundledPaths = [
    join(runtimeRoot, 'node/bin'),
    join(runtimeRoot, 'codex/bin'),
    join(runtimeRoot, 'codex/codex-path'),
    join(runtimeRoot, 'packages/happy-cli/bin'),
  ].filter(p => existsSync(p));
  process.env.PATH = [...bundledPaths, process.env.PATH || '/usr/local/bin:/usr/bin:/bin'].join(':');
}

function resolveProjectPath(cfg) {
  if (IS_WIN) {
    const raw = String(cfg.windowsProjectDir || '').trim();
    if (!raw) throw new Error('INVALID_WINDOWS_PROJECT_PATH:empty');
    if (raw.startsWith('\\\\')) {
      throw new Error(`UNSUPPORTED_UNC_PATH:${raw}`);
    }
    if (!/^[A-Za-z]:[\\/]/.test(raw)) {
      throw new Error(`UNSUPPORTED_WINDOWS_PROJECT_PATH:${raw}`);
    }
    const resolved = resolve(raw);
    if (!existsSync(resolved)) {
      mkdirSync(resolved, { recursive: true });
    }
    const real = realpathSync(resolved);
    const st = statSync(real);
    if (!st.isDirectory()) throw new Error(`PROJECT_NOT_DIRECTORY:${real}`);
    let writable = false;
    try {
      accessSync(real, constants.R_OK | constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
    return {
      runtimeMode: 'windows',
      windowsProjectDir: real,
      effectiveProjectDir: real,
      wslProjectDir: '',
      mappedFromWindows: false,
      isDrvFs: false,
      writable,
    };
  }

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
    runtimeMode: 'wsl2',
    windowsProjectDir: cfg.windowsProjectDir || '',
    effectiveProjectDir: real,
    wslProjectDir: real,
    mappedFromWindows,
    isDrvFs,
    writable,
    modeOctal: (st.mode & 0o777).toString(8),
  };
}

function ensurePrivateStateDir(cfg, { hardenAcl = false } = {}) {
  if (IS_WIN) {
    const raw = String(cfg.windowsStateDir || '').trim();
    if (!raw || raw.startsWith('\\\\') || !/^[A-Za-z]:[\\/]/.test(raw)) {
      throw new Error(`INVALID_WINDOWS_STATE_DIR:${raw}`);
    }
    const resolved = resolve(raw);
    const existed = existsSync(resolved);
    if (!existed) {
      // Let acl-helpers create and immediately pin Owner + protected DACL to current user SID
      // (prevents FOREIGN_OWNER_STATE_DIR under elevated Administrator tokens).
      hardenWindowsPrivateDirectoryAcl(resolved, cfg);
    }
    if (!existsSync(resolved)) {
      mkdirSync(resolved, { recursive: true });
    }
    if (lstatSync(resolved).isSymbolicLink()) {
      throw new Error(`UNSAFE_STATE_DIR_SYMLINK:${resolved}`);
    }
    const real = realpathSync(resolved);
    if (hardenAcl && existed) {
      hardenWindowsPrivateDirectoryAcl(real, cfg);
    }
    return real;
  }

  const stateDir = cfg.wslStateDir;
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

function effectiveWorkerId(cfg, identity) {
  if (typeof identity?.workerID === 'string' && identity.workerID.trim()) {
    return identity.workerID.trim();
  }
  return cfg.workerID;
}

function allocateFreshWorkerId(baseWorkerID, seed) {
  const base = String(baseWorkerID || 'win-worker')
    .trim()
    .replace(/-r[0-9a-f]{10}$/i, '')
    .replace(/-[0-9a-f]{12}$/i, '')
    .slice(0, 48)
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/-+$/, '') || 'win-worker';
  const suffix = createHash('sha256').update(`happy-worker-id:${seed}`).digest('hex').slice(0, 10);
  return `${base}-r${suffix}`;
}

async function loadOrCreateIdentity(stateDir, options = {}) {
  const credentialsDirectory = join(stateDir, 'credentials');
  await mkdir(credentialsDirectory, { recursive: true, mode: 0o700 });
  if (!IS_WIN) {
    await chmod(credentialsDirectory, 0o700);
  }
  const identityFile = join(credentialsDirectory, 'identity.json');
  let identity = await readPrivateJson(identityFile);
  if (!identity) {
    const passphrase = randomBytes(48).toString('base64url');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase },
    });
    const machineID = randomUUID();
    identity = {
      publicKey,
      privateKey,
      passphrase,
      machineID,
      machineKey: randomBytes(32).toString('base64'),
      ...(options.freshWorkerBase ? { workerID: allocateFreshWorkerId(options.freshWorkerBase, `${machineID}:${publicKey}`) } : {}),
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
      credentialsDirectory: realpathSync(credentialsDirectory),
      keys: {
        worker: { encryptedPKCS8: realpathSync(encryptedPKCS8), passphraseCredential },
      },
    },
  };
}

function findBinaryOnPath(name, skipPrefixes = []) {
  if (IS_WIN) {
    const dirs = (process.env.PATH || process.env.Path || '')
      .split(';')
      .map(s => s.trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean);
    const exts = extname(name) ? [''] : ['.exe', '.cmd', '.bat', '.com'];
    const skipLower = skipPrefixes.map(p => p.toLowerCase());
    for (const dir of dirs) {
      if (skipLower.some(prefix => dir.toLowerCase().startsWith(prefix))) continue;
      for (const ext of exts) {
        const candidate = join(dir, `${name}${ext}`);
        try {
          if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
        } catch {}
      }
    }
    return null;
  }
  try {
    const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!out) return null;
    if (skipPrefixes.some(prefix => out.startsWith(prefix))) return null;
    return out;
  } catch {
    return null;
  }
}

function runCliReadOnly(binPath, args = [], { timeoutMs = 5000, env = process.env } = {}) {
  try {
    let cmd = binPath;
    let finalArgs = args;
    if (/\.(cjs|mjs|js)$/i.test(binPath)) {
      cmd = process.execPath;
      finalArgs = [binPath, ...args];
    } else if (IS_WIN && /\.(cmd|bat)$/i.test(binPath)) {
      cmd = process.env.ComSpec || 'cmd.exe';
      finalArgs = ['/d', '/s', '/c', binPath, ...args];
    }
    const stdout = execFileSync(cmd, finalArgs, {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });
    return { ok: true, exitCode: 0, stdout: String(stdout || ''), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      exitCode: typeof err?.status === 'number' ? err.status : 1,
      stdout: typeof err?.stdout === 'string' ? err.stdout : (Buffer.isBuffer(err?.stdout) ? err.stdout.toString('utf8') : ''),
      stderr: typeof err?.stderr === 'string' ? err.stderr : (Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8') : ''),
    };
  }
}

function probeVersion(binPath, args = ['--version']) {
  const res = runCliReadOnly(binPath, args, { timeoutMs: 5000 });
  if (!res.ok) return '';
  return res.stdout.trim().split(/\r?\n/)[0] || '';
}

function cleanUserCliEnv(unsetKeys = []) {
  const next = { ...process.env };
  for (const key of unsetKeys) delete next[key];
  return next;
}

function probeClaudeOfficialAuth(claudeBin) {
  const env = cleanUserCliEnv(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL']);
  const res = runCliReadOnly(claudeBin, ['auth', 'status'], { timeoutMs: 6000, env });
  const raw = (res.stdout || res.stderr || '').trim();
  const jsonStart = raw.indexOf('{');
  const jsonEnd = raw.lastIndexOf('}');
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1));
      if (parsed && typeof parsed.loggedIn === 'boolean') {
        const method = typeof parsed.authMethod === 'string' && parsed.authMethod ? parsed.authMethod : 'unknown';
        return {
          verified: true,
          loggedIn: parsed.loggedIn,
          authMode: parsed.loggedIn ? (/api.?key/i.test(method) ? 'api_key' : 'official_login') : 'none',
          authSource: parsed.loggedIn ? `official-cli-status:${method}` : 'official-cli-status:logged_out',
        };
      }
    } catch {}
  }
  return {
    verified: false,
    loggedIn: false,
    authMode: 'none',
    authSource: 'official-cli-status:unverified',
  };
}

function probeCodexOfficialAuth(codexBin) {
  const env = cleanUserCliEnv(['CODEX_HOME', 'OPENAI_API_KEY']);
  const res = runCliReadOnly(codexBin, ['login', 'status'], { timeoutMs: 6000, env });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (res.ok && /logged in/i.test(combined) && !/not logged in/i.test(combined)) {
    const isApiKey = /api.?key/i.test(combined);
    return {
      verified: true,
      loggedIn: true,
      authMode: isApiKey ? 'api_key' : 'official_login',
      authSource: isApiKey ? 'official-cli-status:api_key' : 'official-cli-status:subscription',
    };
  }
  if (/not logged in/i.test(combined)) {
    return {
      verified: true,
      loggedIn: false,
      authMode: 'none',
      authSource: 'official-cli-status:logged_out',
    };
  }
  return {
    verified: false,
    loggedIn: false,
    authMode: 'none',
    authSource: 'official-cli-status:unverified',
  };
}

function parseAgyModelsText(output) {
  if (!output || typeof output !== 'string') return [];
  const cleaned = output.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
  const models = [];
  const seen = new Set();
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^error:/i.test(line)) return [];
    if (/^(Fetching|Available|Usage:|Flags:|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])/.test(line)) continue;
    let display = line;
    if (line.includes('\t')) {
      const parts = line.split('\t').map(s => s.trim()).filter(Boolean);
      display = parts.length >= 2 ? parts[1] : parts[0];
    } else {
      const m = line.match(/^(\S+)\s{2,}(.+)$/);
      if (m) display = m[2].trim();
    }
    if (display && !seen.has(display)) {
      seen.add(display);
      models.push(display);
    }
  }
  return models;
}

async function probeExecutors(stateDir, cfg = {}) {
  injectBundledPath(cfg);
  const winRuntimeDir = IS_WIN ? getWindowsRuntimeBase(cfg) : '';
  const providersState = await loadProvidersState(stateDir, cfg);
  const modelEnv = await readPrivateJson(join(stateDir, 'model.env.json'));

  const codexBin = findBinaryOnPath('codex');
  const codexBundled = Boolean(
    codexBin && (
      codexBin.toLowerCase().startsWith(runtimeRoot.toLowerCase()) ||
      (winRuntimeDir && codexBin.toLowerCase().startsWith(winRuntimeDir.toLowerCase()))
    ),
  );
  const userCodexBin = findBinaryOnPath('codex', [runtimeRoot, ...(winRuntimeDir ? [winRuntimeDir] : [])]);

  let claudeBin = findBinaryOnPath('claude');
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

  const agyBin = (process.env.HAPPY_AGY_PATH && existsSync(process.env.HAPPY_AGY_PATH))
    ? process.env.HAPPY_AGY_PATH
    : findBinaryOnPath('agy');
  const codebuddyBin = findBinaryOnPath('codebuddy');

  const boundCodex = providersState.bindings.codex
    ? providersState.profiles.find((p) => p.id === providersState.bindings.codex) || null
    : null;
  const boundClaude = providersState.bindings.claude
    ? providersState.profiles.find((p) => p.id === providersState.bindings.claude) || null
    : null;

  // Official read-only CLI status & provider checks (NEVER read, copy, or output user tokens/keys).
  let codexAuth = false;
  let codexAuthMode = 'none';
  let codexAuthSource = 'missing';
  let codexCanListModels = false;
  let codexModels = [];
  let codexCatalogStatus = 'unavailable';

  if (boundCodex?.hasApiKey) {
    codexAuth = true;
    codexAuthMode = 'api_key';
    codexAuthSource = `provider:${boundCodex.id}`;
    codexModels = Array.isArray(boundCodex.models) && boundCodex.models.length
      ? boundCodex.models.slice(0, 20)
      : (boundCodex.defaultModel ? [boundCodex.defaultModel] : []);
    codexCanListModels = codexModels.length > 0;
    codexCatalogStatus = codexCanListModels ? 'available' : 'empty';
  } else if (modelEnv?.OPENAI_API_KEY) {
    codexAuth = true;
    codexAuthMode = 'api_key';
    codexAuthSource = 'worker-private-key';
    codexModels = [modelEnv.model || cfg.model || 'gpt-6.1-sol'];
    codexCanListModels = true;
    codexCatalogStatus = 'available';
  } else if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim()) {
    codexAuth = true;
    codexAuthMode = 'api_key';
    codexAuthSource = 'env';
  } else if (codexBin) {
    const official = probeCodexOfficialAuth(codexBin);
    codexAuth = official.loggedIn;
    codexAuthMode = official.authMode;
    codexAuthSource = official.authSource;
  }

  if (codexBin && codexAuth && !boundCodex?.hasApiKey && !modelEnv?.OPENAI_API_KEY) {
    try {
      const { discoverCodexModels } = await importLocalModule(
        join(runtimeRoot, 'packages', 'happy-cli', 'dist', 'daemon', 'automationMain.mjs'),
      );
      const catalog = await Promise.race([
        discoverCodexModels(),
        delay(10000).then(() => null),
      ]);
      if (catalog && Array.isArray(catalog.options) && catalog.options.length > 0) {
        codexModels = catalog.options.map(m => m.code).slice(0, 20);
        codexCanListModels = true;
        codexCatalogStatus = 'available';
      } else {
        codexCanListModels = false;
        codexCatalogStatus = 'unavailable';
      }
    } catch {
      codexCanListModels = false;
      codexCatalogStatus = 'unavailable';
    }
  } else if (codexBin && !codexAuth) {
    codexCatalogStatus = 'skipped_unauthenticated';
  }

  let claudeAuth = false;
  let claudeAuthMode = 'none';
  let claudeAuthSource = 'missing';
  let claudeCanListModels = false;
  let claudeModels = [];
  let claudeCatalogStatus = 'unavailable';

  if (boundClaude?.hasApiKey) {
    claudeAuth = true;
    claudeAuthMode = 'api_key';
    claudeAuthSource = `provider:${boundClaude.id}`;
    claudeModels = Array.isArray(boundClaude.models) && boundClaude.models.length
      ? boundClaude.models.slice(0, 20)
      : (boundClaude.defaultModel ? [boundClaude.defaultModel] : ['default']);
    claudeCanListModels = true;
    claudeCatalogStatus = 'available';
  } else if ((process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim())
    || (process.env.ANTHROPIC_AUTH_TOKEN && process.env.ANTHROPIC_AUTH_TOKEN.trim())) {
    claudeAuth = true;
    claudeAuthMode = 'api_key';
    claudeAuthSource = 'env';
    claudeCanListModels = true;
    claudeModels = [process.env.ANTHROPIC_MODEL || 'default'];
    claudeCatalogStatus = 'available';
  } else if (claudeBin) {
    const official = probeClaudeOfficialAuth(claudeBin);
    claudeAuth = official.loggedIn;
    claudeAuthMode = official.authMode;
    claudeAuthSource = official.authSource;
  }

  if (claudeBin && claudeAuth && !boundClaude?.hasApiKey && claudeAuthSource !== 'env') {
    try {
      const sdk = await importLocalModule(
        join(dirname(cliRequire.resolve('@anthropic-ai/claude-agent-sdk/package.json')), 'sdk.mjs'),
      ).catch(() => null);
      if (sdk && typeof sdk.resolveSettings === 'function') {
        const res = await sdk.resolveSettings({ settingSources: ['user'] }).catch(() => null);
        const eff = res?.effective || {};
        const list = [
          ...(Array.isArray(eff.availableModels) ? eff.availableModels : []),
          ...(eff.model ? [eff.model] : []),
        ].filter(Boolean);
        claudeModels = [...new Set(list)].slice(0, 20);
        claudeCanListModels = true;
        claudeCatalogStatus = 'available';
      } else {
        claudeCanListModels = true;
        claudeCatalogStatus = 'available';
      }
    } catch {
      claudeCanListModels = true;
      claudeCatalogStatus = 'available';
    }
  } else if (claudeBin && !claudeAuth) {
    claudeCatalogStatus = 'skipped_unauthenticated';
  }

  let agyAuth = false;
  let agyAuthSource = 'missing';
  let agyCanListModels = false;
  let agyModels = [];
  let agyCatalogStatus = 'unavailable';
  if (agyBin) {
    const res = runCliReadOnly(agyBin, ['models'], { timeoutMs: 6000 });
    const parsedModels = res.ok ? parseAgyModelsText(res.stdout) : [];
    if (parsedModels.length > 0) {
      agyAuth = true;
      agyAuthSource = 'official-cli-models';
      agyCanListModels = true;
      agyModels = parsedModels.slice(0, 20);
      agyCatalogStatus = 'available';
    } else {
      agyAuth = false;
      agyAuthSource = 'official-cli-models:unavailable';
      agyCanListModels = false;
      agyCatalogStatus = 'unavailable';
    }
  }

  let codebuddyAuth = false;
  let codebuddyAuthSource = 'missing';
  let codebuddyCanListModels = false;
  let codebuddyModels = [];
  let codebuddyCatalogStatus = 'unavailable';
  if (codebuddyBin) {
    const ver = probeVersion(codebuddyBin);
    codebuddyAuthSource = ver ? 'official-cli-unverified' : 'missing';
    codebuddyCatalogStatus = 'skipped_unauthenticated';
  }

  const codexVersion = codexBin ? probeVersion(codexBin) : null;
  const claudeVersion = claudeBin && !claudeBundled ? probeVersion(claudeBin) : (claudeBundled ? 'sdk-bundled' : null);
  const agyVersion = agyBin ? probeVersion(agyBin) : null;
  const codebuddyVersion = codebuddyBin ? probeVersion(codebuddyBin) : null;

  const codexExecutable = Boolean(codexBin && codexAuth && codexCanListModels);
  const claudeExecutable = Boolean(claudeBin && claudeAuth && claudeCanListModels);
  const agyExecutable = Boolean(agyBin && agyAuth && agyCanListModels);
  const codebuddyExecutable = Boolean(codebuddyBin && codebuddyAuth && codebuddyCanListModels);

  return {
    codex: {
      installed: Boolean(codexBin),
      bundled: codexBundled,
      userInstalledPath: userCodexBin || null,
      path: codexBin || null,
      version: codexVersion || null,
      authenticated: codexAuth,
      canListModels: codexCanListModels,
      modelsCount: codexModels.length,
      models: codexModels,
      modelCatalogStatus: codexCatalogStatus,
      executable: codexExecutable,
      unavailableReason: !codexBin
        ? '未发现 Codex CLI 可执行文件'
        : !codexAuth
          ? (IS_WIN
              ? '已内置/发现 Codex，但官方 codex login status 显示未登录（可运行 codex login 或在上方绑定 DeepSeek/OpenAI API Key）'
              : '已内置 Codex，但 WSL2 内官方 codex login status 显示未登录（可在 WSL 运行 codex login 或绑定 API Key）')
          : !codexCanListModels
            ? '已认证 Codex，但无法读取模型列表（请检查 Codex 配置或网络状态）'
            : null,
      authMode: codexAuthMode,
      boundProviderId: boundCodex?.id || null,
      boundProviderName: boundCodex?.name || null,
      boundModel: boundCodex?.defaultModel || null,
      supportedProtocols: ['openai-responses'],
      authSource: codexAuthSource,
    },
    claude: {
      installed: Boolean(claudeBin),
      bundled: claudeBundled,
      path: claudeBin || null,
      version: claudeVersion || null,
      authenticated: claudeAuth,
      canListModels: claudeCanListModels,
      modelsCount: claudeModels.length,
      models: claudeModels,
      modelCatalogStatus: claudeCatalogStatus,
      executable: claudeExecutable,
      unavailableReason: !claudeBin
        ? (IS_WIN
            ? '未在当前 Windows 环境发现 Claude Code CLI（可先安装 claude 或使用内置 Codex）'
            : '未在 WSL2 环境发现 Claude Code CLI（可先安装 claude 或使用内置 Codex）')
        : !claudeAuth
          ? '已发现 Claude Code CLI，但官方 claude auth status 显示未登录（可运行 claude auth login 或在上方绑定 Anthropic API Key）'
          : !claudeCanListModels
            ? '已认证 Claude Code，但模型配置不可用'
            : null,
      authMode: claudeAuthMode,
      boundProviderId: boundClaude?.id || null,
      boundProviderName: boundClaude?.name || null,
      boundModel: boundClaude?.defaultModel || null,
      supportedProtocols: ['anthropic-messages'],
      authSource: claudeAuthSource,
    },
    agy: {
      installed: Boolean(agyBin),
      path: agyBin || null,
      version: agyVersion || null,
      authenticated: agyAuth,
      canListModels: agyCanListModels,
      modelsCount: agyModels.length,
      models: agyModels,
      modelCatalogStatus: agyCatalogStatus,
      executable: agyExecutable,
      unavailableReason: !agyBin
        ? (IS_WIN ? '未在当前 Windows 环境发现 AGY (Antigravity) CLI' : '未在 WSL2 环境发现 AGY CLI')
        : !agyAuth
          ? '已发现 AGY CLI，但官方 agy models 未返回可用模型（请先完成 agy 登录认证）'
          : null,
      authMode: agyAuth ? 'official_login' : 'none',
      authSource: agyAuthSource,
      supportedProtocols: [],
    },
    codebuddy: {
      installed: Boolean(codebuddyBin),
      path: codebuddyBin || null,
      version: codebuddyVersion || null,
      authenticated: codebuddyAuth,
      canListModels: codebuddyCanListModels,
      modelsCount: codebuddyModels.length,
      models: codebuddyModels,
      modelCatalogStatus: codebuddyCatalogStatus,
      executable: codebuddyExecutable,
      unavailableReason: !codebuddyBin
        ? (IS_WIN ? '未在当前 Windows 环境发现 CodeBuddy CLI' : '未在 WSL2 环境发现 CodeBuddy CLI')
        : !codebuddyAuth
          ? '已发现 CodeBuddy CLI，但尚未通过官方状态确认登录态'
          : null,
      authMode: codebuddyAuth ? 'official_login' : 'none',
      authSource: codebuddyAuthSource,
      supportedProtocols: [],
    },
  };
}

function findRunningWin32InstanceWorkers(stateDir, excludePid = process.pid) {
  if (!IS_WIN) return [];
  const root = dirname(runtimeRoot);
  if (resolve(stateDir).toLowerCase() !== join(root, 'state').toLowerCase()) throw Error('INSTANCE_STATE_MISMATCH');
  const command = [
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'",
    ". (Join-Path $env:HAPPY_INSPECT_INSTALL_DIR 'scripts\\acl-helpers.ps1')",
    "$workers = (Inspect-HappyInstanceProcesses $env:HAPPY_INSPECT_INSTALL_DIR).WorkerProcesses",
    "ConvertTo-Json -InputObject @($workers | ForEach-Object { $_.ProcessId }) -Compress",
  ].join('\n');
  const stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-Command', command], {
    encoding: 'utf8', timeout: 10000, windowsHide: true,
    env: { ...process.env, HAPPY_INSPECT_INSTALL_DIR: root },
  });
  return JSON.parse(stdout).filter(pid => pid > 0 && pid !== excludePid);
}

function isWorkerRunning(stateDir, { checkLiveScan = false } = {}) {
  if (IS_WIN && checkLiveScan) {
    const [pid] = findRunningWin32InstanceWorkers(stateDir);
    return { running: !!pid, pid: pid ?? null };
  }
  const pidFile = join(stateDir, 'worker.pid');
  if (existsSync(pidFile)) {
    const raw = readFileSync(pidFile, 'utf8').trim();
    const pid = Number(raw);
    if (Number.isInteger(pid) && pid > 0) {
      let staleBeforeBoot = false;
      if (IS_WIN) {
        const procFile = join(stateDir, 'worker.proc.json');
        if (existsSync(procFile)) {
          try {
            const meta = JSON.parse(readFileSync(procFile, 'utf8'));
            const bootTimeMs = Date.now() - os.uptime() * 1000;
            if (typeof meta.startedAt === 'number' && meta.startedAt < bootTimeMs - 10_000) {
              staleBeforeBoot = true;
            }
          } catch {}
        }
      }
      if (!staleBeforeBoot) {
        try {
          process.kill(pid, 0);
          return { running: true, pid };
        } catch {}
      }
    }
  }
  return { running: false, pid: null };
}

async function buildRegistration(cfg, identity, projectInfo, stateDir) {
  // Preserve the signed launch policy across restarts, including older explicit allowlists.
  // The service probes executors independently. A provider refresh must not change approval.
  const enrollment = await readPrivateJson(join(stateDir, 'enrollment.json'));
  const previous = enrollment?.registration ?? await readPrivateJson(join(stateDir, 'registration.json'));
  const workerID = effectiveWorkerId(cfg, identity);
  const sameMachine = previous?.id === workerID && previous.machineID === identity.machineID
    && previous.publicKey === identity.publicKey;
  const launchOptions = sameMachine ? previous.launchOptions : { version: 1, agentSource: 'machine', agents: [] };
  const defaultName = IS_WIN
    ? `Windows Native Worker (${cfg.instanceName || 'default'})`
    : `Windows WSL2 Worker (${cfg.instanceName || 'default'})`;
  return {
    id: workerID,
    userID: cfg.userID || 'UNSET_USER_ID',
    name: cfg.workerName || defaultName,
    publicKey: identity.publicKey,
    machineID: identity.machineID,
    projects: [
      {
        id: cfg.projectID || 'win-trial-project',
        directory: projectInfo.effectiveProjectDir,
        sessionIDs: [],
      },
    ],
    methods: DEFAULT_METHODS,
    protocol: 1,
    ...(launchOptions ? { launchOptions } : {}),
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

async function queryDaemonConnectionStatus(stateDir, proc) {
  if (!proc?.running) {
    return { checked: false, connected: false, machineId: null, daemonPort: null };
  }
  const daemonStateFile = join(stateDir, 'happy', 'daemon.state.json');
  if (!existsSync(daemonStateFile)) {
    return { checked: false, connected: false, machineId: null, daemonPort: null };
  }
  let daemonPort = null;
  try {
    const ds = JSON.parse(readFileSync(daemonStateFile, 'utf8'));
    if (Number.isInteger(ds?.httpPort) && ds.httpPort > 0 && ds.httpPort <= 65535) {
      daemonPort = ds.httpPort;
    }
  } catch {
    return { checked: false, connected: false, machineId: null, daemonPort: null };
  }
  if (!daemonPort) {
    return { checked: false, connected: false, machineId: null, daemonPort: null };
  }
  try {
    const res = await fetch(`http://127.0.0.1:${daemonPort}/status`, {
      method: 'POST',
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      return { checked: true, connected: false, machineId: null, daemonPort, httpStatus: res.status };
    }
    const body = await res.json();
    return {
      checked: true,
      connected: Boolean(body?.connected),
      machineId: typeof body?.machineId === 'string' ? body.machineId : null,
      daemonPort,
    };
  } catch {
    return { checked: true, connected: false, machineId: null, daemonPort };
  }
}

async function refreshEnrollmentStateFromControl(cfg, stateDir, enrollment, owner) {
  if (!enrollment?.id || !owner?.userID) return enrollment;
  const endpoint = cfg.controlEndpoint || (cfg.remoteOrigin ? `${cfg.remoteOrigin}${cfg.controlPath || '/happy-control'}/v1` : '');
  if (!endpoint || !/^https?:\/\//i.test(endpoint)) return enrollment;
  const access = await readPrivateJson(join(stateDir, 'happy', 'access.key')).catch(() => null);
  if (!access?.token) return enrollment;
  try {
    await configureCustomCa(cfg, stateDir);
    const origin = new URL(endpoint).origin;
    const res = await fetch(`${endpoint}/workers/registrations/${encodeURIComponent(enrollment.id)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${access.token}`,
        Origin: origin,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return enrollment;
    const payload = await res.json().catch(() => null);
    const remote = payload?.data;
    if (!remote || remote.id !== enrollment.id || remote.workerFingerprint !== enrollment.workerFingerprint) {
      return enrollment;
    }
    if (remote.state !== enrollment.state || remote.approvedAt !== enrollment.approvedAt || remote.updatedAt !== enrollment.updatedAt) {
      await writePrivate(join(stateDir, 'enrollment.json'), JSON.stringify(remote, null, 2) + '\n');
      return remote;
    }
    return remote;
  } catch {
    return enrollment;
  }
}

async function buildStatusSummary(cfg, stateDir, identity, projectInfo, phase, { syncEnrollment = false } = {}) {
  const owner = await readPrivateJson(join(stateDir, 'owner.json'));
  let enrollment = await readPrivateJson(join(stateDir, 'enrollment.json'));
  if (syncEnrollment && enrollment?.id) {
    enrollment = await refreshEnrollmentStateFromControl(cfg, stateDir, enrollment, owner);
  }
  const providersState = await loadProvidersState(stateDir, cfg);
  const executors = await probeExecutors(stateDir, cfg);
  const proc = isWorkerRunning(stateDir);
  const relayConnection = await queryDaemonConnectionStatus(stateDir, proc);
  const hasAccessKey = existsSync(join(stateDir, 'happy', 'access.key'));
  const hasOwner = Boolean(owner?.userID);
  const paired = hasAccessKey && hasOwner;
  const bindingState = paired ? 'paired' : (hasAccessKey || hasOwner ? 'partial_credentials' : 'unpaired');
  const userID = owner?.userID || cfg.userID || 'UNSET_USER_ID';
  const registration = await buildRegistration({ ...cfg, userID }, identity, projectInfo, stateDir);
  const aclStatus = verifyWindowsPrivateDirectoryAcl(stateDir);
  const caPath = IS_WIN ? cfg.caCertPath : cfg.wslCaCertPath;
  const statusObj = {
    phase: proc.running ? 'running' : phase || (paired ? 'paired' : 'initialized'),
    updatedAt: new Date().toISOString(),
    runtimeMode: IS_WIN ? 'windows' : 'wsl2',
    platform: process.platform,
    instanceName: cfg.instanceName || 'default',
    stateDir,
    windowsStateDir: IS_WIN ? stateDir : '',
    wslStateDir: IS_WIN ? '' : stateDir,
    aclStatus,
    workerID: registration.id,
    machineID: registration.machineID,
    userID,
    remoteOrigin: cfg.remoteOrigin || '',
    relayURL: cfg.relayURL || (cfg.remoteOrigin ? `${cfg.remoteOrigin}/home-relay` : ''),
    controlEndpoint: cfg.controlEndpoint || (cfg.remoteOrigin ? `${cfg.remoteOrigin}/happy-control/v1` : ''),
    projectMapping: projectInfo,
    paired,
    bindingState,
    pairedAt: owner?.pairedAt || null,
    workerProcess: proc,
    relayConnection,
    executors,
    providers: providersState,
    enrollment: enrollment || null,
    customCaActive: Boolean(caPath && existsSync(caPath)),
    capabilities: {
      wslRequired: !IS_WIN,
      nativeWindows: IS_WIN,
      sessionSleep: {
        supported: true,
        method: IS_WIN ? 'win32-process-identity' : 'linux-proc',
        reason: null,
      },
      crossRestartHandoff: {
        supported: true,
        method: IS_WIN ? 'win32-process-identity' : 'linux-proc',
        reason: null,
      },
    },
  };
  return { registration, statusObj, owner, executors, providersState, enrollment: enrollment || null };
}

async function cmdInit(cfg) {
  const stateDir = ensurePrivateStateDir(cfg, { hardenAcl: true });
  await configureCustomCa(cfg, stateDir);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj } = await buildStatusSummary(cfg, stateDir, identity, projectInfo, 'initialized');
  await writePrivate(join(stateDir, 'registration.json'), JSON.stringify(registration, null, 2) + '\n');
  await writeExportedFiles(cfg, registration, statusObj);
  logEvent('INITIALIZED', {
    runtimeMode: IS_WIN ? 'windows' : 'wsl2',
    workerID: registration.id,
    machineID: registration.machineID,
    effectiveProjectDir: projectInfo.effectiveProjectDir,
    wslProjectDir: projectInfo.wslProjectDir,
    isDrvFs: projectInfo.isDrvFs,
    aclProtected: statusObj.aclStatus.ok,
  });
}

async function cmdProbe(cfg) {
  const stateDir = ensurePrivateStateDir(cfg);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj, enrollment } = await buildStatusSummary(cfg, stateDir, identity, projectInfo, undefined, { syncEnrollment: true });
  await writeExportedFiles(cfg, registration, statusObj, enrollment ?? undefined);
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
  const storageLabel = IS_WIN ? 'Windows 当前用户私有目录（NTFS ACL 保护）' : 'WSL2 私有目录（0600）';
  if (!proc.running) {
    return {
      mode: 'worker_stopped',
      workerRunning: false,
      message: `配置已保存到 ${storageLabel}，启动 Worker 后生效。`,
    };
  }
  const hasRuntimeEnv = existsSync(runtimeEnvFilePath(stateDir));
  return {
    mode: hasRuntimeEnv ? 'immediate_for_new_sessions' : 'restart_recommended',
    workerRunning: true,
    pid: proc.pid,
    message: hasRuntimeEnv
      ? `配置已保存至 ${storageLabel} 并写入运行时投影：新发起的会话和派活将立即使用新配置，不会中断正在运行的任务。`
      : '配置已保存：当前运行中的旧版 Worker 进程需在空闲时重启后生效。',
    claudeInstalled: Boolean(executors?.claude?.installed),
  };
}

async function cmdListProviders(cfg) {
  const stateDir = ensurePrivateStateDir(cfg);
  const state = await loadProvidersState(stateDir, cfg);
  const executors = await probeExecutors(stateDir, cfg);
  const effectStatus = describeEffectStatus(stateDir, executors);
  process.stdout.write(JSON.stringify({
    ok: true,
    runtimeMode: IS_WIN ? 'windows' : 'wsl2',
    state,
    presets: MODEL_PROVIDER_PRESETS,
    executors,
    effectStatus,
  }, null, 2) + '\n');
}

async function cmdSaveProvider(cfg, payloadFile) {
  if (!payloadFile) throw new Error('PAYLOAD_FILE_REQUIRED');
  const stateDir = ensurePrivateStateDir(cfg);
  const payload = await readPrivateJson(payloadFile);
  const { state, profile } = await saveProviderProfile(stateDir, cfg, payload);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj, executors } = await buildStatusSummary(cfg, stateDir, identity, projectInfo);
  await writeExportedFiles(cfg, registration, statusObj);
  process.stdout.write(JSON.stringify({
    ok: true,
    runtimeMode: IS_WIN ? 'windows' : 'wsl2',
    state,
    profile,
    executors,
    effectStatus: describeEffectStatus(stateDir, executors),
  }, null, 2) + '\n');
}

async function cmdBindProvider(cfg, payloadFile) {
  if (!payloadFile) throw new Error('PAYLOAD_FILE_REQUIRED');
  const stateDir = ensurePrivateStateDir(cfg);
  const payload = await readPrivateJson(payloadFile);
  const { state } = await bindHarnessProvider(stateDir, cfg, payload);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj, executors } = await buildStatusSummary(cfg, stateDir, identity, projectInfo);
  await writeExportedFiles(cfg, registration, statusObj);
  process.stdout.write(JSON.stringify({
    ok: true,
    runtimeMode: IS_WIN ? 'windows' : 'wsl2',
    state,
    executors,
    effectStatus: describeEffectStatus(stateDir, executors),
  }, null, 2) + '\n');
}

async function cmdDeleteProvider(cfg, payloadFile) {
  if (!payloadFile) throw new Error('PAYLOAD_FILE_REQUIRED');
  const stateDir = ensurePrivateStateDir(cfg);
  const payload = await readPrivateJson(payloadFile);
  if (!payload || typeof payload.id !== 'string' || !payload.id.trim()) throw new Error('PROVIDER_ID_REQUIRED');
  const { state } = await deleteProviderProfile(stateDir, cfg, payload.id.trim());
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const { registration, statusObj, executors } = await buildStatusSummary(cfg, stateDir, identity, projectInfo);
  await writeExportedFiles(cfg, registration, statusObj);
  process.stdout.write(JSON.stringify({
    ok: true,
    runtimeMode: IS_WIN ? 'windows' : 'wsl2',
    state,
    executors,
    effectStatus: describeEffectStatus(stateDir, executors),
  }, null, 2) + '\n');
}

async function cmdTestProvider(cfg, payloadFile) {
  if (!payloadFile) throw new Error('PAYLOAD_FILE_REQUIRED');
  const stateDir = ensurePrivateStateDir(cfg);
  await configureCustomCa(cfg, stateDir);
  const payload = await readPrivateJson(payloadFile);
  const result = await testProviderConnection(stateDir, cfg, payload);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

async function cmdSetModelKey(cfg, keyFile) {
  if (!keyFile) throw new Error('KEY_FILE_REQUIRED');
  const stateDir = ensurePrivateStateDir(cfg);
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

async function cmdRepairAcl(cfg) {
  const stateDir = ensurePrivateStateDir(cfg, { hardenAcl: false });
  const repairResult = repairWindowsPrivateStateAcl(stateDir, { verifyOnly: false, createIfMissing: true, cfg });
  let statusObj = null;
  let postError = null;
  if (repairResult.ok) {
    try {
      const projectInfo = resolveProjectPath(cfg);
      const identity = await loadOrCreateIdentity(stateDir);
      const built = await buildStatusSummary(cfg, stateDir, identity, projectInfo);
      statusObj = built.statusObj;
      await writeExportedFiles(cfg, built.registration, built.statusObj);
    } catch (err) {
      postError = err?.message || String(err);
    }
  }
  process.stdout.write(JSON.stringify({
    ok: Boolean(repairResult.ok) && !postError,
    runtimeMode: IS_WIN ? 'windows' : 'wsl2',
    stateDir,
    repair: repairResult,
    postError,
    preserved: statusObj ? {
      machineID: statusObj.machineID,
      workerID: statusObj.workerID,
      paired: statusObj.paired,
      userID: statusObj.userID,
    } : null,
  }, null, 2) + '\n');
  if (!repairResult.ok || postError) {
    process.exitCode = 1;
  }
}

async function backupExistingStateFiles(stateDir, label, relativePaths) {
  const existing = relativePaths.filter((rel) => existsSync(join(stateDir, rel)));
  if (existing.length === 0) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(stateDir, 'backups', `${label}-${stamp}`);
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  for (const rel of existing) {
    const src = join(stateDir, rel);
    const dst = join(backupDir, rel);
    await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
    copyFileSync(src, dst);
  }
  return backupDir;
}

async function fetchRelayAccountId(relayURL, token) {
  const res = await fetch(`${relayURL.replace(/\/+$/, '')}/v1/account/profile`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`ACCOUNT_PROFILE_HTTP_${res.status}`);
  }
  const profile = await res.json();
  const id = typeof profile?.id === 'string' ? profile.id.trim() : '';
  if (!id) throw new Error('ACCOUNT_PROFILE_ID_MISSING');
  return id;
}

/**
 * Reuses existing Happy terminal Web pairing (/v1/auth/request + /terminal/connect#key=...)
 * and automationMetadataMain (--preflight) to automatically fetch userID & machineID.
 */
function normalizePairedRelayUrl(raw, expectedOrigin = '') {
  const address = String(raw || '').trim();
  if (!address || address.length > 4096 || /[\\\u0000-\u0020\u007f]/.test(address)) {
    throw new Error('RELAY_BINDING_INVALID');
  }
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new Error('RELAY_BINDING_INVALID');
  }
  const isLoopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || /[?#]/.test(address) || (url.protocol !== 'https:' && !isLoopback)) {
    throw new Error('RELAY_BINDING_INVALID');
  }
  if (expectedOrigin) {
    let originUrl;
    try {
      originUrl = new URL(expectedOrigin);
    } catch {
      throw new Error('RELAY_BINDING_INVALID');
    }
    if (url.origin !== originUrl.origin) {
      throw new Error('RELAY_BINDING_MISMATCH');
    }
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function resolveConfiguredRelayUrl(cfg) {
  const raw = cfg.relayURL || (cfg.remoteOrigin ? `${cfg.remoteOrigin}${cfg.relayPath || '/home-relay'}` : '');
  return normalizePairedRelayUrl(raw, cfg.remoteOrigin || '');
}

/**
 * Fail-closed verification & one-time legacy backfill of paired Relay binding across
 * access.key, settings.json, and owner.json so env-stripped MCP subprocesses never
 * drift or leak credentials to an unintended endpoint.
 */
async function ensurePairedRelayBinding(cfg, stateDir, happyHome, expectedUserID = '', { allowBackfill = false } = {}) {
  const relayURL = resolveConfiguredRelayUrl(cfg);
  const accessPath = join(happyHome, 'access.key');
  const settingsPath = join(happyHome, 'settings.json');
  const ownerPath = join(stateDir, 'owner.json');

  const access = await readPrivateJson(accessPath);
  if (!access || typeof access.token !== 'string' || !access.token) {
    throw new Error('WORKER_NOT_PAIRED_ACCESS_KEY_MISSING');
  }
  const settings = existsSync(settingsPath) ? await readPrivateJson(settingsPath) : {};
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('RELAY_BINDING_SETTINGS_INVALID');
  }
  const owner = existsSync(ownerPath) ? await readPrivateJson(ownerPath) : null;

  const checkStoredUrl = (raw) => {
    if (raw === undefined || raw === null || raw === '') return false;
    if (typeof raw !== 'string') throw new Error('RELAY_BINDING_MISMATCH');
    if (normalizePairedRelayUrl(raw) !== relayURL) throw new Error('RELAY_BINDING_MISMATCH');
    return true;
  };

  const hasAccessUrl = checkStoredUrl(access.serverUrl);
  const hasSettingsUrl = checkStoredUrl(settings.serverUrl);
  const hasOwnerUrl = owner ? checkStoredUrl(owner.relayURL) : true;

  if (hasAccessUrl && hasSettingsUrl && hasOwnerUrl) {
    return relayURL;
  }
  if (!allowBackfill) {
    throw new Error('RELAY_BINDING_MISSING');
  }
  const targetUserID = String(expectedUserID || owner?.userID || '').trim();
  if (!targetUserID) {
    throw new Error('RELAY_BINDING_OWNER_MISSING');
  }
  // Never backfill a missing serverUrl without proving the token belongs to the
  // expected paired account on this exact Relay endpoint.
  let verifiedUserID = '';
  try {
    verifiedUserID = await fetchRelayAccountId(relayURL, access.token);
  } catch (err) {
    throw new Error(`RELAY_BINDING_VERIFY_FAILED:${err?.message || 'UNREACHABLE'}`);
  }
  if (verifiedUserID !== targetUserID) {
    throw new Error('RELAY_BINDING_ACCOUNT_MISMATCH');
  }
  if (!hasAccessUrl) {
    await writePrivate(accessPath, JSON.stringify({ ...access, serverUrl: relayURL }, null, 2) + '\n');
  }
  if (!hasSettingsUrl) {
    await writePrivate(settingsPath, JSON.stringify({ ...settings, serverUrl: relayURL }, null, 2) + '\n');
  }
  if (owner && !hasOwnerUrl) {
    await writePrivate(ownerPath, JSON.stringify({ ...owner, relayURL }, null, 2) + '\n');
  }
  logEvent('RELAY_BINDING_BACKFILLED', { relayOrigin: new URL(relayURL).origin });
  return relayURL;
}

async function cmdWebPair(cfg, timeoutMs = 180000, { forceRebind = false } = {}) {
  const stateDir = ensurePrivateStateDir(cfg);
  await configureCustomCa(cfg, stateDir);
  const projectInfo = resolveProjectPath(cfg);
  // Pre-verify critical state files are readable BEFORE starting a pairing flow
  let identity = await loadOrCreateIdentity(stateDir);
  await readPrivateJson(join(stateDir, 'registration.json'));
  const existingOwner = await readPrivateJson(join(stateDir, 'owner.json'));
  const accessKeyPath = join(stateDir, 'happy', 'access.key');
  const existingAccess = await readPrivateJson(accessKeyPath);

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
    if (!res.ok) {
      const err = new Error(`AUTH_REQUEST_HTTP_${res.status}`);
      err.httpStatus = res.status;
      throw err;
    }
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
  let consecutiveTransientErrors = 0;
  while (Date.now() < deadline) {
    await delay(1000);
    let polled;
    try {
      polled = await reqInit();
      consecutiveTransientErrors = 0;
    } catch (err) {
      const status = err?.httpStatus;
      const isFatalHttp = typeof status === 'number' && status >= 400 && status < 500 && status !== 429;
      if (isFatalHttp) throw err;
      consecutiveTransientErrors += 1;
      logEvent('PAIR_POLL_TRANSIENT_ERROR', {
        attempt: consecutiveTransientErrors,
        message: err?.message || String(err),
      });
      if (consecutiveTransientErrors >= 8) {
        throw new Error(`PAIR_POLL_FAILED:${err?.message || String(err)}`);
      }
      await delay(Math.min(3000, consecutiveTransientErrors * 500));
      continue;
    }
    if (polled?.state === 'authorized' && polled.token && polled.response) {
      authorized = polled;
      break;
    }
  }
  if (!authorized) throw new Error('PAIR_TIMEOUT');
  logEvent('PAIR_AUTHORIZED', { authorizedAt: new Date().toISOString() });

  const bundle = Buffer.from(authorized.response, 'base64');
  const ephPub = new Uint8Array(bundle.subarray(0, 32));
  const nonce = new Uint8Array(bundle.subarray(32, 32 + tweetnacl.box.nonceLength));
  const cipher = new Uint8Array(bundle.subarray(32 + tweetnacl.box.nonceLength));
  const decrypted = tweetnacl.box.open(cipher, nonce, ephPub, keypair.secretKey);
  if (!decrypted) throw new Error('PAIR_DECRYPT_FAILED');

  // Verify incoming account BEFORE modifying any local credentials
  const incomingUserID = await fetchRelayAccountId(relayURL, authorized.token);
  let existingUserID = existingOwner?.userID || '';
  if (!existingUserID && existingAccess?.token) {
    try {
      existingUserID = await fetchRelayAccountId(relayURL, existingAccess.token);
    } catch {}
  }

  const isDifferentAccount = Boolean((existingUserID || existingAccess?.token) && existingUserID !== incomingUserID);
  if (isDifferentAccount && !forceRebind) {
    throw new Error(`PAIR_ACCOUNT_CONFLICT:existing=${existingUserID},incoming=${incomingUserID},machineID=${identity.machineID}`);
  }

  const happyHomeDirectory = join(stateDir, 'happy');
  await mkdir(happyHomeDirectory, { recursive: true, mode: 0o700 });
  const canonicalHappyHome = realpathSync(happyHomeDirectory);

  if (isDifferentAccount && forceRebind) {
    const runningProc = isWorkerRunning(stateDir);
    if (runningProc.running) {
      throw new Error(`WORKER_RUNNING_BEFORE_REBIND:pid=${runningProc.pid}`);
    }
    const accountFiles = ['dot-enabled.json', 'dot-status.json', 'providers.json', 'provider-secrets.json',
      'model.env.json', 'runtime-env.json', 'worker.json', join('happy', 'sessions.json'), join('happy', 'testloop-sessions.json')];
    if (IS_WIN) await verifyHostAcl(cfg, stateDir);
    const backup = await backupExistingStateFiles(stateDir, 'rebind-account', [
      ...accountFiles,
      'owner.json',
      'enrollment.json',
      'registration.json',
      join('credentials', 'identity.json'),
      join('happy', 'access.key'),
      join('happy', 'settings.json'),
    ]);
    if (backup) {
      for (const rel of [join('happy', 'testloop-dot-intents'), 'codex', 'codex-dots', 'claude-api']) {
        if (existsSync(join(stateDir, rel))) renameSync(join(stateDir, rel), join(backup, rel));
      }
      for (const rel of accountFiles) rmSync(join(stateDir, rel), { force: true });
    }
    // Allocate fresh machineID & deterministic workerID so Control/Relay never collide with previous binding.
    rmSync(accessKeyPath, { force: true });
    rmSync(join(stateDir, 'happy', 'settings.json'), { force: true });
    rmSync(join(stateDir, 'enrollment.json'), { force: true });
    rmSync(join(stateDir, 'owner.json'), { force: true });
    const nextMachineID = randomUUID();
    const updatedIdentity = {
      ...identity,
      machineID: nextMachineID,
      machineKey: randomBytes(32).toString('base64'),
      workerID: allocateFreshWorkerId(cfg.workerID, `${nextMachineID}:${identity.publicKey}`),
      reboundAt: new Date().toISOString(),
    };
    await writePrivate(join(stateDir, 'credentials', 'identity.json'), JSON.stringify(updatedIdentity, null, 2) + '\n');
    identity = await loadOrCreateIdentity(stateDir);
  } else if (existsSync(accessKeyPath)) {
    // Same account re-pair / credential refresh: back up old session token and preserve machineID & identity!
    await backupExistingStateFiles(stateDir, 'repair-same-account', [
      'owner.json',
      join('happy', 'access.key'),
    ]);
    rmSync(accessKeyPath, { force: true });
  }

  process.env.HAPPY_HOME_DIR = canonicalHappyHome;
  process.env.HAPPY_SERVER_URL = relayURL;

  const { automationMetadataMain, registerSingleHostWorker } = await importLocalModule(
    join(runtimeRoot, 'packages', 'happy-cli', 'dist', 'daemon', 'automationMain.mjs'),
  );

  if (decrypted.length === 32) {
    await registerSingleHostWorker({
      relayURL,
      happyHomeDirectory: canonicalHappyHome,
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
      happyHomeDirectory: canonicalHappyHome,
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
  await writePrivate(join(stateDir, 'owner.json'), JSON.stringify({ userID, machineID, relayURL, pairedAt: new Date().toISOString(), method: 'web-terminal-pair' }, null, 2) + '\n');
  await ensurePairedRelayBinding(cfg, stateDir, canonicalHappyHome, userID, { allowBackfill: false });

  const { registration, statusObj } = await buildStatusSummary({ ...cfg, userID }, stateDir, identity, projectInfo, 'paired');
  await writePrivate(join(stateDir, 'registration.json'), JSON.stringify(registration, null, 2) + '\n');
  await writeExportedFiles(cfg, registration, statusObj);
  logEvent('PAIRED', { workerID: registration.id, machineID, userID, method: 'web-terminal-pair', rebound: isDifferentAccount });
}

/**
 * Submit signed Proof-of-Possession dynamic Worker registration to remote Control.
 * Control holds it as `pending` until the Owner explicitly approves it in Happy Web.
 */
function canonicalLaunchJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalLaunchJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalLaunchJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function sameLaunchOptions(a, b) {
  return canonicalLaunchJson(a ?? null) === canonicalLaunchJson(b ?? null);
}

function sameWorkerIdentity(item, registration, fingerprint) {
  return item?.workerFingerprint === fingerprint
    && item.registration?.id === registration.id
    && item.registration?.machineID === registration.machineID
    && item.registration?.projects?.[0]?.directory === registration.projects?.[0]?.directory;
}

async function syncLegacyCodexDefaultEnrollment(cfg, stateDir, owner, identity, projectInfo) {
  const localEnrollment = await readPrivateJson(join(stateDir, 'enrollment.json'));
  if (!localEnrollment?.id || !owner?.userID) return localEnrollment;
  const access = await readPrivateJson(join(stateDir, 'happy', 'access.key')).catch(() => null);
  if (!access?.token) return localEnrollment;
  const endpoint = cfg.controlEndpoint || `${cfg.remoteOrigin}/happy-control/v1`;
  const origin = new URL(endpoint).origin;
  const fingerprint = createHash('sha256').update(identity.publicKey).digest('hex');

  const remote = await refreshEnrollmentStateFromControl(cfg, stateDir, localEnrollment, owner);
  if (!remote || remote.id !== localEnrollment.id || remote.workerFingerprint !== fingerprint) return localEnrollment;
  const targetLaunch = remote.registration?.launchOptions ?? localEnrollment.registration?.launchOptions;
  if (!isLegacyCodexDefaultPolicy(targetLaunch)) return remote;

  const upgradedLaunchOptions = upgradeLegacyCodexPolicy(targetLaunch);
  if (!upgradedLaunchOptions) return remote;
  const saveSynced = async (enrollment) => {
    await writePrivate(join(stateDir, 'enrollment.json'), JSON.stringify(enrollment, null, 2) + '\n');
    await writePrivate(join(stateDir, 'registration.json'), JSON.stringify(enrollment.registration, null, 2) + '\n');
    const { statusObj } = await buildStatusSummary({ ...cfg, userID: owner.userID }, stateDir, identity, projectInfo, 'running');
    await writeExportedFiles(cfg, enrollment.registration, statusObj, enrollment);
  };
  const recoverApprovedReplacement = async () => {
    const items = await listOwnerEnrollments(endpoint, origin, access.token, owner.userID);
    return items.find((item) =>
      item?.state === 'approved'
      && item.replacesID === remote.id
      && sameWorkerIdentity(item, remote.registration, fingerprint)
      && sameLaunchOptions(item.registration?.launchOptions, upgradedLaunchOptions)
    ) || null;
  };

  if (remote.state === 'revoked') {
    // Only recover a lost receipt from a verified replacement; never resurrect a user-revoked Worker.
    const recovered = await recoverApprovedReplacement();
    if (recovered) {
      await saveSynced(recovered);
      logEvent('CODEX_DEFAULT_PERMISSIONS_RECOVERED', { enrollmentID: recovered.id, replacesID: remote.id, workerID: recovered.registration.id });
      return recovered;
    }
    return remote;
  }
  if (remote.state !== 'approved') return remote;

  try {
    const compatRes = await fetch(`${endpoint}/compatibility`, {
      method: 'GET',
      headers: { Origin: origin },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    const compat = compatRes.ok ? await compatRes.json().catch(() => null) : null;
    if (compat?.data?.codexDefaultPermissions !== 1) return remote;

    const nextRegistration = { ...remote.registration, launchOptions: upgradedLaunchOptions };
    const { signWorkerRegistrationProof } = await importLocalModule(
      join(runtimeRoot, 'packages', 'happy-agent', 'dist', 'automation', 'rest', 'index.mjs'),
    );
    const privateKey = createPrivateKey({
      key: identity.privateKey,
      format: 'pem',
      passphrase: identity.passphrase,
    });
    const proof = signWorkerRegistrationProof(owner.userID, nextRegistration, privateKey);
    const res = await fetch(`${endpoint}/workers/registrations`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${access.token}`,
        Origin: origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ registration: nextRegistration, proof, replacesID: remote.id }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    const payload = await res.json().catch(() => null);
    if (res.ok && payload?.ok && payload.data?.state === 'approved') {
      await saveSynced(payload.data);
      logEvent('CODEX_DEFAULT_PERMISSIONS_SYNCED', {
        enrollmentID: payload.data.id,
        replacesID: remote.id,
        workerID: payload.data.registration.id,
        machineID: payload.data.registration.machineID,
      });
      return payload.data;
    }
    if (res.status === 409) {
      const recovered = await recoverApprovedReplacement();
      if (recovered) {
        await saveSynced(recovered);
        logEvent('CODEX_DEFAULT_PERMISSIONS_RECOVERED', { enrollmentID: recovered.id, replacesID: remote.id, workerID: recovered.registration.id });
        return recovered;
      }
    }
    logEvent('CODEX_DEFAULT_PERMISSIONS_SYNC_SKIPPED', {
      status: res.status,
      code: payload?.error?.code || payload?.data?.state || 'UNKNOWN',
    });
  } catch (err) {
    logEvent('CODEX_DEFAULT_PERMISSIONS_SYNC_SKIPPED', { reason: err?.message || String(err) });
  }
  return remote;
}

async function listOwnerEnrollments(endpoint, origin, token, userID) {
  try {
    const res = await fetch(`${endpoint}/workers/registrations`, {
      headers: { Authorization: `Bearer ${token}`, Origin: origin },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return [];
    const payload = await res.json();
    const items = Array.isArray(payload?.data) ? payload.data : [];
    return items.filter((item) => item && item.userID === userID);
  } catch {
    return [];
  }
}

async function findMatchingOwnerEnrollment(endpoint, origin, token, userID, registration, fingerprint, { matchLaunchOptions = false } = {}) {
  const items = await listOwnerEnrollments(endpoint, origin, token, userID);
  return items.find((item) =>
    (item?.state === 'pending' || item?.state === 'approved')
    && item.workerFingerprint === fingerprint
    && item.registration?.id === registration.id
    && item.registration?.machineID === registration.machineID
    && item.registration?.projects?.[0]?.directory === registration.projects?.[0]?.directory
    && (!matchLaunchOptions || sameLaunchOptions(item.registration?.launchOptions, registration.launchOptions))
  ) || null;
}

async function cmdEnroll(cfg, options = {}) {
  const stateDir = ensurePrivateStateDir(cfg);
  await configureCustomCa(cfg, stateDir);
  const projectInfo = resolveProjectPath(cfg);
  let identity = await loadOrCreateIdentity(stateDir);
  const owner = await readPrivateJson(join(stateDir, 'owner.json'));
  const access = await readPrivateJson(join(stateDir, 'happy', 'access.key'));
  if (!owner?.userID || !access?.token) {
    throw new Error('WORKER_NOT_PAIRED_BEFORE_ENROLL');
  }
  const endpoint = cfg.controlEndpoint || `${cfg.remoteOrigin}/happy-control/v1`;
  const origin = new URL(endpoint).origin;
  const fingerprint = createHash('sha256').update(identity.publicKey).digest('hex');

  if (options.rotateWorkerId) {
    const runningProc = isWorkerRunning(stateDir);
    if (runningProc.running) {
      throw new Error(`WORKER_RUNNING_BEFORE_REENROLL:pid=${runningProc.pid}`);
    }
    const candidateWorkerID = allocateFreshWorkerId(cfg.workerID, `${identity.machineID}:${identity.publicKey}`);
    const currentWorkerID = effectiveWorkerId(cfg, identity);
    if (currentWorkerID === candidateWorkerID) {
      const candidateReg = await buildRegistration({ ...cfg, userID: owner.userID }, identity, projectInfo, stateDir);
      const existing = await findMatchingOwnerEnrollment(endpoint, origin, access.token, owner.userID, candidateReg, fingerprint);
      if (!existing) {
        throw new Error(`ENROLL_ID_STILL_CONFLICTS:${currentWorkerID}`);
      }
    } else {
      const rawIdentity = await readPrivateJson(join(stateDir, 'credentials', 'identity.json'));
      await writePrivate(join(stateDir, 'credentials', 'identity.json'), JSON.stringify({
        ...rawIdentity,
        workerID: candidateWorkerID,
        workerIdRotatedAt: new Date().toISOString(),
      }, null, 2) + '\n');
      identity = await loadOrCreateIdentity(stateDir);
    }
  }

  const registration = await buildRegistration({ ...cfg, userID: owner.userID }, identity, projectInfo, stateDir);
  // Default Codex enrollment exposes all five native modes (still defaulting to 'default').
  // Preserve explicit restrictions, model limits, and independent Claude consents.
  registration.launchOptions = codexEnrollmentPolicy(registration.launchOptions, options.claudeModes, options.claudeBypass);
  const persistEnrollment = async (enrollment, { keepApprovedLocal = false } = {}) => {
    const statusLabel = enrollment.state === 'approved' ? 'approved' : 'enrolled-pending';
    if (!keepApprovedLocal || enrollment.state === 'approved') {
      await writePrivate(join(stateDir, 'enrollment.json'), JSON.stringify(enrollment, null, 2) + '\n');
      await writePrivate(join(stateDir, 'registration.json'), JSON.stringify(enrollment.registration, null, 2) + '\n');
    }
    const { statusObj } = await buildStatusSummary({ ...cfg, userID: owner.userID }, stateDir, identity, projectInfo, statusLabel);
    await writeExportedFiles(cfg, enrollment.registration, statusObj, enrollment);
  };

  let replacesID;
  if (options.replaceCurrent) {
    const items = await listOwnerEnrollments(endpoint, origin, access.token, owner.userID);
    const sameIdentity = (item) => item.workerFingerprint === fingerprint
      && item.registration?.id === registration.id
      && item.registration?.machineID === registration.machineID
      && item.registration?.projects?.[0]?.directory === registration.projects?.[0]?.directory;
    const currentApproved = items.find((item) => item.state === 'approved' && sameIdentity(item));
    const existingPendingSame = items.find((item) => item.state === 'pending' && sameIdentity(item)
      && sameLaunchOptions(item.registration?.launchOptions, registration.launchOptions));
    if (currentApproved && sameLaunchOptions(currentApproved.registration?.launchOptions, registration.launchOptions)) {
      await persistEnrollment(currentApproved);
      logEvent('ENROLLMENT_RECOVERED', {
        enrollmentID: currentApproved.id,
        state: currentApproved.state,
        workerID: registration.id,
        machineID: registration.machineID,
        workerFingerprint: currentApproved.workerFingerprint,
      });
      return;
    }
    if (existingPendingSame) {
      await persistEnrollment(existingPendingSame, { keepApprovedLocal: Boolean(currentApproved) });
      logEvent('ENROLLMENT_RECOVERED', {
        enrollmentID: existingPendingSame.id,
        state: existingPendingSame.state,
        workerID: registration.id,
        machineID: registration.machineID,
        workerFingerprint: existingPendingSame.workerFingerprint,
      });
      return;
    }
    if (currentApproved) replacesID = currentApproved.id;
  } else {
    // Recover lost receipts idempotently when this exact identity already has a pending/approved registration.
    const matched = await findMatchingOwnerEnrollment(endpoint, origin, access.token, owner.userID, registration, fingerprint);
    if (matched) {
      await persistEnrollment(matched);
      logEvent('ENROLLMENT_RECOVERED', {
        enrollmentID: matched.id,
        state: matched.state,
        workerID: registration.id,
        machineID: registration.machineID,
        workerFingerprint: matched.workerFingerprint,
      });
      return;
    }
  }

  const { signWorkerRegistrationProof } = await importLocalModule(
    join(runtimeRoot, 'packages', 'happy-agent', 'dist', 'automation', 'rest', 'index.mjs'),
  );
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
    body: JSON.stringify({ registration, proof, ...(replacesID ? { replacesID } : {}) }),
    signal: AbortSignal.timeout(15000),
  });
  const payload = await res.json();
  if (!res.ok || !payload.ok) {
    const code = payload?.error?.code || `HTTP_${res.status}`;
    if (res.status === 409 && (code === 'WORKER_ALREADY_REGISTERED' || code === 'WORKER_REGISTRATION_CONFLICT')) {
      const retryMatched = await findMatchingOwnerEnrollment(
        endpoint, origin, access.token, owner.userID, registration, fingerprint,
        { matchLaunchOptions: Boolean(options.replaceCurrent) },
      );
      if (retryMatched) {
        await persistEnrollment(retryMatched, { keepApprovedLocal: Boolean(replacesID) });
        logEvent('ENROLLMENT_RECOVERED', {
          enrollmentID: retryMatched.id,
          state: retryMatched.state,
          workerID: registration.id,
          machineID: registration.machineID,
          workerFingerprint: retryMatched.workerFingerprint,
        });
        return;
      }
    }
    throw new Error(`ENROLL_REJECTED:${code}`);
  }
  const enrollment = payload.data;
  await persistEnrollment(enrollment, { keepApprovedLocal: Boolean(replacesID) });
  logEvent('ENROLLMENT_SUBMITTED', {
    enrollmentID: enrollment.id,
    state: enrollment.state,
    replacesID: enrollment.replacesID || null,
    workerID: registration.id,
    machineID: registration.machineID,
    workerFingerprint: enrollment.workerFingerprint,
  });
}

async function listOwnerEnrollmentsStrict(endpoint, origin, token) {
  const res = await fetch(`${endpoint}/workers/registrations`, {
    headers: { Authorization: `Bearer ${token}`, Origin: origin },
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok || !Array.isArray(payload.data)) {
    throw new Error(`CONTROL_UNAVAILABLE:${payload?.error?.code || res.status}`);
  }
  return payload.data;
}

function sameActivationIdentity(item, registration, fingerprint, userID) {
  const remote = item?.registration;
  return Boolean(
    item && remote
    && item.userID === userID
    && remote.userID === userID
    && item.workerFingerprint === fingerprint
    && remote.id === registration.id
    && remote.machineID === registration.machineID
    && remote.publicKey === registration.publicKey
    && remote.projects?.length === registration.projects?.length
    && remote.projects?.every((project, index) =>
      project?.id === registration.projects?.[index]?.id
      && project?.directory === registration.projects?.[index]?.directory)
  );
}

async function fetchOwnedEnrollment(endpoint, origin, token, id, userID) {
  const res = await fetch(`${endpoint}/workers/registrations/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${token}`, Origin: origin },
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  });
  const payload = await res.json().catch(() => null);
  if (res.status === 404) return null;
  if (!res.ok || !payload?.ok || !payload.data) {
    throw new Error(`CONTROL_UNAVAILABLE:${payload?.error?.code || res.status}`);
  }
  if (payload.data.userID !== userID) throw new Error('OWNER_MISMATCH');
  return payload.data;
}

function approvalBodyFor(enrollment) {
  return {
    digest: enrollment.digest,
    challenge: enrollment.challenge,
    ...(enrollment.registration?.launchOptions?.agentSource
      ? { agentSource: enrollment.registration.launchOptions.agentSource }
      : {}),
  };
}

async function approveOwnedEnrollment(cfg, stateDir, endpoint, origin, token, userID, enrollment) {
  try {
    await configureCustomCa(cfg, stateDir);
    const res = await fetch(`${endpoint}/workers/registrations/${encodeURIComponent(enrollment.id)}/approve`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(approvalBodyFor(enrollment)),
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    const payload = await res.json().catch(() => null);
    if (res.ok && payload?.ok && payload.data?.state === 'approved') return payload.data;
    if (res.status === 409 || payload?.error?.code === 'APPROVAL_REPLAY') {
      // Another tab or a retried click may already have approved the same request.
      const observed = await fetchOwnedEnrollment(endpoint, origin, token, enrollment.id, userID);
      if (observed?.state === 'approved') return observed;
    }
    if (res.status === 403 && payload?.error?.code === 'WORKER_REGISTRATION_EXPIRED') {
      throw new Error('DOT_ENROLLMENT_EXPIRED');
    }
    throw new Error(`DOT_APPROVAL_FAILED:${payload?.error?.code || res.status}`);
  } catch (err) {
    await configureCustomCa(cfg, stateDir).catch(() => {});
    throw err;
  }
}

async function persistActivatedEnrollment(cfg, stateDir, identity, projectInfo, owner, enrollment) {
  if (enrollment.state !== 'approved') throw new Error('DOT_APPROVAL_REQUIRED');
  await writePrivate(join(stateDir, 'enrollment.json'), JSON.stringify(enrollment, null, 2) + '\n');
  await writePrivate(join(stateDir, 'registration.json'), JSON.stringify(enrollment.registration, null, 2) + '\n');
  const { statusObj } = await buildStatusSummary({ ...cfg, userID: owner.userID }, stateDir, identity, projectInfo, 'paired');
  await writeExportedFiles(cfg, enrollment.registration, statusObj, enrollment);
}

async function cmdActivateDot(cfg, { pairingConfirmed = false } = {}) {
  if (!IS_WIN) throw new Error('WINDOWS_REQUIRED');
  const stateDir = ensurePrivateStateDir(cfg);
  await configureCustomCa(cfg, stateDir);
  const projectInfo = resolveProjectPath(cfg);
  const owner = await readPrivateJson(join(stateDir, 'owner.json'));
  const access = await readPrivateJson(join(stateDir, 'happy', 'access.key'));
  if (!owner?.userID || !access?.token) throw new Error('WORKER_NOT_PAIRED_BEFORE_ENROLL');
  const endpoint = cfg.controlEndpoint || `${cfg.remoteOrigin}${cfg.controlPath || '/happy-control'}/v1`;
  if (!/^https?:\/\//i.test(endpoint)) throw new Error('CONTROL_NOT_CONFIGURED');
  const origin = new URL(endpoint).origin;
  const identity = await loadOrCreateIdentity(stateDir);
  const fingerprint = createHash('sha256').update(identity.publicKey).digest('hex');
  const registration = await buildRegistration({ ...cfg, userID: owner.userID }, identity, projectInfo, stateDir);
  registration.launchOptions = codexEnrollmentPolicy(registration.launchOptions, false, false);

  const finish = async (enrollment, reused) => {
    if (!sameActivationIdentity(enrollment, registration, fingerprint, owner.userID)) {
      throw new Error('DOT_ENROLLMENT_IDENTITY_MISMATCH');
    }
    if (enrollment.state !== 'approved') throw new Error('DOT_APPROVAL_REQUIRED');
    await persistActivatedEnrollment(cfg, stateDir, identity, projectInfo, owner, enrollment);
    logEvent('DOT_ACTIVATED', {
      enrollmentID: enrollment.id,
      workerID: registration.id,
      machineID: registration.machineID,
      reused,
    });
    process.stdout.write(JSON.stringify({
      ok: true,
      enrollmentId: enrollment.id,
      state: enrollment.state,
      workerID: registration.id,
      machineID: registration.machineID,
      userID: owner.userID,
      effectiveProjectDir: projectInfo.effectiveProjectDir,
      reused,
    }) + '\n');
  };

  const ensureApproved = async (item, reused) => {
    if (item.state === 'approved') return finish(item, reused);
    if (item.state === 'pending') {
      const approved = await approveOwnedEnrollment(cfg, stateDir, endpoint, origin, access.token, owner.userID, item);
      return finish(approved, reused);
    }
    return null;
  };

  const localEnrollment = await readPrivateJson(join(stateDir, 'enrollment.json'));
  if (localEnrollment?.id) {
    const remote = await fetchOwnedEnrollment(endpoint, origin, access.token, localEnrollment.id, owner.userID);
    if (remote && sameActivationIdentity(remote, registration, fingerprint, owner.userID)) {
      if (remote.state === 'approved') return await finish(remote, true);
      if (remote.state === 'pending') return await ensureApproved(remote, true);
      if (remote.state === 'revoked' || remote.state === 'rejected') {
        if (!pairingConfirmed) throw new Error('DOT_APPROVAL_REVOKED');
      } else if (remote.state === 'expired') {
        if (!pairingConfirmed) throw new Error('DOT_ENROLLMENT_EXPIRED');
      }
    }
  }

  const items = await listOwnerEnrollmentsStrict(endpoint, origin, access.token);
  const owned = items.filter(item => item?.userID === owner.userID && sameActivationIdentity(item, registration, fingerprint, owner.userID));
  const approved = owned.find(item => item.state === 'approved');
  if (approved) return await finish(approved, true);
  const pending = owned.find(item => item.state === 'pending');
  if (pending) return await ensureApproved(pending, true);
  const blocked = owned.find(item => item.state === 'revoked' || item.state === 'rejected');
  if (blocked && !pairingConfirmed) throw new Error('DOT_APPROVAL_REVOKED');

  // No reusable pending/approved record. A fresh explicit pairing may replace a
  // previously revoked registration with a new record; ordinary refreshes never do.
  await cmdEnroll(cfg, {});
  const created = await readPrivateJson(join(stateDir, 'enrollment.json'));
  if (!created?.id) throw new Error('DOT_ENROLLMENT_MISSING');
  if (!sameActivationIdentity(created, registration, fingerprint, owner.userID)) {
    throw new Error('DOT_ENROLLMENT_IDENTITY_MISMATCH');
  }
  if (created.state === 'approved') return await finish(created, false);
  if (created.state !== 'pending') throw new Error(`DOT_ENROLLMENT_STATE:${created.state}`);
  const approvedNew = await approveOwnedEnrollment(cfg, stateDir, endpoint, origin, access.token, owner.userID, created);
  return await finish(approvedNew, false);
}

async function cmdPair(cfg, accountFile) {
  if (!accountFile) throw new Error('ACCOUNT_FILE_REQUIRED');
  const stateDir = ensurePrivateStateDir(cfg);
  await configureCustomCa(cfg, stateDir);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const account = await readPrivateJson(accountFile);
  if (!account || !account.userID || !account.token || !account.secret) {
    throw new Error('INVALID_ACCOUNT_FILE');
  }
  const happyHomeDirectory = join(stateDir, 'happy');
  await mkdir(happyHomeDirectory, { recursive: true, mode: 0o700 });
  const canonicalHappyHome = realpathSync(happyHomeDirectory);
  const relayURL = resolveConfiguredRelayUrl(cfg);
  process.env.HAPPY_HOME_DIR = canonicalHappyHome;
  process.env.HAPPY_SERVER_URL = relayURL;

  const { registerSingleHostWorker } = await importLocalModule(
    join(runtimeRoot, 'packages', 'happy-cli', 'dist', 'daemon', 'automationMain.mjs'),
  );
  await registerSingleHostWorker({
    relayURL,
    happyHomeDirectory: canonicalHappyHome,
    token: account.token,
    secret: Buffer.from(account.secret, 'base64'),
    machineId: identity.machineID,
    machineKey: Buffer.from(identity.machineKey, 'base64'),
  });

  await writePrivate(join(stateDir, 'owner.json'), JSON.stringify({ userID: account.userID, machineID: identity.machineID, relayURL, pairedAt: new Date().toISOString() }, null, 2) + '\n');
  await ensurePairedRelayBinding(cfg, stateDir, canonicalHappyHome, account.userID, { allowBackfill: false });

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
  const stateDir = ensurePrivateStateDir(cfg);
  await configureCustomCa(cfg, stateDir);
  injectBundledPath(cfg);
  const projectInfo = resolveProjectPath(cfg);
  const identity = await loadOrCreateIdentity(stateDir);
  const owner = await readPrivateJson(join(stateDir, 'owner.json'));
  const userID = cfg.userID || owner?.userID;
  if (!userID || userID === 'UNSET_USER_ID') {
    throw new Error('WORKER_NOT_PAIRED_USER_ID_MISSING');
  }
  const happyHomeDirectory = realpathSync(join(stateDir, 'happy'));
  if (!existsSync(join(happyHomeDirectory, 'access.key'))) {
    throw new Error('WORKER_NOT_PAIRED_ACCESS_KEY_MISSING');
  }
  // Fail closed on conflicting Relay binding; safely verify & backfill legacy
  // installations whose access.key/settings.json lacked serverUrl.
  const relayURL = await ensurePairedRelayBinding(cfg, stateDir, happyHomeDirectory, userID, { allowBackfill: true });
  const endpoint = cfg.controlEndpoint || `${cfg.remoteOrigin}/happy-control/v1`;
  const providersState = await loadProvidersState(stateDir, cfg);
  const runtimeEnv = await applyProviderRuntimeToState(stateDir, cfg, providersState);
  await syncLegacyCodexDefaultEnrollment(cfg, stateDir, { ...owner, userID }, identity, projectInfo);
  const registration = await buildRegistration({ ...cfg, userID }, identity, projectInfo, stateDir);

  process.env.HAPPY_HOME_DIR = happyHomeDirectory;
  process.env.HAPPY_SERVER_URL = relayURL;
  process.env.HAPPY_PROVIDER_RUNTIME_ENV_FILE = runtimeEnvFilePath(stateDir);
  process.env.HAPPY_PROVIDER_STATE_DIR = stateDir;

  for (const agentKey of ['codex', 'claude']) {
    const entry = runtimeEnv.byAgent?.[agentKey];
    if (!entry) continue;
    for (const key of entry.unset || []) delete process.env[key];
    for (const [key, val] of Object.entries(entry.set || {})) process.env[key] = val;
  }

  if (IS_WIN) {
    const existing = isWorkerRunning(stateDir, { checkLiveScan: true });
    if (existing.running && existing.pid && existing.pid !== process.pid) {
      throw new Error(`WORKER_ALREADY_RUNNING:${existing.pid}`);
    }
    await writePrivate(join(stateDir, 'worker.pid'), `${process.pid}\n`);
    await writePrivate(join(stateDir, 'worker.proc.json'), JSON.stringify({
      pid: process.pid,
      startedAt: Date.now(),
      runtimeMode: 'windows',
      execPath: process.execPath,
    }, null, 2) + '\n');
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

  const { statusObj, enrollment } = await buildStatusSummary({ ...cfg, userID }, stateDir, identity, projectInfo, 'running', { syncEnrollment: true });
  statusObj.workerProcess = { running: true, pid: process.pid };
  await writeExportedFiles(cfg, registration, statusObj, enrollment ?? undefined);
  logEvent('WORKER_STARTING', {
    runtimeMode: IS_WIN ? 'windows' : 'wsl2',
    pid: process.pid,
    workerID: registration.id,
    machineID: registration.machineID,
    endpoint,
    effectiveProjectDir: projectInfo.effectiveProjectDir,
    wslProjectDir: projectInfo.wslProjectDir,
    hasSslCertFile: Boolean(process.env.SSL_CERT_FILE),
  });

  const { automationWorkerMain } = await importLocalModule(
    join(runtimeRoot, 'packages', 'happy-cli', 'dist', 'daemon', 'automationMain.mjs'),
  );
  const host = new AbortController();
  const local = IS_WIN && watchLocalDot(cfg, stateDir, registration, happyHomeDirectory, host.signal)
    .catch(() => logEvent('DOT_HOST_STOPPED', { reason: 'DOT_STATUS_WRITE_FAILED' }));
  try {
    await automationWorkerMain(['--config', workerConfigPath], runtimeEnv.byAgent?.codex?.defaultModel || cfg.model || 'gpt-6.1-sol');
  } finally {
    host.abort();
    if (IS_WIN) {
      await local;
      try {
        const curPid = existsSync(join(stateDir, 'worker.pid')) ? Number(readFileSync(join(stateDir, 'worker.pid'), 'utf8').trim()) : null;
        if (curPid === process.pid) {
          rmSync(join(stateDir, 'worker.pid'), { force: true });
          rmSync(join(stateDir, 'worker.proc.json'), { force: true });
        }
      } catch {}
    }
  }
}

// Opt in once per paired identity and project. An older installation that only
// ran Worker must never start creating workspaces on upgrade or account change.
function dotBinding(cfg, registration) {
  return JSON.stringify([cfg.remoteOrigin, registration.userID, registration.machineID, registration.id, registration.projects[0].directory]);
}

async function verifyHostAcl(cfg, stateDir) {
  const audit = await repairWindowsPrivateStateAcl(stateDir, { verifyOnly: true, cfg });
  if (!audit.ok || audit.method !== 'ntfs-dotnet-acl' || audit.skippedReparsePoints?.length) throw Error('STATE_ACL_EPERM');
}

async function cmdEnableDot(cfg, account) {
  if (!IS_WIN) throw Error('WINDOWS_REQUIRED');
  const stateDir = ensurePrivateStateDir(cfg);
  await verifyHostAcl(cfg, stateDir);
  const owner = await readPrivateJson(join(stateDir, 'owner.json'));
  const enrollment = await readPrivateJson(join(stateDir, 'enrollment.json'));
  const access = await readPrivateJson(join(stateDir, 'happy', 'access.key'));
  if (!account || account !== owner?.userID || !access?.token || !enrollment?.id) throw Error('DOT_PAIR_REQUIRED');
  await configureCustomCa(cfg, stateDir);
  const relay = (cfg.relayURL || cfg.remoteOrigin + cfg.relayPath).replace(/\/+$/, '');
  if (new URL(relay).origin !== cfg.remoteOrigin || new URL(cfg.controlEndpoint).origin !== cfg.remoteOrigin ||
      await fetchRelayAccountId(relay, access.token) !== account) throw Error('DOT_ACCOUNT_CHANGED');
  const result = await fetch(cfg.controlEndpoint + '/workers/registrations/' + encodeURIComponent(enrollment.id), {
    headers: { Authorization: 'Bearer ' + access.token, Origin: cfg.remoteOrigin },
    redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  const remote = (await result.json()).data;
  const identity = await loadOrCreateIdentity(stateDir);
  if (!result.ok || remote?.state !== 'approved' || remote.userID !== account ||
      remote.workerFingerprint !== enrollment.workerFingerprint || remote.registration.id !== effectiveWorkerId(cfg, identity) ||
      remote.registration.machineID !== owner.machineID ||
      remote.registration.projects[0]?.directory !== resolveProjectPath(cfg).effectiveProjectDir) throw Error('DOT_APPROVAL_REQUIRED');
  // Persist the verified approved enrollment state locally so /client-setup & onboarding never stay stuck on pending.
  await writePrivate(join(stateDir, 'enrollment.json'), JSON.stringify(remote, null, 2) + '\n');
  if (cfg.exportEnrollmentPath) {
    await mkdir(dirname(cfg.exportEnrollmentPath), { recursive: true });
    await writeFile(cfg.exportEnrollmentPath, JSON.stringify(remote, null, 2) + '\n', 'utf8');
  }
  if (!(await probeExecutors(stateDir, cfg)).codex.executable) throw Error('DOT_CODEX_REQUIRED');
  await writePrivate(join(stateDir, 'dot-enabled.json'), JSON.stringify({ binding: dotBinding(cfg, remote.registration) }));
}

function canonicalDirKey(dir) {
  const cleaned = resolve(String(dir || '')).replace(/[\\/]+$/, '');
  return IS_WIN ? cleaned.toLowerCase() : cleaned;
}

function listLocalDotWorkspaces(stateDir, userID, machineID, projectDir, expectedRootHash) {
  const dotsDir = join(stateDir, 'dots');
  if (!existsSync(dotsDir) || !userID) {
    return { exactMachineMatch: null, uniqueDirMatch: null, dirCandidates: [] };
  }
  const targetDir = projectDir ? canonicalDirKey(projectDir) : '';
  const entries = [];
  for (const name of readdirSync(dotsDir)) {
    const dir = join(dotsDir, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch { continue; }
    const wsFile = join(dir, 'workspace.json');
    if (!existsSync(wsFile)) continue;
    let wsMeta = {};
    let bindMeta = null;
    try { wsMeta = JSON.parse(readFileSync(wsFile, 'utf8')); } catch { continue; }
    const bindFile = join(dir, 'dot-binding.json');
    if (existsSync(bindFile)) {
      try { bindMeta = JSON.parse(readFileSync(bindFile, 'utf8')); } catch {}
    }
    // Strictly isolate by account: never reuse a workspace without matching userID.
    if (bindMeta?.userID && bindMeta.userID !== userID) continue;
    if (!bindMeta?.userID && name !== expectedRootHash) continue;
    entries.push({
      dirName: name,
      root: dir,
      workspaceId: wsMeta.workspaceId || bindMeta?.workspaceId || wsMeta.requestId || name,
      requestId: wsMeta.requestId || null,
      title: wsMeta.title || name,
      machineID: bindMeta?.machineID || (name === expectedRootHash ? machineID : ''),
      projectDir: bindMeta?.projectDir || '',
      updatedAt: bindMeta?.updatedAt || '',
    });
  }
  const exactHash = entries.find((e) => e.dirName === expectedRootHash) || null;
  if (exactHash) return { exactMachineMatch: exactHash, uniqueDirMatch: null, dirCandidates: [exactHash] };
  const exactMachineMatch = machineID ? (entries.find((e) => e.machineID === machineID) || null) : null;
  const dirCandidates = targetDir ? entries.filter((e) => e.projectDir && canonicalDirKey(e.projectDir) === targetDir) : [];
  const uniqueDirMatch = !exactMachineMatch && dirCandidates.length === 1 ? dirCandidates[0] : null;
  return { exactMachineMatch, uniqueDirMatch, dirCandidates };
}

async function cmdWorkspaceCandidates(cfg) {
  const stateDir = ensurePrivateStateDir(cfg);
  const owner = await readPrivateJson(join(stateDir, 'owner.json'));
  const identity = await loadOrCreateIdentity(stateDir);
  const projectInfo = resolveProjectPath(cfg);
  if (!owner?.userID) {
    process.stdout.write(JSON.stringify({ ok: true, localMatch: null, remoteCandidates: [], ambiguousLocalCandidates: [] }) + '\n');
    return;
  }
  const registration = await buildRegistration({ ...cfg, userID: owner.userID }, identity, projectInfo, stateDir);
  const binding = dotBinding(cfg, registration);
  const expectedHash = createHash('sha256').update(binding).digest('hex').slice(0, 24);
  const found = listLocalDotWorkspaces(stateDir, owner.userID, registration.machineID, registration.projects[0]?.directory, expectedHash);
  const match = found.exactMachineMatch || found.uniqueDirMatch;
  process.stdout.write(JSON.stringify({
    ok: true,
    localMatch: match ? { workspaceId: match.workspaceId, title: match.title, machineID: match.machineID, reason: found.exactMachineMatch ? 'same-account-machine' : 'unique-account-project-dir' } : null,
    remoteCandidates: [],
    ambiguousLocalCandidates: found.dirCandidates.length > 1 ? found.dirCandidates.map((c) => ({ workspaceId: c.workspaceId, title: c.title, machineID: c.machineID })) : [],
  }) + '\n');
}

async function watchLocalDot(cfg, stateDir, registration, happyHome, signal) {
  const marker = join(stateDir, 'dot-enabled.json');
  const binding = dotBinding(cfg, registration);
  const statusFile = join(stateDir, 'dot-status.json');
  let last = '';
  function status(value) {
    const text = JSON.stringify({ ...value, pid: process.pid, machineID: registration.machineID });
    if (text === last) return;
    const temporary = statusFile + '.' + process.pid + '.tmp';
    writeFileSync(temporary, text, { flush: true });
    renameSync(temporary, statusFile);
    last = text;
  }
  const resolveHostedDefaults = (codexEnv) => {
    const executable = join(getWindowsRuntimeBase(cfg), 'codex', 'bin', 'codex.exe');
    const entrypoint = join(runtimeRoot, 'packages', 'happy-cli', 'bin', 'happy-hosted-dot.mjs');
    const lifecycle = {
      mode: 'happy-module-v1',
      module: join(runtimeRoot, 'packages', 'happy-cli', 'dist', 'codex', 'hostedDotLifecycle.cjs'),
    };
    const inputAuthority = {
      mode: 'happy-module-v1',
      module: join(runtimeRoot, 'packages', 'happy-cli', 'dist', 'codex', 'hostedDotAuthority.mjs'),
    };
    const codexHomeRoot = join(stateDir, 'codex-dots');
    const catalog = buildLocalDotModelCatalog(stateDir, codexEnv);
    const validEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    const pickEffort = (value) => (validEfforts.has(value) ? value : 'high');
    if (codexEnv?.authMode === 'api_key' && codexEnv.profileId) {
      const baseCheck = validateProviderBaseUrl(codexEnv.baseUrl, 'openai-responses');
      if (!baseCheck.ok) throw new Error(baseCheck.code || 'DOT_PROVIDER_URL_INVALID');
      const isOfficialOpenAi = baseCheck.normalizedUrl === 'https://api.openai.com/v1' || baseCheck.normalizedUrl === 'https://api.openai.com';
      const providerKey = isOfficialOpenAi ? 'openai' : codexEnv.profileId.replace(/[^A-Za-z0-9_-]/g, '_');
      const catalogEntry = catalog.find((m) => m.code === codexEnv.defaultModel) || catalog[0];
      const modelCatalogFile = join(stateDir, 'codex', 'models.json');
      const providerConfig = {
        ...(existsSync(modelCatalogFile) ? { model_catalog_json: modelCatalogFile } : {}),
        ...(isOfficialOpenAi ? {} : {
          [`model_providers.${providerKey}.name`]: codexEnv.providerName,
          [`model_providers.${providerKey}.base_url`]: baseCheck.normalizedUrl,
          [`model_providers.${providerKey}.wire_api`]: 'responses',
          [`model_providers.${providerKey}.env_key`]: 'OPENAI_API_KEY',
        }),
      };
      return {
        runtime: {
          kind: 'happy-codex-hosted-v1',
          entrypoint,
          executable,
          args: [],
          model: codexEnv.defaultModel,
          effort: pickEffort(catalogEntry?.defaultThinkingLevel),
          provider: providerKey,
          providerConfig,
          lifecycle,
          inputAuthority,
          authFile: join(stateDir, 'codex', 'auth.json'),
          environment: ['OPENAI_API_KEY'],
        },
        codexHomeRoot,
        memoryAccess: ['read', 'write', 'forget'],
      };
    }
    const defaultEntry = catalog.find((m) => m.isDefault) || catalog[0];
    const officialAuth = join(os.homedir(), '.codex', 'auth.json');
    return {
      runtime: {
        kind: 'happy-codex-hosted-v1',
        entrypoint,
        executable,
        args: [],
        model: defaultEntry?.code || cfg.model || 'gpt-5.4',
        effort: pickEffort(defaultEntry?.defaultThinkingLevel),
        provider: 'openai',
        providerConfig: {},
        lifecycle,
        inputAuthority,
        ...(existsSync(officialAuth) ? { authFile: officialAuth } : {}),
        environment: [],
      },
      codexHomeRoot,
      memoryAccess: ['read', 'write', 'forget'],
    };
  };
  const model = () => {
    const runtime = JSON.parse(readFileSync(runtimeEnvFilePath(stateDir), 'utf8')).byAgent.codex;
    const env = { ...process.env };
    for (const key of runtime.unset || []) delete env[key];
    Object.assign(env, runtime.set);
    return { executable: join(getWindowsRuntimeBase(cfg), 'codex', 'bin', 'codex.exe'), managed: Boolean(runtime.profileId), env };
  };
  const expectedHash = createHash('sha256').update(binding).digest('hex').slice(0, 24);
  const reused = listLocalDotWorkspaces(stateDir, registration.userID, registration.machineID, registration.projects[0]?.directory, expectedHash);
  const root = (reused.exactMachineMatch || reused.uniqueDirMatch)?.root || join(stateDir, 'dots', expectedHash);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const path = join(root, 'dot-binding.json');
    const previous = await readPrivateJson(path);
    const fields = {
      userID: registration.userID,
      machineID: registration.machineID,
      workerID: registration.id,
      projectDir: registration.projects[0].directory,
      remoteOrigin: cfg.remoteOrigin,
    };
    // A relaunch with the same binding is not an edit.
    if (!previous || Object.entries(fields).some(([key, value]) => previous[key] !== value)) {
      writeFileSync(path, JSON.stringify({ ...fields, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
    }
  } catch {}
  const titleSuffix = `${basename(registration.projects[0].directory) || 'workspace'} · ${registration.machineID.slice(0, 8)}`;
  let aclVerified = false;
  while (!signal.aborted) {
    let wait = 2500;
    try {
      if (existsSync(marker) && (await readPrivateJson(marker))?.binding === binding) {
        if (!aclVerified) {
          await verifyHostAcl(cfg, stateDir);
          aclVerified = true;
        }
        const { runLocalHost } = await importLocalModule(join(runtimeRoot, 'testloop.mjs'));
        const enrollment = await readPrivateJson(join(stateDir, 'enrollment.json'));
        const machine = { enrollmentID: enrollment?.id, methods: enrollment?.registration?.methods, workerID: registration.id, machineID: registration.machineID, directory: registration.projects[0].directory };
        const syncModels = (dotRoot) => syncLocalDotModelCatalog(stateDir, dotRoot);
        // Fail closed: access.key and settings.json must already carry the verified paired
        // Relay URL so env-stripped stdio MCP gateways stay bound to the same Relay.
        await ensurePairedRelayBinding(cfg, stateDir, happyHome, registration.userID, { allowBackfill: false });
        const runtimeEnv = JSON.parse(readFileSync(runtimeEnvFilePath(stateDir), 'utf8')).byAgent?.codex;
        if (runtimeEnv) {
          for (const key of runtimeEnv.unset || []) delete process.env[key];
          Object.assign(process.env, runtimeEnv.set);
        }
        const hostedDefaults = resolveHostedDefaults(runtimeEnv);
        await runLocalHost({ root, happyHome, machine, model, hostedDefaults, syncModels, binding, titleSuffix, ownerId: registration.userID }, signal, status);
      }
    } catch (err) {
      if (signal.aborted) break;
      if (err?.message === 'STATE_ACL_EPERM') aclVerified = false;
      const code = /^(STATE_ACL_EPERM|assistant_[a-z0-9_]+|lock_held)$/.test(err?.message) ? err.message : 'DOT_HOST_UNAVAILABLE';
      logEvent('DOT_HOST_RETRY', { reason: code });
      status({ error: code });
      wait = 15000;
    }
    await delay(wait, undefined, { signal }).catch(() => {});
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function cmdWorkerStatus(cfg) {
  const stateDir = ensurePrivateStateDir(cfg);
  const proc = isWorkerRunning(stateDir, { checkLiveScan: true });
  if (proc.running && proc.pid) {
    process.stdout.write(`RUNNING:${proc.pid}\n`);
  } else {
    process.stdout.write('STOPPED\n');
  }
}

function listOwnedDotRoots(stateDir) {
  const dotsBase = join(stateDir, 'dots');
  if (!existsSync(dotsBase)) return [];
  const roots = [];
  for (const entry of readdirSync(dotsBase, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(dotsBase, entry.name);
    if (existsSync(join(candidate, 'hosted-dots')) || existsSync(join(candidate, 'assistant.sqlite')) || existsSync(join(candidate, 'workspace.json'))) {
      roots.push(candidate);
    }
  }
  return roots;
}

async function stopOwnedHostedDotsSafely(stateDir) {
  const roots = listOwnedDotRoots(stateDir);
  if (!roots.length || (!IS_WIN && !existsSync(join(runtimeRoot, 'testloop.mjs')))) return false;
  const { stopHostedDots } = await importLocalModule(join(runtimeRoot, 'testloop.mjs'));
  for (const root of roots) await stopHostedDots(root);
  return true;
}

async function cmdStopWorker(cfg) {
  const stateDir = ensurePrivateStateDir(cfg);
  if (IS_WIN) {
    // The desktop, CLI and local Worker API share the same ownership and shutdown checks.
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', join(dirname(runtimeRoot), 'scripts', 'stop.ps1'), '-WorkerOnly'],
      { encoding: 'utf8', timeout: 65000, windowsHide: true });
    process.stdout.write(output.includes('ALREADY_STOPPED') ? 'ALREADY_STOPPED\n' : 'STOPPED\n');
    return;
  }
  const proc = isWorkerRunning(stateDir);
  const pidsToStop = new Set();
  if (proc.running && proc.pid) pidsToStop.add(proc.pid);

  // Also check daemon.state.json for graceful HTTP /stop and daemon PID
  let daemonPort = null;
  const daemonStateFile = join(stateDir, 'happy', 'daemon.state.json');
  if (existsSync(daemonStateFile)) {
    try {
      const ds = JSON.parse(readFileSync(daemonStateFile, 'utf8'));
      if (Number.isInteger(ds?.httpPort) && ds.httpPort > 0 && ds.httpPort <= 65535) {
        daemonPort = ds.httpPort;
      }
      if (Number.isInteger(ds?.pid) && ds.pid > 0 && isPidAlive(ds.pid)) {
        pidsToStop.add(ds.pid);
      }
    } catch {}
  }

  if (pidsToStop.size === 0) {
    const cleanedOrphanDots = await stopOwnedHostedDotsSafely(stateDir);
    rmSync(join(stateDir, 'worker.pid'), { force: true });
    rmSync(join(stateDir, 'worker.proc.json'), { force: true });
    process.stdout.write(cleanedOrphanDots ? 'STOPPED\n' : 'ALREADY_STOPPED\n');
    return;
  }

  if (daemonPort) {
    try {
      await fetch(`http://127.0.0.1:${daemonPort}/stop`, {
        method: 'POST',
        signal: AbortSignal.timeout(3000),
      });
    } catch {}
  }

  const waitDead = async (ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      let anyAlive = false;
      for (const pid of pidsToStop) {
        if (isPidAlive(pid)) { anyAlive = true; break; }
      }
      if (!anyAlive) return true;
      await delay(200);
    }
    return false;
  };

  // Wait generously (25s) for graceful HTTP /stop so watchLocalDot can finish
  // stopHostedDots (up to 15s/Dot) while detached child coding tasks stay alive.
  if (!(await waitDead(25000))) {
    for (const pid of pidsToStop) {
      if (!isPidAlive(pid)) continue;
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
    if (!(await waitDead(3000))) {
      for (const pid of pidsToStop) {
        if (isPidAlive(pid)) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
      }
      await waitDead(1500);
    }
  }

  // Ensure any owned Hosted Dot processes belonging strictly to this instance's stateDir
  // are cleanly shut down even if the Worker exited abruptly or timed out.
  await stopOwnedHostedDotsSafely(stateDir);

  rmSync(join(stateDir, 'worker.pid'), { force: true });
  rmSync(join(stateDir, 'worker.proc.json'), { force: true });
  try {
    const projectInfo = resolveProjectPath(cfg);
    const identity = await loadOrCreateIdentity(stateDir);
    const { registration, statusObj } = await buildStatusSummary(cfg, stateDir, identity, projectInfo, 'stopped');
    await writeExportedFiles(cfg, registration, statusObj);
  } catch {}
  process.stdout.write('STOPPED\n');
}

const FACTORY_RESET_STATE_ENTRIES = [
  'happy',
  'credentials',
  'codex',
  'codex-dots',
  'claude-api',
  'dots',
  'backups',
  'owner.json',
  'enrollment.json',
  'registration.json',
  'worker.json',
  'worker.pid',
  'worker.proc.json',
  'providers.json',
  'provider-secrets.json',
  'model.env.json',
  'runtime-env.json',
  'dot-enabled.json',
  'dot-status.json',
];

function isSameOrParentPath(parent, child) {
  const norm = (p) => {
    const r = resolve(p).replace(/[\\/]+$/, '');
    return IS_WIN ? r.toLowerCase() : r;
  };
  const a = norm(parent);
  const b = norm(child);
  const sep = IS_WIN ? '\\' : '/';
  return a === b || b.startsWith(a + sep);
}

async function cmdFactoryReset(cfg) {
  const stateDir = ensurePrivateStateDir(cfg);
  const canonicalState = existsSync(stateDir) ? realpathSync(stateDir) : resolve(stateDir);
  const homeDir = resolve(os.homedir());
  const stateRoot = resolve(canonicalState, '..');
  if (canonicalState === stateRoot || canonicalState.toLowerCase() === homeDir.toLowerCase()) {
    throw new Error('FACTORY_RESET_UNSAFE_STATE_DIR');
  }
  const projectCandidates = [cfg.windowsProjectDir, cfg.wslProjectDir].filter(Boolean);
  for (const proj of projectCandidates) {
    if (isSameOrParentPath(canonicalState, proj)) {
      throw new Error('FACTORY_RESET_STATE_CONTAINS_PROJECT');
    }
  }
  await cmdStopWorker(cfg);
  const stillRunning = isWorkerRunning(stateDir);
  if (stillRunning.running) {
    throw new Error(`WORKER_RUNNING_BEFORE_RESET:pid=${stillRunning.pid}`);
  }
  const cleared = [];
  for (const rel of FACTORY_RESET_STATE_ENTRIES) {
    const target = join(canonicalState, rel);
    if (!existsSync(target)) continue;
    rmSync(target, { recursive: true, force: true });
    cleared.push(rel);
  }
  if (IS_WIN) {
    repairWindowsPrivateStateAcl(canonicalState, { createIfMissing: true, cfg });
  } else {
    await chmod(canonicalState, 0o700).catch(() => {});
  }
  // Allocate a fresh identity + deterministic workerID immediately after reset so
  // subsequent enrollment never collides with the old registered cfg.workerID on Control.
  await loadOrCreateIdentity(canonicalState, { freshWorkerBase: cfg.workerID });
  logEvent('FACTORY_RESET_DONE', { clearedCount: cleared.length });
  process.stdout.write(JSON.stringify({ ok: true, reset: true, cleared }) + '\n');
}

function collectShardedSessionProcesses(happyHome, expectedMachineId, bootTimeMs) {
  const byKey = new Map();
  const consider = (sessionID, pid, meta = {}) => {
    if (!sessionID || !Number.isInteger(pid) || pid <= 0) return;
    if (expectedMachineId && meta.machineId && meta.machineId !== expectedMachineId) return;
    if (!meta.identity && meta.savedAt !== undefined && meta.savedAt < bootTimeMs) return;
    const key = `${sessionID}:${pid}`;
    const prev = byKey.get(key);
    if (!prev || (meta.savedAt ?? 0) >= (prev.savedAt ?? 0)) {
      byKey.set(key, { sessionID, pid, ...prev, ...meta });
    }
  };

  // 1. Sharded sessions.json.processes (layout 2 MetadataStore envelope + legacy flat files).
  const procDir = join(happyHome, 'sessions.json.processes');
  const latestBySession = new Map();
  const visit = (dir, depth) => {
    if (depth > 2 || !existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) { visit(full, depth + 1); continue; }
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      let data;
      try { data = JSON.parse(readFileSync(full, 'utf8')); } catch { continue; }
      if (!data || typeof data !== 'object') continue;
      const archived = data.value && typeof data.value === 'object' ? data.value : data;
      const procObj = archived?.process && typeof archived.process === 'object' ? archived.process : archived;
      const meta = procObj?.metadata && typeof procObj.metadata === 'object' ? procObj.metadata : archived?.metadata;
      const sessionID = typeof archived?.sessionID === 'string'
        ? archived.sessionID
        : (depth === 0 ? ent.name.replace(/\.json$/, '') : '');
      const pid = Number(meta?.hostPid ?? procObj?.hostPid ?? procObj?.pid ?? archived?.pid);
      const machineId = typeof meta?.machineId === 'string' ? meta.machineId : undefined;
      const savedAt = Number.isFinite(Number(procObj?.savedAt ?? archived?.savedAt)) ? Number(procObj?.savedAt ?? archived?.savedAt) : undefined;
      if (!sessionID || !Number.isInteger(pid) || pid <= 0) continue;
      if (expectedMachineId && machineId && machineId !== expectedMachineId) continue;
      if (savedAt !== undefined && savedAt < bootTimeMs) continue;
      const prev = latestBySession.get(sessionID);
      if (!prev || (savedAt ?? 0) >= (prev.savedAt ?? 0)) {
        latestBySession.set(sessionID, { sessionID, pid, machineId, savedAt, source: 'process_archive' });
      }
    }
  };
  visit(procDir, 0);
  for (const item of latestBySession.values()) consider(item.sessionID, item.pid, item);

  // 2. sessions.json and sessions.json.sleep/*.json
  const addPersisted = (sessionID, session, source) => {
    if (!session || typeof session !== 'object') return;
    const identity = session.taskOwner?.identity;
    const pid = Number(identity?.pid ?? session.metadata?.hostPid);
    const machineId = typeof session.metadata?.machineId === 'string' ? session.metadata.machineId : undefined;
    const savedAt = Number.isFinite(Number(session.savedAt)) ? Number(session.savedAt) : undefined;
    consider(sessionID, pid, {
      source,
      machineId,
      savedAt,
      cwd: identity?.cwd || session.metadata?.path,
      processGroup: identity?.processGroup,
      identity,
    });
  };
  const sessionsPath = join(happyHome, 'sessions.json');
  if (existsSync(sessionsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(sessionsPath, 'utf8'));
      if (parsed?.sessions && typeof parsed.sessions === 'object') {
        for (const [id, sess] of Object.entries(parsed.sessions)) addPersisted(id, sess, 'sessions_file');
      }
    } catch {}
  }
  const sleepDir = join(happyHome, 'sessions.json.sleep');
  if (existsSync(sleepDir)) {
    for (const ent of readdirSync(sleepDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      try {
        const env = JSON.parse(readFileSync(join(sleepDir, ent.name), 'utf8'));
        if (env?.version === 1 && typeof env.id === 'string' && env.session) addPersisted(env.id, env.session, 'sleep_file');
      } catch {}
    }
  }
  return [...byKey.values()];
}

function readBootstrapLinuxProc(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = statText.slice(statText.lastIndexOf(')') + 2).trim().split(/\s+/);
    if (fields[0] === 'Z' || fields[0] === 'X') return null;
    const uid = statSync(`/proc/${pid}`).uid;
    const ppid = Number(fields[1]);
    const pgid = Number(fields[2]);
    const startTicks = fields[19];
    let env = null;
    try {
      env = {};
      for (const entry of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
        const eq = entry.indexOf('=');
        if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
      }
    } catch {}
    return { uid, ppid, pgid: Number.isInteger(pgid) && pgid > 0 ? pgid : undefined, startTicks, env };
  } catch {
    return null;
  }
}

function readBootstrapLinuxDescendants(rootPid, expectedUid) {
  if (process.platform !== 'linux' || !Number.isInteger(rootPid) || rootPid <= 1) return [];
  const byPpid = new Map();
  let entries;
  try { entries = readdirSync('/proc', { withFileTypes: true }); } catch { return []; }
  for (const ent of entries) {
    if (!ent.isDirectory() || !/^\d+$/.test(ent.name)) continue;
    const pid = Number(ent.name);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    const info = readBootstrapLinuxProc(pid);
    if (!info || !info.startTicks) continue;
    if (expectedUid !== undefined && info.uid !== expectedUid) continue;
    const list = byPpid.get(info.ppid) || [];
    list.push({ pid, startTicks: info.startTicks, uid: info.uid });
    byPpid.set(info.ppid, list);
  }
  const out = [];
  const seen = new Set([rootPid]);
  const q = [rootPid];
  while (q.length > 0) {
    const cur = q.shift();
    for (const c of (byPpid.get(cur) || [])) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      out.push(c);
      q.push(c.pid);
    }
  }
  return out;
}

function isBootstrapDescendantAlive(desc) {
  const live = readBootstrapLinuxProc(desc.pid);
  return Boolean(live && live.uid === desc.uid && live.startTicks === desc.startTicks);
}

async function cmdUnbind(cfg, { cancelInFlight = false, forceLocalClear = false, dryRun = false } = {}) {
  const stateDir = ensurePrivateStateDir(cfg);
  const happyHome = join(stateDir, 'happy');
  const access = await readPrivateJson(join(happyHome, 'access.key'));
  const enrollment = await readPrivateJson(join(stateDir, 'enrollment.json'));
  const workerCfg = await readPrivateJson(join(stateDir, 'worker.json'));
  const endpoint = workerCfg?.endpoint || cfg.controlEndpoint || (cfg.remoteOrigin ? `${cfg.remoteOrigin}${cfg.controlPath || '/happy-control'}/v1` : null);
  const relayURL = access?.serverUrl || cfg.relayURL || (cfg.remoteOrigin ? `${cfg.remoteOrigin}${cfg.relayPath || '/home-relay'}` : null);
  const workerID = workerCfg?.registration?.id || enrollment?.registration?.id || cfg.workerID || null;
  const machineID = workerCfg?.registration?.machineID || enrollment?.registration?.machineID || null;
  let staticWorker = Boolean(workerID && !enrollment?.id);
  const bootTimeMs = Date.now() - os.uptime() * 1000;

  // 1. Check in-flight queue tasks (block unless cancelInFlight) and discover live associated sessions.
  const inFlight = [];
  const scanQueue = (dir, depth = 0) => {
    if (depth > 3 || !existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) scanQueue(full, depth + 1);
      else if (ent.isFile() && ent.name === 'queue.json') {
        try {
          const data = JSON.parse(readFileSync(full, 'utf8'));
          const tasks = Array.isArray(data?.tasks) ? data.tasks : (Array.isArray(data) ? data : []);
          for (const task of tasks) {
            if (workerID && task?.workerID && task.workerID !== workerID) continue;
            const st = String(task?.state ?? 'unknown');
            if (!['completed', 'cancelled', 'failed'].includes(st)) {
              inFlight.push({ id: String(task?.id ?? task?.requestID ?? 'unknown'), sessionID: task?.sessionID, state: st });
            }
          }
        } catch {}
      }
    }
  };
  scanQueue(join(happyHome, 'automation-worker'));
  if (machineID) {
    const mDir = join(os.homedir(), '.local', 'state', 'happy-control', 'machines', createHash('sha256').update(machineID).digest('hex'));
    scanQueue(mDir);
  }

  let daemonPort = null;
  const daemonState = await readPrivateJson(join(happyHome, 'daemon.state.json'));
  const daemonChildren = [];
  if (daemonState && Number.isInteger(daemonState.pid) && isPidAlive(daemonState.pid) && Number.isInteger(daemonState.httpPort)) {
    daemonPort = daemonState.httpPort;
    try {
      const lr = await fetch(`http://127.0.0.1:${daemonPort}/list`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(3000),
      });
      if (lr.ok) {
        const body = await lr.json().catch(() => null);
        for (const row of (body?.children || [])) {
          if (row?.happySessionId && Number.isInteger(row?.pid) && row.pid > 0) {
            daemonChildren.push({ sessionID: row.happySessionId, pid: row.pid, source: 'daemon_list', daemonTracked: true });
          }
        }
      }
    } catch {}
  }

  const diskSessions = collectShardedSessionProcesses(happyHome, machineID, bootTimeMs);
  const mergedMap = new Map();
  for (const item of [...diskSessions, ...daemonChildren]) {
    const key = `${item.sessionID}:${item.pid}`;
    mergedMap.set(key, { ...(mergedMap.get(key) || {}), ...item, daemonTracked: Boolean(mergedMap.get(key)?.daemonTracked || item.daemonTracked) });
  }
  const isGroupAlive = (pgid) => {
    if (IS_WIN || !Number.isInteger(pgid) || pgid <= 1) return false;
    try { process.kill(-pgid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
  };
  const associatedSessions = [...mergedMap.values()].filter(p => isPidAlive(p.pid) || (p.processGroup === p.pid && isGroupAlive(p.processGroup)));

  if (inFlight.length > 0 && !cancelInFlight) {
    const out = {
      ok: false,
      status: 'blocked_inflight',
      inFlightTasks: inFlight,
      message: '检测到运行中的在途任务，未强制中断；请先确认任务状态或传 cancelInFlight=true。',
    };
    process.stdout.write(JSON.stringify(out) + '\n');
    return;
  }
  if (dryRun) {
    process.stdout.write(JSON.stringify({ ok: true, status: 'confirmed', dryRun: true, inFlightTasks: inFlight, associatedSessions: associatedSessions.map(s => ({ sessionID: s.sessionID, pid: s.pid, source: s.source })), endpoint, relayURL, staticWorker }) + '\n');
    return;
  }

  // 2. Close ALL associated session execution channels FIRST (via daemon /stop-session + verified process-group teardown).
  const sessionsStopped = [];
  const sessionsFailed = [];
  const sessionsUnconfirmed = [];
  const sessionsSkippedUnowned = [];
  const remainingPids = [];
  const resolvedHappyHome = resolve(happyHome);
  const myUid = process.getuid ? process.getuid() : undefined;

  for (const proc of associatedSessions) {
    const linuxProc = readBootstrapLinuxProc(proc.pid);
    const rawPgid = proc.processGroup ?? linuxProc?.pgid;
    const pgid = (!IS_WIN && Number.isInteger(rawPgid) && rawPgid === proc.pid && rawPgid > 1 && rawPgid !== process.pid) ? rawPgid : undefined;
    let descendants = [];
    const anyDescAlive = () => descendants.some(isBootstrapDescendantAlive);
    const stillUp = () => isPidAlive(proc.pid) || (pgid ? isGroupAlive(pgid) : false) || anyDescAlive();
    const waitGone = async (ms) => {
      const deadline = Date.now() + ms;
      while (stillUp() && Date.now() < deadline) await delay(50);
      return !stillUp();
    };

    if (daemonPort && proc.daemonTracked) {
      if (process.platform === 'linux' && linuxProc && (myUid === undefined || linuxProc.uid === myUid)) {
        descendants = readBootstrapLinuxDescendants(proc.pid, myUid);
      }
      try {
        await fetch(`http://127.0.0.1:${daemonPort}/stop-session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: proc.sessionID }),
          signal: AbortSignal.timeout(3000),
        });
      } catch {}
      if (await waitGone(3500)) {
        sessionsStopped.push({ sessionID: proc.sessionID, pid: proc.pid, method: 'daemon_stop_session' });
        continue;
      }
    }

    if (!stillUp()) {
      sessionsStopped.push({ sessionID: proc.sessionID, pid: proc.pid, method: 'already_exited' });
      continue;
    }

    // Verify ownership before direct OS signal so unrelated instances/user processes are never touched.
    let owned = Boolean(proc.daemonTracked);
    if (!owned && process.platform === 'linux') {
      const live = readBootstrapLinuxProc(proc.pid);
      if (!live) {
        if (!stillUp()) { sessionsStopped.push({ sessionID: proc.sessionID, pid: proc.pid, method: 'already_exited' }); continue; }
        sessionsUnconfirmed.push({ sessionID: proc.sessionID, pid: proc.pid, reason: 'ownership_unverifiable' });
        remainingPids.push(proc.pid);
        continue;
      }
      if (myUid !== undefined && live.uid !== myUid) {
        sessionsSkippedUnowned.push({ sessionID: proc.sessionID, pid: proc.pid, reason: 'uid_mismatch' });
        continue;
      }
      const envHome = live.env?.HAPPY_HOME_DIR;
      if (typeof envHome === 'string' && envHome.trim()) {
        if (resolve(envHome.trim()) !== resolvedHappyHome) {
          sessionsSkippedUnowned.push({ sessionID: proc.sessionID, pid: proc.pid, reason: 'different_happy_home' });
          continue;
        }
        owned = true;
      } else {
        sessionsUnconfirmed.push({ sessionID: proc.sessionID, pid: proc.pid, reason: 'ownership_unverifiable' });
        remainingPids.push(proc.pid);
        continue;
      }
    }
    if (!owned && IS_WIN) {
      sessionsUnconfirmed.push({ sessionID: proc.sessionID, pid: proc.pid, reason: 'ownership_unverifiable' });
      remainingPids.push(proc.pid);
      continue;
    }
    if (process.platform === 'linux' && descendants.length === 0 && isPidAlive(proc.pid)) {
      descendants = readBootstrapLinuxDescendants(proc.pid, myUid);
    }

    if (IS_WIN) {
      try { execFileSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000, windowsHide: true }); } catch {}
      if (await waitGone(3000)) sessionsStopped.push({ sessionID: proc.sessionID, pid: proc.pid, method: 'win32_taskkill_tree' });
      else { sessionsFailed.push({ sessionID: proc.sessionID, pid: proc.pid, reason: `session_pid_${proc.pid}_still_alive` }); remainingPids.push(proc.pid); }
    } else {
      const sig = (s) => {
        if (pgid) { try { process.kill(-pgid, s); } catch {} }
        if (isPidAlive(proc.pid)) { try { process.kill(proc.pid, s); } catch {} }
        for (const d of descendants) {
          if (isBootstrapDescendantAlive(d)) { try { process.kill(d.pid, s); } catch {} }
        }
      };
      sig('SIGTERM');
      if (await waitGone(3500)) {
        sessionsStopped.push({ sessionID: proc.sessionID, pid: proc.pid, method: pgid ? 'process_group_sigterm' : 'pid_sigterm' });
      } else {
        sig('SIGKILL');
        if (await waitGone(2000)) sessionsStopped.push({ sessionID: proc.sessionID, pid: proc.pid, method: pgid ? 'process_group_sigkill' : 'pid_sigkill' });
        else { sessionsFailed.push({ sessionID: proc.sessionID, pid: proc.pid, reason: `session_pid_${proc.pid}_still_alive` }); remainingPids.push(proc.pid); }
      }
    }
  }

  const sessionsStatus = (sessionsFailed.length > 0 || sessionsUnconfirmed.length > 0)
    ? 'unconfirmed'
    : (associatedSessions.length > 0 ? 'confirmed' : 'skipped');

  const deactivatedSessionIDs = [];
  if (relayURL && access?.token && sessionsStopped.length > 0) {
    const relayBase = relayURL.replace(/\/+$/, '');
    for (const sid of [...new Set(sessionsStopped.map(s => s.sessionID).filter(Boolean))]) {
      try {
        const res = await fetch(`${relayBase}/v1/sessions/${encodeURIComponent(sid)}/archive`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${access.token}`, 'X-Happy-Deactivate-Only': '1' },
          redirect: 'error',
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok || res.status === 404) deactivatedSessionIDs.push(sid);
      } catch {}
    }
  }

  // 3. Stop worker daemon & owned dots AFTER session execution channels are stopped.
  await cmdStopWorker(cfg);

  // 3. Disable Windows HKCU Run autostart if on Windows.
  let autostartDisabled = false;
  if (IS_WIN) {
    try {
      execFileSync('reg.exe', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'HappyClientWorker', '/f'], { stdio: 'ignore', timeout: 5000 });
      autostartDisabled = true;
    } catch {
      autostartDisabled = true; // entry absent
    }
  }

  // 4. Confirm server-side Control revocation FIRST (DELETE /workers/registrations/:id + readback).
  await configureCustomCa(cfg, stateDir).catch(() => {});
  const revokedRegistrationIDs = [];
  const grantsDeleted = [];
  const grantsFailed = [];
  const controlErrors = [];
  let enrollmentRevoked = 'skipped';
  let controlStatus = 'skipped';
  const hasLocalControlFiles = Boolean(enrollment || workerCfg);
  const extractErrCode = (body) => (typeof body?.error?.code === 'string' ? body.error.code : typeof body?.error === 'string' ? body.error : typeof body?.code === 'string' ? body.code : '');

  if (endpoint && access?.token) {
    const base = endpoint.replace(/\/+$/, '');
    let controlOrigin = null;
    try {
      const parsed = new URL(base);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') controlOrigin = parsed.origin;
    } catch {}
    if (!controlOrigin) {
      enrollmentRevoked = 'unconfirmed';
      controlErrors.push('invalid_control_endpoint');
      controlStatus = 'unconfirmed';
    } else {
      const ownerHeaders = (withJson = false) => ({
        Authorization: `Bearer ${access.token}`,
        Origin: controlOrigin,
        ...(withJson ? { 'Content-Type': 'application/json' } : {}),
      });
      const matchesReg = (reg) => Boolean(
        (enrollment?.id && reg?.id === enrollment.id)
        || (workerID && reg?.registration?.id === workerID)
        || (machineID && reg?.registration?.machineID === machineID),
      );
      const matchesHostWorker = (w) => Boolean(
        (workerID && w?.id === workerID)
        || (machineID && w?.machineID === machineID),
      );
      let reachable = true;
      let listedRegs = null;
      try {
        const listRegRes = await fetch(`${base}/workers/registrations`, {
          method: 'GET',
          headers: ownerHeaders(),
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        const listRegBody = await listRegRes.json().catch(() => null);
        if (listRegRes.ok && listRegBody?.ok === true && Array.isArray(listRegBody?.data)) {
          listedRegs = listRegBody.data;
        } else {
          controlErrors.push(`list_registrations_http_${listRegRes.status}`);
          enrollmentRevoked = 'unconfirmed';
        }
      } catch {
        reachable = false;
        controlErrors.push('control_unreachable');
        enrollmentRevoked = 'unconfirmed';
      }

      if (reachable && listedRegs !== null) {
        const matchedRegs = listedRegs.filter(matchesReg);
        const activeRegs = matchedRegs.filter(r => r?.state === 'approved' || r?.state === 'pending');
        if (activeRegs.length > 0) {
          staticWorker = false;
          let sawStaticImmutable = false;
          for (const reg of activeRegs) {
            const regId = String(reg.id);
            try {
              const delRes = await fetch(`${base}/workers/registrations/${encodeURIComponent(regId)}`, {
                method: 'DELETE',
                headers: ownerHeaders(),
                redirect: 'error',
                signal: AbortSignal.timeout(8000),
              });
              const delBody = await delRes.json().catch(() => null);
              if (delRes.ok && delBody?.ok === true && delBody?.data?.state === 'revoked') {
                revokedRegistrationIDs.push(regId);
              } else if (delRes.status === 409 && extractErrCode(delBody) === 'STATIC_WORKER_IMMUTABLE') {
                staticWorker = true;
                sawStaticImmutable = true;
              } else {
                const code = extractErrCode(delBody);
                controlErrors.push(`revoke_registration_${regId}_http_${delRes.status}${code ? `_${code}` : ''}`);
              }
            } catch {
              reachable = false;
              controlErrors.push(`revoke_registration_${regId}_unreachable`);
              break;
            }
          }
          if (sawStaticImmutable && controlErrors.length === 0) {
            enrollmentRevoked = 'static_immutable';
          } else if (reachable && controlErrors.length === 0) {
            try {
              const verifyRes = await fetch(`${base}/workers/registrations`, {
                method: 'GET',
                headers: ownerHeaders(),
                redirect: 'error',
                signal: AbortSignal.timeout(8000),
              });
              const verifyBody = await verifyRes.json().catch(() => null);
              if (!verifyRes.ok || verifyBody?.ok !== true || !Array.isArray(verifyBody?.data)) {
                controlErrors.push(`readback_registrations_http_${verifyRes.status}`);
                enrollmentRevoked = 'unconfirmed';
              } else {
                const stillActive = verifyBody.data.filter(r => matchesReg(r) && (r?.state === 'approved' || r?.state === 'pending'));
                const allRevoked = revokedRegistrationIDs.every(id => verifyBody.data.find(r => String(r?.id) === id)?.state === 'revoked');
                if (stillActive.length > 0 || !allRevoked) {
                  controlErrors.push('registration_still_active_on_readback');
                  enrollmentRevoked = 'unconfirmed';
                } else {
                  const machRes = await fetch(`${base}/host-read/machines`, {
                    method: 'GET',
                    headers: ownerHeaders(),
                    redirect: 'error',
                    signal: AbortSignal.timeout(8000),
                  });
                  const machBody = await machRes.json().catch(() => null);
                  if (!machRes.ok || machBody?.ok !== true || !Array.isArray(machBody?.data?.workers)) {
                    controlErrors.push(`readback_machines_http_${machRes.status}`);
                    enrollmentRevoked = 'unconfirmed';
                  } else if (machBody.data.workers.some(matchesHostWorker)) {
                    controlErrors.push('worker_still_active_on_readback');
                    enrollmentRevoked = 'unconfirmed';
                  } else {
                    enrollmentRevoked = 'revoked';
                  }
                }
              }
            } catch {
              reachable = false;
              controlErrors.push('readback_unreachable');
              enrollmentRevoked = 'unconfirmed';
            }
          } else {
            enrollmentRevoked = 'unconfirmed';
          }
        } else {
          try {
            const machRes = await fetch(`${base}/host-read/machines`, {
              method: 'GET',
              headers: ownerHeaders(),
              redirect: 'error',
              signal: AbortSignal.timeout(8000),
            });
            const machBody = await machRes.json().catch(() => null);
            if (!machRes.ok || machBody?.ok !== true || !Array.isArray(machBody?.data?.workers)) {
              controlErrors.push(`list_machines_http_${machRes.status}`);
              enrollmentRevoked = 'unconfirmed';
            } else if (machBody.data.workers.some(matchesHostWorker)) {
              staticWorker = true;
              enrollmentRevoked = 'static_immutable';
            } else if (matchedRegs.length > 0) {
              staticWorker = false;
              enrollmentRevoked = 'revoked';
            } else {
              staticWorker = false;
              enrollmentRevoked = 'not_found';
            }
          } catch {
            reachable = false;
            controlErrors.push('list_machines_unreachable');
            enrollmentRevoked = 'unconfirmed';
          }
        }
      }

      if (reachable) {
        try {
          const listRes = await fetch(`${base}/connections`, {
            method: 'GET',
            headers: ownerHeaders(),
            redirect: 'error',
            signal: AbortSignal.timeout(8000),
          });
          const payload = await listRes.json().catch(() => null);
          if (listRes.ok && payload?.ok === true && Array.isArray(payload?.data)) {
            for (const conn of payload.data) {
              if (conn?.state === 'revoked' || conn?.state === 'expired') continue;
              const grantID = conn?.id ?? conn?.grantID;
              const connWorker = conn?.workerID ?? conn?.workerId ?? conn?.scope?.workerID;
              const connMachine = conn?.machineID ?? conn?.machineId;
              if (!grantID) continue;
              if (workerID && connWorker && connWorker !== workerID) continue;
              if (!connWorker && machineID && connMachine && connMachine !== machineID) continue;
              if (!workerID && !machineID) continue;
              try {
                const delRes = await fetch(`${base}/connections/${encodeURIComponent(String(grantID))}`, {
                  method: 'DELETE',
                  headers: ownerHeaders(),
                  redirect: 'error',
                  signal: AbortSignal.timeout(8000),
                });
                const delBody = await delRes.json().catch(() => null);
                if (delRes.ok && delBody?.ok === true && (!delBody?.data?.state || delBody.data.state === 'revoked')) {
                  grantsDeleted.push(String(grantID));
                } else {
                  grantsFailed.push(String(grantID));
                }
              } catch {
                grantsFailed.push(String(grantID));
              }
            }
          } else {
            controlErrors.push(`list_connections_http_${listRes.status}`);
          }
        } catch {
          reachable = false;
          controlErrors.push('list_connections_unreachable');
        }
      }

      if (reachable) {
        try {
          const hrQuery = machineID ? `?machineID=${encodeURIComponent(machineID)}` : '';
          const hrRes = await fetch(`${base}/host-read/grants${hrQuery}`, {
            method: 'GET',
            headers: ownerHeaders(),
            redirect: 'error',
            signal: AbortSignal.timeout(8000),
          });
          const hrPayload = await hrRes.json().catch(() => null);
          if (hrRes.ok && hrPayload?.ok === true && Array.isArray(hrPayload?.data?.grants)) {
            for (const grant of hrPayload.data.grants) {
              if (grant?.state !== 'active') continue;
              if (workerID && grant?.workerID && grant.workerID !== workerID) continue;
              if (machineID && grant?.machineID && grant.machineID !== machineID) continue;
              const gid = String(grant.id);
              try {
                const revRes = await fetch(`${base}/host-read/grants/${encodeURIComponent(gid)}/revoke`, {
                  method: 'POST',
                  headers: ownerHeaders(true),
                  body: '{}',
                  redirect: 'error',
                  signal: AbortSignal.timeout(8000),
                });
                const revBody = await revRes.json().catch(() => null);
                if (revRes.ok && revBody?.ok === true && revBody?.data?.state === 'revoked') {
                  grantsDeleted.push(`host-read:${gid}`);
                } else {
                  grantsFailed.push(`host-read:${gid}`);
                }
              } catch {
                grantsFailed.push(`host-read:${gid}`);
              }
            }
          } else {
            controlErrors.push(`list_host_read_grants_http_${hrRes.status}`);
          }
        } catch {
          reachable = false;
          controlErrors.push('list_host_read_grants_unreachable');
        }
      }

      controlStatus = reachable && controlErrors.length === 0 && grantsFailed.length === 0 && enrollmentRevoked !== 'unconfirmed'
        ? 'confirmed'
        : 'unconfirmed';
    }
  } else if (hasLocalControlFiles) {
    enrollmentRevoked = 'unconfirmed';
    controlErrors.push(!endpoint ? 'missing_control_endpoint' : 'missing_access_token');
    controlStatus = 'unconfirmed';
  }

  // 5. Check Relay reachability BEFORE clearing local old-site pairing credentials.
  let relayStatus = 'skipped';
  let relayDetail;
  if (relayURL && access?.token) {
    try {
      const r = await fetch(`${relayURL.replace(/\/+$/, '')}/v1/account/profile`, {
        headers: { Authorization: `Bearer ${access.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        relayStatus = 'confirmed';
      } else {
        relayStatus = 'unconfirmed';
        relayDetail = `relay_profile_http_${r.status}`;
      }
    } catch {
      relayStatus = 'unconfirmed';
      relayDetail = 'relay_unreachable';
    }
  } else if (relayURL && !access?.token) {
    relayStatus = 'unconfirmed';
    relayDetail = 'missing_access_token';
  }

  const sessionsConfirmed = sessionsStatus !== 'unconfirmed';
  const serverConfirmed = controlStatus !== 'unconfirmed' && relayStatus !== 'unconfirmed';
  const allConfirmed = sessionsConfirmed && remainingPids.length === 0 && serverConfirmed;
  const shouldClearLocal = allConfirmed || forceLocalClear === true;
  let localCredentialsCleared = false;
  let localConfigCleared = false;
  if (shouldClearLocal) {
    for (const rel of ['enrollment.json', 'registration.json', 'worker.json', 'owner.json', 'dot-enabled.json', 'dot-status.json']) {
      const target = join(stateDir, rel);
      if (existsSync(target)) {
        rmSync(target, { force: true });
        localConfigCleared = true;
      }
    }
    const keyPath = join(happyHome, 'access.key');
    if (existsSync(keyPath)) {
      rmSync(keyPath, { force: true });
      localCredentialsCleared = true;
    }
    const settingsPath = join(happyHome, 'settings.json');
    if (existsSync(settingsPath)) {
      try {
        const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
        if (s && typeof s === 'object' && (Object.hasOwn(s, 'serverUrl') || Object.hasOwn(s, 'machineId'))) {
          delete s.serverUrl;
          delete s.machineId;
          await writePrivate(settingsPath, JSON.stringify(s, null, 2) + '\n');
          localCredentialsCleared = true;
        }
      } catch {}
    }
    const sleepDir = join(happyHome, 'sessions.json.sleep');
    if (existsSync(sleepDir)) {
      rmSync(sleepDir, { recursive: true, force: true });
    }
  }

  const status = allConfirmed ? 'confirmed' : 'unconfirmed';
  const controlDetail = controlErrors.length
    ? controlErrors.join('; ')
    : enrollmentRevoked === 'static_immutable'
      ? 'static_worker_grants_revoked_host_config_immutable'
      : undefined;
  const result = {
    ok: status === 'confirmed',
    status,
    checkedAt: new Date().toISOString(),
    autostartDisabled,
    remainingChildPids: remainingPids,
    sessionsStop: {
      discovered: associatedSessions.map(s => ({ sessionID: s.sessionID, pid: s.pid, source: s.source })),
      stopped: sessionsStopped,
      failed: sessionsFailed,
      unconfirmed: sessionsUnconfirmed,
      skippedUnowned: sessionsSkippedUnowned,
      deactivatedSessionIDs,
      status: sessionsStatus,
    },
    controlConnection: {
      endpoint,
      workerID,
      staticWorker,
      enrollmentRevoked,
      revokedRegistrationIDs,
      grantsDeleted,
      grantsFailed,
      localConfigCleared,
      ...(controlDetail ? { detail: controlDetail } : {}),
      status: controlStatus,
    },
    relayConnection: {
      relayURL,
      status: relayStatus,
      localCredentialsCleared,
      ...(relayDetail ? { detail: relayDetail } : {}),
    },
    unknownTasksPendingManualReconcile: inFlight,
    credentialsToRotateIfOldHostUnreachable: [
      '模型 API Key（OPENAI_API_KEY / 供应商密钥）',
      'Git 推送凭据 / SSH Key / PAT',
      '旧站可能留存的外部 REST / MCP 服务令牌',
    ],
  };
  await writePrivate(join(stateDir, 'last-unbind-receipt.json'), JSON.stringify(result, null, 2) + '\n');
  logEvent('WORKER_UNBIND', { status });
  process.stdout.write(JSON.stringify(result) + '\n');
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
try {
  if (!flags.config) throw new Error('CONFIG_FLAG_REQUIRED');
  const cfg = JSON.parse(readFileSync(flags.config, 'utf8'));
  if (cmd === 'init') await cmdInit(cfg);
  else if (cmd === 'probe') await cmdProbe(cfg);
  else if (cmd === 'repair-acl') await cmdRepairAcl(cfg);
  else if (cmd === 'web-pair') await cmdWebPair(cfg, flags['timeout-ms'], { forceRebind: Boolean(flags['force-rebind']) });
  else if (cmd === 'enable-dot') await cmdEnableDot(cfg, flags.account);
  else if (cmd === 'activate-dot') await cmdActivateDot(cfg, { pairingConfirmed: flags['pairing-confirmed'] === true });
  else if (cmd === 'enroll') await cmdEnroll(cfg, {
    claudeModes: flags['allow-claude-modes'] === true, claudeBypass: flags['allow-claude-bypass'] === true,
    rotateWorkerId: Boolean(flags['rotate-worker-id']), replaceCurrent: Boolean(flags['replace-current']) });
  else if (cmd === 'workspace-candidates') await cmdWorkspaceCandidates(cfg);
  else if (cmd === 'set-model-key') await cmdSetModelKey(cfg, flags['key-file']);
  else if (cmd === 'list-providers') await cmdListProviders(cfg);
  else if (cmd === 'save-provider') await cmdSaveProvider(cfg, flags['payload-file']);
  else if (cmd === 'bind-provider') await cmdBindProvider(cfg, flags['payload-file']);
  else if (cmd === 'delete-provider') await cmdDeleteProvider(cfg, flags['payload-file']);
  else if (cmd === 'test-provider') await cmdTestProvider(cfg, flags['payload-file']);
  else if (cmd === 'pair') await cmdPair(cfg, flags['account-file']);
  else if (cmd === 'run') await cmdRun(cfg);
  else if (cmd === 'worker-status') await cmdWorkerStatus(cfg);
  else if (cmd === 'stop-dots' && IS_WIN) await stopOwnedHostedDotsSafely(ensurePrivateStateDir(cfg));
  else if (cmd === 'stop-worker') await cmdStopWorker(cfg);
  else if (cmd === 'unbind') await cmdUnbind(cfg, { cancelInFlight: Boolean(flags['cancel-inflight']), forceLocalClear: Boolean(flags['force-local']), dryRun: Boolean(flags['dry-run']) });
  else if (cmd === 'factory-reset') await cmdFactoryReset(cfg);
  else throw new Error('Usage: worker-bootstrap.mjs <init|probe|repair-acl|web-pair|activate-dot|enroll|set-model-key|list-providers|save-provider|bind-provider|delete-provider|test-provider|pair|run|worker-status|stop-worker|unbind|factory-reset> --config <path>');
} catch (err) {
  logEvent('ERROR', { message: err?.message || String(err) });
  process.stderr.write((err?.stack || String(err)) + '\n');
  process.exitCode = 1;
}
