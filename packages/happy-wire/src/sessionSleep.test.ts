import { expect, it } from 'vitest';
import { projectSessionSleep, sessionSleepSchema } from './sessionSleep';

const sleep = {
    applicable: true, reason: 'managed-task', block: 'background-process', blockedSince: 1, retryAt: 5,
    processBlock: { reason: 'runner-group', process: { pid: 123, name: 'node', args: 'secret' }, path: 'secret' },
};

it('limits process details to the wire allowlist and preserves older summaries', () => {
    const parsed = sessionSleepSchema.parse(sleep);
    expect(parsed.processBlock).toEqual({ reason: 'runner-group', process: { name: 'node', pid: 123 } });
    const invalid = sessionSleepSchema.parse({ ...sleep, processBlock: { reason: 'runner-group',
        process: { pid: 123, name: '/private/title' } } });
    expect(invalid.processBlock).toBeUndefined();
    expect(invalid.block).toBe('background-process');
    expect(sessionSleepSchema.parse({ applicable: true, reason: 'managed-task' })).not.toHaveProperty('retryAt');
});

it('removes obsolete process and retry details on exit or permission change', () => {
    for (const status of [projectSessionSleep({ lifecycleState: 'sleeping', sleep }),
        projectSessionSleep({ lifecycleState: 'running', sleep }, { waitingForPermission: true })]) {
        expect(status).toMatchObject({ processBlock: undefined, blockedSince: undefined, retryAt: undefined });
    }
});

it('projects manual sleep metadata as sleeping even when auto-sleep is inapplicable', () => {
    const manualSleep = {
        applicable: false,
        reason: 'unsupported-executor',
        manual: true,
        sleepingAt: 1000,
        releaseState: 'released',
        nativeContinuity: 'fresh-context',
        interrupted: true,
    };
    const parsed = sessionSleepSchema.parse(manualSleep);
    expect(parsed).toMatchObject({
        manual: true,
        releaseState: 'released',
        nativeContinuity: 'fresh-context',
        interrupted: true,
    });
    expect(projectSessionSleep({ lifecycleState: 'sleeping', sleep: manualSleep })).toMatchObject({
        phase: 'sleeping',
        manual: true,
        releaseState: 'released',
        nativeContinuity: 'fresh-context',
    });
});
