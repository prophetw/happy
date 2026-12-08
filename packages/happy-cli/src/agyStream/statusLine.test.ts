import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseQuotaWindow,
  parseQuotaGroup,
  parseStatusLineQuota,
  parseStatusLinePayload,
  AgyQuotaStore,
} from './statusLine';

describe('parseQuotaWindow', () => {
  it('parses fractional remainingFraction and derives percentage & usedPercentage', () => {
    const window = parseQuotaWindow({
      remaining_fraction: 0.85,
      reset_time: '2026-08-25T15:00:00Z',
    }, new Date('2026-08-25T12:00:00Z').getTime());

    expect(window).toBeDefined();
    expect(window?.remainingFraction).toBe(0.85);
    expect(window?.percentage).toBe(85);
    expect(window?.usedPercentage).toBe(15);
    expect(window?.resetsInMinutes).toBe(180);
    expect(window?.resetsInFormatted).toBe('3h 00m');
  });

  it('parses direct percentage and computes remainingFraction', () => {
    const window = parseQuotaWindow({
      percentage: 72,
      reset_in_seconds: 3600,
    });

    expect(window).toBeDefined();
    expect(window?.percentage).toBe(72);
    expect(window?.remainingFraction).toBe(0.72);
    expect(window?.usedPercentage).toBe(28);
    expect(window?.resetsInMinutes).toBe(60);
    expect(window?.resetsInFormatted).toBe('1h 00m');
  });

  it('parses direct number value', () => {
    const windowFraction = parseQuotaWindow(0.9);
    expect(windowFraction?.percentage).toBe(90);
    expect(windowFraction?.remainingFraction).toBe(0.9);
    expect(windowFraction?.usedPercentage).toBe(10);

    const windowPct = parseQuotaWindow(45);
    expect(windowPct?.percentage).toBe(45);
    expect(windowPct?.remainingFraction).toBe(0.45);
    expect(windowPct?.usedPercentage).toBe(55);
  });

  it('dynamically computes countdown from reset_time instead of relying on stale reset_in_seconds', () => {
    // 假设当前时间 12:00:00，reset_time 是 12:45:00（剩余 45 分钟）
    // 但静态快照里记录的旧 reset_in_seconds 是 3985（66分钟）
    const now = new Date('2026-10-02T12:00:00Z').getTime();
    const window = parseQuotaWindow({
      remaining_fraction: 0.5,
      reset_time: '2026-10-02T12:45:00Z',
      reset_in_seconds: 3985,
    }, now);

    expect(window).toBeDefined();
    expect(window?.resetsInMinutes).toBe(45);
    expect(window?.resetsInFormatted).toBe('45m');
  });

  it('sets countdown to Now when reset_time is in the past', () => {
    const now = new Date('2026-10-02T12:00:00Z').getTime();
    const window = parseQuotaWindow({
      remaining_fraction: 0.1,
      reset_time: '2026-10-02T11:00:00Z',
      reset_in_seconds: 3985,
    }, now);

    expect(window).toBeDefined();
    expect(window?.resetsInMinutes).toBe(0);
    expect(window?.resetsInFormatted).toBe('Now');
  });

  it('treats the Unix epoch reset sentinel as no scheduled reset', () => {
    // agy reports 1970-01-01 for a bucket that is full and not counting down
    // (for example the 3p 5-hour window at 100% remaining). Rendering that as
    // a reset time would show a bogus clock.
    const window = parseQuotaWindow({
      remaining_fraction: 1,
      reset_time: '1970-01-01T00:00:00Z',
    }, new Date('2026-12-08T08:00:00Z').getTime());
    expect(window?.percentage).toBe(100);
    expect(window?.resetTime).toBeUndefined();
    expect(window?.resetsInMinutes).toBeUndefined();
    expect(window?.resetsInFormatted).toBeUndefined();
  });
});

describe('parseQuotaGroup', () => {
  it('parses fiveHour and weekly windows from group object', () => {
    const group = parseQuotaGroup('Gemini', {
      five_hour: {
        remaining_fraction: 0.95,
        resets_in_minutes: 90,
      },
      weekly: {
        percentage: 80,
      },
    });

    expect(group).toBeDefined();
    expect(group?.name).toBe('Gemini');
    expect(group?.fiveHour?.percentage).toBe(95);
    expect(group?.fiveHour?.resetsInFormatted).toBe('1h 30m');
    expect(group?.weekly?.percentage).toBe(80);
    expect(group?.weekly?.usedPercentage).toBe(20);
  });

  it('handles short keys 5h and 7d', () => {
    const group = parseQuotaGroup('Claude / GPT', {
      '5h': 0.6,
      '7d': 0.75,
    });

    expect(group).toBeDefined();
    expect(group?.fiveHour?.percentage).toBe(60);
    expect(group?.weekly?.percentage).toBe(75);
  });
});

describe('parseStatusLineQuota', () => {
  it('parses standard dual-channel quota with Gemini and Claude/GPT', () => {
    const rawQuota = {
      gemini: {
        five_hour: {
          remaining_fraction: 0.9,
          resets_in_minutes: 120,
        },
        weekly: {
          percentage: 85,
        },
      },
      claude: {
        five_hour: {
          remaining_fraction: 0.5,
          resets_in_minutes: 45,
        },
        weekly: {
          percentage: 60,
        },
      },
    };

    const quota = parseStatusLineQuota(rawQuota);
    expect(quota).toBeDefined();
    expect(quota?.gemini?.name).toBe('Gemini');
    expect(quota?.gemini?.fiveHour?.percentage).toBe(90);
    expect(quota?.gemini?.weekly?.percentage).toBe(85);

    expect(quota?.claude?.name).toBe('Claude / GPT');
    expect(quota?.claude?.fiveHour?.percentage).toBe(50);
    expect(quota?.claude?.weekly?.percentage).toBe(60);
  });

  it('handles flat top-level five_hour and weekly fallback', () => {
    const rawQuota = {
      five_hour: {
        percentage: 88,
      },
      weekly: {
        percentage: 92,
      },
    };

    const quota = parseStatusLineQuota(rawQuota);
    expect(quota).toBeDefined();
    expect(quota?.gemini?.fiveHour?.percentage).toBe(88);
    expect(quota?.gemini?.weekly?.percentage).toBe(92);
  });
});

describe('parseStatusLinePayload', () => {
  it('parses complete JSON payload string from statusLine hook', () => {
    const jsonStr = JSON.stringify({
      cwd: '/workspace/project',
      model: {
        id: 'gemini-3.7-flash',
        displayName: 'Gemini 3.7 Flash',
      },
      quota: {
        gemini: {
          '5h': 0.95,
          weekly: 0.85,
        },
        claude: {
          '5h': 0.7,
          weekly: 0.5,
        },
      },
    });

    const parsed = parseStatusLinePayload(jsonStr);
    expect(parsed).toBeDefined();
    expect(parsed?.payload.cwd).toBe('/workspace/project');
    expect(parsed?.quota?.gemini?.fiveHour?.percentage).toBe(95);
    expect(parsed?.quota?.claude?.fiveHour?.percentage).toBe(70);
  });

  it('parses context_window tokens and size from statusline payload', () => {
    const jsonStr = JSON.stringify({
      context_window: {
        total_input_tokens: 94926,
        total_output_tokens: 29652,
        context_window_size: 1048576,
        used_percentage: 9.05,
        remaining_percentage: 90.95,
      },
      quota: {
        'gemini-5h': {
          remaining_fraction: 0.8,
        },
      },
    });

    const parsed = parseStatusLinePayload(jsonStr);
    expect(parsed?.quota?.contextWindow).toMatchObject({
      totalInputTokens: 94926,
      totalOutputTokens: 29652,
      contextWindowSize: 1048576,
      usedPercentage: 9.05,
    });
  });

  it('retains a current_usage context snapshot without cumulative totals', () => {
    const parsed = parseStatusLinePayload(JSON.stringify({
      conversation_id: 'active',
      context_window: { current_usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 200 } },
    }));
    expect(parsed?.quota?.contextWindow).toMatchObject({
      conversationId: 'active',
      currentUsage: { inputTokens: 1000, outputTokens: 50, cacheReadInputTokens: 200 },
    });
  });
});

describe('AgyQuotaStore', () => {
  beforeEach(() => {
    AgyQuotaStore.resetInstance();
  });

  it('stores and notifies listeners when new statusLine payload arrives', () => {
    const store = AgyQuotaStore.getInstance();
    expect(store.hasQuota(false)).toBe(false);

    let notifiedCount = 0;
    const unsubscribe = store.subscribe((quota) => {
      notifiedCount++;
      expect(quota.gemini?.fiveHour?.percentage).toBe(90);
    });

    const updated = store.update({
      quota: {
        gemini: {
          five_hour: { percentage: 90 },
          weekly: { percentage: 80 },
        },
        claude: {
          five_hour: { percentage: 40 },
          weekly: { percentage: 60 },
        },
      },
    });

    expect(updated).toBe(true);
    expect(store.hasQuota()).toBe(true);
    expect(notifiedCount).toBe(1);

    const usageStatus = store.toUsageStatus();
    expect(usageStatus).toBeDefined();
    expect(usageStatus?.source).toBe('statusline-hook');
    expect(usageStatus?.groups?.gemini?.fiveHour?.percentage).toBe(90);
    expect(usageStatus?.groups?.claude?.fiveHour?.percentage).toBe(40);
    expect(usageStatus?.models.length).toBeGreaterThan(0);

    unsubscribe();
  });

  it('parses native Agy statusline state with 3p-5h, 3p-weekly, gemini-5h, gemini-weekly', () => {
    const rawState = {
      model: { id: 'Gemini 3.7 Flash (High)', display_name: 'Gemini 3.7 Flash (High)' },
      quota: {
        '3p-5h': { remaining_fraction: 1, reset_time: '2026-08-25T04:57:40Z', reset_in_seconds: 16468 },
        '3p-weekly': { remaining_fraction: 1, reset_time: '2026-08-31T23:57:40Z', reset_in_seconds: 603268 },
        'gemini-5h': { remaining_fraction: 0.99, reset_time: '2026-08-25T04:39:11Z', reset_in_seconds: 15359 },
        'gemini-weekly': { remaining_fraction: 0.48, reset_time: '2026-08-29T12:32:04Z', reset_in_seconds: 389332 },
      },
      plan_tier: 'Google AI Pro',
      email: 'testuser@example.com',
    };

    const quota = parseStatusLineQuota(rawState);
    expect(quota).toBeDefined();
    expect(quota?.gemini?.name).toBe('Gemini');
    expect(quota?.gemini?.fiveHour?.percentage).toBe(99);
    expect(quota?.gemini?.weekly?.percentage).toBe(48);

    expect(quota?.claude?.name).toBe('Claude / GPT');
    expect(quota?.claude?.fiveHour?.percentage).toBe(100);
    expect(quota?.claude?.weekly?.percentage).toBe(100);

    expect(quota?.email).toBe('testuser@example.com');
    expect(quota?.planTier).toBe('Google AI Pro');
  });

  it('parses conversation_id and session_id into contextWindow', () => {
    const rawState = {
      session_id: 'sess-abc-123',
      conversation_id: 'conv-xyz-789',
      context_window: {
        total_input_tokens: 1200,
        total_output_tokens: 350,
        context_window_size: 1048576,
      },
    };

    const quota = parseStatusLineQuota(rawState);
    expect(quota?.contextWindow).toBeDefined();
    expect(quota?.contextWindow?.conversationId).toBe('conv-xyz-789');
    expect(quota?.contextWindow?.sessionId).toBe('sess-abc-123');
    expect(quota?.contextWindow?.totalInputTokens).toBe(1200);
  });

  it('accurately verifies isFresh against maxAgeMs', () => {
    const store = AgyQuotaStore.getInstance();
    const now = 1_000_000;
    store.update({
      quota: {
        gemini: { '5h': 0.8 },
      },
    }, now);

    expect(store.isFresh(5 * 60 * 1000, now)).toBe(true);
    expect(store.isFresh(5 * 60 * 1000, now + 4 * 60 * 1000)).toBe(true);
    expect(store.isFresh(5 * 60 * 1000, now + 6 * 60 * 1000)).toBe(false);
  });

  it('uses disk file age when enforcing fresh and offline cache limits', () => {
    const directory = mkdtempSync(join(tmpdir(), 'happy-agy-quota-'));
    const file = join(directory, 'quota.json');
    const now = Date.now();
    const updatedAt = now - 10 * 60 * 1000;
    writeFileSync(file, JSON.stringify({ quota: { gemini: { '5h': 0.8 } } }));
    utimesSync(file, updatedAt / 1000, updatedAt / 1000);

    try {
      const store = AgyQuotaStore.getInstance();
      expect(store.loadFromFile(file, now)).toBe(false);
      expect(store.loadFromFile(file, now, 24 * 60 * 60 * 1000)).toBe(true);
      expect(store.isFresh(5 * 60 * 1000, now)).toBe(false);
      expect(store.toUsageStatus(false, 24 * 60 * 60 * 1000, now)?.source).toBe('statusline-hook');
      expect(store.toUsageStatus(false, 24 * 60 * 60 * 1000, now + 25 * 60 * 60 * 1000)).toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('preserves existing quota groups when updated with a payload that only contains context_window', () => {
    const store = AgyQuotaStore.getInstance();
    store.update({
      quota: {
        'gemini-5h': { remaining_fraction: 0.95 },
        'gemini-weekly': { remaining_fraction: 0.5 },
      },
    });

    expect(store.hasQuota(false)).toBe(true);
    expect(store.getQuota()?.gemini?.fiveHour?.percentage).toBe(95);
    expect(store.getQuota()?.gemini?.weekly?.percentage).toBe(50);

    // Incoming payload only has context_window (e.g. cold start / idle turn)
    store.update({
      context_window: { total_input_tokens: 1000, total_output_tokens: 200 },
    });

    expect(store.hasQuota(false)).toBe(true);
    expect(store.getQuota()?.gemini?.fiveHour?.percentage).toBe(95);
    expect(store.getQuota()?.gemini?.weekly?.percentage).toBe(50);
    expect(store.getQuota()?.contextWindow?.totalInputTokens).toBe(1000);
  });

  it('updates and merges weekly quota when updateFromUsageStatus is called', () => {
    const store = AgyQuotaStore.getInstance();
    store.update({
      quota: {
        'gemini-5h': { remaining_fraction: 0.9 },
        'gemini-weekly': { remaining_fraction: 0.4 },
      },
    });

    store.updateFromUsageStatus({
      models: [],
      groups: {
        gemini: {
          name: 'Gemini',
          fiveHour: {
            remainingFraction: 0.98,
            percentage: 98,
          },
        },
      },
      source: 'agy-cli',
    });

    const quota = store.getQuota();
    expect(quota?.gemini?.fiveHour?.percentage).toBe(98);
    // Preserves existing weekly window!
    expect(quota?.gemini?.weekly?.percentage).toBe(40);
  });

  it('keeps native usage windows when a stale statusLine file refreshes its mtime', () => {
    const directory = mkdtempSync(join(tmpdir(), 'happy-agy-quota-'));
    const file = join(directory, 'quota.json');
    const now = Date.now();
    writeFileSync(file, JSON.stringify({
      email: 'testuser@example.com',
      quota: {
        'gemini-5h': { remaining_fraction: 1, reset_time: '2026-12-07T04:30:02Z' },
        'gemini-weekly': { remaining_fraction: 1, reset_time: '2026-12-13T23:30:02Z' },
        '3p-5h': { remaining_fraction: 1 },
      },
      context_window: { total_input_tokens: 1200, context_window_size: 1048576 },
    }));

    try {
      const store = AgyQuotaStore.getInstance();
      store.updateFromUsageStatus({
        models: [],
        groups: {
          gemini: {
            name: 'Gemini',
            fiveHour: { remainingFraction: 0.44, percentage: 44, usedPercentage: 56 },
            weekly: { remainingFraction: 0.85, percentage: 85, usedPercentage: 15 },
          },
        },
        source: 'agy-cli',
        email: 'testuser@example.com',
      });

      expect(store.loadFromFile(file, now)).toBe(true);

      const quota = store.getQuota(false);
      // The file still claims 100% remaining; the native query wins.
      expect(quota?.gemini?.fiveHour?.percentage).toBe(44);
      expect(quota?.gemini?.weekly?.percentage).toBe(85);
      // Context data still follows the file.
      expect(quota?.contextWindow?.totalInputTokens).toBe(1200);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('accepts the statusLine snapshot once its account differs from the native query', () => {
    const directory = mkdtempSync(join(tmpdir(), 'happy-agy-quota-'));
    const file = join(directory, 'quota.json');
    const now = Date.now();
    writeFileSync(file, JSON.stringify({
      email: 'other@example.com',
      quota: {
        'gemini-5h': { remaining_fraction: 0.2, reset_time: '2026-12-07T04:30:02Z' },
      },
    }));

    try {
      const store = AgyQuotaStore.getInstance();
      store.updateFromUsageStatus({
        models: [],
        groups: {
          gemini: {
            name: 'Gemini',
            fiveHour: { remainingFraction: 0.44, percentage: 44 },
          },
        },
        source: 'agy-cli',
        email: 'testuser@example.com',
      });

      expect(store.loadFromFile(file, now)).toBe(true);
      expect(store.getQuota(false)?.gemini?.fiveHour?.percentage).toBe(20);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
