import type { Message } from '@/sync/typesMessage';

export const isToolConfirmationCommand = (text: string) =>
    /^确认工具 [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text.trim());

export function toolPreview(message: Message) {
    if (message.kind !== 'agent-text' || message.isThinking || !message.text.startsWith('工具操作需要确认：')) return;
    const match = /^工具操作需要确认：([^\n]+)\n参数：([^\n]+)\n\n(?:核对以上内容后，点击下方按钮确认。预览10分钟内有效。\n\n)?<options>\n<option>([^\n<>]+)<\/option>\n<\/options>$/.exec(message.text);
    if (!match || !isToolConfirmationCommand(match[3])) return;
    return { tool: match[1], args: match[2], command: match[3] };
}

export type PreviewState = 'check' | 'sent' | 'superseded' | 'unavailable';

// Storage merges socket and history by Relay sequence, with pending user input first.
// Ask the host about each contender in this turn. Delivery order need not be creation order.
export function previewStates(messages: readonly Message[]) {
    const states = new Map<string, PreviewState>();
    let nextUser: string | undefined;
    for (const message of messages) {
        if (message.kind === 'user-text') {
            nextUser = message.text.trim();
            continue;
        }
        const preview = toolPreview(message);
        if (!preview || message.kind !== 'agent-text') continue;
        states.set(message.id, message.meta?.sentFrom !== 'testloop-assistant' ? 'unavailable'
            : nextUser === undefined ? 'check' : nextUser === preview.command ? 'sent' : 'superseded');
    }
    return states;
}
