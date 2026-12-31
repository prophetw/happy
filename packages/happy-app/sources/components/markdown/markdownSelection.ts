import type { MarkdownSpan } from './parseMarkdown';

const IGNORED_SELECTOR = 'button, [role="button"], [data-testid="code-copy"], [data-testid="code-language"], [data-testid="markdown-marker"], [aria-hidden="true"]';

export type MarkdownBlockDataSet = Record<string, string>;

export function markdownSpanDataSet(span: MarkdownSpan): MarkdownBlockDataSet | undefined {
    const data: MarkdownBlockDataSet = {};
    if (span.styles.length > 0) data.mdStyles = span.styles.join(',');
    if (span.url) data.mdHref = span.url;
    return Object.keys(data).length > 0 ? data : undefined;
}

export function wrapCodeFence(code: string, language?: string | null): string {
    const lang = (language ?? '').trim();
    const runs = code.match(/`+/g);
    const maxBackticks = runs ? Math.max(...runs.map(r => r.length)) : 0;
    const fence = '`'.repeat(Math.max(3, maxBackticks + 1));
    const body = code.endsWith('\n') ? code.slice(0, -1) : code;
    return `${fence}${lang}\n${body}\n${fence}`;
}

function formatInlineCode(text: string): string {
    const runs = text.match(/`+/g);
    const ticks = '`'.repeat((runs ? Math.max(...runs.map(r => r.length)) : 0) + 1);
    const pad = text.startsWith('`') || text.endsWith('`')
        || (text.startsWith(' ') && text.endsWith(' ') && text.trim().length > 0);
    return pad ? `${ticks} ${text} ${ticks}` : `${ticks}${text}${ticks}`;
}

function wrapDelimiter(text: string, delimiter: string): string {
    if (!text.trim()) return text;
    const match = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (!match || !match[2]) return text;
    return `${match[1]}${delimiter}${match[2]}${delimiter}${match[3]}`;
}

export function formatInlineMarkdown(raw: string, styles: readonly string[], href: string | null): string {
    if (!raw) return '';
    if (styles.includes('code')) {
        return formatInlineCode(raw);
    }
    let result = raw;
    if (href && result.trim()) {
        const match = result.match(/^(\s*)([\s\S]*?)(\s*)$/);
        if (match && match[2]) {
            const core = match[2];
            result = core === href ? `${match[1]}${core}${match[3]}` : `${match[1]}[${core}](${href})${match[3]}`;
        }
    }
    if (styles.includes('italic')) result = wrapDelimiter(result, '*');
    if (styles.includes('bold')) result = wrapDelimiter(result, '**');
    return result;
}

type FencedBlock = {
    openStart: number;
    bodyStart: number;
    bodyEnd: number;
    closeEnd: number;
    language: string;
    fenceChar: '`' | '~';
    fenceLen: number;
};

function findFencedCodeBlocks(source: string): FencedBlock[] {
    const blocks: FencedBlock[] = [];
    let pos = 0;
    let active: { openStart: number; bodyStart: number; language: string; fenceChar: '`' | '~'; fenceLen: number } | null = null;
    while (pos <= source.length) {
        const nl = source.indexOf('\n', pos);
        const lineEnd = nl === -1 ? source.length : nl;
        const rawLine = source.slice(pos, lineEnd);
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        const trimmed = line.trim();
        const nextPos = nl === -1 ? source.length + 1 : nl + 1;
        if (!active) {
            const openMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
            if (openMatch) {
                const marker = openMatch[1];
                const fenceChar = marker[0] as '`' | '~';
                const rest = openMatch[2].trim();
                // Backtick info strings cannot contain backticks (CommonMark)
                if (fenceChar !== '`' || !rest.includes('`')) {
                    active = {
                        openStart: pos,
                        bodyStart: Math.min(nextPos, source.length),
                        language: rest,
                        fenceChar,
                        fenceLen: marker.length,
                    };
                }
            }
        } else {
            const closeRe = active.fenceChar === '`' ? /^`{3,}$/ : /^~{3,}$/;
            if (closeRe.test(trimmed) && trimmed.length >= active.fenceLen) {
                const bodyEnd = pos > active.bodyStart ? pos - (source[pos - 1] === '\n' ? 1 : 0) : active.bodyStart;
                blocks.push({
                    openStart: active.openStart,
                    bodyStart: active.bodyStart,
                    bodyEnd,
                    closeEnd: lineEnd,
                    language: active.language,
                    fenceChar: active.fenceChar,
                    fenceLen: active.fenceLen,
                });
                active = null;
            }
        }
        pos = nextPos;
    }
    if (active) {
        blocks.push({
            openStart: active.openStart,
            bodyStart: active.bodyStart,
            bodyEnd: source.length,
            closeEnd: source.length,
            language: active.language,
            fenceChar: active.fenceChar,
            fenceLen: active.fenceLen,
        });
    }
    return blocks;
}

/**
 * Slices raw source Markdown (e.g. iOS TextInput selection) and completes
 * opening/closing code fences (with language) if the selection starts or ends
 * inside a fenced code block body.
 */
export function sliceMarkdownSelection(source: string, start: number, end: number): string {
    const from = Math.max(0, Math.min(start, end));
    const to = Math.min(source.length, Math.max(start, end));
    if (from >= to) return '';
    let selected = source.slice(from, to);
    const blocks = findFencedCodeBlocks(source);
    if (blocks.length === 0) return selected;

    const openBlock = blocks.find(b => from >= b.bodyStart && from < b.bodyEnd);
    const closeBlock = blocks.find(b => to > b.bodyStart && to <= b.bodyEnd);

    if (openBlock && closeBlock && openBlock === closeBlock) {
        let body = selected;
        if (from > openBlock.bodyStart && body.startsWith('\n')) body = body.slice(1);
        if (to < closeBlock.bodyEnd && body.endsWith('\n')) body = body.slice(0, -1);
        return wrapCodeFence(body, openBlock.language);
    }

    if (openBlock) {
        const fence = openBlock.fenceChar.repeat(openBlock.fenceLen);
        if (from > openBlock.bodyStart && selected.startsWith('\n')) selected = selected.slice(1);
        selected = `${fence}${openBlock.language}\n${selected}`;
    }
    if (closeBlock) {
        const fence = closeBlock.fenceChar.repeat(closeBlock.fenceLen);
        if (to < closeBlock.bodyEnd && selected.endsWith('\n')) selected = selected.slice(0, -1);
        selected = `${selected}\n${fence}`;
    }
    return selected;
}

function isIgnoredElement(el: Element): boolean {
    return typeof el.matches === 'function' && el.matches(IGNORED_SELECTOR);
}

function sliceTextNodeInRange(node: Text, range: Range): string {
    const data = node.data;
    if (!data) return '';
    try {
        if (range.comparePoint(node, data.length) < 0) return '';
        if (range.comparePoint(node, 0) > 0) return '';
    } catch {
        return '';
    }
    const start = range.startContainer === node ? range.startOffset : 0;
    const end = range.endContainer === node ? range.endOffset : data.length;
    return end > start ? data.slice(start, end) : '';
}

function nodeStrictlyInsideRange(el: Element, range: Range): boolean {
    try {
        return range.comparePoint(el, 0) === 0
            && range.comparePoint(el, el.childNodes.length) === 0;
    } catch {
        return false;
    }
}

function rangeStartsBeforeNode(el: Element, range: Range): boolean {
    try {
        return range.comparePoint(el, 0) === 0
            && !(range.startContainer === el && range.startOffset === 0);
    } catch {
        return false;
    }
}

function serializeInline(root: Node, range: Range): string {
    let out = '';
    for (const node of Array.from(root.childNodes)) {
        if (node.nodeType === 3 /* Node.TEXT_NODE */) {
            out += sliceTextNodeInRange(node as Text, range);
        } else if (node.nodeType === 1 /* Node.ELEMENT_NODE */) {
            const el = node as HTMLElement;
            if (isIgnoredElement(el)) continue;
            const stylesAttr = el.getAttribute('data-md-styles');
            const href = el.getAttribute('data-md-href');
            const inner = serializeInline(el, range);
            if (!inner) continue;
            if (stylesAttr || href) {
                const styles = stylesAttr ? stylesAttr.split(',').filter(Boolean) : [];
                out += formatInlineMarkdown(inner, styles, href);
            } else {
                out += inner;
            }
        }
    }
    return out;
}

function collectRawText(root: Node, range: Range): string {
    let out = '';
    for (const node of Array.from(root.childNodes)) {
        if (node.nodeType === 3 /* Node.TEXT_NODE */) {
            out += sliceTextNodeInRange(node as Text, range);
        } else if (node.nodeType === 1 /* Node.ELEMENT_NODE */) {
            const el = node as Element;
            if (isIgnoredElement(el)) continue;
            out += collectRawText(el, range);
        }
    }
    return out;
}

function serializeTable(block: HTMLElement, range: Range): string {
    const rowEls = Array.from(block.querySelectorAll<HTMLElement>('[data-md-table-row]'));
    const selectedRows: Array<{ isHeader: boolean; cols: Map<number, string> }> = [];
    let minCol = Infinity;
    let maxCol = -1;

    for (const rowEl of rowEls) {
        const cellEls = Array.from(rowEl.querySelectorAll<HTMLElement>('[data-md-table-cell]'));
        const cols = new Map<number, string>();
        let rowMin = Infinity;
        let rowMax = -1;
        for (let c = 0; c < cellEls.length; c++) {
            const cell = cellEls[c];
            const raw = serializeInline(cell, range);
            if (raw.length > 0) {
                const formatted = raw.replace(/\r?\n+/g, ' ').replace(/\|/g, '\\|').trim();
                cols.set(c, formatted);
                if (c < rowMin) rowMin = c;
                if (c > rowMax) rowMax = c;
            }
        }
        if (cols.size > 0) {
            selectedRows.push({ isHeader: rowEl.dataset.mdTableRow === 'header', cols });
            if (rowMin < minCol) minCol = rowMin;
            if (rowMax > maxCol) maxCol = rowMax;
        }
    }

    if (selectedRows.length === 0) return '';
    if (selectedRows.length === 1 && minCol === maxCol) {
        return selectedRows[0].cols.get(minCol) ?? '';
    }

    const colIndices: number[] = [];
    for (let c = minCol; c <= maxCol; c++) colIndices.push(c);
    const formatRow = (cols: Map<number, string>) =>
        `| ${colIndices.map(c => cols.get(c) ?? '').join(' | ')} |`;
    const separator = `| ${colIndices.map(() => '---').join(' | ')} |`;

    const lines: string[] = [];
    if (selectedRows[0].isHeader) {
        lines.push(formatRow(selectedRows[0].cols));
        lines.push(separator);
        for (let i = 1; i < selectedRows.length; i++) {
            lines.push(formatRow(selectedRows[i].cols));
        }
    } else {
        lines.push(`| ${colIndices.map(() => '').join(' | ')} |`);
        lines.push(separator);
        for (const row of selectedRows) {
            lines.push(formatRow(row.cols));
        }
    }
    return lines.join('\n');
}

type EmittedBlock = {
    kind: 'header' | 'text' | 'code' | 'list-item' | 'table' | 'hr' | 'image';
    listType?: 'ul' | 'ol';
    markdown: string;
};

/**
 * Extracts Markdown corresponding to a live DOM Range inside a `[data-dot-clip]`
 * container rendered by `MarkdownView` (or plain `<Text>` fallback).
 * Preserves heading levels, fenced code languages/indentation/newlines (completing
 * fences for partial code selections), bold/italic/inline code/links, lists, and
 * tables, while excluding UI buttons/labels and unselected content.
 */
export function extractDomMarkdownSelection(root: HTMLElement, range: Range): string {
    const allBlocks = Array.from(root.querySelectorAll<HTMLElement>('[data-md-block]'));
    const topBlocks = allBlocks.filter(el => {
        const parentBlock = el.parentElement?.closest('[data-md-block]');
        return !parentBlock || !root.contains(parentBlock);
    });

    if (topBlocks.length === 0) {
        return collectRawText(root, range).replace(/^\n+|\n+$/g, '');
    }

    const emitted: EmittedBlock[] = [];
    for (const block of topBlocks) {
        const kind = block.dataset.mdBlock;
        if (kind === 'header') {
            const level = Math.min(6, Math.max(1, Number(block.dataset.mdLevel) || 1));
            const text = serializeInline(block, range).replace(/^\n+|\n+$/g, '').trim();
            if (text) emitted.push({ kind: 'header', markdown: `${'#'.repeat(level)} ${text}` });
        } else if (kind === 'text') {
            const text = serializeInline(block, range).replace(/^\n+|\n+$/g, '');
            if (text.trim()) emitted.push({ kind: 'text', markdown: text });
        } else if (kind === 'code') {
            const lang = block.dataset.mdLang ?? '';
            const body = block.querySelector<HTMLElement>('[data-md-code-body]') ?? block;
            let raw = collectRawText(body, range);
            if (!raw && lang === 'mermaid' && block.dataset.mdSource && nodeStrictlyInsideRange(block, range)) {
                emitted.push({ kind: 'code', markdown: wrapCodeFence(block.dataset.mdSource, 'mermaid') });
                continue;
            }
            if (!rangeStartsBeforeNode(body, range) && raw.startsWith('\n')) {
                raw = raw.slice(1);
            }
            if (raw.trim().length > 0) {
                emitted.push({ kind: 'code', markdown: wrapCodeFence(raw, lang) });
            }
        } else if (kind === 'list-item') {
            const depth = Math.max(0, Number(block.dataset.mdDepth) || 0);
            const listType = block.dataset.mdList === 'ol' ? 'ol' : 'ul';
            const marker = listType === 'ol'
                ? `${block.dataset.mdNum || '1'}. `
                : '- ';
            const text = serializeInline(block, range).replace(/^\n+|\n+$/g, '').trim();
            if (text) {
                emitted.push({ kind: 'list-item', listType, markdown: `${'  '.repeat(depth)}${marker}${text}` });
            }
        } else if (kind === 'table') {
            const md = serializeTable(block, range);
            if (md.trim()) emitted.push({ kind: 'table', markdown: md });
        } else if (kind === 'hr') {
            if (nodeStrictlyInsideRange(block, range)) {
                emitted.push({ kind: 'hr', markdown: '---' });
            }
        } else if (kind === 'image') {
            const src = block.dataset.mdSrc;
            const alt = block.dataset.mdAlt ?? '';
            if (src && nodeStrictlyInsideRange(block, range)) {
                emitted.push({ kind: 'image', markdown: `![${alt}](${src})` });
            } else {
                const caption = serializeInline(block, range).replace(/^\n+|\n+$/g, '').trim();
                if (caption) emitted.push({ kind: 'text', markdown: caption });
            }
        }
    }

    // Do not include stray horizontal rules at the very start or end of a selection.
    while (emitted.length > 0 && emitted[0].kind === 'hr') emitted.shift();
    while (emitted.length > 0 && emitted[emitted.length - 1].kind === 'hr') emitted.pop();

    if (emitted.length === 0) {
        return collectRawText(root, range).replace(/^\n+|\n+$/g, '');
    }

    let result = emitted[0].markdown;
    for (let i = 1; i < emitted.length; i++) {
        const prev = emitted[i - 1];
        const curr = emitted[i];
        const sep = prev.kind === 'list-item' && curr.kind === 'list-item' && prev.listType === curr.listType ? '\n' : '\n\n';
        result += sep + curr.markdown;
    }
    return result;
}
