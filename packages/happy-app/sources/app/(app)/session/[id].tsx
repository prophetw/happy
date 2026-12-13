import * as React from 'react';
import { dotOpening } from '@/sync/testloopDotsNavigation';
import { useFocusEffect, useRoute } from "@react-navigation/native";
import { Platform } from 'react-native';
import { useAuth } from '@/auth/AuthContext';
import { returnSessionId } from '@/auth/webSessionLink';
import { NotAuthenticated } from '../index';
import { SessionView } from '@/-session/SessionView';


export default React.memo(() => {
    const route = useRoute();
    const { id: sessionId, dotExecution, dotTaskId, dotSendRequestId, dotSessionId, dotTurnId } = route.params as {
        id: string;
        dotExecution?: string;
        dotTaskId?: string;
        dotSendRequestId?: string;
        dotSessionId?: string;
        dotTurnId?: string;
    };
    const auth = useAuth();
    useFocusEffect(React.useCallback(() => dotOpening.focus(sessionId), [sessionId]));
    if (Platform.OS === 'web' && !auth.isAuthenticated) {
        return <NotAuthenticated returnSessionId={returnSessionId(sessionId)} />;
    }
    // The web session route is singular (see useNavigateToSession): a hop to
    // another session reuses the route key and only swaps params, so key the
    // view on the id to remount the session-local state.
    return (
        <SessionView
            key={sessionId}
            id={sessionId}
            dotExecution={dotExecution === '1'}
            dotSessionId={typeof dotSessionId === 'string' && dotSessionId.trim() ? dotSessionId.trim() : undefined}
            dotTurnId={typeof dotTurnId === 'string' && dotTurnId.trim() ? dotTurnId.trim() : undefined}
            dotTaskId={typeof dotTaskId === 'string' && dotTaskId.trim() ? dotTaskId.trim() : undefined}
            dotSendRequestId={typeof dotSendRequestId === 'string' && dotSendRequestId.trim() ? dotSendRequestId.trim() : undefined}
        />
    );
});
