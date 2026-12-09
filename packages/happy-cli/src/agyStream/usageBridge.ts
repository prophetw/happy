/**
 * Agy Usage & Rate Limits Bridge
 *
 * Connects Antigravity (agy) live stream-json token counts and statusLine
 * quota metrics into the standard Happy Session Protocol:
 *
 * 1. Live context token usage -> SessionEnvelope with { t: 'service', text: '' }, { usage: SessionUsage }
 *    surfaced in the iOS/desktop app's input bar context gauge.
 * 2. Plan rate limits (5h & 7d windows) -> Session agentState.usageLimits
 *    surfaced as usage chips (5h / 7d) and popups.
 */

import { createEnvelope, type SessionEnvelope, type SessionUsage } from '@slopus/happy-wire';
import type { UsageLimits, UsageLimitsRefresh, UsageLimitWindow, UsageLimitWindowStatus } from '@/api/types';
import type { AgyStatusLineQuota, AgyContextWindowInfo, AgyUsageStatus } from './statusLine';

/**
 * Returns the estimated or standard context window size for a given agy model.
 */
export function resolveAgyModelContextWindow(modelName?: string): number {
  if (!modelName) {
    return 1_000_000; // Default to Gemini 3.8/3.7 Flash 1M context
  }
  const lower = modelName.toLowerCase();
  if (lower.includes('claude')) {
    return 200_000;
  }
  if (lower.includes('gpt') || lower.includes('oss')) {
    return 128_000;
  }
  if (lower.includes('gemini')) {
    return 1_000_000;
  }
  return 1_000_000;
}

export function pickTokenCount(message: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = message[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.trunc(value);
    }
  }
  return undefined;
}

/**
 * Converts request usage into a context snapshot. Session summaries reuse the
 * latest context counts: cumulative consumption is not current context size.
 */
export function buildAgyUsageEnvelope(
  message: Record<string, unknown>,
  currentModel?: string,
  currentUsage?: SessionUsage,
): SessionEnvelope | null {
  if (message.agy_usage_scope === 'session') {
    return currentUsage ? createEnvelope('agent', { t: 'service', text: '' }, { usage: { ...currentUsage } }) : null;
  }

  const input = pickTokenCount(message, [
    'input_tokens',
    'inputTokens',
    'prompt_tokens',
    'promptTokens',
    'prompt_token_count',
    'total_input_tokens',
  ]);
  const output = pickTokenCount(message, [
    'output_tokens',
    'outputTokens',
    'completion_tokens',
    'completionTokens',
    'candidates_token_count',
    'total_output_tokens',
  ]);
  const cacheRead = pickTokenCount(message, [
    'cache_read_tokens',
    'cacheReadTokens',
    'cache_read_input_tokens',
    'cacheReadInputTokens',
    'cached_content_token_count',
    'cachedContentTokenCount',
    'cached_input_tokens',
  ]);
  const cacheCreation = pickTokenCount(message, [
    'cache_creation_tokens',
    'cacheCreationTokens',
    'cache_creation_input_tokens',
    'cacheCreationInputTokens',
  ]);
  const total = pickTokenCount(message, [
    'total_tokens',
    'totalTokens',
    'total_token_count',
    'tokensUsed',
    'usedTokens',
  ]);
  const explicitWindow = pickTokenCount(message, [
    'context_window',
    'contextWindow',
    'context_window_size',
    'contextWindowSize',
    'model_context_window',
    'modelContextWindow',
    'max_tokens',
  ]);

  // `total_tokens` alone is a session/billing aggregate, not a request-sized
  // context snapshot. Without at least one request-scoped count there is no
  // honest numerator for the gauge.
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheCreation === undefined
  ) {
    return null;
  }

  const outputTokens = output ?? 0;
  const cacheCreationTokens = cacheCreation ?? 0;
  const cacheReadTokens = cacheRead ?? 0;
  const inputTokensIncludeCache =
    input !== undefined && total !== undefined && total === input + outputTokens;
  const fallbackInputTokens =
    input ?? Math.max(0, (total ?? 0) - outputTokens - cacheCreationTokens - cacheReadTokens);
  const inputTokens =
    inputTokensIncludeCache && input !== undefined
      ? Math.max(0, input - cacheCreationTokens - cacheReadTokens)
      : fallbackInputTokens;

  const contextWindow = explicitWindow ?? resolveAgyModelContextWindow(currentModel);

  const usage: SessionUsage = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(cacheCreationTokens > 0 ? { cache_creation_input_tokens: cacheCreationTokens } : {}),
    ...(cacheReadTokens > 0 ? { cache_read_input_tokens: cacheReadTokens } : {}),
    ...(contextWindow > 0 ? { context_window: contextWindow } : {}),
  };

  return createEnvelope('agent', { t: 'service', text: '' }, { usage });
}

/**
 * Builds a usage-only SessionEnvelope directly from AgyContextWindowInfo (from statusLine).
 * Requires the contextWindow's conversationId/sessionId to match the active conversation ID
 * to prevent leaking stale context window metrics from older sessions into new sessions.
 */
export function buildUsageEnvelopeFromContextWindow(
  contextWindow: AgyContextWindowInfo,
  currentModel?: string,
  currentConversationId?: string,
): SessionEnvelope | null {
  const targetId = contextWindow.conversationId || contextWindow.sessionId;
  if (!currentConversationId || !targetId || targetId !== currentConversationId) {
    // Global statusline files can belong to a different session. Only accept
    // context metrics that can be attributed to the active conversation.
    return null;
  }

  const currentUsage = contextWindow.currentUsage;
  const contextWindowSize =
    contextWindow.contextWindowSize ?? resolveAgyModelContextWindow(currentModel);
  // Current occupancy only. `totalInputTokens` is cumulative consumption across
  // the conversation (it keeps growing after compaction), so using it as the
  // numerator would show a session that has billed 2M tokens as 200% of a 1M
  // window. Without a per-request snapshot or agy's own used percentage, the
  // honest state is "unknown" and the composer omits the gauge.
  const usedPercentage = typeof contextWindow.usedPercentage === 'number'
    ? contextWindow.usedPercentage
    : typeof contextWindow.remainingPercentage === 'number'
      ? 100 - contextWindow.remainingPercentage
      : undefined;
  const inputTokens = currentUsage?.inputTokens
    ?? (contextWindowSize > 0 && typeof usedPercentage === 'number' && Number.isFinite(usedPercentage) && usedPercentage >= 0
      ? Math.round(contextWindowSize * usedPercentage / 100)
      : undefined);
  if (inputTokens === undefined || contextWindowSize <= 0) {
    return null;
  }

  const usage: SessionUsage = {
    input_tokens: inputTokens,
    // Output is a billing statistic here; it is not part of the context
    // occupancy denominator. Current request output wins when reported.
    output_tokens: currentUsage?.inputTokens !== undefined
      ? currentUsage.outputTokens ?? 0
      : contextWindow.totalOutputTokens ?? 0,
    ...(currentUsage?.cacheReadInputTokens
      ? { cache_read_input_tokens: currentUsage.cacheReadInputTokens }
      : {}),
    ...(currentUsage?.cacheCreationInputTokens
      ? { cache_creation_input_tokens: currentUsage.cacheCreationInputTokens }
      : {}),
    context_window: contextWindowSize,
  };

  return createEnvelope('agent', { t: 'service', text: '' }, { usage });
}

function synthesizeWindowStatus(utilization: number | null | undefined): UsageLimitWindowStatus {
  if (typeof utilization !== 'number' || !Number.isFinite(utilization)) return 'allowed';
  if (utilization >= 100) return 'rejected';
  if (utilization >= 90) return 'allowed_warning';
  return 'allowed';
}

/** agy reports the Unix epoch for windows without a scheduled reset. */
function usableResetMs(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed >= Date.UTC(2000, 0, 1) ? parsed : null;
}

/**
 * Converts the outcome of one native quota query into the metadata the app
 * shows beside the cached windows. `queriedAt` is the last successful query,
 * so a failure keeps pointing at the old value instead of implying freshness.
 */
export function buildAgyUsageLimitsRefresh(
  status: AgyUsageStatus,
  attemptedAt = Date.now(),
): UsageLimitsRefresh {
  return {
    state: status.state ?? (status.error ? 'failed' : 'ok'),
    lastSuccessAt: status.queriedAt ? Date.parse(status.queriedAt) : null,
    attemptedAt,
    retryAt: status.retryAt ? Date.parse(status.retryAt) : null,
  };
}

/**
 * Translates AgyStatusLineQuota into the Happy AgentState.usageLimits format
 * for mobile rate-limit display.
 */
export function buildAgyUsageLimits(
  quota: AgyStatusLineQuota | null,
  currentModel?: string,
  now = Date.now(),
  refresh?: UsageLimitsRefresh,
): UsageLimits | null {
  if (!quota) return null;

  const isThirdParty = /claude|gpt|oss/i.test(currentModel || '');
  // Prioritize the relevant channel based on active model, falling back to the other
  const activeGroup = isThirdParty
    ? (quota.claude ?? quota.gemini)
    : (quota.gemini ?? quota.claude);

  if (!activeGroup) {
    return null;
  }

  const windows: UsageLimitWindow[] = [];

  // 1. 5-hour window
  const fiveHour = activeGroup.fiveHour;
  if (fiveHour && (fiveHour.usedPercentage != null || fiveHour.percentage != null)) {
    const utilization =
      fiveHour.usedPercentage ??
      (fiveHour.percentage != null ? Math.max(0, 100 - fiveHour.percentage) : null);

    let resetsAt: number | null = null;
    if (fiveHour.resetTime) {
      const parsed = usableResetMs(fiveHour.resetTime);
      if (parsed !== null) resetsAt = parsed;
    }
    if (resetsAt === null && typeof fiveHour.resetsInMinutes === 'number') {
      resetsAt = now + fiveHour.resetsInMinutes * 60_000;
    } else if (resetsAt === null && typeof fiveHour.resetInSeconds === 'number') {
      resetsAt = now + fiveHour.resetInSeconds * 1_000;
    }

    windows.push({
      id: 'five_hour',
      label: '5h',
      status: synthesizeWindowStatus(utilization),
      utilization,
      resetsAt,
    });
  }

  // 2. 7-day (weekly) window
  const weekly = activeGroup.weekly;
  if (weekly && (weekly.usedPercentage != null || weekly.percentage != null)) {
    const utilization =
      weekly.usedPercentage ??
      (weekly.percentage != null ? Math.max(0, 100 - weekly.percentage) : null);

    let resetsAt: number | null = null;
    if (weekly.resetTime) {
      const parsed = usableResetMs(weekly.resetTime);
      if (parsed !== null) resetsAt = parsed;
    }
    if (resetsAt === null && typeof weekly.resetsInMinutes === 'number') {
      resetsAt = now + weekly.resetsInMinutes * 60_000;
    } else if (resetsAt === null && typeof weekly.resetInSeconds === 'number') {
      resetsAt = now + weekly.resetInSeconds * 1_000;
    }

    windows.push({
      id: 'seven_day',
      label: '7d',
      status: synthesizeWindowStatus(utilization),
      utilization,
      resetsAt,
    });
  }

  if (windows.length === 0) {
    return null;
  }

  return {
    capturedAt: quota.updatedAt || now,
    windows,
    ...(refresh ? { refresh } : {}),
  };
}
