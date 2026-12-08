import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ sessionRPC: vi.fn() }));

vi.mock('./apiSocket', () => ({ apiSocket: { sessionRPC: mocks.sessionRPC } }));

import { refreshAgyUsageLimits } from './agyUsageRefresh';

beforeEach(() => {
    mocks.sessionRPC.mockReset();
});

describe('refreshAgyUsageLimits', () => {
    it('shares one in-flight request per session and allows a new one after it settles', async () => {
        let finish: (value: unknown) => void = () => {};
        mocks.sessionRPC.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));

        const first = refreshAgyUsageLimits('session-1');
        const second = refreshAgyUsageLimits('session-1');
        expect(mocks.sessionRPC).toHaveBeenCalledTimes(1);
        expect(mocks.sessionRPC).toHaveBeenCalledWith('session-1', 'agy-usage-refresh', {});

        finish({ state: 'ok', queriedAt: 123, attemptedAt: 100, retryAt: null });
        await expect(first).resolves.toEqual({
            state: 'ok', queriedAt: 123, attemptedAt: 100, retryAt: null,
        });
        expect(await second).toBe(await first);

        mocks.sessionRPC.mockResolvedValueOnce({ state: 'ok', queriedAt: 456, attemptedAt: 400, retryAt: null });
        await refreshAgyUsageLimits('session-1');
        expect(mocks.sessionRPC).toHaveBeenCalledTimes(2);
    });

    it('does not merge refreshes for different sessions', async () => {
        mocks.sessionRPC.mockResolvedValue({ state: 'ok', queriedAt: 1, attemptedAt: 1, retryAt: null });
        await Promise.all([
            refreshAgyUsageLimits('session-1'),
            refreshAgyUsageLimits('session-2'),
        ]);
        expect(mocks.sessionRPC).toHaveBeenCalledTimes(2);
    });

    it('reports an old runner as unsupported whether the method is missing or unregistered', async () => {
        mocks.sessionRPC.mockRejectedValueOnce(new Error('RPC method not available'));
        await expect(refreshAgyUsageLimits('session-1')).resolves.toMatchObject({ state: 'unsupported' });

        mocks.sessionRPC.mockResolvedValueOnce({ error: 'Method not found' });
        await expect(refreshAgyUsageLimits('session-1')).resolves.toMatchObject({ state: 'unsupported' });
    });

    it('distinguishes an unreachable computer from an ordinary failure and a malformed reply', async () => {
        mocks.sessionRPC.mockRejectedValueOnce(new Error('The computer did not respond'));
        await expect(refreshAgyUsageLimits('session-1')).resolves.toMatchObject({ state: 'offline' });

        mocks.sessionRPC.mockRejectedValueOnce(new Error('boom'));
        await expect(refreshAgyUsageLimits('session-1')).resolves.toMatchObject({ state: 'failed' });

        mocks.sessionRPC.mockResolvedValueOnce({ state: 'future_state', queriedAt: 'bad', attemptedAt: 7 });
        await expect(refreshAgyUsageLimits('session-1')).resolves.toEqual({
            state: 'failed',
            queriedAt: null,
            attemptedAt: 7,
            retryAt: null,
        });
    });
});