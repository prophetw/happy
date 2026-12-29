import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import type { FileDot } from './dotFileBrowser';
import { useDotFilePages } from './useDotFilePages';

const rpc = vi.hoisted(() => ({ files: vi.fn(), images: vi.fn(), directory: vi.fn() }));
vi.mock('react-native', () => ({ AppState: { currentState: 'active' } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'request' }));
vi.mock('@/sync/dotFiles', () => ({ listDotFiles: rpc.files }));
vi.mock('@/sync/dotsWorkspaceRead', () => ({ accountOutputPage: rpc.images, readDotsWorkspace: rpc.directory }));
vi.mock('@/sync/sync', () => ({ sync: { encryption: {} } }));
vi.mock('@/sync/storage', () => ({ storage: {} }));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => 'server' }));
vi.mock('@/sync/testloopDotsEntry', () => ({}));

const choices = vi.fn();
const sources = [{ workspaceId: 'w', sessionId: 's' }, { workspaceId: 'offline', sessionId: 'gone' }];
const dot = { ...sources[0], dotId: 'a', dotSessionId: 'chat' } as FileDot;
function Probe({ selected }: { selected?: FileDot }) {
    const { data } = useDotFilePages(selected, sources, true, '', 0, choices);
    return JSON.stringify(data);
}

afterEach(() => { vi.unstubAllGlobals(); });

it('ignores late replies after a scope switch, preserves available files and rejects a stale chat binding', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let finish!: (value: unknown) => void;
    rpc.directory.mockResolvedValueOnce({ dots: [{ id: 'other', sessionId: 'elsewhere', name: 'Other' }] })
        .mockRejectedValueOnce(Error('offline'));
    rpc.files.mockResolvedValueOnce({ items: ['old'] }).mockResolvedValueOnce({ items: ['local'] });
    rpc.images.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
        .mockResolvedValueOnce({ items: [{ dotSessionId: 'rotated' }, { dotSessionId: 'chat' }] });
    let view: any;
    await act(async () => { view = create(React.createElement(Probe)); });
    expect(choices.mock.calls[0][0]).toMatchObject([{ dotId: 'other', sessionId: 's' }]);
    await act(async () => { view.update(React.createElement(Probe, { selected: dot })); });
    await act(async () => { finish({ items: [{ dotSessionId: 'elsewhere' }] }); });
    expect(JSON.parse(view.toJSON())).toMatchObject({
        partial: true, images: [{ dotSessionId: 'chat' }], pages: [{ dot, list: { items: ['local'] } }],
    });
    expect(rpc.images).toHaveBeenLastCalledWith([dot], 'request', 'a', undefined);
    await act(async () => { view.unmount(); });
});
