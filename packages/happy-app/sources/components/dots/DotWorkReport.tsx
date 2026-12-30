import * as React from 'react';
import { DotClipBody } from './DotClipBody';
import { Platform, Pressable, Text, View, type TextStyle } from 'react-native';
import { randomUUID } from 'expo-crypto';
import type { Href } from 'expo-router';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { readDotWorkReport, type DotWorkReportData, type DotWorkReportRequest } from '@/sync/dotsWorkspaceRead';

const MAX_UI_REPORT_CHARS = 256_000;

function safeSliceUtf16(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    let end = maxChars;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
    return text.slice(0, end);
}

export function DotWorkReport({ workspaceSessionId, workspaceId, dotId, dotSessionId, taskId, finished, at, scope, heading, muted, onOpenFilePreview }:
    DotWorkReportRequest & { workspaceSessionId: string; finished: boolean; at?: string; scope: object; heading: TextStyle; muted: TextStyle; onOpenFilePreview: (href: Href) => void }) {
    const [loaded, setLoaded] = React.useState<{ scope: object; report: DotWorkReportData }>();
    const [loadingMore, setLoadingMore] = React.useState(false);
    const [loadMoreError, setLoadMoreError] = React.useState(false);
    const scopeRef = React.useRef(scope);
    scopeRef.current = scope;
    React.useEffect(() => {
        if (!finished) return;
        let current = true;
        setLoadingMore(false);
        setLoadMoreError(false);
        readDotWorkReport(workspaceSessionId, randomUUID(), { workspaceId, dotId, dotSessionId, taskId }, { paged: true }).then(report => {
            if (current) setLoaded({ scope, report });
        }, () => {
            if (current) setLoaded({ scope, report: { status: 'unavailable' } });
        });
        return () => { current = false; };
    }, [finished, scope, workspaceSessionId, workspaceId, dotId, dotSessionId, taskId]);

    const report = finished && loaded?.scope === scope ? loaded.report : undefined;
    const canLoadMore = report?.status === 'ready'
        && report.hasMore === true
        && report.nextCharOffset !== undefined
        && report.markdown.length < MAX_UI_REPORT_CHARS;

    const handleLoadMore = React.useCallback(() => {
        if (!canLoadMore || loadingMore || report?.status !== 'ready' || report.nextCharOffset === undefined) return;
        const targetScope = scope;
        const nextOffset = report.nextCharOffset;
        setLoadingMore(true);
        setLoadMoreError(false);
        readDotWorkReport(workspaceSessionId, randomUUID(), { workspaceId, dotId, dotSessionId, taskId }, { paged: true, charOffset: nextOffset }).then(nextPage => {
            if (scopeRef.current !== targetScope) return;
            setLoadingMore(false);
            if (nextPage.status !== 'ready') {
                setLoadMoreError(true);
                return;
            }
            setLoaded(prev => {
                if (!prev || prev.scope !== targetScope || prev.report.status !== 'ready') return prev;
                if (prev.report.nextCharOffset !== nextOffset) return prev;
                const combined = prev.report.markdown + nextPage.markdown;
                const capped = combined.length >= MAX_UI_REPORT_CHARS;
                return {
                    scope: targetScope,
                    report: {
                        status: 'ready',
                        markdown: capped ? safeSliceUtf16(combined, MAX_UI_REPORT_CHARS) : combined,
                        truncated: nextPage.truncated || (capped && Boolean(nextPage.hasMore)),
                        charOffset: 0,
                        ...(nextPage.hasMore && !capped && nextPage.nextCharOffset !== undefined ? { nextCharOffset: nextPage.nextCharOffset } : {}),
                        ...(nextPage.totalChars !== undefined ? { totalChars: nextPage.totalChars } : prev.report.totalChars !== undefined ? { totalChars: prev.report.totalChars } : {}),
                        hasMore: Boolean(nextPage.hasMore) && !capped,
                    },
                };
            });
        }, () => {
            if (scopeRef.current !== targetScope) return;
            setLoadingMore(false);
            setLoadMoreError(true);
        });
    }, [canLoadMore, loadingMore, report, scope, workspaceSessionId, workspaceId, dotId, dotSessionId, taskId]);

    const message = !finished || report?.status === 'waiting' ? '本轮结束后显示完整回报。'
        : !report ? '正在读取本轮回报…'
        : report.status === 'unavailable' ? '暂时无法核对本轮回报，可查看原执行会话。'
        : !report.markdown && !report.truncated ? '本轮没有文本回报。' : null;
    return <View testID="dot-work-report">
        <Text style={heading}>实际回报</Text>
        {message && <Text accessibilityLiveRegion="polite" style={muted}>{message}</Text>}
        {report?.status === 'ready' && <>
            {report.truncated && !canLoadMore && <Text style={muted}>本轮回报未完整取得，可查看原执行会话。</Text>}
            {report.markdown.length > 0 && <DotClipBody kind="report" id={taskId} sessionId={dotSessionId}
                at={at ? Date.parse(at) : Date.now()} text={report.markdown}>
                <MarkdownView externalCopyHandler={Platform.OS === 'ios'} markdown={report.markdown} preserveWhitespace sessionId={dotSessionId}
                workReport={{ workspaceSessionId, workspaceId, dotId, dotSessionId, taskId }} onOpenFilePreview={onOpenFilePreview} />
            </DotClipBody>}
            {canLoadMore && <Pressable testID="dot-work-report-load-more" onPress={handleLoadMore} disabled={loadingMore} style={{ marginTop: 8, paddingVertical: 6 }}>
                <Text style={muted}>
                    {loadingMore
                        ? '正在加载后续回报…'
                        : report.totalChars !== undefined
                            ? `继续加载剩余回报（已加载 ${report.markdown.length} / ${report.totalChars} 字）`
                            : `继续加载剩余回报（已加载 ${report.markdown.length} 字）`}
                </Text>
            </Pressable>}
            {loadMoreError && <Text style={muted}>后续回报加载失败，请重试或查看原执行会话。</Text>}
        </>}
    </View>;
}
