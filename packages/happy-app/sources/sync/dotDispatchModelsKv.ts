import { z } from 'zod';
import {
    DOT_DISPATCH_MODELS_KEY, DOT_DISPATCH_DEFAULTS_KEY, readDotDispatchModels,
    dotDispatchModelsPolicySchema, splitDotDispatchModels, type DotDispatchModelsRecord, type DotDispatchModelsPolicy,
} from '@slopus/happy-wire';
import { encodeBase64 } from '@/encryption/base64';
import { encodeUTF8 } from '@/encryption/text';

export type DotDispatchModelsValue = DotDispatchModelsRecord;

const savedFor = z.object({
    success: z.literal(true),
    results: z.array(z.object({ key: z.enum([DOT_DISPATCH_MODELS_KEY, DOT_DISPATCH_DEFAULTS_KEY]), version: z.number().int().nonnegative() })).min(1).max(2),
});

/** Optimistic-concurrency save of the whole visibility policy. */
export async function saveDotDispatchModelsPolicy(
    server: string,
    token: string,
    version: number,
    policy: DotDispatchModelsPolicy,
    defaultsVersion?: number,
): Promise<{ saved: boolean; current: DotDispatchModelsValue }> {
    const normalized = dotDispatchModelsPolicySchema.parse(policy);
    const { visibility, defaults } = splitDotDispatchModels(normalized);
    const encoded = (record: object) => encodeBase64(encodeUTF8(JSON.stringify(record)));
    const mutations = [{ key: DOT_DISPATCH_MODELS_KEY, value: encoded(visibility), version }];
    if (defaults.agents.length || defaultsVersion !== undefined) {
        mutations.push({ key: DOT_DISPATCH_DEFAULTS_KEY, value: encoded(defaults), version: defaultsVersion ?? -1 });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        const response = await fetch(`${server.replace(/\/$/, '')}/v1/kv`, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ mutations }),
        });
        if (response.status === 409) {
            const current = await readDotDispatchModels(server, token, controller.signal);
            return { saved: JSON.stringify(dotDispatchModelsPolicySchema.parse(current.policy)) === JSON.stringify(normalized), current };
        }
        if (!response.ok) throw Error('dot_dispatch_models_save_failed');
        const { results } = savedFor.parse(await response.json());
        const item = results.find(row => row.key === DOT_DISPATCH_MODELS_KEY);
        const savedDefaults = results.find(row => row.key === DOT_DISPATCH_DEFAULTS_KEY);
        if (!item || results.length !== mutations.length || (mutations.length === 2 && !savedDefaults)) throw Error('dot_dispatch_models_save_failed');
        return { saved: true, current: { policy: normalized, version: item.version,
            ...(savedDefaults ? { defaultsVersion: savedDefaults.version } : {}) } };
    } finally {
        clearTimeout(timer);
    }
}
