import type { AgentTextMessage } from '@/sync/typesMessage';
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { DotInboxContext, MessageInbox } from './DotInbox';

const read = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
vi.mock('react-native', () => ({ Platform: { OS: 'web' }, View: 'View', Text: 'Text', Pressable: 'Pressable' }));
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ theme: { colors: {} } }) }));
vi.mock('./DotOutputImages', () => ({ DotOutputImages: () => null }));
vi.mock('@/sync/dotsWorkspaceRead', () => ({ readReportCards: read }));
vi.mock('@/sync/storage', () => ({ storage: () => true }));
afterEach(() => { vi.unstubAllGlobals(); read.mockClear(); });

const scope = { workspaceId: 'w', workspaceSessionId: 's', dotId: 'd', dotSessionId: 'chat' };
function row(revision: string, task = 'one') {
    const message = { kind: 'agent-text', text: 'report', id: 'm', meta: { dotReport: { eventId: 'event', taskIds: [task] } } };
    return React.createElement(DotInboxContext.Provider, { value: { scope, revision, open: vi.fn(), pin: vi.fn(), actions: () => null } },
        React.createElement(MessageInbox, { message: message as React.ComponentProps<typeof MessageInbox>['message'] }));
}

it('reads chat reports on approach, ignoring identical reprojections but honoring new revisions and task IDs', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let show!: () => void;
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
        constructor(cb: (items: { isIntersecting: boolean }[]) => void) { show = () => cb([{ isIntersecting: true }]); }
        observe() {}
        disconnect = disconnect;
    });
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(row('1'), { createNodeMock: () => ({}) }); });
    expect(read).not.toHaveBeenCalled();
    const slot = tree.root.findByProps({ testID: 'dot-report-card' });
    await act(async () => show());
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(tree.root.findByProps({ testID: 'dot-report-card' })).toBe(slot);
    await act(async () => tree.update(row('1')));
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => tree.update(row('2')));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => tree.update(row('2', 'two')));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => show());
    expect(read).toHaveBeenLastCalledWith(scope, { eventId: 'event', taskIds: ['two'] });
    await act(async () => tree.unmount());
});

it('loads immediately when the browser has no visibility observer', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', undefined);
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(row('1')); });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => tree.unmount());
});

it('renders only referenced summaries before workspace readiness and gates actions on the original binding', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', undefined);
    const summary = { id: 'one', title: '首屏标题', projectID: 'project', at: new Date().toISOString() };
    const open = vi.fn();
    const taskIds = ['one', 'one', 'two'];
    const render = (pending: boolean, ordinary = false) => React.createElement(DotInboxContext.Provider,
        { value: { scope, revision: '1', pending, open, pin: vi.fn(), actions: () => null } },
        React.createElement(MessageInbox, { message: { kind: 'agent-text', text: 'report', id: 'm', createdAt: 1,
            meta: ordinary ? {} : { dotReport: { eventId: 'event', taskIds, summaries: [summary] } },
        } as AgentTextMessage }));
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(render(true)); });
    const slots = () => tree.root.findAllByProps({ testID: 'dot-report-card' });
    const buttons = () => tree.root.findAllByProps({ accessibilityLabel: '查看原报告' });
    const before = slots();
    expect(before).toHaveLength(2);
    expect(JSON.stringify(tree.toJSON())).toContain(summary.title);
    expect(buttons()).toHaveLength(0);
    expect(read).not.toHaveBeenCalled();
    read.mockResolvedValueOnce([summary]);
    await act(async () => tree.update(render(false)));
    expect(read).toHaveBeenCalledWith(scope, { eventId: 'event', taskIds });
    expect(slots()[0]).toBe(before[0]);
    expect(slots()[1]).toBe(before[1]);
    expect(buttons()).toHaveLength(1);
    buttons()[0].props.onPress();
    expect(open).toHaveBeenCalledWith('one');
    expect(JSON.stringify(tree.toJSON())).toContain('部分回报无法核对');
    await act(async () => tree.update(render(false, true)));
    expect(slots()).toHaveLength(0);
    await act(async () => tree.unmount());
});
