import type { NormalizedMessage } from './typesRaw';

export type NoteEvidence = { called?: boolean; success?: boolean; revision?: number; failed?: boolean };

// Recognize only actual tool envelopes. Never return a result body or parse agent prose.
function resultEnvelope(value: any) {
    if (value?.structuredContent) return value.structuredContent;
    const blocks = value?.content ?? value;
    const text = Array.isArray(blocks) && blocks.length === 1 && blocks[0]?.type === 'text' ? blocks[0].text : blocks;
    if (typeof text !== 'string') return text;
    try { return JSON.parse(text); } catch { return null; }
}

export function noteEvidence(messages: (NormalizedMessage | null)[], references: string[], turn?: string) {
    const reads = new Map<string, NoteEvidence>();
    const calls = new Map<string, string>();
    let observedTurn = turn;
    for (const row of messages) {
        if (!row || row.role === 'user' || row.turn && observedTurn && row.turn !== observedTurn) break;
        observedTurn ??= row.turn;
        if (row.role !== 'agent' || row.isSidechain) continue;
        for (const block of row.content) {
            if (block.type === 'tool-call') {
                calls.delete(block.id);
                if (!/^(?:mcp__happy__|happy\.)?dot_plan_read$/.test(block.name) || !references.includes(block.input?.id)) continue;
                calls.set(block.id, block.input.id);
                reads.set(block.input.id, { ...reads.get(block.input.id), called: true });
            }
            if (block.type !== 'tool-result') continue;
            const id = calls.get(block.tool_use_id);
            if (!id) continue;
            calls.delete(block.tool_use_id);
            const value = resultEnvelope(block.content);
            const evidence = reads.get(id)!;
            if (block.is_error || value?.ok === false) evidence.failed = true;
            else if (value?.ok === true && value.data?.item?.id === id && value.data.item.scope === 'global') {
                evidence.success = true;
                const revision = value.data.item.revision;
                if (Number.isSafeInteger(revision) && revision > 0) evidence.revision = revision;
            }
        }
    }
    return reads;
}
