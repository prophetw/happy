import { describe, expect, it } from 'vitest';
import {
    extractDomMarkdownSelection,
    formatInlineMarkdown,
    sliceMarkdownSelection,
    wrapCodeFence,
} from './markdownSelection';

// Minimal DOM tree & Range implementation for Node Vitest matching DOM tree-order comparePoint.
class FakeNode {
    parentElement: FakeElement | null = null;
    childNodes: FakeNode[] = [];
    constructor(readonly nodeType: number) {}
    get parentNode() { return this.parentElement; }
}

class FakeText extends FakeNode {
    constructor(public data: string) { super(3); }
}

class FakeElement extends FakeNode {
    readonly tagName: string;
    readonly attrs = new Map<string, string>();
    readonly dataset: Record<string, string>;

    constructor(tag: string, attrs: Record<string, string> = {}, children: Array<FakeNode | string> = []) {
        super(1);
        this.tagName = tag.toUpperCase();
        for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
        this.dataset = new Proxy({}, {
            get: (_t, prop) => {
                if (typeof prop !== 'string') return undefined;
                const attr = 'data-' + prop.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
                return this.attrs.get(attr);
            },
        });
        for (const child of children) this.append(child);
    }

    append(child: FakeNode | string) {
        const node = typeof child === 'string' ? new FakeText(child) : child;
        node.parentElement = this;
        this.childNodes.push(node);
        return node;
    }

    getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    contains(target: FakeNode): boolean {
        let cur: FakeNode | null = target;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentElement;
        }
        return false;
    }

    matches(selector: string): boolean {
        return selector.split(',').some(raw => {
            const s = raw.trim();
            if (!s) return false;
            if (s.startsWith('[') && s.endsWith(']')) {
                const inner = s.slice(1, -1);
                const eq = inner.indexOf('=');
                if (eq === -1) return this.attrs.has(inner);
                const name = inner.slice(0, eq).trim();
                const val = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
                return this.attrs.get(name) === val;
            }
            return this.tagName === s.toUpperCase();
        });
    }

    closest(selector: string): FakeElement | null {
        let cur: FakeElement | null = this;
        while (cur) {
            if (cur.matches(selector)) return cur;
            cur = cur.parentElement;
        }
        return null;
    }

    querySelectorAll(selector: string): FakeElement[] {
        const out: FakeElement[] = [];
        const walk = (node: FakeElement) => {
            for (const child of node.childNodes) {
                if (child instanceof FakeElement) {
                    if (child.matches(selector)) out.push(child);
                    walk(child);
                }
            }
        };
        walk(this);
        return out;
    }

    querySelector(selector: string): FakeElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }
}

function pathOf(node: FakeNode): number[] {
    const path: number[] = [];
    let cur: FakeNode | null = node;
    while (cur?.parentElement) {
        path.push(cur.parentElement.childNodes.indexOf(cur));
        cur = cur.parentElement;
    }
    return path.reverse();
}

function compareBoundary(aNode: FakeNode, aOffset: number, bNode: FakeNode, bOffset: number): number {
    if (aNode === bNode) return Math.sign(aOffset - bOffset);
    const pa = pathOf(aNode);
    const pb = pathOf(bNode);
    const minLen = Math.min(pa.length, pb.length);
    for (let i = 0; i < minLen; i++) {
        if (pa[i] !== pb[i]) return Math.sign(pa[i] - pb[i]);
    }
    if (pa.length < pb.length) {
        // aNode is an ancestor of bNode; compare aOffset against child index pb[pa.length]
        return aOffset <= pb[pa.length] ? -1 : 1;
    }
    // bNode is an ancestor of aNode
    return pa[pb.length] < bOffset ? -1 : 1;
}

function makeRange(startContainer: FakeNode, startOffset: number, endContainer: FakeNode, endOffset: number): Range {
    return {
        startContainer,
        startOffset,
        endContainer,
        endOffset,
        comparePoint(node: Node, offset: number) {
            const target = node as unknown as FakeNode;
            if (compareBoundary(target, offset, startContainer, startOffset) < 0) return -1;
            if (compareBoundary(target, offset, endContainer, endOffset) > 0) return 1;
            return 0;
        },
    } as unknown as Range;
}

const el = (tag: string, attrs: Record<string, string>, ...children: Array<FakeNode | string>) =>
    new FakeElement(tag, attrs, children);

describe('markdownSelection', () => {
    it('preserves heading level, text fenced ASCII topology, indentation, bold legend and excludes UI buttons & unselected blocks', () => {
        const beforeText = new FakeText('未选前文');
        const headingText = new FakeText('网络拓扑图');
        const topologyCode = [
            '  [Internet]',
            '      |',
            '  +--------+       +----------+',
            '  | Router |-------|  Switch  |',
            '  +--------+       +----------+',
        ].join('\n');
        const codeText = new FakeText(topologyCode);
        const boldLegend = new FakeText('图例');
        const legendColon = new FakeText('：');
        const legendInlineCode = new FakeText('---');
        const legendTail = new FakeText(' 表示直连，详见 ');
        const legendLink = new FakeText('架构说明');
        const afterText = new FakeText('未选后文');

        const root = el('div', { 'data-dot-clip': '{}' },
            el('div', { 'data-md-block': 'text' }, beforeText),
            el('div', { 'data-md-block': 'header', 'data-md-level': '3' }, headingText),
            el('div', { 'data-md-block': 'code', 'data-md-lang': 'text' },
                el('div', { 'data-testid': 'code-language' }, 'text'),
                el('div', { 'data-md-code-body': '1' }, el('span', {}, codeText)),
                el('div', { 'data-testid': 'code-copy' }, el('button', {}, 'Copy')),
            ),
            el('div', { 'data-md-block': 'text' },
                el('span', { 'data-md-styles': 'bold' }, boldLegend),
                legendColon,
                el('span', { 'data-md-styles': 'code' }, legendInlineCode),
                legendTail,
                el('span', { 'data-md-href': 'https://example.com/arch' }, legendLink),
            ),
            el('div', { 'data-md-block': 'text' }, afterText),
        );

        const range = makeRange(headingText, 0, legendLink, legendLink.data.length);
        const md = extractDomMarkdownSelection(root as unknown as HTMLElement, range);
        expect(md).toBe([
            '### 网络拓扑图',
            '',
            '```text',
            topologyCode,
            '```',
            '',
            '**图例**：`---` 表示直连，详见 [架构说明](https://example.com/arch)',
        ].join('\n'));
        expect(md).not.toContain('未选前文');
        expect(md).not.toContain('未选后文');
        expect(md).not.toContain('Copy');
    });

    it('completes fence and language when only part of a code block is selected', () => {
        const line1 = new FakeText('  [WAN]\n');
        const line2 = new FakeText('    |\n');
        const line3 = new FakeText('  [LAN]');
        const root = el('div', { 'data-dot-clip': '{}' },
            el('div', { 'data-md-block': 'code', 'data-md-lang': 'text' },
                el('div', { 'data-testid': 'code-language' }, 'text'),
                el('div', { 'data-md-code-body': '1' },
                    el('span', {}, line1),
                    el('span', {}, line2),
                    el('span', {}, line3),
                ),
            ),
        );

        // Partial selection spanning lines 2..3 only
        const range = makeRange(line2, 0, line3, line3.data.length);
        expect(extractDomMarkdownSelection(root as unknown as HTMLElement, range)).toBe(
            '```text\n    |\n  [LAN]\n```',
        );
    });

    it('preserves nested lists, ordered lists, links and excludes list markers', () => {
        const item1 = new FakeText('第一项');
        const item2 = new FakeText('子项 ');
        const link2 = new FakeText('https://example.com/docs');
        const num1 = new FakeText('步骤一');
        const num2 = new FakeText('步骤二');

        const root = el('div', { 'data-dot-clip': '{}' },
            el('div', { 'data-md-block': 'list-item', 'data-md-list': 'ul', 'data-md-depth': '0' },
                el('span', { 'data-testid': 'markdown-marker' }, '•'),
                el('span', {}, item1),
            ),
            el('div', { 'data-md-block': 'list-item', 'data-md-list': 'ul', 'data-md-depth': '1' },
                el('span', { 'data-testid': 'markdown-marker' }, '◦'),
                el('span', {}, item2, el('span', { 'data-md-href': 'https://example.com/docs' }, link2)),
            ),
            el('div', { 'data-md-block': 'list-item', 'data-md-list': 'ol', 'data-md-depth': '0', 'data-md-num': '1' },
                el('span', { 'data-testid': 'markdown-marker' }, '1.'),
                el('span', {}, num1),
            ),
            el('div', { 'data-md-block': 'list-item', 'data-md-list': 'ol', 'data-md-depth': '0', 'data-md-num': '2' },
                el('span', { 'data-testid': 'markdown-marker' }, '2.'),
                el('span', {}, num2),
            ),
        );

        const range = makeRange(item1, 0, num2, num2.data.length);
        expect(extractDomMarkdownSelection(root as unknown as HTMLElement, range)).toBe([
            '- 第一项',
            '  - 子项 https://example.com/docs',
            '',
            '1. 步骤一',
            '2. 步骤二',
        ].join('\n'));
    });

    it('preserves markdown tables for multi-cell selection and returns plain inline markdown for single-cell selection', () => {
        const h1 = new FakeText('节点');
        const h2 = new FakeText('地址');
        const r1c1 = new FakeText('Router');
        const r1c2 = new FakeText('10.0.0.1');
        const r2c1 = new FakeText('Switch');
        const r2c2 = new FakeText('10.0.0.2');

        const root = el('div', { 'data-dot-clip': '{}' },
            el('div', { 'data-md-block': 'table' },
                el('div', { 'data-md-table-row': 'header' },
                    el('div', { 'data-md-table-cell': '1' }, h1),
                    el('div', { 'data-md-table-cell': '1' }, h2),
                ),
                el('div', { 'data-md-table-row': 'data' },
                    el('div', { 'data-md-table-cell': '1' }, r1c1),
                    el('div', { 'data-md-table-cell': '1' }, el('span', { 'data-md-styles': 'code' }, r1c2)),
                ),
                el('div', { 'data-md-table-row': 'data' },
                    el('div', { 'data-md-table-cell': '1' }, r2c1),
                    el('div', { 'data-md-table-cell': '1' }, el('span', { 'data-md-styles': 'bold' }, r2c2)),
                ),
            ),
        );

        // Full table
        expect(extractDomMarkdownSelection(root as unknown as HTMLElement, makeRange(h1, 0, r2c2, r2c2.data.length))).toBe([
            '| 节点 | 地址 |',
            '| --- | --- |',
            '| Router | `10.0.0.1` |',
            '| Switch | **10.0.0.2** |',
        ].join('\n'));

        // Data rows only (does not drag in unselected header text)
        const dataOnly = extractDomMarkdownSelection(root as unknown as HTMLElement, makeRange(r1c1, 0, r2c2, r2c2.data.length));
        expect(dataOnly).toBe([
            '|  |  |',
            '| --- | --- |',
            '| Router | `10.0.0.1` |',
            '| Switch | **10.0.0.2** |',
        ].join('\n'));
        expect(dataOnly).not.toContain('节点');

        // Single cell only
        expect(extractDomMarkdownSelection(root as unknown as HTMLElement, makeRange(r1c2, 0, r1c2, r1c2.data.length))).toBe('`10.0.0.1`');
    });

    it('falls back to raw text with preserved indentation when no markdown blocks exist', () => {
        const plain = new FakeText('  A---B\n    |\n    C');
        const root = el('div', { 'data-dot-clip': '{}' }, el('span', {}, plain));
        expect(extractDomMarkdownSelection(root as unknown as HTMLElement, makeRange(plain, 0, plain, plain.data.length)))
            .toBe('  A---B\n    |\n    C');
    });

    it('completes fences in raw markdown slices for partial code selections (iOS)', () => {
        const source = [
            '### 拓扑',
            '',
            '```text',
            '  A --- B',
            '    |',
            '    C',
            '```',
            '',
            '**图例**：说明',
        ].join('\n');

        // Strictly inside code block
        const startA = source.indexOf('  A --- B');
        const endPipe = source.indexOf('    |') + '    |'.length;
        expect(sliceMarkdownSelection(source, startA, endPipe)).toBe('```text\n  A --- B\n    |\n```');

        // Starting before fence and ending mid-code
        expect(sliceMarkdownSelection(source, 0, endPipe)).toBe('### 拓扑\n\n```text\n  A --- B\n    |\n```');

        // Starting mid-code and ending after fence
        const startPipe = source.indexOf('    |');
        expect(sliceMarkdownSelection(source, startPipe, source.length)).toBe('```text\n    |\n    C\n```\n\n**图例**：说明');

        // Full selection including both fences does not double-wrap
        expect(sliceMarkdownSelection(source, 0, source.length)).toBe(source);
    });

    it('uses longer backtick fence when code itself contains triple backticks', () => {
        expect(wrapCodeFence('const s = "```";', 'ts')).toBe('````ts\nconst s = "```";\n````');
        expect(formatInlineMarkdown('a`b', ['code'], null)).toBe('``a`b``');
    });
});
