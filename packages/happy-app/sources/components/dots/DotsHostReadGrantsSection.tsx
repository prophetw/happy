import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { useUnistyles } from 'react-native-unistyles';
import { sync } from '@/sync/sync';
import {
    dotHostReadError,
    formatHostReadRemaining,
    listDotHostRead,
    revokeDotHostRead,
    type HostReadGrant,
} from '@/sync/dotHostRead';

type Props = {
    sessionId: string;
    dotId?: string;
    current: () => boolean;
};

/**
 * Workbench & Dot-level management section for viewing and revoking temporary host directory read-only grants.
 */
export function DotsHostReadGrantsSection({ sessionId, dotId, current }: Props) {
    const { theme } = useUnistyles();
    const [grants, setGrants] = React.useState<HostReadGrant[]>([]);
    const [loading, setLoading] = React.useState(false);
    const [revokingId, setRevokingId] = React.useState<string | null>(null);
    const [showHistory, setShowHistory] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [notice, setNotice] = React.useState<string | null>(null);
    const epoch = React.useRef(0);

    const load = React.useCallback(async () => {
        if (!current()) return;
        const version = ++epoch.current;
        setLoading(true);
        setError(null);
        try {
            await sync.ensureSessionReady(sessionId);
            const data = await listDotHostRead(sessionId, { ...(dotId ? { dotId } : {}), includeInactive: true });
            if (version !== epoch.current || !current()) return;
            setGrants(data.grants);
            if (data.controlWarning) {
                setError(`暂时无法从 Happy Control 读取最新授权状态（${data.controlWarning}）。`);
            }
        } catch (err) {
            if (version === epoch.current && current()) {
                setError(dotHostReadError(err));
            }
        } finally {
            if (version === epoch.current) setLoading(false);
        }
    }, [sessionId, dotId, current]);

    React.useEffect(() => {
        void load();
    }, [load]);

    const handleRevoke = React.useCallback(async (grant: HostReadGrant) => {
        if (revokingId || !current()) return;
        setRevokingId(grant.id);
        setError(null);
        setNotice(null);
        try {
            await sync.ensureSessionReady(sessionId);
            await revokeDotHostRead(sessionId, {
                grantID: grant.id,
                dotId: grant.dotId,
                requestId: randomUUID(),
            });
            if (!current()) return;
            setNotice(`已撤销只读目录授权（${grant.canonicalDirectory}），后续请求不会再自动读取。`);
            await load();
        } catch (err) {
            if (current()) setError(dotHostReadError(err));
        } finally {
            setRevokingId(null);
        }
    }, [revokingId, current, sessionId, load]);

    const activeGrants = grants.filter(g => g.state === 'active');
    const inactiveGrants = grants.filter(g => g.state !== 'active');
    const visibleGrants = showHistory ? grants : activeGrants;

    const c = theme.colors;
    const body = { color: c.text, fontSize: 13, lineHeight: 20 };
    const muted = { color: c.textSecondary, fontSize: 12, lineHeight: 18 };

    if (!error && !notice && !activeGrants.length && !showHistory) {
        return inactiveGrants.length ? <Pressable accessibilityRole="button" accessibilityLabel="查看已过期或已撤销记录"
            onPress={() => setShowHistory(true)} style={{ minHeight: 44, justifyContent: 'center' }}>
            <Text style={{ color: c.textLink, fontSize: 13 }}>临时只读授权历史（{inactiveGrants.length}）</Text>
        </Pressable> : null;
    }
    return (
        <View
            testID="dots-host-read-grants-section"
            style={{
                padding: 14,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: c.divider,
                backgroundColor: c.surfaceHigh,
                gap: 10,
            }}
        >
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <View style={{ flexShrink: 1 }}>
                    <Text accessibilityRole="header" style={{ color: c.text, fontSize: 15, fontWeight: '600' }}>
                        临时只读授权（{activeGrants.length} 条生效中）
                    </Text>
                    <Text style={muted}>
                        撤销后将停止自动读取该目录。
                    </Text>
                </View>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                    {inactiveGrants.length > 0 && (
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={showHistory ? '隐藏已过期或已撤销记录' : '查看已过期或已撤销记录'}
                            onPress={() => setShowHistory(v => !v)}
                            style={{ minHeight: 36, paddingHorizontal: 10, borderRadius: 8, backgroundColor: c.surface, justifyContent: 'center' }}
                        >
                            <Text style={{ color: c.text, fontSize: 12 }}>
                                {showHistory ? '收起历史' : `查看历史 (${inactiveGrants.length})`}
                            </Text>
                        </Pressable>
                    )}
                    <Pressable
                        testID="dots-host-read-refresh-btn"
                        accessibilityRole="button"
                        accessibilityLabel="刷新只读目录授权列表"
                        disabled={loading}
                        onPress={() => void load()}
                        style={{ minHeight: 36, paddingHorizontal: 10, borderRadius: 8, backgroundColor: c.surface, justifyContent: 'center' }}
                    >
                        <Text style={{ color: c.text, fontSize: 12 }}>{loading ? '刷新中…' : '刷新'}</Text>
                    </Pressable>
                </View>
            </View>

            {error && <Text accessibilityRole="alert" style={{ color: c.warningCritical, fontSize: 12 }}>{error}</Text>}
            {notice && <Text accessibilityLiveRegion="polite" style={{ color: c.text, fontSize: 12 }}>{notice}</Text>}

            {loading && grants.length === 0 ? (
                <ActivityIndicator />
            ) : visibleGrants.length === 0 ? (
                <Text style={muted}>
                    {dotId
                        ? '此 Dot 没有生效中的临时授权。'
                        : '当前没有生效中的临时授权。'}
                </Text>
            ) : (
                <View style={{ gap: 8 }}>
                    {visibleGrants.map(grant => {
                        const isActive = grant.state === 'active';
                        const isRevoking = revokingId === grant.id;
                        const statusLabel = grant.state === 'active'
                            ? `生效中 · ${formatHostReadRemaining(grant.remainingMs)}`
                            : grant.state === 'revoked'
                                ? '已撤销'
                                : '已过期';
                        return (
                            <View
                                key={grant.id}
                                testID={`dots-host-read-grant-${grant.id}`}
                                style={{
                                    padding: 12,
                                    borderRadius: 10,
                                    backgroundColor: c.surface,
                                    borderWidth: 1,
                                    borderColor: c.divider,
                                    gap: 6,
                                }}
                            >
                                <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                                    <Text selectable style={{ ...body, fontFamily: 'monospace', fontWeight: '600', flexShrink: 1 }}>
                                        {grant.canonicalDirectory}
                                    </Text>
                                    <Text style={{ color: isActive ? c.text : c.textSecondary, fontSize: 12, fontWeight: '600' }}>
                                        {statusLabel}
                                    </Text>
                                </View>
                                <Text style={muted}>
                                    Dot：{grant.dotName ?? grant.dotId} · 机器：{grant.machineName ?? grant.machineID} · 范围：只读元数据（磁盘占用）
                                </Text>
                                <Text style={muted}>
                                    签发：{new Date(grant.createdAt).toLocaleString()} · 到期：{new Date(grant.expiresAt).toLocaleString()}
                                    {grant.lastUsedAt ? ` · 最近使用：${new Date(grant.lastUsedAt).toLocaleString()}` : ''}
                                </Text>
                                {isActive && (
                                    <View style={{ flexDirection: 'row', paddingTop: 2 }}>
                                        <Pressable
                                            testID={`dots-host-read-revoke-${grant.id}`}
                                            accessibilityRole="button"
                                            accessibilityLabel={`撤销只读目录授权 ${grant.canonicalDirectory}`}
                                            disabled={isRevoking}
                                            onPress={() => void handleRevoke(grant)}
                                            style={{
                                                minHeight: 36,
                                                paddingHorizontal: 12,
                                                borderRadius: 8,
                                                borderWidth: 1,
                                                borderColor: c.warningCritical,
                                                justifyContent: 'center',
                                                opacity: isRevoking ? 0.6 : 1,
                                            }}
                                        >
                                            <Text style={{ color: c.warningCritical, fontSize: 12, fontWeight: '600' }}>
                                                {isRevoking ? '正在撤销…' : '撤销授权'}
                                            </Text>
                                        </Pressable>
                                    </View>
                                )}
                            </View>
                        );
                    })}
                </View>
            )}
        </View>
    );
}
