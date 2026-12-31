import { expect, it } from 'vitest';
import { noteEvidence } from './dispatchEvidence';
import type { NormalizedMessage } from './typesRaw';

const agent = (block: object, turn = 'one') => ({ role: 'agent', turn, content: [block] } as NormalizedMessage);
const call = agent({ type: 'tool-call', id: 'use', name: 'mcp__happy__dot_plan_read', input: { id: 'note' } });
const result = (id = 'note', turn = 'one') => agent({ type: 'tool-result', tool_use_id: 'use', content: JSON.stringify({
    ok: true, data: { item: { scope: 'global', id, revision: 7, body: 'secret' } },
}) }, turn);

it('only pairs the referenced note and call in the same turn and never exports note content', () => {
    expect(noteEvidence([call, result()], ['note']).get('note')).toEqual({ called: true, success: true, revision: 7 });
    expect(noteEvidence([call, result()], ['other']).size).toBe(0);
    expect(noteEvidence([result()], ['note']).size).toBe(0);
    for (const messages of [[call], [call, result('another')], [call, null, result()], [call, result('note', 'two')],
        [call, agent({ type: 'tool-result', tool_use_id: 'other', content: 'done' })]]) {
        expect(noteEvidence(messages, ['note']).get('note')).toEqual({ called: true });
    }
    const failure = agent({ type: 'tool-result', tool_use_id: 'use', content: '{"ok":false}' });
    expect(noteEvidence([call, failure], ['note']).get('note')).toEqual({ called: true, failed: true });
});
