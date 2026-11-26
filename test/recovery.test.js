'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');

const hasBrokenArgs = (req) => req.messages.some((m) => (m.tool_calls || []).some((tc) => { try { JSON.parse(tc.function.arguments); return false; } catch { return true; } }));
const size = (req) => JSON.stringify(req.messages).length;

function makeAgent(mock, { session = {}, cfg = {}, provider = {} } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
  const s = { id: 's', cwd, messages: [], mode: 'bypass', model: 'mock-large', ...session };
  const events = [];
  const agent = new Agent({
    session: s,
    getConfig: () => ({ providers: [{ id: 'p' + Math.random(), baseURL: mock.url, ...provider }], generateTitles: false, recap: false, promptSuggestions: false, maxTokens: 1000, ...cfg }),
    emit: (t, p) => events.push({ t, ...p }),
    requestPermission: async () => ({ decision: 'allow' }),
  });
  const done = async () => { while (agent.running) await new Promise((r) => setTimeout(r, 10)); };
  return { agent, s, events, done, cwd };
}

test('truncated tool call (finish_reason=length) does not poison history', async () => {
  const mock = await startMock((req) => {
    if (hasBrokenArgs(req)) return { status: 400, error: 'An internal error occurred' };
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'write_file', rawArgs: '{"path":"big.md","content":"# Cambodia — 15-Day Itin' }], finish: 'length' };
    if (n === 1) return { tool_calls: [{ name: 'write_file', args: { path: 'big.md', content: 'part1\n' } }] };
    if (n === 2) return { tool_calls: [{ name: 'write_file', args: { path: 'big.md', content: 'part2\n', append: true } }] };
    return { content: 'done' };
  });
  const { agent, s, done, cwd } = makeAgent(mock);
  agent.send('write a big file');
  await done();
  const tools = s.messages.filter((m) => m.role === 'tool');
  assert.match(tools[0].content, /cut off.*output token limit.*append=true/s);
  assert.strictEqual(s.messages.at(-1).content, 'done');
  assert.strictEqual(fs.readFileSync(path.join(cwd, 'big.md'), 'utf8'), 'part1\npart2\n');
  assert.ok(!mock.requests.some(hasBrokenArgs), 'never sends malformed tool JSON');
  mock.server.close();
});

test('legacy session with malformed stored tool args still works', async () => {
  const mock = await startMock((req) => (hasBrokenArgs(req) ? { status: 400, error: 'An internal error occurred' } : { content: 'fine' }));
  const { agent, s, done } = makeAgent(mock, { session: { messages: [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"path":"x","content":"trunc' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'Error: Invalid JSON arguments' },
  ] } });
  agent.send('what happened');
  await done();
  assert.strictEqual(s.messages.at(-1).content, 'fine');
  mock.server.close();
});

const bigHistory = () => {
  const msgs = [{ role: 'user', content: 'Plan a trip to Cambodia' }];
  for (let i = 0; i < 12; i++) {
    msgs.push({ role: 'assistant', content: null, tool_calls: [{ id: 'r' + i, type: 'function', function: { name: 'read_file', arguments: `{"path":"f${i}.md"}` } }] });
    msgs.push({ role: 'tool', tool_call_id: 'r' + i, content: `file ${i} `.repeat(400) });
  }
  return msgs;
};

test('opaque 400 on an oversized request triggers chunked compaction and retry', async () => {
  const mock = await startMock((req) => {
    if (size(req) > (req.tools ? 12000 : 30000)) return { status: 400, error: 'An internal error occurred' };
    if (!req.tools) return { content: `SUMMARY(${req.messages[1].content.includes('Summary of the earlier part') ? 'merged' : 'first'})` };
    return { content: 'recovered' };
  });
  const { agent, s, done } = makeAgent(mock, { session: { messages: bigHistory(), contextTokens: 9000 }, cfg: { autoCompact: false }, provider: { contextWindowOverride: 10000 } });
  agent.send('continue');
  await done();
  assert.strictEqual(s.messages.at(-1).content, 'recovered');
  const summary = s.messages.find((m) => m._summary);
  assert.match(summary.content, /SUMMARY\(merged\)/, 'summarized in multiple chunks');
  assert.ok(mock.requests.filter((r) => !r.tools).length >= 2);
  mock.server.close();
});

test('if summarization fails, compaction falls back to truncation and still recovers', async () => {
  const mock = await startMock((req) => {
    if (!req.tools) return { status: 400, error: 'An internal error occurred' };
    if (size(req) > 12000) return { status: 400, error: 'An internal error occurred' };
    return { content: 'recovered anyway' };
  });
  const { agent, s, done } = makeAgent(mock, { session: { messages: bigHistory(), contextTokens: 9000 }, cfg: { autoCompact: false }, provider: { contextWindowOverride: 10000 } });
  agent.send('continue');
  await done();
  assert.strictEqual(s.messages.at(-1).content, 'recovered anyway');
  assert.ok(s.messages.some((m) => m._summary && /original request was:\nPlan a trip to Cambodia/.test(m.content)));
  mock.server.close();
});

test('pre-send guard compacts before a request would overflow', async () => {
  const mock = await startMock((req) => (size(req) > 12000 ? { status: 400, error: 'An internal error occurred' } : !req.tools ? { content: 'S' } : { content: 'ok' }));
  const { agent, s, done } = makeAgent(mock, { session: { messages: bigHistory(), contextTokens: 0 }, provider: { contextWindowOverride: 10000 } });
  agent.send('continue');
  await done();
  assert.strictEqual(s.messages.at(-1).content, 'ok');
  assert.ok(!mock.requests.some((r) => r.tools && size(r) > 12000), 'never sent the oversized request');
  mock.server.close();
});

test('manual retry after an error works', async () => {
  let fail = true;
  const mock = await startMock(() => (fail ? { status: 400, error: 'bad thing' } : { content: 'second time lucky' }));
  const { agent, s, done } = makeAgent(mock);
  agent.send('go');
  await done();
  assert.ok(s.messages.some((m) => m._ui === 'error'));
  fail = false;
  await agent.retry();
  await done();
  assert.strictEqual(s.messages.at(-1).content, 'second time lucky');
  mock.server.close();
});
