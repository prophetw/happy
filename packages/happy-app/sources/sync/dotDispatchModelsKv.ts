import { z } from 'zod';
import {
    DOT_DISPATCH_MODELS_KEY, DOT_DISPATCH_DEFAULTS_KEY, dotDispatchMachineKey, readDotDispatchModels, DOT_DISPATCH_MODELS_MAX_BYTES,
    dotDispatchModelsPolicySchema, splitDotDispatchModels, type DotDispatchModelsRecord, type DotDispatchModelsPolicy,
} from '@slopus/happy-wire';
import { encodeBase64 } from '@/encryption/base64';
import { encodeUTF8 } from '@/encryption/text';

export type DotDispatchModelsValue = DotDispatchModelsRecord;

const savedFor = z.object({
    success: z.literal(true),
    results: z.array(z.object({ key: z.string(), version: z.number().int().nonnegative() })).min(1).max(2),
});

/** Optimistic-concurrency save of the whole visibility policy. */
export async function saveDotDispatchModelsPolicy(
    server: string,
    token: string,
    version: number,
    policy: DotDispatchModelsPolicy | null,
    defaultsVersion?: number,
    machineId?: string,
): Promise<{ saved: boolean; current: DotDispatchModelsValue }> {
    const machineKey = machineId === undefined ? undefined : dotDispatchMachineKey(machineId);
    const normalized = machineKey && policy === null ? null : dotDispatchModelsPolicySchema.parse(policy);
    if (!machineKey && normalized?.agents.some(row => row.approvedModes || row.disabled)) throw Error('dot_dispatch_machine_policy_required');
    const encoded = (record: object | null) => {
        const bytes = encodeUTF8(JSON.stringify(record));
        if (bytes.byteLength > DOT_DISPATCH_MODELS_MAX_BYTES) throw Error('dot_dispatch_models_save_failed');
        return encodeBase64(bytes);
    };
    const mutations = [];
    if (machineKey) {
        // JSON null keeps the CAS version. KV deletion would lose it on bulk reads.
        mutations.push({ key: machineKey, value: encoded(normalized), version });
    } else {
        const { visibility, defaults } = splitDotDispatchModels(normalized!);
        mutations.push({ key: DOT_DISPATCH_MODELS_KEY, value: encoded(visibility), version });
        if (defaults.agents.length || defaultsVersion !== undefined) {
            mutations.push({ key: DOT_DISPATCH_DEFAULTS_KEY, value: encoded(defaults), version: defaultsVersion ?? -1 });
        }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        const response = await fetch(`${server.replace(/\/$/, '')}/v1/kv`, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ mutations }),
        });
        if (response.status !== 409) {
            if (!response.ok) throw Error('dot_dispatch_models_save_failed');
            const { results } = savedFor.parse(await response.json());
            if (results.length !== mutations.length || mutations.some(m => !results.some(r => r.key === m.key))) {
                throw Error('dot_dispatch_models_save_failed');
            }
            if (!machineKey) {
                const item = results.find(row => row.key === DOT_DISPATCH_MODELS_KEY)!;
                const savedDefaults = results.find(row => row.key === DOT_DISPATCH_DEFAULTS_KEY);
                return { saved: true, current: { policy: normalized!, version: item.version,
                    ...(savedDefaults ? { defaultsVersion: savedDefaults.version } : {}) } };
            }
        }
        // Re-read the effective machine value, including the latest account policy on reset.
        const current = await readDotDispatchModels(server, token, controller.signal, machineId);
        const saved = current.inherited ? normalized === null
            : JSON.stringify(dotDispatchModelsPolicySchema.parse(current.machinePolicy ?? current.policy)) === JSON.stringify(normalized);
        return { saved, current };
    } finally {
        clearTimeout(timer);
    }
}
