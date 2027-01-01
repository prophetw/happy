import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { MODEL_PROVIDERS_MACHINE_RPC } from '@slopus/happy-wire';
import { RpcHandlerManager } from '../api/rpc/RpcHandlerManager';
import { decodeBase64, decrypt, encodeBase64, encrypt } from '../api/encryption';
import { createModelProvidersRpcHandler, selectByokOpusModel } from './modelProvidersHandler';
import { createAutomationControl } from './automationControl';
import { buildAutomationCatalog } from './automationOptions';
import {
    applyDynamicProviderRuntimeEnv,
    readDynamicProviderCatalogOverrides,
    readProviderRuntimeEnvFile,
} from './providerRuntimeEnv';

function startProtocolFixture() {
    const requests: Array<{ url: string; authorization: string; body: any }> = [];
    return new Promise<{ baseUrl: string; requests: typeof requests; close: () => Promise<void> }>((resolve) => {
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let body: any = null;
                try { body = raw ? JSON.parse(raw) : null; } catch {}
                requests.push({ url: req.url || '', authorization: String(req.headers.authorization || ''), body });

                if (req.url === '/redirect/responses' || req.url === '/redirect/v1/responses') {
                    res.writeHead(302, { Location: 'https://evil.example.com' });
                    res.end();
                    return;
                }
                if (req.url === '/responses' || req.url === '/v1/responses') {
                    const auth = req.headers.authorization || '';
                    if (auth === 'Bearer sk-rpc-balance-402000') {
                        res.writeHead(402, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: { message: 'Insufficient Balance' } }));
                        return;
                    }
                    if (auth !== 'Bearer sk-rpc-codex-v1-1111' && auth !== 'Bearer sk-rpc-codex-v2-9999') {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: { message: 'Invalid key' } }));
                        return;
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'resp_rpc_1',
                        object: 'response',
                        output_text: `RESPONSES_OK:${body?.model}:${auth.slice(-4)}`,
                        output: [],
                    }));
                    return;
                }
                if (req.url === '/anthropic/v1/messages') {
                    const auth = req.headers.authorization || '';
                    if (auth !== 'Bearer sk-rpc-claude-v1-5555') {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Invalid key' } }));
                        return;
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'msg_rpc_1',
                        type: 'message',
                        content: [{ type: 'text', text: `ANTHROPIC_OK:${body?.model}` }],
                    }));
                    return;
                }
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Not Found' } }));
            });
        });
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address() as { port: number };
            resolve({
                baseUrl: `http://127.0.0.1:${addr.port}`,
                requests,
                close: () => new Promise((r) => server.close(() => r())),
            });
        });
    });
}

describe('modelProvidersHandler over E2E-encrypted machineRPC', () => {
    it('enforces E2E encryption, unauthorized rejection, legacy migration, key rotation for new dispatches only, and zero secret leak', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-daemon-prov-rpc-'));
        const stateDir = join(root, 'model-providers');
        const receiptsDir = join(root, 'receipts');
        const projectDir = join(root, 'project');
        mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        chmodSync(stateDir, 0o700);
        mkdirSync(projectDir, { recursive: true });

        const fixture = await startProtocolFixture();
        const machineId = 'machine-e2e-01';
        const ownerKey = new Uint8Array(randomBytes(32));
        const attackerKey = new Uint8Array(randomBytes(32));

        // Seed legacy model.env.json to prove automatic migration
        const legacyFile = join(stateDir, 'model.env.json');
        writeFileSync(legacyFile, JSON.stringify({
            OPENAI_API_KEY: 'sk-rpc-codex-v1-1111',
            model: 'gpt-6.1-sol',
            modelApiBase: fixture.baseUrl,
        }), { mode: 0o600 });
        chmodSync(legacyFile, 0o600);

        const rpc = new RpcHandlerManager({
            scopePrefix: machineId,
            encryptionKey: ownerKey,
            encryptionVariant: 'dataKey',
        });
        let runningSessions = 1;
        const handler = createModelProvidersRpcHandler({
            stateDir,
            getRunningSessionCount: () => runningSessions,
        });
        rpc.registerHandler(MODEL_PROVIDERS_MACHINE_RPC, handler);

        const callEncrypted = async (key: Uint8Array, payload: unknown) => {
            const wireCiphertext = encodeBase64(encrypt(key, 'dataKey', payload));
            // Ciphertext on Relay wire MUST NEVER contain raw secret
            expect(wireCiphertext).not.toContain('sk-rpc-');
            const encryptedReply = await rpc.handleRequest({
                method: `${machineId}:${MODEL_PROVIDERS_MACHINE_RPC}`,
                params: wireCiphertext,
            });
            return {
                wireCiphertext,
                encryptedReply,
                decrypted: decrypt(key, 'dataKey', decodeBase64(encryptedReply)) as any,
            };
        };

        try {
            // 1. Unauthorized caller using wrong machine encryption key fails closed
            const unauthorized = await callEncrypted(attackerKey, { version: 1, action: 'list' });
            expect(unauthorized.decrypted).toBeNull();
            const ownerDecodedOfUnauth = decrypt(ownerKey, 'dataKey', decodeBase64(unauthorized.encryptedReply)) as any;
            expect(ownerDecodedOfUnauth).toMatchObject({ ok: false, error: 'INVALID_REQUEST' });

            // 2. Owner list migrates legacy model.env.json and never returns raw key
            const listed = await callEncrypted(ownerKey, { version: 1, action: 'list' });
            expect(listed.decrypted.ok).toBe(true);
            expect(listed.decrypted.state.migratedFromLegacy).toBe(true);
            expect(listed.decrypted.state.profiles[0].apiKeyHint).toBe('sk-****1111');
            expect(listed.decrypted.effectStatus.runningSessionCount).toBe(1);
            expect(JSON.stringify(listed.decrypted)).not.toContain('sk-rpc-codex-v1-1111');

            // 3. Connection test errors (401, 402, 302 redirect)
            const badKey = await callEncrypted(ownerKey, {
                version: 1,
                action: 'test',
                payload: { protocol: 'openai-responses', baseUrl: fixture.baseUrl, defaultModel: 'deepseek-flash', apiKey: 'sk-wrong-0000' },
            });
            expect(badKey.decrypted).toMatchObject({ ok: false, code: 'AUTH_FAILED_401' });

            const lowBal = await callEncrypted(ownerKey, {
                version: 1,
                action: 'test',
                payload: { protocol: 'openai-responses', baseUrl: fixture.baseUrl, defaultModel: 'deepseek-flash', apiKey: 'sk-rpc-balance-402000' },
            });
            expect(lowBal.decrypted).toMatchObject({ ok: false, code: 'INSUFFICIENT_BALANCE_402' });

            const redir = await callEncrypted(ownerKey, {
                version: 1,
                action: 'test',
                payload: { protocol: 'openai-responses', baseUrl: `${fixture.baseUrl}/redirect`, defaultModel: 'deepseek-flash', apiKey: 'sk-rpc-codex-v1-1111' },
            });
            expect(redir.decrypted).toMatchObject({ ok: false, code: 'REDIRECT_FORBIDDEN' });

            // 4. Save DeepSeek Codex (v1 key) & DeepSeek Claude (Anthropic Messages)
            const savedCodex = await callEncrypted(ownerKey, {
                version: 1,
                action: 'save',
                payload: {
                    id: 'deepseek-codex',
                    preset: 'deepseek-codex',
                    name: 'DeepSeek (Codex)',
                    protocol: 'openai-responses',
                    baseUrl: fixture.baseUrl,
                    defaultModel: 'deepseek-flash',
                    models: ['deepseek-flash', 'deepseek-v4-pro'],
                    disableServerWebSearch: true,
                    apiKey: 'sk-rpc-codex-v1-1111',
                    bindToHarness: 'codex',
                },
            });
            expect(savedCodex.decrypted.ok).toBe(true);
            expect(savedCodex.decrypted.state.bindings.codex).toBe('deepseek-codex');
            expect(statSync(join(stateDir, 'provider-secrets.json')).mode & 0o777).toBe(0o600);

            const savedClaude = await callEncrypted(ownerKey, {
                version: 1,
                action: 'save',
                payload: {
                    id: 'deepseek-claude',
                    preset: 'deepseek-claude',
                    name: 'DeepSeek (Claude)',
                    protocol: 'anthropic-messages',
                    baseUrl: `${fixture.baseUrl}/anthropic`,
                    headerStyle: 'bearer',
                    defaultModel: 'deepseek-flash',
                    models: ['deepseek-flash', 'deepseek-v4-pro'],
                    apiKey: 'sk-rpc-claude-v1-5555',
                    bindToHarness: 'claude',
                },
            });
            expect(savedClaude.decrypted.ok).toBe(true);

            // Protocol mismatch & origin change guard
            const mismatch = await callEncrypted(ownerKey, {
                version: 1,
                action: 'save',
                payload: {
                    preset: 'custom',
                    name: 'Chat Only',
                    protocol: 'openai-chat',
                    baseUrl: fixture.baseUrl,
                    defaultModel: 'deepseek-flash',
                    apiKey: 'sk-rpc-codex-v1-1111',
                    bindToHarness: 'codex',
                },
            });
            expect(mismatch.decrypted).toMatchObject({ ok: false, error: 'PROTOCOL_HARNESS_INCOMPATIBLE' });

            const crossOrigin = await callEncrypted(ownerKey, {
                version: 1,
                action: 'save',
                payload: {
                    id: 'deepseek-codex',
                    preset: 'custom',
                    name: 'Moved Host',
                    protocol: 'openai-responses',
                    baseUrl: 'https://other-host.example.com',
                    defaultModel: 'deepseek-flash',
                },
            });
            expect(crossOrigin.decrypted).toMatchObject({ ok: false, error: 'ORIGIN_CHANGED_REQUIRES_API_KEY' });

            // 5. Simulate an already-running session capturing v1 env BEFORE key rotation
            const runtimeEnvPath = join(stateDir, 'runtime-env.json');
            expect(readProviderRuntimeEnvFile(runtimeEnvPath)?.byAgent.codex).toMatchObject({
                baseUrl: fixture.baseUrl, providerName: 'DeepSeek (Codex)',
            });
            const bootAmbient = { PATH: '/usr/bin:/bin', OPENAI_API_KEY: 'sk-old-boot' };
            const inFlightEnv = applyDynamicProviderRuntimeEnv(
                'codex',
                bootAmbient,
                readProviderRuntimeEnvFile(runtimeEnvPath),
            ).env;
            expect(inFlightEnv.OPENAI_API_KEY).toBe('sk-rpc-codex-v1-1111');

            // 6. Rotate Codex Key to v2 via E2E-encrypted RPC
            const rotated = await callEncrypted(ownerKey, {
                version: 1,
                action: 'save',
                payload: {
                    id: 'deepseek-codex',
                    preset: 'deepseek-codex',
                    name: 'DeepSeek (Codex)',
                    protocol: 'openai-responses',
                    baseUrl: fixture.baseUrl,
                    defaultModel: 'deepseek-flash',
                    models: ['deepseek-flash', 'deepseek-v4-pro'],
                    disableServerWebSearch: true,
                    apiKey: 'sk-rpc-codex-v2-9999',
                    bindToHarness: 'codex',
                },
            });
            expect(rotated.decrypted.ok).toBe(true);
            expect(rotated.decrypted.profile.apiKeyHint).toBe('sk-****9999');

            // In-flight session env is completely untouched (keeps v1 key)
            expect(inFlightEnv.OPENAI_API_KEY).toBe('sk-rpc-codex-v1-1111');

            // 7. New dispatch via createAutomationControl picks up rotated v2 key & DeepSeek models immediately!
            const outputs: string[] = [];
            const control = createAutomationControl({
                directory: receiptsDir,
                options: async () => {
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
                        readDynamicProviderCatalogOverrides(runtimeEnvPath),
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
                                { agent: 'codex', modelSource: 'machine', models: ['gpt-6.1-sol'], permissionModes: ['default'] },
                                { agent: 'claude', modelSource: 'machine', models: [], permissionModes: ['default'] },
                            ],
                        },
                    };
                },
                spawn: async (_dir, launch) => {
                    const { env } = applyDynamicProviderRuntimeEnv(
                        launch.agent,
                        bootAmbient,
                        readProviderRuntimeEnvFile(runtimeEnvPath),
                    );
                    if (launch.agent === 'codex') {
                        const toml = readFileSync(join(env.CODEX_HOME!, 'config.toml'), 'utf8');
                        const base = toml.match(/base_url = "([^"]+)"/)![1];
                        const r = await fetch(`${base}/v1/responses`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
                            body: JSON.stringify({ model: launch.model, input: 'new dispatch' }),
                        });
                        const data = await r.json() as any;
                        outputs.push(data.output_text);
                        return { type: 'success', sessionId: 'sess-rpc-codex-1' };
                    }
                    const r = await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'anthropic-version': '2023-06-01',
                            Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`,
                        },
                        body: JSON.stringify({ model: launch.model, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
                    });
                    const data = await r.json() as any;
                    outputs.push(data.content[0].text);
                    return { type: 'success', sessionId: 'sess-rpc-claude-1' };
                },
                stop: () => true,
                observe: () => 'stopped',
            });

            const createCodex = await control({
                version: 1,
                operation: 'create',
                requestID: 'req-rpc-codex-1',
                directory: projectDir,
                options: { agent: 'codex', model: 'deepseek-flash', permissionMode: 'default' },
            }) as any;
            expect(createCodex.state).toBe('confirmed');

            const createClaude = await control({
                version: 1,
                operation: 'create',
                requestID: 'req-rpc-claude-1',
                directory: projectDir,
                options: { agent: 'claude', model: 'deepseek-flash', permissionMode: 'default' },
            }) as any;
            expect(createClaude.state).toBe('confirmed');

            // Verify rotated key (9999) was used for new Codex dispatch and Claude Anthropic Messages worked!
            expect(outputs).toEqual([
                'RESPONSES_OK:deepseek-flash:9999',
                'ANTHROPIC_OK:deepseek-flash',
            ]);
            // Read back receipts and verify zero secrets
            const receipt = await control({ version: 1, operation: 'request', requestID: 'req-rpc-codex-1' }) as any;
            expect(receipt.state).toBe('confirmed');
            expect(JSON.stringify(receipt)).not.toContain('sk-rpc-');
        } finally {
            await fixture.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('selectByokOpusModel never mis-selects substring traps like proxy/prompt/prototype/approve', () => {
        expect(selectByokOpusModel(['proxy-fast', 'prompt-mini', 'prototype-v1', 'approve-chat', 'prometheus-small'], 'default-chat'))
            .toBe('default-chat');
        expect(selectByokOpusModel(['proxy-fast', 'deepseek-v4-pro', 'claude-opus-4-1'], 'deepseek-flash'))
            .toBe('claude-opus-4-1');
        expect(selectByokOpusModel(['deepseek-flash', 'deepseek-v4-pro'], 'deepseek-flash'))
            .toBe('deepseek-v4-pro');
        expect(selectByokOpusModel(['my-PRO-model'], 'fallback-model'))
            .toBe('my-PRO-model');
    });
});
