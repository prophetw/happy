/**
 * Agy (Antigravity CLI) Constants
 *
 * Centralized constants for the agy integration: the binary name, Happy's
 * logical model choices, their agy display-name mapping, defaults, and the
 * print-mode timeout. agy is a plain-text streaming CLI, so there are no
 * env-var-based API keys or MCP wiring like the Gemini ACP integration.
 */

import os from 'node:os';
import { join } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { execSync } from 'node:child_process';

/** Default command name for the agy binary (looked up on PATH). */
export const AGY_BIN = 'agy';

/**
 * Find the installed agy executable.
 *
 * agy installs to `~/.local/bin`, which is frequently absent from a daemon's
 * PATH (launchd, or `happy daemon start` from a non-login shell), so spawning
 * the bare name fails with ENOENT even though agy is installed. Resolution order:
 *   1. `HAPPY_AGY_PATH` env override — an explicit absolute path to the binary.
 *   2. `agy` already resolvable on PATH (then spawn the bare name).
 *   3. `~/.local/bin/agy` — the Antigravity CLI installer's default location.
 *
 */
export function findAgyBin(): string | undefined {
  const override = process.env.HAPPY_AGY_PATH;
  if (override && existsSync(override)) {
    return override;
  }

  if (process.platform === 'win32') {
    const dirs = [
      ...((process.env.PATH || process.env.Path || '').split(';').map(d => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)),
      join(os.homedir(), '.local', 'bin'),
      ...(process.env.APPDATA ? [join(process.env.APPDATA, 'npm')] : []),
      ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Programs', 'antigravity-cli')] : []),
    ];
    for (const dir of dirs) {
      for (const ext of ['.exe', '.cmd', '.bat', '']) {
        const candidate = join(dir, `${AGY_BIN}${ext}`);
        try {
          if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
        } catch { /* continue */ }
      }
    }
    return undefined;
  }

  // Already on PATH? Then the bare name is enough (and respects PATH ordering).
  try {
    execSync(`command -v ${AGY_BIN}`, { stdio: 'ignore', windowsHide: true });
    return AGY_BIN;
  } catch {
    // not on PATH — fall through to the known install location
  }

  const localBin = join(os.homedir(), '.local', 'bin', AGY_BIN);
  if (existsSync(localBin)) {
    return localBin;
  }

  return undefined;
}

/**
 * Resolve the agy executable to a spawnable command.
 *
 * Falls back to the bare command name when nothing matches, so the caller still
 * spawns and surfaces a clear ENOENT instead of silently doing nothing.
 */
export function resolveAgyBin(): string {
  return findAgyBin() ?? AGY_BIN;
}

/**
 * Logical model names shown in Happy. Gemini thinking variants are one model
 * here and are resolved from the independent effort selection below.
 */
export const AGY_MODELS = [
  'Gemini 3.8 Flash',
  'Claude Sonnet 4.6 (Thinking)',
  'Claude Opus 4.6 (Thinking)',
  'GPT-OSS 120B (Medium)',
] as const;

export const AGY_GEMINI_3_8_FLASH_MODEL = 'Gemini 3.8 Flash';
export const AGY_EFFORTS = ['low', 'medium', 'high'] as const;
export type AgyEffort = typeof AGY_EFFORTS[number];

/**
 * Default agy model. A Gemini model on purpose: this backend exists as a fallback
 * for when Claude Code is rate-limited, so we should not default onto a Claude model.
 */
export const DEFAULT_AGY_MODEL = AGY_GEMINI_3_8_FLASH_MODEL;
export const DEFAULT_AGY_EFFORT: AgyEffort = 'medium';

export function normalizeAgyEffort(effort: string | null | undefined): AgyEffort {
  return AGY_EFFORTS.includes(effort as AgyEffort)
    ? effort as AgyEffort
    : DEFAULT_AGY_EFFORT;
}

/**
 * Resolve Happy's model + effort picks to the exact display name accepted by
 * `agy --model`. Non-Gemini choices and saved legacy display names pass through.
 */
export function resolveAgyModelName(
  model: string,
  effort: string | null | undefined,
): string {
  if (model !== AGY_GEMINI_3_8_FLASH_MODEL) {
    return model;
  }
  const resolvedEffort = normalizeAgyEffort(effort);
  const effortLabel = resolvedEffort[0].toUpperCase() + resolvedEffort.slice(1);
  return `${AGY_GEMINI_3_8_FLASH_MODEL} (${effortLabel})`;
}

/** Timeout passed to `agy --print-timeout` for a single print turn. */
export const AGY_PRINT_TIMEOUT = '10m';

/**
 * Path to agy's per-workspace conversation cache. agy records the most recent
 * conversation id for each cwd here; print mode does not echo the id, so this is
 * how we recover it for `--conversation`-based resume.
 */
export const AGY_CONVERSATIONS_CACHE = join(
  os.homedir(),
  '.gemini',
  'antigravity-cli',
  'cache',
  'last_conversations.json',
);
