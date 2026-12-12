import { afterEach, describe, expect, it, vi } from 'vitest';

const machineRPCMock = vi.fn();

vi.mock('react-native-mmkv', () => ({
    MMKV: class {
        getString() { return undefined; }
        getBoolean() { return undefined; }
        set() {}
        delete() {}
    },
}));

vi.mock('./apiSocket', () => ({
    apiSocket: {
        machineRPC: (...args: unknown[]) => machineRPCMock(...args),
    },
}));

import {
    MODEL_PROVIDER_PRESETS,
    MODEL_PROVIDERS_MACHINE_RPC,
    bindProviderForTarget,
    canUseLocalProvidersApi,
    deleteProviderForTarget,
    describeProtocolCompatibility,
    fetchProvidersForTarget,
    parseModelListInput,
    saveProviderForTarget,
    testProviderForTarget,
    validateProviderBaseUrl,
} from './modelProviders';

describe('happy-app sync/modelProviders', () => {
    afterEach(() => {
        machineRPCMock.mockReset();
        delete (globalThis as any).window;
        delete (globalThis as any).document;
        delete (globalThis as any).__HAPPY_CONFIG__;
    });

    it('parses comma/newline separated model IDs and rejects slash-delimited IDs', () => {
        expect(parseModelListInput('deepseek-flash, deepseek-v4-pro\ndeepseek-flash')).toEqual({
            ok: true,
            defaultModel: 'deepseek-flash',
            models: ['deepseek-flash', 'deepseek-v4-pro'],
        });
        expect(parseModelListInput('')).toMatchObject({ ok: false });
        expect(parseModelListInput('deepseek/deepseek-flash')).toMatchObject({ ok: false });
    });

    it('re-exports presets and protocol compatibility rules consistently', () => {
        const dsCodex = MODEL_PROVIDER_PRESETS.find((p) => p.id === 'deepseek-codex');
        expect(dsCodex?.defaultBaseUrl).toBe('https://api.deepseek.com');
        expect(validateProviderBaseUrl(dsCodex!.defaultBaseUrl, dsCodex!.protocol).ok).toBe(true);
        expect(describeProtocolCompatibility('openai-chat').compatibleHarnesses).toEqual([]);
    });

    it('only enables local launcher API when window.__HAPPY_CONFIG__.localProvidersApi === true', () => {
        (globalThis as any).window = { location: { origin: 'http://127.0.0.1:8081' } };
        (globalThis as any).document = {};
        // Plain local web dev server must NOT assume /api/local/providers exists
        expect(canUseLocalProvidersApi()).toBe(false);

        (globalThis as any).__HAPPY_CONFIG__ = { serverUrl: 'https://relay.example.com' };
        expect(canUseLocalProvidersApi()).toBe(false);

        (globalThis as any).__HAPPY_CONFIG__ = { localProvidersApi: true };
        expect(canUseLocalProvidersApi()).toBe(true);
    });

    it('routes machine target CRUD and connection test through E2E-encrypted apiSocket.machineRPC', async () => {
        const target = { kind: 'machine' as const, machineId: 'machine-worker-1' };
        const probe = { installed: true, authenticated: false };
        const response = {
            ok: true,
            state: { version: 1, updatedAt: 'now', profiles: [], bindings: { codex: null, claude: null } },
            executors: { codex: probe, claude: probe },
            effectStatus: { mode: 'immediate_for_new_sessions', workerRunning: true, message: 'ok' },
        };
        machineRPCMock.mockResolvedValueOnce(response);
        const listRes = await fetchProvidersForTarget(target);
        expect(listRes.ok).toBe(true);
        expect(machineRPCMock).toHaveBeenLastCalledWith('machine-worker-1', MODEL_PROVIDERS_MACHINE_RPC, { version: 1, action: 'list' });

        machineRPCMock.mockResolvedValueOnce({
            ...response,
            profile: { updatedAt: 'now', authMode: 'api_key', id: 'deepseek-codex', name: 'DeepSeek', preset: 'deepseek-codex', protocol: 'openai-responses', baseUrl: 'https://api.deepseek.com', defaultModel: 'deepseek-flash', models: ['deepseek-flash'], hasApiKey: true, apiKeyHint: 'sk-****1234' },
            state: { version: 1, updatedAt: 'now', profiles: [], bindings: { codex: 'deepseek-codex', claude: null } },
        });
        await saveProviderForTarget(target, {
            id: 'deepseek-codex',
            name: 'DeepSeek',
            preset: 'deepseek-codex',
            protocol: 'openai-responses',
            baseUrl: 'https://api.deepseek.com',
            defaultModel: 'deepseek-flash',
            models: ['deepseek-flash'],
            apiKey: 'sk-test-secret-1234',
            bindToHarness: 'codex',
        });
        expect(machineRPCMock).toHaveBeenLastCalledWith(
            'machine-worker-1',
            MODEL_PROVIDERS_MACHINE_RPC,
            expect.objectContaining({ version: 1, action: 'save' }),
        );

        machineRPCMock.mockResolvedValueOnce({
            ok: false,
            code: 'AUTH_FAILED_401',
            httpStatus: 401,
            message: 'HTTP 401', protocol: 'openai-responses', compatibleHarnesses: ['codex'],
        });
        const testRes = await testProviderForTarget(target, {
            protocol: 'openai-responses',
            baseUrl: 'https://api.deepseek.com',
            defaultModel: 'deepseek-flash',
            apiKey: 'sk-bad',
        });
        expect(testRes.ok).toBe(false);
        expect(testRes.code).toBe('AUTH_FAILED_401');

        machineRPCMock.mockResolvedValueOnce(response);
        await bindProviderForTarget(target, 'codex', null);
        expect(machineRPCMock).toHaveBeenLastCalledWith('machine-worker-1', MODEL_PROVIDERS_MACHINE_RPC, {
            version: 1,
            action: 'bind',
            harness: 'codex',
            profileId: null,
        });

        machineRPCMock.mockResolvedValueOnce(response);
        await deleteProviderForTarget(target, 'deepseek-codex');
        expect(machineRPCMock).toHaveBeenLastCalledWith('machine-worker-1', MODEL_PROVIDERS_MACHINE_RPC, {
            version: 1,
            action: 'delete',
            id: 'deepseek-codex',
        });
    });

    it('rejects missing handlers inside a successful transport ACK and malformed list responses', async () => {
        const target = { kind: 'machine' as const, machineId: 'old' };
        machineRPCMock.mockResolvedValueOnce({ error: 'Method not found' });
        await expect(fetchProvidersForTarget(target)).rejects.toThrow(/请升级/);
        for (const reply of [null, [], { error: 'unknown' }, { ok: true }, { ok: false }, { state: {} }]) {
            machineRPCMock.mockResolvedValueOnce(reply);
            await expect(fetchProvidersForTarget(target)).rejects.toThrow(/请重试/);
        }
    });

    it('maps daemon method-not-found, offline, and missing-encryption RPC errors to actionable Chinese messages', async () => {
        const target = { kind: 'machine' as const, machineId: 'machine-old' };
        machineRPCMock.mockRejectedValueOnce(new Error('Method not found'));
        await expect(fetchProvidersForTarget(target)).rejects.toThrow(/尚未支持「大模型供应商」加密配置接口/);

        machineRPCMock.mockRejectedValueOnce(new Error('The computer did not respond'));
        await expect(fetchProvidersForTarget(target)).rejects.toThrow(/未响应加密配置请求/);

        machineRPCMock.mockRejectedValueOnce(new Error('Machine encryption not found for machine-old'));
        await expect(fetchProvidersForTarget(target)).rejects.toThrow(/端到端加密密钥/);
    });
});
