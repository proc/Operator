'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');

function setup(responder, { mode = 'default', approve = 'allow', cfg = {} } = {}) {
  return startMock(responder).then((mock) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
    const session = { id: 't', cwd, messages: [], mode, model: 'mock-model' };
    const events = [];
    const perms = [];
    const config = { providers: [{ id: 'm', baseURL: mock.url, apiKey: 'k' }], activeProviderId: 'm', generateTitles: false, recap: false, promptSuggestions: false, ...cfg };
    const agent = new Agent({
      session,
      getConfig: () => config,
      emit: (type, p) => events.push({ type, ...p }),
      requestPermission: async (req) => { perms.push(req); return typeof approve === 'function' ? approve(req) : { decision: approve }; },
    });
    const done = () => new Promise((r) => { const iv = setInterval(() => { if (!agent.running) { clearInterval(iv); r(); } }, 10); });
    return { mock, cwd, session, events, perms, agent, done, config };
  });
}

test('full agent loop: tools, permissions, file writes, bash', async () => {
  const t = await setup((req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { content: 'Looking', reasoning: 'hmm', tool_calls: [{ name: 'list_dir', args: {} }, { name: 'todo_write', args: { todos: [{ content: 'a', status: 'completed' }] } }] };
    if (n === 1) return { tool_calls: [{ name: 'write_file', args: { path: 'sub/hello.txt', content: 'hi\n' } }] };
    if (n === 2) return { tool_calls: [{ name: 'read_file', args: { path: 'sub/hello.txt' } }, { name: 'edit_file', args: { path: 'sub/hello.txt', old_string: 'hi', new_string: 'hello' } }] };
    if (n === 3) return { tool_calls: [{ name: 'bash', args: { command: 'cat sub/hello.txt && echo ok' } }] };
    return { content: 'All done.' };
  });
  t.agent.send('do it');
  await t.done();
  assert.strictEqual(fs.readFileSync(path.join(t.cwd, 'sub/hello.txt'), 'utf8'), 'hello\n');
  const tools = t.session.messages.filter((m) => m.role === 'tool');
  assert.ok(tools.every((m) => m._status === 'done'), JSON.stringify(tools.map((m) => [m._status, m.content])));
  const bashOut = tools[tools.length - 1].content;
  assert.match(bashOut, /hello\nok/);
  assert.strictEqual(t.perms.length, 2, 'write_file and edit_file asked; cat/echo bash is read-only'); 
  assert.deepStrictEqual(t.session.todos, [{ content: 'a', status: 'completed' }]);
  assert.ok(t.events.some((e) => e.type === 'assistant:delta' && e.reasoning));
  assert.strictEqual(t.session.messages.at(-1).content, 'All done.');
  assert.strictEqual(t.session.usage.requests, 5);
  assert.ok(t.mock.requests[0].tools.some((x) => x.function.name === 'task'));
  // revert
  await t.agent.revertChanges();
  assert.ok(!fs.existsSync(path.join(t.cwd, 'sub/hello.txt')));
  t.mock.server.close();
});

test('edit before read is rejected; denial stops loop', async () => {
  const t = await setup((req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'bash', args: { command: 'touch x.txt' } }] };
    return { content: 'should not be reached' };
  }, { approve: 'deny' });
  t.agent.send('go');
  await t.done();
  assert.strictEqual(t.mock.requests.length, 1);
  assert.ok(!fs.existsSync(path.join(t.cwd, 'x.txt')));
  assert.strictEqual(t.session.messages.find((m) => m.role === 'tool')._status, 'denied');
  t.mock.server.close();
});

test('stale/unread edit protection and plan mode', async () => {
  const t = await setup((req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'write_file', args: { path: 'f.txt', content: 'x' } }] };
    return { content: 'ok' };
  }, { mode: 'plan' });
  t.agent.send('go');
  await t.done();
  assert.ok(!t.mock.requests[0].tools.some((x) => x.function.name === 'write_file'), 'plan mode hides write tools');
  assert.match(t.session.messages.find((m) => m.role === 'tool').content, /unknown tool|Permission denied/);
  t.mock.server.close();

  const t2 = await setup((req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'edit_file', args: { path: 'g.txt', old_string: 'a', new_string: 'b' } }] };
    return { content: 'ok' };
  }, { mode: 'bypass' });
  fs.writeFileSync(path.join(t2.cwd, 'g.txt'), 'a');
  t2.agent.send('go');
  await t2.done();
  assert.match(t2.session.messages.find((m) => m.role === 'tool').content, /must read/);
  t2.mock.server.close();
});

test('subagent, queueing, abort, compaction, retry', async () => {
  let fail = 1;
  const t = await setup(async (req) => {
    if (fail-- > 0) return { status: 503, error: 'overloaded' };
    const sys = req.messages[0].content;
    if (sys.startsWith('You are a sub-agent')) {
      const n = req.messages.filter((m) => m.role === 'assistant').length;
      if (n === 0) return { tool_calls: [{ name: 'glob', args: { pattern: '*' } }] };
      return { content: 'SUBREPORT' };
    }
    if (!req.tools) return { content: 'SUMMARY OF CONVERSATION' };
    const last = req.messages.at(-1);
    if (last.role === 'user' && last.content === 'slow') return { content: 'x'.repeat(400), delay: 20 };
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'task', args: { description: 'research', prompt: 'look around' } }] };
    return { content: `final ${req.messages.filter((m) => m.role === 'user').map((m) => typeof m.content === 'string' ? m.content : '').join('|')}` };
  }, { mode: 'bypass' });
  t.agent.send('start');
  t.agent.send('queued msg');
  await t.done();
  const taskResult = t.session.messages.find((m) => m.role === 'tool');
  assert.strictEqual(taskResult.content, 'SUBREPORT');
  assert.ok(t.events.some((e) => e.type === 'tool:progress' && /glob/.test(e.chunk)));
  assert.match(t.session.messages.filter((m) => m.role === 'assistant').at(-1).content, /queued msg/);

  // abort mid-stream
  t.agent.send('slow');
  await new Promise((r) => setTimeout(r, 150));
  t.agent.abort();
  await t.done();
  const lastA = t.session.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.match(lastA.content, /\[interrupted\]/);

  // compaction
  await t.agent.compact({ signal: new AbortController().signal });
  const real = t.session.messages.filter((m) => !m._ui);
  assert.strictEqual(real.length, 1);
  assert.match(real[0].content, /SUMMARY OF CONVERSATION/);
  t.mock.server.close();
});

test('a session whose folder is gone does not run: a clear error, no model request, no tools', async () => {
  const t = await setup(() => ({ tool_calls: [{ name: 'bash', args: { command: 'pwd' } }] }));
  fs.rmSync(t.cwd, { recursive: true });
  t.agent.send('do it');
  await t.done();
  assert.strictEqual(t.mock.requests.length, 0);
  const err = t.events.find((e) => e.type === 'error');
  assert.match(err.message, /workspace folder no longer exists: .*Choose a different folder/);
  assert.doesNotMatch(err.message, /ENOENT/);
  assert.ok(!t.session.messages.some((m) => m.role === 'tool'));
  t.mock.server.close();
});

test('the folder going away mid-run fails the next tool with a clear message, not ENOENT', async () => {
  let t;
  t = await setup((req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) { fs.rmSync(t.cwd, { recursive: true }); return { tool_calls: [{ name: 'bash', args: { command: 'pwd' } }] }; }
    return { content: 'The folder is gone.' };
  }, { mode: 'bypass' });
  t.agent.send('do it');
  await t.done();
  const tool = t.session.messages.find((m) => m.role === 'tool');
  assert.strictEqual(tool._status, 'error');
  assert.match(tool.content, /workspace folder no longer exists/);
  assert.doesNotMatch(tool.content, /ENOENT/);
  t.mock.server.close();
});
