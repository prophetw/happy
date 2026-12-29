import { describe, expect, it } from 'vitest';
import { collectingWorkResult, dotProjectError, dotsWorkspaceCommandTarget, formatDotCloneWarning, projectTestloopDotsMessages, readTestloopDotsMetadata, testloopDotsCommand, testloopDotsLimitsText,
    TestloopDotsRequestSchema, TESTLOOP_DOTS_PREFIX, testloopWorkQueueReason, testloopWorkStatus, dotSupplementReceipt } from './testloopDots';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const otherWorkspace = '22222222-2222-4222-8222-222222222222';
const requestId = '33333333-3333-4333-8333-333333333333';
const otherRequest = '44444444-4444-4444-8444-444444444444';
const dot = { id: '55555555-5555-4555-8555-555555555555', name: '写作助理', instruction: '整理通知', sessionId: 'dot-session', status: 'active' as const };
const request = { schemaVersion: 1 as const, requestId, action: 'create' as const, name: dot.name, instruction: dot.instruction };
const snapshot = (extra = {}) => ({ schemaVersion: 1, workspaceId, revision: 1, requestId, ok: true, dots: [dot], ...extra });
const agent = (value: unknown, extra = {}) => ({ kind: 'agent-text', id: 'agent-1', createdAt: 10,
    text: TESTLOOP_DOTS_PREFIX + JSON.stringify(value), meta: { sentFrom: 'testloop-assistant' }, ...extra });
const user = (extra = {}) => ({ kind: 'user-text', id: 'user-1', createdAt: 5, text: testloopDotsCommand(request), ...extra });

describe('TestLoop Dots directory protocol', () => {
    it('recognizes only explicit workspace and Dot metadata without changing legacy sessions', () => {
        expect(readTestloopDotsMetadata({ flavor: 'codex' })).toBeNull();
        expect(readTestloopDotsMetadata({ testloopDots: { schemaVersion: 1, kind: 'workspace', workspaceId } })?.kind).toBe('workspace');
        expect(readTestloopDotsMetadata({ testloopDots: { schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'home', dotId: dot.id } })?.kind).toBe('dot');
        expect(readTestloopDotsMetadata({ testloopDots: { schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: '../outside', dotId: dot.id } })).toBeNull();
        expect(readTestloopDotsMetadata({ testloopDots: { schemaVersion: 2, kind: 'workspace', workspaceId } })).toBeNull();
    });

    it('emits bounded deterministic commands and rejects capabilities in the form payload', () => {
        expect(JSON.parse(testloopDotsCommand(request).slice(6))).toEqual(request);
        expect(() => TestloopDotsRequestSchema.parse({ ...request, serverUrl: 'http://other' })).toThrow();
        expect(() => TestloopDotsRequestSchema.parse({ ...request, name: 'x'.repeat(81) })).toThrow();
        expect(() => TestloopDotsRequestSchema.parse({ ...request, instruction: 'x'.repeat(2001) })).toThrow();
        expect(() => TestloopDotsRequestSchema.parse({ ...request, requestId: 'not-an-id' })).toThrow();
    });

    it('reads the optional Hosted AGY block from an unconfigured host', () => {
        const hostedAgentBlocks = { agy: 'agy_hosted_acp_unverified' };
        expect(projectTestloopDotsMessages([agent(snapshot({ hostedAgentBlocks }))], workspaceId).snapshot?.hostedAgentBlocks)
            .toEqual(hostedAgentBlocks);
        expect(projectTestloopDotsMessages([agent(snapshot())], workspaceId).snapshot?.hostedAgentBlocks).toBeUndefined();
    });

    it('emits an edit command that only targets one Dot in the workspace', () => {
        const update = { schemaVersion: 1 as const, requestId: otherRequest, action: 'update' as const,
            dotId: dot.id, name: '新名称', instruction: '新职责' };
        expect(JSON.parse(testloopDotsCommand(update).slice(6))).toEqual(update);
        expect(() => TestloopDotsRequestSchema.parse({ ...update, dotId: undefined })).toThrow();
        expect(() => TestloopDotsRequestSchema.parse({ ...update, name: 'x'.repeat(81) })).toThrow();
        expect(() => TestloopDotsRequestSchema.parse({ ...update, serverUrl: 'http://other' })).toThrow();
    });

    it('emits strict clear and delete commands for one Dot without lifecycle overrides', () => {
        for (const action of ['clear', 'delete'] as const) {
            const scoped = { schemaVersion: 1 as const, requestId: otherRequest, action, dotId: dot.id };
            expect(JSON.parse(testloopDotsCommand(scoped).slice(6))).toEqual(scoped);
            expect(() => TestloopDotsRequestSchema.parse({ ...scoped, dotId: undefined })).toThrow();
            expect(() => TestloopDotsRequestSchema.parse({ ...scoped, deleteSession: true })).toThrow();
        }
    });

    it('applies an update receipt as the newer directory revision', () => {
        const updated = { ...dot, name: '新名称', instruction: '新职责' };
        const result = projectTestloopDotsMessages([user(), agent(snapshot()),
            agent(snapshot({ revision: 2, requestId: otherRequest, dots: [updated] }), { id: 'agent-2', createdAt: 12 })], workspaceId);
        expect(result.snapshot?.dots).toEqual([updated]);
        expect(result.receipts[otherRequest].dots).toEqual([updated]);
    });

    it('accepts a matching stored host receipt and resolves its request independently of a newer list', () => {
        const result = projectTestloopDotsMessages([user(), agent(snapshot()), agent(snapshot({ requestId: otherRequest }), { id: 'agent-2', createdAt: 12 })], workspaceId);
        expect(result.snapshot?.dots).toEqual([dot]);
        expect(result.receipts[requestId].ok).toBe(true);
        expect(result.pendingRequests).toEqual([]);
    });

    it('does not treat user content, other agent sources or another workspace as a directory', () => {
        for (const message of [agent(snapshot(), { kind: 'user-text' }), agent(snapshot(), { meta: { sentFrom: 'other' } }), agent(snapshot({ workspaceId: otherWorkspace }))]) {
            expect(projectTestloopDotsMessages([message], workspaceId).snapshot).toBeNull();
        }
    });

    it('ignores malformed or duplicate session bindings', () => {
        expect(projectTestloopDotsMessages([agent(snapshot(), { text: TESTLOOP_DOTS_PREFIX + '{' })], workspaceId).snapshot).toBeNull();
        expect(projectTestloopDotsMessages([agent(snapshot({ dots: [dot, { ...dot, id: otherRequest }] }))], workspaceId).snapshot).toBeNull();
        expect(projectTestloopDotsMessages([agent(snapshot({ dots: [{ ...dot, sessionId: 'https://unrelated/' }] }))], workspaceId).snapshot).toBeNull();
    });

    it('keeps the highest directory revision even if an older reply arrives later', () => {
        const result = projectTestloopDotsMessages([agent(snapshot({ revision: 2 })), agent(snapshot({ revision: 1, dots: [] }), { id: 'late', createdAt: 99 })], workspaceId);
        expect(result.snapshot?.revision).toBe(2);
        expect(result.snapshot?.dots).toEqual([dot]);
    });

    it('recovers an unanswered create with the original request identity and exact retry payload', () => {
        const messages = [user(), agent(snapshot({ requestId: otherRequest }))];
        const before = projectTestloopDotsMessages(messages, workspaceId);
        const afterReload = projectTestloopDotsMessages(JSON.parse(JSON.stringify(messages)), workspaceId);
        expect(before.pendingRequests).toEqual([request]);
        expect(testloopDotsCommand(afterReload.pendingRequests[0])).toBe(testloopDotsCommand(request));
    });

    it('recognizes an explicit host rejection without pretending the create succeeded', () => {
        const result = projectTestloopDotsMessages([user(), agent(snapshot({ ok: false, error: 'dot_name_required', dots: [] }))], workspaceId);
        expect(result.receipts[requestId]).toMatchObject({ ok: false, error: 'dot_name_required' });
        expect(result.pendingRequests).toEqual([]);
    });

    it('projects a successful delete only with its matching deletedDot tombstone', () => {
        const deletion = { schemaVersion: 1 as const, requestId, action: 'delete' as const, dotId: dot.id };
        const command = { kind: 'user-text', id: 'delete-command', createdAt: 5, text: testloopDotsCommand(deletion) };
        const receipt = snapshot({ revision: 2, dots: [], deletedDot: { id: dot.id, sessionId: dot.sessionId } });
        const result = projectTestloopDotsMessages([command, agent(receipt)], workspaceId);
        expect(result.deletions[requestId]).toEqual({ requestId, revision: 2, id: dot.id, sessionId: dot.sessionId });
        expect(result.snapshot?.dots).toEqual([]);
        expect(result.pendingRequests).toEqual([]);
    });

    it('rejects deletedDot on failures or while the target binding remains active', () => {
        const deletedDot = { id: dot.id, sessionId: dot.sessionId };
        expect(projectTestloopDotsMessages([agent(snapshot({ ok: false, deletedDot }))], workspaceId).snapshot).toBeNull();
        expect(projectTestloopDotsMessages([agent(snapshot({ deletedDot }))], workspaceId).snapshot).toBeNull();
        expect(projectTestloopDotsMessages([agent(snapshot({ dots: [], deletedDot: { ...deletedDot, sessionId: 'other/session' } }))], workspaceId).snapshot).toBeNull();
    });

    it('does not turn an unrelated or mismatched receipt into a deletion mirror request', () => {
        const deletion = { schemaVersion: 1 as const, requestId, action: 'delete' as const, dotId: dot.id };
        const command = { kind: 'user-text', id: 'delete-command', createdAt: 5, text: testloopDotsCommand(deletion) };
        const deletedDot = { id: dot.id, sessionId: dot.sessionId };
        const missingCommand = projectTestloopDotsMessages([agent(snapshot({ dots: [], deletedDot }))], workspaceId);
        const wrongRequest = projectTestloopDotsMessages([command,
            agent(snapshot({ requestId: otherRequest, dots: [], deletedDot }))], workspaceId);
        expect(missingCommand.deletions).toEqual({});
        expect(wrongRequest.deletions).toEqual({});
    });

    it('recovers pending clear and delete with the same id and never resurrects an older revision', () => {
        for (const action of ['clear', 'delete'] as const) {
            const scoped = { schemaVersion: 1 as const, requestId: otherRequest, action, dotId: dot.id };
            const command = { kind: 'user-text', id: `command-${action}`, createdAt: 5, text: testloopDotsCommand(scoped) };
            const result = projectTestloopDotsMessages([command, agent(snapshot())], workspaceId);
            expect(result.pendingRequests).toEqual([scoped]);
        }
        const deletion = { schemaVersion: 1 as const, requestId, action: 'delete' as const, dotId: dot.id };
        const command = { kind: 'user-text', id: 'delete-command', createdAt: 5, text: testloopDotsCommand(deletion) };
        const result = projectTestloopDotsMessages([command,
            agent(snapshot({ revision: 2, dots: [], deletedDot: { id: dot.id, sessionId: dot.sessionId } })),
            agent(snapshot({ revision: 1, requestId: otherRequest, dots: [dot] }), { id: 'late-old', createdAt: 99 })], workspaceId);
        expect(result.snapshot?.revision).toBe(2);
        expect(result.snapshot?.dots).toEqual([]);
        expect(result.deletions[requestId].id).toBe(dot.id);
    });

    it('renders the original shared allowance, including a full conversation budget', () => {
        expect(testloopDotsLimitsText({ config: { maxDailyLoopCalls: 12, maxDailyConversationCalls: 8 }, modelCallsReserved: 8, conversationCallsReserved: 8 }))
            .toBe('账户今日对话 8/8 · 模型池 8/12');
        expect(testloopDotsLimitsText({})).toBeNull();
    });
});

const realSummary = { id: requestId, title: '实际工作', kind: 'delegate', status: 'awaiting_user', needsReview: true,
    projectID: 'approved-project', goalPhase: null };
const realDetail = { dotId: dot.id, taskTotal: 1, tasks: [{ ...realSummary, instruction: '实际范围', runId: otherRequest,
    reason: 'execution_completed_needs_review', nextWakeAt: null, finishedAt: null, executionSessionId: 'real-execution',
    executionOutcome: 'completed', businessVerification: 'unverified', steps: [], result: '执行端实际回报', resultTruncated: false }],
    memory: { total: 1, omittedCount: 0, access: ['read'], items: [{ key: 'style', value: '本 Dot 的真实偏好', kind: 'preference',
        revision: 1, verified: true, expired: false, expiresAt: null }] } };
const realWorkbench = (revision = 1) => ({ schemaVersion: 1, revision, asOf: '2026-11-05T00:00:00Z',
    dots: [{ id: dot.id, available: true, taskTotal: 1, tasks: [realSummary] }], detail: realDetail });

describe('real Dots workbench reads', () => {
    it('shows result collection only with a terminal signal for active work, preserving review and pause cards', () => {
        const task = { ...realDetail.tasks[0], status: 'running', statusLabel: '执行中', needsReview: false,
            reason: 'CONTROL_TIMEOUT', result: null, executionOutcome: null, sendRequestID: 'send', turnID: 'original',
            timing: { endedAt: 123 } };
        const collecting = '执行已结束，等待收齐结果';
        const legacy = { ...task, recovery: '已记录执行终态，系统仍在收集原轮次的结果。' };
        expect(testloopWorkStatus(legacy)).toBe(collecting);
        expect(testloopWorkStatus({ ...task, resultCollecting: true })).toBe(collecting);
        expect(testloopWorkStatus({ ...legacy, resultCollecting: false })).toBe('执行中');
        expect(testloopWorkStatus({ ...task, executionOutcome: 'completed' })).toBe(collecting);
        expect(testloopWorkStatus({ ...task, status: 'observing', statusLabel: undefined, executionOutcome: 'failed' })).toBe(collecting);
        expect(testloopWorkStatus({ ...task, executionSessionId: null, executionOutcome: 'completed' })).toBe('执行中');
        expect(testloopWorkStatus(task)).toBe('执行中');
        expect(testloopWorkStatus({ ...legacy, status: 'paused', statusLabel: '已暂停' })).toBe('已暂停');
        expect(testloopWorkStatus({ ...legacy, statusLabel: '结果已收齐，等待送达' })).toBe('结果已收齐，等待送达');
        expect(testloopWorkStatus({ ...legacy, cancelPending: true })).toBe('取消中');
        expect(testloopWorkStatus({ ...legacy, statusLabel: undefined, needsReview: true })).toBe('执行已结束，待验收');
        expect(testloopWorkStatus({ ...legacy, statusLabel: collecting, observationError: 'hosted_task_observation_turn_not_owned' }))
            .toBe('执行已结束，自动收集已暂停');
    });

    it('prefers the higher host record revision over late messages with a newer view time', () => {
        const current = agent(snapshot({ workbench: { ...realWorkbench(2), recordRevision: 8 } }));
        const older = agent(snapshot({ workbench: { ...realWorkbench(3), recordRevision: 7,
            detail: { ...realDetail, taskTotal: 0, tasks: [] } } }), { id: 'late', createdAt: 99 });
        const result = projectTestloopDotsMessages([older, current], workspaceId);
        expect(result.snapshot?.workbench?.recordRevision).toBe(8);
        expect(result.details[dot.id].data.taskTotal).toBe(1);
    });

    it('emits a scoped inspect command without allowing model, project or authorization overrides', () => {
        const request = { schemaVersion: 1 as const, requestId, action: 'inspect' as const, dotId: dot.id };
        expect(JSON.parse(testloopDotsCommand(request).slice(6))).toEqual(request);
        expect(() => TestloopDotsRequestSchema.parse({ ...request, projectID: 'other' })).toThrow();
    });
    it('reads actual work and memory only from matching host snapshots', () => {
        const result = projectTestloopDotsMessages([agent(snapshot({ workbench: realWorkbench() }))], workspaceId);
        expect(result.details[dot.id].data).toEqual(realDetail);
        expect(result.snapshot?.workbench?.dots[0].tasks[0].needsReview).toBe(true);
        expect(projectTestloopDotsMessages([agent(snapshot({ workbench: realWorkbench() }), { kind: 'user-text' })], workspaceId).details[dot.id]).toBeUndefined();
    });
    it('shows manual progress and result separately from the original completed work', () => {
        const manualFollowups = [{ source: 'manual', inputSeq: 9, turnID: 'manual', state: 'completed', result: '续办已完成' },
            { source: 'manual', inputSeq: 21, turnID: 'later', state: 'running' }];
        const work = { ...realDetail.tasks[0], status: 'completed', turnID: 'original', manualFollowups };
        const workbench = { ...realWorkbench(), detail: { ...realDetail, tasks: [work] } };
        const parsed = projectTestloopDotsMessages([agent(snapshot({ workbench }))], workspaceId);
        expect(parsed.details[dot.id].data.tasks[0]).toMatchObject(work);
    });
    it('accepts only bound archived continuation summaries and receipt identifiers', () => {
        const original = { ...realDetail.tasks[0], status: 'failed', needsReview: false, canContinueInNewSession: true,
            sendRequestID: 'original-send', recovery: '原会话已归档，本次未送达。' };
        const continuation = { taskId: otherRequest, sessionId: 'session_b', createRequestID: 'create_b', sendRequestID: 'send_b',
            status: 'running', statusLabel: '执行中', queueReason: null,
            execution: { mode: 'worktree', directory: '/fixture/new-session', projectID: 'approved-project' } };
        const linked = { ...original, canContinueInNewSession: false, continuation };
        const workbench = { ...realWorkbench(), detail: { ...realDetail, tasks: [linked], selectedTask: linked } };
        const projected = projectTestloopDotsMessages([agent(snapshot({ workbench }))], workspaceId);
        expect(projected.details[dot.id].data.selectedTask).toMatchObject({ canContinueInNewSession: false, continuation });
        expect(projected.details[dot.id].data.tasks[0]).toMatchObject({ recovery: original.recovery, continuation });
        for (const invalid of [{ ...continuation, taskId: 'not-a-task' }, { ...continuation, taskId: requestId },
            { ...continuation, sessionId: '../other' }, { ...continuation, createRequestID: 'https://unrelated/' },
            { ...continuation, createRequestID: 'original-send' }, { ...continuation, createRequestID: 'send_b' },
            { ...continuation, sendRequestID: 'original-send' }, { ...continuation, sendRequestID: 'https://unrelated/' }]) {
            const detail = { ...realDetail, tasks: [{ ...linked, continuation: invalid }] };
            expect(projectTestloopDotsMessages([agent(snapshot({ workbench: { ...realWorkbench(), detail } }))], workspaceId).snapshot).toBeNull();
        }
        const contradictory = { ...linked, canContinueInNewSession: true };
        const detail = { ...realDetail, tasks: [contradictory] };
        expect(projectTestloopDotsMessages([agent(snapshot({ workbench: { ...realWorkbench(), detail } }))], workspaceId).snapshot).toBeNull();
    });
    it('uses host milestone labels for work cards and detail without changing the underlying status', () => {
        for (const [status, statusLabel] of [
            ['queued', '交办未发出'], ['observing', '派发交接待确认'], ['waiting-resource', '已入队，等待资源'],
            ['awaiting_user', '等待审批'], ['awaiting_user', '等待你的答复'], ['running', '执行已结束，等待收齐结果'],
        ]) {
            const card = { ...realSummary, status, statusLabel, needsReview: false };
            const detail = { ...realDetail.tasks[0], ...card, recovery: '保留宿主提供的恢复提示' };
            const workbench = { ...realWorkbench(), dots: [{ id: dot.id, available: true, taskTotal: 1, tasks: [card] }],
                detail: { ...realDetail, tasks: [detail] } };
            const result = projectTestloopDotsMessages([agent(snapshot({ workbench }))], workspaceId);
            const parsedCard = result.snapshot!.workbench!.dots[0].tasks[0], parsedDetail = result.details[dot.id].data.tasks[0];
            expect(parsedCard.status).toBe(status);
            expect(testloopWorkStatus(parsedCard)).toBe(statusLabel);
            expect(testloopWorkStatus(parsedDetail)).toBe(statusLabel);
            expect(parsedDetail.recovery).toBe(detail.recovery);
        }
        const old = projectTestloopDotsMessages([agent(snapshot({ workbench: realWorkbench() }))], workspaceId);
        expect(testloopWorkStatus(old.details[dot.id].data.tasks[0])).toBe('执行已结束，待验收');
    });
    it('rejects a detail bound to an unknown Dot instead of mixing private memory', () => {
        const workbench = { ...realWorkbench(), detail: { ...realDetail, dotId: otherRequest } };
        expect(projectTestloopDotsMessages([agent(snapshot({ workbench }))], workspaceId).snapshot).toBeNull();
    });
    it('retains a Dot detail across directory refreshes and ignores a late older read', () => {
        const current = agent(snapshot({ workbench: realWorkbench(3) }));
        const older = agent(snapshot({ workbench: { ...realWorkbench(2), detail: { ...realDetail, taskTotal: 0, tasks: [] } } }), { id: 'late-old', createdAt: 99 });
        const list = agent(snapshot({ workbench: { ...realWorkbench(4), detail: undefined } }), { id: 'latest-list', createdAt: 100 });
        const result = projectTestloopDotsMessages([current, older, list], workspaceId);
        expect(result.details[dot.id].data.tasks).toHaveLength(1);
        expect(result.snapshot?.workbench?.revision).toBe(4);
    });
    it('keeps old host snapshots usable without fabricating work or memory data', () => {
        const result = projectTestloopDotsMessages([agent(snapshot())], workspaceId);
        expect(result.snapshot?.dots).toEqual([dot]);
        expect(result.snapshot?.workbench).toBeUndefined();
        expect(Object.keys(result.details)).toHaveLength(0);
    });
    it('keeps execution completion distinct from acceptance and honors a paused goal', () => {
        expect(testloopWorkStatus({ status: 'awaiting_user', needsReview: true })).toBe('执行已结束，待验收');
        expect(testloopWorkStatus({ status: 'paused', needsReview: false, goalPhase: 'repairing' })).toBe('已暂停');
    });
    it('does not hide a later rejection behind an earlier successful directory revision', () => {
        const ok = agent(snapshot({ workbench: realWorkbench(3) }));
        const rejected = agent(snapshot({ ok: false, error: 'assistant_dots_request_conflict' }), { id: 'rejected', createdAt: 100 });
        expect(projectTestloopDotsMessages([ok, rejected], workspaceId).receipts[requestId].ok).toBe(false);
    });
});

it('retires only an older offline Dot epoch and never removes a newer cached session from a stale snapshot', async () => {
    const { retiredDotSessionIds } = await import('./testloopDots');
    const workspaceId = '11111111-1111-4111-8111-111111111111', dotId = '22222222-2222-4222-8222-222222222222';
    const snapshot = { ok: true, workspaceId, dots: [{ id: dotId, sessionId: 'new', conversationEpoch: 4 }] } as any;
    const cached = (id: string, epoch?: number) => ({ id, metadata: { testloopDots: { schemaVersion: 1, kind: 'dot', workspaceId,
        workspaceSessionId: 'workspace', dotId, ...(epoch === undefined ? {} : { conversationEpoch: epoch }) } } });
    expect(retiredDotSessionIds(snapshot, [cached('old'), cached('new', 4), cached('future', 5)])).toEqual(['old']);
    expect(retiredDotSessionIds({ ...snapshot, ok: false }, [cached('old')])).toEqual([]);
});

it('accepts dispatch defaults including per-machine permission mode and rejects invalid mode keys', () => {
    const defaults = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'max', permissionMode: 'read-only' };
    const request = { schemaVersion: 1, requestId, action: 'update', dotId: dot.id, name: dot.name, instruction: dot.instruction };
    const a = { machineID: 'machine_a', connectionID: 'grant_a', defaults };
    const b = { machineID: 'machine_b', connectionID: 'grant_b', defaults: null };
    expect(TestloopDotsRequestSchema.safeParse({ ...request, dispatchChanges: [a, b] }).success).toBe(true);
    expect(TestloopDotsRequestSchema.safeParse({ ...request, dispatchChanges: [a, a] }).success).toBe(false);
    expect(TestloopDotsRequestSchema.safeParse({ ...request, dispatchChanges: [a], dispatchDefaults: null }).success).toBe(false);
    expect(TestloopDotsRequestSchema.safeParse({ ...request, dispatchChanges: [{ ...a, defaults: { ...defaults, permissionMode: 'bad mode' } }] }).success).toBe(false);
    const dispatchByMachine = { [dot.id]: [{ machineID: a.machineID, defaults }, { machineID: b.machineID, defaults: null }] };
    expect(projectTestloopDotsMessages([agent(snapshot({ dispatchByMachine }))] as any, workspaceId)
        .snapshot?.dispatchByMachine).toEqual(dispatchByMachine);
    expect(TestloopDotsRequestSchema.safeParse({ ...request, dispatchDefaults: defaults }).success).toBe(true);
    expect(TestloopDotsRequestSchema.safeParse({ ...request, dispatchDefaults: null }).success).toBe(true);
    expect(TestloopDotsRequestSchema.safeParse({ ...request, dispatchDefaults: { ...defaults, permissionMode: 'bad mode' } }).success).toBe(false);
    expect(projectTestloopDotsMessages([agent(snapshot({ dots: [{ ...dot, dispatchDefaults: defaults }] }))] as any, workspaceId)
        .snapshot?.dots[0]?.dispatchDefaults).toEqual(defaults);
});

it('validates workerInstruction commands and projects snapshot capability and work card workerInstructions', () => {
    expect(TestloopDotsRequestSchema.safeParse({
        schemaVersion: 1, requestId, action: 'create', name: dot.name, instruction: dot.instruction,
        workerInstruction: '  只读验证优先  ',
    }).success).toBe(true);
    expect(TestloopDotsRequestSchema.safeParse({
        schemaVersion: 1, requestId, action: 'update', dotId: dot.id, name: dot.name, instruction: dot.instruction,
        workerInstruction: null,
    }).success).toBe(true);
    expect(TestloopDotsRequestSchema.safeParse({
        schemaVersion: 1, requestId, action: 'update', dotId: dot.id, dotSessionId: 'dot-session',
        expectedWorkerInstruction: '', workerInstruction: '补充内容',
    }).success).toBe(true);
    expect(TestloopDotsRequestSchema.safeParse({
        schemaVersion: 1, requestId, action: 'update', dotId: dot.id, dotSessionId: 'dot-session',
        expectedWorkerInstruction: '旧内容', workerInstruction: '',
    }).success).toBe(true);
    expect(TestloopDotsRequestSchema.safeParse({
        schemaVersion: 1, requestId, action: 'update', dotId: dot.id, dotSessionId: 'dot-session',
        expectedWorkerInstruction: '', workerInstruction: null,
    }).success).toBe(false);
    expect(TestloopDotsRequestSchema.safeParse({
        schemaVersion: 1, requestId, action: 'update', dotId: dot.id, dotSessionId: 'dot-session',
        expectedWorkerInstruction: '', workerInstruction: 'x'.repeat(2001),
    }).success).toBe(false);

    const workerInstructions = {
        schemaVersion: 1 as const,
        account: { text: '账号接单规范', version: 0 },
        dot: { text: 'Dot接单补充', version: 2 },
        inputDigest: 'sha256:' + 'a'.repeat(64),
    };
    const dotWithWorker = { ...dot, workerInstruction: 'Dot接单补充', workerInstructionVersion: 2 };
    const taskWithWorker = { ...realDetail.tasks[0], workerInstructions };
    const workbench = {
        ...realWorkbench(),
        detail: { ...realDetail, tasks: [realDetail.tasks[0]], selectedTask: taskWithWorker },
    };
    const projected = projectTestloopDotsMessages([agent(snapshot({
        workerInstructionEditor: true,
        dots: [dotWithWorker],
        workbench,
    }))], workspaceId);
    expect(projected.snapshot?.workerInstructionEditor).toBe(true);
    expect(projected.snapshot?.dots[0]).toMatchObject({ workerInstruction: 'Dot接单补充', workerInstructionVersion: 2 });
    expect(projected.details[dot.id].data.selectedTask?.workerInstructions).toEqual(workerInstructions);

    // Rejects malformed empty workerInstructions object on workDetail
    const malformedDetail = {
        ...realDetail,
        tasks: [{ ...realDetail.tasks[0], workerInstructions: { schemaVersion: 1, inputDigest: 'sha256:' + 'b'.repeat(64) } }],
    };
    expect(projectTestloopDotsMessages([agent(snapshot({
        workbench: { ...realWorkbench(), detail: malformedDetail },
    }))], workspaceId).snapshot).toBeNull();
});

it('supports selectable claude chat agent and agentModelOptions while keeping codex default for legacy payloads', () => {
    expect(TestloopDotsRequestSchema.safeParse({
        ...request,
        settings: { agent: 'claude', model: 'sonnet', effort: 'high' },
    }).success).toBe(true);
    const legacySnapshot = projectTestloopDotsMessages([agent(snapshot({
        dots: [{ ...dot, settings: { model: 'gpt-6.1-sol', effort: 'xhigh' } }],
    }))], workspaceId);
    expect(legacySnapshot.snapshot?.dots[0]?.settings?.agent).toBe('codex');

    const dualSnapshot = projectTestloopDotsMessages([agent(snapshot({
        dots: [{ ...dot, settings: { agent: 'claude', model: 'sonnet', effort: 'high' } }],
        agentModelOptions: {
            codex: [{ code: 'gpt-6.1-sol', value: 'Sol', thinkingLevels: ['xhigh'], defaultThinkingLevel: 'xhigh' }],
            claude: [{ code: 'default', value: '默认 · Custom', description: 'Claude Code default', thinkingLevels: ['low', 'high', 'max'], defaultThinkingLevel: 'max', isDefault: true }],
        },
    }))], workspaceId);
    expect(dualSnapshot.snapshot?.dots[0]?.settings?.agent).toBe('claude');
    expect(dualSnapshot.snapshot?.agentModelOptions?.claude?.[0]).toMatchObject({ code: 'default', isDefault: true, description: 'Claude Code default' });

    const agySettings = { agent: 'agy', model: 'claude-sonnet-5-5', effort: 'low' };
    const agyOption = { code: agySettings.model, value: 'Sonnet', thinkingLevels: ['low'], defaultThinkingLevel: 'low' };
    expect(TestloopDotsRequestSchema.safeParse({ ...request, settings: agySettings }).success).toBe(true);
    const agySnapshot = projectTestloopDotsMessages([agent(snapshot({
        dots: [dot], hostedAgy: { modelOptions: [agyOption], settings: { [dot.id]: agySettings } },
    }))], workspaceId).snapshot;
    expect(agySnapshot?.dots[0]?.settings).toEqual(agySettings);
    expect(agySnapshot?.agentModelOptions?.agy).toEqual([agyOption]);

    const twelveDots = Array.from({ length: 12 }, (_, idx) => {
        const id = `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`;
        return { ...dot, id, name: `Dot ${idx + 1}`, sessionId: `dot-session-${idx + 1}` };
    });
    const manyDots = twelveDots.map(item => ({ id: item.id, available: true, taskTotal: 0, tasks: [] }));
    const manyDotsResult = projectTestloopDotsMessages([agent(snapshot({
        dots: twelveDots,
        workbench: { schemaVersion: 1, revision: 1, asOf: '2026-11-05T00:00:00Z', dots: manyDots },
    }))], workspaceId);
    expect(manyDotsResult.snapshot?.workbench?.dots).toHaveLength(12);
});

it('maps pre-dispatch denial reasons concretely without misattributing them to authorization revocation', () => {
    expect(dotSupplementReceipt.parse({ requestID: 'pending-note', delivery: 'turn-only', status: 'pending' }).delivery).toBe('turn-only');
    expect(testloopWorkQueueReason('DOT_AGENT_NOT_ALLOWED')).toMatch(/执行器.*执行机器与模型/);
    expect(testloopWorkQueueReason('mandate_session_operation_unknown')).toMatch(/原会话.*上一次请求.*不要重复发送/);
    expect(testloopWorkQueueReason('mandate_concurrency_limit')).toMatch(/并发上限，未入队.*不会自动执行.*等待空出名额/);
    expect(testloopWorkQueueReason('mandate_session_not_owned')).toContain('不能跨授权续办');
    expect(testloopWorkQueueReason('DOT_PERMISSION_NOT_ALLOWED')).toContain('权限');
    expect(testloopWorkQueueReason('OPTION_DENIED')).toContain('启动选项');
    expect(testloopWorkQueueReason('OPTION_DENIED')).not.toContain('执行授权已失效');
    expect(testloopWorkQueueReason('SCOPE_DENIED')).toContain('授权范围');
    expect(testloopWorkQueueReason('PROJECT_BINDING_CHANGED')).toContain('项目授权绑定');
    expect(testloopWorkQueueReason('PROJECT_PATH_CHANGED')).toContain('项目目录路径');
    expect(testloopWorkQueueReason('WORKTREE_BINDING_CHANGED')).toContain('工作目录绑定');
    expect(testloopWorkQueueReason('authorization_revoked')).toContain('执行授权已失效');
});

it('validates clone commands, snapshot cloneResult/cloneDotEditor, shared create target slot, and Chinese error/warning mappings', () => {
    const cloneReq = {
        schemaVersion: 1 as const,
        requestId: otherRequest,
        action: 'clone' as const,
        sourceDotId: dot.id,
        name: '写作助理 副本',
        settings: { agent: 'claude' as const, model: 'claude-sonnet', effort: 'high' as const },
        copyModules: { instructions: true, dispatch: true, mcpAndProjects: true, memory: true, todos: false },
    };
    expect(TestloopDotsRequestSchema.parse(cloneReq)).toEqual(cloneReq);
    expect(dotsWorkspaceCommandTarget(cloneReq)).toBeUndefined();
    expect(() => TestloopDotsRequestSchema.parse({ ...cloneReq, extraField: 1 })).toThrow();
    expect(() => TestloopDotsRequestSchema.parse({ ...cloneReq, name: 'x'.repeat(81) })).toThrow();
    expect(() => TestloopDotsRequestSchema.parse({ ...cloneReq, sourceDotId: 'not-a-uuid' })).toThrow();

    const clonedDot = {
        id: '66666666-6666-4666-8666-666666666666',
        name: '写作助理 副本',
        instruction: dot.instruction,
        sessionId: 'dot-session-clone',
        status: 'active' as const,
        settings: cloneReq.settings,
    };
    const projected = projectTestloopDotsMessages([agent(snapshot({
        revision: 2,
        requestId: otherRequest,
        cloneDotEditor: 1,
        dots: [dot, clonedDot],
        cloneResult: {
            sourceDotId: dot.id,
            clonedDotId: clonedDot.id,
            copiedModules: ['instructions', 'dispatch', 'mcpAndProjects', 'memory'],
            skippedModules: ['todos'],
            warnings: [{ module: 'mcpAndProjects', code: 'dot_access_clone_fallback_restricted', message: '4090Wsl2' }],
        },
    }))], workspaceId);
    expect(projected.snapshot?.cloneDotEditor).toBe(1);
    expect(projected.snapshot?.cloneResult).toEqual({
        sourceDotId: dot.id,
        clonedDotId: clonedDot.id,
        copiedModules: ['instructions', 'dispatch', 'mcpAndProjects', 'memory'],
        skippedModules: ['todos'],
        warnings: [{ module: 'mcpAndProjects', code: 'dot_access_clone_fallback_restricted', message: '4090Wsl2' }],
    });

    expect(dotProjectError('dot_clone_source_not_found')).toContain('源 Dot');
    expect(dotProjectError('dot_clone_unsupported')).toContain('尚未支持复制');
    expect(dotProjectError('dot_clone_control_unavailable')).toContain('Control');
    expect(dotProjectError('dot_access_clone_fallback_restricted')).toContain('降级为受限状态');
    expect(formatDotCloneWarning({ module: 'mcpAndProjects', code: 'dot_access_clone_fallback_restricted' })).toContain('降级为受限状态');
    expect(formatDotCloneWarning({ module: 'memory', code: 'custom_code', message: '2 条记忆跳过' })).toBe('Dot 级长期记忆：2 条记忆跳过');

    // Structured resultCollecting takes precedence over UI copy variations
    expect(collectingWorkResult({
        status: 'running',
        statusLabel: 'Running (EN localized copy)',
        recovery: 'English recovery text',
        needsReview: false,
        resultCollecting: true,
    })).toBe(true);
    expect(collectingWorkResult({
        status: 'running',
        statusLabel: '执行已结束，等待收齐结果',
        recovery: '已记录执行终态，系统仍在收集原轮次的结果',
        needsReview: false,
        resultCollecting: false,
    })).toBe(false);
});
