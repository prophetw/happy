import { createEnvelope, type SessionTurnEndStatus } from '@slopus/happy-wire';

/** Close a visible call when the provider ended its turn without returning a result. */
export function unfinishedToolCall(turn: string, call: string, status: SessionTurnEndStatus) {
    return createEnvelope('agent', {
        t: 'tool-call-end', call, isError: true,
        result: status === 'cancelled' ? 'Operation cancelled' : 'Turn ended without a tool result',
    }, { turn, id: `unfinished-tool:${turn}:${call}` });
}
