import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('./apiSocket', () => ({ apiSocket: { sessionRPC: mocks.rpc } }));
import { readCompletedWork, readManualFollowups, readDotDispatchOptions, readDotsWorkspace, readDotExecutionWork, readDotWorkReport, resolveExecutionWork } from './dotsWorkspaceRead';
const workspaceId = '11111111-1111-4111-8111-111111111111', requestId = '22222222-2222-4222-8222-222222222222';
const request = { schemaVersion: 1 as const, workspaceId, requestId, action: 'list' as const };
const snapshot = { schemaVersion: 1, workspaceId, requestId, revision: 1, ok: true, dots: [] };
beforeEach(() => { mocks.rpc.mockReset(); });
afterEach(() => vi.useRealTimers());
it('requires a matching local execution before ignoring an unrelated offline workspace', async () => {
    const reply = { schemaVersion: 1, ok: true, action: 'execution-work', workspaceId, requestId,
        executionSessionId: 'exec', localDotSessionId: 'dot', work: null };
    mocks.rpc.mockResolvedValue(reply);
    const read = () => readDotExecutionWork('host', workspaceId, 'exec', requestId);
    const offline = () => Promise.reject(new Error('offline'));
    await expect(resolveExecutionWork([offline(), read()], 'dot')).resolves.toEqual({ local: true, work: null });
    await expect(resolveExecutionWork([offline(), read()], 'other')).rejects.toThrow('unconfirmed');
    await expect(resolveExecutionWork([read(), read()])).rejects.toThrow('binding_changed');
    mocks.rpc.mockResolvedValue({ ...reply, executionSessionId: 'other' });
    await expect(read()).rejects.toThrow('binding_changed');
});

it('validates the encrypted read response and original request/workspace identity', async () => {
    mocks.rpc.mockResolvedValue(snapshot);
    await expect(readDotsWorkspace('workspace-session', request)).resolves.toEqual(snapshot);
    expect(mocks.rpc).toHaveBeenCalledWith('workspace-session', 'testloop-dots-read', request);
    for (const patch of [{ workspaceId: requestId }, { requestId: workspaceId }, { ok: false }, { dots: 'bad' }]) {
        mocks.rpc.mockResolvedValue({ ...snapshot, ...patch });
        await expect(readDotsWorkspace('workspace-session', request)).rejects.toThrow('dots_read_unconfirmed');
    }
});

it('accepts a dispatch catalog only for the requested Dot, connection and machine', async () => {
    const dotId = '33333333-3333-4333-8333-333333333333';
    const target = { connectionID: 'connection', machineID: 'machine' };
    const response = { schemaVersion: 1, workspaceId, requestId, dotId, ok: true, target,
        catalog: { defaultAgent: 'codex', agents: [] } };
    const read = () => readDotDispatchOptions('workspace-session', workspaceId, requestId, dotId, target);
    mocks.rpc.mockResolvedValue(response);
    await expect(read()).resolves.toEqual(response);
    for (const patch of [{ dotId: requestId }, { requestId: dotId }, { workspaceId: dotId },
        { target: { ...target, connectionID: 'other' } }, { target: { ...target, machineID: 'other' } }]) {
        mocks.rpc.mockResolvedValue({ ...response, ...patch });
        await expect(read()).rejects.toThrow('dots_dispatch_read_unconfirmed');
    }
});
it('rejects inspect responses missing the requested detail', async () => {
    mocks.rpc.mockResolvedValue({ ...snapshot, dots: [{ id: requestId, name: '助理', instruction: '整理通知', sessionId: 'dot', status: 'active' }] });
    await expect(readDotsWorkspace('workspace-session', { ...request, action: 'inspect', dotId: requestId })).rejects.toThrow('dots_read_unconfirmed');
});

it('accepts the current directory without detail when the inspected Dot has been deleted', async () => {
    const deletion = { requestId, revision: 1, id: requestId, sessionId: 'retired-dot-session' };
    mocks.rpc.mockResolvedValue({ ...snapshot, deletedDots: [deletion] });
    await expect(readDotsWorkspace('workspace-session', { ...request, action: 'inspect', dotId: requestId,
        archiveSessionIds: ['retired-dot-session'] })).resolves.toMatchObject({ dots: [], deletedDots: [deletion] });
});
it('bounds an offline read without turning it into a chat request', async () => {
    vi.useFakeTimers(); mocks.rpc.mockImplementation(() => new Promise(() => {}));
    const promise = expect(readDotsWorkspace('workspace-session', request)).rejects.toThrow('dots_read_timeout');
    await vi.advanceTimersByTimeAsync(10000); await promise;
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
});

it('accepts durable deletion proofs only for the local session IDs requested for archive reconciliation', async () => {
    const deletion = { requestId: '33333333-3333-4333-8333-333333333333', revision: 1,
        id: '44444444-4444-4444-8444-444444444444', sessionId: 'retired-dot-session' };
    const scoped = { ...request, archiveSessionIds: ['retired-dot-session'] };
    mocks.rpc.mockResolvedValue({ ...snapshot, deletedDots: [deletion] });
    await expect(readDotsWorkspace('workspace-session', scoped)).resolves.toMatchObject({ deletedDots: [deletion] });
    mocks.rpc.mockResolvedValue({ ...snapshot, deletedDots: [{ ...deletion, sessionId: 'unrequested-session' }] });
    await expect(readDotsWorkspace('workspace-session', scoped)).rejects.toThrow('dots_read_unconfirmed');
    mocks.rpc.mockResolvedValue({ ...snapshot, deletedDots: [{ ...deletion, revision: 2 }] });
    await expect(readDotsWorkspace('workspace-session', scoped)).rejects.toThrow('dots_read_unconfirmed');
});

it('validates a project catalog against the workspace, Dot and request, and rejects ambiguous or preselected create options', async () => {
    const { readDotProjectOptions, resolveDotProject } = await import('./dotsWorkspaceRead');
    const dotId = '33333333-3333-4333-8333-333333333333';
    const project = { machineID: 'machine', projectID: 'example', directory: '/projects/example', selected: true, available: true };
    const catalog = { revision: 'sha256:' + 'a'.repeat(64), projects: [project], machines: [{ machineID: 'machine', name: 'Laptop', directoryRoots: ['/projects'] }] };
    const reply = { schemaVersion: 1, workspaceId, requestId, dotId, ok: true, ...catalog };
    const read = () => readDotProjectOptions('workspace-session', workspaceId, requestId, dotId);
    mocks.rpc.mockResolvedValue(reply);
    await expect(read()).resolves.toEqual(catalog);
    const status = { machineID:project.machineID, projectID:project.projectID, directory:project.directory,
        expiresAt:123, verification:'verified', lease:'sha256:' + '2'.repeat(64) };
    mocks.rpc.mockResolvedValue({ ...reply, authorizations:[status] });
    await expect(read()).resolves.toEqual(catalog);
    mocks.rpc.mockResolvedValue({ ...reply, projectAccess: 'persistent' });
    await expect(read()).resolves.toEqual({ ...catalog, projectAccess: 'persistent' });
    mocks.rpc.mockResolvedValue({ ...reply, projectAccess: true });
    await expect(read()).rejects.toThrow('dot_project_response_unconfirmed');
    const legacy = { ...project, legacyBinding: 'sha256:' + 'c'.repeat(64), sourceLabel: '旧 REST 绑定' };
    mocks.rpc.mockResolvedValue({ ...reply, projects: [project, legacy] });
    await expect(read()).resolves.toMatchObject({ projects: [project, legacy] });
    for (const patch of [{ requestId: workspaceId }, { dotId: undefined }, { workspaceId: dotId }, { projects: [project, project] },
        { projects: [{ ...legacy, selected: false }] }]) {
        mocks.rpc.mockResolvedValue({ ...reply, ...patch });
        await expect(read()).rejects.toThrow('dot_project_response_unconfirmed');
    }
    mocks.rpc.mockResolvedValue({ ...reply, dotId: undefined });
    await expect(readDotProjectOptions('workspace-session', workspaceId, requestId)).rejects.toThrow('dot_project_response_unconfirmed');
    mocks.rpc.mockResolvedValue({ schemaVersion: 1, workspaceId, requestId, dotId, ok: false, error: 'dot_project_scope_denied' });
    await expect(read()).rejects.toThrow('dot_project_scope_denied');
    mocks.rpc.mockResolvedValue({ schemaVersion: 1, workspaceId, requestId, dotId, ok: true, project: { ...project, selected: false } });
    await expect(resolveDotProject('workspace-session', workspaceId, requestId, dotId, 'different-machine', project.directory))
        .rejects.toThrow('dot_project_response_unconfirmed');
});

it('supports both legacy and bounded paged work-report reads while validating binding identity', async () => {
    const dotId = '33333333-3333-4333-8333-333333333333';
    const taskId = '44444444-4444-4444-8444-444444444444';
    const binding = { workspaceId, dotId, dotSessionId: 'dot-session-1', taskId };
    const baseReply = { schemaVersion: 1, action: 'work-report', requestId, ...binding, ok: true };

    mocks.rpc.mockResolvedValue({ ...baseReply, report: { status: 'ready', markdown: 'legacy body', truncated: false } });
    await expect(readDotWorkReport('workspace-session', requestId, binding)).resolves.toEqual({
        status: 'ready', markdown: 'legacy body', truncated: false,
    });
    expect(mocks.rpc).toHaveBeenLastCalledWith('workspace-session', 'testloop-dots-read', {
        schemaVersion: 1, action: 'work-report', requestId, ...binding,
    });

    mocks.rpc.mockResolvedValue({
        ...baseReply,
        report: { status: 'ready', markdown: 'chunk-1', truncated: true, charOffset: 0, nextCharOffset: 7, totalChars: 14, hasMore: true },
    });
    await expect(readDotWorkReport('workspace-session', requestId, binding, { paged: true, charOffset: 0, maxChars: 7 })).resolves.toEqual({
        status: 'ready', markdown: 'chunk-1', truncated: true, charOffset: 0, nextCharOffset: 7, totalChars: 14, hasMore: true,
    });
    expect(mocks.rpc).toHaveBeenLastCalledWith('workspace-session', 'testloop-dots-read', {
        schemaVersion: 1, action: 'work-report', requestId, ...binding, paged: true, charOffset: 0, maxChars: 7,
    });

    mocks.rpc.mockResolvedValue({ ...baseReply, taskId: dotId, report: { status: 'ready', markdown: 'wrong task', truncated: false } });
    await expect(readDotWorkReport('workspace-session', requestId, binding, { paged: true })).rejects.toThrow('dots_work_report_unconfirmed');
});

it('validates the execution reference and merges time-ordered pages from available account workspaces', async () => {
    const { accountOutputPage, readRecentOutputs } = await import('./dotsWorkspaceRead');
    const sources = ['one','two','offline'].map((sessionId,i) => ({sessionId,workspaceId: String(i)}));
    const taskId = '33333333-3333-4333-8333-333333333333';
    mocks.rpc.mockImplementation(async (session: string, _: string, query: any) => {
        if (session === 'offline') throw Error('offline');
        return { ...query, ok: true, items: Array.from({ length: 14 }, (_,i) => ({
            dotId: workspaceId, dotName: session, dotSessionId: 'dot', taskId, title: 'title', sessionId: session,
            image: { name: 'output.png', size: 456, mimeType: 'image/png', seq: i + 3, sentSeq: 2, messageID: String(i),
                turnID: 'turn', time: 200 - i * 2 + (session === 'two' ? 1 : 0),
                ref: 'sessions/' + (session === 'wrong' ? 'other' : session) + '/attachments/' + taskId + '.enc' },
        })) };
    });
    const page = await accountOutputPage(sources,requestId);
    expect(page.items).toHaveLength(24);
    expect(page.items.slice(0,3).map(r => r.sessionId)).toEqual(['two','one','two']);
    expect(page.partial).toBe(true);
    expect(page.next).toBe('0000000000000178:' + taskId + ':0000000000000014');
    await expect(readRecentOutputs('wrong',workspaceId,requestId)).rejects.toThrow('binding_changed');
});

it('falls back through both older inspect formats only on an explicit unsupported request', async () => {
    const binding = { workspaceId, dotId: requestId, dotSessionId: 'dot', taskId: workspaceId };
    const unsupported = { ok: false, error: 'workspace_invalid_request' };
    mocks.rpc.mockResolvedValueOnce(unsupported).mockResolvedValueOnce(unsupported).mockResolvedValueOnce(snapshot);
    expect(await readCompletedWork('workspace-session', requestId, binding)).toBeNull();
    const inspect = { ...request, action: 'inspect' as const, dotId: requestId,
        workView: { taskId: workspaceId, deferFollowups: true as const } };
    await readDotsWorkspace('workspace-session', inspect);
    expect(mocks.rpc.mock.calls[2][2].workView).toEqual({ taskId: workspaceId, inbox: true });
    mocks.rpc.mockResolvedValueOnce(unsupported).mockResolvedValueOnce(unsupported).mockResolvedValueOnce(snapshot);
    await readDotsWorkspace('workspace-session', inspect);
    expect(mocks.rpc.mock.calls[5][2].workView).toBeUndefined();
    mocks.rpc.mockResolvedValueOnce({ ok: false, error: 'workspace_not_authorized' });
    await expect(readCompletedWork('workspace-session', requestId, binding)).rejects.toThrow();
});

it('rejects mismatched work identities, original turns and unrelated followup replies', async () => {
    const binding = { workspaceId, dotId: requestId, dotSessionId: 'dot', taskId: workspaceId };
    const base = { ...request, ...binding, ok: true };
    const read = () => readManualFollowups('workspace-session', requestId, binding, 'original');
    const extra = { ...base, action: 'work-followups', turnID: 'original' };
    mocks.rpc.mockResolvedValueOnce(extra);
    expect(await read()).toBeNull();
    for (const patch of [{ requestId: workspaceId }, { workspaceId: requestId }, { taskId: requestId },
        { dotId: workspaceId }, { dotSessionId: 'other' }]) {
        mocks.rpc.mockResolvedValueOnce({ ...base, action: 'work-detail', recordRevision: 1, task: null, ...patch });
        await expect(readCompletedWork('workspace-session', requestId, binding)).rejects.toThrow('unconfirmed');
        mocks.rpc.mockResolvedValueOnce({ ...extra, ...patch });
        await expect(read()).rejects.toThrow('unconfirmed');
    }
    mocks.rpc.mockResolvedValueOnce({ ...extra, turnID: 'other' });
    await expect(read()).rejects.toThrow('unconfirmed');
    mocks.rpc.mockResolvedValueOnce({ ...extra, manualFollowups: [{ source: 'manual', inputSeq: 4, state: 'running', turnID: 'original' }] });
    await expect(read()).rejects.toThrow('unconfirmed');
});
