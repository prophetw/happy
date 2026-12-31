import * as React from 'react';
import { Platform, Pressable, Text, View, type LayoutChangeEvent, type ScrollView, type TextStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { dispatchMessage, readDotOriginMessage, type DotOriginMessage } from '@/sync/dispatchMessage';
import {
    buildObservablePromptSegments,
    collectAttentionItems,
    evaluateNoteAudit,
    restrictionExcerpts,
    sectionDisplayMeta,
    type PromptSegment,
    type PromptSegmentSource,
    type TimelineNodeId,
} from '@/sync/dispatchPromptSegments';
import { readDispatch, readDispatchPage, type DispatchRound, type DispatchSection, type DotWorkReportRequest } from '@/sync/dotsWorkspaceRead';
import type { TestloopDotWork } from '@/sync/testloopDots';
import { dotPermissionModeLabel } from './dotPermissionLabels';

type OriginLocator = { kind: 'user' | 'authorization' | 'recovery'; epoch: number; inputSeq: number; inputId: string };

type Props = {
    workspace: string;
    binding: DotWorkReportRequest;
    task?: TestloopDotWork;
    machineLabel?: string;
    directory?: string;
    execution?: string | null;
    selection: string;
    instructions?: React.ReactNode;
    current: () => boolean;
    back: () => void;
    onLocateOrigin?: (input: OriginLocator) => Promise<string>;
    scrollRef?: React.RefObject<ScrollView | null>;
    action: (label: string, press: () => void, disabled?: boolean, compact?: boolean) => React.ReactNode;
    body: TextStyle;
    muted: TextStyle;
    heading: TextStyle;
    surface: string;
};

type NodeTone = 'ok' | 'info' | 'warning' | 'error' | 'unknown';

const KIND_LABELS = { initial: '首派', supplement: '补充', continue: '续办' } as const;
const STATE_LABELS: Record<string, string> = {
    sent: '已发送', delivered: '已投递', queued: '已入队', failed: '投递失败', pending: '等待确认', unknown: '投递未知',
};
const DELIVERY_MODE_LABELS: Record<string, string> = {
    immediate: '立即补充（steer）', queue: '排队发送', continue: '中断续办', 'turn-only': '仅限本轮',
};
const SOURCE_LABELS: Record<string, string> = {
    single: '本轮单次覆盖', pending: '延续选择', dot: '本 Dot', machine: '机器保存值', account: 'Agents 账号偏好',
    auto: '自动建议', fixed: '固定执行器', worker: 'Worker 默认', catalog: '目录匹配', unknown: '来源未知',
};
const LEGACY_SOURCE_LABELS: Record<string, string> = {
    override: '本轮单次覆盖', directive: '/dispatch', spoken: '单次指定', pending: '延续选择',
    defaults: '本 Dot', worker: 'Worker 默认', ambient: '既有授权', tool: '来源未知',
};
const SPEED_LABELS: Record<string, string> = { fast: 'Fast（快速）', standard: '标准速度' };
const MODE_LABELS: Record<string, string> = { legacy: '原授权目录', worktree: '独立工作树' };
const TASK_STATUS_LABELS: Record<string, string> = {
    queued: '排队中', 'waiting-resource': '等待资源', preparing: '准备中', creating: '创建会话中', created: '已创建',
    running: '执行中', observing: '观察中', awaiting_user: '等待处理', canceling: '取消中', blocked: '已阻塞',
    completed: '已完成', failed: '执行失败', canceled: '已取消',
};
const ORIGIN_SOURCE_LABELS: Record<string, string> = {
    user: '原 Dot 对话用户消息', authorization: '原 Dot 持续授权消息', recovery: '原 Dot 恢复触发消息',
    panel: '工作面板直接提交', continuation: '前续任务延续', cleared: '原 Dot 对话已清空',
};

const controls = { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' } as const;

function formatDuration(start?: number, end?: number): string {
    if (start === undefined || end === undefined || end < start) return '未知';
    const ms = end - start;
    if (ms < 1000) return `${ms} ms`;
    const sec = ms / 1000;
    if (sec < 60) return `${sec.toFixed(2)} 秒`;
    const mins = Math.floor(sec / 60);
    return `${mins} 分 ${(sec % 60).toFixed(1)} 秒`;
}

function formatChars(n?: number): string {
    if (n === undefined) return '未知';
    return `${n.toLocaleString()} 字符`;
}

function useDispatchPalette() {
    const { theme } = useUnistyles();
    const dark = theme.dark;
    const c = theme.colors;
    const tone: Record<NodeTone, { accent: string; bg: string; border: string; icon: keyof typeof Ionicons.glyphMap }> = {
        ok: {
            accent: dark ? '#4ADE80' : '#15803D',
            bg: dark ? 'rgba(74, 222, 128, 0.14)' : 'rgba(21, 128, 61, 0.10)',
            border: dark ? 'rgba(74, 222, 128, 0.35)' : 'rgba(21, 128, 61, 0.28)',
            icon: 'checkmark',
        },
        info: {
            accent: dark ? '#60A5FA' : '#1D4ED8',
            bg: dark ? 'rgba(96, 165, 250, 0.14)' : 'rgba(29, 78, 216, 0.10)',
            border: dark ? 'rgba(96, 165, 250, 0.35)' : 'rgba(29, 78, 216, 0.28)',
            icon: 'information',
        },
        warning: {
            accent: dark ? '#FBBF24' : '#B45309',
            bg: dark ? 'rgba(251, 191, 36, 0.15)' : 'rgba(180, 83, 9, 0.10)',
            border: dark ? 'rgba(251, 191, 36, 0.38)' : 'rgba(180, 83, 9, 0.28)',
            icon: 'alert',
        },
        error: {
            accent: dark ? '#F87171' : '#DC2626',
            bg: dark ? 'rgba(248, 113, 113, 0.15)' : 'rgba(220, 38, 38, 0.10)',
            border: dark ? 'rgba(248, 113, 113, 0.38)' : 'rgba(220, 38, 38, 0.28)',
            icon: 'close',
        },
        unknown: {
            accent: dark ? '#9CA3AF' : '#6B7280',
            bg: dark ? 'rgba(156, 163, 175, 0.15)' : 'rgba(107, 114, 128, 0.10)',
            border: dark ? 'rgba(156, 163, 175, 0.35)' : 'rgba(107, 114, 128, 0.28)',
            icon: 'help',
        },
    };
    const segmentColor = (source: PromptSegmentSource): { accent: string; bg: string; tagBg: string } => {
        switch (source) {
            case 'delegation':
                return { accent: dark ? '#60A5FA' : '#2563EB', bg: dark ? 'rgba(96,165,250,0.08)' : 'rgba(37,99,235,0.05)', tagBg: dark ? 'rgba(96,165,250,0.18)' : 'rgba(37,99,235,0.12)' };
            case 'preference':
                return { accent: dark ? '#2DD4BF' : '#0F766E', bg: dark ? 'rgba(45,212,191,0.08)' : 'rgba(15,118,110,0.05)', tagBg: dark ? 'rgba(45,212,191,0.18)' : 'rgba(15,118,110,0.12)' };
            case 'criteria':
                return { accent: dark ? '#818CF8' : '#4F46E5', bg: dark ? 'rgba(129,140,248,0.08)' : 'rgba(79,70,229,0.05)', tagBg: dark ? 'rgba(129,140,248,0.18)' : 'rgba(79,70,229,0.12)' };
            case 'worker_instructions_header':
            case 'worker_instruction_account':
                return { accent: dark ? '#FBBF24' : '#B45309', bg: dark ? 'rgba(251,191,36,0.08)' : 'rgba(180,83,9,0.05)', tagBg: dark ? 'rgba(251,191,36,0.18)' : 'rgba(180,83,9,0.12)' };
            case 'worker_instruction_dot':
                return { accent: dark ? '#C084FC' : '#7E22CE', bg: dark ? 'rgba(192,132,252,0.08)' : 'rgba(126,34,206,0.05)', tagBg: dark ? 'rgba(192,132,252,0.18)' : 'rgba(126,34,206,0.12)' };
            case 'note_reference':
                return { accent: dark ? '#38BDF8' : '#0284C7', bg: dark ? 'rgba(56,189,248,0.08)' : 'rgba(2,132,199,0.05)', tagBg: dark ? 'rgba(56,189,248,0.18)' : 'rgba(2,132,199,0.12)' };
            case 'worker_candidate':
            case 'worker_checkout_rule':
            case 'worker_delivery_rule':
            case 'worker_workspace_report':
            case 'worker_environment':
            case 'worker_closeout_rule':
            case 'worker_unclassified':
                return { accent: dark ? '#FB923C' : '#C2410C', bg: dark ? 'rgba(251,146,60,0.08)' : 'rgba(194,65,12,0.05)', tagBg: dark ? 'rgba(251,146,60,0.18)' : 'rgba(194,65,12,0.12)' };
            case 'unclassified':
                return { accent: dark ? '#9CA3AF' : '#4B5563', bg: dark ? 'rgba(156,163,175,0.08)' : 'rgba(75,85,99,0.06)', tagBg: dark ? 'rgba(156,163,175,0.18)' : 'rgba(75,85,99,0.12)' };
        }
    };
    return { dark, colors: c, tone, segmentColor };
}

async function copyText(text: string): Promise<boolean> {
    try {
        if (await Clipboard.setStringAsync(text)) return true;
    } catch { /* fallback below */ }
    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
    }
    return false;
}

export function DotDispatchDetail(props: Props) {
    const { action, body, muted, heading, workspace, binding, task, machineLabel, directory, execution, selection, current, onLocateOrigin, scrollRef } = props;
    const palette = useDispatchPalette();
    const { colors, tone } = palette;

    const [query, request] = React.useState<{ id?: string }>({});
    const [round, setRound] = React.useState<DispatchRound | null>();
    const [message, setMessage] = React.useState<Awaited<ReturnType<typeof dispatchMessage>> | null>();
    const [originMessage, setOriginMessage] = React.useState<DotOriginMessage | null>();
    const [originLocateError, setOriginLocateError] = React.useState('');
    const [view, setView] = React.useState<'timeline' | 'prompt' | 'raw' | 'message'>('timeline');
    const [promptSource, setPromptSource] = React.useState<'execution' | 'host'>('execution');
    const [raw, setRaw] = React.useState('');
    const [sectionTexts, setSectionTexts] = React.useState<Record<string, string>>({});
    const [loadingSection, setLoadingSection] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
    const [expandedNodes, setExpandedNodes] = React.useState<Partial<Record<TimelineNodeId, boolean>>>({});
    const [highlightedNode, setHighlightedNode] = React.useState<TimelineNodeId | null>(null);
    const [expandedPromptSegs, setExpandedPromptSegs] = React.useState<Record<string, boolean>>({});
    const [showLegacySelection, setShowLegacySelection] = React.useState(false);

    const nodeOffsets = React.useRef<Partial<Record<TimelineNodeId, number>>>({});
    const nodeRefs = React.useRef<Partial<Record<TimelineNodeId, View | null>>>({});
    const timelineOriginY = React.useRef(0);

    React.useEffect(() => {
        let live = true;
        const valid = () => live && current();
        setRound(undefined);
        setMessage(undefined);
        setOriginMessage(undefined);
        setOriginLocateError('');
        setRaw('');
        setSectionTexts({});
        setLoadingSection(null);
        setError('');
        setHighlightedNode(null);
        setExpandedPromptSegs({});
        setPromptSource('execution');
        readDispatch(workspace, binding, randomUUID(), query.id).then(data => {
            if (!valid()) return;
            setRound(data);
            if (!data) return;
            // Auto-expand nodes with immediate audit value (notes when present, model when overridden/mismatched, host injections when worker instructions exist)
            const initialExpand: Partial<Record<TimelineNodeId, boolean>> = {};
            if (data.notes.length > 0) initialExpand.notes = true;
            if (data.primary && (task?.workerInstructions || data.preference || data.criteriaRevision !== undefined || data.redactedNoteRefs)) {
                initialExpand.host_injections = true;
            }
            if (data.primary && task?.dispatchSelection?.mismatched) initialExpand.model = true;
            setExpandedNodes(initialExpand);

            // On-demand load of the single bound execution session message (limit=1 when no notes, 100 when notes exist)
            if (execution && data.sessionId === execution && (data.position || data.after)) {
                dispatchMessage(workspace, binding.taskId, execution, data, valid)
                    .then(value => { if (valid()) setMessage(value); }, () => { if (valid()) setMessage(null); });
            } else {
                setMessage(null);
            }

            // On-demand load of the single bound originating user message from Dot chat
            if (data.origin && (data.origin.source === 'user' || data.origin.source === 'authorization' || data.origin.source === 'recovery')) {
                readDotOriginMessage(binding.dotSessionId, { inputSeq: data.origin.inputSeq, inputId: data.origin.inputId }, valid)
                    .then(value => { if (valid()) setOriginMessage(value); }, () => { if (valid()) setOriginMessage(null); });
            } else {
                setOriginMessage(null);
            }
        }, () => { if (valid()) setError('暂时无法核对派发回执'); });
        return () => { live = false; };
    }, [query, execution]);

    const backToTimeline = () => { setView('timeline'); setError(''); };

    const nextPage = async () => {
        if (!round || busy || !current()) return;
        setBusy(true); setError('');
        try {
            const page = await readDispatchPage(workspace, binding, randomUUID(), round, raw.length);
            if (current()) setRaw(prev => prev + page);
        } catch { if (current()) setError('原文读取失败，请重试'); }
        finally { setBusy(false); }
    };

    const ensureSectionText = async (key: string, section: DispatchSection) => {
        if (!round || !current()) return;
        if (sectionTexts[key] !== undefined) return;
        if (raw.length >= section.end) {
            setSectionTexts(prev => ({ ...prev, [key]: raw.slice(section.start, section.end) }));
            return;
        }
        setLoadingSection(key);
        setError('');
        try {
            let collected = '';
            let cursor = section.start;
            while (cursor < section.end && current()) {
                const chunk = await readDispatchPage(workspace, binding, randomUUID(), round, cursor);
                if (!chunk) break;
                collected += chunk;
                cursor += chunk.length;
                if (collected.length >= section.chars) break;
            }
            if (current()) {
                setSectionTexts(prev => ({ ...prev, [key]: collected.slice(0, section.chars) }));
            }
        } catch {
            if (current()) setError('分段正文读取失败，请重试');
        } finally {
            if (current()) setLoadingSection(null);
        }
    };

    const openPromptView = async () => {
        setView('prompt');
        if (!round || round.total <= 0 || raw.length >= round.total || busy || !current()) return;
        setBusy(true); setError('');
        try {
            let acc = raw;
            while (acc.length < round.total && current()) {
                const chunk = await readDispatchPage(workspace, binding, randomUUID(), round, acc.length);
                if (!chunk) break;
                acc += chunk;
            }
            if (current()) setRaw(acc);
        } catch { if (current()) setError('原文读取失败，请重试'); }
        finally { if (current()) setBusy(false); }
    };

    const locate = async () => {
        if (!round || busy || !current() || !execution) return;
        setBusy(true); setError('');
        try {
            const value = message || await dispatchMessage(workspace, binding.taskId, execution, round, current);
            if (current()) { setMessage(value); setView('message'); }
        } catch { if (current()) setError('无法定位本轮消息，可能已清理或缺少匹配回执。'); }
        finally { setBusy(false); }
    };

    const triggerCopy = async (key: string, text: string) => {
        const ok = await copyText(text);
        if (!current()) return;
        setCopiedKey(ok ? key : `fail:${key}`);
        setTimeout(() => { if (current()) setCopiedKey(prev => prev === key || prev === `fail:${key}` ? null : prev); }, 2000);
    };

    const toggleNode = (id: TimelineNodeId) => {
        setExpandedNodes(prev => ({ ...prev, [id]: !prev[id] }));
    };

    const jumpToNode = (id: TimelineNodeId) => {
        setView('timeline');
        setExpandedNodes(prev => ({ ...prev, [id]: true }));
        setHighlightedNode(id);
        setTimeout(() => {
            if (!current()) return;
            const domNode = nodeRefs.current[id] as unknown as { scrollIntoView?: (opts: object) => void } | null;
            if (Platform.OS === 'web' && domNode?.scrollIntoView) {
                domNode.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            } else if (scrollRef?.current && nodeOffsets.current[id] !== undefined) {
                scrollRef.current.scrollTo({ y: Math.max(0, timelineOriginY.current + nodeOffsets.current[id]! - 12), animated: true });
            }
        }, 60);
        setTimeout(() => { if (current()) setHighlightedNode(prev => prev === id ? null : prev); }, 2200);
    };

    const noteAudits = React.useMemo(() => {
        if (!round) return [];
        const sessionLoaded = message === undefined ? null : message !== null;
        return round.notes.map(note => evaluateNoteAudit(note, message?.reads.get(note.id), sessionLoaded));
    }, [round, message]);

    const observablePrompt = React.useMemo(() => {
        if (!round) return null;
        return buildObservablePromptSegments({
            round,
            hostText: raw,
            executionText: message?.text,
            preferredSource: promptSource,
        });
    }, [round, raw, message, promptSource]);

    const workerBlocks = React.useMemo(() => {
        if (!round || !message?.text) return [];
        const res = buildObservablePromptSegments({
            round,
            hostText: raw,
            executionText: message.text,
            preferredSource: 'execution',
        });
        return res.workerBlocks;
    }, [round, raw, message]);

    const attentionItems = React.useMemo(() => {
        if (!round) return [];
        return collectAttentionItems({
            round,
            task,
            noteAudits,
            workerBlockCount: workerBlocks.length,
        });
    }, [round, task, noteAudits, workerBlocks.length]);

    const feedback = !!error && <Text accessibilityLiveRegion="polite" style={[muted, { color: tone.error.accent }]}>{error}</Text>;

    // Sub-views: Raw paginated host text OR Execution session message
    if (round && (view === 'raw' || view === 'message')) {
        const displayText = view === 'raw' ? raw : (message?.text ?? '');
        return <View testID="dispatch-detail" style={{ gap: 12 }}>
            <View style={controls}>
                {action('返回派发详情', backToTimeline, busy, true)}
                <Text style={muted}>{KIND_LABELS[round.kind]} · {view === 'raw' ? '宿主组装原文' : '执行会话消息 #' + message?.seq}</Text>
                {!!displayText && action(copiedKey === view ? '已复制' : '复制全文', () => void triggerCopy(view, displayText), false, true)}
            </View>
            <Text style={muted}>
                {view === 'raw'
                    ? `发送请求中保存的正文（已加载 ${raw.length.toLocaleString()} / ${round.total.toLocaleString()} 字符），不含传输元数据。`
                    : `执行会话中的用户消息（共 ${displayText.length.toLocaleString()} 字符），可能包含执行端附加要求。模型内部系统提示不可见。`}
            </Text>
            <View style={{ backgroundColor: props.surface, borderRadius: 10, padding: 12, borderWidth: 1, borderColor: colors.divider }}>
                <Text selectable testID="dispatch-text" style={[body, { lineHeight: 20 }]}>{displayText}</Text>
            </View>
            {feedback}
            <View style={controls}>
                {view === 'raw' && raw.length < round.total && action(busy ? '读取中…' : '继续读取原文', nextPage, busy)}
                {action('返回本轮', backToTimeline, busy, true)}
            </View>
        </View>;
    }

    const renderBadge = (label: string, t: NodeTone) => (
        <View style={{
            paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999,
            backgroundColor: tone[t].bg, borderWidth: 1, borderColor: tone[t].border,
        }}>
            <Text style={{ fontSize: 11, fontWeight: '600', color: tone[t].accent }}>{label}</Text>
        </View>
    );

    const renderTimelineNode = (cfg: {
        id: TimelineNodeId;
        step: number;
        title: string;
        summary: string;
        badge?: { label: string; tone: NodeTone };
        nodeTone: NodeTone;
        last?: boolean;
        children: React.ReactNode;
    }) => {
        const isOpen = !!expandedNodes[cfg.id];
        const isHighlighted = highlightedNode === cfg.id;
        const t = tone[cfg.nodeTone];
        return <View
            key={cfg.id}
            ref={el => { nodeRefs.current[cfg.id] = el; }}
            testID={`dispatch-node-${cfg.id}`}
            onLayout={(e: LayoutChangeEvent) => { nodeOffsets.current[cfg.id] = e.nativeEvent.layout.y; }}
            style={{ flexDirection: 'row', alignItems: 'stretch', gap: 10 }}>
            {/* Left timeline rail: status icon + vertical connecting line */}
            <View style={{ width: 24, alignItems: 'center' }}>
                <View style={{
                    width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center',
                    backgroundColor: t.bg, borderWidth: 1.5, borderColor: t.accent, marginTop: 8,
                }}>
                    <Ionicons name={t.icon} size={13} color={t.accent} />
                </View>
                {!cfg.last && <View style={{ width: 2, flex: 1, minHeight: 14, backgroundColor: colors.divider, marginTop: 4 }} />}
            </View>
            {/* Right card */}
            <View style={{
                flex: 1, minWidth: 0, marginBottom: cfg.last ? 0 : 10,
                backgroundColor: props.surface, borderRadius: 12,
                borderWidth: isHighlighted ? 1.5 : 1,
                borderColor: isHighlighted ? t.accent : colors.divider,
                overflow: 'hidden',
            }}>
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: isOpen }}
                    onPress={() => toggleNode(cfg.id)}
                    style={{ paddingHorizontal: 12, paddingVertical: 9, gap: 4 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <Text style={[body, { fontWeight: '600', flexShrink: 1 }]}>{cfg.step}. {cfg.title}</Text>
                            {cfg.badge && renderBadge(cfg.badge.label, cfg.badge.tone)}
                        </View>
                        <Ionicons name={isOpen ? 'chevron-down' : 'chevron-forward'} size={15} color={colors.textSecondary} />
                    </View>
                    <Text style={[muted, { fontSize: 12, lineHeight: 17 }]} numberOfLines={isOpen ? undefined : 2}>{cfg.summary}</Text>
                </Pressable>
                {isOpen && <View style={{
                    paddingHorizontal: 12, paddingBottom: 11, paddingTop: 8, gap: 8,
                    borderTopWidth: 1, borderTopColor: colors.divider,
                }}>
                    {cfg.children}
                </View>}
            </View>
        </View>;
    };

    const renderSectionBodyBox = (key: string, section: DispatchSection, fallbackText?: string) => {
        const text = sectionTexts[key] ?? (raw.length >= section.end ? raw.slice(section.start, section.end) : fallbackText);
        const isLoading = loadingSection === key;
        if (text !== undefined) {
            return <View style={{ gap: 6 }}>
                <View style={{
                    backgroundColor: colors.surface, borderRadius: 8, padding: 9,
                    borderWidth: 1, borderColor: colors.divider,
                }}>
                    <Text selectable style={[body, { fontSize: 12, lineHeight: 18 }]}>{text.replace(/^\n+/, '')}</Text>
                </View>
                <View style={controls}>
                    {action(copiedKey === key ? '已复制' : '复制本段', () => void triggerCopy(key, text), false, true)}
                </View>
            </View>;
        }
        return <View style={controls}>
            {action(isLoading ? '读取中…' : `展开本段正文（${formatChars(section.chars)}）`, () => void ensureSectionText(key, section), isLoading || busy, true)}
        </View>;
    };

    // Build Model step breakdown
    const renderModelNode = (currentRound: DispatchRound) => {
        const sel = task?.dispatchSelection;
        const opt = task?.dispatchOptions;
        const fields = ['agent', 'model', 'effort'] as const;
        const fieldNames = { agent: '执行器', model: '模型', effort: '推理强度' };

        if (!currentRound.primary) {
            const hasOverride = Boolean(currentRound.model || currentRound.speed);
            return renderTimelineNode({
                id: 'model',
                step: 4,
                title: '模型与推理强度决策',
                nodeTone: hasOverride ? 'info' : 'ok',
                badge: hasOverride ? { label: '本轮指定', tone: 'info' } : { label: '沿用会话', tone: 'ok' },
                summary: hasOverride
                    ? `本轮请求指定：${[currentRound.model, currentRound.speed && (SPEED_LABELS[currentRound.speed] ?? currentRound.speed)].filter(Boolean).join(' / ')}`
                    : '本轮未覆盖模型或速度，沿用执行会话既有配置',
                children: <View style={{ gap: 6 }}>
                    {currentRound.model && <Text selectable style={body}>本轮请求模型：{currentRound.model}</Text>}
                    {currentRound.speed && <Text style={body}>本轮请求速度：{SPEED_LABELS[currentRound.speed] ?? currentRound.speed}</Text>}
                    {!hasOverride && <Text style={muted}>补充/续办请求未携带新的模型或速度覆写参数。</Text>}
                    <Text style={muted}>会话初始选模依据请切回「首派」查看。</Text>
                </View>,
            });
        }

        let nodeTone: NodeTone = 'ok';
        let badge: { label: string; tone: NodeTone } = { label: '已确认', tone: 'ok' };
        let summary = '历史未记录自动建议与逐项来源（不按当前配置推算）';

        const overriddenFields: string[] = [];
        if (sel) {
            for (const key of fields) {
                const sug = sel.suggestion[key];
                const hostVal = sel.host[key];
                const src = sel.sources[key];
                if (!sel.filtered && sug && hostVal && src !== 'auto' && sug !== hostVal) {
                    overriddenFields.push(fieldNames[key]);
                }
            }
            const sugStr = fields.some(k => sel.suggestion[k])
                ? fields.map(k => sel.suggestion[k] ?? '—').join(' / ') : '未提供';
            const hostStr = fields.map(k => sel.host[k] ?? '默认').join(' / ');
            const workerStr = sel.worker ? fields.map(k => sel.worker?.[k] ?? '未确认').join(' / ') : '未确认';
            summary = `建议 ${sugStr} → 宿主 ${hostStr} → Worker ${workerStr} · 来源 ${fields.map(k => SOURCE_LABELS[sel.sources[k]]).join(' / ')}`;

            if (sel.mismatched) {
                nodeTone = 'error';
                badge = { label: '回执不符', tone: 'error' };
            } else if (overriddenFields.length > 0 || sel.filtered === 'agent' || sel.incompatibleEffort) {
                nodeTone = 'warning';
                badge = { label: overriddenFields.length ? `覆盖${overriddenFields.join('/')}` : '已过滤', tone: 'warning' };
            } else if (!sel.worker) {
                nodeTone = 'unknown';
                badge = { label: '待确认', tone: 'unknown' };
            }
        } else {
            nodeTone = opt?.confirmed ? 'info' : 'unknown';
            badge = opt?.confirmed ? { label: '旧回执已确认', tone: 'info' } : { label: '历史未知', tone: 'unknown' };
            if (opt) {
                summary = `${opt.confirmed ? 'Worker 确认' : '派活参数'} · ${fields.map(k => opt[k] ?? '未记录').join(' / ')}（自动建议与逐项来源历史未记录）`;
            }
        }

        const reqPerm = currentRound.requestedPermission;
        const confPerm = currentRound.confirmedPermission ?? (opt?.confirmed ? opt.permissionMode : undefined);
        const reqSpeed = currentRound.requestedSpeed ?? opt?.speed;
        const confSpeed = currentRound.confirmedSpeed;

        return renderTimelineNode({
            id: 'model',
            step: 4,
            title: '模型自动建议 → 宿主决定 → Worker 确认',
            nodeTone,
            badge,
            summary,
            children: <View style={{ gap: 8 }}>
                {sel ? <>
                    <View style={{ gap: 4 }}>
                        <Text style={[muted, { fontWeight: '600' }]}>1. 自动建议（由 Dot 按任务选择）</Text>
                        <Text selectable style={body}>
                            {fields.some(k => sel.suggestion[k])
                                ? fields.map(k => `${fieldNames[k]}：${sel.suggestion[k] ?? '未提供'}`).join(' · ')
                                : '未提供自动建议'}
                        </Text>
                    </View>
                    <View style={{ gap: 4 }}>
                        <Text style={[muted, { fontWeight: '600' }]}>2. 宿主最终决定及逐项来源</Text>
                        {fields.map(k => {
                            const src = sel.sources[k];
                            const srcLabel = src === 'single' && task?.dispatchSource !== 'override' ? '单次指定' : (SOURCE_LABELS[src] ?? src);
                            const overridden = !sel.filtered && sel.suggestion[k] && src !== 'auto' && sel.suggestion[k] !== sel.host[k];
                            return <View key={k} style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                                <Text selectable style={body}>{fieldNames[k]}：{sel.host[k] ?? '沿用默认'}</Text>
                                {renderBadge(overridden ? `${srcLabel} · 覆盖建议` : srcLabel, overridden ? 'warning' : 'info')}
                            </View>;
                        })}
                        {sel.filtered === 'fixed' && <Text style={[muted, { color: tone.info.accent }]}>固定执行器仅使用 Worker 默认，已过滤自动建议。</Text>}
                        {sel.filtered === 'agent' && <Text style={[muted, { color: tone.warning.accent }]}>建议的执行器不匹配，已过滤其模型和推理强度。</Text>}
                        {sel.savedAgentScope && <Text style={muted}>Worker 默认执行器有{SOURCE_LABELS[sel.savedAgentScope]}，优先于建议的执行器。</Text>}
                        {sel.incompatibleEffort && <Text style={[muted, { color: tone.warning.accent }]}>{SOURCE_LABELS[sel.incompatibleEffort]}的强度与所选模型不兼容，已过滤。</Text>}
                    </View>
                    <View style={{ gap: 4 }}>
                        <Text style={[muted, { fontWeight: '600' }]}>3. Worker 确认配置</Text>
                        <Text selectable style={[body, sel.mismatched ? { color: tone.error.accent } : undefined]}>
                            {sel.worker
                                ? fields.map(k => `${fieldNames[k]}：${sel.worker?.[k] ?? '未确认'}`).join(' · ')
                                : 'Worker 配置尚未确认'}
                        </Text>
                        {sel.mismatched && <Text style={{ fontSize: 12, color: tone.error.accent, fontWeight: '600' }}>警告：Worker 确认回执与宿主请求不符。</Text>}
                    </View>
                </> : <View style={{ gap: 4 }}>
                    <Text style={body}>自动建议与逐项来源：历史未记录（不按当前配置推算）。</Text>
                    {task?.dispatchSource && task.dispatchSource !== 'tool' && (
                        <Text style={muted}>原回执来源：{LEGACY_SOURCE_LABELS[task.dispatchSource] ?? task.dispatchSource}</Text>
                    )}
                    {opt && <Text selectable style={body}>
                        {opt.confirmed ? 'Worker 确认配置' : '派活参数'}：{fields.map(k => `${fieldNames[k]} ${opt[k] ?? '未记录'}`).join(' · ')}
                    </Text>}
                    {!opt && <Text style={muted}>Worker 配置未确认。</Text>}
                </View>}
                {(reqPerm || confPerm || reqSpeed || confSpeed || currentRound.fixedLaunch) && (
                    <View style={{ gap: 3, paddingTop: 4, borderTopWidth: 1, borderTopColor: colors.divider }}>
                        {(reqPerm || confPerm) && <Text style={muted}>
                            权限模式：{[
                                reqPerm && `请求 ${dotPermissionModeLabel(opt?.agent ?? sel?.host.agent, reqPerm)}`,
                                confPerm && `确认 ${dotPermissionModeLabel(opt?.agent ?? sel?.worker?.agent, confPerm)}`,
                            ].filter(Boolean).join(' → ')}
                        </Text>}
                        {(reqSpeed || confSpeed) && <Text style={muted}>
                            速度：{[
                                reqSpeed && `请求 ${SPEED_LABELS[reqSpeed] ?? reqSpeed}`,
                                confSpeed && `确认 ${SPEED_LABELS[confSpeed] ?? confSpeed}`,
                            ].filter(Boolean).join(' → ')}
                        </Text>}
                        {currentRound.fixedLaunch && <Text style={muted}>执行器属性：固定执行器（不接受线缆覆写）</Text>}
                    </View>
                )}
                <Text style={muted}>选模依据仅说明 Dot 和宿主如何选择执行器。未记录的决策信息未知。</Text>
            </View>,
        });
    };

    const renderTimeline = (currentRound: DispatchRound) => {
        const sections = currentRound.sections ?? [];
        const delegationSec = sections.find(s => s.kind === 'delegation');
        const hostInjectedSecs = sections.filter(s =>
            s.kind === 'preference' || s.kind === 'criteria'
            || s.kind === 'worker_instruction_account' || s.kind === 'worker_instruction_dot'
            || s.kind === 'note_reference');
        const hostAddedChars = sections
            .filter(s => s.kind !== 'delegation' && s.kind !== 'unclassified')
            .reduce((sum, s) => sum + s.chars, 0);

        // Node 1: Origin
        const origin = currentRound.origin;
        const canLocateOriginNow = Boolean(
            onLocateOrigin && origin && (origin.source === 'user' || origin.source === 'authorization' || origin.source === 'recovery'),
        );
        const originTone: NodeTone = !origin ? 'unknown'
            : origin.source === 'cleared' ? 'warning'
            : origin.source === 'panel' || origin.source === 'continuation' ? 'info'
            : originMessage ? 'ok' : originMessage === null ? 'warning' : 'info';
        const originBadge = !origin ? { label: '无绑定', tone: 'unknown' as const }
            : origin.source === 'cleared' ? { label: '对话已清空', tone: 'warning' as const }
            : origin.source === 'panel' ? { label: '面板发起', tone: 'info' as const }
            : origin.source === 'continuation' ? { label: '任务延续', tone: 'info' as const }
            : originMessage ? { label: `#${originMessage.seq}`, tone: 'ok' as const }
            : originMessage === null ? { label: '未找到消息', tone: 'warning' as const }
            : { label: '核对中', tone: 'info' as const };
        const originSummary = !origin
            ? '缺少原对话绑定依据，无法确认用户原始要求'
            : origin.source === 'panel'
                ? '由工作面板直接提交本轮内容（无原对话用户消息）'
                : origin.source === 'continuation'
                    ? '由前续任务延续创建（不借用前单用户消息）'
                    : origin.source === 'cleared'
                        ? `原 Dot 对话已清空（原轮次 epoch ${origin.epoch}，消息 #${origin.inputSeq}），无法定位`
                        : originMessage
                            ? `原对话 #${originMessage.seq} · ${formatChars(originMessage.text.length)} · ${originMessage.text.slice(0, 72).replace(/\s+/g, ' ')}${originMessage.text.length > 72 ? '…' : ''}`
                            : originMessage === null
                                ? `已绑定原对话 #${origin.inputSeq}，但未找到消息正文（可能已删除或尚未同步）`
                                : `正在按原对话 #${origin.inputSeq} 核对用户原始消息…`;

        // Node 2: Dot actual delegation
        const delegationChars = delegationSec?.chars ?? currentRound.instructionChars;
        const delegationText = delegationSec && (sectionTexts[`sec-delegation-${delegationSec.start}`]
            ?? (raw.length >= delegationSec.end ? raw.slice(delegationSec.start, delegationSec.end) : undefined));
        const layers = currentRound.primary ? task?.workerInstructions : undefined;
        const excerpts = restrictionExcerpts([
            ['本轮用户原话', origin?.source === 'user' ? originMessage?.text : undefined],
            [delegationText ? 'Dot 交办' : 'Dot 交办摘要', delegationText ?? (delegationChars ? currentRound.preview : undefined)],
            ['账号接单指令', layers?.account?.text],
            ['本 Dot 接单指令', layers?.dot?.text],
        ]);
        const deltaFromUser = originMessage && delegationChars !== undefined
            ? delegationChars - originMessage.text.length : undefined;
        const delegationTone: NodeTone = delegationChars !== undefined ? 'ok' : currentRound.total > 0 ? 'unknown' : 'warning';
        const delegationSummary = delegationChars !== undefined
            ? `${currentRound.primary ? 'Dot 整理交办' : KIND_LABELS[currentRound.kind] + '正文'} · ${formatChars(delegationChars)}`
                + (deltaFromUser !== undefined ? `（较原话 ${deltaFromUser >= 0 ? '+' : ''}${deltaFromUser} 字符）` : '')
                + (currentRound.preview ? ` · ${currentRound.preview.slice(0, 60).replace(/\s+/g, ' ')}${delegationChars > 60 ? '…' : ''}` : '')
            : currentRound.total > 0
                ? `任务指令与宿主附加边界未知（宿主发送总计 ${formatChars(currentRound.total)}）`
                : '本轮发送正文为空或未记录';

        // Node 3: Machine / Directory / Executor
        const executorName = task?.dispatchSelection?.worker?.agent
            ?? task?.dispatchSelection?.host?.agent
            ?? task?.dispatchOptions?.agent;
        const modeLabel = task?.execution?.mode ? (MODE_LABELS[task.execution.mode] ?? task.execution.mode) : undefined;
        const envParts = [machineLabel, executorName, modeLabel].filter(Boolean);
        const envTone: NodeTone = envParts.length ? 'ok' : 'unknown';

        // Node 5: Host injections
        const hostInjectTone: NodeTone = currentRound.redactedNoteRefs ? 'warning'
            : hostInjectedSecs.length > 0 || (currentRound.primary && task?.workerInstructions) ? 'info'
            : delegationSec ? 'ok' : 'unknown';
        const injectLabels = hostInjectedSecs.map(s => {
            if (s.kind === 'preference') return '项目工程偏好';
            if (s.kind === 'criteria') return `宿主验收 v${s.revision ?? '?'}`;
            if (s.kind === 'worker_instruction_account') return `账号接单指令 v${s.version ?? '?'}`;
            if (s.kind === 'worker_instruction_dot') return `本 Dot 接单指令 v${s.version ?? '?'}`;
            if (s.kind === 'note_reference') return '随记参考提示';
            return s.kind;
        });
        if (!hostInjectedSecs.length && currentRound.primary && task?.workerInstructions) {
            if (task.workerInstructions.account) injectLabels.push(`账号接单指令 v${task.workerInstructions.account.version}`);
            if (task.workerInstructions.dot) injectLabels.push(`本 Dot 接单指令 v${task.workerInstructions.dot.version}`);
        }
        const hostInjectSummary = injectLabels.length > 0
            ? `新增 ${injectLabels.length} 项${hostAddedChars > 0 ? `（+${formatChars(hostAddedChars)}）` : ''}：${injectLabels.join('、')}`
                + (currentRound.redactedNoteRefs ? ` · 已脱敏 ${currentRound.redactedNoteRefs} 处不可用随记` : '')
            : currentRound.primary
                ? (delegationSec ? '宿主未附加额外指令、偏好或随记参考' : '未记录宿主附加项（边界未知，不按当前配置推算）')
                : '本轮补充/续办无宿主额外附加项';

        // Node 6: Worker receipt & assembly
        const hasSessionBinding = Boolean(execution && execution === currentRound.sessionId);
        const workerDelta = message?.text && currentRound.total > 0 ? message.text.length - currentRound.total : undefined;
        const workerTone: NodeTone = currentRound.state === 'failed' ? 'error'
            : message ? 'ok'
            : currentRound.state === 'queued' || currentRound.state === 'pending' ? 'warning'
            : hasSessionBinding && message === undefined ? 'info'
            : 'unknown';
        const workerBadge = currentRound.state === 'failed' ? { label: '投递失败', tone: 'error' as const }
            : message ? { label: `消息 #${message.seq}`, tone: 'ok' as const }
            : { label: STATE_LABELS[currentRound.state] ?? '投递未知', tone: workerTone };
        const workerSummary = currentRound.state === 'failed'
            ? `派发未送达${currentRound.errorCode ? `（${currentRound.errorCode}）` : ''}${currentRound.deliveryReason ? ` · ${currentRound.deliveryReason}` : ''}`
            : message
                ? `已确认执行会话消息 #${message.seq}（共 ${formatChars(message.text.length)}）`
                    + (workerBlocks.length > 0
                        ? ` · Worker 附加 ${workerBlocks.length} 段（+${formatChars(workerBlocks.reduce((s, b) => s + b.chars, 0))}）`
                        : workerDelta && workerDelta > 0
                            ? ` · 较宿主正文 +${formatChars(workerDelta)}`
                            : ' · 与宿主正文长度一致')
                : hasSessionBinding && message === undefined
                    ? '正在读取执行会话消息核对 Worker 组装结果…'
                    : hasSessionBinding && message === null
                        ? '未能读取执行会话消息（可能已清理或暂不可用），Worker 组装无法确认'
                        : '缺少独立消息定位依据，无法定位本轮会话消息或核对 Worker 组装';

        // Node 7: Note tool calls
        const okNotes = noteAudits.filter(n => n.status === 'ok').length;
        const failNotes = noteAudits.filter(n => n.status === 'failed').length;
        const partialFailNotes = noteAudits.filter(n => n.status === 'partial_failed').length;
        const unconfirmedNotes = noteAudits.filter(n => n.status === 'unconfirmed').length;
        const notesTone: NodeTone = failNotes > 0 ? 'error'
            : partialFailNotes > 0 || unconfirmedNotes > 0 ? 'warning'
            : 'ok';
        const notesBadge = !noteAudits.length
            ? { label: '无引用', tone: 'ok' as const }
            : failNotes > 0 ? { label: `${failNotes} 失败`, tone: 'error' as const }
            : partialFailNotes > 0 ? { label: '成功与失败均有记录', tone: 'warning' as const }
            : unconfirmedNotes > 0 ? { label: `${unconfirmedNotes} 无法确认`, tone: 'warning' as const }
            : { label: `${okNotes} 读取成功`, tone: 'ok' as const };
        const notesSummary = !noteAudits.length
            ? (currentRound.redactedNoteRefs
                ? `无可用全局随记引用（另有 ${currentRound.redactedNoteRefs} 处不可用/私有引用已脱敏）`
                : '本轮不含全局随记引用')
            : [
                `共 ${noteAudits.length} 条全局随记`,
                okNotes > 0 && `${okNotes} 条读取成功`,
                partialFailNotes > 0 && `${partialFailNotes} 条有成功和失败记录`,
                failNotes > 0 && `${failNotes} 条读取失败`,
                unconfirmedNotes > 0 && `${unconfirmedNotes} 条无法确认是否读取`,
            ].filter(Boolean).join(' · ');

        // Node 8: Execution duration & report
        const statusText = task?.statusLabel ?? (task?.status ? (TASK_STATUS_LABELS[task.status] ?? task.status) : '状态未知');
        const execDur = formatDuration(task?.timing?.startedAt, task?.timing?.endedAt);
        const totalDur = formatDuration(task?.timing?.admittedAt, task?.timing?.deliveredAt);
        const outcomeTone: NodeTone = task?.status === 'failed' || task?.observationError ? 'error'
            : task?.status === 'completed' ? 'ok'
            : task?.status === 'canceled' || task?.status === 'blocked' || task?.status === 'awaiting_user' ? 'warning'
            : task ? 'info' : 'unknown';
        const outcomeSummary = !task
            ? '缺少任务回报摘要'
            : currentRound.primary
                ? [
                    statusText,
                    execDur !== '未知' && `执行 ${execDur}`,
                    task.timing?.deliveredAt !== undefined || task.notificationState === 'accepted' ? '已回传原 Dot'
                        : task.notificationState === 'queued' ? '回传已入队' : null,
                ].filter(Boolean).join(' · ')
                : `本轮状态：${STATE_LABELS[currentRound.state] ?? '未知'}（任务整体：${statusText}）`;

        return <View onLayout={e => { timelineOriginY.current = e.nativeEvent.layout.y; }}>
            {renderTimelineNode({
                id: 'origin',
                step: 1,
                title: '用户原始要求与原对话定位',
                nodeTone: originTone,
                badge: originBadge,
                summary: originSummary,
                children: <View style={{ gap: 6 }}>
                    {origin && <Text style={muted}>触发来源：{ORIGIN_SOURCE_LABELS[origin.source] ?? origin.source}</Text>}
                    {originMessage && <>
                        <Text style={muted}>
                            原对话消息 #{originMessage.seq} · {formatChars(originMessage.text.length)}
                            {originMessage.createdAt ? ` · ${new Date(originMessage.createdAt).toLocaleString()}` : ''}
                        </Text>
                        <View style={{ backgroundColor: colors.surface, borderRadius: 8, padding: 9, borderWidth: 1, borderColor: colors.divider }}>
                            <Text selectable style={[body, { fontSize: 12, lineHeight: 18 }]}>{originMessage.text}</Text>
                        </View>
                    </>}
                    {canLocateOriginNow && origin && (origin.source === 'user' || origin.source === 'authorization' || origin.source === 'recovery') && (
                        <View style={controls}>
                            {action('定位原对话', () => {
                                setOriginLocateError('');
                                void onLocateOrigin!({
                                    kind: origin.source,
                                    epoch: origin.epoch,
                                    inputSeq: origin.inputSeq,
                                    inputId: origin.inputId,
                                }).then(msg => { if (msg && current()) setOriginLocateError(msg); });
                            }, busy, true)}
                        </View>
                    )}
                    {!!originLocateError && <Text style={[muted, { color: tone.error.accent }]}>{originLocateError}</Text>}
                    {!origin && <Text style={muted}>缺少该轮次的原对话消息绑定证据，无法定位或推算原始用户输入。</Text>}
                </View>,
            })}

            {renderTimelineNode({
                id: 'delegation',
                step: 2,
                title: currentRound.primary ? 'Dot 实际交办' : `本轮${KIND_LABELS[currentRound.kind]}内容`,
                nodeTone: delegationTone,
                badge: delegationChars !== undefined ? { label: formatChars(delegationChars), tone: 'ok' } : { label: '边界未知', tone: 'unknown' },
                summary: delegationSummary,
                children: <View style={{ gap: 6 }}>
                    <Text style={muted}>
                        发起时间：{new Date(currentRound.at).toLocaleString()} · 宿主组装总计：{formatChars(currentRound.total)}
                    </Text>
                    {delegationChars !== undefined && originMessage && (
                        <Text style={muted}>
                            变化对比：用户原话 {formatChars(originMessage.text.length)} → 实际交办 {formatChars(delegationChars)}
                            （{deltaFromUser! >= 0 ? '+' : ''}{deltaFromUser} 字符）
                        </Text>
                    )}
                    <View testID="dispatch-restriction-sources" style={{ gap: 4 }}>
                        <Text style={[body, { fontWeight: '600' }]}>限制来源核对</Text>
                        {excerpts.map(({ source, excerpt }) =>
                            <Text selectable key={source} style={body}>{source} · {excerpt}</Text>)}
                        <Text style={muted}>{excerpts.length
                            ? '仅列已加载原文中的相关措辞。引用、否定和重派需结合原对话核对，未证实的来源未知。'
                            : '限制来源未知。可展开交办正文并核对原对话。'}</Text>
                    </View>
                    {!!currentRound.preview && (
                        <Text selectable style={body}>
                            摘要：{currentRound.preview}{(delegationChars ?? currentRound.total) > currentRound.preview.length ? '…' : ''}
                        </Text>
                    )}
                    {delegationSec && renderSectionBodyBox(`sec-delegation-${delegationSec.start}`, delegationSec)}
                    {!delegationSec && currentRound.total > 0 && (
                        <Text style={muted}>当前记录无法可靠区分 Dot 交办正文与附加内容边界，请使用「查看派发原文」核对。</Text>
                    )}
                </View>,
            })}

            {renderTimelineNode({
                id: 'environment',
                step: 3,
                title: '机器 / 目录 / 执行器',
                nodeTone: envTone,
                badge: modeLabel ? { label: modeLabel, tone: 'info' } : undefined,
                summary: envParts.length ? envParts.join(' · ') : '未记录机器或执行目录信息',
                children: <View style={{ gap: 5 }}>
                    <Text selectable style={body}>执行机器：{machineLabel ?? task?.executionMachineID ?? '未记录'}</Text>
                    <Text selectable style={body}>执行目录：{directory ?? task?.execution?.directory ?? '未记录'}</Text>
                    {task?.projectID && <Text selectable style={muted}>项目 ID：{task.projectID}</Text>}
                    <Text style={body}>执行器：{executorName ?? '未确认'}{modeLabel ? ` · 工作区模式：${modeLabel}` : ''}</Text>
                    {task?.execution?.branch && <Text selectable style={muted}>分支：{task.execution.branch}</Text>}
                    {task?.execution?.baseCommit && <Text selectable style={muted}>基线提交：{task.execution.baseCommit}</Text>}
                    {task?.execution?.resultCommit && <Text selectable style={muted}>结果提交：{task.execution.resultCommit}</Text>}
                    {task?.execution?.dirty && <Text style={[muted, { color: tone.warning.accent }]}>存在未提交改动，现场已保留</Text>}
                    {(execution ?? currentRound.sessionId) && <Text selectable style={muted}>执行会话：{execution ?? currentRound.sessionId}</Text>}
                </View>,
            })}

            {renderModelNode(currentRound)}

            {renderTimelineNode({
                id: 'host_injections',
                step: 5,
                title: '宿主逐项附加（执行要求 / 项目偏好 / 引用）',
                nodeTone: hostInjectTone,
                badge: injectLabels.length > 0
                    ? { label: `+${injectLabels.length} 项${hostAddedChars > 0 ? ` · +${hostAddedChars}字` : ''}`, tone: hostInjectTone }
                    : { label: '无附加', tone: hostInjectTone },
                summary: hostInjectSummary,
                children: <View style={{ gap: 10 }}>
                    {hostInjectedSecs.length > 0 ? hostInjectedSecs.map((sec, idx) => {
                        const meta = sectionDisplayMeta(sec, currentRound.kind);
                        const key = `sec-${sec.kind}-${sec.start}-${idx}`;
                        // For small worker instruction layers from the frozen task record, show redacted slice immediately if already matching without leaking large text.
                        const frozenFallback = sec.kind === 'worker_instruction_account' && task?.workerInstructions?.account && !currentRound.redactedNoteRefs
                            ? task.workerInstructions.account.text
                            : sec.kind === 'worker_instruction_dot' && task?.workerInstructions?.dot && !currentRound.redactedNoteRefs
                                ? task.workerInstructions.dot.text
                                : undefined;
                        return <View key={key} style={{
                            gap: 6, padding: 9, borderRadius: 8, backgroundColor: colors.surface,
                            borderWidth: 1, borderColor: colors.divider,
                        }}>
                            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                                <Text style={[body, { fontWeight: '600', fontSize: 13 }]}>{meta.label}</Text>
                                {renderBadge(formatChars(sec.chars), 'info')}
                                {sec.version !== undefined && renderBadge(`v${sec.version}`, 'ok')}
                                {sec.revision !== undefined && renderBadge(`v${sec.revision}`, 'ok')}
                            </View>
                            {!!meta.detail && <Text style={[muted, { fontSize: 12 }]}>{meta.detail}</Text>}
                            {renderSectionBodyBox(key, sec, frozenFallback)}
                        </View>;
                    }) : currentRound.primary && task?.workerInstructions ? (
                        <View style={{ gap: 8 }}>
                            <Text style={muted}>以下来自本任务首次派发时冻结的执行要求记录：</Text>
                            {task.workerInstructions.account && <View style={{ gap: 4, padding: 9, borderRadius: 8, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.divider }}>
                                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                                    <Text style={[body, { fontWeight: '600' }]}>账号级执行要求</Text>
                                    {renderBadge(`v${task.workerInstructions.account.version}`, 'ok')}
                                    {renderBadge(formatChars(task.workerInstructions.account.text.length), 'info')}
                                </View>
                                <Text selectable style={[body, { fontSize: 12, lineHeight: 18 }]}>{task.workerInstructions.account.text}</Text>
                            </View>}
                            {task.workerInstructions.dot && <View style={{ gap: 4, padding: 9, borderRadius: 8, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.divider }}>
                                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                                    <Text style={[body, { fontWeight: '600' }]}>本 Dot 执行要求</Text>
                                    {renderBadge(`v${task.workerInstructions.dot.version}`, 'ok')}
                                    {renderBadge(formatChars(task.workerInstructions.dot.text.length), 'info')}
                                </View>
                                <Text selectable style={[body, { fontSize: 12, lineHeight: 18 }]}>{task.workerInstructions.dot.text}</Text>
                            </View>}
                        </View>
                    ) : (
                        <Text style={muted}>
                            {currentRound.primary
                                ? '本轮未附加账号/本 Dot 执行要求、项目偏好、宿主验收或随记参考（未记录时不按当前配置推算）。'
                                : '补充与续办轮次仅转发本轮文本及必要随记参考提示，不重复附加执行要求或项目偏好。'}
                        </Text>
                    )}
                    {currentRound.redactedNoteRefs && currentRound.redactedNoteRefs > 0 && (
                        <Text style={[muted, { color: tone.warning.accent }]}>
                            隐私保护：共有 {currentRound.redactedNoteRefs} 处不可用或私有随记引用已在发送前被宿主脱敏替换，原 ID 不展示。
                        </Text>
                    )}
                </View>,
            })}

            {renderTimelineNode({
                id: 'worker_assembly',
                step: 6,
                title: 'Worker 接收与组装',
                nodeTone: workerTone,
                badge: workerBadge,
                summary: workerSummary,
                children: <View style={{ gap: 8 }}>
                    <Text style={body}>
                        投递状态：{STATE_LABELS[currentRound.state] ?? '投递未知'}
                        {currentRound.deliveryMode ? ` · 方式：${DELIVERY_MODE_LABELS[currentRound.deliveryMode] ?? currentRound.deliveryMode}` : ''}
                    </Text>
                    {currentRound.deliveryReason && <Text style={muted}>回执说明：{currentRound.deliveryReason}</Text>}
                    {currentRound.errorCode && <Text style={[muted, { color: tone.error.accent }]}>错误码：{currentRound.errorCode}</Text>}
                    {currentRound.position && (
                        <Text selectable style={muted}>
                            执行会话消息：#{currentRound.position.seq}
                            {currentRound.turn ? ` · 轮次 ${currentRound.turn}` : ''}
                        </Text>
                    )}
                    {message && <>
                        <Text style={muted}>
                            字数对比：宿主发送 {formatChars(currentRound.total)} → 执行会话消息 {formatChars(message.text.length)}
                            {workerDelta !== undefined && workerDelta !== 0 ? `（${workerDelta > 0 ? '+' : ''}${workerDelta} 字符）` : '（无增减）'}
                        </Text>
                        {workerBlocks.length > 0 && <View style={{ gap: 6 }}>
                            <Text style={[muted, { fontWeight: '600' }]}>观测到的 Worker 执行端附加段：</Text>
                            {workerBlocks.map(block => (
                                <View key={block.id} style={{
                                    gap: 4, padding: 8, borderRadius: 8, backgroundColor: colors.surface,
                                    borderWidth: 1, borderColor: colors.divider,
                                }}>
                                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                                        <Text style={[body, { fontWeight: '600', fontSize: 12 }]}>{block.label}</Text>
                                        {renderBadge(formatChars(block.chars), 'info')}
                                    </View>
                                    <Text selectable numberOfLines={4} style={[muted, { fontSize: 12, lineHeight: 17 }]}>
                                        {block.text.replace(/^\n+/, '')}
                                    </Text>
                                </View>
                            ))}
                        </View>}
                    </>}
                    {!hasSessionBinding && <Text style={muted}>缺少独立消息定位依据，无法定位本轮会话消息。</Text>}
                    <View style={controls}>
                        {hasSessionBinding && action('定位会话消息', locate, busy, true)}
                        {!!currentRound.total && action('查看最终提示词', openPromptView, busy, true)}
                    </View>
                    <Text style={muted}>仅核对执行会话中可观测到的用户消息；执行器原生系统提示与模型内部指令不可见。</Text>
                </View>,
            })}

            {renderTimelineNode({
                id: 'notes',
                step: 7,
                title: '随记工具调用与读取结果',
                nodeTone: notesTone,
                badge: notesBadge,
                summary: notesSummary,
                children: <View style={{ gap: 8 }}>
                    {noteAudits.length === 0 ? (
                        <Text style={muted}>本轮未引用可用全局随记。</Text>
                    ) : <>
                        {noteAudits.map(audit => {
                            const nTone: NodeTone = audit.status === 'ok' ? 'ok'
                                : audit.status === 'failed' ? 'error'
                                : audit.status === 'partial_failed' ? 'warning' : 'unknown';
                            const nLabel = audit.status === 'ok' ? '读取成功'
                                : audit.status === 'failed' ? '读取失败'
                                : audit.status === 'partial_failed' ? '成功与失败均有记录' : '无法确认';
                            return <View key={audit.id} style={{
                                gap: 4, padding: 9, borderRadius: 8, backgroundColor: colors.surface,
                                borderWidth: 1, borderColor: tone[nTone].border,
                            }}>
                                <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                                    <Text selectable style={[muted, { fontSize: 12, flexShrink: 1 }]}>全局随记 · {audit.id}</Text>
                                    {renderBadge(nLabel, nTone)}
                                </View>
                                <Text style={[body, { fontWeight: '500', fontSize: 13 }]}>{audit.summary}</Text>
                                {audit.evidenceLines.map((line, i) => (
                                    <Text key={i} style={[muted, { fontSize: 12 }]}>• {line}</Text>
                                ))}
                            </View>;
                        })}
                        {unconfirmedNotes > 0 && (
                            <Text style={muted}>提示：缺少工具调用记录或宿主读取回执仅表示证据不足，是否实际读取无法确认。</Text>
                        )}
                    </>}
                </View>,
            })}

            {renderTimelineNode({
                id: 'outcome',
                step: 8,
                title: '执行耗时与回报',
                nodeTone: outcomeTone,
                badge: task ? { label: statusText, tone: outcomeTone } : { label: '未知', tone: 'unknown' },
                summary: outcomeSummary,
                last: true,
                children: <View style={{ gap: 6 }}>
                    {!currentRound.primary && (
                        <Text style={[muted, { color: tone.info.accent }]}>
                            注意：以下耗时与最终回报为整个工作项的汇总记录，不单独归因于本轮{KIND_LABELS[currentRound.kind]}。
                        </Text>
                    )}
                    {task ? <>
                        <Text style={body}>任务状态：{statusText}{task.executionOutcome ? `（执行端：${task.executionOutcome}）` : ''}</Text>
                        {task.timing ? (
                            <View style={{ gap: 3, padding: 9, borderRadius: 8, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.divider }}>
                                <Text style={[muted, { fontSize: 12 }]}>排队：{formatDuration(task.timing.admittedAt, task.timing.resourceAt)} · 启动：{formatDuration(task.timing.resourceAt, task.timing.startedAt)}</Text>
                                <Text style={[muted, { fontSize: 12 }]}>执行：{execDur} · 回传至 Dot：{formatDuration(task.timing.endedAt, task.timing.deliveredAt)}</Text>
                                <Text style={[muted, { fontSize: 12 }]}>接单至送达总耗时：{totalDur}</Text>
                            </View>
                        ) : task.waitingSince !== undefined ? (
                            <Text style={muted}>已等待：{formatDuration(task.waitingSince, Date.now())}</Text>
                        ) : (
                            <Text style={muted}>耗时详情：未记录完整时间戳。</Text>
                        )}
                        <Text style={muted}>
                            回报送达：{(task.timing?.deliveredAt !== undefined || task.notificationState === 'accepted')
                                ? `已送达原 Dot${task.timing?.deliveredAt ? `（${new Date(task.timing.deliveredAt).toLocaleString()}）` : ''}`
                                : task.notificationState === 'queued' ? '原 Dot 已入队，等待接收'
                                : task.notificationState === 'pending' || task.notificationRetryAt ? '尚未确认送达，等待重试'
                                : '未记录或尚未回报'}
                        </Text>
                        {task.reason && <Text style={[muted, { color: tone.error.accent }]}>状态原因：{task.reason}</Text>}
                        {task.observationError && <Text style={[muted, { color: tone.error.accent }]}>观察异常：{task.observationError}</Text>}
                        {task.failureHistory && task.failureHistory.length > 0 && (
                            <Text style={muted}>历史异常轮次：{task.failureHistory.length} 次</Text>
                        )}
                        {task.result ? (
                            <View style={{ gap: 4, padding: 9, borderRadius: 8, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.divider }}>
                                <Text style={[muted, { fontSize: 12 }]}>
                                    回报摘要（{formatChars(task.result.length)}{task.resultTruncated ? '，已截断，完整正文请返回工作详情查看' : ''}）
                                </Text>
                                <Text selectable numberOfLines={8} style={[body, { fontSize: 12, lineHeight: 18 }]}>{task.result}</Text>
                            </View>
                        ) : (
                            <Text style={muted}>尚未记录最终回报正文。</Text>
                        )}
                    </> : <Text style={muted}>未提供任务级耗时与回报数据。</Text>}
                </View>,
            })}
        </View>;
    };

    const renderPromptView = (currentRound: DispatchRound) => {
        const prompt = observablePrompt;
        const canSwitchSource = Boolean(message?.text && currentRound.total > 0);
        const basisNote = !prompt ? ''
            : prompt.basis === 'execution_combined'
                ? '已结合宿主分段与执行会话最终用户消息，按真实可识别来源分段标注。'
            : prompt.basis === 'execution_rewritten'
                ? '执行会话消息与宿主正文存在改写（如文件引用展开），无法按宿主边界精确拆分，保留可观测原文并标注已识别的执行端尾部规则。'
            : prompt.basis === 'execution_only'
                ? '当前展示执行会话消息原文；加载宿主正文后可进一步拆分宿主分段。'
            : prompt.basis === 'host_partial'
                ? `当前仅观测到宿主发送正文（已加载 ${prompt.loadedChars.toLocaleString()} / ${prompt.totalChars.toLocaleString()} 字符），点击下方继续加载剩余部分。`
            : prompt.basis === 'host_only'
                ? '当前仅观测到宿主发送正文（执行会话消息未获取或无独立消息，执行端附加内容不可见）。'
            : '当前轮次无正文内容。';

        return <View testID="dispatch-prompt-view" style={{ gap: 10 }}>
            <View style={{
                padding: 10, borderRadius: 10, backgroundColor: tone.info.bg,
                borderWidth: 1, borderColor: tone.info.border, gap: 4,
            }}>
                <Text style={{ fontSize: 12, fontWeight: '600', color: tone.info.accent }}>仅为可观测输入（不含传输元数据与模型内部系统提示）</Text>
                <Text style={[muted, { fontSize: 12, lineHeight: 17 }]}>{basisNote}</Text>
            </View>

            <View style={controls}>
                {!!prompt?.fullText && action(
                    copiedKey === 'prompt-all' ? '已复制可观测输入' : `复制全部可观测输入（${formatChars(prompt.fullText.length)}）`,
                    () => void triggerCopy('prompt-all', prompt.fullText),
                    false,
                    true,
                )}
                {canSwitchSource && action(
                    promptSource === 'execution' ? '切到宿主发送正文' : '切到执行会话输入',
                    () => setPromptSource(prev => prev === 'execution' ? 'host' : 'execution'),
                    false,
                    true,
                )}
                {prompt?.hasMoreHost && action(busy ? '读取中…' : '继续加载宿主原文', nextPage, busy, true)}
            </View>

            {busy && !prompt?.fullText && <Text style={muted}>正在按需加载正文…</Text>}

            {prompt && prompt.segments.length > 0 && <View style={{ gap: 8 }}>
                {/* Compact source color legend */}
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                    {prompt.segments.map((seg, idx) => {
                        const sc = palette.segmentColor(seg.source);
                        return <View key={`legend-${seg.id}-${idx}`} style={{
                            flexDirection: 'row', alignItems: 'center', gap: 4,
                            paddingHorizontal: 7, paddingVertical: 3, borderRadius: 999, backgroundColor: sc.tagBg,
                        }}>
                            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: sc.accent }} />
                            <Text style={{ fontSize: 11, fontWeight: '600', color: sc.accent }}>{seg.label} · {seg.chars}</Text>
                        </View>;
                    })}
                </View>

                {prompt.segments.map((seg: PromptSegment) => {
                    const sc = palette.segmentColor(seg.source);
                    const cleaned = seg.text.replace(/^\n+/, '');
                    const isLong = cleaned.length > 1000;
                    const isExpanded = !!expandedPromptSegs[seg.id];
                    const shownText = isLong && !isExpanded ? cleaned.slice(0, 800) + '…' : cleaned;
                    return <View
                        key={seg.id}
                        testID={`prompt-segment-${seg.source}`}
                        style={{
                            borderRadius: 10, backgroundColor: sc.bg,
                            borderWidth: 1, borderColor: colors.divider,
                            borderLeftWidth: 4, borderLeftColor: sc.accent,
                            padding: 10, gap: 6,
                        }}>
                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                            <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6, backgroundColor: sc.tagBg }}>
                                <Text style={{ fontSize: 11, fontWeight: '700', color: sc.accent }}>{seg.label}</Text>
                            </View>
                            <Text style={[muted, { fontSize: 11 }]}>{formatChars(seg.chars)}</Text>
                            {seg.detail && <Text style={[muted, { fontSize: 11 }]}>· {seg.detail}</Text>}
                            <Pressable
                                accessibilityRole="button"
                                onPress={() => void triggerCopy(`seg-${seg.id}`, seg.text)}
                                style={{ marginLeft: 'auto', paddingHorizontal: 6, paddingVertical: 2 }}>
                                <Text style={{ fontSize: 11, fontWeight: '600', color: sc.accent }}>
                                    {copiedKey === `seg-${seg.id}` ? '已复制' : '复制'}
                                </Text>
                            </Pressable>
                        </View>
                        <Text selectable style={[body, { fontSize: 12, lineHeight: 18 }]}>{shownText}</Text>
                        {isLong && (
                            <Pressable
                                accessibilityRole="button"
                                onPress={() => setExpandedPromptSegs(prev => ({ ...prev, [seg.id]: !prev[seg.id] }))}
                                style={{ alignSelf: 'flex-start', paddingVertical: 2 }}>
                                <Text style={{ fontSize: 12, fontWeight: '600', color: sc.accent }}>
                                    {isExpanded ? '收起长段' : `展开完整本段（共 ${formatChars(cleaned.length)}）`}
                                </Text>
                            </Pressable>
                        )}
                    </View>;
                })}
            </View>}
        </View>;
    };

    const allNodes: TimelineNodeId[] = ['origin', 'delegation', 'environment', 'model', 'host_injections', 'worker_assembly', 'notes', 'outcome'];
    const allExpanded = allNodes.every(id => expandedNodes[id]);

    return <View testID="dispatch-detail" style={{ gap: 12 }}>
        {/* Header bar */}
        <View style={controls}>
            {action('返回工作详情', props.back, false, true)}
            <Text accessibilityRole="header" style={heading}>派发详情</Text>
            <View style={{ marginLeft: 'auto' }}>
                {action('刷新回执', () => request({ id: round?.id ?? query.id }), busy, true)}
            </View>
        </View>

        {round === null ? (
            <View style={{ gap: 10 }}>
                <View style={{
                    padding: 12, borderRadius: 12, backgroundColor: props.surface,
                    borderWidth: 1, borderColor: colors.divider, gap: 6,
                }}>
                    <Text style={[body, { fontWeight: '600' }]}>未记录派发正文，轮次和接收情况未知。</Text>
                    <Text style={muted}>该历史工作项缺少发送操作回执；不按当前配置推算历史执行要求、模型策略或随记状态。</Text>
                </View>
                <View style={controls}>
                    {action(showLegacySelection ? '收起选模依据' : '查看选模依据', () => setShowLegacySelection(v => !v), false, true)}
                </View>
                {showLegacySelection && <Text selectable style={muted}>{selection}</Text>}
            </View>
        ) : !round ? (
            !error && <Text style={muted}>正在核对派发回执…</Text>
        ) : <>
            {/* Round switcher: 首派 / 补充 / 续办 */}
            <View style={{ gap: 8 }}>
                {round.rounds && round.rounds.length > 0 ? (
                    <View accessibilityRole="tablist" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                        {round.rounds.map(item => {
                            const selected = item.id === round.id;
                            const dotTone: NodeTone = item.state === 'failed' ? 'error'
                                : item.state === 'delivered' || item.state === 'sent' ? 'ok'
                                : item.state === 'queued' || item.state === 'pending' ? 'warning' : 'unknown';
                            return <Pressable
                                key={item.id}
                                accessibilityRole="tab"
                                accessibilityState={{ selected }}
                                testID={`dispatch-round-tab-${item.index}`}
                                onPress={() => { if (!selected) request({ id: item.id }); }}
                                style={{
                                    flexDirection: 'row', alignItems: 'center', gap: 6,
                                    paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999,
                                    backgroundColor: selected ? tone.info.bg : props.surface,
                                    borderWidth: 1, borderColor: selected ? tone.info.accent : colors.divider,
                                }}>
                                <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: tone[dotTone].accent }} />
                                <Text style={{
                                    fontSize: 12, fontWeight: selected ? '700' : '500',
                                    color: selected ? tone.info.accent : colors.text,
                                }}>
                                    {`${KIND_LABELS[item.kind]} · ${item.index + 1}`}
                                </Text>
                            </Pressable>;
                        })}
                        <Text style={[muted, { fontSize: 12, marginLeft: 'auto' }]}>
                            {round.index + 1}/{round.count} · {STATE_LABELS[round.state] ?? '投递未知'}
                        </Text>
                    </View>
                ) : (
                    <View style={controls}>
                        <Text style={heading}>{KIND_LABELS[round.kind]} · {round.index + 1}/{round.count}</Text>
                        <Text style={muted}>{STATE_LABELS[round.state] ?? '投递未知'}</Text>
                    </View>
                )}

                {round.count > 1 && <View style={controls}>
                    {round.previous && action('上一轮', () => request({ id: round.previous }), busy, true)}
                    {round.next && action('下一轮', () => request({ id: round.next }), busy, true)}
                </View>}
            </View>

            {/* Primary View Mode Tabs + Raw / Message Actions */}
            <View style={{
                flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center',
                paddingBottom: 4, borderBottomWidth: 1, borderBottomColor: colors.divider,
            }}>
                <Pressable
                    accessibilityRole="tab"
                    accessibilityState={{ selected: view === 'timeline' }}
                    testID="dispatch-tab-timeline"
                    onPress={() => setView('timeline')}
                    style={{
                        paddingHorizontal: 11, paddingVertical: 6, borderRadius: 8,
                        backgroundColor: view === 'timeline' ? colors.surfaceSelected : 'transparent',
                    }}>
                    <Text style={[body, { fontSize: 13, fontWeight: view === 'timeline' ? '700' : '500' }]}>流程时间线</Text>
                </Pressable>
                <Pressable
                    accessibilityRole="tab"
                    accessibilityState={{ selected: view === 'prompt' }}
                    testID="dispatch-tab-prompt"
                    onPress={openPromptView}
                    style={{
                        paddingHorizontal: 11, paddingVertical: 6, borderRadius: 8,
                        backgroundColor: view === 'prompt' ? colors.surfaceSelected : 'transparent',
                    }}>
                    <Text style={[body, { fontSize: 13, fontWeight: view === 'prompt' ? '700' : '500' }]}>最终提示词</Text>
                </Pressable>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginLeft: 'auto' }}>
                    {view === 'timeline' && (
                        <Pressable
                            accessibilityRole="button"
                            onPress={() => setExpandedNodes(allExpanded ? {} : Object.fromEntries(allNodes.map(id => [id, true])))}
                            style={{ paddingHorizontal: 8, paddingVertical: 5 }}>
                            <Text style={[muted, { fontSize: 12 }]}>{allExpanded ? '全部收起' : '全部展开'}</Text>
                        </Pressable>
                    )}
                </View>
            </View>

            {/* Top attention summary (only when noteworthy items exist) */}
            {view === 'timeline' && attentionItems.length > 0 && (
                <View testID="dispatch-attention-summary" style={{
                    borderRadius: 12, padding: 10, gap: 6,
                    backgroundColor: attentionItems.some(a => a.tone === 'error') ? tone.error.bg : tone.warning.bg,
                    borderWidth: 1,
                    borderColor: attentionItems.some(a => a.tone === 'error') ? tone.error.border : tone.warning.border,
                }}>
                    <Text style={{
                        fontSize: 12, fontWeight: '700',
                        color: attentionItems.some(a => a.tone === 'error') ? tone.error.accent : tone.warning.accent,
                    }}>
                        值得关注（{attentionItems.length}）· 点击跳至对应步骤
                    </Text>
                    {attentionItems.map(item => (
                        <Pressable
                            key={item.id}
                            accessibilityRole="button"
                            testID={`dispatch-attention-${item.id}`}
                            onPress={() => jumpToNode(item.nodeId)}
                            style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 3 }}>
                            <Ionicons name={tone[item.tone].icon} size={13} color={tone[item.tone].accent} />
                            <Text style={[body, { fontSize: 12, flex: 1, minWidth: 0 }]}>{item.text}</Text>
                            <Ionicons name="arrow-forward" size={12} color={colors.textSecondary} />
                        </Pressable>
                    ))}
                </View>
            )}

            {view === 'timeline' ? renderTimeline(round) : renderPromptView(round)}

            {/* Preserved quick actions: Raw pagination + Locate execution message */}
            <View style={[controls, { paddingTop: 4 }]}>
                {!!round.total && action('查看派发原文', () => { setView('raw'); if (!raw) void nextPage(); }, busy, true)}
                {execution && execution === round.sessionId && action('定位会话消息', locate, busy, true)}
            </View>
        </>}

        {feedback}
    </View>;
}
