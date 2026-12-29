import { describe, expect, it } from 'vitest';
import {
  appendDaemonSpawnModeArgs,
  resolveClaudeResumeEffort,
  shouldForwardDaemonPermissionMode,
  spawnWebhookTimeoutMs,
  DEFAULT_SPAWN_STARTUP_TIMEOUT_MS,
  SLOW_SPAWN_STARTUP_TIMEOUT_MS,
} from './spawnModeArgs';

describe('daemon spawn mode arguments', () => {
  it('forwards Codex default because it is a concrete ask-first policy', () => {
    const args: string[] = [];

    appendDaemonSpawnModeArgs(args, { directory: '/repo', permissionMode: 'default' }, 'codex');

    expect(args).toEqual(['--permission-mode', 'default']);
  });

  it.each(['claude', 'agy', 'codex', 'codebuddy'])('pins the automation receipt on %s', agent => {
    const args: string[] = [];
    appendDaemonSpawnModeArgs(args, { directory: '/repo', permissionMode: 'default' }, agent, true);
    expect(args).toEqual(['--permission-mode', 'default']);
  });

  it('leaves Claude default ambient', () => {
    const args: string[] = [];

    appendDaemonSpawnModeArgs(args, { directory: '/repo', permissionMode: 'default' }, 'claude');

    expect(args).toEqual([]);
  });

  it('forwards explicit Codex permission, model, and effort selections', () => {
    const args: string[] = [];

    appendDaemonSpawnModeArgs(args, {
      directory: '/repo',
      permissionMode: 'yolo',
      modelMode: 'gpt-5.6-sol',
      effortLevel: 'medium',
    }, 'codex');

    expect(args).toEqual([
      '--permission-mode', 'yolo',
      '--model', 'gpt-5.6-sol',
      '--effort', 'medium',
    ]);
  });

  it('forwards the selected CodeBuddy model ID and native permission mode and per-model effort', () => {
    const args: string[] = [];

    appendDaemonSpawnModeArgs(args, {
      directory: '/repo', permissionMode: 'bypassPermissions', modelMode: 'host-model', effortLevel: 'low',
    }, 'codebuddy');

    expect(args).toEqual(['--permission-mode', 'bypassPermissions', '--model', 'host-model', '--effort', 'low']);
  });

  it('forwards the native CodeBuddy fullAccess mode for launch and resume', () => {
    const args: string[] = [];

    appendDaemonSpawnModeArgs(args, {
      directory: '/repo', permissionMode: 'fullAccess',
    }, 'codebuddy');

    expect(args).toEqual(['--permission-mode', 'fullAccess']);
    expect(shouldForwardDaemonPermissionMode('codebuddy', 'fullAccess')).toBe(true);
  });

  it('uses the same Codex default rule for resume launches', () => {
    expect(shouldForwardDaemonPermissionMode('codex', 'default')).toBe(true);
    expect(shouldForwardDaemonPermissionMode('claude', 'default')).toBe(false);
  });
});

describe('Claude resume effort', () => {
  it('prefers the saved explicit session pick over the running and task values', () => {
    expect(resolveClaudeResumeEffort(
      { effortLevel: 'medium', currentThoughtLevelCode: 'max' },
      'low',
    )).toBe('medium');
  });

  it('falls back to the latest reported effort when no saved pick exists', () => {
    expect(resolveClaudeResumeEffort({ currentThoughtLevelCode: 'high' }, 'low')).toBe('high');
  });

  it('falls back to the original task launch option when nothing newer is known', () => {
    expect(resolveClaudeResumeEffort({}, 'low')).toBe('low');
  });

  it('ignores invalid values instead of letting the CLI reject its flag', () => {
    expect(resolveClaudeResumeEffort(
      { effortLevel: 'ultra', currentThoughtLevelCode: 'not-an-effort' },
      'low',
    )).toBe('low');
    expect(resolveClaudeResumeEffort({}, undefined)).toBeUndefined();
  });
});

describe('spawn webhook timeout', () => {
  it('gives Antigravity the slow window, resumed or not', () => {
    expect(spawnWebhookTimeoutMs('agy', false)).toBe(SLOW_SPAWN_STARTUP_TIMEOUT_MS);
    expect(spawnWebhookTimeoutMs('agy', true)).toBe(SLOW_SPAWN_STARTUP_TIMEOUT_MS);
  });

  it('gives Codex resume the slow window and a fresh Codex start the default', () => {
    expect(spawnWebhookTimeoutMs('codex', true)).toBe(SLOW_SPAWN_STARTUP_TIMEOUT_MS);
    expect(spawnWebhookTimeoutMs('codex', false)).toBe(DEFAULT_SPAWN_STARTUP_TIMEOUT_MS);
  });

  it('gives Claude the slow window for both new sessions and resumes', () => {
    expect(spawnWebhookTimeoutMs('claude', false)).toBe(SLOW_SPAWN_STARTUP_TIMEOUT_MS);
    expect(spawnWebhookTimeoutMs('claude', true)).toBe(SLOW_SPAWN_STARTUP_TIMEOUT_MS);
  });

  it('keeps other harnesses on the default window', () => {
    expect(spawnWebhookTimeoutMs('gemini', false)).toBe(DEFAULT_SPAWN_STARTUP_TIMEOUT_MS);
  });
});
