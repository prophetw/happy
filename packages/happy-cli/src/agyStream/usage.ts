import { execFile, type ExecFileException } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import chalk from 'chalk';
import { resolveAgyBin } from './constants';
import { AgyQuotaStore, parseStatusLineQuota, type AgyQuotaWindow, type AgyUsageStatus, type ModelQuotaInfo } from './statusLine';

export type { AgyUsageStatus } from './statusLine';

const MAX_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RATE_LIMIT_DELAY_MS = 60_000;

interface UsageQueries {
  scope: string;
  inFlight?: Promise<AgyUsageStatus>;
  lastSuccess?: AgyUsageStatus;
  retryAt?: number;
}

const queriesByScope = new Map<string, UsageQueries>();
let activeQueries: UsageQueries | undefined;

function readAccountEmail(home: string): string | undefined {
  try {
    // AGY handles authentication. The saved account label only binds local fallbacks
    // and in-flight requests to the selected account.
    const file = path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token');
    const { id_token_email: email } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof email === 'string' ? email.trim().toLowerCase() || undefined : undefined;
  } catch {
    return undefined;
  }
}

interface NativeUsage {
  status?: unknown;
  command?: {
    name?: unknown;
    data?: { groups?: { buckets?: { id: string; remaining_fraction: number; reset_time?: string }[] }[] };
  };
}

function getQuotaGroups(payload?: NativeUsage) {
  if (payload?.status !== 'SUCCESS' || payload.command?.name !== 'usage') return undefined;

  const raw = payload.command.data?.groups;
  const buckets = Array.isArray(raw) ? raw.flatMap((group) => Array.isArray(group?.buckets) ? group.buckets : []) : [];
  // The native command uses the same bucket IDs as the statusLine hook.
  const windows = Object.fromEntries(buckets
    .filter((bucket) => typeof bucket?.id === 'string' && Number.isFinite(bucket.remaining_fraction)
      && bucket.remaining_fraction >= 0 && bucket.remaining_fraction <= 1)
    .map((bucket) => [bucket.id, {
      remaining_fraction: bucket.remaining_fraction,
      reset_time: typeof bucket.reset_time === 'string' && Date.parse(bucket.reset_time) > 0 ? bucket.reset_time : undefined,
    }]));
  const quota = parseStatusLineQuota(windows);
  return quota ? quotaGroups(quota) : undefined;
}

function quotaGroups(quota: NonNullable<ReturnType<typeof parseStatusLineQuota>>) {
  return {
    ...(quota.gemini && { gemini: quota.gemini }),
    ...(quota.claude && { claude: quota.claude }),
  };
}

function rateLimitDelay(diagnostic: string): number | undefined {
  if (!/\b429\b|resource.exhausted|too many requests|rate.limit/i.test(diagnostic)) return undefined;

  const retryAfter = diagnostic.match(/retry-after\s*:\s*([^\r\n]+)/i)?.[1].trim();
  if (retryAfter && /^\d{1,12}$/.test(retryAfter)) return Number(retryAfter) * 1_000;
  if (retryAfter && Number.isFinite(Date.parse(retryAfter))) return Math.max(0, Date.parse(retryAfter) - Date.now());
  const retryDelay = diagnostic.match(/"retryDelay"\s*:\s*"(\d{1,12}(?:\.\d+)?)s"/)?.[1];
  return retryDelay ? Number(retryDelay) * 1_000 : DEFAULT_RATE_LIMIT_DELAY_MS;
}

function usageError(diagnostic: string, error: ExecFileException | null): string {
  if (/please sign in|not logged in|unauthenticated/i.test(diagnostic)) return 'AGY 需要登录后才能查询额度。';
  if (error?.code === 'ENOENT') return '找不到 AGY CLI，无法查询额度。';
  if (error?.killed) return 'AGY 额度查询超时。';
  return error ? 'AGY 额度查询失败。' : 'AGY 返回的响应缺少可识别的额度数据。';
}

function useLastKnownQuota(
  state: UsageQueries,
  email: string | undefined,
  error: string,
  queryState: NonNullable<AgyUsageStatus['state']>,
  retryAt?: string,
): AgyUsageStatus {
  const queriedAt = state.lastSuccess?.queriedAt;
  if (state.lastSuccess && queriedAt && Date.now() - Date.parse(queriedAt) < MAX_SNAPSHOT_AGE_MS) {
    return { ...state.lastSuccess, error, state: queryState, retryAt };
  }

  if (email) {
    // Read a single snapshot independently of the session's merged statusLine state.
    const store = new AgyQuotaStore();
    if (store.loadFromFile(undefined, Date.now(), MAX_SNAPSHOT_AGE_MS)) {
      const quota = store.getQuota(false);
      if (quota && typeof quota.email === 'string' && quota.email.trim().toLowerCase() === email) {
        const groups = quotaGroups(quota);
        if (Object.keys(groups).length || quota.models?.length) {
          return {
            source: 'statusline-hook', statusLineAt: new Date(quota.updatedAt).toISOString(),
            email, userTierName: quota.planTier, groups, models: quota.models ?? [], queriedAt, error,
            state: queryState, retryAt,
          };
        }
      }
    }
  }

  return { source: 'none', models: [], queriedAt, error, state: queryState, retryAt };
}

function rateLimitMessage(retryAt: number): string {
  return `AGY 额度查询受到限流，可于 ${new Date(retryAt).toISOString()} 后重试。`;
}

function runAgyUsageCommand(bin: string, flag: '--help' | '--json') {
  return new Promise<{ error: ExecFileException | null; stdout: string; stderr: string }>((resolve) => {
    execFile(bin, ['usage', flag], { encoding: 'utf8', timeout: 15_000, windowsHide: true },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
}

export async function fetchAgyUsage({ log }: { log?: (msg: string) => void } = {}): Promise<AgyUsageStatus> {
  const bin = resolveAgyBin();
  const home = os.homedir();
  const email = readAccountEmail(home);
  const scope = JSON.stringify([bin, home, email]);
  if (activeQueries?.scope !== scope) {
    const previous = queriesByScope.get(scope);
    // Keep the account's last completed query and retry window. Any in-flight
    // query from an earlier account selection may have used a different login.
    activeQueries = { scope, lastSuccess: previous?.lastSuccess, retryAt: previous?.retryAt };
    queriesByScope.set(scope, activeQueries);
  }
  const state = activeQueries;

  if (email && state.inFlight) return state.inFlight;
  if (state.retryAt !== undefined && Date.now() < state.retryAt) {
    return useLastKnownQuota(
      state, email, rateLimitMessage(state.retryAt), 'rate_limited', new Date(state.retryAt).toISOString(),
    );
  }

  const accountChanged = () => activeQueries !== state || readAccountEmail(home) !== email;
  const switchedAccount: AgyUsageStatus = {
    source: 'none', models: [], state: 'failed',
    error: '查询期间 AGY 账号发生变化，请重新查询。',
  };
  const query = (async (): Promise<AgyUsageStatus> => {
    // Older versions can treat a bare positional argument as a prompt.
    const help = await runAgyUsageCommand(bin, '--help');
    if (accountChanged()) return switchedAccount;
    if (help.error?.code === 'ENOENT' || help.error?.killed) {
      return useLastKnownQuota(state, email, usageError(help.stderr, help.error), 'failed');
    }
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.error || !/^Usage:\s+agy usage\b/m.test(helpText) || !/^\s+--json\b/m.test(helpText)) {
      return useLastKnownQuota(
        state, email, '当前 AGY CLI 版本不支持 agy usage --json，无法主动刷新额度。', 'unsupported',
      );
    }

    const { error, stdout, stderr } = await runAgyUsageCommand(bin, '--json');
    if (accountChanged()) return switchedAccount;

    let payload: NativeUsage | undefined;
    try { payload = JSON.parse(stdout); } catch { /* The CLI can report errors as plain text. */ }
    const groups = !error ? getQuotaGroups(payload) : undefined;
    const diagnostic = groups && Object.keys(groups).length ? stderr : `${stderr}\n${stdout}`;
    const retryDelay = rateLimitDelay(diagnostic);
    if (retryDelay !== undefined) {
      state.retryAt = Date.now() + retryDelay;
      return useLastKnownQuota(
        state, email, rateLimitMessage(state.retryAt), 'rate_limited', new Date(state.retryAt).toISOString(),
      );
    }
    if (!groups || Object.keys(groups).length === 0) {
      const reason = usageError(diagnostic, error);
      log?.(reason);
      return useLastKnownQuota(state, email, reason, 'failed');
    }

    const status: AgyUsageStatus = {
      source: 'agy-cli', models: [], groups, email,
      queriedAt: new Date(Date.now()).toISOString(), state: 'ok',
    };
    if (email) state.lastSuccess = status;
    return status;
  })().finally(() => {
    if (email) state.inFlight = undefined;
  });
  if (email) state.inFlight = query;
  return query;
}

function queryDetails(status: AgyUsageStatus): string[] {
  const details: string[] = [];
  if (status.error) {
    details.push(`刷新失败 · ${status.error}`);
    details.push(`上次成功查询 · ${status.queriedAt ?? '无记录'}`);
  } else if (status.queriedAt) {
    details.push(`查询时间 · ${status.queriedAt}`);
    details.push('AGY CLI 未提供上游快照时间或强制刷新选项。');
  }
  if (status.statusLineAt) details.push(`本地 statusLine 快照时间 · ${status.statusLineAt}`);
  return details;
}

/**
 * Format AgyUsageStatus into a Markdown report for Happy chat/app.
 */
export function formatAgyUsageMarkdown(status: AgyUsageStatus): string {
  const hasModels = status.models && status.models.length > 0;
  const hasGroups = status.groups && Object.keys(status.groups).length > 0;

  if (status.source === 'none' || (!hasModels && !hasGroups)) {
    return ['### ⚠️ Antigravity (agy) Quota Unavailable', ...queryDetails(status)].join('\n\n');
  }

  const lines: string[] = [];
  lines.push('### 📊 Antigravity (`agy`) 额度与用量');
  lines.push('');

  const details: string[] = [];
  if (status.accountName || status.email) {
    const acct = [status.accountName, status.email ? `(\`${status.email}\`)` : ''].filter(Boolean).join(' ');
    details.push(`- **账户**: ${acct}`);
  }
  if (status.userTierName || status.planName) {
    details.push(`- **套餐**: **${status.userTierName || status.planName}**`);
  }
  if (status.source === 'agy-cli') {
    details.push('- **数据源** · `agy usage --json`');
  } else if (status.source === 'statusline-hook') {
    details.push('- **数据源** · 本地 statusLine 快照');
  }
  details.push(...queryDetails(status).map((detail) => `- ${detail}`));
  if (status.availableCredits && status.availableCredits.length > 0) {
    const creditsStr = status.availableCredits.map((c) => c.creditType).join(', ');
    details.push(`- **可用额度/积分**: ${creditsStr}`);
  }
  if (details.length > 0) {
    lines.push(...details);
    lines.push('');
  }

  // 1. Grouped quota table (Gemini 5h & Weekly, Claude / GPT 5h & Weekly)
  if (hasGroups) {
    lines.push('#### ⏳ 滚动额度状态 (Rolling Quotas)');
    lines.push('');
    lines.push('| 模型分类 (Category) | 5 小时额度 (5h) | 每周额度 (Weekly) | 重置倒计时 (Reset In) |');
    lines.push('|:---|:---:|:---:|:---|');

    for (const [key, group] of Object.entries(status.groups!)) {
      const isClaude = key.toLowerCase().includes('claude') || group.name.toLowerCase().includes('claude');
      const icon = isClaude ? '🔮' : '⚡';

      const formatWin = (w?: AgyQuotaWindow) => {
        if (!w) return '-';
        if (typeof w.percentage === 'number') {
          const pct = w.percentage;
          return pct >= 80 ? `🟢 **${pct}%**` : pct >= 40 ? `🟡 **${pct}%**` : `🔴 **${pct}%**`;
        }
        if (typeof w.remainingFraction === 'number') {
          const pct = Math.round(w.remainingFraction * 100);
          return pct >= 80 ? `🟢 **${pct}%**` : pct >= 40 ? `🟡 **${pct}%**` : `🔴 **${pct}%**`;
        }
        return '未知';
      };

      const fiveHourStr = formatWin(group.fiveHour);
      const weeklyStr = formatWin(group.weekly);
      const resetPart: string[] = [];
      if (group.fiveHour?.resetsInFormatted) {
        resetPart.push(`5h: ↻ ${group.fiveHour.resetsInFormatted}`);
      }
      if (group.weekly?.resetsInFormatted) {
        resetPart.push(`Weekly: ↻ ${group.weekly.resetsInFormatted}`);
      }
      const resetStr = resetPart.length > 0 ? resetPart.join(' / ') : '-';

      lines.push(`| ${icon} **${group.name}** | ${fiveHourStr} | ${weeklyStr} | ${resetStr} |`);
    }
    lines.push('');
  }

  // 2. Per-model quota table (过滤掉内部开发/补全模型，只展示主要核心模型)
  if (hasModels) {
    const meaningfulModels = status.models.filter((m) => {
      const name = m.label.toLowerCase();
      if (name.startsWith('chat_') || name.startsWith('tab_')) return false;
      return true;
    });

    const displayModels = hasGroups ? meaningfulModels.slice(0, 6) : meaningfulModels;
    if (displayModels.length > 0) {
      lines.push('#### ⏳ 5 小时滚动额度 (5-Hour Rolling Quota)');
      lines.push('');
      lines.push('| 模型 (Model) | 剩余额度 | 已用比例 | 重置倒计时 (Reset In) |');
      lines.push('|:---|:---:|:---:|:---|');

      const sortedModels = [...displayModels].sort((a, b) => {
        const getScore = (m: ModelQuotaInfo) => {
          const name = m.label.toLowerCase();
          if (name.includes('3.8 flash')) return 1;
          if (name.includes('3.7 flash')) return 2;
          if (name.includes('sonnet')) return 3;
          if (name.includes('opus')) return 4;
          if (name.includes('3.1 pro')) return 5;
          if (name.includes('3.6 flash')) return 6;
          return 10;
        };
        return getScore(a) - getScore(b);
      });

      for (const m of sortedModels) {
        const icon = m.label.toLowerCase().includes('claude')
          ? '🔮'
          : m.label.toLowerCase().includes('pro')
          ? '🧠'
          : m.label.toLowerCase().includes('gpt')
          ? '🌐'
          : '⚡';

        let remStr = '未知';
        let usedStr = '未知';
        if (typeof m.remainingFraction === 'number') {
          const remPct = Math.round(m.remainingFraction * 100);
          remStr = remPct >= 80 ? `🟢 **${remPct}%**` : remPct >= 40 ? `🟡 **${remPct}%**` : `🔴 **${remPct}%**`;
          usedStr = `${100 - remPct}%`;
        }

        let resetStr = '-';
        if (m.resetsInFormatted) {
          resetStr = `↻ ${m.resetsInFormatted}`;
          if (m.resetTime) {
            try {
              const timePart = new Date(m.resetTime).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
              resetStr += ` (${timePart})`;
            } catch {
              // ignore
            }
          }
        }

        lines.push(`| ${icon} **${m.label}** | ${remStr} | ${usedStr} | ${resetStr} |`);
      }
      lines.push('');
    }
  }

  return lines.join('\n').trimEnd();
}

/**
 * Format AgyUsageStatus for CLI terminal display.
 */
export function formatAgyUsageTerminal(status: AgyUsageStatus): string {
  const hasModels = status.models && status.models.length > 0;
  const hasGroups = status.groups && Object.keys(status.groups).length > 0;

  if (status.source === 'none' || (!hasModels && !hasGroups)) {
    return chalk.yellow(['⚠️ Antigravity (agy) quota unavailable', ...queryDetails(status)].join('\n'));
  }

  const lines: string[] = [];
  lines.push(chalk.bold.cyan('📊 Antigravity (agy) Quota & Usage'));
  if (status.email) lines.push(chalk.dim(`Account: ${status.email}`));
  if (status.userTierName || status.planName) lines.push(chalk.dim(`Plan: ${status.userTierName || status.planName}`));
  const source = status.source === 'agy-cli' ? 'agy usage --json' : 'statusLine snapshot';
  lines.push(chalk.dim(`Source: ${source}`), ...queryDetails(status));
  lines.push('');

  if (hasGroups) {
    lines.push(chalk.bold('Rolling Window Quotas:'));
    for (const [, group] of Object.entries(status.groups!)) {
      lines.push(`  ${chalk.bold(group.name)}:`);
      if (group.fiveHour) {
        const pct = group.fiveHour.percentage ?? 0;
        const color = pct >= 80 ? chalk.green : pct >= 40 ? chalk.yellow : chalk.red;
        const reset = group.fiveHour.resetsInFormatted ? chalk.dim(`(resets in ${group.fiveHour.resetsInFormatted})`) : '';
        lines.push(`    5-Hour Window:  ${color(`${pct}% remaining`.padEnd(16))} ${reset}`);
      }
      if (group.weekly) {
        const pct = group.weekly.percentage ?? 0;
        const color = pct >= 80 ? chalk.green : pct >= 40 ? chalk.yellow : chalk.red;
        const reset = group.weekly.resetsInFormatted ? chalk.dim(`(resets in ${group.weekly.resetsInFormatted})`) : '';
        lines.push(`    Weekly Window:  ${color(`${pct}% remaining`.padEnd(16))} ${reset}`);
      }
    }
  } else if (hasModels) {
    lines.push(chalk.bold('5-Hour Window Model Quotas:'));
    for (const m of status.models) {
      const remPct = typeof m.remainingFraction === 'number' ? Math.round(m.remainingFraction * 100) : 0;
      const color = remPct >= 80 ? chalk.green : remPct >= 40 ? chalk.yellow : chalk.red;
      const reset = m.resetsInFormatted ? chalk.dim(`(resets in ${m.resetsInFormatted})`) : '';
      lines.push(`  ${m.label.padEnd(32)} ${color(`${remPct}% remaining`.padEnd(16))} ${reset}`);
    }
  }

  return lines.join('\n');
}
