import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

// Run the actual onboarding script with a deterministic account confirmation.
async function exercisePairing(html, sameMachine) {
  const ids = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(m => [m[1], {}]));
  const calls = [], windows = [], timers = [], entries = [];
  const formalWebUrl = 'https://relay.example.com/happy/';
  const account = { userID: 'test', machineID: 'here' };
  let paired = false;
  async function request(path, opts) {
    calls.push([path, opts.body]);
    let data;
    if (path === '/api/local/pair/start') {
      data = { status: 'waiting', connectUrl: formalWebUrl + 'terminal/connect#test' };
    } else if (path === '/api/local/pair/status') {
      paired = true;
      data = { status: 'paired', ...account, machineID: sameMachine ? 'here' : 'other' };
    } else if (path.startsWith('/api/local/status?')) {
      data = {
        formalWebUrl, config: { remoteOrigin: 'https://relay.example.com' }, localPaired: paired,
        worker: { status: { ...account, paired, executors: { codex: { executable: true, authenticated: true } } } },
        localHost: { workspaceId: 'here', sessionId: 'session', count: 1 },
      };
    } else if (path === '/api/local/setup/activate' && !sameMachine) {
      data = { ok: false, errorCode: 'DOT_APPROVAL_REVOKED' };
    }
    return { ok: true, json: async () => ({ ok: true, ...data }) };
  }
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const start = new Function('document', 'window', 'fetch', 'setTimeout', 'clearTimeout', 'location',
    script + '\nreturn startPair;')(
    { getElementById: id => ids.get(id) }, { open: url => windows.push(url) }, request,
    callback => timers.push(callback), () => {}, { assign: url => entries.push(url) });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  expect(ids.get('btnPair').disabled).toBe(false);
  expect(ids.get('model').hidden).toBe(true);
  expect(calls).toHaveLength(1);
  await start();
  expect(windows).toEqual([formalWebUrl + 'terminal/connect#test']);
  expect(calls).toHaveLength(2);
  await timers.shift()();
  await flush();
  expect(calls.filter(([path]) => path === '/api/local/setup/activate')).toEqual([
    ['/api/local/setup/activate', JSON.stringify({ pairingConfirmed: sameMachine })],
  ]);
  if (sameMachine) {
    await timers.shift()();
    await flush();
    expect(entries).toEqual([formalWebUrl + 'dots?workspace=session']);
  } else {
    expect(ids.get('btnRetryActivate').hidden).toBe(true);
    expect(calls.some(([path]) => path === '/api/local/dot/start')).toBe(false);
  }
  expect(timers).toHaveLength(0);
}

function getFreePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close((err) => (err ? rej(err) : res(p)));
    });
  });
}

const REPO_ROOT = resolve(__dirname, '../../..');
const LAUNCHER_SCRIPT = join(REPO_ROOT, 'deploy/win-client-worker/launcher/server.mjs');

function startLauncher({ configPath, webDir, port }) {
  return new Promise((resolveLauncher, rejectLauncher) => {
    const child = spawn(process.execPath, [LAUNCHER_SCRIPT, '--config', configPath, '--web-dir', webDir, '--port', String(port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      rejectLauncher(new Error(`Launcher start timeout. stderr=${err}`));
    }, 10000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      for (const line of out.split(/\r?\n/)) {
        if (!line.trim().startsWith('{')) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.event === 'happy-win-launcher-ready') {
            clearTimeout(timer);
            resolveLauncher({
              port: ev.port,
              origin: `http://127.0.0.1:${ev.port}`,
              stop: () => new Promise((r) => {
                child.once('exit', () => r());
                child.kill('SIGTERM');
              }),
            });
            return;
          }
        } catch {}
      }
    });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectLauncher(new Error(`Launcher exited early (${code}): ${err}`));
    });
  });
}

describe('Windows launcher POST /api/local/config normalization & persistence', () => {
  it('updates relayUrl, relayURL, and remoteOrigin without old relayURL shadowing, rejects conflicts, preserves other fields, and persists across restarts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-launcher-cfg-'));
    try {
      const installDir = join(root, 'install');
      const webDir = join(installDir, 'web');
      const configPath = join(installDir, 'config.json');
      mkdirSync(webDir, { recursive: true });
      writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>');
      const freePort = await getFreePort();
      writeFileSync(configPath, JSON.stringify({
        version: 1,
        instanceName: 'cfg-test',
        port: freePort,
        remoteOrigin: 'https://old-default.example.com:7100',
        relayPath: '/home-relay',
        controlPath: '/happy-control',
        relayURL: 'https://old-default.example.com:7100/home-relay',
        controlEndpoint: 'https://old-default.example.com:7100/happy-control/v1',
        proxyMode: 'local-proxy',
        wslDistro: '__local__',
        wslStateDir: join(root, 'state'),
        wslRuntimeDir: join(root, 'runtime'),
        workerID: 'win-cfg-test',
        workerName: 'Custom Preserved Worker',
        windowsProjectDir: 'D:\\custom-project',
        wslProjectDir: '/mnt/d/custom-project',
        caCertPath: 'D:\\certs\\custom-ca.crt',
        wslCaCertPath: '/mnt/d/certs/custom-ca.crt',
        mobileDownloads: {
          androidStoreUrl: 'https://play.google.com/store/apps/details?id=com.ex3ndr.happy',
          androidApkUrl: 'https://downloads.example.com/happy.apk',
          iosStoreUrl: 'https://apps.apple.com/us/app/happy-claude-code-client/id6748571505',
          iosTestFlightUrl: 'https://testflight.apple.com/join/custom',
        },
        model: 'gpt-6.1-sol',
      }, null, 2) + '\n');

      const launcher1 = await startLauncher({ configPath, webDir, port: freePort });
      try {
        const postCfg = async (body) => {
          const res = await fetch(`${launcher1.origin}/api/local/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: launcher1.origin },
            body: JSON.stringify(body),
          });
          return { status: res.status, json: await res.json() };
        };

        // 1. camelCase relayUrl MUST override old uppercase relayURL and preserve all other settings
        const r1 = await postCfg({ relayUrl: 'https://camel-relay.example.com:8443/custom-relay' });
        expect(r1.status).toBe(200);
        expect(r1.json.config.remoteOrigin).toBe('https://camel-relay.example.com:8443');
        expect(r1.json.config.relayPath).toBe('/custom-relay');
        expect(r1.json.config.relayURL).toBe('https://camel-relay.example.com:8443/custom-relay');
        expect(r1.json.config.controlEndpoint).toBe('https://camel-relay.example.com:8443/happy-control/v1');
        expect(r1.json.config.workerName).toBe('Custom Preserved Worker');
        expect(r1.json.config.windowsProjectDir).toBe('D:\\custom-project');
        expect(r1.json.config.caCertPath).toBe('D:\\certs\\custom-ca.crt');
        expect(r1.json.config.mobileDownloads.androidApkUrl).toBe('https://downloads.example.com/happy.apk');

        // 2. remoteOrigin alone MUST override old relayURL while preserving relayPath & other fields
        const r2 = await postCfg({ remoteOrigin: 'https://origin-only.example.com:9443' });
        expect(r2.status).toBe(200);
        expect(r2.json.config.remoteOrigin).toBe('https://origin-only.example.com:9443');
        expect(r2.json.config.relayPath).toBe('/custom-relay');
        expect(r2.json.config.relayURL).toBe('https://origin-only.example.com:9443/custom-relay');
        expect(r2.json.config.workerName).toBe('Custom Preserved Worker');

        // 3. uppercase relayURL works too
        const r3 = await postCfg({ relayURL: 'https://upper-relay.example.com:7443/home-relay' });
        expect(r3.status).toBe(200);
        expect(r3.json.config.remoteOrigin).toBe('https://upper-relay.example.com:7443');
        expect(r3.json.config.relayPath).toBe('/home-relay');
        expect(r3.json.config.relayURL).toBe('https://upper-relay.example.com:7443/home-relay');

        // 4. Conflicting inputs MUST return 400 and leave persisted config unchanged
        const c1 = await postCfg({
          relayURL: 'https://a.example.com:7443/home-relay',
          relayUrl: 'https://b.example.com:7443/home-relay',
        });
        expect(c1.status).toBe(400);
        expect(c1.json.error).toMatch(/CONFLICTING_RELAY_CONFIG/);

        const c2 = await postCfg({
          relayUrl: 'https://a.example.com:7443/home-relay',
          remoteOrigin: 'https://b.example.com:7443',
        });
        expect(c2.status).toBe(400);
        expect(c2.json.error).toMatch(/CONFLICTING_RELAY_CONFIG/);

        const c3 = await postCfg({
          relayUrl: 'https://a.example.com:7443/path-a',
          relayPath: '/path-b',
        });
        expect(c3.status).toBe(400);
        expect(c3.json.error).toMatch(/CONFLICTING_RELAY_CONFIG/);

        // Matching relayUrl + remoteOrigin succeeds
        const m1 = await postCfg({
          relayUrl: 'https://final-persisted.example.com:8443/rel',
          remoteOrigin: 'https://final-persisted.example.com:8443',
        });
        expect(m1.status).toBe(200);
        expect(m1.json.config.relayURL).toBe('https://final-persisted.example.com:8443/rel');

        // Partial non-relay update preserves relayURL and other fields
        const p1 = await postCfg({ windowsProjectDir: 'D:\\updated-ws' });
        expect(p1.status).toBe(200);
        expect(p1.json.config.relayURL).toBe('https://final-persisted.example.com:8443/rel');
        expect(p1.json.config.windowsProjectDir).toBe('D:\\updated-ws');
        expect(p1.json.config.wslProjectDir).toBe('/mnt/d/updated-ws');
        expect(p1.json.config.caCertPath).toBe('D:\\certs\\custom-ca.crt');
      } finally {
        await launcher1.stop();
      }

      // 5. Verify persisted config survives launcher restart
      const persistedOnDisk = JSON.parse(readFileSync(configPath, 'utf8'));
      expect(persistedOnDisk.relayURL).toBe('https://final-persisted.example.com:8443/rel');
      expect(persistedOnDisk.windowsProjectDir).toBe('D:\\updated-ws');

      const launcher2 = await startLauncher({ configPath, webDir, port: freePort });
      try {
        const health = await (await fetch(`${launcher2.origin}/api/local/health`)).json();
        expect(health.ok).toBe(true);
        expect(health.remoteOrigin).toBe('https://final-persisted.example.com:8443');
        expect(health.publicRelayUrl).toBe('https://final-persisted.example.com:8443/rel');
      } finally {
        await launcher2.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('defaults runtimeMode to native windows, injects runtimeMode into __HAPPY_CONFIG__, and preserves it across config updates', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-launcher-winmode-'));
    try {
      const installDir = join(root, 'install');
      const webDir = join(installDir, 'web');
      const configPath = join(installDir, 'config.json');
      mkdirSync(webDir, { recursive: true });
      writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>');
      const freePort = await getFreePort();
      writeFileSync(configPath, JSON.stringify({
        version: 2,
        runtimeMode: 'windows',
        instanceName: 'win-native-test',
        port: freePort,
        remoteOrigin: 'https://relay.example.com:7100',
        relayPath: '/home-relay',
        controlPath: '/happy-control',
        relayURL: 'https://relay.example.com:7100/home-relay',
        windowsProjectDir: 'D:\\native-proj',
      }, null, 2) + '\n');

      const launcher = await startLauncher({ configPath, webDir, port: freePort });
      try {
        const health = await (await fetch(`${launcher.origin}/api/local/health`)).json();
        expect(health.ok).toBe(true);
        expect(health.runtimeMode).toBe('windows');
        expect(health.formalWebUrl).toBe('https://relay.example.com:7100/happy/');

        // Unconfigured root redirects to minimal local /setup
        const rootUnconfigured = await fetch(`${launcher.origin}/`, { redirect: 'manual' });
        expect(rootUnconfigured.status).toBe(302);
        expect(rootUnconfigured.headers.get('location')).toBe('/setup');

        // Deep link redirects to formal Happy Web and strips sensitive query params
        const deepLink = await fetch(`${launcher.origin}/session/abc123?tab=work&token=secret-tok&apiKey=sk-bad`, { redirect: 'manual' });
        expect(deepLink.status).toBe(302);
        expect(deepLink.headers.get('location')).toBe('https://relay.example.com:7100/happy/session/abc123?tab=work');

        // Open redirect attempts stay pinned to formal origin
        const openRedir = await fetch(`${launcher.origin}//evil.example/steal`, { redirect: 'manual' });
        expect(openRedir.status).toBe(302);
        expect(openRedir.headers.get('location')).toBe('https://relay.example.com:7100/happy/');

        // Cross-origin access to /api/local/* is strictly blocked (GET + POST + Sec-Fetch-Site)
        const crossGet = await fetch(`${launcher.origin}/api/local/status`, { headers: { Origin: 'https://evil.example' } });
        expect(crossGet.status).toBe(403);
        expect(crossGet.headers.get('access-control-allow-origin')).toBeNull();
        const crossSite = await fetch(`${launcher.origin}/api/local/health`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
        expect(crossSite.status).toBe(403);
        const crossPost = await fetch(`${launcher.origin}/api/local/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
          body: JSON.stringify({ windowsProjectDir: 'D:\\hacked' }),
        });
        expect(crossPost.status).toBe(403);

        // /setup serves minimal onboarding, /client-setup serves management console
        const onboardingHtml = await (await fetch(`${launcher.origin}/setup`)).text();
        expect(onboardingHtml).toContain('Happy 本机首次配置');
        expect(onboardingHtml).not.toContain('同时申请 Codex YOLO 全权限');
        expect(onboardingHtml).not.toMatch(/YOLO|client-setup|18765/);
        expect(onboardingHtml.match(/<section /g)).toHaveLength(1);
        expect(onboardingHtml).toContain('配对这台电脑');
        expect(onboardingHtml).toContain('<details id="advancedSite">');
        await exercisePairing(onboardingHtml, true);
        await exercisePairing(onboardingHtml, false);
        expect(onboardingHtml).toContain('value="D:\\native-proj"');
        expect(onboardingHtml).not.toContain('申请登记本机 Dot');
        expect(onboardingHtml).not.toContain('btnEnroll');
        expect(onboardingHtml).toContain('自动完成');

        const setupHtml = await (await fetch(`${launcher.origin}/client-setup`)).text();
        expect(setupHtml).toContain('Windows 原生');
        expect(setupHtml).toContain("workerAction('restart')");
        expect(setupHtml).toContain('repairAcl()');
        expect(setupHtml).toContain('普通本地会话无需此项');
        expect(setupHtml).not.toContain('允许 Codex YOLO 全权限');
        expect(setupHtml).not.toContain('更新权限登记（保留原身份与工作台）');
        expect(setupHtml).toContain('自动同步普通四档登记');

        const upd = await (await fetch(`${launcher.origin}/api/local/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
          body: JSON.stringify({ windowsProjectDir: 'D:\\native-proj-2', setupCompleted: true }),
        })).json();
        expect(upd.ok).toBe(true);
        expect(upd.config.runtimeMode).toBe('windows');
        expect(upd.config.windowsProjectDir).toBe('D:\\native-proj-2');

        // Clearing the field in an old form must not erase the user's chosen directory.
        const kept = await (await fetch(`${launcher.origin}/api/local/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
          body: JSON.stringify({ windowsProjectDir: '', skipProbe: true }),
        })).json();
        expect(kept.ok).toBe(true);
        expect(kept.config.windowsProjectDir).toBe('D:\\native-proj-2');

        // Activation requires local mutation headers and a real pairing.
        const crossActivate = await fetch(`${launcher.origin}/api/local/setup/activate`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}',
        });
        expect(crossActivate.status).toBe(403);
        const unpairedActivate = await fetch(`${launcher.origin}/api/local/setup/activate`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Origin: launcher.origin, 'X-Happy-Local': '1' }, body: '{}',
        });
        expect(await unpairedActivate.json()).toMatchObject({ ok: false, errorCode: 'SETUP_INCOMPLETE' });

        // Old installers could persist completion even after worker startup failed.
        const rootLocation = async () => (await fetch(launcher.origin, { redirect: 'manual' })).headers.get('location');
        expect(await rootLocation()).toBe('/setup');
        const incomplete = await fetch(launcher.origin + '/api/local/setup/complete', {
          method: 'POST', headers: { Origin: launcher.origin, 'X-Happy-Local': '1' },
        });
        expect(await incomplete.json()).toEqual({ ok: false, error: 'SETUP_INCOMPLETE' });
        writeFileSync(join(installDir, 'worker-status.json'), JSON.stringify({ paired: true, userID: 'local' }));
        const state = join(installDir, 'state');
        mkdirSync(join(state, 'happy'), { recursive: true });
        writeFileSync(join(state, 'owner.json'), JSON.stringify({ userID: 'local' }));
        expect(await rootLocation()).toBe('/setup');
        writeFileSync(join(state, 'happy', 'access.key'), JSON.stringify({ token: 'fixture' }));
        expect((await fetch(launcher.origin + '/client-setup')).redirected).toBe(false);

        // Configured root redirects directly to formal Happy Web
        const rootConfigured = await fetch(`${launcher.origin}/`, { redirect: 'manual' });
        expect(rootConfigured.status).toBe(302);
        expect(rootConfigured.headers.get('location')).toBe('https://relay.example.com:7100/happy/');
      } finally {
        await launcher.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('derives a legacy Windows project path from wslProjectDir when upgrading an old config', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-launcher-project-'));
    try {
      const installDir = join(root, 'install');
      const webDir = join(installDir, 'web');
      const configPath = join(installDir, 'config.json');
      mkdirSync(webDir, { recursive: true });
      writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>');
      const freePort = await getFreePort();
      writeFileSync(configPath, JSON.stringify({
        version: 2, runtimeMode: 'windows', instanceName: 'legacy-upgrade', port: freePort,
        remoteOrigin: 'https://relay.example.com:7100', relayPath: '/home-relay', controlPath: '/happy-control',
        relayURL: 'https://relay.example.com:7100/home-relay', formalWebUrl: 'https://relay.example.com:7100/happy/',
        wslProjectDir: '/mnt/d/legacy-workspace',
      }, null, 2) + '\n');
      const launcher = await startLauncher({ configPath, webDir, port: freePort });
      try {
        const status = await (await fetch(`${launcher.origin}/api/local/status`)).json();
        expect(status.config.windowsProjectDir).toBe('D:\\legacy-workspace');
        const html = await (await fetch(`${launcher.origin}/setup`)).text();
        expect(html).toContain('value="D:\\legacy-workspace"');
      } finally { await launcher.stop(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('retries transient Relay 502 once transparently, preserves persistent 502 failures, exposes probeError/ACL diagnosis, and distinguishes optional Control enrollment', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-launcher-probe-'));
    let relayHits = 0;
    let relayMode = 'transient502';
    const mockGateway = http.createServer((req, res) => {
      if (req.url === '/home-relay/health') {
        relayHits += 1;
        if (relayMode === 'transient502' && relayHits === 1) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end('Bad Gateway');
          return;
        }
        if (relayMode === 'persistent502') {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end('Bad Gateway');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url === '/happy-control/v1/compatibility') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { workerRegistrations: 1 } }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((r) => mockGateway.listen(0, '127.0.0.1', r));
    const gwPort = mockGateway.address().port;

    try {
      const installDir = join(root, 'install');
      const webDir = join(installDir, 'web');
      const runtimeDir = join(root, 'runtime');
      const configPath = join(installDir, 'config.json');
      mkdirSync(webDir, { recursive: true });
      mkdirSync(runtimeDir, { recursive: true });
      writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>');

      // Fake worker-bootstrap that simulates EPERM on probe when EPERM flag file exists
      const epermMarker = join(root, 'sim-eperm');
      writeFileSync(
        join(runtimeDir, 'worker-bootstrap.mjs'),
        [
          "import fs from 'node:fs';",
          `const marker = ${JSON.stringify(epermMarker)};`,
          "if (process.argv[2] === 'probe' && fs.existsSync(marker)) {",
          "  process.stderr.write('Error: STATE_ACL_EPERM:state\\\\credentials\\\\identity.json\\n');",
          "  process.exit(1);",
          "}",
          "if (process.argv[2] === 'stop-worker') { process.stdout.write('STOPPED\\n'); process.exit(0); }",
          "process.stdout.write('{}\\n');",
        ].join('\n'),
      );

      // Write a cached worker-status.json (paired, stopped)
      writeFileSync(join(installDir, 'worker-status.json'), JSON.stringify({
        paired: true,
        userID: 'u-test-1',
        machineID: 'm-test-1',
        workerProcess: { running: false, pid: null },
        aclStatus: { ok: true },
        enrollment: null,
      }, null, 2));

      const freePort = await getFreePort();
      writeFileSync(configPath, JSON.stringify({
        version: 2,
        runtimeMode: 'wsl2',
        instanceName: 'probe-test',
        port: freePort,
        remoteOrigin: `http://127.0.0.1:${gwPort}`,
        relayPath: '/home-relay',
        controlPath: '/happy-control',
        relayURL: `http://127.0.0.1:${gwPort}/home-relay`,
        wslDistro: '__local__',
        wslRuntimeDir: runtimeDir,
        wslStateDir: join(root, 'state'),
      }, null, 2) + '\n');

      const launcher = await startLauncher({ configPath, webDir, port: freePort });
      try {
        // 1. Health exposes installDir and pid
        const health = await (await fetch(`${launcher.origin}/api/local/health`)).json();
        expect(health.installDir).toBe(installDir);
        expect(typeof health.pid).toBe('number');

        const quiet = await (await fetch(launcher.origin + '/api/local/status?localOnly=1&probe=0')).json();
        expect(quiet.remoteProbe).toBeNull();
        expect(quiet.configured).toBe(false);
        expect(relayHits).toBe(0);

        // 2. Transient 502 recovers on retry and reports firstAttempt transparently
        const st1 = await (await fetch(`${launcher.origin}/api/local/status`)).json();
        expect(st1.remoteProbe.relay.ok).toBe(true);
        expect(st1.remoteProbe.relay.status).toBe(200);
        expect(st1.remoteProbe.relay.attempts).toBe(2);
        expect(st1.remoteProbe.relay.transientRecovered).toBe(true);
        expect(st1.remoteProbe.relay.firstAttempt.status).toBe(502);
        expect(st1.stateDiagnosis.code).toBe('paired_stopped');
        expect(st1.stateDiagnosis.controlEnrollment.optional).toBe(true);
        expect(st1.stateDiagnosis.controlEnrollment.requiredForLocalSessions).toBe(false);

        // 3. Persistent 502 is NOT hidden
        relayMode = 'persistent502';
        const st2 = await (await fetch(`${launcher.origin}/api/local/status`)).json();
        expect(st2.remoteProbe.relay.ok).toBe(false);
        expect(st2.remoteProbe.relay.status).toBe(502);
        expect(st2.remoteProbe.relay.attempts).toBe(2);
        expect(st2.remoteProbe.control.ok).toBe(true);
        expect(st2.remoteProbe.control.status).toBe(200);

        // 4. Probe EPERM is surfaced clearly (never silently swallowed to stale unpaired)
        relayMode = 'ok';
        writeFileSync(epermMarker, '1');
        const st3 = await (await fetch(`${launcher.origin}/api/local/status?probe=1`)).json();
        expect(st3.probeError).toBeTruthy();
        expect(st3.probeError.code).toBe('STATE_ACL_EPERM');
        expect(st3.stateDiagnosis.code).toBe('acl_error');

        // 5. An old stop file cannot block this launcher or the setup page.
        rmSync(epermMarker, { force: true });
        writeFileSync(join(installDir, 'launcher-state.json'), JSON.stringify({
          workerDesired: 'stopped',
          updatedAt: new Date().toISOString(),
          updatedBy: 'test',
        }));
        const st4 = await (await fetch(`${launcher.origin}/api/local/status?probe=1`)).json();
        expect(st4.probeError).toBeNull();
        expect(st4.launcherIntent.workerDesired).toBe('auto');
        expect(st4.stateDiagnosis.code).toBe('paired_stopped');

        // 6. GET /setup renders provider preset selector, retry button, zero innerHTML, and syntactically valid inline JS
        const setupRes = await fetch(`${launcher.origin}/setup`);
        expect(setupRes.status).toBe(200);
        const setupHtml = await setupRes.text();
        expect(setupHtml).toContain('id="apiPreset"');
        expect(setupHtml).toContain('id="btnRetryActivate"');
        expect(setupHtml).not.toContain('.innerHTML');
        const scriptMatch = setupHtml.match(/<script>([\s\S]*?)<\/script>/);
        expect(scriptMatch).toBeTruthy();
        expect(() => new Function(scriptMatch[1])).not.toThrow();
      } finally {
        await launcher.stop();
      }
    } finally {
      await new Promise((r) => mockGateway.close(r));
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('worker-bootstrap fail-closed Relay binding & codex-dots cleanup invariants', () => {
  it('includes codex-dots in FACTORY_RESET_STATE_ENTRIES and rebind-account, and enforces fail-closed ensurePairedRelayBinding', () => {
    const src = readFileSync(join(REPO_ROOT, 'deploy/win-client-worker/worker/worker-bootstrap.mjs'), 'utf8');
    expect(src).toMatch(/FACTORY_RESET_STATE_ENTRIES\s*=\s*\[[\s\S]*?'codex-dots'/);
    expect(src).toMatch(/'codex',\s*'codex-dots',\s*'claude-api'/);
    expect(src).toContain('RELAY_BINDING_MISMATCH');
    expect(src).toContain('ensurePairedRelayBinding(cfg, stateDir, happyHome, registration.userID, { allowBackfill: false })');
    // Ensure naive silent settings overwrite in watchLocalDot is gone
    expect(src).not.toContain('if (currentSettings.serverUrl !== relayURL)');
  });
});
