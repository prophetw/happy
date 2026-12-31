import { describe, expect, it } from 'vitest';
import type { DispatchRound } from './dotsWorkspaceRead';
import {
    buildObservablePromptSegments,
    collectAttentionItems,
    evaluateNoteAudit,
    restrictionExcerpts,
    segmentWorkerSuffix,
} from './dispatchPromptSegments';

const noteA = '11111111-1111-4111-8111-111111111111';
const noteB = '22222222-2222-4222-8222-222222222222';

function makeRound(overrides: Partial<DispatchRound> = {}): DispatchRound {
    return {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        kind: 'initial',
        primary: true,
        at: '2026-12-31T10:00:00.000Z',
        state: 'delivered',
        total: 0,
        preview: '',
        preference: false,
        index: 0,
        count: 1,
        notes: [],
        sessionId: 'sess_1',
        position: { seq: 10, messageId: 'm10' },
        ...overrides,
    };
}

describe('dispatchPromptSegments', () => {
    it('segments host verified sections + worker appended rules without dropping or fabricating characters', () => {
        const delegation = '请检查日志';
        const pref = '\n\n当前项目已确认的工程偏好（仅在任务留有选择时参考，当次要求、仓库规则及既有权限优先）：\n{"tool":"pnpm"}';
        const wiHeader = '\n\n【接单指令（系统附带执行指导）】\n';
        const wiAccount = '<happy_worker_instructions source="account" version="2">\n保持简单\n</happy_worker_instructions>';
        const noteFooter = '\n\n随记参考。按需用 dot_plan_read 读取。';
        const hostText = delegation + pref + wiHeader + wiAccount + noteFooter;
        const workerCheckout = '\n\n【共享目录协作规则】开工先看 Git 状态。';
        const workerCloseout = '\n\n【任务收尾回报】直接给出精简最终答复。';
        const executionText = hostText + workerCheckout + workerCloseout;

        let pos = 0;
        const mk = (kind: NonNullable<DispatchRound['sections']>[number]['kind'], txt: string, extra?: object) => {
            const start = pos;
            pos += txt.length;
            return { kind, start, end: pos, chars: txt.length, ...extra };
        };
        const round = makeRound({
            total: hostText.length,
            instructionChars: delegation.length,
            preference: true,
            sections: [
                mk('delegation', delegation),
                mk('preference', pref),
                mk('worker_instructions_header', wiHeader),
                mk('worker_instruction_account', wiAccount, { version: 2 }),
                mk('note_reference', noteFooter),
            ],
        });

        const result = buildObservablePromptSegments({ round, hostText, executionText });
        expect(result.basis).toBe('execution_combined');
        expect(result.segments.map(s => s.text).join('')).toBe(executionText);
        expect(result.segments.map(s => s.source)).toEqual([
            'delegation',
            'preference',
            'worker_instructions_header',
            'worker_instruction_account',
            'note_reference',
            'worker_checkout_rule',
            'worker_closeout_rule',
        ]);
        expect(result.workerAddedChars).toBe(workerCheckout.length + workerCloseout.length);
        expect(result.workerBlocks.map(b => b.source)).toEqual(['worker_checkout_rule', 'worker_closeout_rule']);
    });

    it('preserves raw unclassified text when sections are missing or execution text was rewritten', () => {
        const legacyRound = makeRound({ total: 12, sections: undefined });
        const legacy = buildObservablePromptSegments({ round: legacyRound, hostText: '旧格式正文1234567' });
        expect(legacy.basis).toBe('host_only');
        expect(legacy.segments).toHaveLength(1);
        expect(legacy.segments[0]!.source).toBe('unclassified');
        expect(legacy.segments[0]!.text).toBe('旧格式正文1234567');

        const rewritten = buildObservablePromptSegments({
            round: makeRound({ total: 6, sections: [{ kind: 'delegation', start: 0, end: 6, chars: 6 }] }),
            hostText: '原始文本66',
            executionText: '改写后的正文\n\n【任务收尾回报】结束回报',
        });
        expect(rewritten.basis).toBe('execution_rewritten');
        expect(rewritten.segments.map(s => s.text).join('')).toBe('改写后的正文\n\n【任务收尾回报】结束回报');
        expect(rewritten.segments.map(s => s.source)).toEqual(['unclassified', 'worker_closeout_rule']);
    });

    it('handles unrecognized worker suffix honestly without dropping bytes', () => {
        const suffix = '\n\n未知执行端前置说明\n\n【共享目录协作规则】规则正文';
        const segs = segmentWorkerSuffix(suffix);
        expect(segs.map(s => s.text).join('')).toBe(suffix);
        expect(segs.map(s => s.source)).toEqual(['worker_unclassified', 'worker_checkout_rule']);
    });

    it('keeps scope wording under its observed source, including negation and redispatch', () => {
        expect(restrictionExcerpts([['用户', '重新派一次'], ['交办', '禁止使用工具。'], ['账号', undefined]]))
            .toEqual([{ source: '交办', excerpt: '禁止使用工具' }]);
        expect(restrictionExcerpts([['用户', '不要禁用工具。仅禁止 Shell'], ['Dot', '只读']]))
            .toEqual([{ source: '用户', excerpt: '不要禁用工具。仅禁止 Shell' }, { source: 'Dot', excerpt: '只读' }]);
        expect(restrictionExcerpts([['历史', undefined]])).toEqual([]);
        const suffix = '\n\n【任务收尾回报】规则\n\n【Worker 执行环境】本机';
        expect(segmentWorkerSuffix(suffix).map(s => s.source)).toEqual(['worker_closeout_rule', 'worker_environment']);
    });

    it('never marks missing tool calls as not read or failed', () => {
        const unconfirmed = evaluateNoteAudit({ id: noteA }, undefined, true);
        expect(unconfirmed.status).toBe('unconfirmed');
        expect(unconfirmed.summary).toContain('无法确认');
        expect(unconfirmed.summary).not.toContain('未读取');
        expect(unconfirmed.summary).not.toContain('失败');

        const ok = evaluateNoteAudit({ id: noteA, revision: 2 }, { called: true, success: true, revision: 2 }, true);
        expect(ok.status).toBe('ok');
        expect(ok.summary).toContain('已调用 dot_plan_read');
        expect(ok.summary).toContain('revision 2');

        const partialFailed = evaluateNoteAudit({ id: noteA, revision: 2, failed: true }, { called: true, success: true, revision: 2 }, true);
        expect(partialFailed.status).toBe('partial_failed');
        expect(partialFailed.summary).toContain('revision 2');
        expect(partialFailed.summary).toContain('失败');

        const failedOnly = evaluateNoteAudit({ id: noteB, failed: true }, { called: true, failed: true }, true);
        expect(failedOnly.status).toBe('failed');
        expect(failedOnly.summary).toContain('读取失败');
    });

    it('collects actionable attention items for model override, note issues, and worker additions', () => {
        const round = makeRound({
            notes: [{ id: noteA }, { id: noteB, failed: true }],
            redactedNoteRefs: 1,
        });
        const audits = [
            evaluateNoteAudit({ id: noteA }, undefined, true),
            evaluateNoteAudit({ id: noteB, failed: true }, { called: true, failed: true }, true),
        ];
        const attention = collectAttentionItems({
            round,
            task: {
                status: 'running',
                dispatchSource: 'override',
                dispatchSelection: {
                    suggestion: { agent: 'codex', model: 'gpt-5', effort: 'medium' },
                    host: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
                    worker: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
                    sources: { agent: 'auto', model: 'single', effort: 'single' },
                },
                reason: null,
            },
            noteAudits: audits,
            workerBlockCount: 2,
        });
        expect(attention.map(a => a.nodeId)).toEqual(['model', 'host_injections', 'worker_assembly', 'notes', 'notes']);
        expect(attention[0]!.text).toContain('模型由「本轮单次覆盖」覆盖建议');
    });
});
