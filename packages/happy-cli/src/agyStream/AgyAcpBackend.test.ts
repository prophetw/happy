import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@/agent/core/AgentBackend';
import { mergeAcpSessionConfigIntoMetadata } from '@/agent/acp/sessionConfigMetadata';
import { AgyAcpBackend, AgyAcpUnconfirmedError } from './AgyAcpBackend';
import { AgyTurnCancelledError } from './types';

describe.runIf(process.platform !== 'win32')('AGY ACP over stdio', () => {
  let cwd: string;
  const backends: AgyAcpBackend[] = [];
  const create = (conversationId?: string) => {
    const permission = vi.fn(async () => ({ decision: 'denied' as const }));
    const backend = new AgyAcpBackend({ cwd, conversationId, permissionMode: 'default',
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

  it('does not retry an accepted turn after a lost transport', async () => {
    const { backend } = create();
    await backend.startSession();
    const delivered = vi.fn();
    await expect(backend.sendTurn('disconnect after accepting', [], delivered)).rejects.toBeInstanceOf(AgyAcpUnconfirmedError);
    await expect(backend.startSession()).rejects.toBeInstanceOf(AgyAcpUnconfirmedError);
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
      ['session/new', undefined], ['session/set_config_option', 'plan'],
      ['session/load', undefined], ['session/set_config_option', 'plan'], ['session/prompt', undefined],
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
});
