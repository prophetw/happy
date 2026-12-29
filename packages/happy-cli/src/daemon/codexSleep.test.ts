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

import axios from 'axios';
import { encodeBase64, encrypt } from '@/api/encryption';
import { FileEventMessageSchema, UserMessageSchema } from '@/api/types';
import { readCodexSleepPage, readPreviousCodexTaskProcess, readyTaskSleep } from './codexSleep';

it('scans encrypted outputs without parsing them as attachments or wake requests', async () => {
  const key = new Uint8Array(32);
  const encode = (value: unknown) => encodeBase64(encrypt(key, 'dataKey', value));
  const get = vi.spyOn(axios, 'get');
  const file = vi.spyOn(FileEventMessageSchema, 'safeParse');
  const user = vi.spyOn(UserMessageSchema, 'safeParse');
  const page = (body: unknown) => {
    get.mockResolvedValueOnce({ status: 200, data: {
      sleepState: { seq: 1, metadata: encode({}), archiveVersion: 0, metadataVersion: 1, agentStateVersion: 1 },
      messages: [{ seq: 1, content: { t: 'encrypted', c: encode(body) } }], hasMore: false,
    } });
    return readCodexSleepPage('http://localhost', 'fixture', 'session', 0, 50, {
      encryptionKey: key, encryptionVariant: 'dataKey', seq: 0, metadataVersion: 1, agentStateVersion: 1,
    });
  };
  try {
    expect(await page({ role: 'agent' })).toMatchObject({ onlyOutputs: true, scanSeq: 1, hasUserInput: false });
    expect(file).not.toHaveBeenCalled();
    expect(user).not.toHaveBeenCalled();
    expect(await page({ role: 'session', content: { type: 'session', data: {
      id: 'file', time: 0, role: 'user', ev: { t: 'file', ref: 'ref', name: 'a', size: 1 },
    } } })).toMatchObject({ onlyOutputs: false, hasUserInput: false });
    const input = { role: 'user', content: { type: 'text', text: 'wake' } };
    expect(await page(input)).toMatchObject({ hasUserInput: true, manualUserInput: true });
    expect(await page({ ...input, meta: { sentFrom: 'happy-automation' } })).toMatchObject({ manualUserInput: false });
    expect(await page({ ...input, content: { type: 'text', text: '/sleep' } })).toMatchObject({ sleepCommand: true, hasUserInput: false });
    expect(await page({ role: 'user' })).toMatchObject({ onlyOutputs: false, hasUserInput: false });
  } finally {
    get.mockRestore();
    file.mockRestore();
    user.mockRestore();
  }
});

it('attests only a ready idle handoff from the same owner, thread and Relay with no wake attempt', () => {
  const metadata = { machineId: 'machine', host: 'fixture', hostPid: 12345, path: '/project', flavor: 'codex',
    homeDir: '/fixture', happyHomeDir: '/fixture/home', happyLibDir: '/fixture/lib', happyToolsDir: '/fixture/tools',
    codexThreadId: 'thread', startedBy: 'daemon', startedFromDaemon: true, lifecycleState: 'sleeping' } as const;
  const task = { workspaceID: 'a'.repeat(64), grantID: 'grant', userID: 'owner' };
  const codexSleep = { trigger: 'idle', task, ownerPid: 12345, ownerSavedAt: 100, archiveVersion: 0,
    afterSeq: 7, threadId: 'thread', relayUrl: 'fixture', phase: 'ready' } as const;
  const session = { metadata, seq: 10, codexSleep };
  expect(readyTaskSleep(session, metadata, 'machine', 'fixture')).toEqual({ ...task, ownerPid: 12345, afterSeq: 7, throughSeq: 10 });
  for (const change of [{ phase: 'sleeping' }, { phase: 'dispatching' }, { phase: 'confirmed' },
    { trigger: undefined }, { task: undefined }, { dispatchPid: 54321 }, { dispatchStartedAt: 110 },
    { dispatchGeneration: 'unconfirmed' }, { afterSeq: 10 }] as const) {
    expect(readyTaskSleep({ ...session, codexSleep: { ...codexSleep, ...change } }, metadata, 'machine', 'fixture')).toBeUndefined();
  }
  for (const change of [{ codexThreadId: 'changed' }, { hostPid: 1 }, { path: '/other' }, { lifecycleState: 'running' }] as const) {
    expect(readyTaskSleep(session, { ...metadata, ...change }, 'machine', 'fixture')).toBeUndefined();
    expect(readyTaskSleep({ ...session, metadata: { ...metadata, ...change } }, metadata, 'machine', 'fixture')).toBeUndefined();
  }
  expect(readyTaskSleep(session, metadata, 'machine', 'other')).toBeUndefined();
});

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
