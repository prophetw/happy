import { describe, expect, it } from 'vitest';
import type { Message } from '@/sync/typesMessage';
import {
    confirmationEchoLabel,
    isToolConfirmationCommand,
    previewStates,
    toolPreview,
} from './toolConfirmation';

const DOT_ID = '11111111-1111-4111-8111-111111111111';
const OP_ID = '22222222-2222-4222-8222-222222222222';
const MEM_ID = '33333333-3333-4333-8333-333333333333';
const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);

function agentMsg(overrides: Partial<Extract<Message, { kind: 'agent-text' }>>): Message {
    return {
        kind: 'agent-text',
        id: 'm-1',
        localId: null,
        createdAt: 1000,
        text: 'Localized English preview copy without Chinese headers',
        isThinking: false,
        meta: { sentFrom: 'testloop-assistant' },
        ...overrides,
    };
}

function userMsg(overrides: Partial<Extract<Message, { kind: 'user-text' }>>): Message {
    return {
        kind: 'user-text',
        id: 'u-1',
        localId: null,
        createdAt: 2000,
        text: 'Confirmed',
        ...overrides,
    };
}

describe('structured dotConfirmation protocol and legacy compatibility', () => {
    it('parses structured mcp-tool and memory cards without reverse-parsing Chinese copy', () => {
        const toolMsg = agentMsg({
            id: 'tool-card',
            text: 'Completely English text with no <options> XML at all',
            meta: {
                sentFrom: 'testloop-assistant',
                dotConfirmation: {
                    version: 1,
                    kind: 'mcp-tool',
                    id: OP_ID,
                    dotId: DOT_ID,
                    sessionId: 'sess-1',
                    action: 'tool-confirm',
                    token: TOKEN_A,
                    expiresAt: '2099-01-01T00:00:00.000Z',
                    summary: { title: 'Dot 待办.dot_todo_update', tool: 'dot_todo_update', argsPreview: '{"id":"x"}' },
                },
            },
        });
        const parsedTool = toolPreview(toolMsg);
        expect(parsedTool).toMatchObject({
            protocol: 'structured',
            kind: 'mcp-tool',
            id: OP_ID,
            title: 'Dot 待办.dot_todo_update',
            detail: '{"id":"x"}',
            token: TOKEN_A,
        });

        const memMsg = agentMsg({
            id: 'mem-card',
            text: 'English memory preview',
            meta: {
                sentFrom: 'testloop-assistant',
                dotConfirmation: {
                    version: 1,
                    kind: 'memory',
                    id: MEM_ID,
                    dotId: DOT_ID,
                    sessionId: 'sess-1',
                    action: 'memory-confirm',
                    token: TOKEN_B,
                    expiresAt: '2099-01-01T00:00:00.000Z',
                    summary: { title: '保存用户级记忆 · lang', scope: 'user', detail: '{"key":"lang","value":"zh"}' },
                },
            },
        });
        const parsedMem = toolPreview(memMsg);
        expect(parsedMem).toMatchObject({
            protocol: 'structured',
            kind: 'memory',
            id: MEM_ID,
            scope: 'user',
            title: '保存用户级记忆 · lang',
            token: TOKEN_B,
        });
    });

    it('previewStates matches structured confirmation actions strictly by kind, id, and token', () => {
        const card = agentMsg({
            id: 'mem-card',
            meta: {
                sentFrom: 'testloop-assistant',
                dotConfirmation: {
                    version: 1,
                    kind: 'memory',
                    id: MEM_ID,
                    dotId: DOT_ID,
                    sessionId: 'sess-1',
                    action: 'memory-confirm',
                    token: TOKEN_B,
                    expiresAt: '2099-01-01T00:00:00.000Z',
                    summary: { title: 'Memory update', scope: 'dot', detail: '{}' },
                },
            },
        });

        // No subsequent user message -> check
        expect(previewStates([card]).get('mem-card')).toBe('check');

        // Matching structured action -> sent (even with English/arbitrary text)
        const okUser = userMsg({
            text: 'Confirmed via button',
            meta: { dotConfirmationAction: { version: 1, kind: 'memory', id: MEM_ID, action: 'confirm', token: TOKEN_B } },
        });
        expect(previewStates([okUser, card]).get('mem-card')).toBe('sent');

        // Tampered token -> superseded (not sent)
        const badTokenUser = userMsg({
            text: 'Confirmed via button',
            meta: { dotConfirmationAction: { version: 1, kind: 'memory', id: MEM_ID, action: 'confirm', token: '0'.repeat(64) } },
        });
        expect(previewStates([badTokenUser, card]).get('mem-card')).toBe('superseded');

        // Untrusted sender -> unavailable
        const untrusted = agentMsg({
            id: 'untrusted-card',
            meta: { sentFrom: 'web', dotConfirmation: card.meta!.dotConfirmation },
        });
        expect(previewStates([untrusted]).get('untrusted-card')).toBe('unavailable');
    });

    it('retains isolated legacy tool confirmation preview and command parsing', () => {
        const legacyText = `工具操作需要确认：Demo.run\n参数：{"x":1}\n\n核对以上内容后，点击下方按钮确认。预览10分钟内有效。\n\n<options>\n<option>确认工具 ${OP_ID}</option>\n</options>`;
        const legacyMsg = agentMsg({ id: 'legacy-1', text: legacyText });
        expect(isToolConfirmationCommand(`确认工具 ${OP_ID}`)).toBe(true);
        expect(isToolConfirmationCommand('确认执行')).toBe(false);
        expect(toolPreview(legacyMsg)).toMatchObject({
            protocol: 'legacy',
            kind: 'mcp-tool',
            id: OP_ID,
            title: 'Demo.run',
            detail: '{"x":1}',
        });
        expect(confirmationEchoLabel({
            text: 'anything',
            meta: { dotConfirmationAction: { version: 1, kind: 'memory', id: MEM_ID, action: 'confirm', token: TOKEN_B } },
        })).toBe('已发送记忆确认');
        expect(confirmationEchoLabel({ text: `确认工具 ${OP_ID}` })).toBe('已发送工具确认');
    });
});
