import { createDotSteerHandler } from '../api/dotSteer';
import { CodexRpcError, type CodexAppServerClient } from './codexAppServerClient';

export function createCodexDotSteerHandler(
    getSession: () => Parameters<typeof createDotSteerHandler>[0],
    client: Pick<CodexAppServerClient, 'steerTurn'>,
    activeTurn: () => { originalSeq?: number; turnID: string | null } | undefined,
) {
    // Offline startup transfers the handler to the live session on reconnect.
    return createDotSteerHandler({
        get sessionId() { return getSession().sessionId; },
        hasInput: (seq, id) => getSession().hasInput(seq, id),
    }, async input => {
        const turn = activeTurn();
        if (turn?.originalSeq !== input.seq || turn.turnID !== input.turnID) return 'steer_target_changed';
        try {
            const accepted = await client.steerTurn(input.text, [], { reportRejection: true, expectedTurnId: input.turnID });
            return accepted ? 'delivered' : 'steer_target_changed';
        } catch (error) {
            if (!(error instanceof CodexRpcError)) return 'pending';
            if (error.code === -32601) return 'steer_unsupported';
            return error.code === -32600 || error.code === -32602 ? 'steer_rejected' : 'pending';
        }
    });
}
