import { expect, it } from 'vitest';
import { insertReference, noteReference, references, visibleReferences } from './noteReference';

const id = '638fa250-8c4d-41c6-8767-6bc58021889a';
it('inserts at the selected text and keeps the private scope by default', () => {
    const token = noteReference({ id });
    const { text, selection } = insertReference('前@标题后', token, { start: 1, end: 4 });
    expect(text).toBe('前' + token + '后');
    expect(selection).toEqual({ start: text.length - 1, end: text.length - 1 });
    expect(references(text)).toEqual([{ token, index: 1, scope: 'dot', id }]);
});
it('finds legacy instructions without rewriting plain UUIDs into links', () => {
    const legacy = '需要时读取 ' + id;
    expect(references(legacy)).toEqual([]);
    expect(visibleReferences(id, [['职责', legacy], ['偏好', noteReference({ id, scope: 'global' })], ['通用', '']]))
        .toEqual(['职责', '偏好']);
});
