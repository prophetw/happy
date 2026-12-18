import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), values: new Map<string, string>(), failStorage: false }));
vi.mock('./apiSocket', () => ({ apiSocket: { sessionRPC: mocks.rpc } }));
vi.mock('react-native-mmkv', () => ({ MMKV: class {
    getString(key: string) { return mocks.values.get(key); }
    getAllKeys() { return [...mocks.values.keys()]; }
    set(key: string, value: string) { if (mocks.failStorage) throw new Error('disk full'); mocks.values.set(key, value); }
    delete(key: string) { if (mocks.failStorage) throw new Error('disk full'); mocks.values.delete(key); }
} }));

import { discardDotsWorkspaceCommand, DotsWorkspaceCommandRejectedError, isPreEnqueueDotsRejection,
    loadAbandonedDotsCommandIds, loadDotsWorkspaceCommandStates, loadReconciledDotArchives,
    saveDotsWorkspaceCommand, saveReconciledDotArchive, settleDotsWorkspaceCommand,
    subscribeDotsWorkspaceCommand, requestDotsWorkspaceCommand, readDotsWorkspaceCommandReceipt,
    requestDotWorkAction, requestDotSupplement } from './dotsWorkspaceCommand';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const requestId = '22222222-2222-4222-8222-222222222222';
const otherRequest = '44444444-4444-4444-8444-444444444444';
const dotId = '33333333-3333-4333-8333-333333333333';
const command = { schemaVersion: 1 as const, requestId, action: 'create' as const, name: '助理', instruction: '整理通知' };
const dot = { id: dotId, name: '助理', instruction: '整理通知', sessionId: 'dot-session', status: 'active' as const };
const snapshot = { schemaVersion: 1 as const, workspaceId, requestId, revision: 1, ok: true, dots: [dot] };
const applied = { schemaVersion: 1 as const, workspaceId, requestId, status: 'applied' as const, error: null, snapshot };

beforeEach(() => { mocks.rpc.mockReset(); mocks.values.clear(); mocks.failStorage = false; });
afterEach(() => vi.useRealTimers());

it('returns the confirmed command result through the encrypted workspace RPC', async () => {
    mocks.rpc.mockResolvedValue({ ok: true, data: applied });
    await expect(requestDotsWorkspaceCommand('workspace-session', workspaceId, command)).resolves.toEqual(applied);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('workspace-session', 'testloop-dots-command', {
        schemaVersion: 1, workspaceId, command,
    });
});

it('rejects a receipt for another binding or one without a durable terminal outcome', async () => {
    for (const patch of [
        { workspaceId: dotId }, { requestId: dotId }, { snapshot: undefined },
        { snapshot: { ...snapshot, requestId: dotId } }, { snapshot: { ...snapshot, workspaceId: dotId } },
        { snapshot: { ...snapshot, ok: false } }, { error: 'not_really_applied' },
        { status: 'rejected', error: null, snapshot: undefined },
    ]) {
        mocks.rpc.mockResolvedValue({ ok: true, data: { ...applied, ...patch } });
        await expect(requestDotsWorkspaceCommand('workspace-session', workspaceId, command)).rejects.toThrow('dots_command_invalid_response');
    }
});

it('accepts only management writes and requires the matching deletion proof', async () => {
    mocks.rpc.mockResolvedValue({ ok: true, data: applied });
    await expect(requestDotsWorkspaceCommand('workspace-session', workspaceId,
        { schemaVersion: 1, requestId, action: 'list' } as any)).rejects.toThrow('dots_command_invalid_request');
    expect(mocks.rpc).not.toHaveBeenCalled();
    await expect(requestDotsWorkspaceCommand('workspace-session', workspaceId,
        { schemaVersion: 1, requestId, action: 'delete', dotId })).rejects.toThrow('dots_command_invalid_response');
});

it('bounds a lost response as unknown so the original command remains recoverable', async () => {
    vi.useFakeTimers();
    mocks.rpc.mockImplementation(() => new Promise(() => {}));
    const outcome = expect(requestDotsWorkspaceCommand('workspace-session', workspaceId, command))
        .rejects.toThrow('dots_command_transport_unconfirmed');
    await vi.advanceTimersByTimeAsync(10000);
    await outcome;
}, 500);

it('accepts only a matching supplement receipt and never promotes a gateway acknowledgement', async () => {
    const binding = { workspaceId, dotId, dotSessionId: 'dot-session', taskId: requestId, sendRequestID: 'original-send',
        turnID: 'turn-a', requestID: otherRequest };
    const action = { ...binding, operation: 'supplement' as const, delivery: 'immediate' as const, text: '追加' };
    const reply = { schemaVersion: 1, action: 'work-action', ...binding, operation: 'supplement', status: 'delivered' };
    for (const patch of [
        { workspaceId: requestId }, { dotId: workspaceId }, { dotSessionId: 'other' }, { taskId: otherRequest },
        { turnID: 'turn-b' }, { turnID: undefined }, { requestID: requestId }, { sendRequestID: 'other' },
        { operation: 'supplement-receipt' }, { status: 'submitted' }, { status: 'confirmed' },
    ]) {
        mocks.rpc.mockResolvedValueOnce({ ok: true, data: { ...reply, ...patch } });
        await expect(requestDotSupplement('workspace-session', action)).rejects.toThrow('dots_command_invalid_response');
    }
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: reply });
    await expect(requestDotSupplement('workspace-session', { ...action, delivery: 'queue' })).rejects.toThrow('dots_command_invalid_response');
    mocks.rpc.mockResolvedValueOnce({ ok: false, error: 'assistant_dots_invalid_command' });
    await expect(requestDotSupplement('workspace-session', action)).resolves.toMatchObject({ status: 'failed' });
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: { ...reply, operation: 'supplement-receipt' } });
    await expect(requestDotSupplement('workspace-session', { ...binding, operation: 'supplement-receipt' }))
        .resolves.toEqual({ status: 'delivered', requestID: otherRequest, turnID: 'turn-a' });
    expect(mocks.rpc.mock.calls.at(-1)?.[2]).toEqual({ schemaVersion: 1, action: 'work-action', ...binding, operation: 'supplement-receipt' });
});

it('validates archived continuation replies against the original send and new task binding', async () => {
    const action = { operation: 'continue-archived' as const, dotId, dotSessionId: 'dot-session', taskId: requestId, sendRequestID: 'original-send' };
    const reply = { schemaVersion: 1, action: 'work-action', workspaceId, ...action, status: 'pending',
        continuationTaskId: otherRequest, continuationSessionId: 'session_b', continuationCreateRequestID: 'create_b',
        continuationSendRequestID: 'send_b', continuationStatus: 'running' };
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: reply });
    await expect(requestDotWorkAction('workspace-session', workspaceId, action)).resolves.toBe('pending');
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('workspace-session', 'testloop-dots-command', {
        schemaVersion: 1, action: 'work-action', workspaceId, ...action,
    });
    for (const patch of [
        { sendRequestID: 'other-send' }, { continuationCreateRequestID: undefined }, { continuationCreateRequestID: ' ' },
        { continuationTaskId: requestId }, { continuationSendRequestID: 'original-send' },
        { continuationSendRequestID: reply.continuationCreateRequestID }, { status: 'finished' },
    ]) {
        mocks.rpc.mockResolvedValueOnce({ ok: true, data: { ...reply, ...patch } });
        await expect(requestDotWorkAction('workspace-session', workspaceId, action)).rejects.toThrow('dots_command_invalid_response');
    }
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: { schemaVersion: 1, action: 'work-action', workspaceId, ...action, status: 'finished' } });
    await expect(requestDotWorkAction('workspace-session', workspaceId, action)).resolves.toBe('finished');
});

it('validates stop-launch-watch and continue-launch replies against the original createRequestID', async () => {
    const stopAction = { operation: 'stop-launch-watch' as const, dotId, dotSessionId: 'dot-session', taskId: requestId, createRequestID: 'ht_first_orig' };
    for (const status of ['canceled', 'recovered', 'finished', 'pending'] as const) {
        mocks.rpc.mockResolvedValueOnce({ ok: true, data: { schemaVersion: 1, action: 'work-action', workspaceId, ...stopAction, status } });
        await expect(requestDotWorkAction('workspace-session', workspaceId, stopAction)).resolves.toBe(status);
    }
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: { schemaVersion: 1, action: 'work-action', workspaceId, ...stopAction, createRequestID: 'other', status: 'canceled' } });
    await expect(requestDotWorkAction('workspace-session', workspaceId, stopAction)).rejects.toThrow('dots_command_invalid_response');

    const contAction = { operation: 'continue-launch' as const, dotId, dotSessionId: 'dot-session', taskId: requestId, createRequestID: 'ht_first_orig' };
    const contReply = { schemaVersion: 1, action: 'work-action', workspaceId, ...contAction, status: 'pending',
        continuationTaskId: otherRequest, continuationSessionId: 'session_new', continuationCreateRequestID: 'ht_new_create',
        continuationSendRequestID: 'ht_new_send', continuationStatus: 'running' };
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: contReply });
    await expect(requestDotWorkAction('workspace-session', workspaceId, contAction)).resolves.toBe('pending');
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: { schemaVersion: 1, action: 'work-action', workspaceId, ...contAction, status: 'recovered' } });
    await expect(requestDotWorkAction('workspace-session', workspaceId, contAction)).resolves.toBe('recovered');
    for (const patch of [
        { createRequestID: 'other-create' }, { continuationTaskId: requestId },
        { continuationCreateRequestID: 'ht_first_orig' }, { continuationSendRequestID: 'ht_first_orig' },
        { status: 'recovered', continuationTaskId: otherRequest },
    ]) {
        mocks.rpc.mockResolvedValueOnce({ ok: true, data: { ...contReply, ...patch } });
        await expect(requestDotWorkAction('workspace-session', workspaceId, contAction)).rejects.toThrow('dots_command_invalid_response');
    }
});

function scope(account = 'account-a', serverUrl = 'https://relay.example') {
    const key = Buffer.alloc(32, account === 'account-a' ? 7 : 8);
    return { workspaceId, sessionId: 'workspace-session', serverUrl, encryption: {
        anonID: account,
        encryptRaw: async (value: unknown) => {
            const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
            return Buffer.concat([nonce, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString('base64');
        },
        decryptRaw: async (value: string) => {
            const raw = Buffer.from(value, 'base64'), cipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
            cipher.setAuthTag(raw.subarray(-16));
            return JSON.parse(Buffer.concat([cipher.update(raw.subarray(12, -16)), cipher.final()]).toString());
        },
    } };
}

it('restores the original encrypted intent after remount without exposing it to another account or relay', async () => {
    await saveDotsWorkspaceCommand(scope(), command);
    await expect(loadDotsWorkspaceCommandStates(scope())).resolves.toEqual([{ command }]);
    await expect(loadDotsWorkspaceCommandStates(scope('account-b'))).resolves.toEqual([]);
    await expect(loadDotsWorkspaceCommandStates(scope('account-a', 'https://other.example'))).resolves.toEqual([]);
    expect([...mocks.values.values()].join('')).not.toContain('整理通知');
    expect([...mocks.values.values()].join('')).not.toContain(requestId);
});

it('keeps one immutable pending command when two workspace views submit concurrently', async () => {
    const other = { ...command, requestId: dotId, name: '另一助理' };
    const results = await Promise.allSettled([
        saveDotsWorkspaceCommand(scope(), command), saveDotsWorkspaceCommand(scope(), other),
    ]);
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    await expect(loadDotsWorkspaceCommandStates(scope())).resolves.toEqual([{ command }]);
    await expect(saveDotsWorkspaceCommand(scope(), { ...command, instruction: '改变的草稿' })).rejects.toThrow('dots_command_request_conflict');
    await expect(saveDotsWorkspaceCommand(scope(), command)).resolves.toBe(false);
});

it('keeps new profile commands outside the old reader key range while blocking conflicting requests in either direction', async () => {
    const bound = scope(), scopeKey = JSON.stringify([bound.encryption.anonID, bound.serverUrl, bound.sessionId, workspaceId]);
    const clear = { schemaVersion: 1 as const, requestId, action: 'clear' as const, dotId };
    const patch = { schemaVersion: 1 as const, action: 'update' as const, dotId, dotSessionId:dot.sessionId,
        requestId:otherRequest, expectedEditVersion:'sha256:' + '1'.repeat(64), name:'新名称' };
    const renewal = { schemaVersion: 1 as const, action: 'update' as const, dotId, dotSessionId:dot.sessionId,
        requestId:workspaceId, renewProject:{machineID:'one',projectID:'alpha',lease:'sha256:' + '2'.repeat(64)} };
    await saveDotsWorkspaceCommand(bound, clear);
    const oldPending = [...mocks.values.entries()];
    await expect(saveDotsWorkspaceCommand(bound, patch)).rejects.toThrow('dots_command_pending');
    await expect(saveDotsWorkspaceCommand(bound, renewal)).rejects.toThrow('dots_command_invalid_request');
    await expect(requestDotsWorkspaceCommand(bound.sessionId, workspaceId, renewal)).rejects.toThrow('dots_command_invalid_request');
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect([...mocks.values.entries()]).toEqual(oldPending);
    await settleDotsWorkspaceCommand(bound, clear, applied);
    const oldKeys = () => [...mocks.values.entries()].filter(([key]) => key === scopeKey || key.startsWith(scopeKey + ':'));
    const oldReceipt = oldKeys();
    expect(oldReceipt).toHaveLength(1);
    for (const edit of [patch, renewal]) {
        if ('renewProject' in edit) {
            // Simulate the encrypted record from the last app version, never produce a new one.
            mocks.values.set(`dot-edit:${scopeKey}:${dotId}`, await bound.encryption.encryptRaw({
                schemaVersion: 2, accountId: bound.encryption.anonID, serverUrl: bound.serverUrl, sessionId: bound.sessionId,
                workspaceId, command: edit,
            }));
            const data = { ...applied, requestId: edit.requestId, snapshot: { ...snapshot, requestId: edit.requestId } };
            mocks.rpc.mockResolvedValue({ ok: true, data });
            await expect(readDotsWorkspaceCommandReceipt(bound.sessionId, workspaceId, edit)).resolves.toEqual(data);
            expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith(bound.sessionId, 'testloop-dots-read', {
                schemaVersion: 1, workspaceId, action: 'receipt', command: edit,
            });
        } else await expect(saveDotsWorkspaceCommand(bound, edit)).resolves.toBe(true);
        expect(oldKeys()).toEqual(oldReceipt);
        await expect(saveDotsWorkspaceCommand(bound, { ...clear, requestId:dotId })).rejects.toThrow('dots_command_pending');
        await expect(loadDotsWorkspaceCommandStates(bound)).resolves.toContainEqual({command:edit});
        await settleDotsWorkspaceCommand(bound, edit, {...applied,requestId:edit.requestId,snapshot:{...snapshot,requestId:edit.requestId}});
        expect(oldKeys()).toEqual(oldReceipt);
        expect((await loadDotsWorkspaceCommandStates(bound)).find(s=>s.command.requestId===edit.requestId)?.result?.status).toBe('applied');
    }
});

it('recovers a legacy clear while persisting an independent Dot write and settling both in either order', async () => {
    const bound = scope();
    const clear = { schemaVersion: 1 as const, requestId, action: 'clear' as const, dotId };
    const other = { ...clear, requestId: dotId, dotId: workspaceId };
    mocks.values.set(JSON.stringify([bound.encryption.anonID, bound.serverUrl, bound.sessionId, workspaceId]),
        await bound.encryption.encryptRaw({ schemaVersion: 1, serverUrl: bound.serverUrl,
            sessionId: bound.sessionId, workspaceId, command: clear }));
    await expect(saveDotsWorkspaceCommand(bound, other)).resolves.toBe(true);
    await expect(saveDotsWorkspaceCommand(bound, { schemaVersion:1, action:'update', dotId, dotSessionId:dot.sessionId,
        requestId:otherRequest, expectedEditVersion:'sha256:'+'a'.repeat(64), name:'改名' })).rejects.toThrow('dots_command_pending');
    await expect(saveDotsWorkspaceCommand(bound, { ...clear, requestId: workspaceId })).rejects.toThrow('dots_command_pending');
    await settleDotsWorkspaceCommand(bound, clear, applied);
    await expect(loadDotsWorkspaceCommandStates(bound)).resolves.toEqual(expect.arrayContaining([{ command: clear, result: applied }, { command: other }]));
    await settleDotsWorkspaceCommand(bound, other, { ...applied, requestId: other.requestId,
        snapshot: { ...snapshot, requestId: other.requestId } });
    expect((await loadDotsWorkspaceCommandStates(bound)).map(state => state.result?.requestId).sort()).toEqual([requestId, other.requestId].sort());
});

it('shares and restores the terminal receipt without allowing a stale receipt to clear a newer intent', async () => {
    const listener = vi.fn(), foreign = vi.fn();
    const off = subscribeDotsWorkspaceCommand(scope(), listener), offForeign = subscribeDotsWorkspaceCommand(scope('account-b'), foreign);
    await saveDotsWorkspaceCommand(scope(), command);
    await settleDotsWorkspaceCommand(scope(), command, applied);
    await expect(loadDotsWorkspaceCommandStates(scope())).resolves.toEqual([{ command, result: applied }]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(foreign).not.toHaveBeenCalled();
    const next = { ...command, requestId: dotId, name: '下一次' };
    await saveDotsWorkspaceCommand(scope(), next);
    await settleDotsWorkspaceCommand(scope(), command, applied);
    await expect(loadDotsWorkspaceCommandStates(scope())).resolves.toEqual([{ command: next }]);
    off(); offForeign();
});

it('discards an unsettled v1/v2/dot-edit command with tombstone without touching settled or newer records', async () => {
    const bound = scope();
    const listener = vi.fn();
    const off = subscribeDotsWorkspaceCommand(bound, listener);
    const edit = {
        schemaVersion: 1 as const, action: 'update' as const, dotId, dotSessionId: dot.sessionId,
        requestId: otherRequest, expectedEditVersion: 'sha256:' + '3'.repeat(64), name: '改名',
    };
    await saveDotsWorkspaceCommand(bound, edit);
    await expect(discardDotsWorkspaceCommand(bound, edit)).resolves.toBe(true);
    await expect(loadDotsWorkspaceCommandStates(bound)).resolves.toEqual([]);
    await expect(loadAbandonedDotsCommandIds(bound)).resolves.toEqual(new Set([otherRequest]));
    await expect(loadAbandonedDotsCommandIds(scope('account-b'))).resolves.toEqual(new Set());
    // Re-discarding is an idempotent no-op
    await expect(discardDotsWorkspaceCommand(bound, edit)).resolves.toBe(false);

    // Legacy v1 key can also be discarded safely
    const legacy = { schemaVersion: 1 as const, requestId, action: 'clear' as const, dotId };
    const legacyKey = JSON.stringify([bound.encryption.anonID, bound.serverUrl, bound.sessionId, workspaceId]);
    mocks.values.set(legacyKey, await bound.encryption.encryptRaw({
        schemaVersion: 1, serverUrl: bound.serverUrl, sessionId: bound.sessionId, workspaceId, command: legacy,
    }));
    await expect(discardDotsWorkspaceCommand(bound, legacy)).resolves.toBe(true);
    await expect(loadDotsWorkspaceCommandStates(bound)).resolves.toEqual([]);
    await expect(loadAbandonedDotsCommandIds(bound)).resolves.toEqual(new Set([otherRequest, requestId]));

    // Settled command cannot be discarded
    await saveDotsWorkspaceCommand(bound, command);
    await settleDotsWorkspaceCommand(bound, command, applied);
    await expect(discardDotsWorkspaceCommand(bound, command)).resolves.toBe(false);
    expect((await loadDotsWorkspaceCommandStates(bound)).length).toBe(1);
    off();
});

it('persists reconciled archive markers per account/scope idempotently and classifies pre-enqueue rejections', async () => {
    const bound = scope();
    const listener = vi.fn();
    const off = subscribeDotsWorkspaceCommand(bound, listener);
    const rec = { dotId, dotSessionId: 'old-dot-session', requestId, outcome: 'archived' as const };
    await saveReconciledDotArchive(bound, rec);
    await saveReconciledDotArchive(bound, rec);
    expect(listener).toHaveBeenCalledTimes(1);
    await expect(loadReconciledDotArchives(bound)).resolves.toEqual([rec]);
    await expect(loadReconciledDotArchives(scope('account-b'))).resolves.toEqual([]);

    mocks.rpc.mockResolvedValueOnce({ ok: false, error: 'assistant_dots_invalid_command' });
    await expect(requestDotsWorkspaceCommand(bound.sessionId, workspaceId, command))
        .rejects.toSatisfy((err: unknown) => err instanceof DotsWorkspaceCommandRejectedError && isPreEnqueueDotsRejection(err));
    mocks.rpc.mockResolvedValueOnce({ ok: false, error: 'assistant_dots_operation_failed' });
    await expect(requestDotsWorkspaceCommand(bound.sessionId, workspaceId, command))
        .rejects.toSatisfy((err: unknown) => err instanceof DotsWorkspaceCommandRejectedError && !isPreEnqueueDotsRejection(err));
    for (const cloneRejection of ['dot_clone_source_not_found', 'dot_clone_unsupported', 'dot_clone_control_unavailable']) {
        mocks.rpc.mockResolvedValueOnce({ ok: false, error: cloneRejection });
        await expect(requestDotsWorkspaceCommand(bound.sessionId, workspaceId, command))
            .rejects.toSatisfy((err: unknown) => err instanceof DotsWorkspaceCommandRejectedError && isPreEnqueueDotsRejection(err));
    }
    off();
});

it('isolates clone commands under dot-clone: prefix, shares create concurrency slot, and validates cloneResult receipts', async () => {
    const bound = scope();
    const scopePrefix = JSON.stringify([bound.encryption.anonID, bound.serverUrl, bound.sessionId, workspaceId]);
    const clonedDotId = '55555555-5555-4555-8555-555555555555';
    const cloneCommand = {
        schemaVersion: 1 as const,
        requestId: otherRequest,
        action: 'clone' as const,
        sourceDotId: dotId,
        name: '助理 副本',
        settings: { agent: 'claude' as const, model: 'claude-sonnet', effort: 'high' as const },
        copyModules: { instructions: true, dispatch: true, mcpAndProjects: true, memory: true, todos: false },
    };

    // Pending create blocks clone on shared undefined target slot
    await saveDotsWorkspaceCommand(bound, command);
    await expect(saveDotsWorkspaceCommand(bound, cloneCommand)).rejects.toThrow('dots_command_pending');
    await settleDotsWorkspaceCommand(bound, command, applied);

    // Clone persists under dot-clone: prefix without touching legacy create keys
    const legacyKeysBefore = [...mocks.values.keys()].filter(k => k === scopePrefix || k.startsWith(scopePrefix + ':'));
    await expect(saveDotsWorkspaceCommand(bound, cloneCommand)).resolves.toBe(true);
    const legacyKeysAfter = [...mocks.values.keys()].filter(k => k === scopePrefix || k.startsWith(scopePrefix + ':'));
    expect(legacyKeysAfter).toEqual(legacyKeysBefore);
    expect([...mocks.values.keys()]).toContain(`dot-clone:${scopePrefix}:create`);
    await expect(loadDotsWorkspaceCommandStates(bound)).resolves.toContainEqual({ command: cloneCommand });

    // Pending clone blocks concurrent create
    await expect(saveDotsWorkspaceCommand(bound, { ...command, requestId: clonedDotId })).rejects.toThrow('dots_command_pending');

    // Validate cloneResult checks on applied receipts
    const clonedDot = { id: clonedDotId, name: '助理 副本', instruction: '整理通知', sessionId: 'dot-session-clone', status: 'active' as const };
    const validCloneApplied = {
        schemaVersion: 1 as const,
        workspaceId,
        requestId: cloneCommand.requestId,
        status: 'applied' as const,
        error: null,
        snapshot: {
            ...snapshot,
            requestId: cloneCommand.requestId,
            revision: 2,
            dots: [dot, clonedDot],
            cloneResult: {
                sourceDotId: dotId,
                clonedDotId,
                copiedModules: ['instructions', 'dispatch', 'mcpAndProjects', 'memory'] as ('instructions' | 'dispatch' | 'mcpAndProjects' | 'memory' | 'todos')[],
                skippedModules: ['todos'] as ('instructions' | 'dispatch' | 'mcpAndProjects' | 'memory' | 'todos')[],
            },
        },
    };
    mocks.rpc.mockResolvedValueOnce({ ok: true, data: validCloneApplied });
    await expect(requestDotsWorkspaceCommand(bound.sessionId, workspaceId, cloneCommand)).resolves.toEqual(validCloneApplied);

    // Mismatched sourceDotId or missing clonedDotId in snapshot.dots must be rejected
    for (const badCloneResult of [
        { sourceDotId: workspaceId, clonedDotId, copiedModules: ['instructions'] },
        { sourceDotId: dotId, clonedDotId: workspaceId, copiedModules: ['instructions'] },
    ]) {
        mocks.rpc.mockResolvedValueOnce({
            ok: true,
            data: { ...validCloneApplied, snapshot: { ...validCloneApplied.snapshot, cloneResult: badCloneResult } },
        });
        await expect(requestDotsWorkspaceCommand(bound.sessionId, workspaceId, cloneCommand)).rejects.toThrow('dots_command_invalid_response');
    }

    await settleDotsWorkspaceCommand(bound, cloneCommand, validCloneApplied);
    const loaded = await loadDotsWorkspaceCommandStates(bound);
    expect(loaded.find(item => item.command.requestId === cloneCommand.requestId)?.result).toEqual(validCloneApplied);
});
