import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { TESTLOOP_DOTS_PREFIX, testloopDotsCommand } from '@/sync/testloopDots';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const dotId = '55555555-5555-4555-8555-555555555555';
const clearId = '33333333-3333-4333-8333-333333333333';
const deleteId = '44444444-4444-4444-8444-444444444444';
const listId = '66666666-6666-4666-8666-666666666666';
const dot = { id: dotId, name: '写作助理', instruction: '整理通知', sessionId: 'dot-session', status: 'active' as const };
const clearRequest = { schemaVersion: 1 as const, requestId: clearId, action: 'clear' as const, dotId };
const deleteRequest = { schemaVersion: 1 as const, requestId: deleteId, action: 'delete' as const, dotId };
const mocks = vi.hoisted(() => ({
    messages: [] as any[], values: [] as any[], sendMessage: vi.fn(), ensureSessionReady: vi.fn(),
    archive: vi.fn(), updateIdentity: vi.fn(), read: vi.fn(), completed: vi.fn(), followups: vi.fn(), loaded: false, token: 'token',
    rpc: vi.fn(), valuesOnDisk: new Map<string, string>(), encryptions: new Map<string, any>(), failStorage: false,
    extraSessions: {} as Record<string, any>,
    inspectSessionById: undefined as ((id: string) => Promise<any>) | undefined,
    foreground: true, active: true, realtime: 'connected', socket: 'connected', workVisible: false, detail: false,
}));

vi.mock('expo-crypto', () => ({ randomUUID: () => listId }));
vi.mock('@react-navigation/native', async () => {
    const module = await import('react'); return { useFocusEffect: (callback: () => void) => module.useEffect(callback, [callback]) };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({
    credentials: { token: mocks.token, secret: 'secret' }, isAuthenticated: true,
}) }));
vi.mock('@/hooks/useSessionVisibility', () => ({ useSessionVisibility: vi.fn() }));
vi.mock('@/sync/serverConfig', () => ({ getServerUrl: () => 'https://test.invalid' }));
vi.mock('@/sync/apiSocket', () => ({ apiSocket: { sessionRPC: mocks.rpc } }));
vi.mock('react-native-mmkv', () => ({ MMKV: class {
    getString(key: string) { return mocks.valuesOnDisk.get(key); }
    getAllKeys() { return [...mocks.valuesOnDisk.keys()]; }
    set(key: string, value: string) { if (mocks.failStorage) throw new Error('disk full'); mocks.valuesOnDisk.set(key, value); }
    delete(key: string) { mocks.valuesOnDisk.delete(key); }
} }));
vi.mock('@/sync/storage', () => ({
    useAppIsActive: () => mocks.foreground,
    useRealtimeStatus: () => mocks.realtime,
    useSocketStatus: () => ({ status: mocks.socket }),
    useSessionMessages: () => ({ messages: mocks.messages, isLoaded: mocks.loaded }),
    storage: { getState: () => ({ sessions: {
        'workspace-session': { id: 'workspace-session', active: true, metadata: { testloopDots: {
            schemaVersion: 1, kind: 'workspace', workspaceId,
        } } },
        'dot-session': { id: 'dot-session', active: true, metadata: { lifecycleState: 'running', testloopDots: {
            schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'workspace-session', dotId,
        } } },
        ...mocks.extraSessions,
    } }) },
}));
vi.mock('@/sync/sync', () => ({ sync: {
    get encryption() {
        if (!mocks.encryptions.has(mocks.token)) mocks.encryptions.set(mocks.token, {
            anonID: mocks.token, encryptRaw: async (value: unknown) => JSON.stringify(value), decryptRaw: async (value: string) => JSON.parse(value),
        });
        return mocks.encryptions.get(mocks.token);
    },
    getCredentials: () => ({ token: mocks.token, secret: 'secret' }),
    sendMessage: mocks.sendMessage, ensureSessionReady: mocks.ensureSessionReady,
    get inspectSessionById() { return mocks.inspectSessionById; },
} }));
vi.mock('@/sync/ops', () => ({ sessionArchiveTestloopDot: mocks.archive, sessionUpdateDotIdentity: mocks.updateIdentity }));

vi.mock('@/sync/dotsWorkspaceRead', () => ({ readDotsWorkspace: mocks.read, readCompletedWork: mocks.completed, readManualFollowups: mocks.followups }));

import { useDotsWorkspace } from './useDotsWorkspace';

function Harness({ index = 0 }: { index?: number }) {
    const value = useDotsWorkspace('workspace-session', workspaceId, mocks.active, mocks.detail ? dotId : undefined, mocks.workVisible);
    mocks.values[index] = value;
    return null;
}

beforeAll(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const original = console.error;
    vi.spyOn(console, 'error').mockImplementation((message?: unknown, ...args: unknown[]) => {
        if (typeof message === 'string' && message.startsWith('react-test-renderer is deprecated')) return;
        original(message, ...args);
    });
});
afterAll(() => vi.restoreAllMocks());
let accountSequence = 0;
beforeEach(() => {
    mocks.messages = [];
    mocks.detail = false; mocks.workVisible = false;
    mocks.loaded = false; mocks.token = `token-${++accountSequence}`;
    mocks.valuesOnDisk.clear(); mocks.encryptions.clear(); mocks.failStorage = false;
    mocks.extraSessions = {};
    mocks.inspectSessionById = undefined;
    mocks.foreground = true; mocks.active = true; mocks.realtime = 'disconnected'; mocks.socket = 'connected';
    mocks.rpc.mockReset().mockImplementation(async (_session, _method, request) => ({ ok: true, data: {
        schemaVersion: 1, workspaceId, requestId: request.command.requestId, status: 'queued', error: null,
    } }));
    mocks.read.mockReset().mockImplementation(async (_session, request) => ({
        schemaVersion: 1, workspaceId, revision: 0, requestId: request.requestId, ok: true, dots: [],
    }));
    mocks.values = [];
    mocks.sendMessage.mockReset().mockResolvedValue(true);
    mocks.ensureSessionReady.mockReset().mockResolvedValue(undefined);
    mocks.archive.mockReset().mockResolvedValue(undefined);
    mocks.updateIdentity.mockReset().mockResolvedValue(undefined);
});

const command = (request: typeof clearRequest | typeof deleteRequest) => ({
    kind: 'user-text', id: `command-${request.action}`, createdAt: 1, text: testloopDotsCommand(request),
});
const receipt = (requestId: string, revision: number, dots: unknown[], extra = {}, id = `receipt-${requestId}-${revision}`) => ({
    kind: 'agent-text', id, createdAt: revision + 10, meta: { sentFrom: 'testloop-assistant' },
    text: TESTLOOP_DOTS_PREFIX + JSON.stringify({ schemaVersion: 1, workspaceId, revision, requestId, ok: true, dots, ...extra }),
});
const render = async (indexes = [0]) => {
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
        renderer = create(React.createElement(React.Fragment, null, indexes.map(index => React.createElement(Harness, { key: index, index }))));
    });
    return renderer;
};
const update = async (renderer: ReturnType<typeof create>, indexes = [0]) => act(async () => {
    renderer.update(React.createElement(React.Fragment, null, indexes.map(index => React.createElement(Harness, { key: index, index }))));
});

it('applies a management RPC receipt immediately without sending or waiting for chat messages', async () => {
    const request = { schemaVersion: 1 as const, requestId: clearId, action: 'create' as const, name: dot.name, instruction: dot.instruction };
    mocks.rpc.mockResolvedValue({ ok: true, data: { schemaVersion: 1, workspaceId, requestId: clearId, status: 'applied', error: null,
        snapshot: { schemaVersion: 1, workspaceId, revision: 1, requestId: clearId, ok: true, dots: [dot] },
    } });
    const renderer = await render();
    await act(async () => { await mocks.values[0].submit(request); });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(mocks.values[0].projection.snapshot.dots).toEqual([dot]);
    expect(mocks.values[0].notice).toContain('已创建');
    expect(mocks.messages).toEqual([]);
    await act(async () => renderer.unmount());
});

it('finds cross-device deletion proofs in bounded batches without requiring command chat history', async () => {
    const deletedId = '77777777-7777-4777-8777-777777777777';
    for (let index = 1; index <= 51; index++) {
        const id = `old-session-${index}`;
        mocks.extraSessions[id] = { id, active: true, metadata: { testloopDots: {
            schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'workspace-session', dotId: deletedId,
        } } };
    }
    mocks.extraSessions.foreign = { id: 'foreign', metadata: { testloopDots: { schemaVersion: 1, kind: 'dot',
        workspaceId: deletedId, workspaceSessionId: 'workspace-session', dotId: deletedId } } };
    mocks.read.mockImplementation(async (_session, request) => ({ schemaVersion: 1, workspaceId, revision: 5, requestId: request.requestId, ok: true, dots: [dot],
        deletedDots: request.archiveSessionIds?.includes('old-session-51')
            ? [{ requestId: deleteId, revision: 4, id: deletedId, sessionId: 'old-session-51' }] : [],
    }));
    const renderer = await render();
    const batches = mocks.read.mock.calls.map(([_session, request]) => request.archiveSessionIds ?? []);
    expect(batches.map(batch => batch.length)).toEqual([50, 2]);
    expect(new Set(batches.flat()).size).toBe(52);
    expect(batches.flat()).not.toContain('foreign');
    expect(mocks.archive).toHaveBeenCalledExactlyOnceWith('old-session-51', deletedId);
    expect(mocks.values[0].notice).toBeNull();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

const applied = (requestId: string, revision = 1, dots: unknown[] = [dot], extra = {}) => ({
    ok: true, data: { schemaVersion: 1, workspaceId, requestId, status: 'applied', error: null,
        snapshot: { schemaVersion: 1, workspaceId, revision, requestId, ok: true, dots, ...extra } },
});
const writeCalls = () => mocks.rpc.mock.calls.filter(([, method]) => method === 'testloop-dots-command');
const readReceipt = async (requestId: string, response: unknown) => {
    mocks.rpc.mockResolvedValueOnce(response);
    await act(async () => { await mocks.values[0].checkReceipt(requestId); });
};

it('automatically reads the restored original receipt with Relay connected and voice disconnected', async () => {
    mocks.realtime = 'disconnected';
    mocks.valuesOnDisk.set(JSON.stringify([mocks.token, 'https://test.invalid', 'workspace-session', workspaceId]),
        JSON.stringify({ schemaVersion: 1, serverUrl: 'https://test.invalid', sessionId: 'workspace-session',
            workspaceId, command: clearRequest }));
    mocks.rpc.mockResolvedValue(applied(clearId));
    const renderer = await render();
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(mocks.rpc).toHaveBeenCalledWith('workspace-session', 'testloop-dots-read',
        { schemaVersion: 1, workspaceId, action: 'receipt', command: clearRequest });
    expect(writeCalls()).toHaveLength(0);
    expect(mocks.values[0].projection.receipts[clearId]?.ok).toBe(true);
    await act(async () => renderer.unmount());
});

it('polls an original processing request while voice is disconnected and settles when its ledger finishes', async () => {
    vi.useFakeTimers();
    mocks.realtime = 'disconnected';
    const renderer = await render();
    await act(async () => { await mocks.values[0].submit(clearRequest); });
    expect(mocks.values[0].pendingFor(dotId)?.request).toEqual(clearRequest);
    try {
        mocks.rpc.mockResolvedValueOnce(applied(clearId));
        await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
        expect(mocks.values[0].pendingCommands).toEqual([]);
        expect(writeCalls()).toHaveLength(1);
    } finally {
        await act(async () => renderer.unmount());
        vi.useRealTimers();
    }
});

it('restores a lost-response command and reads its original receipt without writing after reload', async () => {
    mocks.rpc.mockRejectedValueOnce(new Error('response lost'));
    let renderer = await render();
    await act(async () => { await mocks.values[0].submit(clearRequest); });
    expect(mocks.values[0].pendingFor(dotId)?.request).toEqual(clearRequest);
    await act(async () => renderer.unmount());
    renderer = await render();
    expect(mocks.values[0].pendingFor(dotId)?.request).toEqual(clearRequest);
    await readReceipt(clearId, applied(clearId));
    expect(mocks.rpc).toHaveBeenLastCalledWith('workspace-session', 'testloop-dots-read',
        { schemaVersion: 1, workspaceId, action: 'receipt', command: clearRequest });
    expect(writeCalls()).toHaveLength(1);
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(mocks.values[0].notice).toContain('已清空');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('keeps two targets independent and reconciles the remaining original request on reconnect', async () => {
    const other = { ...dot, id: '77777777-7777-4777-8777-777777777777', name: 'B', sessionId: 'other-session' };
    const second = { ...clearRequest, dotId: other.id, requestId: deleteId };
    let finishA!: (reply: unknown) => void;
    mocks.rpc.mockImplementationOnce(() => new Promise(resolve => { finishA = resolve; }));
    const renderer = await render();
    await act(async () => { void mocks.values[0].submit(clearRequest); });
    await act(async () => { await mocks.values[0].submit(second); });
    expect(mocks.values[0].pendingCommands.map(({ request }: { request: { requestId: string } }) => request.requestId))
        .toEqual([clearId, deleteId]);
    await act(async () => { expect(await mocks.values[0].submit({ ...clearRequest, requestId: listId })).toBe(false); });
    await act(async () => finishA(applied(clearId, 2, [dot, other])));
    expect(mocks.values[0].pendingFor(dotId)).toBeUndefined();
    expect(mocks.values[0].pendingFor(other.id)?.request).toEqual(second);
    await readReceipt(deleteId, applied(clearId, 2, [dot, other]));
    expect(mocks.values[0].pendingFor(other.id)?.message).toContain('暂时无法核对');

    mocks.socket = 'disconnected'; await update(renderer);
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: { schemaVersion: 1, workspaceId, requestId: deleteId,
        status: 'rejected', error: 'dot_clear_refused' } });
    mocks.socket = 'connected'; await update(renderer);
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(mocks.values[0].errorFor(other.id)).toContain('dot_clear_refused');
    expect(mocks.values[0].projection.receipts[clearId]?.ok).toBe(true);
    expect(mocks.values[0].projection.receipts[deleteId]?.ok).toBe(false);
    expect(writeCalls()).toHaveLength(2);
    await act(async () => renderer.unmount());
});

it('does not send a command if its recovery intent cannot be saved', async () => {
    const renderer = await render();
    mocks.failStorage = true;
    await act(async () => { expect(await mocks.values[0].submit(clearRequest)).toBe(false); });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(mocks.values[0].error).toContain('未发送新操作');
    await act(async () => renderer.unmount());
});

it('keeps a successful receipt through blur and consumes it when the same workspace returns', async () => {
    let finish!: (reply: unknown) => void;
    mocks.rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const renderer = await render();
    await act(async () => { void mocks.values[0].submit(clearRequest); });
    mocks.active = false; await update(renderer);
    await act(async () => finish({ ok: true, data: { schemaVersion: 1, workspaceId, requestId: clearId, status: 'applied', error: null,
        snapshot: { schemaVersion: 1, workspaceId, revision: 1, requestId: clearId, ok: true, dots: [dot] },
    } }));
    mocks.active = true; await update(renderer);
    expect(mocks.values[0].projection.snapshot.dots).toEqual([dot]);
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(writeCalls()).toHaveLength(1);
    await act(async () => renderer.unmount());
});

it('recovers an old chat command from the ledger before history reloads', async () => {
    mocks.loaded = true; mocks.messages = [command(clearRequest)];
    let renderer = await render();
    expect(mocks.values[0].pendingFor(dotId)?.request).toEqual(clearRequest);
    mocks.messages = [command(clearRequest), receipt(clearId, 1, [dot])];
    await update(renderer);
    expect(mocks.values[0].pendingFor(dotId)?.request).toEqual(clearRequest);
    await readReceipt(clearId, applied(clearId));
    expect(mocks.values[0].pendingCommands).toEqual([]);
    await act(async () => renderer.unmount());
    mocks.loaded = false; mocks.messages = [];
    renderer = await render();
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(mocks.values[0].projection.snapshot.dots).toEqual([dot]);
    expect(writeCalls()).toHaveLength(0);
    await act(async () => renderer.unmount());
});

it('does not replace a new account pending command with an old account response', async () => {
    let finish!: (reply: unknown) => void;
    mocks.rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const renderer = await render();
    await act(async () => { void mocks.values[0].submit(clearRequest); });
    mocks.token = 'second-command-account'; await update(renderer);
    await act(async () => { await mocks.values[0].submit(deleteRequest); });
    await act(async () => finish({ ok: true, data: { schemaVersion: 1, workspaceId, requestId: clearId, status: 'applied', error: null,
        snapshot: { schemaVersion: 1, workspaceId, revision: 1, requestId: clearId, ok: true, dots: [dot] },
    } }));
    expect(mocks.values[0].pendingFor(dotId)?.request).toEqual(deleteRequest);
    expect(mocks.values[0].projection.receipts[clearId]).toBeUndefined();
    expect(mocks.values[0].notice).toBeNull();
    await act(async () => renderer.unmount());
});

it('does not mirror an accepted rename after its account changed while the session was loading', async () => {
    let finish!: () => void;
    mocks.ensureSessionReady.mockImplementation((id: string) => id === 'dot-session' ? new Promise<void>(resolve => { finish = resolve; }) : Promise.resolve());
    const request = { schemaVersion: 1 as const, requestId: clearId, action: 'update' as const, dotId, name: '新名字', instruction: '新职责' };
    mocks.rpc.mockResolvedValue({ ok: true, data: { schemaVersion: 1, workspaceId, requestId: clearId, status: 'applied', error: null,
        snapshot: { schemaVersion: 1, workspaceId, revision: 1, requestId: clearId, ok: true, dots: [{ ...dot, name: '新名字', instruction: '新职责' }] },
    } });
    const renderer = await render();
    await act(async () => { await mocks.values[0].submit(request); });
    mocks.token = 'second-rename-account'; await update(renderer);
    await act(async () => finish());
    expect(mocks.updateIdentity).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('does not mirror an older rename after a newer accepted rename finishes loading first', async () => {
    const finishes: (() => void)[] = [];
    mocks.ensureSessionReady.mockImplementation((id: string) => id === 'dot-session'
        ? new Promise<void>(resolve => { finishes.push(resolve); }) : Promise.resolve());
    let revision = 0;
    mocks.rpc.mockImplementation(async (_session, _method, { command: request }) => ({ ok: true, data: {
        schemaVersion: 1, workspaceId, requestId: request.requestId, status: 'applied', error: null,
        snapshot: { schemaVersion: 1, workspaceId, revision: ++revision, requestId: request.requestId, ok: true,
            dots: [{ ...dot, name: request.name, instruction: request.instruction }] },
    } }));
    const renderer = await render();
    await act(async () => { await mocks.values[0].submit({ schemaVersion: 1, requestId: clearId, action: 'update', dotId, name: '名称 A', instruction: '职责 A' }); });
    await act(async () => { await mocks.values[0].submit({ schemaVersion: 1, requestId: deleteId, action: 'update', dotId, name: '名称 B', instruction: '职责 B' }); });
    expect(finishes).toHaveLength(2);
    await act(async () => finishes[1]());
    expect(mocks.updateIdentity).toHaveBeenCalledExactlyOnceWith(dot.sessionId, '名称 B', '职责 B');
    await act(async () => finishes[0]());
    expect(mocks.updateIdentity).toHaveBeenCalledTimes(1);
    expect(mocks.values[0].projection.snapshot.dots[0].name).toBe('名称 B');
    await act(async () => renderer.unmount());
});

it('announces clear only while the current host projection retains the same Dot/session binding', async () => {
    const renderer = await render();
    await act(async () => { await mocks.values[0].submit(clearRequest); });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.rpc).toHaveBeenCalledWith('workspace-session', 'testloop-dots-command', {
        schemaVersion: 1, workspaceId, command: clearRequest,
    });
    mocks.messages = [command(clearRequest), receipt(clearId, 1, [dot])];
    await update(renderer);
    expect(mocks.values[0].pendingFor(dotId)?.request).toEqual(clearRequest);
    await readReceipt(clearId, applied(clearId));
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(mocks.values[0].error).toBeNull();
    expect(mocks.values[0].notice).toContain('已清空旧聊天并重置模型上下文');
    expect(mocks.archive).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('keeps historical deletion receipts silent while still reconciling the local archive', async () => {
    mocks.messages = [command(deleteRequest), receipt(deleteId, 2, [], { deletedDot: { id: dotId, sessionId: dot.sessionId } })];
    const renderer = await render();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(mocks.archive).toHaveBeenCalledExactlyOnceWith('dot-session', dotId);
    expect(mocks.values[0].notice).toBeNull();
    await act(async () => renderer.unmount());
});

it('waits for the latest projection before confirming deletion, then separately retries a failed archive mirror', async () => {
    const renderer = await render();
    await act(async () => { await mocks.values[0].submit(deleteRequest); });
    mocks.messages = [
        command(deleteRequest),
        receipt(deleteId, 2, [], { deletedDot: { id: dotId, sessionId: dot.sessionId } }),
        receipt(listId, 3, [dot]),
    ];
    await update(renderer);
    await readReceipt(deleteId, applied(deleteId, 2, [], { deletedDot: { id: dotId, sessionId: dot.sessionId } }));
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(mocks.values[0].error).toContain('等待最新列表确认目标已消失');
    expect(mocks.values[0].notice).toBeNull();
    expect(mocks.archive).not.toHaveBeenCalled();

    mocks.messages = [...mocks.messages, receipt(listId, 4, [], {}, 'latest-without-dot')];
    mocks.archive.mockRejectedValueOnce(new Error('metadata failed'));
    await update(renderer);
    expect(mocks.values[0].error).toBeNull();
    expect(mocks.values[0].notice).toContain('已删除 Dot');
    expect(mocks.ensureSessionReady).toHaveBeenCalledWith('dot-session');
    expect(mocks.archive).toHaveBeenCalledExactlyOnceWith('dot-session', dotId);
    expect(mocks.values[0].archiveError).toContain('宿主已删除 Dot');

    await act(async () => { await mocks.values[0].retryArchive(); });
    expect(mocks.archive).toHaveBeenCalledTimes(2);
    expect(mocks.values[0].archiveError).toBeNull();
    expect(mocks.values[0].notice).toContain('已删除 Dot');
    await act(async () => renderer.unmount());
});

it('shares one in-flight archive attempt by dotId across workspace observers', async () => {
    let finish!: () => void;
    mocks.archive.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    mocks.messages = [command(deleteRequest), receipt(deleteId, 2, [], { deletedDot: { id: dotId, sessionId: dot.sessionId } })];
    const renderer = await render([0, 1]);
    expect(mocks.archive).toHaveBeenCalledExactlyOnceWith('dot-session', dotId);
    expect(mocks.values[0].archivePending).toBe(true);
    expect(mocks.values[1].archivePending).toBe(true);
    await act(async () => { finish(); });
    expect(mocks.values[0].archivePending).toBe(false);
    expect(mocks.values[1].archivePending).toBe(false);
    expect(mocks.values[0].archiveError).toBeNull();
    expect(mocks.values[1].archiveError).toBeNull();
    await act(async () => renderer.unmount());
});

it('keeps archive attempts and completion state isolated when the account changes', async () => {
    const finishes: (() => void)[] = [];
    mocks.archive.mockImplementation(() => new Promise<void>(resolve => { finishes.push(resolve); }));
    mocks.messages = [command(deleteRequest), receipt(deleteId, 2, [], { deletedDot: { id: dotId, sessionId: dot.sessionId } })];
    const renderer = await render();
    mocks.token = 'second-archive-account'; await update(renderer);
    expect(mocks.archive).toHaveBeenCalledTimes(2);
    await act(async () => finishes[0]());
    expect(mocks.values[0].archivePending).toBe(true);
    await act(async () => finishes[1]());
    expect(mocks.values[0].archivePending).toBe(false);
    await act(async () => renderer.unmount());
});


it('opens with a read RPC instead of a chat command, without waiting for chat history', async () => {
    mocks.read.mockResolvedValue({ schemaVersion: 1, workspaceId, revision: 1, requestId: listId, ok: true, dots: [dot] });
    const renderer = await render();
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(mocks.values[0].projection.snapshot.dots).toEqual([dot]);
    await act(async () => renderer.unmount());
});

it('keeps cached directory and mutations usable during a slow refresh and retains it on read failure', async () => {
    let reject!: (error: Error) => void;
    mocks.messages = [receipt(listId, 1, [dot])];
    mocks.read.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    const renderer = await render();
    expect(mocks.values[0].projection.snapshot.dots).toEqual([dot]);
    expect(mocks.values[0].refreshing).toBe(true);
    expect(mocks.values[0].pendingCommands).toEqual([]);
    await act(async () => reject(new Error('offline')));
    expect(mocks.values[0].projection.snapshot.dots).toEqual([dot]);
    expect(mocks.values[0].refreshing).toBe(false);
    expect(mocks.values[0].error).toContain('刷新');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('does not let a late read resurrect a Dot removed by a newer mutation receipt', async () => {
    let finish!: (value: unknown) => void;
    mocks.read.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    mocks.messages = [receipt(listId, 1, [dot])];
    const renderer = await render();
    await act(async () => { await mocks.values[0].submit(deleteRequest); });
    mocks.messages = [command(deleteRequest), receipt(deleteId, 2, [], { deletedDot: { id: dotId, sessionId: dot.sessionId } })];
    await update(renderer);
    await readReceipt(deleteId, applied(deleteId, 2, [], { deletedDot: { id: dotId, sessionId: dot.sessionId } }));
    await act(async () => finish({ schemaVersion: 1, workspaceId, revision: 1, requestId: listId, ok: true, dots: [dot] }));
    expect(mocks.values[0].projection.snapshot.dots).toEqual([]);
    expect(mocks.values[0].notice).toContain('已删除');
    await act(async () => renderer.unmount());
});


it('deduplicates refreshes and ignores an old account response after credentials change', async () => {
    let finish!: (value: unknown) => void;
    mocks.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const renderer = await render();
    await act(async () => { void mocks.values[0].refresh(); void mocks.values[0].refresh(); });
    expect(mocks.read).toHaveBeenCalledTimes(1);
    mocks.token = 'different-account'; mocks.messages = [];
    mocks.read.mockResolvedValue({ schemaVersion: 1, workspaceId, revision: 2, requestId: listId, ok: true, dots: [] });
    await update(renderer);
    await act(async () => finish({ schemaVersion: 1, workspaceId, revision: 1, requestId: listId, ok: true, dots: [dot] }));
    expect(mocks.values[0].projection.snapshot.dots).toEqual([]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('polls only visible active detail, coalesces slow reads and marks old replies stale until a fresh terminal read', async () => {
    vi.useFakeTimers();
    mocks.detail = true;
    const snapshot = (recordRevision: number, status = 'running', notificationRetryAt?: string) => ({
        schemaVersion: 1, workspaceId, revision: 1, requestId: listId, ok: true, dots: [dot],
        workbench: { schemaVersion: 1, revision: 1, recordRevision, asOf: new Date().toISOString(), dots: [],
            detail: { dotId, tasks: [], selectedTask: { id: clearId, status, notificationRetryAt }, memory: null } },
    });
    const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    mocks.read.mockResolvedValue(snapshot(2));
    const renderer = await render();
    try {
        await tick();
        expect(mocks.read).toHaveBeenCalledTimes(1);
        mocks.workVisible = true;
        await update(renderer);
        await act(async () => { await mocks.values[0].selectWorkTask(clearId); });
        let resolve!: (value: unknown) => void;
        mocks.read.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
        await tick();
        await tick();
        expect(mocks.read).toHaveBeenCalledTimes(3);
        const request = mocks.read.mock.calls.at(-1)![1];
        expect(request).toMatchObject({ action: 'inspect', dotId, workView: { taskId: clearId } });
        expect(request.archiveSessionIds).toBeUndefined();
        await act(async () => resolve(snapshot(1, 'completed')));
        expect(mocks.values[0].stale).toBe(true);
        expect(mocks.values[0].projection.details[dotId].data.selectedTask.status).toBe('running');
        mocks.foreground = false; await update(renderer); await tick();
        expect(mocks.read).toHaveBeenCalledTimes(3);
        mocks.read.mockRejectedValueOnce(new Error('offline'));
        mocks.foreground = true; await update(renderer);
        expect(mocks.values[0].stale).toBe(true);
        mocks.read.mockResolvedValue(snapshot(3, 'completed', new Date().toISOString()));
        await tick();
        expect(mocks.values[0].stale).toBe(false);
        expect(mocks.values[0].projection.details[dotId].data.selectedTask.status).toBe('completed');
        mocks.read.mockResolvedValue(snapshot(4, 'completed'));
        await tick();
        await tick();
        expect(mocks.read).toHaveBeenCalledTimes(6);
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    } finally {
        await act(async () => renderer.unmount());
        vi.useRealTimers();
    }
});

it('bounds preparation, recovers on refresh and discards the first late completion', async () => {
    vi.useFakeTimers();
    try {
        let release!: () => void;
        mocks.ensureSessionReady.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
        const renderer = await render();
        await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
        expect(mocks.values[0].error).toContain('加载工作台超时');
        expect(mocks.read).not.toHaveBeenCalled();
        await act(async () => mocks.values[0].refresh());
        expect(mocks.values[0].ready).toBe(true);
        expect(mocks.values[0].error).toBeFalsy();
        await act(async () => release());
        expect(mocks.read).toHaveBeenCalledOnce();
        expect(mocks.rpc).not.toHaveBeenCalled();
        await act(async () => renderer.unmount());
    } finally { vi.useRealTimers(); }
});

it('bounds timeout retries and refreshes only the read on reconnect and resume', async () => {
    mocks.read.mockRejectedValueOnce(new Error('dots_read_timeout')).mockRejectedValueOnce(new Error('dots_read_timeout'));
    const renderer = await render();
    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(mocks.values[0].error).toContain('暂时无法刷新');
    mocks.socket = 'disconnected'; await update(renderer);
    mocks.socket = 'connected'; await update(renderer);
    expect(mocks.read).toHaveBeenCalledTimes(3);
    expect(mocks.values[0].error).toBeFalsy();
    mocks.foreground = false; await update(renderer);
    mocks.foreground = true; await update(renderer);
    expect(mocks.read).toHaveBeenCalledTimes(4);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('ignores a late directory reply belonging to the previous connection', async () => {
    let finish!: (value: unknown) => void;
    mocks.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const renderer = await render();
    mocks.socket = 'disconnected'; await update(renderer);
    mocks.socket = 'connected'; await update(renderer);
    await act(async () => finish({ schemaVersion: 1, workspaceId, revision: 999, requestId: listId, ok: true, dots: [dot] }));
    expect(mocks.values[0].projection.snapshot.dots).toHaveLength(0);
    await act(async () => renderer.unmount());
});

it('reproduces and fixes stale delete receipts for already-archived or authoritatively-missing sessions without false archive errors', async () => {
    const oldDotId = '88888888-8888-4888-8888-888888888888';
    const oldDeleteReq = { schemaVersion: 1 as const, requestId: deleteId, action: 'delete' as const, dotId: oldDotId };
    const scopeKey = JSON.stringify([mocks.token, 'https://test.invalid', 'workspace-session', workspaceId]);
    // Seed a settled delete receipt in browser localStorage for a deleted Dot whose session is outside top-150 (not in storage.sessions)
    mocks.valuesOnDisk.set(`${scopeKey}:${oldDotId}`, JSON.stringify({
        schemaVersion: 2, accountId: mocks.token, serverUrl: 'https://test.invalid', sessionId: 'workspace-session', workspaceId,
        command: oldDeleteReq,
        result: {
            schemaVersion: 1, workspaceId, requestId: deleteId, status: 'applied', error: null,
            snapshot: { schemaVersion: 1, workspaceId, revision: 2, requestId: deleteId, ok: true, dots: [dot],
                deletedDot: { id: oldDotId, sessionId: 'missing-session-on-relay' } },
        },
    }));
    mocks.read.mockResolvedValue({ schemaVersion: 1, workspaceId, revision: 5, requestId: listId, ok: true, dots: [dot] });
    // Authoritative missing session on Relay (e.g. deleted 2026-11-22)
    (mocks as any).inspectSessionById = vi.fn().mockResolvedValue('missing');
    let renderer = await render();
    expect(mocks.values[0].archiveError).toBeNull();
    expect(mocks.values[0].archiveIssues).toEqual([]);
    expect(mocks.archive).not.toHaveBeenCalled();
    // Remounting should not re-query the authoritatively reconciled deletion
    await act(async () => renderer.unmount());
    renderer = await render();
    expect((mocks as any).inspectSessionById).toHaveBeenCalledTimes(1);
    expect(mocks.values[0].archiveError).toBeNull();
    await act(async () => renderer.unmount());
});

it('distinguishes pre-enqueue rejection, unknown with bounded backoff + explicit abandon, and late receipts', async () => {
    vi.useFakeTimers();
    try {
        const updateReq = { schemaVersion: 1 as const, requestId: clearId, action: 'update' as const, dotId, name: 'E2E 独立测试 Dot', instruction: '测试职责' };
        // 1. Pre-enqueue host rejection settles immediately instead of getting stuck in pendingCommands
        mocks.rpc.mockResolvedValueOnce({ ok: false, error: 'assistant_dots_invalid_command' });
        let renderer = await render();
        await act(async () => { await mocks.values[0].submit(updateReq); });
        expect(mocks.values[0].pendingCommands).toEqual([]);
        expect(mocks.values[0].errorFor(dotId)).toContain('assistant_dots_invalid_command');

        // 2. Transport failure followed by host status=unknown stops infinite 5s polling and allows safe explicit abandon
        const secondUpdate = { ...updateReq, requestId: deleteId };
        mocks.rpc.mockRejectedValueOnce(new Error('transport lost'));
        mocks.rpc.mockResolvedValue({ ok: true, data: { schemaVersion: 1, workspaceId, requestId: deleteId, status: 'unknown', error: null } });
        await act(async () => { await mocks.values[0].submit(secondUpdate); });
        expect(mocks.values[0].pendingFor(dotId)?.status).toBe('unknown');
        expect(mocks.values[0].pendingFor(dotId)?.canAbandon).toBe(true);
        const receiptReadsBefore = mocks.rpc.mock.calls.filter(([, m]) => m === 'testloop-dots-read').length;
        // Advance 2 minutes: bounded backoff must stop instead of polling 24 times!
        await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
        const receiptReadsAfter = mocks.rpc.mock.calls.filter(([, m]) => m === 'testloop-dots-read').length;
        expect(receiptReadsAfter - receiptReadsBefore).toBeLessThanOrEqual(3);

        // Explicit abandon re-checks receipt first; if still unknown, clears local wait and refreshes directory
        const abandonResult = await act(async () => mocks.values[0].abandonPending(deleteId));
        expect(abandonResult).toEqual({ ok: true, outcome: 'abandoned' });
        expect(mocks.values[0].pendingCommands).toEqual([]);

        // Reload stays clean
        await act(async () => renderer.unmount());
        renderer = await render();
        expect(mocks.values[0].pendingCommands).toEqual([]);
        await act(async () => renderer.unmount());
    } finally {
        vi.useRealTimers();
    }
});

it('differentiates all archive reconciliation outcomes per Dot and never archives a mismatched or active Dot', async () => {
    const deletedA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const deletedB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const deletedC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const reqA = '12121212-1212-4121-8121-121212121212';
    const reqB = '23232323-2323-4232-8232-232323232323';
    const reqC = '34343434-3434-4343-8343-343434343434';
    const scopeKey = JSON.stringify([mocks.token, 'https://test.invalid', 'workspace-session', workspaceId]);
    const seedDeleted = (id: string, reqId: string, sid: string) => {
        mocks.valuesOnDisk.set(`${scopeKey}:${id}`, JSON.stringify({
            schemaVersion: 2, accountId: mocks.token, serverUrl: 'https://test.invalid', sessionId: 'workspace-session', workspaceId,
            command: { schemaVersion: 1, requestId: reqId, action: 'delete', dotId: id },
            result: {
                schemaVersion: 1, workspaceId, requestId: reqId, status: 'applied', error: null,
                snapshot: { schemaVersion: 1, workspaceId, revision: 2, requestId: reqId, ok: true, dots: [dot], deletedDot: { id, sessionId: sid } },
            },
        }));
    };
    seedDeleted(deletedA, reqA, 'sess-archived-beyond-150');
    seedDeleted(deletedB, reqB, 'sess-network-flaky');
    seedDeleted(deletedC, reqC, 'sess-wrong-binding');

    // sess-wrong-binding points to active dotId, NOT deletedC!
    mocks.extraSessions['sess-wrong-binding'] = {
        id: 'sess-wrong-binding', active: true,
        metadata: { lifecycleState: 'running', summary: { text: '另一个活跃 Dot' }, testloopDots: {
            schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'workspace-session', dotId,
        } },
    };

    let flakyCalls = 0;
    mocks.inspectSessionById = vi.fn(async (sid: string) => {
        if (sid === 'sess-archived-beyond-150') {
            mocks.extraSessions[sid] = {
                id: sid, active: false,
                metadata: { lifecycleState: 'archived', summary: { text: '历史已归档 Dot' }, testloopDots: {
                    schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'workspace-session', dotId: deletedA,
                } },
            };
            return 'ready';
        }
        if (sid === 'sess-network-flaky') {
            flakyCalls++;
            if (flakyCalls === 1) return 'network_error';
            return 'unauthorized';
        }
        if (sid === 'sess-wrong-binding') return 'ready';
        return 'unloaded';
    });

    mocks.read.mockResolvedValue({ schemaVersion: 1, workspaceId, revision: 5, requestId: listId, ok: true, dots: [dot] });
    const renderer = await render();

    // deletedA already archived -> no issue, no archive write!
    // deletedB network_error -> retryable issue
    // deletedC binding_mismatch -> non-retryable issue, NEVER archived!
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(mocks.values[0].archiveIssues.find((i: any) => i.dotId === deletedA)).toBeUndefined();
    const issueB = mocks.values[0].archiveIssues.find((i: any) => i.dotId === deletedB);
    expect(issueB).toMatchObject({ dotId: deletedB, reason: 'network_error', canRetry: true });
    expect(issueB.message).toContain(deletedB.slice(0, 8));
    const issueC = mocks.values[0].archiveIssues.find((i: any) => i.dotId === deletedC);
    expect(issueC).toMatchObject({ dotId: deletedC, reason: 'binding_mismatch', canRetry: false });
    expect(issueC.message).not.toContain('另一个活跃 Dot');

    // Retrying deletedB moves to unauthorized; retrying deletedC is blocked by canRetry: false
    await act(async () => { mocks.values[0].retryArchive(deletedB); });
    await act(async () => { mocks.values[0].retryArchive(deletedC); });
    expect(mocks.values[0].archiveIssues.find((i: any) => i.dotId === deletedB)).toMatchObject({ reason: 'unauthorized', canRetry: true });
    expect(mocks.archive).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
});

it('handles late applied receipt, queued receipt, network failure, and legacy chat recovery during abandonPending', async () => {
    const updateReq = {
        schemaVersion: 1 as const, requestId: clearId, action: 'update' as const, dotId,
        dotSessionId: dot.sessionId, expectedEditVersion: 'sha256:' + 'a'.repeat(64), name: '并发编辑',
    };
    mocks.rpc.mockRejectedValueOnce(new Error('lost'));
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: { schemaVersion: 1, workspaceId, requestId: clearId, status: 'unknown', error: null } });
    const renderer = await render();
    await act(async () => { await mocks.values[0].submit(updateReq); });
    expect(mocks.values[0].pendingFor(dotId)?.canAbandon).toBe(true);

    // 1. Network error during final check fails closed and preserves local record
    mocks.rpc.mockRejectedValueOnce(new Error('offline'));
    const offlineOutcome = await act(async () => mocks.values[0].abandonPending(clearId));
    expect(offlineOutcome).toMatchObject({ ok: false, outcome: 'unconfirmed' });
    expect(mocks.values[0].pendingFor(dotId)?.request.requestId).toBe(clearId);
    expect(mocks.values[0].pendingFor(dotId)?.canAbandon).toBe(false);

    // 2. Manual check returns unknown again -> late receipt arrives during abandon -> settles instead of discarding!
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: { schemaVersion: 1, workspaceId, requestId: clearId, status: 'unknown', error: null } });
    await act(async () => { await mocks.values[0].checkReceipt(clearId); });
    expect(mocks.values[0].pendingFor(dotId)?.canAbandon).toBe(true);
    mocks.rpc.mockResolvedValueOnce({
        ok: true, data: {
            schemaVersion: 1, workspaceId, requestId: clearId, status: 'rejected', error: 'dot_edit_version_conflict',
        },
    });
    const settledOutcome = await act(async () => mocks.values[0].abandonPending(clearId));
    expect(settledOutcome).toMatchObject({ ok: false, outcome: 'settled' });
    expect(mocks.values[0].pendingCommands).toEqual([]);
    expect(mocks.values[0].errorFor(dotId)).toContain('其他设备已更新这个 Dot');
    await act(async () => renderer.unmount());

    // 3. Legacy chat pending request abandoned stays gone after reload
    mocks.valuesOnDisk.clear();
    mocks.loaded = true;
    mocks.messages = [command(deleteRequest)];
    mocks.rpc.mockResolvedValue({ ok: true, data: { schemaVersion: 1, workspaceId, requestId: deleteId, status: 'unknown', error: null } });
    let legacyRenderer = await render();
    expect(mocks.values[0].pendingFor(dotId)?.canAbandon).toBe(true);
    const legacyAbandon = await act(async () => await mocks.values[0].abandonPending(deleteId));
    expect(legacyAbandon).toEqual({ ok: true, outcome: 'abandoned' });
    expect(mocks.values[0].pendingCommands).toEqual([]);
    await act(async () => legacyRenderer.unmount());
    legacyRenderer = await render();
    expect(mocks.values[0].pendingCommands).toEqual([]);
    await act(async () => legacyRenderer.unmount());
});

it('exposes clone notice, mapped warnings, and clonedDotId on applied clone receipts and clears them on newer create', async () => {
    const clonedDotId = '77777777-7777-4777-8777-777777777777';
    const cloneReqId = '88888888-8888-4888-8888-888888888888';
    const createReqId = '99999999-9999-4999-8999-999999999999';
    const clonedDot = {
        id: clonedDotId,
        name: '写作助理 副本',
        instruction: dot.instruction,
        sessionId: 'dot-session-clone',
        status: 'active' as const,
        settings: { agent: 'claude' as const, model: 'claude-sonnet', effort: 'high' as const },
    };
    const cloneCmd = {
        schemaVersion: 1 as const,
        requestId: cloneReqId,
        action: 'clone' as const,
        sourceDotId: dotId,
        name: '写作助理 副本',
        settings: { agent: 'claude' as const, model: 'claude-sonnet', effort: 'high' as const },
        copyModules: { instructions: true, dispatch: true, mcpAndProjects: true, memory: true, todos: false },
    };
    mocks.read.mockResolvedValue({
        schemaVersion: 1, workspaceId, revision: 1, requestId: listId, ok: true, dots: [dot], cloneDotEditor: 1,
    });
    const renderer = await render();

    // First test pre-enqueue rejection maps cleanly
    const failedReqId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    mocks.rpc.mockResolvedValueOnce({ ok: false, error: 'dot_clone_source_not_found' });
    await act(async () => {
        await mocks.values[0].submit({ ...cloneCmd, requestId: failedReqId });
    });
    expect(mocks.values[0].errorFor(undefined)).toContain('源 Dot');

    // Now test applied clone with degraded warning -> supersedes previous error on undefined slot
    const cloneAppliedSnapshot = {
        schemaVersion: 1 as const,
        workspaceId,
        revision: 2,
        requestId: cloneReqId,
        ok: true,
        cloneDotEditor: 1 as const,
        dots: [dot, clonedDot],
        cloneResult: {
            sourceDotId: dotId,
            clonedDotId,
            copiedModules: ['instructions', 'dispatch', 'mcpAndProjects', 'memory'] as const,
            skippedModules: ['todos'] as const,
            warnings: [{ module: 'mcpAndProjects' as const, code: 'dot_access_clone_fallback_restricted' }],
        },
    };
    mocks.rpc.mockResolvedValueOnce({
        ok: true,
        data: { schemaVersion: 1, workspaceId, requestId: cloneReqId, status: 'applied', error: null, snapshot: cloneAppliedSnapshot },
    });
    mocks.read.mockResolvedValue(cloneAppliedSnapshot);
    await act(async () => {
        await mocks.values[0].submit(cloneCmd);
    });
    expect(mocks.values[0].errorFor(undefined)).toBeNull();
    expect(mocks.values[0].notice).toContain('写作助理 副本');
    expect(mocks.values[0].clonedDotId).toBe(clonedDotId);
    expect(mocks.values[0].warnings).toHaveLength(1);
    expect(mocks.values[0].warnings[0]).toContain('降级为受限状态');

    // Subsequent create supersedes clone notice, warnings, and clonedDotId
    const createdDot = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: '新助理', instruction: '职责', sessionId: 'dot-session-new', status: 'active' as const };
    const createAppliedSnapshot = {
        schemaVersion: 1 as const, workspaceId, revision: 3, requestId: createReqId, ok: true, cloneDotEditor: 1 as const,
        dots: [dot, clonedDot, createdDot],
    };
    mocks.rpc.mockResolvedValueOnce({
        ok: true,
        data: { schemaVersion: 1, workspaceId, requestId: createReqId, status: 'applied', error: null, snapshot: createAppliedSnapshot },
    });
    mocks.read.mockResolvedValue(createAppliedSnapshot);
    await act(async () => {
        await mocks.values[0].submit({ schemaVersion: 1, requestId: createReqId, action: 'create', name: '新助理', instruction: '职责' });
    });
    expect(mocks.values[0].notice).toContain('已创建「新助理」');
    expect(mocks.values[0].warnings).toEqual([]);
    expect(mocks.values[0].clonedDotId).toBeNull();
    await act(async () => renderer.unmount());
});

it('fills bounded home previews only while visible and never mixes a reordered page into the preview', async () => {
    mocks.detail = true;
    const rows = [clearId, deleteId, listId].map(id => ({ id, workSection: 'follow', status: 'completed' }));
    let revision = 1;
    mocks.read.mockImplementation(async (_session, request) => {
        const filter = request.workView?.filter;
        return { schemaVersion: 1, workspaceId, revision, requestId: listId, ok: true, dots: [dot],
            workbench: { revision, recordRevision: revision, asOf: new Date().toISOString(), dots: [],
                detail: { dotId, tasks: filter ? (revision === 1 ? rows : rows.slice().reverse()) : rows.slice(0, 2),
                    workView: { followTotal: 3, currentTotal: 0, attentionTotal: 0, historyTotal: 0,
                        filter: filter && { ...filter, total: 3 } } } } };
    });
    const renderer = await render();
    const detail = () => mocks.values[0].projection.details[dotId].data;
    expect(mocks.read).toHaveBeenCalledTimes(1);
    mocks.workVisible = true;
    await update(renderer);
    await act(async () => mocks.values[0].refresh());
    expect(detail().tasks).toEqual(rows);
    expect(detail().workView.filter).toBeUndefined();
    expect(mocks.read.mock.calls.at(-1)![1].workView.filter).toEqual({ section: 'follow', query: '' });
    await act(async () => mocks.values[0].refresh());
    expect(mocks.read).toHaveBeenCalledTimes(4);
    revision++;
    await act(async () => mocks.values[0].refresh());
    expect(detail().tasks).toEqual(rows.slice(0, 2));
    await act(async () => renderer.unmount());
});

it('opens the selected body ahead of a stalled preview, ignores older choices and clears it on close', async () => {
    mocks.detail = mocks.workVisible = true;
    const rows = [clearId, deleteId].map(id => ({ id, inbox: { state: 'open' }, status: 'completed', workSection: 'follow' }));
    const home = { schemaVersion: 1, workspaceId, revision: 1, workDetailRead: 1, requestId: listId, ok: true, dots: [dot],
        workbench: { revision: 1, recordRevision: 1, asOf: new Date().toISOString(), dots: [],
            detail: { dotId, tasks: rows, workView: { followTotal: 2 } } } };
    mocks.read.mockResolvedValue(home);
    const renderer = await render();
    const selected = () => mocks.values[0].projection.details[dotId].data.selectedTask;
    const select = (id?: string) => mocks.values[0].selectWorkTask(id);
    let finishRefresh!: (value: unknown) => void, finishFirst!: (value: unknown) => void;
    mocks.read.mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
    mocks.completed.mockReset().mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
        .mockResolvedValue({ recordRevision: 2, task: { ...rows[1], instruction: 'second' } });
    try {
        await act(async () => { void mocks.values[0].refresh(); });
        await act(async () => { void select(clearId); });
        await act(async () => { await select(deleteId); });
        expect(selected().instruction).toBe('second');
        await act(async () => { finishRefresh(home); finishFirst({ recordRevision: 3, task: rows[0] }); });
        expect(selected().id).toBe(deleteId);
        await act(async () => { await select(); });
        expect(selected()).toBeUndefined();
        mocks.completed.mockRejectedValueOnce(new Error('dots_read_timeout'));
        await act(async () => { await select(deleteId); });
        expect(selected()).toBeUndefined();
        expect(mocks.completed).toHaveBeenCalledTimes(3);
        expect(mocks.values[0].error).toContain('暂时无法刷新');
        await act(async () => { await select(deleteId); });
        expect(selected().instruction).toBe('second');
    } finally { await act(async () => renderer.unmount()); }
});

it('renders a legacy selection before preview pages finish and never revives a closed sheet', async () => {
    mocks.detail = mocks.workVisible = true;
    const rows = [clearId, deleteId].map(id => ({ id, workSection: 'follow', status: 'completed' }));
    const snapshot = (selectedTask?: unknown) => ({ schemaVersion: 1, workspaceId, revision: 1, requestId: listId, ok: true, dots: [dot],
        workbench: { revision: 1, asOf: new Date().toISOString(), dots: [], detail: { dotId, tasks: rows,
            selectedTask, workView: { followTotal: selectedTask ? 3 : 2 } } } });
    mocks.read.mockResolvedValue(snapshot());
    const renderer = await render();
    const detail = () => mocks.values[0].projection.details[dotId].data;
    let finish!: (value: unknown) => void;
    mocks.read.mockResolvedValueOnce(snapshot({ ...rows[0], instruction: 'fresh' }))
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => { void mocks.values[0].selectWorkTask(clearId); });
    expect(detail().selectedTask.instruction).toBe('fresh');
    await act(async () => { await mocks.values[0].selectWorkTask(); finish(snapshot()); });
    expect(detail().selectedTask).toBeUndefined();
    await act(async () => renderer.unmount());
});
