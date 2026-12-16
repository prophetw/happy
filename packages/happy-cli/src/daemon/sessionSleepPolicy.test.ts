import { describe, expect, it, vi } from 'vitest';
import { processSleepBlock, sleepObservationAfter } from './sessionSleepPolicy';

describe('sleep diagnostics', () => {
    it.each(['process-read', 'transport-owner', 'transport-missing', 'app-server-owner', 'app-server-changed',
        'identity-changed', 'process-limit', 'unsupported', 'unknown'])('retries %s without disclosing unrelated PIDs', reason => {
        const failure = processSleepBlock({ idle: false, reason, pid: 12345, process: { name: 'node', pid: 12345 } });
        expect(failure).toEqual({ block: 'process-check-unavailable', transient: true,
            processBlock: { reason: reason === 'unknown' ? 'unverified' : reason } });
    });

    it('keeps the first observation across retries and drops the previous identity on change or recovery', () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(123);
        try {
            const first = sleepObservationAfter({}, { block: 'background-process', retryAt: 456,
                processBlock: { reason: 'runner-group', process: { name: 'node', pid: 12345 } } });
            now.mockReturnValue(456);
            const again = sleepObservationAfter(first, { retryAt: 789 });
            expect(again.blockedSince).toBe(123);
            const changed = sleepObservationAfter(again, { block: 'process-check-unavailable',
                processBlock: { reason: 'transport-owner' } });
            expect(changed.blockedSince).toBe(456);
            expect(changed.processBlock?.process).toBeUndefined();
            expect(changed.retryAt).toBeUndefined();
            expect(sleepObservationAfter(again, { block: undefined })).toEqual({
                block: undefined, processBlock: undefined, blockedSince: undefined, retryAt: undefined,
            });
        } finally { now.mockRestore(); }
    });
});
