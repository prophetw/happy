import type { ContentBlock, PromptResponse } from '@agentclientprotocol/sdk';
import type { DotSteerRequest, SteerOutcome } from '@/api/dotSteer';

type Prompt = {
  receipt?: (outcome: SteerOutcome) => void;
  response?: PromptResponse;
  error?: unknown;
};

export function isAgyRpcError(error: unknown): error is { code: number; message: string; data?: unknown; statusCode?: number } {
  return !!error && typeof error === 'object' && !(error instanceof Error)
    && 'code' in error && typeof error.code === 'number' && 'message' in error && typeof error.message === 'string';
}

/** AGY 1.6.4 hands the same session's running generation to the next prompt.
 * RPC replies have request IDs, but updates (including the old tool result)
 * belong to the whole session. Only the last valid prompt owns completion. */
export class AgyPromptTurn {
  private readonly prompts: Prompt[] = [];
  private accepting = true;
  private resolve!: (result: PromptResponse) => void;
  private reject!: (error: unknown) => void;

  constructor(
    private readonly target: { seq: number; turnID: string },
    private readonly send: (content: ContentBlock[]) => Promise<PromptResponse>,
    private readonly toolRunning: () => boolean,
  ) {}

  start(content: ContentBlock[]): Promise<PromptResponse> {
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      this.issue(content);
    });
  }

  close() {
    this.accepting = false;
    for (const prompt of this.prompts) this.resolveReceipt(prompt, 'pending');
  }

  observeToolStart() {
    if (!this.accepting) return;
    const index = this.prompts.findIndex(prompt => !prompt.response && !prompt.error);
    if (index <= 0) return;
    if (this.prompts.slice(0, index).every(prompt => prompt.response?.stopReason === 'end_turn')) {
      this.resolveReceipt(this.prompts[index], 'delivered');
    }
  }

  steer(input: DotSteerRequest): Promise<SteerOutcome> {
    const tail = this.prompts.at(-1);
    if (!this.accepting || !tail || tail.response || tail.error || input.seq !== this.target.seq
      || input.turnID !== this.target.turnID) return Promise.resolve('steer_target_changed');
    return new Promise(resolve => this.issue([{ type: 'text', text: '用户对当前任务的补充要求：\n' + input.text }], resolve));
  }

  private resolveReceipt(prompt: Prompt | undefined, outcome: SteerOutcome) {
    if (!prompt?.receipt) return;
    const callback = prompt.receipt;
    prompt.receipt = undefined;
    callback(outcome);
  }

  private issue(content: ContentBlock[], receipt?: Prompt['receipt']) {
    const prompt: Prompt = { receipt };
    this.prompts.push(prompt);
    void this.send(content).then(response => {
      if (receipt && response.stopReason === 'refusal') return this.refused(prompt, response);
      prompt.response = response;
      if (response.stopReason === 'end_turn') {
        this.resolveReceipt(prompt, 'delivered');
        // While a tool is still running its original request cannot be the
        // final answer. The handoff confirms delivery, never model adoption.
        if (this.toolRunning()) this.resolveReceipt(this.successor(prompt), 'delivered');
      }
      this.finish();
    }, error => {
      if (isAgyRpcError(error)) {
        if (receipt && [-32600, -32601, -32602].includes(error.code)) return this.refused(prompt, error);
        prompt.error = error;
        this.finish();
        return;
      }
      this.close();
      this.reject(error);
    });
  }

  private successor(prompt: Prompt) {
    return this.prompts[this.prompts.indexOf(prompt) + 1];
  }

  private refused(prompt: Prompt, reason: unknown) {
    this.resolveReceipt(prompt, 'steer_rejected');
    const index = this.prompts.indexOf(prompt);
    // A refusal before handoff leaves the previous request in charge. A
    // refusal after handoff cannot turn an interim end_turn into success.
    if (!this.successor(prompt) && this.prompts[index - 1]?.response) {
      if (isAgyRpcError(reason)) prompt.error = reason;
      else prompt.response = { stopReason: 'refusal' };
    } else {
      this.prompts.splice(index, 1);
    }
    this.finish();
  }

  private finish() {
    if (this.prompts.some(prompt => !prompt.response && !prompt.error)) return;
    this.close();
    const tail = this.prompts.at(-1)!;
    if (tail.error) this.reject(tail.error);
    else this.resolve(tail.response!);
  }
}
