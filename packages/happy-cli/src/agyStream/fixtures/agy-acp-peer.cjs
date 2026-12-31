const readline = require('node:readline');
const { appendFileSync } = require('node:fs');

const args = process.argv.slice(2);
const acpId = '12345678-1234-1234-1234-123456789abc';
const sessionId = acpId;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = update => send({ method: 'session/update', params: { sessionId, update } });
const reply = (id, result) => send({ id, result });
let active;
const choices = { model: 'gemini-4-neon', thought_level: 'high', mode: 'default' };
const config = () => ({
  configOptions: [
    ['model', [['gemini-4-neon', 'Gemini 4 Neon'], ['gemini-4-carbon-high', 'Gemini Carbon (High)'], ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'], ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'], ['gemini-3.8-flash', 'Gemini 3.8 Flash']]],
    ['thought_level', [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]],
    ['mode', [['default', 'Default'], ['plan', 'Plan']]],
  ].filter(([id]) => id !== 'thought_level' || !['gemini-pro-orchestrator-neon', 'gemini-4-carbon-high'].includes(choices.model)).map(([id, options]) => ({
    id, category: id, type: 'select', currentValue: choices[id],
    options: options.map(([value, name]) => ({ value, name })),
  })),
});
const record = entry => appendFileSync(process.env.AGY_TEST_JOURNAL || 'peer.jsonl', JSON.stringify(entry) + '\n');
const version = process.env.AGY_TEST_VERSION || '1.5.27';

if (process.argv[2] === 'acp' && process.argv[3] === '--help') {
  if (process.env.AGY_TEST_RECORD_ENV) record({ phase: 'help', deliverSocket: process.env.HAPPY_DELIVER_SOCKET ?? null });
  console.log('Usage: agy acp [flags]');
  if (!process.env.AGY_TEST_NO_BYPASS_FLAG) console.log('  --dangerously-skip-permissions    Auto-approve all tool permission requests');
  process.exit(0);
}
if (args[0] === 'conversations') {
  if (process.env.AGY_TEST_RECORD_ENV) record({ phase: 'conversations', deliverSocket: process.env.HAPPY_DELIVER_SOCKET ?? null });
  console.log(acpId + ' fixture');
  process.exit(0);
}
if (args[0] === '--version') {
  console.log(version);
  process.exit(0);
}
if (args[0] === 'models') {
  console.log('orchestrator-neon\tOrchestrator (Neon)');
  console.log('hydrogen-high\tGemini 4 Hydrogen (High)');
  process.exit(0);
}

const warning = '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n';
const frames = readline.createInterface({ input: process.stdin });
if (args[0] !== 'acp') throw Error('Expected AGY ACP');
const bypass = args.includes('--dangerously-skip-permissions');

frames.on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  switch (method) {
    case 'initialize':
      record(process.env.AGY_TEST_RECORD_ENV
        ? { phase: 'acp', deliverSocket: process.env.HAPPY_DELIVER_SOCKET ?? null, reconnectId: process.env.HAPPY_RECONNECT_SESSION_ID ?? null }
        : bypass ? { args } : { method });
      reply(id, { protocolVersion: Number(process.env.AGY_TEST_PROTOCOL || 1), agentInfo: { name: 'AGY fixture', version },
        agentCapabilities: { loadSession: !process.env.AGY_TEST_NO_LOAD, promptCapabilities: { image: true } } });
      break;
    case 'session/new':
      record({ method, ...(params.mcpServers?.length && { servers: params.mcpServers }) });
      reply(id, { sessionId, ...config() });
      break;
    case 'session/load':
      record({ method, id: params.sessionId, ...(params.mcpServers?.length && { servers: params.mcpServers }) });
      if (params.sessionId !== sessionId) {
        send({ id, error: { code: -32602, message: 'missing conversation' } });
        break;
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'do not emit replay' } });
      reply(id, config());
      break;
    case 'session/set_config_option':
      choices[params.configId] = params.value;
      record({ method, config: params.configId, value: params.value });
      reply(id, config());
      break;
    case 'session/prompt':
      record({ method, types: params.prompt.map(block => block.type), text: params.prompt[0]?.text });
      if (params.prompt[0]?.text === 'handoff') {
        active = { id, count: 0 };
        update({ sessionUpdate: 'tool_call', toolCallId: 'only-tool', title: 'Test', kind: 'execute', status: 'in_progress' });
        break;
      }
      if (params.prompt[0]?.text === 'text-handoff') {
        active = { id, count: 0, textPhase: true };
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
        break;
      }
      if (active?.count !== undefined) {
        if (params.prompt[0].text.endsWith('reject')) {
          send({ id, error: { code: -32602, message: 'Rejected' } });
          break;
        }
        if (params.prompt[0].text.endsWith('disconnect')) process.exit(0);
        reply(active.id, { stopReason: 'end_turn' });
        active.id = id;
        const step = ++active.count;
        if (active.textPhase) {
          if (step === 1) {
            setTimeout(() => {
              update({ sessionUpdate: 'tool_call', toolCallId: 'post-handoff-tool', title: 'Run', kind: 'execute', status: 'in_progress' });
            }, 30);
          } else if (step === 2) {
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'post-handoff-tool', status: 'completed' });
            update({ sessionUpdate: 'agent_message_chunk', messageId: 'step-2', content: { type: 'text', text: 'done' } });
            reply(id, { stopReason: 'end_turn' });
            active = undefined;
          }
          break;
        }
        if (step === 2) {
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'only-tool', status: 'completed' });
          for (const [messageId, text] of [['step-1', 'earlier'], ['step-1', ' late'], ['step-4', 'combined']]) {
            update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
          }
          reply(id, { stopReason: 'end_turn' });
          active = undefined;
        }
        break;
      }
      active = { id, text: params.prompt[0]?.text };
      const chunk = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      const status = active.text;
      if (status === 'structured native failure') {
        send({ id, error: { code: -32603, message: 'Native generation failed', data: { status: 'NOT_FOUND' } } });
        active = undefined;
        break;
      }
      if (['native warning', 'partial then warning', 'describe 404', 'warning then recovery', 'warning then cancel', 'warning then disconnect'].includes(status)) {
        update({ sessionUpdate: 'usage_update', used: 123, size: 1048576 });
        update({ sessionUpdate: 'tool_call', toolCallId: 'probe', title: 'Fixture probe', kind: 'other', status: 'in_progress' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'probe', status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'Observed HTTP 404 in fixture output' } }] });
        if (status === 'partial then warning') chunk('Partial answer');
        chunk(status === 'describe 404' ? 'The request returned HTTP 404.' : warning);
        if (status === 'warning then cancel') break;
        if (status === 'warning then disconnect') process.exit(0);
        if (status === 'warning then recovery') chunk('Recovered.');
        reply(id, { stopReason: 'end_turn' });
        active = undefined;
        break;
      }
      chunk('first ');
      if (active.text === 'disconnect after accepting') process.exit(0);
      if (active.text === 'permission' && !bypass) {
        send({ id: 'permit', method: 'session/request_permission', params: {
          sessionId, toolCall: { toolCallId: 'fixture-tool', kind: 'execute', rawInput: { command: 'fixture' } },
          options: [
            { optionId: 'denied-by-client', name: 'Decline', kind: 'reject_once' },
            { optionId: 'allow-one', name: 'Allow', kind: 'allow_once' },
          ],
        } });
      } else if (active.text !== 'wait for cancel') {
        setTimeout(() => {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'last' } });
          reply(id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });
          active = undefined;
        }, 25);
      }
      break;
    case 'session/cancel':
      if (active) {
        reply(active.id, { stopReason: 'cancelled' });
        active = undefined;
      }
      break;
    default:
      if (id === 'permit' && active) {
        record({ permission: result?.outcome });
        reply(active.id, { stopReason: 'end_turn' });
        active = undefined;
      }
  }
});
