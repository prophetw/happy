import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@/agent/core/AgentBackend';
import { mergeAcpSessionConfigIntoMetadata } from '@/agent/acp/sessionConfigMetadata';
import { AgyAcpBackend } from './AgyAcpBackend';
import { AgyTurnCancelledError, AgyTurnUnconfirmedError } from './types';

describe.runIf(process.platform !== 'win32')('AGY ACP over stdio', () => {
  let cwd: string;
  const backends: AgyAcpBackend[] = [];
  const create = (conversationId?: string, happyMcp?: { command: string; args: string[] }) => {
    const permission = vi.fn(async () => ({ decision: 'denied' as const }));
    const backend = new AgyAcpBackend({ cwd, conversationId, happyMcp, permissionMode: 'default',
      permissionHandler: { handleToolCall: permission } });
    backends.push(backend);
    const messages: AgentMessage[] = [];
    backend.onMessage(message => messages.push(message));
    return { backend, messages, permission };
  };
  const journal = () => readFileSync(join(cwd, 'peer.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'happy-agy-acp-test-'));
    const peer = join(cwd, 'agy');
    const fixture = fileURLToPath(new URL('./fixtures/agy-acp-peer.cjs', import.meta.url));
    writeFileSync(peer, `#!${process.execPath}\n` + readFileSync(fixture, 'utf8'));
    chmodSync(peer, 0o700);
    vi.stubEnv('HAPPY_AGY_PATH', peer);
  });

  afterEach(async () => {
    await Promise.all(backends.splice(0).map(backend => backend.dispose()));
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('mounts the current Happy bridge on both new and loaded sessions', async () => {
    const command = process.execPath;
    const first = create(undefined, { command, args: ['bridge', 'first'] }).backend;
    await first.startSession();
    const id = first.getConversationId()!;
    await first.dispose(true);
    await create(id, { command, args: ['bridge', 'wake'] }).backend.startSession();
    expect(journal().filter(e => e.servers).map(e => e.servers)).toEqual(['first', 'wake'].map(label =>
      [{ name: 'happy', command, args: ['bridge', label], env: [] }]));
  });

  it.each([['1.5.27', false], ['1.6.4', true], ['1.6.5', true], ['9.8.7', false]] as const)('uses ACP on %s and checks prompt handoff separately', async (version, handoff) => {
    vi.stubEnv('AGY_TEST_VERSION', version);
    const { backend } = create();
    await backend.startSession();
    expect(backend.supportsSteering).toBe(handoff);
  });

  it.each([
    ['AGY_TEST_PROTOCOL', 'AGY_ACP_PROTOCOL_UNSUPPORTED'],
    ['AGY_TEST_NO_LOAD', 'AGY_ACP_LOAD_REQUIRED'],
  ])('rejects %s before creating a native session', async (key, code) => {
    vi.stubEnv(key, '2');
    const { backend } = create();
    await expect(backend.startSession()).rejects.toMatchObject({ code });
    expect(journal()).toEqual([{ method: 'initialize' }]);
  });

  it('reports an unavailable selector without including the requested value', async () => {
    const { backend } = create();
    backend.setModelSelection('private-unavailable-model', null);
    await expect(backend.startSession()).rejects.toMatchObject({
      code: 'AGY_ACP_MODEL_UNAVAILABLE', message: 'AGY ACP does not offer the requested model.',
    });
  });

  it('confirms text-phase AGY 1.6.4 steer when post-handoff tool starts and allows sequential supplement', async () => {
    vi.stubEnv('AGY_TEST_VERSION', '1.6.4');
    const { backend } = create();
    await backend.startSession();
    const input = { version: 1 as const, seq: 9, turnID: 't-text', sessionID: 's', messageID: 'm' };
    const turn = backend.sendTurn('text-handoff', [], vi.fn(), input);
    await vi.waitFor(() => expect(journal().some(e => e.text === 'text-handoff')).toBe(true));
    expect(await backend.steer({ ...input, requestID: 'sup-1', text: 'first supplement' })).toBe('delivered');
    expect(backend.isBusy()).toBe(true);
    expect(await backend.steer({ ...input, requestID: 'sup-2', text: 'second supplement' })).toBe('delivered');
    await turn;
    expect(journal().filter(e => e.method === 'session/prompt')).toHaveLength(3);
  });

  it('keeps the original pending on rejection and fences the turn on transport loss', async () => {
    vi.stubEnv('AGY_TEST_VERSION', '1.6.4');
    const { backend, messages } = create();
    await backend.startSession();
    const input = { version: 1 as const, seq: 7, turnID: 't', sessionID: 's', messageID: 'm' };
    const turn = backend.sendTurn('handoff', [], vi.fn(), input);
    const settled = expect(turn).rejects.toBeInstanceOf(AgyTurnUnconfirmedError);
    await vi.waitFor(() => expect(messages.some(m => m.type === 'tool-call')).toBe(true));
    expect(await backend.steer({ ...input, requestID: '1', text: 'reject' })).toBe('steer_rejected');
    expect(backend.isBusy()).toBe(true);
    expect(await backend.steer({ ...input, requestID: '2', text: 'disconnect' })).toBe('pending');
    await settled;
    await expect(backend.sendTurn('retry', [], vi.fn())).rejects.toThrow();
    expect(journal().filter(e => e.method === 'session/prompt')).toHaveLength(3);
  });

  it('confirms the model and effort, delivers the prompt once, and loads the same session without replay', async () => {
    const { backend, messages } = create();
    backend.setModelSelection('Gemini 3.8 Flash (Medium)', 'low');
    await backend.startSession();
    expect(mergeAcpSessionConfigIntoMetadata({}, backend.config)).toMatchObject({
      currentModelCode: 'gemini-3.8-flash', currentThoughtLevelCode: 'medium',
    });

    const delivered = vi.fn();
    const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    await backend.sendTurn('first input', [{ data: png, name: 'test.png', mimeType: 'image/png' }], delivered);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(messages.filter(message => message.type === 'model-output')).toHaveLength(2);
    expect(messages).toContainEqual(expect.objectContaining({ type: 'token-count', total_tokens: 12 }));
    const original = backend.getConversationId()!;
    expect(await backend.hasSavedConversation(original)).toBe(true);
    await backend.dispose(true);

    const resumed = create(original);
    await resumed.backend.startSession();
    expect(resumed.backend.getConversationId()).toBe(original);
    expect(resumed.messages.filter(message => message.type === 'model-output')).toEqual([]);
    await resumed.backend.sendTurn('second input', [], delivered);
    expect(journal().filter(event => event.method === 'session/new')).toHaveLength(1);
    expect(journal().filter(event => event.method === 'session/load')).toEqual([{ method: 'session/load', id: original }]);
    expect(journal().filter(event => event.method === 'session/prompt').map(event => event.types)).toEqual([['text', 'image'], ['text']]);
  });

  it('answers native permission requests and waits for the native cancellation result', async () => {
    const { backend, permission, messages } = create();
    await backend.startSession();
    await backend.sendTurn('permission', [], vi.fn());
    expect(permission).toHaveBeenCalledWith('fixture-tool', 'execute', { command: 'fixture' });
    expect(journal()).toContainEqual({ permission: { outcome: 'selected', optionId: 'denied-by-client' } });

    const before = messages.length;
    const turn = backend.sendTurn('wait for cancel', [], vi.fn());
    const settled = expect(turn).rejects.toBeInstanceOf(AgyTurnCancelledError);
    await vi.waitFor(() => expect(messages.slice(before)).toContainEqual(expect.objectContaining({ type: 'model-output' })));
    await backend.cancel();
    await settled;
    await backend.sendTurn('another input', [], vi.fn());
  });

  it('accepts the matching embedded level only when ACP exposes a combined model', async () => {
    const { backend } = create();
    backend.setModelSelection('gemini-4-carbon-high', 'high');
    await backend.startSession();
    expect(journal()).toContainEqual({ method: 'session/set_config_option', config: 'model', value: 'gemini-4-carbon-high' });
    expect(journal().filter(event => event.config === 'thought_level')).toEqual([]);
    backend.setModelSelection('gemini-4-carbon-high', 'low');
    await expect(backend.startSession()).rejects.toThrow(/thought_level/);
  });

  it('uses the current ACP model catalog and clears effort when the model has no selector', async () => {
    const { backend } = create();
    backend.setModelSelection('Orchestrator (Neon)', null);
    await backend.startSession();
    expect(backend.config.configOptions).not.toContainEqual(expect.objectContaining({ category: 'thought_level' }));
    await backend.sendTurn('describe 404', [], vi.fn());
    expect(journal()).toContainEqual({ method: 'session/set_config_option', config: 'model', value: 'gemini-pro-orchestrator-neon' });
    expect(journal().filter(event => event.config === 'thought_level')).toEqual([]);
  });

  it.each([
    ['native warning', 'failed', 'agyNativeNotFound'],
    ['partial then warning', 'partial', 'agyNativeNotFound'],
    ['structured native failure', 'failed', 'agyNativeError'],
  ])('reports %s with its native outcome', async (prompt, status, errorCode) => {
    const { backend, messages } = create();
    await backend.startSession();
    const delivered = vi.fn();
    await expect(backend.sendTurn(prompt, [], delivered)).rejects.toMatchObject({ status, errorCode });
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(journal().filter(event => event.method === 'session/prompt')).toHaveLength(1);
    expect(messages.filter(message => message.type === 'model-output')).toEqual(
      status === 'partial' ? [{ type: 'model-output', textDelta: 'Partial answer' }] : [],
    );
    if (prompt === 'native warning') {
      expect(messages).toContainEqual({ type: 'event', name: 'agy_context_usage', payload: { used: 123, size: 1048576 } });
    }
  });

  it.each(['describe 404', 'warning then recovery'])('keeps %s as ordinary output', async prompt => {
    const { backend, messages } = create();
    await backend.startSession();
    await backend.sendTurn(prompt, [], vi.fn());
    expect(messages.some(message => message.type === 'model-output' && message.textDelta?.includes(
      prompt === 'describe 404' ? 'HTTP 404' : 'Recovered.',
    ))).toBe(true);
  });

  it('keeps native cancellation authoritative even after a warning', async () => {
    const { backend, messages } = create();
    await backend.startSession();
    const result = expect(backend.sendTurn('warning then cancel', [], vi.fn())).rejects.toBeInstanceOf(AgyTurnCancelledError);
    await vi.waitFor(() => expect(journal().some(event => event.text === 'warning then cancel')).toBe(true));
    await backend.cancel();
    await result;
    expect(messages.filter(message => message.type === 'model-output')).toEqual([]);
  });

  it.each(['disconnect after accepting', 'warning then disconnect'])('does not retry an accepted turn after %s', async (prompt) => {
    const { backend } = create();
    await backend.startSession();
    const delivered = vi.fn();
    await expect(backend.sendTurn(prompt, [], delivered)).rejects.toBeInstanceOf(AgyTurnUnconfirmedError);
    await expect(backend.startSession()).rejects.toBeInstanceOf(AgyTurnUnconfirmedError);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(journal().filter(event => event.method === 'session/prompt')).toHaveLength(1);
  });

  it('reapplies the saved ACP mode after session/load resets it, before sending new input', async () => {
    const first = create();
    first.backend.setPermissionMode('plan');
    await first.backend.startSession();
    const id = first.backend.getConversationId()!;
    await first.backend.dispose(true);

    const resumed = create(id);
    resumed.backend.setPermissionMode('plan');
    await resumed.backend.startSession();
    await resumed.backend.sendTurn('after loading', [], vi.fn());
    expect(journal().map(event => [event.method, event.value])).toEqual([
      ['initialize', undefined], ['session/new', undefined], ['session/set_config_option', 'plan'],
      ['initialize', undefined], ['session/load', undefined], ['session/set_config_option', 'plan'], ['session/prompt', undefined],
    ]);
  });

  it.each(['yolo', 'bypassPermissions'] as const)('passes the native approval flag only for %s and reloads the same context when leaving it', async mode => {
    const first = create();
    first.backend.setPermissionMode(mode);
    await first.backend.startSession();
    await first.backend.sendTurn('permission', [], vi.fn());
    expect(first.permission).not.toHaveBeenCalled();
    const id = first.backend.getConversationId()!;
    await first.backend.dispose(true);

    const resumed = create(id);
    resumed.backend.setPermissionMode(mode);
    await resumed.backend.startSession();
    await resumed.backend.sendTurn('permission', [], vi.fn());
    expect(resumed.permission).not.toHaveBeenCalled();
    expect(journal().filter(event => event.args)).toEqual(Array.from({ length: 2 }, () => ({
      args: ['acp', '--disable-telemetry', '--dangerously-skip-permissions'],
    })));

    resumed.backend.setPermissionMode('default');
    await expect(resumed.backend.sendTurn('permission', [], vi.fn())).rejects.toThrow('not ready');
    await resumed.backend.startSession();
    await resumed.backend.sendTurn('permission', [], vi.fn());
    expect(resumed.permission).toHaveBeenCalledOnce();
    expect(journal().filter(event => event.method === 'session/load')).toEqual([
      { method: 'session/load', id }, { method: 'session/load', id },
    ]);
    expect(journal().filter(event => event.args)).toHaveLength(2);
  });

  it('refuses explicit bypass when the ACP subcommand does not advertise the flag', async () => {
    vi.stubEnv('AGY_TEST_NO_BYPASS_FLAG', '1');
    const { backend } = create();
    backend.setPermissionMode('yolo');
    await expect(backend.startSession()).rejects.toThrow('does not advertise --dangerously-skip-permissions');
  });

  it.each(['read-only', 'safe-yolo'] as const)('rejects %s when ACP cannot enforce it', async mode => {
    const { backend } = create();
    backend.setPermissionMode(mode);
    await expect(backend.startSession()).rejects.toThrow(`cannot enforce permission mode "${mode}"`);
  });

  it('passes only its own deliverSocket to AGY ACP and never inherits ambient cross-session sockets', async () => {
    vi.stubEnv('AGY_TEST_RECORD_ENV', '1');
    vi.stubEnv('HAPPY_DELIVER_SOCKET', '/tmp/ambient-other-session.sock');
    vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', 'stale-reconnect-session');

    // Without explicit deliverSocket, AGY ACP must not inherit ambient HAPPY_DELIVER_SOCKET.
    const isolated = create();
    await isolated.backend.startSession();
    expect(await isolated.backend.hasSavedConversation(isolated.backend.getConversationId()!)).toBe(true);
    await isolated.backend.dispose();

    // With explicit deliverSocket, only the ACP process receives it; help/list probes stay sanitized.
    const permission = vi.fn(async () => ({ decision: 'denied' as const }));
    const scoped = new AgyAcpBackend({
      cwd,
      permissionMode: 'default',
      permissionHandler: { handleToolCall: permission },
      deliverSocket: '/tmp/current-agy-session.sock',
    });
    backends.push(scoped);
    await scoped.startSession();
    expect(await scoped.hasSavedConversation(scoped.getConversationId()!)).toBe(true);

    expect(journal().filter(event => 'phase' in event)).toEqual([
      { phase: 'help', deliverSocket: null },
      { phase: 'acp', deliverSocket: null, reconnectId: null },
      { phase: 'conversations', deliverSocket: null },
      { phase: 'help', deliverSocket: null },
      { phase: 'acp', deliverSocket: '/tmp/current-agy-session.sock', reconnectId: null },
      { phase: 'conversations', deliverSocket: null },
    ]);
  });
});
