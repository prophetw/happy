import * as React from 'react';
import { Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';

import { sessionAnswerQuestion } from '@/sync/ops';
import { useSessionAgentFormCommunication } from '@/sync/storage';
import type { AgentQuestionAnswer } from '@/sync/storageTypes';
import { ToolViewProps } from './_all';
import {
    InlineQuestionForm,
    type InlineQuestionAnswers,
} from './InlineQuestionForm';

/** Inline renderer for Happy/Codex request_user_input communications. */
export const RequestUserInputView = React.memo<ToolViewProps>(({ tool, sessionId }) => {
    const communication = useSessionAgentFormCommunication(sessionId ?? '', tool.callId ?? '');

    const { theme } = useUnistyles();
    const [sending, setSending] = React.useState<string>();
    const [failed, setFailed] = React.useState<string>();
    const submittedAnswers = React.useMemo<InlineQuestionAnswers | null>(() => {
        if (communication?.status !== 'answered' || !communication.answers) return null;
        const answers: InlineQuestionAnswers = {};
        for (const [questionId, answer] of Object.entries(communication.answers)) {
            const values = [...answer.options];
            if (answer.custom) values.push(answer.custom);
            answers[questionId] = values;
        }
        return answers;
    }, [communication]);

    const handleSubmit = React.useCallback(async (answers: InlineQuestionAnswers) => {
        if (!sessionId || !communication || communication.status !== 'pending') return;

        const communicationAnswers: Record<string, AgentQuestionAnswer> = {};
        for (const question of communication.questions) {
            const selected = answers[question.id];
            if (!selected?.length) continue;
            const values = question.multiSelect ? selected : selected.slice(0, 1);
            const options = values.filter(value => question.options.some(option => option.label === value));
            const custom = values.filter(value => !options.includes(value)).join('\n');
            communicationAnswers[question.id] = { options, ...(custom ? { custom } : {}) };
        }
        setSending(communication.id);
        setFailed(undefined);
        try {
            await sessionAnswerQuestion(sessionId, communication.id, communicationAnswers, communication.kind);
        } catch (error) {
            setSending(undefined);
            setFailed(communication.id);
            throw error;
        }
    }, [communication, sessionId]);

    const status = communication?.status;
    const waiting = status === 'pending' && sending !== communication?.id;
    const label = status === 'answered'
        ? (communication?.answeredBy === 'dot' ? t('agentQuestion.dotAnswered') : t('agentQuestion.userAnswered'))
        : status === 'cancelled' ? t('agentQuestion.cancelled')
        : status === 'expired' ? t('agentQuestion.expired')
        : status === 'failed' || (waiting && failed === communication?.id) || !communication && tool.state === 'error'
            ? t('agentQuestion.submitFailed')
        : waiting ? t('agentQuestion.pending') : t('agentQuestion.confirming');
    const original = tool.input?.questions;
    return (
        <View style={{ gap: 8, paddingVertical: 8 }}>
            <Text style={{ color: theme.colors.textSecondary, fontWeight: '600' }}>{label}</Text>
            {communication ? (
                <InlineQuestionForm
                    key={communication.id}
                    questions={communication.questions}
                    canInteract={waiting}
                    submittedAnswers={submittedAnswers}
                    waitForReceipt
                    onSubmit={handleSubmit}
                />
            ) : Array.isArray(original) && original.map((q, i) => typeof q?.question === 'string'
                ? <Text key={i} selectable style={{ color: theme.colors.text }}>{q.question}</Text> : null)}
            {communication && status === 'answered' && communication.questions.map(q => {
                const evidence = communication.answers?.[q.id]?.evidence;
                return !q.isSecret && evidence ? <Text key={q.id} selectable style={{ color: theme.colors.textSecondary }}>
                    {q.header} · {evidence}
                </Text> : null;
            })}
        </View>
    );
});
