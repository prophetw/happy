import { describe, expect, it } from 'vitest';
import { compareMessagesDesc, Message, PENDING_SORT_OFFSET } from './typesMessage';

describe('compareMessagesDesc', () => {
    it('orders rapid same-millisecond and slightly clock-skewed server messages strictly by server seq', () => {
        const messages: Message[] = [
            { kind: 'agent-text', id: 'm1', localId: null, seq: 10, createdAt: 1000, text: 'BURST-06' },
            { kind: 'agent-text', id: 'm3', localId: null, seq: 12, createdAt: 1000, text: 'BURST-08' },
            { kind: 'agent-text', id: 'm2', localId: null, seq: 11, createdAt: 1001, text: 'BURST-07' },
            { kind: 'agent-text', id: 'm4', localId: null, seq: 13, createdAt: 1002, text: 'BURST-09' },
        ];
        const sorted = [...messages].sort(compareMessagesDesc);
        // Newest-first (index 0 = newest)
        expect(sorted.map((m) => (m.kind === 'agent-text' ? m.text : ''))).toEqual([
            'BURST-09',
            'BURST-08',
            'BURST-07',
            'BURST-06',
        ]);
    });

    it('preserves pending user message pinning and settled sortAt placement over seq', () => {
        const olderAgent: Message = { kind: 'agent-text', id: 'a1', localId: null, seq: 20, createdAt: 2000, text: 'reply' };
        const pendingUser: Message = {
            kind: 'user-text',
            id: 'u1',
            localId: 'loc-1',
            seq: 18,
            createdAt: 1500,
            sortAt: 1500 + PENDING_SORT_OFFSET,
            pending: true,
            text: 'queued prompt',
        };
        const settledUser: Message = {
            kind: 'user-text',
            id: 'u2',
            localId: 'loc-2',
            seq: 15,
            createdAt: 1000,
            sortAt: 3000,
            text: 'accepted later',
        };
        const sorted = [olderAgent, settledUser, pendingUser].sort(compareMessagesDesc);
        expect(sorted.map((m) => m.id)).toEqual(['u1', 'u2', 'a1']);
    });

    it('falls back to createdAt and deterministic id when seq is absent', () => {
        const a: Message = { kind: 'agent-text', id: 'a', localId: null, createdAt: 1000, text: 'a' };
        const b: Message = { kind: 'agent-text', id: 'b', localId: null, createdAt: 1000, text: 'b' };
        const c: Message = { kind: 'agent-text', id: 'c', localId: null, createdAt: 1005, text: 'c' };
        expect([a, b, c].sort(compareMessagesDesc).map((m) => m.id)).toEqual(['c', 'b', 'a']);
    });
});
