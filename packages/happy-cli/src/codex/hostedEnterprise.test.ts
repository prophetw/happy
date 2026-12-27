import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { hostedEnterprise, responseCounts } from './hostedEnterprise';
import type { CodexHostedDotConfig } from './hostedDotState';

describe('enterprise hosted Responses', () => {
    it('counts only disjoint input and preserves unknown counts including missing cache writes', () => {
        const usage = { input_tokens: 100, output_tokens: 0, input_tokens_details: { cached_tokens: 20 } };
        expect(responseCounts(usage)).toEqual({ input: null, output: 0, cacheRead: 20, cacheWrite: null });
        expect(responseCounts({ ...usage, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 4 } }))
            .toEqual({ input: 76, output: 0, cacheRead: 20, cacheWrite: 4 });
        expect(responseCounts({ ...usage, input_tokens_details: { cached_tokens: 101, cache_write_tokens: 0 } }).input).toBeNull();
        expect(responseCounts({ output_tokens: -1 })).toEqual({ input: null, output: null, cacheRead: null, cacheWrite: null });
    });

    it('rechecks each request, blocks other models and keeps denied traffic away from the provider', async () => {
        const root = mkdtempSync(join(tmpdir(), 'enterprise-host-'));
        const key = 'TESTLOOP_ENTERPRISE_MODEL_FIXTURE';
        const file = join(root, 'authority.mjs');
        writeFileSync(file, `
            export async function authorizeEnterpriseRequest(root, request) {
                if (request.inputId !== 'permitted') throw Error('denied');
                return { credentialEnv: '${key}', record() {} };
            }
        `);
        const prefix = 'model_providers.fixture.';
        const cfg = { directory: join(root, 'hosted-dots', 'dot'), dotId: 'dot', sessionId: 'session',
            environment: [key], args: [], provider: 'fixture', model: 'approved', providerConfig: {
                [prefix + 'env_key']: key, [prefix + 'base_url']: 'https://fixture.invalid/v1',
                [prefix + 'requires_openai_auth']: false, [prefix + 'wire_api']: 'responses',
            },
        } as unknown as CodexHostedDotConfig;
        let input = 'permitted';
        const localFetch = fetch;
        const upstream = vi.fn(async () => new Response('data: {"type":"response.completed","response":{"model":"approved"}}\n\n',
            { headers: { 'content-type': 'text/event-stream' } }));
        vi.stubGlobal('fetch', upstream);
        vi.stubEnv(key, 'fixture-only');
        vi.stubEnv('HAPPY_ENTERPRISE_USAGE_MODULE', file);
        let bridge: Awaited<ReturnType<typeof hostedEnterprise>>;
        try {
            bridge = await hostedEnterprise(cfg, () => input);
            const { native, localKey } = bridge!;
            expect(JSON.stringify(native)).not.toContain('fixture-only');
            const post = async (model: string, token: string = localKey) => {
                const res = await localFetch(native.providerConfig[prefix + 'base_url'] + '/responses', {
                    method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ model, stream: true }),
                });
                await res.text();
                return res.status;
            };
            expect(await post('approved', 'wrong')).toBe(403);
            expect(await post('different')).toBe(403);
            expect(upstream).not.toHaveBeenCalled();
            expect(await post('approved')).toBe(200);
            input = 'revoked';
            expect(await post('approved')).toBe(403);
            expect(upstream).toHaveBeenCalledTimes(1);
        } finally {
            bridge?.close();
            vi.unstubAllEnvs();
            vi.unstubAllGlobals();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('keeps ordinary providers unchanged and never falls back on an incomplete enterprise route', async () => {
        vi.stubEnv('HAPPY_ENTERPRISE_USAGE_MODULE', undefined);
        try {
            const cfg = { provider: 'example', providerConfig: {}, environment: [], directory: '/tmp' } as unknown as CodexHostedDotConfig;
            const input = () => 'input';
            await expect(hostedEnterprise(cfg, input)).resolves.toBeUndefined();
            const key = 'TESTLOOP_ENTERPRISE_MODEL_SAMPLE';
            cfg.environment = [key];
            await expect(hostedEnterprise(cfg, input)).rejects.toThrow('enterprise_model_denied');
            cfg.providerConfig['model_providers.example.env_key'] = key;
            await expect(hostedEnterprise(cfg, input)).rejects.toThrow('enterprise_model_denied');
        } finally { vi.unstubAllEnvs(); }
    });
});
