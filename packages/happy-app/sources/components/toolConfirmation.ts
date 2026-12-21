import type { DotConfirmationAction, DotConfirmationCard, DotConfirmationKind } from '@slopus/happy-wire';
import type { Message } from '@/sync/typesMessage';

// Legacy protocol regex for pre-structured Hosted Dot confirmations lacking `meta.dotConfirmation`.
// Exit condition: remove once all active hosts emit `meta.dotConfirmation` and no pre-upgrade
// previews remain active (preview TTL is 10-30 minutes).
export const isToolConfirmationCommand = (text: string) =>
    /^确认工具 [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text.trim());

export type ParsedConfirmationPreview = {
    protocol: 'structured' | 'legacy';
    kind: DotConfirmationKind;
    id: string;
    title: string;
    detail: string;
    scope?: 'dot' | 'user';
    token?: string;
    expiresAt?: string;
    /** Legacy command string fallback (only populated for pre-upgrade text previews or fallback echo). */
    command: string;
    card?: DotConfirmationCard;
};

function parseLegacyToolPreview(message: Message): ParsedConfirmationPreview | undefined {
    if (message.kind !== 'agent-text' || message.isThinking || !message.text.startsWith('工具操作需要确认：')) return;
    const match = /^工具操作需要确认：([^\n]+)\n参数：([^\n]+)\n\n(?:核对以上内容后，点击下方按钮确认。预览10分钟内有效。\n\n)?<options>\n<option>([^\n<>]+)<\/option>\n<\/options>$/.exec(message.text);
    if (!match || !isToolConfirmationCommand(match[3])) return;
    return {
        protocol: 'legacy',
        kind: 'mcp-tool',
        id: match[3].slice('确认工具 '.length),
        title: match[1],
        detail: match[2],
        command: match[3],
    };
}

export function toolPreview(message: Message): ParsedConfirmationPreview | undefined {
    if (message.kind !== 'agent-text' || message.isThinking) return;
    const card = message.meta?.dotConfirmation;
    if (card && card.version === 1) {
        const command = card.kind === 'memory' ? `确认记忆 ${card.id}` : `确认工具 ${card.id}`;
        return {
            protocol: 'structured',
            kind: card.kind,
            id: card.id,
            title: card.summary.title,
            detail: card.summary.argsPreview ?? card.summary.detail ?? '',
            scope: card.summary.scope,
            token: card.token,
            expiresAt: card.expiresAt,
            command,
            card,
        };
    }
    return parseLegacyToolPreview(message);
}

export function isStructuredConfirmationMessage(message: { text: string; meta?: { dotConfirmationAction?: DotConfirmationAction } }): boolean {
    return Boolean(message.meta?.dotConfirmationAction?.version === 1 || isToolConfirmationCommand(message.text));
}

export function confirmationEchoLabel(message: { text: string; meta?: { dotConfirmationAction?: DotConfirmationAction } }): string | undefined {
    const action = message.meta?.dotConfirmationAction;
    if (action?.version === 1) {
        return action.kind === 'memory' ? '已发送记忆确认' : '已发送工具确认';
    }
    if (isToolConfirmationCommand(message.text)) return '已发送工具确认';
    return undefined;
}

export type PreviewState = 'check' | 'sent' | 'superseded' | 'unavailable';

// Storage merges socket and history by Relay sequence, with pending user input first.
// Ask the host about each contender in this turn. Delivery order need not be creation order.
export function previewStates(messages: readonly Message[]) {
    const states = new Map<string, PreviewState>();
    let nextUser: { text: string; action?: DotConfirmationAction } | undefined;
    for (const message of messages) {
        if (message.kind === 'user-text') {
            nextUser = { text: message.text.trim(), action: message.meta?.dotConfirmationAction };
            continue;
        }
        const preview = toolPreview(message);
        if (!preview || message.kind !== 'agent-text') continue;
        if (message.meta?.sentFrom !== 'testloop-assistant') {
            states.set(message.id, 'unavailable');
            continue;
        }
        if (nextUser === undefined) {
            states.set(message.id, 'check');
            continue;
        }
        const matchedStructured = preview.protocol === 'structured'
            && nextUser.action?.version === 1
            && nextUser.action.kind === preview.kind
            && nextUser.action.id === preview.id
            && nextUser.action.action === 'confirm'
            && nextUser.action.token === preview.token;
        const matchedLegacy = nextUser.text === preview.command;
        states.set(message.id, matchedStructured || matchedLegacy ? 'sent' : 'superseded');
    }
    return states;
}
