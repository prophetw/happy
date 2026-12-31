import { expect, it } from 'vitest';
import { instructionText, noteKey } from './instructionReferences';
import { noteReference } from './noteReference';

const id = '638fa250-8c4d-41c6-8767-6bc58021889a';
const a = noteReference({ id, scope: 'global' });
const b = noteReference({ id });
const label = '〔同名〕';
const render = (text: string) => instructionText(text, () => '同名');

it('anchors identical adjacent labels to the edited occurrence on Web and native', () => {
    const doc = render(a + b + a);
    for (const [index, expected] of [b + a, a + a, a + b].entries()) {
        const start = index * label.length;
        expect(doc.change(label.repeat(2), undefined, start).text).toBe(expected);
        expect(doc.change(label.repeat(2), { start, end: start + label.length }).text).toBe(expected);
    }
});

it('deletes whole references in both directions, expands a selection and snaps insertion inside a title', () => {
    const doc = render('前' + a + '中' + b + '后');
    expect(doc.change('前〔同名中' + label + '后').text).toBe('前中' + b + '后');
    expect(doc.change('前' + label + '中同名〕后').text).toBe('前' + a + '中后');
    expect(doc.range({ start: 2, end: 8 })).toEqual({ start: 1, end: a.length + b.length + 2 });
    expect(doc.change('前〔同名!〕中' + label + '后').text).toBe('前' + a + '!中' + b + '后');
    expect(doc.change('前〔x〕后').text).toBe('前x后');
});

it('preserves original spelling, scopes, literal labels, malformed and unavailable references through renames', () => {
    const raw = '# ' + a.toUpperCase() + label + b + ' [[随记:dot:bad]]\n';
    const first = instructionText(raw, ref => noteKey(ref) === 'global:' + id ? '旧名' : '不可用');
    const renamed = instructionText(raw, ref => ref.scope === 'global' ? '**新名** 💡' : '不可用');
    const caret = first.range({ start: 6, end: 6 });
    expect(renamed.display(caret.start)).toBe('# 〔**新名** 💡〕'.length);
    expect(renamed.change(renamed.text + label).text).toBe(raw + label);
    expect(renamed.change('新正文').text).toBe('新正文');
    expect(renamed.change(renamed.text.replace('不可用', '不')).text).toBe(raw.replace(b, ''));
});
