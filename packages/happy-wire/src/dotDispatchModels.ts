import { z } from 'zod';
import {
    decodeBase64Bytes,
    isEncryptedDotKvBytes,
    openEncryptedDotKvValue,
    type DotKvReadOptions,
} from './dotKvEncryption';

/** Model picks and visibility belong to the account. Machines retain only
 * their own permission restrictions and explicit executor approvals. */
export const DOT_DISPATCH_MODELS_KEY = 'dots:dispatch-models';
export const DOT_DISPATCH_DEFAULTS_KEY = 'dots:dispatch-model-defaults';
export const DOT_DISPATCH_MODELS_MAX_BYTES = 64 * 1024;

// Keep the two legacy account records readable by older workers. Each machine
// has one independent version for both its visibility and its defaults.
const machineIdentifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export function dotDispatchMachineKey(machineId: string): string {
    return `dots:dispatch-machine:${machineIdentifier.parse(machineId)}`;
}

// Per-model exceptions to the executor-wide launch options. Missing efforts means unconfirmed.
const launchID = z.string().regex(/^[A-Za-z0-9_.:\[\]-]{1,128}$/);
const launchModel = z.string().regex(/^[A-Za-z0-9_.:\[\]() -]{1,256}$/);
export const dispatchModelOptionSchema = z.object({
    model: launchModel,
    label: z.string().min(1).max(256).optional(),
    aliases: z.array(launchModel).max(16).optional(),
    efforts: z.array(launchID).max(32).optional(),
    supportsFast: z.literal(true).optional(),
    defaultEffort: launchID.or(z.literal('')),
    selectable: z.literal(false).optional(),
}).strict();
export const dispatchModelOptionsSchema = z.array(dispatchModelOptionSchema.extend({ agent: launchID })).max(8 * 257);

export type ModelIdentityCandidate = {
    model: string;
    label?: string;
    aliases?: readonly string[];
};

export type UniqueModelResolution =
    | { status: 'matched'; model: string; via: 'exact' | 'label' | 'alias' | 'slug' }
    | { status: 'ambiguous'; candidates: string[] }
    | { status: 'unavailable' };

/** Strip punctuation/whitespace and lowercase for exact alphanumeric identity comparison (never fuzzy). */
export function alnumModelKey(value: string): string {
    return value.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Resolve a saved or requested model string against a live agent catalog without fuzzy guessing.
 * - "default" ONLY matches exact "default" (never aliases to a named model or vice versa).
 * - Exact canonical model ID always wins.
 * - Otherwise matches exact display label, explicit aliases, or (when enabled for slug-backed
 *   executors like AGY) exact alphanumeric-only equality with the canonical slug ID.
 * - Only a strictly unique match (length === 1) succeeds; >1 returns ambiguous, 0 returns unavailable.
 */
export function resolveUniqueModelKey(
    requested: string,
    entries: readonly ModelIdentityCandidate[],
    options?: { matchSlugAlnum?: boolean },
): UniqueModelResolution {
    const trimmed = requested.trim();
    if (!trimmed) return { status: 'unavailable' };
    if (trimmed === 'default') {
        return entries.some(e => e.model === 'default')
            ? { status: 'matched', model: 'default', via: 'exact' }
            : { status: 'unavailable' };
    }
    if (entries.some(e => e.model === trimmed)) {
        return { status: 'matched', model: trimmed, via: 'exact' };
    }
    const named = entries.filter(e => e.model !== 'default');
    const collect = (predicate: (entry: ModelIdentityCandidate) => boolean) => {
        const seen = new Set<string>();
        for (const entry of named) {
            if (predicate(entry)) seen.add(entry.model);
        }
        return [...seen];
    };
    const labelMatches = collect(e => Boolean(e.label && e.label === trimmed));
    if (labelMatches.length === 1) return { status: 'matched', model: labelMatches[0]!, via: 'label' };
    if (labelMatches.length > 1) return { status: 'ambiguous', candidates: labelMatches };

    const aliasMatches = collect(e => Boolean(e.aliases?.includes(trimmed)));
    if (aliasMatches.length === 1) return { status: 'matched', model: aliasMatches[0]!, via: 'alias' };
    if (aliasMatches.length > 1) return { status: 'ambiguous', candidates: aliasMatches };

    if (options?.matchSlugAlnum) {
        const key = alnumModelKey(trimmed);
        if (key) {
            const slugMatches = collect(e => alnumModelKey(e.model) === key);
            if (slugMatches.length === 1) return { status: 'matched', model: slugMatches[0]!, via: 'slug' };
            if (slugMatches.length > 1) return { status: 'ambiguous', candidates: slugMatches };
        }
    }
    return { status: 'unavailable' };
}

/**
 * Canonicalize one policy model key against live catalog identities without fuzzy guessing.
 * Only AGY enables alphanumeric slug/display-name equivalence so High/XHigh remain distinct.
 */
export function resolveDispatchPolicyModelKey(
    agent: string,
    requested: string,
    entries: readonly ModelIdentityCandidate[],
): UniqueModelResolution {
    return resolveUniqueModelKey(requested, entries, { matchSlugAlnum: agent === 'agy' });
}

/** Expand raw policy model keys with any uniquely matched canonical catalog IDs. */
export function expandDispatchPolicyModelSet(
    agent: string,
    entries: readonly ModelIdentityCandidate[],
    values: Iterable<string>,
): Set<string> {
    const out = new Set<string>();
    for (const raw of values) {
        out.add(raw);
        const resolved = resolveDispatchPolicyModelKey(agent, raw, entries);
        if (resolved.status === 'matched') out.add(resolved.model);
    }
    return out;
}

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
    // Only a machine override may approve extra modes on automatically discovered rows.
    approvedModes: z.array(launchID).max(32).optional(),
    disabled: z.literal(true).optional(),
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
    approvedModes?: string[];
    disabled?: true;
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

export type DotDispatchModelsRecord = {
    policy: DotDispatchModelsPolicy;
    /** CAS version of the selected scope, even while inheriting account preferences. */
    version: number;
    defaultsVersion?: number;
    machineId?: string;
    inherited?: boolean;
    /** Raw legacy row for explicit migration and permission edits only. */
    machinePolicy?: DotDispatchModelsPolicy;
};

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

/**
 * Safety order for permission modes, lowest privilege first. Only modes with a
 * known rank may replace a hidden ambient default, and only when the
 * replacement is no more permissive than the default. Unknown harness modes are
 * deliberately unranked; auto-selecting them could silently raise access.
 *
 * CodeBuddy publishes two elevated modes: `bypassPermissions` still asks for
 * HIGH/CRITICAL commands, while `fullAccess` skips every check. They are
 * independent keys and are never aliased to one another.
 */
const PERMISSION_MODE_SAFETY_RANK: Record<string, number> = {
    'read-only': 0,
    plan: 0,
    default: 1,
    auto: 2,
    acceptEdits: 3,
    'safe-yolo': 3,
    bypassPermissions: 4,
    yolo: 4,
    fullAccess: 5,
};

function permissionModeSafetyRank(mode: string): number | undefined {
    return PERMISSION_MODE_SAFETY_RANK[mode];
}

type DispatchPermissions = { agent: string; permissionModes: string[]; defaultPermissionMode: string };

/**
 * Ambient permission mode: the same value as before unless the policy hides it.
 * A hidden default is replaced only by a visible mode at or below its safety
 * rank, so an omitted option never quietly gains permissions. No safe
 * replacement (including an unknown default/mode) yields undefined, and the
 * caller must not dispatch that agent automatically.
 */
export function ambientDispatchPermissionMode(policy: DotDispatchModelsPolicy | undefined, entry: DispatchPermissions,
    allowed?: ReadonlySet<string>): string | undefined {
    const hidden = hiddenDotDispatchPermissionModes(policy, entry.agent);
    if (!hidden.has(entry.defaultPermissionMode)) return entry.defaultPermissionMode;
    const defaultRank = permissionModeSafetyRank(entry.defaultPermissionMode);
    if (defaultRank === undefined) return undefined;
    let selected: string | undefined;
    let selectedRank = -1;
    for (const mode of entry.permissionModes) {
        if (hidden.has(mode) || allowed && !allowed.has(mode)) continue;
        const rank = permissionModeSafetyRank(mode);
        if (rank === undefined || rank > defaultRank || rank < selectedRank) continue;
        selected = mode;
        selectedRank = rank;
    }
    return selected;
}

/**
 * Effective permission for an omitted override: the owner's saved default when
 * it is still visible and allowed, otherwise the system rule above. An invalid
 * saved preference must never fail the executor or fall through to something
 * more permissive; it simply stops applying.
 */
export function dispatchDefaultPermissionMode(policy: DotDispatchModelsPolicy | undefined, entry: DispatchPermissions,
    allowed?: ReadonlySet<string>): string | undefined {
    const preferred = dotDispatchDefaultPermissionMode(policy, entry.agent);
    if (preferred
        && !hiddenDotDispatchPermissionModes(policy, entry.agent).has(preferred)
        && entry.permissionModes.includes(preferred)
        && (!allowed || allowed.has(preferred))) return preferred;
    return ambientDispatchPermissionMode(policy, entry, allowed);
}

/** Only model and permission visibility still affect launches. */
export function dotDispatchModelsHasHiding(policy: DotDispatchModelsPolicy | undefined): boolean {
    return !!policy?.agents.some(row => row.hiddenModels.length > 0
        || (row.hiddenPermissionModes?.length ?? 0) > 0);
}

function decodeRecord(value: string): unknown {
    const bytes = decodeBase64Bytes(value);
    if (isEncryptedDotKvBytes(bytes)) throw Error('dot_kv_decryption_failed');
    if (bytes.byteLength > DOT_DISPATCH_MODELS_MAX_BYTES) throw Error('dot_dispatch_models_read_failed');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

async function decodeRecordAsync(key: string, value: string, options?: DotKvReadOptions): Promise<unknown> {
    if (!options?.crypto && options?.requireEncrypted !== true) {
        return decodeRecord(value);
    }
    return openEncryptedDotKvValue({
        key,
        encoded: value,
        crypto: options?.crypto,
        requireEncrypted: options?.requireEncrypted,
        maxPlainBytes: DOT_DISPATCH_MODELS_MAX_BYTES,
    });
}

export function decodeDotDispatchModels(value: string): DotDispatchModelsPolicy {
    return dotDispatchModelsPolicySchema.parse(decodeRecord(value));
}

export async function decodeDotDispatchModelsEncrypted(
    key: string,
    value: string,
    options: DotKvReadOptions,
): Promise<DotDispatchModelsPolicy> {
    return dotDispatchModelsPolicySchema.parse(await decodeRecordAsync(key, value, options));
}

const bulkRecords = z.object({ values: z.array(z.object({
    key: z.string(),
    version: z.number().int().nonnegative(),
    value: z.string(),
})).max(3) });

/** Missing or JSON null machine records inherit the account. An empty policy is an explicit override. */
export async function readDotDispatchModels(
    serverUrl: string,
    token: string,
    signal: RequestInit['signal'],
    machineId?: string,
    options?: DotKvReadOptions,
): Promise<DotDispatchModelsRecord> {
    const keys = [DOT_DISPATCH_MODELS_KEY, DOT_DISPATCH_DEFAULTS_KEY];
    const machineKey = machineId === undefined ? undefined : dotDispatchMachineKey(machineId);
    if (machineKey) keys.push(machineKey);
    const request = {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache', 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys }),
        cache: 'no-store' as const,
        redirect: 'error' as const,
        signal,
    };
    const response = await fetch(`${serverUrl.replace(/\/$/, '')}/v1/kv/bulk`, request);
    if (!response.ok) throw Error('dot_dispatch_models_read_failed');
    const text = await response.text();
    if (text.length > 2 * keys.length * DOT_DISPATCH_MODELS_MAX_BYTES) throw Error('dot_dispatch_models_read_failed');
    const { values } = bulkRecords.parse(JSON.parse(text));
    if (values.some(row => !keys.includes(row.key)) || new Set(values.map(row => row.key)).size !== values.length) {
        throw Error('dot_dispatch_models_read_failed');
    }
    const machine = machineKey ? values.find(row => row.key === machineKey) : undefined;
    const override = machine && dotDispatchModelsPolicySchema.nullable().parse(await decodeRecordAsync(machine.key, machine.value, options));
    const visibility = values.find(row => row.key === DOT_DISPATCH_MODELS_KEY);
    const defaults = values.find(row => row.key === DOT_DISPATCH_DEFAULTS_KEY);
    const policy = visibility
        ? dotDispatchModelsPolicySchema.parse(await decodeRecordAsync(visibility.key, visibility.value, options))
        : { version: 1 as const, agents: [] as DotDispatchModelsAgent[] };
    // An account preference must never authorize installed CLIs on every machine.
    if (policy.agents.some(row => row.approvedModes || row.disabled)) throw Error('dot_dispatch_machine_policy_required');
    if (defaults) {
        for (const row of modelDefaults.parse(await decodeRecordAsync(defaults.key, defaults.value, options)).agents) {
            const existing = policy.agents.find(item => item.agent === row.agent);
            if (existing) Object.assign(existing, row);
            else policy.agents.push({ ...row, hiddenModels: [], hiddenEfforts: {}, hiddenPermissionModes: [] });
        }
    }
    // Old per-model effort masks are migration evidence only.
    if (override) {
        const agents = [...new Set([...policy.agents, ...override.agents].map(row => row.agent))].map(agent => {
            const account = dotDispatchModelsAgent(policy, agent);
            const local = dotDispatchModelsAgent(override, agent);
            return {
                agent, hiddenModels: account?.hiddenModels ?? [], hiddenEfforts: {},
                defaultModel: account?.defaultModel, defaultEffort: account?.defaultEffort,
                hiddenPermissionModes: local?.hiddenPermissionModes ?? [], defaultPermissionMode: local?.defaultPermissionMode,
                approvedModes: local?.approvedModes, disabled: local?.disabled,
            };
        });
        return { machineId, version: machine!.version, inherited: false, machinePolicy: override, policy: { version: 1, agents } };
    }
    if (machineKey) return { machineId, version: machine?.version ?? -1, inherited: true, policy };
    return { policy, version: visibility?.version ?? -1, ...(defaults ? { defaultsVersion: defaults.version } : {}) };
}
