/**
 * Agy Model Discovery
 *
 * Dynamically queries `agy models` to discover available models supported by the
 * local Antigravity CLI installation, and transforms them into Happy Session metadata
 * models format:
 *   [
 *     { code: 'Gemini 3.8 Flash (High)', value: 'Gemini 3.8 Flash (High)', description: null },
 *     ...
 *   ]
 *
 * If `agy models` fails or is unavailable, falls back to the static AGY_MODELS list.
 */

import { execFile } from 'node:child_process';
import { AGY_MODELS, isRetiredAgyModel, resolveAgyBin } from './constants';

export { isRetiredAgyModel } from './constants';

export interface DiscoveredModel {
  code: string;
  value: string;
  slug?: string;
  description?: string | null;
}

/**
 * Parse output from `agy models`.
 * Handles tab-separated (`<slug>\t<Display Name>`) and space-aligned formats,
 * strips ANSI escape codes and spinner text, and ignores headers/help text.
 */
export function parseAgyModelsOutput(output: string): DiscoveredModel[] {
  if (!output || typeof output !== 'string') {
    return [];
  }

  // Strip ANSI escape codes
  const cleaned = output.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
  const lines = cleaned.split('\n');
  const models: DiscoveredModel[] = [];
  const seenCodes = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // Some CLI versions print a login failure instead of a model directory.
    if (/^error:/i.test(line)) return [];

    // Skip spinner / loading / header / help lines
    if (
      line.startsWith('Fetching') ||
      line.startsWith('Available') ||
      line.startsWith('Usage:') ||
      line.startsWith('Flags:') ||
      /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line)
    ) {
      continue;
    }

    // Try splitting by tab first
    if (line.includes('\t')) {
      const parts = line.split('\t').map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        const slug = parts[0];
        const displayName = parts[1];
        if (!isRetiredAgyModel(displayName) && !isRetiredAgyModel(slug)) {
          if (!seenCodes.has(displayName)) {
            seenCodes.add(displayName);
            models.push({
              code: displayName,
              value: displayName,
              slug,
              description: null,
            });
          }
        }
        continue;
      } else if (parts.length === 1) {
        const name = parts[0];
        if (!isRetiredAgyModel(name) && !seenCodes.has(name)) {
          seenCodes.add(name);
          models.push({
            code: name,
            value: name,
            description: null,
          });
        }
        continue;
      }
    }

    // Try splitting by 2 or more spaces (column alignment)
    const multiSpaceMatch = line.match(/^(\S+)\s{2,}(.+)$/);
    if (multiSpaceMatch) {
      const slug = multiSpaceMatch[1].trim();
      const displayName = multiSpaceMatch[2].trim();
      if (!isRetiredAgyModel(displayName) && !isRetiredAgyModel(slug)) {
        if (!seenCodes.has(displayName)) {
          seenCodes.add(displayName);
          models.push({
            code: displayName,
            value: displayName,
            slug,
            description: null,
          });
        }
      }
      continue;
    }

    // Fallback: single line display name
    if (!isRetiredAgyModel(line) && !seenCodes.has(line)) {
      seenCodes.add(line);
      models.push({
        code: line,
        value: line,
        description: null,
      });
    }
  }

  return models;
}

/**
 * Generate a canonical slug for a model display name.
 * e.g. "Gemini 3.8 Flash (High)" -> "gemini-3.8-flash-high"
 */
export function slugifyModelName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[()]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-');
}

/**
 * Returns the fallback static model list formatted as DiscoveredModel items.
 */
export function getStaticAgyModels(): DiscoveredModel[] {
  return AGY_MODELS.map((name) => ({
    code: name,
    value: name,
    slug: slugifyModelName(name),
    description: null,
  }));
}

export type ExecFileFn = typeof execFile;

export interface DiscoverAgyModelsOptions {
  bin?: string;
  timeoutMs?: number;
  log?: (msg: string) => void;
  execFileFn?: ExecFileFn;
  /** Machine catalogs must never advertise static models after a failed live discovery. */
  fallback?: 'static' | 'none';
}

/**
 * Discover models by running `agy models`.
 * Falls back to static AGY_MODELS on error, timeout, or empty output.
 */
export async function discoverAgyModels(
  opts: DiscoverAgyModelsOptions = {},
): Promise<DiscoveredModel[]> {
  const bin = opts.bin ?? resolveAgyBin();
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const log = opts.log ?? (() => {});
  const execFileFn = opts.execFileFn ?? execFile;
  const fallback = () => opts.fallback === 'none' ? [] : getStaticAgyModels();

  return new Promise<DiscoveredModel[]>((resolve) => {
    try {
      const useWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin) && !opts.execFileFn;
      const targetCmd = useWinCmd ? (process.env.ComSpec || 'cmd.exe') : bin;
      const targetArgs = useWinCmd ? ['/d', '/s', '/c', bin, 'models'] : ['models'];
      execFileFn(
        targetCmd,
        targetArgs,
        {
          timeout: timeoutMs,
          encoding: 'utf8',
          windowsHide: true,
        },
        (error, stdout) => {
          if (error) {
            log(`Failed to discover agy models dynamically (${error.message}); falling back to static list`);
            resolve(fallback());
            return;
          }

          const parsed = parseAgyModelsOutput(stdout);
          if (parsed.length > 0) {
            log(`Discovered ${parsed.length} agy models dynamically`);
            resolve(parsed);
          } else {
            log('No models parsed from `agy models`; falling back to static list');
            resolve(fallback());
          }
        },
      );
    } catch (err) {
      log(`Error running agy models: ${err instanceof Error ? err.message : String(err)}`);
      resolve(fallback());
    }
  });
}
