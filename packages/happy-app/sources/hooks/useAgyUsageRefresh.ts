/**
 * Popup-triggered AGY quota refresh state.
 *
 * Opening the usage popup asks the running AGY session to re-read the
 * account's quota in the background. This hook keeps only the transient UI
 * state for that request: a request that is still running must not be shown as
 * a fresh value, and a request the app deliberately skipped must say why. The
 * CLI's durable answer arrives separately through `agentState.usageLimits`.
 */

import * as React from 'react';
import { refreshAgyUsageLimits, type AgyUsageRefreshResult } from '@/sync/agyUsageRefresh';
import type { UsageLimitRefreshLocal } from '@/utils/sessionStatusBar';

export function useAgyUsageRefresh(args: {
    sessionId: string | undefined;
    enabled: boolean;
    /** Why an on-open refresh must not run; null when the session can answer. */
    unavailableReason: 'offline' | 'sleeping' | null;
}): {
    refreshState: UsageLimitRefreshLocal | null;
    onUsageMenuOpen: () => void;
} {
    const [refreshState, setRefreshState] = React.useState<UsageLimitRefreshLocal | null>(null);
    const requestRef = React.useRef(0);
    const { sessionId, enabled, unavailableReason } = args;

    React.useEffect(() => {
        // A different chat must not inherit the previous chat's status line.
        requestRef.current += 1;
        setRefreshState(null);
    }, [sessionId]);

    React.useEffect(() => () => {
        requestRef.current += 1;
    }, []);

    const onUsageMenuOpen = React.useCallback(() => {
        if (!enabled) {
            return;
        }
        if (unavailableReason) {
            setRefreshState({
                phase: 'skipped',
                reason: unavailableReason,
                startedAt: Date.now(),
            });
            return;
        }
        if (!sessionId) {
            return;
        }

        const request = requestRef.current + 1;
        requestRef.current = request;
        setRefreshState({ phase: 'checking', startedAt: Date.now() });
        void refreshAgyUsageLimits(sessionId).then((result: AgyUsageRefreshResult) => {
            if (requestRef.current !== request) return;
            setRefreshState({
                phase: 'result',
                state: result.state,
                queriedAt: result.queriedAt,
                attemptedAt: result.attemptedAt,
                retryAt: result.retryAt,
            });
        });
    }, [enabled, unavailableReason, sessionId]);

    return { refreshState, onUsageMenuOpen };
}