import { describe, it, expect } from 'vitest';
import {
  resolveAgyModelContextWindow,
  buildAgyUsageEnvelope,
  buildUsageEnvelopeFromContextWindow,
  buildAgyUsageLimits,
  buildAgyUsageLimitsRefresh,
} from './usageBridge';
import type { AgyStatusLineQuota } from './statusLine';

describe('resolveAgyModelContextWindow', () => {
  it('defaults to 1,000,000 for undefined or gemini models', () => {
    expect(resolveAgyModelContextWindow(undefined)).toBe(1_000_000);
    expect(resolveAgyModelContextWindow('Gemini 3.8 Flash (High)')).toBe(1_000_000);
    expect(resolveAgyModelContextWindow('gemini-3.7-flash')).toBe(1_000_000);
  });

  it('returns 200,000 for Claude models', () => {
    expect(resolveAgyModelContextWindow('Claude Sonnet 4.6 (Thinking)')).toBe(200_000);
    expect(resolveAgyModelContextWindow('claude-opus-4.6')).toBe(200_000);
  });

  it('returns 128,000 for GPT / OSS models', () => {
    expect(resolveAgyModelContextWindow('GPT-OSS 120B (Medium)')).toBe(128_000);
  });
});

describe('buildAgyUsageEnvelope', () => {
  it('does not expose cumulative session totals as current context usage', () => {
    const summary = { agy_usage_scope: 'session', input_tokens: 2100, output_tokens: 200 };
    expect(buildAgyUsageEnvelope(summary)).toBeNull();
    const previous = buildAgyUsageEnvelope({ input_tokens: 1100, output_tokens: 100 })!;
    const envelope = buildAgyUsageEnvelope(summary, undefined, previous.usage);
    expect(envelope?.usage).toEqual(previous.usage);
    expect(envelope?.usage?.input_tokens).toBe(1100);
  });

  it('returns null if no token information is present', () => {
    expect(buildAgyUsageEnvelope({})).toBeNull();
    expect(buildAgyUsageEnvelope({ irrelevant: 'value' })).toBeNull();
  });

  it('does not treat an unscoped total as current request usage', () => {
    expect(buildAgyUsageEnvelope({ total_tokens: 2_000_000 })).toBeNull();
    expect(buildAgyUsageEnvelope({ totalTokens: 2_000_000 })).toBeNull();
  });

  it('builds a usage-only service envelope from token-count payload', () => {
    const envelope = buildAgyUsageEnvelope(
      {
        input_tokens: 1500,
        output_tokens: 300,
        cache_read_tokens: 200,
      },
      'Gemini 3.8 Flash (High)',
    );

    expect(envelope).toBeDefined();
    expect(envelope?.role).toBe('agent');
    expect(envelope?.ev).toEqual({ t: 'service', text: '' });
    expect(envelope?.turn).toBeUndefined(); // Usage-only service envelopes omit turn so mobile does not create a chat bubble
    expect(envelope?.usage).toEqual({
      input_tokens: 1500,
      output_tokens: 300,
      cache_read_input_tokens: 200,
      context_window: 1_000_000,
    });
  });

  it('respects explicit context_window in message', () => {
    const envelope = buildAgyUsageEnvelope({
      input_tokens: 500,
      output_tokens: 50,
      context_window: 500_000,
    });

    expect(envelope?.usage?.context_window).toBe(500_000);
  });

  it('handles camelCase and alternative token names from stream-json', () => {
    const envelope = buildAgyUsageEnvelope(
      {
        inputTokens: 1200,
        outputTokens: 40,
        cachedContentTokenCount: 150,
        totalTokens: 1240,
      },
      'Claude Sonnet 4.6 (Thinking)',
    );

    expect(envelope?.usage).toMatchObject({
      input_tokens: 1050,
      output_tokens: 40,
      cache_read_input_tokens: 150,
      context_window: 200_000,
    });
  });
});

describe('buildUsageEnvelopeFromContextWindow', () => {
  it('prefers current request usage to session totals without mixing output counts', () => {
    const envelope = buildUsageEnvelopeFromContextWindow({
      conversationId: 'active',
      totalInputTokens: 50000,
      totalOutputTokens: 9000,
      contextWindowSize: 200000,
      currentUsage: { inputTokens: 1000, outputTokens: 50, cacheReadInputTokens: 200, cacheCreationInputTokens: 100 },
    }, 'Claude', 'active');
    expect(envelope?.usage).toEqual({
      input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 200,
      cache_creation_input_tokens: 100, context_window: 200000,
    });
    expect(buildUsageEnvelopeFromContextWindow({
      conversationId: 'active', currentUsage: { inputTokens: 0 }, totalOutputTokens: 9000,
    }, undefined, 'active')?.usage).toMatchObject({ input_tokens: 0, output_tokens: 0 });
  });

  it('does not turn cumulative statusline totals into current context occupancy', () => {
    const envelope = buildUsageEnvelopeFromContextWindow(
      {
        conversationId: '55f39843-57a6-4bc1-ad20-31ae77fffddf',
        totalInputTokens: 2_000_000,
        totalOutputTokens: 29652,
        contextWindowSize: 1048576,
      },
      'Gemini 3.8 Flash (High)',
      '55f39843-57a6-4bc1-ad20-31ae77fffddf',
    );

    // The old fallback would have published 2M as context usage against a 1M
    // window. No current snapshot means the gauge is unknown, not overfull.
    expect(envelope).toBeNull();
  });

  it('derives current occupancy from the statusline used percentage', () => {
    const envelope = buildUsageEnvelopeFromContextWindow(
      {
        conversationId: 'active',
        totalInputTokens: 2_000_000,
        totalOutputTokens: 29652,
        contextWindowSize: 1_000_000,
        usedPercentage: 28,
      },
      'Gemini 3.8 Flash (High)',
      'active',
    );

    expect(envelope?.usage).toEqual({
      input_tokens: 280_000,
      output_tokens: 29652,
      context_window: 1_000_000,
    });
  });

  it('accepts a remaining percentage as the inverse of current occupancy', () => {
    const envelope = buildUsageEnvelopeFromContextWindow({
      conversationId: 'active', totalInputTokens: 900_000, contextWindowSize: 1_000_000,
      remainingPercentage: 65,
    }, 'Gemini 3.8 Flash (High)', 'active');

    expect(envelope?.usage).toMatchObject({ input_tokens: 350_000, context_window: 1_000_000 });
  });

  it('returns null if conversationId does not match current conversation (prevents 9% stale token pollution)', () => {
    const envelope = buildUsageEnvelopeFromContextWindow(
      {
        conversationId: '55f39843-57a6-4bc1-ad20-31ae77fffddf',
        totalInputTokens: 94926,
        totalOutputTokens: 29652,
        contextWindowSize: 1048576,
      },
      'Gemini 3.8 Flash (High)',
      'new-session-c1b7a2e3',
    );

    expect(envelope).toBeNull();
  });

  it('returns null if currentConversationId is undefined (session not initialized or anonymous)', () => {
    const envelope = buildUsageEnvelopeFromContextWindow(
      {
        conversationId: '55f39843-57a6-4bc1-ad20-31ae77fffddf',
        totalInputTokens: 94926,
        totalOutputTokens: 29652,
        contextWindowSize: 1048576,
      },
      'Gemini 3.8 Flash (High)',
      undefined,
    );

    expect(envelope).toBeNull();
  });

  it('returns null if no tokens or context window size available', () => {
    expect(buildUsageEnvelopeFromContextWindow({}, 'Gemini 3.8 Flash (High)', 'any-id')).toBeNull();
  });

  it('ignores anonymous context snapshots even after a conversation starts', () => {
    expect(buildUsageEnvelopeFromContextWindow(
      { totalInputTokens: 94926, contextWindowSize: 1048576 },
      'Gemini 3.8 Flash (High)',
      'new-conversation',
    )).toBeNull();
  });
});

describe('buildAgyUsageLimits', () => {
  const mockQuota: AgyStatusLineQuota = {
    updatedAt: 1700000000000,
    gemini: {
      name: 'Gemini',
      fiveHour: {
        usedPercentage: 90,
        resetTime: '2026-10-01T12:00:00Z',
      },
      weekly: {
        usedPercentage: 45,
        resetsInMinutes: 360,
      },
    },
    claude: {
      name: 'Claude',
      fiveHour: {
        usedPercentage: 20,
      },
      weekly: {
        usedPercentage: 70,
      },
    },
  };

  it('returns null when quota is null or has no windows', () => {
    expect(buildAgyUsageLimits(null)).toBeNull();
    expect(buildAgyUsageLimits({ updatedAt: 123 } as any)).toBeNull();
  });

  it('extracts gemini rate limit windows for gemini model', () => {
    const limits = buildAgyUsageLimits(mockQuota, 'Gemini 3.8 Flash (High)', 1700000000000);
    expect(limits).toBeDefined();
    expect(limits?.windows).toHaveLength(2);

    const fiveHour = limits?.windows.find((w) => w.id === 'five_hour');
    expect(fiveHour).toMatchObject({
      id: 'five_hour',
      label: '5h',
      utilization: 90,
      status: 'allowed_warning',
    });
    expect(fiveHour?.resetsAt).toBe(Date.parse('2026-10-01T12:00:00Z'));

    const weekly = limits?.windows.find((w) => w.id === 'seven_day');
    expect(weekly).toMatchObject({
      id: 'seven_day',
      label: '7d',
      utilization: 45,
      status: 'allowed',
      resetsAt: 1700000000000 + 360 * 60_000,
    });
  });

  it('extracts claude rate limit windows for claude model', () => {
    const limits = buildAgyUsageLimits(mockQuota, 'Claude Sonnet 4.6 (Thinking)');
    expect(limits).toBeDefined();
    const fiveHour = limits?.windows.find((w) => w.id === 'five_hour');
    expect(fiveHour?.utilization).toBe(20);
    expect(fiveHour?.status).toBe('allowed');

    const weekly = limits?.windows.find((w) => w.id === 'seven_day');
    expect(weekly?.utilization).toBe(70);
  });

  it('uses the Claude / GPT quota pool for GPT models', () => {
    const limits = buildAgyUsageLimits(mockQuota, 'GPT-OSS 120B (Medium)');
    expect(limits?.windows.find((w) => w.id === 'five_hour')?.utilization).toBe(20);
    expect(limits?.windows.find((w) => w.id === 'seven_day')?.utilization).toBe(70);
  });

  it('carries refresh provenance beside otherwise unchanged windows', () => {
    const refresh = buildAgyUsageLimitsRefresh({
      source: 'agy-cli',
      models: [],
      state: 'rate_limited',
      queriedAt: '2026-10-01T11:00:00Z',
      retryAt: '2026-10-01T11:01:00Z',
    }, 1700000000000);

    expect(refresh).toEqual({
      state: 'rate_limited',
      lastSuccessAt: Date.parse('2026-10-01T11:00:00Z'),
      attemptedAt: 1700000000000,
      retryAt: Date.parse('2026-10-01T11:01:00Z'),
    });

    const limits = buildAgyUsageLimits(mockQuota, 'Gemini 3.8 Flash (High)', 1700000000000, refresh);
    expect(limits?.refresh).toEqual(refresh);
    expect(limits?.capturedAt).toBe(mockQuota.updatedAt);
    expect(limits?.windows).toHaveLength(2);
  });

  it('does not turn the epoch reset sentinel into a 1970 reset time', () => {
    const limits = buildAgyUsageLimits({
      updatedAt: 1700000000000,
      gemini: {
        name: 'Gemini',
        fiveHour: { percentage: 100, resetTime: '1970-01-01T00:00:00Z' },
        weekly: { percentage: 89, resetTime: '2026-12-14T09:33:52Z' },
      },
    }, 'Gemini 3.8 Flash (High)', 1700000000000);
    expect(limits?.windows.find((w) => w.id === 'five_hour')?.resetsAt).toBeNull();
    expect(limits?.windows.find((w) => w.id === 'seven_day')?.resetsAt)
      .toBe(Date.parse('2026-12-14T09:33:52Z'));
  });
});
