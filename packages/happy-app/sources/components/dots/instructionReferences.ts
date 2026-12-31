import { insertReference, references } from './noteReference';

export type InstructionRef = ReturnType<typeof references>[number];
export type Range = { start: number; end: number };
export const noteKey = (ref: InstructionRef) => ref.scope + ':' + ref.id;

// Only the source contains identities. A displayed title (even when pasted)
// never resolves to a note by name.
export function instructionText(source: string, title: (ref: InstructionRef) => string) {
    let text = '';
    let offset = 0;
    const spans = references(source).map(ref => {
        text += source.slice(offset, ref.index);
        const start = text.length;
        text += '〔' + title(ref) + '〕';
        offset = ref.index + ref.token.length;
        return { start, end: text.length, from: ref.index, to: offset };
    });
    text += source.slice(offset);

    function toSource(at: number, edge: 'left' | 'right' | 'nearest') {
        let delta = 0;
        for (const { start, end, from, to } of spans) {
            if (at <= start) break;
            if (at < end) return edge === 'left' || (edge === 'nearest' && at - start < end - at) ? from : to;
            delta = to - end;
        }
        return at + delta;
    }
    function range({ start, end }: Range): Range {
        if (start === end) {
            const at = toSource(start, 'nearest');
            return { start: at, end: at };
        }
        return { start: toSource(start, 'left'), end: toSource(end, 'right') };
    }
    function display(at: number) {
        let delta = 0;
        for (const span of spans) {
            if (at <= span.from) break;
            if (at < span.to) return span.end;
            delta = span.end - span.to;
        }
        return at + delta;
    }
    // Anchor the single TextInput replacement at the caret. A greedy common
    // prefix alone deletes the wrong occurrence for adjacent equal labels.
    function change(next: string, before?: Range, after?: number) {
        const delta = next.length - text.length;
        let start = 0;
        const bound = after ?? before?.start ?? next.length;
        while (start < bound && start < text.length && text[start] === next[start]) start++;
        let end = text.length;
        const minEnd = Math.max(start, start - delta, after !== undefined ? after - delta : before?.end ?? 0);
        while (end > minEnd && text[end - 1] === next[end + delta - 1]) end--;
        // A stale selection (e.g. autofill) must not widen the changed range.
        while (start < end && start < end + delta && text[start] === next[start]) start++;
        while (end > start && end + delta > start && text[end - 1] === next[end + delta - 1]) end--;
        return insertReference(source, next.slice(start, end + delta), range({ start, end }));
    }
    return { text, range, display, change };
}
