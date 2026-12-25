import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { AgyBackend, classifyAgyRetryError, findConfirmedEndedAgySteps, isRetryableAgyError, type SpawnFn } from './AgyBackend';
import { AgyTurnCancelledError, AgyTurnError, AgyTurnUnconfirmedError } from './types';
import type { AgentMessage } from '@/agent/core/AgentBackend';
import { AgyTokenSpeedTracker } from './tokenSpeed';

function makeFakeChild() {
  const stdin = Object.assign(new EventEmitter(), { writable: true, write: vi.fn(), end: vi.fn() });
  const stdout = new EventEmitter() as EventEmitter & { setEncoding: (e: string) => void };
  const stderr = new EventEmitter() as EventEmitter & { setEncoding: (e: string) => void };
  stdout.setEncoding = () => {};
  stderr.setEncoding = () => {};
  const child = new EventEmitter() as EventEmitter & {
    stdin: typeof stdin;
    stdout: typeof stdout;
    stderr: typeof stderr;
    kill: (signal?: string) => boolean;
    killed: boolean;
  };
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return { child, stdin, stdout, stderr };
}

describe('isRetryableAgyError', () => {
  it('identifies eligibility check and EOF errors as retryable', () => {
    expect(
      isRetryableAgyError('Error: Eligibility check failed: failed to get profile picture: Get "...": EOF')
    ).toBe(true);
    expect(
      isRetryableAgyError('agy exited with code 1', 'failed to get profile picture: Get "...": EOF')
    ).toBe(true);
    expect(isRetryableAgyError('The model API is currently overloaded')).toBe(true);
  });

  it('identifies permanent errors as non-retryable', () => {
    expect(isRetryableAgyError('invalid model selection (--model "unknown")')).toBe(false);
    expect(isRetryableAgyError('Syntax error in prompt')).toBe(false);
  });

  it('prioritizes structured AGY error codes, transport errno, and HTTP statuses over stderr text', () => {
    expect(classifyAgyRetryError(new AgyTurnError('busy', 'agyModelBusy', 'failed')))
      .toEqual({ retryable: true, source: 'error_code', reason: 'agyModelBusy' });
    expect(classifyAgyRetryError(new AgyTurnError('not found', 'agyNativeNotFound', 'failed'), 'connection reset by peer'))
      .toEqual({ retryable: false, source: 'error_code', reason: 'agyNativeNotFound' });
    expect(classifyAgyRetryError(new AgyTurnError('limit', 'agyNativeLimit', 'failed'), 'resource_exhausted'))
      .toEqual({ retryable: false, source: 'error_code', reason: 'agyNativeLimit' });
    expect(classifyAgyRetryError(new AgyTurnCancelledError(), ': eof'))
      .toEqual({ retryable: false, source: 'error_code', reason: 'cancelled' });
    expect(classifyAgyRetryError(new AgyTurnUnconfirmedError(), ': eof'))
      .toEqual({ retryable: false, source: 'error_code', reason: 'agyTurnUnconfirmed' });
    expect(classifyAgyRetryError({ code: 'ECONNRESET', message: 'socket closed' }))
      .toEqual({ retryable: true, source: 'error_code', reason: 'ECONNRESET' });
    expect(classifyAgyRetryError({ code: 'ENOENT', message: 'binary missing' }))
      .toEqual({ retryable: false, source: 'error_code', reason: 'ENOENT' });
    expect(classifyAgyRetryError({ status: 503, message: 'unavailable' }))
      .toEqual({ retryable: true, source: 'http_status', reason: 'http_503' });
    expect(classifyAgyRetryError({ status: 404, message: 'not found' }))
      .toEqual({ retryable: false, source: 'http_status', reason: 'http_404' });
    expect(classifyAgyRetryError('⚠ Individual quota reached. Please upgrade. Resets in 2h.', 'resource_exhausted'))
      .toEqual({ retryable: false, source: 'cli_stderr_fallback', reason: 'quota_or_not_found' });
  });
});

describe('AgyBackend persistent single-process', () => {
  it('refuses a model mismatch before writing the prompt', async () => {
    const { child, stdin, stdout } = makeFakeChild();
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', model: 'Orchestrator (Neon)',
      spawnFn: vi.fn(() => child) as unknown as SpawnFn, maxRetries: 0 });
    const delivered = vi.fn();
    const result = expect(backend.sendPrompt('/work', 'prompt', delivered)).rejects.toThrow('reported model');
    stdout.emit('data', JSON.stringify({ event: 'init', conversation_id: 'native-session',
      init: { model: 'Gemini 4 Hydrogen (High)' } }) + '\n');
    await result;
    expect(stdin.write).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
  });

  it('does not promote a partial delta or a historical response to a completed turn', async () => {
    const { child, stdout, stdin } = makeFakeChild();
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default',
      spawnFn: vi.fn(() => child) as unknown as SpawnFn });
    const startup = backend.startSession();
    const frame = (event: object) => stdout.emit('data', JSON.stringify(event) + '\n');
    frame({ event: 'init', conversation_id: 'native-session' });
    await startup;
    const result = expect(backend.sendPrompt('/work', 'prompt')).rejects.toMatchObject({
      errorCode: 'agyNativeError', status: 'partial',
    });
    await vi.waitFor(() => expect(stdin.write).toHaveBeenCalled());
    frame({ event: 'step_update', step_update: {
      step_index: 1, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Partial answer',
    } });
    frame({ event: 'result', result: { conversation_id: 'native-session', status: 'ERROR',
      response: 'Old answer', error: 'Native generation failed' } });
    await result;
  });

  it.each([true, false])('treats print_timeout as partial without killing or resending (active tool %s)', async active => {
    const { child, stdout, stdin } = makeFakeChild();
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'yolo', spawnFn: vi.fn(() => child) as unknown as SpawnFn });
    const frame = (event: object) => stdout.emit('data', JSON.stringify(event) + '\n');
    const started = backend.startSession();
    frame({ event: 'init', conversation_id: 'fixture' });
    await started;
    const first = backend.sendPrompt('/work', 'first');
    await vi.waitFor(() => expect(stdin.write).toHaveBeenCalledOnce());
    const tool = (state: string) => frame({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state } });
    if (active) tool('ACTIVE');
    frame({ event: 'result', result: { status: 'SUCCESS', finished_reason: 'print_timeout' } });
    frame({ event: 'result', result: { status: 'SUCCESS' } });
    await expect(first).rejects.toMatchObject({ errorCode: 'agyPrintTimeout', status: 'partial', pendingTools: Number(active) });
    expect(backend.hasPendingTools()).toBe(active);
    if (active) tool('DONE');
    expect(backend.hasPendingTools()).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
    expect(stdin.write).toHaveBeenCalledOnce();
    await backend.dispose();
  });

  it('tracks background tools across turns and retires only the exited child generation', async () => {
    const old = makeFakeChild(), replacement = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValueOnce(old.child).mockReturnValueOnce(replacement.child) as unknown as SpawnFn;
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn });
    const frame = (child: typeof old, event: object) => child.stdout.emit('data', JSON.stringify(event) + '\n');
    const init = { event: 'init', conversation_id: 'same-conversation' };
    const completed = { event: 'result', result: { status: 'SUCCESS', conversation_id: init.conversation_id } };
    const tool = (state: string, step_index = 1) => ({ event: 'step_update', step_update: { step_type: 'tool', step_index, state } });
    const start = backend.startSession();
    frame(old, init);
    await start;

    const first = backend.sendPrompt('/work', 'first');
    await vi.waitFor(() => expect(old.stdin.write).toHaveBeenCalledTimes(1));
    frame(old, tool('ACTIVE'));
    frame(old, completed);
    await expect(first).rejects.toMatchObject({ errorCode: 'agyToolsPending', status: 'partial', pendingTools: 1 });
    expect(backend.hasPendingTools()).toBe(true);
    frame(old, tool('DONE'));
    expect(backend.hasPendingTools()).toBe(false);

    frame(old, tool('ACTIVE', 2));
    backend.setModel('other-model');
    expect(old.child.kill).not.toHaveBeenCalled();
    await expect(backend.sendPrompt('/work', 'blocked')).rejects.toMatchObject({ errorCode: 'agyModelBusy' });
    expect(old.stdin.write).toHaveBeenCalledOnce();
    frame(old, tool('DONE', 2));
    expect(backend.hasPendingTools()).toBe(false);
    const next = backend.sendPrompt('/work', 'continue the same conversation');
    await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledTimes(2));
    frame(replacement, init);
    await vi.waitFor(() => expect(replacement.stdin.write).toHaveBeenCalled());
    frame(replacement, tool('ACTIVE'));
    expect(old.child.kill).toHaveBeenCalledWith('SIGTERM');
    frame(old, tool('DONE'));
    old.child.emit('exit', null, 'SIGTERM');
    old.child.emit('close', null, 'SIGTERM');
    expect(backend.hasPendingTools()).toBe(true);
    frame(replacement, completed);
    await expect(next).rejects.toMatchObject({ errorCode: 'agyToolsPending' });
    frame(replacement, tool('DONE'));
    expect(backend.hasPendingTools()).toBe(false);
    await backend.dispose();
  });

  it('requires a matching native conversation before sending a wake prompt', async () => {
    const { child, stdin, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn,
      conversationId: 'saved', requireOriginalConversation: true });
    const starting = backend.startSession();
    stdout.emit('data', '{"event":"init",');
    stdout.emit('data', '"conversation_id":"fresh"}\n');
    await expect(starting).rejects.toThrow('failed to load the saved conversation');
    expect(vi.mocked(spawnFn).mock.calls[0][1]).toEqual(expect.arrayContaining(['--conversation', 'saved']));
    expect(backend.getConversationId()).toBe('saved');
    expect(stdin.write).not.toHaveBeenCalled();
    await backend.dispose();
  });


  it('forwards native content timing before the DONE frame emits usage and final text', async () => {
    const { child, stdin, stdout } = makeFakeChild();
    let now = 0;
    const tracker = new AgyTokenSpeedTracker();
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default',
      spawnFn: vi.fn(() => child) as unknown as SpawnFn, onStepUpdate: step => tracker.observeStep(step) });
    const usageAtEmission: unknown[] = [];
    backend.onMessage(message => {
      if (message.type === 'token-count' && message.agy_usage_scope === 'step') usageAtEmission.push(tracker.generationUsage);
    });
    try {
      const starting = backend.startSession();
      stdout.emit('data', '{"event":"init","conversation_id":"timing"}\n');
      await starting;
      tracker.startTurn();
      const turn = backend.sendPrompt('/work', 'Controlled response');
      await vi.waitFor(() => expect(stdin.write).toHaveBeenCalled());
      now = 8000;
      stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_index: 1,
        step_type: 'agent_response', state: 'ACTIVE', text_delta: 'First ' } }) + '\n');
      now = 10000;
      stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_index: 1,
        step_type: 'agent_response', state: 'DONE', text_delta: 'last',
        usage: { input_tokens: 500, output_tokens: 120, thinking_tokens: 20 }, duration_seconds: 10 } }) + '\n');
      stdout.emit('data', '{"event":"result","result":{"status":"SUCCESS"}}\n');
      await turn;
      expect(usageAtEmission).toEqual([{
        generation_tokens_per_second: 50,
        generation_tokens_per_second_sample: { tokens: 100, duration_ms: 2000, requests: 1 },
        time_to_first_token_ms: 8000,
      }]);
    } finally {
      await backend.dispose();
      clock.mockRestore();
    }
  });

  it.each(['CANCELED', 'CANCELLED'])('keeps a %s result cancelled even after producing output', async (status) => {
    const { child, stdin, stdout } = makeFakeChild();
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn: vi.fn(() => child) as unknown as SpawnFn });
    const messages: AgentMessage[] = [];
    backend.onMessage((message) => messages.push(message));
    const startup = backend.startSession();
    stdout.emit('data', '{"event":"init","conversation_id":"cancelled-conversation"}\n');
    await startup;

    const turn = backend.sendPrompt('/work', 'Long task');
    const rejected = expect(turn).rejects.toMatchObject({ name: 'AgyTurnCancelledError' });
    await vi.waitFor(() => expect(stdin.write).toHaveBeenCalled());
    stdout.emit('data', '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"Partial output"}}\n');
    stdout.emit('data', JSON.stringify({ event: 'result', result: { status, response: 'Partial output' } }) + '\n');
    await rejected;
    expect(messages.at(-1)).toMatchObject({ type: 'status', status: 'stopped' });
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'status', status: 'idle' }));
    await backend.dispose();
  });

  it('initializes persistent child and executes multiple turns in single process', async () => {
    const { child, stdin, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    const messages: AgentMessage[] = [];
    backend.onMessage((m) => messages.push(m));

    // 1. startSession spawns agy with stream-json
    const startPromise = backend.startSession();
    expect(spawnFn).toHaveBeenCalledTimes(1);

    // Initial init payload received
    stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-persistent-123","init":{"cwd":"/work"}}\n'
    );
    await expect(startPromise).resolves.toEqual({ sessionId: '/work' });
    expect(backend.getConversationId()).toBe('c-persistent-123');

    // 2. Turn 1: dispatches prompt via stdin
    const turn1 = backend.sendPrompt('/work', 'first question');
    await new Promise((r) => setTimeout(r, 10));

    expect(stdin.write).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'user',
        message: { content: 'first question' },
      }) + '\n', expect.any(Function),
    );

    stdout.emit(
      'data',
      '{"event":"step_update","step_update":{"conversation_id":"c-persistent-123","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"Hello "}}\n'
    );
    stdout.emit(
      'data',
      '{"event":"step_update","step_update":{"conversation_id":"c-persistent-123","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"world!"}}\n'
    );
    stdout.emit(
      'data',
      '{"event":"result","result":{"conversation_id":"c-persistent-123","status":"SUCCESS"}}\n'
    );

    await expect(turn1).resolves.toBeUndefined();
    expect(messages.filter((m) => m.type === 'model-output')).toEqual([
      { type: 'model-output', textDelta: 'Hello ' },
      { type: 'model-output', textDelta: 'world!' },
    ]);
    expect(messages.at(-1)).toMatchObject({ type: 'status', status: 'idle' });

    // 3. Turn 2: dispatches prompt in SAME PROCESS (no new spawn!)
    const turn2 = backend.sendPrompt('/work', 'second question');
    await new Promise((r) => setTimeout(r, 10));

    expect(spawnFn).toHaveBeenCalledTimes(1); // STILL 1!

    expect(stdin.write).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'user',
        message: { content: 'second question' },
      }) + '\n', expect.any(Function),
    );

    stdout.emit(
      'data',
      '{"event":"step_update","step_update":{"conversation_id":"c-persistent-123","step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"Turn 2 answer"}}\n'
    );
    stdout.emit(
      'data',
      '{"event":"result","result":{"conversation_id":"c-persistent-123","status":"SUCCESS"}}\n'
    );

    await expect(turn2).resolves.toBeUndefined();

    // 4. Dispose kills the persistent process
    await backend.dispose();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('automatically retries on transient startup EOF errors', async () => {
    const child1 = makeFakeChild();
    const child2 = makeFakeChild();

    let attempts = 0;
    const spawnFn = vi.fn(() => {
      attempts++;
      return attempts === 1 ? child1.child : child2.child;
    }) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    const startPromise = backend.startSession();

    // Attempt 1 fails with EOF error
    child1.stdout.emit(
      'data',
      '{"event":"result","result":{"status":"ERROR","error":"Eligibility check failed: failed to get profile picture: EOF"}}\n'
    );

    // Wait for auto-retry
    await new Promise((r) => setTimeout(r, 850));

    expect(spawnFn).toHaveBeenCalledTimes(2);

    // Attempt 2 succeeds
    child2.stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-retry-success","init":{"cwd":"/work"}}\n'
    );

    await expect(startPromise).resolves.toEqual({ sessionId: '/work' });
    expect(backend.getConversationId()).toBe('c-retry-success');
  });

  it('emits exactly one error status when a turn fails with an ERROR result', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    const messages: AgentMessage[] = [];
    backend.onMessage((m) => messages.push(m));

    const startPromise = backend.startSession();
    stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-fail","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    const turn = backend.sendPrompt('/work', 'boom');
    await new Promise((r) => setTimeout(r, 10));

    stdout.emit(
      'data',
      '{"event":"result","result":{"conversation_id":"c-fail","status":"ERROR","error":"Model rate limit reached"}}\n'
    );

    await expect(turn).rejects.toThrow('Model rate limit reached');

    // The parser must not emit its own error status on top of the one from
    // the sendPrompt catch — the chat would show the same error twice.
    const errorStatuses = messages.filter((m) => m.type === 'status' && m.status === 'error');
    expect(errorStatuses).toEqual([
      { type: 'status', status: 'error', detail: 'Model rate limit reached' },
    ]);
  });

  it('recycles child process after an error turn so subsequent turns spawn cleanly without repeating old errors', async () => {
    const { child: child1, stdout: stdout1 } = makeFakeChild();
    const { child: child2, stdin: stdin2, stdout: stdout2 } = makeFakeChild();
    let spawnCount = 0;
    const spawnFn = vi.fn(() => {
      spawnCount++;
      return spawnCount === 1 ? child1 : child2;
    }) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    const messages: AgentMessage[] = [];
    backend.onMessage((m) => messages.push(m));

    const startPromise = backend.startSession();
    stdout1.emit(
      'data',
      '{"event":"init","conversation_id":"c-recover-123","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    // Turn 1: Fails with a tool execution error
    const turn1 = backend.sendPrompt('/work', 'run bad tool');
    await new Promise((r) => setTimeout(r, 10));

    stdout1.emit(
      'data',
      '{"event":"result","result":{"conversation_id":"c-recover-123","status":"ERROR","error":"Error executing tool quant_get_factor_research: Either batch_id or experiment_ids must be provided."}}\n'
    );

    await expect(turn1).rejects.toThrow('quant_get_factor_research');
    expect(child1.kill).toHaveBeenCalled();

    // Turn 2: Starts with clean respawned child process preserving conversation ID
    messages.length = 0;
    const turn2 = backend.sendPrompt('/work', 'next prompt');
    await new Promise((r) => setTimeout(r, 10));

    expect(spawnFn).toHaveBeenCalledTimes(2);

    // Initial handshake for child2
    stdout2.emit(
      'data',
      '{"event":"init","conversation_id":"c-recover-123","init":{"cwd":"/work"}}\n'
    );
    await new Promise((r) => setTimeout(r, 10));

    // child2 outputs success for turn 2
    stdout2.emit(
      'data',
      '{"event":"step_update","step_update":{"conversation_id":"c-recover-123","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"all good"}}\n'
    );
    stdout2.emit(
      'data',
      '{"event":"result","result":{"conversation_id":"c-recover-123","status":"SUCCESS"}}\n'
    );

    await expect(turn2).resolves.toBeUndefined();

    // Turn 2 only has text and idle status, no old error messages repeated
    const turn2ErrorStatuses = messages.filter((m) => m.type === 'status' && m.status === 'error');
    expect(turn2ErrorStatuses).toHaveLength(0);
    expect(messages.some((m) => m.type === 'model-output' && m.textDelta === 'all good')).toBe(true);
  });

  it('keeps the answer but reports a current tool error plus native ERROR as partial', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    const messages: AgentMessage[] = [];
    backend.onMessage((m) => messages.push(m));

    const startPromise = backend.startSession();
    stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-tool-err","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    const turn = backend.sendPrompt('/work', 'search files');
    await new Promise((r) => setTimeout(r, 10));

    // agy streams a tool error step, but model generates text response
    stdout.emit(
      'data',
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'c-tool-err',
          step_index: 1,
          state: 'ERROR',
          step_type: 'tool',
          tool_name: 'find_by_name',
          tool_info: { error: { message: "invalid arguments:\n- missing property 'Pattern'" } },
        },
      }) + '\n'
    );
    stdout.emit(
      'data',
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'c-tool-err',
          step_index: 2,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'I found the files.\n',
        },
      }) + '\n'
    );
    // An error observed in this same turn is not a historical error.
    stdout.emit(
      'data',
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'c-tool-err',
          status: 'ERROR',
          response: 'I found the files.\n',
          error: "invalid arguments:\n- missing property 'Pattern'",
        },
      }) + '\n'
    );

    await expect(turn).rejects.toMatchObject({ errorCode: 'agyNativeError', status: 'partial' });
    expect(messages.filter((m) => m.type === 'status' && m.status === 'error')).toHaveLength(1);
    expect(messages.find(m => m.type === 'tool-result')).toMatchObject({ isError: true });
    expect(messages.some((m) => m.type === 'model-output' && m.textDelta === 'I found the files.\n')).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('handles subsequent turns where agy repeats historical tool error in result without failing turn', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    const messages: AgentMessage[] = [];
    backend.onMessage((m) => messages.push(m));

    const startPromise = backend.startSession();
    stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-tool-err-multi","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    // Turn 1: tool error + model response
    const turn1 = backend.sendPrompt('/work', 'prompt 1');
    await new Promise((r) => setTimeout(r, 10));
    stdout.emit('data', JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 0, step_type: 'tool', state: 'ERROR',
        tool_info: { error: { message: "invalid arguments:\n- missing property 'Pattern'" } } },
    }) + '\n');


    stdout.emit(
      'data',
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'c-tool-err-multi',
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'turn 1 response',
        },
      }) + '\n'
    );
    stdout.emit(
      'data',
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'c-tool-err-multi',
          status: 'ERROR',
          response: 'turn 1 response',
          error: "invalid arguments:\n- missing property 'Pattern'",
        },
      }) + '\n'
    );
    await expect(turn1).rejects.toMatchObject({ errorCode: 'agyNativeError', status: 'partial' });

    // Turn 2: regular prompt, agy still outputs the old error in result event
    messages.length = 0;
    const turn2 = backend.sendPrompt('/work', 'prompt 2');
    await new Promise((r) => setTimeout(r, 10));

    stdout.emit(
      'data',
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'c-tool-err-multi',
          step_index: 2,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'turn 2 response',
        },
      }) + '\n'
    );
    stdout.emit(
      'data',
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'c-tool-err-multi',
          status: 'ERROR',
          response: 'turn 2 response',
          error: "invalid arguments:\n- missing property 'Pattern'",
        },
      }) + '\n'
    );
    await expect(turn2).resolves.toBeUndefined();

    const turn2Errors = messages.filter((m) => m.type === 'status' && m.status === 'error');
    expect(turn2Errors).toHaveLength(0);
    expect(messages.some((m) => m.type === 'model-output' && m.textDelta === 'turn 2 response')).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('emits an error status when the process exits mid-turn', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    const messages: AgentMessage[] = [];
    backend.onMessage((m) => messages.push(m));

    const startPromise = backend.startSession();
    stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-crash","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    const turn = backend.sendPrompt('/work', 'crash please');
    await new Promise((r) => setTimeout(r, 10));

    child.emit('close', 1);

    await expect(turn).rejects.toMatchObject({ errorCode: 'agyTurnUnconfirmed' });

    const errorStatuses = messages.filter((m) => m.type === 'status' && m.status === 'error');
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]).toMatchObject({ status: 'error' });
  });
});

describe('AgyBackend model switching', () => {
  it('does not restart the child when the model is unchanged', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      model: 'Gemini 3.7 Flash (Low)',
      spawnFn,
    });

    const startPromise = backend.startSession();
    stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-same-model","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    backend.setModel('Gemini 3.7 Flash (Low)');
    // Also a no-op when the slug resolves to the same display name.
    backend.setModel('gemini-3.7-flash-low');

    expect(child.kill).not.toHaveBeenCalled();
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it('restarts the idle child immediately and respawns with the new model and same conversation', async () => {
    const first = makeFakeChild();
    const second = makeFakeChild();
    const spawnFn = vi
      .fn()
      .mockReturnValueOnce(first.child)
      .mockReturnValueOnce(second.child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      model: 'Gemini 3.7 Flash (Low)',
      spawnFn,
    });

    const startPromise = backend.startSession();
    first.stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-switch","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    backend.setModel('Gemini 3.8 Flash (High)');

    expect(first.child.kill).toHaveBeenCalledWith('SIGTERM');

    const turn = backend.sendPrompt('/work', 'hello on the new model');
    await new Promise((r) => setTimeout(r, 10));

    expect(spawnFn).toHaveBeenCalledTimes(2);
    const respawnArgs = (spawnFn as unknown as ReturnType<typeof vi.fn>).mock.calls[1][1] as string[];
    expect(respawnArgs).toContain('Gemini 3.8 Flash (High)');
    expect(respawnArgs).toEqual(
      expect.arrayContaining(['--conversation', 'c-switch'])
    );

    second.stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-switch","init":{"cwd":"/work"}}\n'
    );
    await new Promise((r) => setTimeout(r, 10));
    second.stdout.emit(
      'data',
      '{"event":"result","result":{"conversation_id":"c-switch","status":"SUCCESS"}}\n'
    );
    await expect(turn).resolves.toBeUndefined();
    expect(backend.getModel()).toBe('Gemini 3.8 Flash (High)');
    expect(backend.getConversationId()).toBe('c-switch');
  });

  it('defers the restart until the in-flight turn finishes', async () => {
    const first = makeFakeChild();
    const second = makeFakeChild();
    const spawnFn = vi
      .fn()
      .mockReturnValueOnce(first.child)
      .mockReturnValueOnce(second.child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      model: 'Gemini 3.7 Flash (Low)',
      spawnFn,
    });

    const startPromise = backend.startSession();
    first.stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-defer","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    const turn = backend.sendPrompt('/work', 'still running');
    await new Promise((r) => setTimeout(r, 10));

    // Model change arrives mid-turn: the running prompt must not be killed.
    backend.setModel('Gemini 3.8 Flash (High)');
    expect(first.child.kill).not.toHaveBeenCalled();

    first.stdout.emit(
      'data',
      '{"event":"result","result":{"conversation_id":"c-defer","status":"SUCCESS"}}\n'
    );
    await expect(turn).resolves.toBeUndefined();

    // Turn finished — the pending restart kicks in now.
    expect(first.child.kill).toHaveBeenCalledWith('SIGTERM');

    const turn2 = backend.sendPrompt('/work', 'next turn uses new model');
    await new Promise((r) => setTimeout(r, 10));

    expect(spawnFn).toHaveBeenCalledTimes(2);
    const respawnArgs = (spawnFn as unknown as ReturnType<typeof vi.fn>).mock.calls[1][1] as string[];
    expect(respawnArgs).toContain('Gemini 3.8 Flash (High)');
    expect(respawnArgs).toEqual(
      expect.arrayContaining(['--conversation', 'c-defer'])
    );

    second.stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-defer","init":{"cwd":"/work"}}\n'
    );
    await new Promise((r) => setTimeout(r, 10));
    second.stdout.emit(
      'data',
      '{"event":"result","result":{"conversation_id":"c-defer","status":"SUCCESS"}}\n'
    );
    await expect(turn2).resolves.toBeUndefined();
  });

  it('survives a late close event from the killed child arriving after the replacement spawned', async () => {
    const first = makeFakeChild();
    const second = makeFakeChild();
    const spawnFn = vi
      .fn()
      .mockReturnValueOnce(first.child)
      .mockReturnValueOnce(second.child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      model: 'Gemini 3.7 Flash (Low)',
      spawnFn,
    });

    const startPromise = backend.startSession();
    first.stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-race","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    // Model change kills the old child — its close event has NOT fired yet.
    backend.setModel('Gemini 3.8 Flash (High)');
    expect(first.child.kill).toHaveBeenCalledWith('SIGTERM');

    // The next prompt spawns the replacement...
    const turn = backend.sendPrompt('/work', 'hello on the new model');
    await new Promise((r) => setTimeout(r, 10));
    expect(spawnFn).toHaveBeenCalledTimes(2);

    // ...and only NOW does the old child's close event arrive. It must not
    // clear `this.child` (which points at the replacement) or fail the turn.
    first.child.emit('close', 1);

    second.stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-race","init":{"cwd":"/work"}}\n'
    );
    await new Promise((r) => setTimeout(r, 10));

    // The prompt must have been written to the REPLACEMENT's stdin — before the
    // fix, the late close nulled `this.child` and the write was silently dropped,
    // leaving the turn pending forever ("处理中").
    expect(second.stdin.write).toHaveBeenCalledWith(
      JSON.stringify({ event: 'user', message: { content: 'hello on the new model' } }) + '\n', expect.any(Function),
    );

    second.stdout.emit(
      'data',
      '{"event":"result","result":{"conversation_id":"c-race","status":"SUCCESS"}}\n'
    );
    await expect(turn).resolves.toBeUndefined();
  });

  it('cancel still rejects the in-flight turn when the killed process closes', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    const startPromise = backend.startSession();
    stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-cancel","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    const turn = backend.sendPrompt('/work', 'abort me');
    await new Promise((r) => setTimeout(r, 10));

    // The request returns before the child confirms termination.
    await backend.cancel();
    child.emit('close', null);

    await expect(turn).rejects.toThrow('AGY turn cancelled');
  });

  it('reset clears conversation ID, terminates child, and respawns without --conversation on next turn', async () => {
    const first = makeFakeChild();
    const second = makeFakeChild();
    const spawnFn = vi
      .fn()
      .mockReturnValueOnce(first.child)
      .mockReturnValueOnce(second.child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    const startPromise = backend.startSession();
    first.stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-old-session","init":{"cwd":"/work"}}\n'
    );
    await startPromise;
    expect(backend.getConversationId()).toBe('c-old-session');

    // Call reset
    backend.reset();
    expect(backend.getConversationId()).toBeNull();
    expect(first.child.kill).toHaveBeenCalledWith('SIGTERM');

    // Next turn spawns a new process without --conversation
    const turn = backend.sendPrompt('/work', 'brand new prompt');
    await new Promise((r) => setTimeout(r, 10));

    expect(spawnFn).toHaveBeenCalledTimes(2);
    const spawnArgs = vi.mocked(spawnFn).mock.calls[1][1] as string[];
    expect(spawnArgs).not.toContain('--conversation');

    second.stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-fresh-session","init":{"cwd":"/work"}}\n'
    );
    await new Promise((r) => setTimeout(r, 10));

    expect(backend.getConversationId()).toBe('c-fresh-session');

    second.stdout.emit(
      'data',
      '{"event":"result","result":{"conversation_id":"c-fresh-session","status":"SUCCESS"}}\n'
    );
    await expect(turn).resolves.toBeUndefined();
  });

  it('disables the native print deadline by default', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    const startPromise = backend.startSession();
    stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-timeout-default","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    expect(spawnFn).toHaveBeenCalledTimes(1);
    const spawnArgs = vi.mocked(spawnFn).mock.calls[0][1] as string[];
    const timeoutIdx = spawnArgs.indexOf('--print-timeout');
    expect(timeoutIdx).toBeGreaterThanOrEqual(0);
    expect(spawnArgs[timeoutIdx + 1]).toBe('0s');
  });

  it('passes custom printTimeout when configured', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      printTimeout: '30m',
      spawnFn,
    });

    const startPromise = backend.startSession();
    stdout.emit(
      'data',
      '{"event":"init","conversation_id":"c-timeout-custom","init":{"cwd":"/work"}}\n'
    );
    await startPromise;

    expect(spawnFn).toHaveBeenCalledTimes(1);
    const spawnArgs = vi.mocked(spawnFn).mock.calls[0][1] as string[];
    const timeoutIdx = spawnArgs.indexOf('--print-timeout');
    expect(timeoutIdx).toBeGreaterThanOrEqual(0);
    expect(spawnArgs[timeoutIdx + 1]).toBe('30m');
  });

  it('rejects /skills prompt with informative error before writing to stdin', async () => {
    const { child } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;

    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
    });

    await expect(backend.sendPrompt('/work', '/skills')).rejects.toThrow(
      '/skills is answered by the CLI itself and is unavailable with --input-format stream-json; run it as its own --print /skills invocation',
    );
  });
});

describe('stream-json transport termination', () => {
  async function fixture() {
    const old = makeFakeChild(), next = makeFakeChild();
    const spawn = vi.fn().mockReturnValueOnce(old.child).mockReturnValueOnce(next.child);
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'yolo', spawnFn: spawn as SpawnFn });
    const init = '{"event":"init","conversation_id":"fixture"}\n';
    const result = '{"event":"result","result":{"status":"SUCCESS"}}';
    const events: AgentMessage[] = [];
    backend.onMessage(m => events.push(m));
    const started = backend.startSession();
    old.stdout.emit('data', init);
    await started;
    const pending = backend.sendPrompt('/work', 'one');
    await Promise.resolve();
    expect(old.stdin.write).toHaveBeenCalledOnce();
    return { ...old, backend, next, spawn, events, pending, result, init };
  }

  it.each(['end', 'close', 'exit'])('drains an unterminated valid final frame once on %s', async edge => {
    vi.useFakeTimers();
    try {
      const { child, stdout, result, pending, events } = await fixture();
      if (edge === 'exit') child.emit('exit', 0);
      stdout.emit('data', result.slice(0, -3));
      stdout.emit('data', result.slice(-3));
      if (edge === 'end') stdout.emit('end');
      if (edge === 'close') child.emit('close', 0);
      if (edge === 'exit') vi.advanceTimersByTime(600);
      await pending;
      child.emit('close', 0);
      expect(events.filter(e => e.type === 'status').map(e => e.status)).toEqual(['running', 'idle']);
    } finally { vi.useRealTimers(); }
  });

  it.each(['end', 'exit'])('bounds missing confirmation after %s even without close', async edge => {
    vi.useFakeTimers();
    try {
      const { child, stdout, pending, spawn, stdin } = await fixture();
      stdout.emit('data', '{"event":"res');
      if (edge === 'end') stdout.emit('end');
      else child.emit('exit', 0);
      vi.advanceTimersByTime(600);
      await expect(pending).rejects.toMatchObject({ errorCode: 'agyTurnUnconfirmed' });
      expect(spawn).toHaveBeenCalledOnce();
      expect(stdin.write).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('waits for exit even if cancellation comes after a partial turn and before the next input', async () => {
    const { backend, pending, events, child, stdout, result, spawn, next, init, stdin } = await fixture();
    stdout.emit('data', '{"event":"step_update","step_update":{"step_index":1,"step_type":"tool","state":"ACTIVE"}}\n');
    stdout.emit('data', result + '\n');
    await expect(pending).rejects.toMatchObject({ errorCode: 'agyToolsPending' });
    await backend.cancel();
    const resumed = backend.sendPrompt('/work', 'continue');
    await Promise.resolve();
    expect(spawn).toHaveBeenCalledOnce();
    expect(stdin.write).toHaveBeenCalledOnce();
    child.emit('exit', null, 'SIGTERM');
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(events.filter(e => e.type === 'event' && e.name === 'agy-notice')).toHaveLength(2);
    expect(events.filter(e => e.type === 'tool-result')).toMatchObject([{ isError: true, result: expect.stringContaining('未确认') }]);
    next.stdout.emit('data', init);
    await vi.waitFor(() => expect(next.stdin.write).toHaveBeenCalledOnce());
    next.stdout.emit('data', result + '\n');
    await resumed;
  });

  it('preserves a complete buffered result when stop races with an unterminated line', async () => {
    const { backend, pending, stdout, result, child } = await fixture();
    stdout.emit('data', result);
    await backend.cancel();
    child.emit('exit', 0);
    await pending;
  });

  it('confirms cancellation on exit, then ignores stale data/close during a single continuation', async () => {
    const { backend, pending, events, child, stdout, result, spawn, next, init } = await fixture();
    await backend.cancel();
    await backend.cancel();
    expect(child.kill).toHaveBeenCalledOnce();
    stdout.emit('end');
    expect(events.filter(e => e.type === 'status')).toHaveLength(1);
    child.emit('exit', null, 'SIGTERM');
    await expect(pending).rejects.toMatchObject({ name: 'AgyTurnCancelledError' });
    const resumed = backend.sendPrompt('/work', 'continue');
    expect(spawn.mock.calls[1][1]).toContain('fixture');
    next.stdout.emit('data', init);
    await vi.waitFor(() => expect(next.stdin.write).toHaveBeenCalledOnce());
    stdout.emit('data', result + '\n');
    child.emit('close', null);
    next.stdout.emit('data', result + '\n');
    await resumed;
    expect(next.stdin.write.mock.calls[0][0]).toContain('continue');
    expect(events.filter(e => e.type === 'status').map(e => e.status)).toEqual(['running','stopped','running','idle']);
  });

  it('reports an unconfirmed stop when the child ignores SIGTERM and blocks replacement', async () => {
    vi.useFakeTimers();
    try {
      const { backend, pending, spawn } = await fixture();
      await backend.cancel();
      vi.advanceTimersByTime(5100);
      await expect(pending).rejects.toMatchObject({ errorCode: 'agyTurnUnconfirmed', message: expect.stringContaining('未能确认') });
      await expect(backend.sendPrompt('/work', 'continue')).rejects.toMatchObject({ errorCode: 'agyTurnUnconfirmed' });
      expect(spawn).toHaveBeenCalledOnce();
      expect(backend.isIdleWithoutChild()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('reports isIdleWithoutChild() after a completed turn when the persistent child exits cleanly via idle abort', async () => {
    const { backend, pending, child, stdout, result } = await fixture();
    (child as any).pid = 4242;
    stdout.emit('data', result + '\n');
    await pending;
    expect(backend.idleProcessPID()).toBe(4242);
    expect(backend.isIdleWithoutChild()).toBe(false);

    // Simulate idle abort (as in real case cmxrl920a1ac4lg16pyjq6qfz)
    await backend.cancel();
    child.emit('exit', null, 'SIGTERM');
    expect(backend.idleProcessPID()).toBeUndefined();
    expect(backend.isIdleWithoutChild()).toBe(true);
    expect(backend.getConversationId()).toBe('fixture');
  });

  it('clears orphaned prior-turn tools and reports isBusy()=false after partial turn and follow-up completed turn (cmxw0zfdt1acvmv1fblykhayy)', async () => {
    const { backend, pending, stdout, stdin, result } = await fixture();
    expect(backend.isBusy()).toBe(true);
    // Round 1 opens a tool call that never closes before ending as partial (e.g. print_timeout)
    stdout.emit(
      'data',
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'fixture',
          step_index: 5,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { command: 'echo partial' } },
        },
      }) + '\n',
    );
    stdout.emit(
      'data',
      JSON.stringify({
        event: 'result',
        result: { conversation_id: 'fixture', status: 'SUCCESS', finished_reason: 'print_timeout', response: 'Reached limit' },
      }) + '\n',
    );
    await expect(pending).rejects.toMatchObject({ status: 'partial', pendingTools: 1 });
    // Even right after partial ends (with an unclosed tool frame from Round 1),
    // backend is NOT busy so idle sleep countdown is not blocked forever!
    expect(backend.hasPendingTools()).toBe(true);
    expect(backend.isBusy()).toBe(false);

    // Round 2 runs on the same persistent child and finishes cleanly
    const round2 = backend.sendPrompt('/work', 'finish up');
    expect(backend.isBusy()).toBe(true);
    await vi.waitFor(() => expect(stdin.write).toHaveBeenCalledTimes(2));
    stdout.emit('data', result + '\n');
    await round2;
    expect(backend.isBusy()).toBe(false);
    expect(backend.hasPendingTools()).toBe(false);
    await backend.dispose();
  });

  it('reconciles post-result background tasks from native AGY transcript without fabricating success', async () => {
    const brainDir = mkdtempSync(path.join(os.tmpdir(), 'happy-agy-brain-'));
    const cid = '0e171791-7f86-4850-9883-aae6025a0a41';
    const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, 'transcript.jsonl');
    const writeTranscript = (entries: object[]) =>
      writeFileSync(transcriptFile, entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    try {
      // 1. Background task still RUNNING (no completion message) must NOT be released
      writeTranscript([
        { step_index: 131, type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${cid}/task-131` },
        { step_index: 13, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${cid}/task-13 priority=HIGH content=Task id "${cid}/task-13" finished with result:\n</SYSTEM_MESSAGE>` },
        // Unrelated sender quoting task-131 must NOT falsely release step 131
        { step_index: 140, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${cid}/task-140 priority=HIGH content=Task id "${cid}/task-140" finished with result: saw task-131</SYSTEM_MESSAGE>` },
        { step_index: 150, type: 'GENERIC', status: 'DONE', content: 'sync tool done' },
      ]);
      expect(await findConfirmedEndedAgySteps(cid, [131, 150], brainDir)).toEqual([150]);
      expect(await findConfirmedEndedAgySteps('not-a-uuid', [131], brainDir)).toEqual([]);
      expect(await findConfirmedEndedAgySteps('11111111-1111-1111-1111-111111111111', [131], brainDir)).toEqual([]);

      // 2. Reproduce AGY 1.6.4 omitting late step_update DONE after turn result
      const { child, stdout, stdin } = makeFakeChild();
      const events: AgentMessage[] = [];
      const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn: vi.fn(() => child) as unknown as SpawnFn });
      backend.onMessage(msg => events.push(msg));
      const start = backend.startSession();
      stdout.emit('data', JSON.stringify({ event: 'init', conversation_id: cid }) + '\n');
      await start;

      const turn = backend.sendPrompt('/work', 'run dev server');
      await vi.waitFor(() => expect(stdin.write).toHaveBeenCalledOnce());
      stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { conversation_id: cid, step_index: 131, step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command' } }) + '\n');
      stdout.emit('data', JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'started' } }) + '\n');
      await expect(turn).rejects.toMatchObject({ errorCode: 'agyToolsPending', status: 'partial', pendingTools: 1 });
      expect(backend.hasPendingTools()).toBe(true);

      // Still running in transcript -> stays blocked
      expect(await backend.reconcilePendingTools(brainDir)).toBe(0);
      expect(backend.hasPendingTools()).toBe(true);

      // Background task finishes later (exit code 124) without emitting stream-json DONE
      writeTranscript([
        { step_index: 131, type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${cid}/task-131` },
        { step_index: 238, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T13:42:12Z sender=${cid}/task-131 priority=MESSAGE_PRIORITY_HIGH content=Task id "${cid}/task-131" finished with result:\nCommand exited with code 124.\n</SYSTEM_MESSAGE>` },
      ]);
      expect(await backend.reconcilePendingTools(brainDir)).toBe(1);
      expect(backend.hasPendingTools()).toBe(false);
      // Preserves conversationId for wake/continuation and never fabricates a tool-result
      expect(backend.getConversationId()).toBe(cid);
      expect(events.filter(e => e.type === 'tool-result')).toHaveLength(0);
      await backend.dispose();
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
    }
  });
});
