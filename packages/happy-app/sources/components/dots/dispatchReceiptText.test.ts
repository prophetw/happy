import { describe, expect, it } from 'vitest';
import { dispatchReceiptText } from './dispatchReceiptText';

describe('派活回执', () => {
    const worker = { agent: 'codex', model: 'gpt-5', effort: 'high' };
    const task = { status: 'queued', dispatchOptions: { ...worker, confirmed: true } };
    const selection = {
        suggestion: { ...worker, effort: 'xhigh' }, host: worker, worker,
        sources: { agent: 'dot', model: 'auto', effort: 'machine' } as const,
    };
    it('区分建议、宿主来源和已确认配置，排队时不声称执行', () => {
        const text = dispatchReceiptText({ ...task, dispatchSelection: selection });
        expect(text).toContain('自动建议 · codex / gpt-5 / xhigh');
        expect(text).toContain('high（机器保存值覆盖建议）');
        expect(text).toContain('Worker 确认配置 · codex / gpt-5 / high');
        expect(text).toContain('尚未确认执行');
    });
    it('旧回执的 tool 不足以证明建议，新回执可明确未提供', () => {
        const old = dispatchReceiptText({ ...task, dispatchSource: 'tool' });
        expect(old).toContain('历史未知');
        expect(old).not.toContain('自动选择');
        expect(old).toContain('codex / gpt-5 / high');
        const fresh = dispatchReceiptText({ status: 'creating', dispatchSelection: { ...selection, suggestion: {}, worker: undefined } });
        expect(fresh).toContain('自动建议 · 未提供');
        expect(fresh).toContain('Worker 配置未确认');
    });
    it('固定执行器过滤建议，未确认的强度不从宿主补齐', () => {
        const text = dispatchReceiptText({ ...task, dispatchSelection: {
            ...selection, suggestion: { agent: 'agy', model: 'Neon' }, filtered: 'fixed',
            sources: { agent: 'fixed', model: 'worker', effort: 'worker' }, worker: { ...worker, effort: undefined },
        } });
        expect(text).toContain('agy / Neon / 未提供');
        expect(text).toContain('固定执行器仅使用 Worker 默认');
        expect(text).toContain('Worker 确认配置 · codex / gpt-5 / 未确认');
    });
});
