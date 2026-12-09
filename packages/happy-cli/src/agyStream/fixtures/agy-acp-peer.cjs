const readline = require('node:readline');
const { appendFileSync } = require('node:fs');

const sessionId = '12345678-1234-1234-1234-123456789abc';
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = update => send({ method: 'session/update', params: { sessionId, update } });
const reply = (id, result) => send({ id, result });
let active;
const choices = { model: 'gemini-4-neon', thought_level: 'high', mode: 'default' };
const config = () => ({
  configOptions: [
    ['model', [['gemini-4-neon', 'Gemini 4 Neon'], ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'], ['gemini-3.8-flash', 'Gemini 3.8 Flash']]],
    ['thought_level', [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]],
    ['mode', [['default', 'Default'], ['plan', 'Plan']]],
  ].filter(([id]) => id !== 'thought_level' || choices.model !== 'gemini-pro-orchestrator-neon').map(([id, options]) => ({
    id, category: id, type: 'select', currentValue: choices[id],
    options: options.map(([value, name]) => ({ value, name })),
  })),
});
const record = entry => appendFileSync('peer.jsonl', JSON.stringify(entry) + '\n');

if (process.argv[2] === 'acp' && process.argv[3] === '--help') {
  console.log('Usage: agy acp [flags]');
  if (!process.env.AGY_TEST_NO_BYPASS_FLAG) console.log('  --dangerously-skip-permissions    Auto-approve all tool permission requests');
  process.exit(0);
}
if (process.argv[2] === 'conversations') {
  console.log(sessionId + ' fixture');
  process.exit(0);
}

const warning = '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n';
const args = process.argv.slice(2);
const bypass = args.includes('--dangerously-skip-permissions');

readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  switch (method) {
    case 'initialize':
      if (bypass) record({ args });
      reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
      break;
    case 'session/new':
      record({ method });
      reply(id, { sessionId, ...config() });
      break;
    case 'session/load':
      record({ method, id: params.sessionId });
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
