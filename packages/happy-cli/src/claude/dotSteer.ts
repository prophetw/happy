import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { DotSteerRequest, SteerOutcome } from '../api/dotSteer';
import type { ApiSessionClient } from '../api/apiSession';

type Supplement = { text: string; resolve: (value: SteerOutcome) => void };

/**
 * Unlike streaming a second SDK user prompt (which may start a new turn),
 * additionalContext belongs to the current main-thread model loop. Wait for
 * evidence of the next model request before acknowledging hook consumption.
 */
export class ClaudeDotSteer {
    private active?: { seq: number; turnID: string };
    private waiting: Supplement[] = [];
    private injected: Supplement[] = [];

    constructor(private session: Pick<ApiSessionClient, 'startClaudeAutomationTurn' | 'claudeTurnID'>) {}

    begin(seq?: number) {
        this.end();
        const turnID = this.session.startClaudeAutomationTurn(seq);
        if (seq !== undefined && turnID) this.active = { seq, turnID };
    }

    steer(input: DotSteerRequest): Promise<SteerOutcome> {
        if (!this.active || input.seq !== this.active.seq || input.turnID !== this.active.turnID
            || this.session.claudeTurnID !== input.turnID) return Promise.resolve('steer_target_changed');
        return new Promise(resolve => this.waiting.push({ text: input.text, resolve }));
    }

    take() {
        if (!this.active || !this.waiting.length || this.active.turnID !== this.session.claudeTurnID) return;
        const batch = this.waiting.splice(0);
        this.injected.push(...batch);
        return batch.map(item => '用户对当前任务的补充要求：\n' + item.text).join('\n\n');
    }

    observe(message: SDKMessage) {
        if (message.type === 'result') return this.end();
        if (message.type === 'stream_event' && !message.parent_tool_use_id && message.event.type === 'message_start'
            && this.active && this.active.turnID === this.session.claudeTurnID) {
            for (const item of this.injected.splice(0)) item.resolve('delivered');
        }
    }

    end() {
        this.active = undefined;
        for (const item of this.waiting.splice(0)) item.resolve('steer_target_changed');
        for (const item of this.injected.splice(0)) item.resolve('pending');
    }
}
