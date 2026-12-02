import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readFileSync: vi.fn(),
  readLinuxProcess: vi.fn(),
}));

vi.mock('node:fs', () => ({
  readFileSync: mocks.readFileSync,
}));

vi.mock('happy-agent/automation', async (importOriginal) => ({
  ...await importOriginal<typeof import('happy-agent/automation')>(),
  readLinuxProcess: mocks.readLinuxProcess,
}));

import { readPreviousCodexTaskProcess } from './codexSleep';

describe.skipIf(process.platform !== 'linux')('readPreviousCodexTaskProcess', () => {
  const workspaceID = 'a'.repeat(64);
  const pid = 12345;
  const cwd = '/project';
  const identity = {
    pid,
    uid: process.getuid!(),
    bootID: 'b20e865a-fee0-4496-ba89-57a3cc93ae1f',
    cwd,
    cgroup: '0::/test',
    startTicks: '100',
    processGroup: pid,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.readLinuxProcess.mockReturnValue(identity);
  });

  it('requires HAPPY_CODEX_TASK_SLEEP=1 for codex runners and allows restricted tasks', () => {
    mocks.readFileSync.mockReturnValue(
      `HAPPY_TASK_ID=${workspaceID}\0HAPPY_CODEX_TASK_SLEEP=1\0HAPPY_TASK_RESTRICTION=inspect\0`,
    );
    expect(readPreviousCodexTaskProcess(pid, cwd, 'codex')).toEqual({ workspaceID, identity });

    mocks.readFileSync.mockReturnValue(`HAPPY_TASK_ID=${workspaceID}\0HAPPY_TASK_IDLE_SLEEP=1\0`);
    expect(readPreviousCodexTaskProcess(pid, cwd, 'codex')).toBeUndefined();
  });

  it.each(['claude', 'agy', 'codebuddy'] as const)(
    'requires HAPPY_TASK_IDLE_SLEEP=1 and forbids HAPPY_TASK_RESTRICTION for %s runners',
    (flavor) => {
      mocks.readFileSync.mockReturnValue(`HAPPY_TASK_ID=${workspaceID}\0HAPPY_TASK_IDLE_SLEEP=1\0`);
      expect(readPreviousCodexTaskProcess(pid, cwd, flavor)).toEqual({ workspaceID, identity });

      mocks.readFileSync.mockReturnValue(`HAPPY_TASK_ID=${workspaceID}\0HAPPY_CODEX_TASK_SLEEP=1\0`);
      expect(readPreviousCodexTaskProcess(pid, cwd, flavor)).toBeUndefined();

      mocks.readFileSync.mockReturnValue(
        `HAPPY_TASK_ID=${workspaceID}\0HAPPY_TASK_IDLE_SLEEP=1\0HAPPY_TASK_RESTRICTION=inspect\0`,
      );
      expect(readPreviousCodexTaskProcess(pid, cwd, flavor)).toBeUndefined();
    },
  );

  it('rejects unsupported flavors', () => {
    mocks.readFileSync.mockReturnValue(`HAPPY_TASK_ID=${workspaceID}\0HAPPY_TASK_IDLE_SLEEP=1\0`);
    expect(readPreviousCodexTaskProcess(pid, cwd, 'gemini')).toBeUndefined();
  });
});
