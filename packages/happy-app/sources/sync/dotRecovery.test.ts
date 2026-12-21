import { afterEach, expect, it, vi } from 'vitest';
vi.mock('@/auth/tokenStorage', () => ({ TokenStorage: { getCredentials: async () => ({ token: 'account-token' }) } }));
vi.mock('./serverConfig', () => ({ getServerUrl: () => 'https://relay.example/home-relay' }));
import { recoverDot } from './dotRecovery';
afterEach(() => vi.unstubAllGlobals());
it('explains when recovery must drain a full pending delivery queue first', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'dot_recovery_pending_delivery_queue_full' }, { status: 409 })));
    await expect(recoverDot({ workspaceId: 'workspace', dotId: 'dot', sessionId: 'session' }))
        .rejects.toThrow('待投递队列已满，请先排空');
});

it('explains specific sequence regression, history divergence, and unresolved input blocks', async () => {
    vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(Response.json({ error: 'dot_recovery_relay_sequence_regressed' }, { status: 409 }))
        .mockResolvedValueOnce(Response.json({ error: 'dot_recovery_relay_history_diverged' }, { status: 409 }))
        .mockResolvedValueOnce(Response.json({ error: 'dot_recovery_relay_unresolved_input' }, { status: 409 })));
    await expect(recoverDot({ workspaceId: 'workspace', dotId: 'dot', sessionId: 'session' }))
        .rejects.toThrow('自动对账未通过');
    await expect(recoverDot({ workspaceId: 'workspace', dotId: 'dot', sessionId: 'session' }))
        .rejects.toThrow('历史记录分叉');
    await expect(recoverDot({ workspaceId: 'workspace', dotId: 'dot', sessionId: 'session' }))
        .rejects.toThrow('未决输入或未确认派活');
});

it('works with the native AbortSignal implementation that has no timeout static method', async () => {
    vi.stubGlobal('AbortSignal', {});
    const fetch = vi.fn().mockResolvedValue(Response.json({ status: 'starting', sessionId: 'session' }, { status: 202 }));
    vi.stubGlobal('fetch', fetch);
    await expect(recoverDot({ workspaceId: 'workspace', dotId: 'dot', sessionId: 'session' })).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith('https://relay.example/home-relay/v1/dots/recover', expect.objectContaining({
        method: 'POST', signal: expect.objectContaining({ aborted: false }),
    }));
});
