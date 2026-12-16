import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { Session } from '@/sync/storageTypes';

vi.mock('@/text', () => ({ getCurrentLanguage: () => 'zh-Hans' }));
vi.mock('@/components/ItemGroup', () => ({
    ItemGroup: ({ title, children }: { title: string; children: React.ReactNode }) => React.createElement('View', { title }, children),
}));
vi.mock('@/components/Item', () => ({
    Item: (props: { title: string; subtitle: string }) => React.createElement('Text', props, props.subtitle),
}));

import { SessionSleepDetails } from './SessionSleepDetails';

it('renders unknown, handoff, and confirmed process exit with read-only rows', async () => {
    const initial = { active: false, agentState: null, metadata: null };
    const session = (sleepingAt?: number) => ({
        ...initial, metadata: {
            lifecycleState: 'sleeping',
            sleep: { applicable: true, reason: 'background-session', idleMs: 1_800_000, sleepingAt },
        } as Session['metadata'],
    });
    const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const original = environment.IS_REACT_ACT_ENVIRONMENT;
    environment.IS_REACT_ACT_ENVIRONMENT = true;
    let renderer: ReturnType<typeof create>;
    try {
        await act(async () => { renderer = create(React.createElement(SessionSleepDetails, { session: initial })); });
        const row = (title: string) => renderer.root.findAllByType('Text').find((node: { props: { title: string } }) => node.props.title === title).props;
        expect(row('状态').subtitle).toBe('未知');
        const blocked = (sleep: Partial<NonNullable<NonNullable<Session['metadata']>['sleep']>>) => ({
            active: true, agentState: null,
            metadata: { lifecycleState: 'running', sleep: { applicable: true, reason: 'managed-task',
                idleSince: 1, probedAt: 2, dueAt: 3, block: 'background-process', ...sleep } } as Session['metadata'],
        });
        const update = async (value: ReturnType<typeof blocked>) => {
            await act(async () => { renderer.update(React.createElement(SessionSleepDetails, { session: value })); });
        };
        await update(blocked({}));
        expect(row('下次重试').subtitle).not.toBe('未知');
        expect(row('探测时的进程').subtitle).toContain('未取得');
        expect(row('阻塞开始').subtitle).toBe('未知');
        await update(blocked({ blockedSince: Date.now() - 65_000, retryAt: 123456,
            processBlock: { reason: 'runner-group', process: { pid: 321, name: 'node' } } }));
        expect(row('已阻塞').subtitle).toContain('1 分');
        expect(row('当前阻塞').subtitle).toContain('进程组');
        expect(row('探测时的进程').subtitle).toBe('node · PID 321');
        expect(row('下次重试').subtitle).toBe(new Date(123456).toLocaleString('zh-Hans'));
        await update(blocked({ block: undefined }));
        expect(row('预计休眠').subtitle).not.toBe('未知');
        expect(JSON.stringify(renderer.toJSON())).not.toMatch(/PID 321|下次重试|已阻塞/);
        await act(async () => { renderer.update(React.createElement(SessionSleepDetails, { session: session() })); });
        expect(row('状态').subtitle).toBe('等待旧进程退出确认');
        expect(row('最近休眠').subtitle).toBe('未知');
        await act(async () => { renderer.update(React.createElement(SessionSleepDetails, { session: session(1_800_001) })); });
        expect(row('状态').subtitle).toBe('已休眠');
        expect(row('空闲阈值').subtitle).toContain('30');
        expect(row('最近休眠').onPress).toBeUndefined();
    } finally {
        if (renderer!) await act(async () => { renderer.unmount(); });
        environment.IS_REACT_ACT_ENVIRONMENT = original;
    }
});
