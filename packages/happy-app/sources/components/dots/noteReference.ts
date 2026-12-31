import type { DotPlanRow, NoteScope } from '@/sync/dotPlans';

export type InstructionTarget = 'duty' | 'worker' | 'global' | 'account';
export type ReferenceDraft = { target: InstructionTarget; token: string };
export const referencePattern = /\[\[随记:(global|dot):([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\]\]/gi;

export function noteReference(note: Pick<DotPlanRow, 'scope' | 'id'>) {
    return `[[随记:${note.scope ?? 'dot'}:${note.id}]]`;
}

export function references(text: string) {
    return Array.from(text.matchAll(referencePattern), match => ({
        token: match[0], index: match.index!, scope: match[1].toLowerCase() as NoteScope, id: match[2].toLowerCase(),
    }));
}

export function insertReference(text: string, token: string, range = { start: text.length, end: text.length }) {
    const before = text.slice(0, range.start);
    const after = text.slice(range.end);
    const head = before + token;
    return { text: head + after, selection: { start: head.length, end: head.length } };
}

export function visibleReferences(id: string, instructions: [string, string | undefined][]) {
    return instructions.filter(([, body]) => body && (references(body).some(ref => ref.id === id)
        || body.toLowerCase().includes(id))).map(([label]) => label);
}
