import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { Modal } from '@/modal';
import { readDotStopStatus, restartDot, stopDot } from '@/sync/dotRecovery';
import { useUnistyles } from 'react-native-unistyles';

const statusText = {
    confirming: '等待确认…',
    waiting: '等待当前轮次完成…',
    restarting: '正在重启此 Dot…',
    ready: '此 Dot 已重新就绪。',
    stopping: '正在停止此 Dot，等待托管进程退出…',
    stopped: '此 Dot 已停止。点击「重启此 Dot」可恢复原会话。',
};
const labels = { stop: '停止', restart: '重启' };

export function DotRestartControl({ workspaceId, dot, disabled }: {
    workspaceId: string; dot: { id: string; name: string; sessionId: string }; disabled: boolean;
}) {
    const { theme } = useUnistyles();
    const [status, setStatus] = React.useState<keyof typeof statusText | null>(null);
    const [error, setError] = React.useState<{ action: keyof typeof labels; message: string } | null>(null);
    const [stopStatus, setStopStatus] = React.useState<Awaited<ReturnType<typeof readDotStopStatus>> | null>(null);
    const operation = React.useRef<AbortController | null>(null);
    const operationVersion = React.useRef(0);
    const requests = React.useRef<Partial<Record<keyof typeof labels, string>>>({});
    React.useEffect(() => () => operation.current?.abort(), []);
    React.useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        async function refresh() {
            if (!operation.current) {
                const version = operationVersion.current;
                const next = await readDotStopStatus({ workspaceId, dotId: dot.id, sessionId: dot.sessionId }, controller.signal).catch(() => null);
                if (!controller.signal.aborted && version === operationVersion.current) {
                    setStopStatus(next);
                    if (next === 'stopped') {
                        delete requests.current.stop;
                        setError(prior => prior?.action === 'stop' ? null : prior);
                    }
                    if (next === 'stopped' || next === 'stopping') setStatus(null);
                }
            }
            if (!controller.signal.aborted) timer = setTimeout(refresh, 3000);
        }
        void refresh();
        return () => { controller.abort(); clearTimeout(timer); };
    }, [workspaceId, dot.id, dot.sessionId]);
    const operate = async (action: keyof typeof labels) => {
        if (disabled || operation.current) return;
        const controller = new AbortController();
        operation.current = controller;
        operationVersion.current++;
        try {
            if (!requests.current[action]) {
                setStatus('confirming');
                const label = labels[action];
                const detail = action === 'stop' ? '如果当前轮次仍在运行，将尝试中断。停止后可用「重启此 Dot」继续原会话。'
                    : stopStatus === 'stopped' ? '启动此 Dot，保留原会话和聊天记录。'
                    : '当前轮次完成后重启，保留原会话和聊天记录。';
                const confirmed = await Modal.confirm(`${label}「${dot.name}」？`,
                    `会话尾号 ${dot.sessionId.slice(-8)}。${detail}`,
                    { confirmText: `确认${label}`, cancelText: '取消' });
                if (!confirmed || controller.signal.aborted) { if (!controller.signal.aborted) setStatus(null); return; }
                requests.current[action] = randomUUID();
            }
            setStatus(action === 'stop' ? 'stopping' : 'restarting');
            setError(null);
            const input = { workspaceId, dotId: dot.id, sessionId: dot.sessionId, requestId: requests.current[action]! };
            let phaseStartedAt = Date.now();
            while (!controller.signal.aborted) {
                const phase = await (action === 'stop' ? stopDot : restartDot)(input, controller.signal);
                if (controller.signal.aborted) return;
                if (phase === 'stopping' || phase === 'stopped') setStopStatus(phase);
                if (phase === 'ready') setStopStatus('available');
                setStatus(phase);
                if (phase === 'ready' || phase === 'stopped') {
                    delete requests.current[action];
                    if (phase === 'stopped') setStatus(null);
                    return;
                }
                if (phase === 'waiting') phaseStartedAt = Date.now();
                if (phase === 'stopping' && Date.now() - phaseStartedAt >= 25000) throw new Error('托管进程尚未确认退出，请稍后核对。');
                if (phase === 'restarting' && Date.now() - phaseStartedAt >= 120000) throw new Error('Dot 尚未重新就绪，请稍后核对。');
                await new Promise(resolve => setTimeout(resolve, phase === 'waiting' ? 2500 : 1000));
            }
        } catch (cause) {
            if (!controller.signal.aborted) {
                setStatus(null);
                setError({ action, message: cause instanceof Error ? cause.message : '请核对当前状态。' });
            }
        } finally { operation.current = null; }
    };
    const pending = status !== null && status !== 'ready';
    const displayed = status ?? (stopStatus === 'stopped' || stopStatus === 'stopping' ? stopStatus : null);
    return <View style={{ gap: 8 }}>
        <View style={{ flexDirection: 'row', gap: 8 }}>
            {(['restart', 'stop'] as const).map(action => {
                if (action === 'stop' && (!stopStatus || stopStatus === 'unsupported')) return null;
                const blocked = disabled || pending || (action === 'restart' ? stopStatus === 'stopping'
                    : stopStatus === 'stopped' || stopStatus === 'stopping' && error?.action !== 'stop');
                return <Pressable key={action} accessibilityRole="button" disabled={blocked} accessibilityState={{ disabled: blocked }}
                    onPress={() => void operate(action)} style={{ flex: 1, minHeight: 44, padding: 12, borderRadius: 10,
                        backgroundColor: theme.colors.surfaceHigh, alignItems: 'center', opacity: blocked ? 0.5 : 1 }}>
                    <Text style={{ color: theme.colors.text }}>{error?.action === action ? `核对${labels[action]}状态` : `${labels[action]}此 Dot`}</Text>
                </Pressable>;
            })}
        </View>
        {displayed && <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.textSecondary }}>{statusText[displayed]}</Text>}
        {error && <Text accessibilityRole="alert" style={{ color: theme.colors.text }}>{labels[error.action]}未确认。{error.message}</Text>}
    </View>;
}
