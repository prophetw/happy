#!/usr/bin/env node
/**
 * Happy Windows Client Local Launcher (Client-only Web + Local Setup UI + Remote Relay/Control Proxy)
 * - Serves bundled Happy Web static export on 127.0.0.1:<port>
 * - Dynamically injects window.__HAPPY_CONFIG__ (supports trusted-build defaults.json or single-URL fallback)
 * - Transparently proxies /home-relay (HTTP + WebSocket) and /happy-control to remoteOrigin
 * - Bridges local /client-setup actions to WSL2 worker-bootstrap.mjs (web-pair, probe, enroll, start/stop, model-key)
 * - Does NOT run Relay, Control, or TestLoop/Hosted Dot locally; NEVER bundles credentials.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--config' && argv[i + 1]) { out.config = argv[++i]; continue; }
    if (k === '--web-dir' && argv[i + 1]) { out.webDir = argv[++i]; continue; }
    if (k === '--port' && argv[i + 1]) { out.port = Number(argv[++i]); continue; }
    if (k === '--instance' && argv[i + 1]) { out.instance = argv[++i]; continue; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const defaultInstallRoot = path.resolve(__dirname, '..');
const webRoot = path.resolve(args.webDir || path.join(defaultInstallRoot, 'web'));
const configPath = path.resolve(
  args.config ||
  process.env.HAPPY_WIN_CONFIG ||
  path.join(defaultInstallRoot, 'config.json')
);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const OFFICIAL_ANDROID_STORE_URL = 'https://play.google.com/store/apps/details?id=com.ex3ndr.happy';
const OFFICIAL_IOS_STORE_URL = 'https://apps.apple.com/us/app/happy-claude-code-client/id6748571505';

function readPackageDefaults() {
  try {
    const p = path.join(defaultInstallRoot, 'defaults.json');
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {}
  return {};
}

function sanitizeOptionalHttpsUrl(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  const u = new URL(s);
  if (u.protocol !== 'https:' || u.username || u.password) {
    throw new Error('Download URL must be a clean https:// URL without credentials');
  }
  return u.toString();
}

function safeOptionalHttpsUrl(value) {
  try { return sanitizeOptionalHttpsUrl(value); } catch { return ''; }
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h.endsWith('.localhost');
}

function parseRelayUrlInput(value, fallbackRelayPath = '/home-relay') {
  const trimmed = String(value || '').trim();
  if (!trimmed) {
    return { remoteOrigin: '', relayPath: normalizePathPrefix(fallbackRelayPath || '/home-relay') || '/home-relay', relayURL: '' };
  }
  const u = new URL(trimmed);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('Relay URL must use https:// or http://');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error('Relay URL must not include credentials, query, or hash');
  }
  const cleanedPath = u.pathname.replace(/\/+$/, '');
  const relayPath = cleanedPath ? normalizePathPrefix(cleanedPath) : normalizePathPrefix(fallbackRelayPath || '/home-relay');
  return {
    remoteOrigin: u.origin,
    relayPath,
    relayURL: `${u.origin}${relayPath}`,
  };
}

function resolveMobileDownloads(cfg, pkgDefaults) {
  const d = (pkgDefaults && typeof pkgDefaults.mobileDownloads === 'object' && pkgDefaults.mobileDownloads) || {};
  const c = (cfg && typeof cfg.mobileDownloads === 'object' && cfg.mobileDownloads) || {};
  return {
    androidStoreUrl: safeOptionalHttpsUrl(c.androidStoreUrl) || safeOptionalHttpsUrl(d.androidStoreUrl) || OFFICIAL_ANDROID_STORE_URL,
    androidApkUrl: safeOptionalHttpsUrl(c.androidApkUrl) || safeOptionalHttpsUrl(d.androidApkUrl) || '',
    iosStoreUrl: safeOptionalHttpsUrl(c.iosStoreUrl) || safeOptionalHttpsUrl(d.iosStoreUrl) || OFFICIAL_IOS_STORE_URL,
    iosTestFlightUrl: safeOptionalHttpsUrl(c.iosTestFlightUrl) || safeOptionalHttpsUrl(d.iosTestFlightUrl) || '',
  };
}

function resolveRuntimeMode(cfg) {
  if (cfg?.runtimeMode === 'windows') return 'windows';
  if (cfg?.runtimeMode === 'wsl2') return 'wsl2';
  // Legacy / Linux test fixture fallback: only treat as wsl2 if wslDistro + wslRuntimeDir are explicitly populated
  if (cfg?.wslDistro && cfg?.wslRuntimeDir) return 'wsl2';
  return 'windows';
}

function defaultConfig() {
  const pkgDefaults = readPackageDefaults();
  const parsedDefault = pkgDefaults.defaultRelayUrl
    ? parseRelayUrlInput(pkgDefaults.defaultRelayUrl, pkgDefaults.relayPath || '/home-relay')
    : {
        remoteOrigin: pkgDefaults.defaultRemoteOrigin ? normalizeOrigin(pkgDefaults.defaultRemoteOrigin) : '',
        relayPath: normalizePathPrefix(pkgDefaults.relayPath || '/home-relay') || '/home-relay',
        relayURL: pkgDefaults.defaultRemoteOrigin
          ? `${normalizeOrigin(pkgDefaults.defaultRemoteOrigin)}${normalizePathPrefix(pkgDefaults.relayPath || '/home-relay')}`
          : '',
      };
  const controlPath = normalizePathPrefix(pkgDefaults.controlPath || '/happy-control') || '/happy-control';
  return {
    version: 2,
    runtimeMode: 'windows',
    instanceName: args.instance || 'default',
    port: Number.isInteger(args.port) && args.port >= 1024 && args.port <= 65535 ? args.port : 18765,
    remoteOrigin: parsedDefault.remoteOrigin,
    relayPath: parsedDefault.relayPath,
    controlPath,
    proxyMode: 'local-proxy',
    caCertPath: '',
    windowsRuntimeDir: '',
    windowsWorkerDir: '',
    windowsStateDir: '',
    wslCaCertPath: '',
    wslDistro: '',
    wslBaseDir: '',
    wslRuntimeDir: '',
    wslStateDir: '',
    workerID: '',
    workerName: '',
    projectID: 'win-trial-project',
    windowsProjectDir: '',
    wslProjectDir: '',
    relayURL: parsedDefault.relayURL,
    controlEndpoint: parsedDefault.remoteOrigin ? `${parsedDefault.remoteOrigin}${controlPath}/v1` : '',
    mobileDownloads: resolveMobileDownloads({}, pkgDefaults),
    exportRegistrationPath: '',
    exportStatusPath: '',
    exportEnrollmentPath: '',
    model: 'gpt-6.1-sol',
  };
}

function toWslPath(winPath) {
  if (!winPath) return '';
  const trimmed = String(winPath).trim();
  if (trimmed.startsWith('/')) return trimmed;
  const candidate = /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed : path.resolve(trimmed);
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(candidate);
  if (!m) return '';
  const rest = m[2].replace(/\\/g, '/').replace(/\/+$/, '');
  return rest ? `/mnt/${m[1].toLowerCase()}/${rest}` : `/mnt/${m[1].toLowerCase()}`;
}

function readConfig() {
  const base = defaultConfig();
  try {
    if (!fs.existsSync(configPath)) return base;
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      const merged = { ...base, ...parsed };
      if (!parsed.runtimeMode) {
        merged.runtimeMode = (parsed.wslDistro && parsed.wslRuntimeDir) ? 'wsl2' : 'windows';
      }
      return merged;
    }
  } catch (err) {
    process.stderr.write(`[launcher] failed to read config ${configPath}: ${err.message}\n`);
  }
  return base;
}

function normalizeOrigin(value) {
  const trimmed = String(value || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  const u = new URL(trimmed);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('Remote origin must use https:// or http://');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error('Remote origin must not include credentials, query, or hash');
  }
  return u.origin;
}

function normalizePathPrefix(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  const cleaned = '/' + s.replace(/^\/+|\/+$/g, '');
  if (!/^\/[A-Za-z0-9._/-]+$/.test(cleaned)) throw new Error('Invalid path prefix');
  return cleaned;
}

function hasExplicitPathInUrl(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return false;
  const u = new URL(trimmed);
  return Boolean(u.pathname.replace(/\/+$/, ''));
}

function mergeLauncherConfig(prev, patch, pkgDefaults, overrides = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('INVALID_CONFIG_PAYLOAD');
  }
  const hasRelayPath = Object.prototype.hasOwnProperty.call(patch, 'relayPath') && patch.relayPath !== undefined;
  if (hasRelayPath && typeof patch.relayPath !== 'string') {
    throw new Error('Invalid relayPath');
  }
  const fallbackRelayPath = normalizePathPrefix(hasRelayPath ? patch.relayPath : (prev.relayPath ?? '/home-relay')) || '/home-relay';

  const hasRelayURL = Object.prototype.hasOwnProperty.call(patch, 'relayURL') && patch.relayURL !== undefined;
  const hasRelayUrl = Object.prototype.hasOwnProperty.call(patch, 'relayUrl') && patch.relayUrl !== undefined;
  const hasRemoteOrigin = Object.prototype.hasOwnProperty.call(patch, 'remoteOrigin') && patch.remoteOrigin !== undefined;
  if ((hasRelayURL && typeof patch.relayURL !== 'string')
    || (hasRelayUrl && typeof patch.relayUrl !== 'string')
    || (hasRemoteOrigin && typeof patch.remoteOrigin !== 'string')) {
    throw new Error('relayURL, relayUrl, and remoteOrigin must be strings');
  }

  const parsedRelayURL = hasRelayURL ? parseRelayUrlInput(patch.relayURL, fallbackRelayPath) : null;
  const parsedRelayUrl = hasRelayUrl ? parseRelayUrlInput(patch.relayUrl, fallbackRelayPath) : null;
  const parsedOrigin = hasRemoteOrigin ? parseRelayUrlInput(patch.remoteOrigin, fallbackRelayPath) : null;
  const originHasPath = hasRemoteOrigin && hasExplicitPathInUrl(patch.remoteOrigin);

  if (parsedRelayURL && parsedRelayUrl && parsedRelayURL.relayURL !== parsedRelayUrl.relayURL) {
    throw new Error('CONFLICTING_RELAY_CONFIG: relayURL and relayUrl do not match');
  }
  const primaryRelay = parsedRelayURL || parsedRelayUrl;
  const primaryRelayRaw = hasRelayURL ? patch.relayURL : (hasRelayUrl ? patch.relayUrl : '');
  const primaryHasPath = Boolean(primaryRelay) && hasExplicitPathInUrl(primaryRelayRaw);
  if (hasRelayPath && primaryHasPath && primaryRelay.relayPath !== fallbackRelayPath) {
    throw new Error('CONFLICTING_RELAY_CONFIG: relayPath conflicts with relayURL/relayUrl path');
  }
  if (hasRelayPath && originHasPath && parsedOrigin.relayPath !== fallbackRelayPath) {
    throw new Error('CONFLICTING_RELAY_CONFIG: relayPath conflicts with remoteOrigin path');
  }
  if (primaryRelay && parsedOrigin) {
    if (primaryRelay.remoteOrigin !== parsedOrigin.remoteOrigin) {
      throw new Error('CONFLICTING_RELAY_CONFIG: relayURL/relayUrl and remoteOrigin do not match');
    }
    if (originHasPath && primaryHasPath && parsedOrigin.relayPath !== primaryRelay.relayPath) {
      throw new Error('CONFLICTING_RELAY_CONFIG: remoteOrigin path conflicts with relayURL/relayUrl');
    }
  }

  let remoteOrigin = prev.remoteOrigin || '';
  let relayPath = fallbackRelayPath;
  if (primaryRelay) {
    remoteOrigin = primaryRelay.remoteOrigin;
    relayPath = primaryHasPath ? primaryRelay.relayPath : (originHasPath ? parsedOrigin.relayPath : fallbackRelayPath);
  } else if (parsedOrigin) {
    remoteOrigin = parsedOrigin.remoteOrigin;
    relayPath = originHasPath ? parsedOrigin.relayPath : fallbackRelayPath;
  }

  const controlPath = normalizePathPrefix(patch.controlPath ?? prev.controlPath ?? '/happy-control') || '/happy-control';
  const windowsProjectDir = typeof patch.windowsProjectDir === 'string' ? patch.windowsProjectDir.trim() : prev.windowsProjectDir;
  const wslProjectDir = windowsProjectDir ? toWslPath(windowsProjectDir) : (typeof patch.wslProjectDir === 'string' ? patch.wslProjectDir : prev.wslProjectDir);
  const caCertPath = typeof patch.caCertPath === 'string' ? patch.caCertPath.trim() : prev.caCertPath;
  const wslCaCertPath = caCertPath ? toWslPath(caCertPath) : '';

  const prevDownloads = resolveMobileDownloads(prev, pkgDefaults);
  const nextDownloadsInput = (patch.mobileDownloads && typeof patch.mobileDownloads === 'object') ? patch.mobileDownloads : {};
  const mobileDownloads = {
    androidStoreUrl: typeof nextDownloadsInput.androidStoreUrl === 'string'
      ? (sanitizeOptionalHttpsUrl(nextDownloadsInput.androidStoreUrl) || OFFICIAL_ANDROID_STORE_URL)
      : prevDownloads.androidStoreUrl,
    androidApkUrl: typeof nextDownloadsInput.androidApkUrl === 'string'
      ? sanitizeOptionalHttpsUrl(nextDownloadsInput.androidApkUrl)
      : prevDownloads.androidApkUrl,
    iosStoreUrl: typeof nextDownloadsInput.iosStoreUrl === 'string'
      ? (sanitizeOptionalHttpsUrl(nextDownloadsInput.iosStoreUrl) || OFFICIAL_IOS_STORE_URL)
      : prevDownloads.iosStoreUrl,
    iosTestFlightUrl: typeof nextDownloadsInput.iosTestFlightUrl === 'string'
      ? sanitizeOptionalHttpsUrl(nextDownloadsInput.iosTestFlightUrl)
      : prevDownloads.iosTestFlightUrl,
  };

  const resolvedPort = overrides.port !== undefined
    ? Number(overrides.port)
    : (patch.port !== undefined && Number.isInteger(Number(patch.port)) ? Number(patch.port) : prev.port);
  const nextProxyMode = patch.proxyMode !== undefined ? patch.proxyMode : prev.proxyMode;

  const resolvedMode = patch.runtimeMode === 'windows' || patch.runtimeMode === 'wsl2'
    ? patch.runtimeMode
    : resolveRuntimeMode(prev);

  return {
    ...prev,
    version: prev.version || 2,
    runtimeMode: resolvedMode,
    instanceName: String(patch.instanceName || prev.instanceName || 'default').replace(/[^a-zA-Z0-9._-]/g, '_'),
    port: resolvedPort,
    remoteOrigin,
    relayPath,
    controlPath,
    proxyMode: nextProxyMode === 'direct' ? 'direct' : 'local-proxy',
    caCertPath,
    wslCaCertPath: resolvedMode === 'wsl2' ? wslCaCertPath : (prev.wslCaCertPath || ''),
    windowsProjectDir,
    wslProjectDir: resolvedMode === 'wsl2' ? wslProjectDir : (prev.wslProjectDir || ''),
    ...(typeof patch.workerName === 'string' && patch.workerName.trim() ? { workerName: patch.workerName.trim() } : {}),
    relayURL: remoteOrigin ? `${remoteOrigin}${relayPath}` : '',
    controlEndpoint: remoteOrigin ? `${remoteOrigin}${controlPath}/v1` : '',
    mobileDownloads,
  };
}

function writeConfig(patch, overrides = {}) {
  const prev = readConfig();
  const pkgDefaults = readPackageDefaults();
  const safe = mergeLauncherConfig(prev, patch, pkgDefaults, overrides);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(safe, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, configPath);
  return safe;
}

function loadCaOption(cfg) {
  if (!cfg.caCertPath) return undefined;
  try {
    if (fs.existsSync(cfg.caCertPath)) return fs.readFileSync(cfg.caCertPath);
  } catch {
    return undefined;
  }
  return undefined;
}

function isLoopbackHostHeader(hostHeader, port) {
  if (!hostHeader) return true;
  const h = hostHeader.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === '127.0.0.1' || h === 'localhost';
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function isLocalLinuxRuntime(cfg) {
  return process.platform === 'linux' && cfg.wslDistro === '__local__';
}

function resolveWinNodeExe(cfg) {
  const candidates = [
    cfg.windowsRuntimeDir ? path.join(cfg.windowsRuntimeDir, 'node.exe') : '',
    path.join(defaultInstallRoot, 'runtime-win', 'node.exe'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.execPath;
}

function resolveWinBootstrapScript(cfg) {
  const candidates = [
    cfg.windowsWorkerDir ? path.join(cfg.windowsWorkerDir, 'worker-bootstrap.mjs') : '',
    path.join(defaultInstallRoot, 'worker-win', 'worker-bootstrap.mjs'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('WINDOWS_WORKER_RUNTIME_NOT_FOUND');
}

function buildWinBootstrapEnv(cfg) {
  const env = { ...process.env };
  if (cfg.caCertPath && fs.existsSync(cfg.caCertPath)) {
    env.NODE_EXTRA_CA_CERTS = cfg.caCertPath;
  }
  return env;
}

function runWorkerBootstrap(cfg, bootstrapArgs, timeoutMs = 20000) {
  const mode = resolveRuntimeMode(cfg);
  if (mode === 'windows') {
    return new Promise((resolve, reject) => {
      let nodeBin;
      let script;
      try {
        nodeBin = resolveWinNodeExe(cfg);
        script = resolveWinBootstrapScript(cfg);
      } catch (err) {
        reject(err);
        return;
      }
      const env = buildWinBootstrapEnv(cfg);
      execFile(
        nodeBin,
        [script, ...bootstrapArgs, '--config', configPath],
        { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) reject(new Error((stderr || stdout || err.message).trim().slice(0, 1200)));
          else resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
        },
      );
    });
  }
  return new Promise((resolve, reject) => {
    if (!cfg.wslDistro || !cfg.wslRuntimeDir) {
      reject(new Error('WSL_NOT_CONFIGURED'));
      return;
    }
    const wslCfg = toWslPath(configPath);
    const nodeBin = isLocalLinuxRuntime(cfg) ? process.execPath : `${cfg.wslRuntimeDir}/node/bin/node`;
    const script = `${cfg.wslRuntimeDir}/worker-bootstrap.mjs`;
    if (isLocalLinuxRuntime(cfg)) {
      const env = { ...process.env, ...(cfg.wslCaCertPath ? { NODE_EXTRA_CA_CERTS: cfg.wslCaCertPath } : {}) };
      execFile(nodeBin, [script, ...bootstrapArgs, '--config', wslCfg], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || stdout || err.message).trim().slice(0, 1200)));
        else resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      });
      return;
    }
    const envArgs = [];
    if (cfg.wslCaCertPath) envArgs.push(`NODE_EXTRA_CA_CERTS=${cfg.wslCaCertPath}`);
    const fullArgs = ['-d', cfg.wslDistro, '--', ...(envArgs.length ? ['env', ...envArgs] : []), nodeBin, script, ...bootstrapArgs, '--config', wslCfg];
    execFile('wsl.exe', fullArgs, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || stdout || err.message).trim().slice(0, 1200)));
        return;
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

// Active web-pair background state (in-memory only, zero credentials cached here)
let pairState = { status: 'idle', connectUrl: '', mobileUrl: '', userID: '', machineID: '', error: '', updatedAt: '' };
let pairChild = null;

function startWebPairing(cfg, localOrigin) {
  return new Promise((resolve, reject) => {
    if (!cfg.remoteOrigin) {
      reject(new Error('REMOTE_ORIGIN_REQUIRED'));
      return;
    }
    if (pairChild) {
      try { pairChild.kill(); } catch {}
      pairChild = null;
    }
    const mode = resolveRuntimeMode(cfg);
    let child;
    if (mode === 'windows') {
      let nodeBin;
      let script;
      try {
        nodeBin = resolveWinNodeExe(cfg);
        script = resolveWinBootstrapScript(cfg);
      } catch (err) {
        reject(err);
        return;
      }
      child = spawn(nodeBin, [script, 'web-pair', '--config', configPath, '--timeout-ms', '180000'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildWinBootstrapEnv(cfg),
        windowsHide: true,
      });
    } else if (isLocalLinuxRuntime(cfg)) {
      const wslCfg = toWslPath(configPath);
      const script = `${cfg.wslRuntimeDir}/worker-bootstrap.mjs`;
      const env = { ...process.env, ...(cfg.wslCaCertPath ? { NODE_EXTRA_CA_CERTS: cfg.wslCaCertPath } : {}) };
      child = spawn(process.execPath, [script, 'web-pair', '--config', wslCfg, '--timeout-ms', '180000'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } else {
      const wslCfg = toWslPath(configPath);
      const nodeBin = `${cfg.wslRuntimeDir}/node/bin/node`;
      const script = `${cfg.wslRuntimeDir}/worker-bootstrap.mjs`;
      const envArgs = cfg.wslCaCertPath ? ['env', `NODE_EXTRA_CA_CERTS=${cfg.wslCaCertPath}`] : [];
      child = spawn('wsl.exe', ['-d', cfg.wslDistro, '--', ...envArgs, nodeBin, script, 'web-pair', '--config', wslCfg, '--timeout-ms', '180000'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }
    pairChild = child;
    pairState = { status: 'starting', connectUrl: '', mobileUrl: '', userID: '', machineID: '', error: '', updatedAt: new Date().toISOString() };

    let settled = false;
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('PAIR_START_TIMEOUT'));
      }
    }, 15000);

    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim().startsWith('{')) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.code === 'PAIR_REQUEST_CREATED') {
            pairState = {
              status: 'waiting',
              connectUrl: `${localOrigin}${ev.connectPath}`,
              mobileUrl: ev.mobileUrl || '',
              userID: '',
              machineID: '',
              error: '',
              updatedAt: new Date().toISOString(),
            };
            if (!settled) { settled = true; clearTimeout(timer); resolve(pairState); }
          } else if (ev.code === 'PAIRED') {
            pairState = {
              ...pairState,
              status: 'paired',
              userID: ev.userID || '',
              machineID: ev.machineID || '',
              error: '',
              updatedAt: new Date().toISOString(),
            };
          } else if (ev.code === 'ERROR') {
            pairState = { ...pairState, status: 'error', error: ev.message || 'PAIR_FAILED', updatedAt: new Date().toISOString() };
            if (!settled) { settled = true; clearTimeout(timer); reject(new Error(ev.message || 'PAIR_FAILED')); }
          }
        } catch {}
      }
    });
    child.stderr.on('data', chunk => { errBuf += chunk.toString('utf8').slice(0, 1000); });
    child.on('exit', code => {
      if (pairChild === child) pairChild = null;
      if (pairState.status === 'waiting' || pairState.status === 'starting') {
        pairState = { ...pairState, status: 'error', error: errBuf.trim() || `EXIT_${code}`, updatedAt: new Date().toISOString() };
      }
      if (!settled) { settled = true; clearTimeout(timer); reject(new Error(pairState.error || `EXIT_${code}`)); }
    });
  });
}

function wslOpsScriptPath() {
  return toWslPath(path.join(defaultInstallRoot, 'scripts', 'wsl-ops.sh'));
}

async function startWorkerProcess(cfg) {
  const mode = resolveRuntimeMode(cfg);
  if (mode === 'windows') {
    const statusRes = await runWorkerBootstrap(cfg, ['worker-status'], 10000).catch(() => ({ stdout: '' }));
    if (statusRes.stdout.startsWith('RUNNING:')) {
      return `ALREADY_${statusRes.stdout}`;
    }
    const nodeBin = resolveWinNodeExe(cfg);
    const script = resolveWinBootstrapScript(cfg);
    const logsDir = path.join(path.dirname(configPath), 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const logPath = path.join(logsDir, 'worker.log');
    const logFd = fs.openSync(logPath, 'a');
    let child;
    try {
      child = spawn(nodeBin, [script, 'run', '--config', configPath], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: buildWinBootstrapEnv(cfg),
        windowsHide: true,
      });
    } finally {
      fs.closeSync(logFd);
    }
    child.unref();

    const stateDir = cfg.windowsStateDir || path.join(path.dirname(configPath), 'state');
    const pidFile = path.join(stateDir, 'worker.pid');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 200));
      if (fs.existsSync(pidFile)) {
        const pidText = fs.readFileSync(pidFile, 'utf8').trim();
        const pid = Number(pidText);
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
            return `STARTED:${pid}`;
          } catch {}
        }
      }
      if (child.exitCode !== null) {
        const tail = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-800).trim() : '';
        throw new Error(`WORKER_START_FAILED(exit=${child.exitCode}): ${tail}`);
      }
    }
    try {
      if (child.pid) {
        process.kill(child.pid, 0);
        return `STARTED:${child.pid}`;
      }
    } catch {}
    const tail = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-800).trim() : '';
    throw new Error(`WORKER_START_TIMEOUT: ${tail}`);
  }

  return new Promise((resolve, reject) => {
    const wslCfg = toWslPath(configPath);
    const opsSh = wslOpsScriptPath();
    if (isLocalLinuxRuntime(cfg)) {
      execFile('/bin/bash', [opsSh, 'start-worker', cfg.wslStateDir, cfg.wslRuntimeDir, wslCfg, cfg.wslCaCertPath || ''], { timeout: 15000 }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || stdout || err.message).trim()));
        else resolve(stdout.trim());
      });
      return;
    }
    execFile('wsl.exe', ['-d', cfg.wslDistro, '--exec', '/bin/bash', opsSh, 'start-worker', cfg.wslStateDir, cfg.wslRuntimeDir, wslCfg, cfg.wslCaCertPath || ''], { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message).trim()));
      else resolve(stdout.trim());
    });
  });
}

async function stopWorkerProcess(cfg) {
  const mode = resolveRuntimeMode(cfg);
  if (mode === 'windows') {
    const { stdout } = await runWorkerBootstrap(cfg, ['stop-worker'], 25000);
    return stdout || 'STOPPED';
  }
  return new Promise((resolve, reject) => {
    const opsSh = wslOpsScriptPath();
    if (isLocalLinuxRuntime(cfg)) {
      execFile('/bin/bash', [opsSh, 'stop-worker', cfg.wslStateDir], { timeout: 15000 }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || stdout || err.message).trim()));
        else resolve(stdout.trim());
      });
      return;
    }
    execFile('wsl.exe', ['-d', cfg.wslDistro, '--exec', '/bin/bash', opsSh, 'stop-worker', cfg.wslStateDir], { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message).trim()));
      else resolve(stdout.trim());
    });
  });
}

async function restartWorkerProcess(cfg) {
  await stopWorkerProcess(cfg).catch(() => {});
  return startWorkerProcess(cfg);
}

async function withWinPrivatePayloadFile(cfg, payload, fn) {
  const stateDir = cfg.windowsStateDir || path.join(path.dirname(configPath), 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const tmpFile = path.join(stateDir, `.tmp-payload-${process.pid}-${randomUUID()}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(payload ?? {}), { encoding: 'utf8', mode: 0o600 });
    return await fn(tmpFile);
  } finally {
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
  }
}

async function saveModelKey(cfg, payload) {
  const mode = resolveRuntimeMode(cfg);
  if (mode === 'windows') {
    return withWinPrivatePayloadFile(cfg, payload, async (tmpFile) => {
      const { stdout } = await runWorkerBootstrap(cfg, ['set-model-key', '--key-file', tmpFile], 20000);
      return stdout;
    });
  }
  return new Promise((resolve, reject) => {
    const wslCfg = toWslPath(configPath);
    const opsSh = wslOpsScriptPath();
    const cmd = isLocalLinuxRuntime(cfg) ? '/bin/bash' : 'wsl.exe';
    const cmdArgs = isLocalLinuxRuntime(cfg)
      ? [opsSh, 'set-model-key', cfg.wslRuntimeDir, wslCfg]
      : ['-d', cfg.wslDistro, '--exec', '/bin/bash', opsSh, 'set-model-key', cfg.wslRuntimeDir, wslCfg];
    const child = execFile(cmd, cmdArgs, { timeout: 20000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message).trim()));
      else resolve(stdout.trim());
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

function parseBootstrapJsonOutput(stdout, fallbackMsg = 'INVALID_BOOTSTRAP_OUTPUT') {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) throw new Error(fallbackMsg);
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      if (line.trim().startsWith('{')) {
        try { return JSON.parse(line.trim()); } catch {}
      }
    }
    throw new Error(fallbackMsg);
  }
}

async function runProviderCmd(cfg, subcmd, payload, timeoutMs = 20000) {
  const mode = resolveRuntimeMode(cfg);
  if (mode === 'windows') {
    return withWinPrivatePayloadFile(cfg, payload, async (tmpFile) => {
      try {
        const { stdout } = await runWorkerBootstrap(cfg, [subcmd, '--payload-file', tmpFile], timeoutMs);
        return parseBootstrapJsonOutput(stdout);
      } catch (err) {
        let errMsg = err?.message || String(err);
        try {
          const parsed = parseBootstrapJsonOutput(errMsg);
          if (parsed?.message) errMsg = parsed.message;
        } catch {}
        throw new Error(errMsg.slice(0, 600));
      }
    });
  }
  return new Promise((resolve, reject) => {
    if (!cfg.wslDistro || !cfg.wslRuntimeDir) {
      reject(new Error('WSL_NOT_CONFIGURED'));
      return;
    }
    const wslCfg = toWslPath(configPath);
    const opsSh = wslOpsScriptPath();
    const cmd = isLocalLinuxRuntime(cfg) ? '/bin/bash' : 'wsl.exe';
    const cmdArgs = isLocalLinuxRuntime(cfg)
      ? [opsSh, 'provider-cmd', subcmd, cfg.wslRuntimeDir, wslCfg, cfg.wslCaCertPath || '']
      : ['-d', cfg.wslDistro, '--exec', '/bin/bash', opsSh, 'provider-cmd', subcmd, cfg.wslRuntimeDir, wslCfg, cfg.wslCaCertPath || ''];
    const child = execFile(cmd, cmdArgs, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        let errMsg = (stderr || stdout || err.message).trim();
        try {
          const parsed = parseBootstrapJsonOutput(stdout);
          if (parsed?.message) errMsg = parsed.message;
        } catch {}
        reject(new Error(errMsg.slice(0, 600)));
        return;
      }
      try {
        resolve(parseBootstrapJsonOutput(stdout));
      } catch (parseErr) {
        reject(parseErr);
      }
    });
    child.stdin.write(JSON.stringify(payload ?? {}));
    child.stdin.end();
  });
}

async function listProviders(cfg) {
  const { stdout } = await runWorkerBootstrap(cfg, ['list-providers'], 15000);
  return parseBootstrapJsonOutput(stdout);
}

function readWorkerSummaryFiles() {
  const baseDir = path.dirname(configPath);
  const readSafe = (name) => {
    const p = path.join(baseDir, name);
    try { if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
    return null;
  };
  return {
    registration: readSafe('worker-registration.json'),
    status: readSafe('worker-status.json'),
    enrollment: readSafe('worker-enrollment.json'),
  };
}

async function probeRemote(cfg) {
  if (!cfg.remoteOrigin) return { configured: false };
  const ca = loadCaOption(cfg);
  const check = (suffix) => new Promise((resolve) => {
    const target = new URL(suffix, cfg.remoteOrigin);
    const mod = target.protocol === 'https:' ? https : http;
    const req = mod.request(target, {
      method: 'GET',
      timeout: 5000,
      ...(ca ? { ca } : {}),
    }, (reply) => {
      const chunks = [];
      reply.on('data', c => chunks.push(c));
      reply.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({
          ok: reply.statusCode >= 200 && reply.statusCode < 300,
          status: reply.statusCode,
          body: text.slice(0, 512),
          json,
        });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.end();
  });
  const [relay, control] = await Promise.all([
    check(`${cfg.relayPath}/health`),
    check(`${cfg.controlPath}/v1/compatibility`),
  ]);
  const supportsDynamicWorkerReg = control?.json?.data?.workerRegistrations === 1;
  return { configured: true, remoteOrigin: cfg.remoteOrigin, relay, control, supportsDynamicWorkerReg };
}

function readVersionInfo() {
  try { return fs.readFileSync(path.join(defaultInstallRoot, 'VERSION'), 'utf8').trim(); }
  catch { return 'unknown'; }
}

function renderSetupHtml(cfg, localOrigin) {
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const versionText = readVersionInfo();
  const pkgDefaults = readPackageDefaults();
  const hasPreset = Boolean(pkgDefaults.defaultRelayUrl || pkgDefaults.defaultRemoteOrigin);
  const downloads = resolveMobileDownloads(cfg, pkgDefaults);
  const effectiveRelayInput = cfg.relayURL || (cfg.remoteOrigin ? `${cfg.remoteOrigin}${cfg.relayPath || '/home-relay'}` : '');
  const runtimeMode = resolveRuntimeMode(cfg);
  const isWslMode = runtimeMode === 'wsl2';
  const modeDisplay = isWslMode ? `WSL2 Linux (${cfg.wslDistro || 'WSL2'})` : 'Windows 原生（默认，无需 WSL2）';
  const storageDisplay = isWslMode ? 'WSL2 0600 私有目录' : 'Windows 当前用户私有目录（NTFS ACL 保护）';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Happy Windows 客户端与 Worker 控制台</title>
<style>
  body { font-family: "Segoe UI", system-ui, sans-serif; margin: 0; background: #0f172a; color: #e2e8f0; }
  .wrap { max-width: 920px; margin: 24px auto; padding: 0 20px 44px; }
  h1 { font-size: 22px; margin: 0 0 6px; }
  .sub { color: #94a3b8; font-size: 13px; margin-bottom: 18px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 18px; margin-bottom: 16px; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  .check { display: flex; justify-content: space-between; align-items: center; padding: 10px 12px; border-radius: 8px; background: #0f172a; border: 1px solid #334155; margin-bottom: 8px; gap: 12px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-left: 6px; }
  .ok { background: #166534; color: #dcfce7; }
  .warn { background: #854d0e; color: #fef9c3; }
  .err { background: #991b1b; color: #fee2e2; }
  label { display: block; font-size: 13px; color: #cbd5e1; margin: 10px 0 4px; }
  input, select { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; }
  button, a.btn { display: inline-block; padding: 8px 13px; border-radius: 6px; border: 0; background: #2563eb; color: #fff; text-decoration: none; font-size: 13px; cursor: pointer; }
  a.btn.secondary, button.secondary { background: #334155; }
  button.danger { background: #b91c1c; }
  pre { background: #020617; color: #cbd5e1; padding: 12px; border-radius: 6px; overflow: auto; font-size: 12px; max-height: 240px; }
  .msg { font-size: 13px; color: #93c5fd; margin-top: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Happy Windows 客户端与 Worker 控制台</h1>
  <div class="sub">运行环境：<span class="badge ok">${esc(modeDisplay)}</span> · 本地入口：<code>${esc(localOrigin)}/</code> · 实例：<code>${esc(cfg.instanceName)}</code>${hasPreset ? ' · 含默认 Relay（可随时覆盖）' : ' · 通用包（需填 Relay 地址）'}</div>

  <div class="card">
    <div class="row" style="justify-content: space-between;">
      <strong>快速操作</strong>
      <div class="row">
        <a class="btn" href="/">1. 打开 Happy Web 登录</a>
        <a class="btn secondary" href="/connect-mobile">连接手机（Android / iOS）</a>
        <button onclick="startPair()">2. 一键配对本机 Worker</button>
        <button onclick="enrollWorker()">3. 申请登记到远端 Control</button>
        <a class="btn secondary" href="/settings/automation">4. 去 Happy Web 审批</a>
        <button class="secondary" onclick="workerAction('start')">启动 Worker</button>
        <button class="secondary" onclick="workerAction('restart')">重启 Worker</button>
        <button class="danger" onclick="workerAction('stop')">停止 Worker</button>
        <button class="secondary" onclick="refreshStatus(true)">刷新探测</button>
      </div>
    </div>
    <div id="actionMsg" class="msg"></div>
    <div id="pairBox" style="margin-top:10px;display:none;" class="check">
      <div><strong>等待你在 Happy Web 批准设备绑定：</strong><span id="pairText"></span></div>
      <a id="pairLink" class="btn" href="#" target="_blank" rel="noopener noreferrer">打开批准页面</a>
    </div>
  </div>

  <div class="card">
    <strong>状态检查与下一步指引</strong>
    <div id="checklist" style="margin-top:10px;">正在探测...</div>
  </div>

  <div class="card">
    <strong>Relay 地址、授权目录与移动端入口（不内置任何凭证）</strong>
    <label>远端 Happy Relay 地址（支持端口与路径前缀/尾斜杠，例如 https://szsp.suitbim.com.cn:7100/home-relay/）</label>
    <input id="relayUrl" value="${esc(effectiveRelayInput)}" placeholder="https://your-remote-happy-gateway:7100/home-relay/" />
    <label>授权项目 Windows 目录（仅授予你明确选择的目录${isWslMode ? '，自动映射至 WSL2' : '，原生 Windows 路径直接授权'}）</label>
    <input id="windowsProjectDir" value="${esc(cfg.windowsProjectDir)}" placeholder="例如 D:\\happy-win-trial-workspace" />
    <label>自定义 CA 证书路径（仅私有/测试 HTTPS 需要；留空则仅信任系统 CA）</label>
    <input id="caCertPath" value="${esc(cfg.caCertPath)}" placeholder="留空表示使用系统受信 CA" />
    <div class="row">
      <div style="flex:1;min-width:240px;">
        <label>可选：获准签名 Android APK 链接（HTTPS，留空仅用 Google Play）</label>
        <input id="androidApkUrl" value="${esc(downloads.androidApkUrl)}" placeholder="https://..." />
      </div>
      <div style="flex:1;min-width:240px;">
        <label>可选：已配置 iOS TestFlight 链接（HTTPS，留空仅用 App Store + 个人 TestFlight 说明）</label>
        <input id="iosTestFlightUrl" value="${esc(downloads.iosTestFlightUrl)}" placeholder="https://testflight.apple.com/join/..." />
      </div>
    </div>
    <div style="margin-top:12px;" class="row">
      <button onclick="saveConfig()">保存配置</button>
      <span id="saveMsg" class="msg" style="margin:0;"></span>
    </div>
  </div>

  <div class="card">
    <div class="row" style="justify-content:space-between;">
      <strong>大模型供应商与凭证（复用 Happy Web「设置 → 大模型供应商」；Key 仅存 ${esc(storageDisplay)}，绝不打包）</strong>
      <a class="btn secondary" href="/settings/providers">在 Happy Web 管理完整供应商设置</a>
    </div>
    <div id="providerSummary" class="msg" style="margin-bottom:8px;">正在加载供应商配置...</div>
    <div class="row">
      <div style="flex:2;min-width:220px;">
        <label>供应商预设（DeepSeek 选预设后仅需填 API Key）</label>
        <select id="providerPreset" onchange="applyProviderPreset()">
          <option value="deepseek-codex">DeepSeek (Codex / OpenAI Responses · Windows 内置开箱即用)</option>
          <option value="deepseek-claude">DeepSeek (Claude Code / Anthropic Messages · 需已装 claude)</option>
          <option value="openai">OpenAI (Codex / OpenAI Responses)</option>
          <option value="anthropic">Anthropic (Claude Code / Messages)</option>
          <option value="custom">自定义供应商 / 兼容网关</option>
        </select>
      </div>
      <div style="flex:1;min-width:180px;">
        <label>协议类型（按执行器真实能力匹配）</label>
        <select id="providerProtocol" onchange="updateProviderCompatNote()">
          <option value="openai-responses">OpenAI Responses (/v1/responses · 驱动 Codex)</option>
          <option value="anthropic-messages">Anthropic Messages (/v1/messages · 驱动 Claude Code)</option>
          <option value="openai-chat">OpenAI Chat Completions (/v1/chat/completions · 仅测试/需转换网关)</option>
        </select>
      </div>
    </div>
    <div id="providerCompatNote" class="msg"></div>
    <div class="row">
      <div style="flex:2;min-width:220px;"><label>Base URL</label><input id="modelApiBase" value="https://api.deepseek.com" placeholder="https://api.deepseek.com" /></div>
      <div style="flex:1;min-width:180px;"><label>默认模型 ID（多个可用逗号分隔）</label><input id="modelId" value="deepseek-flash,deepseek-v4-pro" placeholder="deepseek-flash" /></div>
      <div style="flex:2;min-width:220px;"><label>API Key（编辑同域名配置留空则保留已保存密钥）</label><input id="apiKey" type="password" placeholder="sk-..." /></div>
    </div>
    <div class="row" style="margin-top:8px;">
      <div style="flex:1;min-width:220px;">
        <label>保存后绑定到执行器</label>
        <select id="providerBindHarness">
          <option value="codex">绑定到 Codex（需 OpenAI Responses 协议）</option>
          <option value="claude">绑定到 Claude Code（需 Anthropic Messages 协议）</option>
          <option value="none">仅保存配置，暂不切换执行器绑定</option>
        </select>
      </div>
      <div style="flex:1;min-width:220px;">
        <label>Anthropic 鉴权头（仅 Anthropic Messages 生效）</label>
        <select id="providerHeaderStyle">
          <option value="bearer">Authorization: Bearer（DeepSeek / 网关推荐）</option>
          <option value="x-api-key">x-api-key（Anthropic 官方 API）</option>
        </select>
      </div>
    </div>
    <div style="margin-top:12px;" class="row">
      <button class="secondary" onclick="testProviderSetup()">测试连接</button>
      <button onclick="saveProviderSetup()">保存到私有凭证</button>
      <span id="modelMsg" class="msg" style="margin:0;"></span>
    </div>
    <div class="msg" style="color:#94a3b8;font-size:12px;">
      订阅说明：ChatGPT Plus/Pro（当前环境运行 <code>codex login</code>）与 Claude Pro/Max（运行 <code>claude auth login</code>）均不包含 API 用量，且不能配合自定义 Base URL 使用；DeepSeek 无消费付费订阅，仅通过 <code>platform.deepseek.com</code> 预付余额 API Key 使用。不会跨 Windows/WSL 搬运或读取明文密钥。
    </div>
  </div>

  <div class="card">
    <strong>详细信息与静态登记回退片段（仅当远端 Control 未启用动态登记时手动使用）</strong>
    <pre id="regBox">加载中...</pre>
    <pre>${esc(versionText)}</pre>
  </div>
</div>
<script>
let pairTimer = null;
function makeCheckRow(title, detail, badgeText, cls, action) {
  const row = document.createElement('div');
  row.className = 'check';
  const left = document.createElement('div');
  const titleLine = document.createElement('div');
  const strong = document.createElement('strong');
  strong.textContent = title;
  const badge = document.createElement('span');
  badge.className = 'badge ' + cls;
  badge.textContent = badgeText;
  titleLine.appendChild(strong);
  titleLine.appendChild(badge);
  const sub = document.createElement('div');
  sub.style.fontSize = '12px';
  sub.style.color = '#94a3b8';
  sub.style.marginTop = '3px';
  sub.textContent = detail;
  left.appendChild(titleLine);
  left.appendChild(sub);
  row.appendChild(left);
  const right = document.createElement('div');
  if (action) {
    if (action.href) {
      const a = document.createElement('a');
      a.className = 'btn';
      a.href = action.href;
      a.textContent = action.label;
      right.appendChild(a);
    } else if (action.onClick) {
      const b = document.createElement('button');
      if (action.cls) b.className = action.cls;
      b.textContent = action.label;
      b.addEventListener('click', action.onClick);
      right.appendChild(b);
    }
  }
  row.appendChild(right);
  return row;
}
async function refreshStatus(liveProbe = false) {
  const list = document.getElementById('checklist');
  const reg = document.getElementById('regBox');
  try {
    const res = await fetch('/api/local/status' + (liveProbe ? '?probe=1' : ''));
    const data = await res.json();
    const rp = data.remoteProbe || {};
    const st = data.worker?.status || {};
    const ex = st.executors || {};
    const rows = [];
    const mode = data.runtimeMode || st.runtimeMode || 'windows';
    const isWsl = mode === 'wsl2';
    const aclOk = st.aclStatus ? st.aclStatus.ok !== false : true;
    const capNotes = [];
    if (st.capabilities?.sessionSleep?.supported === false) capNotes.push('休眠接管暂不支持');
    if (st.capabilities?.crossRestartHandoff?.supported === false) capNotes.push('跨重启子会话接管暂不支持');
    rows.push(makeCheckRow(
      '0. 运行环境与私有状态保护',
      (isWsl ? ('WSL2 Linux (' + (data.config.wslDistro || '-') + ') · ' + (st.wslStateDir || data.config.wslStateDir || '-')) : ('Windows 原生（零 WSL2 依赖） · ' + (st.windowsStateDir || data.config.windowsStateDir || '-')))
        + (capNotes.length ? (' · 能力标注：' + capNotes.join('，')) : ''),
      aclOk ? (isWsl ? 'WSL2' : 'Windows 原生') : 'ACL 异常',
      aclOk ? 'ok' : 'err'
    ));
    const relayOk = rp.configured && rp.relay?.ok;
    const ctrlOk = rp.configured && rp.control?.ok;
    rows.push(makeCheckRow(
      '1. 远端网关连通性',
      rp.configured
        ? ((data.publicRelayUrl || rp.remoteOrigin) + ' · Relay=' + (rp.relay?.status || rp.relay?.error) + ' · Control=' + (rp.control?.status || rp.control?.error) + (rp.supportsDynamicWorkerReg ? ' · 支持在线审批登记' : ' · 仅静态登记'))
        : '尚未设置远端 Relay 地址，请在下方填写后保存。',
      (relayOk && ctrlOk) ? '已连通' : '需配置',
      (relayOk && ctrlOk) ? 'ok' : 'warn'
    ));
    const pm = st.projectMapping || {};
    rows.push(makeCheckRow(
      isWsl ? '2. 授权目录映射' : '2. 授权项目目录（原生 Windows）',
      isWsl
        ? ((pm.windowsProjectDir || data.config.windowsProjectDir || '-') + ' ↔ ' + (pm.wslProjectDir || data.config.wslProjectDir || '-') + (pm.isDrvFs ? ' (DrvFs)' : ''))
        : (pm.effectiveProjectDir || pm.windowsProjectDir || data.config.windowsProjectDir || '-'),
      pm.writable === false ? '不可写' : '已授权',
      pm.writable === false ? 'err' : 'ok'
    ));
    rows.push(makeCheckRow(
      '3. Happy 账号与设备配对',
      st.paired ? ('已配对 userID=' + st.userID + ' · machineID=' + st.machineID) : '尚未配对：先在 Happy Web 登录，再点「一键配对本机 Worker」。',
      st.paired ? '已配对' : '待配对',
      st.paired ? 'ok' : 'warn',
      st.paired ? null : { label: '一键配对', onClick: startPair }
    ));
    const enr = st.enrollment || data.worker?.enrollment;
    rows.push(makeCheckRow(
      '4. Control Worker 登记状态',
      enr ? ('申请 ID=' + enr.id + ' · 状态=' + enr.state + ' · 指纹=' + (enr.workerFingerprint || '').slice(0, 16) + '...') : (rp.supportsDynamicWorkerReg ? '尚未提交登记申请；配对后可点击「申请登记到远端 Control」，再到 Happy Web 批准。' : '远端 Control 不支持动态登记，请复制下方 worker-registration.json 手动登记。'),
      enr?.state === 'approved' ? '已批准' : (enr ? enr.state : '待登记'),
      enr?.state === 'approved' ? 'ok' : 'warn',
      enr?.state === 'pending' ? { label: '去批准', href: '/settings/automation' } : { label: '申请登记', onClick: enrollWorker }
    ));
    const formatExec = (name, info) => {
      if (!info) return name + ': 尚未探测';
      if (!info.installed) return name + ': 未发现' + (info.unavailableReason ? ' (' + info.unavailableReason + ')' : '');
      const authText = info.authenticated ? ('已认证:' + (info.authSource || info.authMode || 'ok')) : '未认证';
      const execText = info.executable ? '可执行' : ('不可执行' + (info.unavailableReason ? ': ' + info.unavailableReason : ''));
      return name + ': 已发现' + (info.bundled ? '[内置]' : '') + (info.version ? '(' + info.version + ')' : '') + ' · ' + authText + ' · ' + execText;
    };
    const execLines = [
      formatExec('codex', ex.codex),
      formatExec('claude', ex.claude),
      formatExec('agy', ex.agy),
      formatExec('codebuddy', ex.codebuddy),
    ];
    const anyExecutable = Boolean(ex.codex?.executable || ex.claude?.executable || ex.agy?.executable || ex.codebuddy?.executable);
    rows.push(makeCheckRow(
      '5. 当前环境执行器发现与凭证复用（不跨环境搬运密钥）',
      execLines.join(' | '),
      anyExecutable ? '有可执行项' : '待登录/填 Key',
      anyExecutable ? 'ok' : 'warn'
    ));
    const running = Boolean(st.workerProcess?.running);
    rows.push(makeCheckRow(
      isWsl ? '6. WSL2 Worker 进程' : '6. Windows 原生 Worker 进程',
      running ? ('运行中 PID=' + st.workerProcess.pid + (st.customCaActive ? ' · 已启用自定义 CA (Node+Codex)' : '')) : '未运行',
      running ? '运行中' : '已停止',
      running ? 'ok' : 'warn',
      running ? { label: '停止', cls: 'danger', onClick: () => workerAction('stop') } : { label: '启动', onClick: () => workerAction('start') }
    ));
    rows.push(makeCheckRow(
      '7. 手机端多终端连接',
      data.publicRelayUrl ? ('手机可达 Relay：' + data.publicRelayUrl + '（不依赖本机 127.0.0.1 回环）') : '尚未配置非回环公网 Relay 地址，手机暂不可直接连接。',
      data.publicRelayUrl ? '可扫码连接' : '待配置',
      data.publicRelayUrl ? 'ok' : 'warn',
      { label: '连接手机', href: '/connect-mobile' }
    ));
    list.replaceChildren(...rows);
    reg.textContent = data.worker?.registration ? JSON.stringify(data.worker.registration, null, 2) : '尚未初始化 Worker 身份。';
  } catch (e) {
    list.textContent = '状态读取失败: ' + e.message;
  }
}
async function startPair() {
  const msg = document.getElementById('actionMsg');
  msg.textContent = '正在创建终端配对请求...';
  const res = await fetch('/api/local/pair/start', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) { msg.textContent = '发起配对失败: ' + (data.error || res.status); return; }
  document.getElementById('pairBox').style.display = 'flex';
  document.getElementById('pairLink').href = data.connectUrl;
  document.getElementById('pairText').textContent = data.connectUrl;
  msg.textContent = '已生成配对链接，请点击右侧按钮在已登录的 Happy Web 页面确认绑定。';
  if (pairTimer) clearInterval(pairTimer);
  pairTimer = setInterval(async () => {
    const r = await fetch('/api/local/pair/status');
    const s = await r.json();
    if (s.status === 'paired') {
      clearInterval(pairTimer);
      document.getElementById('pairBox').style.display = 'none';
      msg.textContent = '配对成功！已自动获取 userID=' + s.userID + '，machineID=' + s.machineID;
      refreshStatus(true);
    } else if (s.status === 'error') {
      clearInterval(pairTimer);
      msg.textContent = '配对失败: ' + s.error;
    }
  }, 1500);
}
async function enrollWorker() {
  const msg = document.getElementById('actionMsg');
  msg.textContent = '正在提交 Ed25519 公钥签名登记申请...';
  const res = await fetch('/api/local/worker/enroll', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) { msg.textContent = '登记申请失败: ' + (data.error || res.status); return; }
  msg.textContent = '登记申请已提交（ID=' + data.enrollment.id + '），请前往 /settings/automation 核对指纹并批准！';
  refreshStatus(true);
}
async function workerAction(act) {
  const msg = document.getElementById('actionMsg');
  msg.textContent = '正在执行 Worker ' + act + '...';
  const res = await fetch('/api/local/worker/' + act, { method: 'POST' });
  const data = await res.json();
  msg.textContent = res.ok ? ('Worker ' + act + ' 成功: ' + (data.output || 'ok')) : ('操作失败: ' + (data.error || res.status));
  refreshStatus(true);
}
async function saveConfig() {
  const msg = document.getElementById('saveMsg');
  msg.textContent = '保存中...';
  const res = await fetch('/api/local/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      relayURL: document.getElementById('relayUrl').value,
      windowsProjectDir: document.getElementById('windowsProjectDir').value,
      caCertPath: document.getElementById('caCertPath').value,
      mobileDownloads: {
        androidApkUrl: document.getElementById('androidApkUrl').value,
        iosTestFlightUrl: document.getElementById('iosTestFlightUrl').value,
      },
    })
  });
  const data = await res.json();
  msg.textContent = res.ok ? '已保存，正在刷新探测...' : ('保存失败: ' + (data.error || res.status));
  if (res.ok) refreshStatus(true);
}
const SETUP_PRESETS = {
  'deepseek-codex': { name: 'DeepSeek (Codex)', protocol: 'openai-responses', baseUrl: 'https://api.deepseek.com', models: 'deepseek-flash,deepseek-v4-pro', headerStyle: 'bearer', bind: 'codex', disableServerWebSearch: true },
  'deepseek-claude': { name: 'DeepSeek (Claude Code)', protocol: 'anthropic-messages', baseUrl: 'https://api.deepseek.com/anthropic', models: 'deepseek-flash,deepseek-v4-pro', headerStyle: 'bearer', bind: 'claude', disableServerWebSearch: false },
  'openai': { name: 'OpenAI (Codex)', protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', models: 'gpt-6.1-sol,gpt-6.2-sol', headerStyle: 'bearer', bind: 'codex', disableServerWebSearch: false },
  'anthropic': { name: 'Anthropic (Claude Code)', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', models: 'default,claude-sonnet-4-5', headerStyle: 'x-api-key', bind: 'claude', disableServerWebSearch: false },
  'custom': { name: '自定义供应商', protocol: 'openai-responses', baseUrl: '', models: '', headerStyle: 'bearer', bind: 'codex', disableServerWebSearch: false },
};
let loadedProvidersPayload = null;
function applyProviderPreset() {
  const id = document.getElementById('providerPreset').value;
  const p = SETUP_PRESETS[id] || SETUP_PRESETS.custom;
  document.getElementById('providerProtocol').value = p.protocol;
  document.getElementById('modelApiBase').value = p.baseUrl;
  document.getElementById('modelId').value = p.models;
  document.getElementById('providerHeaderStyle').value = p.headerStyle;
  document.getElementById('providerBindHarness').value = p.bind;
  updateProviderCompatNote();
}
function updateProviderCompatNote() {
  const proto = document.getElementById('providerProtocol').value;
  const note = document.getElementById('providerCompatNote');
  const ex = loadedProvidersPayload?.executors || {};
  if (proto === 'openai-responses') {
    note.textContent = ex.codex?.installed
      ? '协议匹配：可直连本机 Codex CLI（' + (ex.codex.version || '已内置') + '）；Claude Code 无法直连此协议。'
      : '协议匹配：仅可直连 Codex CLI（当前未探测到 codex）。';
  } else if (proto === 'anthropic-messages') {
    note.textContent = ex.claude?.installed
      ? '协议匹配：可直连本机 Claude Code；Codex CLI 无法直连此协议。'
      : '协议匹配：仅可直连 Claude Code，但当前环境未检测到 claude。可先安装 Claude Code，或改用 DeepSeek (Codex / OpenAI Responses) 立即使用内置 Codex。';
  } else {
    note.textContent = '警告：OpenAI Chat Completions (/v1/chat/completions) 无法直连 Codex 或 Claude Code（不做静默降级）；仅用于连通测试或前置外部转换网关。';
    document.getElementById('providerBindHarness').value = 'none';
  }
}
function collectProviderDraft() {
  const preset = document.getElementById('providerPreset').value;
  const p = SETUP_PRESETS[preset] || SETUP_PRESETS.custom;
  const rawModels = document.getElementById('modelId').value.split(',').map(s => s.trim()).filter(Boolean);
  return {
    id: preset === 'custom' ? 'custom-setup' : preset,
    preset,
    name: p.name,
    protocol: document.getElementById('providerProtocol').value,
    baseUrl: document.getElementById('modelApiBase').value.trim(),
    defaultModel: rawModels[0] || '',
    models: rawModels,
    headerStyle: document.getElementById('providerHeaderStyle').value,
    disableServerWebSearch: p.disableServerWebSearch,
    apiKey: document.getElementById('apiKey').value.trim(),
    bindToHarness: document.getElementById('providerBindHarness').value,
  };
}
async function loadProvidersSummary() {
  const el = document.getElementById('providerSummary');
  try {
    const res = await fetch('/api/local/providers');
    const data = await res.json();
    if (!res.ok || !data.ok) { el.textContent = '供应商状态读取失败：' + (data.error || res.status); return; }
    loadedProvidersPayload = data;
    const profiles = data.state?.profiles || [];
    const bindings = data.state?.bindings || {};
    const codexBind = profiles.find(p => p.id === bindings.codex);
    const claudeBind = profiles.find(p => p.id === bindings.claude);
    el.textContent = '已保存 ' + profiles.length + ' 个供应商配置 · Codex: '
      + (codexBind ? (codexBind.name + ' (' + codexBind.defaultModel + ', ' + (codexBind.apiKeyHint || '已配置') + ')') : '本机官方登录/未绑定 Key')
      + ' · Claude: '
      + (claudeBind ? (claudeBind.name + ' (' + claudeBind.defaultModel + ', ' + (claudeBind.apiKeyHint || '已配置') + ')') : '本机官方登录/未绑定 Key');
    updateProviderCompatNote();
  } catch (e) {
    el.textContent = '供应商状态读取失败：' + e.message;
  }
}
async function testProviderSetup() {
  const msg = document.getElementById('modelMsg');
  const draft = collectProviderDraft();
  msg.textContent = '正在从当前 Worker 执行环境按协议发起连接测试...';
  const res = await fetch('/api/local/providers/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profileId: draft.id,
      protocol: draft.protocol,
      baseUrl: draft.baseUrl,
      defaultModel: draft.defaultModel,
      headerStyle: draft.headerStyle,
      apiKey: draft.apiKey || undefined,
    }),
  });
  const data = await res.json();
  msg.textContent = (data.ok ? '✅ ' : '❌ ') + (data.message || data.error || ('HTTP ' + res.status));
}
async function saveProviderSetup() {
  const msg = document.getElementById('modelMsg');
  const draft = collectProviderDraft();
  msg.textContent = '正在写入本机私有凭证目录...';
  const res = await fetch('/api/local/providers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(draft),
  });
  const data = await res.json();
  if (res.ok && data.ok) {
    document.getElementById('apiKey').value = '';
    msg.textContent = '✅ ' + (data.effectStatus?.message || '已保存至本机私有凭证目录。');
    loadProvidersSummary();
    refreshStatus(true);
  } else {
    msg.textContent = '❌ 保存失败: ' + (data.error || res.status);
  }
}
applyProviderPreset();
loadProvidersSummary();
refreshStatus(true);
</script>
</body>
</html>`;
}

function computeWebRelayUrl(cfg, localOrigin) {
  if (!cfg.remoteOrigin) return '';
  if (cfg.proxyMode === 'direct') return `${cfg.remoteOrigin}${cfg.relayPath}`;
  return `${localOrigin}${cfg.relayPath}`;
}

function computePublicRelayUrl(cfg) {
  const raw = cfg.relayURL || (cfg.remoteOrigin ? `${cfg.remoteOrigin}${cfg.relayPath || '/home-relay'}` : '');
  if (!raw) return '';
  try {
    const parsed = parseRelayUrlInput(raw, cfg.relayPath || '/home-relay');
    const host = new URL(parsed.relayURL).hostname;
    if (isLoopbackHost(host)) return '';
    return parsed.relayURL;
  } catch {
    return '';
  }
}

function injectHappyConfig(htmlBuffer, cfg, localOrigin) {
  const html = htmlBuffer.toString('utf8');
  const serverUrl = computeWebRelayUrl(cfg, localOrigin);
  const publicRelayUrl = computePublicRelayUrl(cfg);
  const mobileDownloads = resolveMobileDownloads(cfg, readPackageDefaults());
  const payload = {
    ...(serverUrl ? { serverUrl } : {}),
    ...(publicRelayUrl ? { publicRelayUrl } : {}),
    mobileDownloads,
    localProvidersApi: true,
    runtimeMode: resolveRuntimeMode(cfg),
  };
  const serialized = JSON.stringify(payload).replace(/</g, '\\u003c');
  const snippet = `<script>window.__HAPPY_CONFIG__=${serialized};</script>`;
  if (/window\.__HAPPY_CONFIG__\s*=/.test(html)) {
    return Buffer.from(html.replace(/<script>window\.__HAPPY_CONFIG__=[\s\S]*?<\/script>/, snippet), 'utf8');
  }
  return Buffer.from(html.replace(/<head>/i, `<head>${snippet}`), 'utf8');
}

function proxyHttp(req, res, cfg) {
  if (!cfg.remoteOrigin) {
    sendJson(res, 503, { error: 'REMOTE_NOT_CONFIGURED', message: 'Configure remoteOrigin at /client-setup first.' });
    return;
  }
  const target = new URL(req.url, cfg.remoteOrigin);
  const mod = target.protocol === 'https:' ? https : http;
  const ca = loadCaOption(cfg);
  const headers = { ...req.headers };
  headers.host = target.host;
  if (headers.origin) headers.origin = cfg.remoteOrigin;
  delete headers['content-security-policy'];
  const upstream = mod.request(target, {
    method: req.method,
    headers,
    timeout: 60000,
    ...(ca ? { ca } : {}),
  }, (reply) => {
    const replyHeaders = { ...reply.headers };
    if (req.headers.origin) {
      replyHeaders['access-control-allow-origin'] = req.headers.origin;
      replyHeaders['vary'] = replyHeaders['vary'] ? `${replyHeaders['vary']}, Origin` : 'Origin';
    }
    res.writeHead(reply.statusCode || 502, replyHeaders);
    reply.pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy(new Error('Upstream timeout')));
  upstream.on('error', (err) => {
    if (!res.headersSent) sendJson(res, 502, { error: 'UPSTREAM_ERROR', message: err.message });
    else res.destroy();
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

function proxyUpgrade(req, socket, head, cfg) {
  if (!cfg.remoteOrigin) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    socket.destroy();
    return;
  }
  const target = new URL(req.url, cfg.remoteOrigin);
  const isTls = target.protocol === 'https:';
  const port = Number(target.port || (isTls ? 443 : 80));
  const ca = loadCaOption(cfg);
  const upstream = isTls
    ? tls.connect({
        host: target.hostname,
        port,
        servername: net.isIP(target.hostname) ? undefined : target.hostname,
        ...(ca ? { ca } : {}),
      })
    : net.connect({ host: target.hostname, port });

  upstream.on('connect', () => {
    const lines = [`${req.method} ${target.pathname}${target.search} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      let val = req.rawHeaders[i + 1];
      const lower = name.toLowerCase();
      if (lower === 'host') val = target.host;
      if (lower === 'origin') val = cfg.remoteOrigin;
      lines.push(`${name}: ${val}`);
    }
    lines.push('', '');
    upstream.write(lines.join('\r\n'));
    if (head && head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
}

function resolveStaticFile(urlPathname) {
  let decoded;
  try { decoded = decodeURIComponent(urlPathname); } catch { return null; }
  if (decoded === '/happy') decoded = '/';
  else if (decoded.startsWith('/happy/')) decoded = decoded.slice('/happy'.length);
  if (decoded === '/' || decoded === '') decoded = '/index.html';
  const candidate = path.resolve(webRoot, '.' + decoded);
  if (candidate !== webRoot && !candidate.startsWith(webRoot + path.sep)) return null;
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    const real = fs.realpathSync(candidate);
    const realRoot = fs.realpathSync(webRoot);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    return real;
  }
  if (!path.extname(decoded)) {
    const indexPath = path.join(webRoot, 'index.html');
    if (fs.existsSync(indexPath)) return fs.realpathSync(indexPath);
  }
  return null;
}

function assertLocalMutationOrigin(req, localOrigin, listenPort) {
  const reqOrigin = req.headers.origin;
  if (reqOrigin && reqOrigin !== localOrigin && reqOrigin !== `http://localhost:${listenPort}`) {
    throw new Error('FORBIDDEN_ORIGIN');
  }
}

const initialConfig = readConfig();
const listenPort = Number.isInteger(args.port) ? args.port : initialConfig.port;

const server = http.createServer(async (req, res) => {
  const cfg = readConfig();
  const localOrigin = `http://127.0.0.1:${listenPort}`;
  if (!isLoopbackHostHeader(req.headers.host, listenPort)) {
    sendJson(res, 403, { error: 'FORBIDDEN_HOST' });
    return;
  }
  const parsed = new URL(req.url || '/', localOrigin);
  const pathname = parsed.pathname;

  if (pathname === '/api/local/health') {
    sendJson(res, 200, {
      ok: true,
      service: 'happy-windows-client-launcher',
      runtimeMode: resolveRuntimeMode(cfg),
      instanceName: cfg.instanceName,
      port: listenPort,
      localOrigin,
      remoteOrigin: cfg.remoteOrigin,
      effectiveWebRelayUrl: computeWebRelayUrl(cfg, localOrigin),
      publicRelayUrl: computePublicRelayUrl(cfg),
      mobileDownloads: resolveMobileDownloads(cfg, readPackageDefaults()),
    });
    return;
  }

  if (pathname === '/api/local/status' && req.method === 'GET') {
    if (parsed.searchParams.get('probe') === '1') {
      await runWorkerBootstrap(cfg, ['probe'], 15000).catch(() => {});
    }
    const [remoteProbe, worker] = await Promise.all([
      probeRemote(cfg),
      Promise.resolve(readWorkerSummaryFiles()),
    ]);
    sendJson(res, 200, {
      ok: true,
      runtimeMode: resolveRuntimeMode(cfg),
      localOrigin,
      config: cfg,
      effectiveWebRelayUrl: computeWebRelayUrl(cfg, localOrigin),
      publicRelayUrl: computePublicRelayUrl(cfg),
      mobileDownloads: resolveMobileDownloads(cfg, readPackageDefaults()),
      remoteProbe,
      worker,
      pairState,
    });
    return;
  }

  if (pathname === '/api/local/config' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const body = await readJsonBody(req);
      const updated = writeConfig(body, { port: listenPort });
      await runWorkerBootstrap(updated, ['probe'], 15000).catch(() => {});
      sendJson(res, 200, { ok: true, config: updated });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/pair/start' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const state = await startWebPairing(cfg, localOrigin);
      sendJson(res, 200, { ok: true, ...state });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/pair/status' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, ...pairState });
    return;
  }

  if (pathname === '/api/local/worker/enroll' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      await runWorkerBootstrap(cfg, ['enroll'], 25000);
      const { enrollment } = readWorkerSummaryFiles();
      sendJson(res, 200, { ok: true, enrollment, approveUrl: `${localOrigin}/settings/automation` });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/worker/start' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const output = await startWorkerProcess(cfg);
      sendJson(res, 200, { ok: true, output });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/worker/stop' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const output = await stopWorkerProcess(cfg);
      sendJson(res, 200, { ok: true, output });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/worker/restart' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const output = await restartWorkerProcess(cfg);
      sendJson(res, 200, { ok: true, output });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/providers' && req.method === 'GET') {
    try {
      const data = await listProviders(cfg);
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/providers' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const body = await readJsonBody(req);
      const data = await runProviderCmd(cfg, 'save-provider', body, 25000);
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/providers/bind' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const body = await readJsonBody(req);
      const data = await runProviderCmd(cfg, 'bind-provider', body, 20000);
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/providers/delete' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const body = await readJsonBody(req);
      const data = await runProviderCmd(cfg, 'delete-provider', body, 20000);
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/providers/test' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const body = await readJsonBody(req);
      const data = await runProviderCmd(cfg, 'test-provider', body, 25000);
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { ok: false, code: 'TEST_FAILED', message: err.message, error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/model-key' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const body = await readJsonBody(req);
      if (!body.apiKey || typeof body.apiKey !== 'string') throw new Error('API_KEY_REQUIRED');
      await saveModelKey(cfg, {
        apiKey: body.apiKey.trim(),
        model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : cfg.model,
        modelApiBase: typeof body.modelApiBase === 'string' ? body.modelApiBase.trim() : '',
      });
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { error: err.message });
    }
    return;
  }

  if (pathname === '/client-setup' || pathname === '/client-setup/') {
    const html = renderSetupHtml(cfg, localOrigin);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    res.end(html);
    return;
  }

  if (
    (cfg.relayPath && (pathname === cfg.relayPath || pathname.startsWith(cfg.relayPath + '/'))) ||
    (cfg.controlPath && (pathname === cfg.controlPath || pathname.startsWith(cfg.controlPath + '/')))
  ) {
    proxyHttp(req, res, cfg);
    return;
  }

  const filePath = resolveStaticFile(pathname);
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  let data = fs.readFileSync(filePath);
  if (path.basename(filePath) === 'index.html') {
    data = injectHappyConfig(data, cfg, localOrigin);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Content-Length': data.length,
    });
    res.end(data);
    return;
  }

  const immutable = pathname.includes('/_expo/') || pathname.includes('/assets/');
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'Content-Length': data.length,
  });
  res.end(data);
});

server.on('upgrade', (req, socket, head) => {
  const cfg = readConfig();
  proxyUpgrade(req, socket, head, cfg);
});

server.listen(listenPort, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({
    event: 'happy-win-launcher-ready',
    port: listenPort,
    webUrl: `http://127.0.0.1:${listenPort}/`,
    setupUrl: `http://127.0.0.1:${listenPort}/client-setup`,
    configPath,
    webRoot,
  }) + '\n');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    if (pairChild) { try { pairChild.kill(); } catch {} }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
