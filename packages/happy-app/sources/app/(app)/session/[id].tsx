import * as React from 'react';
import { useRoute } from "@react-navigation/native";
import { SessionView } from '@/-session/SessionView';


export default React.memo(() => {
    const route = useRoute();
    const { id: sessionId, dotExecution, dotTaskId, dotSendRequestId } = route.params as {
        id: string;
        dotExecution?: string;
        dotTaskId?: string;
        dotSendRequestId?: string;
    };
    // The web session route is singular (see useNavigateToSession): a hop to
    // another session reuses the route key and only swaps params, so key the
    // view on the id to remount the session-local state.
    return (
        <SessionView
            key={sessionId}
            id={sessionId}
            dotExecution={dotExecution === '1'}
            dotTaskId={typeof dotTaskId === 'string' && dotTaskId.trim() ? dotTaskId.trim() : undefined}
            dotSendRequestId={typeof dotSendRequestId === 'string' && dotSendRequestId.trim() ? dotSendRequestId.trim() : undefined}
        />
    );
});
