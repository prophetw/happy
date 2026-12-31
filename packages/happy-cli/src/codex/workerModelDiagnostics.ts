import { createHash } from 'node:crypto';
import { readHostedModelTrace } from './hostedModelRetry';

const toolItems = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
    'webSearch', 'imageGeneration', 'fileChange', 'hookRun']);
const quietMs = 60_000;

// Local observation only. No prompt, tool payload, raw error or native identifier
// leaves this observer. A send or a successful handshake is not model output.
export class WorkerModelDiagnostics {
    readonly env = { LOG_FORMAT: 'json', RUST_LOG: 'codex_otel.trace_safe=info,codex_core::responses_retry=warn' };
    private turn?: { id: string; thread: string; tag: string; start: number };
    private timer?: NodeJS.Timeout;
    private last = 0;
    private waiting = false;
    private retrySince?: number;
    private ws?: { sent: number; reused?: boolean };
    private tools = new Set<string>();

    constructor(private readonly log: (event: Record<string, unknown>) => void) {}

    private emit(event: string, data = {}) {
        if (!this.turn) return;
        const now = performance.now();
        this.log({ event, turn: this.turn.tag, elapsedMs: Math.round(now - this.turn.start),
            quietMs: Math.round(now - this.last), tools: this.tools.size, ...data });
    }

    private activity() {
        this.last = performance.now();
        this.waiting = false;
        if (this.timer) return;
        const check = () => {
            const left = quietMs - (performance.now() - this.last);
            if (left > 0) {
                this.timer = setTimeout(check, Math.ceil(left)).unref();
                return;
            }
            this.timer = undefined;
            this.waiting = true;
            this.emit(this.tools.size ? 'tool_wait' : this.retrySince !== undefined ? 'retry_wait' : 'model_wait');
        };
        this.timer = setTimeout(check, quietMs).unref();
    }

    stop() {
        clearTimeout(this.timer);
        this.timer = this.turn = this.ws = this.retrySince = undefined;
        this.tools.clear();
        this.waiting = false;
    }

    notify(method: string, p: any) {
        const id = p?.turn?.id ?? p?.turnId;
        if (!id || typeof id !== 'string') return;
        if (method === 'turn/started') {
            this.stop();
            this.turn = { id, thread: p.threadId, tag: createHash('sha256').update(id).digest('hex').slice(0, 12),
                start: performance.now() };
            this.activity();
            this.emit('started');
            return;
        }
        if (id !== this.turn?.id || p.threadId !== this.turn.thread) return;
        if (method === 'turn/completed') {
            this.emit('ended', { completed: p.turn?.status === 'completed', pendingRetry: this.retrySince !== undefined });
            this.stop();
            return;
        }
        const item = p.item;
        if (method === 'item/completed' && this.tools.delete(item?.id)) {
            if (this.waiting) this.emit('tool_finished');
            this.activity();
            return;
        }
        const tool = method === 'item/started' && item?.id && toolItems.has(item.type);
        const output = tool || method === 'item/agentMessage/delta' || method === 'item/reasoning/textDelta'
            || method === 'item/reasoning/summaryTextDelta'
            || (method === 'item/completed' && ['agentMessage', 'reasoning'].includes(item?.type));
        if (!output) return;
        if (this.retrySince !== undefined) {
            this.emit('model_recovered', { retryMs: Math.round(performance.now() - this.retrySince) });
            this.retrySince = undefined;
        } else if (this.waiting && !this.tools.size) this.emit('model_progress');
        if (tool) this.tools.add(item.id);
        this.activity();
    }

    stderr(line: string) {
        if (!this.turn || line.length > 65536 || line[0] !== '{') return;
        let record;
        try { record = JSON.parse(line); } catch { return; }
        const f = record?.fields;
        if (!f) return;
        const now = performance.now();
        if (record.target === 'codex_otel.trace_safe' && f['conversation.id'] === this.turn.thread) {
            if (f['event.name'] === 'codex.websocket_request' && f.success === 'true') {
                this.ws = { sent: now, reused: typeof f['auth.connection_reused'] === 'boolean' ? f['auth.connection_reused'] : undefined };
                if (this.retrySince !== undefined) this.emit('ws_resent', { reused: this.ws.reused });
            } else if (this.ws && f['event.name'] === 'codex.sse_event' && typeof f['error.message'] === 'string'
                && /idle timeout waiting for websocket/i.test(f['error.message'])) {
                this.retrySince ??= now;
                this.emit('ws_idle_timeout', { requestMs: Math.round(now - this.ws.sent), reused: this.ws.reused });
                this.ws = undefined;
                this.activity();
            }
            return;
        }
        if (record.target !== 'codex_core::responses_retry') return;
        const trace = readHostedModelTrace(line, true);
        if (trace?.turnId !== this.turn.id || trace.kind !== 'retry_info') return;
        this.retrySince ??= now;
        this.emit('stream_retry', { reason: trace.reason, attempt: trace.attempt,
            maxAttempts: trace.maxAttempts, delayMs: trace.delayMs });
        this.activity();
    }
}
