import type { Message } from '@/sync/typesMessage';

export function searchMessages(messages: readonly Message[], query: string) {
    const hits: { id: string; kind: string; text: string }[] = [];
    if (!query) return hits;
    for (const message of messages) {
        const text = message.kind === 'user-text' ? message.displayText || message.text
            : message.kind === 'agent-text' && !message.isThinking ? message.text : '';
        const index = text.toLowerCase().indexOf(query);
        if (index < 0) continue;
        const start = Math.max(0, index - 18);
        hits.push({ id: message.id, kind: message.kind === 'user-text' ? '用户消息' : 'Dot 回复',
            text: (start ? '…' : '') + text.slice(start, index + query.length + 72).replace(/\s+/g, ' ') });
    }
    return hits;
}
