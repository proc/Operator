'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');

function setup(responder) {
  return startMock(responder).then((mock) => {
    const session = { id: 's', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'op-')), messages: [], mode: 'bypass', model: 'm' };
    const agent = new Agent({ session, getConfig: () => ({ providers: [{ id: 'p', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false }), emit: () => {}, requestPermission: async () => ({ decision: 'allow' }) });
    const run = async (t) => { agent.send(t); while (agent.running) await new Promise((r) => setTimeout(r, 5)); };
    return { mock, session, agent, run };
  });
}
const todos = (statuses) => ({ todos: statuses.map((st, i) => ({ content: `step ${i + 1}`, status: st })) });
const reminded = (req) => /\[System reminder\] Your todo list/.test(req.messages.at(-1).content || '');

test('agent is reminded once to close out a stale todo list', async () => {
  const { mock, session, run } = await setup((req) => {
    if (reminded(req)) return { tool_calls: [{ name: 'todo_write', args: todos(['completed', 'completed', 'completed']) }] };
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'todo_write', args: todos(['completed', 'in_progress', 'pending']) }] };
    if (req.messages.at(-1).role === 'tool' && req.messages.some((m) => reminded({ messages: [m] }))) return { content: '' };
    return { content: 'All finished: here is your itinerary.' };
  });
  await run('plan a trip');
  assert.deepStrictEqual(session.todos.map((t) => t.status), ['completed', 'completed', 'completed']);
  assert.strictEqual(mock.requests.filter(reminded).length, 1, 'reminded exactly once');
  assert.ok(session.messages.some((m) => m.content === 'All finished: here is your itinerary.'));

  // A later unrelated turn that never touches the list gets no reminder.
  session.todos = todos(['in_progress']).todos;
  const before = mock.requests.length;
  await run('quick question');
  assert.strictEqual(mock.requests.length - before, 1);
  mock.server.close();
});

test('sub-agents cannot overwrite the task list', async () => {
  const { mock, session, run } = await setup((req) => {
    const sub = req.messages[0].content.startsWith('You are a sub-agent');
    if (sub) return { content: 'report' };
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'todo_write', args: todos(['in_progress']) }, { name: 'task', args: { description: 'research', prompt: 'go' } }] };
    if (n === 1) return { tool_calls: [{ name: 'todo_write', args: todos(['completed']) }] };
    return { content: 'done' };
  });
  await run('go');
  const subReq = mock.requests.find((r) => r.messages[0].content.startsWith('You are a sub-agent'));
  assert.ok(!subReq.tools.some((t) => t.function.name === 'todo_write'));
  assert.deepStrictEqual(session.todos, [{ content: 'step 1', status: 'completed' }]);
  mock.server.close();
});

test('reused tool call ids from the server are made unique', async () => {
  const { mock, session, run } = await setup((req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n < 2) return { tool_calls: [{ id: 'call_0', name: 'list_dir', args: { path: '.' } }] };
    return { content: 'done' };
  });
  await run('look twice');
  const ids = session.messages.flatMap((m) => (m.tool_calls || []).map((t) => t.id));
  assert.strictEqual(ids.length, 2);
  assert.notStrictEqual(ids[0], ids[1]);
  // Each tool result answers its own call.
  const results = session.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
  assert.deepStrictEqual(results, ids);
  mock.server.close();
});

test('status wording and other list shapes still update the task list', async () => {
  const { mock, session, run } = await setup((req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'todo_write', args: { todos: [{ content: 'Baseline', status: 'in-progress' }, { content: 'Exp A', status: 'todo' }, { content: 'Exp B', status: 'pending' }] } }] };
    // "done" + only the changed item: merged into the list.
    if (n === 1) return { tool_calls: [{ name: 'todo_write', args: { todos: [{ content: 'baseline', status: 'done' }] } }] };
    // Codex-style update_plan with {plan: [{step, status}]}.
    if (n === 2) return { tool_calls: [{ name: 'update_plan', args: { plan: [{ step: 'Baseline', status: 'completed' }, { step: 'Exp A', status: 'completed' }, { step: 'Exp B', status: 'skipped' }] } }] };
    return { content: 'finished' };
  });
  await run('benchmark');
  assert.deepStrictEqual(session.todos, [
    { content: 'Baseline', status: 'completed' },
    { content: 'Exp A', status: 'completed' },
    { content: 'Exp B', status: 'cancelled' },
  ]);
  const results = session.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(results[0], /0\/3 completed, 3 open/);
  assert.match(results[1], /merged your changes[\s\S]*1\/3 completed/);
  assert.ok(!mock.requests.some(reminded), 'nothing left open, no end-of-run reminder');
  mock.server.close();
});

test('a task list left stale mid-task gets a hidden reminder', async () => {
  const staleReminder = (m) => m.role === 'user' && /task list hasn't been updated in the last 6 steps/.test(m.content || '');
  const { mock, session, run } = await setup((req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'todo_write', args: todos(['in_progress', 'pending']) }] };
    if (req.messages.some(staleReminder)) {
      if (req.messages.at(-1).role === 'user') return { tool_calls: [{ name: 'todo_write', args: todos(['completed', 'completed']) }] };
      return { content: 'all done' };
    }
    return { tool_calls: [{ name: 'list_dir', args: { path: '.' } }] };
  });
  await run('do the steps');
  const reminders = session.messages.filter(staleReminder);
  assert.strictEqual(reminders.length, 1);
  assert.ok(reminders[0]._hidden, 'hidden from the transcript');
  // It came after exactly 6 steps without an update, listing the current state.
  const idx = session.messages.indexOf(reminders[0]);
  assert.strictEqual(session.messages.slice(0, idx).filter((m) => m.role === 'assistant').length, 7);
  assert.match(reminders[0].content, /\[~\] step 1\n\[ \] step 2/);
  assert.deepStrictEqual(session.todos.map((t) => t.status), ['completed', 'completed']);
  mock.server.close();
});

test('an unfinished task list can be resumed, and is nudged to completion', async () => {
  let n = 0;
  const { mock, session, agent, run } = await setup((req) => {
    n++;
    if (n === 1) return { tool_calls: [{ name: 'todo_write', args: todos(['completed', 'in_progress', 'pending']) }] };
    if (n === 2) return { content: 'stopping early' }; // (then the once-per-run reminder)
    if (n === 3) return { content: 'still stopping' };
    // Resumed run
    if (n === 4) return { content: 'carrying on' };
    if (n === 5) return { tool_calls: [{ name: 'todo_write', args: todos(['completed', 'completed', 'completed']) }] };
    return { content: 'all done' };
  });
  await run('do three steps');
  assert.equal(agent.openTodos().length, 2);

  assert.equal(agent.resumeTodos(), true);
  while (agent.running) await new Promise((r) => setTimeout(r, 5));
  mock.server.close();
  const resume = session.messages.find((m) => m._display === 'Resume tasks');
  assert.match(resume.content, /\[x\] step 1\n\[~\] step 2\n\[ \] step 3/);
  assert.match(resume.content, /2 unfinished tasks/);
  // The resumed list counts as this run's: ending with it unfinished brings the reminder.
  assert.ok(reminded(mock.requests[4]), 'reminded during the resumed run');
  assert.equal(agent.openTodos().length, 0);
  assert.throws(() => agent.resumeTodos(), /no unfinished tasks/);
});

test('a finished task list is cleared when the next run starts', async () => {
  let n = 0;
  const events = [];
  const { mock, session, agent, run } = await setup(() => {
    n++;
    if (n === 1) return { tool_calls: [{ name: 'todo_write', args: todos(['completed', 'completed']) }] };
    return { content: 'ok' };
  });
  agent.emit = (t, p) => events.push({ t, ...p });
  await run('two steps');
  assert.equal(session.todos.length, 2, 'kept until the next run');
  await run('something else');
  mock.server.close();
  assert.deepEqual(session.todos, []);
  assert.ok(events.some((e) => e.t === 'todos' && e.todos.length === 0));
});
