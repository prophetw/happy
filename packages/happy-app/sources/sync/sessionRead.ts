/** Bound the whole read, including token lookup and response.json(). Some
 * transports ignore abort, so never publish data from the losing promise. */
export async function readWithDeadline<T>(
    read: (signal: AbortSignal) => Promise<T>,
    parent?: AbortSignal,
    timeout = 8000,
): Promise<T> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (parent?.aborted) throw new Error('Session read cancelled');
    parent?.addEventListener('abort', cancel);
    const interrupted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('Session read cancelled or timed out')));
    });
    const timer = setTimeout(cancel, timeout);
    try {
        return await Promise.race([read(controller.signal), interrupted]);
    } finally {
        clearTimeout(timer);
        parent?.removeEventListener('abort', cancel);
    }
}

/** Resolve InvalidateSync even on persistent failure. A later explicit retry,
 * reconnect or foreground event gets a fresh budget. */
export async function retrySessionRead(read: () => Promise<void>, current: () => boolean): Promise<boolean> {
    for (let attempt = 0; attempt < 2 && current(); attempt++) {
        try {
            await read();
            return true;
        } catch {
            if (attempt === 0 && current()) await new Promise(resolve => setTimeout(resolve, 350));
        }
    }
    return false;
}

export type MachineDirectoryState = 'loading' | 'ready' | 'error' | 'unauthorized';

export function confirmedEmptyAccount(state: {
    isDataReady: boolean;
    sessionsReadError: boolean;
    machineDirectory: MachineDirectoryState;
    machines: object;
    sessions: object;
}): boolean {
    return state.isDataReady && !state.sessionsReadError && state.machineDirectory === 'ready'
        && !Object.keys(state.machines).length && !Object.keys(state.sessions).length;
}
