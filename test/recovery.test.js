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

test('a request that never fits stops after two compactions instead of looping', async () => {
  const mock = await startMock((req) => (req.tools ? { status: 400, error: 'prompt is too long: 999999 tokens > 200000 maximum' } : { content: 'S' }));
  const { agent, s, done, events } = makeAgent(mock, { session: { messages: bigHistory(), contextTokens: 9000 }, cfg: { autoCompact: false }, provider: { contextWindowOverride: 200000 } });
  agent.send('continue');
  await done();
  const chat = mock.requests.filter((r) => r.tools).length;
  assert.ok(chat <= 3, `sent ${chat} chat requests`);
  assert.ok(events.filter((e) => e.t === 'compacted').length <= 2, 'at most two compactions');
  assert.match(s.messages.at(-1).content, /still doesn't fit|couldn't make it smaller/);
  assert.ok(!agent.running);
  mock.server.close();
});

test('recovers when the first compaction is not enough but the second is', async () => {
  let fails = 2;
  const mock = await startMock((req) => {
    if (!req.tools) return { content: 'S'.repeat(50) };
    if (fails-- > 0) return { status: 400, error: 'prompt is too long' }; // no limit given
    return { content: 'made it' };
  });
  try {
    const { agent, s, done, events } = makeAgent(mock, { session: { messages: bigHistory(), contextTokens: 9000 }, cfg: { autoCompact: false } });
    agent.send('continue');
    await done();
    assert.strictEqual(s.messages.at(-1).content, 'made it');
    assert.strictEqual(events.filter((e) => e.t === 'compacted').length, 2);
    assert.strictEqual(mock.requests.filter((r) => r.tools).length, 3);
    assert.ok(agent.contextWindow() < 128000, 'planned under the limit that failed');
  } finally { mock.server.close(); }
});

test('an oversized summary is not re-compacted every turn', async () => {
  let turn = 0;
  const mock = await startMock((req) => {
    if (!req.tools) {
      // Only the last summarize part's reply is kept: make that one bigger than the threshold on its own.
      const m = req.messages[1].content.match(/\(part (\d+) of (\d+)\)/);
      return { content: !m || m[1] === m[2] ? 'huge summary '.repeat(1100) : 'S' };
    }
    return ++turn < 4 ? { tool_calls: [{ name: 'list_dir', args: { path: '.' } }] } : { content: 'finished' };
  });
  const { agent, s, done, events } = makeAgent(mock, { session: { messages: bigHistory(), contextTokens: 0 }, provider: { contextWindowOverride: 4000 } });
  agent.send('continue');
  await done();
  assert.strictEqual(s.messages.at(-1).content, 'finished');
  assert.strictEqual(events.filter((e) => e.t === 'compacted').length, 1, 'compacted once');
  mock.server.close();
});

test('a sub-agent that overflows cuts its old tool output and retries once', async () => {
  const mock = await startMock((req) => {
    const sub = req.messages[0].content.startsWith('You are a sub-agent');
    if (!sub) {
      const done = req.messages.some((m) => m.role === 'tool');
      return done ? { content: 'main done' } : { tool_calls: [{ name: 'task', args: { description: 'look', prompt: 'read files' } }] };
    }
    const tools = req.messages.filter((m) => m.role === 'tool');
    if (tools.length < 4) return { tool_calls: [{ name: 'bash', args: { command: `yes x | head -c 6000` } }] };
    if (tools.reduce((n, m) => n + m.content.length, 0) > 16000) return { status: 400, error: 'context length exceeded' };
    return { content: 'sub report' };
  });
  const { agent, s, done } = makeAgent(mock);
  agent.send('go');
  await done();
  assert.strictEqual(s.messages.at(-1).content, 'main done');
  assert.match(s.messages.filter((m) => m.role === 'tool').at(-1).content, /sub report/);
  mock.server.close();
});
