// Codex 0.172 emits the scheduled sleep after deciding whether to retry.
// The span scopes HTTP retries and the release build's silent first WS retry
// to this native sampling request, even when no JSON-RPC error is delivered.
export const hostedRetryTraceFilter = [
    'codex_otel.trace_safe=trace',
    'codex_core::session::turn[run_sampling_request]=trace',
    'codex_core::responses_retry[handle_response_stream_error]=trace',
    'codex_core::client=warn',
].join(',');

export const HOSTED_MODEL_RETRY_BUDGET_MS = 30_000;
export const hostedRetryFailure = {
    code: 'hosted_model_retry_budget_exhausted',
    reason: '模型连接重试已用完本轮 30 秒的等待预算。已收到的回复保留在对话中。',
};

export type HostedModelTrace = { turnId: string } & (
    { kind: 'backoff'; delayMs: number }
    | { kind: 'fallback' | 'ready' }
    | { kind: 'failure'; status: number }
);

export function readHostedModelTrace(line: string): HostedModelTrace | undefined {
    if (line.length > 64 * 1024 || line[0] !== '{') return;
    try {
        const record = JSON.parse(line);
        const fields = record?.fields;
        if (!fields || !Array.isArray(record.spans)) return;
        const turnId = record.spans.find((span: any) => span?.name === 'run_sampling_request')?.turn_id;
        if (typeof turnId !== 'string' || !turnId) return;

        if (record.target === 'codex_core::client' && fields.message === 'falling back to HTTP'
            && record.spans.some((span: any) => span?.name === 'handle_response_stream_error')) {
            return { kind: 'fallback', turnId };
        }
        if (record.target === 'codex_core::responses_retry' && fields.message === 'close'
            && record.span?.name === 'handle_response_stream_error') {
            return { kind: 'ready', turnId };
        }
        if (record.target !== 'codex_otel.trace_safe') return;
        switch (fields['event.name']) {
            case 'codex.retry': {
                const delayMs = fields['retry.delay_ms'];
                if (Number.isSafeInteger(delayMs) && delayMs >= 0) return { kind: 'backoff', turnId, delayMs };
                break;
            }
            case 'codex.api_request':
            case 'codex.websocket_connect': {
                if (fields.endpoint !== '/responses') return;
                const status = fields['http.response.status_code'] ?? 0;
                if (status === 429 || fields['error.message'] !== undefined)
                    return { kind: 'failure', turnId, status };
                if (status >= 200 && status < 300) return { kind: 'ready', turnId };
                break;
            }
            case 'codex.websocket_request':
                if (fields.success === 'true') return { kind: 'ready', turnId };
                break;
        }
    } catch { /* Other stderr lines are not model signals. */ }
    return undefined;
}
