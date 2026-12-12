import { createHash } from 'node:crypto';
import { z } from 'zod';

const id = z.string().min(1).max(256);
const request = z.object({
    version: z.literal(1),
    operation: z.enum(['steer', 'receipt']),
    sessionID: id,
    messageID: id,
    requestID: id,
    seq: z.number().int().positive(),
    turnID: id,
    text: z.string().min(1).max(100_000).optional(),
}).strict();

export type DotSteerRequest = Omit<z.infer<typeof request>, 'operation' | 'text'> & { text: string };
export type SteerOutcome = 'delivered' | 'pending' | 'steer_unsupported' | 'steer_target_changed' | 'steer_rejected';
type Entry = { target: string; digest: string; outcome: SteerOutcome };

/**
 * One handler per encrypted Happy session. The worker durably claims requests
 * before calling us and only asks for receipts after a transport failure. The
 * process can answer those queries even after its native turn has completed.
 */
export function createDotSteerHandler(
    session: { sessionId: string; hasInput(seq: number, messageID: string): boolean },
    dispatch: (input: DotSteerRequest) => Promise<SteerOutcome>,
) {
    const receipts = new Map<string, Entry>();
    return async (raw: unknown) => {
        const { operation, text, ...binding } = request.parse(raw);
        const reply = (outcome: SteerOutcome | 'steer_conflict') => {
            if (outcome === 'delivered') return { ...binding, state: 'delivered' };
            if (outcome === 'pending') return { ...binding, state: 'pending', reason: 'steer_unconfirmed' };
            return { ...binding, state: outcome === 'steer_unsupported' ? 'unsupported' : 'failed', reason: outcome };
        };
        const { sessionID, requestID, messageID, seq } = binding;
        if (sessionID !== session.sessionId) return reply('steer_target_changed');
        const target = JSON.stringify(binding);
        const digest = text && createHash('sha256').update(text).digest('hex');
        const prior = receipts.get(requestID);
        if (prior) {
            if (target !== prior.target || (text !== undefined && digest !== prior.digest)) return reply('steer_conflict');
            return reply(prior.outcome);
        }
        // A missing receipt, e.g. after CLI restart, never proves non-delivery.
        if (operation === 'receipt') return reply('pending');
        if (!text?.trim() || !digest) return reply('steer_rejected');
        if (!session.hasInput(seq, messageID)) return reply('steer_target_changed');
        const entry: Entry = { target, digest, outcome: 'pending' };
        receipts.set(requestID, entry);
        // Synchronous admission preserves arrival order, including a batch of
        // supplements for the same Claude hook. Never send a second prompt here.
        try {
            const done = dispatch({ ...binding, text }).then(outcome => { entry.outcome = outcome; }, () => {});
            let timer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([done, new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); })]);
            } finally { clearTimeout(timer); }
        } catch {
            // No authoritative response from the native executor.
        }
        return reply(entry.outcome);
    };
}
