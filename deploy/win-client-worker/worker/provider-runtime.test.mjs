import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import {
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
} from './provider-runtime.mjs';

it('exposes all five Codex modes by default while preserving model limits and narrowed policies', () => {
  const original = { agentSource: 'machine', agents: [] };
  const initial = codexEnrollmentPolicy(original);
  expect(initial.agents[0].permissionModes).toEqual(['default', 'read-only', 'auto', 'safe-yolo', 'yolo']);
  expect(original.agents).toEqual([]);

  const legacy = {
    agentSource: 'machine',
    agents: [{ agent: 'codex', models: ['selected'], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo'] }],
  };
  expect(isLegacyCodexDefaultPolicy(legacy)).toBe(true);
  expect(upgradeLegacyCodexPolicy(legacy)).toEqual({
    agentSource: 'machine',
    agents: [{ agent: 'codex', models: ['selected'], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo', 'yolo'] }],
  });
  expect(codexEnrollmentPolicy(legacy).agents[0]).toEqual({
    agent: 'codex', models: ['selected'], permissionModes: ['default', 'read-only', 'auto', 'safe-yolo', 'yolo'],
  });

  const narrowed = {
    agentSource: 'machine',
    agents: [{ agent: 'codex', models: [], modelSource: 'machine', permissionModes: ['default', 'read-only'] }],
  };
  expect(isLegacyCodexDefaultPolicy(narrowed)).toBe(false);
  expect(upgradeLegacyCodexPolicy(narrowed)).toBeNull();
  expect(codexEnrollmentPolicy(narrowed).agents[0].permissionModes).toEqual(['default', 'read-only']);
});

it('keeps Claude and Codex consents independent across signed proposals', () => {
  const original = { agentSource: 'machine', agents: [] };
  const allowed = codexEnrollmentPolicy(original, true, true);
  expect(allowed.agents[0].permissionModes).toEqual(['default', 'read-only', 'auto', 'safe-yolo', 'yolo']);
  expect(allowed.agents[1].permissionModes).toEqual(['default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions']);
  expect(codexEnrollmentPolicy(allowed).agents[1].permissionModes).toEqual(['default']);
  expect(codexEnrollmentPolicy(original, false, true).agents[1].permissionModes).toEqual(['default', 'bypassPermissions']);
  expect(codexEnrollmentPolicy(original).agents.find(a => a.agent === 'claude')).toBeUndefined();
  const fixed = { ...original, agentSource: 'explicit' };
  expect(codexEnrollmentPolicy(fixed, true, true)).toBe(fixed);
  expect(isLegacyCodexDefaultPolicy(fixed)).toBe(false);
});

function startFixtureServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('provider-runtime.mjs', () => {
  it('migrates legacy model.env.json into 0600 providers.json + provider-secrets.json without exposing raw key', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'happy-win-prov-mig-'));
    try {
      const legacyPath = join(stateDir, 'model.env.json');
      writeFileSync(legacyPath, JSON.stringify({
        OPENAI_API_KEY: 'sk-legacy-secret-9988',
        model: 'gpt-6.1-sol',
        modelApiBase: 'https://api.deepseek.com',
      }), { mode: 0o600 });
      chmodSync(legacyPath, 0o600);

      const state = await loadProvidersState(stateDir, { model: 'gpt-6.1-sol' });
      expect(state.migratedFromLegacy).toBe(true);
      expect(state.bindings.codex).toBe('deepseek-codex');
      expect(state.profiles).toHaveLength(1);
      expect(state.profiles[0].hasApiKey).toBe(true);
      expect(state.profiles[0].apiKeyHint).toBe('sk-****9988');
      expect(JSON.stringify(state)).not.toContain('sk-legacy-secret-9988');

      const providersMode = statSync(join(stateDir, 'providers.json')).mode & 0o777;
      const secretsMode = statSync(join(stateDir, 'provider-secrets.json')).mode & 0o777;
      const runtimeMode = statSync(runtimeEnvFilePath(stateDir)).mode & 0o777;
      expect(providersMode).toBe(0o600);
      expect(secretsMode).toBe(0o600);
      expect(runtimeMode).toBe(0o600);

      const toml = readFileSync(join(stateDir, 'codex', 'config.toml'), 'utf8');
      expect(toml).toContain('wire_api = "responses"');
      expect(toml).toContain('web_search = "disabled"');
      expect(toml).toContain('https://api.deepseek.com');
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('supports DeepSeek Codex + DeepSeek Claude, key replacement, origin guard, protocol mismatch, and official_login cleanup', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'happy-win-prov-crud-'));
    try {
      // 1. Save DeepSeek Codex preset with just key
      const savedCodex = await saveProviderProfile(stateDir, {}, {
        preset: 'deepseek-codex',
        protocol: 'openai-responses',
        baseUrl: 'https://api.deepseek.com',
        name: 'DeepSeek Codex',
        defaultModel: 'deepseek-flash',
        models: ['deepseek-flash', 'deepseek-v4-pro'],
        apiKey: 'sk-deepseek-first-1111',
        bindToHarness: 'codex',
      });
      expect(savedCodex.state.bindings.codex).toBe('deepseek-codex');
      expect(savedCodex.runtimeEnv.byAgent.codex).toMatchObject({
        authMode: 'api_key', baseUrl: 'https://api.deepseek.com', providerName: 'DeepSeek Codex',
      });
      expect(savedCodex.runtimeEnv.byAgent.codex.models).toEqual(['deepseek-flash', 'deepseek-v4-pro']);

      // 2. Changing origin without providing a new key MUST be rejected
      await expect(saveProviderProfile(stateDir, {}, {
        id: 'deepseek-codex',
        preset: 'custom',
        protocol: 'openai-responses',
        baseUrl: 'https://evil.example.com',
        name: 'Hijacked',
        defaultModel: 'deepseek-flash',
      })).rejects.toThrow('ORIGIN_CHANGED_REQUIRES_API_KEY');

      // 3. Replacing API key updates secret & hint cleanly
      const rotated = await saveProviderProfile(stateDir, {}, {
        id: 'deepseek-codex',
        preset: 'deepseek-codex',
        protocol: 'openai-responses',
        baseUrl: 'https://api.deepseek.com',
        name: 'DeepSeek Codex',
        defaultModel: 'deepseek-v4-pro',
        models: ['deepseek-v4-pro', 'deepseek-flash'],
        apiKey: 'sk-deepseek-rotated-2222',
      });
      expect(rotated.profile.apiKeyHint).toBe('sk-****2222');
      expect(rotated.runtimeEnv.byAgent.codex.set.OPENAI_API_KEY).toBe('sk-deepseek-rotated-2222');
      expect(rotated.runtimeEnv.byAgent.codex.defaultModel).toBe('deepseek-v4-pro');

      // 4. Save DeepSeek Claude preset (Anthropic Messages)
      const savedClaude = await saveProviderProfile(stateDir, {}, {
        preset: 'deepseek-claude',
        protocol: 'anthropic-messages',
        baseUrl: 'https://api.deepseek.com/anthropic',
        name: 'DeepSeek Claude',
        defaultModel: 'deepseek-flash',
        models: ['deepseek-flash', 'deepseek-v4-pro'],
        apiKey: 'sk-deepseek-claude-3333',
        bindToHarness: 'claude',
      });
      expect(savedClaude.state.bindings.claude).toBe('deepseek-claude');
      expect(savedClaude.runtimeEnv.byAgent.claude.set.ANTHROPIC_BASE_URL).toBe('https://api.deepseek.com/anthropic');
      expect(savedClaude.runtimeEnv.byAgent.claude.set.ANTHROPIC_AUTH_TOKEN).toBe('sk-deepseek-claude-3333');
      expect(savedClaude.runtimeEnv.byAgent.claude.unset).toContain('ANTHROPIC_API_KEY');

      // 5. Protocol mismatch (openai-chat -> codex or anthropic-messages -> codex) MUST fail
      await expect(saveProviderProfile(stateDir, {}, {
        preset: 'custom',
        protocol: 'openai-chat',
        baseUrl: 'https://chat-only.example.com/v1',
        name: 'Chat Only',
        defaultModel: 'gpt-4o-mini',
        apiKey: 'sk-chat-only-4444',
        bindToHarness: 'codex',
      })).rejects.toThrow('PROTOCOL_HARNESS_INCOMPATIBLE');
      await expect(bindHarnessProvider(stateDir, {}, {
        harness: 'codex',
        profileId: 'deepseek-claude',
      })).rejects.toThrow('PROTOCOL_HARNESS_INCOMPATIBLE');

      // 6. Switching codex back to official_login explicitly unsets OPENAI_API_KEY and CODEX_HOME
      const switched = await bindHarnessProvider(stateDir, {}, { harness: 'codex', profileId: null });
      expect(switched.state.bindings.codex).toBeNull();
      expect(switched.runtimeEnv.byAgent.codex.authMode).toBe('official_login');
      expect(switched.runtimeEnv.byAgent.codex.unset).toEqual(['OPENAI_API_KEY', 'CODEX_HOME']);

      // 7. Deleting Claude profile removes secret and clears binding
      const deleted = await deleteProviderProfile(stateDir, {}, 'deepseek-claude');
      expect(deleted.state.bindings.claude).toBeNull();
      expect(deleted.state.profiles.find((p) => p.id === 'deepseek-claude')).toBeUndefined();
      expect(deleted.runtimeEnv.byAgent.claude.authMode).toBe('official_login');
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('tests real HTTP protocol fixtures and blocks wrong keys, 402, protocol mismatch, redirects, and cross-origin stored keys', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'happy-win-prov-test-'));
    const requests = [];
    const fixture = await startFixtureServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push({ url: req.url, headers: req.headers, body });
        if (req.url === '/redirect/responses' || req.url === '/redirect/v1/responses') {
          res.writeHead(302, { Location: 'https://evil.example.com/steal' });
          res.end();
          return;
        }
        if (req.url === '/html/responses' || req.url === '/html/v1/responses') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>Login Page</html>');
          return;
        }
        if (req.url === '/only-v1/v1/responses') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'resp_v1', object: 'response', output: [] }));
          return;
        }
        if (req.url === '/anthropic/v1/messages') {
          if (req.headers.authorization !== 'Bearer sk-good-claude-key-0001') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'msg_1', type: 'message', content: [{ type: 'text', text: 'pong' }] }));
          return;
        }
        if (req.url === '/schema-fallback/responses') {
          const parsedBody = JSON.parse(body || '{}');
          if (parsedBody?.text?.format?.type === 'json_schema') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'text.format.type json_schema is not supported' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'resp_sf', object: 'response', output: [] }));
          return;
        }
        if (req.url === '/reject-reasoning/responses') {
          const parsedBody = JSON.parse(body || '{}');
          if (parsedBody?.reasoning) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Unknown parameter: reasoning' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'resp_rr', object: 'response', output: [] }));
          return;
        }
        if (req.url === '/responses' || req.url === '/v1/responses') {
          if (req.headers.authorization === 'Bearer sk-empty-balance-0002') {
            res.writeHead(402, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Insufficient Balance' } }));
            return;
          }
          if (req.headers.authorization !== 'Bearer sk-good-codex-key-0001') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
            return;
          }
          const parsedBody = JSON.parse(body || '{}');
          if (parsedBody?.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_sse","status":"completed"}}\n\n');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'resp_1', object: 'response', output: [] }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Not Found' } }));
      });
    });

    try {
      // Valid OpenAI Responses (matches Codex 0.173.0 appending /responses directly to base_url)
      const okResp = await testProviderConnection(stateDir, {}, {
        protocol: 'openai-responses',
        baseUrl: fixture.baseUrl,
        defaultModel: 'deepseek-flash',
        preset: 'deepseek-codex',
        apiKey: 'sk-good-codex-key-0001',
        checkCodexCompat: true,
      });
      expect(okResp.ok).toBe(true);
      expect(okResp.endpointTested).toBe(`${fixture.baseUrl}/responses`);
      expect(okResp.codexSchemaSupported).toBe(true);
      expect(okResp.compatibleHarnesses).toEqual(['codex']);

      // Valid OpenAI Responses with /v1 base
      const okRespV1 = await testProviderConnection(stateDir, {}, {
        protocol: 'openai-responses',
        baseUrl: `${fixture.baseUrl}/v1`,
        defaultModel: 'gpt-6.1-sol',
        apiKey: 'sk-good-codex-key-0001',
      });
      expect(okRespV1.ok).toBe(true);
      expect(okRespV1.endpointTested).toBe(`${fixture.baseUrl}/v1/responses`);

      // Server serving only /v1/responses fails cleanly when base omits /v1
      const onlyV1 = await testProviderConnection(stateDir, {}, {
        protocol: 'openai-responses',
        baseUrl: `${fixture.baseUrl}/only-v1`,
        defaultModel: 'deepseek-flash',
        apiKey: 'sk-good-codex-key-0001',
      });
      expect(onlyV1.ok).toBe(false);
      expect(onlyV1.code).toBe('ENDPOINT_MISMATCH_404');
      expect(onlyV1.message).toMatch(/\/responses/);

      // Schema unsupported triggers warning instead of false failure
      const sf = await testProviderConnection(stateDir, {}, {
        protocol: 'openai-responses',
        baseUrl: `${fixture.baseUrl}/schema-fallback`,
        defaultModel: 'deepseek-flash',
        preset: 'deepseek-codex',
        apiKey: 'sk-good-codex-key-0001',
        checkCodexCompat: true,
      });
      expect(sf.ok).toBe(true);
      expect(sf.codexSchemaSupported).toBe(false);
      expect(sf.warnings).toContain('SCHEMA_FALLBACK_MODE');

      // Reasoning unsupported fails compat probe instead of ping-pass-chat-fail
      const rr = await testProviderConnection(stateDir, {}, {
        protocol: 'openai-responses',
        baseUrl: `${fixture.baseUrl}/reject-reasoning`,
        defaultModel: 'deepseek-flash',
        preset: 'deepseek-codex',
        apiKey: 'sk-good-codex-key-0001',
        checkCodexCompat: true,
      });
      expect(rr.ok).toBe(false);
      expect(rr.code).toBe('INVALID_MODEL_400');

      // Valid Anthropic Messages
      const okAnthropic = await testProviderConnection(stateDir, {}, {
        protocol: 'anthropic-messages',
        baseUrl: `${fixture.baseUrl}/anthropic`,
        headerStyle: 'bearer',
        defaultModel: 'deepseek-flash',
        apiKey: 'sk-good-claude-key-0001',
      });
      expect(okAnthropic.ok).toBe(true);
      expect(okAnthropic.compatibleHarnesses).toEqual(['claude']);

      // Wrong key -> 401
      const badKey = await testProviderConnection(stateDir, {}, {
        protocol: 'openai-responses',
        baseUrl: fixture.baseUrl,
        defaultModel: 'deepseek-flash',
        apiKey: 'sk-wrong-key-9999',
      });
      expect(badKey.ok).toBe(false);
      expect(badKey.code).toBe('AUTH_FAILED_401');

      // DeepSeek 402 Insufficient Balance
      const lowBal = await testProviderConnection(stateDir, {}, {
        protocol: 'openai-responses',
        baseUrl: fixture.baseUrl,
        defaultModel: 'deepseek-flash',
        apiKey: 'sk-empty-balance-0002',
      });
      expect(lowBal.ok).toBe(false);
      expect(lowBal.code).toBe('INSUFFICIENT_BALANCE_402');

      // Redirect refused
      const redir = await testProviderConnection(stateDir, {}, {
        protocol: 'openai-responses',
        baseUrl: `${fixture.baseUrl}/redirect`,
        defaultModel: 'deepseek-flash',
        apiKey: 'sk-good-codex-key-0001',
      });
      expect(redir.ok).toBe(false);
      expect(redir.code).toBe('REDIRECT_FORBIDDEN');

      // HTML 200 rejected as PROTOCOL_RESPONSE_MISMATCH
      const htmlResp = await testProviderConnection(stateDir, {}, {
        protocol: 'openai-responses',
        baseUrl: `${fixture.baseUrl}/html`,
        defaultModel: 'deepseek-flash',
        apiKey: 'sk-good-codex-key-0001',
      });
      expect(htmlResp.ok).toBe(false);
      expect(htmlResp.code).toBe('PROTOCOL_RESPONSE_MISMATCH');

      // Stored key cannot be sent to a different origin during test
      await saveProviderProfile(stateDir, {}, {
        id: 'saved-codex',
        preset: 'custom',
        protocol: 'openai-responses',
        baseUrl: fixture.baseUrl,
        name: 'Saved',
        defaultModel: 'deepseek-flash',
        apiKey: 'sk-good-codex-key-0001',
      });
      const crossOrigin = await testProviderConnection(stateDir, {}, {
        profileId: 'saved-codex',
        protocol: 'openai-responses',
        baseUrl: 'https://other-host.example.com',
        defaultModel: 'deepseek-flash',
      });
      expect(crossOrigin.ok).toBe(false);
      expect(crossOrigin.code).toBe('ORIGIN_CHANGED_REQUIRES_API_KEY');
    } finally {
      await fixture.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('projects real non-secret model catalogs for DeepSeek and custom providers and clears stale models on change', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'happy-dot-catalog-'));
    const dotRoot = join(stateDir, 'dots', 'demo');
    try {
      await saveProviderProfile(stateDir, {}, {
        id: 'deepseek-codex',
        name: 'DeepSeek (Codex)',
        preset: 'deepseek-codex',
        protocol: 'openai-responses',
        baseUrl: 'https://api.deepseek.com',
        headerStyle: 'bearer',
        defaultModel: 'deepseek-flash',
        models: ['deepseek-flash', 'deepseek-v4-pro'],
        apiKey: 'sk-never-leak-into-catalog-999999',
        bindToHarness: 'codex',
      });
      const ds = syncLocalDotModelCatalog(stateDir, dotRoot);
      expect(ds).toEqual([
        { code: 'deepseek-flash', value: 'deepseek-flash', thinkingLevels: ['low', 'high', 'max'], defaultThinkingLevel: 'high', isDefault: true },
        { code: 'deepseek-v4-pro', value: 'deepseek-v4-pro', thinkingLevels: ['low', 'high', 'max'], defaultThinkingLevel: 'high' },
      ]);
      const raw = readFileSync(join(dotRoot, 'hosted-models.json'), 'utf8');
      expect(raw).not.toContain('sk-never-leak-into-catalog-999999');

      await saveProviderProfile(stateDir, {}, {
        id: 'custom-gw',
        name: 'Custom GW',
        preset: 'custom',
        protocol: 'openai-responses',
        baseUrl: 'https://gw.example.com/v1',
        headerStyle: 'bearer',
        defaultModel: 'my-custom-1',
        models: ['my-custom-1', 'my-custom-2'],
        apiKey: 'sk-custom-never-leak-888888',
        bindToHarness: 'codex',
      });
      const native = JSON.parse(readFileSync(join(stateDir, 'codex', 'models.json'), 'utf8'));
      expect(native.models[0].supported_reasoning_levels.map(level => level.effort)).toEqual(['none']);
      const custom = buildLocalDotModelCatalog(stateDir);
      expect(custom).toEqual([
        { code: 'my-custom-1', value: 'my-custom-1', thinkingLevels: ['none'], defaultThinkingLevel: 'none', isDefault: true },
        { code: 'my-custom-2', value: 'my-custom-2', thinkingLevels: ['none'], defaultThinkingLevel: 'none' },
      ]);
      const synced = syncLocalDotModelCatalog(stateDir, dotRoot);
      expect(synced.map((m) => m.code)).toEqual(['my-custom-1', 'my-custom-2']);
      expect(readFileSync(join(dotRoot, 'hosted-models.json'), 'utf8')).not.toContain('deepseek-flash');
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
