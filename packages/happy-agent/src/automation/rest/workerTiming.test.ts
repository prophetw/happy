import { expect, it, vi } from 'vitest';
import { hash } from '../journal';
import { relayRequest, traceJob } from './workerTiming';

it('joins signed claims to Control audit without logging command data', async () => {
    const { fixtureRig } = await import(new URL('../../../examples/rest-fixture.ts', import.meta.url).pathname);
    const rig = await fixtureRig({ workerIntervalMs: 25 });
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
        const grant = await rig.connect({});
        await rig.startWorker();
        const requestID = 'private-timing-fixture';
        const result = await rig.client.request('POST', '/tasks', { machineID: 'machineA', projectID: 'projectA', requestID }, grant);
        expect(result.ok).toBe(true);
        const digest = hash(requestID);
        const claim = rig.audit.find((event: any) => event.method.endsWith('/poll') && event.requestDigest === digest) as any;
        expect(claim.pollID).toMatch(/^[a-f0-9]{16}$/);
        const entries = () => log.mock.calls.map(([line]) => JSON.parse(line)).filter(x => x.pollID === claim.pollID);
        await expect.poll(entries).toContainEqual(expect.objectContaining({ event: 'automation-job-timing', digest: digest.slice(0, 16) }));
        expect(entries()).toContainEqual(expect.objectContaining({ event: 'automation-poll-timing', status: 200,
            digest: digest.slice(0, 16), controlMs: expect.any(Number), socketMs: expect.any(Number), responseMs: expect.any(Number),
            httpActiveMs: expect.any(Number), proofMs: expect.any(Number), signMs: expect.any(Number), headersMs: expect.any(Number) }));
        expect(JSON.stringify(entries())).not.toContain(requestID);
    } finally { log.mockRestore(); await rig.close(); }
});

it('keeps concurrent Relay response durations separate and ignores invalid headers', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
        await Promise.all(['12', '34', 'private'].map((value, i) => traceJob(String(i), undefined, () =>
            relayRequest(async () => ({ headers: { 'x-happy-processing-ms': value }, data: 'secret' } as any)))));
        const rows = log.mock.calls.map(([line]) => JSON.parse(line)).sort((a,b) => Number(a.digest) - Number(b.digest));
        expect(rows.map(x => x.serverMs)).toEqual([12, 34, undefined]);
        expect(JSON.stringify(rows)).not.toMatch(/secret|private/);
    } finally { log.mockRestore(); }
});
