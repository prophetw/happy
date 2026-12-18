import * as React from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { sync } from '@/sync/sync';
import { storage } from '@/sync/storage';
import { getServerUrl } from '@/sync/serverConfig';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';
import { DotsMcpPanel } from './DotsMcpPanel';
import { DotDirectoryAccess } from './DotDirectoryAccess';
import { DotsHostReadGrantsSection } from './DotsHostReadGrantsSection';

/** Owner directory settings and optional service connections. */
export function DotsConnectionsPanel({ sessionId, workspaceId, dotId, onClose }: {
    sessionId: string; workspaceId: string; dotId?: string; onClose: () => void;
}) {
    const { theme } = useUnistyles(), { credentials, isAuthenticated } = useAuth();
    const server = getServerUrl();
    const current = React.useCallback(() => {
        const binding = readTestloopDotsMetadata(storage.getState().sessions[sessionId]?.metadata);
        return isAuthenticated && credentials?.token === sync.getCredentials()?.token
            && credentials?.secret === sync.getCredentials()?.secret && server === getServerUrl()
            && binding?.kind === 'workspace' && binding.workspaceId === workspaceId;
    }, [sessionId, workspaceId, credentials?.token, credentials?.secret, isAuthenticated, server]);
    const scope = React.useMemo(() => ({}), [sessionId, workspaceId, dotId, credentials?.token, credentials?.secret, isAuthenticated, server]);
    const [renderScope, setRenderScope] = React.useState(scope);
    React.useEffect(() => { setRenderScope(scope); }, [scope]);
    const text = { color: theme.colors.text, lineHeight: 22 };
    const button = (label: string, action: () => void) => <Pressable accessibilityRole="button" accessibilityLabel={label}
        onPress={action} style={{ padding: 12, minHeight: 44, backgroundColor: theme.colors.surfaceHigh, borderRadius: 8 }}><Text style={text}>{label}</Text></Pressable>;
    if (renderScope !== scope || !current()) return null;
    return <Modal visible transparent animationType="fade" onRequestClose={onClose}>
        <View style={{ flex: 1, backgroundColor: '#00000066', padding: 12, alignItems: 'center', justifyContent: 'center' }}>
            <View accessibilityViewIsModal style={{ maxHeight: '92%', width: '100%', maxWidth: 800, backgroundColor: theme.colors.surface, borderRadius: 18, overflow: 'hidden' }}>
                <View style={{ padding: 16, gap: 12, borderBottomWidth: 1, borderColor: theme.colors.divider }}>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}>
                        <Text accessibilityRole="header" style={{ ...text, fontSize: 19, fontWeight: '600' }}>连接与授权</Text>
                        {button('关闭连接管理', onClose)}
                    </View>
                </View>
                <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20, gap: 16 }}>
                    {dotId && <View style={{ padding: 12, borderRadius: 10, backgroundColor: theme.colors.surfaceHigh, gap: 4 }}>
                        <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>机器与派活常用设置已合并到「本 Dot → 机器与派活」</Text>
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 12, lineHeight: 19 }}>
                            此处用于高级目录访问范围限制/撤销、只读授权记录与外部 MCP 连接，与「机器与派活」共享同一份底层数据。
                        </Text>
                    </View>}
                        <DotDirectoryAccess sessionId={sessionId} dotId={dotId} current={current} />
                        <DotsHostReadGrantsSection sessionId={sessionId} dotId={dotId} current={current} />
                        <DotsMcpPanel sessionId={sessionId} dotId={dotId} current={current} />
                </ScrollView>
            </View>
        </View>
    </Modal>;
}
