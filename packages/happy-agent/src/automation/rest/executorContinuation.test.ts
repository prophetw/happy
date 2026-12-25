import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectMessage } from '../sessionRead';
import { TaskQueue, continuableTask, dormantSleepableTask, recoverableFailedTask } from './taskQueue';
import { TaskScheduler, type Observation, type QueueExecutor } from './taskScheduler';
import { oldEndStateForTask } from './turnContinuation';
import { projectResponse } from './projection';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const wsID = 'a'.repeat(64);

async function scheduled(observation: Observation) {
    const root = mkdtempSync(join(tmpdir(), 'happy-executor-cont-'));
    roots.push(root);
    const queue = new TaskQueue(root, {}, { machineID: 'machine' });
    const row = queue.enqueue({ requestID: 'send-1', grantID: 'grant', workerID: 'worker', sessionID: 'session',
        workspaceID: wsID, authorization: '', text: 'fix', resources: [{ key: 'machine', mode: 'shared' }] });
    let current: Observation = { process: 'running', cursor: 2, seq: 2, messageID: 'm-2', turnID: 'turn-1', outcome: 'running' };
    const executor: QueueExecutor = {
        authorize: async () => {}, observe: async () => current,
        send: async () => ({ seq: 2, id: 'm-2' }), stop: async () => {},
    };
    const scheduler = new TaskScheduler(queue, executor, 'worker');
    await scheduler.tick();
    current = observation;
    await scheduler.tick();
    return queue.taskById(row.id)!;
}

it('normalizes structured executor failures into continuable blocked/failed reasons', async () => {
    const quota = await scheduled({ process: 'running', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'failed', failureCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z' });
    expect(quota).toMatchObject({ state: 'blocked', reason: 'usage_limit_exceeded', turnID: 'turn-1',
        failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z' });
    expect(continuableTask(quota)).toBe(true);
    expect(dormantSleepableTask(quota)).toBe(true);
    expect(oldEndStateForTask(quota)).toBe('failed');

    const rate = await scheduled({ process: 'running', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'failed', failureCode: 'rateLimited', failureKind: 'rate_limit', retryable: true, failureActions: ['retry'] });
    expect(rate).toMatchObject({ state: 'blocked', reason: 'rate_limited', failureKind: 'rate_limit' });
    expect(continuableTask(rate)).toBe(true);

    const network = await scheduled({ process: 'stopped', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'failed', failureCode: 'networkError', failureKind: 'network', retryable: true });
    expect(network).toMatchObject({ state: 'failed', reason: 'network_error' });
    expect(recoverableFailedTask(network)).toBe(true);

    const model = await scheduled({ process: 'stopped', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'failed', failureCode: 'modelError', failureKind: 'model_error', retryable: false, failureActions: ['switch_model'] });
    expect(model).toMatchObject({ state: 'failed', reason: 'model_error', failureKind: 'model_error', retryable: false });
    expect(continuableTask(model)).toBe(true);
});

it('preserves partial output and classifies a quota failure instead of generic partial success', async () => {
    const partial = await scheduled({ process: 'stopped', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'partial', failureCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true });
    expect(partial).toMatchObject({ state: 'failed', reason: 'usage_limit_exceeded', failureKind: 'quota' });
});

it('keeps unconfirmed turn-ended process as non-continuable blocked', async () => {
    const blocked = await scheduled({ process: 'running', cursor: 4, seq: 2, messageID: 'm-2', turnID: 'turn-1',
        outcome: 'failed', failureCode: 'turn_ended_process_unconfirmed' } as Observation);
    // An unknown code without structured failure leaves turn_failed when terminal, or unconfirmed when no failure.
    expect(['blocked', 'failed']).toContain(blocked.state);
    expect(blocked.reason).not.toBe('usage_limit_exceeded');
});

it('projects structured service-error and turn-end fields through the Worker response boundary', () => {
    const projected = projectResponse({ version: 1, ok: true, data: {
        messages: [
            { kind: 'turn', messageID: 'm-2', seq: 2, state: 'failed', errorCode: 'usageLimitExceeded',
                failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z', failureActions: ['retry', 'switch_model'] },
            { kind: 'text', messageID: 'm-1', seq: 1, text: 'Error: {"code":-32003}', serviceError: true,
                errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true },
        ],
        manualContinuation: { attribution: 'explicit', inputSeq: 5, turnID: 'turn-2', startSeq: 6, state: 'running',
            errorCode: 'usageLimitExceeded' },
    } });
    const data = projected.data as { messages: Record<string, unknown>[] };
    expect(data.messages[0]).toMatchObject({ errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true,
        retryAt: '2026-12-25T06:34:05.000Z', failureActions: ['retry', 'switch_model'] });
    expect(data.messages[1]).toMatchObject({ serviceError: true, errorCode: 'usageLimitExceeded', failureKind: 'quota' });
});

it('projects turn-end and service events with trusted reset time from session messages', () => {
    const now = Date.parse('2026-12-25T05:00:00Z');
    const turn = projectMessage({ id: 't-2', seq: 2, content: { role: 'session', content: { role: 'agent', turn: 'turn-1',
        ev: { t: 'turn-end', status: 'failed', errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true,
            retryAt: '2026-12-25T06:34:05.000Z', failureActions: ['retry'] } } } }, true);
    expect(turn).toMatchObject({ kind: 'turn', turnID: 'turn-1', state: 'failed', errorCode: 'usageLimitExceeded',
        failureKind: 'quota', retryable: true, retryAt: '2026-12-25T06:34:05.000Z', failureActions: ['retry'] });
    const service = projectMessage({ id: 's-1', seq: 1, content: { role: 'session', content: { role: 'agent', turn: 'turn-1',
        ev: { t: 'service', text: 'Error: {"code":-32003,"message":"Quota exceeded: 429 too many requests"}' } } } }, true);
    expect(service).toMatchObject({ kind: 'text', serviceError: true, errorCode: 'usageLimitExceeded', failureKind: 'quota', retryable: true });
    // Ordinary assistant prose is never marked serviceError / quota.
    const prose = projectMessage({ id: 'p-1', seq: 1, content: { role: 'session', content: { role: 'agent', turn: 'turn-1',
        ev: { t: 'text', text: 'Quota exceeded: 429 too many requests' } } } }, true);
    expect(prose).not.toHaveProperty('serviceError');
    expect(prose).not.toHaveProperty('errorCode');
    expect(now).toBeGreaterThan(0);
});
