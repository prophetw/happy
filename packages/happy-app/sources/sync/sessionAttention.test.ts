import { describe, expect, it, vi } from 'vitest';
import { decodeAttentionItem, encodeAttentionValue, getSessionAttentionKind, mergeAttentionRecord, readAttentionRecord, reconcileSessionAttention, type SessionAttentionRecord } from './sessionAttention';
import type { Session } from './storageTypes';
import { getSessionAttentionStatus } from '@/utils/sessionListStatus';
import { resolveSessionState } from './sessionState';

const record = (patch: Partial<SessionAttentionRecord> = {}): SessionAttentionRecord => ({ kind: 'done', eventId: 'done:1:1', seq: 1, at: 10, read: false, version: 0, ...patch });

describe('attention event reconciliation', () => {
    it('does not announce the paused turn as completed when its intervention is acknowledged', () => {
        const paused = { attentionKind: 'intervention', lastTurnStatus: 'completed', agentState: { humanIntervention: null } } as Session;
        expect(getSessionAttentionKind(paused, record({ kind: 'intervention' }))).toBe('intervention');
        expect(getSessionAttentionKind({ ...paused, attentionKind: 'done' }, record({ kind: 'done' }))).toBe('done');
    });
    it('keeps legacy notifications silent while showing actual permission requests', () => {
        const session = { agentState: { humanIntervention: { id: 'old' }, requests: { git: { tool: 'Bash', arguments: { command: 'git push' } } } } } as unknown as Session;
        const kind = getSessionAttentionKind(session, record({ kind: 'intervention' }));
        expect(getSessionAttentionStatus('waiting', true, kind)).toBeNull();
        const state = resolveSessionState({ agentState: session.agentState, thinking: true, isOnline: true });
        expect(getSessionAttentionStatus(state, true, kind)).toBe('permission_required');
    });
    it('does not let legacy agent state hide a newer result or a failure', () => {
        const session = { attentionKind: 'done', lastTurnStatus: 'completed', agentState: { humanIntervention: { id: 'old' } } } as unknown as Session;
        expect(getSessionAttentionKind(session, record())).toBe('done');
        expect(getSessionAttentionKind({ ...session, lastTurnStatus: 'failed' }, record({ kind: 'intervention' }))).toBe('failed');
        expect(getSessionAttentionKind({ ...session, lastTurnStatus: 'partial' }, record({ kind: 'done' }))).toBe('failed');
    });
    it('synchronizes only event metadata and strips local retry fields from the wire value', () => {
        const value = encodeAttentionValue(record({ pendingRead: true, pendingProjection: true }));
        expect(decodeAttentionItem({ key: 'session-attention-v1:s', value, version: 2 })).toEqual(['s', record({ version: 2 })]);
        expect(decodeAttentionItem({ key: 'unrelated', value, version: 1 })).toBeNull();
    });
    it('projects a legacy pending permission and waits for a newer state before resolving it', () => {
        const pushed = record({ kind: 'permission', eventId: 'permission:1:2', read: true });
        const session = { metadata: {}, agentStateVersion: 2, agentState: null, updatedAt: 12 } as Session;
        expect(reconcileSessionAttention(session, pushed)).toBe(pushed);
        const waiting = reconcileSessionAttention({ ...session, agentStateVersion: 3, agentState: {
            requests: { p: { tool: 'Bash', arguments: {}, createdAt: 13 } },
        } }, pushed);
        expect(waiting).toMatchObject({ pendingProjection: true, action: { kind: 'permission', version: 3 } });
        expect(reconcileSessionAttention({ ...session, agentStateVersion: 4, updatedAt: 15 }, waiting))
            .toMatchObject({ pendingProjection: true, action: { kind: null, version: 4, at: 15 } });
    });
    it('keeps an offline read while retrying the same event but exposes a newer completion', () => {
        const read = readAttentionRecord(record());
        expect(mergeAttentionRecord(read, record({ version: 1 }))).toMatchObject({ read: true, pendingRead: true, version: 1 });
        expect(mergeAttentionRecord(read, record({ version: 2, eventId: 'done:2:1', seq: 2 }))).toMatchObject({ read: false, eventId: 'done:2:1' });
        expect(mergeAttentionRecord(record({ version: 3 }), record({ version: 2, read: true }))).toMatchObject({ version: 3, read: false });
    });
    it('retains an offline failure until published without hiding the next turn', () => {
        const pending = record({ kind: 'failed', eventId: 'failed:1', pendingEvent: true });
        expect(mergeAttentionRecord(pending, record({ version: 1 }))).toMatchObject({ kind: 'failed', pendingEvent: true, version: 1 });
        expect(mergeAttentionRecord(pending, record({ seq: 2, eventId: 'done:2:1', version: 2 }))).toMatchObject({ kind: 'done', read: false });
    });
    it('does not let an older turn with a newer KV version replace a newer result', () => {
        expect(mergeAttentionRecord(record({ seq: 7, eventId: 'done:7:1' }), record({ kind: 'failed', seq: 3, eventId: 'failed:3', version: 1 })))
            .toMatchObject({ kind: 'done', seq: 7, version: 1, pendingEvent: true });
    });
    it('treats client done:seq and server done:seq:version as the same event without redundant pendingEvent writes', () => {
        const localUnread = record({ kind: 'done', eventId: 'done:12', seq: 12, read: false, pendingEvent: true, version: 0 });
        const serverUnread = record({ kind: 'done', eventId: 'done:12:3', seq: 12, read: false, version: 1 });
        expect(mergeAttentionRecord(localUnread, serverUnread)).toEqual(serverUnread);

        const localRead = record({ kind: 'done', eventId: 'done:12', seq: 12, read: true, pendingEvent: true, version: 0 });
        expect(mergeAttentionRecord(localRead, serverUnread)).toEqual({ ...serverUnread, read: true, pendingRead: true });

        const serverRead = record({ kind: 'done', eventId: 'done:12:3', seq: 12, read: true, version: 1 });
        expect(mergeAttentionRecord(localRead, serverRead)).toEqual(serverRead);
    });
    it('rejects malformed optional metadata without replacing valid session state', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(decodeAttentionItem({ key: 'session-attention-v1:s', value: 'invalid', version: 0 })).toBeNull();
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
    });
});
