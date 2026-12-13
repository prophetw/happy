import * as React from 'react';
import { Pressable } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { sync } from '@/sync/sync';
import { Text } from './StyledText';

export function SessionReadError({ sessionId }: { sessionId?: string }) {
    const { theme } = useUnistyles();
    return <Pressable accessibilityRole="button" accessibilityLiveRegion="polite"
        onPress={() => sessionId ? sync.onSessionVisible(sessionId) : void sync.refreshSessions()}
        style={{ padding: 16, alignItems: 'center' }}>
        <Text style={{ color: theme.colors.textLink }}>
            {sessionId ? '暂时无法同步消息，点此重试' : '暂时无法读取会话列表，点此重试'}
        </Text>
    </Pressable>;
}
