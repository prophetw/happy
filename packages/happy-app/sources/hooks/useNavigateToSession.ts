import type { Router } from "expo-router"
import { useRouter } from "expo-router"
import { useCallback } from 'react';
import { Platform } from 'react-native';
import { dotOpening } from '@/sync/testloopDotsNavigation';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { trackSessionSwitched } from '@/track';
import { perfMark } from '@/utils/perfLog';
import { isRunningOnMac } from '@/utils/platform';

function sessionHref(sessionId: string): `/session/${string}` {
    return `/session/${encodeURIComponent(sessionId)}`;
}

// expo-router's `dangerouslySingular: true` keys on getSingularId(name, params),
// which substitutes the dynamic segment ("session/[id]" -> "session/<id>"),
// so every session would still get its own route. Keying on the bare route
// name makes all `session/[id]` entries collapse into one.
export function singularSessionRoute(name: string): string {
    return name;
}

export function prefetchSession(router: Router, sessionId: string) {
    // Native stack owns the off-screen instance. Web keeps its current
    // navigation behavior; mounting its file/sidebar tree is not a warmup.
    if (Platform.OS === 'web' || isRunningOnMac() || !storage.getState().sessions[sessionId]
        || storage.getState().currentViewingSessionId === sessionId) {
        return;
    }
    perfMark(`session-preload:${sessionId}`);
    sync.preloadSession(sessionId);
    try {
        router.prefetch(sessionHref(sessionId));
    } catch (error) {
        // Preparation is optional; a failed hint must not break the press.
        console.warn('Unable to prefetch session screen', error);
    }
}

export type SessionNavigateOptions = {
    dotEntry?: boolean;
    dotExecution?: boolean;
    dotTaskId?: string;
    dotSendRequestId?: string;
    dotSessionId?: string;
    dotTurnId?: string;
};

export function navigateToSession(router: Router, sessionId: string, options?: SessionNavigateOptions) {
    perfMark(`session-open:${sessionId}`);
    const query = new URLSearchParams();
    if (options?.dotExecution) query.set('dotExecution', '1');
    if (options?.dotTaskId) query.set('dotTaskId', options.dotTaskId);
    if (options?.dotSendRequestId) query.set('dotSendRequestId', options.dotSendRequestId);
    if (options?.dotSessionId) query.set('dotSessionId', options.dotSessionId);
    if (options?.dotTurnId) query.set('dotTurnId', options.dotTurnId);
    const search = query.toString();
    const href = (search ? `${sessionHref(sessionId)}?${search}` : sessionHref(sessionId)) as `/session/${string}`;
    const session = storage.getState().sessions[sessionId];
    if (session) {
        trackSessionSwitched(session);
    }

    if (Platform.OS === 'web') {
        // Web has no screen recycling: @react-navigation/native-stack keeps
        // every pushed route mounted (unfocused ones only get display:none),
        // so each opened session would keep its ChatList, store subscriptions
        // and document listeners alive for the life of the tab. Keep one
        // session route in the web stack; Back then returns to the list.
        router.push(href, { dangerouslySingular: singularSessionRoute });
        return;
    }
    // Keep different native sessions in the stack, but never duplicate a Dot
    // even when an old press is delivered after the focus event.
    if (options?.dotEntry) router.push(href, { dangerouslySingular: true });
    else router.push(href);
}

/**
 * Replace a session destination while keeping the web stack singular. Expo
 * Router's web REPLACE action bypasses its singular filter; dismissTo uses the
 * installed POP_TO action instead, which reuses the existing session route and
 * removes routes above it. Native keeps the platform's normal replace action.
 */
export function replaceToSession(router: Router, sessionId: string) {
    if (Platform.OS === 'web') {
        router.dismissTo(sessionHref(sessionId));
        return;
    }
    router.replace(sessionHref(sessionId));
}

export function useNavigateToSession() {
    const router = useRouter();
    return useCallback((sessionId: string, options?: SessionNavigateOptions) => {
        navigateToSession(router, sessionId, options);
    }, [router]);
}

/** Pressable owns tap cancellation, scrolling and long-press recognition. */
export function useSessionPressHandlers(sessionId: string, dotEntry = false) {
    const router = useRouter();
    const onPressIn = useCallback(() => {
        if (!dotEntry || dotOpening.target() !== sessionId) prefetchSession(router, sessionId);
    }, [router, sessionId, dotEntry]);
    const onPress = useCallback(() => {
        if (!dotEntry) return navigateToSession(router, sessionId);
        const intent = dotOpening.begin(sessionId);
        if (!intent) return;
        try {
            navigateToSession(router, sessionId, { dotEntry: true });
        } catch (error) {
            intent.cancel();
            console.warn('Unable to open Dot', error);
        }
    }, [router, sessionId, dotEntry]);
    return { onPressIn, onPress };
}
