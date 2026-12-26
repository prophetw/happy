/**
 * agy Entry Point — Engine Dispatcher
 *
 * `happy agy` always lands here. The selected engine (see ./engine.ts)
 * decides which session loop runs:
 *
 *   legacy      → src/agy: per-turn `agy --print` processes. Spawn
 *                 overrides (--model/--permission-mode/--resume) do not
 *                 exist there and are reported, not applied.
 *   acp         → native ACP for supported fresh approval-mode sessions.
 *   stream-json → this directory's persistent NDJSON engine and historic resume.
 *   sdk         → the Python SDK bridge, forced.
 */

import { logger } from '@/ui/logger';
import { readSettings } from '@/persistence';
import { isAutomationExecution } from '@/utils/createSessionMetadata';
import { runAgy as runLegacyAgy } from '@/agy/runAgy';
import { defaultAgyLaunchEngine, parseAgyEngine, resolveAgyEngine } from './engine';
import { shouldUseSdkEngine } from './createAgyBackend';
import { agyStreamJsonPermissionError, bypassesAgyApprovals, unsupportedAgyPermission } from './permissionModes';
import { runStreamJsonAgy, type RunStreamJsonAgyOptions } from './runStreamJsonAgy';

export type RunAgyOptions = RunStreamJsonAgyOptions;

export async function runAgy(opts: RunAgyOptions): Promise<void> {
  const permissionError = unsupportedAgyPermission(opts.permissionMode);
  if (permissionError) throw new Error(permissionError);
  if (process.env.HAPPY_TASK_RESTRICTION) throw new Error('AGY cannot enforce Happy task restrictions.');
  const settings = await readSettings();
  const explicitEngine = parseAgyEngine(opts.engine);
  const envValue = process.env.HAPPY_AGY_ENGINE;
  const configuredEngine = explicitEngine ?? parseAgyEngine(envValue) ?? parseAgyEngine(settings.agyEngine);
  const permissionMode = opts.permissionMode ?? (opts.dangerouslySkipPermissions ? 'bypassPermissions' : 'default');
  // A bare --resume has always meant a stream-json conversation. Ambient
  // settings only select the protocol for new sessions.
  let engine = opts.resumeConversationId ? explicitEngine ?? 'stream-json' : resolveAgyEngine(opts.engine, envValue, settings.agyEngine);
  const cwd = process.cwd();
  const isFresh = !opts.resumeConversationId && !process.env.HAPPY_RECONNECT_SESSION_ID;
  if (isFresh && !configuredEngine && !opts.forceEngine
      && await defaultAgyLaunchEngine(cwd, configuredEngine, permissionMode, isAutomationExecution()) === 'acp') engine = 'acp';
  if (engine === 'acp') {
    if (process.env.HAPPY_RECONNECT_SESSION_ID && !opts.resumeConversationId && process.env.HAPPY_WAKE_FRESH_CONTEXT !== '1') {
      throw new Error('The saved AGY ACP session has no native session ID.');
    }
    if (opts.resumeConversationId && !opts.permissionMode) {
      throw new Error('AGY ACP resume requires the saved permission mode. Use happy resume, or pass --permission-mode with the original mode.');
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
  const forceEngine = engine === 'sdk' ? 'sdk' : configuredEngine || opts.resumeConversationId ? 'cli' : opts.forceEngine;
  if (isFresh && forceEngine !== 'acp' && !bypassesAgyApprovals(permissionMode)
      && !shouldUseSdkEngine({ cwd, permissionMode, forceEngine })) {
    throw new Error(agyStreamJsonPermissionError);
  }
  return runStreamJsonAgy({ ...opts, forceEngine });
}
