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
