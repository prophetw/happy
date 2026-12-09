/**
 * agy Entry Point — Engine Dispatcher
 *
 * `happy agy` always lands here. The selected engine (see ./engine.ts)
 * decides which session loop runs:
 *
 *   legacy      → src/agy: per-turn `agy --print` processes. Spawn
 *                 overrides (--model/--permission-mode/--resume) do not
 *                 exist there and are reported, not applied.
 *   stream-json → this directory's persistent NDJSON engine (default).
 *                 Without an explicit engine selection the backend
 *                 factory still auto-detects: a configured Gemini API key
 *                 upgrades the session to the Python SDK bridge.
 *   sdk         → the Python SDK bridge, forced.
 */

import { logger } from '@/ui/logger';
import { readSettings } from '@/persistence';
import { runAgy as runLegacyAgy } from '@/agy/runAgy';
import { parseAgyEngine, resolveAgyEngine } from './engine';
import { runStreamJsonAgy, type RunStreamJsonAgyOptions } from './runStreamJsonAgy';

export type RunAgyOptions = RunStreamJsonAgyOptions;

export async function runAgy(opts: RunAgyOptions): Promise<void> {
  const settings = await readSettings();
  const envValue = process.env.HAPPY_AGY_ENGINE;
  const explicitEngine = parseAgyEngine(opts.engine);
  // A bare --resume has always meant a stream-json conversation. Ambient
  // settings only select the protocol for new sessions.
  const engine = opts.resumeConversationId
    ? explicitEngine ?? 'stream-json'
    : resolveAgyEngine(opts.engine, envValue, settings.agyEngine);
  if (engine === 'acp') {
    if (process.env.HAPPY_RECONNECT_SESSION_ID && !opts.resumeConversationId) {
      throw new Error('The saved AGY ACP session has no native session ID.');
    }
    return runStreamJsonAgy({ ...opts, forceEngine: 'acp' });
  }

  if (engine === 'legacy') {
    if (opts.resumeConversationId) throw new Error('The AGY legacy engine cannot resume a saved conversation.');
    if (process.env.HAPPY_TASK_WAKE_AFTER_SEQ !== undefined) throw new Error('AGY legacy mode cannot wake a saved streaming session.');
    const ignored = [
      opts.model ? '--model' : null,
      opts.effort ? '--effort' : null,
      opts.permissionMode ? '--permission-mode' : null,
      opts.resumeConversationId ? '--resume' : null,
      opts.dangerouslySkipPermissions ? '--dangerously-skip-permissions' : null,
    ].filter(Boolean);
    if (ignored.length > 0) {
      logger.warn(`agy legacy engine ignores spawn override(s): ${ignored.join(', ')}`);
    }
    return runLegacyAgy({
      credentials: opts.credentials,
      startedBy: opts.startedBy,
      verbose: opts.verbose,
    });
  }

  // An explicit 'stream-json' selection (any level) pins the CLI engine;
  // the bare default leaves forceEngine unset so the factory can
  // auto-detect the SDK bridge when an API key is configured. 'sdk'
  // always forces the bridge.
  const hasSelection = Boolean(
    parseAgyEngine(opts.engine) ?? parseAgyEngine(envValue) ?? parseAgyEngine(settings.agyEngine),
  );
  const forceEngine = engine === 'sdk' ? 'sdk' : hasSelection || opts.resumeConversationId ? 'cli' : opts.forceEngine;
  return runStreamJsonAgy({ ...opts, forceEngine });
}
