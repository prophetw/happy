import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { isMeaningfulSessionMessage, normalizeActivityTimestamp } from '@slopus/happy-wire';
import { ApiUpdateContainerSchema } from './apiTypes';
import { normalizeRawMessage } from './typesRaw';
import type { AgentState, Session } from './storageTypes';
import { didSessionCompleteTurn, selectCompletedSessionIds } from './sessionCompletion';
import { getSessionAttentionStatus } from '@/utils/sessionListStatus';
import { selectMobileSessionAttention } from './mobileSessionAttention';

// The real store; only native storage, the socket and encryption are replaced.
vi.mock('react-native', () => ({ Platform: { OS: 'web' }, AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } }));
vi.mock('./persistence', () => ({
    loadSettings: () => ({}), loadLocalSettings: () => ({}), saveLocalSettings: vi.fn(), saveSettings: vi.fn(),
    loadPurchases: () => null, savePurchases: vi.fn(), loadProfile: () => null, saveProfile: vi.fn(),
    loadSessionDrafts: () => ({}), saveSessionDrafts: vi.fn(),
    loadRigComposerDraft: () => null, saveRigComposerDraft: vi.fn(),
    loadSessionLastMessageSentAt: () => ({}), saveSessionLastMessageSentAt: vi.fn(),
}));
vi.mock('./sync', () => ({ sync: { encryption: null } }));
vi.mock('./apiSocket', () => ({ apiSocket: { emitWithAck: vi.fn() } }));
vi.mock('@/realtime/RealtimeSession', () => ({ getCurrentRealtimeSessionId: () => null, getVoiceSession: () => null }));
vi.mock('@/components/tools/knownTools', () => ({ isMutableTool: () => true }));
vi.mock('@/text', () => ({ t: (key: string) => key }));

import { storage } from './storage';

afterEach(() => vi.unstubAllGlobals());

function session(id = 'a', patch: Partial<Session> = {}): Session {
    return {
        id, seq: 1, createdAt: 1, updatedAt: 1, active: true, activeAt: 1,
        metadata: null, metadataVersion: 0, agentState: null, agentStateVersion: 0,
        thinking: false, thinkingAt: 0, presence: 'online', ...patch,
    };
}

const permission = { requests: { p: { tool: 'Bash', arguments: {} } } } as AgentState;
const question = { communications: { q: { kind: 'form', form: { questions: [{ id: 'q', header: 'Continue', question: 'Continue?', options: [{ label: 'Yes' }] }] } } } } as AgentState;
const asyncQuestion = { communications: { q: { ...question.communications!.q, isBlocking: false } } } as AgentState;

describe('session completion', () => {
    it('recognizes an active turn becoming idle, but not an ordinary heartbeat or initial load', () => {
        expect(didSessionCompleteTurn(session('a', { thinking: true }), session())).toBe(true);
        expect(didSessionCompleteTurn(session(), session())).toBe(false);
        expect(didSessionCompleteTurn(session('a', { presence: 1 }), session())).toBe(false);
    });

    it('does not mistake a disconnect, permission prompt, or blocking question for completion', () => {
        const running = session('a', { thinking: true });
        expect(didSessionCompleteTurn(running, session('a', { presence: 2 }))).toBe(false);
        expect(didSessionCompleteTurn(running, session('a', { agentState: permission }))).toBe(false);
        expect(didSessionCompleteTurn(running, session('a', { agentState: question }))).toBe(false);
        expect(didSessionCompleteTurn(session('a', { agentState: permission }), session('a', { thinking: true }))).toBe(false);
        expect(didSessionCompleteTurn(session('a', { agentState: question }), session())).toBe(true);
    });

    it('keeps running and waiting-for-input states ahead of old unread results', () => {
        expect(getSessionAttentionStatus('thinking', true)).toBe('running');
        expect(getSessionAttentionStatus('permission_required', true)).toBe('permission_required');
        expect(getSessionAttentionStatus('input_required', true)).toBe('input_required');
        expect(getSessionAttentionStatus('waiting', true)).toBe('completed');
        expect(getSessionAttentionStatus('waiting', false)).toBeNull();
        expect(getSessionAttentionStatus('disconnected', false)).toBeNull();
    });

    it('only queues unread finished top-level conversations, newest first', () => {
        const sessions = Object.fromEntries([
            session('a'), session('b'), session('read'), session('viewing'), session('archiving'),
            session('archived', { metadata: { lifecycleState: 'archived' } as Session['metadata'] }),
            session('side', { metadata: { isSideChat: true } as Session['metadata'] }),
            session('running', { thinking: true }), session('permission', { agentState: permission }),
            session('question', { agentState: question }),
            session('offline-result', { presence: 10, active: false, metadata: { client: { id: 'rig' } } as Session['metadata'] }),
            session('inactive-cli', { presence: 10, active: false }),
        ].map(s => [s.id, s]));
        expect(selectCompletedSessionIds({
            sessions,
            unreadSessionIds: new Set(['a', 'b', 'viewing', 'archiving', 'archived', 'side', 'running', 'permission', 'question', 'deleted', 'offline-result', 'inactive-cli']),
            archivingSessionIds: new Set(['archiving']), currentViewingSessionId: 'viewing',
        })).toEqual(['offline-result', 'b', 'a']);
    });
});


describe('completion state through the real session store', () => {
    beforeEach(() => {
        storage.setState({ sessions: {}, machines: {}, unreadSessionIds: new Set(), sessionAttention: {}, archivingSessionIds: new Set(), currentViewingSessionId: null, appIsActive: true });
    });

    function apply(patch: Partial<Session>) {
        const previous = storage.getState().sessions.a ?? session();
        storage.getState().applySessions([{ ...previous, ...patch, seq: previous.seq + 1, agentStateVersion: previous.agentStateVersion + 1 }]);
    }

    it('creates one unread result per background turn, clears it on rerun, and clears it on opening', () => {
        apply({ thinking: true });
        expect(storage.getState().unreadSessionIds.size).toBe(0);
        apply({ thinking: false });
        expect(selectCompletedSessionIds(storage.getState())).toEqual(['a']);
        apply({ thinking: false });
        expect(selectCompletedSessionIds(storage.getState())).toEqual(['a']);
        apply({ thinking: true });
        expect(storage.getState().unreadSessionIds.has('a')).toBe(false);
        apply({ thinking: false });
        expect(selectCompletedSessionIds(storage.getState())).toEqual(['a']);
        storage.getState().setCurrentViewingSession('a');
        expect(storage.getState().unreadSessionIds.has('a')).toBe(false);
        expect(selectCompletedSessionIds(storage.getState())).toEqual([]);
    });

    it('does not notify for the conversation already being viewed', () => {
        apply({ thinking: true });
        storage.getState().setCurrentViewingSession('a');
        apply({ thinking: false });
        expect(storage.getState().unreadSessionIds.size).toBe(0);
    });

    it('keeps a successful retry successful after heartbeats and delayed failure metadata', () => {
        apply({ thinking: true });
        apply({ thinking: false, lastTurnStatus: 'failed' });
        storage.getState().applySessionAttention({ a: {
            kind: 'failed', eventId: 'failed:3', seq: 3, at: 10, read: false, version: 0,
        } });
        apply({ thinking: true, lastTurnStatus: undefined });
        apply({ thinking: false, lastTurnStatus: 'completed', lastTurnSeq: 5 });
        apply({ thinking: false }); // Presence refresh before the done push arrives.
        expect(storage.getState().sessions.a.attentionKind).toBe('done');
        storage.getState().applySessionAttention({ a: {
            kind: 'failed', eventId: 'failed:3', seq: 3, at: 10, read: false, version: 1,
        } });
        expect(selectMobileSessionAttention({ ...storage.getState(), appIsActive: false }))
            .toEqual([expect.objectContaining({ status: 'completed' })]);
    });

    it('waits for a Codex outcome instead of showing success when thinking stops', () => {
        apply({ metadata: { flavor: 'codex' } as Session['metadata'], thinking: true });
        apply({ thinking: false });
        expect(storage.getState().unreadSessionIds.has('a')).toBe(false);
        apply({ lastTurnStatus: 'failed', lastTurnSeq: 3, lastTurnErrorCode: 'serverOverloaded' });
        expect(selectMobileSessionAttention({ ...storage.getState(), appIsActive: false }))
            .toEqual([expect.objectContaining({ status: 'failed', errorCode: 'serverOverloaded' })]);
        apply({ thinking: true, lastTurnStatus: undefined, lastTurnSeq: 4 });
        apply({ thinking: false });
        expect(storage.getState().unreadSessionIds.has('a')).toBe(false);
        apply({ lastTurnStatus: 'completed', lastTurnSeq: 5 });
        expect(selectCompletedSessionIds(storage.getState())).toEqual(['a']);
    });

    it('clears an inferred completion when a cancellation arrives late', () => {
        apply({ thinking: true });
        apply({ thinking: false });
        apply({ lastTurnStatus: 'cancelled' });
        expect(storage.getState().unreadSessionIds.has('a')).toBe(false);
    });

    it('replays failed and successful wire turns through the real sync handler and store', async () => {
        // Match the receipt transport tests: run production methods while replacing
        // only the native shell, socket, and encryption boundary.
        const parsed = ts.createSourceFile('sync.ts', readFileSync(new URL('./sync.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
        const klass = parsed.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === 'Sync')!;
        const methods = klass.members.filter(member => member.name && ['handleUpdate', 'publishSessionResult'].includes(member.name.getText(parsed)))
            .map(member => member.getText(parsed)).join('\n');
        const Harness = new Function('ApiUpdateContainerSchema', 'normalizeRawMessage', 'storage', 'isMeaningfulSessionMessage', 'normalizeActivityTimestamp',
            ts.transpile(`class Sync { ${methods} }; return Sync;`, { target: ts.ScriptTarget.ES2022 }))(
            ApiUpdateContainerSchema, normalizeRawMessage, storage, isMeaningfulSessionMessage, normalizeActivityTimestamp,
        );
        const sync = new Harness();
        // A new encryption object signals that the session changed during decryption.
        const sessionKey = { decryptMessage: async (message: any) => ({ ...message, content: JSON.parse(message.content.c) }) };
        Object.assign(sync, {
            encryption: { getSessionEncryption: () => sessionKey },
            queueStreamMessage: (id: string, _seq: number, message: NonNullable<ReturnType<typeof normalizeRawMessage>>) =>
                storage.getState().applyMessages(id, [message]),
            applySessions: storage.getState().applySessions, sessionLastSeq: new Map(),
            getMessagesSync: () => ({ invalidate() {} }), onSessionDataUpdated() {},
        });
        apply({ thinking: false });
        const send = (seq: number, ev: Record<string, unknown>) => sync.handleUpdate({
            id: `update-${seq}`, seq, createdAt: seq,
            body: { t: 'new-message', sid: 'a', message: {
                id: `message-${seq}`, seq, localId: null, createdAt: seq, updatedAt: seq,
                content: { t: 'encrypted', c: JSON.stringify({ role: 'session', content: {
                    id: `event-${seq}`, time: seq, role: 'agent', turn: 'turn', ev,
                } }) },
            } },
        });
        storage.getState().applyMessages('a', [normalizeRawMessage('tool', null, 0, {
            role: 'session', content: { type: 'session', data: {
                id: 'tool', turn: 'turn', time: 0, role: 'agent',
                ev: { t: 'tool-call-start', call: 'machines', name: 'McpTool', title: 'Machines', description: '', args: {} },
            } },
        })!]);
        expect(storage.getState().sessionMessages.a.messages[0]).toMatchObject({ tool: { state: 'running' } });
        await send(1, { t: 'turn-end', status: 'cancelled' });
        expect(storage.getState().sessionMessages.a.messages[0]).toMatchObject({ tool: { state: 'error', completedAt: 1 } });
        expect(storage.getState().sessions.a.lastTurnStatus).toBe('cancelled');
        expect(selectCompletedSessionIds(storage.getState())).toEqual([]);
        await send(2, { t: 'turn-start' });
        await send(3, { t: 'turn-end', status: 'failed', errorCode: 'serverOverloaded' });
        expect(selectMobileSessionAttention({ ...storage.getState(), appIsActive: false }))
            .toEqual([expect.objectContaining({ status: 'failed', errorCode: 'serverOverloaded' })]);
        await send(4, { t: 'turn-start' });
        await send(5, { t: 'turn-end', status: 'completed' });
        apply({ thinking: false });
        await send(3, { t: 'turn-end', status: 'failed', errorCode: 'serverOverloaded' });
        expect(storage.getState().sessions.a).toMatchObject({ lastTurnStatus: 'completed', lastTurnSeq: 5 });
        expect(selectMobileSessionAttention({ ...storage.getState(), appIsActive: false }))
            .toEqual([expect.objectContaining({ status: 'completed' })]);
    });

    it.each(['hidden', 'unfocused'])('queues the open conversation when its browser tab is %s', (background) => {
        vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
        apply({ thinking: true });
        storage.getState().setCurrentViewingSession('a');
        vi.stubGlobal('document', {
            visibilityState: background === 'hidden' ? 'hidden' : 'visible',
            hasFocus: () => background === 'hidden',
        });
        apply({ thinking: false });
        expect(storage.getState().unreadSessionIds.has('a')).toBe(true);
        expect(selectCompletedSessionIds(storage.getState())).toEqual(['a']);
    });

    it('does not clear unread when navigation changes while the browser tab is hidden', () => {
        apply({ thinking: true });
        apply({ thinking: false });
        vi.stubGlobal('document', { visibilityState: 'hidden', hasFocus: () => false });
        storage.getState().setCurrentViewingSession('a');
        expect(storage.getState().unreadSessionIds.has('a')).toBe(true);
        expect(selectCompletedSessionIds(storage.getState())).toEqual(['a']);
    });

    it('does not mark blocking questions or disconnects completed', () => {
        apply({ thinking: true });
        apply({ thinking: false, agentState: question });
        expect(storage.getState().unreadSessionIds.size).toBe(0);
        apply({ thinking: true, agentState: null });
        apply({ thinking: false, active: false });
        expect(storage.getState().unreadSessionIds.size).toBe(0);
    });

    it('shows a pending async question as input required after the turn stops', () => {
        apply({ thinking: true });
        apply({ agentState: asyncQuestion });
        apply({ thinking: false });
        const state = storage.getState();
        expect(selectCompletedSessionIds(state)).toEqual([]);
        expect(state.sessions.a.attentionKind).not.toBe('done');
        expect(selectMobileSessionAttention({ ...state, sessionAttention: {}, appIsActive: false }))
            .toEqual([expect.objectContaining({ id: 'a', status: 'input_required' })]);
    });

    it('hydrates server attention versions before kvMutate and avoids 409 version-mismatch on fresh load and turn completion', async () => {
        const { SESSION_ATTENTION_PREFIX, decodeAttentionItem, encodeAttentionValue } = await import('./sessionAttention');
        const parsed = ts.createSourceFile('sync.ts', readFileSync(new URL('./sync.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
        const klass = parsed.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === 'Sync')!;
        const methods = klass.members
            .filter(member => member.name && ['fetchSessionAttention', 'flushAttentionReads', 'publishSessionResult', 'handleUpdate'].includes(member.name.getText(parsed)))
            .map(member => member.getText(parsed)).join('\n');

        // Simulated server KV store with strict optimistic concurrency (returns 409-style error on mismatch).
        const serverKv = new Map<string, { value: string; version: number }>();
        serverKv.set(`${SESSION_ATTENTION_PREFIX}a`, {
            version: 2,
            value: encodeAttentionValue({
                kind: 'permission',
                eventId: 'action:3',
                at: 50,
                read: true,
                version: 2,
                visibility: 'normal',
                action: { kind: 'permission', version: 3, at: 50 },
            }),
        });
        let conflicts = 0;
        let mutateCalls = 0;
        const kvBulkGet = async (_creds: unknown, keys: string[]) => ({
            values: keys.flatMap(key => {
                const row = serverKv.get(key);
                return row ? [{ key, value: row.value, version: row.version }] : [];
            }),
        });
        const kvMutate = async (_creds: unknown, mutations: Array<{ key: string; value: string | null; version: number }>) => {
            mutateCalls++;
            const errors: Array<{ key: string; error: 'version-mismatch'; version: number; value: string | null }> = [];
            for (const m of mutations) {
                const existing = serverKv.get(m.key);
                const cur = existing?.version ?? -1;
                if (cur !== m.version) {
                    errors.push({ key: m.key, error: 'version-mismatch', version: cur, value: existing?.value ?? null });
                }
            }
            if (errors.length) {
                conflicts++;
                return { success: false as const, errors };
            }
            const results = mutations.map(m => {
                const next = m.version + 1;
                serverKv.set(m.key, { value: m.value ?? '', version: next });
                return { key: m.key, version: next };
            });
            return { success: true as const, results };
        };

        const Harness = new Function(
            'ApiUpdateContainerSchema', 'normalizeRawMessage', 'storage', 'isMeaningfulSessionMessage', 'normalizeActivityTimestamp',
            'SESSION_ATTENTION_PREFIX', 'decodeAttentionItem', 'encodeAttentionValue', 'kvBulkGet', 'kvMutate', 'dotDrafts',
            ts.transpile(`class Sync { ${methods} }; return Sync;`, { target: ts.ScriptTarget.ES2022 }),
        )(
            ApiUpdateContainerSchema, normalizeRawMessage, storage, isMeaningfulSessionMessage, normalizeActivityTimestamp,
            SESSION_ATTENTION_PREFIX, decodeAttentionItem, encodeAttentionValue, kvBulkGet, kvMutate, { changed() {} },
        );
        const sync = new Harness();
        Object.assign(sync, {
            credentials: { token: 'tok', secret: 'sec' },
            attentionScope: 'https://dot.test|u1',
            attentionHydratedIds: new Set<string>(),
            refreshMobileSessionAttention() {},
        });

        // 1. Fresh load: applySessions runs reconcileSessionAttention BEFORE fetchSessionAttention completes,
        //    leaving a version=-1 pendingProjection record while server is already at version=2!
        storage.getState().applySessions([session('a', {
            metadata: {} as Session['metadata'],
            metadataVersion: 1,
            agentStateVersion: 3,
            agentState: permission,
            updatedAt: 50,
        })]);
        expect(storage.getState().sessionAttention.a).toMatchObject({ version: -1, pendingProjection: true });

        // flushAttentionReads MUST hydrate from server first -> discovers server already has action v3 -> 0 mutates, 0 conflicts!
        await sync.flushAttentionReads();
        expect(conflicts).toBe(0);
        expect(mutateCalls).toBe(0);
        expect(storage.getState().sessionAttention.a).toMatchObject({ version: 2 });

        // 2. Turn completion race: client publishSessionResult sets done:5 (pendingEvent), while server
        //    writes done:5:3 at version=3 and delivers kv-batch-update before flush runs.
        const serverDoneVal = encodeAttentionValue({
            kind: 'done',
            eventId: 'done:5:3',
            seq: 5,
            at: 100,
            read: false,
            version: 3,
            visibility: 'normal',
            action: { kind: null, version: 3, at: 100 },
        });
        serverKv.set(`${SESSION_ATTENTION_PREFIX}a`, { value: serverDoneVal, version: 3 });

        await sync.publishSessionResult('a', 'done', 5, 100);
        await sync.handleUpdate({
            id: 'upd-kv-1',
            seq: 10,
            createdAt: 101,
            body: {
                t: 'kv-batch-update',
                changes: [{ key: `${SESSION_ATTENTION_PREFIX}a`, value: serverDoneVal, version: 3 }],
            },
        });
        await sync.flushAttentionReads();
        expect(conflicts).toBe(0);
        expect(mutateCalls).toBe(0);
        expect(storage.getState().sessionAttention.a).toMatchObject({ eventId: 'done:5:3', version: 3, read: false });

        // 3. Explicit user read receipt now writes cleanly at exact server version 3 -> 200 OK, 0 conflicts!
        storage.getState().markSessionRead('a');
        await sync.flushAttentionReads();
        expect(conflicts).toBe(0);
        expect(mutateCalls).toBe(1);
        expect(storage.getState().sessionAttention.a).toMatchObject({ eventId: 'done:5:3', version: 4, read: true });
    });
});
