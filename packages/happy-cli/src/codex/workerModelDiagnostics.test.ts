import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkerModelDiagnostics } from './workerModelDiagnostics';

const threadId = 'private-thread', turnId = 'private-turn';
const rows: Record<string, unknown>[] = [];
const monitor = new WorkerModelDiagnostics(r => rows.push(r));
const notify = (method: string, item?: object) => monitor.notify(method, { threadId, turnId, item });
const trace = (event: string, fields: object) => monitor.stderr(JSON.stringify({
    target: 'codex_otel.trace_safe', fields: { 'conversation.id': threadId, 'event.name': event, ...fields }
}));
const events = () => rows.map(r => r.event);
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    rows.length = 0;
    notify('turn/started');
});
afterEach(() => { monitor.stop(); vi.useRealTimers(); });

it('distinguishes two silent WS timeouts from re-send and actual output, with no raw data', () => {
    for (const reused of [true, false]) {
        trace('codex.websocket_request', { success: 'true', 'auth.connection_reused': reused });
        vi.advanceTimersByTime(300000);
        trace('codex.sse_event', { 'error.message': 'idle timeout waiting for websocket private-secret' });
        monitor.stderr(JSON.stringify({ target: 'codex_core::responses_retry', fields: {
            message: 'retrying response stream', request: 'Sampling', turn_id: turnId, retries: 1, max_retries: 5,
            delay: '189ms', error_kind: 'stream', sampling_error: 'private-url' } }));
    }
    expect(rows.filter(r => r.event === 'ws_idle_timeout')).toMatchObject([
        { reused: true, requestMs: 300000 }, { reused: false, requestMs: 300000 }]);
    expect(rows.at(-1)).toMatchObject({ event: 'stream_retry', delayMs: 189, attempt: 1, maxAttempts: 5 });
    expect(events()).not.toContain('model_recovered');
    notify('item/agentMessage/delta');
    expect(rows.at(-1)).toMatchObject({ event: 'model_recovered', retryMs: 300000 });
    expect(JSON.stringify(rows)).not.toContain('private');
});

it('never reports a long active turn or overlapping tools as a disconnect', () => {
    for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(40000);
        notify('item/reasoning/textDelta');
    }
    for (const id of ['1', '2']) notify('item/started', { type: 'mcpToolCall', id });
    notify('item/completed', { id: '1' });
    vi.advanceTimersByTime(300000);
    notify('item/completed', { id: '2' });
    vi.advanceTimersByTime(60000);
    expect(events()).toEqual(['started', 'tool_wait', 'tool_finished', 'model_wait']);
    notify('item/agentMessage/delta');
    expect(rows.at(-1)?.event).toBe('model_progress');
});

it('ignores stale, malformed and unrelated signals and cancels on termination', () => {
    monitor.stderr('not json');
    monitor.stderr('{' + 'x'.repeat(70000));
    monitor.stderr(JSON.stringify({ target:'codex_core::responses_retry', fields:{ request:'Sampling', turn_id:'other', retries:1 } }));
    trace('codex.websocket_request', { success:'true', 'conversation.id':'other' });
    trace('codex.sse_event', { 'error.message': 'idle timeout waiting for websocket' });
    monitor.notify('turn/completed', { threadId, turnId:'other' });
    notify('turn/completed');
    vi.advanceTimersByTime(310000);
    expect(events()).toEqual(['started', 'ended']);
});
