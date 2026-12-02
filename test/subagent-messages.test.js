'use strict';
// The user typing to a sub-agent from its view (Agent.messageSubagent).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');
const subagents = require('../src/main/subagents');

const isSub = (req) => /You are a sub-agent/.test(req.messages[0].content);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const toolCount = (req) => req.messages.filter((m) => m.role === 'tool').length;
const lastUser = (req) => [...req.messages].reverse().find((m) => m.role === 'user');
const textOf = (c) => (typeof c === 'string' ? c : (c || []).map((p) => p.text || '').join(''));

async function setup(responder) {
  const mock = await startMock(responder);
  const session = { id: 'parent1', title: 'Parent', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'op-submsg-')), messages: [], mode: 'bypass', model: 'm' };
  const events = [];
  const agent = new Agent({
    session, persist: () => {},
    getConfig: () => ({ providers: [{ id: 'p', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false }),
    emit: (type, p) => events.push({ type, ...p }), requestPermission: async () => ({ decision: 'allow' }),
  });
  const idle = async () => { while (agent.running) await wait(5); };
  const until = async (pred, ms = 5000) => { const t = Date.now(); while (!pred() && Date.now() - t < ms) await wait(10); };
  return { mock, session, agent, events, idle, until };
}

test('a finished sub-agent picks its conversation back up with the user’s message', async (t) => {
  const { mock, session, agent, idle, until } = await setup(async (req) => {
    if (isSub(req)) return /which file/.test(textOf(lastUser(req).content)) ? { content: 'It was notes.txt.' } : { content: 'Report: one file.' };
    if (toolCount(req) === 0) return { tool_calls: [{ name: 'task', args: { description: 'Count files', prompt: 'Count the files.' } }] };
    return { content: 'One file.' };
  });
  t.after(() => mock.server.close());
  agent.send('count files with a sub-agent');
  await idle();
  const rec = session.subagents[0];
  assert.strictEqual(rec.status, 'done');
  const before = mock.requests.length;
  const mainBefore = session.messages.length;
  const firstJob = agent.jobs.list()[0];

  const r = agent.messageSubagent(rec.id, '  which file was it?  ');
  assert.ok(r.resumed, 'it resumed as a job');
  assert.strictEqual(rec.status, 'running');
  assert.strictEqual(rec.jobId, r.resumed);
  assert.ok(subagents.summaries(session.subagents, agent.liveSubs)[0].jobId, 'stoppable while it answers');
  await until(() => rec.status !== 'running');

  assert.strictEqual(rec.status, 'done');
  assert.strictEqual(rec.result, 'It was notes.txt.');
  // One entry in the background tasks list: the same job, carried on.
  const jobs = agent.jobs.list();
  assert.strictEqual(jobs.length, 1, 'no duplicate entry');
  assert.strictEqual(r.resumed, firstJob.id);
  assert.strictEqual(jobs[0].toolCallId, firstJob.toolCallId, 'still tied to its task card');
  assert.strictEqual(jobs[0].foreground, true);
  assert.strictEqual(jobs[0].status, 'done');
  assert.strictEqual(jobs[0].result, 'It was notes.txt.');
  // It answered with its own transcript: the earlier report and the new message.
  const subReq = mock.requests.slice(before).find(isSub);
  assert.ok(subReq.messages.some((m) => m.role === 'assistant' && m.content === 'Report: one file.'));
  assert.strictEqual(textOf(lastUser(subReq).content), 'which file was it?');
  assert.strictEqual(rec.messages.at(-2).content, 'which file was it?');
  assert.strictEqual(rec.messages.at(-1).content, 'It was notes.txt.');

  // The parent shows a notice and learns of it on its next step, but isn't started for it.
  assert.ok(!agent.running);
  assert.strictEqual(mock.requests.slice(before).filter((q) => !isSub(q)).length, 0, 'the main agent made no request');
  const added = session.messages.slice(mainBefore);
  const notice = added.find((m) => m._ui);
  assert.match(notice.content, /Sub-agent “Count files” replied to your message: It was notes\.txt\./);
  const note = added.find((m) => m._hidden);
  assert.match(note.content, /which file was it\?/);
  assert.match(note.content, /It was notes\.txt\./);
  agent.send('thanks');
  await idle();
  const mainReq = mock.requests.at(-1);
  assert.ok(!isSub(mainReq));
  assert.ok(mainReq.messages.some((m) => m.role === 'user' && /messaged your sub-agent “Count files”/.test(textOf(m.content))), 'the parent model sees the exchange');
  assert.ok(!mainReq.messages.some((m) => /replied to your message/.test(textOf(m.content))), 'the notice itself is UI only');
});

test('a running sub-agent gets the message at its next step and keeps going', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { mock, session, agent, until } = await setup(async (req) => {
    if (isSub(req)) {
      if (/also check the tests/.test(textOf(lastUser(req).content))) return { content: 'Tests checked too.' };
      await gate;
      return { content: 'First report.' };
    }
    if (toolCount(req) === 0) return { tool_calls: [{ name: 'task', args: { description: 'Look around', prompt: 'Look around.', run_in_background: true } }] };
    return { content: 'Started it.' };
  });
  t.after(() => mock.server.close());
  agent.send('start a background sub-agent');
  await until(() => session.subagents?.length && mock.requests.some(isSub));
  const rec = session.subagents[0];

  const r = agent.messageSubagent(rec.id, 'also check the tests');
  assert.deepStrictEqual(r, { queued: 1 });
  assert.deepStrictEqual(subagents.detail(session, rec.id, agent.liveSubs).queued, ['also check the tests']);
  release();
  await until(() => rec.status !== 'running');

  assert.strictEqual(rec.status, 'done');
  assert.strictEqual(rec.result, 'Tests checked too.', 'it did not stop at its first report');
  const i = rec.messages.findIndex((m) => m.content === 'also check the tests');
  assert.ok(i > 0 && rec.messages[i - 1].content === 'First report.', 'the message came after the step it was working on');
  assert.deepStrictEqual(subagents.detail(session, rec.id, agent.liveSubs).queued, []);
});

test('a sub-agent cut off by a restart can be messaged; bad input is refused', async (t) => {
  const { mock, session, agent, until } = await setup(async (req) => (isSub(req) ? { content: 'Picked it back up.' } : { content: 'x' }));
  t.after(() => mock.server.close());
  session.subagents = [{ id: 'sub_old', jobId: 'task_9', label: 'Old one', prompt: 'Do it', status: 'running', started: 1, ended: null, steps: 1, messages: [
    { role: 'user', content: 'Do it' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
  ] }];
  assert.throws(() => agent.messageSubagent('sub_old', '   '), /Type a message/);
  assert.throws(() => agent.messageSubagent('sub_nope', 'hi'), /no longer on this session/);

  const r = agent.messageSubagent('sub_old', 'carry on');
  assert.ok(r.resumed && r.resumed !== 'task_9', 'a job from before the restart is not reused');
  assert.strictEqual(agent.jobs.list().length, 1);
  const rec = session.subagents[0];
  await until(() => rec.status !== 'running');
  assert.strictEqual(rec.status, 'done');
  assert.strictEqual(rec.result, 'Picked it back up.');
  // The unanswered tool call from before the restart was closed off for the request.
  const req = mock.requests.find(isSub);
  assert.ok(req.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'c1'));
});

test('a message queued for a sub-agent that is stopped stays in its transcript', async (t) => {
  const { mock, session, agent, until } = await setup(async (req) => {
    if (isSub(req)) { await wait(5000); return { content: 'never' }; }
    if (toolCount(req) === 0) return { tool_calls: [{ name: 'task', args: { description: 'Slow', prompt: 'Be slow.', run_in_background: true } }] };
    return { content: 'ok' };
  });
  t.after(() => mock.server.close());
  agent.send('go');
  await until(() => session.subagents?.length && mock.requests.some(isSub));
  const rec = session.subagents[0];
  agent.messageSubagent(rec.id, 'wait, one more thing');
  agent.jobs.cancel(rec.jobId);
  await until(() => rec.status === 'cancelled');
  assert.strictEqual(rec.messages.at(-1).content, 'wait, one more thing');
  assert.ok(!session.messages.some((m) => /replied to your message/.test(m.content)), 'no reply notice for a stopped one');
  agent.dispose();
});

test('a finished background sub-agent keeps one entry when messaged twice', async (t) => {
  const { mock, session, agent, until } = await setup(async (req) => {
    if (isSub(req)) return { content: `Answer ${req.messages.filter((m) => m.role === 'user').length}` };
    if (toolCount(req) === 0) return { tool_calls: [{ name: 'task', args: { description: 'Bg', prompt: 'Go.', run_in_background: true } }] };
    return { content: 'ok' };
  });
  t.after(() => mock.server.close());
  agent.send('go');
  await until(() => session.subagents?.[0]?.status === 'done');
  const rec = session.subagents[0];
  const id = rec.jobId;
  for (const q of ['one', 'two']) {
    await until(() => !agent.running);
    assert.strictEqual(agent.messageSubagent(rec.id, q).resumed, id);
    await until(() => rec.status === 'done');
  }
  const jobs = agent.jobs.list();
  assert.strictEqual(jobs.length, 1);
  assert.strictEqual(jobs[0].id, id);
  assert.strictEqual(jobs[0].foreground, false);
  assert.strictEqual(jobs[0].result, 'Answer 3');
  assert.strictEqual(session.messages.filter((m) => /replied to your message/.test(m.content)).length, 2, 'a notice for each reply');
});
