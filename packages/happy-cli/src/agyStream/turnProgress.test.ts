import { describe, expect, it, vi } from 'vitest';
import { AgyTurnProgress } from './turnProgress';

describe('AGY progress', () => {
  it('ignores usage, blank output, stale calls, and regular status heartbeats', () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const notices: string[] = [];
      const progress = new AgyTurnProgress(text => notices.push(text));
      now = 110000;
      progress.observe({ type: 'token-count', input_tokens: 80 });
      progress.observe({ type: 'model-output', textDelta: '  ' });
      progress.observe({ type: 'status', status: 'running' });
      progress.observe({ type: 'tool-result', callId: 'old', toolName: 'old', result: 'hidden' });
      now = 120001;
      progress.check();
      expect(notices[0]).toContain('等待模型响应');
      progress.observe({ type: 'event', name: 'thinking', payload: { text: 'hidden' } });
      now += 110000;
      progress.observe({ type: 'model-output', textDelta: 'hidden' });
      now += 110000;
      progress.check();
      expect(notices).toHaveLength(2);
      now += 10000;
      progress.check();
      expect(notices[2]).toContain('等待后续事件');
      progress.observe({ type: 'status', status: 'idle' });
      expect(notices[3]).toContain('收到轮次结果');
      expect(notices.join('')).not.toContain('hidden');
    } finally { clock.mockRestore(); }
  });
});
