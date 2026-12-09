import { codeBuddyModelEfforts, defaultCodeBuddyEffort } from '@slopus/happy-wire';
/**
 * Owner-approved launch option allowlists and the option resolution contract.
 *
 * A delegated task may only use launch options the owner explicitly granted for
 * that worker/machine (or approved in the individual connection scope). Callers
 * can never raise permissions above the ambient defaults by supplying fields;
 * unknown or unlisted values fail closed with OPTION_DENIED.
 *
 * This module must not import from ./schema (schema imports this file).
 */
import { z } from 'zod';

export const launchAgents = ['claude', 'codex', 'agy', 'codebuddy'] as const;
// Installed Claude provider model IDs may include a context window suffix such as [1M].
export const launchOptionValue = z.string().regex(/^[A-Za-z0-9_.:\[\]-]{1,128}$/);
/** Agy uses the exact display name as its model argument, including spaces and parentheses. */
export const launchModelValue = z.string().regex(/^[A-Za-z0-9_.:\[\]() -]{1,256}$/);

const agentPolicyFields = {
    agent: z.enum(launchAgents),
    /** Explicitly allowed override values; empty list = no override for that field. */
    models: z.array(launchModelValue).max(256).default([]),
    permissionModes: z.array(launchOptionValue).max(16).default([]),
} as const;
export const launchAgentPolicySchema = z.object({ ...agentPolicyFields,
    /** Explicit owner opt-in: follow the same live machine catalog the Happy picker reads. */
    modelSource: z.literal('machine').optional(),
}).strict();
export const launchOptionsPolicySchema = z.object({
    version: z.literal(1),
    /** Enables owner edits on individual CodeBuddy service grants. Has no effect on inherited launch options. */
    allowCodeBuddyApproval: z.literal(true).optional(),
    agents: z.array(launchAgentPolicySchema).min(1).max(launchAgents.length)
        .refine(a => new Set(a.map(p => p.agent)).size === a.length),
}).strict();
export type LaunchOptionsPolicy = z.infer<typeof launchOptionsPolicySchema>;

export const codeBuddyLaunchApprovalSchema = z.object({
    machineModels: z.boolean(),
    bypassPermissions: z.boolean(),
}).strict();
export type CodeBuddyLaunchApproval = z.infer<typeof codeBuddyLaunchApprovalSchema>;

/** Local registration and owner approval are both necessary for an additional launch capability. */
export function policyForCodeBuddyApproval(policy: LaunchOptionsPolicy | undefined, approval?: CodeBuddyLaunchApproval): LaunchOptionsPolicy | undefined {
    if (!policy?.allowCodeBuddyApproval || !approval) return policy;
    return { ...policy, agents: policy.agents.map(row => row.agent !== 'codebuddy' ? row : {
        ...row,
        ...(approval.machineModels ? { modelSource: 'machine' as const } : {}),
        ...(approval.bypassPermissions ? { permissionModes: [...new Set([...row.permissionModes, 'bypassPermissions'])] } : {}),
    }) };
}

/** Optional per-task overrides. Omitted fields always fall back to worker defaults. */
export const taskOptionsSchema = z.object({
    agent: z.enum(launchAgents).optional(),
    model: launchModelValue.optional(),
    permissionMode: launchOptionValue.optional(),
    effort: launchOptionValue.optional(),
}).strict();
export type TaskOptions = z.infer<typeof taskOptionsSchema>;

/** Connection field (owner-approved) limiting what a grant may select. */
export const connectionOptionsSchema = z.object({
    agents: z.array(z.object({ ...agentPolicyFields, modelSource: z.literal('machine').optional() }).strict()
        .refine(row => !row.modelSource || row.agent === 'codebuddy' && row.models.length === 0)).min(1).max(launchAgents.length)
        .refine(a => new Set(a.map(p => p.agent)).size === a.length),
}).strict();
export type ConnectionOptions = z.infer<typeof connectionOptionsSchema>;

const nativeSelectionSchema = z.object({
    values: z.array(launchOptionValue).max(32),
    current: launchOptionValue.optional(),
}).strict();

/** Observations made by the CodeBuddy ACP probe. Native selectors do not grant launch overrides. */
export const codeBuddyOptionsDetailsSchema = z.object({
    currentModel: launchModelValue.optional(),
    currentPermissionMode: launchOptionValue.optional(),
    permissionModes: z.array(launchOptionValue).max(32).optional(),
    models: z.array(z.object({
        model: launchModelValue,
        maxInputTokens: z.number().int().positive().optional(),
        effortOptions: z.array(launchOptionValue).max(32).optional(),
        sessionEffort: nativeSelectionSchema.optional(),
        contextWindow: nativeSelectionSchema.optional(),
    }).strict()).max(256),
}).strict();
export type CodeBuddyOptionsDetails = z.infer<typeof codeBuddyOptionsDetailsSchema>;

/** Per-agent catalog entry as enforced by the daemon that actually spawns. */
export type OptionCatalogEntry = {
    agent: string;
    models: string[];
    permissionModes: string[];
    /** Union of every listed model's efforts; per-model support is enforced by the agent CLI. */
    efforts: string[];
    defaultModel: string;
    defaultPermissionMode: string;
    /** Empty string = no effort flag passed to the CLI. */
    defaultEffort: string;
    codebuddy?: CodeBuddyOptionsDetails;
};

export class OptionsDenied extends Error {
    readonly code = 'OPTION_DENIED';
    constructor() { super('OPTION_DENIED'); }
}

/** Wire shape of the daemon's `options` RPC reply. It carries IDs and typed native observations. */
export const optionCatalogEntrySchema = z.object({
    agent: launchOptionValue,
    models: z.array(launchModelValue).max(256),
    permissionModes: z.array(launchOptionValue).max(32),
    efforts: z.array(launchOptionValue).max(32),
    defaultModel: launchModelValue,
    defaultPermissionMode: launchOptionValue,
    defaultEffort: z.union([launchOptionValue, z.literal('')]),
    codebuddy: codeBuddyOptionsDetailsSchema.optional().catch(undefined),
}).strict();
export const optionCatalogSchema = z.object({
    version: z.literal(1), defaultAgent: launchOptionValue,
    agents: z.array(optionCatalogEntrySchema).max(8),
}).strict();
export type OptionCatalog = z.infer<typeof optionCatalogSchema>;

/**
 * Discovery view: only the options this grant can actually select. Ambient
 * defaults stay listed; legacy workers without an allowlist expose defaults
 * only (empty selectable lists), matching their fixed-launch behaviour.
 */
export function filterCatalogForGrant(catalog: OptionCatalog, workerPolicy: LaunchOptionsPolicy | undefined,
    grantOptions: ConnectionOptions | undefined): {
        defaultAgent: string; agents: OptionCatalogEntry[]; codebuddy?: CodeBuddyOptionsDetails;
    } {
    if (!workerPolicy) {
        return { defaultAgent: catalog.defaultAgent, agents: catalog.agents.filter(a => a.agent === catalog.defaultAgent)
            .map(a => ({ agent: a.agent, models: [], permissionModes: [], efforts: [],
                defaultModel: a.defaultModel, defaultPermissionMode: a.defaultPermissionMode, defaultEffort: a.defaultEffort })) };
    }
    const agents: OptionCatalogEntry[] = [];
    let codebuddy: CodeBuddyOptionsDetails | undefined;
    for (const entry of catalog.agents) {
        const workerAgent = workerPolicy.agents.find(a => a.agent === entry.agent);
        if (!workerAgent) continue;
        const grantAgent = grantOptions?.agents.find(a => a.agent === entry.agent);
        if (grantOptions && !grantAgent) continue;
        const narrow = (values: string[], workerList: string[], grantList: string[] | undefined, fallback: string) => {
            let result = values.filter(v => workerList.includes(v) || v === fallback);
            if (grantList) result = result.filter(v => grantList.includes(v) || v === fallback);
            return result;
        };
        const models = narrow(entry.models, workerAgent.modelSource === 'machine' ? entry.models : workerAgent.models,
            grantAgent?.modelSource === 'machine' ? undefined : grantAgent?.models, entry.defaultModel);
        const permissionModes = narrow(entry.permissionModes, workerAgent.permissionModes, grantAgent?.permissionModes, entry.defaultPermissionMode);
        agents.push({ agent: entry.agent, models, permissionModes,
            efforts: entry.efforts,
            defaultModel: entry.defaultModel, defaultPermissionMode: entry.defaultPermissionMode, defaultEffort: entry.defaultEffort });
        if (entry.agent === 'codebuddy' && entry.codebuddy) {
            const details = entry.codebuddy;
            const currentModel = details.currentModel && entry.models.includes(details.currentModel) ? details.currentModel : undefined;
            codebuddy = {
                ...(currentModel ? { currentModel } : {}),
                ...(details.currentPermissionMode ? { currentPermissionMode: details.currentPermissionMode } : {}),
                ...(details.permissionModes ? { permissionModes: details.permissionModes.filter(mode =>
                    mode === details.currentPermissionMode || permissionModes.includes(mode)) } : {}),
                // Grants can use the ambient model. Other model details follow the launch allowlist.
                models: details.models.filter(profile => profile.model === currentModel || models.includes(profile.model)),
            };
        }
    }
    return { defaultAgent: catalog.defaultAgent, agents, ...(codebuddy ? { codebuddy } : {}) };
}

export type ResolvedTaskOptions = { agent: string; model: string; permissionMode: string; effort: string };

/**
 * Resolve requested options against the worker allowlist and the grant's own
 * approved subset. The allowlists constrain *overrides*; the ambient defaults
 * (what the owner's automation already launches with no options) stay valid.
 */
export function resolveTaskOptions(requested: TaskOptions, workerPolicy: LaunchOptionsPolicy | undefined,
    grantOptions: ConnectionOptions | undefined, defaultAgent: string, catalog: OptionCatalogEntry[]): ResolvedTaskOptions {
    const entry = (agent: string) => {
        const found = catalog.find(c => c.agent === agent);
        if (!found) throw new OptionsDenied();
        return found;
    };
    const defaultsOf = (agent: string): ResolvedTaskOptions => {
        const c = entry(agent);
        return { agent: c.agent, model: c.defaultModel, permissionMode: c.defaultPermissionMode,
            effort: c.agent === 'codebuddy' ? defaultCodeBuddyEffort(codeBuddyModelEfforts(c.codebuddy, c.defaultModel)) ?? '' : c.defaultEffort };
    };
    const agent = requested.agent ?? defaultAgent;
    const anyOverride = requested.agent !== undefined || requested.model !== undefined
        || requested.permissionMode !== undefined || requested.effort !== undefined;
    // Legacy workers without an allowlist keep the old fixed-launch behaviour.
    if (!workerPolicy) {
        if (anyOverride) throw new OptionsDenied();
        return defaultsOf(agent);
    }
    const workerAgent = workerPolicy.agents.find(a => a.agent === agent);
    if (!workerAgent) throw new OptionsDenied();
    const grantAgent = grantOptions?.agents.find(a => a.agent === agent);
    if (grantOptions && !grantAgent) throw new OptionsDenied();
    const c = entry(agent);
    const resolved: ResolvedTaskOptions = { agent,
        model: requested.model ?? c.defaultModel,
        permissionMode: requested.permissionMode ?? c.defaultPermissionMode,
        effort: requested.effort ?? c.defaultEffort };
    const check = (value: string, requestedValue: string | undefined, workerList: string[], grantList: string[] | undefined, catalogList: string[]) => {
        if (requestedValue === undefined) return; // Ambient default, see doc comment.
        if (!workerList.includes(value)) throw new OptionsDenied();
        if (grantList && !grantList.includes(value)) throw new OptionsDenied();
        // A live catalog rejects values the agent does not actually offer.
        if ((catalogList.length || agent === 'codebuddy') && !catalogList.includes(value)) throw new OptionsDenied();
    };
    check(resolved.model, requested.model, workerAgent.modelSource === 'machine' ? c.models : workerAgent.models,
        grantAgent?.modelSource === 'machine' ? undefined : grantAgent?.models, c.models);
    check(resolved.permissionMode, requested.permissionMode, workerAgent.permissionModes, grantAgent?.permissionModes, c.permissionModes);
    if (agent === 'codebuddy') {
        const efforts = codeBuddyModelEfforts(c.codebuddy, resolved.model);
        if (requested.effort !== undefined && !efforts?.includes(requested.effort)) throw new OptionsDenied();
        resolved.effort = requested.effort ?? defaultCodeBuddyEffort(efforts) ?? '';
    } else if (requested.effort !== undefined && c.efforts.length && !c.efforts.includes(resolved.effort)) throw new OptionsDenied();
    return resolved;
}

/** A connection may only narrow the worker's own allowlist. */
export function validateGrantOptions(requested: ConnectionOptions | undefined, workerPolicy: LaunchOptionsPolicy | undefined): boolean {
    if (!requested) return true;
    if (!workerPolicy) return false;
    return requested.agents.every(grantAgent => {
        const workerAgent = workerPolicy.agents.find(a => a.agent === grantAgent.agent);
        return !!workerAgent
            && (!grantAgent.modelSource || workerAgent.modelSource === 'machine')
            && (workerAgent.modelSource === 'machine' || grantAgent.models.every(m => workerAgent.models.includes(m)))
            && grantAgent.permissionModes.every(p => workerAgent.permissionModes.includes(p));
    });
}
