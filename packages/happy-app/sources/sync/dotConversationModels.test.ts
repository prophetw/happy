import { expect, it } from 'vitest';
import { dotConversationModels } from './dotConversationModels';

const neon = { code: 'gemini-4-neon', value: 'Gemini 4 Neon', thinkingLevels: ['low', 'high', 'xhigh'], defaultThinkingLevel: 'low' };
const sonnet = { code: 'claude-sonnet-5-5', value: 'Claude Sonnet 5.5', thinkingLevels: ['high'], defaultThinkingLevel: 'high', isDefault: true };
const orchestrator = { code: 'orchestrator-neon', value: 'Orchestrator (Neon)', thinkingLevels: ['none'], defaultThinkingLevel: 'none' };
const native = [sonnet, neon, orchestrator];
it('matches AGY native IDs and display-name variants independently, and keeps Orchestrator identities intact', () => {
    const catalog = dotConversationModels('agy', native, { agent: 'agy', hiddenModels: ['Claude Sonnet 5.5 (High)', 'gemini-4-neon-low'],
        hiddenEfforts: {}, defaultModel: 'Gemini 4 Neon (XHigh)' });
    expect(catalog.options.map(m => [m.code, m.thinkingLevels])).toEqual([[neon.code, ['high', 'xhigh']], [orchestrator.code, ['none']]]);
    expect([catalog.model, catalog.effort]).toEqual([neon.code, 'xhigh']);
});
it('respects an empty intersection and leaves the native default available to old accounts', () => {
    expect(dotConversationModels('agy', native, { agent: 'agy', hiddenModels: native.map(m => m.value), hiddenEfforts: {} }))
        .toEqual({ options: [], model: '', effort: '' });
    expect(dotConversationModels('agy', native)).toMatchObject({ model: sonnet.code, effort: 'high' });
});

it('resolves Claude default model via structured resolvedCode independent of Chinese UI copy, with legacy fallback', () => {
    const claudeStructured = [
        { code: 'default', value: 'Default (Localized EN)', resolvedCode: 'claude-sonnet-4-6', thinkingLevels: ['high'], defaultThinkingLevel: 'high', isDefault: true },
        { code: 'claude-sonnet-4-6', value: 'Claude Sonnet 4.6', thinkingLevels: ['high'], defaultThinkingLevel: 'high' },
        { code: 'claude-opus-4-6', value: 'Claude Opus 4.6', thinkingLevels: ['high'], defaultThinkingLevel: 'high' },
    ];
    // Hiding claude-sonnet-4-6 hides the default option via resolvedCode even though label is English
    const filtered = dotConversationModels('claude', claudeStructured, {
        agent: 'claude', hiddenModels: ['claude-sonnet-4-6'], hiddenEfforts: {},
    });
    expect(filtered.options.map(o => o.code)).toEqual(['claude-opus-4-6']);

    // Legacy producer without resolvedCode still falls back to '默认 · '
    const claudeLegacy = [
        { code: 'default', value: '默认 · Claude Sonnet 4.6', thinkingLevels: ['high'], defaultThinkingLevel: 'high', isDefault: true },
        { code: 'claude-sonnet-4-6', value: 'Claude Sonnet 4.6', thinkingLevels: ['high'], defaultThinkingLevel: 'high' },
        { code: 'claude-opus-4-6', value: 'Claude Opus 4.6', thinkingLevels: ['high'], defaultThinkingLevel: 'high' },
    ];
    const filteredLegacy = dotConversationModels('claude', claudeLegacy, {
        agent: 'claude', hiddenModels: ['claude-sonnet-4-6'], hiddenEfforts: {},
    });
    expect(filteredLegacy.options.map(o => o.code)).toEqual(['claude-opus-4-6']);
});
