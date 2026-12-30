import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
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
    socketMs?: number; responseMs?: number; httpActiveMs?: number; inFlight?: number;
    pollID?: string; proofMs?: number; controlMs?: number; status?: number;
};

// Undici emits create inside fetch, but a pooled connection may send later
// from a different async context. Match object identity, never capture headers.
const pollRequests = new WeakMap<object, { timing: PollTiming; start: number; sent?: number }>();
const publishing = new AsyncLocalStorage<{ timing: PollTiming; start: number }>();
channel('undici:request:create').subscribe(message => {
    const current = publishing.getStore();
    const { request } = message as { request?: { path?: string } };
    if (current && request?.path === '/happy-control/v1/worker/poll') pollRequests.set(request, current);
});
channel('undici:client:sendHeaders').subscribe(message => {
    const poll = pollRequests.get((message as { request: object }).request);
    if (poll) {
        poll.sent = performance.now();
        poll.timing.socketMs = Math.round(poll.sent - poll.start);
    }
});
channel('undici:request:headers').subscribe(message => {
    const poll = pollRequests.get((message as { request: object }).request);
    if (poll?.sent !== undefined) poll.timing.responseMs = Math.round(performance.now() - poll.sent);
});
export function pollFetch(timing: PollTiming, send: () => Promise<Response>) {
    const loop = performance.eventLoopUtilization();
    return publishing.run({ timing, start: performance.now() }, send).finally(() => {
        timing.httpActiveMs = Math.round(performance.eventLoopUtilization(loop).active);
    });
}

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
type RelaySpan = { relayMs?: number; serverMs?: number; catalogMs?: number; controlWaitMs?: number };
const relaySpan = new AsyncLocalStorage<RelaySpan>();
export function recordJobWait(key: 'catalogMs' | 'controlWaitMs', start: number) {
    const span = relaySpan.getStore();
    if (span) span[key] = (span[key] ?? 0) + Math.round(performance.now() - start);
}

export async function traceJob<T>(digest: string, pollID: string | undefined, run: () => Promise<T>, phase: 'job' | 'send' | 'prepare' = 'job', stages?: Record<string, number>) {
    const start = performance.now(), span: RelaySpan = {};
    try { return await relaySpan.run(span, run); }
    finally {
        logTiming('automation-job-timing', { digest, pollID, phase, jobMs: Math.round(performance.now() - start), ...span, ...stages });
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
