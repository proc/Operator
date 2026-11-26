'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');

const isSub = (req) => /You are a sub-agent/.test(req.messages[0].content);
const notified = (m) => m.role === 'user' && /\[Background jobs? finished/.test(m.content || '');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(responder, cfg = {}) {
  const mock = await startMock(responder);
  const session = { id: 's', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'op-bg-')), messages: [], mode: 'bypass', model: 'm' };
  const events = [];
  const agent = new Agent({ session, getConfig: () => ({ providers: [{ id: 'p', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false, ...cfg }), emit: (type, p) => events.push({ type, ...p }), requestPermission: async () => ({ decision: 'allow' }) });
  const idle = async () => { while (agent.running) await wait(5); };
  const until = async (pred, ms = 5000) => { const t = Date.now(); while (!pred() && Date.now() - t < ms) await wait(10); };
  return { mock, session, agent, events, idle, until };
}

test('a background sub-agent runs on its own and the agent follows up when it finishes', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { mock, session, agent, events, idle, until } = await setup(async (req) => {
    if (isSub(req)) { await gate; return { content: 'Found 3 call sites of parseConfig.' }; }
    if (req.messages.some(notified)) return { content: 'The research is back: 3 call sites.' };
    if (req.messages.filter((m) => m.role === 'tool').length === 0) return { tool_calls: [{ name: 'task', args: { description: 'Find call sites', prompt: 'Find all call sites of parseConfig.', run_in_background: true } }] };
    return { content: 'Started the research in the background; I will report back.' };
  });
  t.after(() => mock.server.close());
  agent.send('research parseConfig in the background');
  await idle();
  // The turn ended while the sub-agent is still working.
  assert.ok(session.messages.some((m) => m.content === 'Started the research in the background; I will report back.'));
  assert.strictEqual(agent.jobs.running().length, 1);
  const startedMsg = session.messages.find((m) => m.role === 'tool');
  assert.match(startedMsg.content, /Started background task task_1/);
  assert.ok(events.some((e) => e.type === 'jobs' && e.jobs[0]?.status === 'running'));

  release();
  await until(() => session.messages.some((m) => m.content === 'The research is back: 3 call sites.'));
  await idle();
  const note = session.messages.find(notified);
  assert.ok(note && note._hidden, 'hidden notification for the model');
  assert.match(note.content, /task_1 \(sub-agent: Find call sites\) — done[\s\S]*Found 3 call sites of parseConfig/);
  assert.ok(session.messages.some((m) => m._ui === 'info' && /Background task “Find call sites” finished/.test(m.content)), 'visible notice for the user');
  assert.ok(session.messages.some((m) => m.content === 'The research is back: 3 call sites.'));
  assert.strictEqual(agent.jobs.get('task_1').status, 'done');
});

test('task_output can wait for the result, which then needs no separate notification', async (t) => {
  const { mock, session, agent, idle } = await setup(async (req) => {
    if (isSub(req)) { await wait(200); return { content: 'report: all good' }; }
    const tools = req.messages.filter((m) => m.role === 'tool').length;
    if (tools === 0) return { tool_calls: [{ name: 'task', args: { description: 'Check', prompt: 'check it', run_in_background: true } }] };
    if (tools === 1) return { tool_calls: [{ name: 'task_output', args: { task_id: 'task_1', wait_seconds: 10 } }] };
    return { content: 'done waiting' };
  });
  t.after(() => mock.server.close());
  agent.send('go');
  await idle();
  await wait(300);
  const out = session.messages.filter((m) => m.role === 'tool')[1].content;
  assert.match(out, /task_1 \(sub-agent: Check\) — done[\s\S]*report: all good/);
  assert.ok(!session.messages.some(notified), 'no duplicate notification');
  assert.strictEqual(mock.requests.filter((r) => !isSub(r)).length, 3);
});

test('a background shell that exits mid-run is reported at the next step', async (t) => {
  const { mock, session, agent, idle } = await setup(async (req) => {
    if (req.messages.some(notified)) return { content: 'Build finished; continuing.' };
    const tools = req.messages.filter((m) => m.role === 'tool').length;
    if (tools === 0) return { tool_calls: [{ name: 'bash', args: { command: 'echo building; sleep 0.3; echo built OK', description: 'Build', run_in_background: true } }] };
    if (tools < 4) { await wait(150); return { tool_calls: [{ name: 'list_dir', args: { path: '.' } }] }; }
    return { content: 'nothing else' };
  });
  t.after(() => mock.server.close());
  agent.send('build in the background and keep going');
  await idle();
  const note = session.messages.find(notified);
  assert.ok(note, 'notified during the run');
  assert.match(note.content, /sh_1 \(shell: Build\) — done[\s\S]*built OK[\s\S]*Exit code: 0/);
  assert.ok(!session.messages.some((m) => m._ui === 'info' && /Background/.test(m.content)), 'no follow-up run needed: it was delivered mid-run');
});

test('cancelled jobs are stopped and never reported as finished', async (t) => {
  const { mock, session, agent, idle } = await setup(async (req) => {
    if (isSub(req)) { await wait(5000); return { content: 'too late' }; }
    const tools = req.messages.filter((m) => m.role === 'tool').length;
    if (tools === 0) return { tool_calls: [{ name: 'task', args: { description: 'Slow', prompt: 'slow', run_in_background: true } }, { name: 'bash', args: { command: 'sleep 30', description: 'Server', run_in_background: true } }] };
    if (tools === 2) return { tool_calls: [{ name: 'task_cancel', args: { task_id: 'task_1' } }, { name: 'kill_shell', args: { shell_id: 'sh_2' } }] };
    return { content: 'stopped both' };
  });
  t.after(() => mock.server.close());
  agent.send('start and stop');
  await idle();
  await wait(200);
  assert.deepStrictEqual(agent.jobs.list().map((j) => [j.id, j.status]), [['task_1', 'cancelled'], ['sh_2', 'cancelled']]);
  assert.ok(!session.messages.some(notified));
  assert.ok(!agent.running);
});

test('with background follow-up off, the notice waits for the next user message', async (t) => {
  const { mock, session, agent, idle } = await setup(async (req) => {
    if (isSub(req)) { await wait(100); return { content: 'bg report' }; }
    if (req.messages.filter((m) => m.role === 'tool').length === 0 && req.messages.filter((m) => m.role === 'user' && !m._hidden).length === 1) return { tool_calls: [{ name: 'task', args: { description: 'Bg', prompt: 'x', run_in_background: true } }] };
    return { content: 'ok' };
  }, { backgroundResume: false });
  t.after(() => mock.server.close());
  agent.send('start');
  await idle();
  await wait(300);
  assert.ok(!agent.running, 'did not resume on its own');
  assert.ok(!session.messages.some(notified));
  agent.send('what happened?');
  await idle();
  assert.match(session.messages.find(notified).content, /bg report/);
});

test('stopping a foreground sub-agent stops only it; the main agent carries on', async (t) => {
  const { mock, session, agent, idle, until } = await setup(async (req) => {
    if (isSub(req)) {
      const n = req.messages.filter((m) => m.role === 'tool').length;
      if (n < 20) { await wait(80); return { tool_calls: [{ name: 'list_dir', args: { path: '.' } }] }; }
      return { content: 'never gets here' };
    }
    const tool = req.messages.find((m) => m.role === 'tool');
    if (!tool) return { tool_calls: [{ name: 'task', args: { description: 'Long research', prompt: 'dig deep' } }] };
    return { content: /stopped this sub-agent/.test(tool.content) ? 'OK, carrying on without the research.' : 'unexpected' };
  });
  t.after(() => mock.server.close());
  agent.send('research');
  await until(() => agent.jobs.list().some((j) => j.status === 'running' && j.steps >= 2));
  const job = agent.jobs.list().find((j) => j.status === 'running');
  assert.strictEqual(job.foreground, true);
  assert.ok(job.toolCallId, 'linked to the tool card that started it');
  assert.ok(agent.running);
  agent.jobs.cancel(job.id);
  await idle();
  const res = session.messages.find((m) => m.role === 'tool');
  assert.strictEqual(res._status, 'cancelled');
  assert.match(res.content, /The user stopped this sub-agent before it finished \(after \d+ steps\)[\s\S]*list_dir/);
  assert.ok(session.messages.some((m) => m.content === 'OK, carrying on without the research.'), 'the main agent kept going');
  assert.ok(!session.messages.some((m) => m._ui === 'interrupt'), 'the run itself was not interrupted');
  assert.ok(!session.messages.some(notified), 'foreground jobs never send background notifications');
});

test('a background sub-agent keeps its model, brief and transcript for the task view', async (t) => {
  const { mock, agent, idle, until } = await setup(async (req) => {
    if (isSub(req)) {
      if (!req.messages.some((m) => m.role === 'tool')) return { content: 'Looking for it.', tool_calls: [{ name: 'glob', args: { pattern: '**/*.js' } }] };
      return { content: 'No JavaScript files here.' };
    }
    if (req.messages.filter((m) => m.role === 'tool').length === 0) return { tool_calls: [{ name: 'task', args: { description: 'Survey JS', prompt: 'List the **JS** files.', run_in_background: true } }] };
    return { content: 'ok' };
  }, { backgroundResume: false });
  t.after(() => mock.server.close());
  agent.send('go');
  await idle();
  await until(() => agent.jobs.get('task_1')?.status === 'done');
  const d = agent.jobDetail('task_1');
  assert.strictEqual(d.model, 'm');
  assert.strictEqual(d.detail, 'List the **JS** files.');
  assert.strictEqual(d.result, 'No JavaScript files here.');
  assert.strictEqual(d.transcript.length, 1, 'the final reply is the report, not repeated in the transcript');
  assert.strictEqual(d.transcript[0].text, 'Looking for it.');
  assert.deepStrictEqual(d.transcript[0].tools.map((x) => [x.name, x.summary, x.status]), [['glob', '**/*.js', 'done']]);
  assert.ok(d.transcript[0].tools[0].result != null);
  assert.strictEqual(agent.jobDetail('nope'), null);
});
