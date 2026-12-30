import type { MarkdownBlock, MarkdownSpan } from "./parseMarkdown";
import { parseMarkdownSpans } from "./parseMarkdownSpans";

// Split a pipe-delimited table row into cells, stripping only the leading/trailing
// empty strings caused by outer pipes while preserving interior empty cells.
function splitTableRow(line: string): string[] {
    let cells = line.trim().split('|').map(cell => cell.trim());
    if (cells.length > 0 && cells[0] === '') cells = cells.slice(1);
    if (cells.length > 0 && cells[cells.length - 1] === '') cells = cells.slice(0, -1);
    return cells;
}

function parseTable(lines: string[], startIndex: number): { table: MarkdownBlock | null; nextIndex: number } {
    let index = startIndex;
    const tableLines: string[] = [];

    // Collect consecutive lines that contain pipe characters, skipping blank lines
    // that LLMs often insert between table rows
    while (index < lines.length) {
        if (lines[index].includes('|')) {
            tableLines.push(lines[index]);
            index++;
        } else if (lines[index].trim() === '') {
            index++;
        } else {
            break;
        }
    }

    if (tableLines.length < 2) {
        return { table: null, nextIndex: startIndex };
    }

    // Validate that the second line is a separator containing dashes, which distinguishes tables from plain text
    const separatorLine = tableLines[1].trim();
    const isSeparator = /^[|\s\-:=]*$/.test(separatorLine) && separatorLine.includes('-');

    if (!isSeparator) {
        return { table: null, nextIndex: startIndex };
    }

    const headers = splitTableRow(tableLines[0])
        .map(cell => parseMarkdownSpans(cell, false));

    if (headers.length === 0) {
        return { table: null, nextIndex: startIndex };
    }

    // Extract data rows from remaining lines (skipping the separator line)
    const rows: MarkdownSpan[][][] = [];
    for (let i = 2; i < tableLines.length; i++) {
        const rowCells = splitTableRow(tableLines[i])
            .map(cell => parseMarkdownSpans(cell, false));
        if (rowCells.length > 0) {
            rows.push(rowCells);
        }
    }

    const table: MarkdownBlock = {
        type: 'table',
        headers,
        rows
    };

    return { table, nextIndex: index };
}

// Split a non-code line on Markdown images outside inline backtick spans.
type LinePart = { type: 'text'; text: string } | { type: 'image'; alt: string; url: string };

function splitLineImages(line: string): LinePart[] | null {
    if (!line.includes('![')) return null;
    const parts: LinePart[] = [];
    let cursor = 0;
    let index = 0;
    let found = false;

    while (index < line.length) {
        if (line[index] === '`') {
            const closing = line.indexOf('`', index + 1);
            if (closing === -1) break;
            index = closing + 1;
            continue;
        }
        if (line[index] === '!' && line[index + 1] === '[') {
            const altEnd = line.indexOf(']', index + 2);
            if (altEnd !== -1 && line[altEnd + 1] === '(') {
                const urlEnd = line.indexOf(')', altEnd + 2);
                if (urlEnd !== -1) {
                    const url = line.slice(altEnd + 2, urlEnd).trim();
                    if (url.length > 0) {
                        const before = line.slice(cursor, index);
                        if (before.trim().length > 0) {
                            parts.push({ type: 'text', text: before });
                        }
                        parts.push({ type: 'image', alt: line.slice(index + 2, altEnd), url });
                        found = true;
                        cursor = urlEnd + 1;
                        index = cursor;
                        continue;
                    }
                }
            }
        }
        index++;
    }

    if (!found) return null;
    const after = line.slice(cursor);
    if (after.trim().length > 0) {
        parts.push({ type: 'text', text: after });
    }
    return parts;
}

function matchStandaloneImage(text: string): { alt: string; url: string } | null {
    const match = text.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (!match) return null;
    const url = match[2].trim();
    return url ? { alt: match[1], url } : null;
}

export function parseMarkdownBlock(markdown: string, preserveWhitespace = false) {
    const blocks: MarkdownBlock[] = [];
    const lines = markdown.split('\n');
    let index = 0, lastTextLine = -2;
    outer: while (index < lines.length) {
        const line = lines[index];
        index++;

        // Headers
        for (let i = 1; i <= 6; i++) {
            if (line.startsWith(`${'#'.repeat(i)} `)) {
                blocks.push({ type: 'header', level: i as 1 | 2 | 3 | 4 | 5 | 6, content: parseMarkdownSpans(line.slice(i + 1).trim(), true) });
                continue outer;
            }
        }

        // Trim
        let trimmed = line.trim();

        // Code block
        if (trimmed.startsWith('```')) {
            const language = trimmed.slice(3).trim() || null;
            let content = [];
            while (index < lines.length) {
                const nextLine = lines[index];
                if (nextLine.trim() === '```') {
                    index++;
                    break;
                }
                content.push(nextLine);
                index++;
            }
            const contentString = content.join('\n');

            // Detect mermaid diagram language and route to appropriate block type
            if (language === 'mermaid') {
                blocks.push({ type: 'mermaid', content: contentString });
            } else {
                blocks.push({ type: 'code-block', language, content: contentString });
            }
            continue;
        }

        // Horizontal rule
        if (trimmed === '---') {
            blocks.push({ type: 'horizontal-rule' });
            continue;
        }

        // Options block
        if (trimmed.startsWith('<options>')) {
            let items: string[] = [];
            while (index < lines.length) {
                const nextLine = lines[index];
                if (nextLine.trim() === '</options>') {
                    index++;
                    break;
                }
                // Extract content from <option> tags
                const optionMatch = nextLine.match(/<option>(.*?)<\/option>/);
                if (optionMatch) {
                    items.push(optionMatch[1]);
                }
                index++;
            }
            if (items.length > 0) {
                blocks.push({ type: 'options', items });
            }
            continue;
        }

        // Image block
        const imageMatch = matchStandaloneImage(trimmed);
        if (imageMatch) {
            blocks.push({ type: 'image', alt: imageMatch.alt, url: imageMatch.url });
            continue;
        }

        // If it is a numbered list
        const numberedListMatch = trimmed.match(/^(\d+)\.\s+/);
        if (numberedListMatch) {
            const firstContent = trimmed.slice(numberedListMatch[0].length);
            const firstParts = splitLineImages(firstContent);
            if (firstParts) {
                const number = parseInt(numberedListMatch[1]);
                for (const part of firstParts) {
                    if (part.type === 'image') {
                        blocks.push({ type: 'image', alt: part.alt, url: part.url });
                    } else {
                        blocks.push({ type: 'numbered-list', items: [{ number, depth: 0, spans: parseMarkdownSpans(part.text.trim(), false) }] });
                    }
                }
                continue;
            }
            const indent = line.length - line.trimStart().length;
            let allLines = [{ number: parseInt(numberedListMatch[1]), indent, content: firstContent }];
            while (index < lines.length) {
                const nextRaw = lines[index];
                const nextTrimmed = nextRaw.trim();
                const nextMatch = nextTrimmed.match(/^(\d+)\.\s+/);
                if (!nextMatch) break;
                const nextContent = nextTrimmed.slice(nextMatch[0].length);
                if (splitLineImages(nextContent)) break;
                const nextIndent = nextRaw.length - nextRaw.trimStart().length;
                allLines.push({ number: parseInt(nextMatch[1]), indent: nextIndent, content: nextContent });
                index++;
            }
            const baseIndent = allLines[0].indent;
            blocks.push({ type: 'numbered-list', items: allLines.map((l) => ({ number: l.number, depth: Math.floor((l.indent - baseIndent) / 2), spans: parseMarkdownSpans(l.content, false) })) });
            continue;
        }

        // If it is a list
        const listMatch = trimmed.match(/^([-*+])\s+/);
        if (listMatch) {
            const firstContent = trimmed.slice(listMatch[0].length);
            const firstParts = splitLineImages(firstContent);
            if (firstParts) {
                for (const part of firstParts) {
                    if (part.type === 'image') {
                        blocks.push({ type: 'image', alt: part.alt, url: part.url });
                    } else {
                        blocks.push({ type: 'list', items: [{ depth: 0, spans: parseMarkdownSpans(part.text.trim(), false) }] });
                    }
                }
                continue;
            }
            const indent = line.length - line.trimStart().length;
            let allLines = [{ indent, content: firstContent }];
            while (index < lines.length) {
                const nextRaw = lines[index];
                const nextTrimmed = nextRaw.trim();
                const nextMatch = nextTrimmed.match(/^([-*+])\s+/);
                if (!nextMatch) break;
                const nextContent = nextTrimmed.slice(nextMatch[0].length);
                if (splitLineImages(nextContent)) break;
                const nextIndent = nextRaw.length - nextRaw.trimStart().length;
                allLines.push({ indent: nextIndent, content: nextContent });
                index++;
            }
            const baseIndent = allLines[0].indent;
            blocks.push({ type: 'list', items: allLines.map((l) => ({ depth: Math.floor((l.indent - baseIndent) / 2), spans: parseMarkdownSpans(l.content, false) })) });
            continue;
        }

        // Check for table
        if (trimmed.includes('|') && !trimmed.startsWith('```')) {
            const { table, nextIndex } = parseTable(lines, index - 1);
            if (table) {
                blocks.push(table);
                index = nextIndex;
                continue outer;
            }
        }

        // Fallback
        if (trimmed.length > 0) {
            const inlineParts = splitLineImages(preserveWhitespace ? line : trimmed);
            if (inlineParts) {
                for (const part of inlineParts) {
                    if (part.type === 'image') {
                        blocks.push({ type: 'image', alt: part.alt, url: part.url });
                    } else {
                        blocks.push({ type: 'text', content: parseMarkdownSpans(preserveWhitespace ? part.text : part.text.trim(), false) });
                    }
                }
                lastTextLine = -2;
                continue;
            }
            const content = parseMarkdownSpans(preserveWhitespace ? line : trimmed, false);
            const previous = blocks.at(-1);
            if (preserveWhitespace && previous?.type === 'text' && lastTextLine === index - 2) {
                previous.content.push({ text: '\n', styles: [], url: null }, ...content);
            } else {
                blocks.push({ type: 'text', content });
            }
            lastTextLine = index - 1;
        }
    }
    return blocks;
}
