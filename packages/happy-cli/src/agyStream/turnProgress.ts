import type { AgentMessage } from '@/agent/core/AgentBackend';

/** One instance per stream-json turn. Only protocol progress resets the clock. */
export class AgyTurnProgress {
  private last = performance.now();
  private warned = false;
  private readonly tools = new Set<string>();
  private waiting = '等待模型响应';

  constructor(private readonly notice: (text: string) => void) {}

  check(): void {
    if (this.warned || performance.now() - this.last < 120_000) return;
    this.warned = true;
    const phase = this.tools.size ? `等待 ${this.tools.size} 个工具返回结果` : this.waiting;
    this.notice(`AGY 已有 2 分钟无新进展，${phase}。Happy 心跳仍在，任务未中止。请勿重复执行。`);
  }

  observe(msg: AgentMessage): void {
    let update: string;
    if (msg.type === 'tool-call' && !this.tools.has(msg.callId)) {
      this.tools.add(msg.callId);
      update = '工具调用已开始';
    } else if (msg.type === 'tool-result' && this.tools.delete(msg.callId)) {
      this.waiting = '已收到工具结果，等待模型响应';
      update = msg.isError ? '收到工具异常状态' : '收到工具结果';
    } else if ((msg.type === 'model-output' && msg.textDelta?.trim()) ||
      (msg.type === 'event' && msg.name === 'thinking' && hasText(msg.payload))) {
      this.waiting = '已收到模型输出，等待后续事件或轮次结果';
      update = '收到新的模型输出';
    } else if (msg.type === 'status' && msg.status === 'idle') {
      update = '收到轮次结果';
    } else {
      return;
    }
    this.last = performance.now();
    if (this.warned) this.notice(`AGY 有新进展，${update}。`);
    this.warned = false;
  }
}

function hasText(payload: unknown): boolean {
  const text = typeof payload === 'object' && payload && 'text' in payload ? payload.text : payload;
  return typeof text === 'string' && Boolean(text.trim());
}
