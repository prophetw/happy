import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { apiSocket } from '@/sync/apiSocket';
import { sync } from '@/sync/sync';
import type { AgentTextMessage } from '@/sync/typesMessage';
import type { Metadata } from '@/sync/storageTypes';
import { toolPreview, type PreviewState } from './toolConfirmation';

const labels = {
    checking: '正在核验预览…', verifying: '等待宿主核对投递回执…',
    ready: '请核对以上变更内容，确认后将发送到当前 Dot。',
    sending: '正在发送确认…', sent: '确认已发送，执行结果请查看 Dot 回复。',
    failed: '确认未发送。请重新核对后再试。', expired: '预览已过期，请让 Dot 重新生成。',
    processed: '确认已处理，请查看 Dot 回复。', replaced: '已有更新的操作预览。',
    superseded: '已有后续输入，此预览已失效。', unavailable: '当前无法确认此预览。',
    offline: '暂时无法核验，请检查连接后重试。',
};
type Status = keyof typeof labels;
type Props = { sessionId: string; message: AgentTextMessage; metadata: Metadata | null; state?: PreviewState };

export function ToolPreview({ sessionId, message, metadata, state }: Props) {
    const { theme } = useUnistyles();
    const preview = toolPreview(message)!;
    const dot = metadata?.testloopDots;
    const workspace = dot?.kind === 'dot' ? dot.workspaceSessionId : undefined;
    const dotId = dot?.kind === 'dot' ? dot.dotId : undefined;
    const cardSessionMatches = !preview.card || (preview.card.sessionId === sessionId && preview.card.dotId === dotId);
    const eligible = state === 'check' && message.meta?.sentFrom === 'testloop-assistant' && !!message.seq && !!workspace && !!dotId && cardSessionMatches;
    const [status, setStatus] = React.useState<Status>('checking');
    const [revision, retry] = React.useReducer(n => n + 1, 0);
    const busy = React.useRef(false);
    const generation = React.useRef(0);
    const expiry = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const maxRemainingMs = preview.kind === 'memory' ? 1800000 : 600000;

    // Recheck before sending too. A suspended tab can miss both the timer and new inputs.
    const check = React.useCallback(async (): Promise<Status> => {
        if (!eligible || !workspace) return 'unavailable';
        const start = performance.now(), version = generation.current;
        try {
            const payload = {
                action: 'preview-status' as const,
                dotId,
                sessionId,
                id: preview.id,
                seq: message.seq,
                text: message.text,
                ...(preview.protocol === 'structured' ? {
                    kind: preview.kind,
                    token: preview.token,
                    ...(preview.scope ? { scope: preview.scope } : {}),
                } : {}),
            };
            const reply = await apiSocket.sessionRPC<{ status: string; remainingMs?: number }, unknown>(
                workspace, 'testloop-mcp-connections', payload);
            switch (reply?.status) {
                case 'ready': {
                    const ms = reply.remainingMs;
                    if (!ms || !Number.isFinite(ms) || ms > maxRemainingMs) return 'unavailable';
                    const left = ms - (performance.now() - start);
                    if (left <= 0) return 'expired';
                    if (generation.current === version) {
                        clearTimeout(expiry.current);
                        expiry.current = setTimeout(() => setStatus(old => old === 'ready' || old === 'failed' ? 'expired' : old), left);
                    }
                    return 'ready';
                }
                case 'expired': case 'processed': case 'replaced': case 'superseded': case 'verifying': case 'unavailable':
                    return reply.status;
                default: return 'offline';
            }
        } catch { return 'offline'; }
    }, [eligible, workspace, dotId, sessionId, preview.id, preview.kind, preview.protocol, preview.scope, preview.token, message.seq, message.text, maxRemainingMs]);

    React.useEffect(() => {
        const version = ++generation.current;
        busy.current = false;
        let poll: ReturnType<typeof setTimeout> | undefined;
        const load = async (attempt: number) => {
            const result = await check();
            if (version !== generation.current) return;
            if (result === 'verifying' && attempt < 8) {
                setStatus(result);
                poll = setTimeout(() => void load(attempt + 1), Math.min(4000, 500 * (attempt + 1)));
            } else setStatus(result === 'verifying' ? 'offline' : result);
        };
        setStatus('checking');
        if (eligible) void load(0);
        return () => {
            generation.current++;
            clearTimeout(poll);
            clearTimeout(expiry.current);
        };
    }, [check, eligible, revision]);

    const confirm = async () => {
        if (busy.current || !eligible || (status !== 'ready' && status !== 'failed')) return;
        busy.current = true;
        const version = generation.current;
        const account = sync.encryption;
        const current = () => version === generation.current && sync.encryption === account;
        setStatus('sending');
        let accepted = false;
        try {
            const result = await check();
            if (!current()) return;
            if (result !== 'ready') { setStatus(result === 'verifying' ? 'offline' : result); return; }
            const confirmationAction = preview.protocol === 'structured' && preview.token ? {
                version: 1 as const,
                kind: preview.kind,
                id: preview.id,
                action: 'confirm' as const,
                token: preview.token,
                ...(message.seq ? { confirmationSeq: message.seq } : {}),
            } : undefined;
            const sent = await sync.sendMessage(sessionId, preview.command, {
                source: 'option',
                confirmationSeq: message.seq,
                ...(confirmationAction ? {
                    dotConfirmationAction: confirmationAction,
                    displayText: preview.kind === 'memory' ? '已确认记忆变更' : '已确认工具操作',
                } : {}),
                isCurrent: current,
                onAccepted: () => { accepted = true; },
            });
            if (current()) setStatus(sent || accepted ? 'sent' : 'failed');
        } catch {
            if (current()) setStatus(accepted ? 'sent' : 'failed');
        } finally {
            if (current()) busy.current = false;
        }
    };
    const shown = eligible ? status : state && state !== 'check' ? state : 'unavailable';
    const action = shown === 'ready' || shown === 'failed'
        ? (preview.kind === 'memory' ? '确认保存记忆' : '确认这次操作')
        : shown === 'offline' ? '重新核验' : null;
    const heading = preview.kind === 'memory'
        ? `记忆变更需要确认：${preview.title}`
        : `工具操作需要确认：${preview.title}`;
    const detailLabel = preview.kind === 'memory' ? '变更内容' : '参数';
    const colors = theme.colors;
    return <View style={{ padding: 16, borderRadius: 14, backgroundColor: colors.surface, borderColor: colors.divider, borderWidth: 1, gap: 10 }}>
        <Text selectable style={{ color: colors.text, fontWeight: '600', fontSize: 16 }}>{heading}</Text>
        {preview.detail ? <Text selectable style={{ color: colors.text, fontSize: 15, lineHeight: 22 }}>{detailLabel}：{preview.detail}</Text> : null}
        <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary, lineHeight: 20 }}>{labels[shown]}</Text>
        {action && <Pressable accessibilityRole="button" accessibilityLabel={action}
            onPress={shown === 'offline' ? retry : confirm}
            style={({ pressed }) => ({ minHeight: 46, borderRadius: 10, justifyContent: 'center',
                alignItems: 'center', backgroundColor: '#1761BE', opacity: pressed ? 0.75 : 1 })}>
            <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 16 }}>{action}</Text>
        </Pressable>}
    </View>;
}
