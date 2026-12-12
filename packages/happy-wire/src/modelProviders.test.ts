import { describe, expect, it } from 'vitest';
import {
    MODEL_PROVIDERS_MACHINE_RPC,
    MODEL_PROVIDER_PRESETS,
    describeProtocolCompatibility,
    describeProviderTestError,
    getCompatibleHarnessesForProtocol,
    getModelProviderPreset,
    isProtocolCompatibleWithHarness,
    maskApiKeyHint,
    modelProvidersRpcRequestSchema,
    projectHostedDotProviderConfig,
    sanitizeProviderErrorText,
    validateProviderBaseUrl,
    validateProviderModelId,
} from './modelProviders';

describe('modelProviders', () => {
    it('provides official DeepSeek presets for both Codex Responses and Claude Messages', () => {
        const dsCodex = getModelProviderPreset('deepseek-codex');
        expect(dsCodex).toBeDefined();
        expect(dsCodex?.protocol).toBe('openai-responses');
        expect(dsCodex?.defaultBaseUrl).toBe('https://api.deepseek.com');
        expect(dsCodex?.defaultModel).toBe('deepseek-flash');
        expect(dsCodex?.suggestedModels).toContain('deepseek-v4-pro');
        expect(dsCodex?.disableServerWebSearch).toBe(true);

        const dsClaude = getModelProviderPreset('deepseek-claude');
        expect(dsClaude).toBeDefined();
        expect(dsClaude?.protocol).toBe('anthropic-messages');
        expect(dsClaude?.defaultBaseUrl).toBe('https://api.deepseek.com/anthropic');
        expect(dsClaude?.headerStyle).toBe('bearer');
        expect(dsClaude?.defaultModel).toBe('deepseek-flash');

        expect(MODEL_PROVIDER_PRESETS.map(p => p.id)).toEqual([
            'deepseek-codex',
            'deepseek-claude',
            'openai',
            'anthropic',
            'custom',
        ]);
    });

    it('enforces real harness-to-protocol matching without silent fallback', () => {
        expect(getCompatibleHarnessesForProtocol('openai-responses')).toEqual(['codex']);
        expect(getCompatibleHarnessesForProtocol('anthropic-messages')).toEqual(['claude']);
        expect(getCompatibleHarnessesForProtocol('openai-chat')).toEqual([]);

        expect(isProtocolCompatibleWithHarness('openai-responses', 'codex')).toBe(true);
        expect(isProtocolCompatibleWithHarness('openai-responses', 'claude')).toBe(false);
        expect(isProtocolCompatibleWithHarness('anthropic-messages', 'claude')).toBe(true);
        expect(isProtocolCompatibleWithHarness('anthropic-messages', 'codex')).toBe(false);
        expect(isProtocolCompatibleWithHarness('openai-chat', 'codex')).toBe(false);
        expect(isProtocolCompatibleWithHarness('openai-chat', 'claude')).toBe(false);

        expect(describeProtocolCompatibility('openai-chat').compatibleHarnesses).toEqual([]);
    });

    it('validates Base URLs strictly and rejects unsafe hosts or endpoint suffixes', () => {
        expect(validateProviderBaseUrl('https://api.deepseek.com/', 'openai-responses')).toEqual({
            ok: true,
            normalizedUrl: 'https://api.deepseek.com',
            origin: 'https://api.deepseek.com',
        });
        expect(validateProviderBaseUrl('https://api.deepseek.com/anthropic/', 'anthropic-messages')).toEqual({
            ok: true,
            normalizedUrl: 'https://api.deepseek.com/anthropic',
            origin: 'https://api.deepseek.com',
        });
        expect(validateProviderBaseUrl('http://127.0.0.1:4000/v1', 'openai-responses').ok).toBe(true);
        expect(validateProviderBaseUrl('http://api.example.com/v1', 'openai-responses')).toMatchObject({
            ok: false,
            code: 'BASE_URL_HTTPS_REQUIRED',
        });
        expect(validateProviderBaseUrl('https://user:pass@api.deepseek.com', 'openai-responses')).toMatchObject({
            ok: false,
            code: 'BASE_URL_CREDENTIALS_FORBIDDEN',
        });
        expect(validateProviderBaseUrl('https://api.deepseek.com?key=1', 'openai-responses')).toMatchObject({
            ok: false,
            code: 'BASE_URL_QUERY_FORBIDDEN',
        });
        expect(validateProviderBaseUrl('http://169.254.169.254/latest', 'openai-responses')).toMatchObject({
            ok: false,
            code: 'BASE_URL_HOST_BLOCKED',
        });
        expect(validateProviderBaseUrl('https://api.deepseek.com/anthropic/v1/messages', 'anthropic-messages')).toMatchObject({
            ok: false,
            code: 'BASE_URL_CONTAINS_ENDPOINT_SUFFIX',
        });
        expect(validateProviderBaseUrl('https://api.openai.com/v1/responses', 'openai-responses')).toMatchObject({
            ok: false,
            code: 'BASE_URL_CONTAINS_ENDPOINT_SUFFIX',
        });
    });

    it('masks API keys and redacts secrets from error text', () => {
        expect(maskApiKeyHint('sk-1234567890abcdef')).toBe('sk-****cdef');
        expect(maskApiKeyHint('sk-ant-api03-abcdef1234')).toBe('sk-ant-****1234');
        expect(maskApiKeyHint('short')).toBe('****');
        expect(maskApiKeyHint('')).toBeUndefined();

        const redacted = sanitizeProviderErrorText('Authorization: Bearer sk-1234567890abcdef failed x-api-key=secretvalue123');
        expect(redacted).not.toContain('sk-1234567890abcdef');
        expect(redacted).not.toContain('secretvalue123');
    });

    it('validates model IDs for mobile/dispatch compatibility', () => {
        expect(validateProviderModelId('deepseek-flash')).toEqual({ ok: true, model: 'deepseek-flash' });
        expect(validateProviderModelId('deepseek/deepseek-flash').ok).toBe(false);
    });

    it('projects provider config to Hosted Dot strict schemas and blocks mismatches', () => {
        expect(projectHostedDotProviderConfig({
            id: 'deepseek-codex',
            name: 'DeepSeek Codex',
            protocol: 'openai-responses',
            baseUrl: 'https://api.deepseek.com/',
            headerStyle: 'bearer',
            defaultModel: 'deepseek-flash',
        }, 'codex')).toEqual({
            runner: 'codex',
            provider: 'deepseek-codex',
            providerConfig: {
                'model_providers.deepseek-codex.name': 'DeepSeek Codex',
                'model_providers.deepseek-codex.base_url': 'https://api.deepseek.com',
                'model_providers.deepseek-codex.wire_api': 'responses',
                'model_providers.deepseek-codex.env_key': 'OPENAI_API_KEY',
            },
            environment: ['OPENAI_API_KEY'],
            model: 'deepseek-flash',
        });

        expect(projectHostedDotProviderConfig({
            id: 'deepseek-claude',
            name: 'DeepSeek Claude',
            protocol: 'anthropic-messages',
            baseUrl: 'https://api.deepseek.com/anthropic',
            headerStyle: 'bearer',
            defaultModel: 'deepseek-flash',
        }, 'claude')).toEqual({
            runner: 'claude',
            provider: 'deepseek-claude',
            providerConfig: { base_url: 'https://api.deepseek.com/anthropic' },
            environment: ['ANTHROPIC_AUTH_TOKEN'],
            model: 'deepseek-flash',
        });

        expect(() => projectHostedDotProviderConfig({
            id: 'chat-only',
            name: 'Chat Only',
            protocol: 'openai-chat',
            baseUrl: 'https://api.example.com/v1',
            headerStyle: 'bearer',
            defaultModel: 'foo',
        }, 'codex')).toThrow('PROTOCOL_HARNESS_INCOMPATIBLE');
    });

    it('returns actionable Chinese messages for common provider test errors', () => {
        expect(describeProviderTestError('INSUFFICIENT_BALANCE_402')).toContain('402');
        expect(describeProviderTestError('ORIGIN_CHANGED_REQUIRES_API_KEY')).toContain('重新输入');
    });

    it('validates strict E2E machine RPC request shapes', () => {
        expect(MODEL_PROVIDERS_MACHINE_RPC).toBe('model-providers');
        expect(modelProvidersRpcRequestSchema.safeParse({ version: 1, action: 'list' }).success).toBe(true);
        expect(modelProvidersRpcRequestSchema.safeParse({
            version: 1,
            action: 'bind',
            harness: 'codex',
            profileId: 'deepseek-codex',
        }).success).toBe(true);
        expect(modelProvidersRpcRequestSchema.safeParse({
            version: 1,
            action: 'bind',
            harness: 'codex',
            profileId: null,
        }).success).toBe(true);
        expect(modelProvidersRpcRequestSchema.safeParse({
            version: 1,
            action: 'list',
            extra: 1,
        }).success).toBe(false);
    });
});
