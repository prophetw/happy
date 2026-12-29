import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import type { AxiosResponse } from 'axios';

// Synchronous spans cannot overlap the next poll callback. Count only the two
// measured regions, never attribute the entire timer overrun to filesystem I/O.
const sync = { discovery: 0, queue: 0 };
export function measureWorkerSync<T>(phase: keyof typeof sync, fn: () => T): T {
    const start = performance.now();
    try { return fn(); } finally { sync[phase] += performance.now() - start; }
}

export function logTiming(event: string, fields: object) {
    try { console.info(JSON.stringify({ event, ...fields })); } catch { /* best effort */ }
}

export type PollTiming = {
    compatibilityMs?: number; signMs?: number; headersMs?: number; bodyMs?: number;
    pollID?: string; controlMs?: number; status?: number;
};

export function pollClock() {
    let previous = performance.now(), lastLog = previous;
    let loop = performance.eventLoopUtilization(), snapshot = { ...sync };
    let sleeping = previous;
    return {
        sleep() { sleeping = performance.now(); },
        complete(start: number, timing: PollTiming, digest?: string) {
            const end = performance.now(), gap = end - previous;
            const current = performance.eventLoopUtilization();
            if (digest || gap >= 500 || end - lastLog >= 30_000) {
                logTiming('automation-poll-timing', {
                    ...timing, digest, gapMs: Math.round(gap), dispatchMs: Math.round(sleeping - previous),
                    waitMs: Math.round(start - sleeping), requestMs: Math.round(end - start),
                    activeMs: Math.round(current.active - loop.active),
                    discoveryMs: Math.round(sync.discovery - snapshot.discovery),
                    queueMs: Math.round(sync.queue - snapshot.queue),
                });
                lastLog = end;
            }
            snapshot = { ...sync };
            previous = end;
            loop = current;
        },
    };
}

// A job may have concurrent Relay reads. Report the longest individual HTTP
// exchange with its own server duration, not a sum of overlapping latencies.
type RelaySpan = { relayMs?: number; serverMs?: number };
const relaySpan = new AsyncLocalStorage<RelaySpan>();
export async function traceJob<T>(digest: string, pollID: string | undefined, run: () => Promise<T>, phase: 'job' | 'send' = 'job') {
    const start = performance.now(), span: RelaySpan = {};
    try { return await relaySpan.run(span, run); }
    finally {
        logTiming('automation-job-timing', { digest, pollID, phase, jobMs: Math.round(performance.now() - start), ...span });
    }
}

export async function relayRequest<T>(send: () => Promise<AxiosResponse<T>>) {
    const span = relaySpan.getStore();
    const start = performance.now();
    let serverMs: number | undefined;
    try {
        const response = await send();
        const value = response.headers?.['x-happy-processing-ms'];
        if (typeof value === 'string' && /^\d{1,7}$/.test(value)) serverMs = Number(value);
        return response;
    } finally {
        const relayMs = Math.round(performance.now() - start);
        if (span && relayMs > (span.relayMs ?? -1)) Object.assign(span, { relayMs, serverMs });
        if (!span && relayMs >= 500) logTiming('automation-relay-timing', { relayMs, serverMs });
    }
}
