import { expect, it } from 'vitest';
import { formAnswer, projectQuestion } from './question';

const key = 'codex-input:thread:turn:item:42';
const question = { id: 'theme', header: 'Report', question: 'Which color?', allowCustom: true,
    options: [{ label: 'Blue', description: 'Original theme' }] };
const card = { kind: 'form', createdAt: 1, turnId: 'turn', toolUseId: key, dotAnswerVersion: 1,
    form: { questions: [question] } };

it('binds option descriptions and every field, withholding expired, sensitive, legacy and permission requests', () => {
    const form = projectQuestion(key, card)!;
    expect(form.questions).toEqual([question]);
    const changed = { ...question, options: [{ label: 'Blue', description: 'New meaning' }] };
    expect(projectQuestion(key, { ...card, form: { questions: [changed] } })?.revision).not.toBe(form.revision);
    for (const change of [{ kind: 'permission' }, { expiresAt: 1 }, { dotAnswerVersion: undefined },
        { answerState: 'confirming' }, { form: { questions: [question, question] } },
        ...[{ isSecret: true }, { question: 'Bearer fake' }, { header: 'sk-fake' }, { question: 'x'.repeat(16000) }]
            .map(fields => ({ form: { questions: [{ ...question, ...fields }] } }))]) {
        expect(projectQuestion(key, { ...card, ...change })).toBeUndefined();
    }
    expect(formAnswer.safeParse({ revision: form.revision, inputID: 'a'.repeat(64), answers: [
        { id: 'theme', options: [], custom: 'Bearer fake', source: 'technical', evidence: 'theme' },
    ] }).success).toBe(false);
});
