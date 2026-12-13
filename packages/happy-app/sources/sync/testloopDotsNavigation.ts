/** A retained screen loses ownership of an asynchronous navigation when focus or its binding changes. */
export function createTestloopDotsNavigationGuard() {
    let source: string | null = null;
    let generation = 0;
    return {
        update(sourceIdentity: string, active: boolean) {
            const next = active ? sourceIdentity : null;
            if (source !== next) { source = next; generation++; }
        },
        invalidate() { source = null; generation++; },
        begin() {
            if (source === null) return null;
            const originalSource = source, originalGeneration = ++generation;
            const isCurrent = () => source === originalSource && generation === originalGeneration;
            return {
                isCurrent,
                async afterReady(prepare: () => Promise<void>, open: () => void) {
                    if (!isCurrent()) return false;
                    await prepare();
                    if (!isCurrent()) return false;
                    open();
                    return true;
                },
            };
        },
    };
}

// router.push only enqueues an action. Hold the intent across async hydration,
// the Expo queue and preloaded (mounted but unfocused) native screens.
export function createDotOpening() {
    let pending: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
    let focused: string | undefined;
    const listeners = new Set<() => void>();
    const notify = () => listeners.forEach(listener => listener());
    function clear() {
        if (!pending) return;
        clearTimeout(pending.timer);
        pending = undefined;
        notify();
    }
    return {
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        target: () => pending?.id,
        focus(id: string) {
            focused = id;
            if (pending?.id === id) clear();
            return () => { if (focused === id) focused = undefined; };
        },
        begin(id: string) {
            if (pending?.id === id || (focused === id && !pending)) return null;
            if (pending) clearTimeout(pending.timer);
            // Backstop for a discarded router action that never emits focus.
            const intent = { id, timer: setTimeout(() => {
                if (pending === intent) clear();
            }, 20000) };
            pending = intent;
            notify();
            return {
                current: () => pending === intent,
                cancel: () => { if (pending === intent) clear(); },
            };
        },
    };
}

export const dotOpening = createDotOpening();
