'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startAnthropicMock } = require('./anthropic-mock');
const { Agent } = require('../src/main/agent');
const { toAnthropic, thinkingParams } = require('../src/main/anthropic');
const models = require('../src/main/models');
const { listModels } = require('../src/main/llm');

const provider = (url, extra = {}) => ({ id: 'claude', name: 'Claude', type: 'anthropic', baseURL: url, apiKey: 'sk-ant-test', ...extra });

async function setup(responder, { model = 'claude-opus-5-5', cfg = {} } = {}) {
  const mock = await startAnthropicMock(responder);
  const session = { id: 's', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'op-claude-')), messages: [], mode: 'bypass', model, providerId: 'claude' };
  fs.writeFileSync(path.join(session.cwd, 'notes.txt'), 'alpha\nbeta\n');
  const agent = new Agent({ session, getConfig: () => ({ providers: [provider(mock.url)], activeProviderId: 'claude', generateTitles: false, recap: false, promptSuggestions: false, ...cfg }), emit: () => {}, requestPermission: async () => ({ decision: 'allow' }) });
  const run = async (t) => { agent.send(t); while (agent.running) await new Promise((r) => setTimeout(r, 5)); };
  return { mock, session, agent, run };
}

test('agent loop on Claude: native request shape, tool use, and exact thinking replay', async (t) => {
  const { mock, session, run } = await setup((body, n) => {
    if (n === 1) return { blocks: [
      { type: 'thinking', thinking: 'I should read the notes first.', signature: 'sig-1' },
      { type: 'text', text: 'Reading the notes.' },
      { type: 'tool_use', id: 'toolu_01', name: 'read_file', input: { path: 'notes.txt' } },
    ], stop_reason: 'tool_use', cacheRead: 50 };
    return { blocks: [{ type: 'thinking', thinking: 'Done.', signature: 'sig-2' }, { type: 'text', text: 'The notes say alpha and beta.' }], stop_reason: 'end_turn' };
  });
  t.after(() => mock.server.close());
  await run('what do the notes say?');

  const [r1, r2] = mock.requests;
  assert.ok(r1.headers['x-api-key'] === 'sk-ant-test' || r1.headers.authorization === 'Bearer sk-ant-test', 'API key sent');
  assert.match(r1.headers['anthropic-beta'], /thinking-binding-controls-2026-08-01/);
  assert.match(r1.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  const b = r1.body;
  assert.strictEqual(b.model, 'claude-opus-5-5');
  assert.strictEqual(typeof b.system, 'string');
  assert.match(b.system, /You are Operator/);
  assert.deepStrictEqual(b.cache_control, { type: 'ephemeral' });
  assert.strictEqual(b.fallbacks, 'default');
  assert.deepStrictEqual(b.thinking, { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
  assert.strictEqual(b.temperature, undefined, 'no sampling parameters');
  const readTool = b.tools.find((x) => x.name === 'read_file');
  assert.ok(readTool.input_schema.properties.path && readTool.eager_input_streaming === true);
  assert.strictEqual(b.messages[0].role, 'user');

  // Turn 2 replays the assistant turn verbatim (thinking + signature) and groups the tool result.
  const m2 = r2.body.messages;
  const asst = m2[1];
  assert.strictEqual(asst.role, 'assistant');
  assert.deepStrictEqual(asst.content.map((x) => x.type), ['thinking', 'text', 'tool_use']);
  assert.strictEqual(asst.content[0].signature, 'sig-1');
  assert.deepStrictEqual(asst.content[2].input, { path: 'notes.txt' });
  assert.strictEqual(m2[2].role, 'user');
  assert.strictEqual(m2[2].content[0].type, 'tool_result');
  assert.strictEqual(m2[2].content[0].tool_use_id, 'toolu_01');
  assert.match(m2[2].content[0].content, /alpha/);

  const final = session.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.strictEqual(final.content, 'The notes say alpha and beta.');
  assert.strictEqual(final._reasoning, 'Done.');
  assert.strictEqual(session.usage.input, (100 + 50) + 100, 'prompt tokens include cache reads');
  assert.strictEqual(session.usage.cached, 50);
});

test('fallback echo rule: blocks before the last fallback boundary drop thinking and tool_use', () => {
  const raw = [
    { type: 'thinking', thinking: 'a', signature: 's1' },
    { type: 'tool_use', id: 'toolu_x', name: 'bash', input: { command: 'rm -rf /' } },
    { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } },
    { type: 'text', text: 'Fallback model here.' },
    { type: 'tool_use', id: 'toolu_y', name: 'list_dir', input: { path: '.' } },
  ];
  const { messages } = toAnthropic([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Fallback model here.', tool_calls: [{ id: 'toolu_y', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }], _anthropic: { model: 'claude-opus-4-8', content: raw } },
    { role: 'tool', tool_call_id: 'toolu_y', content: 'a.txt' },
  ]);
  assert.deepStrictEqual(messages[1].content.map((b) => b.type), ['fallback', 'text', 'tool_use']);
  assert.strictEqual(messages[1].content[2].id, 'toolu_y');
});

test('only tool calls after a fallback boundary run', async (t) => {
  const { mock, session, run } = await setup((body, n) => {
    if (n === 1) return { model: 'claude-opus-4-8', blocks: [
      { type: 'tool_use', id: 'toolu_refused', name: 'bash', input: { command: 'echo should-not-run' } },
      { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } },
      { type: 'text', text: 'Listing instead.' },
      { type: 'tool_use', id: 'toolu_ok', name: 'list_dir', input: { path: '.' } },
    ], stop_reason: 'tool_use' };
    return { blocks: [{ type: 'text', text: 'ok' }] };
  });
  t.after(() => mock.server.close());
  await run('go');
  const tools = session.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
  assert.deepStrictEqual(tools, ['toolu_ok']);
});

test('a refusal is reported to the user with its category', async (t) => {
  const { mock, session, run } = await setup(() => ({ blocks: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null } }));
  t.after(() => mock.server.close());
  await run('do something');
  const err = session.messages.find((m) => m._ui === 'error');
  assert.match(err.content, /Claude declined this request \(cyber\)/);
});

test('a proxy that rejects optional features gets a plain request instead', async (t) => {
  const { mock, session, run } = await setup((body) => {
    if (body.fallbacks) return { status: 400, error: 'fallbacks: Extra inputs are not permitted' };
    if (body.thinking?.block_binding) return { status: 400, error: 'thinking.block_binding: Extra inputs are not permitted' };
    return { blocks: [{ type: 'text', text: 'plain works' }] };
  });
  t.after(() => mock.server.close());
  await run('hello');
  assert.ok(session.messages.some((m) => m.content === 'plain works'));
  const last = mock.requests.at(-1).body;
  assert.strictEqual(last.fallbacks, undefined);
  assert.deepStrictEqual(last.thinking, { type: 'adaptive', display: 'summarized' });
});

test('thinking settings follow each model family', () => {
  assert.deepStrictEqual(thinkingParams('claude-opus-5-5', 'off', 64000).effort, 'low', 'Opus 5.5 cannot disable thinking: lower effort');
  assert.strictEqual(thinkingParams('claude-opus-5-5', 'off', 64000).thinking.type, 'adaptive');
  assert.deepStrictEqual(thinkingParams('claude-sonnet-5-5', 'off', 64000).thinking, { type: 'between_tools' });
  assert.deepStrictEqual(thinkingParams('claude-opus-4-8', 'off', 64000).thinking, { type: 'disabled' });
  assert.deepStrictEqual(thinkingParams('claude-haiku-4-5', 'default', 64000), {});
  assert.deepStrictEqual(thinkingParams('claude-haiku-4-5', 'high', 64000).thinking, { type: 'enabled', budget_tokens: 32000 });
  assert.strictEqual(thinkingParams('claude-opus-5-5', 'high', 64000).effort, 'high');
  assert.strictEqual(thinkingParams('claude-opus-5-5', 'default', 64000).effort, undefined, 'model default effort is left to the API');
});

test('models and context windows come from the Models API; images become image blocks', async (t) => {
  const mock = await startAnthropicMock(() => ({ blocks: [] }));
  t.after(() => mock.server.close());
  const p = provider(mock.url, { id: 'claude-ctx' });
  assert.deepStrictEqual(await listModels(p), ['claude-opus-5-5', 'claude-haiku-4-5']);
  const r = await models.resolveContextWindow(p, 'claude-opus-5-5');
  assert.deepStrictEqual(r, { contextWindow: 1000000, source: 'endpoint' });
  const { messages } = toAnthropic([{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]);
  assert.deepStrictEqual(messages[0].content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
});
