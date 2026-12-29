import { DotOutputImages } from './DotOutputImages';
import * as React from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import type { AgentTextMessage, UserTextMessage } from '@/sync/typesMessage';
import { readReportCards } from '@/sync/dotsWorkspaceRead';
import { storage } from '@/sync/storage';

type Card = Awaited<ReturnType<typeof readReportCards>>[number];
export type InboxWork = Pick<Card, 'id' | 'title' | 'inbox'> & { projectID: string | null };
export const disposition = { open: '待继续', handled: '已处理', parked: '已搁置', linked: '已接续' };
export function workLabel(value: string) {
    return value.replace(/\bdir_[a-z0-9_-]*|(?:sha256:)?[a-f0-9]{32,}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/ig, '').replace(/[\s·]+$/, '').trim();
}
export function workReferenceLabel(title: string, projectID: string | null) {
    const label = [workLabel(title), workLabel(projectID ?? '')].filter(Boolean).join(' · ');
    return label.slice(0, 240).replace(/[\s·]+$/, '') || '工作回报';
}
export const DotInboxContext = React.createContext<{
    scope: Parameters<typeof readReportCards>[0];
    revision: string;
    open: (id: string) => void;
    pin: (id: string, text: string, createdAt: number) => void;
    actions: (item: InboxWork, compact?: boolean) => React.ReactNode;
} | null>(null);

export function MessageInbox({ message }: { message: UserTextMessage | AgentTextMessage }) {
    const inbox = React.useContext(DotInboxContext);
    const { theme: { colors } } = useUnistyles();
    if (!inbox || !message.text.trim()) return null;
    const reference = message.kind === 'user-text' && message.meta?.workReference;
    const event = message.kind === 'agent-text' && message.meta?.dotReport;
    if (event) return <ReportActions key={[event.eventId, ...event.taskIds].join('/')} inbox={inbox} event={event} messageId={message.id} />;
    return <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
        {reference && <Text numberOfLines={2} style={{ color: colors.textSecondary }}>引用 · {reference.label}</Text>}
        {message.serverId && <Pressable accessibilityRole="button" accessibilityLabel="稍后跟进" hitSlop={4}
            style={{ justifyContent: 'center', minHeight: 32 }}
            onPress={() => inbox.pin(message.serverId!, message.kind === 'user-text' ? message.displayText || message.text : message.text, message.createdAt)}>
            <Text style={{ color: colors.textSecondary, fontSize: 13 }}>稍后跟进</Text>
        </Pressable>}
    </View>;
}

function ReportActions({ inbox, event, messageId }: {
    inbox: NonNullable<React.ContextType<typeof DotInboxContext>>;
    event: Parameters<typeof readReportCards>[1]; messageId: string;
}) {
    const { theme: { colors } } = useUnistyles();
    const [cards, setCards] = React.useState<Card[]>();
    const [retry, setRetry] = React.useState(0);
    const scope = inbox.scope;
    // Message projections can recreate the same event. Its ID and task IDs key this component.
    const report = React.useRef(event).current;
    const anchor = React.useRef<View>(null);
    const [nearby, setNearby] = React.useState(Platform.OS !== 'web' || typeof IntersectionObserver === 'undefined');
    // The session list is newest first. Multiple text blocks or a replay of the same
    // event should show one set of controls, independent of the wording of the report.
    const visible = storage(state => state.sessionMessages[scope.dotSessionId]?.messages.find(
        m => m.kind === 'agent-text' && !m.isThinking && m.meta?.dotReport?.eventId === event.eventId)?.id === messageId);
    React.useEffect(() => {
        // A mounted chat transcript may contain dozens of off-screen reports.
        if (!visible || nearby || !anchor.current) return;
        const observer = new IntersectionObserver(entries => {
            if (entries.some(entry => entry.isIntersecting)) setNearby(true);
        }, { rootMargin: '160px 0px' });
        observer.observe(anchor.current as unknown as Element);
        return () => observer.disconnect();
    }, [visible, nearby]);
    React.useEffect(() => {
        if (!visible || !nearby) return;
        let current = true;
        void readReportCards(scope, report).then(rows => { if (current) setCards(rows); },
            () => { if (current) setCards([]); });
        return () => { current = false; };
    }, [scope, report, visible, nearby, retry, inbox.revision]);
    if (visible && !nearby) return <View ref={anchor} />;
    if (!visible || !cards) return null;
    return <>
        {cards.map(card => <View key={card.id} style={{ padding: 12, gap: 6, borderRadius: 12, backgroundColor: colors.surfaceHigh, marginTop: 8 }}>
            <Text numberOfLines={2} style={{ color: colors.text, fontWeight: '600' }}>{workLabel(card.title) || '工作回报'}</Text>
            <Text style={{ color: colors.textSecondary, fontSize: 13 }}>
                {workLabel(card.projectID) || '当前项目'} · {new Date(card.at).toLocaleString()}
            </Text>
            <DotOutputImages sessionId={card.sessionId} images={card.outputImages} />
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <Pressable accessibilityRole="button" accessibilityLabel="查看原报告" onPress={() => inbox.open(card.id)}
                    style={{ minHeight: 36, justifyContent: 'center' }}>
                    <Text style={{ color: colors.textLink }}>查看原报告</Text>
                </Pressable>
                {inbox.actions(card, true)}
            </View>
        </View>)}
        {cards.length < new Set(event.taskIds).size && <Pressable accessibilityRole="button" onPress={() => setRetry(n => n + 1)}>
            <Text style={{ color: colors.textSecondary }}>部分回报无法核对 · 重试</Text>
        </Pressable>}
    </>;
}
