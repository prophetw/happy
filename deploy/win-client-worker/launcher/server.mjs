#!/usr/bin/env node
/**
 * Happy Windows Client Local Launcher (Minimal First-Run Setup + Local Console + Formal Web Redirect)
 * - Redirects configured users and deep links directly to formal Happy Web (no duplicate bundled SPA)
 * - Serves self-contained minimal onboarding at /setup and local management console at /client-setup
 * - Transparently proxies /home-relay (HTTP + WebSocket) and /happy-control to remoteOrigin for local tooling
 * - Bridges local setup/management actions to worker-bootstrap.mjs (web-pair, probe, enroll, start/stop, model-key)
 * - Strictly blocks cross-origin browser access to /api/local/* (no CORS headers, rejects foreign Origin/Sec-Fetch-Site)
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
    if (k === '--log-file' && argv[i + 1]) { out.logFile = argv[++i]; continue; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const defaultInstallRoot = path.resolve(__dirname, '..');
// --web-dir is accepted and ignored for backward compatibility with older start scripts.
const configPath = path.resolve(
  args.config ||
  process.env.HAPPY_WIN_CONFIG ||
  path.join(defaultInstallRoot, 'config.json')
);
const installDir = path.dirname(configPath);
const logFilePath = args.logFile ? path.resolve(args.logFile) : '';

function appendLauncherLog(level, message) {
  const line = `[${new Date().toISOString()}] [${level}] ${String(message || '').trim()}\n`;
  if (level === 'ERROR') {
    process.stderr.write(line);
  }
  if (!logFilePath) return;
  try {
    fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
    fs.appendFileSync(logFilePath, line, 'utf8');
  } catch {}
}

// Keep the Web API's optimistic concurrency token only for this launcher lifetime.
// A fresh launcher must never inherit a previous process's stop request.
let launcherIntent = { workerDesired: 'auto', updatedAt: new Date().toISOString(), updatedBy: 'launcher' };

function writeLauncherIntent(workerDesired, updatedBy) {
  launcherIntent = { workerDesired, updatedAt: new Date().toISOString(), updatedBy };
}

const OFFICIAL_ANDROID_STORE_URL = 'https://play.google.com/store/apps/details?id=com.ex3ndr.happy';
const OFFICIAL_IOS_STORE_URL = 'https://apps.apple.com/us/app/happy-claude-code-client/id6748571505';

const SENSITIVE_QUERY_PARAMS = new Set([
  'token', 'secret', 'apikey', 'api_key', 'key', 'password', 'passwd',
  'code', 'auth', 'access_token', 'refresh_token', 'recovery', 'recoverykey',
  'recovery_key', 'credential', 'credentials',
]);

function normalizeFormalWebUrl(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  const u = new URL(trimmed);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('formalWebUrl must use https:// or http://');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error('formalWebUrl must not include credentials, query, or hash');
  }
  const cleanPath = u.pathname.replace(/\/+$/, '');
  return `${u.origin}${cleanPath}/`;
}

function resolveFormalWebUrl(cfg, pkgDefaults = readPackageDefaults()) {
  for (const candidate of [cfg?.formalWebUrl, pkgDefaults?.defaultFormalWebUrl]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    try { return normalizeFormalWebUrl(candidate); } catch {}
  }
  if (cfg?.remoteOrigin) {
    try { return normalizeFormalWebUrl(`${normalizeOrigin(cfg.remoteOrigin)}/happy/`); } catch {}
  }
  return '';
}

function buildSafeFormalRedirect(formalWebUrl, pathname, searchParams) {
  if (!formalWebUrl) return '';
  const base = normalizeFormalWebUrl(formalWebUrl);
  const raw = String(pathname || '/');
  if (raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return base;
  let rel = raw;
  if (rel === '/happy' || rel === '/happy/') rel = '/';
  else if (rel.startsWith('/happy/')) rel = rel.slice('/happy'.length);
  if (rel.startsWith('//')) return base;
  rel = rel.replace(/^\/+/, '');
  const segments = rel ? rel.split('/') : [];
  if (segments.some(seg => seg === '..' || seg === '.')) return base;
  const target = new URL(segments.map(seg => encodeURIComponent(safeDecodeSegment(seg))).join('/'), base);
  if (target.origin !== new URL(base).origin) return base;
  if (searchParams) {
    for (const [k, v] of searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAMS.has(k.toLowerCase())) continue;
      target.searchParams.append(k, v);
    }
  }
  return target.toString();
}

function safeDecodeSegment(seg) {
  try { return decodeURIComponent(seg); } catch { return seg; }
}

function hasExistingLocalDotState(cfg) {
  const mode = resolveRuntimeMode(cfg);
  const stateDir = mode === 'windows'
    ? (cfg?.windowsStateDir || path.join(installDir, 'state'))
    : (cfg?.wslStateDir || '');
  if (!stateDir) return false;
  try {
    if (fs.existsSync(path.join(stateDir, 'dot-enabled.json'))) return true;
    const dotsDir = path.join(stateDir, 'dots');
    if (fs.existsSync(dotsDir) && fs.readdirSync(dotsDir).length > 0) return true;
  } catch {}
  return false;
}

function hasLocalPairing(cfg, st) {
  if (!st?.paired || !cfg.relayURL || !resolveFormalWebUrl(cfg)) return false;
  if (resolveRuntimeMode(cfg) !== 'windows') return true;
  if (!cfg.windowsProjectDir) return false;
  // A cached status and the old completion flag can both outlive the credentials.
  const dir = cfg.windowsStateDir || path.join(installDir, 'state');
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
    const access = JSON.parse(fs.readFileSync(path.join(dir, 'happy', 'access.key'), 'utf8'));
    return Boolean(owner.userID && owner.userID === st.userID && access.token);
  } catch {
    return false;
  }
}

function isLocalClientConfigured(cfg, worker, paired = hasLocalPairing(cfg, worker?.status)) {
  const st = worker?.status;
  if (!paired) return false;
  if (cfg.setupCompleted === true) return true;
  if (st.enrollment?.state === 'approved') return true;
  if (st.workerProcess?.running) return true;
  if (hasExistingLocalDotState(cfg)) return true;
  return false;
}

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
  const defaultFormalWebUrl = pkgDefaults.defaultFormalWebUrl
    ? (() => { try { return normalizeFormalWebUrl(pkgDefaults.defaultFormalWebUrl); } catch { return ''; } })()
    : (parsedDefault.remoteOrigin ? `${parsedDefault.remoteOrigin}/happy/` : '');
  return {
    version: 2,
    runtimeMode: 'windows',
    instanceName: args.instance || 'default',
    port: Number.isInteger(args.port) && args.port >= 1024 && args.port <= 65535 ? args.port : 18765,
    remoteOrigin: parsedDefault.remoteOrigin,
    formalWebUrl: defaultFormalWebUrl,
    relayPath: parsedDefault.relayPath,
    controlPath,
    proxyMode: 'local-proxy',
    setupCompleted: false,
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
      if (!merged.windowsProjectDir && typeof merged.wslProjectDir === 'string') {
        const m = /^\/mnt\/([a-z])\/(.+)$/i.exec(merged.wslProjectDir.trim());
        if (m) merged.windowsProjectDir = `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}`;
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

  // Unified serverOrigin derives remoteOrigin, formalWebUrl, relayURL and controlEndpoint together
  // so Relay and Control can never drift half-switched.
  if (Object.prototype.hasOwnProperty.call(patch, 'serverOrigin') && patch.serverOrigin !== undefined) {
    if (typeof patch.serverOrigin !== 'string') throw new Error('serverOrigin must be a string');
    const unified = normalizeOrigin(patch.serverOrigin);
    patch = {
      ...patch,
      remoteOrigin: unified,
      relayURL: `${unified}${fallbackRelayPath}`,
      formalWebUrl: `${unified}/`,
    };
  }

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
  const hasFormalWebUrl = Object.prototype.hasOwnProperty.call(patch, 'formalWebUrl') && patch.formalWebUrl !== undefined;
  if (hasFormalWebUrl && typeof patch.formalWebUrl !== 'string') {
    throw new Error('formalWebUrl must be a string');
  }
  const formalWebUrl = hasFormalWebUrl
    ? (patch.formalWebUrl.trim() ? normalizeFormalWebUrl(patch.formalWebUrl) : (remoteOrigin ? `${remoteOrigin}/happy/` : ''))
    : (prev.remoteOrigin && prev.formalWebUrl && prev.formalWebUrl === `${prev.remoteOrigin}/happy/` && remoteOrigin !== prev.remoteOrigin
        ? (remoteOrigin ? `${remoteOrigin}/happy/` : '')
        : (prev.formalWebUrl || (remoteOrigin ? `${remoteOrigin}/happy/` : '')));
  const setupCompleted = typeof patch.setupCompleted === 'boolean' ? patch.setupCompleted : Boolean(prev.setupCompleted);
  const requestedProjectDir = typeof patch.windowsProjectDir === 'string' ? patch.windowsProjectDir.trim() : prev.windowsProjectDir;
  const windowsProjectDir = requestedProjectDir || (prev.windowsProjectDir || '');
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
    formalWebUrl,
    relayPath,
    controlPath,
    proxyMode: nextProxyMode === 'direct' ? 'direct' : 'local-proxy',
    setupCompleted,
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
let pairState = {
  status: 'idle',
  connectUrl: '',
  mobileUrl: '',
  userID: '',
  machineID: '',
  error: '',
  errorCode: '',
  transientWarning: '',
  rebound: false,
  requestedAt: 0,
  authorizedAt: 0,
  pairedAt: 0,
  updatedAt: '',
};
let pairChild = null;
let activateDotInFlight = null;
let dotStartInFlight = null;

function extractBootstrapErrorCode(rawMessage) {
  const text = String(rawMessage || '');
  if (/STATE_ACL_EPERM/i.test(text) || /\bEPERM\b/i.test(text)) return 'STATE_ACL_EPERM';
  if (/\bDOT_APPROVAL_REVOKED\b/.test(text)) return 'DOT_APPROVAL_REVOKED';
  if (/\bDOT_ENROLLMENT_EXPIRED\b/.test(text)) return 'DOT_ENROLLMENT_EXPIRED';
  if (/\bDOT_APPROVAL_REQUIRED\b/.test(text)) return 'DOT_APPROVAL_REQUIRED';
  if (/\bDOT_ENROLLMENT_IDENTITY_MISMATCH\b/.test(text)) return 'DOT_ENROLLMENT_IDENTITY_MISMATCH';
  if (/\bDOT_ENROLLMENT_STATE:/.test(text)) return 'DOT_ENROLLMENT_STATE';
  if (/\bDOT_APPROVAL_FAILED:/.test(text)) return 'DOT_APPROVAL_FAILED';
  if (/\bCONTROL_UNAVAILABLE\b/.test(text)) return 'CONTROL_UNAVAILABLE';
  if (/\bCONTROL_NOT_CONFIGURED\b/.test(text)) return 'CONTROL_NOT_CONFIGURED';
  if (/\bOWNER_MISMATCH\b/.test(text)) return 'OWNER_MISMATCH';
  if (/ENROLL_REJECTED:WORKER_ALREADY_REGISTERED/i.test(text)) return 'WORKER_ALREADY_REGISTERED';
  if (/ENROLL_REJECTED:WORKER_REGISTRATION_CONFLICT/i.test(text)) return 'WORKER_REGISTRATION_CONFLICT';
  if (/ENROLL_REJECTED:OWNER_MISMATCH/i.test(text)) return 'OWNER_MISMATCH';
  if (/ENROLL_REJECTED:INVALID_PROOF/i.test(text)) return 'INVALID_PROOF';
  if (/ENROLL_REJECTED:PROOF_REPLAY/i.test(text)) return 'PROOF_REPLAY';
  if (/ENROLL_ID_STILL_CONFLICTS/i.test(text)) return 'ENROLL_ID_STILL_CONFLICTS';
  if (/WORKER_RUNNING_BEFORE_REENROLL/i.test(text)) return 'WORKER_RUNNING_BEFORE_REENROLL';
  if (/PAIR_ACCOUNT_CONFLICT/i.test(text)) return 'PAIR_ACCOUNT_CONFLICT';
  if (/WORKER_RUNNING_BEFORE_REBIND/i.test(text)) return 'WORKER_RUNNING_BEFORE_REBIND';
  if (/PAIR_TIMEOUT/i.test(text)) return 'PAIR_TIMEOUT';
  if (/AUTH_REQUEST_HTTP_403/i.test(text)) return 'AUTH_REQUEST_HTTP_403';
  if (/SINGLE_HOST_WORKER_ACCOUNT_CHANGED/i.test(text)) return 'PAIR_ACCOUNT_CONFLICT';
  if (/ETIMEDOUT|timeout/i.test(text)) return 'TIMEOUT';
  return 'BOOTSTRAP_ERROR';
}

function startWebPairing(cfg, localOrigin, { forceRebind = false } = {}) {
  return new Promise((resolve, reject) => {
    if (!cfg.remoteOrigin) {
      reject(new Error('REMOTE_ORIGIN_REQUIRED'));
      return;
    }
    if (!forceRebind && pairChild && ['starting', 'waiting', 'syncing'].includes(pairState.status)) {
      resolve(pairState);
      return;
    }
    if (pairChild) {
      try { pairChild.kill(); } catch {}
      pairChild = null;
    }
    const startedAt = Date.now();
    const mode = resolveRuntimeMode(cfg);
    const extraPairArgs = forceRebind ? ['--force-rebind'] : [];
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
      child = spawn(nodeBin, [script, 'web-pair', '--config', configPath, '--timeout-ms', '180000', ...extraPairArgs], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildWinBootstrapEnv(cfg),
        windowsHide: true,
      });
    } else if (isLocalLinuxRuntime(cfg)) {
      const wslCfg = toWslPath(configPath);
      const script = `${cfg.wslRuntimeDir}/worker-bootstrap.mjs`;
      const env = { ...process.env, ...(cfg.wslCaCertPath ? { NODE_EXTRA_CA_CERTS: cfg.wslCaCertPath } : {}) };
      child = spawn(process.execPath, [script, 'web-pair', '--config', wslCfg, '--timeout-ms', '180000', ...extraPairArgs], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } else {
      const wslCfg = toWslPath(configPath);
      const nodeBin = `${cfg.wslRuntimeDir}/node/bin/node`;
      const script = `${cfg.wslRuntimeDir}/worker-bootstrap.mjs`;
      const envArgs = cfg.wslCaCertPath ? ['env', `NODE_EXTRA_CA_CERTS=${cfg.wslCaCertPath}`] : [];
      child = spawn('wsl.exe', ['-d', cfg.wslDistro, '--', ...envArgs, nodeBin, script, 'web-pair', '--config', wslCfg, '--timeout-ms', '180000', ...extraPairArgs], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }
    pairChild = child;
    pairState = {
      status: 'starting',
      connectUrl: '',
      mobileUrl: '',
      userID: '',
      machineID: '',
      error: '',
      errorCode: '',
      transientWarning: '',
      rebound: false,
      requestedAt: startedAt,
      authorizedAt: 0,
      pairedAt: 0,
      updatedAt: new Date().toISOString(),
    };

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
            const formalBase = resolveFormalWebUrl(cfg);
            const connectBase = formalBase ? formalBase.replace(/\/+$/, '') : localOrigin;
            pairState = {
              status: 'waiting',
              connectUrl: `${connectBase}${ev.connectPath}`,
              mobileUrl: ev.mobileUrl || '',
              userID: '',
              machineID: '',
              error: '',
              errorCode: '',
              transientWarning: '',
              rebound: false,
              requestedAt: pairState.requestedAt || startedAt,
              authorizedAt: 0,
              pairedAt: 0,
              updatedAt: new Date().toISOString(),
            };
            if (!settled) { settled = true; clearTimeout(timer); resolve(pairState); }
          } else if (ev.code === 'PAIR_AUTHORIZED') {
            pairState = {
              ...pairState,
              status: 'syncing',
              authorizedAt: Date.now(),
              transientWarning: '',
              updatedAt: new Date().toISOString(),
            };
          } else if (ev.code === 'PAIR_POLL_TRANSIENT_ERROR') {
            pairState = {
              ...pairState,
              transientWarning: `轮询遇瞬态波动（第 ${ev.attempt || 1} 次），正在自动重试：${ev.message || 'network'}`,
              updatedAt: new Date().toISOString(),
            };
          } else if (ev.code === 'PAIRED') {
            pairState = {
              ...pairState,
              status: 'paired',
              userID: ev.userID || '',
              machineID: ev.machineID || '',
              error: '',
              errorCode: '',
              transientWarning: '',
              rebound: Boolean(ev.rebound),
              pairedAt: Date.now(),
              updatedAt: new Date().toISOString(),
            };
          } else if (ev.code === 'ERROR') {
            const msg = ev.message || 'PAIR_FAILED';
            pairState = {
              ...pairState,
              status: 'error',
              error: msg,
              errorCode: extractBootstrapErrorCode(msg),
              updatedAt: new Date().toISOString(),
            };
            if (!settled) { settled = true; clearTimeout(timer); reject(new Error(msg)); }
          }
        } catch {}
      }
    });
    child.stderr.on('data', chunk => { errBuf += chunk.toString('utf8').slice(0, 1000); });
    child.on('exit', code => {
      if (pairChild === child) pairChild = null;
      if (pairState.status === 'waiting' || pairState.status === 'starting' || pairState.status === 'syncing') {
        const msg = errBuf.trim() || `EXIT_${code}`;
        pairState = {
          ...pairState,
          status: 'error',
          error: msg,
          errorCode: extractBootstrapErrorCode(msg),
          updatedAt: new Date().toISOString(),
        };
      }
      if (!settled) { settled = true; clearTimeout(timer); reject(new Error(pairState.error || `EXIT_${code}`)); }
    });
  });
}

function wslOpsScriptPath() {
  return toWslPath(path.join(defaultInstallRoot, 'scripts', 'wsl-ops.sh'));
}

let workerStart;
function startWorkerProcess(cfg) {
  // Desktop, setup and Dot may request startup concurrently.
  workerStart ??= launchWorker(cfg).finally(() => { workerStart = undefined; });
  return workerStart;
}

async function launchWorker(cfg) {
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
      // Avoid DETACHED_PROCESS on Windows: Win32 ignores CREATE_NO_WINDOW when detached,
      // which leaves descendants without a hidden console and can pop blank black windows.
      child = spawn(nodeBin, [script, 'run', '--config', configPath], {
        detached: false,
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
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 200));
      if (fs.existsSync(pidFile)) {
        const pidText = fs.readFileSync(pidFile, 'utf8').trim();
        const pid = Number(pidText);
        if (pid === child.pid && pid > 0) {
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
    const { stdout } = await runWorkerBootstrap(cfg, ['stop-worker'], 70000);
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
  await stopWorkerProcess(cfg);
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
  const proxyEnvDetected = Boolean(
    process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY ||
    process.env.https_proxy || process.env.http_proxy || process.env.all_proxy
  );
  const singleAttempt = (suffix) => new Promise((resolve) => {
    const started = Date.now();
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
          url: target.toString(),
          ok: reply.statusCode >= 200 && reply.statusCode < 300,
          status: reply.statusCode,
          latencyMs: Date.now() - started,
          body: text.slice(0, 512),
          json,
        });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ url: target.toString(), ok: false, status: null, latencyMs: Date.now() - started, error: 'timeout' });
    });
    req.on('error', (err) => {
      resolve({ url: target.toString(), ok: false, status: null, latencyMs: Date.now() - started, error: err.message });
    });
    req.end();
  });

  const isTransient = (r) => !r.ok && (r.status === null || r.status === 502 || r.status === 503 || r.status === 504);

  const checkWithTransientRetry = async (suffix) => {
    const first = await singleAttempt(suffix);
    if (!isTransient(first)) {
      return {
        ...first,
        attempts: 1,
        transientRecovered: false,
        checkedAt: new Date().toISOString(),
      };
    }
    await new Promise(r => setTimeout(r, 400));
    const second = await singleAttempt(suffix);
    return {
      ...second,
      attempts: 2,
      transientRecovered: Boolean(second.ok),
      firstAttempt: {
        status: first.status ?? null,
        error: first.error || null,
        latencyMs: first.latencyMs,
      },
      checkedAt: new Date().toISOString(),
    };
  };

  const [relay, control] = await Promise.all([
    checkWithTransientRetry(`${cfg.relayPath}/health`),
    checkWithTransientRetry(`${cfg.controlPath}/v1/compatibility`),
  ]);
  const supportsDynamicWorkerReg = control?.json?.data?.workerRegistrations === 1;
  return {
    configured: true,
    remoteOrigin: cfg.remoteOrigin,
    checkedAt: new Date().toISOString(),
    proxyEnvDetected,
    relay,
    control,
    supportsDynamicWorkerReg,
  };
}

function buildStateDiagnosis({ cfg, worker, probeError, launcherIntent }) {
  const st = worker?.status || null;
  const enr = st?.enrollment || worker?.enrollment || null;
  const controlEnrollment = {
    optional: true,
    requiredForLocalSessions: false,
    state: enr?.state || 'not_enrolled',
    id: enr?.id || null,
  };

  if (probeError?.code === 'STATE_ACL_EPERM' || (st?.aclStatus && st.aclStatus.ok === false && Array.isArray(st.aclStatus.unreadableFiles) && st.aclStatus.unreadableFiles.length > 0)) {
    return {
      code: 'acl_error',
      severity: 'error',
      title: '私有状态文件权限受损（EPERM）',
      detail: probeError?.message || `无法读取私有状态文件：${(st?.aclStatus?.unreadableFiles || []).join(', ')}。无需重装或删数据，点击「原地安全修复权限」即可恢复当前用户访问并保留全部身份与配对。`,
      canRepairAcl: resolveRuntimeMode(cfg) === 'windows',
      controlEnrollment,
    };
  }
  if (probeError) {
    return {
      code: 'probe_error',
      severity: 'error',
      title: '本机状态探测失败（暂不采信旧缓存状态）',
      detail: `读取本机 Worker 状态失败（${probeError.code}）：${probeError.message}。请先处理该错误或运行 Repair-Happy.cmd / 重试刷新探测。`,
      canRepairAcl: resolveRuntimeMode(cfg) === 'windows',
      controlEnrollment,
    };
  }
  if (!st || !st.paired) {
    if (st?.bindingState === 'partial_credentials') {
      return {
        code: 'partial_credentials',
        severity: 'warn',
        title: '检测到不完整的配对状态',
        detail: '本地凭据文件不完整（可能是上次配对中断或权限报错导致）。请重新点击「配对本机 Worker」，同账号将自动补全并保留本机身份。',
        canRepairAcl: false,
        controlEnrollment,
      };
    }
    return {
      code: 'unpaired',
      severity: 'warn',
      title: '本机 Worker 尚未配对',
      detail: '先在 Happy Web 完成登录（免手机恢复密钥或新建账号），再点击「配对本机 Worker」并在网页确认授权。',
      canRepairAcl: false,
      controlEnrollment,
    };
  }

  const running = Boolean(st.workerProcess?.running);
  if (!running) {
    if (launcherIntent?.workerDesired === 'stopped') {
      return {
        code: 'paired_stopped_explicit',
        severity: 'warn',
        title: '已配对，Worker 已手动停止',
        detail: '当前尊重你的显式停止操作（重开网页不会自动拉起）。如需在 Happy Web 使用本机并新建会话，点击「启动本机 Worker」即可上线。',
        canRepairAcl: false,
        controlEnrollment,
      };
    }
    return {
      code: 'paired_stopped',
      severity: 'warn',
      title: '已配对，Worker 尚未启动',
      detail: '本机已完成账号配对，但 Worker 进程未运行，因此 Happy Web 会显示机器离线/不可达。点击「启动本机 Worker」即可立即上线（普通本地会话无需远端 Control 登记）。',
      canRepairAcl: false,
      controlEnrollment,
    };
  }

  const relayConn = st.relayConnection || {};
  if (relayConn.checked && relayConn.connected) {
    return {
      code: 'running_online',
      severity: 'ok',
      title: '本机 Worker 已运行并连接到 Relay',
      detail: `PID=${st.workerProcess.pid} · 机器已在线，可直接前往 Happy Web 新建本地会话。`,
      canRepairAcl: false,
      controlEnrollment,
    };
  }
  return {
    code: 'running_connecting',
    severity: 'warn',
    title: 'Worker 进程已启动，正在连接或尚未连上 Relay',
    detail: `PID=${st.workerProcess.pid} · 若数秒后仍未在 Happy Web 上线，请检查上方 Relay 连通性或查看 logs/worker.log 并重启 Worker。`,
    canRepairAcl: false,
    controlEnrollment,
  };
}

function readVersionInfo() {
  try { return fs.readFileSync(path.join(defaultInstallRoot, 'VERSION'), 'utf8').trim(); }
  catch { return 'unknown'; }
}

function renderOnboardingHtml(cfg, localOrigin) {
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const effectiveRelay = cfg.relayURL || (cfg.remoteOrigin ? `${cfg.remoteOrigin}${cfg.relayPath || '/home-relay'}` : '');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Happy 本机首次配置</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #f5f7fb; color: #172239; font: 14px/1.6 "Segoe UI","Microsoft YaHei UI",sans-serif; }
  main { min-height: 100vh; display: grid; place-items: center; padding: 26px; }
  .card { width: min(100%, 448px); padding: 34px; border-radius: 20px; background: white; border: 1px solid #e1e6ef; box-shadow: 0 10px 36px #162d5b08; }
  header, .row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  header { font-weight: 700; font-size: 20px; }
  header b { text-align: center; width: 32px; line-height: 32px; background: #3358ce; border-radius: 9px; color: white; }
  header span { margin-left: auto; font-size: 12px; color: #52668d; padding: 3px 11px; border-radius: 12px; background: #edf2ff; }
  h1 { font-size: 25px; margin: 30px 0 8px; }
  p, .msg, summary { color: #596780; overflow-wrap: anywhere; }
  p { margin: 0 0 24px; }
  button, input, select { font: inherit; padding: 10px 14px; border-radius: 9px; border: 1px solid #d6deeb; }
  button { cursor: pointer; font-weight: 600; color: white; background: #3358ce; border: 0; }
  button:hover { background: #2848b5; }
  button:disabled { opacity: .6; cursor: wait; }
  .secondary { color: #3358ce; background: #edf2ff; }
  .secondary:hover { background: #dce6ff; }
  #btnPair, input, select { width: 100%; }
  label, .msg:not(:empty), .row { display: block; margin-top: 14px; }
  .row { display: flex; }
  details { margin-top: 24px; border-top: 1px solid #e5eaf3; padding-top: 16px; font-size: 13px; }
  summary { cursor: pointer; }
  .err { color: #ad3333; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <section class="card">
    <header><b aria-hidden="true">H</b>Happy <span id="badge">未配对</span></header>
    <h1 id="heading">将这台电脑接入为纯 Worker</h1>
    <p id="intro">默认作为纯执行机（Worker）接入已有站点工作台，避免重复创建孤立工作台。仅在你明确选择时才在本机初始化独立 Dot 工作台。</p>
    <button id="btnPair" onclick="startPair()" disabled>配对这台电脑</button>
    <div id="pairStatus" class="msg" role="status"></div>
    <div id="model" hidden>
    <div class="row">
      <button onclick="startCodexLogin()">使用 Codex 账号登录</button>
      <button class="secondary" onclick="toggleKeyForm()">改用 API Key（高级）</button>
    </div>
    <div id="keyForm" class="box" style="display:none;">
      <label>供应商预设（选择后自动填充地址与默认模型）</label>
      <select id="apiPreset" onchange="applySetupApiPreset()">
        <option value="deepseek-codex">DeepSeek (Codex / OpenAI Responses · 开箱即用)</option>
        <option value="openai">OpenAI (Codex / OpenAI Responses)</option>
        <option value="custom">自定义 OpenAI Responses 兼容网关</option>
      </select>
      <label>Base URL</label>
      <input id="apiBase" type="text" value="https://api.deepseek.com" placeholder="https://api.deepseek.com" />
      <label>模型 ID（多个可用逗号分隔）</label>
      <input id="apiModel" type="text" value="deepseek-flash,deepseek-v4-pro" placeholder="deepseek-flash" />
      <label>API Key（仅保存在本机私有目录）</label>
      <input id="apiKey" type="password" placeholder="sk-..." />
      <div class="row"><button onclick="saveApiKey()">保存并绑定到 Codex</button></div>
    </div>
    <div id="msg3" class="msg" aria-live="polite"></div>
    </div>
    <div id="msg4" class="msg" role="status"></div>
    <div id="pairedActions" hidden>
      <div class="row">
        <button id="btnJoinPureWorker" onclick="finishWorkerOnly()">作为纯 Worker 接入已有站点（默认推荐）</button>
        <button id="btnCreateLocalWorkbench" class="secondary" onclick="explicitCreateLocalWorkbench()">在本机新建独立 Dot 工作台（高级）</button>
      </div>
      <div class="row">
        <button id="btnRetryActivate" onclick="retryActivateDot()" hidden>重试授权</button>
        <button id="btnUnbind" class="secondary" onclick="unbindThisWorker()">停用并解绑本机 Worker</button>
      </div>
    </div>
    <details id="advancedSite">
      <summary>站点与工作目录</summary>
      <label>统一站点根地址（自动派生 Web / Relay / Control，避免半切）</label>
      <input id="serverOrigin" type="text" value="${esc(cfg.remoteOrigin || '')}" placeholder="https://your-host.tailnet.ts.net" />
      <label>正式 Happy Web 地址（可选覆盖）</label>
      <input id="formalWebUrl" type="text" value="${esc(resolveFormalWebUrl(cfg))}" placeholder="https://your-domain:7100/happy/" />
      <label>Relay 地址（可选覆盖）</label>
      <input id="relayUrl" type="text" value="${esc(effectiveRelay)}" placeholder="https://your-domain:7100/home-relay/" />
      <label>本机授权工作目录（不会自动改成其他目录）</label>
      <input id="projectDir" type="text" value="${esc(cfg.windowsProjectDir)}" placeholder="例如 D:\\happy-workspace" />
      <div class="row"><button class="secondary" onclick="saveInstance()">保存并检测连通性</button></div>
      <div id="msg1" class="msg" role="status"></div>
    </details>
  </section>
</main>
<script>
const LOCAL_HDR = { 'Content-Type': 'application/json', 'X-Happy-Local': '1' };
const $ = id => document.getElementById(id);
let latestFormal = '';
let currentData = null;
let loginTimer;
let pairTimer;
let pairStarting = false;
let pendingPair = null;
let activating = false;
let entering = false;
let autoEntered = false;
let lastActivationKey = '';
let lastActivationFailed = '';
let activationApproved = false;

function setMsg(id, text, isError) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text || '';
  el.className = 'msg' + (isError ? ' err' : '');
}
function codexReady(st) {
  const c = st && st.executors && st.executors.codex;
  return Boolean(c && c.executable && c.authenticated);
}
function modelReady(st) {
  return codexReady(st);
}
function enrollmentApproved(st) {
  return Boolean(st && st.enrollment && st.enrollment.state === 'approved');
}
function isPairActive(s) {
  return s && (s.status === 'starting' || s.status === 'waiting' || s.status === 'syncing');
}
function renderSteps(data) {
  const st = data.worker?.status;
  const paired = Boolean(data.localPaired);
  const approved = activationApproved || enrollmentApproved(st);
  const needsModel = paired && approved && !modelReady(st);
  $('badge').textContent = paired ? '已配对' : '未配对';
  $('heading').textContent = !paired ? '将这台电脑接入为纯 Worker' : needsModel ? '连接你的模型' : '已配对：默认纯 Worker 接入';
  $('intro').textContent = !paired
    ? '默认作为纯执行机（Worker）接入已有站点工作台，不会自动另建第二个工作台。'
    : needsModel
      ? '已完成配对。登录 Codex 或使用已有的 API Key 后即可作为纯 Worker 接活。'
      : '这台电脑已连接你的账号。默认作为纯 Worker 接入已有站点；只有明确点击下方高级选项才在本机新建工作台。';
  $('btnPair').hidden = paired;
  $('btnPair').disabled = pairStarting || !data.config?.remoteOrigin || !latestFormal;
  $('advancedSite').hidden = paired;
  if (!paired && (!data.config?.remoteOrigin || !latestFormal)) $('advancedSite').open = true;
  $('model').hidden = !needsModel;
  $('pairedActions').hidden = !paired || activating || entering;
  $('btnRetryActivate').hidden = !lastActivationFailed || lastActivationFailed === 'DOT_APPROVAL_REVOKED';
}

async function refresh(probe, confirmed) {
  try {
    const res = await fetch('/api/local/status?localOnly=1&probe=' + (probe ? '1' : '0'), { cache: 'no-store' });
    if (!res.ok) throw Error('status');
    const data = await res.json();
    currentData = data;
    latestFormal = data.formalWebUrl || '';
    renderSteps(data);
    if (!data.localPaired) {
      if (isPairActive(data.pairState)) waitForPair(data.pairState);
      return;
    }
    const st = data.worker.status;
    setMsg('pairStatus', '');
    // V1.0: New computer defaults to pure Worker joining existing site; never auto-create a local Dot workbench.
    if (data.localHost && data.localHost.workspaceId && (enrollmentApproved(st) || activationApproved)) {
      setMsg('msg4', '检测到本机已有独立 Dot 工作台，可点击接入或继续使用已有站点。');
    } else {
      setMsg('msg4', '已配对。点击「作为纯 Worker 接入已有站点」即可加入中心工作台，不会另建第二个工作台。');
    }
  } catch {
    setMsg('pairStatus', '暂时无法连接本机服务，请从托盘重启服务。', true);
  }
}

function pairFailed(code) {
  pairStarting = false;
  pendingPair = null;
  $('btnPair').disabled = false;
  $('btnPair').textContent = '重新配对';
  const reason = code === 'PAIR_ACCOUNT_CONFLICT' ? '已有账号绑定，已保留原账号。'
    : code === 'PAIR_TIMEOUT' ? '确认已超时，请重新配对。' : '配对未完成，请检查网络后重试。';
  setMsg('pairStatus', reason, true);
}

function waitForPair(state) {
  clearTimeout(pairTimer);
  const waiting = state.status === 'waiting';
  pendingPair = waiting ? state : null;
  $('btnPair').textContent = waiting ? '重新打开确认窗口' : '正在配对…';
  $('btnPair').disabled = !waiting;
  setMsg('pairStatus', waiting ? '请在 Happy 账号窗口确认配对。' : '正在同步账号…');
  pairTimer = setTimeout(async () => {
    try {
      const response = await fetch('/api/local/pair/status', { cache: 'no-store' });
      const next = await response.json();
      if (next.status === 'paired') {
        pairStarting = false;
        pendingPair = null;
        await refresh(false, next);
      } else if (isPairActive(next)) waitForPair(next);
      else pairFailed(next.errorCode);
    } catch { pairFailed('NETWORK'); }
  }, 1500);
}

function openConfirmation(state) {
  try {
    const target = new URL(state.connectUrl);
    if (target.origin !== new URL(latestFormal).origin) return pairFailed('ORIGIN');
    window.open(target.href, '_blank', 'noopener,noreferrer');
    return true;
  } catch { pairFailed('ORIGIN'); }
}

async function startPair() {
  if (pairStarting || currentData?.localPaired) return;
  if (pendingPair) {
    openConfirmation(pendingPair);
    return;
  }
  pairStarting = true;
  clearTimeout(pairTimer);
  $('btnPair').disabled = true;
  setMsg('pairStatus', '正在创建配对请求…');
  try {
    const res = await fetch('/api/local/pair/start', { method: 'POST', headers: LOCAL_HDR, body: '{}' });
    const data = await res.json();
    if (!res.ok || !data.ok) return pairFailed(data.errorCode);
    pairStarting = false;
    if (data.status === 'paired') return refresh(false, data);
    if (data.status === 'waiting' && !openConfirmation(data)) return;
    waitForPair(data);
  } catch { pairFailed('NETWORK'); }
}

async function saveInstance() {
  setMsg('msg1', '正在保存并检测连通性…');
  try {
    const unifiedOrigin = (document.getElementById('serverOrigin')?.value || '').trim();
    const payload = unifiedOrigin
      ? {
          serverOrigin: unifiedOrigin,
          windowsProjectDir: document.getElementById('projectDir').value.trim(),
        }
      : {
          formalWebUrl: document.getElementById('formalWebUrl').value.trim(),
          relayURL: document.getElementById('relayUrl').value.trim(),
          windowsProjectDir: document.getElementById('projectDir').value.trim(),
        };
    const res = await fetch('/api/local/config', {
      method: 'POST', headers: LOCAL_HDR,
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) { setMsg('msg1', '保存失败：' + (data.error || res.status), true); return; }
    latestFormal = data.config.formalWebUrl || latestFormal;
    if (document.getElementById('formalWebUrl') && data.config.formalWebUrl) document.getElementById('formalWebUrl').value = data.config.formalWebUrl;
    if (document.getElementById('relayUrl') && data.config.relayURL) document.getElementById('relayUrl').value = data.config.relayURL;
    setMsg('msg1', '已保存（Web / Relay / Control 已统一指向同一站点）。');
    await refresh(true);
  } catch (e) { setMsg('msg1', '保存失败：' + (e && e.message || e), true); }
}
function toggleKeyForm() {
  const el = document.getElementById('keyForm');
  el.style.display = el.style.display === 'none' ? 'block' : 'none';
}
function pollExecutorLogin() {
  if (loginTimer) clearTimeout(loginTimer);
  loginTimer = setTimeout(async () => {
    try {
      const r = await fetch('/api/local/status?localOnly=1&probe=0', { cache: 'no-store' });
      const data = await r.json();
      currentData = data;
      const login = data.executorLogins && data.executorLogins.codex;
      if (login && login.authUrl) {
        const link = document.getElementById('codexLoginLink');
        if (link) link.href = login.authUrl;
      }
      if (!login || login.status !== 'pending') {
        await refresh(true);
        return;
      }
    } catch {}
    pollExecutorLogin();
  }, 1800);
}
async function startCodexLogin() {
  setMsg('msg3', '正在打开 Codex 官方登录…');
  try {
    const res = await fetch('/api/local/executor/login', { method: 'POST', headers: LOCAL_HDR, body: JSON.stringify({ executor: 'codex' }) });
    const data = await res.json();
    if (!res.ok || !data.ok) { setMsg('msg3', '启动登录失败：' + (data.error || res.status), true); return; }
    if (data.alreadyAuthenticated) { setMsg('msg3', 'Codex 已登录。'); await refresh(true); return; }
    const url = data.authUrl || (data.state && data.state.authUrl) || '';
    setMsg('msg3', '请在新打开的浏览器页完成 Codex 登录。完成后本页会自动继续。');
    if (url) {
      const a = document.createElement('a');
      a.id = 'codexLoginLink'; a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
      a.textContent = '打开 Codex 登录页'; a.style.color = '#93c5fd';
      document.getElementById('msg3').appendChild(document.createElement('br'));
      document.getElementById('msg3').appendChild(a);
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    pollExecutorLogin();
  } catch (e) { setMsg('msg3', '启动登录失败：' + (e && e.message || e), true); }
}
const SETUP_API_PRESETS = {
  'deepseek-codex': { id: 'deepseek-codex', preset: 'deepseek-codex', name: 'DeepSeek (Codex)', baseUrl: 'https://api.deepseek.com', models: 'deepseek-flash,deepseek-v4-pro', disableServerWebSearch: true },
  'openai': { id: 'openai-codex', preset: 'openai', name: 'OpenAI (Codex)', baseUrl: 'https://api.openai.com/v1', models: 'gpt-5.4,gpt-5.3-codex', disableServerWebSearch: false },
  'custom': { id: 'custom-codex', preset: 'custom', name: 'Custom Codex Provider', baseUrl: '', models: '', disableServerWebSearch: false },
};
function applySetupApiPreset() {
  const sel = document.getElementById('apiPreset');
  const p = SETUP_API_PRESETS[sel && sel.value] || SETUP_API_PRESETS.custom;
  if (p.baseUrl) document.getElementById('apiBase').value = p.baseUrl;
  if (p.models) document.getElementById('apiModel').value = p.models;
}
async function saveApiKey() {
  const keyInput = document.getElementById('apiKey');
  if (!keyInput.value.trim()) { setMsg('msg3', '请填写 API Key。', true); return; }
  const sel = document.getElementById('apiPreset');
  const presetKey = (sel && sel.value) || 'deepseek-codex';
  const presetInfo = SETUP_API_PRESETS[presetKey] || SETUP_API_PRESETS.custom;
  const baseUrl = document.getElementById('apiBase').value.trim();
  const models = document.getElementById('apiModel').value.split(',').map(s => s.trim()).filter(Boolean);
  if (!baseUrl) { setMsg('msg3', '请填写 Base URL。', true); return; }
  if (!models.length) { setMsg('msg3', '请填写至少一个模型 ID。', true); return; }
  setMsg('msg3', '正在保存并验证模型配置…');
  try {
    const res = await fetch('/api/local/providers', {
      method: 'POST', headers: LOCAL_HDR,
      body: JSON.stringify({
        id: presetInfo.id, preset: presetInfo.preset, name: presetInfo.name,
        protocol: 'openai-responses', baseUrl,
        defaultModel: models[0] || '', models, headerStyle: 'bearer',
        disableServerWebSearch: Boolean(presetInfo.disableServerWebSearch),
        apiKey: keyInput.value.trim(), bindToHarness: 'codex',
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) { setMsg('msg3', '保存失败：' + (data.error || res.status), true); return; }
    keyInput.value = '';
    setMsg('msg3', '模型配置已保存。');
    await refresh(true);
  } catch (e) { setMsg('msg3', '保存失败：' + (e && e.message || e), true); }
}
function retryActivateDot() {
  if (activating) return;
  if (lastActivationFailed === 'DOT_APPROVAL_REVOKED') return;
  lastActivationKey = '';
  lastActivationFailed = '';
  void activateDot({ pairingConfirmed: false });
}
async function activateDot({ pairingConfirmed }) {
  if (activating) return;
  const st = currentData && currentData.worker && currentData.worker.status;
  const key = String(st && st.userID || '') + ':' + String(st && st.machineID || '');
  if (lastActivationKey === key && !activationApproved) return;
  activating = true;
  lastActivationFailed = '';
  renderSteps(currentData || {});
  setMsg('msg4', '正在确认本机 Dot 授权（自动完成，无需前往助手连接再次批准）…');
  try {
    const res = await fetch('/api/local/setup/activate', {
      method: 'POST', headers: LOCAL_HDR, body: JSON.stringify({ pairingConfirmed: Boolean(pairingConfirmed) }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      const code = data.errorCode || data.error || ('http_' + res.status);
      lastActivationFailed = code;
      lastActivationKey = key;
      let text = '启用本机 Dot 失败：' + code;
      if (code === 'DOT_APPROVAL_REVOKED') text = '本机 Dot 登记已被明确撤销，未自动恢复。如确需重新启用，请在账号设置中核对权限。';
      else if (code === 'DOT_ENROLLMENT_EXPIRED') text = '本机 Dot 登记已过期，请核对账号后重新配对。';
      else if (/WORKER_ALREADY_REGISTERED|WORKER_REGISTRATION_CONFLICT/.test(code)) text = '本机登记编号与 Control 既有记录冲突，未覆盖或重复创建。请检查已有绑定。';
      else if (/CONTROL_UNAVAILABLE|fetch failed|network/i.test(code)) text = 'Control 暂时不可用，请检查网络后刷新页面重试。';
      setMsg('msg4', text, true);
      renderSteps(currentData || {});
      return;
    }
    activationApproved = true;
    lastActivationKey = key;
    setMsg('msg4', data.reused ? '已复用并确认本机 Dot 授权。' : '本机 Dot 授权已完成。');
    await refresh(false);
    maybeAutoEnter(false);
  } catch (e) {
    lastActivationFailed = 'NETWORK';
    lastActivationKey = key;
    setMsg('msg4', '确认本机 Dot 授权时网络中断，请保持本页并刷新重试。', true);
  } finally {
    activating = false;
    renderSteps(currentData || {});
  }
}
async function explicitCreateLocalWorkbench() {
  if (activating || entering) return;
  const st = currentData && currentData.worker && currentData.worker.status;
  if (!st || !st.paired) return;
  if (!enrollmentApproved(st) && !activationApproved) {
    await activateDot({ pairingConfirmed: false });
    if (!activationApproved && !enrollmentApproved(currentData?.worker?.status)) return;
  }
  await maybeAutoEnter(true);
}
async function unbindThisWorker() {
  if (entering) return;
  setMsg('msg4', '正在核对在途任务并停用解绑本机 Worker…');
  try {
    const res = await fetch('/api/local/unbind', { method: 'POST', headers: LOCAL_HDR, body: JSON.stringify({}) });
    const data = await res.json();
    if (data.status === 'blocked_inflight') {
      setMsg('msg4', '存在运行中任务子进程，未强制解绑；请先等待任务结束或在控制台确认取消后再解绑。', true);
      return;
    }
    if (data.status === 'unconfirmed') {
      const cleared = Boolean(data.relayConnection && data.relayConnection.localCredentialsCleared);
      setMsg('msg4', cleared
        ? '旧站服务器未能确认撤销，已按强制本地清理移除本机配对；请轮换外部 API Key / Git 凭据，切勿自动重试未知任务。'
        : '旧站服务器尚未确认撤销，已停止本机 Worker 与自启并保留本机配对以便重试；若旧站确认永久失联，可强制清理本地配对并轮换外部凭据。', true);
    } else {
      setMsg('msg4', '已完成停用并解绑（已关自启、经服务端确认撤旧授权并清本机配对）。');
    }
    await refresh(true);
  } catch {
    setMsg('msg4', '解绑请求失败，请检查本机服务状态。', true);
  }
}
async function maybeAutoEnter(force) {
  if (!force || entering || autoEntered) return;
  const data = currentData;
  const st = data && data.worker && data.worker.status;
  if (!st || !st.paired) return;
  if (!enrollmentApproved(st) && !activationApproved) return;
  if (!modelReady(st)) {
    setMsg('msg3', '请先完成 Codex 登录或模型配置后再初始化本机工作台。');
    return;
  }
  if (data.launcherIntent && data.launcherIntent.workerDesired === 'stopped') {
    setMsg('msg4', 'Worker 已被手动停止，请从托盘重启服务。');
    return;
  }
  entering = true;
  renderSteps(data);
  setMsg('msg4', '正在按明确选择初始化本机独立 Dot 工作台…');
  try {
    const res = await fetch('/api/local/dot/start', {
      method: 'POST', headers: LOCAL_HDR, body: JSON.stringify({ account: st.userID, explicitCreateWorkbench: true }),
    });
    const out = await res.json();
    if (!res.ok || !out.ok) {
      const code = out.error || ('http_' + res.status);
      let text = '启动本机 Dot 失败：' + code;
      if (code === 'DOT_APPROVAL_REQUIRED') text = '本机授权尚未通过，请稍微等待并刷新。';
      else if (code === 'DOT_CODEX_REQUIRED') text = '未检测到可用的 Codex 执行器，请检查本机运行环境。';
      else if (code === 'DOT_INTENT_CHANGED') text = '运行状态已变化，请刷新页面确认后再继续。';
      setMsg('msg4', text, true);
      entering = false;
      renderSteps(data);
      return;
    }
    setMsg('msg4', 'Worker 已启动，正在初始化本机 Dot 工作台…');
    const target = (out.formalWebUrl || latestFormal || '').replace(/\\/+$/, '/');
    const deadline = Date.now() + 60000;
    let readySession = '';
    let lastErr = '';
    let sawEmptyWorkspace = false;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 1000));
      try {
        const sr = await fetch('/api/local/status?localOnly=1', { cache: 'no-store' });
        if (!sr.ok) continue;
        const sd = await sr.json();
        const lh = sd && sd.localHost;
        if (!lh) {
          setMsg('msg4', '正在等待本机 Dot 宿主上线…');
          continue;
        }
        if (lh.error && lh.error !== 'local_connecting') {
          lastErr = lh.error;
          setMsg('msg4', '本机 Dot 启动遇到问题：' + lh.error + '，正在自动重试…', false);
          continue;
        }
        if (lh.workspaceId && lh.sessionId && lh.error !== 'local_connecting') {
          if (typeof lh.count === 'number' && lh.count > 0) {
            readySession = lh.sessionId;
            break;
          }
          sawEmptyWorkspace = true;
          setMsg('msg4', '工作台已就绪，正在创建并启动默认本机 Dot…');
          continue;
        }
        setMsg('msg4', lh.workspaceId ? '正在连接本机 Dot 工作台到 Relay…' : '正在创建本机 Dot 工作台…');
      } catch {}
    }
    if (!readySession) {
      entering = false;
      renderSteps(currentData || {});
      setMsg('msg4', lastErr
        ? '本机 Dot 工作台暂未就绪（' + lastErr + '），请重试连接。'
        : (sawEmptyWorkspace
          ? '默认本机 Dot 仍在创建中（暂未跳转到空工作台），请确认模型配置可用后点击「重新进入工作台」重试。'
          : '本机 Dot 工作台仍在初始化中，请稍后重试。'), true);
      return;
    }
    autoEntered = true;
    setMsg('msg4', '本机 Dot 已就绪，正在进入正式 Happy Web…');
    if (target) location.assign(target + 'dots?workspace=' + encodeURIComponent(readySession));
  } catch (e) {
    entering = false;
    renderSteps(data);
    setMsg('msg4', '网络连接已中断，请稍后重试。', true);
  }
}
async function finishWorkerOnly() {
  if (entering) return;
  entering = true;
  setMsg('msg4', '正在启动普通 Worker 并进入正式站点…');
  try {
    const res = await fetch('/api/local/setup/complete', { method: 'POST', headers: LOCAL_HDR, body: '{}' });
    const data = await res.json();
    if (res.ok && data.ok && data.formalWebUrl) location.assign(data.formalWebUrl);
    else {
      entering = false;
      setMsg('msg4', data.error === 'SETUP_INCOMPLETE'
        ? '请先完成账号配对。'
        : '本机服务启动失败，请从托盘查看设置与诊断。', true);
    }
  } catch (e) {
    entering = false;
    setMsg('msg4', '本机服务暂时不可用，请从托盘重启服务。', true);
  }
}
void refresh(false);
</script>
</body>
</html>`;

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
  const formalWebUrl = resolveFormalWebUrl(cfg, pkgDefaults);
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
  :root { color-scheme: light dark; --bg:#f3f4f6; --card:#fff; --ink:#191b20; --sub:#60656e; --line:#dde0e5; --soft:#eff1f5; --accent:#1768cd; --good:#187a42; --error:#be3232; }
  @media (prefers-color-scheme: dark) { :root { --bg:#111214; --card:#1e2024; --ink:#f5f5f6; --sub:#afb4bf; --line:#41444e; --soft:#2b2e34; --accent:#75aeff; --good:#6bd695; --error:#ff8b84; } }
  body { font: 15px/1.5 "Segoe UI",system-ui,sans-serif; margin:0; background:var(--bg); color:var(--ink); overflow-wrap:anywhere; }
  .wrap { max-width:760px; margin:24px auto; padding:0 16px 44px; }
  h1 { font-size:22px; margin:0 0 6px; }
  .sub { color:var(--sub); font-size:13px; margin-bottom:18px; }
  .card { background:var(--card); border-radius:16px; padding:18px; margin-bottom:16px; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
  .row > * { min-width:0 !important; max-width:100%; }
  .check,.provider-head { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px; padding:12px 0; border-bottom:1px solid var(--line); }
  .badge { display:inline-block; padding:3px 9px; border-radius:999px; font-size:12px; font-weight:600; margin-left:6px; }
  .ok { background:#198c4f1a; color:var(--good); }
  .warn { background:var(--soft); color:var(--sub); }
  .err { background:#e546461a; color:var(--error); }
  label,summary { display:block; font-size:14px; font-weight:500; margin:12px 0 5px; }
  input,select { width:100%; min-width:0; text-overflow:ellipsis; box-sizing:border-box; padding:10px 12px; border-radius:10px; border:1px solid var(--line); background:var(--card); color:var(--ink); font-size:15px; min-height:44px; }
  button,a.btn { display:inline-flex; align-items:center; justify-content:center; padding:9px 16px; min-height:42px; box-sizing:border-box; border-radius:10px; border:0; background:var(--ink); color:var(--card); text-decoration:none; font:inherit; font-size:14px; font-weight:500; cursor:pointer; }
  a.btn.secondary,button.secondary { color:var(--ink); background:var(--soft); }
  button.danger { color:var(--error); background:var(--soft); }
  button:disabled,fieldset:disabled { opacity:.6; cursor:wait; }
  :focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
  pre { background:var(--soft); padding:12px; border-radius:8px; overflow:auto; font-size:12px; max-height:240px; }
  .msg,small { display:block; font-size:13px; color:var(--sub); margin-top:6px; }
  #providerForm { border:0; margin:0; padding:0; min-width:0; }
  .provider-head { padding:0 0 14px; }
  .provider-head a { color:var(--accent); font-size:14px; text-decoration:none; }
  .provider-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr)); gap:0 14px; }
  .provider-grid > * { min-width:0; }
  summary { display:list-item; cursor:pointer; padding:9px 0; }
  .provider-actions { padding-top:14px; border-top:1px solid var(--line); }
  #modelMsg:empty { display:none; }
  #modelMsg[data-tone="error"],#providerSummary[data-tone="error"] { color:var(--error); }
  #modelMsg[data-tone="ok"] { color:var(--good); }
  @media (max-width:540px) { .wrap { padding:0 12px 24px; } .card { padding:16px; } .row > div { flex-basis:100% !important; } }
</style>
</head>
<body>
<div class="wrap">
  <h1>Happy Windows 客户端与 Worker 控制台</h1>
  <div class="row" style="margin:8px 0 12px;">
    ${formalWebUrl ? `<a class="btn" href="${esc(formalWebUrl)}">打开正式 Happy Web</a>` : ''}
    ${resolveRuntimeMode(cfg) === 'windows' ? '<a class="btn secondary" href="/setup">打开首次配置引导</a>' : ''}
  </div>
  <div class="sub">运行环境：<span class="badge ok">${esc(modeDisplay)}</span> · 正式站点：<code>${esc(formalWebUrl || '未配置')}</code> · 本机设置：<code>${esc(localOrigin)}/client-setup</code> · 实例：<code>${esc(cfg.instanceName)}</code>${hasPreset ? ' · 含默认 Relay（可随时覆盖）' : ' · 通用包（需填 Relay 地址）'}</div>

  <div class="card">
    <div class="row" style="justify-content: space-between;">
      <strong>快速操作（网页启动器运行中 · 无需重装即可启停、重启或修复）</strong>
      <div class="row">
        <a class="btn" href="${esc(formalWebUrl || '/setup')}">1. 打开正式 Happy Web</a>
        <button onclick="startPair(false)">2. 配对本机 Worker</button>
        <button onclick="workerAction('start')">3. 启动本机 Worker</button>
        <button class="secondary" onclick="workerAction('restart')">重启 Worker</button>
        <button class="danger" onclick="workerAction('stop')">停止 Worker</button>
        <button class="secondary" onclick="refreshStatus(true)">刷新探测</button>
        <button class="secondary" onclick="repairAcl()">原地修复权限</button>
      </div>
    </div>
    <div class="row" style="margin-top:8px;">
      <a class="btn secondary" href="${esc(formalWebUrl ? formalWebUrl + 'connect-mobile' : '/setup')}">可选：连接手机（Android / iOS）</a>
      <button class="secondary" onclick="enrollWorker(false, false)">Dot 派活需要登记本机</button>
      <a class="btn secondary" href="${esc(formalWebUrl ? formalWebUrl + 'settings/automation' : '/setup')}">核对并批准 Control 登记</a>
    </div>
    <div class="sub">Codex 权限列表默认提供 Auto、Workspace（沙箱免询问）、Read、Default 和 YOLO（无沙箱、免询问）；默认仍为 Default，可在正式站点「设置 → 派活模型」保存默认值或在 Dot 对话栏单次指定。升级旧版客户端启动后会自动同步普通四档登记，保留原身份、工作台与历史。</div>
    <div id="actionMsg" class="msg"></div>
    <div id="pairBox" style="margin-top:10px;display:none;" class="check">
      <div><strong>等待你在 Happy Web 批准本机绑定：</strong><span id="pairText"></span></div>
      <a id="pairLink" class="btn" href="#" target="_blank" rel="noopener noreferrer">打开批准页面</a>
    </div>
    <div id="rebindBox" style="margin-top:10px;display:none;" class="check">
      <div><strong>检测到已有账号绑定冲突：</strong><span id="rebindText"></span></div>
      <button class="danger" onclick="confirmForceRebind()">停止 Worker 并确认换绑到新账号</button>
    </div>
    <div class="row" style="margin-top:8px;">
      <button class="danger" onclick="confirmFactoryReset()">恢复出厂设置（仅重置本实例本地数据）</button>
    </div>
    <div class="msg" style="color:#94a3b8;font-size:12px;">
      提示：网页启动器（本页面所在进程）与本机 Worker（后台执行机）相互独立。日常无需重跑安装程序：在安装目录双击 <code>Open-Happy-Web.cmd</code> 打开网页，<code>Open-Happy-Console.cmd</code> 打开本控制台，<code>Restart-Happy.cmd</code> / <code>Stop-Happy.cmd</code> 管理启停，<code>Repair-Happy.cmd</code> 原地安全修复权限。
    </div>
  </div>

  <div class="card">
    <strong>状态检查与下一步指引</strong>
    <div id="checklist" style="margin-top:10px;">正在探测...</div>
  </div>

  <div class="card">
    <strong>正式站点、Relay 地址、授权目录与移动端入口（不内置任何凭证）</strong>
    <label>正式 Happy Web 地址（默认跟随 Relay 域名 /happy/，支持公网与 Tailscale 实例）</label>
    <input id="formalWebUrl" value="${esc(formalWebUrl)}" placeholder="https://your-remote-happy-gateway:7100/happy/" />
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

  <section class="card" id="providers" aria-label="大模型供应商与凭证">
    <div class="provider-head">
      <strong>大模型供应商与凭证</strong>
      <a href="/settings/providers">在 Happy 中管理全部配置 ›</a>
    </div>
    <div id="providerSummary" role="status" class="msg">正在读取配置…</div>
    <fieldset id="providerForm" oninput="document.getElementById('modelMsg').textContent=''">
      <div class="provider-grid">
        <div>
          <label for="providerPreset">供应商</label>
          <select id="providerPreset" onchange="applyProviderPreset()">
            <option value="deepseek-codex">DeepSeek · Codex</option>
            <option value="deepseek-claude">DeepSeek · Claude Code</option>
            <option value="openai">OpenAI · Codex</option>
            <option value="anthropic">Anthropic · Claude Code</option>
            <option value="custom">自定义网关 / LiteLLM</option>
          </select>
        </div>
        <div>
          <label for="providerBindHarness">保存后使用</label>
          <select id="providerBindHarness">
            <option value="codex">Codex CLI</option>
            <option value="claude">Claude Code</option>
            <option value="none">仅保存，暂不绑定</option>
          </select>
        </div>
      </div>
      <label for="modelId">模型 ID</label>
      <input id="modelId" placeholder="deepseek-flash" spellcheck="false" />
      <small>多个模型用逗号分隔，第一个为默认模型。</small>
      <label for="modelApiBase">服务地址</label>
      <input id="modelApiBase" placeholder="https://api.example.com/v1" spellcheck="false" />
      <label for="apiKey">API Key</label>
      <input id="apiKey" type="password" autocomplete="new-password" placeholder="输入 API Key" />
      <small>密钥仅保存在${esc(storageDisplay)}。新配置用于后续任务。</small>
      <details id="providerAdvanced">
        <summary>高级设置</summary>
        <div class="provider-grid">
          <div>
            <label for="providerProtocol">协议</label>
            <select id="providerProtocol" onchange="updateProviderCompatNote()">
              <option value="openai-responses">OpenAI Responses</option>
              <option value="anthropic-messages">Anthropic Messages</option>
              <option value="openai-chat">OpenAI Chat Completions</option>
            </select>
          </div>
          <div id="providerAuth">
            <label for="providerHeaderStyle">认证头</label>
            <select id="providerHeaderStyle">
              <option value="bearer">Authorization: Bearer</option>
              <option value="x-api-key">x-api-key</option>
            </select>
          </div>
        </div>
        <div id="providerCompatNote" class="msg"></div>
        <small>ChatGPT 和 Claude 订阅可通过 codex login 和 claude auth login 使用。API 用量另行计费，DeepSeek 使用 API 余额。</small>
      </details>
      <div class="row provider-actions">
        <button class="secondary" onclick="testProviderSetup()">测试连接</button>
        <button onclick="saveProviderSetup()">保存配置</button>
      </div>
    </fieldset>
    <div id="modelMsg" role="status" class="msg"></div>
  </section>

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
    const diag = data.stateDiagnosis || null;
    const probeError = data.probeError || null;
    const intent = data.launcherIntent || {};
    const rows = [];
    const mode = data.runtimeMode || st.runtimeMode || 'windows';
    const isWsl = mode === 'wsl2';
    const aclOk = !probeError || probeError.code !== 'STATE_ACL_EPERM' ? (st.aclStatus ? st.aclStatus.ok !== false : true) : false;

    if (diag) {
      const diagCls = diag.severity === 'ok' ? 'ok' : (diag.severity === 'error' ? 'err' : 'warn');
      let diagAction = null;
      if (diag.code === 'acl_error') diagAction = { label: '原地安全修复权限', onClick: repairAcl };
      else if (diag.code === 'probe_error') diagAction = { label: '重试探测', onClick: () => refreshStatus(true) };
      else if (diag.code === 'unpaired' || diag.code === 'partial_credentials') diagAction = { label: '配对本机 Worker', onClick: () => startPair(false) };
      else if (diag.code === 'paired_stopped' || diag.code === 'paired_stopped_explicit') diagAction = { label: '启动本机 Worker', onClick: () => workerAction('start') };
      else if (diag.code === 'running_online') diagAction = { label: '打开 Happy Web 开始会话', href: '/' };
      else if (diag.code === 'running_connecting') diagAction = { label: '重启 Worker', onClick: () => workerAction('restart') };
      rows.push(makeCheckRow('当前状态总览', diag.detail, diag.title, diagCls, diagAction));
    }

    const capNotes = [];
    if (st.capabilities?.sessionSleep?.supported === false) capNotes.push('休眠接管暂不支持');
    if (st.capabilities?.crossRestartHandoff?.supported === false) capNotes.push('跨重启子会话接管暂不支持');
    const unreadable = Array.isArray(st.aclStatus?.unreadableFiles) ? st.aclStatus.unreadableFiles : [];
    rows.push(makeCheckRow(
      '0. 运行环境与私有状态保护',
      (isWsl ? ('WSL2 Linux (' + (data.config.wslDistro || '-') + ') · ' + (st.wslStateDir || data.config.wslStateDir || '-')) : ('Windows 原生（零 WSL2 依赖） · ' + (st.windowsStateDir || data.config.windowsStateDir || '-')))
        + (unreadable.length ? (' · 不可读文件：' + unreadable.join(', ')) : '')
        + (capNotes.length ? (' · 能力标注：' + capNotes.join('，')) : ''),
      aclOk ? (isWsl ? 'WSL2' : '权限正常') : '权限受损',
      aclOk ? 'ok' : 'err',
      (!aclOk && !isWsl) ? { label: '原地修复权限', onClick: repairAcl } : null
    ));

    const relayOk = rp.configured && rp.relay?.ok;
    const ctrlOk = rp.configured && rp.control?.ok;
    const relayDetail = !rp.configured
      ? '尚未设置远端 Relay 地址，请在下方填写后保存。'
      : ('Relay 探测: ' + (rp.relay?.url || '-') + ' → '
          + (rp.relay?.ok
              ? ('HTTP ' + rp.relay.status + ' (' + (rp.relay.latencyMs ?? '-') + 'ms)' + (rp.relay.transientRecovered ? ' [首次遇瞬态 ' + (rp.relay.firstAttempt?.status || rp.relay.firstAttempt?.error || '异常') + '，自动重试后已恢复]' : ''))
              : ('失败: ' + (rp.relay?.status ? ('HTTP ' + rp.relay.status) : (rp.relay?.error || 'unreachable')) + ' (已尝试 ' + (rp.relay?.attempts || 1) + ' 次)'))
          + ' | 可选 Control: ' + (rp.control?.ok ? ('HTTP ' + rp.control.status) : (rp.control?.status ? ('HTTP ' + rp.control.status) : (rp.control?.error || '不可达')))
          + (rp.proxyEnvDetected ? ' · 检测到代理环境变量' : '')
          + (rp.checkedAt ? (' · 探测时间 ' + rp.checkedAt) : ''));
    const gwBadge = !rp.configured
      ? '需配置'
      : (relayOk
          ? (rp.relay?.transientRecovered ? 'Relay 瞬态恢复' : (ctrlOk ? 'Relay/Control 正常' : 'Relay 正常'))
          : ('Relay 异常 (' + (rp.relay?.status || rp.relay?.error || 'ERR') + ')'));
    const gwCls = !rp.configured ? 'warn' : (relayOk ? 'ok' : 'err');
    rows.push(makeCheckRow(
      '1. 远端网关连通性（Relay 为核心，Control 为可选）',
      relayDetail,
      gwBadge,
      gwCls,
      { label: '重新探测', cls: 'secondary', onClick: () => refreshStatus(true) }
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

    const pairBadge = probeError
      ? '读取失败'
      : (st.paired ? '已配对' : (st.bindingState === 'partial_credentials' ? '配对未完成' : '待配对'));
    const pairCls = probeError ? 'err' : (st.paired ? 'ok' : 'warn');
    const pairDesc = probeError
      ? ('无法确认配对状态（' + probeError.code + '）：' + probeError.message)
      : (st.paired
          ? ('已配对 userID=' + st.userID + ' · machineID=' + st.machineID)
          : '尚未配对：先在 Happy Web 登录（可使用恢复密钥免手机登录），再点「配对本机 Worker」。');
    rows.push(makeCheckRow(
      '3. Happy 账号与本机配对',
      pairDesc,
      pairBadge,
      pairCls,
      probeError
        ? (probeError.code === 'STATE_ACL_EPERM' ? { label: '修复权限', onClick: repairAcl } : { label: '重试探测', onClick: () => refreshStatus(true) })
        : (st.paired ? { label: '刷新/重新配对', cls: 'secondary', onClick: () => startPair(false) } : { label: '一键配对', onClick: () => startPair(false) })
    ));

    const running = Boolean(st.workerProcess?.running);
    const relayConn = st.relayConnection || {};
    const workerBadge = probeError
      ? '状态未知'
      : (running
          ? (relayConn.checked && relayConn.connected ? '运行中 · 已上线' : '运行中 · 连接中')
          : (intent.workerDesired === 'stopped' ? '已手动停止' : '未启动'));
    const workerCls = probeError ? 'err' : (running && relayConn.connected ? 'ok' : 'warn');
    const workerDetail = probeError
      ? ('由于状态读取失败，无法确认 Worker 状态：' + probeError.message)
      : (running
          ? ('PID=' + st.workerProcess.pid + (relayConn.checked ? (relayConn.connected ? ' · Relay 已连接（可在 Happy Web 新建会话）' : ' · 正在连接 Relay（暂离线）') : '') + (st.customCaActive ? ' · 已启用自定义 CA' : ''))
          : (st.paired
              ? (intent.workerDesired === 'stopped' ? '已配对，但你此前手动停止了 Worker；点击右侧可重新启动。' : '已配对但未启动，点击右侧「启动」即可让本机在 Happy Web 上线。')
              : '完成第 3 步配对后即可启动 Worker。'));
    rows.push(makeCheckRow(
      isWsl ? '4. WSL2 Worker 进程（普通本地会话必需）' : '4. Windows 原生 Worker 进程（普通本地会话必需）',
      workerDetail,
      workerBadge,
      workerCls,
      running ? { label: '停止', cls: 'danger', onClick: () => workerAction('stop') } : { label: '启动', onClick: () => workerAction('start') }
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

    const enr = st.enrollment || data.worker?.enrollment;
    rows.push(makeCheckRow(
      '6. 可选：远端 Control / Dot 自动派活登记（普通本地会话无需此项）',
      enr
        ? ('申请 ID=' + enr.id + ' · 状态=' + enr.state + ' · 指纹=' + (enr.workerFingerprint || '').slice(0, 16) + '...')
        : (rp.supportsDynamicWorkerReg
            ? '仅当你需要通过远端 Dot 自动派活到此电脑时才需登记；日常 Happy Web 直接聊天不受此项影响。'
            : '远端 Control 未启用动态登记（不影响普通本地会话）。'),
      enr?.state === 'approved' ? '已批准' : (enr ? enr.state : '可选 · 未登记'),
      enr?.state === 'approved' ? 'ok' : 'ok',
      enr?.state === 'pending' ? { label: '去批准', href: '/settings/automation' } : { label: '按需申请登记', cls: 'secondary', onClick: enrollWorker }
    ));

    rows.push(makeCheckRow(
      '7. 可选：手机端多终端连接',
      data.publicRelayUrl ? ('手机可达 Relay：' + data.publicRelayUrl + '（纯电脑使用无需手机，可随时在需要时连接）') : '尚未配置非回环公网 Relay 地址，手机暂不可直接连接。',
      data.publicRelayUrl ? '可选 · 可扫码' : '待配置',
      data.publicRelayUrl ? 'ok' : 'warn',
      { label: '连接手机', href: '/connect-mobile' }
    ));
    list.replaceChildren(...rows);
    reg.textContent = data.worker?.registration ? JSON.stringify(data.worker.registration, null, 2) : '尚未初始化 Worker 身份。';
  } catch (e) {
    list.textContent = '状态读取失败: ' + e.message;
  }
}
async function repairAcl() {
  const msg = document.getElementById('actionMsg');
  msg.textContent = '正在原地安全修复当前用户私有状态权限（保留全部身份、配对与配置）...';
  try {
    const res = await fetch('/api/local/repair-acl', { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.ok) {
      const r = data.repair || {};
      msg.textContent = '✅ 权限已安全修复（目录 ' + (r.repairedDirs || 0) + ' 个，文件 ' + (r.repairedFiles || 0) + ' 个；身份与配对均已保留）。';
      refreshStatus(true);
    } else {
      msg.textContent = '❌ 权限修复失败: ' + (data.error || data.postError || res.status);
    }
  } catch (e) {
    msg.textContent = '❌ 权限修复请求异常: ' + e.message;
  }
}
async function confirmForceRebind() {
  if (!window.confirm('确认停止当前 Worker、备份旧账号绑定并重新配对到新账号吗？')) return;
  document.getElementById('rebindBox').style.display = 'none';
  await workerAction('stop');
  await startPair(true);
}
async function confirmFactoryReset() {
  const ok = window.confirm('恢复出厂设置将仅重置当前 Happy 安装实例的本地配对、凭据、模型配置与 Worker/Dot 状态，并清除当前网页登录引导记录。\\n\\n不会删除：你的项目目录、个人 ~/.codex / ~/.claude 配置、其他 Happy 安装实例、云端账号与历史记录。\\n\\n确认执行恢复出厂设置吗？');
  if (!ok) return;
  const msg = document.getElementById('actionMsg');
  msg.textContent = '正在执行恢复出厂设置...';
  const res = await fetch('/api/local/factory-reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Happy-Local': '1' },
    body: JSON.stringify({ confirm: 'FACTORY_RESET' }),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    msg.textContent = '❌ 恢复出厂设置失败: ' + (data.error || res.status);
    return;
  }
  msg.textContent = '✅ 已重置当前实例本地数据。你可以打开网页重新开始首次安装引导。';
  refreshStatus(true);
}
async function startPair(forceRebind = false) {
  const msg = document.getElementById('actionMsg');
  document.getElementById('rebindBox').style.display = 'none';
  msg.textContent = forceRebind ? '正在创建换绑配对请求...' : '正在创建本机配对请求...';
  const res = await fetch('/api/local/pair/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ forceRebind: Boolean(forceRebind) }),
  });
  const data = await res.json();
  if (!res.ok) {
    msg.textContent = '发起配对失败: ' + (data.error || res.status);
    return;
  }
  document.getElementById('pairBox').style.display = 'flex';
  document.getElementById('pairLink').href = data.connectUrl;
  document.getElementById('pairText').textContent = '仅限本次配对，请勿转发';
  msg.textContent = '已生成配对链接，请点击右侧按钮在已登录的 Happy Web 页面确认绑定（批准后本页面会自动同步）。';
  if (pairTimer) clearInterval(pairTimer);
  pairTimer = setInterval(async () => {
    try {
      const r = await fetch('/api/local/pair/status');
      const s = await r.json();
      if (s.transientWarning && s.status === 'waiting') {
        msg.textContent = '等待批准中（' + s.transientWarning + '）';
      }
      if (s.status === 'paired') {
        clearInterval(pairTimer);
        document.getElementById('pairBox').style.display = 'none';
        msg.textContent = '✅ 配对成功！userID=' + s.userID + '，machineID=' + s.machineID + '。现在点击「启动本机 Worker」即可上线！';
        refreshStatus(true);
      } else if (s.status === 'error') {
        clearInterval(pairTimer);
        document.getElementById('pairBox').style.display = 'none';
        if (s.errorCode === 'PAIR_ACCOUNT_CONFLICT') {
          document.getElementById('rebindBox').style.display = 'flex';
          document.getElementById('rebindText').textContent = '当前实例已绑定到旧账号，未覆盖已有凭据（' + s.error + '）。如确需切换账号，请点击右侧按钮显式确认换绑。';
          msg.textContent = '⚠️ 检测到账号绑定冲突，已保护现有绑定未被覆盖。';
        } else if (s.errorCode === 'STATE_ACL_EPERM') {
          msg.textContent = '❌ 读写本地状态文件遇到权限错误（EPERM），请先点击「原地修复权限」再重试配对。';
        } else if (s.errorCode === 'PAIR_TIMEOUT') {
          msg.textContent = '⏱️ 配对等待超时（3 分钟），请重新点击「配对本机 Worker」并在网页中批准。';
        } else {
          msg.textContent = '❌ 配对失败: ' + s.error;
        }
        refreshStatus(true);
      }
    } catch {}
  }, 1500);
}
async function enrollWorker(rotateWorkerId = false, replaceCurrent = false) {
  const msg = document.getElementById('actionMsg');
  msg.textContent = replaceCurrent
    ? '正在提交权限登记同步申请（保留原身份与工作台）...'
    : (rotateWorkerId
      ? '正在分配新登记编号并提交 Ed25519 公钥签名登记申请...'
      : '正在提交 Ed25519 公钥签名登记申请...');
  const reqInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Happy-Local': '1' },
    body: JSON.stringify({ rotateWorkerId: Boolean(rotateWorkerId), replaceCurrent: Boolean(replaceCurrent) }),
  };
  const res = await fetch('/api/local/worker/enroll', reqInit);
  const data = await res.json();
  if (!res.ok) {
    if (data.errorCode === 'WORKER_ALREADY_REGISTERED' || data.errorCode === 'WORKER_REGISTRATION_CONFLICT') {
      msg.textContent = '⚠️ 当前登记编号已在 Control 存在其他记录（可能是恢复出厂/换绑前遗留或已被其他实例/账号占用）。不会覆盖、删除或接管旧记录。 ';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'rotateReenrollBtn';
      btn.className = 'secondary';
      btn.style.marginLeft = '8px';
      btn.textContent = '分配新登记编号并重新登记';
      btn.onclick = () => enrollWorker(true);
      msg.appendChild(btn);
      return;
    }
    if (data.errorCode === 'ENROLL_ID_STILL_CONFLICTS') {
      msg.textContent = '❌ 分配的新登记编号仍与 Control 现有记录冲突（可能涉及本机 machineID 重复）。已停止自动换号，请核对本机身份或执行恢复出厂设置。';
      return;
    }
    msg.textContent = '登记申请失败: ' + (data.errorCode || data.error || res.status);
    return;
  }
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
      formalWebUrl: document.getElementById('formalWebUrl').value,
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
function setupProfile(preset) {
  const id = preset === 'custom' ? 'custom-setup' : preset;
  return loadedProvidersPayload?.state?.profiles.find(p => p.id === id);
}
function applyProviderPreset() {
  const id = document.getElementById('providerPreset').value;
  const saved = setupProfile(id);
  const p = saved || SETUP_PRESETS[id];
  document.getElementById('apiKey').value = '';
  document.getElementById('apiKey').placeholder = saved?.hasApiKey ? '同一地址留空保留已存密钥' : '输入 API Key';
  document.getElementById('providerProtocol').value = p.protocol;
  document.getElementById('modelApiBase').value = p.baseUrl;
  document.getElementById('modelId').value = saved ? [saved.defaultModel, ...saved.models.filter(m => m !== saved.defaultModel)].join(', ') : p.models;
  document.getElementById('providerHeaderStyle').value = p.headerStyle || 'bearer';
  const bindings = loadedProvidersPayload?.state?.bindings;
  document.getElementById('providerBindHarness').value = saved
    ? (bindings.codex === saved.id ? 'codex' : bindings.claude === saved.id ? 'claude' : 'none') : p.bind;
  document.getElementById('providerAdvanced').open = id === 'custom';
  updateProviderCompatNote();
}
function updateProviderCompatNote() {
  const proto = document.getElementById('providerProtocol').value;
  const harness = document.getElementById('providerBindHarness');
  const compatible = proto === 'openai-responses' ? 'codex' : proto === 'anthropic-messages' ? 'claude' : 'none';
  document.getElementById('providerAuth').hidden = compatible !== 'claude';
  for (const opt of harness.options) opt.disabled = opt.value !== 'none' && opt.value !== compatible;
  if (harness.value !== 'none') harness.value = compatible;
  const installed = loadedProvidersPayload?.executors?.[compatible]?.installed;
  document.getElementById('providerCompatNote').textContent = compatible === 'none'
    ? '此协议仅支持测试连接。如需绑定，请使用兼容网关。'
    : (compatible === 'codex' ? '适用于 Codex CLI' : '适用于 Claude Code') + (installed === false ? ' · 本机未检测到此执行器' : '');
}
function collectProviderDraft() {
  const preset = document.getElementById('providerPreset').value;
  const p = setupProfile(preset) || SETUP_PRESETS[preset];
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
    if (!res.ok || !data.ok) { el.dataset.tone = 'error'; el.textContent = '供应商状态读取失败：' + (data.error || res.status); return; }
    const firstLoad = !loadedProvidersPayload;
    loadedProvidersPayload = data;
    const { profiles, bindings } = data.state;
    const current = profiles.find(p => p.id === bindings.codex) || profiles.find(p => p.id === bindings.claude);
    el.textContent = profiles.length ? '已保存 ' + profiles.length + ' 个配置' + ['codex','claude'].map(key => {
      const bound = profiles.find(p => p.id === bindings[key]);
      return bound ? ' · ' + (key === 'codex' ? 'Codex' : 'Claude') + ' 使用 ' + bound.defaultModel : '';
    }).join('') : '尚未保存供应商。选择预设后填入 API Key 即可测试连接。';
    el.dataset.tone = '';
    if (firstLoad) {
      if (current && setupProfile(current.preset) === current) document.getElementById('providerPreset').value = current.preset;
      applyProviderPreset();
    }
  } catch {
    el.dataset.tone = 'error';
    el.textContent = '供应商状态读取失败，请检查本机服务后重新加载。';
  }
}
async function runProviderAction(save) {
  const form = document.getElementById('providerForm');
  if (form.disabled) return;
  const msg = document.getElementById('modelMsg');
  const draft = collectProviderDraft();
  form.disabled = true;
  msg.dataset.tone = '';
  msg.textContent = save ? '保存中…' : '正在测试连接…';
  try {
    const res = await fetch(save ? '/api/local/providers' : '/api/local/providers/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Happy-Local': '1' },
      body: JSON.stringify(save ? draft : {
        profileId: draft.id, preset: draft.preset, protocol: draft.protocol, baseUrl: draft.baseUrl,
        defaultModel: draft.defaultModel, headerStyle: draft.headerStyle, apiKey: draft.apiKey || undefined,
        checkCodexCompat: draft.protocol === 'openai-responses' && draft.bindToHarness === 'codex',
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      msg.dataset.tone = 'error';
      msg.textContent = (save ? '保存失败 · ' : '连接测试失败 · ') + (data.message || data.error || ('HTTP ' + res.status));
      return;
    }
    msg.dataset.tone = 'ok';
    msg.textContent = save ? '配置已保存，新任务将使用更新后的设置。' : '连接测试通过 · ' + (data.message || draft.defaultModel);
    if (save) {
      document.getElementById('apiKey').value = '';
      await loadProvidersSummary();
      refreshStatus(true);
    }
  } catch {
    msg.dataset.tone = 'error';
    msg.textContent = '无法确认' + (save ? '保存' : '测试') + '结果，请检查本机服务后重试。';
  } finally {
    form.disabled = false;
  }
}
function testProviderSetup() { return runProviderAction(false); }
function saveProviderSetup() { return runProviderAction(true); }
applyProviderPreset();
document.getElementById('providerForm').disabled = true;
loadProvidersSummary().finally(() => { document.getElementById('providerForm').disabled = false; });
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

function assertLocalApiRequest(req, localOrigin, listenPort) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') {
    throw new Error('FORBIDDEN_ORIGIN');
  }
  const reqOrigin = req.headers.origin;
  if (reqOrigin && reqOrigin !== localOrigin && reqOrigin !== `http://localhost:${listenPort}`) {
    throw new Error('FORBIDDEN_ORIGIN');
  }
}

function assertLocalMutationOrigin(req, localOrigin, listenPort) {
  assertLocalApiRequest(req, localOrigin, listenPort);
}

const executorLoginProcs = new Map();
const executorLoginStates = {
  codex: { status: 'idle', authUrl: '', error: '', updatedAt: '' },
  claude: { status: 'idle', authUrl: '', error: '', updatedAt: '' },
  agy: { status: 'idle', authUrl: '', error: '', updatedAt: '' },
};

function extractLoginUrl(text) {
  const matches = String(text || '').match(/https:\/\/[^\s"'<>()]+/g);
  if (!matches) return '';
  for (const raw of matches) {
    try {
      const u = new URL(raw.replace(/[.,;:]+$/, ''));
      if (u.protocol === 'https:' && !u.username && !u.password) return u.toString();
    } catch {}
  }
  return '';
}

function startOfficialExecutorLogin(cfg, executor, workerStatus) {
  if (!['codex', 'claude', 'agy'].includes(executor)) {
    throw new Error('UNSUPPORTED_EXECUTOR');
  }
  const existing = executorLoginStates[executor];
  if (executorLoginProcs.has(executor) && existing.status === 'pending') {
    return { alreadyPending: true, state: { ...existing } };
  }
  const execInfo = workerStatus?.executors?.[executor];
  if (execInfo?.authenticated && execInfo?.executable && !execInfo?.boundProviderId) {
    executorLoginStates[executor] = {
      status: 'completed',
      authUrl: '',
      error: '',
      updatedAt: new Date().toISOString(),
    };
    return { alreadyAuthenticated: true, state: { ...executorLoginStates[executor] } };
  }
  let cmd = '';
  let cmdArgs = [];
  const env = buildWinBootstrapEnv(cfg);
  if (executor === 'codex') {
    delete env.CODEX_HOME;
    delete env.OPENAI_API_KEY;
    const bundledCodex = cfg.windowsRuntimeDir ? path.join(cfg.windowsRuntimeDir, 'codex', 'bin', 'codex.exe') : '';
    cmd = (bundledCodex && fs.existsSync(bundledCodex)) ? bundledCodex : (execInfo?.path || '');
    cmdArgs = ['login'];
  } else if (executor === 'claude') {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.CLAUDE_CONFIG_DIR;
    delete env.ANTHROPIC_BASE_URL;
    cmd = execInfo?.path || '';
    cmdArgs = ['auth', 'login'];
  } else if (executor === 'agy') {
    cmd = execInfo?.path || '';
    cmdArgs = ['login'];
  }
  if (!cmd || !fs.existsSync(cmd)) {
    throw new Error(`EXECUTOR_NOT_INSTALLED:${executor}`);
  }
  let spawnCmd = cmd;
  let spawnArgs = cmdArgs;
  if (/\.(cjs|mjs|js)$/i.test(cmd)) {
    spawnCmd = resolveWinNodeExe(cfg);
    spawnArgs = [cmd, ...cmdArgs];
  } else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {
    spawnCmd = process.env.ComSpec || 'cmd.exe';
    spawnArgs = ['/d', '/s', '/c', cmd, ...cmdArgs];
  }
  executorLoginStates[executor] = {
    status: 'pending',
    authUrl: '',
    error: '',
    updatedAt: new Date().toISOString(),
  };
  const child = spawn(spawnCmd, spawnArgs, {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180000,
  });
  executorLoginProcs.set(executor, child);
  const handleChunk = (chunk) => {
    const url = extractLoginUrl(chunk.toString('utf8'));
    if (url && executorLoginStates[executor].status === 'pending' && !executorLoginStates[executor].authUrl) {
      executorLoginStates[executor] = {
        ...executorLoginStates[executor],
        authUrl: url,
        updatedAt: new Date().toISOString(),
      };
    }
  };
  child.stdout?.on('data', handleChunk);
  child.stderr?.on('data', handleChunk);
  child.once('error', (err) => {
    if (executorLoginProcs.get(executor) === child) executorLoginProcs.delete(executor);
    executorLoginStates[executor] = {
      status: 'failed',
      authUrl: '',
      error: err?.message || 'SPAWN_FAILED',
      updatedAt: new Date().toISOString(),
    };
  });
  child.once('close', (code) => {
    if (executorLoginProcs.get(executor) === child) executorLoginProcs.delete(executor);
    executorLoginStates[executor] = {
      status: code === 0 ? 'completed' : 'failed',
      authUrl: '',
      error: code === 0 ? '' : `EXIT_${code}`,
      updatedAt: new Date().toISOString(),
    };
    // Immediately re-probe in background after OAuth callback finishes so UI auto-refreshes.
    void runWorkerBootstrap(readConfig(), ['probe'], 15000).catch(() => {});
  });
  return { alreadyPending: false, alreadyAuthenticated: false, state: { ...executorLoginStates[executor] } };
}

async function enrichWorkerLiveStatus(cfg, worker) {
  if (!worker?.status || resolveRuntimeMode(cfg) !== 'windows') return worker;
  const stateDir = cfg.windowsStateDir || path.join(path.dirname(configPath), 'state');
  let running = false;
  let pid = null;
  try {
    const pidFile = path.join(stateDir, 'worker.pid');
    if (fs.existsSync(pidFile)) {
      const parsedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(parsedPid) && parsedPid > 0) {
        process.kill(parsedPid, 0);
        running = true;
        pid = parsedPid;
      }
    }
  } catch {
    running = false;
    pid = null;
  }
  let relayConnection = { checked: false, connected: false, machineId: null, daemonPort: null };
  if (running) {
    try {
      const dsFile = path.join(stateDir, 'happy', 'daemon.state.json');
      if (fs.existsSync(dsFile)) {
        const ds = JSON.parse(fs.readFileSync(dsFile, 'utf8'));
        const daemonPort = Number.isInteger(ds?.httpPort) && ds.httpPort > 0 && ds.httpPort <= 65535 ? ds.httpPort : null;
        if (daemonPort) {
          const r = await fetch(`http://127.0.0.1:${daemonPort}/status`, {
            method: 'POST',
            signal: AbortSignal.timeout(1200),
          });
          if (r.ok) {
            const body = await r.json();
            relayConnection = {
              checked: true,
              connected: Boolean(body?.connected),
              machineId: typeof body?.machineId === 'string' ? body.machineId : null,
              daemonPort,
            };
          } else {
            relayConnection = { checked: true, connected: false, machineId: null, daemonPort, httpStatus: r.status };
          }
        }
      }
    } catch {
      relayConnection = { checked: true, connected: false, machineId: null, daemonPort: null };
    }
  }
  const latestEnrollment = worker.enrollment && (!worker.status.enrollment || worker.enrollment.state !== worker.status.enrollment.state)
    ? worker.enrollment
    : worker.status.enrollment;
  return {
    ...worker,
    status: {
      ...worker.status,
      phase: running ? 'running' : (worker.status.paired ? 'paired' : worker.status.phase),
      workerProcess: { running, pid },
      relayConnection,
      enrollment: latestEnrollment || null,
    },
  };
}

function localHostStatus(cfg, worker, dotSession) {
  if (resolveRuntimeMode(cfg) !== 'windows' || !worker?.status?.workerProcess?.running) return null;
  try {
    const state = JSON.parse(fs.readFileSync(path.join(cfg.windowsStateDir, 'dot-status.json'), 'utf8'));
    if (state.pid !== worker.status.workerProcess.pid || state.machineID !== worker.status.machineID) return null;
    process.kill(state.pid, 0);
    if (dotSession) {
      const execution = state.executions?.[dotSession];
      const phase = state.phases?.[dotSession];
      if (typeof execution !== 'string' && typeof phase !== 'string') return null;
      return { execution, phase, account: worker.status.userID, workspace: state.workspaceId };
    }
    return {
      workspaceId: state.workspaceId,
      sessionId: state.sessionId,
      error: state.error,
      count: state.count,
      inFlightCount: Number.isSafeInteger(state.inFlightCount) && state.inFlightCount >= 0
        ? state.inFlightCount : Object.keys(state.executions || {}).length,
      ...(state.dispatchHint ? { dispatchHint: state.dispatchHint } : {}),
      ...(state.lastPlanError ? { lastPlanError: state.lastPlanError } : {}),
    };
  } catch { return null; }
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
  const rawReqUrl = String(req.url || '/');
  if (rawReqUrl.startsWith('//') || rawReqUrl.includes('\\')) {
    const fallback = resolveFormalWebUrl(cfg) || '/setup';
    res.writeHead(302, { Location: fallback, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  const parsed = new URL(rawReqUrl, localOrigin);
  const pathname = parsed.pathname;

  if (pathname.startsWith('/api/local/')) {
    try {
      assertLocalApiRequest(req, localOrigin, listenPort);
    } catch {
      sendJson(res, 403, { ok: false, error: 'FORBIDDEN_ORIGIN' });
      return;
    }
  }

  if (pathname === '/api/local/health') {
    const formalWebUrl = resolveFormalWebUrl(cfg);
    sendJson(res, 200, {
      ok: true,
      service: 'happy-windows-client-launcher',
      runtimeMode: resolveRuntimeMode(cfg),
      instanceName: cfg.instanceName,
      installDir,
      pid: process.pid,
      port: listenPort,
      localOrigin,
      formalWebUrl,
      remoteOrigin: cfg.remoteOrigin,
      effectiveWebRelayUrl: computeWebRelayUrl(cfg, localOrigin),
      publicRelayUrl: computePublicRelayUrl(cfg),
      mobileDownloads: resolveMobileDownloads(cfg, readPackageDefaults()),
    });
    return;
  }

  if (pathname === '/api/local/workspace/candidates' && req.method === 'GET') {
    try {
      const { stdout } = await runWorkerBootstrap(cfg, ['workspace-candidates'], 20000);
      sendJson(res, 200, parseBootstrapJsonOutput(stdout, 'WORKSPACE_CANDIDATES_INVALID'));
    } catch (err) {
      sendJson(res, 200, { ok: false, localMatch: null, remoteCandidates: [], error: extractBootstrapErrorCode(err?.message || '') });
    }
    return;
  }

  if (pathname === '/api/local/setup/complete' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      if (!req.headers.origin || req.headers['x-happy-local'] !== '1') {
        throw new Error('FORBIDDEN_ORIGIN');
      }
      if (!hasLocalPairing(cfg, readWorkerSummaryFiles().status)) {
        sendJson(res, 200, { ok: false, error: 'SETUP_INCOMPLETE' });
        return;
      }
      await startWorkerProcess(cfg);
      writeLauncherIntent('running', 'setup');
      const updated = writeConfig({ setupCompleted: true }, { port: listenPort });
      sendJson(res, 200, { ok: true, formalWebUrl: resolveFormalWebUrl(updated) });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/setup/activate' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      if (!req.headers.origin || req.headers['x-happy-local'] !== '1') throw new Error('FORBIDDEN_ORIGIN');
      const body = await readJsonBody(req).catch(() => ({}));
      if (!hasLocalPairing(cfg, readWorkerSummaryFiles().status)) {
        sendJson(res, 200, { ok: false, error: 'SETUP_INCOMPLETE', errorCode: 'SETUP_INCOMPLETE' });
        return;
      }
      const pairingConfirmed = body?.pairingConfirmed === true;
      const key = pairingConfirmed ? 'confirmed' : 'default';
      if (!activateDotInFlight || activateDotInFlight.key !== key) {
        const args = ['activate-dot'];
        if (pairingConfirmed) args.push('--pairing-confirmed');
        const promise = runWorkerBootstrap(cfg, args, 45000)
          .then(({ stdout }) => parseBootstrapJsonOutput(stdout, 'DOT_ACTIVATE_INVALID_OUTPUT'))
          .finally(() => {
            if (activateDotInFlight?.promise === promise) activateDotInFlight = null;
          });
        activateDotInFlight = { key, promise };
      }
      const parsed = await activateDotInFlight.promise;
      sendJson(res, parsed.ok ? 200 : 400, parsed);
    } catch (err) {
      const msg = err?.message || String(err);
      sendJson(res, msg === 'FORBIDDEN_ORIGIN' ? 403 : 400, {
        ok: false,
        error: extractBootstrapErrorCode(msg),
        errorCode: extractBootstrapErrorCode(msg),
        message: msg.slice(0, 500),
      });
    }
    return;
  }

  if (pathname === '/api/local/dot/execution' && req.method === 'GET') {
    const dot = parsed.searchParams.get('dot');
    if (!dot || !/^[a-zA-Z0-9_-]{1,200}$/.test(dot) || req.headers['x-happy-local'] !== '1') {
      sendJson(res, 403, { ok: false });
      return;
    }
    sendJson(res, 200, { ok: true, binding: localHostStatus(cfg, readWorkerSummaryFiles(), dot) });
    return;
  }

  if (pathname === '/api/local/status' && req.method === 'GET') {
    let probeError = null;
    if (parsed.searchParams.get('probe') === '1') {
      try {
        await runWorkerBootstrap(cfg, ['probe'], 15000);
      } catch (err) {
        const msg = err?.message || String(err);
        probeError = {
          code: extractBootstrapErrorCode(msg),
          message: msg.slice(0, 600),
        };
      }
    }
    const localOnly = parsed.searchParams.get('localOnly') === '1';
    const [remoteProbe, rawWorker] = await Promise.all([
      localOnly ? null : probeRemote(cfg),
      Promise.resolve(readWorkerSummaryFiles()),
    ]);
    const worker = await enrichWorkerLiveStatus(cfg, rawWorker);
    const stateDiagnosis = buildStateDiagnosis({ cfg, worker, probeError, launcherIntent });
    const localPaired = hasLocalPairing(cfg, worker?.status);
    sendJson(res, 200, {
      ok: true,
      runtimeMode: resolveRuntimeMode(cfg),
      localOrigin,
      formalWebUrl: resolveFormalWebUrl(cfg),
      configured: isLocalClientConfigured(cfg, worker, localPaired),
      localPaired,
      dotEnabled: Boolean(cfg.windowsStateDir && fs.existsSync(path.join(cfg.windowsStateDir, 'dot-enabled.json'))),
      installDir,
      config: cfg,
      effectiveWebRelayUrl: computeWebRelayUrl(cfg, localOrigin),
      publicRelayUrl: computePublicRelayUrl(cfg),
      mobileDownloads: resolveMobileDownloads(cfg, readPackageDefaults()),
      remoteProbe,
      worker,
      probeError,
      launcherIntent,
      stateDiagnosis,
      localHost: localHostStatus(cfg, worker),
      codexLogin: executorLoginStates.codex.status === 'pending'
        ? 'pending'
        : executorLoginStates.codex.status === 'failed'
          ? 'failed'
          : 'idle',
      executorLogins: {
        codex: { ...executorLoginStates.codex },
        claude: { ...executorLoginStates.claude },
        agy: { ...executorLoginStates.agy },
      },
      pairState,
    });
    return;
  }

  if (pathname === '/api/local/repair-acl' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const { stdout } = await runWorkerBootstrap(cfg, ['repair-acl'], 25000);
      const parsedOut = parseBootstrapJsonOutput(stdout, 'REPAIR_ACL_INVALID_OUTPUT');
      sendJson(res, parsedOut.ok ? 200 : 400, parsedOut);
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { ok: false, error: err.message });
    }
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
      const body = await readJsonBody(req).catch(() => ({}));
      const forceRebind = Boolean(body?.forceRebind);
      if (forceRebind && body?.stopWorkerFirst) {
        await stopWorkerProcess(cfg).catch(() => {});
        writeLauncherIntent('stopped', 'rebind-stop');
      }
      const state = await startWebPairing(cfg, localOrigin, { forceRebind });
      sendJson(res, 200, { ok: true, ...state });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { error: err.message, errorCode: extractBootstrapErrorCode(err.message) });
    }
    return;
  }

  if (pathname === '/api/local/pair/cancel' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      if (pairChild) {
        try { pairChild.kill(); } catch {}
        pairChild = null;
      }
      pairState = {
        status: 'idle',
        connectUrl: '',
        mobileUrl: '',
        userID: '',
        machineID: '',
        error: '',
        errorCode: '',
        transientWarning: '',
        requestedAt: 0,
        authorizedAt: 0,
        pairedAt: 0,
        updatedAt: new Date().toISOString(),
      };
      sendJson(res, 200, { ok: true, ...pairState });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/factory-reset' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      if (!req.headers.origin || req.headers['x-happy-local'] !== '1') {
        throw new Error('FORBIDDEN_ORIGIN');
      }
      const body = await readJsonBody(req).catch(() => ({}));
      if (body?.confirm !== 'FACTORY_RESET') {
        sendJson(res, 400, { ok: false, error: 'FACTORY_RESET_CONFIRM_REQUIRED' });
        return;
      }
      if (pairChild) {
        try { pairChild.kill(); } catch {}
        pairChild = null;
      }
      await stopWorkerProcess(cfg).catch(() => {});
      const { stdout } = await runWorkerBootstrap(cfg, ['factory-reset'], 30000);
      for (const fileName of ['launcher-state.json', 'worker-registration.json', 'worker-status.json', 'worker-enrollment.json']) {
        try { fs.rmSync(path.join(installDir, fileName), { force: true }); } catch {}
      }
      pairState = {
        status: 'idle',
        connectUrl: '',
        mobileUrl: '',
        userID: '',
        machineID: '',
        error: '',
        errorCode: '',
        transientWarning: '',
        requestedAt: 0,
        authorizedAt: 0,
        pairedAt: 0,
        updatedAt: new Date().toISOString(),
      };
      let parsedReset = { ok: true, reset: true };
      try {
        const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
        if (lastLine) parsedReset = JSON.parse(lastLine);
      } catch {}
      sendJson(res, 200, { ok: true, reset: true, cleared: parsedReset.cleared || [] });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, {
        ok: false,
        error: err.message,
        errorCode: extractBootstrapErrorCode(err.message),
      });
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
      if (req.headers.origin && req.headers['x-happy-local'] !== '1') {
        throw new Error('FORBIDDEN_ORIGIN');
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const enrollArgs = ['enroll'];
      if (body?.rotateWorkerId) enrollArgs.push('--rotate-worker-id');
      if (body?.replaceCurrent) enrollArgs.push('--replace-current');
      if (body?.allowClaudeModes === true) enrollArgs.push('--allow-claude-modes');
      if (body?.allowClaudeBypass === true) enrollArgs.push('--allow-claude-bypass');
      await runWorkerBootstrap(cfg, enrollArgs, 25000);
      const { enrollment } = readWorkerSummaryFiles();
      const formalWebUrl = resolveFormalWebUrl(cfg);
      const approveUrl = formalWebUrl ? `${formalWebUrl}settings/automation` : `${localOrigin}/client-setup`;
      sendJson(res, 200, { ok: true, enrollment, approveUrl });
    } catch (err) {
      const msg = err?.message || String(err);
      const errorCode = extractBootstrapErrorCode(msg);
      sendJson(res, msg === 'FORBIDDEN_ORIGIN' ? 403 : 400, { ok: false, error: msg, errorCode });
    }
    return;
  }

  if (['/api/local/dot/start', '/api/local/codex/login', '/api/local/executor/login'].includes(pathname) && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      if (resolveRuntimeMode(cfg) !== 'windows' || !req.headers.origin || req.headers['x-happy-local'] !== '1')
        throw Error('FORBIDDEN_ORIGIN');
      const body = await readJsonBody(req);
      const { account, expectedIntent } = body;
      const worker = readWorkerSummaryFiles().status;
      if (pathname === '/api/local/dot/start') {
        if (typeof account !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(account) ||
            !worker?.paired || worker.userID !== account) throw Error('DOT_PAIR_REQUIRED');
        const hasExistingWorkbench = hasExistingLocalDotState(cfg);
        if (!hasExistingWorkbench && body?.explicitCreateWorkbench !== true) {
          throw Error('LOCAL_WORKBENCH_EXPLICIT_OPT_IN_REQUIRED');
        }
        const currentIntent = launcherIntent;
        if (expectedIntent && (expectedIntent.workerDesired !== currentIntent.workerDesired || expectedIntent.updatedAt !== currentIntent.updatedAt))
          throw Error('DOT_INTENT_CHANGED');
        const liveHost = localHostStatus(cfg, worker);
        const enabledMarker = path.join(cfg.windowsStateDir, 'dot-enabled.json');
        if (worker?.workerProcess?.running && liveHost?.workspaceId && fs.existsSync(enabledMarker)) {
          sendJson(res, 200, { ok: true, formalWebUrl: resolveFormalWebUrl(cfg), reused: true });
          return;
        }
        if (!dotStartInFlight || dotStartInFlight.account !== account) {
          const promise = (async () => {
            await runWorkerBootstrap(cfg, ['enable-dot', '--account', account], 50000);
            const intent = launcherIntent;
            if (expectedIntent && (expectedIntent.workerDesired !== intent.workerDesired || expectedIntent.updatedAt !== intent.updatedAt))
              throw Error('DOT_INTENT_CHANGED');
            await startWorkerProcess(cfg);
            writeLauncherIntent('running', 'local-dot');
            writeConfig({ setupCompleted: true }, { port: listenPort });
            return { ok: true, formalWebUrl: resolveFormalWebUrl(cfg) };
          })().finally(() => {
            if (dotStartInFlight?.promise === promise) dotStartInFlight = null;
          });
          dotStartInFlight = { account, promise };
        }
        const result = await dotStartInFlight.promise;
        sendJson(res, 200, result);
      } else {
        const executor = pathname.endsWith('/codex/login')
          ? 'codex'
          : (typeof body?.executor === 'string' ? body.executor.trim().toLowerCase() : 'codex');
        if (account !== undefined) {
          if (typeof account !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(account) ||
              (worker?.paired && worker.userID !== account)) throw Error('DOT_PAIR_REQUIRED');
        }
        const started = startOfficialExecutorLogin(cfg, executor, worker);
        sendJson(res, 200, { ok: true, executor, ...started });
      }
    } catch (err) {
      const error = err.message.match(/FORBIDDEN_ORIGIN|STATE_ACL_EPERM|LOCAL_WORKBENCH_EXPLICIT_OPT_IN_REQUIRED|UNSUPPORTED_EXECUTOR|EXECUTOR_NOT_INSTALLED:[a-z]+|DOT_(?:INTENT_CHANGED|ACCOUNT_CHANGED|PAIR_REQUIRED|APPROVAL_REQUIRED|CODEX_REQUIRED)/)?.[0];
      sendJson(res, error === 'FORBIDDEN_ORIGIN' ? 403 : 400, { ok: false, error: error || 'DOT_START_FAILED' });
    }
    return;
  }

  if (pathname === '/api/local/worker/start' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const output = await startWorkerProcess(cfg);
      writeLauncherIntent('running', 'api-start');
      sendJson(res, 200, { ok: true, output });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { error: err.message, errorCode: extractBootstrapErrorCode(err.message) });
    }
    return;
  }

  if (pathname === '/api/local/unbind' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      if (req.headers.origin && req.headers['x-happy-local'] !== '1') {
        throw new Error('FORBIDDEN_ORIGIN');
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const unbindArgs = ['unbind'];
      if (body?.cancelInFlight === true) unbindArgs.push('--cancel-inflight');
      if (body?.forceLocal === true || body?.forceLocalClear === true) unbindArgs.push('--force-local');
      if (body?.dryRun === true) unbindArgs.push('--dry-run');
      const { stdout } = await runWorkerBootstrap(cfg, unbindArgs, 45000);
      let parsed = { ok: false, status: 'unconfirmed' };
      try {
        const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
        if (lastLine) parsed = JSON.parse(lastLine);
      } catch {}
      if (parsed.status !== 'blocked_inflight' && !body?.dryRun) {
        writeLauncherIntent('stopped', 'api-unbind');
        if (parsed.relayConnection?.localCredentialsCleared || parsed.controlConnection?.localConfigCleared) {
          writeConfig({ setupCompleted: false }, { port: listenPort });
        }
      }
      sendJson(res, parsed.status === 'blocked_inflight' ? 409 : 200, parsed);
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/local/worker/stop' && req.method === 'POST') {
    try {
      assertLocalMutationOrigin(req, localOrigin, listenPort);
      const output = await stopWorkerProcess(cfg);
      writeLauncherIntent('stopped', 'api-stop');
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
      writeLauncherIntent('running', 'api-restart');
      sendJson(res, 200, { ok: true, output });
    } catch (err) {
      sendJson(res, err.message === 'FORBIDDEN_ORIGIN' ? 403 : 400, { error: err.message, errorCode: extractBootstrapErrorCode(err.message) });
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

  if (pathname === '/setup' || pathname === '/setup/') {
    const html = renderOnboardingHtml(cfg, localOrigin);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    res.end(html);
    return;
  }

  if (pathname === '/local-dot' || pathname === '/local-dot/') {
    res.writeHead(302, { Location: '/setup', 'Cache-Control': 'no-store' });
    res.end();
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

  const formalWebUrl = resolveFormalWebUrl(cfg);
  if (pathname === '/' || pathname === '') {
    const worker = await enrichWorkerLiveStatus(cfg, readWorkerSummaryFiles()).catch(() => readWorkerSummaryFiles());
    const dest = isLocalClientConfigured(cfg, worker) ? formalWebUrl : '/setup';
    res.writeHead(302, { Location: dest, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  if (formalWebUrl) {
    const dest = buildSafeFormalRedirect(formalWebUrl, pathname, parsed.searchParams);
    res.writeHead(302, { Location: dest, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  res.writeHead(302, { Location: '/setup', 'Cache-Control': 'no-store' });
  res.end();
});

server.on('upgrade', (req, socket, head) => {
  const cfg = readConfig();
  proxyUpgrade(req, socket, head, cfg);
});

server.on('error', (err) => {
  const msg = err?.code === 'EADDRINUSE'
    ? `Port 127.0.0.1:${listenPort} is already in use (${err.message})`
    : `Launcher server failed on 127.0.0.1:${listenPort}: ${err?.message || String(err)}`;
  appendLauncherLog('ERROR', msg);
  process.exit(1);
});

server.listen(listenPort, '127.0.0.1', () => {
  appendLauncherLog('INFO', `Launcher ready on http://127.0.0.1:${listenPort}/ (instance=${initialConfig.instanceName}, installDir=${installDir})`);
  process.stdout.write(JSON.stringify({
    event: 'happy-win-launcher-ready',
    port: listenPort,
    webUrl: `http://127.0.0.1:${listenPort}/`,
    setupUrl: `http://127.0.0.1:${listenPort}/setup`,
    consoleUrl: `http://127.0.0.1:${listenPort}/client-setup`,
    formalWebUrl: resolveFormalWebUrl(initialConfig),
    configPath,
  }) + '\n');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    if (pairChild) { try { pairChild.kill(); } catch {} }
    for (const child of executorLoginProcs.values()) { try { child.kill(); } catch {} }
    executorLoginProcs.clear();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
