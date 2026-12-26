import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  legacy: vi.fn(),
  supportsDefaultAcp: vi.fn(),
  settings: vi.fn(),
}));

vi.mock('./runStreamJsonAgy', () => ({ runStreamJsonAgy: mocks.run }));
vi.mock('@/agy/runAgy', () => ({ runAgy: mocks.legacy }));
vi.mock('./AgyAcpBackend', () => ({ supportsDefaultAgyAcp: mocks.supportsDefaultAcp }));
vi.mock('@/persistence', () => ({ readSettings: mocks.settings }));

import { runAgy, type RunAgyOptions } from './runAgy';

describe('AGY launch routing', () => {
  const credentials = {} as RunAgyOptions['credentials'];

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.settings.mockResolvedValue({});
    mocks.supportsDefaultAcp.mockResolvedValue(true);
    for (const key of ['HAPPY_AGY_ENGINE', 'HAPPY_RECONNECT_SESSION_ID', 'HAPPY_TASK_RESTRICTION', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
      vi.stubEnv(key, undefined);
    }
  });

  afterEach(() => vi.unstubAllEnvs());

  it('only requests the automation launch policy for an execution task', async () => {
    vi.stubEnv('HAPPY_TASK_ID', undefined);
    vi.stubEnv('HAPPY_AUTOMATION_EXECUTION', undefined);
    await runAgy({ credentials });
    expect(mocks.supportsDefaultAcp).toHaveBeenLastCalledWith(process.cwd(), false);
    vi.stubEnv('HAPPY_AUTOMATION_EXECUTION', '1');
    await runAgy({ credentials });
    expect(mocks.supportsDefaultAcp).toHaveBeenLastCalledWith(process.cwd(), true);
  });

  it.each([undefined, 'default', 'acceptEdits', 'auto', 'plan', 'yolo', 'bypassPermissions'] as const)('routes a verified fresh %s launch to ACP without retrying on startup failure', async permissionMode => {
    mocks.run.mockRejectedValueOnce(new Error('ACP unavailable'));
    await expect(runAgy({ credentials, permissionMode })).rejects.toThrow('ACP unavailable');
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ forceEngine: 'acp' }));
  });

  it('requires explicit full tool access for fresh stream-json and preserves SDK selection for API-key users', async () => {
    mocks.supportsDefaultAcp.mockResolvedValue(false);
    await runAgy({ credentials, permissionMode: 'bypassPermissions' });
    expect(mocks.run).toHaveBeenLastCalledWith(expect.objectContaining({ forceEngine: undefined }));
    await expect(runAgy({ credentials })).rejects.toThrow('cannot enforce approval permissions');
    vi.stubEnv('GEMINI_API_KEY', 'fixture-api-key');
    await runAgy({ credentials });
    expect(mocks.run).toHaveBeenLastCalledWith(expect.objectContaining({ forceEngine: undefined }));
    expect(mocks.supportsDefaultAcp).toHaveBeenCalledTimes(2);
    vi.stubEnv('HAPPY_AGY_ENGINE', 'acp');
    await expect(runAgy({ credentials, engine: 'stream-json' })).rejects.toThrow('cannot enforce approval permissions');
    await runAgy({ credentials, engine: 'stream-json', permissionMode: 'bypassPermissions' });
    expect(mocks.run).toHaveBeenLastCalledWith(expect.objectContaining({ forceEngine: 'cli' }));
  });

  it.each(['read-only', 'safe-yolo'] as const)('fails closed for %s regardless of engine selection', async permissionMode => {
    for (const engine of [undefined, 'stream-json', 'acp', 'sdk', 'legacy']) {
      await expect(runAgy({ credentials, engine, permissionMode })).rejects.toThrow(permissionMode);
    }
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.legacy).not.toHaveBeenCalled();
    expect(mocks.supportsDefaultAcp).not.toHaveBeenCalled();
  });

  it('keeps historical NDJSON resume and requires explicit permission for a raw ACP resume', async () => {
    vi.stubEnv('HAPPY_AGY_ENGINE', 'acp');
    await runAgy({ credentials, resumeConversationId: 'legacy' });
    expect(mocks.run).toHaveBeenLastCalledWith(expect.objectContaining({ forceEngine: 'cli' }));
    await expect(runAgy({ credentials, engine: 'acp', resumeConversationId: 'native' })).rejects.toThrow('saved permission mode');
    await runAgy({ credentials, engine: 'acp', resumeConversationId: 'native', permissionMode: 'plan' });
    expect(mocks.run).toHaveBeenLastCalledWith(expect.objectContaining({ forceEngine: 'acp', permissionMode: 'plan' }));
    expect(mocks.supportsDefaultAcp).not.toHaveBeenCalled();
  });
});
