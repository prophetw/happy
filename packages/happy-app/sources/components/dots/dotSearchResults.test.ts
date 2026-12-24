import { expect, it } from 'vitest';
import type { Message } from '@/sync/typesMessage';
import { searchMessages } from './dotSearchResults';

it('matches visible Chinese text and mixed case, omitting thinking, hidden input and tools', () => {
    const common = { createdAt: 1, localId: null };
    const messages: Message[] = [
        { ...common, kind: 'user-text', id: '1', text: '隐藏内容', displayText: '蓝鲸 ABC' },
        { ...common, kind: 'agent-text', id: '2', text: '蓝鲸 ABC', isThinking: true },
        { ...common, kind: 'agent-text', id: '3', text: '蓝鲸 abc 的报告' },
        { ...common, kind: 'tool-call', id: '4', children: [], tool: {
            name: '蓝鲸 abc', state: 'completed', input: {}, createdAt: 1, startedAt: null, completedAt: null, description: null,
        } },
    ];
    expect(searchMessages(messages, '蓝鲸 abc').map(hit => hit.id)).toEqual(['1', '3']);
    expect(searchMessages(messages, '隐藏')).toEqual([]);
    expect(searchMessages(messages, '')).toEqual([]);
});
