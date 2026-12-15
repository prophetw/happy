import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { sync } from '@/sync/sync';
import { useSessionMessages } from '@/sync/storage';
import {
    approveDotHostRead,
    cancelDotHostScan,
    denyDotHostRead,
    dotHostReadError,
    formatHostReadBytes,
    getDotHostScanStatus,
    listDotHostRead,
    type HostReadApproval,
    type HostReadScan,
} from '@/sync/dotHostRead';

type Props = {
    workspaceSessionId: string;
    dotId: string;
    dotSessionId: string;
    active: boolean;
    onOpenConnections?: () => void;
};

/**
 * In-context interactive approval & live scan progress card mounted directly inside a Dot chat.
 * Works identically on desktop Web and narrow mobile screens without switching pages.
 */
export function DotHostReadCard({ workspaceSessionId, dotId, dotSessionId, active, onOpenConnections }: Props) {
    const { theme } = useUnistyles();
    const { messages } = useSessionMessages(dotSessionId);
    const latestMessageId = messages[0]?.id ?? null;

    const [approvals, setApprovals] = React.useState<HostReadApproval[]>([]);
    const [activeScan, setActiveScan] = React.useState<HostReadScan | null>(null);
    const [busyId, setBusyId] = React.useState<string | null>(null);
    const [feedback, setFeedback] = React.useState<{ text: string; error?: boolean } | null>(null);
    const [dismissedScanId, setDismissedScanId] = React.useState<string | null>(null);

    const mounted = React.useRef(true);
    const decisionLock = React.useRef<string | null>(null);
    React.useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    const refresh = React.useCallback(async () => {
        if (!active) return;
        try {
            await sync.ensureSessionReady(workspaceSessionId);
            const data = await listDotHostRead(workspaceSessionId, { dotId, includeInactive: false });
            if (!mounted.current) return;
            setApprovals(data.pendingApprovals.filter(item => item.status === 'pending'));
            const running = data.scans.find(s => s.status === 'queued' || s.status === 'running');
            if (running) {
                setActiveScan(running);
            } else if (activeScan) {
                const updated = data.scans.find(s => s.scanID === activeScan.scanID);
                if (updated) setActiveScan(updated);
            }
        } catch {
            // Silent background refresh failure; user-triggered actions surface explicit errors.
        }
    }, [active, workspaceSessionId, dotId, activeScan?.scanID]);

    // Refresh immediately whenever the Dot session opens or receives a new message.
    React.useEffect(() => {
        if (!active) return;
        void refresh();
    }, [active, dotId, workspaceSessionId, latestMessageId]);

    // Poll while an active scan is queued or running so progress stays live.
    React.useEffect(() => {
        if (!active || !activeScan || !['queued', 'running'].includes(activeScan.status)) return;
        let cancelled = false;
        const timer = setInterval(() => {
            void (async () => {
                try {
                    const res = await getDotHostScanStatus(workspaceSessionId, { dotId, scanID: activeScan.scanID });
                    if (!cancelled && mounted.current) {
                        setActiveScan(res.scan);
                    }
                } catch {
                    // Keep polling until scan settles or user cancels.
                }
            })();
        }, 550);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [active, workspaceSessionId, dotId, activeScan?.scanID, activeScan?.status]);

    const handleApprove = React.useCallback(async (approval: HostReadApproval) => {
        if (decisionLock.current) return;
        decisionLock.current = approval.id;
        setBusyId(approval.id);
        setFeedback(null);
        try {
            await sync.ensureSessionReady(workspaceSessionId);
            const res = await approveDotHostRead(workspaceSessionId, {
                dotId,
                approvalId: approval.id,
                requestId: randomUUID(),
            });
            if (!mounted.current) return;
            setApprovals(prev => prev.filter(a => a.id !== approval.id));
            if (res.scan) {
                setDismissedScanId(null);
                setActiveScan(res.scan);
            }
            setFeedback({
                text: res.scan?.status === 'completed'
                    ? '已授权并完成目录调查，结果已回传到当前对话。'
                    : '已授权，正在自动续办目录占用调查…',
            });
        } catch (error) {
            if (mounted.current) {
                setFeedback({ text: dotHostReadError(error), error: true });
            }
        } finally {
            decisionLock.current = null;
            if (mounted.current) setBusyId(null);
        }
    }, [workspaceSessionId, dotId]);

    const handleDeny = React.useCallback(async (approval: HostReadApproval) => {
        if (decisionLock.current) return;
        decisionLock.current = approval.id;
        setBusyId(approval.id);
        setFeedback(null);
        try {
            await sync.ensureSessionReady(workspaceSessionId);
            await denyDotHostRead(workspaceSessionId, {
                dotId,
                approvalId: approval.id,
                requestId: randomUUID(),
            });
            if (!mounted.current) return;
            setApprovals(prev => prev.filter(a => a.id !== approval.id));
            setFeedback({ text: '已拒绝本次只读目录调查授权，未读取任何目录或文件信息。' });
        } catch (error) {
            if (mounted.current) {
                setFeedback({ text: dotHostReadError(error), error: true });
            }
        } finally {
            decisionLock.current = null;
            if (mounted.current) setBusyId(null);
        }
    }, [workspaceSessionId, dotId]);

    const handleCancelScan = React.useCallback(async (scan: HostReadScan) => {
        if (decisionLock.current) return;
        decisionLock.current = scan.scanID;
        setBusyId(scan.scanID);
        setFeedback(null);
        try {
            await sync.ensureSessionReady(workspaceSessionId);
            const res = await cancelDotHostScan(workspaceSessionId, {
                dotId,
                scanID: scan.scanID,
                requestId: randomUUID(),
            });
            if (!mounted.current) return;
            setActiveScan(res.scan);
            setFeedback({ text: '已发送停止扫描请求，等待安全收尾。' });
        } catch (error) {
            if (mounted.current) {
                setFeedback({ text: dotHostReadError(error), error: true });
            }
        } finally {
            decisionLock.current = null;
            if (mounted.current) setBusyId(null);
        }
    }, [workspaceSessionId, dotId]);

    const visibleScan = activeScan && activeScan.scanID !== dismissedScanId ? activeScan : null;
    if (!approvals.length && !visibleScan && !feedback) return null;

    const c = theme.colors;
    const bodyText = { color: c.text, fontSize: 13, lineHeight: 20 };
    const mutedText = { color: c.textSecondary, fontSize: 12, lineHeight: 18 };

    return (
        <View
            testID="dot-host-read-card-container"
            style={{
                marginHorizontal: 12,
                marginTop: 8,
                marginBottom: 4,
                gap: 8,
            }}
        >
            {approvals.map(approval => {
                const ttlMinutes = Math.max(1, Math.round(approval.ttlMs / 60_000));
                const isBusy = busyId === approval.id;
                return (
                    <View
                        key={approval.id}
                        testID={`dot-host-read-approval-${approval.id}`}
                        style={{
                            borderRadius: 12,
                            borderWidth: 1,
                            borderColor: c.divider,
                            backgroundColor: c.surfaceHigh,
                            padding: 12,
                            gap: 8,
                        }}
                    >
                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                            <Text accessibilityRole="header" style={{ color: c.text, fontSize: 14, fontWeight: '600' }}>
                                宿主只读目录调查需要授权
                            </Text>
                            <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: c.surface }}>
                                <Text style={{ color: c.textSecondary, fontSize: 11, fontWeight: '600' }}>待授权 · {ttlMinutes}分钟只读</Text>
                            </View>
                        </View>
                        <View style={{ gap: 4 }}>
                            <Text style={bodyText}>目标机器：{approval.machineName}（{approval.machineID}）</Text>
                            <Text selectable style={{ ...bodyText, fontFamily: 'monospace' }}>规范目录：{approval.canonicalDirectory}</Text>
                            <Text style={mutedText}>只读范围：仅统计目录与文件元数据（占用排行），不读取文件正文，不可写入/删除/执行命令</Text>
                            <Text style={mutedText}>有效期：{ttlMinutes} 分钟（随时可在工作台「连接与授权」撤销，同意后自动续办原查询）</Text>
                        </View>
                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center', paddingTop: 2 }}>
                            <Pressable
                                testID="dot-host-read-approve-btn"
                                accessibilityRole="button"
                                accessibilityLabel={`同意授权只读目录 ${approval.canonicalDirectory}`}
                                disabled={isBusy}
                                onPress={() => void handleApprove(approval)}
                                style={{
                                    minHeight: 40,
                                    paddingHorizontal: 14,
                                    paddingVertical: 8,
                                    borderRadius: 8,
                                    backgroundColor: c.text,
                                    justifyContent: 'center',
                                    opacity: isBusy ? 0.6 : 1,
                                }}
                            >
                                <Text style={{ color: c.surface, fontSize: 13, fontWeight: '600' }}>
                                    {isBusy ? '正在授权并扫描…' : `同意授权（${ttlMinutes}分钟只读）`}
                                </Text>
                            </Pressable>
                            <Pressable
                                testID="dot-host-read-deny-btn"
                                accessibilityRole="button"
                                accessibilityLabel={`拒绝只读目录 ${approval.canonicalDirectory}`}
                                disabled={isBusy}
                                onPress={() => void handleDeny(approval)}
                                style={{
                                    minHeight: 40,
                                    paddingHorizontal: 14,
                                    paddingVertical: 8,
                                    borderRadius: 8,
                                    borderWidth: 1,
                                    borderColor: c.divider,
                                    backgroundColor: c.surface,
                                    justifyContent: 'center',
                                    opacity: isBusy ? 0.6 : 1,
                                }}
                            >
                                <Text style={{ color: c.text, fontSize: 13 }}>拒绝</Text>
                            </Pressable>
                            {onOpenConnections && (
                                <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel="查看或撤销已授权目录"
                                    onPress={onOpenConnections}
                                    style={{ minHeight: 36, paddingHorizontal: 10, justifyContent: 'center' }}
                                >
                                    <Text style={{ color: c.textSecondary, fontSize: 12, textDecorationLine: 'underline' }}>管理只读授权</Text>
                                </Pressable>
                            )}
                        </View>
                    </View>
                );
            })}

            {visibleScan && (
                <View
                    testID={`dot-host-read-scan-${visibleScan.scanID}`}
                    style={{
                        borderRadius: 12,
                        borderWidth: 1,
                        borderColor: c.divider,
                        backgroundColor: c.surfaceHigh,
                        padding: 12,
                        gap: 6,
                    }}
                >
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 }}>
                            {['queued', 'running'].includes(visibleScan.status) && <ActivityIndicator size="small" />}
                            <Text style={{ color: c.text, fontSize: 13, fontWeight: '600' }}>
                                {visibleScan.status === 'queued' ? '正在排队扫描只读目录'
                                    : visibleScan.status === 'running' ? '正在扫描只读目录…'
                                        : visibleScan.status === 'completed' ? '只读目录扫描已完成'
                                            : visibleScan.status === 'cancelled' ? '只读目录扫描已停止'
                                                : '只读目录扫描未完成'}
                            </Text>
                        </View>
                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                            {['queued', 'running'].includes(visibleScan.status) && (
                                <Pressable
                                    testID="dot-host-read-stop-btn"
                                    accessibilityRole="button"
                                    accessibilityLabel="停止目录扫描"
                                    disabled={busyId === visibleScan.scanID}
                                    onPress={() => void handleCancelScan(visibleScan)}
                                    style={{
                                        minHeight: 36,
                                        paddingHorizontal: 12,
                                        borderRadius: 8,
                                        borderWidth: 1,
                                        borderColor: c.divider,
                                        backgroundColor: c.surface,
                                        justifyContent: 'center',
                                    }}
                                >
                                    <Text style={{ color: c.text, fontSize: 12, fontWeight: '600' }}>停止扫描</Text>
                                </Pressable>
                            )}
                            {!['queued', 'running'].includes(visibleScan.status) && (
                                <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel="收起扫描状态卡片"
                                    onPress={() => setDismissedScanId(visibleScan.scanID)}
                                    style={{ minHeight: 32, paddingHorizontal: 8, justifyContent: 'center' }}
                                >
                                    <Text style={mutedText}>收起</Text>
                                </Pressable>
                            )}
                        </View>
                    </View>
                    <Text selectable style={{ ...mutedText, fontFamily: 'monospace' }}>
                        {visibleScan.machineName} · {visibleScan.canonicalDirectory}
                    </Text>
                    <Text style={mutedText}>
                        已统计 {visibleScan.progress.scannedDirs} 个子目录 / {visibleScan.progress.scannedFiles} 个文件 · 实际占用 {formatHostReadBytes(visibleScan.progress.allocatedBytes)}
                        {visibleScan.progress.unreadableCount > 0 ? ` · 跳过不可读 ${visibleScan.progress.unreadableCount} 处` : ''}
                    </Text>
                </View>
            )}

            {feedback && (
                <View
                    accessibilityLiveRegion="polite"
                    style={{
                        borderRadius: 8,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        backgroundColor: c.surfaceHigh,
                    }}
                >
                    <Text style={{ color: feedback.error ? c.warningCritical : c.textSecondary, fontSize: 12, lineHeight: 18 }}>
                        {feedback.text}
                    </Text>
                </View>
            )}
        </View>
    );
}
