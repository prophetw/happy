import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native-mmkv', () => ({
    MMKV: class {
        getString() { return undefined; }
        getBoolean() { return undefined; }
        set() {}
        delete() {}
    },
}));

import {
    MODEL_PROVIDER_PRESETS,
    describeProtocolCompatibility,
    parseModelListInput,
    validateProviderBaseUrl,
} from './modelProviders';

describe('happy-app sync/modelProviders', () => {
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
});
