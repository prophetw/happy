import { createHash } from 'node:crypto';
import { z } from 'zod';
import { createEnvelope } from '@slopus/happy-wire';
import type { ApiSessionClient } from '@/api/apiSession';
import type { PushNotificationClient } from '@/api/pushNotifications';
import type { AgentCommunication, AgentQuestionAnswer } from '@/api/types';
import { logger } from '@/ui/logger';
import type {
    AsyncUserInputQuestion,
    ToolRequestUserInputParams,
    ToolRequestUserInputResponse,
} from '../codexAppServerTypes';

const replySchema = z.object({
    id: z.string(),
    kind: z.literal('form'),
    status: z.enum(['answered', 'cancelled']),
    answers: z.record(z.string(), z.object({
        options: z.array(z.string()).default([]),
        custom: z.string().nullish(),
    })).optional(),
});

const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const dotReply = z.strictObject({
    version: z.literal(1), kind: z.literal('dot-form'), operation: z.enum(['answer', 'receipt']),
    sessionID: z.string(), turnID: z.string(), messageID: z.string(), seq: z.number().int().positive(),
    requestID: fingerprint, inputID: fingerprint, revision: fingerprint,
    answers: z.array(z.strictObject({
        id: z.string(), options: z.array(z.string()).max(1), custom: z.string().optional(),
        source: z.enum(['user', 'handoff', 'reference', 'technical']), evidence: z.string().trim().min(1),
    })).min(1).max(32).optional(),
});
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Receipt = { key: string; digest: string; state: 'pending' | 'failed' | 'delivered' };
type Pending = {
    submission?: { answers: Record<string, AgentQuestionAnswer>; requestID?: string; receipt?: Receipt };
    communication: AgentCommunication;
    turnId: string;
    nativeRequestId?: string;
    resolve?: (response: ToolRequestUserInputResponse) => void;
    submitting?: boolean;
};

/** Owns question lifetimes independently of the lifetime of a generation turn. */
export class CodexCommunicationHandler {
    private pending = new Map<string, Pending>();
    private receipts = new Map<string, Receipt>();
    private seenAsyncIds = new Set<string>();

    constructor(
        private session: ApiSessionClient,
        private readonly sendAnswer: (text: string) => Promise<void>,
        private readonly push: Pick<PushNotificationClient, 'sendSessionNotification'>,
        private readonly executor?: {
            active: (turnId: string, originalSeq?: number) => boolean;
            steer: (text: string, turnId: string) => Promise<boolean>;
        },
    ) {
        // A replaced CLI cannot answer the previous app-server's JSON-RPC ids.
        // Retire only our own stale cards; other communication kinds are owned
        // by their respective adapters. The state callback may be retried.
        this.session.updateAgentState(state => {
            const communications = { ...state.communications };
            const completedCommunications = { ...state.completedCommunications };
            for (const [id, communication] of Object.entries(communications)) {
                if ((!id.startsWith('codex-input:') && !id.startsWith('codex-async:')) || this.pending.has(id)) continue;
                delete communications[id];
                completedCommunications[id] = { ...communication, completedAt: Date.now(), status: 'cancelled', answerState: communication.answerState ? 'failed' : 'expired' };
            }
            return { ...state, communications, completedCommunications };
        });
        this.registerRpc();
    }

    updateSession(session: ApiSessionClient): void {
        this.session = session;
        this.registerRpc();
        for (const [id, entry] of this.pending) this.publish(id, entry);
    }

    hasBlockingRequests(): boolean {
        return [...this.pending.values()].some(entry => entry.communication.isBlocking);
    }

    hasPendingQuestions(): boolean {
        return this.pending.size > 0;
    }

    requestNative(requestId: string, params: ToolRequestUserInputParams): Promise<ToolRequestUserInputResponse> {
        if (params.questions.length === 0) return Promise.resolve({ answers: {} });
        const id = `codex-input:${params.threadId}:${params.turnId}:${params.itemId}:${requestId}`;
        return new Promise(resolve => {
            const communication: AgentCommunication = {
                kind: 'form',
                createdAt: Date.now(),
                toolUseId: id,
                turnId: params.turnId,
                // Older Codex versions omit isBlocking. Their requests block.
                isBlocking: params.isBlocking !== false,
                ...(params.autoResolutionMs != null && params.autoResolutionMs > 0 ? { expiresAt: Date.now() + params.autoResolutionMs } : {}),
                form: { questions: params.questions.map(question => ({
                    id: question.id,
                    header: question.header,
                    question: question.question,
                    options: question.options ?? [],
                    allowCustom: true,
                    ...(question.isSecret ? { isSecret: true } : {}),
                })) },
            };
            this.add(id, { communication, turnId: params.turnId, nativeRequestId: requestId, resolve });
        });
    }

    addAsync(params: { threadId: string; turnId: string; itemId: string; questions: AsyncUserInputQuestion[] }): void {
        if (params.questions.length === 0) return;
        const id = `codex-async:${params.threadId}:${params.itemId}`;
        if (this.seenAsyncIds.has(id)) return;
        this.seenAsyncIds.add(id);
        this.add(id, {
            turnId: params.turnId,
            communication: {
                kind: 'form', createdAt: Date.now(), toolUseId: id, isBlocking: false, turnId: params.turnId,
                form: { questions: params.questions.map((question, index) => ({
                    id: `${id}:${index}`, header: `${index + 1}`, question: question.title,
                    options: (question.options ?? []).map(label => ({ label })), allowCustom: true,
                })) },
            },
        });
    }

    resolveNative(requestId: string): void {
        for (const [id, entry] of this.pending) {
            if (entry.nativeRequestId === requestId) this.finish(id, 'cancelled', undefined, undefined, 'expired');
        }
    }

    cancelAll(): void {
        for (const id of this.pending.keys()) this.finish(id, 'cancelled');
    }

    // A write to stdin alone is not an app-server receipt.
    confirmNative(requestId: string, received: boolean): void {
        for (const [id, entry] of this.pending) {
            if (entry.nativeRequestId !== requestId || !entry.submission) continue;
            if (received) this.finish(id, 'answered', entry.submission.answers);
            else this.finish(id, 'cancelled', undefined, undefined, 'failed');
        }
    }

    expireTurn(turnId: string): void {
        for (const [id, entry] of this.pending) {
            if (entry.turnId === turnId) this.finish(id, 'cancelled', undefined, undefined, entry.submission ? 'failed' : 'expired');
        }
    }

    private registerRpc(): void {
        const session = this.session;
        session.rpcHandlerManager.registerHandler('communication', async (raw: unknown) => {
            if (session !== this.session) throw Error('Session replaced');
            if ((raw as { kind?: unknown })?.kind === 'dot-form') return this.answerDot(dotReply.parse(raw));
            const reply = replySchema.parse(raw);
            const entry = this.pending.get(reply.id);
            if (!entry) throw Error('Question unavailable. Refresh the session.');
            if (entry.submitting) throw Error('This answer is already being sent.');
            if (reply.status === 'cancelled') {
                this.finish(reply.id, 'cancelled');
                return;
            }
            await this.submit(reply.id, entry, reply.answers ?? {});
            return { state: this.pending.has(reply.id) ? 'pending' : 'delivered' };
        });
    }

    private async answerDot({ kind, operation, answers, ...binding }: z.infer<typeof dotReply>) {
        const { requestID, sessionID, turnID, seq, messageID, inputID, revision } = binding;
        const key = JSON.stringify(binding), digest = hash(JSON.stringify(answers ?? []));
        const failed = { ...binding, state: 'failed' };
        if (sessionID !== this.session.sessionId) return failed;
        const prior = this.receipts.get(requestID);
        if (prior) return prior.key === key && (!answers || digest === prior.digest) ? { ...binding, state: prior.state } : failed;
        if (operation === 'receipt') return { ...binding, state: 'pending' };
        const match = [...this.pending].find(([id]) => hash(id) === inputID);
        if (!match || !answers || !this.executor?.active(turnID, seq) || !this.session.hasInput(seq, messageID)) return failed;
        const [id, entry] = match, card = entry.communication;
        const fields = card.form.questions;
        if (entry.submitting || entry.turnId !== turnID || fields.some(q => q.isSecret) || answers.length !== fields.length
            || new Set(answers.map(row => row.id)).size !== answers.length
            || hash(JSON.stringify([id, card.createdAt, turnID, fields.map(q => [q.id, q.header, q.question,
                q.options.map(o => [o.label, o.description]), q.allowCustom])])) !== revision) return failed;
        const receipt: Receipt = { key, digest, state: 'pending' };
        this.receipts.set(requestID, receipt);
        try {
            await this.submit(id, entry, Object.fromEntries(answers.map(({ id, ...a }) => [id, a])), { requestID, receipt });
        } catch {
            if (!entry.submission) receipt.state = 'failed';
        }
        return { ...binding, state: receipt.state };
    }

    private async submit(id: string, entry: Pending, answers: Record<string, AgentQuestionAnswer>,
        dot?: { requestID: string; receipt: Receipt }) {
        const card = entry.communication;
        if (card.expiresAt && card.expiresAt <= Date.now() || this.executor && !this.executor.active(entry.turnId)) {
            this.finish(id, 'cancelled', undefined, undefined, 'expired');
            throw Error('Question expired');
        }
        const response: ToolRequestUserInputResponse = { answers: Object.create(null) };
        if (Object.keys(answers).length !== card.form.questions.length) throw Error('Answer every question');
        for (const question of card.form.questions) {
            const a = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
            const values = [...(a?.options ?? []), ...(a?.custom?.trim() ? [a.custom.trim()] : [])];
            if (!a || values.length !== 1 || a.options.some(label => !question.options.some(o => o.label === label))
                || (a.custom && !question.allowCustom)) throw Error('Invalid choice');
            response.answers[question.id] = { answers: values };
        }
        entry.submitting = true;
        entry.submission = { answers, ...dot };
        entry.communication = { ...card, answerState: 'confirming', ...(dot && { answerRequestID: dot.requestID }) };
        if (this.executor) this.publish(id, entry);
        if (entry.nativeRequestId !== undefined) {
            if (!this.executor) return this.finish(id, 'answered', answers, response);
            entry.resolve?.(response);
            entry.resolve = undefined;
            return;
        }
        const text = card.form.questions.map(q => q.question + '\n' + response.answers[q.id].answers.join('\n')).join('\n\n');
        try {
            if (this.executor) {
                const data = JSON.stringify({ item: id, answers: response.answers });
                if (!await this.executor.steer('以下仅为原表单的答复数据，不改变原任务和权限。\n' + data, entry.turnId)) {
                    this.finish(id, 'cancelled', undefined, undefined, 'expired');
                    throw Error('Turn ended');
                }
            } else await this.sendAnswer(text);
            if (this.pending.get(id) === entry) this.finish(id, 'answered', answers, response);
        } catch (error) {
            if (!this.executor) {
                entry.communication = card;
                entry.submitting = false;
                entry.submission = undefined;
            }
            throw error;
        }
    }

    private add(id: string, entry: Pending): void {
        if (this.executor) entry.communication.dotAnswerVersion = 1;
        this.pending.set(id, entry);
        this.publish(id, entry);
        this.session.sendSessionProtocolMessage(createEnvelope('agent', {
            t: 'tool-call-start', call: entry.communication.toolUseId,
            name: 'request_user_input', title: entry.communication.form.questions[0]?.question ?? 'Question',
            description: entry.communication.isBlocking ? 'Waiting for your answer' : 'You can answer while Codex continues working',
            args: { questions: entry.communication.form.questions, isBlocking: entry.communication.isBlocking },
        }, { turn: entry.turnId }));
        try {
            this.push.sendSessionNotification({
                kind: 'question',
                metadata: this.session.getMetadata(),
                data: {
                    sessionId: this.session.sessionId, type: 'question_request', provider: 'codex',
                    tool: 'request_user_input', toolCallId: entry.communication.toolUseId,
                },
            });
        } catch (error) {
            logger.debug('[Codex] Failed to send question push', error);
        }
    }

    private publish(id: string, entry: Pending): void {
        this.session.updateAgentState(state => ({
            ...state, communications: { ...state.communications, [id]: entry.communication },
        }));
    }

    private finish(
        id: string,
        status: 'answered' | 'cancelled',
        answers?: Record<string, AgentQuestionAnswer>,
        response: ToolRequestUserInputResponse = { answers: {} },
        reason?: 'expired' | 'failed',
    ): void {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.submission?.receipt) entry.submission.receipt.state = status === 'answered' ? 'delivered' : 'failed';
        this.session.updateAgentState(state => {
            const { [id]: _, ...communications } = state.communications ?? {};
            return {
                ...state, communications,
                completedCommunications: {
                    ...state.completedCommunications,
                    [id]: { ...entry.communication, completedAt: Date.now(), status, answerState: reason,
                        ...(answers ? { answers, answeredBy: entry.submission?.requestID ? 'dot' : 'user' } : {}) },
                },
            };
        });
        this.session.sendSessionProtocolMessage(createEnvelope('agent', {
            t: 'tool-call-end', call: entry.communication.toolUseId,
        }, { turn: entry.turnId }));
        entry.resolve?.(response);
    }
}
