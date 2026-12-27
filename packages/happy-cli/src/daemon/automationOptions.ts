import type { MachineMetadata } from '@/api/types';
import { taskOptionsSchema, type CodeBuddyOptionsDetails } from 'happy-agent/automation';
import { AGY_EFFORTS } from '../agyStream/constants';
import { agyDispatchModelEfforts, DOT_CODEX_DEFAULT_MODEL } from '@slopus/happy-wire';
import type { ProviderCatalogOverrides } from './providerRuntimeEnv';

/**
 * Launch option catalog for delegated (automation REST) sessions.
 *
 * The catalog is derived from the same machine metadata the app pickers use
 * (`codexModels` / `claudeModels`, refreshed by ApiMachineClient). The Codex
 * defaults also apply when the caller cannot discover launch options.
 */
export type AutomationOption = { key: string; name: string; description?: string | null };
export type AutomationAgentCatalog = {
    agent: 'claude' | 'codex' | 'agy' | 'codebuddy';
    models: AutomationOption[];
    permissionModes: AutomationOption[];
    /** Union of every listed model's efforts; per-model support is enforced by the agent itself. */
    efforts: string[];
    defaultModel: string;
    defaultPermissionMode: string;
    /** Empty string = no effort flag passed to the CLI. */
    defaultEffort: string;
    modelEfforts?: Record<string, string[]>;
    fastModels?: string[];
    modelLabels?: Record<string, string>;
    currentModel?: string;
    codebuddy?: CodeBuddyOptionsDetails;
};

export const AUTOMATION_DEFAULT_AGENT = 'codex' as const;
export const CODEX_AUTOMATION_DEFAULTS = {
    agent: AUTOMATION_DEFAULT_AGENT,
    model: DOT_CODEX_DEFAULT_MODEL,
    permissionMode: 'default',
    effort: 'max',
} as const;
/**
 * Ordinary Claude dispatch defaults to max. The executor's own settings can
 * otherwise raise the requested level silently (for example a personal
 * `CLAUDE_CODE_EFFORT_LEVEL=max`), so an empty "no override" default made the
 * receipt and UI disagree with the request. Explicit task options and saved
 * session picks still override this value. The catalog publishes the union of
 * Claude effort levels, not per-model capability; Claude Code clamps a level a
 * model does not offer, so keep the catalog and the executor's report aligned.
 */
export const CLAUDE_AUTOMATION_DEFAULTS = {
    agent: 'claude',
    model: 'default',
    permissionMode: 'default',
    effort: 'max',
} as const;

const CODEX_PERMISSION_MODES: AutomationOption[] = [
    { key: 'auto', name: 'Auto', description: 'Codex reviews its own calls and asks when needed' },
    { key: 'safe-yolo', name: 'Workspace', description: 'Workspace sandbox without prompts' },
    { key: 'read-only', name: 'Read', description: 'Read-only' },
    { key: 'yolo', name: 'Yolo', description: 'No sandbox, no prompts' },
    { key: 'default', name: 'Default', description: 'Ask-first baseline (untrusted + workspace-write)' },
];
const CLAUDE_PERMISSION_MODES: AutomationOption[] = [
    { key: 'auto', name: 'Auto', description: 'Harness reviews its own calls and stops when it wants a human' },
    { key: 'acceptEdits', name: 'Edits', description: 'Accept file edits automatically' },
    { key: 'plan', name: 'Plan', description: 'Plan only' },
    { key: 'bypassPermissions', name: 'Yolo', description: 'Bypass all permission prompts' },
    { key: 'default', name: 'Default', description: 'No harness override' },
];
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export function buildAutomationCatalog(
    metadata: MachineMetadata | null | undefined,
    codexDefaultModel?: string,
    providerOverrides?: ProviderCatalogOverrides,
): AutomationAgentCatalog[] {
    // Stored Relay metadata may predate discovery, or belong to a previous
    // daemon. Only a positive local availability result can enable dispatch.
    if (!metadata?.cliAvailability) return [];
    const effectiveCodexDefault = providerOverrides?.codex?.defaultModel ?? codexDefaultModel;
    const hasCodexByok = Boolean(providerOverrides?.codex?.models?.length || providerOverrides?.codex?.defaultModel);
    const codexModels: AutomationOption[] = hasCodexByok
        ? [...new Set([...(providerOverrides?.codex?.defaultModel ? [providerOverrides.codex.defaultModel] : []), ...(providerOverrides?.codex?.models ?? [])])]
            .map(modelKey => {
                const reported = metadata?.codexModels?.options?.find(m => m.code === modelKey);
                return { key: modelKey, name: reported?.value ?? modelKey, description: reported?.description ?? 'Configured provider model' };
            })
        : (metadata?.codexModels?.options ?? [])
            .map(m => ({ key: m.code, name: m.value, description: m.description ?? null }));
    if (effectiveCodexDefault && !codexModels.some(m => m.key === effectiveCodexDefault))
        codexModels.unshift({ key: effectiveCodexDefault, name: effectiveCodexDefault });
    const defaultCodexModel = effectiveCodexDefault
        ?? codexModels.find(m => m.key === CODEX_AUTOMATION_DEFAULTS.model)?.key
        ?? codexModels.find(m => m.key === metadata.codexModels?.currentCode)?.key
        ?? codexModels[0]?.key;
    const reportedDefault = metadata.codexModels?.options.find(m => m.code === defaultCodexModel);
    const defaultCodexEffort = effectiveCodexDefault ? '' : reportedDefault?.thinkingLevels.includes(CODEX_AUTOMATION_DEFAULTS.effort)
        ? CODEX_AUTOMATION_DEFAULTS.effort : reportedDefault?.defaultThinkingLevel ?? '';
    // A configured provider may reuse the exact slug of a built-in OpenAI model.
    const fastModels = hasCodexByok || providerOverrides?.codex ? [] : (metadata?.codexModels?.options ?? [])
        .filter(model => model.serviceTiers?.includes('priority')).map(model => model.code);
    const codexEfforts = new Set<string>();
    for (const m of metadata?.codexModels?.options ?? []) {
        if (hasCodexByok && !codexModels.some(cm => cm.key === m.code)) continue;
        for (const level of m.thinkingLevels) codexEfforts.add(level);
    }
    const claudeModels: AutomationOption[] = [
        { key: 'default', name: providerOverrides?.claude?.defaultModel ?? metadata?.claudeModels?.currentCode ?? 'Default model', description: 'Claude Code default' },
        ...(metadata?.claudeModels?.options ?? []).filter(m => m.code !== 'default')
            .map(m => ({ key: m.code, name: m.value, description: m.description ?? null })),
    ];
    for (const modelKey of [...(providerOverrides?.claude?.models ?? [])].reverse()) {
        if (modelKey !== 'default' && !claudeModels.some(m => m.key === modelKey)) {
            claudeModels.splice(1, 0, { key: modelKey, name: modelKey, description: 'Configured provider model' });
        }
    }
    const effectiveClaudeDefault = providerOverrides?.claude?.defaultModel ?? CLAUDE_AUTOMATION_DEFAULTS.model;
    const effectiveClaudeCurrent = providerOverrides?.claude?.defaultModel ?? metadata?.claudeModels?.currentCode;
    const agents: AutomationAgentCatalog[] = [
        { agent: 'codex', models: codexModels, permissionModes: CODEX_PERMISSION_MODES, efforts: [...codexEfforts],
            ...(fastModels.length ? { fastModels } : {}),
            modelEfforts: Object.fromEntries((metadata?.codexModels?.options ?? []).map(model => [model.code, model.thinkingLevels])),
            defaultModel: defaultCodexModel ?? CODEX_AUTOMATION_DEFAULTS.model, defaultPermissionMode: CODEX_AUTOMATION_DEFAULTS.permissionMode,
            defaultEffort: defaultCodexEffort },
        { agent: 'claude', models: claudeModels, permissionModes: CLAUDE_PERMISSION_MODES, efforts: CLAUDE_EFFORTS,
            ...(effectiveClaudeCurrent ? { currentModel: effectiveClaudeCurrent } : {}),
            defaultModel: effectiveClaudeDefault, defaultPermissionMode: CLAUDE_AUTOMATION_DEFAULTS.permissionMode,
            defaultEffort: CLAUDE_AUTOMATION_DEFAULTS.effort },
    ];
    if (metadata?.agyModels) {
        const keys = metadata.agyModels.options.map(option => option.code);
        const current = metadata.agyModels.currentCode;
        const currentLabel = current
            ? metadata.agyModels.options.find(m => m.code === current)?.value ?? current
            : undefined;
        const modelEfforts = Object.fromEntries(['default', ...keys].map(key => [key, agyDispatchModelEfforts(key, keys, current)]));
        const modelLabels = Object.fromEntries(metadata.agyModels.options
            .filter(m => m.code !== 'default' && m.value && m.value !== m.code)
            .map(m => [m.code, m.value]));
        agents.push({ agent: 'agy', modelEfforts, ...(Object.keys(modelLabels).length ? { modelLabels } : {}),
        ...(current ? { currentModel: current } : {}),
        models: [{ key: 'default', name: currentLabel ?? 'Default model' },
            ...metadata.agyModels.options.filter(m => m.code !== 'default')
                .map(m => ({ key: m.code, name: m.value, description: m.description ?? null }))],
        permissionModes: [{ key: 'default', name: 'Default' },
            { key: 'bypassPermissions', name: 'Yolo' }],
        efforts: [...new Set([...AGY_EFFORTS, ...Object.values(modelEfforts).flat()])], defaultModel: 'default', defaultPermissionMode: 'default', defaultEffort: '',
        });
    }
    if (metadata?.cliAvailability?.codebuddy === true) {
        const catalog = metadata.codebuddyOptions;
        const models = (catalog?.models ?? [])
            .filter(({ code }) => code !== 'default' && taskOptionsSchema.shape.model.safeParse(code).success)
            .slice(0, 255);
        const modes = (catalog?.permissionModes ?? [])
            .filter(({ code }) => code !== 'default' && taskOptionsSchema.shape.permissionMode.safeParse(code).success)
            .slice(0, 31);
        agents.push({
            agent: 'codebuddy',
            models: [{ key: 'default', name: 'CodeBuddy CLI default' }, ...models.map(m => ({ key: m.code, name: m.value, description: m.description }))],
            permissionModes: [{ key: 'default', name: 'Default' }, ...modes.map(m => ({ key: m.code, name: m.value, description: m.description }))],
            efforts: [],
            defaultModel: 'default',
            defaultPermissionMode: 'default',
            defaultEffort: '',
            ...(catalog?.details ? { codebuddy: catalog.details } : {}),
        });
    }
    return agents.filter(entry => metadata.cliAvailability?.[entry.agent] === true && entry.models.length > 0);
}

export function automationDefaultAgent(catalog: AutomationAgentCatalog[]): AutomationAgentCatalog['agent'] {
    return (catalog.find(c => c.agent === AUTOMATION_DEFAULT_AGENT) ?? catalog[0])?.agent ?? AUTOMATION_DEFAULT_AGENT;
}

export function automationDefaults(catalog: AutomationAgentCatalog[], agent: string) {
    const entry = catalog.find(c => c.agent === agent) ?? catalog[0];
    return { agent: entry.agent, model: entry.defaultModel, permissionMode: entry.defaultPermissionMode, effort: entry.defaultEffort };
}
