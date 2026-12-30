import { describe, expect, it } from 'vitest';
import { parseMarkdown } from './parseMarkdown';

const item = (spans: { styles: string[]; text: string; url: string | null }[]) => ({
    depth: 0,
    spans,
});

describe('parseMarkdown', () => {
    it('preserves prose line breaks, whitespace, links and code for a static report', () => {
        const url = 'https://example.com/path?a=1&b=2';
        const markdown = '保留已收到的输出，并中断原生旧轮。  \n  保留  空格。\n\n下一段\n\n- ' + url + '\n\n```text\n  a  b\n```';
        const blocks = parseMarkdown(markdown, true);
        expect(blocks.map(block => block.type)).toEqual(['text', 'text', 'list', 'code-block']);
        expect(blocks[0]).toEqual({ type: 'text', content: [
            { text: '保留已收到的输出，并中断原生旧轮。  ', styles: [], url: null },
            { text: '\n', styles: [], url: null },
            { text: '  保留  空格。', styles: [], url: null },
        ] });
        expect(blocks[2]).toEqual({ type: 'list', items: [item([{ text: url, styles: [], url }])] });
        expect(blocks[3]).toEqual({ type: 'code-block', language: 'text', content: '  a  b' });
        expect(parseMarkdown(markdown).map(block => block.type)).toEqual(['text', 'text', 'text', 'list', 'code-block']);
    });

    it('parses unordered lists across common markdown bullet markers and preserves clickable links', () => {
        const blocks = parseMarkdown([
            '* first item',
            '+ second item with [docs](https://example.com/docs)',
            '- third item with https://example.com/raw.',
        ].join('\n'));

        expect(blocks).toHaveLength(1);
        expect(blocks[0]?.type).toBe('list');

        if (blocks[0]?.type !== 'list') {
            throw new Error('Expected markdown list block');
        }

        expect(blocks[0].items).toHaveLength(3);
        expect(blocks[0].items[1]).toEqual(item([
            { styles: [], text: 'second item with ', url: null },
            { styles: [], text: 'docs', url: 'https://example.com/docs' },
        ]));
        expect(blocks[0].items[2]).toEqual(item([
            { styles: [], text: 'third item with ', url: null },
            { styles: [], text: 'https://example.com/raw', url: 'https://example.com/raw' },
            { styles: [], text: '.', url: null },
        ]));
    });

    it('parses standalone markdown image blocks', () => {
        const blocks = parseMarkdown('![Markdown renderable image](data:image/png;base64,abc123)');

        expect(blocks).toEqual([
            {
                type: 'image',
                alt: 'Markdown renderable image',
                url: 'data:image/png;base64,abc123',
            },
        ]);
    });

    it('parses attachment images in bullet lists, numbered lists, and paragraphs while preserving inline code', () => {
        const refA = 'sessions/cmy9w043h3ceaql1p923pbqqz/attachments/e9929ebb-5c4b-4d9f-8e3f-b2e2dfdd220f.enc';
        const refB = 'sessions/cmy9w043h3ceaql1p923pbqqz/attachments/43f20b38-4cec-4095-8f33-d0a3ea3dc238.enc';
        const blocks = parseMarkdown([
            `- ![选文菜单](${refA})`,
            `1. 收件箱：![收件箱](${refB})`,
            `示例语法：\`![选文菜单](${refA})\``,
        ].join('\n'));

        expect(blocks).toEqual([
            { type: 'image', alt: '选文菜单', url: refA },
            { type: 'numbered-list', items: [{ number: 1, depth: 0, spans: [{ styles: [], text: '收件箱：', url: null }] }] },
            { type: 'image', alt: '收件箱', url: refB },
            {
                type: 'text',
                content: [
                    { styles: [], text: '示例语法：', url: null },
                    { styles: ['code'], text: `![选文菜单](${refA})`, url: null },
                ],
            },
        ]);
    });

    it('auto-linkifies bare URLs in text blocks', () => {
        const blocks = parseMarkdown('Visit https://example.com/docs for more.');

        expect(blocks).toHaveLength(1);
        expect(blocks[0]?.type).toBe('text');

        if (blocks[0]?.type !== 'text') {
            throw new Error('Expected markdown text block');
        }

        expect(blocks[0].content).toEqual([
            { styles: [], text: 'Visit ', url: null },
            { styles: [], text: 'https://example.com/docs', url: 'https://example.com/docs' },
            { styles: [], text: ' for more.', url: null },
        ]);
    });
});
