import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GitStatusSync } from './gitStatusSync';

const state = vi.hoisted(() => ({
    sessions: { a: { metadata: { path: '/repo' } }, b: { metadata: { path: '/repo' } } },
    getSessionPathKey: () => 'host:/repo',
    pathGitStatus: {} as Record<string, unknown>,
    applyGitStatus: vi.fn(),
    bash: vi.fn(),
}));
vi.mock('./storage', () => ({ storage: { getState: () => state } }));
vi.mock('./ops', () => ({ sessionBash: state.bash }));

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.pathGitStatus = {};
    state.applyGitStatus.mockImplementation((key, value) => { state.pathGitStatus[key] = value; });
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
});

const outsideRepo = { success: true, exitCode: 0, stdout: 'null' };
it('coalesces checkout updates, follows the selected session and cancels the trailing request', async () => {
    const sync = new GitStatusSync();
    state.bash.mockResolvedValue(outsideRepo);
    sync.invalidate('a');
    expect(state.bash).not.toHaveBeenCalled();
    await sync.getSync('a').invalidateAndAwait();
    for (let i = 0; i < 10; i++) sync.getSync('b').invalidate();
    sync.stop('a');
    await vi.advanceTimersByTimeAsync(2999);
    expect(state.bash).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.bash).toHaveBeenCalledTimes(2);
    expect(state.bash.mock.calls[1][0]).toBe('b');
    sync.invalidate('b');
    sync.stop('b');
    await vi.advanceTimersByTimeAsync(3000);
    expect(state.bash).toHaveBeenCalledTimes(2);
});

it('backs off failed and truncated replies, marks status unavailable once and recovers', async () => {
    const sync = new GitStatusSync();
    state.bash.mockResolvedValueOnce({ success: false, stdout: 'null' })
        .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: '{' }).mockResolvedValue(outsideRepo);
    await sync.getSync('a').invalidateAndAwait();
    expect(state.pathGitStatus['host:/repo']).toBe('unavailable');
    sync.invalidate('a');
    await vi.advanceTimersByTimeAsync(29999);
    expect(state.bash).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.pathGitStatus['host:/repo']).toBe('unavailable');
    expect(console.warn).toHaveBeenCalledTimes(1);
    sync.invalidate('a');
    await vi.advanceTimersByTimeAsync(30000);
    expect(state.pathGitStatus['host:/repo']).toBeNull();
});

it('does not restore a cleared status from an in-flight reply', async () => {
    const sync = new GitStatusSync();
    state.bash.mockResolvedValue(outsideRepo);
    sync.getSync('a').invalidate();
    sync.clearForSession('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(state.applyGitStatus).toHaveBeenCalledTimes(1);
});
