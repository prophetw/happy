import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
    buildThreadContinuationItems,
    findCodexThreadRolloutFiles,
    isThreadReadTimeoutError,
    measureCodexRolloutBytes,
    pruneRetiredCodexRolloutFiles,
} from './hostedThreadMaintenance';
import type { HostedState } from './hostedDotState';
import type { ThreadTurn } from './codexAppServerTypes';

describe('hostedThreadMaintenance', () => {
    it('measures and prunes only matching retired rollout files while skipping active and symlink files', () => {
        const home = mkdtempSync(join(tmpdir(), 'hosted-maint-'));
        try {
            const dayDir = join(home, 'sessions', '2026', '12', '08');
            mkdirSync(dayDir, { recursive: true });
            const oldFile = join(dayDir, 'rollout-2026-12-08T01-old-thread-1.jsonl');
            const activeFile = join(dayDir, 'rollout-2026-12-08T02-new-thread-2.jsonl');
            const otherFile = join(dayDir, 'rollout-2026-12-08T03-thread-10.jsonl');
            const symlinkTarget = join(home, 'keep-secret.jsonl');
            writeFileSync(symlinkTarget, 'do-not-delete');
            const linkFile = join(dayDir, 'rollout-2026-12-08T04-old-thread-1.jsonl');
            symlinkSync(symlinkTarget, linkFile);
            writeFileSync(oldFile, 'x'.repeat(2048));
            writeFileSync(activeFile, 'y'.repeat(1024));
            writeFileSync(otherFile, 'z'.repeat(512));

            expect(findCodexThreadRolloutFiles(home, 'old-thread-1').map(f => f.path)).toEqual([oldFile]);
            expect(measureCodexRolloutBytes(home, 'old-thread-1')).toBe(2048);

            // Safety: active threadId must never be unlinked.
            expect(pruneRetiredCodexRolloutFiles(home, 'old-thread-1', 'old-thread-1')).toBe(0);
            expect(existsSync(oldFile)).toBe(true);

            // Prune retired thread rollout only.
            expect(pruneRetiredCodexRolloutFiles(home, 'old-thread-1', 'new-thread-2')).toBe(2048);
            expect(existsSync(oldFile)).toBe(false);
            expect(existsSync(activeFile)).toBe(true);
            expect(existsSync(otherFile)).toBe(true);
            expect(existsSync(symlinkTarget)).toBe(true);
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it('builds bounded continuation items with compaction summary, recent turns, and fallback state', () => {
        const baseState = {
            version: 1,
            binding: 'b',
            epoch: 0,
            threadId: 'old-t',
            creating: false,
            afterSeq: 10,
            status: 'ready',
            error: null,
            inputs: [
                { epoch: 0, seq: 1, id: 'in-1', text: '旧问题', delivery: 'queue', status: 'completed' },
            ],
            outputs: [
                { localId: 'hosted:0:1', envelope: { role: 'agent', ev: { t: 'text', text: '旧回答' } }, sent: true },
            ],
            outputReceipts: [],
            controls: [],
        } satisfies HostedState;

        const turns: ThreadTurn[] = [
            {
                id: 't1',
                status: 'completed',
                items: [{ type: 'contextCompaction', id: 'cmp-1', summary: 'Earlier tasks created PR #12.' }],
            },
            {
                id: 't2',
                status: 'completed',
                items: [
                    { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: '<happy-system>ignored</happy-system>\n检查进度' }] },
                    { type: 'agentMessage', id: 'a2', text: '全部测试已通过。' },
                ],
            },
        ];

        const items = buildThreadContinuationItems(turns, baseState);
        expect(items.length).toBe(4);
        expect(items[0]).toEqual({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '早期对话压缩摘要：\nEarlier tasks created PR #12.' }] });
        expect(items[1]).toEqual({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '检查进度' }] });
        expect(items[2]).toEqual({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '全部测试已通过。' }] });
        expect(items[3]?.role).toBe('developer');
        expect(items[3]?.content[0]?.text).not.toContain('Earlier tasks created PR #12.');
        expect(Buffer.byteLength(JSON.stringify(items))).toBeLessThanOrEqual(24 * 1024);

        const fallback = buildThreadContinuationItems(undefined, baseState);
        expect(fallback.some(item => item.role === 'user' && item.content[0]?.text.includes('旧问题'))).toBe(true);
        expect(fallback.some(item => item.role === 'assistant' && item.content[0]?.text.includes('旧回答'))).toBe(true);
        expect(isThreadReadTimeoutError(new Error('thread/read timed out after 120000ms (id=7)'))).toBe(true);
    });
});
