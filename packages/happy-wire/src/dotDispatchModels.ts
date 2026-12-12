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
export const DOT_DISPATCH_DEFAULTS_KEY = 'dots:dispatch-model-defaults';
export const DOT_CODEX_DEFAULT_MODEL = 'gpt-6.2-sol';
export const DOT_DISPATCH_MODELS_MAX_BYTES = 64 * 1024;

// Per-model exceptions to the executor-wide launch options. Missing efforts means unconfirmed.
const launchID = z.string().regex(/^[A-Za-z0-9_.:\[\]-]{1,128}$/);
export const dispatchModelOptionSchema = z.object({
    model: z.string().regex(/^[A-Za-z0-9_.:\[\]() -]{1,256}$/),
    efforts: z.array(launchID).max(32).optional(),
    defaultEffort: launchID.or(z.literal('')),
    selectable: z.literal(false).optional(),
}).strict();
export const dispatchModelOptionsSchema = z.array(dispatchModelOptionSchema.extend({ agent: launchID })).max(8 * 257);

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
    defaultModel: policyKey.optional(),
    defaultEffort: effortKey.optional(),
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
    defaultModel?: string;
    defaultEffort?: string;
};
export type DotDispatchModelsPolicy = { version: 1; agents: DotDispatchModelsAgent[] };

export const emptyDotDispatchModelsPolicy: DotDispatchModelsPolicy = Object.freeze({ version: 1 as const, agents: [] });

/** AGY launch keys may encode the native model and its effort in one display name or slug. */
export function agyDispatchVariant(key: string): { model: string; effort?: string } {
    const variant = key.match(/^(.+?)(?: \((low|medium|high|xhigh|extra|max)\)|-(low|medium|high|xhigh|extra|max))$/i);
    const effort = (variant?.[2] ?? variant?.[3])?.toLowerCase();
    return variant ? { model: variant[1], effort: effort === 'extra' ? 'xhigh' : effort } : { model: key };
}

/** A variant selects its own effort at launch. A bare family can expose its observed variants. */
export function agyDispatchModelEfforts(model: string, keys: readonly string[], currentModel?: string | null): string[] {
    const key = model === 'default' ? currentModel : model;
    if (!key) return [];
    const selected = agyDispatchVariant(key);
    if (selected.effort) return [selected.effort];
    return [...new Set(keys.map(agyDispatchVariant).filter(row => row.model === selected.model)
        .flatMap(row => row.effort ? [row.effort] : []))];
}

export type DotDispatchModelsRecord = { policy: DotDispatchModelsPolicy; version: number; defaultsVersion?: number };

const modelDefaults = z.object({ version: z.literal(1), agents: z.array(dotDispatchModelsAgentSchema.pick({
    agent: true, defaultModel: true, defaultEffort: true,
})).max(8) }).strict();

/** Older apps and workers read the original record with a strict schema. Save both records in one KV transaction. */
export function splitDotDispatchModels(policy: DotDispatchModelsPolicy) {
    const visibility = { version: 1 as const, agents: policy.agents.map(({ defaultModel, defaultEffort, ...row }) => row) };
    const defaults = { version: 1 as const, agents: policy.agents.filter(row => row.defaultModel || row.defaultEffort)
        .map(({ agent, defaultModel, defaultEffort }) => ({ agent, defaultModel, defaultEffort })) };
    return { visibility, defaults };
}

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

function decodeRecord(value: string): unknown {
    const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0));
    if (bytes.byteLength > DOT_DISPATCH_MODELS_MAX_BYTES) throw Error('dot_dispatch_models_read_failed');
    return JSON.parse(new TextDecoder().decode(bytes));
}

export function decodeDotDispatchModels(value: string): DotDispatchModelsPolicy {
    return dotDispatchModelsPolicySchema.parse(decodeRecord(value));
}

const bulkRecords = z.object({ values: z.array(z.object({
    key: z.enum([DOT_DISPATCH_MODELS_KEY, DOT_DISPATCH_DEFAULTS_KEY]),
    version: z.number().int().nonnegative(),
    value: z.string(),
})).max(2) });

/** Read the owner's saved policy from the account KV store. Missing = offer everything. */
export async function readDotDispatchModels(
    serverUrl: string,
    token: string,
    signal: RequestInit['signal'],
): Promise<DotDispatchModelsRecord> {
    const request = {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache', 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: [DOT_DISPATCH_MODELS_KEY, DOT_DISPATCH_DEFAULTS_KEY] }),
        cache: 'no-store' as const,
        redirect: 'error' as const,
        signal,
    };
    const response = await fetch(`${serverUrl.replace(/\/$/, '')}/v1/kv/bulk`, request);
    if (!response.ok) throw Error('dot_dispatch_models_read_failed');
    const text = await response.text();
    if (text.length > 3 * DOT_DISPATCH_MODELS_MAX_BYTES) throw Error('dot_dispatch_models_read_failed');
    const { values } = bulkRecords.parse(JSON.parse(text));
    if (new Set(values.map(row => row.key)).size !== values.length) throw Error('dot_dispatch_models_read_failed');
    const visibility = values.find(row => row.key === DOT_DISPATCH_MODELS_KEY);
    const defaults = values.find(row => row.key === DOT_DISPATCH_DEFAULTS_KEY);
    const policy = visibility ? decodeDotDispatchModels(visibility.value) : { version: 1 as const, agents: [] as DotDispatchModelsAgent[] };
    if (defaults) {
        for (const row of modelDefaults.parse(decodeRecord(defaults.value)).agents) {
            const existing = policy.agents.find(item => item.agent === row.agent);
            if (existing) Object.assign(existing, row);
            else policy.agents.push({ ...row, hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: [] });
        }
    }
    return { policy, version: visibility?.version ?? -1, ...(defaults ? { defaultsVersion: defaults.version } : {}) };
}
