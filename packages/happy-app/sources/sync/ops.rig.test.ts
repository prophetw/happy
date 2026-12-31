import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rigMetadataFixture } from './__testdata__/rigMetadata';
import { createReducer, reducer } from './reducer/reducer';
import type { NormalizedMessage } from './typesRaw';

const { sessionRPC, getState, setMode } = vi.hoisted(() => ({
    sessionRPC: vi.fn(),
    getState: vi.fn(),
    setMode: vi.fn(),
}));

vi.mock('./apiSocket', () => ({ apiSocket: { sessionRPC } }));
vi.mock('./sync', () => ({ sync: {} }));
vi.mock('./storage', () => ({ storage: { getState } }));
vi.mock('./rigComposer', () => ({ rigComposerSetMode: setMode }));

describe('Rig session RPC capability gates', () => {
    beforeEach(() => {
        sessionRPC.mockReset();
        sessionRPC.mockResolvedValue({ aborted: true });
        getState.mockReturnValue({
            sessions: { rig: { metadata: rigMetadataFixture } },
        });
    });

    it('calls the encrypted session-scoped abort RPC with an empty payload', async () => {
        const { sessionAbort } = await import('./ops');
        await sessionAbort('rig');
        expect(sessionRPC).toHaveBeenCalledWith('rig', 'abort', {});
    });

    it('freezes a hosted tool only after the matching stop acknowledgement', async () => {
        const { sessionAbort } = await import('./ops');
        const state = createReducer();
        const start = (turn: string, createdAt: number): NormalizedMessage => ({
            id: turn, turn, createdAt, role: 'agent', isSidechain: false, localId: null,
            content: [{ type: 'tool-call', id: turn, uuid: turn, parentUUID: null, name: 'McpTool', description: '', input: {} }],
        });
        const applyMessages = vi.fn((_sessionId: string, messages: NormalizedMessage[]) => reducer(state, messages));
        getState.mockReturnValue({
            sessions: { dot: { metadata: { testloopDots: { kind: 'dot' } } } },
            sessionMessages: { dot: { reducerState: state } }, applyMessages,
        });
        reducer(state, [start('old', 1)]);
        sessionRPC.mockResolvedValueOnce({ success: false });
        await sessionAbort('dot');
        expect(applyMessages).not.toHaveBeenCalled();
        sessionRPC.mockResolvedValue({ success: true });
        const delayed = sessionAbort('dot');
        const next = reducer(state, [start('next', 2)]).messages.find(m => m.kind === 'tool-call' && m.turn === 'next')!;
        await delayed;
        expect(applyMessages).not.toHaveBeenCalled();
        expect(state.messages.get(next.id)?.tool?.state).toBe('running');
        await sessionAbort('dot');
        expect(state.messages.get(next.id)?.tool).toMatchObject({ state: 'error', result: 'Operation cancelled' });
    });

    it('does not server-archive or delete a bot conversation', async () => {
        getState.mockReturnValue({ sessions: { bot: { metadata: { ...rigMetadataFixture, bot: { id: 'bot-1' } } } } });
        const { sessionArchive, sessionDelete } = await import('./ops');
        await expect(sessionArchive('bot')).resolves.toMatchObject({ success: false, message: expect.stringContaining('machine') });
        await expect(sessionDelete('bot')).resolves.toMatchObject({ success: false, message: expect.stringContaining('continuous') });
        expect(sessionRPC).not.toHaveBeenCalled();
    });

    it('does not call RPC methods that disappear after metadata refresh', async () => {
        getState.mockReturnValue({
            sessions: {
                rig: {
                    metadata: {
                        ...rigMetadataFixture,
                        capabilities: {
                            ...rigMetadataFixture.capabilities!,
                            files: { ...rigMetadataFixture.capabilities!.files, write: false },
                            rpcMethods: ['abort', 'bash', 'readFile', 'ripgrep'],
                        },
                    },
                },
            },
        });
        const { sessionWriteFile } = await import('./ops');
        await expect(sessionWriteFile('rig', '/tmp/a', 'YQ==', null)).resolves.toMatchObject({
            success: false,
            error: 'File writing is not available for this session',
        });
        expect(sessionRPC).not.toHaveBeenCalled();
    });

    it('writes a Happy Agent picker change through the synced composer draft, never as a loose metadata field', async () => {
        const updateSessionAgentModes = vi.fn();
        getState.mockReturnValue({ sessions: { rig: { metadata: rigMetadataFixture } }, updateSessionAgentModes });
        const { sessionSetAgentModes } = await import('./ops');
        sessionSetAgentModes('rig', { permissionMode: 'read_only' });
        expect(setMode).toHaveBeenCalledExactlyOnceWith('rig', { permissionMode: 'read_only' });
        expect(updateSessionAgentModes).not.toHaveBeenCalled();
    });

    it('never invokes unadvertised directory RPC helpers for Rig', async () => {
        const { sessionGetDirectoryTree, sessionListDirectory } = await import('./ops');
        expect(await sessionListDirectory('rig', '.')).toMatchObject({ success: false });
        expect(await sessionGetDirectoryTree('rig', '.', 2)).toMatchObject({ success: false });
        expect(sessionRPC).not.toHaveBeenCalled();
    });
});
