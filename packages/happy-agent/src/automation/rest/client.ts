import { pollFetch, recordJobWait, type PollTiming } from './workerTiming';
import { proofHeaders, type ProofIdentity } from './auth';
import { ApiError } from './schema';

export interface ControlClient {
    request(method: string, route: string, body?: unknown, grantID?: string): Promise<any>;
}
type ClientOptions = { allowLoopback?: boolean; now?: () => number; timeoutMs?: number; fetch?: typeof fetch; signal?: AbortSignal };
function controlUrl(baseUrl: string, options: ClientOptions) {
    const url = new URL(baseUrl);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/happy-control/v1'
        || (url.protocol !== 'https:' && !(options.allowLoopback && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) throw new ApiError('INVALID_CONTROL_URL');
    return url;
}
async function requestControl(url: URL, options: ClientOptions, method: string, route: string, body: unknown, headers: (path: string) => Promise<Record<string, string>> | Record<string, string>, timing?: PollTiming): Promise<any> {
    if (!/^\/[A-Za-z0-9_/?=&%-]*$/.test(route) || route.includes('..') || route.startsWith('//')) throw new ApiError('INVALID_ROUTE');
    const path = url.pathname + route;
    try {
        const start = timing && performance.now();
        const signed = await headers(path);
        const sent = timing && performance.now();
        if (timing) timing.signMs = Math.round(sent! - start!);
        const send = () => (options.fetch ?? fetch)(url.origin + path, {
            method, headers: { ...signed, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 20000), ...(options.signal ? [options.signal] : [])]) as NonNullable<Parameters<typeof fetch>[1]>['signal'],
        });
        const response = await (timing ? pollFetch(timing, send) : send());
        if (!timing) return await response.json();
        const received = performance.now();
        timing.headersMs = Math.round(received - sent!);
        timing.status = response.status;
        const id = response.headers?.get('x-happy-poll');
        const duration = response.headers?.get('x-happy-processing-ms');
        const proof = response.headers?.get('x-happy-proof-ms');
        if (proof && /^[0-9]{1,7}$/.test(proof)) timing.proofMs = Number(proof);
        if (id && /^[0-9a-f]{16}$/.test(id)) timing.pollID = id;
        if (duration && /^\d{1,7}$/.test(duration)) timing.controlMs = Number(duration);
        try { return await response.json(); }
        finally { timing.bodyMs = Math.round(performance.now() - received); }
    } catch { throw new ApiError('CONTROL_UNAVAILABLE_OR_UNKNOWN', 503); }
}

/** Fixed-origin connector. Private keys stay in the caller's secret provider, never tool arguments. */
export class ProofClient implements ControlClient {
    private url: URL;
    constructor(baseUrl: string, private identity: ProofIdentity, private kind: 'client' | 'worker', private options: ClientOptions = {}) {
        this.url = controlUrl(baseUrl, options);
    }
    async request(method: string, route: string, body?: unknown, grantID = '', timing?: PollTiming): Promise<any> {
        // Only these calls block the next signed poll. Leave job and receipt
        // delivery on the regular deadline, including during a slow drain.
        const presence = this.kind === 'worker' && (route === '/worker/poll' || route === '/compatibility');
        const options = presence ? { ...this.options, timeoutMs: Math.min(this.options.timeoutMs ?? 4000, 4000) } : this.options;
        const started = performance.now();
        try {
            return await requestControl(this.url, options, method, route, body,
                path => proofHeaders(this.identity, this.kind, method, path, body, grantID, this.options.now?.()), timing);
        } finally {
            if (route === '/worker/authorize' || route === '/worker/check') recordJobWait('controlWaitMs', started);
        }
    }
}

/** Per-request bearer adapter. Authentication and every grant check remain at the fixed REST gateway. */
export class ServiceTokenClient implements ControlClient {
    private url: URL;
    constructor(baseUrl: string, private token: string, private options: ClientOptions = {}) {
        this.url = controlUrl(baseUrl, options);
        if (token.length > 256 || !/^hsvc1\./.test(token)) throw new ApiError('INVALID_SERVICE_TOKEN', 401);
    }
    async request(method: string, route: string, body?: unknown): Promise<any> {
        return requestControl(this.url, this.options, method, route, body, () => ({ authorization: `Bearer ${this.token}` }));
    }
}
