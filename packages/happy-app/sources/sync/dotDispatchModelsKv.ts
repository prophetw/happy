import { z } from 'zod';
import {
    decodeDotDispatchModels,
    DOT_DISPATCH_MODELS_KEY,
    dotDispatchModelsPolicySchema,
    emptyDotDispatchModelsPolicy,
    type DotDispatchModelsPolicy,
} from '@slopus/happy-wire';
import { encodeBase64 } from '@/encryption/base64';
import { encodeUTF8 } from '@/encryption/text';

export type DotDispatchModelsValue = { policy: DotDispatchModelsPolicy; version: number };

const savedFor = z.object({
    success: z.literal(true),
    results: z.array(z.object({ key: z.literal(DOT_DISPATCH_MODELS_KEY), version: z.number().int().nonnegative() })).length(1),
});
const conflictFor = z.object({
    success: z.literal(false),
    errors: z.array(z.object({
        key: z.literal(DOT_DISPATCH_MODELS_KEY),
        error: z.literal('version-mismatch'),
        version: z.number().int().min(-1),
        value: z.string().nullable(),
    })).length(1),
});

/** Optimistic-concurrency save of the whole visibility policy. */
export async function saveDotDispatchModelsPolicy(
    server: string,
    token: string,
    version: number,
    policy: DotDispatchModelsPolicy,
): Promise<{ saved: boolean; current: DotDispatchModelsValue }> {
    const normalized = dotDispatchModelsPolicySchema.parse(policy);
    const value = encodeBase64(encodeUTF8(JSON.stringify(normalized)));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        const response = await fetch(`${server.replace(/\/$/, '')}/v1/kv`, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ mutations: [{ key: DOT_DISPATCH_MODELS_KEY, value, version }] }),
        });
        if (response.status === 409) {
            const [current] = conflictFor.parse(await response.json()).errors;
            const currentPolicy = current.value === null ? emptyDotDispatchModelsPolicy : decodeDotDispatchModels(current.value);
            return { saved: JSON.stringify(currentPolicy) === JSON.stringify(normalized),
                current: { policy: currentPolicy, version: current.version } };
        }
        if (!response.ok) throw Error('dot_dispatch_models_save_failed');
        const [item] = savedFor.parse(await response.json()).results;
        return { saved: true, current: { policy: normalized, version: item.version } };
    } finally {
        clearTimeout(timer);
    }
}
