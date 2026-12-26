/**
 * agy Engine Selection
 *
 * Backend choices (see docs/features/agy-engines.md):
 *   - stream-json: persistent single-process engine driving agy's
 *     `--input-format stream-json` NDJSON protocol (compatibility path).
 *   - legacy: the original per-turn `agy --print` backend (src/agy).
 *   - acp: native Antigravity ACP. The dispatcher can select it for verified fresh launches.
 *   - sdk: optional Python SDK bridge engine (requires the
 *     google-antigravity package; only when an API key is configured).
 *
 * Resolution order: explicit CLI flag > HAPPY_AGY_ENGINE env >
 * settings.json agyEngine > compatibility fallback ('stream-json'). Invalid values fall
 * through to the next level. 'cli' is accepted as an alias for
 * 'stream-json' for compatibility with the original HAPPY_AGY_ENGINE
 * vocabulary (sdk|cli).
 */

export type AgyEngine = 'legacy' | 'stream-json' | 'sdk' | 'acp';

export const DEFAULT_AGY_ENGINE: AgyEngine = 'stream-json';

/** The daemon catalog and the corresponding fresh execution must agree. */
export async function defaultAgyLaunchEngine(cwd: string, configured: AgyEngine | null, permissionMode: import('@/api/types').PermissionMode, automation = false): Promise<AgyEngine> {
  if (configured) return configured;
  const { shouldUseSdkEngine } = await import('./createAgyBackend');
  if (shouldUseSdkEngine({ cwd, permissionMode })) return 'sdk';
  const { supportsDefaultAgyAcp } = await import('./AgyAcpBackend');
  return await supportsDefaultAgyAcp(cwd, automation) ? 'acp' : 'stream-json';
}

export function parseAgyEngine(value: string | undefined | null): AgyEngine | null {
  if (!value) {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'legacy') {
    return 'legacy';
  }
  if (normalized === 'stream-json' || normalized === 'cli') {
    return 'stream-json';
  }
  if (normalized === 'sdk' || normalized === 'acp') {
    return normalized;
  }
  return null;
}

/**
 * Resolve which agy engine to run. Later arguments override earlier ones:
 * an invalid explicit value falls through to the environment, then to the
 * settings file, then to the default.
 */
export function resolveAgyEngine(
  explicit?: string,
  envValue?: string,
  settingsValue?: string,
): AgyEngine {
  return (
    parseAgyEngine(explicit) ??
    parseAgyEngine(envValue) ??
    parseAgyEngine(settingsValue) ??
    DEFAULT_AGY_ENGINE
  );
}


/** Identify the protocol saved with a Happy session; ambient launch settings are unrelated. */
export function savedAgyEngine(metadata: { agyEngine?: Exclude<AgyEngine, 'legacy'>; agyAcpSessionId?: string }): Exclude<AgyEngine, 'legacy'> {
  return metadata.agyAcpSessionId ? 'acp' : metadata.agyEngine ?? 'stream-json';
}
