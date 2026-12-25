import { describe, expect, it, vi } from 'vitest';
import { StreamJsonParser } from './streamJson';
import type { AgentMessage } from '@/agent/core/AgentBackend';
import { AcpSessionManager } from '@/agent/acp/AcpSessionManager';

describe('StreamJsonParser', () => {
  it.each([false, true])('closes late tools once on the original turn, next prompt started: %s', next => {
    const manager = new AcpSessionManager({ nativeToolIds: 'stream-json' });
    const frames = manager.startTurn();
    const parser = new StreamJsonParser({ onMessage: msg => frames.push(...manager.mapMessage(msg)) });
    const send = (state: string) => parser.feed(JSON.stringify({ event: 'step_update', step_update: {
      step_type: 'tool', step_index: 3, state, tool_name: 'run_command',
    } }) + '\n');
    parser.beginTurn();
    send('ACTIVE');
    send('ACTIVE');
    frames.push(...manager.endTurn('partial'));
    if (next) {
      parser.beginTurn();
      frames.push(...manager.startTurn());
      manager.mapMessage({ type: 'model-output', textDelta: 'current' });
    }
    send('ERROR');
    send('DONE');
    send('ACTIVE');
    expect(frames.filter(f => f.ev.t === 'tool-call-start')).toHaveLength(1);
    expect(frames.filter(f => f.ev.t === 'tool-call-end')).toMatchObject([
      { turn: frames[0].turn, ev: { call: (frames[1].ev as { call: string }).call, isError: true } },
    ]);
    if (next) expect(manager.endTurn('completed')[0].ev).toMatchObject({ text: 'current' });
    expect(parser.hasPendingTools).toBe(false);
  });

  it.each([
    ['ERROR', 'output', true], ['CANCELLED', '', true],
    ['DONE', 'Command exited with code 7.\n\nCommand output:\nok', true],
    ['DONE', 'Command exited with code 0.\n\nCommand output:\nCommand exited with code 7.', false],
  ] as const)('handles terminal-first %s %s without approval or duplicate settlement', (state, output, failed) => {
    const messages: AgentMessage[] = [];
    const parser = new StreamJsonParser({ onMessage: m => messages.push(m), conversationId: () => 'here' });
    const step = (state: string, conversation_id = 'here') => parser.feed(JSON.stringify({
      event: 'step_update', step_update: { state, step_type: 'tool', step_index: 4, conversation_id,
        tool_name: 'run_command', tool_info: { output } },
    }) + '\n');
    step('ACTIVE', 'elsewhere');
    step(state);
    step('ACTIVE');
    step(state);
    expect(messages).toMatchObject([{ type: 'tool-call', alreadyFinished: true }, { type: 'tool-result', result: output }]);
    expect(messages[1].type === 'tool-result' && !!messages[1].isError).toBe(failed);
    expect(parser.hasPendingTools).toBe(false);
  });

  it('preserves agy command output through the session protocol mapper', () => {
    const manager = new AcpSessionManager();
    const envelopes = manager.startTurn();
    const parser = new StreamJsonParser({
      onMessage: (message) => envelopes.push(...manager.mapMessage(message)),
    });

    parser.feed(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command',
        tool_info: { parameters: { CommandLine: 'printf happy_agy_probe' } },
      },
    }) + '\n');
    parser.feed(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'run_command',
        tool_info: { output: 'happy_agy_probe' },
      },
    }) + '\n');

    const start = envelopes.find((envelope) => envelope.ev.t === 'tool-call-start');
    expect(start?.ev).toMatchObject({ args: { CommandLine: 'printf happy_agy_probe' } });
    expect(envelopes.find((envelope) => envelope.ev.t === 'tool-call-end')?.ev).toMatchObject({
      result: 'happy_agy_probe',
    });
  });

  it('parses init event and triggers onInit', () => {
    const onInit = vi.fn();
    const parser = new StreamJsonParser({ onInit });

    parser.feed('{"event":"init","conversation_id":"cid-123","init":{"cwd":"/test"}}\n');

    expect(onInit).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'init',
        conversation_id: 'cid-123',
        init: { cwd: '/test' },
      }),
    );
  });

  it('handles chunked feed across line boundaries', () => {
    const messages: AgentMessage[] = [];
    const parser = new StreamJsonParser({
      onMessage: (msg) => messages.push(msg),
    });

    parser.feed('{"event":"step_update","step_update":{"conversation_id":"cid-123","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"Hello ');
    expect(messages).toHaveLength(0);

    parser.feed('World!"}}\n');
    expect(messages).toEqual([
      { type: 'model-output', textDelta: 'Hello World!' },
    ]);
  });

  it('handles multiple events in a single chunk', () => {
    const messages: AgentMessage[] = [];
    const parser = new StreamJsonParser({
      onMessage: (msg) => messages.push(msg),
    });

    const payload = [
      '{"event":"step_update","step_update":{"conversation_id":"cid-123","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"Chunk 1"}}',
      '{"event":"step_update","step_update":{"conversation_id":"cid-123","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"Chunk 2"}}',
      '{"event":"result","result":{"conversation_id":"cid-123","status":"SUCCESS","usage":{"total_tokens":100}}}',
    ].join('\n') + '\n';

    parser.feed(payload);

    expect(messages).toEqual([
      { type: 'model-output', textDelta: 'Chunk 1' },
      { type: 'model-output', textDelta: 'Chunk 2' },
      { type: 'token-count', total_tokens: 100, agy_usage_scope: 'session' },
    ]);
  });

  it('preserves the step identity and distinguishes session totals from step usage', () => {
    const messages: AgentMessage[] = [];
    const parser = new StreamJsonParser({ onMessage: (msg) => messages.push(msg) });
    parser.feed(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', duration_seconds: 2, usage: { output_tokens: 92 } },
    }) + '\n');
    parser.feed(JSON.stringify({
      event: 'result',
      result: { status: 'SUCCESS', duration_seconds: 3.5, usage: { output_tokens: 92 } },
    }) + '\n');
    expect(messages).toEqual([
      { type: 'token-count', output_tokens: 92, agy_usage_scope: 'step', agy_step_index: 1,
        agy_step_type: 'agent_response', agy_step_state: 'DONE', duration_seconds: 2 },
      { type: 'token-count', output_tokens: 92, agy_usage_scope: 'session', duration_seconds: 3.5 },
    ]);
  });

  it('parses tool calls and tool results', () => {
    const messages: AgentMessage[] = [];
    const parser = new StreamJsonParser({
      onMessage: (msg) => messages.push(msg),
    });

    // Tool start
    parser.feed(
      '{"event":"step_update","step_update":{"conversation_id":"cid-123","step_index":3,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls -la"}}}}\n',
    );

    expect(messages).toEqual([
      {
        type: 'tool-call',
        callId: expect.any(String),
        toolName: 'run_command',
        args: { CommandLine: 'ls -la' },
      },
    ]);

    const call = messages[0];
    if (call.type !== 'tool-call') throw new Error('Missing call');
    // Tool end (escaped \n inside JSON)
    parser.feed(
      '{"event":"step_update","step_update":{"conversation_id":"cid-123","step_index":3,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","output":"file1.txt\\nfile2.txt"}}}\n',
    );

    expect(messages).toEqual([
      {
        type: 'tool-call',
        callId: expect.any(String),
        toolName: 'run_command',
        args: { CommandLine: 'ls -la' },
      },
      {
        type: 'tool-result',
        callId: call.callId,
        toolName: 'run_command',
        result: 'file1.txt\nfile2.txt',
      },
    ]);
  });

  it('parses reasoning/process events into thinking messages', () => {
    const messages: AgentMessage[] = [];
    const parser = new StreamJsonParser({
      onMessage: (msg) => messages.push(msg),
    });

    parser.feed(
      '{"event":"step_update","step_update":{"conversation_id":"cid-123","step_index":1,"state":"ACTIVE","step_type":"reasoning","text_delta":"Analyzing the codebase..."}}\n',
    );

    expect(messages).toEqual([
      {
        type: 'event',
        name: 'thinking',
        payload: {
          text: 'Analyzing the codebase...',
          streaming: true,
        },
      },
    ]);
  });

  it('does not emit a status message on result ERROR status (surfaced via onResult instead)', () => {
    const messages: AgentMessage[] = [];
    const onResult = vi.fn();
    const parser = new StreamJsonParser({
      onMessage: (msg) => messages.push(msg),
      onResult,
    });

    parser.feed(
      '{"event":"result","result":{"conversation_id":"cid-123","status":"ERROR","error":"Model rate limit reached"}}\n',
    );

    // The error reaches the user through the turn rejection in AgyBackend,
    // which emits the single error status. The parser only reports the raw
    // result event (and usage, when present).
    expect(messages).toEqual([]);
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'result',
        result: expect.objectContaining({ status: 'ERROR', error: 'Model rate limit reached' }),
      }),
    );
  });

  it('ignores non-JSON lines and logs them without crashing', () => {
    const logs: string[] = [];
    const messages: AgentMessage[] = [];
    const parser = new StreamJsonParser({
      log: (msg) => logs.push(msg),
      onMessage: (msg) => messages.push(msg),
    });

    parser.feed('Some initial banner text from startup\n');
    parser.feed('{"event":"step_update","step_update":{"conversation_id":"cid-123","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"OK"}}\n');

    expect(logs[0]).toMatch(/^non-json stdout \(\d+ characters\)$/);
    expect(messages).toEqual([
      { type: 'model-output', textDelta: 'OK' },
    ]);
  });

  it('flushes trailing line on flush()', () => {
    const messages: AgentMessage[] = [];
    const parser = new StreamJsonParser({
      onMessage: (msg) => messages.push(msg),
    });

    parser.feed('{"event":"step_update","step_update":{"conversation_id":"cid-123","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"Done"}}');
    expect(messages).toHaveLength(0);

    parser.flush();
    expect(messages).toEqual([
      { type: 'model-output', textDelta: 'Done' },
    ]);
  });

  it('releases confirmed-ended tool markers without fabricating tool results or allowing replay', () => {
    const messages: AgentMessage[] = [];
    const parser = new StreamJsonParser({ onMessage: (msg) => messages.push(msg) });
    parser.beginTurn();
    parser.feed(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 131, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' },
    }) + '\n');
    expect(parser.hasPendingTools).toBe(true);
    expect(parser.pendingToolStepIndices).toEqual([131]);

    expect(parser.releaseConfirmedEndedTools([13, 131])).toBe(1);
    expect(parser.hasPendingTools).toBe(false);
    expect(parser.pendingToolStepIndices).toEqual([]);
    // Must not emit a synthetic tool-result claiming success
    expect(messages).toHaveLength(1);
    expect(messages[0].type).toBe('tool-call');

    // Stale ACTIVE replay for the released step must stay ignored
    parser.feed(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 131, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' },
    }) + '\n');
    expect(parser.hasPendingTools).toBe(false);
    expect(messages).toHaveLength(1);
  });
});
