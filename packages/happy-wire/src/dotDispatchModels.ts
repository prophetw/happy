import { z } from 'zod';

/**
 * Account-level visibility policy for Dot dispatch.
 *
 * The owner edits this in Happy settings. It never grants anything: the daemon
 * still enforces the worker allowlist and the connection grant, and this policy
 * only removes models/efforts from what is offered to Dot and what a new
 * dispatch may select. Absent records mean "offer everything the connection
 * already authorizes", which keeps accounts without a saved policy unchanged.
 *
 * `hiddenModels`/`hiddenEfforts` are deny lists on purpose: a model or effort
 * level added by a later machine catalog stays visible until the owner hides
 * it, instead of disappearing because it was absent from an old snapshot.
 */
export const DOT_DISPATCH_MODELS_KEY = 'dots:dispatch-models';
export const DOT_DISPATCH_MODELS_MAX_BYTES = 64 * 1024;

const policyKey = z.string().min(1).max(256);
const effortKey = z.string().min(1).max(128);

export const dotDispatchModelsAgentSchema = z.object({
    agent: z.string().min(1).max(128),
    hiddenModels: z.array(policyKey).max(256).default([]),
    /** Model key -> effort levels hidden for that model. */
    hiddenEfforts: z.record(policyKey, z.array(effortKey).max(32)).default({}),
    /** Permission mode keys hidden for this executor (agent-level, not per-model). */
    hiddenPermissionModes: z.array(policyKey).max(32).default([]),
    /**
     * Owner-selected default permission mode for new dispatches. Absent means
     * "follow the system default"; it only applies when the mode is still
     * visible and allowed by the worker and connection.
     */
    defaultPermissionMode: policyKey.optional(),
}).strict();
export const dotDispatchModelsPolicySchema = z.object({
    version: z.literal(1),
    agents: z.array(dotDispatchModelsAgentSchema).max(8).default([]),
}).strict();
export type DotDispatchModelsAgent = {
    agent: string;
    hiddenModels: string[];
    /** Model key -> effort levels hidden for that model. */
    hiddenEfforts: Record<string, string[]>;
    /**
     * Permission mode keys hidden for this executor. Optional in the TypeScript
     * shape so callers written before this field existed keep compiling; the
     * schema fills [] when a record is decoded.
     */
    hiddenPermissionModes?: string[];
    /** Owner-selected default for new dispatches; absent = follow system. */
    defaultPermissionMode?: string;
};
export type DotDispatchModelsPolicy = { version: 1; agents: DotDispatchModelsAgent[] };

export const emptyDotDispatchModelsPolicy: DotDispatchModelsPolicy = Object.freeze({ version: 1 as const, agents: [] });

export type DotDispatchModelsRecord = { policy: DotDispatchModelsPolicy; version: number };

export function dotDispatchModelsAgent(policy: DotDispatchModelsPolicy | undefined, agent: string): DotDispatchModelsAgent | undefined {
    return policy?.agents.find(row => row.agent === agent);
}

export function hiddenDotDispatchModels(policy: DotDispatchModelsPolicy | undefined, agent: string): ReadonlySet<string> {
    return new Set(dotDispatchModelsAgent(policy, agent)?.hiddenModels ?? []);
}

export function hiddenDotDispatchEfforts(policy: DotDispatchModelsPolicy | undefined, agent: string, model: string): ReadonlySet<string> {
    return new Set(dotDispatchModelsAgent(policy, agent)?.hiddenEfforts[model] ?? []);
}

/** Permission modes the owner hid for one executor. */
export function hiddenDotDispatchPermissionModes(policy: DotDispatchModelsPolicy | undefined, agent: string): ReadonlySet<string> {
    return new Set(dotDispatchModelsAgent(policy, agent)?.hiddenPermissionModes ?? []);
}

/** Owner-selected default permission mode; undefined means follow system. */
export function dotDispatchDefaultPermissionMode(policy: DotDispatchModelsPolicy | undefined, agent: string): string | undefined {
    const value = dotDispatchModelsAgent(policy, agent)?.defaultPermissionMode;
    return value && value.length ? value : undefined;
}

/** True when this policy removes at least one model, effort level or permission mode. */
export function dotDispatchModelsHasHiding(policy: DotDispatchModelsPolicy | undefined): boolean {
    return !!policy?.agents.some(row => row.hiddenModels.length > 0
        || (row.hiddenPermissionModes?.length ?? 0) > 0
        || Object.values(row.hiddenEfforts).some(efforts => efforts.length > 0));
}

function decodePolicy(value: string): DotDispatchModelsPolicy {
    const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0));
    if (bytes.byteLength > DOT_DISPATCH_MODELS_MAX_BYTES) throw Error('dot_dispatch_models_read_failed');
    return dotDispatchModelsPolicySchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
}

export function decodeDotDispatchModels(value: string): DotDispatchModelsPolicy {
    return decodePolicy(value);
}

const recordFor = (key: string) => z.object({
    key: z.literal(key),
    version: z.number().int().nonnegative(),
    value: z.string(),
});

/** Read the owner's saved policy from the account KV store. Missing = offer everything. */
export async function readDotDispatchModels(
    serverUrl: string,
    token: string,
    signal: RequestInit['signal'],
): Promise<DotDispatchModelsRecord> {
    const request = {
        headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache' },
        cache: 'no-store' as const,
        redirect: 'error' as const,
        signal,
    };
    const response = await fetch(`${serverUrl.replace(/\/$/, '')}/v1/kv/${encodeURIComponent(DOT_DISPATCH_MODELS_KEY)}`, request);
    if (response.status === 404) {
        let body: unknown;
        try {
            body = await response.json();
        } catch {
            throw Error('dot_dispatch_models_read_failed');
        }
        if (z.object({ error: z.literal('Key not found') }).safeParse(body).success) {
            return { policy: emptyDotDispatchModelsPolicy, version: -1 };
        }
        throw Error('dot_dispatch_models_read_failed');
    }
    if (!response.ok) throw Error('dot_dispatch_models_read_failed');
    const text = await response.text();
    if (text.length > DOT_DISPATCH_MODELS_MAX_BYTES) throw Error('dot_dispatch_models_read_failed');
    const { value, version } = recordFor(DOT_DISPATCH_MODELS_KEY).parse(JSON.parse(text));
    return { policy: decodePolicy(value), version };
}
