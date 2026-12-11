import { agyDispatchVariant, DOT_CODEX_DEFAULT_MODEL, type DotDispatchModelsAgent } from '@slopus/happy-wire';
import type { MachineMetadata } from './storageTypes';
import type { DotConversationAgent, TestloopDotsSnapshot } from './testloopDots';

type ChatModel = NonNullable<TestloopDotsSnapshot['modelOptions']>[number];

/** Interpret owner deny-list keys against native chat options. Only ACP knows the available pairs. */
export function dotConversationModels(agent: DotConversationAgent, native: ChatModel[], policy?: DotDispatchModelsAgent, machine?: MachineMetadata | null) {
    function matches(key: string, model: ChatModel, effort: string): boolean {
        if (key === model.code || key === model.value) return true;
        if (agent === 'claude' && model.code === 'default' && model.value.startsWith('默认 · ')) {
            const target = native.filter(option => option.code !== 'default' && option.value === model.value.slice('默认 · '.length));
            if (target.length === 1 && (key === target[0].code || key === target[0].value)) return true;
        }
        if (agent !== 'agy') return false;
        const variant = agyDispatchVariant(key);
        return (variant.model === model.code || variant.model === model.value) && variant.effort === effort;
    }
    const options = native.flatMap(model => {
        const thinkingLevels = model.thinkingLevels.filter(effort => !policy?.hiddenModels.some(key => matches(key, model, effort))
            && !Object.entries(policy?.hiddenEfforts ?? {}).some(([key, hidden]) => matches(key, model, effort) && hidden.includes(effort)));
        if (!thinkingLevels.length) return [];
        const defaultThinkingLevel = thinkingLevels.includes(model.defaultThinkingLevel) ? model.defaultThinkingLevel : thinkingLevels[0];
        return [{ ...model, thinkingLevels, defaultThinkingLevel }];
    });
    const alias = agent === 'codex' ? machine?.codexModels?.dispatchDefaultModel ?? DOT_CODEX_DEFAULT_MODEL
        : agent === 'agy' ? machine?.agyModels?.currentCode : machine?.claudeModels?.currentCode;
    const requested = policy?.defaultModel ?? (policy?.defaultEffort ? 'default' : undefined);
    const saved = requested === 'default' ? alias ?? 'default' : requested;
    const preferred = saved && options.find(model => model.thinkingLevels.some(effort => matches(saved, model, effort))
        || saved === 'default' && model.isDefault);
    const legacyCodex = agent === 'codex' && options.find(model => model.code === 'gpt-6.1-sol');
    const selected = preferred || legacyCodex || options.find(model => model.isDefault) || options.find(model => model.code === 'default') || options[0];
    const nativeEffort = preferred && saved && agent === 'agy' ? agyDispatchVariant(saved).effort : undefined;
    const userEffort = (!saved || preferred) && (nativeEffort ?? policy?.defaultEffort);
    const effort = selected && userEffort && selected.thinkingLevels.includes(userEffort) ? userEffort
        : selected && selected === legacyCodex && selected.thinkingLevels.includes('xhigh') ? 'xhigh'
        : selected?.defaultThinkingLevel ?? '';
    return { options, model: selected?.code ?? '', effort };
}
