import type { SpawnSessionOptions } from '@/modules/common/registerCommonHandlers';

const CLAUDE_EFFORT_LEVELS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * Effort for a resumed Claude turn. A saved explicit session pick wins, then
 * the latest effort the executor reported, then the task's original launch
 * option. Invalid values are ignored so a stale wire value cannot make the
 * Claude CLI exit on its `--effort` enum.
 */
export function resolveClaudeResumeEffort(
    metadata: { effortLevel?: string | null; currentThoughtLevelCode?: string | null },
    taskEffort?: string | null,
): string | undefined {
    const valid = (value: string | null | undefined): string | undefined => (
        value && CLAUDE_EFFORT_LEVELS.has(value) ? value : undefined
    );
    return valid(metadata.effortLevel)
        ?? valid(metadata.currentThoughtLevelCode)
        ?? valid(taskEffort);
}

export function shouldForwardDaemonPermissionMode(
  agent: string,
  permissionMode: string | undefined,
): permissionMode is string {
  if (!permissionMode) return false;

  // Claude's "default" means no harness override. Codex's "default" is a
  // concrete ask-first execution policy and differs from its ambient "auto".
  // CodeBuddy also treats default as an explicit ask-first mode, including on resume.
  return permissionMode !== 'default' || agent === 'codex' || agent === 'codebuddy';
}

export function appendDaemonSpawnModeArgs(
  args: string[],
  options: SpawnSessionOptions,
  agent: string,
): void {
  if (agent !== 'claude' && agent !== 'codex' && agent !== 'agy' && agent !== 'codebuddy') return;

  // For claude/agy, 'default' is the app's ambient "no override" value — forwarding
  // it would pin the session to prompting mode and lose the CLI's own default
  // (e.g. a --yolo setup where sessions must bypass permissions). For codex,
  // 'default' IS a concrete ask-first mode (untrusted + workspace-write)
  // distinct from the codex launch default, so it must be forwarded
  // or the user's explicit ask-first pick silently yields a yolo session.
  if (shouldForwardDaemonPermissionMode(agent, options.permissionMode)) {
    args.push('--permission-mode', options.permissionMode);
  }
  if (options.modelMode && options.modelMode !== 'default') {
    args.push('--model', options.modelMode);
  }
  if (options.effortLevel) {
    args.push('--effort', options.effortLevel);
  }
}

/**
 * How long the daemon waits for a spawned child's `session-started` webhook
 * before answering the spawn RPC, per harness.
 */
export const DEFAULT_SPAWN_STARTUP_TIMEOUT_MS = 15_000;
/**
 * Slow-harness window: covers backend round-trips plus CLI startup. Session
 * startup RPCs have a 50s relay deadline and a 70s app deadline (with reconnect).
 */
export const SLOW_SPAWN_STARTUP_TIMEOUT_MS = 45_000;

export function spawnWebhookTimeoutMs(agent: string, resuming: boolean): number {
  // Claude registers its machine, resolves settings, and creates the Happy
  // session before reporting readiness. Slow startup must not look like a
  // failed launch while the child continues and becomes usable moments later.
  if (agent === 'claude') return SLOW_SPAWN_STARTUP_TIMEOUT_MS;
  // Antigravity's startup — machine registration plus session creation
  // round-trips — has overrun the default 15s window in the wild. The child
  // keeps starting either way, so an early timeout answers the app with a
  // failure for a session that shows up moments later.
  if (agent === 'agy') return SLOW_SPAWN_STARTUP_TIMEOUT_MS;
  if (agent === 'codebuddy') return SLOW_SPAWN_STARTUP_TIMEOUT_MS;
  // Cover Codex's 30s thread/resume request plus CLI startup.
  if (agent === 'codex' && resuming) return SLOW_SPAWN_STARTUP_TIMEOUT_MS;
  return DEFAULT_SPAWN_STARTUP_TIMEOUT_MS;
}
