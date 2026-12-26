import { z } from 'zod';
import { hash } from '../journal';
import { obj, redact } from '../sessionRead';

const id = z.string().min(1).max(512).refine(s => !['__proto__', 'prototype', 'constructor'].includes(s));
const safe = z.string().min(1).max(12000).refine(s => !!s.trim() && redact(s) === s);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const questions = z.array(z.object({
    id, header: z.string().max(1000), question: safe,
    options: z.array(z.object({ label: safe, description: z.string().max(4000).nullish() })).max(100),
    allowCustom: z.boolean(), isSecret: z.literal(false).optional(),
})).min(1).max(32).refine(rows => new Set(rows.map(row => row.id)).size === rows.length
    && rows.every(row => new Set(row.options.map(o => o.label)).size === row.options.length));
export const questionForm = z.object({ revision: fingerprint, questions }).strict().refine(value => {
    const data = JSON.stringify(value);
    return data.length <= 14000 && redact(data) === data;
});
export const formAnswer = z.strictObject({
    inputID: fingerprint, revision: fingerprint,
    answers: z.array(z.strictObject({
        id, options: z.array(safe).max(1), custom: safe.optional(),
        source: z.enum(['user', 'handoff', 'reference', 'technical']), evidence: safe,
    }).refine(row => row.options.length + Number(!!row.custom) === 1)).min(1).max(32),
}).refine(value => JSON.stringify(value).length <= 32000);

// A malformed, sensitive or oversized form remains available only inside the executor.
// Never send a partial form or offer the Dot a permission request.
export function projectQuestion(key: string, raw: unknown) {
    const card = obj(raw);
    if (card.kind !== 'form' || card.toolUseId !== key || !/^codex-(input|async):/.test(key)
        || card.dotAnswerVersion !== 1 || card.answerState || (typeof card.expiresAt === 'number' && card.expiresAt <= Date.now()) || typeof card.createdAt !== 'number') return;
    const parsed = questions.safeParse(obj(card.form).questions);
    if (!parsed.success) return;
    const value = parsed.data;
    if (value.some(row => [row.id, row.header, ...row.options.map(o => o.description ?? '')].some(s => redact(s) !== s))) return;
    const revision = hash(JSON.stringify([key, card.createdAt, card.turnId, value.map(q => [q.id, q.header, q.question,
        q.options.map(o => [o.label, o.description]), q.allowCustom])]));
    const result = questionForm.safeParse({ revision, questions: value });
    return result.success ? result.data : undefined;
}
