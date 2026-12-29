import fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { enableMonitoring } from './enableMonitoring';
import type { Fastify } from '../types';

vi.mock('@/storage/db', () => ({ db: {} }));
vi.mock('@/app/monitoring/metrics2', () => ({
    httpRequestsCounter: { inc: vi.fn() }, httpRequestDurationHistogram: { observe: vi.fn() },
    getMetricsLabelsFromRequest: () => ({}),
}));

it('returns local elapsed time only to the automation client, independent of wall time', async () => {
    const app = fastify();
    enableMonitoring(app as Fastify);
    const clock = vi.spyOn(Date, 'now');
    app.get('/sample', async () => {
        clock.mockReturnValue(1);
        return { ok: true };
    });
    try {
        const reply = await app.inject({ url: '/sample', headers: { 'x-happy-client': 'automation-worker/1' } });
        expect(reply.json()).toEqual({ ok: true });
        expect(reply.headers['x-happy-processing-ms']).toMatch(/^\d+$/);
        expect((await app.inject('/sample')).headers['x-happy-processing-ms']).toBeUndefined();
    } finally { clock.mockRestore(); await app.close(); }
});
