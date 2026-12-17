import { describe, expect, it, vi } from 'vitest';
import { registerSleepSessionHandler, type SleepSessionResponse } from './registerSleepSessionHandler';
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';

describe('registerSleepSessionHandler', () => {
    it('coalesces concurrent sleepSession RPC calls into a single flight', async () => {
        let handler: ((params: Record<string, never>) => Promise<SleepSessionResponse>) | undefined;
        const manager = {
            registerHandler: vi.fn((method: string, fn: any) => {
                if (method === 'sleepSession') handler = fn;
            }),
        } as unknown as RpcHandlerManager;

        let resolveSleep!: (res: SleepSessionResponse) => void;
        const sleepFn = vi.fn(() => new Promise<SleepSessionResponse>(resolve => { resolveSleep = resolve; }));
        registerSleepSessionHandler(manager, sleepFn);
        expect(handler).toBeDefined();

        const first = handler!({});
        const second = handler!({});
        expect(sleepFn).toHaveBeenCalledTimes(1);

        resolveSleep({ success: true, status: 'sleeping', afterSeq: 9, pid: 1234, message: 'Session is now sleeping.' });
        const [r1, r2] = await Promise.all([first, second]);
        expect(r1).toEqual(r2);
        expect(r1.success).toBe(true);
    });

    it('returns a structured failure response if the handler throws and allows retry afterwards', async () => {
        let handler: ((params: Record<string, never>) => Promise<SleepSessionResponse>) | undefined;
        const manager = {
            registerHandler: vi.fn((method: string, fn: any) => {
                if (method === 'sleepSession') handler = fn;
            }),
        } as unknown as RpcHandlerManager;

        const sleepFn = vi.fn()
            .mockRejectedValueOnce(new Error('probe exploded'))
            .mockResolvedValueOnce({ success: true, status: 'sleeping', afterSeq: 5, pid: 100, message: 'ok' });
        registerSleepSessionHandler(manager, sleepFn);

        const failed = await handler!({});
        expect(failed).toMatchObject({ success: false, reason: 'unknown', message: 'probe exploded' });

        const retried = await handler!({});
        expect(retried).toMatchObject({ success: true, status: 'sleeping', afterSeq: 5 });
        expect(sleepFn).toHaveBeenCalledTimes(2);
    });
});
