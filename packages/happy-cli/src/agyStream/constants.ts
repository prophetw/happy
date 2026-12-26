/** AGY binary discovery and model catalog defaults. */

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
    execSync(`command -v ${AGY_BIN}`, { stdio: 'ignore', windowsHide: true, timeout: 5000 });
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
 * Model display names accepted by `agy --model`, as printed by `agy models`.
 * agy expects the full display string, not a slug.
 * Older models (Gemini 3.1, 3.5, 3.6) are retired to keep the selection clean.
 */
export const AGY_MODELS = [
  'Gemini 3.8 Flash (High)',
  'Gemini 3.8 Flash (Medium)',
  'Gemini 3.8 Flash (Low)',
  'Gemini 3.7 Flash (High)',
  'Gemini 3.7 Flash (Medium)',
  'Gemini 3.7 Flash (Low)',
  'Claude Sonnet 4.6 (Thinking)',
  'Claude Opus 4.6 (Thinking)',
  'GPT-OSS 120B (Medium)',
] as const;

/**
 * Retired agy models that are filtered from discovery and pickers to keep menus concise.
 */
export const RETIRED_AGY_MODELS: ReadonlySet<string> = new Set([
  'Gemini 3.6 Flash (High)',
  'Gemini 3.6 Flash (Medium)',
  'Gemini 3.6 Flash (Low)',
  'Gemini 3.5 Flash (High)',
  'Gemini 3.5 Flash (Medium)',
  'Gemini 3.5 Flash (Low)',
  'Gemini 3.1 Pro (High)',
  'Gemini 3.1 Pro (Low)',
]);

export function isRetiredAgyModel(name: string): boolean {
  if (RETIRED_AGY_MODELS.has(name)) return true;
  return /gemini\s*3\.[156]/i.test(name) || /gemini-3\.[156]/i.test(name);
}

export const AGY_EFFORTS = ['low', 'medium', 'high'] as const;
