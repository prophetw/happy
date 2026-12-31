import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import type { FileDot } from './dotFileBrowser';
import { readDotDirectory, useDotFilePages } from './useDotFilePages';

const rpc = vi.hoisted(() => ({ files: vi.fn(), images: vi.fn(), directory: vi.fn(), discover: vi.fn() }));
vi.mock('react-native', () => ({ AppState: { currentState: 'active' } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'request' }));
vi.mock('@/sync/dotFiles', () => ({ listDotFiles: rpc.files }));
vi.mock('@/sync/dotsWorkspaceRead', () => ({ accountOutputPage: rpc.images, readDotsWorkspace: rpc.directory }));
vi.mock('@/sync/sync', () => ({ sync: { encryption: {}, refreshDotsSessions: vi.fn(), ensureSessionReady: vi.fn() } }));
vi.mock('@/sync/storage', () => ({ storage: { getState: () => ({ sessions: {} }) } }));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => 'server' }));
vi.mock('@/sync/testloopDotsEntry', () => ({ discoverDotsWorkspaces: rpc.discover }));

const choices = vi.fn();
const sources = [{ workspaceId: 'w', sessionId: 's' }, { workspaceId: 'offline', sessionId: 'gone' }];
const dot = { ...sources[0], dotId: 'a', dotSessionId: 'chat' } as FileDot;
function Probe({ selected }: { selected?: FileDot }) {
    const { data } = useDotFilePages(selected, sources, true, '', 0, choices);
    return JSON.stringify(data);
}

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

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

it('requests 128KB list snapshots, streams available dots before an offline workspace settles, and falls back to cached sessions if refresh fails', async () => {
    rpc.discover.mockRejectedValueOnce(Error('dots_entry_timeout')).mockResolvedValueOnce({
        canceled: false,
        unresolved: 0,
        workspaces: [
            { sessionId: 'offline-ws', workspaceId: 'w-off', archived: false, active: false },
            { sessionId: 'online-ws', workspaceId: 'w-on', archived: false, active: true },
            { sessionId: 'archived-ws', workspaceId: 'w-arc', archived: true, active: false },
        ],
    });
    let rejectOffline!: (err: Error) => void;
    rpc.directory.mockImplementation((sessionId: string) => {
        if (sessionId === 'online-ws') {
            return Promise.resolve({ dots: [{ id: 'd1', sessionId: 'chat-1', name: '在线助理' }] });
        }
        return new Promise((_resolve, reject) => { rejectOffline = reject; });
    });

    const progress: any[] = [];
    const pending = readDotDirectory(undefined, () => true, update => progress.push(update));
    await vi.waitFor(() => expect(progress).toHaveLength(1));
    // Active workspace is prioritized, returns immediately, and passes archiveSessionIds for 128KB budget.
    expect(rpc.directory).toHaveBeenCalledWith('online-ws', expect.objectContaining({
        action: 'list', workspaceId: 'w-on', archiveSessionIds: ['online-ws'],
    }));
    expect(progress[0]).toMatchObject({
        pending: true,
        partial: true,
        dots: [expect.objectContaining({ dotId: 'd1', name: '在线助理', sessionId: 'online-ws' })],
    });

    rejectOffline(Error('dots_read_timeout'));
    const final = await pending;
    expect(final.pending).toBeUndefined();
    expect(final.partial).toBe(true);
    expect(final.dots).toHaveLength(1);
    expect(final.dots[0]).toMatchObject({ dotId: 'd1', name: '在线助理' });
});
