import { expandDispatchPolicyModelSet, resolveDispatchPolicyModelKey, type DotDispatchModelsAgent } from '@slopus/happy-wire';
import { getEffortLevelsForModel, resolveAgentModelCatalog, type ModelMode } from '@/components/modelModeOptions';
import type { DotDispatchAgentCatalog } from './dotDispatchModelCatalog';
import type { MachineMetadata } from './storageTypes';

export const AUTO_EFFORT = '__native__';

export function sessionModelOptions(agent: string, machine: MachineMetadata | null | undefined,
    preference?: DotDispatchModelsAgent, draft?: { modelMode?: string | null; effortLevel?: string | null }, worker?: DotDispatchAgentCatalog) {
    const catalog = resolveAgentModelCatalog({ flavor: agent, machineMetadata: machine, translate: String });
    const candidates: ModelMode[] = worker ? worker.availableModels.filter(row => row.model !== 'default').map(row => ({ key: row.model, name: row.label }))
        : catalog.models.filter(row => row.key !== 'default' && !row.disabled);
    const identities = worker ? worker.modelIdentities : candidates.map(row => ({ model: row.key, label: row.name }));
    const hidden = expandDispatchPolicyModelSet(agent, identities, preference?.hiddenModels ?? []);
    const native = worker?.systemModel?.model ?? catalog.machineDefaultModelKey;
    const visible = candidates.filter(row => !hidden.has(row.key));
    const nativeAvailable = worker ? !!worker.systemModel : !hidden.has('default') && (native ? visible.some(row => row.key === native)
        : !['codex', 'agy'].includes(agent) && !hidden.size && catalog.models.some(row => row.key === 'default'));
    const auto: ModelMode = { key: 'default', name: nativeAvailable ? '自动' + (native ? ' · ' + native : '') : '自动 · 无可用默认模型' };
    const models = [auto, ...visible];
    const requested = draft?.modelMode ?? preference?.defaultModel ?? 'default';
    const match = resolveDispatchPolicyModelKey(agent, requested, identities);
    const key = match.status === 'matched' ? match.model : requested;
    const model = models.find(row => row.key === key);
    const actual = key === 'default' ? native ?? key : key;
    const levels = worker ? worker.models.find(item => item.model === actual)?.efforts.map(item => ({ key: item.key, name: item.label })) ?? []
        : getEffortLevelsForModel(agent, actual, undefined, machine);
    const efforts: ModelMode[] = [{ key: AUTO_EFFORT, name: '自动' }, ...levels];
    const effortKey = draft?.effortLevel ?? preference?.defaultEffort ?? AUTO_EFFORT;
    const effort = efforts.find(row => row.key === effortKey);
    const error = !model ? '模型不可用 · ' + requested
        : key === 'default' && !nativeAvailable ? '无法确认执行器的默认模型'
        : !effort ? '当前模型不支持推理强度 · ' + effortKey : undefined;
    if (!model) models.push({ key, name: '不可用 · ' + requested, disabled: true });
    if (!effort) efforts.push({ key: effortKey, name: '不可用 · ' + effortKey, disabled: true });
    return { models, key, efforts, effortKey, candidates, hidden, identities, error: error && error + '。请前往「设置 → Agents」核对。' };
}
