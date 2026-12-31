import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-crypto', () => ({ randomUUID: () => '11111111-1111-4111-8111-111111111111' }));
vi.mock('./apiSocket', () => ({ apiSocket: { sessionRPC: vi.fn() } }));
vi.mock('./dotsWorkspaceCommand', () => ({ dotsCommandRequest: (fn: () => unknown) => fn() }));

import { extractChatDotFiles } from './dotFiles';
import { noteDisplayTitle } from './dotPlans';

describe('dotFiles and dotPlans helpers', () => {
    it('derives readable titles for untitled notes from first non-empty line', () => {
        expect(noteDisplayTitle('显式标题', '正文')).toBe('显式标题');
        expect(noteDisplayTitle('', '## 快速草稿\nhttps://example.com')).toBe('快速草稿');
        expect(noteDisplayTitle('   ', '\n  https://example.com/a  ')).toBe('https://example.com/a');
        expect(noteDisplayTitle('', '```text\n  [Client] ---> [Gateway]\n```')).toBe('[Client] ---> [Gateway]');
        expect(noteDisplayTitle('', '   ')).toBe('无标题随记');
    });

    it('extracts deduplicated chat happy-file attachments with display names', () => {
        const ref1 = 'happy-file:sessA/11111111-2222-3333-4444-555555555555';
        const ref2 = 'happy-file:sessA/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
        const items = extractChatDotFiles([
            {
                kind: 'user-text',
                id: 'm1',
                localId: null,
                createdAt: 1000,
                text: `请看附件\n\n【用户附件】...\n${ref1}\n${ref2}`,
                displayText: '📎 `需求.md` 📎 `数据.csv`\n\n请看附件',
            } as any,
            {
                kind: 'user-text',
                id: 'm2',
                localId: null,
                createdAt: 2000,
                text: `再引用一次\n${ref1}`,
                displayText: '📎 `需求.md`\n\n再引用一次',
            } as any,
        ], 'sessA');
        expect(items).toHaveLength(2);
        expect(items.map(i => [i.name, i.ref, i.source])).toEqual([
            ['需求.md', ref1, 'chat'],
            ['数据.csv', ref2, 'chat'],
        ]);
    });
});
