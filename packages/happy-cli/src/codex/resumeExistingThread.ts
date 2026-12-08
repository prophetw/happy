import { trimIdent } from '@/utils/trimIdent';
import type { ApprovalPolicy, ReasoningEffort, SandboxMode } from './codexAppServerTypes';

type ResumeThreadClient = {
    resumeThread: (opts: {
        threadId: string;
        cwd: string;
        mcpServers: Record<string, unknown>;
        approvalPolicy?: ApprovalPolicy;
        sandbox?: SandboxMode;
        model?: string;
    }) => Promise<{ threadId: string; model: string; effort?: ReasoningEffort }>;
};

type ResumeThreadSession = {
    updateMetadata: (handler: (currentMetadata: any) => any) => void;
    sendSessionEvent: (event: { type: 'message'; message: string }) => void;
};

type ResumeThreadMessageBuffer = {
    addMessage: (message: string, type: 'status') => void;
};

export async function resumeExistingThread(opts: {
    client: ResumeThreadClient;
    session: ResumeThreadSession;
    messageBuffer: ResumeThreadMessageBuffer;
    threadId: string;
    cwd: string;
    mcpServers: Record<string, unknown>;
    /**
     * Whether to surface a "Resumed Codex thread …" message in the chat UI.
     * Side chats open empty on purpose, so they pass `false` to keep this
     * internal resume detail out of the conversation. Defaults to `true`.
     */
    announce?: boolean;
    publishMetadata?: boolean;
    restricted?: boolean;
    launchPolicy?: { approvalPolicy: ApprovalPolicy; sandbox: SandboxMode; model?: string };
}): Promise<{ threadId: string; model: string; effort?: ReasoningEffort }> {
    try {
        const resumedThread = await opts.client.resumeThread({
            threadId: opts.threadId,
            cwd: opts.cwd,
            mcpServers: opts.mcpServers,
            ...(opts.restricted ? { approvalPolicy: 'never', sandbox: 'read-only' } as const : opts.launchPolicy),
        });

        if (resumedThread.threadId !== opts.threadId) {
            throw new Error('Codex returned a different thread');
        }

        if (opts.publishMetadata !== false) {
            opts.session.updateMetadata((currentMetadata) => ({
                ...currentMetadata,
                codexThreadId: resumedThread.threadId,
            }));
        }
        opts.messageBuffer.addMessage(`Resumed thread ${trimIdent(resumedThread.threadId)}`, 'status');
        if (opts.announce !== false) {
            opts.session.sendSessionEvent({
                type: 'message',
                message: `Resumed Codex thread ${resumedThread.threadId}`,
            });
        }

        return resumedThread;
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const hint = reason.includes('already has an active writer')
            ? ' Close this conversation in the other Codex terminal or app, then try resuming again.'
            : '';
        throw new Error(`Failed to resume Codex thread ${opts.threadId}: ${reason}${hint}`);
    }
}
