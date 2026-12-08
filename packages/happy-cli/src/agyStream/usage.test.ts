import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatAgyUsageMarkdown,
  formatAgyUsageTerminal,
  fetchAgyUsage,
  type AgyUsageStatus,
} from './usage';
import { formatCountdown, getMinutesUntil } from './statusLine';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: vi.fn(),
}));

describe('manual AGY account quota', () => {
  const time = Date.parse('2026-12-05T00:00:00Z');
  const cli = vi.mocked(execFile);
  type CompleteQuery = (error: Error | null, stdout: string, stderr: string) => void;
  const request = vi.fn<(complete: CompleteQuery) => void>();
  let supportsUsage: boolean;
  let helpStream: 'stdout' | 'stderr';
  let home: string;
  let config: string;
  let clock: { mockReturnValue: (now: number) => unknown };

  function selectAccount(email: string) {
    fs.writeFileSync(path.join(config, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: email }));
  }

  function successfulQuery(percentage: number) {
    return JSON.stringify({
      status: 'SUCCESS',
      num_turns: 0,
      command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
        { id: 'gemini-5h', remaining_fraction: percentage / 100, reset_time: '2026-12-05T04:00:00Z' },
        { id: 'gemini-weekly', remaining_fraction: 0.9 },
      ] }] } },
    });
  }

  function reply(stdout: string, stderr = '', error: Error | null = null) {
    request.mockImplementationOnce((complete) => complete(error, stdout, stderr));
  }

  function holdQuery() {
    let complete: CompleteQuery;
    request.mockImplementationOnce((done) => { complete = done; });
    return (percentage: number) => complete(null, successfulQuery(percentage), '');
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'happy-agy-usage-'));
    config = path.join(home, '.gemini/antigravity-cli');
    fs.mkdirSync(config, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('HAPPY_AGY_PATH', process.execPath);
    clock = vi.spyOn(Date, 'now').mockReturnValue(time);
    request.mockReset();
    supportsUsage = true;
    helpStream = 'stderr';
    cli.mockReset().mockImplementation((_bin, args, _options, done) => {
      const complete = done as CompleteQuery;
      if (args?.includes('--help')) {
        const help = supportsUsage ? 'Usage: agy usage [flags]\n  --json  Shorthand for --output-format json' : 'Usage: agy [prompt]';
        complete(null, helpStream === 'stdout' ? help : '', helpStream === 'stderr' ? help : '');
      } else {
        request(complete);
      }
      return {} as ReturnType<typeof execFile>;
    });
    selectAccount('first@example.test');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each(['stdout', 'stderr'] as const)('reads both windows again for consecutive queries and after an account switch (help on %s)', async (stream) => {
    helpStream = stream;
    reply(successfulQuery(80));
    expect(await fetchAgyUsage()).toMatchObject({
      source: 'agy-cli', queriedAt: '2026-12-05T00:00:00.000Z',
      groups: { gemini: { fiveHour: { percentage: 80 }, weekly: { percentage: 90 } } },
    });
    clock.mockReturnValue(time + 1_000);
    reply(successfulQuery(72));
    const second = await fetchAgyUsage();
    expect(second).toMatchObject({ queriedAt: '2026-12-05T00:00:01.000Z', groups: { gemini: { fiveHour: { percentage: 72 } } } });
    expect(formatAgyUsageMarkdown(second)).toContain('2026-12-05T00:00:01.000Z');

    selectAccount('second@example.test');
    reply(successfulQuery(50));
    expect(await fetchAgyUsage()).toMatchObject({ email: 'second@example.test', groups: { gemini: { fiveHour: { percentage: 50 } } } });
    expect(request).toHaveBeenCalledTimes(3);
    expect(cli).toHaveBeenCalledWith(process.execPath, ['usage', '--json'], expect.any(Object), expect.any(Function));
  });

  it('shares only in-flight queries for the same account and discards replies across a switch', async () => {
    const finishFirst = holdQuery();
    const first = fetchAgyUsage();
    const alsoFirst = fetchAgyUsage();
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(1);

    selectAccount('second@example.test');
    reply(successfulQuery(70));
    expect(await fetchAgyUsage()).toMatchObject({ source: 'agy-cli', email: 'second@example.test' });
    finishFirst(80);
    const previous = await first;
    expect(previous).toMatchObject({ source: 'none' });
    expect(previous.groups).toBeUndefined();
    expect(await alsoFirst).toEqual(previous);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('displays the last successful query time on failure and keeps native diagnostics private', async () => {
    reply(successfulQuery(80));
    await fetchAgyUsage();
    clock.mockReturnValue(time + 60_000);
    reply('', 'private-diagnostic', new Error('private-command-error'));
    const stale = await fetchAgyUsage();
    expect(stale).toMatchObject({ queriedAt: '2026-12-05T00:00:00.000Z', error: expect.any(String),
      groups: { gemini: { fiveHour: { percentage: 80 } } } });
    for (const report of [formatAgyUsageMarkdown(stale), formatAgyUsageTerminal(stale), JSON.stringify(stale)]) {
      expect(report).toContain('2026-12-05T00:00:00.000Z');
      expect(report).not.toMatch(/private-|00:01:00/);
    }
    expect(formatAgyUsageMarkdown(stale)).toContain('上次成功查询');
    expect(formatAgyUsageTerminal(stale)).toContain('上次成功查询');
  });

  it('honors the rate-limit retry time without retries or cross-account fallbacks', async () => {
    reply(successfulQuery(80));
    await fetchAgyUsage();
    reply('', 'HTTP 429 Too Many Requests\nRetry-After: 90', new Error('query failed'));
    expect(await fetchAgyUsage()).toMatchObject({ error: expect.stringContaining('限流'), queriedAt: '2026-12-05T00:00:00.000Z' });
    clock.mockReturnValue(time + 89_000);
    expect(await fetchAgyUsage()).toMatchObject({ error: expect.stringContaining('限流') });
    expect(request).toHaveBeenCalledTimes(2);

    selectAccount('second@example.test');
    reply('', 'Error: Please sign in to view account usage.', new Error('query failed'));
    const missing = await fetchAgyUsage();
    expect(missing).toMatchObject({ source: 'none', error: expect.stringContaining('登录') });
    expect(missing.queriedAt).toBeUndefined();

    selectAccount('first@example.test');
    expect(await fetchAgyUsage()).toMatchObject({ error: expect.stringContaining('限流'), queriedAt: '2026-12-05T00:00:00.000Z' });
    expect(request).toHaveBeenCalledTimes(3);

    clock.mockReturnValue(time + 90_000);
    reply(successfulQuery(70));
    expect(await fetchAgyUsage()).toMatchObject({ queriedAt: '2026-12-05T00:01:30.000Z' });
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('maps both native quota pools and drops a full window without a reset', async () => {
    // Shape captured from `agy usage --json` on AGY 1.5.25: the 3p 5-hour
    // bucket is full and reports the Unix epoch instead of a reset time.
    reply(JSON.stringify({
      status: 'SUCCESS',
      num_turns: 0,
      command: { name: 'usage', data: { groups: [
        { name: 'Gemini Models', buckets: [
          { id: 'gemini-weekly', remaining_fraction: 0.89, reset_time: '2026-12-14T09:33:52Z' },
          { id: 'gemini-5h', remaining_fraction: 0.63, reset_time: '2026-12-08T05:11:40Z' },
        ] },
        { name: 'Claude and GPT models', buckets: [
          { id: '3p-weekly', remaining_fraction: 0.5, reset_time: '2026-12-09T01:23:45Z' },
          { id: '3p-5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
        ] },
      ] } },
    }));
    const status = await fetchAgyUsage();
    expect(status.groups?.gemini?.fiveHour).toMatchObject({
      percentage: 63,
      resetTime: '2026-12-08T05:11:40Z',
    });
    expect(status.groups?.gemini?.weekly).toMatchObject({ percentage: 89 });
    expect(status.groups?.claude?.fiveHour).toMatchObject({ percentage: 100 });
    expect(status.groups?.claude?.fiveHour?.resetTime).toBeUndefined();
    expect(status.groups?.claude?.weekly).toMatchObject({
      percentage: 50,
      resetTime: '2026-12-09T01:23:45Z',
    });
  });

  it('reports the outcome of each popup-triggered query without faking freshness', async () => {
    reply(successfulQuery(80));
    const ok = await fetchAgyUsage();
    expect(ok).toMatchObject({ state: 'ok', queriedAt: '2026-12-05T00:00:00.000Z' });
    expect(ok.retryAt).toBeUndefined();

    clock.mockReturnValue(time + 1_000);
    reply('', 'HTTP 429 Too Many Requests\nRetry-After: 90', new Error('query failed'));
    const limited = await fetchAgyUsage();
    expect(limited).toMatchObject({
      state: 'rate_limited',
      queriedAt: '2026-12-05T00:00:00.000Z',
      retryAt: '2026-12-05T00:01:31.000Z',
    });

    supportsUsage = false;
    selectAccount('second@example.test');
    const unsupported = await fetchAgyUsage();
    expect(unsupported).toMatchObject({ source: 'none', state: 'unsupported' });
    expect(unsupported.queriedAt).toBeUndefined();
    expect(unsupported.retryAt).toBeUndefined();

    // Back on the first account the still-open retry window is reported
    // without running the command again.
    selectAccount('first@example.test');
    expect(await fetchAgyUsage()).toMatchObject({ state: 'rate_limited' });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('labels an account-matched statusLine fallback when AGY has no usage command', async () => {
    const snapshot = path.join(config, 'statusline-state.json');
    fs.writeFileSync(snapshot, JSON.stringify({ email: 'first@example.test', quota: { 'gemini-5h': { remaining_fraction: 0.8 } } }));
    fs.utimesSync(snapshot, (time - 60_000) / 1000, (time - 60_000) / 1000);
    supportsUsage = false;
    const stale = await fetchAgyUsage();
    expect(stale).toMatchObject({ source: 'statusline-hook', statusLineAt: '2026-12-04T23:59:00.000Z',
      error: expect.stringContaining('不支持') });
    expect(stale.queriedAt).toBeUndefined();
    expect(formatAgyUsageMarkdown(stale)).toContain('2026-12-04T23:59:00.000Z');

    selectAccount('second@example.test');
    expect(await fetchAgyUsage()).toMatchObject({ source: 'none' });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('formatCountdown', () => {
  it('formats minutes into hours and minutes', () => {
    expect(formatCountdown(90)).toBe('1h 30m');
    expect(formatCountdown(45)).toBe('45m');
    expect(formatCountdown(125)).toBe('2h 05m');
    expect(formatCountdown(0)).toBe('Now');
    expect(formatCountdown(-5)).toBe('Now');
  });
});

describe('getMinutesUntil', () => {
  it('calculates remaining minutes until ISO reset time', () => {
    const now = new Date('2026-08-24T12:00:00Z').getTime();
    const resetTime = '2026-08-24T13:30:00Z';
    expect(getMinutesUntil(resetTime, now)).toBe(90);
  });

  it('returns 0 if reset time is in the past', () => {
    const now = new Date('2026-08-24T14:00:00Z').getTime();
    const resetTime = '2026-08-24T13:30:00Z';
    expect(getMinutesUntil(resetTime, now)).toBe(0);
  });

  it('returns undefined for invalid dates', () => {
    expect(getMinutesUntil(undefined)).toBeUndefined();
    expect(getMinutesUntil('invalid-date')).toBeUndefined();
  });
});

describe('formatAgyUsageMarkdown', () => {
  it('formats quota markdown table with details', () => {
    const status: AgyUsageStatus = {
      accountName: 'Test User',
      email: 'test@example.com',
      planName: 'Google AI Pro',
      userTierName: 'Google AI Pro',
      source: 'statusline-hook',
      models: [
        {
          modelId: 'gemini-3.7-flash-high',
          label: 'Gemini 3.7 Flash (High)',
          remainingFraction: 0.9,
          usedPercentage: 10,
          resetTime: '2026-08-24T20:00:00Z',
          resetsInFormatted: '1h 30m',
        },
        {
          modelId: 'claude-sonnet-4-6',
          label: 'Claude Sonnet 4.6 (Thinking)',
          remainingFraction: 0.3,
          usedPercentage: 70,
          resetTime: '2026-08-24T20:00:00Z',
          resetsInFormatted: '1h 30m',
        },
      ],
    };

    const md = formatAgyUsageMarkdown(status);

    expect(md).toContain('### 📊 Antigravity (`agy`) 额度与用量');
    expect(md).toContain('Test User (`test@example.com`)');
    expect(md).toContain('Gemini 3.7 Flash (High)');
    expect(md).toContain('🟢 **90%**');
    expect(md).toContain('Claude Sonnet 4.6 (Thinking)');
    expect(md).toContain('🔴 **30%**');
    expect(md).toContain('5 小时滚动额度');
  });

  it('renders fallback error message when source is none', () => {
    const status: AgyUsageStatus = {
      source: 'none',
      models: [],
      error: 'Not logged in',
    };

    const md = formatAgyUsageMarkdown(status);
    expect(md).toContain('### ⚠️ Antigravity (agy) Quota Unavailable');
    expect(md).toContain('Not logged in');
  });
});

describe('formatAgyUsageTerminal', () => {
  it('formats terminal output with model remaining percentages', () => {
    const status: AgyUsageStatus = {
      email: 'test@example.com',
      planName: 'Pro',
      source: 'statusline-hook',
      models: [
        {
          modelId: 'gemini-3.7-flash-high',
          label: 'Gemini 3.7 Flash (High)',
          remainingFraction: 0.9,
          resetsInFormatted: '1h 30m',
        },
      ],
    };

    const term = formatAgyUsageTerminal(status);
    expect(term).toContain('Antigravity (agy) Quota & Usage');
    expect(term).toContain('test@example.com');
    expect(term).toContain('Gemini 3.7 Flash (High)');
    expect(term).toContain('90% remaining');
  });
});

describe('formatAgyUsageMarkdown with statusLine groups', () => {
  it('formats grouped Gemini and Claude/GPT quota tables', () => {
    const status: AgyUsageStatus = {
      source: 'statusline-hook',
      models: [],
      groups: {
        gemini: {
          name: 'Gemini',
          fiveHour: { percentage: 95, resetsInFormatted: '3h 00m' },
          weekly: { percentage: 85, resetsInFormatted: '4d 12h' },
        },
        claude: {
          name: 'Claude / GPT',
          fiveHour: { percentage: 40, resetsInFormatted: '45m' },
          weekly: { percentage: 60 },
        },
      },
    };

    const md = formatAgyUsageMarkdown(status);
    expect(md).toContain('### 📊 Antigravity (`agy`) 额度与用量');
    expect(md).toContain('本地 statusLine 快照');
    expect(md).toContain('**Gemini**');
    expect(md).toContain('🟢 **95%**');
    expect(md).toContain('**Claude / GPT**');
    expect(md).toContain('🟡 **40%**');
    expect(md).toContain('5h: ↻ 3h 00m');
  });
});

describe('formatAgyUsageTerminal with statusLine groups', () => {
  it('formats terminal output for grouped quotas', () => {
    const status: AgyUsageStatus = {
      source: 'statusline-hook',
      models: [],
      groups: {
        gemini: {
          name: 'Gemini',
          fiveHour: { percentage: 95, resetsInFormatted: '3h 00m' },
          weekly: { percentage: 85 },
        },
      },
    };

    const term = formatAgyUsageTerminal(status);
    expect(term).toContain('Antigravity (agy) Quota & Usage');
    expect(term).toContain('Source: statusLine snapshot');
    expect(term).toContain('Gemini');
    expect(term).toContain('95% remaining');
  });
});
