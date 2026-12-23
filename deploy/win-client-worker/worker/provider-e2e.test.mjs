import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createAutomationControl } from '../../../packages/happy-cli/src/daemon/automationControl';
import { buildAutomationCatalog } from '../../../packages/happy-cli/src/daemon/automationOptions';
import {
  applyDynamicProviderRuntimeEnv,
  readDynamicProviderCatalogOverrides,
  readProviderRuntimeEnvFile,
} from '../../../packages/happy-cli/src/daemon/providerRuntimeEnv';

const REPO_ROOT = resolve(__dirname, '../../..');
const LAUNCHER_SCRIPT = join(REPO_ROOT, 'deploy/win-client-worker/launcher/server.mjs');
const WORKER_DIR = join(REPO_ROOT, 'deploy/win-client-worker/worker');

function startProtocolFixture() {
  const seenRequests = [];
  return new Promise((resolveServer) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        let bodyJson = null;
        try { bodyJson = bodyText ? JSON.parse(bodyText) : null; } catch {}
        seenRequests.push({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization || '',
          xApiKey: req.headers['x-api-key'] || '',
          body: bodyJson,
        });

        if (req.url === '/responses' || req.url === '/v1/responses') {
          const auth = req.headers.authorization || '';
          if (auth === 'Bearer sk-fixture-balance-402000') {
            res.writeHead(402, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Insufficient Balance' } }));
            return;
          }
          if (auth !== 'Bearer sk-fixture-codex-v1-1111' && auth !== 'Bearer sk-fixture-codex-v2-8899') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'resp_fixture_1',
            object: 'response',
            model: bodyJson?.model || 'deepseek-flash',
            output_text: `DEEPSEEK_RESPONSES_OK:${bodyJson?.model || 'unknown'}`,
            output: [{
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: `DEEPSEEK_RESPONSES_OK:${bodyJson?.model || 'unknown'}` }],
            }],
          }));
          return;
        }

        if (req.url === '/anthropic/v1/messages') {
          const auth = req.headers.authorization || '';
          if (auth !== 'Bearer sk-fixture-claude-ds-7766') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Invalid token' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'msg_fixture_1',
            type: 'message',
            role: 'assistant',
            model: bodyJson?.model || 'deepseek-flash',
            content: [{ type: 'text', text: `DEEPSEEK_ANTHROPIC_OK:${bodyJson?.model || 'unknown'}` }],
          }));
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Not Found' } }));
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveServer({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        seenRequests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function startLauncher({ configPath, webDir }) {
  return new Promise((resolveLauncher, rejectLauncher) => {
    const child = spawn(process.execPath, [LAUNCHER_SCRIPT, '--config', configPath, '--web-dir', webDir, '--port', '0'], {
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

describe('isolated Windows launcher + WSL2 runtime + Daemon dispatch E2E', () => {
  it('covers legacy migration, first-run DeepSeek setup, key rotation, error/protocol/origin guards, and real protocol-fixture dispatch + readback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'happy-provider-e2e-'));
    const installDir = join(root, 'install');
    const webDir = join(installDir, 'web');
    const stateDir = join(root, 'state');
    const projectDir = join(root, 'project');
    const runtimeDir = join(root, 'runtime');
    const receiptsDir = join(root, 'receipts');
    mkdirSync(webDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(stateDir, 0o700);
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(runtimeDir, 'node/bin'), { recursive: true });
    mkdirSync(join(installDir, 'scripts'), { recursive: true });

    // Minimal web index + symlinked node/scripts/bootstrap for __local__ Linux execution
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><head></head><body>Happy Web E2E</body></html>');
    const { symlinkSync } = await import('node:fs');
    symlinkSync(process.execPath, join(runtimeDir, 'node/bin/node'));
    symlinkSync(join(WORKER_DIR, 'worker-bootstrap.mjs'), join(runtimeDir, 'worker-bootstrap.mjs'));
    symlinkSync(join(WORKER_DIR, 'provider-runtime.mjs'), join(runtimeDir, 'provider-runtime.mjs'));
    symlinkSync(join(REPO_ROOT, 'deploy/win-client-worker/scripts/wsl-ops.sh'), join(installDir, 'scripts/wsl-ops.sh'));

    const fixture = await startProtocolFixture();
    const configPath = join(installDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      instanceName: 'e2e',
      port: 0,
      remoteOrigin: '',
      wslDistro: '__local__',
      wslRuntimeDir: runtimeDir,
      wslStateDir: stateDir,
      workerID: 'win-e2e-worker',
      workerName: 'E2E Worker',
      projectID: 'e2e-proj',
      windowsProjectDir: projectDir,
      wslProjectDir: projectDir,
      exportRegistrationPath: join(installDir, 'worker-registration.json'),
      exportStatusPath: join(installDir, 'worker-status.json'),
      exportEnrollmentPath: join(installDir, 'worker-enrollment.json'),
      model: 'gpt-6.1-sol',
    }, null, 2), { mode: 0o600 });

    // Seed legacy model.env.json to test automatic migration
    const legacyFile = join(stateDir, 'model.env.json');
    writeFileSync(legacyFile, JSON.stringify({
      OPENAI_API_KEY: 'sk-fixture-codex-v1-1111',
      model: 'gpt-6.1-sol',
      modelApiBase: fixture.baseUrl,
    }), { mode: 0o600 });
    chmodSync(legacyFile, 0o600);

    // Need launcher on an ephemeral port: pick free port first since server.mjs expects >= 1024
    const freePort = await new Promise((res) => {
      const s = http.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => res(p));
      });
    });
    const cfgObj = JSON.parse(readFileSync(configPath, 'utf8'));
    cfgObj.port = freePort;
    writeFileSync(configPath, JSON.stringify(cfgObj, null, 2), { mode: 0o600 });

    const launcher = await new Promise((resolveLauncher, rejectLauncher) => {
      const child = spawn(process.execPath, [LAUNCHER_SCRIPT, '--config', configPath, '--web-dir', webDir, '--port', String(freePort)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let err = '';
      const timer = setTimeout(() => { child.kill(); rejectLauncher(new Error(`timeout: ${err}`)); }, 10000);
      child.stdout.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/)) {
          if (line.includes('happy-win-launcher-ready')) {
            clearTimeout(timer);
            resolveLauncher({
              origin: `http://127.0.0.1:${freePort}`,
              stop: () => new Promise((r) => { child.once('exit', () => r()); child.kill('SIGTERM'); }),
            });
          }
        }
      });
      child.stderr.on('data', (c) => { err += c.toString('utf8'); });
    });

    try {
      // 1. Verify /client-setup HTML + injected config + legacy migration via GET /api/local/providers
      const setupHtml = await (await fetch(`${launcher.origin}/client-setup`)).text();
      expect(setupHtml).toContain('大模型供应商与凭证');
      expect(setupHtml).toContain('deepseek-codex');
      expect(setupHtml).not.toContain('sk-fixture-codex-v1-1111');

      const webRes = await fetch(`${launcher.origin}/`, { redirect: 'manual' });
      expect(webRes.status).toBe(302);
      expect(webRes.headers.get('location')).toBe('/setup');
      const setupOnboardingHtml = await (await fetch(`${launcher.origin}/setup`)).text();
      expect(setupOnboardingHtml).toContain('Happy 本机首次配置');

      const initial = await (await fetch(`${launcher.origin}/api/local/providers`)).json();
      expect(initial.ok).toBe(true);
      expect(initial.state.migratedFromLegacy).toBe(true);
      expect(initial.state.bindings.codex).toBe('legacy-codex');
      expect(initial.state.profiles[0].apiKeyHint).toBe('sk-****1111');
      expect(JSON.stringify(initial)).not.toContain('sk-fixture-codex-v1-1111');

      // 2. Test wrong key (401) & insufficient balance (402)
      const wrongKeyTest = await (await fetch(`${launcher.origin}/api/local/providers/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
        body: JSON.stringify({
          protocol: 'openai-responses',
          baseUrl: fixture.baseUrl,
          defaultModel: 'deepseek-flash',
          apiKey: 'sk-wrong-key-0000',
        }),
      })).json();
      expect(wrongKeyTest.ok).toBe(false);
      expect(wrongKeyTest.code).toBe('AUTH_FAILED_401');

      const lowBalTest = await (await fetch(`${launcher.origin}/api/local/providers/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
        body: JSON.stringify({
          protocol: 'openai-responses',
          baseUrl: fixture.baseUrl,
          defaultModel: 'deepseek-flash',
          apiKey: 'sk-fixture-balance-402000',
        }),
      })).json();
      expect(lowBalTest.ok).toBe(false);
      expect(lowBalTest.code).toBe('INSUFFICIENT_BALANCE_402');

      // 3. Save DeepSeek (Codex / OpenAI Responses) + DeepSeek (Claude / Anthropic Messages)
      const savedCodex = await (await fetch(`${launcher.origin}/api/local/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
        body: JSON.stringify({
          id: 'deepseek-codex',
          preset: 'deepseek-codex',
          name: 'DeepSeek (Codex)',
          protocol: 'openai-responses',
          baseUrl: fixture.baseUrl,
          defaultModel: 'deepseek-flash',
          models: ['deepseek-flash', 'deepseek-v4-pro'],
          disableServerWebSearch: true,
          apiKey: 'sk-fixture-codex-v1-1111',
          bindToHarness: 'codex',
        }),
      })).json();
      expect(savedCodex.ok).toBe(true);
      expect(savedCodex.state.bindings.codex).toBe('deepseek-codex');

      const savedClaude = await (await fetch(`${launcher.origin}/api/local/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
        body: JSON.stringify({
          id: 'deepseek-claude',
          preset: 'deepseek-claude',
          name: 'DeepSeek (Claude)',
          protocol: 'anthropic-messages',
          baseUrl: `${fixture.baseUrl}/anthropic`,
          headerStyle: 'bearer',
          defaultModel: 'deepseek-flash',
          models: ['deepseek-flash', 'deepseek-v4-pro'],
          apiKey: 'sk-fixture-claude-ds-7766',
          bindToHarness: 'claude',
        }),
      })).json();
      expect(savedClaude.ok).toBe(true);
      expect(savedClaude.state.bindings.claude).toBe('deepseek-claude');

      // 4. Reject protocol mismatch (openai-chat -> codex) & cross-origin key reuse
      const mismatchRes = await fetch(`${launcher.origin}/api/local/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
        body: JSON.stringify({
          preset: 'custom',
          name: 'Chat Only',
          protocol: 'openai-chat',
          baseUrl: fixture.baseUrl,
          defaultModel: 'deepseek-flash',
          apiKey: 'sk-fixture-codex-v1-1111',
          bindToHarness: 'codex',
        }),
      });
      expect(mismatchRes.status).toBe(400);

      const crossOriginTest = await (await fetch(`${launcher.origin}/api/local/providers/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
        body: JSON.stringify({
          profileId: 'deepseek-codex',
          protocol: 'openai-responses',
          baseUrl: 'https://different-host.example.com',
          defaultModel: 'deepseek-flash',
        }),
      })).json();
      expect(crossOriginTest.ok).toBe(false);
      expect(crossOriginTest.code).toBe('ORIGIN_CHANGED_REQUIRES_API_KEY');

      // 5. Rotate Codex key (sk-fixture-codex-v2-8899) without restarting anything
      const rotated = await (await fetch(`${launcher.origin}/api/local/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
        body: JSON.stringify({
          id: 'deepseek-codex',
          preset: 'deepseek-codex',
          name: 'DeepSeek (Codex)',
          protocol: 'openai-responses',
          baseUrl: fixture.baseUrl,
          defaultModel: 'deepseek-flash',
          models: ['deepseek-flash', 'deepseek-v4-pro'],
          disableServerWebSearch: true,
          apiKey: 'sk-fixture-codex-v2-8899',
          bindToHarness: 'codex',
        }),
      })).json();
      expect(rotated.ok).toBe(true);
      expect(rotated.profile.apiKeyHint).toBe('sk-****8899');

      // Ensure Windows config & exported status never leak raw keys
      expect(readFileSync(configPath, 'utf8')).not.toContain('sk-fixture-');
      expect(readFileSync(join(installDir, 'worker-status.json'), 'utf8')).not.toContain('sk-fixture-');

      // 6. Real isolated dispatch via createAutomationControl + dynamic runtime-env.json + real protocol readback!
      const runtimeEnvPath = join(stateDir, 'runtime-env.json');
      const daemonAmbientAtBoot = {
        PATH: process.env.PATH || '/usr/bin:/bin',
        OPENAI_API_KEY: 'sk-stale-boot-key-should-be-overridden',
        ANTHROPIC_API_KEY: 'sk-stale-anthropic-key-should-be-unset',
      };
      const dispatchResults = [];
      const control = createAutomationControl({
        directory: receiptsDir,
        options: async () => {
          const overrides = readDynamicProviderCatalogOverrides(runtimeEnvPath);
          const entries = buildAutomationCatalog(
            {
              host: 'e2e',
              platform: 'linux',
              happyCliVersion: '1.2.5',
              homeDir: root,
              happyHomeDir: root,
              happyLibDir: root,
              cliAvailability: { claude: true, codex: true, gemini: false, openclaw: false, detectedAt: Date.now() },
            },
            undefined,
            overrides,
          );
          return {
            defaultAgent: 'codex',
            catalog: entries.map((e) => ({
              agent: e.agent,
              models: e.models.map((m) => m.key),
              permissionModes: e.permissionModes.map((m) => m.key),
              efforts: e.efforts,
              defaultModel: e.defaultModel,
              defaultPermissionMode: e.defaultPermissionMode,
              defaultEffort: e.defaultEffort,
            })),
            policy: {
              version: 1,
              agents: [
                { agent: 'codex', modelSource: 'machine', models: ['gpt-6.1-sol'], permissionModes: ['default', 'read-only'] },
                { agent: 'claude', modelSource: 'machine', models: [], permissionModes: ['default', 'acceptEdits'] },
              ],
            },
          };
        },
        spawn: async (_directory, launch) => {
          // Exact same dynamic provider env injection used in daemon/run.ts
          const snapshot = readProviderRuntimeEnvFile(runtimeEnvPath);
          const { env } = applyDynamicProviderRuntimeEnv(launch.agent, daemonAmbientAtBoot, snapshot);
          if (launch.agent === 'codex') {
            const toml = readFileSync(join(env.CODEX_HOME, 'config.toml'), 'utf8');
            const baseMatch = toml.match(/base_url = "([^"]+)"/);
            const resp = await fetch(`${baseMatch[1]}/responses`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
              body: JSON.stringify({ model: launch.model, input: 'hello from codex dispatch' }),
            });
            const data = await resp.json();
            dispatchResults.push({ agent: 'codex', model: launch.model, status: resp.status, text: data.output_text });
            return { type: 'success', sessionId: 'sess-codex-e2e-1' };
          }
          if (launch.agent === 'claude') {
            expect(env.ANTHROPIC_API_KEY).toBeUndefined();
            const resp = await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'anthropic-version': '2023-06-01',
                Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`,
              },
              body: JSON.stringify({ model: launch.model, max_tokens: 16, messages: [{ role: 'user', content: 'hello from claude dispatch' }] }),
            });
            const data = await resp.json();
            dispatchResults.push({ agent: 'claude', model: launch.model, status: resp.status, text: data.content?.[0]?.text });
            return { type: 'success', sessionId: 'sess-claude-e2e-1' };
          }
          throw new Error(`Unexpected agent: ${launch.agent}`);
        },
        stop: () => true,
        observe: () => 'stopped',
      });

      const optsReply = await control({ version: 1, operation: 'options' });
      const codexOpt = optsReply.agents.find((c) => c.agent === 'codex');
      const claudeOpt = optsReply.agents.find((c) => c.agent === 'claude');
      expect(codexOpt.models).toContain('deepseek-flash');
      expect(codexOpt.defaultModel).toBe('deepseek-flash');
      expect(claudeOpt.models).toContain('deepseek-flash');
      expect(claudeOpt.defaultModel).toBe('deepseek-flash');

      // Real Codex dispatch with rotated key
      const codexCreate = await control({
        version: 1,
        operation: 'create',
        requestID: 'req-e2e-codex-deepseek-1',
        directory: projectDir,
        options: { agent: 'codex', model: 'deepseek-flash', permissionMode: 'default' },
      });
      expect(codexCreate.state).toBe('confirmed');
      expect(codexCreate.sessionID).toBe('sess-codex-e2e-1');

      // Real Claude Code (Anthropic Messages) dispatch
      const claudeCreate = await control({
        version: 1,
        operation: 'create',
        requestID: 'req-e2e-claude-deepseek-1',
        directory: projectDir,
        options: { agent: 'claude', model: 'deepseek-flash', permissionMode: 'default' },
      });
      expect(claudeCreate.state).toBe('confirmed');
      expect(claudeCreate.sessionID).toBe('sess-claude-e2e-1');

      // Read back persisted receipts via `operation: 'request'` and verify zero secret leak
      const codexReceipt = await control({ version: 1, operation: 'request', requestID: 'req-e2e-codex-deepseek-1' });
      expect(codexReceipt.state).toBe('confirmed');
      expect(codexReceipt.options?.model).toBe('deepseek-flash');
      const claudeReceipt = await control({ version: 1, operation: 'request', requestID: 'req-e2e-claude-deepseek-1' });
      expect(claudeReceipt.state).toBe('confirmed');
      expect(claudeReceipt.options?.model).toBe('deepseek-flash');

      // Verify real readback & rotated key used (NOT stale boot key!)
      expect(dispatchResults).toEqual([
        { agent: 'codex', model: 'deepseek-flash', status: 200, text: 'DEEPSEEK_RESPONSES_OK:deepseek-flash' },
        { agent: 'claude', model: 'deepseek-flash', status: 200, text: 'DEEPSEEK_ANTHROPIC_OK:deepseek-flash' },
      ]);
      const codexFixtureReq = fixture.seenRequests.find((r) => r.url === '/responses' && r.body?.input === 'hello from codex dispatch');
      expect(codexFixtureReq?.authorization).toBe('Bearer sk-fixture-codex-v2-8899');
      const claudeFixtureReq = fixture.seenRequests.find((r) => r.url === '/anthropic/v1/messages' && r.body?.messages?.[0]?.content === 'hello from claude dispatch');
      expect(claudeFixtureReq?.authorization).toBe('Bearer sk-fixture-claude-ds-7766');

      // Verify receipts contain ZERO secrets
      const receiptFiles = (await import('node:fs')).readdirSync(receiptsDir);
      for (const rf of receiptFiles) {
        expect(readFileSync(join(receiptsDir, rf), 'utf8')).not.toContain('sk-fixture-');
      }

      // 7. Switching Codex back to official_login clears OPENAI_API_KEY dynamically for subsequent sessions
      const unbind = await (await fetch(`${launcher.origin}/api/local/providers/bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: launcher.origin },
        body: JSON.stringify({ harness: 'codex', profileId: null }),
      })).json();
      expect(unbind.ok).toBe(true);
      const afterUnbindEnv = applyDynamicProviderRuntimeEnv(
        'codex',
        daemonAmbientAtBoot,
        readProviderRuntimeEnvFile(runtimeEnvPath),
      );
      expect(afterUnbindEnv.env.OPENAI_API_KEY).toBeUndefined();
      expect(afterUnbindEnv.env.CODEX_HOME).toBeUndefined();
    } finally {
      await launcher.stop();
      await fixture.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});
