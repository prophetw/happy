import { agyDispatchVariant, type DotDispatchModelsAgent } from '@slopus/happy-wire';
import type { MachineMetadata } from './storageTypes';
import type { DotConversationAgent, TestloopDotsSnapshot } from './testloopDots';

type ChatModel = NonNullable<TestloopDotsSnapshot['modelOptions']>[number];

// Legacy compatibility for pre-structured Claude model catalogs lacking `resolvedCode`.
// Exit condition: remove once all Claude producers emit structured `resolvedCode` on `default`.
function legacyClaudeDefaultTarget(model: ChatModel, native: ChatModel[]): ChatModel | undefined {
    if (!model.value.startsWith('默认 · ')) return undefined;
    const label = model.value.slice('默认 · '.length);
    const matches = native.filter(option => option.code !== 'default' && option.value === label);
    return matches.length === 1 ? matches[0] : undefined;
}

/** Interpret owner deny-list keys against native chat options. Only ACP knows the available pairs. */
export function dotConversationModels(agent: DotConversationAgent, native: ChatModel[], policy?: DotDispatchModelsAgent, machine?: MachineMetadata | null) {
    function matches(key: string, model: ChatModel, effort: string): boolean {
        if (key === model.code || key === model.value) return true;
        if (agent === 'claude' && model.code === 'default') {
            if (model.resolvedCode) {
                if (key === model.resolvedCode) return true;
                const resolved = native.find(option => option.code !== 'default' && option.code === model.resolvedCode);
                if (resolved && key === resolved.value) return true;
            } else {
                const target = legacyClaudeDefaultTarget(model, native);
                if (target && (key === target.code || key === target.value)) return true;
            }
        }
        if (agent !== 'agy') return false;
        const variant = agyDispatchVariant(key);
        return (variant.model === model.code || variant.model === model.value) && variant.effort === effort;
    }
    const options = native.flatMap(model => {
        const thinkingLevels = model.thinkingLevels.filter(effort => !policy?.hiddenModels.some(key => matches(key, model, effort))
        );
        if (!thinkingLevels.length) return [];
        const defaultThinkingLevel = thinkingLevels.includes(model.defaultThinkingLevel) ? model.defaultThinkingLevel : thinkingLevels[0];
        return [{ ...model, thinkingLevels, defaultThinkingLevel }];
    });
    const alias = agent === 'codex' ? machine?.codexModels?.currentCode
        : agent === 'agy' ? machine?.agyModels?.currentCode : machine?.claudeModels?.currentCode;
    const requested = policy?.defaultModel ?? (policy?.defaultEffort ? 'default' : undefined);
    const saved = requested === 'default' ? alias ?? 'default' : requested;
    const preferred = saved ? options.find(model => model.thinkingLevels.some(effort => matches(saved, model, effort))
        || saved === 'default' && model.isDefault) : undefined;
    const selected = saved && saved !== 'default' ? preferred
        : options.find(model => model.isDefault) ?? options.find(model => model.code === 'default');
    const nativeEffort = preferred && saved && agent === 'agy' ? agyDispatchVariant(saved).effort : undefined;
    const effort = policy?.defaultEffort ?? nativeEffort ?? selected?.defaultThinkingLevel ?? '';
    return { options, model: selected?.code ?? '', effort };
}
