import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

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

        const indexHtml = await (await fetch(`${launcher.origin}/`)).text();
        expect(indexHtml).toContain('"runtimeMode":"windows"');

        const setupHtml = await (await fetch(`${launcher.origin}/client-setup`)).text();
        expect(setupHtml).toContain('Windows 原生');
        expect(setupHtml).toContain("workerAction('restart')");

        const upd = await (await fetch(`${launcher.origin}/api/local/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
          body: JSON.stringify({ windowsProjectDir: 'D:\\native-proj-2' }),
        })).json();
        expect(upd.ok).toBe(true);
        expect(upd.config.runtimeMode).toBe('windows');
        expect(upd.config.windowsProjectDir).toBe('D:\\native-proj-2');
      } finally {
        await launcher.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
