import * as React from 'react';
import { Text, View, type TextStyle } from 'react-native';
import { randomUUID } from 'expo-crypto';
import type { Href } from 'expo-router';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { readDotWorkReport, type DotWorkReportData, type DotWorkReportRequest } from '@/sync/dotsWorkspaceRead';

export function DotWorkReport({ workspaceSessionId, workspaceId, dotId, dotSessionId, taskId, finished, scope, heading, muted, onOpenFilePreview }:
    DotWorkReportRequest & { workspaceSessionId: string; finished: boolean; scope: object; heading: TextStyle; muted: TextStyle; onOpenFilePreview: (href: Href) => void }) {
    const [loaded, setLoaded] = React.useState<{ scope: object; report: DotWorkReportData }>();
    React.useEffect(() => {
        if (!finished) return;
        let current = true;
        readDotWorkReport(workspaceSessionId, randomUUID(), { workspaceId, dotId, dotSessionId, taskId }).then(report => {
            if (current) setLoaded({ scope, report });
        }, () => {
            if (current) setLoaded({ scope, report: { status: 'unavailable' } });
        });
        return () => { current = false; };
    }, [finished, scope, workspaceSessionId, workspaceId, dotId, dotSessionId, taskId]);

    const report = finished && loaded?.scope === scope ? loaded.report : undefined;
    const message = !finished || report?.status === 'waiting' ? '本轮结束后显示完整回报。'
        : !report ? '正在读取本轮回报…'
        : report.status === 'unavailable' ? '暂时无法核对本轮回报，可查看原执行会话。'
        : !report.markdown && !report.truncated ? '本轮没有文本回报。' : null;
    return <View testID="dot-work-report">
        <Text style={heading}>实际回报</Text>
        {message && <Text accessibilityLiveRegion="polite" style={muted}>{message}</Text>}
        {report?.status === 'ready' && <>
            {report.truncated && <Text style={muted}>本轮回报未完整取得，可查看原执行会话。</Text>}
            {report.markdown.length > 0 && <MarkdownView markdown={report.markdown} preserveWhitespace sessionId={dotSessionId}
                workReport={{ workspaceSessionId, workspaceId, dotId, dotSessionId, taskId }} onOpenFilePreview={onOpenFilePreview} />}
        </>}
    </View>;
}
